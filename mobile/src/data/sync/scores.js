/**
 * 数据保鲜：把多源比分数据折算成本地 fixtures 的补丁
 *
 * 为什么必须有：本产品赛程是**动态数据**。
 *   · 全季 1,023 场（53.9%）的开球时间是占位值，官方提前 2–4 周才公布
 *   · 每日产生新的完赛比分
 *   不做保鲜，过半场次的时间与比分永久失真。
 *
 * 数据来源：`server/sources/` 的多源适配层（ESPN 主源 + openfootball 副源），
 *          按优先级合并后交给本模块折算。
 *
 * 铁律（PRD FR-D-01）：**`st` 落库取值域只允许 `sched` / `done` / `pp`**
 *   进行中（live）**一律不落库**——由 `matchState()` 从时间推导。
 *   若写入 `live`，`pickToday` / `planWeek` / `minefield` 的 `st === 'sched'` 硬过滤
 *   会把正在进行的焦点战排除，Hero 卡会在开球那一刻消失。
 */

import { ts, MATCH_DURATION_MS } from '../../shared/core/engine.js';
import { fetchAllEvents, mergeEvents, DEFAULT_ORDER } from './sources.js';

export const ALLOWED_ST = ['sched', 'done', 'pp'];

/** 单场最多允许的匹配时间偏差（天）——超过则视为不同场次，拒绝匹配 */
export const MATCH_WINDOW_DAYS = 4;

/**
 * 增量查询的扩窗边界（天）。
 * 与桌面 server/data-store.js 的 SYNC_WINDOW_DAYS 同义，改一处必须改两处
 * （本文件是手抄分支，由 scripts/verify-pipeline.mjs 监视差异）。
 */
const SYNC_WINDOW_DAYS = 14;

/**
 * 改期识别的最大跨度（天）
 *
 * 4 天窗口是为了防止「同对阵不同场次」被错配。但联赛确实存在整场改期
 * （实测 Levante vs Athletic：本地占位 09-17，官方改到 10-22，差 34.9 天）。
 * 仅当「同联赛同主客对阵唯一、本地仍未赛且无比分、上游时间可信」时放宽到 60 天；
 * 其余情况仍按 4 天拒绝，宁可漏配也不静默改错。
 */
export const RESCHEDULE_WINDOW_DAYS = 60;

/**
 * 赛季覆盖的月份（欧洲主流联赛口径：8 月 — 次年 5 月）
 *
 * 由赛季串派生，不再把 `2027-05` 硬编码进逻辑：
 * 2026-27 → 202608…202612 + 202701…202705，共 10 个月。
 *
 * @param {string} season 形如 '2026-27'
 * @returns {string[]} YYYYMM 列表；赛季串非法时返回空数组
 */
