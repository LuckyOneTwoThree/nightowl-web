/**
 * 起播失败的归因：这条线坏了，还是本机环境坏了？
 *
 * 为什么需要：
 *   线路记忆按「域名 + 类型」聚合，一���失败就沉底 24 小时。
 *   如果失败其实是**本机环境**造成的（断网、DNS 挂了、代理服务没起、
 *   所有域名都被本地策略拦截、线路编码本机解不了），
 *   那么所有域名会被一起标成「本次失败」—— 一次全局故障就把整份线路记忆污染。
 *   第二天网络好了，用户打开应用却发现所有线路都沉在底下，
 *   而真正的原因（当时机器没网）早已无从追溯。
 *
 * 归因分两类：
 *   · line  —— 这条流本身的问题（源站 404 / 非 HLS / 分片加载失败 / 解码失败）
 *   · system —— 本机环境的问题（网络不可达 / 代理不可用 / 被本地策略拦截 / 编码不支持）
 * 只有 line 类才写进线路成功率记忆。
 */

/** 本机环境问题的特征词 */
const SYSTEM_PATTERNS = [
  '网络不可达',
  '网络错误',
  '无法连接',
  '连接失败',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NETWORK_CHANGED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  '本地代理不可用',
  '本地服务',
  '本地代理未授权',
  '被拦截',
  '白名单',
  '私网',
  '回环',
  '无法解码',
  '不支持该线路',
  '编码格式',
  '系统解码器',
  '代理拒绝'
];

/** 明确是「这条流本身」问题的特征词（优先级高于系统词） */
const LINE_PATTERNS = [
  'HTTP 404',
  'HTTP 403',
  'HTTP 410',
  'HTTP 5',
  '非 HLS',
  '源站不可用',
  '已失效',
  '清单加载失败',
  '分片加载失败',
  '分片加载超时',
  '密钥',
  '解密'
];

/**
 * 取主机名（失败归因用：不同主机才算「不同源站」）
 */
export function safeHost(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 按失败原因文本归因
 *
 * @param {string} message 失败原因
 * @returns {'line'|'system'}
 */
export function classifyFailureReason(message) {
  const text = String(message || '');
  if (!text) return 'line';
  // 线路特征优先：一条错误里若同时出现「代理」与「HTTP 404」，
  // 真正的原因是源站返回 404，而不是本机代理。
  for (const p of LINE_PATTERNS) {
    if (text.includes(p)) return 'line';
  }
  for (const p of SYSTEM_PATTERNS) {
    if (text.includes(p)) return 'system';
  }
  return 'line';
}

/**
 * 多个不同域名在短时间内集体失败 → 判定为系统性故障
 *
 * 单条线的失败可能是它自己坏了；但**不同域名**在几秒内一起失败，
 * 基本只能是本机环境（断网 / DNS / 代理）的问题。
 *
 * @param {Array<{host:string, at:number}>} recentFailures 最近失败记录
 * @param {object} [opts]
 * @param {number} [opts.windowMs] 时间窗，默认 90 秒
 * @param {number} [opts.minDistinctHosts] 至少多少个不同域名，默认 2
 * @param {number} [opts.now]
 * @returns {boolean}
 */
export function isSystemicFailure(recentFailures, opts = {}) {
  const windowMs = opts.windowMs ?? 90_000;
  const minDistinctHosts = opts.minDistinctHosts ?? 2;
  const now = opts.now ?? Date.now();
  const recent = (recentFailures || []).filter(f => f && now - f.at <= windowMs);
  const hosts = new Set(recent.map(f => f.host).filter(Boolean));
  return hosts.size >= minDistinctHosts;
}
