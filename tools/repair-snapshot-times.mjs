/**
 * 内置快照时间/比分一次性修正（依赖 ESPN 真实数据）
 *
 * 背景：
 *   内置快照里西甲/意甲/德甲/法甲的整轮场次共用同一个占位时间（04:00 或 02:00）
 *   且标 tbd=true，真实比赛散布在前后 3–4 天；英超整轮写死 23:00 且 tbd=false。
 *   靠运行时保鲜补不齐 —— 全新安装用户与长期未同步的用户看到的都是假赛程，
 *   比赛被归到错误的「今晚」，直播时段自然无比赛可看。
 *
 * 做法：
 *   从 ESPN 拉取真实赛程（all-soccer 按日 + UCL 单独端点），按
 *   (联赛, 主队, 客队) 精确匹配本地场次，**只覆盖 t / tbd / st / sc / r 五个字段**，
 *   匹配不到的一律不动。id 永不改动（用户补看清单、线路记忆、ICS 都以它为键）。
 *
 * 用法：
 *   node tools/repair-snapshot-times.mjs --input=/tmp/espn-events.json        # 预演（默认）
 *   node tools/repair-snapshot-times.mjs --input=/tmp/espn-events.json --apply # 写盘
 *
 * ⚠️ 数据只走脚本，不手工编辑 fixtures.json。写盘前跑 validateFixtures 校验。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { ts } from '../src/core/engine.js';
import { validateFixtures } from '../server/scores.js';
import { canAdvanceSnapshot, writeJsonAtomic } from '../server/snapshot-write.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = resolve(ROOT, 'src/data/fixtures.json');
const META = resolve(ROOT, 'src/data/fixtures-meta.json');

const inputArg = process.argv.find(a => a.startsWith('--input='));
const APPLY = process.argv.includes('--apply');
if (!inputArg) {
  console.error('用法：node tools/repair-snapshot-times.mjs --input=<espn-events.json> [--apply]');
  process.exit(1);
}

const events = JSON.parse(readFileSync(inputArg.slice(8), 'utf8'));
const fixtures = JSON.parse(readFileSync(FIXTURES, 'utf8'));
if (!Array.isArray(events) || events.length === 0) {
  console.error('✖ 事件数据为空，拒绝继续');
  process.exit(1);
}

// 按 (联赛|主-客) 建索引；同一对阵一季可能两次（主客互换算不同 key），不合并。
const byPair = new Map();
for (const e of events) {
  if (!e.league || !e.hid || !e.aid || !e.bj) continue;
  const k = `${e.league}|${e.hid}-${e.aid}`;
  if (!byPair.has(k)) byPair.set(k, []);
  byPair.get(k).push(e);
}

const stats = {
  matched: 0,
  timeFixed: 0,
  tbdCleared: 0,
  scoreFixed: 0,
  stateFixed: 0,
  roundFixed: 0,
  unmatched: 0
};
const samples = [];
const next = fixtures.map(m => {
  const list = byPair.get(`${m.l}|${m.h}-${m.a}`) || [];
  if (!list.length) {
    stats.unmatched++;
    return m;
  }
  // 取开球时刻最接近本地的一场（本地可能是占位日，差数天）
  const localTs = ts(m.t);
  let best = null;
  let bestDiff = Infinity;
  for (const e of list) {
    const d = Math.abs(ts(e.bj) - localTs);
    if (d < bestDiff) {
      bestDiff = d;
      best = e;
    }
  }
  if (!best || bestDiff > 4 * 86400000) {
    // ⚠️ 铁律：超过 4 天视为不同场次，绝不再"取最近"。
    // 同对阵一季两次（主客各一），占位日可能离本赛季那场很远，硬配会把它
    // 改成另一回合的时间（实测 PD-8-RAY-ATH 10-10 → 12-10，跨了两个回合）。
    // 与 server/scores.js 的 MATCH_WINDOW_DAYS 同口径。
    stats.unmatched++;
    return m;
  }
  stats.matched++;

  const out = { ...m };
  let changed = false;
  if (best.bj !== m.t) {
    out.t = best.bj;
    stats.timeFixed++;
    changed = true;
  }
  if (m.tbd && !out.tbd) {
    // 下面按事件状态决定是否解除；先置默认，状态段会复核
  }
  // ⚠️ 铁律：进行中(live)的比赛绝不写比分/状态 —— 0-0 只是当前快照，
  // 写进去会变成假终场。只写真实开球时间与 tbd；比分/状态交给正式保鲜。
  // STATUS_FULL/FINAL 才视为完赛（ESPN 的 STATUS_SCHEDULED/IN 都不算）。
  const done = /^STATUS_FULL|^STATUS_FINAL/i.test(best.status || '');
  const sc = done && best.hs != null && best.as != null ? `${best.hs}-${best.as}` : null;
  if (sc && sc !== m.sc) {
    out.sc = sc;
    stats.scoreFixed++;
    changed = true;
  }
  if (done && m.st !== 'done') {
    out.st = 'done';
    stats.stateFixed++;
    changed = true;
  }
  // 有真实开球时间就解除 tbd（时间已被 ESPN 确认）
  if (m.tbd && (out.t !== m.t || done)) {
    out.tbd = false;
    stats.tbdCleared++;
    changed = true;
  }
  if (samples.length < 12 && changed) {
    samples.push(`${m.id}: ${m.t}${m.tbd ? '(tbd)' : ''} → ${out.t}${out.tbd ? '(tbd)' : ''} ${sc ? `sc=${sc}` : ''}`);
  }
  return changed ? out : m;
});

const issues = validateFixtures(next);
console.log(`事件 ${events.length} 场 · 本地 ${fixtures.length} 场`);
console.log(`匹配 ${stats.matched} · 未匹配 ${stats.unmatched}`);
console.log(`时间修正 ${stats.timeFixed} · 解除 tbd ${stats.tbdCleared} · 比分修正 ${stats.scoreFixed} · 状态修正 ${stats.stateFixed}`);
console.log('样例：');
samples.forEach(s => console.log('  ' + s));
console.log(`写盘校验：${issues.length ? '✖ ' + issues.slice(0, 5).join(' | ') : '✅ 通过'}`);

if (issues.length) {
  console.error('校验未通过，已中止');
  process.exit(1);
}

if (!APPLY) {
  console.log('（预演结束，未写盘。加 --apply 落盘）');
  process.exit(0);
}

const changedMatches = next.reduce((n, m, i) => n + (m !== fixtures[i] ? 1 : 0), 0);
if (!canAdvanceSnapshot({ changed: changedMatches, attempted: true, errors: [], truncated: false })) {
  console.log('');
  console.log('ℹ️  本轮无改动：未写盘，fixtures-meta.json 的 rev 保持不变');
  process.exit(0);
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
console.log(`✅ 已写回：${stats.timeFixed} 场时间修正、${stats.tbdCleared} 场解除 tbd`);
console.log(`   快照修订时刻 rev=${meta.rev}（用户侧字段级裁决据此覆盖旧数据）`);
console.log('   ⚠️ 提醒：本脚本只更新桌面内置快照，不会自动修改 mobile/src/shared/data/fixtures.json。');