export function seasonMonths(season = '2026-27') {
  const m = String(season || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return [];

  const startYear = Number(m[1]);
  const endYear = startYear + 1;
  // 赛季串必须连续：2026-27 合法，2026-28 视为配置错误，不猜
  if (Number(m[2]) !== endYear % 100) return [];

  const pad = n => String(n).padStart(2, '0');
  const out = [];
  for (let month = 8; month <= 12; month++) out.push(`${startYear}${pad(month)}`);
  for (let month = 1; month <= 5; month++) out.push(`${endYear}${pad(month)}`);
  return out;
}

/**
 * 智能活跃同步月份：
 * 完赛比分与即时改期主要发生于「历史已开球但未录入」或「当前/近期 7 天内」的比赛月份。
 * 避免盲目扫描全季 9 个月（54 次请求），将常态同步请求压缩至 1~2 个月（8 秒极速完成）。
 */
export function activeSyncMonths(fixtures = [], nowTs = Date.now()) {
  const months = new Set();
  const d = new Date(nowTs);
  const curY = d.getUTCFullYear();
  const curM = d.getUTCMonth() + 1;
  const pad = n => String(n).padStart(2, '0');

  // 当前月
  months.add(`${curY}${pad(curM)}`);

  // 上个月
  let prevY = curY;
  let prevM = curM - 1;
  if (prevM < 1) {
    prevM = 12;
    prevY--;
  }
  months.add(`${prevY}${pad(prevM)}`);

  // 扫描 fixtures 中确有过去未完赛或近期 7 天开球的场次所属月份
  const future7Days = nowTs + 7 * 86400000;
  for (const m of fixtures) {
    const t = ts(m.t);
    if (Number.isNaN(t)) continue;
    if (m.st === 'sched' && (t < nowTs || t <= future7Days)) {
      const matchDate = new Date(t);
      const ym = `${matchDate.getUTCFullYear()}${pad(matchDate.getUTCMonth() + 1)}`;
      months.add(ym);
    }
  }

  return Array.from(months).sort();
}

/**
 * tbd（开球时间待定）场次的查询日期展开半径
 *
 * 为什么必须展开：tbd 场次的时间是**整轮共用的占位值**（实测 108/108 个 tbd 轮次
 * 整轮同一个占位时间，如德甲第 5 轮 9 场全是「2026-10-11T02:00」），
 * 但一轮实际跨周五 / 周六 / 周日**三个不同的日子**。ESPN 按精确日期查询，
 * 只查占位日就会漏掉其余日子的场次 —— 它们会永久停在 tbd，
 * 开球后表现为「待录比分 → 上游未提供」。
 *
 * 占位日通常是该轮的某一天，±3 天足以覆盖一整轮的全部日期。
 * 代价：每个进入同步窗口的 tbd 轮从 1 次请求变 7 次，
 * 但同一时刻进入 48h 窗口的 tbd 轮通常只有 1~2 个，增量可接受。
 */
const TBD_EXPAND_DAYS = 3;

/** 存在 stale tbd 时，自动把「tbd 展开闸门」放宽到这么多天（不直接加请求，只放开回看窗口） */
const STALE_TBD_SWEEP_DAYS = 60;

/**
 * 占位日已过、却仍是 tbd 的场次 —— 「补查盲区」的判据。
 *
 * `activeSyncTargets` 里两条分支对这类场次**交集为空**：分支 A（已开球缺分）排除 tbd，
 * 分支 B（tbd 展开）有 `t >= now - tbdFloorDays` 守卫，占位日一过就永不回看。
 * 而外层 `add(t)` 无条件执行 —— 于是占位日照查、真实比赛日永不进 targets，
 * 界面永远停在「待定」，而上游明明已经有比分。
 */
export function staleTbdMatches(fixtures = [], now = Date.now(), days = TBD_EXPAND_DAYS) {
  const floor = now - Math.max(0, days) * 86400000;
  return (fixtures || []).filter(m => {
    if (!m || m.tbd !== true || m.st !== 'sched') return false;
    const t = ts(m.t);
    return Number.isFinite(t) && t < floor;
  });
}

/** 只有存在 stale tbd 时才自动放宽回看窗口；干净时与旧行为完全一致（0 额外请求） */
export function autoBackfillDays(fixtures = [], backfillDays = 0, now = Date.now()) {
  const explicit = Math.max(0, Number(backfillDays) || 0);
  if (explicit) return explicit;
  return staleTbdMatches(fixtures, now).length ? STALE_TBD_SWEEP_DAYS : 0;
}

/**
 * 整轮共用同一时刻的「伪已确认」场次
 *
 * 内置快照里英超每轮 10 场都被写成同一个周六 23:00，且 tbd=false —— 这不是真实开球时刻，
 * 只是生成快照时的占位值（tbd 只标给了德西意法，英超被当成「时间已确认」）。
 * 后果：activeSyncTargets 原本只按本地 t 查一天，真实开球日（实测最多相差 53h）永远不进查询；
 * 等占位时刻过去后，界面先把场次判成「已结束待录」，保鲜才回查到真实时间 —— 用户已经错过直播。
 *
 * 判据（三条同时成立）：同联赛同轮 ≥3 场同一时刻占 ≥50%；该时刻是已知占位钟点
 * （英超 23:00 / 其余 02:00、04:00）；联赛本身有整轮占位历史（PL/PD/SA/BL/FL）。
 * 真实赛程也有整轮统一时刻（UCL 第 8 轮全 04:00、德甲末轮全 21:30，均经 ESPN 验证），
 * 只看「同一时刻」会误判并白查 ±3 天。
 * ⚠️ 与桌面 server/scores.js 保持同逻辑（由 verify-pipeline 监视哈希）。
 */
const PLACEHOLDER_CLOCKS_BY_LEAGUE = {
  PL: new Set(['23:00']),
  PD: new Set(['02:00', '04:00']),
  SA: new Set(['02:00', '04:00']),
  BL: new Set(['02:00', '04:00']),
  FL: new Set(['02:00', '04:00'])
};

function suspectPlaceholderIds(fixtures = []) {
  const rounds = new Map();
  for (const m of fixtures) {
    if (!m || m.st !== 'sched' || m.tbd || !m.t || !Number.isFinite(ts(m.t))) continue;
    if (!PLACEHOLDER_CLOCKS_BY_LEAGUE[m.l]) continue;
    const k = `${m.l}|${m.r}`;
    if (!rounds.has(k)) rounds.set(k, { total: 0, times: new Map() });
    const g = rounds.get(k);
    g.total++;
    g.times.set(m.t, (g.times.get(m.t) || 0) + 1);
  }
  const ids = new Set();
  for (const m of fixtures) {
    if (!m || m.st !== 'sched' || m.tbd || !m.t) continue;
    if (!PLACEHOLDER_CLOCKS_BY_LEAGUE[m.l]?.has(String(m.t).slice(11))) continue;
    const g = rounds.get(`${m.l}|${m.r}`);
    if (!g || g.total < 3) continue;
    const n = g.times.get(m.t) || 0;
    if (n >= 3 && n / g.total >= 0.5) ids.add(m.id);
  }
  return ids;
}

/**
 * 增量未同步精准目标：
 * 铁律：**已完赛（st === 'done' 且已有比分）的记录坚决不再重复同步**。
 *
 * 仅获取未同步的数据：
 *   1. 历史已开球但未录入完赛比分的场次（m.st === 'sched' && kickTs < nowTs）
 *   2. 当前正在进行的场次（kickTs <= nowTs && kickTs + 120min >= nowTs）
 *   3. 近期 48 小时内的未来场次（可能刚刚确定精确开球时间或改期）
 *
 * tbd 场次按占位日 ± TBD_EXPAND_DAYS 展开（见上）。
 *
 * 返回：Map<league, Set<string(YYYYMMDD)>>（转为 UTC 日期以匹配上游 API）
 */
export function activeSyncTargets(fixtures = [], nowTs = Date.now(), opts = {}) {
  const targets = new Map();
  const future48h = nowTs + 48 * 3600000;
  const pad = n => String(n).padStart(2, '0');
  // 回填模式：允许把「过去 N 天内」的 tbd 占位轮也按 ±3 天展开。
  // 常态同步用默认 3 天守卫防止积压放大请求；只在数据快照落后或手动回填时调大。
  const backfillDays = Math.max(0, Number(opts.backfillDays) || 0);
  const tbdFloorDays = Math.max(TBD_EXPAND_DAYS, backfillDays);
  // 「tbd=false 但整轮同一时刻」也是占位（英超快照如此），一并按 tbd 展开查询日。
  // 只算一次，不在循环里对全表反复扫描。
  const suspectTimes = suspectPlaceholderIds(fixtures);

  for (const m of fixtures) {
    // 已同步完赛比分的记录，100% 排除，绝不重复同步
    if (m.st === 'done' && m.sc) continue;
    // 延期场次且无确切开球时间的暂不主动扫
    if (m.st === 'pp' && !m.t) continue;

    const t = ts(m.t);
    if (Number.isNaN(t)) continue;

    // 只有已开球（未录入）、未来 48 小时以内，或带确切时间的延期场次才需要保鲜
    const isPp = m.st === 'pp';
    if ((m.st === 'sched' || isPp) && t <= future48h) {
      const add = (ms) => {
        const d = new Date(ms);
        const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
        if (!targets.has(m.l)) targets.set(m.l, new Set());
        targets.get(m.l).add(ymd);
      };
      add(t);
      if (isPp) continue;
      // 已开球但未录入的场次：同时查前后一天。上游改期或不同源对同一场比赛的
      // 日期口径可能差一天（实测 PSG–OL），只按本地日期查询会永远查不到。
      // 只对 SYNC_WINDOW_DAYS 内的缺分展开，避免历史积压放大请求量。
      // ⚠️ 这个边界与桌面 server/data-store.js 的 SYNC_WINDOW_DAYS 同义：
      //    窗口只控制「要不要扩 ±1 / ±MATCH_WINDOW」，不控制「要不要查这场比赛」
      //    —— add(t) 是无条件的，所以窗口外的缺分仍会被查一次。
      if (!m.tbd && t + MATCH_DURATION_MS < nowTs
          && nowTs - (t + MATCH_DURATION_MS) <= SYNC_WINDOW_DAYS * 86400000) {
        add(t - 86400000);
        add(t + 86400000);

        // 积压（完赛超过 1 天仍无比分）：最可能是被上游改期或源记到了另一天。
        // 实测 FL-9-LOR-BRT 本地记 11-01 03:45，ESPN 实际 11-02 19:45Z 已完赛 0-2，
        // ±1 天永远命中不了。积压场次放宽到匹配窗口（与 planPatches 同口径）；
        // 当天刚完赛的仍只 ±1，不把所有场次一律放大成 9 个日期。
        // ⚠️ 与 desktop server/scores.js 的 activeSyncTargets 保持同逻辑。
        const backlogDays = (nowTs - (t + MATCH_DURATION_MS)) / 86400000;
        if (backlogDays >= 1) {
          for (let i = 2; i <= MATCH_WINDOW_DAYS; i++) {
            add(t - i * 86400000);
            add(t + i * 86400000);
          }
        }
      }
      // tbd：占位日可能不是真实比赛日，向前后展开覆盖整轮。
      // 只对「占位日仍可能覆盖真实比赛日」的场次展开 —— ESPN 在开球前数日就公布真实时间，
      // 此时占位日在未来或临近。占位日已过去很久仍为 tbd 的场次（积压），展开窗口早已整体
      // 落在过去，再查也查不到，反而把每个这种场次的 1 个请求永久放大成 7 个，拖慢整轮同步。
      if (
        (m.tbd || suspectTimes.has(m.id)) &&
        t >= nowTs - tbdFloorDays * 86400000
      ) {
        for (let i = 1; i <= TBD_EXPAND_DAYS; i++) {
          add(t - i * 86400000);
          add(t + i * 86400000);
        }
      }
    }
  }

  return targets;
}

/**
 * UCL 淘汰赛接管扫描（P2）
 *
 * 背景：欧冠淘汰赛（2027-02 起）的对阵要等 2027-01 抽签后才确定，
 * 本地快照里不可能有这些场次。而 activeSyncTargets 的查询日期
 * **完全由本地场次推导**——本地没有，就不会生成查询，新赛程永远发现不了。
 * 于是欧冠赛程到 2027-01-28 就断了，而淘汰赛恰是深夜观赛的核心场景。
 *
 * 解法：UCL 的查询不依赖本地场次，直接扫「本周的欧冠比赛日」。
 * 欧冠固定在周二/周三/周四进行，扫本周这三天即可覆盖；
 * 拉到本地没有的对阵会进入现有 unmatched 报告（stats.noCounterpart），
 * 由人或脚本决定是否纳入——**不自动新增场次**，守住「数据只走脚本」的铁律。
 *
 * 代价：常态同步每次多 3 个请求（约 +10%），可接受。
 * 欧冠休赛期（6-8 月）这三天没有赛事，ESPN 返回空，无副作用。
 */
// 相对周一的偏移：+1=周二、+2=周三、+3=周四（欧冠固定在这三天）
const UCL_MATCH_OFFSETS = [1, 2, 3];

export function uclWeeklyTargets(nowTs = Date.now(), targets = new Map()) {
  const pad = n => String(n).padStart(2, '0');
  const now = new Date(nowTs);
  // 本周一（UTC，取 UTC 日分量构造，避免本地时区把日期推前一天）
  const wd = now.getUTCDay();
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((wd + 6) % 7));

  if (!targets.has('UCL')) targets.set('UCL', new Set());
  const set = targets.get('UCL');
  for (const offset of UCL_MATCH_OFFSETS) {
    const d = new Date(monday.getTime() + offset * 86400000);
    set.add(`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`);
  }
  return targets;
}

