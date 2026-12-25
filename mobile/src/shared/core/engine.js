/**
 * 夜猫看台 · 推荐引擎
 *
 * 来源：参考项目/nightowl-terrace/miniprogram/utils/engine.js（原版 499 行，CommonJS 纯函数）
 * 验证：与原版在全量 1,897 场上交叉比对 0 处偏差（见 spike/algo-baseline/BASELINE.md）
 *
 * 移植改造点（依据《开工前技术检查清单》Step 1）：
 *   1. CommonJS → ESM
 *   2. 清理 evaluate() 内的 getApp() 兜底；followedTeams / followedLeagues 改为显式传参
 *      —— 保留兜底会让 Web 端恒定落成「6 个联赛全选」，铁律一（+8）永远为 0
 *   3. 档位唯一入口改为运行时计算：tierOf(m) → sleepTier(m.t)，数据层已删除烘焙字段 s
 *   4. 权重与背包策略参数化；DEFAULT_* 供回归比对，PRODUCT_* 是交付口径
 *   5. 未移植 settlePred（盲评结算判据）与 replays（补番推荐）—— 互动玩法与补番
 *      入口已在桌面版彻底删除，留着只是死代码（replays 确认零调用后已删）。
 *
 * ⚠️ 本文件是算法的唯一权威实现。spike/algo-baseline/ 的验证脚本直接引用本文件，
 *    不得另存副本（避免判据漂移）。
 */

// ---------- 时间 ----------

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/** 北京墙钟串 → 真实时间戳。纯 UTC 算术，禁止 new Date(t) 本地解析 */
export function ts(t) {
  const m = String(t || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 8 * 3600000;
}

/**
 * "2026-08-22T03:00" → 当日分钟数
 *
 * 空串/缺 T/缺分钟一律返回 NaN，不抛 TypeError：
 * t 可能来自同步数据，格式坏掉时应该由校验拦截，而不是让整页渲染崩溃。
 */
export function parseMin(t) {
  const time = String(t || '').split('T')[1];
  if (!time) return NaN;
  const hm = time.split(':');
  const hh = Number(hm[0]);
  const mm = Number(hm[1]);
  return Number.isFinite(hh) && Number.isFinite(mm) ? hh * 60 + mm : NaN;
}

/** 共享比分解析：接受 "2-1" / "2 - 1" / "2:1" 与 [2, 1]；非法返回 null */
export function parseScore(sc) {
  if (Array.isArray(sc) && sc.length === 2) {
    const h = Number(sc[0]);
    const a = Number(sc[1]);
    if (Number.isInteger(h) && Number.isInteger(a) && h >= 0 && a >= 0) return { h, a };
    return null;
  }
  if (typeof sc !== 'string') return null;
  const matched = sc.trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
  if (!matched) return null;
  return { h: Number(matched[1]), a: Number(matched[2]) };
}

export function dateOf(t) {
  const matched = String(t ?? '').match(/^(\d{4}-\d{2}-\d{2})(?:T|$)/);
  return matched ? matched[1] : '';
}

/** 夜猫口径「展示日」：北京时间 00:00–06:00 的场次归属前一晚 */
export function owlDay(t) {
  if (!Number.isFinite(ts(t))) return '';
  const f = String(t).split('T');
  const hm = (f[1] || '00:00').split(':');
  let day = f[0];
  if (Number(hm[0]) < 6) {
    const p = day.split('-');
    const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) - 86400000);
    day = d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  return day;
}

/** 夜猫口径「今日」：设备时区无关 */
export function nightOf(now) {
  const t = (now instanceof Date) ? now.getTime() : Number(now);
  if (!Number.isFinite(t)) return '';
  let bj = new Date(t + 8 * 3600000);
  if (bj.getUTCHours() < 6) bj = new Date(bj.getTime() - 86400000);
  return bj.getUTCFullYear() + '-' + pad2(bj.getUTCMonth() + 1) + '-' + pad2(bj.getUTCDate());
}

// ---------- 睡眠成本分档（北京时间开球） ----------

export const TIERS = [
  { tier: 0, label: 'S0', cost: 0.0, zh: '零成本' },
  { tier: 1, label: 'S1', cost: 1.0, zh: '轻度' },
  { tier: 2, label: 'S2', cost: 2.5, zh: '中度' },
  { tier: 3, label: 'S3', cost: 3.5, zh: '重度' },
  { tier: 4, label: 'S4', cost: 4.5, zh: '极限' }
];

