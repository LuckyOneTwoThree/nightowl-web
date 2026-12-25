/**
 * 比分源注册与多源合并
 *
 * 设计意图：**不绑定单一源**。任一源挂掉，其余源继续工作；同组数据按优先级取用。
 *
 * 合并规则（每一条都是踩过坑后定的）：
 *   · 比分  —— 取「优先级最高且已完赛且有比分」的那条。多源不一致时记录冲突，不静默选一个
 *   · 开球时间 —— **只取 kickoffTrusted 的源**（openfootball 给的是当地墙钟，直接用会整体偏移）
 *   · 状态  —— 任一源报改期则判改期；进行中（live）保留标记，由上层决定不落库
 */

import * as espn from './espn.js';
import * as openfootball from './openfootball.js';
import { ts } from '../../src/core/engine.js';

/** 注册表：priority 数字越小优先级越高 */
export const SOURCES = { espn, openfootball };

export const DEFAULT_ORDER = Object.values(SOURCES)
  .sort((a, b) => a.priority - b.priority)
  .map(s => s.id);

/** 各源的拉取策略（差异较大，各自声明） */
const STRATEGY = {
  // ESPN：按单日精准分块（单日 dates=YYYYMMDD 支持完好；日期范围会被上游 400 拒绝）
  espn: {
    perLeague: true,
    units: ({ league, targets, months, targetDates }) => {
      // 1. 若有按联赛分配的精准目标日期 Map 或对象
      if (targets) {
        const dates = targets.get ? targets.get(league) : targets[league];
        if (dates && (dates.size || dates.length)) {
          return Array.from(dates).sort().map(d => ({ kind: 'date', date: d }));
        }
        return [];
      }
      // 2. 若传入了全局 targetDates 列表
      if (targetDates && targetDates.length) {
        return targetDates.map(d => ({ kind: 'date', date: d }));
      }
      // 3. 兜底返回今日
      return [{ kind: 'today', date: '' }];
    },
    fetch: (league, unit, opts) => espn.fetchLeague(league, unit.date || '', opts)
  },
  // openfootball：整季一个文件，不分块 —— 作为副源备用
  openfootball: {
    perLeague: true,
    units: ({ league, targets }) => {
      // 该源不覆盖欧冠（只有五大联赛）：UCL 接管扫描会给 UCL 塞入查询日期，
      // 但这里拉了也是空，直接跳过，避免每次同步浪费一次请求
      if (!openfootball.LEAGUES[league]) return [];
      // 若存在精准 targets 且该联赛并无待同步场次，跳过此联赛避免多余开销
      if (targets) {
        const dates = targets.get ? targets.get(league) : targets[league];
        if (!dates || (dates.size === 0 && dates.length === 0)) return [];
      }
      return [{ kind: 'season' }];
    },
    fetch: (league, unit, opts) => openfootball.fetchLeague(league, opts.season || '2026-27', opts)
  }
};

/**
 * 拉取所有源的事件
 * @returns {{ events: object[], bySource: object, errors: object[] }}
 */
