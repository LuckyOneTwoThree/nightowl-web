/**
 * 保鲜折算与写盘校验测试
 *
 * 核心回归：一条「声称完赛但比分不全」的事件，此前会产出 { st:'done' } 的半套补丁，
 * 导致写盘前校验失败、sync-scores --apply **整批中止** —— 其余完全合法的补丁一起丢，
 * 而唯一"解法"是手工改数据文件（违反本仓「数据只走脚本」的铁律）。
 * 现在改为：该事件单条跳过，其余照常落盘。
 *
 * 运行：node tools/test-scores.mjs
 */

import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { planPatches, applyPatches, validateFixtures, ALLOWED_ST, activeSyncTargets, uclWeeklyTargets, seasonMonths, staleTbdMatches, autoBackfillDays } from '../server/scores.js';
import { createServer, checkedPendingIds, pendingMatchIds, readJsonBody, STARTUP_SYNC_DELAY_MS } from '../server/index.js';
import { mergeEvents, fetchAllEvents } from '../server/sources/index.js';
import { parseRound } from '../server/sources/openfootball.js';
import { loadRules } from '../server/proxy.js';
import { freshness, mergeFixtures, loadFixtures, saveFixtures, builtinSeason, rollbackUserFixtures, inferSeasonFromFixtures } from '../server/data-store.js';
import { canAdvanceSnapshot, writeJsonAtomic } from '../server/snapshot-write.js';
import { ts } from '../src/core/engine.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = JSON.parse(readFileSync(resolve(ROOT, 'src/data/fixtures.json'), 'utf8'));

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

const pick = id => fixtures.find(m => m.id === id);

console.log('保鲜折算与写盘校验测试');
console.log('');

/* ================================================================== */
console.log('一、前置校验：声称完赛必须带完整比分');
{
  const dirty = pick('PL-4-MUN-MCI');
  const good1 = pick('PL-4-TOT-EVE');
  const good2 = pick('PL-4-LIV-FUL');
  ok('测试样本存在', !!(dirty && good1 && good2));

  const merged = [
    // 脏事件：state=done 但两个比分都是 null
    { league: 'PL', homeId: dirty.h, awayId: dirty.a, kickoff: dirty.t, state: 'done', homeScore: null, awayScore: null, sources: ['espn'], scoreSource: 'espn' },
    { league: 'PL', homeId: good1.h, awayId: good1.a, kickoff: good1.t, state: 'done', homeScore: '2', awayScore: '1', sources: ['espn'], scoreSource: 'espn' },
    { league: 'PL', homeId: good2.h, awayId: good2.a, kickoff: good2.t, state: 'done', homeScore: '0', awayScore: '3', sources: ['openfootball'], scoreSource: 'openfootball' }
  ];

  const { patches, stats, incompleteScore } = planPatches(merged, fixtures);

  ok('★ 脏事件被计数', stats.skippedIncompleteScore === 1, `实际 ${stats.skippedIncompleteScore}`);
  ok('★ 脏事件未产出补丁', !patches.has(dirty.id), `补丁里有 ${dirty.id}`);
  ok('脏事件被记录到 incompleteScore 供排查', incompleteScore.length === 1 && incompleteScore[0].h === dirty.h);
  ok('记录了拿到的残缺值', /homeScore=null/.test(incompleteScore[0].got || ''), incompleteScore[0]?.got);
  ok('合法事件照常产出补丁', patches.has(good1.id) && patches.has(good2.id));
  ok('补丁总数为 2（脏事件未污染）', patches.size === 2, `实际 ${patches.size}`);

  const { fixtures: next, changed } = applyPatches(fixtures, patches);
  ok('应用后改动 2 场', changed === 2, `实际 ${changed}`);

  // 这是最关键的一条：写盘校验必须通过，否则 --apply 会整批中止
  const issues = validateFixtures(next);
  ok('★ 写盘校验通过（不再整批中止）', issues.length === 0, issues.join(' | '));
}

/* ================================================================== */
console.log('');
console.log('二、对照：旧行为确实会让整批失败');
{
  const dirty = fixtures.find(m => m.st === 'sched' && !m.sc) || pick('PL-4-MUN-MCI');
  // 手工构造旧行为会产出的半套补丁
  const legacyPatches = new Map([[dirty.id, { st: 'done', sc: undefined }]]);
  const { fixtures: legacyNext } = applyPatches(fixtures, legacyPatches);
  const legacyIssues = validateFixtures(legacyNext);

  ok('旧式半套补丁会导致校验失败（前提校验）', legacyIssues.length > 0, legacyIssues.join(' | '));
  ok('失败原因正是「done 但无比分」', /st=done 但无比分/.test(legacyIssues[0] || ''), legacyIssues[0]);
}

/* ================================================================== */
console.log('');
console.log('三、validateFixtures 列出全部 offender（不再只报第一个）');
{
  const manyBad = fixtures.map((m, i) =>
    m.id.startsWith('PL-4-') && i % 2 === 0 ? { ...m, st: 'bogus' } : m
  );
  const issues = validateFixtures(manyBad);
  ok('检出非法 st', issues.some(i => /不在取值域/.test(i)));

  const stIssue = issues.find(i => /不在取值域/.test(i)) || '';
  const listed = (stIssue.match(/PL-4-[A-Z]{3}-[A-Z]{3}=bogus/g) || []).length;
  ok('★ 列出了多个具体 offender（而非仅第一个）', listed >= 5, `列出 ${listed} 个：${stIssue.slice(0, 120)}`);

  // st=done 但比分格式非法也必须被拦下
  const badScoreRow = fixtures.map((m, i) => (i === 0 ? { ...m, st: 'done', sc: 'x-y' } : m));
  const badScoreIssues = validateFixtures(badScoreRow);
  ok('st=done 但比分非 H-A 格式同样被检出', badScoreIssues.some(i => /格式非法/.test(i)), badScoreIssues.join(' | '));

  // 超过 10 个时应提示总数
  const more = fixtures.map(m => ({ ...m, st: 'bogus' }));
  const issues2 = validateFixtures(more);
  ok('数量很多时给出总数上限提示', /共 \d+ 场/.test(issues2[0] || ''), issues2[0]);

  // 干净数据不误报
  ok('当前真实数据通过校验', validateFixtures(fixtures).length === 0, validateFixtures(fixtures).join(' | '));
}

/* ================================================================== */
console.log('');
console.log('四、取值域与边界');
{
  ok('取值域为 sched/done/pp', JSON.stringify(ALLOWED_ST) === JSON.stringify(['sched', 'done', 'pp']));

  const m = pick('PL-4-MUN-MCI');
  // 进行中不落库
  const r1 = planPatches(
    [{ league: 'PL', homeId: m.h, awayId: m.a, kickoff: m.t, state: 'live', homeScore: '1', awayScore: '0', sources: ['espn'] }],
    fixtures
  );
  ok('进行中事件不落库（铁律）', r1.patches.size === 0 && r1.stats.skippedLive === 1);

  // 比分格式异常（非数字）
  const r2 = planPatches(
    [{ league: 'PL', homeId: m.h, awayId: m.a, kickoff: m.t, state: 'done', homeScore: 'x', awayScore: 'y', sources: ['espn'] }],
    fixtures
  );
  ok('非数字比分同样被前置校验拦下', r2.patches.size === 0 && r2.stats.skippedIncompleteScore === 1);

  // 比分是 0 也必须算「齐全」（falsy 陷阱）
  const r3 = planPatches(
    [{ league: 'PL', homeId: m.h, awayId: m.a, kickoff: m.t, state: 'done', homeScore: '0', awayScore: '0', sources: ['espn'] }],
    fixtures
  );
  ok('★ 0-0 被视为完整比分（不受 falsy 影响）', r3.patches.get(m.id)?.sc === '0-0', JSON.stringify([...r3.patches]));
}

/* ================================================================== */
console.log('');
console.log('五、增量定向同步（activeSyncTargets）');
{
  const now = new Date('2026-09-16T15:00:00+08:00').getTime();
  const sampleFixtures = [
    // 1. 已完赛且有比分：必须被排除
    { id: '1', l: 'PL', t: '2026-09-12T03:00', st: 'done', sc: '3-0' },
    // 2. 过去未完赛（待录入）：必须纳入目标
    { id: '2', l: 'PL', t: '2026-09-15T03:00', st: 'sched', sc: null },
    // 3. 未来 24 小时内的比赛：必须纳入目标
    { id: '3', l: 'PD', t: '2026-09-17T03:00', st: 'sched', sc: null },
    // 4. 远期比赛（12 天后）：必须排除
    { id: '4', l: 'SA', t: '2026-09-28T03:00', st: 'sched', sc: null },
    // 5. 延期无确切时间：排除
    { id: '5', l: 'BL', t: null, st: 'pp', sc: null }
  ];

  const targets = activeSyncTargets(sampleFixtures, now);
  // 「done 不产生目标」必须用独立样本验证：混合样本里别的场次的扩窗可能覆盖同一天
  // （id=2 积压后按 ±4 展开，正好把 0911 也包进来），用「某日期是否在集合里」会误判。
  {
    const onlyDone = [{ id: 'd1', l: 'PL', t: '2026-09-12T03:00', st: 'done', sc: '3-0' }];
    const t1 = activeSyncTargets(onlyDone, now);
    ok('已完赛记录不产生任何查询目标',
      !t1.has('PL') || t1.get('PL').size === 0, [...(t1.get('PL') || [])].join(','));
  }
  ok('未同步的过去比赛纳入目标并准确转换为 UTC 日期', targets.get('PL')?.has('20260914'));
  ok('★ 待录场次同时查询前后一天（覆盖改期/源日期漂移）',
    targets.get('PL')?.has('20260913') && targets.get('PL')?.has('20260915'),
    [...(targets.get('PL') || [])].join(','));
  ok('近期未来比赛纳入目标', targets.get('PD')?.has('20260916'));
  ok('未来比赛不展开前后一天', targets.get('PD')?.size === 1, `实际 ${targets.get('PD')?.size}`);
  ok('远期比赛不纳入目标', !targets.has('SA'));
  ok('无时间的改期比赛不纳入目标', !targets.has('BL'));
}

/* ================================================================== */
console.log('');
console.log('五·一之二、★ 改期超过 1 天的场次：查询窗口必须放宽到匹配窗口');
{
  // 实测案例：FL-9-LOR-BRT 本地记 2026-11-01T03:45 sched，
  // ESPN 实际 2026-11-02T19:45Z（北京 11-03 03:45）已完赛 0-2。
  // 查询日期由本地墙钟换算成 UTC 日期 → 20261031；只查 ±1 天（1030/1031/1101）
  // 永远覆盖不到实际日期 20261102，界面就会一直显示「待录比分」。
  const AT = new Date('2026-11-04T12:00:00+08:00').getTime();
  const backlog = [{ id: 'bk', l: 'FL', t: '2026-11-01T03:45', st: 'sched', sc: null }];
  const set = activeSyncTargets(backlog, AT).get('FL') || new Set();
  ok('★ 积压场次覆盖实际比赛日期（20261102）', set.has('20261102'), [...set].join(','));
  ok('积压场次按匹配窗口展开为 ±4 天共 9 个日期', set.size === 9, `${set.size}: ${[...set].join(',')}`);
}

{
  // 反向保护：当天刚完赛的场次不能也被放大成 9 个日期，否则整轮同步会明显变慢。
  const AT = new Date('2026-11-03T12:00:00+08:00').getTime();
  const fresh = [{ id: 'fr', l: 'PL', t: '2026-11-03T06:00', st: 'sched', sc: null }];
  const set = activeSyncTargets(fresh, AT).get('PL') || new Set();
  ok('当天刚完赛（积压 < 1 天）仍只查 ±1 天', set.size === 3, `${set.size}: ${[...set].join(',')}`);
}