export function sleepTier(t) {
  const m = parseMin(t);
  // 时间不可解析时给最轻档（S0 零成本）而不是抛异常；validateFixtures 会在落库前拦截这类脏数据。
  if (!Number.isFinite(m)) return TIERS[0];
  if (m <= 30) return TIERS[1];            // 00:00–00:30 → S1
  if (m <= 150) return TIERS[2];           // 00:30–02:30 → S2
  if (m < 240) return TIERS[3];            // 02:30–04:00 → S3
  if (m < 420) return TIERS[4];            // 04:00–07:00 → S4
  if (m <= 22 * 60 + 30) return TIERS[0];  // 白天–22:30 → S0
  return TIERS[1];                         // 22:30–24:00 → S1
}

/** 档位唯一入口：运行时从 m.t 计算，不读数据中的静态档位字段 */
export function tierOf(match) { return sleepTier(match?.t); }

// ---------- 比赛状态 ----------

export const MATCH_DURATION_MS = 120 * 60 * 1000;

export function isFinished(m) {
  return !!m && (m.st === 'done' || m.st === 'ft');
}

/** 推导 'finished' | 'live' | 'ended_pending' | 'sched' | 'pp' */
export function matchState(m, nowTs) {
  if (!m) return 'sched';
  if (isFinished(m)) return 'finished';
  if (m.st === 'pp') return 'pp';
  const now = nowTs instanceof Date ? nowTs.getTime() : (Number.isFinite(nowTs) ? nowTs : Date.now());
  const kickTs = ts(m.t);
  if (isNaN(kickTs)) return m.st || 'sched';
  if (now < kickTs) return 'sched';
  if (now < kickTs + MATCH_DURATION_MS) return 'live';
  return 'ended_pending';
}

// ---------- 北京时区日历工具 ----------

export function bjDateStr(t) {
  const n = t instanceof Date ? t.getTime() : Number(t);
  if (!Number.isFinite(n)) return '';
  const b = new Date(n + 8 * 3600000);
  return b.getUTCFullYear() + '-' + pad2(b.getUTCMonth() + 1) + '-' + pad2(b.getUTCDate());
}

export function mondayOfWall(ds) {
  const matched = String(ds ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!matched) return '';
  const y = Number(matched[1]);
  const m = Number(matched[2]);
  const d = Number(matched[3]);
  const wall = Date.UTC(y, m - 1, d);
  const check = new Date(wall);
  if (
    !Number.isFinite(wall) ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    return '';
  }
  const wd = check.getUTCDay();
  const mon = new Date(wall - ((wd + 6) % 7) * 86400000);
  return mon.getUTCFullYear() + '-' + pad2(mon.getUTCMonth() + 1) + '-' + pad2(mon.getUTCDate());
}

export function weekStartBJ(nowTs) {
  const str = mondayOfWall(bjDateStr(nowTs));
  if (!str) return { str: '', ts: NaN };
  const f = str.split('-');
  return { str, ts: Date.UTC(Number(f[0]), Number(f[1]) - 1, Number(f[2])) - 8 * 3600000 };
}

// ---------- 权重（可标定） ----------

export const BIG_SIX = ['ARS', 'MCI', 'LIV', 'CHE', 'MUN', 'TOT'];

/** 默认值 = 原版 engine.js 的硬编码值 */
export const DEFAULT_WEIGHTS = {
  followedBonus: 25,        // 主队加成
  storyBonusKeyNode: 10,    // 故事线关键节点
  storyBonusStory: 5,       // 一般故事线节点
  leagueBonus: 8,           // 关注联赛加成（仅已选 < 6 时生效）
  watchCost: 0              // 观看占用（新增项，默认 0 = 与原版等价）
};

/**
 * 观看占用默认值（D6 标定结论）
 *
 * 背景：公式 W ÷ (1 + 睡眠成本) 让"零成本"获得乘性特权——S0 ★1 中立赛指数恒为 10.0，
 * 而凌晨主队欧冠（S4 ★★）只有 8.2，违背"指数高 = 更值得熬"的直觉。
 * 根因：模型只算睡眠成本、没算观看成本（看一场球本身要占 2 小时，与睡不睡无关）。
 * 标定依据见 spike/algo-baseline/CALIBRATION.md
 */
export const WATCH_COST = 0.5;

/**
 * 产品最终配置（D1–D9 排定结果，2026-09-12）
 *
 * 与 DEFAULT_WEIGHTS 的区别：DEFAULT_WEIGHTS 是"与原版等价"的验证基准，
 * PRODUCT_* 是**排定后实际要交付的口径**。两者并存是为了让回归比对仍然可做。
 *
 * 依据见 spike/algo-baseline/CALIBRATION.md 与 pm/决策排定与开工执行清单.md
 */