export async function fetchAllEvents({
  leagues,
  months,
  targets,
  targetDates,
  season,
  order = DEFAULT_ORDER,
  log = console,
  timeoutMs,
  delayMs = 200,
  maxDurationMs = 90_000,
  runFetch = null
}) {
  const events = [];
  const bySource = {};
  const errors = [];
  const requests = [];
  const startedAt = Date.now();
  let truncated = false;
  let remainingTargets = 0;
  const completedLeagues = new Set();

  for (const sid of order) {
    const src = SOURCES[sid];
    const strat = STRATEGY[sid];
    if (!src || !strat) continue;
    bySource[sid] = { events: 0, requests: 0, ok: 0, failed: 0 };

    for (const league of leagues) {
      const units = strat.units({ league, targets, months, targetDates });
      for (const unit of units) {
        requests.push({ sid, src, strat, league, unit });
      }
    }
  }

  /**
   * 整季单文件请求优先于按日请求（稳定排序，同组顺序不变）。
   *
   * 为什么：副源 openfootball 一个请求就能拿全季（含所有 tbd 的真实开球时刻），
   * 而主源 ESPN 要按日发上百个请求。原队列「按源分组串行」，ESPN 排在前面，
   * 一旦它变慢吃满 90s 预算，副源连一个请求都发不出去 —— 实测 2026-12-06：
   * espn 88/88 已耗尽预算、openfootball 0/0，"多源互为备份"形同虚设，
   * 于是今晚 20 场 tbd 全清不掉、Hero 为空。
   *
   * ⚠️ 这**只改请求执行顺序**，不改 addEvents 的源优先级：
   *    mergeCluster 仍按 order（espn 优先）选时间/比分，副源不会倒灌主源。
   */
  requests.sort((a, b) => {
    const rank = unit => (unit.kind === 'season' ? 0 : 1);
    return rank(a.unit) - rank(b.unit);
  });

  // 串行 + 间隔 + 整轮硬时间预算：到达 maxDurationMs 后主动截断，且单次请求超时也受剩余预算约束
  for (let i = 0; i < requests.length; i++) {
    const remainingBudgetMs =
      Number.isFinite(maxDurationMs) && maxDurationMs > 0
        ? maxDurationMs - (Date.now() - startedAt)
        : Infinity;
    if (remainingBudgetMs <= 0) {
      truncated = true;
      remainingTargets = requests.length - i;
      log.warn?.(`[sources] 同步达到时间预算 (${maxDurationMs}ms)，主动截断剩余 ${remainingTargets} 个请求`);
      break;
    }
    const reqTimeoutMs = Number.isFinite(remainingBudgetMs)
      ? Math.max(1, Math.min(timeoutMs || 20000, remainingBudgetMs))
      : timeoutMs;
    const r = requests[i];
    bySource[r.sid].requests++;
    try {
      const evs = runFetch
        ? await runFetch(r.sid, r.league, r.unit, { log, season, timeoutMs: reqTimeoutMs })
        : await r.strat.fetch(r.league, r.unit, { log, season, timeoutMs: reqTimeoutMs });
      events.push(...evs);
      bySource[r.sid].events += evs.length;
      bySource[r.sid].ok++;
      completedLeagues.add(r.league);
    } catch (err) {
      bySource[r.sid].failed++;
      const unitLabel = r.unit.kind === 'date' ? r.unit.date : (r.unit.kind === 'month' ? r.unit.ym : r.unit.kind);
      errors.push({ source: r.sid, league: r.league, unit: unitLabel, message: err.message });
      log.warn?.(`[sources] ${r.sid} ${r.league} ${unitLabel} 拉取失败：${err.message}`);
    }
    if (delayMs > 0 && i < requests.length - 1) {
      const remainingAfter =
        Number.isFinite(maxDurationMs) && maxDurationMs > 0
          ? maxDurationMs - (Date.now() - startedAt)
          : Infinity;
      if (remainingAfter <= 0) continue;
      await new Promise(res => setTimeout(res, Math.min(delayMs, remainingAfter)));
    }
  }

  return {
    events,
    bySource,
    errors,
    truncated,
    remainingTargets,
    completedLeagues: [...completedLeagues]
  };
}

/** 跨源同一场比赛允许的开球时间偏差（实测最多约 24h，留一倍余量） */
const SAME_FIXTURE_WINDOW_MS = 48 * 3600000;

