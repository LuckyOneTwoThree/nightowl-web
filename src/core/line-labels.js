/**
 * 同名线路的消歧标签（纯函数）
 *
 * 为什么需要：
 *   聚合站会给不同房间起**完全一样**的名字。实测 25 条线路里
 *   「超清 · 中文解说 (线H2)」出现 3 次，而且这 3 条的 URL 连路径都一样
 *   （pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8，只有 txSecret 查询串不同）。
 *
 *   原来的做法是「加域名尾缀」：按注册域取 gkykp —— 但这 3 条同域，
 *   于是 3 个按钮长得一模一样，用户根本分辨不出自己点的是哪条。
 *
 * 做法：分级降级取**第一个能真正区分开**的属性。
 *   ① 主机标签（gkykp）      —— 同名组内唯一时才用
 *   ② 路径末段（4558720）    —— 同域但不同房间时才用
 *   ③ 画质签名（1080p·9.1M） —— 同域同路径、只有码率不同时用（实测的 H2 三条就靠这个区分）
 *   ④ 序号（2/3）            —— 全都一样时兜底，保证一定能分开
 *
 * 分级是「整组一起判定」的：只有当该级别的取值在组内**两两不同**时才采用，
 * 否则整组下沉到下一级 —— 不能一半用主机一半用序号，那样既不一致又难看。
 */

/** 从主机名里取一个短标签（尽量取注册域） */
export function hostLabel(url) {
  try {
    const host = new URL(String(url || '')).hostname.replace(/^www\./, '');
    if (!host) return '';
    const parts = host.split('.');
    if (parts.length >= 3) return parts[parts.length - 2];
    return parts[0];
  } catch {
    return '';
  }
}

/** 取 URL 路径的最后一段有效标识（去掉扩展名） */
function pathLabel(url) {
  try {
    const p = new URL(String(url || '')).pathname;
    const seg = p.split('/').filter(Boolean).pop() || '';
    return seg.replace(/\.(m3u8|mp4|ts)$/i, '');
  } catch {
    return '';
  }
}

/** 画质签名：分辨率 + 码率（实测同名线路往往只有这一层不同） */
function qualityLabel(line) {
  const w = line?.probeWidth;
  const h = line?.probeHeight;
  const kbps = line?.probeBitrateKbps;
  const res = w && h ? `${h}p` : line?.probeQualityLabel || '';
  const rate = kbps ? `${(kbps / 1000).toFixed(1)}M` : '';
  return [res, rate].filter(Boolean).join('·');
}

/**
 * 给一组同名线路算消歧后缀
 *
 * @param {Array} lines 同名的一组线路
 * @returns {Map<string, string|null>} line.id → 后缀（null 表示不需要）
 */
function disambiguateGroup(group) {
  const levels = [
    l => hostLabel(l.url),
    l => pathLabel(l.url),
    l => qualityLabel(l),
    (l, i) => `${i + 1}/${group.length}`
  ];

  for (const level of levels) {
    const values = group.map((l, i) => String(level(l, i) || '').trim());
    // 该级别的取值必须组内两两不同且非空，否则下沉一级
    const allFilled = values.every(Boolean);
    const unique = new Set(values).size === values.length;
    if (allFilled && unique) {
      const map = new Map();
      group.forEach((l, i) => map.set(l.id, values[i]));
      return map;
    }
  }
  // 理论上到序号级一定唯一（兜底）
  const map = new Map();
  group.forEach((l, i) => map.set(l.id, `${i + 1}/${group.length}`));
  return map;
}

/**
 * 全部线路的消歧后缀
 *
 * @param {Array} lines 线路列表
 * @returns {Map<string, string|null>} line.id → 后缀（无同名冲突时为 null）
 */
export function buildLineSuffixes(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const groups = new Map();
  for (const l of list) {
    const key = l?.name || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }

  const out = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) {
      for (const l of group) out.set(l.id, null);
      continue;
    }
    for (const [id, suffix] of disambiguateGroup(group)) out.set(id, suffix);
  }
  // 列表里没出现的 id 也补一个 null，避免调用方到处判空
  for (const l of list) if (!out.has(l.id)) out.set(l.id, null);
  return out;
}
