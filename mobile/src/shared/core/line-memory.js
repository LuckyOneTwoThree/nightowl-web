/**
 * 线路成功率记忆（纯函数，桌面端本机）
 *
 * 产品口径（PRD FR-07）：
 *   · 按线路身份记录：尝试次数、成功起播次数、最近成功时间、最近失败原因；
 *   · 排序：本地成功率优先 → 最近成功时间 → 原有顺序；
 *   · 失败线路**当天降权但不禁用**，新线路始终可见；
 *   · 7 天无数据衰减回默认；
 *   · 只记本机、不跨设备，用户可清除。
 *
 * 为什么身份用「域名 + 类型」而不是线路名：
 *   聚合站的线路名会轮换（线C6 / 线A2 / 集数），而真正决定能不能看的是域名与水类型；
 *   同一域名下不同房间的可用性高度相关，按域名聚合样本量才够。
 *   同时保留 name 只作展示，不参与身份 —— 改名不该把历史清零。
 *
 * 为什么用拉普拉斯平滑而不是裸成功率：
 *   裸 1/1 = 100% 会压过 9/10 = 90%，一条只试过一次的新线路排在老黄牛前面，
 *   用户反而更容易点到没验证过的线。平滑后样本量小的线路自然回到中线附近，
 *   试得多的线路才真正体现出差异。
 */

export const LINE_MEMORY_TTL_MS = 7 * 24 * 3600000;
/** 失败降权窗口：当天失败过的线路排到后面，但不隐藏 */
export const LINE_FAIL_DEMOTE_MS = 24 * 3600000;
/** 记录条数上限，按最近使用淘汰（避免本地存储无限增长） */
export const LINE_MEMORY_LIMIT = 80;
/** 单条线路尝试次数上限，避免长期运行无限增长 */
export const LINE_MEMORY_MAX_ATTEMPTS = 1000;

