/**
 * 保底直播频道配置维护（纯函数，无网络无 IO）
 *
 * 为什么抽成独立模块：
 *   server/tv-channels.local.json 里的直链带**会话级签名**
 *   （SecurityKey / encrypt / timestamp，含客户端 IP 一类个人数据），
 *   源站强校验这组参数 —— 实测改 timestamp 返回 605、去掉 encrypt 返回 403。
 *   所以它必然整体失效，只能由用户本机手工更新。
 *
 *   更新这个文件有三件易错的事，都该在这里用可断言的纯函数解决：
 *   ① 手改 JSON 容易漏字段（id / name / kind / isDirect / tag 缺一不可）；
 *   ② 换 URL 时不该动其它频道；
 *   ③ 写回时必须**保持原有键序与未识别字段** —— 用户可能自己加了备注字段，
 *      一键重写整个文件会把它们抹掉。
 *
 * 之所以不放进 server/scraper.js：那里的加载路径面向**只读**，
 * 而这里的维护动作要写回文件，两者混在一起会让 scraper 变成有副作用的模块。
 */

/** 合法直链的最小形态：必须是 http(s) */
export function isHttpUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 判断一条 URL 是否带「会话签名」
 *
 * 带签名的直链会随时间整体失效（605），不带签名的（IPTV 列表、CDN 固定地址）
 * 通常能长期使用。工具据此提示用户「这条迟早要再换一次」。
 */
export function hasSessionSignature(url) {
  try {
    const u = new URL(String(url || ''));
    const keys = [...u.searchParams.keys()].map(k => k.toLowerCase());
    return keys.some(k => k === 'securitykey' || k === 'encrypt' || k === 'timestamp');
  } catch {
    return false;
  }
}

/** 频道对象的字段顺序与默认值 */
export const CHANNEL_DEFAULTS = Object.freeze({
  id: '',
  name: '',
  url: '',
  kind: 'm3u8',
  isDirect: true,
  tag: ''
});

/**
 * 规范化一个频道对象（补齐缺省字段，不改动已有值）
 * @param {object} raw
 * @returns {object|null} 缺 url 或 id 时返回 null
 */
export function normalizeChannel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = String(raw.url || '').trim();
  if (!url || !isHttpUrl(url)) return null;
  const id = String(raw.id || '').trim() || slugifyId(raw.name || url);
  return {
    ...CHANNEL_DEFAULTS,
    ...raw,
    id,
    url,
    name: String(raw.name || id).trim(),
    kind: String(raw.kind || 'm3u8'),
    isDirect: raw.isDirect !== false,
    tag: String(raw.tag || '').trim()
  };
}