export const PRODUCT_WEIGHTS = { ...DEFAULT_WEIGHTS, watchCost: WATCH_COST };

/** 背包：数量上限 5 + 零成本场次分离（D8） */
export const PRODUCT_PLAN_OPTS = {
  weights: PRODUCT_WEIGHTS,
  maxPicks: 5,
  separateZeroCost: true
};

/** Hero 低看点分档阈值（D9）：≥高光 / ≥标准 / 否则弱化 */
export const HERO_TIERS = { highlight: 15, standard: 5 };

/** 按指数给出 Hero 展示档位 */
export function heroTierOf(index) {
  if (index >= HERO_TIERS.highlight) return 'highlight';
  if (index >= HERO_TIERS.standard) return 'standard';
  return 'weak';
}



// ---------- 星级判据 ----------

export function rivalryOf(match, rivalries) {
  if (!match) return undefined;
  return (Array.isArray(rivalries) ? rivalries : []).find(
    r => Array.isArray(r?.pair) && r.pair.indexOf(match.h) >= 0 && r.pair.indexOf(match.a) >= 0
  );
}

export function isBigSixClash(match) {
  if (!match) return false;
  return BIG_SIX.indexOf(match.h) >= 0 && BIG_SIX.indexOf(match.a) >= 0;
}

export function storylinesOf(match, storylines) {
  if (!match) return [];
  return (Array.isArray(storylines) ? storylines : []).filter(
    s => s && s.status !== 'draft' && Array.isArray(s.nodes) && s.nodes.indexOf(match.id) >= 0
  );
}

export function isKeyNode(match, storylines) {
  if (!match) return false;
  return (Array.isArray(storylines) ? storylines : []).some(
    s => Array.isArray(s?.keyNodes) && s.keyNodes.indexOf(match.id) >= 0
  );
}

/**
 * 计算一场比赛的最终星级与加成
 * 注意：followedLeagues 必须显式传入，不存在任何全局兜底
 */
export function evaluate(match, recMap, rivalries, storylines, followed, followedLeagues, opts = {}) {
  if (!match) return null;
  followed = Array.isArray(followed) ? followed : [];
  followedLeagues = Array.isArray(followedLeagues) ? followedLeagues : [];
  const rec = recMap && recMap[match.id];
  const stories = storylinesOf(match, storylines);
  const keyNode = isKeyNode(match, storylines);
  const rivalry = rivalryOf(match, rivalries);
  const stakes = opts?.stakes || opts?.stakesById?.get(match.id) || null;
  const bonuses = [];

  let base = 1;
  if (rec && rec.star) base = rec.star;
  else if (rivalry || isBigSixClash(match)) base = 3;
  else if (stories.length) base = 2;

  if (stakes?.starFloor && stakes.starFloor > base) {
    base = stakes.starFloor;
  }
  if (stakes?.label) {
    bonuses.push(stakes.label);
  }

  let star = base;
  if (keyNode && star < 3) { star = 3; bonuses.push('故事线关键节点'); }

  const isFollowed = (followed.indexOf(match.h) >= 0 || followed.indexOf(match.a) >= 0);
  if (isFollowed) {
    if (star < 2) star = 2;
    else if (star < 3) star = 3;
    bonuses.push('关注主队');
  }

  const isLeagueFollowed = (followedLeagues.indexOf(match.l) >= 0);
  if (isLeagueFollowed && followedLeagues.length < 6 && !isFollowed) {
    bonuses.push('关注联赛');
  }

  return {
    star, base, isFollowed, isLeagueFollowed,
    followedLeaguesCount: followedLeagues.length,
    stories, storyIds: stories.map(s => s.id),
    keyNode,
    rivalry: rivalry ? rivalry.zh : null,
    stakes,
    rec: rec || null,
    bonuses
  };
}

// ---------- 夜猫指数 ----------

export function storyBonus(ev, w = DEFAULT_WEIGHTS) {
  if (!ev) return 0;
  if (ev.keyNode) return w.storyBonusKeyNode;
  if (Array.isArray(ev.storyIds) && ev.storyIds.length) return w.storyBonusStory;
  return 0;
}

export function followedBonus(ev, w = DEFAULT_WEIGHTS) {
  return ev?.isFollowed ? w.followedBonus : 0;
}

/** 铁律一：仅当已选关注联赛 < 6 时给予加成 */
export function leagueBonus(ev, w = DEFAULT_WEIGHTS) {
  return ev?.isLeagueFollowed && ev.followedLeaguesCount < 6 ? w.leagueBonus : 0;
}