/** 下拉快检只回看最近 72 小时，避免一次手势带来全季历史扫描 */
export const QUICK_SYNC_WINDOW_MS = 72 * 3600000;
/**
 * 每个联赛最多回看的比赛日数量。
 * 72h 窗口最多覆盖 4 个自然日；已完赛场次再向前后各展开一天，最多 6 个日期。
 * 之前截到 3 个会丢掉最早那天，导致那天的待录场次长期查不到。
 */
const MAX_QUICK_DATES = 6;

/**
 * 下拉刷新用的轻量目标：只查最近 72 小时内已开球的场次。
 *
 * 不复用 activeSyncTargets：后者还包含未来 48h、tbd ±3 天展开和本周 UCL，
 * 每次下拉都可能产生多次请求；tbd 的占位时间也不适合直接当查询日期。
 * 完整保鲜仍走启动 / 回前台 / 我的-立即同步。
 */
export function quickSyncTargets(fixtures = [], nowTs = Date.now()) {
  const targets = new Map();
  const pad = n => String(n).padStart(2, '0');
  const floor = nowTs - QUICK_SYNC_WINDOW_MS;

  for (const m of fixtures) {
    if (m.st !== 'sched' || m.tbd) continue;
    const t = ts(m.t);
    if (Number.isNaN(t) || t > nowTs || t < floor) continue;

    const d = new Date(t);
    const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
    if (!targets.has(m.l)) targets.set(m.l, new Set());
    targets.get(m.l).add(ymd);
    // 近 72h 内已开球但仍未录入的场次，前后一天也查：覆盖改期/源日期漂移。
    if (t + MATCH_DURATION_MS <= nowTs) {
      for (const offset of [-86400000, 86400000]) {
        const dd = new Date(t + offset);
        targets.get(m.l).add(
          `${dd.getUTCFullYear()}${pad(dd.getUTCMonth() + 1)}${pad(dd.getUTCDate())}`
        );
      }
    }
  }

  for (const [league, dates] of targets) {
    if (dates.size > MAX_QUICK_DATES) {
      // 保留靠后的日期（更接近当前待录窗口），但不再裁到 3 个。
      targets.set(league, new Set([...dates].sort().slice(-MAX_QUICK_DATES)));
    }
  }

  return targets;
}