/** 由名称生成一个稳定 id（用于 M3U 导入时自动命名） */
export function slugifyId(name) {
  const s = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return s || `tv-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 读取配置文件并规范化
 *
 * @param {object} parsed 已解析的 JSON
 * @returns {{channels:Array, m3uFiles:Array, extra:object}}
 *   extra = 原文件里除 channels / m3uFiles 之外的键（写回时保留）
 */
export function readConfigShape(parsed) {
  const empty = { channels: [], m3uFiles: [], extra: {} };
  if (!parsed || typeof parsed !== 'object') return empty;
  // 兼容两种形态：顶层数组（旧写法）与 { channels, m3uFiles }
  if (Array.isArray(parsed)) {
    return { channels: parsed.map(normalizeChannel).filter(Boolean), m3uFiles: [], extra: {} };
  }
  const { channels, m3uFiles, ...extra } = parsed;
  return {
    channels: (Array.isArray(channels) ? channels : []).map(normalizeChannel).filter(Boolean),
    m3uFiles: Array.isArray(m3uFiles) ? m3uFiles.filter(p => typeof p === 'string' && p.trim()) : [],
    extra
  };
}

/**
 * 写回配置文件：保持原键序，未识别字段原样保留
 *
 * @param {object} shape readConfigShape 的结果
 * @param {Array} [shape.channels]
 * @param {Array} [shape.m3uFiles]
 * @param {object} [shape.extra]
 * @returns {string} 格式化后的 JSON 文本
 */
export function serializeConfig({ channels = [], m3uFiles = [], extra = {} } = {}) {
  const out = {};
  // _readme 放最前，其余按「channels / m3uFiles / extra」的稳定顺序输出
  if (extra._readme !== undefined) out._readme = extra._readme;
  out.channels = channels.map(c => {
    const o = {};
    for (const k of Object.keys(CHANNEL_DEFAULTS)) if (c[k] !== undefined) o[k] = c[k];
    // 保留用户在频道对象上自定义的额外字段
    for (const [k, v] of Object.entries(c)) if (!(k in CHANNEL_DEFAULTS)) o[k] = v;
    return o;
  });
  if (m3uFiles.length) out.m3uFiles = m3uFiles;
  for (const [k, v] of Object.entries(extra)) {
    if (k === '_readme') continue;
    out[k] = v;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * 替换某条频道的 URL（不动其它字段与其它频道）
 *
 * @returns {{ok:boolean, channel?:object, reason?:string}}
 */
export function setChannelUrl(channels, id, newUrl) {
  const url = String(newUrl || '').trim();
  if (!isHttpUrl(url)) return { ok: false, reason: '新地址不是合法的 http(s) URL' };
  const list = Array.isArray(channels) ? channels : [];
  const idx = list.findIndex(c => c.id === id);
  if (idx < 0) return { ok: false, reason: `找不到 id 为「${id}」的频道` };
  const next = list.slice();
  next[idx] = { ...list[idx], url };
  return { ok: true, channel: next[idx], channels: next };
}

/**
 * 从 M3U 文本导入体育频道（合并进已有列表）
 *
 * 去重规则按 URL —— 同一个地址重复导入没有意义。
 * 已存在的 URL **不覆盖**：用户手工改过的签名直链不能被一次导入冲掉。
 *
 * @param {Array} channels 现有频道
 * @param {Array} imported 新解析出的频道
 * @returns {{channels:Array, added:number, skipped:number}}
 */
export function mergeImportedChannels(channels, imported) {
  const list = Array.isArray(channels) ? channels.slice() : [];
  const seen = new Set(list.map(c => c.url));
  let added = 0;
  let skipped = 0;
  for (const raw of Array.isArray(imported) ? imported : []) {
    const ch = normalizeChannel(raw);
    if (!ch) {
      skipped++;
      continue;
    }
    if (seen.has(ch.url)) {
      skipped++;
      continue;
    }
    seen.add(ch.url);
    list.push(ch);
    added++;
  }
  return { channels: list, added, skipped };
}

/**
 * 把 M3U 路径登记进配置的 m3uFiles（去重）
 */
export function addM3uFile(m3uFiles, filePath) {
  const p = String(filePath || '').trim();
  if (!p) return { m3uFiles: Array.isArray(m3uFiles) ? m3uFiles : [], added: false };
  const list = Array.isArray(m3uFiles) ? m3uFiles.slice() : [];
  if (list.includes(p)) return { m3uFiles: list, added: false };
  list.push(p);
  return { m3uFiles: list, added: true };
}

/**
 * 探测结果的展示口径
 *
 * 区分「源站说这条没了」与「本机环境挡在前面」——
 * 前者要换新签名，后者要改本机设置，处置完全不同。
 *
 * @param {boolean} ok
 * @param {string} reason
 * @returns {{label:string, tone:'ok'|'warn'|'danger', hint:string}}
 */
export function describeProbeResult(ok, reason = '') {
  const text = String(reason || '');
  if (ok) return { label: '可用', tone: 'ok', hint: '' };
  if (/605/.test(text)) {
    return {
      label: '已失效',
      tone: 'danger',
      hint: '源站返回 605 —— 签名过期，需要换一条新的直链（改 timestamp 没用，签名由源站签发）'
    };
  }
  if (/403/.test(text)) {
    return {
      label: '被拒绝',
      tone: 'danger',
      hint: '源站返回 403 —— 签名缺失或与 timestamp 不匹配，同样需要换新直链'
    };
  }
  if (/私网|回环|白名单|拦截|校验失败/.test(text)) {
    return {
      label: '被拦截',
      tone: 'warn',
      hint: '本机网络/代理策略挡住了这个地址 —— 换直链没用，要改本机设置'
    };
  }
  if (/超时|abort|超时/i.test(text)) {
    return { label: '超时', tone: 'warn', hint: '源站无响应，可能是网络慢或线路本身已下线' };
  }
  return { label: '不可用', tone: 'danger', hint: text || '源站没有响应' };
}
