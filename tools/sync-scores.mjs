/**
 * 保鲜同步 CLI
 *
 * 用法：
 *   node tools/sync-scores.mjs                          # 预演（不写盘）
 *   node tools/sync-scores.mjs --apply                  # 写回 src/data/fixtures.json
 *   node tools/sync-scores.mjs --months=202609,202610
 *   node tools/sync-scores.mjs --sources=openfootball   # 只用副源（验证降级路径）
 *
 * 纪律：
 *   · 数据更新走脚本，不手工编辑数据文件
 *   · 写盘前校验 `st` 取值域与 `done` 必须有比分（FR-D-01）
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { syncScores, applyPatches, validateFixtures } from '../server/scores.js';
import { SOURCES } from '../server/sources/index.js';
import { canAdvanceSnapshot, writeJsonAtomic } from '../server/snapshot-write.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const APPLY = process.argv.includes('--apply');
const monthsArg = process.argv.find(a => a.startsWith('--months='));
const sourcesArg = process.argv.find(a => a.startsWith('--sources='));
const backfillArg = process.argv.find(a => a.startsWith('--backfill='));
const months = monthsArg ? monthsArg.split('=')[1].split(',') : null;
const sources = sourcesArg ? sourcesArg.split('=')[1].split(',') : null;
const backfillDays = backfillArg ? Number(backfillArg.split('=')[1]) || 0 : 0;

const fixturesPath = resolve(ROOT, 'src/data/fixtures.json');
const rules = JSON.parse(readFileSync(resolve(ROOT, 'server/rules.json'), 'utf8'));
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));

console.log(`本地赛程 ${fixtures.length} 场 · ${APPLY ? '写盘模式' : '预演模式（不写盘）'}${backfillDays ? ` · 回填 ${backfillDays} 天` : ''}`);
console.log(`启用数据源：${(sources || Object.keys(SOURCES)).join(', ')}`);
console.log('开始拉取…');
console.log('');

const t0 = Date.now();
const result = await syncScores({ fixtures, rules, months, sources, backfillDays });
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`用时 ${secs}s`);
console.log('');
console.log('数据源健康度（本轮）：');
for (const [sid, s] of Object.entries(result.bySource)) {
  const rate = s.requests ? ((s.ok / s.requests) * 100).toFixed(0) : '—';
  const flag = s.failed === 0 ? '✅' : s.ok === 0 ? '❌' : '⚠️ ';
  console.log(`  ${flag} ${sid.padEnd(13)} 请求 ${String(s.ok).padStart(3)}/${String(s.requests).padStart(3)}（${rate}%）· 事件 ${s.events}`);
}

console.log('');
console.log('合并与折算：');
console.log(`  统一事件          ${result.merged.length}`);
console.log(`  完赛场次          ${result.stats.done}`);
console.log(`  完赛比分写入      ${result.stats.done - result.stats.scoreFromSecondary > 0 ? result.stats.done : result.stats.done}（其中来自副源 ${result.stats.scoreFromSecondary}）`);
console.log(`  开球时间回填      ${result.stats.timeUpdated}`);
if (result.timeRejected?.length) {
  console.log(`  ⚠️ 拒绝的时间改动  ${result.timeRejected.length}（已确认时间不容许 >6h 位移，除非真改期）`);
  result.timeRejected.slice(0, 6).forEach(x =>
    console.log(`      ${x.id}  ${x.from} → ${x.to}（${x.hours}h，源 ${x.source}）`)
  );
}
console.log(`  跨轮次改期        ${result.stats.rescheduled}`);
console.log(`  轮次修正          ${result.stats.roundFixed}（只改 r，id 不动）`);
console.log(`  解除 tbd          ${result.stats.tbdCleared}`);
console.log(`  标记改期(pp)      ${result.stats.pp}`);
console.log(`  跳过进行中(不落库) ${result.stats.skippedLive}`);
console.log(`  跳过比分不全的完赛事件 ${result.stats.skippedIncompleteScore}`);
console.log(`  本地无对应场次    ${result.stats.noCounterpart}`);
console.log(`  补丁总数          ${result.patches.size}`);
// 有积压时本轮会自动放宽回看窗口（backfill），所以请求数会比平时多 —— 这里说清原因，
// 否则看到「请求变多了」只会以为哪里跑漏了。
if (result.staleTbd) {
  console.log(`  ⚠️ 占位日已过仍 tbd ${result.staleTbd} 场 → 本轮自动放宽回看窗口（跑干净后自动归零）`);
}

// 这类事件此前会产出 { st:'done' } 的半套补丁 → 写盘校验失败 → 整批中止。
// 现在改为单条跳过并在此列出，批量中止不再发生。
if (result.incompleteScore && result.incompleteScore.length) {
  console.log('');
  console.log(`⚠️  ${result.incompleteScore.length} 条「声称完赛但比分不全」的事件已跳过（不再拖垮整批）：`);
  result.incompleteScore.slice(0, 8).forEach(x => {
    console.log(`  ${x.league}  ${x.h} vs ${x.a}  @${x.at}  ${x.got}  [${(x.sources || []).join('+')}]`);
  });
  if (result.incompleteScore.length > 8) {
    console.log(`  … 另有 ${result.incompleteScore.length - 8} 条`);
  }
}

if (result.conflicts.length) {
  console.log('');
  console.log(`⚠️  多源比分冲突 ${result.conflicts.length} 条（需人工确认，不静默取值）：`);
  result.conflicts.slice(0, 8).forEach(c => {
    console.log(`  ${c.key}  ${c.sources.map(s => `${s.source}=${s.score}`).join('  vs  ')}`);
  });
}

if (result.unmatched.length) {
  console.log('');
  console.log(`本地无对应场次 ${result.unmatched.length} 条（不参与保鲜）：`);
  const byReason = result.unmatched.reduce((o, u) => {
    o[u.reason] = (o[u.reason] || 0) + 1;
    return o;
  }, {});
  Object.entries(byReason).forEach(([r, n]) => console.log(`  ${r}：${n}`));
  console.log('  明细（前 10 条）：');
  result.unmatched.slice(0, 10).forEach(u =>
    console.log(`    ${u.league}  ${u.h} vs ${u.a}  @${u.at}  [${(u.sources || []).join('+')}]`)
  );
}

if (result.errors.length) {
  console.log('');
  console.log(`拉取失败 ${result.errors.length} 次：`);
  result.errors.slice(0, 6).forEach(e => console.log(`  · ${e.source} ${e.league} ${e.unit}: ${e.message.slice(0, 90)}`));
}

/* ---------------- 写盘 ---------------- */
if (APPLY) {
  const { fixtures: next, changed } = applyPatches(fixtures, result.patches);
  const partial = Boolean(months || sources);
  const complete = canAdvanceSnapshot({
    changed,
    attempted: result.attempted,
    errors: result.errors,
    truncated: result.truncated,
    partial
  });

  if (changed === 0) {
    console.log('');
    console.log('ℹ️  本轮无补丁：未写盘，fixtures-meta.json 的 rev 保持不变（避免覆盖用户已同步的差分）');
  } else if (!complete) {
    const reasons = [];
    if (partial) reasons.push(`局部同步（${months ? '--months' : ''}${months && sources ? ' + ' : ''}${sources ? '--sources' : ''}）`);
    if (result.attempted === false) reasons.push('本轮未发出任何上游请求');
    if (result.errors?.length) reasons.push(`上游请求失败 ${result.errors.length} 次`);
    if (result.truncated) reasons.push(`时间预算截断（剩余 ${result.remainingTargets || 0} 个请求）`);
    console.error('');
    console.error(`✖ 本轮不是完整成功（${reasons.join('；')}），已中止写盘，rev 保持不变`);
    console.error('   局部/失败同步若推进 rev，会把用户已同步的比分覆盖回旧内置快照。');
    process.exit(1);
  } else {
    const issues = validateFixtures(next);
    if (issues.length) {
      console.error('');
      console.error('✖ 校验未通过，已中止写盘：');
      issues.forEach(i => console.error(`    ${i}`));
      process.exit(1);
    }

    // 给内置快照盖赛季章：data-store 靠它判断「用户数据属于哪个赛季」，
    // 不同赛季绝不合并（id 不含赛季，混起来会把上季比分灌进新赛季）。
    const metaPath = resolve(ROOT, 'src/data/fixtures-meta.json');
    let schemaVersion = 1;
    try {
      schemaVersion = JSON.parse(readFileSync(metaPath, 'utf8')).schemaVersion ?? 1;
    } catch {
      /* 首次写：用默认值 */
    }
    try {
      writeJsonAtomic(fixturesPath, next);
      writeJsonAtomic(
        metaPath,
        {
          season: rules.scores?.season || 'unknown',
          schemaVersion,
          // 修订时刻：用户侧合并时用它和「该字段的写入时刻」比大小，
          // 谁新听谁的 —— 这是内置人工更正能压过用户副本的前提
          rev: new Date().toISOString()
        },
        { pretty: true, trailingNewline: true }
      );
    } catch (err) {
      console.error('');
      console.error(`✖ 写盘失败（已中止）：${err.message}`);
      process.exit(1);
    }

    const done = next.filter(m => m.st === 'done').length;
    const stillTbd = next.filter(m => m.tbd).length;
    console.log('');
    console.log(`✅ 已写回 ${changed} 场的补丁 → src/data/fixtures.json`);
    console.log(`   当前快照：done ${done} 场 · 仍 tbd ${stillTbd} 场 · 总计 ${next.length}`);
    console.log('   ⚠️ 提醒：本脚本只更新桌面内置快照，不会自动修改 mobile/src/shared/data/fixtures.json；');
    console.log('      如需同步手机共享层，请手动运行 `cd mobile && npm run sync:shared` 并确认差异。');
  }
} else {
  console.log('');
  console.log('（预演结束，未写盘。加 --apply 落盘）');
  if (result.patches.size) {
    console.log('');
    console.log('补丁示例（前 8 条）：');
    [...result.patches.entries()].slice(0, 8).forEach(([id, p]) => console.log(`  ${id}  ${JSON.stringify(p)}`));
  }
}