/* ------------------------------------------------------------------ */
/* 折算补丁                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把合并后的事件折算成本地 fixtures 的补丁
 *
 * @param {object[]} merged  mergeEvents 的输出
 * @param {object[]} fixtures 本地赛程
 * @returns {{ patches: Map<string, object>, stats: object, unmatched: object[], conflicts: object[] }}
 */
export function planPatches(merged, fixtures, conflicts = []) {
  const patches = new Map();
  const unmatched = [];
  const incompleteScore = [];
  /** 被拒绝的大幅时间位移（副源想改已确认的时间）：暴露出来，不静默 */
  const timeRejected = [];
  /** 同一 id 跨簇收到多条时间补丁时，记住来源以便主源优先（不副源倒灌） */
  const timePatches = new Map();
  const stats = {
    done: 0, timeUpdated: 0, tbdCleared: 0, pp: 0,
    skippedLive: 0, noCounterpart: 0, scoreFromSecondary: 0,
    skippedIncompleteScore: 0, rescheduled: 0, roundFixed: 0, timeRejected: 0
  };

  // 按 (联赛, 主队-客队) 建索引，避免每次全表扫描
  const index = new Map();
  for (const m of fixtures) {
    const k = `${m.l}|${m.h}-${m.a}`;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(m);
  }

  for (const e of merged) {
    // 进行中：不落库（铁律）
    if (e.state === 'live') {
      stats.skippedLive++;
      continue;
    }
    if (!e.kickoff) continue;

    const cands = index.get(`${e.league}|${e.homeId}-${e.awayId}`);
    if (!cands || !cands.length) {
      stats.noCounterpart++;
      unmatched.push({ league: e.league, h: e.homeId, a: e.awayId, at: e.kickoff, sources: e.sources, reason: '本地赛程无此对阵' });
      continue;
    }

    // 取时间最接近的一场（同对阵一季可能主客各一次）
    const evTs = ts(e.kickoff);
    let best = null;
    let bestDiff = Infinity;
    for (const m of cands) {
      const d = Math.abs(ts(m.t) - evTs);
      if (d < bestDiff) {
        bestDiff = d;
        best = m;
      }
    }
    const outOfWindow = !best || bestDiff > MATCH_WINDOW_DAYS * 86400000;
    const canReschedule =
      outOfWindow &&
      best &&
      bestDiff <= RESCHEDULE_WINDOW_DAYS * 86400000 &&
      cands.length === 1 &&
      (best.st === 'sched' || best.st === 'pp') &&
      !best.sc &&
      e.kickoffTrusted &&
      (e.state === 'sched' || e.state === 'done');

    if (outOfWindow && !canReschedule) {
      stats.noCounterpart++;
      unmatched.push({
        league: e.league, h: e.homeId, a: e.awayId, at: e.kickoff, sources: e.sources,
        reason: `时间差超阈值（${(bestDiff / 86400000).toFixed(1)} 天）`
      });
      continue;
    }
    if (canReschedule) stats.rescheduled++;

    /**
     * 前置校验：声称「完赛」就必须带完整比分
     *
     * 否则会产出一条 { st: 'done' } 的半套补丁，让 fixtures 出现「已完赛却无比分」，
     * 于是写盘前校验失败、sync-scores --apply 整批中止 —— 其余完全合法的补丁一起丢，
     * 而唯一"解法"是手工改数据文件，违反本仓「数据只走脚本」的铁律。
     * 这里改为：**整条事件跳过**（连开球时间也不更新，避免留下半套补丁），并计入统计。
     */
    const scoreStr = `${e.homeScore}-${e.awayScore}`;
    const hasFullScore = e.homeScore != null && e.awayScore != null && /^\d+-\d+$/.test(scoreStr);
    if (e.state === 'done' && !hasFullScore) {
      stats.skippedIncompleteScore++;
      incompleteScore.push({
        league: e.league,
        h: e.homeId,
        a: e.awayId,
        at: e.kickoff,
        got: `homeScore=${e.homeScore} awayScore=${e.awayScore}`,
        sources: e.sources
      });
      continue;
    }

    const patch = {};

    /* 比分：只对完赛且两比分齐全的场次写入，格式必须 H-A */
    if (e.state === 'done') {
      stats.done++;
      if (scoreStr !== best.sc) patch.sc = scoreStr;
      if (e.scoreSource && e.scoreSource !== 'espn') stats.scoreFromSecondary++;
    }

    /* 开球时间：**只信 kickoffTrusted 的源**（副源给的是当地墙钟，直接用会整体偏移） */
    if (e.kickoffTrusted && e.kickoff !== best.t) {
      /**
       * 但「可信」不等于「可覆盖」：ESPN 当轮没查那一天时，簇里只剩 openfootball，
       * 它的 date 会把**已由 ESPN 确认过**的时间改错（实测 FL-9-LOR-BRT 被推走 48h）。
       *
       * ⚠️ 6h 守卫必须按来源分级（2026-12-06 实测）：内置快照里英超整轮 10 场统一 23:00
       *   且 tbd=false，这是从未被 ESPN 确认过的占位值。主源 ESPN 回来修正 23–53h 位移
       *   若被一律拒绝，真实开球时应用仍判成「已结束待录」，Hero 为空、无比赛可看。
       *   主源（DEFAULT_ORDER[0] = espn）放行至 4 天匹配窗口；副源仍守 6h。
       */
      const CONFIRMED_TIME_SHIFT_MS = 6 * 3600000;
      const timeSource = e.timeSource || e.sources?.[0] || e.source;
      const fromPrimary = timeSource === DEFAULT_ORDER[0];
      const confirmed = best.tbd !== true && !fromPrimary;
      const shiftMs = Math.abs(ts(e.kickoff) - ts(best.t));
      const bigShift = confirmed && Number.isFinite(shiftMs) && shiftMs > CONFIRMED_TIME_SHIFT_MS;
      if (!bigShift || canReschedule || e.state === 'pp') {
        // 跨簇同 id 时主源优先：副源即使位移 ≤6h 也不许盖掉主源刚写下的时间。
        const prev = timePatches.get(best.id);
        const rank = s => {
          const i = DEFAULT_ORDER.indexOf(s);
          return i < 0 ? DEFAULT_ORDER.length : i;
        };
        if (!prev || rank(timeSource) < rank(prev.timeSource)) {
          patch.t = e.kickoff;
          timePatches.set(best.id, { timeSource });
          stats.timeUpdated++;
          if (best.tbd) stats.tbdCleared++;
        }
      } else {
        stats.timeRejected++;
        timeRejected.push({
          id: best.id, from: best.t, to: e.kickoff,
          hours: Math.round(shiftMs / 3600000),
          source: e.timeSource || e.sources?.[0] || 'unknown'
        });
      }
    }

    /* 状态 */
    const hasDoneScore = best.st === 'done' && /^\d+-\d+$/.test(String(best.sc || ''));
    if (e.state === 'pp' && best.st !== 'pp' && !hasDoneScore) {
      patch.st = 'pp';
      stats.pp++;
    } else if (e.state === 'done' && best.st !== 'done') {
      patch.st = 'done';
    } else if (e.state === 'sched' && best.st === 'pp') {
      patch.st = 'sched'; // 之前标了延期，现在又有安排 → 回到 sched
    }

    /* 解除 tbd：
       · 有时间且可信 → 必然解除
       · 已完赛且有比分 → 这场比赛确实发生了，占位时间不再成立（t 保持占位值，
         但 st='done' 后不再参与算法，故无影响） */
    if (best.tbd && (e.state === 'pp' ? false : (patch.t || (e.state === 'done' && patch.sc)))) {
      patch.tbd = false;
      if (!patch.t) stats.tbdCleared++;
    }

    /**
     * 轮次：只信给出合法轮次的源（openfootball 的 "Matchday N"）。
     * 三条硬约束：唯一对阵、非改期匹配、**只改 r 绝不改 id**（id 是用户本地数据的主键）。
     */
    if (Number.isInteger(e.round) && e.round > 0 && e.round !== best.r && !canReschedule && cands.length === 1) {
      patch.r = e.round;
      stats.roundFixed++;
    }

    // 同一 id 可能被多个簇命中（跨源时间差 >48h 时不合并）。必须**合并字段**而不是覆盖，
    // 否则后到的副源补丁即使时间被守卫挡下，也会把先到的主源 t/sc/st 整个抹掉。
    if (Object.keys(patch).length) {
      patches.set(best.id, { ...(patches.get(best.id) || {}), ...patch });
    }
  }

  return { patches, stats, unmatched, conflicts, incompleteScore, timeRejected };
}