/* ================================================================== */
console.log('');
console.log('五·二、★ tbd 占位轮的查询日期展开（防止整轮漏同步）');
{
  // 背景：tbd 轮整轮共用一个占位时间（实测 108/108 轮如此），
  // 但一轮跨周五/周六/周日。只查占位日会漏掉其余日子的场次，
  // 它们永久停在 tbd，开球后表现为「上游未提供」。
  const now = new Date('2026-09-16T15:00:00+08:00').getTime();
  const sampleFixtures = [
    // tbd 场次：占位 2026-09-18T03:00（北京）→ UTC 2026-09-17（须落在 48h 窗口内）
    { id: 't1', l: 'BL', t: '2026-09-18T03:00', st: 'sched', sc: null, tbd: true },
    // 非 tbd 场次：时间已确认，不需要展开
    { id: 't2', l: 'PL', t: '2026-09-18T03:00', st: 'sched', sc: null, tbd: false }
  ];

  const targets = activeSyncTargets(sampleFixtures, now);

  // tbd：占位日 ±3 天，共 7 个查询日期
  const blDates = targets.get('BL');
  ok('tbd 场次展开为 7 个查询日期（占位日 ±3 天）', blDates?.size === 7, `实际 ${blDates?.size}`);
  ok('tbd 展开包含占位日本身', blDates?.has('20260917'));
  ok('tbd 展开包含前 3 天', ['20260914', '20260915', '20260916'].every(x => blDates?.has(x)));
  ok('tbd 展开包含后 3 天', ['20260918', '20260919', '20260920'].every(x => blDates?.has(x)));

  // 非 tbd：只有占位日 1 个
  ok('非 tbd 场次只生成 1 个查询日期（不展开）', targets.get('PL')?.size === 1, `实际 ${targets.get('PL')?.size}`);
  ok('非 tbd 场次的查询日期就是其真实日期', targets.get('PL')?.has('20260917'));
}

/* ================================================================== */
console.log('');
console.log('五·二·二、★ 回填模式（历史 tbd 占位轮按 ±3 天展开）');
{
  const now = new Date('2026-10-21T15:00:00+08:00').getTime();
  const oldTbd = { id: 'b1', l: 'BL', t: '2026-10-11T02:00', st: 'sched', sc: null, tbd: true };
  const tooOld = { id: 'b2', l: 'BL', t: '2026-09-30T02:00', st: 'sched', sc: null, tbd: true };

  const base = activeSyncTargets([oldTbd], now).get('BL');
  ok('默认守卫：10 天前的 tbd 只查占位日', base?.size === 1, `实际 ${base?.size}`);

  const back = activeSyncTargets([oldTbd], now, { backfillDays: 14 }).get('BL');
  ok('backfill=14：10 天前的 tbd 展开 7 个日期', back?.size === 7, `实际 ${back?.size}`);

  const beyond = activeSyncTargets([tooOld], now, { backfillDays: 14 }).get('BL');
  ok('backfill 不展开窗口外的 tbd（21 天前）', beyond?.size === 1, `实际 ${beyond?.size}`);
}

/* ================================================================== */
console.log('');
console.log('五·三、★ UCL 淘汰赛接管（不依赖本地场次扫本周比赛日）');
{
  // 2026-09-16 是周三 → 本周二是 09-15、周三 09-16、周四 09-17（UTC）
  const now = new Date('2026-09-16T15:00:00+08:00').getTime();
  const t = uclWeeklyTargets(now);
  const ucl = t.get('UCL');
  ok('UCL 生成本周 3 个比赛日（周二/三/四）', ucl?.size === 3, `实际 ${ucl?.size}`);
  ok('包含本周二 20260915', ucl?.has('20260915'));
  ok('包含本周三 20260916', ucl?.has('20260916'));
  ok('包含本周四 20260917', ucl?.has('20260917'));
  ok('不包含本周一', !ucl?.has('20260914'));
  ok('不包含本周五', !ucl?.has('20260918'));

  // 跨周边界：周日算本周的末尾，本周二三四仍属同一周
  const sunday = new Date('2026-09-20T15:00:00+08:00').getTime();
  const t2 = uclWeeklyTargets(sunday);
  ok('周日时本周二三四仍是 09-15/16/17', t2.get('UCL')?.has('20260915') && t2.get('UCL')?.has('20260917'));

  // 传入已有 targets 时是追加而非覆盖
  const base = new Map([['PL', new Set(['20260916'])]]);
  const merged = uclWeeklyTargets(now, base);
  ok('追加到已有 targets 时不覆盖其它联赛', merged.get('PL')?.has('20260916') && merged.get('UCL')?.size === 3);
}

/* ================================================================== */
console.log('');
console.log('五·四、★ 跨轮次改期识别（同对阵唯一 + 本地未赛）');
{
  const local = {
    id: 'T-RS1', l: 'PL', t: '2026-09-01T03:00', st: 'sched', sc: null, h: 'ARS', a: 'CHE'
  };
  const ev = {
    league: 'PL', homeId: 'ARS', awayId: 'CHE', kickoff: '2026-10-06T03:00',
    kickoffTrusted: true, state: 'sched', sources: ['espn']
  };

  const r1 = planPatches([ev], [local]);
  ok('★ 同对阵唯一且本地未赛：允许跨轮次改期',
    r1.patches.get('T-RS1')?.t === '2026-10-06T03:00' && r1.stats.rescheduled === 1,
    JSON.stringify([...r1.patches]));

  const r2 = planPatches([{ ...ev, state: 'done', homeScore: '2', awayScore: '1' }], [local]);
  const p2 = r2.patches.get('T-RS1');
  ok('改期已完赛：同时写入时间与比分',
    p2?.t === '2026-10-06T03:00' && p2?.sc === '2-1' && p2?.st === 'done' && r2.stats.rescheduled === 1,
    JSON.stringify(p2));

  const r3 = planPatches([ev], [{ ...local, st: 'done', sc: '0-0' }]);
  ok('本地已完赛：不接受 35 天外的时间改写',
    r3.patches.size === 0 && r3.stats.rescheduled === 0, JSON.stringify([...r3.patches]));

  const r4 = planPatches([ev], [local, { ...local, id: 'T-RS1b', t: '2026-09-15T03:00' }]);
  ok('同对阵多候选：拒绝改期匹配',
    r4.patches.size === 0 && r4.stats.rescheduled === 0, JSON.stringify([...r4.patches]));

  const r5 = planPatches([{ ...ev, kickoffTrusted: false }], [local]);
  ok('时间不可信：拒绝改期匹配',
    r5.patches.size === 0 && r5.stats.rescheduled === 0, JSON.stringify([...r5.patches]));

  const r6 = planPatches([{ ...ev, kickoff: '2027-01-05T03:00' }], [local]);
  ok('超过 60 天：仍拒绝改期匹配',
    r6.patches.size === 0 && r6.stats.rescheduled === 0, JSON.stringify([...r6.patches]));
}