export function owlIndex(ev, match, w = DEFAULT_WEIGHTS) {
  if (!ev || !match) return 0;
  const watch = w.watchCost || 0;
  const weight = ev.star * 10 + storyBonus(ev, w) + followedBonus(ev, w) + leagueBonus(ev, w);
  return weight / (1 + tierOf(match).cost + watch);
}

// ---------- 今晚之选 ----------

export function pickToday(matches, recMap, rivalries, storylines, followed, followedLeagues, w = DEFAULT_WEIGHTS, opts = {}) {
  if (!Array.isArray(matches)) return { hero: null, extras: [] };
  const evs = matches
    .filter(m => m.st === 'sched' && !m.tbd)
    .map(m => {
      const ev = evaluate(m, recMap, rivalries, storylines, followed, followedLeagues, opts);
      return { m, ev, index: owlIndex(ev, m, w) };
    });

  evs.sort((x, y) => {
    if (y.ev.isFollowed !== x.ev.isFollowed) return (y.ev.isFollowed ? 1 : 0) - (x.ev.isFollowed ? 1 : 0);

    const lpx = x.ev.isLeagueFollowed ? 1 : 0;
    const lpy = y.ev.isLeagueFollowed ? 1 : 0;
    if (lpy !== lpx) {
      if (y.ev.isLeagueFollowed && y.ev.star >= 2 && x.ev.star <= 2) return 1;
      if (x.ev.isLeagueFollowed && x.ev.star >= 2 && y.ev.star <= 2) return -1;
    }

    if (y.ev.star !== x.ev.star) return y.ev.star - x.ev.star;

    const cx = tierOf(x.m).cost, cy = tierOf(y.m).cost;
    if (cx !== cy) return cx - cy;

    const sx = storyBonus(x.ev, w), sy = storyBonus(y.ev, w);
    if (sy !== sx) return sy - sx;

    return y.index - x.index;
  });

  return {
    hero: evs[0] || null,
    extras: evs.slice(1).filter(e => e.ev.star >= 2)
  };
}

// ---------- 0-1 背包 ----------

/** 二维 DP，勿改一维滚动数组（pick 标记会被覆盖，无法回溯） */
export function knapsack(entries, budgetHours, w = DEFAULT_WEIGHTS, capRatio = 1) {
  if (!Array.isArray(entries)) return [];
  const safeBudget = Number.isFinite(budgetHours) ? Math.max(0, budgetHours) : 0;
  const cap = Math.round(safeBudget * 2);
  let pool = entries;
  if (capRatio < 1) {
    const maxWt = capRatio * cap;
    pool = entries.filter(e => Math.round(tierOf(e.m).cost * 2) <= maxWt);
  }
  const n = pool.length;
  const val = pool.map(e => Math.round(e.index * 10));
  const wt = pool.map(e => Math.round(tierOf(e.m).cost * 2));

  const dp = [];
  for (let i = 0; i <= n; i++) {
    dp[i] = [];
    for (let x = 0; x <= cap; x++) dp[i][x] = 0;
  }
  for (let i = 1; i <= n; i++) {
    for (let x = 0; x <= cap; x++) {
      dp[i][x] = dp[i - 1][x];
      if (wt[i - 1] <= x && dp[i - 1][x - wt[i - 1]] + val[i - 1] > dp[i][x]) {
        dp[i][x] = dp[i - 1][x - wt[i - 1]] + val[i - 1];
      }
    }
  }
  const chosen = [];
  let x = cap;
  for (let i = n; i >= 1; i--) {
    if (dp[i][x] !== dp[i - 1][x]) {
      chosen.unshift(pool[i - 1]);
      x -= wt[i - 1];
    }
  }
  return chosen;
}

/**
 * 观看互斥判据：观看区间 [kick, kick+120min) 重叠即「同一时间只能看一场」。
 *
 * 为什么需要：精选的语义是「最多能看哪几场」（可执行计划，见 README 与 PLAN_HINT），
 * 不是「值得看的候选清单」。此前只约束预算与数量，同一时刻开球的多场会被同时选中
 * 并把睡眠成本相加（实测 4 场 23:00 同开球 → used=4h，实际只能看 1 场）。
 * 120 分钟是完赛近似（matchState 同一口径），不是观赛占用上限；
 * 加时/点球的赛事若接入需另行标定。
 */
export function exclusiveMatches(a, b) {
  if (!a || !b) return false;
  const sa = ts(a.t), sb = ts(b.t);
  if (isNaN(sa) || isNaN(sb)) return false;
  return sa < sb + MATCH_DURATION_MS && sb < sa + MATCH_DURATION_MS;
}

