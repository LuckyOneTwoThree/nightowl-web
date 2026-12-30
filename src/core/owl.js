/**
 * 应用层状态计算
 *
 * 把「数据层 + 算法引擎 + 用户偏好」串成界面直接可用的视图模型。
 *
 * 算法调用契约（PRD §7.1，违反即出错）：
 *   pickToday  → 只吃「今晚切片」（按 owlDay 过滤），**不可传全量赛程**
 *   planWeek   → 吃「本周窗口」
 *   minefield  → 吃「本周窗口」
 *   nextFocal  → 吃全量未来场次
 */

import { getFixtures, rivalries, storylines, REC_MAP, LEAGUE_ORDER, TEAM_MAP, leagueName } from '../data/index.js';
import * as E from './engine.js';
import { weekDistributionAdvice } from './narrative.js';
import { isActionable } from './actionable.js';
import { computeMatchStakes } from './stakes.js';
import { hasRevealed } from './reveal.js';
import { normalizeWeekOverrides } from './week-overrides.js';

const DAY_MS = 86400000;

function toTs(value, fallback = Date.now()) {
  const n = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function buildStakesMap(matches, allFixtures, nowTs, excludeIds = null) {
  const map = new Map();
  const standingsCache = new Map();
  for (const m of matches || []) {
    if (!m?.id) continue;
    const stakes = computeMatchStakes(m, allFixtures, { nowTs, standingsCache, excludeIds });
    if (stakes) map.set(m.id, stakes);
  }
  return map;
}

/** 一律按时间戳排序，禁用字符串比较（凌晨场次会错位） */
function byTs(a, b) {
  return E.ts(a.t) - E.ts(b.t);
}

/**
 * 该场次能否进入算法候选池
 *
 * 三条同时成立：未开赛（st='sched'）、时间已确认（非 tbd）、**且尚未结束**。
 *
 * 为什么必须显式检查"尚未结束"（这是本轮修的一个真实缺陷）：
 *   本产品是本地单机 + 手动保鲜，快照可能滞后数天；即便跑了保鲜，
 *   也总有「刚终场、比分尚未同步」的窗口期。而算法原先只按 st === 'sched' 过滤，
 *   于是这些场次以"未开赛"身份留在候选池，被当成可安排的场次。
 *   实测（2026-09-13 快照）：本周窗口 66 场里有 57 场已过开球时间，
 *   导致「本周精选」推荐了 2 场已踢完的比赛，13 条雷区预警也全是已结束的场次。
 *
 * 为什么放在应用层而不是 engine.js：
 *   engine.js 是算法的唯一权威实现，且需与原版保持 0 处偏差（回归基线）。
 *   时间有效性属于「应用层对数据的信任边界」，不是算法本身的一部分。
 */
function isPickable(m, nowTs) {
  return isActionable(m, nowTs);
}

/* ------------------------------------------------------------------ */
/* 今晚                                                                */
/* ------------------------------------------------------------------ */

export function computeTonight(nowTs, prefs, opts = {}) {
  const safeNow = toTs(nowTs);
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const followedTeams = Array.isArray(safePrefs.followedTeams) ? safePrefs.followedTeams : [];
  const followedLeagues = Array.isArray(safePrefs.followedLeagues) ? safePrefs.followedLeagues : [];
  const all = getFixtures();
  const night = E.nightOf(safeNow);
  const slice = all.filter(m => E.owlDay(m.t) === night).sort(byTs);
  const excludeIds = opts?.excludeIds || null;

  // slice 供展示（含刚终场、待录比分的场次）；算法只吃尚未结束的
  const pickable = slice.filter(m => isPickable(m, safeNow));
  const stakesById = buildStakesMap(pickable, all, safeNow, excludeIds);

  const { hero, extras } = E.pickToday(
    pickable,
    REC_MAP,
    rivalries,
    storylines,
    followedTeams,
    followedLeagues,
    E.PRODUCT_WEIGHTS,
    { stakesById }
  );

  // 无球日 / 全部 tbd → 降级为"下一场焦点战倒计时"
  let focal = null;
  if (!hero) {
    const futureSched = all.filter(m => m.st === 'sched' && !m.tbd && E.ts(m.t) > safeNow);
    const focalStakes = buildStakesMap(futureSched, all, safeNow, excludeIds);
    focal = E.nextFocal(all, REC_MAP, rivalries, storylines, followedTeams, safeNow, followedLeagues, {
      stakesById: focalStakes
    });
  }

  // 今晚的雷区场次（复用引擎，避免界面自造判据）
  const minefieldIds = new Set(
    E.minefield(pickable, REC_MAP, rivalries, storylines, followedTeams, followedLeagues, {
      stakesById
    }).map(e => e.m.id)
  );

  return { night, slice, hero, extras, focal, minefieldIds, nightState: nightStateOf(slice, safeNow) };
}

/**
 * 今晚切片的**状态计数**（不是枚举）。
 *
 * 为什么必须是计数：`hero === null` 有 4 种完全不同的真实语义——
 * 真无赛 / 全 tbd / 全已完赛 / 已过完赛时间但比分未到（`ended_pending`）。
 * 视图层此前把它一律当成「今夜无赛」，于是首屏最大的一张卡在说「今晚没球」，
 * 下方列表却列着 18 场已结束。**封闭枚举表达不了混合夜**（20 场里 18 场完赛 + 2 场待定），
 * 所以这里只给数字，文案由 `nightHeadline()` 按固定优先级派生。
 *
 * 计数口径与 `groupTonight` 完全一致（同一份 matchState 判据），
 * 保证「卡片上的数字」与「下方列表的分组」永远对得上。
 */
export function nightStateOf(slice, nowTs) {
  const list = Array.isArray(slice) ? slice : [];
  const safeNow = toTs(nowTs);
  const groups = groupTonight(list, safeNow);
  const finished = groups.finished.filter(m => E.matchState(m, safeNow) === 'finished').length;
  // 延期场次即使保留了 tbd 也不再算「待定」，否则混合夜会误报「开球时间待定」。
  const isTbd = m => m.tbd && m.st !== 'pp';
  const state = {
    total: list.length,
    live: groups.live.length,
    upcoming: groups.upcoming.filter(m => !isTbd(m)).length,
    tbd: list.filter(isTbd).length,
    finished,
    pending: groups.finished.length - finished
  };
  return state;
}

/**
 * 无 Hero 时的首屏文案（桌面 `NoMatchCard` 与手机空态共用同一套说法）。
 *
 * 优先级即顺序，写死是为了让混合夜的结果稳定、可测——不依赖 `slice.some()` 的遍历顺序。
 * `total === 0` 时才允许说「今夜无赛」。
 */
export function nightHeadline(state) {
  const s = state || {};
  const total = Number(s.total) || 0;
  if (total === 0) {
    return { title: '今夜无赛 · 好好补觉', hint: '近期暂无已排期场次，可在「偏好与数据」中检查更新。' };
  }
  const finished = Number(s.finished) || 0;
  const pending = Number(s.pending) || 0;
  const tbd = Number(s.tbd) || 0;
  const upcoming = Number(s.upcoming) || 0;

  // 1) 比分未到：踢完了但还没录进来，不能说「已结束」也不能说「无赛」。
  //    ⚠️ 只有 finished + pending === total 时才算「全部踢完」。
  //    混合夜（1 场待录 + 3 场未开赛）说成「4 场已结束」是把没踢的也算进去了。
  if (pending > 0) {
    const parts = [];
    if (finished > 0) parts.push(`${finished} 场已结束`);
    parts.push(`${pending} 场比分待录`);
    if (upcoming > 0) parts.push(`${upcoming} 场未开赛`);
    if (tbd > 0) parts.push(`${tbd} 场待定`);
    return {
      title: `今晚 ${total} 场 · ${parts.join(' · ')}`,
      hint: '比分同步稍有延迟，稍后会自动更新'
    };
  }
  // 2) 全部待定：场次存在，只是开球时间没定
  if (tbd === total) {
    return { title: `今晚 ${total} 场 · 开球时间待定`, hint: '开球时间公布后会立刻更新' };
  }
  // 3) 全部已结束
  if (finished === total) {
    return { title: `今晚 ${total} 场已结束`, hint: '点下方列表可查看比分与赛后回顾' };
  }
  // 4) 混合：已结束 + 待定
  if (finished + tbd === total) {
    return {
      title: `今晚 ${total} 场 · ${finished} 场已结束，${tbd} 场待定`,
      hint: '待定场次的开球时间公布后会立刻更新'
    };
  }
  // 5) 其它（含延期 pp 等）：给总数，不臆测原因
  return { title: `今晚 ${total} 场`, hint: '当前没有可立即观看的场次' };
}

/** Hero 展示档位（D9：阈值 15 / 5） */
export function heroTier(hero) {
  if (!hero) return 'none';
  return E.heroTierOf(hero.index);
}

/**
 * Hero 的**最终展示档位**：指数算出来的档位，压过决策条的结论。
 *
 * 为什么需要这一层：`pickToday` 按星级/指数选 Hero，而「看完会不会低于个人睡眠底线」
 * 是 decisionStrip 另算的。两者各自成立，但同屏时会打架 —— 实测 42 个有 Hero 的夜，
 * 38 夜看完越线，其中 **14 夜仍是金色「今晚焦点」**，而决策条只能给「可看可不看」。
 *
 * 规则（A1）：越线时把 highlight 降为 standard，**不降到 weak** ——
 * 它仍然是今晚最值得看的一场（这个事实没变），只是不值得给金色「值得熬」。
 * 降一档而不是两级，是为了不制造第二个极端：金色只属真正熬得起的那一夜。
 *
 * @param {object|null} hero pickToday 的 hero
 * @param {{belowFloor?: boolean}|null} strip decisionStrip 的结果
 */
export function heroDisplayTier(hero, strip) {
  const base = heroTier(hero);
  if (!hero || !strip) return base;
  return strip.belowFloor === true && base === 'highlight' ? 'standard' : base;
}

/* ------------------------------------------------------------------ */
/* 本周                                                                */
/* ------------------------------------------------------------------ */

function buildWeekDays(weekStartStr, matches) {
  const base = Date.parse(weekStartStr + 'T00:00:00Z');
  if (!Number.isFinite(base)) return [];
  const list = Array.isArray(matches) ? matches : [];
  const days = [];
  for (let i = 0; i < 7; i++) {
    const date = new Date(base + i * DAY_MS).toISOString().slice(0, 10);
    const dayMatches = list.filter(
      m => E.owlDay(m.t) === date && m.st === 'sched' && !m.tbd
    );
    const cost = dayMatches.reduce((mx, m) => Math.max(mx, E.tierOf(m).cost), 0);
    days.push({
      date,
      count: dayMatches.length,
      cost,
      // 注意：不产出 tier 字段。曾有个 `tier: sleepTier(dayMatches[0].t)`，
      // 它取的是「当天第一场」的档位，而 cost 取的是「当天最高档位」——
      // 两个口径不一致，且界面从未消费过它，属死数据兼语义陷阱。
      matches: dayMatches.sort(byTs)
    });
  }
  return days;
}

/**
 * 周计划视图（夜猫周口径）
 *
 * 周 = 7 个夜猫日（owlDay，凌晨 6 点前归前一夜），窗口、日网格、plan 共用同一锚点。
 * 此前窗口按时间戳 [周一 00:00, 下周一 00:00) 过滤、日网格按 owlDay 归组，口径分裂：
 * 周一凌晨场次在 matches 里有、7 天网格里没有（实测 2026-10-26 00:10 打开本周规划时，
 * Tonight 的 28 场一场都进不了周网格）。
 *
 * opts.weekOffset：看哪一周（整数周，正数未来、负数过去）。**只移动锚点**——
 * 可排性（isPickable）始终用真实 nowTs。手机端「下一周」此前把 nowTs 整体后移，
 * 未来周前半段被误判成历史、不进计划。
 */
export function computeWeek(nowTs, prefs, opts = {}) {
  const safeNow = toTs(nowTs);
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const followedTeams = Array.isArray(safePrefs.followedTeams) ? safePrefs.followedTeams : [];
  const followedLeagues = Array.isArray(safePrefs.followedLeagues) ? safePrefs.followedLeagues : [];
  const weekOffset = Number.isFinite(safeOpts.weekOffset) ? Math.trunc(safeOpts.weekOffset) : 0;
  const anchorTs = safeNow + weekOffset * 7 * DAY_MS;
  const night = E.nightOf(anchorTs);
  const weekStartStr = E.mondayOfWall(night);
  const dayDates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.parse(weekStartStr + 'T00:00:00Z') + i * DAY_MS);
    dayDates.push(d.toISOString().slice(0, 10));
  }
  const allFixtures = getFixtures();
  const matches = allFixtures
    .filter(m => dayDates.includes(E.owlDay(m.t)))
    .sort(byTs);

  // 周窗口内"尚未结束"的场次才进算法与风险带；
  // 已踢完但状态未同步的场次（本地单机 + 手动保鲜下很常见）不参与背包、雷区与越线判断。
  const overrides = normalizeWeekOverrides(safeOpts.overrides);
  const blockedSet = new Set(overrides.blockedNights);
  const actionableMatches = matches.filter(m => isPickable(m, safeNow));
  const stakesById = buildStakesMap(actionableMatches, allFixtures, safeNow, safeOpts.excludeIds || null);

  const plan = E.planWeek(
    actionableMatches,
    REC_MAP,
    rivalries,
    storylines,
    followedTeams,
    safePrefs.weeklyBudget,
    followedLeagues,
    {
      ...E.PRODUCT_PLAN_OPTS,
      nowTs: safeNow,
      stakesById,
      pinnedIds: overrides.pinnedIds,
      excludedIds: overrides.excludedIds,
      blockedNights: overrides.blockedNights,
    }
  );

  const mine = E.minefield(actionableMatches, REC_MAP, rivalries, storylines, followedTeams, followedLeagues, {
    stakesById
  });
  const days = buildWeekDays(weekStartStr, matches).map(d => ({ ...d, blocked: blockedSet.has(d.date) }));
  const actionableDays = buildWeekDays(weekStartStr, actionableMatches).map(d => ({ ...d, blocked: blockedSet.has(d.date) }));

  // 周度建议只基于「还能安排」的场次（且避开用户标记的禁看夜）。
  // 若沿用全周场次，会出现"建议本周注意 09-10 的重度档"而那天早已过去的情况 ——
  // 背包看未来、建议却看全周，两者口径不一致会让人怀疑结论。
  const advice = weekDistributionAdvice(actionableDays.filter(d => d.count > 0 && !d.blocked));

  return {
    weekStartStr,
    weekOffset,
    matches,
    actionableMatches,
    overrides,
    plan,
    minefield: mine,
    days,
    actionableDays,
    advice
  };
}

