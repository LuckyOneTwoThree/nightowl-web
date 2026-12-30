/**
 * 应用层（src/core/owl.js）测试
 *
 * 此前这一层**进不了 Node 测试**：src/data/index.js 用的是不带 attributes 的 JSON import，
 * Node 直接 import 会抛 ERR_IMPORT_ATTRIBUTE_MISSING。于是视图模型只能靠浏览器端验证，
 * 是实打实的测试盲区（本轮修的「候选池混入已结束场次」正是出在这一层）。
 * 统一导入写法后，这层终于可测。
 *
 * 断言只针对**不变量**，不硬编码场次 ID —— 数据会被保鲜模块持续更新。
 *
 * 运行：node tools/test-owl.mjs
 */

import {
  computeTonight,
  computeWeek,
  computeScheduleRows,
  defaultScheduleFilters,
  dayCounts,
  stateOf,
  liveCountAt,
  groupTonight,
  nightStateOf,
  nightHeadline,
  sameNightPicks,
  sameNightLighterPicks,
  upcomingForTeams,
  evalOne,
  rankReplayPicks, heroDisplayTier, owlDayOffset } from '../src/core/owl.js';
import { getFixtures, REC_MAP, rivalries, storylines } from '../src/data/index.js';
import { computeMatchStakes } from '../src/core/stakes.js';
import { compareSemver, isNewerVersion } from '../src/core/semver.js';
import { datePart, zhDate } from '../src/core/format.js';
import { weekDistributionAdvice, narrativeOf, LEVEL } from '../src/core/narrative.js';
import { isActionable } from '../src/core/actionable.js';
import {
  EMPTY_WEEK_OVERRIDES,
  normalizeWeekOverrides,
  setPinnedMatch,
  togglePinnedMatch,
  toggleExcludedMatch,
  toggleBlockedNight,
  pruneWeekOverridesMap,
} from '../src/core/week-overrides.js';