/**
 * 带**数量上限 + 观看互斥**的 0-1 背包（D8 修复 + P0 冲突约束）
 *
 * 为什么需要：原版背包重量 = 睡眠成本 × 2，S0 场次成本 0 → 重量 0 → 不消耗容量，
 * 于是当周全部零成本场次被一次装入（实测周预算 1.0h 也返回 20 场）。
 * 这里把「预算」与「场次数量」作为两个独立约束；再加第三条约束：
 * 入选场次的观看区间两两不重叠（加权区间调度，DP[i][c][x] 按结束时间转移）。
 */
export function knapsackLimited(entries, budgetHours, w = DEFAULT_WEIGHTS, maxCount = 5, opts = {}) {
  if (!Array.isArray(entries)) return [];
  /**
   * `followedBonusVal`：字典序择优化。
   *
   * planWeek 的产品承诺是「先保住关注球队，再在剩下的额度里取最优」。
   * 旧实现用「先贪心塞followed、再对中立场次背包」来表达这条承诺，代价是
   * **两段各自最优 ≠ 全局最优**（实测 84 个「周×预算」组合里 6 个次优，
   * 其中两例的最优解同样是关注球队的场次，只是更便宜、指数更高）。
   *
   * 改成「价值 + 常数加成」的单次 DP：只要加成大于任何可行解的价值总和，
   * 最大化价值就等价于「先最大化关注场次数、再最大化价值」—— 数学上是同一个解，
   * 但只跑一次 DP，不会再出现两段拼接的次优。
   */
  const followedBonusVal = Number(opts.followedBonusVal) || 0;
  const safeBudget = Number.isFinite(budgetHours) ? Math.max(0, budgetHours) : 0;
  const cap = Math.round(safeBudget * 2);
  const n = entries.length;
  const safeMaxCount = Number.isFinite(maxCount) ? Math.max(0, Math.trunc(maxCount)) : 0;
  const K = Math.min(safeMaxCount, n);
  const NEG = -1e9;

  // 按结束时间排序（同结束按开始、再按 id，保证确定性）
  const items = entries.map(e => ({
    e,
    s: ts(e.m.t),
    f: ts(e.m.t) + MATCH_DURATION_MS,
    val: Math.round(e.index * 10) + (followedBonusVal && e.ev?.isFollowed ? followedBonusVal : 0),
    wt: Math.round(tierOf(e.m).cost * 2)
  })).sort((a, b) => (a.f - b.f) || (a.s - b.s) || String(a.e.m.id).localeCompare(String(b.e.m.id)));

  // p[i] = 前 i 项里、在第 i 项开始前已结束的项数（加权区间调度的转移点）
  const p = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    let j = i - 1;
    while (j >= 1 && items[j - 1].f > items[i - 1].s) j--;
    p[i] = j;
  }

  // DP[i][c][x] = 前 i 项里选 c 场、重量 x 的最优价值（二维 DP 勿改一维滚动：pick 回溯会被覆盖）
  const dp = [];
  for (let i = 0; i <= n; i++) {
    dp[i] = [];
    for (let c = 0; c <= K; c++) dp[i][c] = new Array(cap + 1).fill(NEG);
  }
  dp[0][0][0] = 0;

  for (let i = 1; i <= n; i++) {
    for (let c = 0; c <= K; c++) {
      for (let x = 0; x <= cap; x++) {
        let best = dp[i - 1][c][x];
        const it = items[i - 1];
        if (c > 0 && it.wt <= x) {
          const prev = dp[p[i]][c - 1][x - it.wt];
          if (prev > NEG / 2 && prev + it.val > best) best = prev + it.val;
        }
        dp[i][c][x] = best;
      }
    }
  }

  let bestVal = NEG, bestC = 0, bestX = 0;
  for (let c = 0; c <= K; c++) {
    for (let x = 0; x <= cap; x++) {
      if (dp[n][c][x] > bestVal) { bestVal = dp[n][c][x]; bestC = c; bestX = x; }
    }
  }

  const chosen = [];
  let i = n, c = bestC, x = bestX;
  while (i > 0 && c > 0) {
    if (dp[i][c][x] !== dp[i - 1][c][x]) {
      chosen.unshift(items[i - 1].e);
      x -= items[i - 1].wt;
      c -= 1;
      i = p[i];
    } else {
      i -= 1;
    }
  }
  return chosen;
}

/**
 * 只做观看互斥的加权区间调度（不设数量上限）。
 *
 * 为什么不用 knapsackLimited(..., maxCount = entries.length)：
 * 零成本场次的产品口径是「不占预算、不占名额」，而 LIMITED 的语义仍是背包名额；
 * 用 entries.length 只是把上限抬到恰好够用，后续一改条目数量就会重新截断。
 *
 * 对零成本池求加权区间最优解：每个时段最多一场，最大化夜猫指数之和。
 * 单场成本不进入预算约束（成本为 0），因此这里只需要时间互斥和总权重最大。
 */
