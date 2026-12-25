/**
 * 内置快照全季时间/比分修复（逐月 ESPN 同步汇总）
 *
 * 为什么需要：
 *   内置快照 1897 场里 920 场 tbd 用整轮占位时间，英超整轮写死 23:00；
 *   副源 openfootball 对这 920 场恰好都不给 time，永远修不了；
 *   运行时保鲜按日查 ESPN + 90s 预算，全季 300+ 请求跑不完（实测只跑 88）。
 *   结果：全新安装 / 长期未同步用户看到的整张赛程表都是假的。
 *
 * 做法：
 *   逐月调用 syncScores(months=YYYYMM, sources=['espn']) —— 每月 20~30 个请求，
 *   不会触发 90s 预算截断；汇总所有月份的 patches，按字段合并后一次性写盘。
 *   复用 server/scores.js 的匹配逻辑（4 天窗口 + 主源优先），不另造判据。
 *
 * 用法：
 *   node tools/repair-snapshot-full.mjs           # 预演
 *   node tools/repair-snapshot-full.mjs --apply   # 写盘
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { syncScores, applyPatches, validateFixtures } from '../server/scores.js';
import { canAdvanceSnapshot, writeJsonAtomic } from '../server/snapshot-write.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = resolve(ROOT, 'src/data/fixtures.json');
const META = resolve(ROOT, 'src/data/fixtures-meta.json');
const APPLY = process.argv.includes('--apply');

const fixtures = JSON.parse(readFileSync(FIXTURES, 'utf8'));
const rules = JSON.parse(readFileSync(resolve(ROOT, 'server/rules.json'), 'utf8'));

// 赛季月份：2026-08 ~ 2026-12 + 2027-01 ~ 2027-05
const months = [];
for (let m = 8; m <= 12; m++) months.push(`2026${String(m).padStart(2, '0')}`);
for (let m = 1; m <= 5; m++) months.push(`2027${String(m).padStart(2, '0')}`);

const merged = new Map(); // id -> patch（按字段合并）
const totals = { requests: 0, failed: 0, events: 0, patches: 0, truncated: 0 };

for (const month of months) {
  const t0 = Date.now();
  let result;
  try {
    result = await syncScores({ fixtures, rules, months: month, sources: ['espn'] });
  } catch (err) {
    console.log(`  ${month} ✖ ${err.message}`);
    continue;
  }
  const req = Object.values(result.bySource || {}).reduce((s, v) => s + v.requests, 0);
  const fail = Object.values(result.bySource || {}).reduce((s, v) => s + v.failed, 0);
  totals.requests += req;
  totals.failed += fail;
  totals.events += result.merged.length;
  totals.patches += result.patches.size;
  if (result.truncated) totals.truncated++;
  for (const [id, patch] of result.patches) {
    merged.set(id, { ...(merged.get(id) || {}), ...patch });
  }
  console.log(
    `  ${month} 请求 ${req}(失败 ${fail}) 事件 ${result.merged.length} 补丁 ${result.patches.size} ` +
      `${result.truncated ? '⚠️截断' : ''} ${((Date.now() - t0) / 1000).toFixed(1)}s`
  );
}

const { fixtures: next, changed } = applyPatches(fixtures, merged);
const issues = validateFixtures(next);
const typeCounts = {};
for (const patch of merged.values()) {
  for (const k of Object.keys(patch)) typeCounts[k] = (typeCounts[k] || 0) + 1;
}

console.log('');
console.log(`合计：请求 ${totals.requests}（失败 ${totals.failed}）· 事件 ${totals.events} · 补丁 ${merged.size} · 改动 ${changed} 场 · 截断 ${totals.truncated} 批`);
console.log(`补丁字段：${JSON.stringify(typeCounts)}`);
console.log(`写盘校验：${issues.length ? '✖ ' + issues.slice(0, 5).join(' | ') : '✅ 通过'}`);
if (issues.length) {
  console.error('校验未通过，已中止');
  process.exit(1);
}

// 抽验：原 tbd 场次有多少被清掉
const beforeTbd = fixtures.filter(m => m.tbd).length;
const afterTbd = next.filter(m => m.tbd).length;
console.log(`tbd：${beforeTbd} → ${afterTbd}（清除 ${beforeTbd - afterTbd} 场）`);

if (!APPLY) {
  console.log('（预演结束，未写盘。加 --apply 落盘）');
  process.exit(0);
}

const complete = canAdvanceSnapshot({
  changed,
  attempted: totals.requests > 0,
  errors: totals.failed > 0 ? new Array(totals.failed).fill('failed') : [],
  truncated: totals.truncated > 0
});
if (!complete) {
  console.error('');
  console.error(
    `✖ 本轮不是完整成功（改动 ${changed} 场 · 失败 ${totals.failed} · 截断 ${totals.truncated} 批），已中止写盘，rev 保持不变`
  );
  process.exit(1);
}

const meta = JSON.parse(readFileSync(META, 'utf8'));
meta.rev = new Date().toISOString();
try {
  writeJsonAtomic(FIXTURES, next);
  writeJsonAtomic(META, meta, { pretty: true, trailingNewline: true });
} catch (err) {
  console.error(`✖ 写盘失败（已中止）：${err.message}`);
  process.exit(1);
}
console.log(`✅ 已写回 ${changed} 场补丁，rev=${meta.rev}`);
console.log('   ⚠️ 提醒：本脚本只更新桌面内置快照，不会自动修改 mobile/src/shared/data/fixtures.json。');