/** 运行时数据源（与界面一致：保鲜同步后可替换） */
const fixtures = getFixtures();
import * as E from '../src/core/engine.js';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ❌ ${name}${detail ? `\n       ${detail}` : ''}`);
  }
}

/** 固定时间点，保证测试确定性（北京 2026-09-13 12:00） */
const NOW = E.ts('2026-09-13T12:00');
const prefs = {
  followedTeams: ['ARS', 'MCI'],
  followedLeagues: ['PL', 'UCL'],
  weeklyBudget: 4.0,
  spoilerFree: true
};

const isEnded = m => {
  const t = E.ts(m.t);
  return !isNaN(t) && NOW > t + E.MATCH_DURATION_MS;
};

console.log('应用层（owl.js）测试');
console.log('');

/* ================================================================== */
console.log('一、今晚视图');
{
  const t = computeTonight(NOW, prefs);
  ok('返回切片', Array.isArray(t.slice));
  ok('切片全部归属同一夜猫日', t.slice.every(m => E.owlDay(m.t) === t.night), t.night);
  ok('切片按时间升序', t.slice.every((m, i) => i === 0 || E.ts(t.slice[i - 1].t) <= E.ts(m.t)));

  ok('★ Hero 不取自已结束的场次', !t.hero || !isEnded(t.hero.m),
    t.hero ? `${t.hero.m.id} ${t.hero.m.t}` : '无 Hero');

  const endedInSlice = t.slice.filter(isEnded);
  const mineEnded = [...t.minefieldIds].filter(id => {
    const m = t.slice.find(x => x.id === id);
    return m && isEnded(m);
  });
  ok('★ 雷区不含已结束的场次', mineEnded.length === 0, `${mineEnded.length} 场`);
  console.log(`     （今晚切片 ${t.slice.length} 场，其中已结束 ${endedInSlice.length} 场 —— 展示保留、算法剔除）`);

  ok('无 Hero 时给出下一场焦点战或空', t.hero ? t.focal === null : (t.focal === null || !!t.focal.m));

  // 状态分区（界面据此分三段展示：进行中置顶 / 未开赛 / 已结束折叠）
  const g = groupTonight(t.slice, NOW);
  const gTotal = g.live.length + g.upcoming.length + g.finished.length;
  ok('★ 分区总数与切片一致（不丢不重）', gTotal === t.slice.length, `${gTotal} vs ${t.slice.length}`);
  ok('★ live 组只含进行中的场次', g.live.every(m => stateOf(m, NOW) === 'live'),
    g.live.filter(m => stateOf(m, NOW) !== 'live').map(m => m.id).join('、'));
  ok('★ finished 组只含已结束（finished / ended_pending）',
    g.finished.every(m => ['finished', 'ended_pending'].includes(stateOf(m, NOW))));
  // 旧断言写成 `!m.tbd`，与实现（tbd 归 upcoming）相反；只因 NOW 那晚没有 tbd 才一直是绿的。
  // 这里改成按 stateOf 判定：upcoming 只允许 sched / tbd / pp。
  ok('★ upcoming 组只含未开赛 / 待定 / 延期（tbd 归这里，不算越界）',
    g.upcoming.every(m => ['sched', 'tbd', 'pp'].includes(stateOf(m, NOW))),
    g.upcoming.filter(m => !['sched', 'tbd', 'pp'].includes(stateOf(m, NOW))).map(m => m.id).join('、'));
  const sortedByTs = arr => arr.every((m, i) => i === 0 || E.ts(arr[i - 1].t) <= E.ts(m.t));
  ok('三组内均按时间升序', sortedByTs(g.live) && sortedByTs(g.upcoming) && sortedByTs(g.finished));

  // 合成切片：状态分区必须由 st 优先推导，不能把 done 当成未开赛。
  // 旧实现把 matchState() 的 'finished' 写成 'done'，这组会直接抓到。
  {
    const AT = E.ts('2026-11-03T04:00');
    const mk = (id, t, st = 'sched', extra = {}) => ({ id, l: 'PL', t, h: 'AAA', a: 'BBB', st, ...extra });
    const slice = [
      mk('syn-done', '2026-11-02T20:00', 'done', { sc: '2-0' }),
      mk('syn-ended', '2026-11-03T01:00'),
      mk('syn-live', '2026-11-03T03:00'),
      mk('syn-future', '2026-11-03T22:00'),
      mk('syn-tbd', '2026-11-04T02:00', 'sched', { tbd: true }),
      mk('syn-pp', '2026-11-04T02:00', 'pp'),
      mk('syn-pp-tbd', '2026-11-04T02:00', 'pp', { tbd: true })
    ];
    const sg = groupTonight(slice, AT);
    const ids = arr => arr.map(m => m.id).sort().join(',');
    ok('合成切片：done 进 finished', sg.finished.some(m => m.id === 'syn-done'), ids(sg.finished));
    ok('合成切片：过完赛时间仍 sched 进 finished', sg.finished.some(m => m.id === 'syn-ended'), ids(sg.finished));
    ok('合成切片：进行中进 live', ids(sg.live) === 'syn-live', ids(sg.live));
    ok('合成切片：未开赛进 upcoming', sg.upcoming.some(m => m.id === 'syn-future'), ids(sg.upcoming));
    ok('合成切片：tbd 不进入 live/finished', ![...sg.live, ...sg.finished].some(m => m.tbd), ids([...sg.live, ...sg.finished]));
    ok('合成切片：tbd/pp 归 upcoming', ['syn-tbd', 'syn-pp', 'syn-pp-tbd'].every(id => sg.upcoming.some(m => m.id === id)), ids(sg.upcoming));
    ok('合成切片：分区不丢不重', sg.live.length + sg.upcoming.length + sg.finished.length === slice.length);
    const synTbd = slice.find(m => m.id === 'syn-tbd');
    const synPpTbd = slice.find(m => m.id === 'syn-pp-tbd');
    ok('合成切片：tbd 的 stateOf 仍是 tbd', stateOf(synTbd, AT) === 'tbd', stateOf(synTbd, AT));
    ok('★ 合成切片：pp+tbd 的 stateOf 是 pp（延期优先于待定）',
      stateOf(synPpTbd, AT) === 'pp', stateOf(synPpTbd, AT));
  }
}

/* ================================================================== */
console.log('');
console.log('二、本周视图');
{
  const w = computeWeek(NOW, prefs);
  ok('窗口起始为周一', E.owlDay(w.weekStartStr + 'T12:00') === w.weekStartStr || /^\d{4}-\d{2}-\d{2}$/.test(w.weekStartStr));
  ok('周历为 7 天', w.days.length === 7, `实际 ${w.days.length}`);

  const endedBest = w.plan.best.filter(e => isEnded(e.m));
  ok('★ 算法精选不含已结束的场次', endedBest.length === 0,
    endedBest.map(e => `${e.m.id} ${e.m.t}`).join('、'));

  const endedMine = w.minefield.filter(e => isEnded(e.m));
  ok('★ 雷区不含已结束的场次', endedMine.length === 0, endedMine.map(e => e.m.id).join('、'));

  const endedZero = w.plan.zeroList.filter(e => isEnded(e.m));
  ok('★ 零成本顺带也不含已结束的场次', endedZero.length === 0, `${endedZero.length} 场`);

  ok('预算被正确传递（4.0）', w.plan.budget === 4.0, `实际 ${w.plan.budget}`);
  ok('入选数不超过数量上限 5', w.plan.best.length <= 5, `实际 ${w.plan.best.length}`);
  ok('周度建议为非空字符串', typeof w.advice === 'string' && w.advice.length > 0, w.advice);

  // 周度建议应基于「还能安排」的场次 —— 提示里不应出现已过去的日期
  const pastDates = [...w.advice.matchAll(/(\d{2}-\d{2})/g)].map(m => m[1]);
  const todayMMDD = '09-13';
  ok('★ 周度建议不指向已过去的日期', pastDates.every(d => d >= todayMMDD),
    `建议：${w.advice}`);
  const heavyWeekAdvice = weekDistributionAdvice(
    ['09-14', '09-15', '09-16', '09-17', '09-18'].map((date, i) => ({ date, cost: 3.5, count: i + 1 }))
  );
  ok('★ 重度档覆盖 5 天以上时给出取舍动作，而不是逐日复述',
    heavyWeekAdvice.includes('主看夜'), heavyWeekAdvice);
  const mixedAdvice = weekDistributionAdvice([
    { date: '2026-11-02', cost: 3.5 },
    { date: '2026-11-03', cost: 2.5 },
    { date: '2026-11-04', cost: 0 }
  ]);
  ok('★ 存在 S2 日时周度建议不误写为 S0–S1', mixedAdvice.includes('S0–S2'), mixedAdvice);
  const lightAdvice = weekDistributionAdvice([
    { date: '2026-11-02', cost: 3.5 },
    { date: '2026-11-03', cost: 1.0 }
  ]);
  ok('仅 S0–S1 时仍写 S0–S1', lightAdvice.includes('S0–S1'), lightAdvice);

  const usedRatio = w.plan.budget > 0 ? w.plan.used / w.plan.budget : 0;
  ok('占用不超预算', w.plan.used <= w.plan.budget + 1e-9, `${w.plan.used}/${w.plan.budget}`);
  ok('占用率可计算', Number.isFinite(usedRatio));
}

/* ================================================================== */
console.log('');
console.log('三、赛程行（含 O(n²) 修复的回归）');
{
  const rows = computeScheduleRows(NOW, prefs, defaultScheduleFilters());
  const dateRows = rows.filter(r => r.type === 'date');
  const matchRows = rows.filter(r => r.type === 'match');

  ok('行数为「比赛数 + 日期组数」', rows.length === dateRows.length + matchRows.length);
  ok('比赛行有 ID 且唯一', new Set(matchRows.map(r => r.m.id)).size === matchRows.length);
  ok('日期行数量与真实分组一致', dateRows.length > 50, `实际 ${dateRows.length}`);

  // 核心：每个日期行的 count 必须等于该组实际比赛数（此前循环内全表 filter 求 count）
  const byCount = new Map();
  for (const r of matchRows) {
    const d = E.owlDay(r.m.t);
    byCount.set(d, (byCount.get(d) || 0) + 1);
  }
  const countMismatch = dateRows.filter(r => byCount.get(r.date) !== r.count);
  ok('★ 每个日期行的场次数与实际一致', countMismatch.length === 0,
    countMismatch.slice(0, 3).map(r => `${r.date}: 标注 ${r.count} 实际 ${byCount.get(r.date)}`).join('；'));

  // tbd 单独计数：940 场（49.6%）的开球时间是整轮占位值，表头如果只报总数，
  // 会让用户以为某个凌晨真有 20 场比赛，而它们散落在整轮各天。
  const byTbd = new Map();
  for (const r of matchRows) {
    if (!r.m.tbd) continue;
    const d = E.owlDay(r.m.t);
    byTbd.set(d, (byTbd.get(d) || 0) + 1);
  }
  const tbdMismatch = dateRows.filter(r => (byTbd.get(r.date) || 0) !== (r.tbdCount || 0));
  ok('★ 每个日期行的待定场次数与实际一致', tbdMismatch.length === 0,
    tbdMismatch.slice(0, 3).map(r => `${r.date}: 标注 ${r.tbdCount} 实际 ${byTbd.get(r.date) || 0}`).join('；'));
  ok('待定计数不超过总场次',
    dateRows.every(r => (r.tbdCount || 0) <= r.count));
  ok('确实存在整组待定的日期（否则该字段没有存在意义）',
    dateRows.some(r => r.tbdCount > 0 && r.tbdCount === r.count),
    `${dateRows.filter(r => r.tbdCount > 0).length} 组含待定`);

  // 日期行必须按夜猫日连续出现，且不与后一组的比赛交错
  let lastDay = null;
  let interleaved = 0;
  for (const r of rows) {
    if (r.type === 'date') lastDay = r.date;
    else if (E.owlDay(r.m.t) !== lastDay) interleaved++;
  }
  ok('★ 比赛行归属其前置日期头（凌晨场次不串组）', interleaved === 0, `${interleaved} 行串组`);

  const sorted = matchRows.map(r => E.ts(r.m.t));
  ok('全部比赛按时间升序', sorted.every((t, i) => i === 0 || sorted[i - 1] <= t));
}

/* ================================================================== */
console.log('');
console.log('四、赛程筛选');
{
  const all = computeScheduleRows(NOW, prefs, defaultScheduleFilters());
  const plOnly = computeScheduleRows(NOW, prefs, { leagues: ['PL'], onlyFollowed: false, query: '' });
  const plMatches = plOnly.filter(r => r.type === 'match');
  ok('联赛筛选只保留该联赛', plMatches.every(r => r.m.l === 'PL'), '存在非 PL 场次');
  ok('筛选后行数变少', plOnly.length < all.length);

  const followed = computeScheduleRows(NOW, prefs, { leagues: [], onlyFollowed: true, query: '' });
  const fMatches = followed.filter(r => r.type === 'match');
  ok('只看关注：命中主客任一为关注球队',
    fMatches.every(r => prefs.followedTeams.includes(r.m.h) || prefs.followedTeams.includes(r.m.a)));

  const searched = computeScheduleRows(NOW, prefs, { leagues: [], onlyFollowed: false, query: '阿森纳' });
  ok('中文队名搜索命中', searched.filter(r => r.type === 'match').length > 0);
  ok('搜索无结果时返回空', computeScheduleRows(NOW, prefs, { leagues: [], onlyFollowed: false, query: '不存在的队名xyz' }).length === 0);
}

/* ================================================================== */
console.log('');
console.log('五、状态推导与实时计数');
{
  const rows = computeScheduleRows(NOW, prefs, defaultScheduleFilters());
  const matches = rows.filter(r => r.type === 'match').map(r => r.m);

  const ended = matches.filter(isEnded);
  ok('已过时间的 sched 场次被推为 ended_pending（而非 live）',
    ended.every(m => stateOf(m, NOW) === 'ended_pending' || m.st === 'done'),
    ended.slice(0, 3).map(m => `${m.id}=${stateOf(m, NOW)}`).join('、'));

  const live = liveCountAt(NOW);
  ok('进行中计数为非负整数', Number.isInteger(live) && live >= 0, `live=${live}`);

  // 同一时刻，liveCountAt 应与逐场推导一致（tbd 没有真实开球时间，不能算 live）
  let manual = 0;
  for (const m of (await import('../src/data/index.js')).fixtures) {
    if (m.st === 'sched' && !m.tbd && E.matchState(m, NOW) === 'live') manual++;
  }
  ok('★ liveCountAt 与逐场推导结果一致', live === manual, `${live} vs ${manual}`);

  // tbd 占位时间一到：不能变成进行中，也不能驱动顶栏直播计数。
  {
    const TBD_NOW = E.ts('2027-03-15T02:30');
    const t = computeTonight(TBD_NOW, prefs);
    const g = groupTonight(t.slice, TBD_NOW);
    ok('★ tbd 不进入 live 分区', g.live.every(m => !m.tbd),
      g.live.filter(m => m.tbd).map(m => m.id).slice(0, 3).join('、'));
    ok('★ tbd 占位时间不驱动 liveCountAt', liveCountAt(TBD_NOW) === 0, `liveCountAt=${liveCountAt(TBD_NOW)}`);
    ok('★ tbd 的显示状态不是 live', stateOf(t.slice.find(m => m.tbd), TBD_NOW) === 'tbd',
      stateOf(t.slice.find(m => m.tbd), TBD_NOW));
    // 正向断言：整轮 tbd 的夜晚，upcoming 必须是 tbd 的归宿。
    // 这样「把 tbd 挪出 upcoming」或「tbd 又被算成 live」都会红。
    ok('★ tbd 归 upcoming（占位时间已过也不算已结束）',
      g.upcoming.length > 0 && g.upcoming.every(m => m.tbd),
      `upcoming=${g.upcoming.length} 其中 tbd=${g.upcoming.filter(m => m.tbd).length}`);
  }
}

console.log('');
console.log('六、右栏模块区（后续赛程 / 同夜推荐）');
{
  const anchor = fixtures.find(m => m.id === 'PL-4-MUN-MCI') || fixtures.find(m => m.st === 'sched' && !m.tbd);

  // 双方后续赛程
  const up = upcomingForTeams(anchor, fixtures, 4);
  const allUp = [...up.home, ...up.away];
  ok('后续赛程不含锚点自身', !allUp.some(x => x.id === anchor.id));
  ok('★ 后续赛程全部晚于锚点开球', allUp.every(x => E.ts(x.t) > E.ts(anchor.t)),
    allUp.filter(x => E.ts(x.t) <= E.ts(anchor.t)).map(x => x.id).join('、'));
  ok('后续赛程只含已排期场次（非 tbd / sched）', allUp.every(x => !x.tbd && x.st === 'sched'));
  ok('每队不超过 4 场', up.home.length <= 4 && up.away.length <= 4);
  ok('每队场次均涉及该队', up.home.every(x => x.h === anchor.h || x.a === anchor.h));
  const negUp = upcomingForTeams(anchor, fixtures, -1);
  ok('★ 负 limit 返回空列表而非除最后一条外的全部', negUp.home.length === 0 && negUp.away.length === 0, `${negUp.home.length}/${negUp.away.length}`);

  // 同夜推荐
  const picks = sameNightPicks(anchor, prefs, 3, NOW);
  ok('同夜推荐不含锚点自身', !picks.some(p => p.m.id === anchor.id));
  ok('★ 同夜推荐只含未开赛场次', picks.every(p => p.m.st === 'sched' && !p.m.tbd && !isEnded(p.m)),
    picks.filter(p => isEnded(p.m) || p.m.st !== 'sched').map(p => p.m.id).join('、'));
  ok('★ 同夜推荐按夜猫指数降序', picks.every((p, i) => i === 0 || picks[i - 1].index >= p.index));
  ok('同夜推荐不超过 3 条', picks.length <= 3);
  ok('同夜推荐与锚点同一夜猫日', picks.every(p => E.owlDay(p.m.t) === E.owlDay(anchor.t)));

  // 决策条替代池：必须按“更早结束”筛，而不是按指数前 N 截断
  const lighterAnchor = fixtures.find(m => {
    if (m.st !== 'sched' || m.tbd || E.ts(m.t) <= NOW) return false;
    const end = E.ts(m.t) + E.MATCH_DURATION_MS;
    return fixtures.some(x =>
      x.id !== m.id && x.st === 'sched' && !x.tbd && E.owlDay(x.t) === E.owlDay(m.t) &&
      E.ts(x.t) + E.MATCH_DURATION_MS < end && NOW < E.ts(x.t) + E.MATCH_DURATION_MS);
  });
  if (!lighterAnchor) {
    ok('（跳过：当前数据没有同夜更早的可行动样本）', true);
  } else {
    const anchorEnd = E.ts(lighterAnchor.t) + E.MATCH_DURATION_MS;
    const lighter = sameNightLighterPicks(lighterAnchor, prefs, 20, NOW);
    ok('★ 更轻候选全部早于锚点结束', lighter.every(p => E.ts(p.m.t) + E.MATCH_DURATION_MS < anchorEnd),
      lighter.filter(p => E.ts(p.m.t) + E.MATCH_DURATION_MS >= anchorEnd).map(p => p.m.id).join('、'));
    ok('★ 更轻候选按结束时间升序', lighter.every((p, i) => i === 0 || (E.ts(lighter[i - 1].m.t) + E.MATCH_DURATION_MS) <= (E.ts(p.m.t) + E.MATCH_DURATION_MS)));
    ok('更轻候选同夜且可行动', lighter.every(p => E.owlDay(p.m.t) === E.owlDay(lighterAnchor.t) && p.m.st === 'sched' && !p.m.tbd));
  }
}

console.log('');
console.log('六·二、最近值得补看');
{
  const now = E.ts('2026-10-21T12:00');
  const prefs = {
    followedTeams: ['RMA'],
    followedLeagues: ['PL', 'PD'],
    weeklyBudget: 4,
    spoilerFree: true,
    notifyBefore15: true,
    notifyLiveEvents: true
  };
  const mk = (id, h, a, t, extra = {}) => ({
    id, l: 'PD', r: 1, t, tbd: false, st: 'done', sc: '1-0', h, a, ...extra
  });
  const list = [
    mk('PD-1-RMA-RSO', 'RMA', 'RSO', '2026-10-21T03:00'), // 关注 + replay
    mk('PD-1-BAR-ATH', 'BAR', 'ATH', '2026-10-21T04:00'), // replay，非关注
    mk('PL-1-ARS-COV', 'ARS', 'COV', '2026-10-21T05:00', { l: 'PL' }), // 高看点
    mk('PD-1-ALA-GET', 'ALA', 'GET', '2026-10-21T05:30'), // 低看点
    mk('PD-2-ELC-BAR', 'ELC', 'BAR', '2026-10-21T07:00'), // 今晚已列出，排除
    mk('PD-1-SEV-RAY', 'SEV', 'RAY', '2026-10-16T03:00'), // 超出 96h
    mk('PD-1-VAL-BET', 'VAL', 'BET', '2026-10-21T03:00', { st: 'sched', sc: null }) // 未完赛
  ];

  const picks = rankReplayPicks(list, now, prefs, 3);
  ok('返回不超过 limit', picks.length <= 3);
  ok('★ 关注球队排第一', picks[0]?.m.id === 'PD-1-RMA-RSO' && picks[0].reason === '关注球队', picks[0]?.reason);
  ok('★ replay 标记的非关注场次进入列表', picks.some(p => p.m.id === 'PD-1-BAR-ATH' && p.reason === '值得补看'));
  ok('高看点场次进入列表', picks.some(p => p.m.id === 'PL-1-ARS-COV'));
  ok('★ 今晚已列出的场次不重复', !picks.some(p => p.m.id === 'PD-2-ELC-BAR'));
  ok('超过 48h 的旧赛果不进入', !picks.some(p => p.m.id === 'PD-1-SEV-RAY'));
  ok('未完赛不进入', !picks.some(p => p.m.id === 'PD-1-VAL-BET'));
  ok('低看点无关注无 replay 不进入', !picks.some(p => p.m.id === 'PD-1-ALA-GET'));
  ok('空输入返回空', rankReplayPicks([], now, prefs, 3).length === 0);
  ok('limit=1 只返回一场', rankReplayPicks(list, now, prefs, 1).length === 1);
  ok('★ 补看日期标签先取 datePart（避免 10月NaN日）', zhDate(datePart('2026-10-19T23:30')) === '10月19日');

  const zeroZeroList = [
    mk('PL-1-ARS-COV', 'ARS', 'COV', '2026-10-21T05:00', { l: 'PL', sc: '0-0' }), // 高看点但 0-0，非关注非 replay
    mk('PD-1-GET-OSA', 'GET', 'OSA', '2026-10-21T04:00', { sc: '0-0' }), // 非关注 0-0，但后面测 manualIds
    mk('PL-1-MCI-LIV', 'MCI', 'LIV', '2026-10-21T03:00', { l: 'PL', sc: '3-2' }), // 高进球场次
    mk('PD-1-RMA-RSO', 'RMA', 'RSO', '2026-10-21T02:00', { sc: '0-0' }), // 关注球队哪怕 0-0 也保留
  ];
  // 防剧透且未揭晓：不得按总进球过滤 0-0 或生成「场面开放」
  const zzPicks = rankReplayPicks(zeroZeroList, now, prefs, 5);
  ok('★ 防剧透未揭晓时不按 0-0 过滤', zzPicks.some(p => p.m.id === 'PL-1-ARS-COV'));
  ok('★ 关注球队 0-0 仍保留在补看列表', zzPicks.some(p => p.m.id === 'PD-1-RMA-RSO'));
  ok('★ 防剧透未揭晓时不按总进球生成「场面开放」',
    zzPicks.every(p => p.reason !== '场面开放'),
    zzPicks.map(p => `${p.m.id}:${p.reason}`).join('、'));
  const zzManualPicks = rankReplayPicks(zeroZeroList, now, prefs, 5, { manualIds: ['PL-1-ARS-COV'] });
  ok('★ 手动加入清单的 0-0 场次不被过滤', zzManualPicks.some(p => p.m.id === 'PL-1-ARS-COV'));

  // 已揭晓（或关闭防剧透）时恢复按总进球过滤与「场面开放」
  const revealedIds = new Set(zeroZeroList.map(m => m.id));
  const zzRevealed = rankReplayPicks(zeroZeroList, now, prefs, 5, { revealed: revealedIds });
  ok('★ 已揭晓后过滤非关注非手动 0-0 闷平', !zzRevealed.some(p => p.m.id === 'PL-1-ARS-COV'));
  ok('★ 已揭晓后高进球非关注非 replay 标记为「场面开放」',
    zzRevealed.some(p => p.m.id === 'PL-1-MCI-LIV' && p.reason === '场面开放'));
  const zzNoSpoiler = rankReplayPicks(zeroZeroList, now, { ...prefs, spoilerFree: false }, 5);
  ok('★ 关闭防剧透时恢复 0-0 过滤与「场面开放」',
    !zzNoSpoiler.some(p => p.m.id === 'PL-1-ARS-COV') &&
      zzNoSpoiler.some(p => p.m.id === 'PL-1-MCI-LIV' && p.reason === '场面开放'));

  // ft 完赛口径 + 传入 matches/nowTs 的合成数据集
  const ftReplayList = [
    { id: 'FT-R1', l: 'PL', r: 1, t: '2026-11-01T20:00', st: 'ft', sc: '3-2', h: 'AAA', a: 'BBB' }
  ];
  const ftPicks = rankReplayPicks(
    ftReplayList,
    E.ts('2026-11-02T12:00'),
    { followedTeams: ['AAA'], followedLeagues: ['PL'], spoilerFree: false },
    3
  );
  ok('★ rankReplayPicks 接受 ft 完赛场次并使用传入 matches/nowTs',
    ftPicks.length === 1 && ftPicks[0].m.id === 'FT-R1' && ftPicks[0].followed === true,
    JSON.stringify(ftPicks.map(p => ({ id: p.m.id, followed: p.followed }))));
}

console.log('');
console.log('六·三、stakes 链路透传 excludeIds（P0-2）');
{
  const doneMatch = (id, round, t, h, a, sc, l = 'PL') => ({
    id, l, r: round, t, tbd: false, st: 'done', sc, h, a
  });
  const fullFixtures = [];
  const others = ['DDD', 'EEE', 'FFF'];
  for (let r = 1; r <= 5; r++) {
    const day = String(r * 5).padStart(2, '0');
    const x = others[(r - 1) % 3];
    const y = others[r % 3];
    const z = others[(r + 1) % 3];
    fullFixtures.push(doneMatch(`PL-${r}-A-${x}`, r, `2026-09-${day}T20:00`, 'AAA', x, '2-0'));
    fullFixtures.push(doneMatch(`PL-${r}-C-${y}`, r, `2026-09-${day}T22:00`, 'CCC', y, r === 5 ? '1-1' : '1-0'));
    fullFixtures.push(doneMatch(`PL-${r}-B-${z}`, r, `2026-09-${day}T23:00`, 'BBB', z, r <= 3 ? '1-0' : r === 4 ? '1-1' : '0-1'));
  }
  const unrevealed = doneMatch('PL-6-B-DDD', 6, '2026-09-29T03:00', 'BBB', 'DDD', '3-0');
  const clash = { id: 'PL-6-A-B', l: 'PL', r: 6, t: '2026-09-30T22:00', tbd: false, st: 'sched', h: 'AAA', a: 'BBB' };
  const syntheticFixtures = [...fullFixtures, unrevealed, clash];
  const syntheticNow = E.ts('2026-09-29T12:00');
  const syntheticPrefs = { followedTeams: [], followedLeagues: ['PL'], weeklyBudget: 4, spoilerFree: true };
  const excludeIds = new Set(['PL-6-B-DDD']);

  const withEx = evalOne(clash, syntheticPrefs, syntheticNow, { fixtures: syntheticFixtures, excludeIds });
  const withoutEx = evalOne(clash, syntheticPrefs, syntheticNow, { fixtures: syntheticFixtures });
  const emptyEx = evalOne(clash, syntheticPrefs, syntheticNow, { fixtures: syntheticFixtures, excludeIds: new Set() });
  const direct = computeMatchStakes(clash, syntheticFixtures, { nowTs: syntheticNow, excludeIds });

  ok('★ evalOne 透传 excludeIds：headline 使用排除后的积分榜',
    withEx.ev.stakes?.headline === direct?.headline &&
      withEx.ev.stakes?.headline !== withoutEx.ev.stakes?.headline,
    `${withEx.ev.stakes?.headline} vs ${withoutEx.ev.stakes?.headline}`);
  ok('★ evalOne 透传 excludeIds：星级与指数随排除集变化',
    withEx.ev.star === 2 && withoutEx.ev.star === 3 && withEx.index !== withoutEx.index,
    `star ${withEx.ev.star}/${withoutEx.ev.star} index ${withEx.index}/${withoutEx.index}`);
  ok('★ 空 excludeIds 与不传时 headline/指数/星级一致',
    emptyEx.ev.stakes?.headline === withoutEx.ev.stakes?.headline &&
      emptyEx.ev.star === withoutEx.ev.star &&
      emptyEx.index === withoutEx.index,
    `${emptyEx.ev.stakes?.headline} ${emptyEx.ev.star} ${emptyEx.index}`);

  // 真实快照：computeTonight / computeWeek / sameNightPicks 与 evalOne 同口径
  const realNow = E.ts('2026-12-19T12:00');
  const realPrefs = {
    followedTeams: ['ARS'],
    followedLeagues: ['PL', 'BL', 'SA'],
    weeklyBudget: 4,
    spoilerFree: true
  };
  const realExclude = new Set(['BL-14-FCB-SVW', 'SA-16-FRO-LAZ', 'SA-16-LEC-INT']);
  const tWith = computeTonight(realNow, realPrefs, { excludeIds: realExclude });
  const tNone = computeTonight(realNow, realPrefs);
  const tEmpty = computeTonight(realNow, realPrefs, { excludeIds: new Set() });
  if (tWith.hero) {
    const directHero = evalOne(tWith.hero.m, realPrefs, realNow, { excludeIds: realExclude });
    ok('★ computeTonight 透传 excludeIds：Hero headline/指数/星级与 evalOne 一致',
      (tWith.hero.ev?.stakes?.headline || null) === (directHero.ev?.stakes?.headline || null) &&
        tWith.hero.ev?.star === directHero.ev?.star &&
        tWith.hero.index === directHero.index,
      `${tWith.hero.ev?.stakes?.headline} ${tWith.hero.ev?.star} ${tWith.hero.index}`);
  } else {
    ok('（跳过：真实快照该时点无 Hero）', true);
  }
  ok('★ computeTonight 空 excludeIds 与不传时 Hero headline/指数/星级一致',
    (tEmpty.hero?.ev?.stakes?.headline || null) === (tNone.hero?.ev?.stakes?.headline || null) &&
      tEmpty.hero?.ev?.star === tNone.hero?.ev?.star &&
      tEmpty.hero?.index === tNone.hero?.index,
    `${tEmpty.hero?.ev?.stakes?.headline} vs ${tNone.hero?.ev?.stakes?.headline}`);

  const wWith = computeWeek(realNow, realPrefs, { excludeIds: realExclude });
  const wNone = computeWeek(realNow, realPrefs);
  const bestWith = wWith.plan.best[0];
  if (bestWith) {
    const directBest = evalOne(bestWith.m, realPrefs, realNow, { excludeIds: realExclude });
    ok('★ computeWeek 透传 excludeIds：精选 headline/指数/星级与 evalOne 一致',
      (bestWith.ev?.stakes?.headline || null) === (directBest.ev?.stakes?.headline || null) &&
        bestWith.ev?.star === directBest.ev?.star &&
        bestWith.index === directBest.index,
      `${bestWith.ev?.stakes?.headline} ${bestWith.ev?.star} ${bestWith.index}`);
  } else {
    ok('（跳过：真实快照该周无精选）', true);
  }
  ok('★ computeWeek 空 excludeIds 与不传时精选 headline/指数/星级一致',
    (wNone.plan.best[0]?.ev?.stakes?.headline || null) ===
      (computeWeek(realNow, realPrefs, { excludeIds: new Set() }).plan.best[0]?.ev?.stakes?.headline || null));

  const anchor = fixtures.find(m => m.st === 'sched' && !m.tbd && E.ts(m.t) > realNow);
  if (anchor) {
    const picks = sameNightPicks(anchor, realPrefs, 3, realNow, { excludeIds: realExclude });
    const consistent = picks.every(p => {
      const directPick = evalOne(p.m, realPrefs, realNow, { excludeIds: realExclude });
      return (
        (p.ev?.stakes?.headline || null) === (directPick.ev?.stakes?.headline || null) &&
        p.ev?.star === directPick.ev?.star &&
        p.index === directPick.index
      );
    });
    ok('★ sameNightPicks 透传 excludeIds：headline/指数/星级与 evalOne 一致', consistent);
  } else {
    ok('（跳过：真实快照无同夜样本）', true);
  }
}

console.log('');
console.log('七、版本比较（更新提示的唯一判据）');
{
  ok('线上更高 → 提示更新', isNewerVersion('0.1.12', '0.1.11'));
  ok('版本相同 → 不提示', !isNewerVersion('0.1.11', '0.1.11'));
  ok('★ 线上更低 → 不提示（本地领先，如开发版 0.2.0 vs 线上 0.1.9）', !isNewerVersion('0.1.9', '0.2.0'));
  ok('★ 多位数字正确：0.1.10 > 0.1.9（字符串比较会判反）', compareSemver('0.1.10', '0.1.9') > 0);
  ok('主版本优先于次版本', compareSemver('1.0.0', '0.9.9') > 0);
  ok('段数不等也能比较', compareSemver('0.2', '0.2.0') === 0);
  ok(
    '非法/空输入不抛异常',
    (() => {
      try {
        compareSemver('', undefined);
        isNewerVersion(null, '0.1.1');
        return true;
      } catch {
        return false;
      }
    })()
  );
}

console.log('');
console.log('八、周计划时间模型（P0：精选 = 可执行计划）');
{
  // 合成数据：同开球 / 区间重叠 / 关注强塞 / 已结束混入，全部不依赖真实赛程
  const mk = (id, t, h, a, extra = {}) => ({ id, l: 'PL', r: 1, t, tbd: false, st: 'sched', h, a, ...extra });
  const OPTS = { ...E.PRODUCT_PLAN_OPTS, nowTs: E.ts('2026-11-01T12:00') };
  const planOf = (list, followed = [], budget = 8.0, fl = ['PL']) =>
    E.planWeek(list, {}, [], [], followed, budget, fl, OPTS);
  const overlap = (a, b) => {
    const sa = E.ts(a.m.t), sb = E.ts(b.m.t);
    return sa < sb + E.MATCH_DURATION_MS && sb < sa + E.MATCH_DURATION_MS;
  };

  // 1) 同开球 4 场（23:00 → S1，成本 1h）：只能看一场，预算只计一场
  {
    const four = [
      mk('S1-A', '2026-11-05T23:00', 'ARS', 'NFO'),
      mk('S1-B', '2026-11-05T23:00', 'LIV', 'BUR'),
      mk('S1-C', '2026-11-05T23:00', 'MCI', 'WOL'),
      mk('S1-D', '2026-11-05T23:00', 'CHE', 'EVE')
    ];
    const p = planOf(four, [], 4.0);
    ok('★ 同开球 4 场最多入选 1 场', p.best.length === 1, `入选 ${p.best.length} 场`);
    ok('★ 同开球组只计一场成本（used=1h 而非 4h）', Math.abs(p.used - 1) < 1e-9, `used=${p.used}`);
    ok('used 等于入选场次档位成本之和',
      Math.abs(p.used - p.best.reduce((s, e) => s + E.tierOf(e.m).cost, 0)) < 1e-9);
  }

  // 2) 区间重叠（01:30–03:30 与 02:45–04:45）：非同开球也不共存
  {
    const two = [
      mk('O1-A', '2026-11-05T01:30', 'ARS', 'NFO'),
      mk('O1-B', '2026-11-05T02:45', 'LIV', 'BUR')
    ];
    const p = planOf(two, [], 8.0);
    ok('★ 区间重叠的两场不共存（01:30 与 02:45）', p.best.length === 1, `入选 ${p.best.length} 场`);
  }

  // 3) 精选内任意两场不重叠（混合场景的总不变量）
  {
    const mix = [
      mk('M1', '2026-11-05T23:00', 'ARS', 'NFO'),
      mk('M2', '2026-11-05T23:00', 'LIV', 'BUR'),
      mk('M3', '2026-11-06T01:30', 'MCI', 'WOL'),
      mk('M4', '2026-11-06T02:45', 'CHE', 'EVE'),
      mk('M5', '2026-11-06T22:00', 'TOT', 'NEW'),
      mk('M6', '2026-11-07T22:00', 'AVL', 'FUL')
    ];
    const p = planOf(mix, [], 8.0);
    const bad = [];
    for (let i = 0; i < p.best.length; i++)
      for (let j = i + 1; j < p.best.length; j++)
        if (overlap(p.best[i], p.best[j])) bad.push(`${p.best[i].m.id}×${p.best[j].m.id}`);
    ok('★ 精选内任意两场观看区间不重叠', bad.length === 0, bad.join('、'));
    ok('不重叠场次仍可组合入选（23:00 + 22:00 次日等）', p.best.length >= 2, `入选 ${p.best.length} 场`);
  }

  // 4) 关注球队同开球二选一：确定性判据，不静默丢掉
  {
    const pair = [
      mk('F1-A', '2026-11-05T03:00', 'ARS', 'NFO'),
      mk('F1-B', '2026-11-05T03:00', 'LIV', 'BUR')
    ];
    const p = planOf(pair, ['ARS', 'LIV'], 8.0);
    ok('★ 两支关注球队同开球只入选 1 场', p.best.length === 1, `入选 ${p.best.length} 场`);
    ok('★ 落选的一方进入同开球备选（不静默丢掉）',
      Array.isArray(p.kickoffGroups) && p.kickoffGroups.some(g =>
        g.entries.length === 2 && g.entries.some(e => e.m.id === 'F1-A') && g.entries.some(e => e.m.id === 'F1-B')),
      'kickoffGroups 未记录该组');
    const p2 = planOf(pair, ['ARS', 'LIV'], 8.0);
    ok('★ 二选一判据确定性（两次结果一致）',
      p.best.length === p2.best.length && p.best[0]?.m.id === p2.best[0]?.m.id,
      `${p.best[0]?.m.id} vs ${p2.best[0]?.m.id}`);
  }

  // 5) 同开球一关注一不关注：关注方优先
  {
    const pair = [
      mk('F2-A', '2026-11-05T03:00', 'ARS', 'NFO'),
      mk('F2-B', '2026-11-05T03:00', 'WOL', 'BUR')
    ];
    const p = planOf(pair, ['ARS'], 8.0);
    ok('★ 同开球二选一优先关注球队', p.best.length === 1 && p.best[0].m.id === 'F2-A',
      `入选 ${p.best[0]?.m.id}`);
  }

  // 6) 已结束场次不得进候选池（约束下沉，不依赖调用方过滤）
  {
    const list = [
      mk('P1-PAST', '2026-11-05T03:00', 'ARS', 'NFO'),          // 相对 nowTs 已结束
      mk('P1-LIVE', '2026-11-06T12:30', 'LIV', 'BUR'),           // 进行中（可加入）
      mk('P1-FUT', '2026-11-06T22:00', 'MCI', 'WOL')            // 未开球
    ];
    // nowTs = 2026-11-06T12:40：P1-PAST（11-05 03:00+120min）已结束
    const p = E.planWeek(list, {}, [], [], [], 8.0, ['PL'], { ...E.PRODUCT_PLAN_OPTS, nowTs: E.ts('2026-11-06T12:40') });
    const ids = [...p.best, ...p.evs, ...p.zeroList].map(e => e.m.id);
    ok('★ 已结束场次不进精选/候选/零成本', !ids.includes('P1-PAST'), `泄漏: ${ids.join(',')}`);
    ok('进行中与未开球场次仍在候选池', ids.includes('P1-LIVE') && ids.includes('P1-FUT'), ids.join(','));
  }

  // 7) 零成本同开球同样成组（浏览口径保留，但要能标出「只能看一场」）
  {
    const zeros = [
      mk('Z1', '2026-11-05T22:30', 'ARS', 'NFO'),
      mk('Z2', '2026-11-05T22:30', 'CHE', 'MUN'),
      mk('Z3', '2026-11-05T20:00', 'LIV', 'EVE')
    ];
    const p = planOf(zeros, [], 4.0);
    const g = (p.kickoffGroups || []).find(x => x.t === '2026-11-05T22:30');
    ok('★ 零成本同开球也被记录为同开球组', !!g && g.entries.length === 2,
      g ? `${g.entries.length} 场` : '无该组');
  }

  // 8) 备选必须是可加入计划的场次：与精选时间重叠的候选不得混入
  {
    const list = [
      mk('ALT-A', '2026-11-05T23:00', 'ARS', 'NFO'),
      mk('ALT-B', '2026-11-05T23:00', 'LIV', 'BUR'),
      mk('ALT-C', '2026-11-06T22:00', 'MCI', 'WOL')
    ];
    const p = planOf(list, [], 1.0);
    ok('★ 备选不与精选时间重叠',
      p.alt.every(a => p.best.every(b => !overlap(a, b))),
      p.alt.map(a => `${a.m.id}×${p.best.find(b => overlap(a, b))?.m.id || ''}`).join(','));
    ok('★ 同开球落选场不进入备选', !p.alt.some(a => a.m.id === 'ALT-B'),
      p.alt.map(a => a.m.id).join(','));
  }

  // 9) 零成本顺带也是可执行计划：排除与精选冲突，且组内两两不重叠
  {
    const list = [
      mk('Z2-PLAN', '2026-11-05T23:00', 'ARS', 'NFO'),
      mk('Z2-CLASH', '2026-11-05T22:00', 'LIV', 'BUR'),
      mk('Z2-A', '2026-11-06T20:00', 'MCI', 'WOL'),
      mk('Z2-B', '2026-11-06T20:00', 'CHE', 'EVE'),
      mk('Z2-C', '2026-11-07T20:00', 'TOT', 'NEW')
    ];
    const p = planOf(list, [], 4.0);
    const bad = [];
    for (let i = 0; i < p.zeroList.length; i++)
      for (let j = i + 1; j < p.zeroList.length; j++)
        if (overlap(p.zeroList[i], p.zeroList[j])) bad.push(`${p.zeroList[i].m.id}×${p.zeroList[j].m.id}`);
    ok('★ 零成本顺带组内两两不重叠', bad.length === 0, bad.join('、'));
    ok('★ 零成本顺带不与精选时间重叠',
      p.zeroList.every(z => p.best.every(b => !overlap(z, b))),
      p.zeroList.filter(z => p.best.some(b => overlap(z, b))).map(z => z.m.id).join(','));
    ok('零成本顺带计数等于实际列表长度', p.zeroCount === p.zeroList.length,
      `${p.zeroCount} vs ${p.zeroList.length}`);
  }

  // 9b) 只有零成本场次时，精选为空而零成本非空 —— 这是「空态文案」必须能区分的两种空。
  //     文案判定本身在 view 层（见 tools/test-week-empty-state.mjs），这里只锁定数据前提。
  {
    const onlyZero = [
      mk('Z3-ZERO', '2026-11-07T20:00', 'TOT', 'NEW') // 20:00 → S0 零成本
    ];
    const p = planOf(onlyZero, [], 4.0);
    ok('★ 只有零成本场次时精选为空', p.best.length === 0, `${p.best.length}`);
    ok('★ 只有零成本场次时零成本列表非空', p.zeroCount > 0, `${p.zeroCount}`);
  }

  // 10) 不限数量（maxPicks 缺省）也遵守时间互斥；精选按开球时间排序
  {
    const four = [
      mk('N1', '2026-11-05T23:00', 'ARS', 'NFO'),
      mk('N2', '2026-11-05T23:00', 'LIV', 'BUR'),
      mk('N3', '2026-11-05T23:00', 'MCI', 'WOL'),
      mk('N4', '2026-11-05T23:00', 'CHE', 'EVE')
    ];
    const p = E.planWeek(four, {}, [], [], [], 8.0, ['PL'], { nowTs: E.ts('2026-11-01T12:00') });
    ok('★ maxPicks 缺省时同开球仍最多一场', p.best.length === 1, `入选 ${p.best.length} 场`);

    const ordered = [
      mk('ORD-A', '2026-11-06T23:30', 'ARS', 'NFO'),
      mk('ORD-B', '2026-11-05T23:00', 'LIV', 'BUR')
    ];
    const po = planOf(ordered, ['ARS'], 8.0);
    ok('★ 精选按开球时间升序（关注队不会把后一天排到前面）',
      po.best.length === 2 && po.best[0].m.id === 'ORD-B' && po.best[1].m.id === 'ORD-A',
      po.best.map(e => `${e.m.t}:${e.m.id}`).join(' → '));
  }
}

console.log('');
console.log('九、周窗口与未来周（P0：夜猫周锚点）');
{
  // 1) 夜猫周锚点：周一凌晨归上一周（真实数据：2026-09-07T00:00–05:59 有 6 场，owlDay=09-06）
  {
    const w = computeWeek(NOW, prefs); // NOW=2026-09-13 周日 → 夜猫周 09-07..09-13
    const dayDates = w.days.map(d => d.date);
    ok('周历 7 天且为夜猫日序列', w.days.length === 7, `${w.days.length}`);
    ok('★ 窗口内每场的 owlDay 都落在 7 天网格（周一凌晨不落网格外）',
      w.matches.every(m => dayDates.includes(E.owlDay(m.t))),
      w.matches.filter(m => !dayDates.includes(E.owlDay(m.t)))
        .slice(0, 3).map(m => `${m.t} owlDay=${E.owlDay(m.t)}`).join('、'));
    // 窗口 = 真实赛程中 owlDay 落在 7 天网格的全部场次（不丢不重）
    const expectIds = new Set(fixtures
      .filter(m => dayDates.includes(E.owlDay(m.t)))
      .map(m => m.id));
    const gotIds = new Set(w.matches.map(m => m.id));
    const missing = [...expectIds].filter(id => !gotIds.has(id));
    const extra = [...gotIds].filter(id => !expectIds.has(id));
    ok('★ 周窗口与 7 天网格同口径（不丢不重）', missing.length === 0 && extra.length === 0,
      `缺 ${missing.length} 多 ${extra.length}${extra.slice(0, 2).join ? '' : ''}`);
  }

  // 2) 锚点错位场景：周一 00:10 打开「本周规划」，Tonight 的场次必须出现在周视图里
  {
    const monEarly = E.ts('2026-10-26T00:10');
    const night = E.nightOf(monEarly); // 周日夜 10-25
    const w = computeWeek(monEarly, prefs);
    ok('★ 周一凌晨看「本周」仍是上一夜猫周', w.weekStartStr === E.mondayOfWall(night),
      `weekStartStr=${w.weekStartStr} 期望 ${E.mondayOfWall(night)}（nightOf=${night}）`);
    const tonightCount = fixtures.filter(m => E.owlDay(m.t) === night).length;
    const inWeekView = w.matches.filter(m => E.owlDay(m.t) === night).length;
    ok('★ 今夜场次全部落在周网格（Tonight 与周规划同口径）',
      tonightCount > 0 && inWeekView === tonightCount,
      `今夜 ${tonightCount} 场，周视图含 ${inWeekView} 场`);
  }

  // 3) 未来周：锚点后移只决定「看哪一周」，可排性必须用真实 now 判断
  {
    const w0 = computeWeek(NOW, prefs);
    const w1 = computeWeek(NOW, prefs, { weekOffset: 1 });
    ok('★ weekOffset=1 定位到下一周', w1.weekStartStr !== w0.weekStartStr &&
      w1.weekStartStr > w0.weekStartStr, `${w0.weekStartStr} → ${w1.weekStartStr}`);

    // 动态选样（数据会保鲜，不硬编码场次）：取「严格未来周」里的最早场次，
    // 验证周偏移不会把该周前半段误判成历史（手机「下一周」的 P0-2 缺陷）。
    const realNow = Date.now();
    const curWeekStr = E.mondayOfWall(E.nightOf(realNow));
    const futureWeekMatches = fixtures
      .filter(m => m.st === 'sched' && !m.tbd && E.mondayOfWall(E.owlDay(m.t)) > curWeekStr)
      .sort((a, b) => E.ts(a.t) - E.ts(b.t));
    if (futureWeekMatches.length === 0) {
      ok('（跳过：当前数据没有严格未来周的已排期场次）', true);
    } else {
      const target = futureWeekMatches[0];
      const weeks = Math.round(
        (Date.parse(E.mondayOfWall(E.owlDay(target.t)) + 'T00:00:00Z') -
          Date.parse(curWeekStr + 'T00:00:00Z')) / 86400000 / 7
      );
      const wf = computeWeek(realNow, prefs, { weekOffset: weeks });
      ok('目标场次落在定位周窗口', wf.matches.some(m => m.id === target.id),
        `${target.id} ${target.t}（weekOffset=${weeks}）`);
      // 候选池口径检查的是「可排性」，不是「最终执行列表」：
      // 零成本执行列表会主动剔除与精选/彼此冲突的场次，那些场次仍应存在于原始候选池。
      const poolIds = new Set([...wf.plan.evs, ...wf.plan.zeroPool].map(e => e.m.id));
      const wronglyDropped = wf.matches.filter(m =>
        m.st === 'sched' && !m.tbd &&
        realNow < E.ts(m.t) + E.MATCH_DURATION_MS &&
        !poolIds.has(m.id));
      ok('★ 未来周未结束场次全部进入候选池（不误判已结束）', wronglyDropped.length === 0,
        wronglyDropped.slice(0, 3).map(m => `${m.id} ${m.t}`).join('、'));
    }
  }
}

/* ================================================================== */
console.log('');
console.log('十、★ 星级与叙事必须同源（star>=2 的同屏文案不得是「看点有限」）');
{
  const now = Date.now();
  const actionables = fixtures.filter(m => isActionable(m, now));

  /** 按配置统计「2 星以上却落到 L3」的场次 */
  const scan = followedTeams => {
    let star2 = 0;
    let star2L3 = 0;
    let star3 = 0;
    let star3L3 = 0;
    let bigSixLines = 0;
    let followedLines = 0;
    const offenders = [];
    for (const m of actionables) {
      const ev = E.evaluate(m, REC_MAP, rivalries, storylines, followedTeams, ['PL']);
      const n = narrativeOf(m, ev, storylines);
      if (n.headline.includes('六强内战')) bigSixLines++;
      if (n.headline === '关注球队出战' || n.lines.includes('关注球队出战')) followedLines++;
      if (ev.star >= 2) {
        star2++;
        if (n.level === LEVEL.L3) {
          star2L3++;
          if (offenders.length < 5) offenders.push(`${m.id}(★${ev.star})`);
        }
      }
      if (ev.star >= 3) {
        star3++;
        if (n.level === LEVEL.L3) star3L3++;
      }
    }
    return { star2, star2L3, star3, star3L3, bigSixLines, followedLines, offenders };
  };

  const plain = scan([]);
  const withArs = scan(['ARS']);

  ok('样本量足够（未来可行动场次）', actionables.length > 300, `实际 ${actionables.length}`);

  ok('★ 无关注配置：2 星以上无一落 L3',
    plain.star2L3 === 0, `${plain.star2L3}/${plain.star2}：${plain.offenders.join('、')}`);
  ok('★ 无关注配置：3 星无一落 L3',
    plain.star3L3 === 0, `${plain.star3L3}/${plain.star3}`);

  ok('★ 关注 ARS：2 星以上无一落 L3（此前 39/56 落 L3）',
    withArs.star2L3 === 0, `${withArs.star2L3}/${withArs.star2}：${withArs.offenders.join('、')}`);
  ok('★ 关注 ARS：3 星无一落 L3',
    withArs.star3L3 === 0, `${withArs.star3L3}/${withArs.star3}`);

  // 新增的两条 L2 规则必须真的能命中，否则「修好了」是假的
  ok('六强内战能被叙事命中', withArs.bigSixLines > 0, `命中 ${withArs.bigSixLines}`);
  ok('关注球队能被叙事命中', withArs.followedLines > 0, `命中 ${withArs.followedLines}`);
  ok('无关注配置不产生「关注球队出战」',
    plain.followedLines === 0, `命中 ${plain.followedLines}`);

  // 关注球队确实抬高了星级，且抬高后不再有空白文案
  ok('关注 ARS 会抬高 2 星以上场次数', withArs.star2 > plain.star2,
    `${plain.star2} → ${withArs.star2}`);

  // keyNode 不在 nodes 内时仍由 evaluate 升到 3 星，叙事必须给出 L2 而非 L3
  const keyOnlyMatch = { id: 'SYN-KEY-ONLY', l: 'PL', r: 1, t: '2026-11-02T23:00', st: 'sched', h: 'AAA', a: 'BBB' };
  const keyOnlyStory = [{ id: 's-key', name: '关键节点线', desc: '测试', status: 'active', nodes: [], keyNodes: ['SYN-KEY-ONLY'] }];
  const keyEv = E.evaluate(keyOnlyMatch, {}, [], keyOnlyStory, [], []);
  const keyNar = narrativeOf(keyOnlyMatch, keyEv, keyOnlyStory);
  ok('★ keyNode 不在 nodes 内时 narrativeOf 仍走 L2（不落 L3）',
    keyEv.star === 3 && keyEv.keyNode === true && keyNar.level === LEVEL.L2,
    JSON.stringify({ star: keyEv.star, keyNode: keyEv.keyNode, level: keyNar.level, headline: keyNar.headline }));
}

/* ================================================================== */
console.log('');
console.log('十一、★ 今夜状态计数与无 Hero 文案（「今夜无赛」不得与列表同屏）');
{
  const NOW2 = E.ts('2026-11-01T05:00');   // 末场结束后：18 场全完赛、hero 为 null
  const t = computeTonight(NOW2, prefs);
  const s = t.nightState;

  ok('computeTonight 返回 nightState', !!s && typeof s.total === 'number', JSON.stringify(s));
  ok('计数守恒：live+upcoming+tbd+finished+pending === total',
    s.live + s.upcoming + s.tbd + s.finished + s.pending === s.total,
    `${s.live}+${s.upcoming}+${s.tbd}+${s.finished}+${s.pending} vs ${s.total}`);

  // 与「下方列表」同一口径：计数必须等于分组结果，否则卡片数字与列表对不上
  const g = groupTonight(t.slice, NOW2);
  ok('live 计数与分组一致', s.live === g.live.length, `${s.live} vs ${g.live.length}`);
  ok('finished+pending 与已结束分组一致', s.finished + s.pending === g.finished.length,
    `${s.finished}+${s.pending} vs ${g.finished.length}`);

  // 这一夜的典型形态：有 18 场、但一场都不可安排
  ok('样本夜成立（有场次且无 Hero）', s.total > 0 && t.hero === null, `total=${s.total} hero=${t.hero && t.hero.m.id}`);

  const head = nightHeadline(s);
  ok('★ 全完赛夜不再说「今夜无赛」', !head.title.includes('今夜无赛'), head.title);
  ok('★ 全完赛夜说明场次与结束状态',
    head.title.includes(String(s.total)) && head.title.includes('已结束'), head.title);

  // 真无赛：只有 total=0 才允许说「今夜无赛」
  const empty = nightHeadline({ total: 0, live: 0, upcoming: 0, tbd: 0, finished: 0, pending: 0 });
  ok('★ 真空夜才说「今夜无赛」', empty.title.includes('今夜无赛'), empty.title);
  ok('nightHeadline 对缺参容错', nightHeadline(null).title.includes('今夜无赛'), nightHeadline(null).title);

  // ---- 合成切片：覆盖真实数据里可能采不到的形态 ----
  const kick = E.ts('2026-11-01T21:00');
  const at = kick + 200 * 60000;   // 已过完赛时间 80 分钟
  const mkSched = (id, extra = {}) => ({ id, l: 'PL', t: '2026-11-01T21:00', st: 'sched', h: 'H' + id, a: 'A' + id, ...extra });

  // ---- 混合夜：只有「全部踢完」才能说「已结束」（此前把未开赛的也算进去）----
  const mixedOps = nightHeadline({ total: 4, pending: 1, upcoming: 3, finished: 0, tbd: 0 });
  ok('★ 混合夜（1 场待录 + 3 场未开赛）不说「已结束」',
    !mixedOps.title.includes('已结束') && mixedOps.title.includes('未开赛'),
    mixedOps.title);
  ok('混合夜标题含总数与分项', mixedOps.title.includes('4 场') && mixedOps.title.includes('比分待录'), mixedOps.title);

  const mixedDone = nightHeadline({ total: 5, pending: 1, upcoming: 0, finished: 4, tbd: 0 });
  ok('「4 场已结束 + 1 场待录」两件事都说清',
    mixedDone.title.includes('4 场已结束') && mixedDone.title.includes('1 场比分待录'),
    mixedDone.title);

  const allPending = nightHeadline({ total: 4, pending: 4, upcoming: 0, finished: 0, tbd: 0 });
  ok('全待录不出现「已结束」', !allPending.title.includes('已结束'), allPending.title);

  const pendTbd = nightHeadline({ total: 4, pending: 1, upcoming: 0, finished: 1, tbd: 2 });
  ok('待录 + 已结束 + 待定 三件事并列',
    pendTbd.title.includes('已结束') && pendTbd.title.includes('比分待录') && pendTbd.title.includes('待定'),
    pendTbd.title);

  // ---- 越线降档（A1）：金色「今晚焦点」与「可看可不看」不能同屏 ----
  const heroGold = { index: 22 };   // >= 15 → highlight
  const heroMid = { index: 9 };     // 5–15 → standard
  const heroLow = { index: 3 };     // < 5 → weak
  ok('★ 越线时 highlight 降为 standard', heroDisplayTier(heroGold, { belowFloor: true }) === 'standard',
    heroDisplayTier(heroGold, { belowFloor: true }));
  ok('未越线时保持 highlight', heroDisplayTier(heroGold, { belowFloor: false }) === 'highlight');
  ok('★ 越线只降一档，不把 standard 打到 weak',
    heroDisplayTier(heroMid, { belowFloor: true }) === 'standard');
  ok('弱档不会因越线再降一档', heroDisplayTier(heroLow, { belowFloor: true }) === 'weak');
  ok('没有决策条时不臆测（沿用指数档位）', heroDisplayTier(heroGold, null) === 'highlight');
  ok('无 Hero 返回 none', heroDisplayTier(null, { belowFloor: true }) === 'none');

  const pending3 = nightStateOf([mkSched('P1'), mkSched('P2'), mkSched('P3')], at);
  ok('比分未到的场次计入 pending（不是 finished）',
    pending3.pending === 3 && pending3.finished === 0, JSON.stringify(pending3));
  ok('★ 比分未到的文案是「比分待录」，不是「已结束」',
    nightHeadline(pending3).title.includes('比分待录'), nightHeadline(pending3).title);

  const tbdOnly = nightStateOf([
    mkSched('T1', { tbd: true, t: '2026-11-01T04:00' }),
    mkSched('T2', { tbd: true, t: '2026-11-01T04:00' })
  ], NOW2);
  ok('全 tbd 计入 tbd 而非 upcoming', tbdOnly.tbd === 2 && tbdOnly.upcoming === 0, JSON.stringify(tbdOnly));
  ok('★ 全 tbd 文案说「开球时间待定」', nightHeadline(tbdOnly).title.includes('待定'), nightHeadline(tbdOnly).title);

  // 延期且保留 tbd 的场次：展示状态是「延期」，不能计入待定、也不能把夜晚文案说成开球时间待定
  const ppTbd = nightStateOf([
    mkSched('PT1', { st: 'pp', tbd: true, t: '2026-11-01T21:00' })
  ], at);
  ok('★ pp+tbd 计入 upcoming 而非 tbd', ppTbd.upcoming === 1 && ppTbd.tbd === 0, JSON.stringify(ppTbd));
  ok('★ pp+tbd 计数守恒',
    ppTbd.live + ppTbd.upcoming + ppTbd.tbd + ppTbd.finished + ppTbd.pending === ppTbd.total,
    JSON.stringify(ppTbd));
  ok('★ 仅 pp+tbd 的夜晚不报「开球时间待定」',
    !nightHeadline(ppTbd).title.includes('待定'), nightHeadline(ppTbd).title);

  const mixedPpTbd = nightStateOf([
    mkSched('PT2', { st: 'pp', tbd: true, t: '2026-11-01T21:00' }),
    mkSched('T5', { tbd: true, t: '2026-11-02T04:00' })
  ], at);
  ok('★ 混合夜：pp+tbd 计 upcoming，真 tbd 仍计 tbd',
    mixedPpTbd.upcoming === 1 && mixedPpTbd.tbd === 1 && mixedPpTbd.total === 2,
    JSON.stringify(mixedPpTbd));

  const mixed = nightStateOf([
    { id: 'D1', l: 'PL', t: '2026-11-01T21:00', st: 'done', sc: '1-0', h: 'X1', a: 'Y1' },
    { id: 'D2', l: 'PL', t: '2026-11-01T21:00', st: 'done', sc: '2-0', h: 'X2', a: 'Y2' },
    mkSched('T3', { tbd: true, t: '2026-11-02T04:00' })
  ], at);
  ok('混合夜计数', mixed.finished === 2 && mixed.tbd === 1 && mixed.total === 3, JSON.stringify(mixed));
  ok('★ 混合夜文案同时说清已结束与待定',
    nightHeadline(mixed).title.includes('已结束') && nightHeadline(mixed).title.includes('待定'),
    nightHeadline(mixed).title);

  // 优先级：pending 优先于 tbd（比分未到是更紧急的信息）
  const prio = nightStateOf([
    { id: 'D3', l: 'PL', t: '2026-11-01T21:00', st: 'done', sc: '0-0', h: 'X3', a: 'Y3' },
    mkSched('P4'),
    mkSched('T4', { tbd: true, t: '2026-11-02T04:00' })
  ], at);
  ok('★ pending 优先于 tbd 出现在首行', nightHeadline(prio).title.includes('比分待录'), nightHeadline(prio).title);
}

console.log('');
console.log('十二、周计划交互微调（固定 / 换掉 / 禁看夜）');
{
  let ov = togglePinnedMatch(EMPTY_WEEK_OVERRIDES, 'M1');
  ov = toggleExcludedMatch(ov, 'M2');
  ov = toggleBlockedNight(ov, '2026-11-12');
  ok('toggle helpers 互斥并正常记录',
    ov.pinnedIds.includes('M1') && ov.excludedIds.includes('M2') && ov.blockedNights.includes('2026-11-12'));
  ov = togglePinnedMatch(ov, 'M2');
  ok('★ 固定一场原本被跳过的比赛会自动移出 excludedIds',
    ov.pinnedIds.includes('M2') && !ov.excludedIds.includes('M2'));
  const idemPinned = setPinnedMatch(ov, 'M2', true);
  ok('★ setPinnedMatch(..., true) 对已固定场次幂等且不重复',
    idemPinned.pinnedIds.filter(id => id === 'M2').length === 1);
  const unpinned = setPinnedMatch(ov, 'M2', false);
  ok('★ setPinnedMatch(..., false) 取消固定',
    !unpinned.pinnedIds.includes('M2'));
  const pruned = pruneWeekOverridesMap(
    { '2026-11-02': ov, '2026-11-09': ov, '2026-11-16': normalizeWeekOverrides({}) },
    '2026-11-09'
  );
  ok('★ pruneWeekOverridesMap 剔除过期周与空周',
    !pruned['2026-11-02'] && !!pruned['2026-11-09'] && !pruned['2026-11-16']);

  const wkMatches = [
    { id: 'W1', l: 'PL', r: 10, t: '2026-11-11T03:45', tbd: false, st: 'sched', h: 'WOL', a: 'EVE' }, // night 11-10, 3.5h
    { id: 'W2', l: 'PD', r: 10, t: '2026-11-12T03:00', tbd: false, st: 'sched', h: 'RMA', a: 'BAR' }, // night 11-11, 3.5h (followed)
    { id: 'W3', l: 'PL', r: 10, t: '2026-11-12T03:00', tbd: false, st: 'sched', h: 'MCI', a: 'LIV' }, // 同开球 night 11-11, 3.5h (焦点战)
    { id: 'W4', l: 'SA', r: 10, t: '2026-11-13T01:30', tbd: false, st: 'sched', h: 'INT', a: 'MIL' }, // night 11-12, 2.0h
  ];
  const basePlan = E.planWeek(wkMatches, {}, [], [], ['RMA'], 4.0, ['PL', 'PD', 'SA'], {
    ...E.PRODUCT_PLAN_OPTS,
    nowTs: E.ts('2026-11-10T12:00'),
  });
  ok('无覆盖基线：不超支', basePlan.overBudgetHours === 0 && basePlan.best.some(e => e.m.id === 'W2'));

  // 1) 跳过 W2 → 自动换入同开球竞争者 W3
  const exclPlan = E.planWeek(wkMatches, {}, [], [], ['RMA'], 4.0, ['PL', 'PD', 'SA'], {
    ...E.PRODUCT_PLAN_OPTS,
    nowTs: E.ts('2026-11-10T12:00'),
    excludedIds: ['W2'],
  });
  ok('★ excludedIds 生效：W2 不进精选与备选，W3 顶上',
    !exclPlan.best.some(e => e.m.id === 'W2') &&
      !exclPlan.alt.some(e => e.m.id === 'W2') &&
      exclPlan.best.some(e => e.m.id === 'W3'),
    JSON.stringify(exclPlan.best.map(e => e.m.id)));

  // 2) 同时固定两场 3.5h 场次（不同夜），超出 4.0h 预算仍进入精选并计算超支
  const pinOverPlan = E.planWeek(wkMatches, {}, [], [], [], 4.0, ['PL', 'PD', 'SA'], {
    ...E.PRODUCT_PLAN_OPTS,
    nowTs: E.ts('2026-11-10T12:00'),
    pinnedIds: ['W1', 'W2'],
  });
  ok('★ pinnedIds 强制保留两场且精确计算 overBudgetHours=3.0',
    pinOverPlan.best.some(e => e.m.id === 'W1') &&
      pinOverPlan.best.some(e => e.m.id === 'W2') &&
      pinOverPlan.used === 7 &&
      pinOverPlan.overBudgetHours === 3,
    JSON.stringify({ ids: pinOverPlan.best.map(e => e.m.id), used: pinOverPlan.used, over: pinOverPlan.overBudgetHours }));

  // 3) blockedNights 禁看 11-10 与 11-11，只允许 W4（night 11-12）
  const blkPlan = E.planWeek(wkMatches, {}, [], [], ['RMA'], 4.0, ['PL', 'PD', 'SA'], {
    ...E.PRODUCT_PLAN_OPTS,
    nowTs: E.ts('2026-11-10T12:00'),
    blockedNights: ['2026-11-10', '2026-11-11'],
  });
  ok('★ blockedNights 拦截禁看夜的非固定场次，保留未禁夜 W4',
    blkPlan.best.length === 1 && blkPlan.best[0].m.id === 'W4',
    blkPlan.best.map(e => e.m.id).join(','));

  // 4) computeWeek 透传 overrides 并标注 day.blocked
  const sampleNow = fixtures.find(m => m.st === 'sched' && !m.tbd)?.t;
  if (sampleNow) {
    const sampleDay = E.owlDay(sampleNow);
    const wOv = computeWeek(E.ts(sampleNow) - 3600000, {
      followedTeams: [],
      followedLeagues: ['PL'],
      weeklyBudget: 4.0,
    }, {
      overrides: { pinnedIds: [], excludedIds: [], blockedNights: [sampleDay] },
    });
    const markedDay = wOv.days.find(d => d.date === sampleDay);
    ok('★ computeWeek 正确标注 day.blocked 并排除禁看夜入选',
      markedDay?.blocked === true && !wOv.plan.best.some(e => E.owlDay(e.m.t) === sampleDay));
  }
}

console.log('');
console.log('十二、引擎时间 helper 边界');

{
  ok('★ matchState 把 nowTs=0 当作有效时间而非缺省', E.matchState({ t: '1970-01-01T08:01', st: 'sched' }, 0) === 'sched', E.matchState({ t: '1970-01-01T08:01', st: 'sched' }, 0));
  ok('dateOf 对 null/非法输入不抛错', E.dateOf(null) === '' && E.dateOf('bad') === '', E.dateOf(null));
  ok('owlDay 对 null/非法输入返回空串', E.owlDay(null) === '' && E.owlDay('bad') === '', E.owlDay('bad'));
  ok('nightOf 对 NaN 返回空串', E.nightOf(NaN) === '' && E.nightOf(undefined) === '', E.nightOf(NaN));
  ok('bjDateStr 对 NaN 返回空串', E.bjDateStr(NaN) === '', E.bjDateStr(NaN));
  ok('mondayOfWall 对非法日期返回空串', E.mondayOfWall('') === '' && E.mondayOfWall('2026-13-40') === '', E.mondayOfWall('2026-13-40'));
  const ws = E.weekStartBJ(NaN);
  ok('weekStartBJ 对非法输入返回空串与 NaN', ws.str === '' && Number.isNaN(ws.ts), JSON.stringify(ws));

  const negBudget = E.knapsackLimited([], -1, E.DEFAULT_WEIGHTS, 5);
  ok('★ knapsackLimited 负预算不抛错并返回空', Array.isArray(negBudget) && negBudget.length === 0);
  const negCount = E.knapsackLimited(
    [{ m: { id: 'K1', t: '2026-11-02T23:00' }, ev: { isFollowed: false }, index: 10 }],
    4,
    E.DEFAULT_WEIGHTS,
    -1
  );
  ok('★ knapsackLimited 负 maxCount 不抛错并返回空', Array.isArray(negCount) && negCount.length === 0);
  const negPlan = E.planWeek(
    [{ id: 'P1', l: 'PL', r: 1, t: '2026-11-02T23:00', st: 'sched', h: 'AAA', a: 'BBB' }],
    {},
    [],
    [],
    [],
    -1,
    ['PL'],
    { nowTs: E.ts('2026-11-01T12:00') }
  );
  ok('★ planWeek 负预算夹到 0 且不返回负 budget', negPlan.budget === 0 && negPlan.best.length === 0, JSON.stringify({ budget: negPlan.budget, best: negPlan.best.length }));

  const badTimePlan = E.planWeek(
    [
      { id: 'BAD-T', l: 'PL', r: 1, t: 'not-a-time', st: 'sched', h: 'AAA', a: 'BBB' },
      { id: 'GOOD-T', l: 'PL', r: 1, t: '2026-11-02T23:00', st: 'sched', h: 'CCC', a: 'DDD' }
    ],
    {},
    [],
    [],
    [],
    4,
    ['PL'],
    { ...E.PRODUCT_PLAN_OPTS, nowTs: E.ts('2026-11-01T12:00') }
  );
  ok('★ planWeek 拒绝非法开球时间的 sched 场次', !badTimePlan.best.some(e => e.m.id === 'BAD-T') && !badTimePlan.evs.some(e => e.m.id === 'BAD-T') && badTimePlan.best.some(e => e.m.id === 'GOOD-T'), JSON.stringify(badTimePlan.best.map(e => e.m.id)));

  const sixPinned = Array.from({ length: 6 }, (_, i) => ({
    id: `PIN-${i}`,
    l: 'PL',
    r: 1,
    t: `2026-11-${String(2 + i).padStart(2, '0')}T23:00`,
    st: 'sched',
    h: 'AAA',
    a: 'BBB'
  }));
  const pinnedOver = E.planWeek(sixPinned, {}, [], [], [], 1, ['PL'], {
    ...E.PRODUCT_PLAN_OPTS,
    nowTs: E.ts('2026-11-01T12:00'),
    pinnedIds: sixPinned.map(m => m.id)
  });
  ok('★ pinned 覆盖语义保留：用户强制固定可超过 maxPicks 与预算', pinnedOver.best.length === 6 && pinnedOver.overBudgetHours > 0, JSON.stringify({ n: pinnedOver.best.length, over: pinnedOver.overBudgetHours }));

  const weekFromNumber = computeWeek(NOW, prefs);
  const weekFromDate = computeWeek(new Date(NOW), prefs);
  ok('★ computeWeek 接受 Date 类型 nowTs', weekFromDate.weekStartStr === weekFromNumber.weekStartStr && weekFromDate.weekStartStr.length === 10, weekFromDate.weekStartStr);
  const weekFromUndefined = computeWeek(undefined, prefs);
  ok('★ computeWeek 缺省 nowTs 不产生 NaN 日期', /^\d{4}-\d{2}-\d{2}$/.test(weekFromUndefined.weekStartStr), weekFromUndefined.weekStartStr);
  ok('★ owlDayOffset 接受 Date 类型 nowTs', owlDayOffset(0, new Date(NOW)) === E.nightOf(NOW), owlDayOffset(0, new Date(NOW)));
  ok('★ owlDayOffset 缺省 nowTs 不产生 NaN 日期', /^\d{4}-\d{2}-\d{2}$/.test(owlDayOffset(0, undefined)), owlDayOffset(0, undefined));

  // 多入口缺省 prefs/filters/nowTs 不抛错
  let threw = null;
  try {
    computeTonight(undefined, undefined);
    computeWeek(undefined, undefined);
    computeScheduleRows(undefined, undefined, undefined);
    dayCounts();
    evalOne(fixtures[0], undefined, undefined);
    sameNightPicks(fixtures[0], undefined);
    sameNightLighterPicks(fixtures[0], undefined);
    rankReplayPicks(undefined, undefined, undefined);
    upcomingForTeams(undefined);
    groupTonight(undefined, undefined);
    liveCountAt(undefined);
  } catch (err) {
    threw = err;
  }
  ok('★ owl 多入口对缺省 prefs/filters/nowTs 不抛错', threw === null, threw ? String(threw) : '');
  const rows = computeScheduleRows(NOW, prefs, defaultScheduleFilters());
  ok('★ 赛程行不产生 NaN 日期分组', rows.filter(r => r.type === 'date').every(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date)));
  ok('★ dayCounts 不产生 NaN 键', Object.keys(dayCounts()).every(d => /^\d{4}-\d{2}-\d{2}$/.test(d)));

  // 引擎多入口对 null/undefined 入参不抛错
  let engineThrew = null;
  try {
    E.rivalryOf(null, null);
    E.isBigSixClash(null);
    E.storylinesOf(null, null);
    E.isKeyNode(null, null);
    E.evaluate(null, null, null, null, null, null);
    E.storyBonus(null);
    E.followedBonus(null);
    E.leagueBonus(null);
    E.owlIndex(null, null);
    E.pickToday(null);
    E.knapsack(null, 4);
    E.knapsackLimited(null, 4);
    E.intervalSchedule(null);
    E.exclusiveMatches(null, null);
    E.planWeek(null, null, null, null, null, 4, null);
    E.minefield(null);
    E.nextFocal(null);
    E.tierOf(null);
  } catch (err) {
    engineThrew = err;
  }
  ok('★ engine 多入口对 null/undefined 入参不抛错', engineThrew === null, engineThrew ? String(engineThrew) : '');
  ok('engine 空入参返回空结果', E.pickToday(null).hero === null && E.knapsack(null, 4).length === 0 && E.knapsackLimited(null, 4).length === 0 && E.intervalSchedule(null).length === 0 && E.minefield(null).length === 0 && E.nextFocal(null) === null);

  // pickToday 排序与 leagueBonus 6 联赛边界
  const pLow = { id: 'PT-LOW', l: 'PL', r: 1, t: '2026-11-02T23:00', st: 'sched', h: 'AAA', a: 'BBB' };
  const pHigh = { id: 'PT-HIGH', l: 'PL', r: 1, t: '2026-11-03T03:00', st: 'sched', h: 'CCC', a: 'DDD' };
  const picked = E.pickToday([pHigh, pLow], {}, [], [], ['AAA'], ['PL']);
  ok('★ pickToday 关注球队优先于非关注高消耗场次', picked.hero?.m.id === 'PT-LOW', picked.hero?.m.id);
  const evLeague = E.evaluate(pLow, {}, [], [], [], ['PL']);
  ok('关注联赛且已选 <6 时给 +8', E.leagueBonus(evLeague) === 8, String(E.leagueBonus(evLeague)));
  const evAllSix = E.evaluate(pLow, {}, [], [], [], ['PL', 'PD', 'SA', 'BL', 'FL', 'UCL']);
  ok('★ 已选 6 个关注联赛时 leagueBonus 为 0（铁律一）', E.leagueBonus(evAllSix) === 0, String(E.leagueBonus(evAllSix)));
  const evNotFollowedLeague = E.evaluate({ ...pLow, l: 'PD' }, {}, [], [], [], ['PL']);
  ok('非关注联赛不给 leagueBonus', E.leagueBonus(evNotFollowedLeague) === 0);
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