export function intervalSchedule(entries, w = DEFAULT_WEIGHTS) {
  if (!Array.isArray(entries) || !entries.length) return [];

  const items = entries.map(e => ({
    e,
    s: ts(e.m.t),
    f: ts(e.m.t) + MATCH_DURATION_MS,
    val: Math.round(e.index * 10)
  })).sort((a, b) => (a.f - b.f) || (a.s - b.s) || String(a.e.m.id).localeCompare(String(b.e.m.id)));

  // p[i] = 前 i 个候选里，与第 i 个不相交的最后一个候选的 1-based 位置
  const p = new Array(items.length + 1).fill(0);
  for (let i = 1; i <= items.length; i++) {
    let j = i - 1;
    while (j >= 1 && items[j - 1].f > items[i - 1].s) j--;
    p[i] = j;
  }

  const dp = new Array(items.length + 1).fill(0);
  for (let i = 1; i <= items.length; i++) {
    const take = dp[p[i]] + items[i - 1].val;
    dp[i] = Math.max(dp[i - 1], take);
  }

  const chosen = [];
  let i = items.length;
  while (i > 0) {
    if (dp[i] !== dp[i - 1]) {
      chosen.unshift(items[i - 1].e);
      i = p[i];
    } else {
      i -= 1;
    }
  }
  return chosen;
}

/**
 * 周计划（可执行观赛计划，不是候选清单）
 *
 * 语义依据：README「算出「最多能看哪几场」的最优组合」+ PLAN_HINT「本周可安排的场次上限」。
 * 因此入选集合必须满足三条约束：**预算内、数量上限内、观看区间两两不重叠**。
 *
 * opts.nowTs：时间基准。
 *   传数字 → 以它为准剔除「已结束」场次（kick + 120min ≤ nowTs，含比分未同步的假 sched）；
 *   传 null → 显式关闭时间过滤（spike 历史回放 / 标定脚本专用）；
 *   不传   → 默认 Date.now()（安全默认：调用方忘传也不会把已踢完的场次当可安排）。
 */