/* ================================================================== */
console.log('');
console.log('六、HTTP API 端点集成（依赖注入，离线且不写盘）');
{
  const rules = loadRules();
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  const target = fixtures.find(m => m.st === 'sched' && !m.tbd) || fixtures.find(m => m.st === 'sched');
  ok('找到可用于打补丁的测试样本', !!target, target?.id);

  const successPatch = new Map([[target.id, { st: 'done', sc: '2-1', tbd: false }]]);
  const incompletePatch = new Map([[target.id, { st: 'done' }]]);

  /** 启动一个注入了假依赖的服务，跑完自动关闭；绝不联网、绝不写盘 */
  async function withServer(overrides, fn) {
    let saveCalls = 0;
    let saved = null;
    const server = createServer(rules, silent, {
      backgroundSync: false,
      loadFixtures: async () => fixtures,
      syncScores: async () => ({
        patches: successPatch,
        errors: [],
        stats: { done: 1 },
        bySource: {},
        conflicts: [],
        incompleteScore: [],
        unmatched: []
      }),
      saveFixtures: next => {
        saveCalls++;
        saved = next;
        return { ok: true, path: '/tmp/nightowl-fixtures.json', bytes: 1 };
      },
      ...overrides
    });
    const port = await new Promise((res, rej) => {
      server.listen(0, '127.0.0.1', () => res(server.address().port));
      server.on('error', rej);
    });
    try {
      return await fn({ port, getSaveCalls: () => saveCalls, getSaved: () => saved });
    } finally {
      await new Promise(r => server.close(r));
    }
  }

  // 1. 状态与 fixtures 端点
  await withServer({}, async ({ port }) => {
    const rStatus = await fetch(`http://127.0.0.1:${port}/api/scores/status`);
    const jStatus = await rStatus.json();
    ok('GET /api/scores/status 返回 200', rStatus.status === 200);
    ok('状态包含 freshness 对象', !!jStatus.freshness);
    ok('启动后 lastSync 为 null（未运行过同步）', jStatus.lastSync === null);

    const rFixtures = await fetch(`http://127.0.0.1:${port}/api/fixtures`);
    const jFixtures = await rFixtures.json();
    ok('GET /api/fixtures 返回假数据总数', rFixtures.status === 200 && jFixtures.count === fixtures.length);
  });

  // 2. dryRun 不写盘
  await withServer({}, async ({ port, getSaveCalls }) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apply: false })
    });
    const j = await r.json();
    ok('POST /api/scores/sync (dryRun) 返回 200', r.status === 200);
    ok('dryRun 标志为 true', j.dryRun === true);
    ok('dryRun 不调用写盘', getSaveCalls() === 0);
  });

  // 2.1 没有任何可尝试的目标时，不能被冒充成“已检查”
  await withServer(
    {
      syncScores: async () => ({
        patches: new Map(),
        errors: [],
        stats: {},
        bySource: {},
        attempted: false,
        conflicts: [],
        incompleteScore: [],
        unmatched: []
      })
    },
    async ({ port }) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true })
      });
      const j = await r.json();
      ok('★ attempted=false 原样回传，不再恒真', j.summary?.attempted === false, JSON.stringify(j.summary));
    }
  );

  // 3. apply=true 成功：written.ok / changed / fixtures 回传
  await withServer({}, async ({ port, getSaveCalls, getSaved }) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apply: true })
    });
    const j = await r.json();
    ok('★ POST /api/scores/sync (apply=true) 返回 200 且无 500', r.status === 200, j.error);
    ok('写盘成功：written.ok=true 且 changed=1',
      j.summary?.written?.ok === true && j.summary?.written?.changed === 1);
    ok('写盘成功：applied=true', j.summary?.applied === true);
    ok('写盘成功：回传的新 fixtures 已含补丁',
      Array.isArray(j.fixtures) && j.fixtures.find(m => m.id === target.id)?.sc === '2-1');
    ok('写盘只调用一次', getSaveCalls() === 1);
    ok('写盘内容确实是应用补丁后的数据', getSaved()?.find(m => m.id === target.id)?.sc === '2-1');
  });

  // 4. 写盘失败：不得回传新 fixtures、不得标记 applied
  await withServer(
    { saveFixtures: () => ({ ok: false, reason: '磁盘只读' }) },
    async ({ port }) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true })
      });
      const j = await r.json();
      ok('写盘失败：HTTP 仍为 200（同步本身成功，写盘是后置步骤）', r.status === 200);
      ok('★ 写盘失败：written.ok=false 且带 reason',
        j.summary?.written?.ok === false && /磁盘只读/.test(j.summary?.written?.reason || ''));
      ok('★ 写盘失败：applied=false', j.summary?.applied === false);
      ok('★ 写盘失败：不回传新 fixtures（避免内存假装成功）', !j.fixtures);
    }
  );

  // 5. 校验失败：绝不写盘，绝不回传新 fixtures
  await withServer(
    {
      syncScores: async () => ({
        patches: incompletePatch,
        errors: [],
        stats: { done: 1 },
        bySource: {},
        conflicts: [],
        incompleteScore: [],
        unmatched: []
      })
    },
    async ({ port, getSaveCalls }) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apply: true })
      });
      const j = await r.json();
      ok('校验失败：written.ok=false 且说明校验未通过',
        j.summary?.written?.ok === false && /校验未通过/.test(j.summary?.written?.reason || ''));
      ok('校验失败：列出具体 issues', Array.isArray(j.summary?.written?.issues) && j.summary.written.issues.length > 0);
      ok('校验失败：不调用写盘', getSaveCalls() === 0);
      ok('校验失败：不回传新 fixtures', !j.fixtures);
    }
  );

  // 6. /api/radar 把 live.js 的 minuteLabel 正确映射到响应（P1-6）
  await withServer(
    {
      resolveLive: async () => ({
        state: 'live',
        minuteLabel: "62'",
        score: { h: 1, a: 0 },
        events: []
      })
    },
    async ({ port }) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/radar?matchId=${encodeURIComponent(target.id)}`);
      const j = await r.json();
      ok('★ /api/radar 响应 minuteLabel 来自 live.js DTO（不再恒为 null）',
        r.status === 200 && j.minuteLabel === "62'", JSON.stringify(j));
    }
  );
}

/* ================================================================== */
console.log('');
console.log('七、数据新鲜度语义（lastScoreAt 是赛果时间，不是同步时间）');
{
  const now = new Date('2026-09-16T15:00:00+08:00').getTime();
  const sample = [
    { id: 'd1', l: 'PL', t: '2026-09-15T03:00', st: 'done', sc: '2-1' },
    { id: 'p1', l: 'PL', t: '2026-09-16T03:00', st: 'sched', sc: null }, // 已过完赛窗口 → 待录
    { id: 'pOld', l: 'SA', t: '2026-09-10T03:00', st: 'sched', sc: null }, // 超过 24h → 上游缺分
    { id: 'l1', l: 'PL', t: '2026-09-16T14:00', st: 'sched', sc: null }, // 进行中窗口
    { id: 'f1', l: 'PL', t: '2026-09-18T03:00', st: 'sched', sc: null }  // 未来 → 不计
  ];
  const f = freshness(sample, now, { usingUser: true });
  ok('★ lastScoreAt 取最近完赛的开球时间',
    f.lastScoreAt === new Date(ts('2026-09-15T03:00')).toISOString(), f.lastScoreAt);
  // 开球 2026-09-15T03:00 + 120min 完赛 → 2026-09-15T05:00（北京墙钟）
  ok('★ lastScoreEndAt 是完赛时刻（开球 + 120min）',
    f.lastScoreEndAt === new Date(ts('2026-09-15T05:00')).toISOString(), f.lastScoreEndAt);
  // now = 09-16 15:00，距完赛 34 小时（此前按开球算会得到 36 小时，高估一整场）
  ok('★ staleHours 以完赛时刻为基准（不高估一场比赛时长）',
    f.staleHours === 34, `实际 ${f.staleHours}`);
  ok('pendingCount 只计已过完赛窗口的 sched 场次', f.pendingCount === 2, `实际 ${f.pendingCount}`);
  ok('★ stalePendingCount 单独标记超过 24h 的缺分场次', f.stalePendingCount === 1, `实际 ${f.stalePendingCount}`);
  ok('liveCount 只计进行中窗口的 sched 场次', f.liveCount === 1, `实际 ${f.liveCount}`);
  ok('freshness 字段完整',
    ['source', 'lastScoreAt', 'lastScoreEndAt', 'staleHours', 'pendingCount', 'stalePendingCount', 'liveCount', 'writable']
      .every(k => k in f));
}

/* ================================================================== */
console.log('');
console.log('七·二、★ 同步窗口只控制「扩窗」，不控制「是否查询」');
{
  // 这条曾被误解过（包括我自己）：以为 activeSyncTargets 的 14 天窗口意味着
  // 「更早的场次根本不会查」。实际 add(t) 是无条件的，窗口只决定要不要向
  // ±1 / ±MATCH_WINDOW 展开。所以窗口外的历史缺分也必须计入待录统计 ——
  // 它们确实被查过，查不到就是真的没数据，过滤掉等于对用户隐瞒。
  const DAY = 86400000;
  const now = Date.now();
  // 真实数据的 t 是 `YYYY-MM-DDTHH:mm`（北京墙钟、无后缀）。换成空格分隔会让
  // ts() 解析失败，整条断言变成空断言（假绿）。
  const mk = (id, daysAgo) => ({
    id, l: 'PL', st: 'sched', sc: null, tbd: false,
    t: new Date(now - daysAgo * DAY).toISOString().slice(0, 16)
  });
  const mkHours = (id, hours) => ({
    id, l: 'PL', st: 'sched', sc: null, tbd: false,
    t: new Date(now - hours * 3600000).toISOString().slice(0, 16)
  });

  // 三种情况各查一种，边界才不会被「一刀切」蒙混过去：
  //   刚完赛（4 小时前开球，2 小时前完赛）→ 只扩 ±1，3 个日期
  //   积压（5 天前）→ 放宽到 ±MATCH_WINDOW_DAYS，9 个日期
  //   超出同步窗口（20 天前）→ 只查本地日期，1 个
  const tFresh = activeSyncTargets([mkHours('f', 4)], now).get('PL');
  const tBacklog = activeSyncTargets([mk('b', 5)], now).get('PL');
  const tOld = activeSyncTargets([mk('o', 20)], now).get('PL');
  ok('当天刚完赛的缺分只扩 ±1（3 个日期）', tFresh.size === 3, [...tFresh].join(','));
  ok('积压（5 天前）的缺分扩到 ±MATCH_WINDOW_DAYS（9 个日期）', tBacklog.size === 9, [...tBacklog].join(','));
  ok('★ 窗口外（20 天前）的缺分仍会被查询（本地日期 1 个）', tOld.size === 1, [...tOld].join(','));

  // 因此统计口径不该按窗口切分：20 天前的缺分照样算「待录 / 上游缺分」
  const fOld = freshness([mk('o2', 20)], now, { usingUser: true });
  ok('★ 窗口外的历史缺分仍计入 pendingCount', fOld.pendingCount === 1, `实际 ${fOld.pendingCount}`);
  ok('窗口外且超 24h 仍计入 stalePendingCount', fOld.stalePendingCount === 1, `实际 ${fOld.stalePendingCount}`);

  // 内置快照（未同步过）不报「上游缺分」——那只是还没同步
  const fBuiltin = freshness([mk('b', 5)], now, { usingUser: false });
  ok('内置快照模式下不报「上游缺分」', fBuiltin.stalePendingCount === 0 && fBuiltin.pendingCount === 1,
    `pending=${fBuiltin.pendingCount} stale=${fBuiltin.stalePendingCount}`);

  // 有比分的完赛场次完全不参与任何计数
  const fDone = freshness([{ ...mk('d', 5), st: 'done', sc: '1-0' }], now, { usingUser: true });
  ok('有比分的完赛场次不计入任何待录计数',
    fDone.pendingCount === 0 && fDone.stalePendingCount === 0);
}

/* ================================================================== */
console.log('');
console.log('八、赛季窗口配置化（不再硬编码 2027-05）');
{
  const s2627 = seasonMonths('2026-27');
  ok('2026-27 覆盖 10 个月（8 月—次年 5 月）', s2627.length === 10, `实际 ${s2627.length}`);
  ok('2026-27 从 2026-08 开始', s2627[0] === '202608', s2627[0]);
  ok('2026-27 到 2027-05 结束', s2627[s2627.length - 1] === '202705', s2627[s2627.length - 1]);

  const s2728 = seasonMonths('2027-28');
  ok('2027-28 正确跨年',
    s2728[0] === '202708' && s2728[9] === '202805',
    `${s2728[0]} … ${s2728[9]}`);

  ok('非法 / 不连续赛季串返回空',
    seasonMonths('2026-28').length === 0 && seasonMonths('bad').length === 0);
  ok('默认赛季仍是 2026-27', JSON.stringify(seasonMonths()) === JSON.stringify(s2627));
}

/* ================================================================== */
console.log('');
console.log('九、★ 内置快照与用户数据合并（升级后新场次必须送得到）');
{
  const builtin = [
    { id: 'A', l: 'PL', t: '2026-11-01T03:00', st: 'sched', h: 'AAA', a: 'BBB' },
    { id: 'B', l: 'PL', t: '2026-11-02T03:00', st: 'sched', h: 'CCC', a: 'DDD' },
    // 新版本才有的场次（UCL 淘汰赛对阵之类）
    { id: 'NEW', l: 'UCL', t: '2027-02-18T04:00', st: 'sched', h: 'EEE', a: 'FFF' }
  ];
  const user = [
    { id: 'A', l: 'PL', t: '2026-11-01T03:00', st: 'done', sc: '2-1', h: 'AAA', a: 'BBB' },
    { id: 'U', l: 'PL', t: '2026-11-05T03:00', st: 'sched', h: 'GGG', a: 'HHH' }
  ];
  const merged = mergeFixtures(builtin, user);
  const byId = new Map(merged.map(m => [m.id, m]));
  ok('★ 内置独有的场次不会被用户数据挡住（核心修复）', byId.has('NEW'), merged.map(m => m.id).join(','));
  ok('★ 用户侧已录比分覆盖内置', byId.get('A')?.st === 'done' && byId.get('A')?.sc === '2-1',
    JSON.stringify(byId.get('A')));
  ok('内置其他场次原样保留', byId.get('B')?.h === 'CCC', JSON.stringify(byId.get('B')));
  ok('用户独有场次也保留（并集而非替换）', byId.has('U'), merged.map(m => m.id).join(','));
  ok('合并后 id 不重复', merged.length === new Set(merged.map(m => m.id)).size, `实际 ${merged.length}`);

  ok('用户数据为空时返回内置',
    mergeFixtures(builtin, []).length === builtin.length);
  ok('内置为空时返回用户', mergeFixtures([], user).length === user.length);
  ok('两侧都为空返回空数组', mergeFixtures([], []).length === 0);
  ok('脏条目（无 id）被丢弃', mergeFixtures(builtin, [{ id: null }, { foo: 1 }]).length === builtin.length);
}

/* ================================================================== */
console.log('');
console.log('十、★ 已检查场次的判定口径（两条同步路径必须共用同一入口）');
{
  // 固定时钟，不依赖当天快照：t 是北京墙钟无后缀，now 用 +08:00 显式给出
  const NOW = Date.parse('2026-10-02T00:00:00+08:00');
  const past = '2026-10-01T03:00';
  const mk = (id, l, extra = {}) => ({ id, l, t: past, st: 'sched', h: 'H' + id, a: 'A' + id, ...extra });

  const fx = [
    mk('PL-P1', 'PL'),
    mk('BL-P1', 'BL'),
    mk('PL-P2', 'PL'),
    mk('BL-TBD', 'BL', { tbd: true })   // 时间未定：不该被记为「查过」
  ];

  const allOk = { bySource: { espn: { ok: 3 } }, errors: [] };
  const blFailed = {
    bySource: { espn: { ok: 3 } },
    errors: [{ source: 'espn', league: 'BL', unit: '20261001', message: '503' }]
  };
  const noRequest = { bySource: {}, errors: [] };
  const allFailed = { bySource: { espn: { ok: 0 } }, errors: [] };

  const ids = (fixtures, result, opts) => checkedPendingIds(fixtures, result, { now: NOW, ...opts }).sort();

  // ① 无 matchId + 某联赛失败 → 该联赛场次不入账
  ok('★ 联赛请求失败：该联赛场次不记为已检查',
    JSON.stringify(ids(fx, blFailed)) === JSON.stringify(['PL-P1', 'PL-P2']),
    JSON.stringify(ids(fx, blFailed)));

  // ② 无 matchId + 全成功 → 全部待录场次入账（tbd 除外）
  ok('全成功：待录场次全部入账', JSON.stringify(ids(fx, allOk)) === JSON.stringify(['BL-P1', 'PL-P1', 'PL-P2']),
    JSON.stringify(ids(fx, allOk)));
  ok('tbd 场次永不记为已检查', !ids(fx, allOk).includes('BL-TBD'), JSON.stringify(ids(fx, allOk)));

  // ③ 有 matchId → 只记该场，不外溢到其它联赛
  ok('★ 单场重查只记该场（不外溢）',
    JSON.stringify(ids(fx, allOk, { matchId: 'PL-P1' })) === JSON.stringify(['PL-P1']),
    JSON.stringify(ids(fx, allOk, { matchId: 'PL-P1' })));

  // ④ 单场重查 + 该场联赛失败 → 一条都不记（确实没查到）
  ok('单场重查但该联赛失败：不记为已检查',
    ids(fx, blFailed, { matchId: 'BL-P1' }).length === 0,
    JSON.stringify(ids(fx, blFailed, { matchId: 'BL-P1' })));

  // ⑤ 零请求 / 全失败 / 时间预算截断 → 不动新鲜度
  ok('零请求：一条都不记', ids(fx, noRequest).length === 0, JSON.stringify(ids(fx, noRequest)));
  ok('全部请求失败：一条都不记', ids(fx, allFailed).length === 0, JSON.stringify(ids(fx, allFailed)));
  const truncatedOk = {
    bySource: { espn: { ok: 1 } },
    errors: [],
    truncated: true,
    remainingTargets: 17
  };
  ok('★ 时间预算截断（truncated=true）：不虚报整轮已检查',
    ids(fx, truncatedOk).length === 0,
    JSON.stringify(ids(fx, truncatedOk)));

  // ⑥ 时间边界：未到完赛时间的场次不算查过（NOW=10-02 00:00，本场 02:00 才结束）
  const future = [{ id: 'PL-F', l: 'PL', t: '2026-10-01T23:30', st: 'sched', h: 'X', a: 'Y' }];
  ok('未到完赛时间：不算查过', ids(future, allOk).length === 0, JSON.stringify(ids(future, allOk)));
  ok('已完赛且有比分：不算待录（st=done）',
    ids([{ id: 'PL-D', l: 'PL', t: past, st: 'done', sc: '1-0', h: 'X', a: 'Y' }], allOk).length === 0);

  // ⑦ 与旧写法的对照：旧写法在「BL 失败 + 无 matchId」时会把 BL 也记进去
  const legacy = pendingMatchIds(fx, NOW).sort();
  ok('对照：旧口径确实会多记（本用例敏感度自检）',
    legacy.includes('BL-P1') && !ids(fx, blFailed).includes('BL-P1'),
    `legacy=${JSON.stringify(legacy)}`);
}

/* ================================================================== */
console.log('');
console.log('十一、★ stale tbd 补查盲区（占位日已过仍 tbd 必须能回看）');
{
  const NOW = Date.parse('2026-11-06T00:00:00+08:00');
  const mk = (id, t, extra = {}) => ({ id, l: 'PD', t, st: 'sched', h: 'H' + id, a: 'A' + id, ...extra });

  const fx = [
    mk('FRESH', '2026-11-06T04:00', { tbd: true }),        // 占位日在未来：不算 stale
    mk('STALE3', '2026-11-02T04:00', { tbd: true }),        // 已过 4 天
    mk('STALE10', '2026-10-26T02:00', { tbd: true }),       // 已过 11 天
    mk('DONE', '2026-11-02T04:00', { st: 'done', sc: '1-0' }), // 已完赛：不参与
    mk('SCHED', '2026-10-26T02:00')                          // 非 tbd：不参与
  ];

  const stale = staleTbdMatches(fx, NOW).map(m => m.id).sort();
  ok('★ 只挑出「占位日已过仍是 tbd」的场次',
    JSON.stringify(stale) === JSON.stringify(['STALE10', 'STALE3']), JSON.stringify(stale));
  // ⚠️ 不断言「恰好 12 场」——数据刷新后这个数字会变成 0，写死会让门禁无缘无故变红。
  const realStale = staleTbdMatches(fixtures, Date.now());
  ok('内置快照的命中项都确实是「tbd + 占位日已过」',
    realStale.every(m => m.tbd === true && m.st === 'sched' && ts(m.t) < Date.now() - 3 * 86400000),
    realStale.map(m => m.id).slice(0, 3).join('、'));
  console.log(`     （当前内置快照 stale tbd：${realStale.length} 场，仅作观测，不作断言）`);

  // 自动回填：有积压才放宽，干净时严格 0（与旧行为一致）
  ok('★ 无积压时自动回填为 0（不加任何请求）', autoBackfillDays([fx[0], fx[3]], 0, NOW) === 0);
  ok('★ 有积压时自动放宽窗口', autoBackfillDays(fx, 0, NOW) === 60, String(autoBackfillDays(fx, 0, NOW)));
  ok('显式 backfill 优先于自动值', autoBackfillDays(fx, 7, NOW) === 7);
  ok('内置快照按实际积压决定是否放宽',
    autoBackfillDays(fixtures, 0, Date.now()) === (realStale.length ? 60 : 0),
    `stale=${realStale.length}`);

  // 真实效果：同一条 stale tbd，放宽后才能查到真实比赛日
  const one = [mk('S1', '2026-10-26T02:00', { tbd: true })];
  const tight = activeSyncTargets(one, NOW, { backfillDays: 0 });
  const loose = activeSyncTargets(one, NOW, { backfillDays: autoBackfillDays(one, 0, NOW) });
  const size = m => { let n = 0; for (const s of m.values()) n += s.size; return n; };
  ok('★ 默认守卫只查占位日（盲区复现）', size(tight) === 1, `${size(tight)} 个日期`);
  ok('★ 放宽后覆盖真实比赛日附近（盲区修复）', size(loose) === 7, `${size(loose)} 个日期`);
  ok('放宽后仍包含占位日自身（不丢原有查询）', [...loose.get('PD')].length === size(loose));
}

/* ================================================================== */
console.log('');
console.log('十二、★ 轮次修正（patch.r 只能改 r，id 必须保持稳定主键）');
{
  const ev = {
    league: 'PD',
    homeId: 'RSO',
    awayId: 'CEL',
    kickoff: '2026-09-03T03:00',
    kickoffTrusted: true,
    state: 'done',
    homeScore: '0',
    awayScore: '0',
    source: 'openfootball',
    round: 6,
    sources: ['openfootball']
  };
  const local = { id: 'PD-4-RSO-CEL', l: 'PD', r: 4, t: '2026-09-03T03:00', st: 'done', sc: '0-0', h: 'RSO', a: 'CEL' };

  const r1 = planPatches([ev], [local]);
  ok('★ 轮次不一致时写入 patch.r', r1.patches.get(local.id)?.r === 6,
    JSON.stringify([...r1.patches]));
  ok('轮次修正是独立统计项', r1.stats.roundFixed === 1, String(r1.stats.roundFixed));

  // ⚠️ 核心：id 不能被改
  const applied = applyPatches([local], r1.patches).fixtures[0];
  ok('★ 修正后 id 原样保留（用户补看/线路记忆以 id 为键）',
    applied.id === 'PD-4-RSO-CEL', applied.id);
  ok('修正后 r 已是权威值', applied.r === 6, String(applied.r));

  // 轮次一致时不产生多余补丁
  const r2 = planPatches([ev], [{ ...local, r: 6 }]);
  ok('轮次一致时不写补丁', !r2.patches.get(local.id)?.r, JSON.stringify([...r2.patches]));

  // 同对阵多候选 → 分不清归属，不改
  const r3 = planPatches([ev], [local, { ...local, id: 'PD-4-RSO-CEL-b', t: '2026-09-04T03:00' }]);
  ok('★ 同对阵多候选：拒绝改轮次', !r3.patches.get(local.id)?.r, JSON.stringify([...r3.patches]));

  // 改期匹配（超出正常窗口）→ 交人工，不改
  const r4 = planPatches([{ ...ev, kickoff: '2026-10-21T18:00' }], [local]);
  ok('★ 改期场次：拒绝改轮次', !r4.patches.get(local.id)?.r,
    `rescheduled=${r4.stats.rescheduled} ${JSON.stringify([...r4.patches])}`);

  // 解析器："Matchday 6" / 6 / 脏值
  ok('parseRound 解析 "Matchday 6"', parseRound('Matchday 6') === 6, String(parseRound('Matchday 6')));
  ok('parseRound 解析数字', parseRound(6) === 6);
  ok('parseRound 拒绝脏值', parseRound('Matchday') === null && parseRound(0) === null && parseRound('x9') === 9,
    `${parseRound('Matchday')} ${parseRound(0)} ${parseRound('x9')}`);

  // 合并层必须把 round 提到一等字段（否则 planPatches 根本看不到）
  const merged = mergeEvents([
    { ...ev, source: 'espn', round: undefined, sources: ['espn'] },
    ev
  ]);
  ok('★ mergeEvents 把 round 提到一等字段', merged.merged[0]?.round === 6,
    JSON.stringify(merged.merged[0]?.round));
  ok('mergeEvents 记下来源', merged.merged[0]?.roundSource === 'openfootball',
    String(merged.merged[0]?.roundSource));
}

/* ================================================================== */
console.log('');
console.log('十三、★ 已确认的开球时间不接受大位移（副源不得改写 ESPN 已核实的日期）');
{
  const evBase = {
    league: 'FL', homeId: 'LOR', awayId: 'BRT',
    kickoffTrusted: true, state: 'done',
    homeScore: '0', awayScore: '2', source: 'openfootball', sources: ['openfootball']
  };
  // ESPN 已确认：11-03 03:45（= 11-02 19:45Z）；副源错说 11-01 03:45
  const confirmed = { id: 'FL-9-LOR-BRT', l: 'FL', r: 9, t: '2026-11-03T03:45', tbd: false, st: 'done', sc: '0-2', h: 'LOR', a: 'BRT' };

  const r1 = planPatches([{ ...evBase, kickoff: '2026-11-01T03:45' }], [confirmed]);
  ok('★ 已确认时间被副源拉走 2 天：拒绝改 t', !r1.patches.get(confirmed.id)?.t,
    JSON.stringify([...r1.patches]));
  ok('拒绝时计数并留证', r1.stats.timeRejected === 1 && r1.timeRejected[0]?.hours === 48,
    JSON.stringify(r1.timeRejected));

  // 同一天内的小幅修正（≤6h）应当被接受
  const r2 = planPatches([{ ...evBase, kickoff: '2026-11-03T05:30' }], [confirmed]);
  ok('小幅修正（2.5h）照常接受', r2.patches.get(confirmed.id)?.t === '2026-11-03T05:30',
    JSON.stringify([...r2.patches]));

  // 占位时间（tbd）本来就是假的，允许改到任何真实时间
  const placeholder = { ...confirmed, tbd: true, t: '2026-11-02T04:00', r: 10 };
  const r3 = planPatches([{ ...evBase, state: 'sched', homeScore: null, awayScore: null, kickoff: '2026-11-01T00:15' }], [placeholder]);
  ok('★ tbd 占位时间可改任意幅度', r3.patches.get(placeholder.id)?.t === '2026-11-01T00:15',
    JSON.stringify([...r3.patches]));

  // 真改期（pp）：窗口内的改期必须放行（本地 sched 11-08 → 源说延期到 11-10，位移 >6h）
  const upcoming = { ...confirmed, t: '2026-11-08T03:45', st: 'sched', sc: undefined, r: 12 };
  const r4 = planPatches([{ ...evBase, state: 'pp', homeScore: null, awayScore: null, kickoff: '2026-11-10T20:00' }], [upcoming]);
  ok('★ 延期（pp）改期照常放行', r4.patches.get(upcoming.id)?.t === '2026-11-10T20:00',
    `rescheduled=${r4.stats.rescheduled} ${JSON.stringify([...r4.patches])}`);
}

/* ================================================================== */
console.log('');
console.log('十四、★ 跨赛季隔离（id 不含赛季，不同赛季绝不合并且旧文件要归档）');
{
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-season-'));
  const prevEnv = process.env.NIGHTOWL_USER_DATA;
  process.env.NIGHTOWL_USER_DATA = tmpDir;
  const userFx = resolve(tmpDir, 'fixtures.json');
  const userMeta = resolve(tmpDir, 'fixtures-meta.json');
  const seasonNow = builtinSeason();

  // 用内置里不存在的 id：这样"上季数据有没有混进来"可以用存在性直接判定，
  // 不能拿真实场次比 sc —— 内置自己的赛季首战就是 3-0，会假红。
  const sampleOld = [{ id: 'PL-99-OLD-SEASON', l: 'PL', r: 99, t: '2026-05-20T03:00', st: 'done', sc: '9-9', h: 'ARS', a: 'TOT' }];
  const sampleNow = [{ id: 'PL-99-CUR-SEASON', l: 'PL', r: 99, t: '2026-11-20T03:00', st: 'done', sc: '1-0', h: 'ARS', a: 'TOT' }];
  const writeUser = (season, sample = sampleOld) => {
    writeFileSync(userFx, JSON.stringify(sample), 'utf8');
    if (season === undefined) rmSync(userMeta, { force: true });
    else writeFileSync(userMeta, JSON.stringify({ season }), 'utf8');
  };
  const cleanBak = () => {
    for (const f of readdirSync(tmpDir)) {
      if (f.includes('.bak.json')) rmSync(resolve(tmpDir, f), { force: true });
    }
  };

  try {
    ok('内置快照带赛季章', typeof seasonNow === 'string' && seasonNow.length > 0, String(seasonNow));
    ok('inferSeasonFromFixtures 按日期推断赛季',
      inferSeasonFromFixtures(sampleNow) === seasonNow &&
        inferSeasonFromFixtures(sampleOld) === '2025-26' &&
        inferSeasonFromFixtures([]) === null,
      `${inferSeasonFromFixtures(sampleNow)} / ${inferSeasonFromFixtures(sampleOld)}`);

    // ① 同赛季（显式盖章）：正常合并，不归档
    writeUser(seasonNow, sampleNow);
    const same = await loadFixtures();
    ok('★ 同赛季：正常合并', same.length === fixtures.length + 1 && same.some(m => m.id === 'PL-99-CUR-SEASON'),
      `${same.length} vs ${fixtures.length + 1}`);
    ok('同赛季不产生归档文件', readdirSync(tmpDir).every(f => !f.includes('.bak.json')));

    // ② 老用户没有 meta，但场次日期属于本赛季：按同赛季合并（向后兼容，不轻易丢数据）
    writeUser(undefined, sampleNow);
    const legacy = await loadFixtures();
    ok('★ 无 meta 的老用户（本赛季日期）：按同赛季合并（不归档）', legacy.length === fixtures.length + 1,
      `${legacy.length}`);
    ok('老用户不产生归档文件', readdirSync(tmpDir).every(f => !f.includes('.bak.json')));

    // ②b 老用户没有 meta，但场次日期属于上赛季：必须归档，不能把旧比分灌进新赛季
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      writeUser(undefined, sampleOld);
      const legacyOld = await loadFixtures();
      ok('★ 无 meta 的老用户（上赛季日期）：归档旧文件，只用内置快照',
        legacyOld.length === fixtures.length && !legacyOld.some(m => m.id === 'PL-99-OLD-SEASON'),
        `${legacyOld.length}`);
      ok('★ 无 meta 跨赛季归档时输出告警', warns.some(w => /推断|归档/.test(w)), warns.join(' | '));
      ok('旧赛季文件被归档而非删除',
        readdirSync(tmpDir).some(f => f === 'fixtures-2025-26.bak.json'),
        readdirSync(tmpDir).join(','));
    } finally {
      console.warn = origWarn;
    }
    cleanBak();

    // ②c 旧版写过的 season:'unknown'：同样按日期推断，不能当成同赛季
    writeUser('unknown', sampleOld);
    const unknownMeta = await loadFixtures();
    ok('★ season:unknown 不被当作同赛季（按日期推断后归档）',
      unknownMeta.length === fixtures.length && !unknownMeta.some(m => m.id === 'PL-99-OLD-SEASON'),
      `${unknownMeta.length}`);
    cleanBak();

    // ③ 跨赛季（显式盖章）：以内置为准，用户文件改名归档（不删除）
    writeUser('2025-26', sampleOld);
    const crossed = await loadFixtures();
    ok('★ 跨赛季：只用内置快照', crossed.length === fixtures.length, `${crossed.length}`);
    ok('★ 跨赛季：旧赛季用户文件被归档而非删除',
      readdirSync(tmpDir).some(f => f === 'fixtures-2025-26.bak.json'),
      readdirSync(tmpDir).join(','));
    ok('跨赛季：归档内容原样保留',
      JSON.parse(readFileSync(resolve(tmpDir, 'fixtures-2025-26.bak.json'), 'utf8'))[0]?.id === 'PL-99-OLD-SEASON');
    ok('★ 跨赛季：生效数据里没有上季场次（不会污染新赛季）',
      !crossed.some(m => m.id === 'PL-99-OLD-SEASON'),
      crossed.filter(m => m.id === 'PL-99-OLD-SEASON').map(m => m.id).join(','));
    ok('跨赛季：生效数据规模回到内置快照', crossed.length === fixtures.length, `${crossed.length}`);

    // ④ 写盘会盖章：下次启动能认出这是本赛季的数据
    const saved = saveFixtures(sampleNow);
    ok('写盘成功', saved.ok === true, JSON.stringify(saved));
    ok('★ 写盘时盖上本赛季章', JSON.parse(readFileSync(userMeta, 'utf8')).season === seasonNow,
      readFileSync(userMeta, 'utf8'));
    const afterSave = await loadFixtures();
    ok('盖章后合并正常（不再被判成跨赛季）', afterSave.length === fixtures.length + 1, `${afterSave.length}`);
  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTOWL_USER_DATA;
    else process.env.NIGHTOWL_USER_DATA = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ================================================================== */
console.log('');
console.log('十五、★ 字段级来源（内置更正能压过用户副本，同步值能压过旧快照）');
{
  const builtin = [
    { id: 'B1', l: 'PL', r: 1, t: '2026-09-01T22:00', st: 'sched', tbd: false, h: 'A', a: 'B' }
  ];
  const REV = '2026-09-03T00:00:00.000Z';

  // ① 用户侧写于内置修订**之前** → 内置胜（这就是「内置更正被遮蔽」的根治点）
  const older = [{ id: 'B1', t: '2026-09-01T23:00', at: { t: '2026-09-02T00:00:00.000Z' } }];
  const m1 = mergeFixtures(builtin, older, { writer: 'sparse', builtinRev: REV });
  ok('★ 内置修订更新：内置值胜出', m1[0].t === '2026-09-01T22:00', m1[0].t);

  // ② 用户侧写于内置修订**之后** → 用户胜（同步拿到的新时间不能被旧快照覆盖）
  const newer = [{ id: 'B1', t: '2026-09-01T23:00', at: { t: '2026-09-04T00:00:00.000Z' } }];
  const m2 = mergeFixtures(builtin, newer, { writer: 'sparse', builtinRev: REV });
  ok('★ 同步写入更新：用户值胜出', m2[0].t === '2026-09-01T23:00', m2[0].t);

  // ③ 没记时刻的字段：保守地信用户（老数据，无法判定）
  const noAt = [{ id: 'B1', t: '2026-09-01T23:00' }];
  ok('无可比时刻时保留用户值', mergeFixtures(builtin, noAt, { writer: 'sparse', builtinRev: REV })[0].t === '2026-09-01T23:00');

  // ④ 旧式整份副本：只信结果字段，t/r 用内置（抄来的旧值不能反压内置）
  const dense = [{ id: 'B1', t: '2026-09-01T23:00', r: 9, st: 'done', sc: '2-1' }];
  const m4 = mergeFixtures(builtin, dense, { writer: 'dense', builtinRev: REV });
  ok('★ 整份副本：t 用内置', m4[0].t === '2026-09-01T22:00', m4[0].t);
  ok('★ 整份副本：r 用内置', m4[0].r === 1, String(m4[0].r));
  ok('整份副本：比分仍以用户侧为准', m4[0].sc === '2-1' && m4[0].st === 'done');
  ok('合并结果不把内部 at 漏给消费方', !('at' in m4[0]), JSON.stringify(m4[0]));

  // ⑤ 端到端：写盘只落差分
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-diff-'));
  const prevEnv = process.env.NIGHTOWL_USER_DATA;
  process.env.NIGHTOWL_USER_DATA = tmpDir;
  try {
    // 把内置原样写回 → 差异为空
    const same = saveFixtures(fixtures);
    ok('写盘成功', same.ok === true, JSON.stringify(same));
    ok('★ 与内置完全一致时落盘为空（不再复制整份快照）',
      JSON.parse(readFileSync(resolve(tmpDir, 'fixtures.json'), 'utf8')).length === 0);

    // 改一场的比分 → 只该落这一场的 diff
    const target = fixtures.find(m => m.st === 'sched' && !m.tbd);
    const changed = fixtures.map(m => (m.id === target.id ? { ...m, st: 'done', sc: '3-2' } : m));
    const r2 = saveFixtures(changed);
    const rows = JSON.parse(readFileSync(resolve(tmpDir, 'fixtures.json'), 'utf8'));
    ok('★ 只落变化的场次', rows.length === 1 && rows[0].id === target.id, JSON.stringify(rows).slice(0, 120));
    ok('★ 只落变化的字段', Object.keys(rows[0]).sort().join(',') === 'at,id,sc,st',
      Object.keys(rows[0]).join(','));
    ok('变化字段记下写入时刻', Date.parse(rows[0].at.sc) > 0 && rows[0].at.st === rows[0].at.sc);
    ok('返回变更字段清单', (r2.changedFields || []).includes(`${target.id}.sc`), String(r2.changedFields));

    // 再存一次同样的内容 → 时刻不能漂移（否则内置永远更正不动）
    const before = rows[0].at.sc;
    await new Promise(r => setTimeout(r, 5));
    saveFixtures(changed);
    const rows2 = JSON.parse(readFileSync(resolve(tmpDir, 'fixtures.json'), 'utf8'));
    ok('★ 值未变时写入时刻不刷新', rows2[0].at.sc === before, `${before} → ${rows2[0].at.sc}`);

    // 读回来：内置打底 + 差分覆盖
    const loaded = await loadFixtures();
    const got = loaded.find(m => m.id === target.id);
    ok('★ 读回：差分的比分生效', got.sc === '3-2' && got.st === 'done', JSON.stringify(got));
    ok('读回：未变动字段仍取内置', got.h === target.h && got.t === target.t);
    ok('读回：条目数与内置一致', loaded.length === fixtures.length, `${loaded.length}`);

    // meta 记录写盘方式，供下次合并选策略
    const meta = JSON.parse(readFileSync(resolve(tmpDir, 'fixtures-meta.json'), 'utf8'));
    ok('★ meta 记下 writer=sparse 与内置 rev', meta.writer === 'sparse' && !!meta.builtinRev,
      JSON.stringify(meta));

    // loadFixtures 内存缓存命中 & 损坏用户记录隔离
    const cached1 = await loadFixtures();
    const cached2 = await loadFixtures();
    ok('★ loadFixtures 未变更时复用内存缓存（不重复读盘解析）', cached1 === cached2);

    writeFileSync(resolve(tmpDir, 'fixtures.json'), JSON.stringify([
      { id: target.id, st: 'LIVE', sc: 'x-y', at: { st: new Date(Date.now() + 60000).toISOString(), sc: new Date(Date.now() + 60000).toISOString() } }
    ]));
    await new Promise(r => setTimeout(r, 10));
    const isolated = await loadFixtures();
    const fallbackMatch = isolated.find(m => m.id === target.id);
    ok('★ 读取期隔离损坏用户记录并回退至内置快照', fallbackMatch && fallbackMatch.st === target.st);

    // 故障注入：meta 写入失败时 fixtures 必须回滚，不能留「部分成功」
    // （meta 缺失会让下次启动把 sparse 当 dense 读，丢掉 t/r 等同步字段）
    const metaPath = resolve(tmpDir, 'fixtures-meta.json');
    const fixturesPath = resolve(tmpDir, 'fixtures.json');
    const beforeRollback = readFileSync(fixturesPath, 'utf8');
    rmSync(metaPath, { force: true });
    mkdirSync(metaPath); // 用目录占据 meta 路径 → saveUserMeta 的 rename 必然失败
    const failedSave = saveFixtures(changed.map(m => (m.id === target.id ? { ...m, sc: '9-9' } : m)));
    ok('★ meta 写入失败返回 ok:false', failedSave.ok === false, JSON.stringify(failedSave));
    ok('★ meta 写入失败后 fixtures 回滚到写前状态',
      readFileSync(fixturesPath, 'utf8') === beforeRollback);
    rmSync(metaPath, { recursive: true, force: true });

    // 回滚自身失败必须如实返回 false（不能谎报「已回滚」）：用目录占据目标路径
    const rbDir = mkdtempSync(resolve(tmpdir(), 'nightowl-rollback-'));
    try {
      const occupied = resolve(rbDir, 'fixtures.json');
      mkdirSync(occupied);
      ok('★ 回滚失败如实返回 false（rename 目标是目录）', rollbackUserFixtures(occupied, '[]') === false);
      ok('★ 回滚失败如实返回 false（unlink 目标是目录）', rollbackUserFixtures(occupied, null) === false);
      const okFile = resolve(rbDir, 'ok.json');
      writeFileSync(okFile, 'new-content');
      ok('回滚成功恢复写前内容', rollbackUserFixtures(okFile, 'old-content') === true
        && readFileSync(okFile, 'utf8') === 'old-content');
    } finally {
      rmSync(rbDir, { recursive: true, force: true });
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTOWL_USER_DATA;
    else process.env.NIGHTOWL_USER_DATA = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

{
  console.log('');
  console.log('二十一、同步总时间预算截断保护');
  let calls = 0;
  const res = await fetchAllEvents({
    leagues: ['PL', 'PD', 'SA', 'BL', 'FL'],
    months: [],
    targets: new Map([
      ['PL', new Set(['20261101'])],
      ['PD', new Set(['20261102'])],
      ['SA', new Set(['20261103'])],
      ['BL', new Set(['20261104'])]
    ]),
    order: ['espn'],
    delayMs: 10,
    maxDurationMs: 25,
    runFetch: async () => {
      calls += 1;
      await new Promise(r => setTimeout(r, 30));
      return [];
    }
  });
  ok('达到整轮时间上限时主动截断并回报 remainingTargets（离线模拟慢请求）',
    res.truncated === true && res.remainingTargets === 3 && calls === 1,
    `calls=${calls} truncated=${res.truncated} remaining=${res.remainingTargets}`);
}

/* ================================================================== */
console.log('');
console.log('二十一之二、★ 预算截断时副源整季请求必须先发（多源冗余不能被饿死）');
{
  const issued = [];
  // 离线模拟：ESPN 按日慢请求 + openfootball 整季请求；预算只够 2 个。
  // 若按源分组排队，2 个全是 ESPN 按日请求 → 副源零请求 → 今晚 tbd 清不掉。
  await fetchAllEvents({
    leagues: ['PL', 'PD'],
    months: [],
    targets: new Map([
      ['PL', new Set(['20261201', '20261202', '20261203'])],
      ['PD', new Set(['20261201', '20261202', '20261203'])]
    ]),
    order: ['espn', 'openfootball'],
    delayMs: 0,
    maxDurationMs: 100000,
    runFetch: async (sid, league, unit) => {
      issued.push(`${sid}:${league}:${unit.kind}`);
      return [];
    }
  });
  const kinds = issued.map(s => s.split(':')[2]);
  const firstSeason = kinds.indexOf('season');
  const firstDate = kinds.indexOf('date');
  ok('★ 整季请求排在按日请求之前', firstSeason >= 0 && firstDate >= 0 && firstSeason < firstDate,
    issued.slice(0, 8).join(' | '));
  ok('整季请求数量 = 副源覆盖的联赛数（UCL 无副源）',
    kinds.filter(k => k === 'season').length === 2,
    `season=${kinds.filter(k => k === 'season').length}`);
  ok('请求总数不变（只 reorder，不增删）', issued.length === 8,
    `实际 ${issued.length}`);

  // 合并层的源优先级不能被执行顺序改变：ESPN 时间仍胜过副源
  const { mergeEvents } = await import('../server/sources/index.js');
  const merged = mergeEvents([
    { league: 'PL', homeId: 'ARS', awayId: 'CHE', kickoff: '2026-12-01T23:00',
      kickoffTrusted: true, state: 'sched', source: 'openfootball', sources: ['openfootball'] },
    { league: 'PL', homeId: 'ARS', awayId: 'CHE', kickoff: '2026-12-02T01:30',
      kickoffTrusted: true, state: 'sched', source: 'espn', sources: ['espn'] }
  ]);
  ok('★ 副源先请求也不倒灌：合并仍取 ESPN 时间',
    merged.merged[0]?.kickoff === '2026-12-02T01:30' && merged.merged[0]?.timeSource === 'espn',
    JSON.stringify(merged.merged[0]));
}

/* ================================================================== */
console.log('');
console.log('二十二、★ 主源可修正「伪已确认」占位时间（英超整轮 23:00 导致直播时无比赛可看）');
{
  // 内置快照里英超每轮 10 场统一 23:00 且 tbd=false —— 从未被 ESPN 确认过的占位值。
  const local = {
    id: 'PL-15-MCI-CHE', l: 'PL', r: 15,
    t: '2026-12-12T23:00', tbd: false, st: 'sched', h: 'MCI', a: 'CHE'
  };
  const espnEvent = {
    league: 'PL', homeId: 'MCI', awayId: 'CHE',
    kickoff: '2026-12-13T01:30', kickoffTrusted: true,
    state: 'sched', sources: ['espn'], timeSource: 'espn'
  };
  const r1 = planPatches([espnEvent], [local]);
  ok('★ ESPN 修正 2.5h 位移：接受', r1.patches.get(local.id)?.t === '2026-12-13T01:30',
    JSON.stringify([...r1.patches]));

  // 真实案例：HUL-TOT 本地 12-12 23:00，ESPN 12-15 04:00（53h）。
  // 旧守卫一律拒绝 → 真实开球时应用判成「已结束待录」，Hero 为空。
  const far = { ...local, id: 'PL-15-HUL-TOT', h: 'HUL', a: 'TOT' };
  const farEvent = {
    league: 'PL', homeId: 'HUL', awayId: 'TOT',
    kickoff: '2026-12-15T04:00', kickoffTrusted: true,
    state: 'sched', sources: ['espn'], timeSource: 'espn'
  };
  const r2 = planPatches([farEvent], [far]);
  ok('★ ESPN 修正 53h 大位移：接受（旧守卫会拒绝）',
    r2.patches.get(far.id)?.t === '2026-12-15T04:00',
    JSON.stringify([...r2.patches]));
  ok('主源修正不计入 timeRejected', r2.stats.timeRejected === 0,
    JSON.stringify(r2.timeRejected));

  // 副源仍不得把 ESPN 已确认的时间拉走（原守卫不能废）
  const r3 = planPatches([{ ...farEvent, timeSource: 'openfootball', sources: ['openfootball'] }], [far]);
  ok('★ 副源 53h 位移仍被拒绝（保住原守卫）',
    !r3.patches.get(far.id)?.t && r3.stats.timeRejected === 1,
    JSON.stringify([...r3.patches]));

  // 跨簇同 id：副源在 ESPN 之后到达，不能倒灌覆盖主源时间
  const r4 = planPatches([farEvent, {
    ...farEvent, kickoff: '2026-12-15T02:00', timeSource: 'openfootball', sources: ['openfootball']
  }], [far]);
  ok('★ 主源优先：副源不倒灌覆盖', r4.patches.get(far.id)?.t === '2026-12-15T04:00',
    JSON.stringify([...r4.patches]));

  // 后到的副源即使带比分/状态，也不能把主源已写入的 t 抹掉（patches 必须按字段合并）
  const r5 = planPatches([
    { ...farEvent, state: 'done', homeScore: '2', awayScore: '1', scoreSource: 'espn' },
    { ...farEvent, kickoff: '2026-12-15T02:00', timeSource: 'openfootball', sources: ['openfootball'],
      state: 'done', homeScore: '2', awayScore: '1', scoreSource: 'openfootball' }
  ], [far]);
  ok('★ 后到副源补丁不抹掉主源时间与比分',
    r5.patches.get(far.id)?.t === '2026-12-15T04:00' && r5.patches.get(far.id)?.sc === '2-1',
    JSON.stringify([...r5.patches]));
}

/* ================================================================== */
console.log('');
console.log('二十三、★ 整轮统一时刻的伪已确认场次也按 ±3 天展开查询日');
{
  const now = ts('2026-12-11T12:00');
  const mk = (id, t, rest = {}) => ({
    id, l: 'PL', r: 15, t, tbd: false, st: 'sched', h: id, a: 'X', ...rest
  });
  // 英超第 15 轮：10 场全部 12-12 23:00（占位）；真实比赛日散布 12-13/14/15
  const placeholderRound = Array.from({ length: 10 }, (_, i) => mk(`PL-15-${i}`, '2026-12-12T23:00'));
  const targets = activeSyncTargets(placeholderRound, now);
  const dates = [...(targets.get('PL') || [])].sort();
  ok('★ 伪已确认场次覆盖真实比赛日（12-13/14/15）',
    dates.includes('20261212') && dates.includes('20261213') && dates.includes('20261214') && dates.includes('20261215'),
    dates.join(','));
  ok('展开半径恰为 ±3 天（7 个日期）', dates.length === 7, `${dates.length}: ${dates.join(',')}`);

  // 时刻各异的正常轮次不该被误判成占位、不额外放大请求
  const realRound = [
    mk('PL-15-A', '2026-12-10T20:30'), mk('PL-15-B', '2026-12-11T23:00'),
    mk('PL-15-C', '2026-12-12T01:30'), mk('PL-15-D', '2026-12-12T22:00'),
    mk('PL-15-E', '2026-12-13T01:30')
  ];
  const tight = [...(activeSyncTargets(realRound, now).get('PL') || [])];
  // 只有「刚完赛缺分」的 ±1 天（12-09~12-11）；不应出现 ±3 天展开（12-07 / 12-15）。
  ok('★ 真实离散时刻不放大查询日（无 ±3 展开）',
    tight.length <= 4 && !tight.includes('20261207') && !tight.includes('20261215'),
    `${tight.length}: ${tight.join(',')}`);

  // ⚠️ 误伤边界：真实赛程也有整轮统一时刻，不能当占位。
  // UCL 第 8 轮 18 场全 04:00、德甲末轮 9 场全 21:30，均经 ESPN 验证为真实开球时刻。
  const ucl = Array.from({ length: 18 }, (_, i) => ({
    id: `UCL-8-${i}`, l: 'UCL', r: 8, t: '2027-01-28T04:00', tbd: false, st: 'sched', h: `T${i}`, a: 'X'
  }));
  const uclDates = [...(activeSyncTargets(ucl, ts('2027-01-28T00:00')).get('UCL') || [])];
  ok('★ 欧冠整轮 04:00 是真实时刻，不误判为占位', uclDates.length === 1,
    `${uclDates.length}: ${uclDates.join(',')}`);

  const bl = Array.from({ length: 9 }, (_, i) => ({
    id: `BL-34-${i}`, l: 'BL', r: 34, t: '2027-05-22T21:30', tbd: false, st: 'sched', h: `T${i}`, a: 'X'
  }));
  const blDates = [...(activeSyncTargets(bl, ts('2027-05-22T12:00')).get('BL') || [])];
  ok('★ 德甲末轮 21:30 是真实时刻，不误判为占位', blDates.length === 1,
    `${blDates.length}: ${blDates.join(',')}`);
}

/* ================================================================== */
console.log('');
console.log('二十四、★ 内置快照 rev 语义与原子写（P0-3）');
{
  // 用户稀疏差分写于内置 rev 之后；只要内置 rev 不推进，用户比分必须保留。
  const builtin = [
    { id: 'PL-1-ARS-CHE', l: 'PL', r: 1, t: '2026-08-15T23:00', st: 'sched', tbd: false, h: 'ARS', a: 'CHE' }
  ];
  const userDiff = [
    { id: 'PL-1-ARS-CHE', st: 'done', sc: '2-1', at: { st: '2026-12-20T00:00:00.000Z', sc: '2026-12-20T00:00:00.000Z' } }
  ];
  const oldRev = '2026-12-19T16:09:27.650Z';
  const kept = mergeFixtures(builtin, userDiff, { writer: 'sparse', builtinRev: oldRev });
  ok('★ rev 不推进：用户稀疏差分的比分/状态保留',
    kept[0].st === 'done' && kept[0].sc === '2-1', JSON.stringify(kept[0]));

  // 对照：rev 被错误推进到用户写入之后 → 内置旧快照覆盖用户差分（正是要避免的损坏）
  const advancedRev = '2026-12-24T00:00:00.000Z';
  const overwritten = mergeFixtures(builtin, userDiff, { writer: 'sparse', builtinRev: advancedRev });
  ok('对照：rev 被推进后用户差分会被旧内置覆盖（说明门禁必要性）',
    overwritten[0].st === 'sched' && overwritten[0].sc === undefined, JSON.stringify(overwritten[0]));

  ok('无补丁（changed=0）不推进 rev', canAdvanceSnapshot({ changed: 0 }) === false);
  ok('上游有失败（errors>0）不推进 rev', canAdvanceSnapshot({ changed: 3, errors: [{ message: '503' }] }) === false);
  ok('未发出请求（attempted=false）不推进 rev', canAdvanceSnapshot({ changed: 3, attempted: false }) === false);
  ok('时间预算截断（truncated）不推进 rev', canAdvanceSnapshot({ changed: 3, truncated: true }) === false);
  ok('局部同步（--months / --sources）不推进 rev', canAdvanceSnapshot({ changed: 3, partial: true }) === false);
  ok('★ 有改动且完整成功才允许推进 rev', canAdvanceSnapshot({ changed: 3, attempted: true, errors: [], truncated: false, partial: false }) === true);

  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-atomic-'));
  try {
    const file = resolve(tmpDir, 'fixtures.json');
    writeJsonAtomic(file, [{ id: 'A', st: 'sched' }]);
    ok('原子写后文件可解析且内容正确',
      JSON.parse(readFileSync(file, 'utf8'))[0]?.id === 'A');
    ok('原子写不残留临时文件', readdirSync(tmpDir).every(f => !f.endsWith('.tmp')), readdirSync(tmpDir).join(','));
    writeJsonAtomic(file, [{ id: 'B', st: 'done', sc: '1-0' }], { pretty: true, trailingNewline: true });
    const text = readFileSync(file, 'utf8');
    ok('原子写可覆盖旧内容并保留格式', text.endsWith('\n') && JSON.parse(text)[0]?.id === 'B');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ================================================================== */
console.log('');
console.log('二十五、★ pp 不得覆盖已完赛（P1-2）');
{
  const base = {
    league: 'PL', homeId: 'ARS', awayId: 'CHE', kickoff: '2026-12-20T23:00',
    kickoffTrusted: true, sources: ['espn']
  };
  const merged = mergeEvents([
    { ...base, state: 'pp', source: 'espn', sources: ['espn'] },
    {
      ...base, state: 'done', homeScore: '2', awayScore: '1',
      source: 'openfootball', scoreSource: 'openfootball', sources: ['openfootball']
    }
  ]);
  ok('★ 同簇内 pp 与 done(带比分) 并存：合并状态取 done',
    merged.merged[0]?.state === 'done' && merged.merged[0]?.homeScore === '2' && merged.merged[0]?.awayScore === '1',
    JSON.stringify(merged.merged[0]));

  const ppOnly = mergeEvents([{ ...base, state: 'pp', source: 'espn', sources: ['espn'] }]);
  ok('只有 pp 时仍判延期', ppOnly.merged[0]?.state === 'pp', JSON.stringify(ppOnly.merged[0]));

  const localDone = {
    id: 'PL-20-ARS-CHE', l: 'PL', r: 20, t: '2026-12-20T23:00', st: 'done', sc: '2-1', h: 'ARS', a: 'CHE'
  };
  const r1 = planPatches([{ ...base, state: 'pp', source: 'espn', sources: ['espn'] }], [localDone]);
  ok('★ 本地已完赛且有比分：pp 事件不得把 st 回退成 pp',
    !r1.patches.get(localDone.id)?.st && r1.stats.pp === 0,
    JSON.stringify([...r1.patches]));

  const localSched = { ...localDone, st: 'sched', sc: undefined };
  const r2 = planPatches([{ ...base, state: 'pp', source: 'espn', sources: ['espn'] }], [localSched]);
  ok('本地未赛：pp 仍正常标记延期', r2.patches.get(localSched.id)?.st === 'pp' && r2.stats.pp === 1,
    JSON.stringify([...r2.patches]));

  const r3 = planPatches([{
    ...base, state: 'done', homeScore: '2', awayScore: '1', source: 'espn', scoreSource: 'espn', sources: ['espn']
  }], [localDone]);
  ok('本地已完赛且比分一致：不产生多余补丁', r3.patches.size === 0, JSON.stringify([...r3.patches]));
}

/* ================================================================== */
console.log('');
console.log('二十六、★ 延期（pp）场次纳入同步目标并允许改期（P1-3）');
{
  const now = new Date('2026-09-16T15:00:00+08:00').getTime();
  const ppSoon = { id: 'pp1', l: 'PL', t: '2026-09-17T03:00', st: 'pp', sc: null };
  const ppFar = { id: 'pp2', l: 'PD', t: '2026-09-28T03:00', st: 'pp', sc: null };
  const ppNoTime = { id: 'pp3', l: 'SA', t: null, st: 'pp', sc: null };
  const targets = activeSyncTargets([ppSoon, ppFar, ppNoTime], now);
  ok('★ pp 且 48h 内有确切时间：纳入同步目标',
    targets.get('PL')?.has('20260916') === true, [...(targets.get('PL') || [])].join(','));
  ok('pp 只查当前日期，不做缺分扩窗', targets.get('PL')?.size === 1, `${targets.get('PL')?.size}`);
  ok('pp 且时间在 48h 之外：不纳入目标', !targets.has('PD'));
  ok('pp 无确切时间：不纳入目标', !targets.has('SA'));

  const localPp = {
    id: 'T-PP1', l: 'PL', t: '2026-09-01T03:00', st: 'pp', sc: null, h: 'ARS', a: 'CHE'
  };
  const moved = {
    league: 'PL', homeId: 'ARS', awayId: 'CHE', kickoff: '2026-10-06T03:00',
    kickoffTrusted: true, state: 'sched', sources: ['espn']
  };
  const r1 = planPatches([moved], [localPp]);
  ok('★ pp 场次改期到 35 天后：允许匹配并恢复为 sched',
    r1.patches.get(localPp.id)?.t === '2026-10-06T03:00' &&
      r1.patches.get(localPp.id)?.st === 'sched' &&
      r1.stats.rescheduled === 1,
    JSON.stringify([...r1.patches]));

  const r2 = planPatches([{ ...moved, state: 'done', homeScore: '1', awayScore: '0' }], [localPp]);
  ok('pp 场次改期且已完赛：同时写入时间、比分与 done',
    r2.patches.get(localPp.id)?.t === '2026-10-06T03:00' &&
      r2.patches.get(localPp.id)?.sc === '1-0' &&
      r2.patches.get(localPp.id)?.st === 'done',
    JSON.stringify([...r2.patches]));

  const r3 = planPatches([moved], [{ ...localPp, st: 'done', sc: '2-1' }]);
  ok('已完赛（有比分）仍不接受 35 天外改写', r3.patches.size === 0, JSON.stringify([...r3.patches]));
}

/* ================================================================== */
console.log('');
console.log('二十七、★ /api/scores/sync dry-run 不写 score-checks.json（P1-10）');
{
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-checks-'));
  const prevEnv = process.env.NIGHTOWL_USER_DATA;
  process.env.NIGHTOWL_USER_DATA = tmpDir;
  const rules = loadRules();
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  const sample = [{ id: 'PL-99-CHK', l: 'PL', r: 99, t: '2026-10-01T03:00', st: 'sched', h: 'ARS', a: 'MCI', tbd: false }];
  const patch = new Map([['PL-99-CHK', { st: 'done', sc: '2-1' }]]);
  const makeServer = saveOk =>
    createServer(rules, silent, {
      backgroundSync: false,
      loadFixtures: async () => sample,
      syncScores: async () => ({
        patches: patch,
        errors: [],
        stats: { done: 1 },
        bySource: { espn: { ok: 1 } },
        attempted: true,
        truncated: false,
        conflicts: [],
        incompleteScore: [],
        unmatched: []
      }),
      saveFixtures: () =>
        saveOk ? { ok: true, path: resolve(tmpDir, 'fixtures.json'), bytes: 1 } : { ok: false, reason: '磁盘只读' }
    });
  const listen = srv =>
    new Promise((res, rej) => {
      srv.listen(0, '127.0.0.1', () => res(srv.address().port));
      srv.on('error', rej);
    });
  const postSync = (port, body) =>
    fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  const checksPath = resolve(tmpDir, 'score-checks.json');
  try {
    let srv = makeServer(true);
    let port = await listen(srv);
    let r = await postSync(port, { apply: false });
    let j = await r.json();
    ok('dry-run 返回 200 且 dryRun=true', r.status === 200 && j.dryRun === true);
    ok('★ dry-run 不写 score-checks.json', !existsSync(checksPath), readdirSync(tmpDir).join(','));
    await new Promise(res => srv.close(res));

    srv = makeServer(false);
    port = await listen(srv);
    r = await postSync(port, { apply: true });
    j = await r.json();
    ok('apply 写盘失败：written.ok=false', j.summary?.written?.ok === false);
    ok('★ 写盘失败不记录 score-checks.json', !existsSync(checksPath));
    await new Promise(res => srv.close(res));

    srv = makeServer(true);
    port = await listen(srv);
    r = await postSync(port, { apply: true });
    j = await r.json();
    ok('apply 写盘成功：applied=true', j.summary?.applied === true);
    ok('★ apply 写盘成功后才记录 score-checks.json', existsSync(checksPath));
    if (existsSync(checksPath)) {
      const checks = JSON.parse(readFileSync(checksPath, 'utf8'));
      ok('记录的是本轮待录场次', typeof checks['PL-99-CHK'] === 'number', JSON.stringify(checks));
    }
    await new Promise(res => srv.close(res));
  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTOWL_USER_DATA;
    else process.env.NIGHTOWL_USER_DATA = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ================================================================== */
console.log('');
console.log('二十七·补、★ 手动同步 apply=true 零补丁时也记录 score-checks.json（NIGH-5）');
{
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-checks-zero-'));
  const prevEnv = process.env.NIGHTOWL_USER_DATA;
  process.env.NIGHTOWL_USER_DATA = tmpDir;
  const rules = loadRules();
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  const sample = [{ id: 'PL-99-CHK', l: 'PL', r: 99, t: '2026-10-01T03:00', st: 'sched', h: 'ARS', a: 'MCI', tbd: false }];
  const srv = createServer(rules, silent, {
    backgroundSync: false,
    loadFixtures: async () => sample,
    syncScores: async () => ({
      patches: new Map(),
      errors: [],
      stats: { done: 0 },
      bySource: { espn: { ok: 1 } },
      attempted: true,
      truncated: false,
      conflicts: [],
      incompleteScore: [],
      unmatched: []
    }),
    saveFixtures: () => ({ ok: true, path: resolve(tmpDir, 'fixtures.json'), bytes: 1 })
  });
  const checksPath = resolve(tmpDir, 'score-checks.json');
  try {
    const port = await new Promise((res, rej) => {
      srv.listen(0, '127.0.0.1', () => res(srv.address().port));
      srv.on('error', rej);
    });
    const postSync = body =>
      fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    let r = await postSync({ apply: false });
    let j = await r.json();
    ok('零补丁 dry-run 返回 200', r.status === 200 && j.dryRun === true);
    ok('★ 零补丁 dry-run 仍不写 score-checks.json', !existsSync(checksPath), readdirSync(tmpDir).join(','));

    r = await postSync({ apply: true });
    j = await r.json();
    ok('零补丁 apply 返回 200 且提示没有需要写入的补丁',
      r.status === 200 && j.summary?.written?.note === '没有需要写入的补丁',
      JSON.stringify(j.summary?.written));
    ok('★ 零补丁 apply 写出 score-checks.json', existsSync(checksPath));
    if (existsSync(checksPath)) {
      const checks = JSON.parse(readFileSync(checksPath, 'utf8'));
      ok('零补丁 apply 记录待录场次时间戳', typeof checks['PL-99-CHK'] === 'number', JSON.stringify(checks));
    }
    await new Promise(res => srv.close(res));
  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTOWL_USER_DATA;
    else process.env.NIGHTOWL_USER_DATA = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ================================================================== */
console.log('');
console.log('二十八、★ 无开球时间的歧义事件记录为 unmatched（P2-5）');
{
  const base = {
    league: 'PL', homeId: 'ARS', awayId: 'CHE', state: 'sched', source: 'espn', sources: ['espn']
  };
  const r = mergeEvents([
    { ...base, kickoff: '2026-12-20T23:00' },
    { ...base, kickoff: '2026-12-27T23:00' },
    { ...base, kickoff: null, source: 'openfootball', sources: ['openfootball'] }
  ]);
  ok('★ 多簇 + 无 kickoff 事件不再静默丢弃，进入 unmatched',
    r.unmatched.length === 1 && r.unmatched[0].h === 'ARS' && /缺少开球时间/.test(r.unmatched[0].reason),
    JSON.stringify(r.unmatched));
  ok('两个有时间的簇仍正常合并', r.merged.length === 2, JSON.stringify(r.merged));

  const onlyOrphan = mergeEvents([{ ...base, kickoff: null }]);
  ok('★ 仅有无 kickoff 事件时也记录为 unmatched',
    onlyOrphan.unmatched.length === 1 && onlyOrphan.merged.length === 0,
    JSON.stringify(onlyOrphan));
}

/* ================================================================== */
console.log('');
console.log('二十九、★ check-log 临时文件名并发安全（P2-5）');
{
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nightowl-checklog-'));
  const prevEnv = process.env.NIGHTOWL_USER_DATA;
  process.env.NIGHTOWL_USER_DATA = tmpDir;
  try {
    const { recordChecks } = await import('../server/check-log.js');
    recordChecks(['A'], 1000);
    recordChecks(['B'], 2000);
    const files = readdirSync(tmpDir);
    ok('写入后无残留 .tmp 文件', files.every(f => !f.endsWith('.tmp')), files.join(','));
    const parsed = JSON.parse(readFileSync(resolve(tmpDir, 'score-checks.json'), 'utf8'));
    ok('记录内容完整', parsed.A === 1000 && parsed.B === 2000, JSON.stringify(parsed));

    const moduleUrl = pathToFileURL(resolve(ROOT, 'server/check-log.js')).href;
    const code = `import { recordChecks } from ${JSON.stringify(moduleUrl)}; for (let i = 0; i < 30; i++) recordChecks(['P' + process.pid + '-' + i], Date.now());`;
    const run = () =>
      new Promise(res => {
        const p = spawn(process.execPath, ['--input-type=module', '-e', code], {
          env: { ...process.env, NIGHTOWL_USER_DATA: tmpDir }
        });
        p.on('exit', c => res(c));
        p.on('error', () => res(-1));
      });
    const codes = await Promise.all([run(), run()]);
    ok('两个进程并发写 check-log 均成功退出', codes.every(c => c === 0), JSON.stringify(codes));
    let valid = false;
    try {
      JSON.parse(readFileSync(resolve(tmpDir, 'score-checks.json'), 'utf8'));
      valid = true;
    } catch {
      valid = false;
    }
    ok('并发写后文件仍为合法 JSON', valid);
  } finally {
    if (prevEnv === undefined) delete process.env.NIGHTOWL_USER_DATA;
    else process.env.NIGHTOWL_USER_DATA = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ================================================================== */
console.log('');
console.log('三十、★ readJsonBody 超限/超时先返回明确状态码（P2-5）');
{
  const { EventEmitter } = await import('node:events');
  const makeReq = () => {
    const req = new EventEmitter();
    req.pause = () => {
      req.paused = true;
    };
    req.destroy = () => {
      req.destroyed = true;
    };
    return req;
  };

  const req1 = makeReq();
  const p1 = readJsonBody(req1, 10, 1000);
  req1.emit('data', Buffer.from('x'.repeat(20)));
  let err1 = null;
  try {
    await p1;
  } catch (e) {
    err1 = e;
  }
  ok('★ 超限返回 413 且不提前销毁连接',
    err1?.status === 413 && req1.destroyed !== true && req1.paused === true,
    `${err1?.status} destroyed=${req1.destroyed} paused=${req1.paused}`);

  const req2 = makeReq();
  const p2 = readJsonBody(req2, 100, 30);
  const keepAlive = setTimeout(() => {}, 200);
  let err2 = null;
  try {
    await p2;
  } catch (e) {
    err2 = e;
  } finally {
    clearTimeout(keepAlive);
  }
  ok('★ 超时返回 408 且不提前销毁连接',
    err2?.status === 408 && req2.destroyed !== true && req2.paused === true,
    `${err2?.status} destroyed=${req2.destroyed} paused=${req2.paused}`);

  const rules = loadRules();
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  const server = createServer(rules, silent, {
    backgroundSync: false,
    loadFixtures: async () => fixtures
  });
  const port = await new Promise((res, rej) => {
    server.listen(0, '127.0.0.1', () => res(server.address().port));
    server.on('error', rej);
  });
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(9000) })
    });
    const j = await r.json().catch(() => ({}));
    ok('★ 超限请求收到 413 JSON（非连接重置）',
      r.status === 413 && /超出限制/.test(j.error || ''),
      `${r.status} ${JSON.stringify(j)}`);
  } finally {
    await new Promise(r => server.close(r));
  }
}

/* ================================================================== */
console.log('');
console.log('三十一、★ 启动后台同步延迟与文档对齐（P2-5）');
{
  const doc = readFileSync(resolve(ROOT, 'docs/DEVELOPMENT.md'), 'utf8');
  ok('★ 启动后台同步延迟为 3 秒', STARTUP_SYNC_DELAY_MS === 3000, String(STARTUP_SYNC_DELAY_MS));
  ok('文档描述与实现一致（启动 3 秒后）', /启动 3 秒后/.test(doc));
}

/* ================================================================== */
console.log('');
console.log('三十二、★ /api/scores/sync 严格校验 months 与 backfillDays（P2-5）');
{
  const rules = loadRules();
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  let captured = null;
  const server = createServer(rules, silent, {
    backgroundSync: false,
    loadFixtures: async () => fixtures,
    syncScores: async opts => {
      captured = opts;
      return {
        patches: new Map(),
        errors: [],
        stats: {},
        bySource: {},
        conflicts: [],
        incompleteScore: [],
        unmatched: []
      };
    }
  });
  const port = await new Promise((res, rej) => {
    server.listen(0, '127.0.0.1', () => res(server.address().port));
    server.on('error', rej);
  });
  const post = body =>
    fetch(`http://127.0.0.1:${port}/api/scores/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  try {
    const badCases = [
      { months: ['2026-1'] },
      { months: ['202613'] },
      { months: '202601' },
      { months: [] },
      { months: Array.from({ length: 37 }, () => '202601') },
      { backfillDays: -1 },
      { backfillDays: 1000 },
      { backfillDays: 1.5 },
      { backfillDays: 'abc' }
    ];
    for (const body of badCases) {
      const r = await post(body);
      ok(`非法参数 ${JSON.stringify(body).slice(0, 40)} → 400`, r.status === 400, String(r.status));
    }

    const postQuery = q =>
      fetch(`http://127.0.0.1:${port}/api/scores/sync?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
    const badQuery = await postQuery('months=bad');
    ok('非法 query months → 400', badQuery.status === 400, String(badQuery.status));

    const good = await post({ months: ['202601', '202601', '202602'], backfillDays: 14 });
    ok('合法 months/backfillDays 返回 200', good.status === 200, String(good.status));
    ok('★ months 去重后传给同步实现，backfillDays 为整数',
      captured?.months?.length === 2 && captured.months[0] === '202601' && captured.backfillDays === 14,
      JSON.stringify({ months: captured?.months, backfillDays: captured?.backfillDays }));

    const goodQuery = await postQuery('months=202603&backfill=7');
    ok('合法 query 参数返回 200', goodQuery.status === 200, String(goodQuery.status));
    ok('query 参数正确传入同步实现',
      captured?.months?.length === 1 && captured.months[0] === '202603' && captured.backfillDays === 7,
      JSON.stringify({ months: captured?.months, backfillDays: captured?.backfillDays }));
  } finally {
    await new Promise(r => server.close(r));
  }
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