/** 合并一个「同一场次」的事件簇（簇内都是同一时刻附近的跨源结果） */
function mergeCluster(list, rank, key, conflicts) {
  const sorted = [...list].sort((a, b) => (rank.get(a.source) ?? 99) - (rank.get(b.source) ?? 99));

  // 比分：优先取已完赛且有比分的，同级取优先级高的
  const withScore = sorted.filter(e => e.state === 'done' && e.homeScore != null && e.awayScore != null);
  const scorePick = withScore[0] || null;

  // 多源比分不一致 → 记录冲突（不静默）
  const scoreSet = new Set(withScore.map(e => `${e.homeScore}-${e.awayScore}`));
  if (scoreSet.size > 1) {
    conflicts.push({
      key,
      kind: 'score',
      values: [...scoreSet],
      sources: withScore.map(e => ({ source: e.source, score: `${e.homeScore}-${e.awayScore}` }))
    });
  }

  // 开球时间：只信 kickoffTrusted 的源
  const timePick = sorted.find(e => e.kickoffTrusted && e.kickoff) || null;

  // 轮次：取**优先级最高且给出合法轮次**的源（目前只有 openfootball 提供）。
  // 必须提到一等字段：planPatches 只遍历 merged，看不到适配器里的 raw.round ——
  // 留在 raw 里等于永远修不了本地那 26 场轮次错位。
  const roundPick = sorted.find(e => Number.isInteger(e.round) && e.round > 0) || null;

  // 状态：有完整比分的完赛优先于延期（pp 不得覆盖已完赛）；其次改期；再次 live
  const postponed = sorted.some(e => e.state === 'pp');
  const live = sorted.some(e => e.state === 'live');
  let state;
  if (scorePick) state = 'done';
  else if (postponed) state = 'pp';
  else if (live) state = 'live';
  else state = 'sched';

  return {
    league: sorted[0].league,
    homeId: sorted[0].homeId,
    awayId: sorted[0].awayId,
    kickoff: timePick?.kickoff || sorted[0].kickoff || null,
    kickoffTrusted: !!timePick,
    state,
    homeScore: scorePick?.homeScore ?? null,
    awayScore: scorePick?.awayScore ?? null,
    scoreSource: scorePick?.source || null,
    timeSource: timePick?.source || null,
    round: roundPick?.round ?? null,
    roundSource: roundPick?.source || null,
    sources: sorted.map(e => e.source)
  };
}

/**
 * 多源合并
 * @param {object[]} events 统一事件数组
 * @param {object[]} priorityOrder 源 id 顺序（小的优先）
 * @returns {{ merged: object[], conflicts: object[] }}
 */
export function mergeEvents(events, priorityOrder = DEFAULT_ORDER) {
  const rank = new Map(priorityOrder.map((s, i) => [s, i]));
  const groups = new Map();

  for (const e of events) {
    const k = `${e.league}|${e.homeId}|${e.awayId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }

  const merged = [];
  const conflicts = [];
  const unmatched = [];

  for (const [pairKey, list] of groups) {
    // 同一对阵在一个赛季可能出现两次（欧冠联赛阶段 + 淘汰赛复赛）。
    // 先按开球时间聚类，只有同一时刻附近的跨源事件才合并，避免两场被揉成一场。
    const clusters = [];
    const orphans = [];
    for (const e of list) {
      const kickoffTs = ts(e.kickoff);
      if (!Number.isFinite(kickoffTs)) {
        orphans.push(e);
        continue;
      }
      const hit = clusters.find(c => Math.abs(c.ts - kickoffTs) <= SAME_FIXTURE_WINDOW_MS);
      if (hit) hit.list.push(e);
      else clusters.push({ ts: kickoffTs, list: [e] });
    }
    // 缺时间的事件只有唯一一场时才并入；多场同对阵时不猜归属，并显式记录为 unmatched。
    if (orphans.length && clusters.length === 1) {
      clusters[0].list.push(...orphans);
    } else if (orphans.length) {
      for (const e of orphans) {
        unmatched.push({
          league: e.league,
          h: e.homeId,
          a: e.awayId,
          at: e.kickoff || null,
          sources: e.sources || (e.source ? [e.source] : []),
          reason:
            clusters.length > 1
              ? '缺少开球时间且同对阵存在多场，无法确定归属'
              : '缺少开球时间，无法匹配本地场次'
        });
      }
    }

    for (const cluster of clusters) {
      const key = clusters.length > 1 ? `${pairKey}@${cluster.ts}` : pairKey;
      merged.push(mergeCluster(cluster.list, rank, key, conflicts));
    }
  }

  return { merged, conflicts, unmatched };
}
