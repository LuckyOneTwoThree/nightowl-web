/**
 * 防剧透视图模型测试
 *
 * 回归：比分可见性曾散落在 WatchSheet、积分榜、球队页和比赛统计里。
 * 这里锁住唯一 selector，以及 stats 的 excludeIds 透传。
 */
import { ts } from '../src/core/engine.js';
import {
  completedWatchHint,
  hasRevealed,
  isScoreVisible,
  liveScoreForDisplay,
  unrevealedTonightIds,
  WATCH_HINT_LEVEL,
} from '../src/core/reveal.js';
import { computeMatchStats, computeSeasonStats, computeTeamForm } from '../src/core/stats.js';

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
    console.log(`  ❌ ${name}${detail ? `  ${detail}` : ''}`);
  }
}

const now = ts('2026-10-27T18:00');
const fixtures = [
  { id: 'N1', l: 'PL', r: 1, t: '2026-10-27T19:00', st: 'done', h: 'A', a: 'B', sc: '1-0' },
  { id: 'N2', l: 'PL', r: 1, t: '2026-10-27T20:00', st: 'done', h: 'A', a: 'C', sc: '2-2' },
  // 凌晨场：owlDay 仍是 10-27
  { id: 'N3', l: 'PL', r: 1, t: '2026-10-28T01:00', st: 'done', h: 'A', a: 'D', sc: '0-1' },
  // 前一夜猫日（10-26）的凌晨场：06:00 后仍必须排除
  { id: 'N6', l: 'PL', r: 1, t: '2026-10-27T03:00', st: 'done', h: 'A', a: 'E', sc: '3-0' },
  // 更早的白天场：不属于当前/前一夜猫日
  { id: 'N4', l: 'PL', r: 1, t: '2026-10-25T07:00', st: 'done', h: 'A', a: 'E', sc: '3-0' },
  { id: 'N5', l: 'PL', r: 2, t: '2026-10-27T23:00', st: 'sched', h: 'A', a: 'D' }
];

console.log('防剧透视图模型测试');
console.log('');

console.log('一、今晚未揭晓集合');
{
  ok('Set 形式揭晓集合', hasRevealed(new Set(['N1']), 'N1') && !hasRevealed(new Set(['N1']), 'N2'));
  ok('object 形式揭晓集合', hasRevealed({ N1: true }, 'N1') && !hasRevealed({}, 'N1'));
  ok('array 形式揭晓集合', hasRevealed(['N1'], 'N1') && !hasRevealed([], 'N1'));
  ok('比分可见性：关防剧透或已揭晓', isScoreVisible(false, false) && isScoreVisible(true, true) && !isScoreVisible(true, false));
  ok('★ isScoreVisible 传 Set/Array 不恒真（无 id 按未揭晓）',
    isScoreVisible(true, new Set()) === false &&
      isScoreVisible(true, new Set(['x'])) === false &&
      isScoreVisible(true, ['x']) === false);
  ok('★ isScoreVisible 传集合与 id 时按 hasRevealed 判定',
    isScoreVisible(true, new Set(['x']), 'x') === true &&
      isScoreVisible(true, new Set(['x']), 'y') === false &&
      isScoreVisible(true, { x: true }, 'x') === true);
  const score = { h: 2, a: 1 };
  ok('★ 直播比分显示 helper 遵守防剧透',
    liveScoreForDisplay(score, true, false) === null &&
      liveScoreForDisplay(score, true, true) === score &&
      liveScoreForDisplay(score, false, false) === score);

  const ids = unrevealedTonightIds(fixtures, now, true, new Set(['N1']));
  ok('★ 排除当前夜猫日 + 前一夜猫日未揭晓的已完赛场次',
    ids.has('N2') && ids.has('N3') && ids.has('N6') && !ids.has('N1') && !ids.has('N4') && !ids.has('N5'),
    [...ids].join(','));
  ok('★ 关闭防剧透时不排除任何场次', unrevealedTonightIds(fixtures, now, false, new Set()).size === 0);
  ok('★ 更早的白天场次不属于当前/前一夜猫日', !unrevealedTonightIds(fixtures, now, true, new Set()).has('N4'));

  // 晨间补看窗口：05:30 仍属前一夜猫日；06:01 / 07:30 已滚到当天，但昨夜场次必须继续排除。
  const morningFixtures = [
    { id: 'M-early', l: 'PL', r: 1, t: '2026-10-27T03:00', st: 'done', h: 'A', a: 'B', sc: '2-1' }, // owlDay 10-26
    { id: 'M-late', l: 'PL', r: 1, t: '2026-10-27T05:30', st: 'done', h: 'A', a: 'C', sc: '1-0' }, // owlDay 10-26
    { id: 'M-old', l: 'PL', r: 1, t: '2026-10-25T03:00', st: 'done', h: 'A', a: 'D', sc: '1-0' }, // owlDay 10-24
    { id: 'M-today', l: 'PL', r: 1, t: '2026-10-27T08:00', st: 'done', h: 'A', a: 'E', sc: '1-0' } // owlDay 10-27
  ];
  const at0530 = unrevealedTonightIds(morningFixtures, ts('2026-10-27T05:30'), true, new Set());
  ok('★ 05:30 排除昨夜（10-26）未揭晓场次，不提前排除当天场次',
    at0530.has('M-early') && at0530.has('M-late') && !at0530.has('M-today') && !at0530.has('M-old'),
    [...at0530].join(','));
  const at0601 = unrevealedTonightIds(morningFixtures, ts('2026-10-27T06:01'), true, new Set());
  ok('★ 06:01 跨过日界后昨夜未揭晓场次仍被排除',
    at0601.has('M-early') && at0601.has('M-late') && at0601.has('M-today') && !at0601.has('M-old'),
    [...at0601].join(','));
  const at0730 = unrevealedTonightIds(morningFixtures, ts('2026-10-27T07:30'), true, new Set());
  ok('★ 07:30 晨间补看窗口昨夜未揭晓场次仍被排除',
    at0730.has('M-early') && at0730.has('M-late') && at0730.has('M-today') && !at0730.has('M-old'),
    [...at0730].join(','));
  const revealedMorning = unrevealedTonightIds(
    morningFixtures,
    ts('2026-10-27T07:30'),
    true,
    new Set(['M-early', 'M-late'])
  );
  ok('★ 已揭晓的昨夜场次从排除集移除',
    !revealedMorning.has('M-early') && !revealedMorning.has('M-late') && revealedMorning.has('M-today'),
    [...revealedMorning].join(','));
}