/** 从线路对象取主机名；取不到返回空串（此时不参与记忆） */
export function lineHost(line) {
  try {
    return new URL(String(line?.url || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 线路身份：域名 + 媒体类型。取不到域名时返回空串（不记录） */
export function lineKey(line) {
  const host = lineHost(line);
  if (!host) return '';
  const kind = typeof line?.kind === 'string' && line.kind ? line.kind : 'other';
  return `${host}|${kind}`;
}

function isEntry(v) {
  return (
    v &&
    typeof v === 'object' &&
    Number.isFinite(v.attempts) &&
    Number.isFinite(v.successes) &&
    v.attempts >= 0 &&
    v.successes >= 0 &&
    v.successes <= v.attempts
  );
}

/**
 * 收敛任意存储内容成可计算结构；丢弃过期条目
 * @param {object} raw 本地存储读出的对象
 * @param {number} now
 * @returns {Record<string, {attempts:number, successes:number, lastOkAt:number, lastFailAt:number, lastFailReason:string}>}
 */
export function normalizeLineMemory(raw, now = Date.now()) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!isEntry(value)) continue;
    const lastOkAt = Number.isFinite(value.lastOkAt) ? value.lastOkAt : 0;
    const lastFailAt = Number.isFinite(value.lastFailAt) ? value.lastFailAt : 0;
    const touched = Math.max(lastOkAt, lastFailAt);
    // 7 天没有任何尝试记录 → 衰减回默认（直接丢弃，等价于「没有记忆」）
    if (!touched || now - touched > LINE_MEMORY_TTL_MS) continue;
    const attempts = Math.min(LINE_MEMORY_MAX_ATTEMPTS, Math.trunc(value.attempts));
    const successes = Math.min(attempts, Math.trunc(value.successes));
    out[key] = {
      attempts,
      successes,
      lastOkAt,
      lastFailAt,
      lastFailReason: typeof value.lastFailReason === 'string' ? value.lastFailReason.slice(0, 40) : ''
    };
  }
  return out;
}

/**
 * 记录一次尝试；返回新对象（不改入参）
 *
 * @param {object} memory
 * @param {object} line
 * @param {object} opts
 * @param {boolean} [opts.ok] 是否成功起播
 * @param {string} [opts.reason] 失败原因
 * @param {number} [opts.now]
 * @param {boolean} [opts.systemic] 是否为**系统性故障**（本机环境问题，而非这条线坏了）
 *
 * ⚠️ systematic=true 时**不写入线路记忆**：
 *   断网 / DNS 故障 / 代理没起 / 全域名被拦截，会让所有域名一起失败。
 *   若把它们记成「这条线失败」，一次全局故障就把整份线路记忆污染，
 *   24 小时内所有线路都沉底 —— 而真实原因（当时机器没网）早已无从追溯。
 */
export function recordLineAttempt(memory, line, { ok = false, reason = '', now = Date.now(), systemic = false } = {}) {
  const key = lineKey(line);
  if (!key) return normalizeLineMemory(memory, now);
  const base = normalizeLineMemory(memory, now);
  // 系统性故障：不动线路的记忆（成功的记录也要保留，只是不写失败）
  if (systemic && !ok) return base;
  const prev = base[key] || { attempts: 0, successes: 0, lastOkAt: 0, lastFailAt: 0, lastFailReason: '' };
  const attempts = Math.min(LINE_MEMORY_MAX_ATTEMPTS, prev.attempts + 1);
  const next = {
    attempts,
    successes: Math.min(attempts, prev.successes + (ok ? 1 : 0)),
    lastOkAt: ok ? now : prev.lastOkAt,
    lastFailAt: ok ? prev.lastFailAt : now,
    lastFailReason: ok ? '' : String(reason || '起播失败').slice(0, 40)
  };

  const merged = { ...base, [key]: next };

  // 超限时淘汰「最久没动过」的条目
  const keys = Object.keys(merged);
  if (keys.length > LINE_MEMORY_LIMIT) {
    keys
      .sort((a, b) => Math.max(merged[a].lastOkAt, merged[a].lastFailAt) - Math.max(merged[b].lastOkAt, merged[b].lastFailAt))
      .slice(0, keys.length - LINE_MEMORY_LIMIT)
      .forEach(k => delete merged[k]);
  }
  return merged;
}

/**
 * 单条线路的记忆摘要（供界面标注）
 * @returns {null | {attempts:number, successes:number, rate:number, lastOkAt:number, failedRecently:boolean, failReason:string}}
 */
export function lineMemoryFor(memory, line, now = Date.now()) {
  const key = lineKey(line);
  if (!key) return null;
  const mem = normalizeLineMemory(memory, now)[key];
  if (!mem) return null;
  const failedRecently = mem.lastFailAt > mem.lastOkAt && now - mem.lastFailAt <= LINE_FAIL_DEMOTE_MS;
  return {
    attempts: mem.attempts,
    successes: mem.successes,
    rate: mem.attempts ? mem.successes / mem.attempts : 0,
    lastOkAt: mem.lastOkAt,
    failedRecently,
    failReason: failedRecently ? mem.lastFailReason : ''
  };
}

/** 平滑成功率：样本越少越接近 0.5，避免 1/1 压过 9/10 */
function smoothedRate(mem) {
  if (!mem) return 0.5;
  return (mem.successes + 1) / (mem.attempts + 2);
}

/**
 * 画质档位排序权重（与服务端 scraper.js 的 QUALITY_RANK 保持一致）
 *
 * 为什么要在这里再排一次：服务端已经按「可用性 → 画质 → 来源偏好」排好了，
 * 但前端为了叠加「本机成功率」又整体重排了一次 —— 而且把画质维度**整个丢掉**，
 * 于是服务端算好的画质顺序在客户端被覆盖（用户本地只要有一点点线路记忆，
 * 画质排序就失效）。
 */
const QUALITY_RANK = { '4k': 6, bluray: 5, '1080p': 4, hd: 3, sd: 2 };
const QUALITY_UNKNOWN_RANK = 2;

/** 取线路的画质档位（探测失败/未探测时按未知档处理） */
export function lineQualityRank(line) {
  if (line?.probeOk === false) return -1; // 死链 / 被拦截：沉到最底
  return QUALITY_RANK[line?.probeQualityTier] ?? QUALITY_UNKNOWN_RANK;
}

/**
 * 按本地经验重排序（稳定排序，未命中记忆的线路保持原有相对顺序）
 *
 * 排序键（逐级比较）：
 *   1. 当天失败过的沉底（但仍可见）
 *   2. 探测判定不可用的沉底（死链 / 被本地拦截）
 *   3. **画质档位**（真实分辨率优先，不再被本机经验覆盖）
 *   4. 平滑成功率降序
 *   5. 最近成功时间降序
 *   6. 原有索引（保证确定性）
 *
 * @param {Array} lines 原始线路
 * @param {object} memory normalizeLineMemory 的结果
 * @param {number} now
 */
export function orderLinesByMemory(lines, memory, now = Date.now()) {
  const list = Array.isArray(lines) ? lines : [];
  const mem = normalizeLineMemory(memory, now);
  const decorated = list.map((line, index) => {
    const entry = mem[lineKey(line)] || null;
    const failedRecently =
      !!entry && entry.lastFailAt > entry.lastOkAt && now - entry.lastFailAt <= LINE_FAIL_DEMOTE_MS;
    return {
      line,
      index,
      entry,
      failedRecently,
      rate: smoothedRate(entry),
      quality: lineQualityRank(line)
    };
  });

  decorated.sort((a, b) => {
    if (a.failedRecently !== b.failedRecently) return a.failedRecently ? 1 : -1;
    if (a.quality !== b.quality) return b.quality - a.quality;
    if (a.rate !== b.rate) return b.rate - a.rate;
    const ao = a.entry?.lastOkAt || 0;
    const bo = b.entry?.lastOkAt || 0;
    if (ao !== bo) return bo - ao;
    return a.index - b.index;
  });

  return decorated.map(d => d.line);
}