export function planWeek(matches, recMap, rivalries, storylines, followed, budget, followedLeagues, opts = {}) {
  matches = Array.isArray(matches) ? matches : [];
  opts = opts && typeof opts === 'object' ? opts : {};
  const w = opts.weights || DEFAULT_WEIGHTS;
  const capRatio = opts.knapsackCapRatio == null ? 1 : opts.knapsackCapRatio;
  // ⚠️ opts.followedSoftGuarantee 从未接线：原设计是「关注球队软保底」（预算再紧也塞一场主队），
  //    本仓没有实现。保留这条注释是为了让下一个读到这里的人知道它不是「实现漏了读」，
  //    而是**产品上还没决定要不要**——spike 的 A/B 对照里那一列实际只差 knapsackCapRatio。
  const maxPicks = opts.maxPicks == null ? Infinity : opts.maxPicks;   // D8：数量上限
  const separateZero = !!opts.separateZeroCost;                        // D8：S0 场次分离
  const nowTs = opts.nowTs === null ? null
    : (Number.isFinite(opts.nowTs) ? opts.nowTs : Date.now());

  // ⚠️ 不能用 `budget || 4.0`：0 是**合法意图**（"本周一点都不熬"），但它 falsy，
  //    会被静默改成 4.0 —— 结果是滑杆拖到 0 又弹回 4，而偏好里存的其实还是 0，
  //    界面与存储各说各话。只对「非有限数」回落默认值。
  budget = typeof budget === 'number' && Number.isFinite(budget) ? Math.max(0, budget) : 4.0;

  const eligible = matches.filter(m => {
    if (!m || m.st !== 'sched' || m.tbd) return false;
    if (!Number.isFinite(ts(m.t))) return false;
    if (nowTs != null) {
      const kick = ts(m.t);
      if (!isNaN(kick) && nowTs >= kick + MATCH_DURATION_MS) return false; // 已结束（含未同步的假 sched）
    }
    return true;
  });
  const isZero = (m) => tierOf(m).cost === 0;

  const build = (list) => list
    .map(m => {
      const ev = evaluate(m, recMap, rivalries, storylines, followed, followedLeagues, opts);
      return { m, ev, index: owlIndex(ev, m, w) };
    })
    .sort((a, b) => b.index - a.index);

  // 分离零成本场次（它们在原版背包里重量为 0，会污染结果）
  const zeroPool = separateZero ? eligible.filter(isZero) : [];
  const pool = separateZero ? eligible.filter(m => !isZero(m)) : eligible;

  const evs = build(pool);
  const zeroEvs = build(zeroPool);

  // 二选一判据（同开球 / 区间重叠时只能看一场，必须确定性地给出「给谁」）：
  // 关注球队 > 星级 > 故事线加成 > 夜猫指数 > id（前四项全部相同时按 id 决出，保证两次结果一致）
  const cmpPref = (a, b) => {
    if (b.ev.isFollowed !== a.ev.isFollowed) return (b.ev.isFollowed ? 1 : 0) - (a.ev.isFollowed ? 1 : 0);
    if (b.ev.star !== a.ev.star) return b.ev.star - a.ev.star;
    const sa = storyBonus(a.ev, w), sb = storyBonus(b.ev, w);
    if (sb !== sa) return sb - sa;
    if (b.index !== a.index) return b.index - a.index;
    return String(a.m.id).localeCompare(String(b.m.id));
  };

  /**
   * 单次字典序 DP（B2）。
   *
   * 旧实现：先把关注球队贪心塞满，再对中立场次背包 —— 两段各自最优不等于全局最优，
   * 而且预填充按「星级 > 故事线 > 指数」排序，会让名气大的挤掉指数更高的（实测有）。
   * 现在把「关注球队」编码成价值加成交给同一次 DP，承诺不变（主队仍优先），
   * 但解是全局最优的：先最大化主队场次数，再在剩余额度里最大化价值。
   */
  const FOLLOWED_BONUS_VAL = 1e6; // 远大于任何可行解的价值总和（5 项 × 数百）
  const pinnedSet = new Set(Array.isArray(opts.pinnedIds) ? opts.pinnedIds : []);
  const excludedSet = new Set(
    (Array.isArray(opts.excludedIds) ? opts.excludedIds : []).filter(id => !pinnedSet.has(id))
  );
  const blockedSet = new Set(Array.isArray(opts.blockedNights) ? opts.blockedNights : []);

  const pinnedPool = pinnedSet.size
    ? evs.concat(zeroEvs).filter(e => pinnedSet.has(e.m.id)).sort(cmpPref)
    : [];
  const pinnedBest = [];
  for (const e of pinnedPool) {
    if (pinnedBest.some(b => exclusiveMatches(b.m, e.m))) continue;
    pinnedBest.push(e);
  }
  const pinnedCost = pinnedBest.reduce((s, e) => s + tierOf(e.m).cost, 0);
  const remBudget = Math.max(0, budget - pinnedCost);

  const candidates = (capRatio >= 1 ? evs : evs.filter(e => tierOf(e.m).cost <= capRatio * budget))
    .filter(e => !pinnedSet.has(e.m.id))
    .filter(e => !excludedSet.has(e.m.id))
    .filter(e => !blockedSet.has(owlDay(e.m.t)))
    .filter(e => !pinnedBest.some(b => exclusiveMatches(b.m, e.m)));
  const remPickCap = Number.isFinite(maxPicks)
    ? Math.max(0, maxPicks - pinnedBest.length)
    : candidates.length;

  const autoBest = candidates.length && remPickCap > 0
    ? knapsackLimited(candidates, remBudget, w, remPickCap, { followedBonusVal: FOLLOWED_BONUS_VAL })
    : [];
  let best = [...pinnedBest, ...autoBest];

  // 「本周精选」是观赛计划，按开球时间排序；关注球队优先只影响入选，不改变计划顺序。
  // （否则周一凌晨场会排在周六晚场之前，用户会把计划读成倒序。）
  best.sort((a, b) => ts(a.m.t) - ts(b.m.t) || String(a.m.id).localeCompare(String(b.m.id)));

  const bestIds = {};
  best.forEach(e => { bestIds[e.m.id] = true; });
  const alt = evs
    .filter(e => !bestIds[e.m.id])
    .filter(e => !excludedSet.has(e.m.id))
    .filter(e => !blockedSet.has(owlDay(e.m.t)))
    .filter(e => !best.some(b => exclusiveMatches(b.m, e.m)))
    .slice(0, 3);

  // 「零成本顺带」也是一份可执行计划：既不能和精选同时看，组内也不能同时看。
  // 零成本只说明不占睡眠预算，不说明可以在同一时段看多场。
  const zeroExecutablePool = zeroEvs
    .filter(e => !bestIds[e.m.id])
    .filter(e => !excludedSet.has(e.m.id))
    .filter(e => !blockedSet.has(owlDay(e.m.t)))
    .filter(e => !best.some(b => exclusiveMatches(b.m, e.m)));
  const zeroList = intervalSchedule(zeroExecutablePool, w);

  // 同开球组（≥2 场，含零成本）：供界面标注「同时开球 · 只能看一场」。
  // chosen = 组内实际入选 best 的条目；无入选时为组内推荐（二选一判据），不静默丢掉落选方。
  const byKick = new Map();
  evs.concat(zeroEvs).forEach(e => {
    const k = e.m.t;
    if (!byKick.has(k)) byKick.set(k, []);
    byKick.get(k).push(e);
  });
  const kickoffGroups = [];
  for (const [t, list] of byKick) {
    if (list.length < 2) continue;
    const entries = [...list].sort(cmpPref);
    const fallbackChosen = entries.find(
      e => !excludedSet.has(e.m.id) && !blockedSet.has(owlDay(e.m.t))
    ) || entries[0];
    kickoffGroups.push({ t, entries, chosen: entries.find(e => bestIds[e.m.id]) || fallbackChosen });
  }
  kickoffGroups.sort((a, b) => ts(a.t) - ts(b.t));

  // 已用 = 入选场次档位成本之和。入选集合经互斥约束两两不重叠，每场都真实可看、
  // 各自独立计睡眠成本 —— 该值同时等于「同组取最大」口径（每组至多一场），不再对互斥场次重复累加。
  const usedCost = best.reduce((s, e) => s + tierOf(e.m).cost, 0);
  const overBudgetHours = Math.max(0, Math.round((usedCost - budget) * 10) / 10);

  return {
    best,
    alt,
    budget,
    used: usedCost,
    overBudgetHours,
    pinnedIds: pinnedBest.map(e => e.m.id),
    pinnedCount: pinnedBest.length,
    blockedNights: [...blockedSet],
    evs,
    zeroList,
    zeroCount: zeroList.length,
    // 原始零成本候选池（含与精选冲突的场次）。仅用于候选完整性测试与后续浏览；
    // zeroList 才是可执行计划。勿把 zeroPool 直接接到「顺带」列表。
    zeroPool: zeroEvs,
    kickoffGroups
  };
}