console.log('');
console.log('二、stats 排除透传');
{
  const exclude = unrevealedTonightIds(fixtures, now, true, new Set(['N1']));
  const current = fixtures.find(m => m.id === 'N5');
  const form = computeTeamForm('A', current, fixtures, 5, { excludeIds: exclude });
  ok('★ 近 5 场排除未揭晓场次', form.length === 2 && form.every(f => !['N2','N3'].includes(f.matchId)),
    form.map(f => f.matchId).join(','));
  const season = computeSeasonStats('A', 'PL', fixtures, Infinity, { excludeIds: exclude });
  ok('★ 赛季统计排除未揭晓场次', season.played === 2 && season.wins === 2 && season.draws === 0 && season.losses === 0,
    JSON.stringify(season));
  const stats = computeMatchStats(current, fixtures, { excludeIds: exclude });
  ok('★ 比赛统计整体透传 excludeIds',
    stats.home.form.length === 2 && stats.home.season.played === 2 &&
      stats.h2h.meetings.every(m => m.id !== 'N3'),
    JSON.stringify({ form: stats.home.form.length, played: stats.home.season.played, h2h: stats.h2h.meetings.map(m => m.id) }));
}

console.log('');
console.log('三、防剧透观赛热度提示');
{
  const h00 = completedWatchHint({ st: 'done', sc: '0-0' }, { star: 1, isFollowed: false });
  ok('★ 0-0 归为 low 档', h00?.level === WATCH_HINT_LEVEL.LOW, JSON.stringify(h00));

  const h10 = completedWatchHint({ st: 'done', sc: '1-0' }, { star: 1, isFollowed: false });
  const h21 = completedWatchHint({ st: 'done', sc: '2-1' }, { star: 2, isFollowed: false });
  const h30 = completedWatchHint({ st: 'done', sc: '3-0' }, { star: 3, isFollowed: false });
  ok('★ 1/2/3 球不返回热度提示（去掉 0/1、2、≥3 分档）',
    h10 === null && h21 === null && h30 === null,
    JSON.stringify({ h10, h21, h30 }));

  const h40 = completedWatchHint({ st: 'done', sc: '4-0' }, { star: 1, isFollowed: false });
  const h31 = completedWatchHint({ st: 'done', sc: '3-1' }, { star: 1, isFollowed: false });
  const h22 = completedWatchHint({ st: 'done', sc: '2-2' }, { star: 3, isFollowed: true });
  ok('★ 总进球 ≥4 归为 high（进球大战）',
    h40?.level === WATCH_HINT_LEVEL.HIGH &&
      h31?.level === WATCH_HINT_LEVEL.HIGH &&
      h22?.level === WATCH_HINT_LEVEL.HIGH,
    JSON.stringify({ h40, h31, h22 }));

  const sched = completedWatchHint({ st: 'sched', sc: null });
  ok('未完赛不返回热度提示', sched === null);
  const ftHint = completedWatchHint({ st: 'ft', sc: '4-0' });
  ok('★ ft 场次同样返回观赛热度提示', ftHint?.level === WATCH_HINT_LEVEL.HIGH, JSON.stringify(ftHint));

  const texts = [h00, h40, h31].map(x => `${x.label}|${x.shortLabel}`).join(' ');
  ok('★ 提示文案不泄露比分数字、胜负或主客队',
    !/\d+\s*[-:]\s*\d+|胜|负|平局|主队|客队/.test(texts),
    texts);
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