/* ------------------------------------------------------------------ */
/* 赛程                                                                */
/* ------------------------------------------------------------------ */

/**
 * 生成扁平「行」列表（供虚拟滚动）：日期分隔行 + 比赛行
 * 注意：这里全部场次（含 tbd / done）都要出现，与算法候选池不同。
 */
export function computeScheduleRows(nowTs, prefs, filters) {
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeFilters = filters && typeof filters === 'object' ? filters : defaultScheduleFilters();
  const leagues = Array.isArray(safeFilters.leagues) ? safeFilters.leagues : null;
  const onlyFollowed = safeFilters.onlyFollowed === true;
  const query = typeof safeFilters.query === 'string' ? safeFilters.query : '';
  const followedTeams = Array.isArray(safePrefs.followedTeams) ? safePrefs.followedTeams : [];
  const q = query.trim().toLowerCase();

  const pool = getFixtures().filter(m => {
    if (!Number.isFinite(E.ts(m.t))) return false;
    if (leagues && leagues.length && !leagues.includes(m.l)) return false;
    if (onlyFollowed) {
      const hit = followedTeams.includes(m.h) || followedTeams.includes(m.a);
      if (!hit) return false;
    }
    if (q) {
      const h = TEAM_MAP[m.h];
      const a = TEAM_MAP[m.a];
      const hay = [
        h?.zh, h?.en, a?.zh, a?.en,
        leagueName(m.l), m.id
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...pool].sort(byTs);

  // 先一次遍历统计每个夜猫日的场次，再生成行。
  // 原写法在循环内对全表 filter 求 count，是 O(n²)：1,897 场实测 67ms（优化后 0ms）。
  // 这个函数在搜索框每次键入时都会重算，那 67ms 会直接表现为输入卡顿。
  //
  // tbd 单独计数：940 场（49.6%）的开球时间是整轮占位值，把 20 场待定都算进某一天的
  // 「20 场」，会让用户以为那个凌晨有两场比赛——而它们真正散落在整轮各天。
  // 场次本身仍要出现在列表里（行内已显示 --:-- 与「待定」），只是计数要分开。
  const counts = new Map();
  const tbdCounts = new Map();
  for (const m of sorted) {
    const day = E.owlDay(m.t);
    counts.set(day, (counts.get(day) || 0) + 1);
    if (m.tbd) tbdCounts.set(day, (tbdCounts.get(day) || 0) + 1);
  }

  // 分组头按夜猫口径（owlDay），保证凌晨场次归属正确
  const rows = [];
  let lastDay = null;
  for (const m of sorted) {
    const day = E.owlDay(m.t);
    if (day !== lastDay) {
      rows.push({
        type: 'date',
        key: `d-${day}`,
        date: day,
        count: counts.get(day),
        tbdCount: tbdCounts.get(day) || 0
      });
      lastDay = day;
    }
    rows.push({ type: 'match', key: m.id, m });
  }
  return rows;
}

/** 赛程筛选的默认值 */
export function defaultScheduleFilters() {
  // date: null 表示「今天」（视图层动态解析，跨天自动跟随）；'all' 保留全季列表；
  // 其他值为具体夜猫日字符串。⚠️ 不要用 'today' 这类语义值 —— 它会被当成日期去匹配。
  return { leagues: [...LEAGUE_ORDER], onlyFollowed: false, query: '', date: null };
}

/** 每个「夜猫日」的场次统计 —— 日期条上的圆点标记用 */
export function dayCounts() {
  const counts = {};
  for (const m of getFixtures()) {
    if (m.tbd) continue;
    const d = E.owlDay(m.t);
    if (!d) continue;
    counts[d] = (counts[d] || 0) + 1;
  }
  return counts;
}

/** 相对今天偏移 n 天的夜猫日（n=0 即今天；夜猫日口径与 nightOf 一致） */
export function owlDayOffset(n, nowTs = Date.now()) {
  return E.nightOf(toTs(nowTs) + n * 86400000);
}

/**
 * 单场评估（供列表行按需取星级 / 德比名 / 指数）
 * evaluate 成本很低（20 条德比 + 8 条故事线的线性扫描），虚拟滚动下每次只算可见行。
 *
 * ⚠️ 曾经这里还有一个 INDEX_HIGHLIGHT_THRESHOLD（超阈值把行内指数点亮成金色），
 * 现已随「指数弱化」删除：全站只允许 Hero 卡与情报面板头部使用强调色，
 * 列表行、同开球逐条、备选场次的指数一律中性次级色（见 atoms.jsx 的 IndexTag）。
 * 想恢复高亮前先想清楚：一屏几十个金色数字会让「今晚之选」失去唯一性。
 */
export function evalOne(m, prefs, nowTs = Date.now(), opts = {}) {
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const safeNow = toTs(nowTs);
  const stakes =
    safeOpts.stakes !== undefined
      ? safeOpts.stakes
      : computeMatchStakes(m, safeOpts.fixtures || getFixtures(), {
          nowTs: safeNow,
          standingsCache: safeOpts.standingsCache,
          excludeIds: safeOpts.excludeIds || null
        });
  const ev = E.evaluate(
    m,
    REC_MAP,
    rivalries,
    storylines,
    Array.isArray(safePrefs.followedTeams) ? safePrefs.followedTeams : [],
    Array.isArray(safePrefs.followedLeagues) ? safePrefs.followedLeagues : [],
    { stakes }
  );
  return { ev, index: E.owlIndex(ev, m, E.PRODUCT_WEIGHTS) };
}

/** 补看窗口：只回看最近 96h（4 天），避免把整季旧赛果变成推荐噪声。
 *  ⚠️ 口径唯一出处：UI 文案（补看分区标题）与 App 层注释都以此常量为准，勿另写数字 */
export const REPLAY_WINDOW_MS = 96 * 3600000;

function parseTotalGoals(sc) {
  if (typeof sc !== 'string') return null;
  const matched = sc.trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
  return matched ? Number(matched[1]) + Number(matched[2]) : null;
}

/**
 * 最近值得补看
 *
 * 不含「今晚」已出现在赛程里的场次（由 TonightView 的已结束分区负责），
 * 只看最近 96h 内、已完赛、且至少满足一项的场次：
 *   关注球队 / 人工 replay 标记 / 看点 ≥2 星。
 * 非关注球队、非 replay 标记、非手动加入清单的 0-0 闷平自动滤出（仅限已揭晓/关闭防剧透）。
 * 防剧透下未揭晓场次不得用总进球生成 reason、排序或过滤（PRD FR-M1-04）。
 * 排序：关注球队 → replay 标记 → 星级 → 场面开放加分 → 夜猫指数 → 新鲜度。
 */
export function rankReplayPicks(matches, nowTs, prefs, limit = 3, opts = {}) {
  const list = Array.isArray(matches) ? matches : [];
  const safeNow = toTs(nowTs);
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const currentNight = E.nightOf(safeNow);
  const currentIds = new Set(
    list.filter(m => E.owlDay(m.t) === currentNight).map(m => m.id)
  );
  const manualIds = safeOpts.manualIds instanceof Set
    ? safeOpts.manualIds
    : new Set(safeOpts.manualIds || []);
  const spoilerFree =
    safeOpts.spoilerFree !== undefined ? safeOpts.spoilerFree === true : safePrefs.spoilerFree === true;
  const revealed = safeOpts.revealed || null;
  const excludeIds = safeOpts.excludeIds || null;

  const picks = [];
  for (const m of list) {
    if (!m || !E.isFinished(m) || !m.sc) continue;
    const kick = E.ts(m.t);
    if (!Number.isFinite(kick)) continue;
    const age = safeNow - kick;
    if (age < 0 || age > REPLAY_WINDOW_MS) continue;
    if (currentIds.has(m.id)) continue;

    const { ev, index } = evalOne(m, safePrefs, safeNow, {
      fixtures: list,
      excludeIds
    });
    const replayFlag = !!ev.rec?.replay;
    if (!ev.isFollowed && !replayFlag && ev.star < 2) continue;

    // 防剧透下未揭晓场次不得用总进球生成 reason/排序/过滤（PRD FR-M1-04）。
    const hidden = (spoilerFree && !hasRevealed(revealed, m.id)) || !!excludeIds?.has(m.id);
    const totalGoals = hidden ? null : parseTotalGoals(m.sc);

    if (!hidden && totalGoals === 0 && !ev.isFollowed && !replayFlag && !manualIds.has(m.id)) {
      continue;
    }

    const reason = ev.isFollowed
      ? '关注球队'
      : replayFlag
        ? '值得补看'
        : !hidden && totalGoals !== null && totalGoals >= 3
          ? '场面开放'
          : ev.rivalry
            ? '德比看点'
            : ev.star >= 3
              ? '高看点'
              : '近期赛果';
    const score =
      (ev.isFollowed ? 1000 : 0) +
      (replayFlag ? 500 : 0) +
      ev.star * 100 +
      (!hidden && totalGoals !== null && totalGoals >= 3 ? 15 : 0) +
      (hidden && ev.rivalry ? 10 : 0) +
      index +
      (age <= 24 * 3600000 ? 20 : 0);

    picks.push({ m, ev, index, reason, followed: ev.isFollowed, replayFlag, age, score });
  }

  picks.sort((a, b) => b.score - a.score || a.age - b.age);
  return picks.slice(0, Math.max(0, Number.isFinite(limit) ? Math.trunc(limit) : 0));
}

/** App 层入口：从当前 fixtures 计算最近值得补看 */
export function computeReplayPicks(nowTs, prefs, limit = 3, opts = {}) {
  return rankReplayPicks(getFixtures(), nowTs, prefs, limit, opts);
}

/** 当前进行中的场次计数（用于顶栏指示） */
export function liveCountAt(nowTs) {
  const safeNow = toTs(nowTs);
  let n = 0;
  for (const m of getFixtures()) {
    if (m.st !== 'sched' || m.tbd) continue;
    if (E.matchState(m, safeNow) === 'live') n++;
  }
  return n;
}

/** 单场状态（对界面隐藏引擎细节） */
/**
 * 同夜其他推荐（右栏模块区用）
 *
 * 今晚另外几场值得看的 —— 与「双方后续赛程」互补：
 * 一个回答「这场之后还有什么」，一个回答「今晚还有什么」。
 * 排除当前场次、tbd、已结束；按夜猫指数降序取前 limit 场。
 */
export function sameNightPicks(m, prefs, limit = 3, nowTs = Date.now(), opts = {}) {
  if (!m) return [];
  const safeNow = toTs(nowTs);
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const night = E.owlDay(m.t);
  if (!night) return [];
  const all = getFixtures();
  const standingsCache = new Map();
  const excludeIds = safeOpts.excludeIds || null;
  return all
    .filter(
      x =>
        x.id !== m.id &&
        !x.tbd &&
        E.owlDay(x.t) === night &&
        isPickable(x, safeNow)
    )
    .map(x => {
      const { ev } = evalOne(x, safePrefs, safeNow, { fixtures: all, standingsCache, excludeIds });
      return {
        m: x,
        ev,
        index: E.owlIndex(ev, x, E.PRODUCT_WEIGHTS),
        tier: E.tierOf(x)
      };
    })
    .sort((a, b) => b.index - a.index)
    .slice(0, Math.max(0, Number.isFinite(limit) ? Math.trunc(limit) : 0));
}

/**
 * 决策条的“更轻替代”候选池。
 *
 * 与同夜推荐不同：这里要回答的是“有没有更早结束的一场”，
 * 所以先按结束时间筛/排，再把指数交给 decisionStrip 的 60% 门槛判断。
 * 若沿用 sameNightPicks 的指数前 4，Hero 通常就是当晚最高分，早结束的场次天然被挤掉。
 */
export function sameNightLighterPicks(m, prefs, limit = 50, nowTs = Date.now(), opts = {}) {
  if (!m) return [];
  const safeNow = toTs(nowTs);
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const night = E.owlDay(m.t);
  const currentEnd = E.ts(m.t) + E.MATCH_DURATION_MS;
  if (!night || !Number.isFinite(currentEnd)) return [];
  const all = getFixtures();
  const standingsCache = new Map();
  const excludeIds = safeOpts.excludeIds || null;
  return all
    .filter(
      x =>
        x.id !== m.id &&
        !x.tbd &&
        E.owlDay(x.t) === night &&
        isPickable(x, safeNow)
    )
    .map(x => {
      const { ev } = evalOne(x, safePrefs, safeNow, { fixtures: all, standingsCache, excludeIds });
      return {
        m: x,
        ev,
        index: E.owlIndex(ev, x, E.PRODUCT_WEIGHTS),
        tier: E.tierOf(x),
        endTs: E.ts(x.t) + E.MATCH_DURATION_MS
      };
    })
    .filter(x => x.endTs < currentEnd)
    .sort((a, b) => a.endTs - b.endTs || b.index - a.index)
    .slice(0, Math.max(0, Number.isFinite(limit) ? Math.trunc(limit) : 0));
}

export function stateOf(m, nowTs) {
  // 延期优先于待定：pp 场次可能保留 tbd（原占位时间仍未确认），但展示上它已是延期。
  if (m?.st === 'pp') return 'pp';
  // tbd 的 t 是整轮占位时间；它没有真实开球时刻，不能推导成 live/finished。
  if (m?.tbd) return 'tbd';
  return E.matchState(m, nowTs);
}

/**
 * 双方球队在「本场之后」的赛程（右栏时间轴用）
 *
 * 直接服务核心决策：如果主队/客队几天后还有更值得看的比赛，
 * 这场就不必熬夜。排除本场自身与 tbd；只取本场开球之后、且尚未过去的场次；
 * 每队最多 limit 场。
 */
export function upcomingForTeams(m, all = getFixtures(), limit = 4, nowTs = Date.now()) {
  if (!m) return { home: [], away: [] };
  const list = Array.isArray(all) ? all : [];
  const kick = E.ts(m.t);
  const now = toTs(nowTs);
  // 「后续」从「本场开球」与「当前时间」的较晚者开始：
  // 查看历史场次时不要把已经过去的比赛继续列为“接下来”。
  const floor = Number.isFinite(kick) ? Math.max(kick, now) : now;
  const pickFor = teamId =>
    list
      .filter(
        x =>
          x.id !== m.id &&
          !x.tbd &&
          x.st === 'sched' &&
          (x.h === teamId || x.a === teamId)
      )
      .filter(x => {
        const t = E.ts(x.t);
        return !Number.isNaN(t) && t > floor;
      })
      .sort(byTs)
      .slice(0, Math.max(0, Number.isFinite(limit) ? Math.trunc(limit) : 0));
  return { home: pickFor(m.h), away: pickFor(m.a) };
}

/**
 * 今晚切片按状态分区
 *
 * 界面此前把「进行中 / 未开赛 / 已结束」混在一个列表里 —— 用户分不清当前状态，
 * 尤其刚终场、比分还没同步的那些（ended_pending）会和真正未开赛的排在一起。
 * 分区后：进行中置顶（最该看）、未开赛按时间、已结束默认折叠不占屏。
 */
export function groupTonight(slice, nowTs) {
  const list = Array.isArray(slice) ? slice : [];
  const safeNow = toTs(nowTs);
  const live = [];
  const upcoming = [];
  const finished = [];
  for (const m of list) {
    if (!m) continue;
    // tbd 的 t 是整轮占位时间，到点不等于开球；它只能留在“未开赛/待定”侧。
    if (m.tbd) {
      upcoming.push(m);
      continue;
    }
    const s = E.matchState(m, safeNow);
    if (s === 'live') live.push(m);
    else if (s === 'finished' || s === 'ended_pending') finished.push(m);
    else upcoming.push(m);
  }
  live.sort(byTs);
  upcoming.sort(byTs);
  finished.sort(byTs);
  return { live, upcoming, finished };
}

export { E as engine };