// ---------- 雷区预警 ----------

export function minefield(matches, recMap, rivalries, storylines, followed, followedLeagues, opts = {}) {
  if (!Array.isArray(matches)) return [];
  return matches
    .filter(m => m.st === 'sched' && !m.tbd)
    .map(m => ({ m, ev: evaluate(m, recMap, rivalries, storylines, followed, followedLeagues, opts) }))
    .filter(e => {
      const cost = tierOf(e.m).cost;
      if (cost >= 3.5 && e.ev.star <= 1 && e.ev.storyIds.length === 0) return true;
      if (!e.ev.isLeagueFollowed && cost >= 2.5 && e.ev.star <= 1 && e.ev.storyIds.length === 0) return true;
      return false;
    })
    .map(e => {
      if (!e.ev.isLeagueFollowed) {
        e.reason = '非关注联赛 · ' + tierOf(e.m).label + ' 档看点有限，建议睡觉养生';
      } else {
        e.reason = '凌晨 ' + tierOf(e.m).label + ' 档，看点有限，建议睡觉';
      }
      return e;
    });
}

// ---------- 下一场焦点战 ----------

export function nextFocal(matches, recMap, rivalries, storylines, followed, nowTs, followedLeagues, opts = {}) {
  if (!Array.isArray(matches)) return null;
  const now = Number.isFinite(nowTs) ? nowTs : Date.now();
  const future = matches
    .filter(m => m && m.st === 'sched' && !m.tbd && ts(m.t) > now)
    .map(m => ({ m, ev: evaluate(m, recMap, rivalries, storylines, followed, followedLeagues, opts) }))
    .sort((a, b) => {
      if (b.ev.isLeagueFollowed !== a.ev.isLeagueFollowed && b.ev.star === a.ev.star) {
        return (b.ev.isLeagueFollowed ? 1 : 0) - (a.ev.isLeagueFollowed ? 1 : 0);
      }
      if (b.ev.star !== a.ev.star) return b.ev.star - a.ev.star;
      return ts(a.m.t) - ts(b.m.t);
    });
  return future[0] || null;
}

// ---------- 倒计时 ----------

export function countdown(targetTs, nowTs) {
  const diff = Math.max(0, targetTs - nowTs);
  return {
    d: Math.floor(diff / 86400000),
    h: Math.floor((diff % 86400000) / 3600000),
    m: Math.floor((diff % 3600000) / 60000),
    s: Math.floor((diff % 60000) / 1000),
    over: diff <= 0
  };
}