/* ------------------------------------------------------------------ */
/* 同步主流程                                                          */
/* ------------------------------------------------------------------ */

/**
 * 执行一次保鲜同步
 * @param {object} opts
 * @param {Array}  opts.fixtures 本地赛程（只读）
 * @param {object} opts.rules    server/rules.json
 * @param {string[]} [opts.months] 限定月份（仅对按月分块的源生效）
 * @param {string[]} [opts.sources] 指定启用的源，默认全部
 * @param {boolean} [opts.quick] 下拉快检：只查近 72h 已开球场次，且只用 ESPN
 */
export async function syncScores({ fixtures, rules, months, allMonths = false, sources, backfillDays = 0, quick = false, log = console }) {
  const cfg = rules.scores || {};
  const season = cfg.season || '2026-27';
  const leagues = Object.keys(cfg.leagues || {});
  // 下拉快检走 ESPN 单源：openfootball 是整季文件，不适合高频手势触发
  const order = quick ? ['espn'] : (sources && sources.length ? sources : DEFAULT_ORDER).filter(s => DEFAULT_ORDER.includes(s));
  const pad = n => String(n).padStart(2, '0');
  
  let list = null;
  let targets = null;

  if (quick) {
    targets = quickSyncTargets(fixtures, Date.now());
    list = [];
  } else if (months && months.length && months !== 'all') {
    list = Array.isArray(months) ? months : [months];
    // 指定月份模式：提取指定月份内涉及的比赛日期
    targets = new Map();
    for (const m of fixtures) {
      if (m.st === 'done' && !allMonths) continue;
      const t = ts(m.t);
      if (Number.isNaN(t)) continue;
      const d = new Date(t);
      const ym = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}`;
      if (list.includes(ym)) {
        const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
        if (!targets.has(m.l)) targets.set(m.l, new Set());
        targets.get(m.l).add(ymd);
      }
    }
  } else if (allMonths || months === 'all') {
    list = seasonMonths(season);
    targets = new Map();
    for (const m of fixtures) {
      const t = ts(m.t);
      if (Number.isNaN(t)) continue;
      const d = new Date(t);
      const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
      if (!targets.has(m.l)) targets.set(m.l, new Set());
      targets.get(m.l).add(ymd);
    }
  } else {
    // 默认常态增量同步：精准提取未同步完赛场次与近期 48 小时比赛的日期，已同步场次完全跳过。
    // backfillDays 走 autoBackfillDays：只有存在「占位日已过仍 tbd」的积压时才自动放宽。
    targets = activeSyncTargets(fixtures, Date.now(), {
      backfillDays: autoBackfillDays(fixtures, backfillDays, Date.now())
    });
    list = activeSyncMonths(fixtures);
    // UCL 淘汰赛接管：欧冠查询不依赖本地场次（抽签后才有对阵），直接扫本周比赛日
    if (leagues.includes('UCL')) {
      targets = uclWeeklyTargets(Date.now(), targets);
    }
  }

  if (quick && targets.size === 0) {
    return {
      patches: new Map(), merged: [], conflicts: [], unmatched: [], incompleteScore: [],
      bySource: {}, errors: [], stats: {}, months: [], targets, sources: order,
      quick: true, attempted: false
    };
  }

  const { events, bySource, errors, truncated, skipped } = await fetchAllEvents({
    leagues, months: list, targets, order, log, season,
    // 下拉快检不能让单次超时占住手势：6s / 单次尝试；完整同步用 rules.scores.timeoutMs
    // （默认 30s，与桌面同口径），未配置时交给各源默认。
    // 另加总时长上限：快检 20s、完整同步 90s，避免慢网把状态灯拖成常驻。
    fetchOptions: quick
      ? { timeoutMs: 6000, retries: 1 }
      : (Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? { timeoutMs: cfg.timeoutMs } : undefined),
    deadlineMs: quick ? 20000 : 90000
  });

  const { merged, conflicts, unmatched: mergeUnmatched = [] } = mergeEvents(events, order);
  const { patches, stats, unmatched, incompleteScore } = planPatches(merged, fixtures, conflicts);

  return {
    patches, merged, conflicts, unmatched: [...mergeUnmatched, ...unmatched], incompleteScore,
    bySource, errors,
    stats,
    months: list,
    targets,
    sources: order,
    quick,
    // attempted 表示「真的发出过请求」，不是「函数跑完了」。恒 true 会让
    // 「一个请求都没发出去」也被判成查过。桌面侧早就按 requests 计算，这里对齐。
    attempted: Object.values(bySource || {}).some(info => (info.requests || 0) > 0),
    // 到 deadline 被截断：还有 skipped 个请求没发。上层据此判 partial_failure，
    // 不要写「已是最新」，也不要推进 lastCheckedAt。
    truncated: !!truncated,
    skipped: skipped || 0
  };
}

/** 把补丁应用到 fixtures 数组（返回新数组，不改原对象） */
export function applyPatches(fixtures, patches) {
  let changed = 0;
  const next = fixtures.map(m => {
    const p = patches.get(m.id);
    if (!p) return m;
    changed++;
    return { ...m, ...p };
  });
  return { fixtures: next, changed };
}

/**
 * 写盘前校验：st 取值域 + done 必有比分
 *
 * 列出**具体 offender**（最多 10 个），而不是只给第一个样本 ——
 * 否则排错只能靠猜，而这个校验一旦触发就是整批中止，代价很高。
 */
export function validateFixtures(fixtures) {
  const issues = [];

  const badSt = fixtures.filter(m => !ALLOWED_ST.includes(m.st));
  if (badSt.length) {
    const sample = badSt.slice(0, 10).map(m => `${m.id}=${m.st}`).join('、');
    issues.push(
      `${badSt.length} 场次的 st 不在取值域 ${ALLOWED_ST.join('/')} 内：${sample}${badSt.length > 10 ? ` … 共 ${badSt.length} 场` : ''}`
    );
  }

  const doneBadScore = fixtures.filter(m => m.st === 'done' && !/^\d+-\d+$/.test(String(m.sc || '')));
  if (doneBadScore.length) {
    const sample = doneBadScore.slice(0, 10).map(m => `${m.id}(${m.sc ?? 'null'})`).join('、');
    issues.push(
      `${doneBadScore.length} 场次 st=done 但无比分或格式非法：${sample}${doneBadScore.length > 10 ? ` … 共 ${doneBadScore.length} 场` : ''}`
    );
  }

  // 时间格式：污染后 sleepTier/owlDay 会全部失真，必须在落库前拒绝。
  const badTime = fixtures.filter(m => !Number.isFinite(ts(m.t)));
  if (badTime.length) {
    const sample = badTime.slice(0, 10).map(m => `${m.id}=${m.t}`).join('、');
    issues.push(
      `${badTime.length} 场次开球时间不可解析：${sample}${badTime.length > 10 ? ` … 共 ${badTime.length} 场` : ''}`
    );
  }

  return issues;
}
