/**
 * 起播失败归因测试（离线）
 *
 * 守住 P2：系统性故障（本机断网 / 代理挂了 / 全域名被拦截）不得污染线路记忆。
 * 线路记忆按「域名 + 类型」聚合，一次失败沉底 24 小时；
 * 若把全局故障也记成「这条线失败」，整份记忆会被一次机器断网污染。
 *
 * 运行：node tools/test-line-failure.mjs
 */

import { classifyFailureReason, isSystemicFailure, safeHost } from '../src/core/line-failure.js';
import { recordLineAttempt, orderLinesByMemory, lineMemoryFor } from '../src/core/line-memory.js';

let pass = 0;
let fail = 0;
const failures = [];
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ❌ ${name}${detail ? `\n       ${detail}` : ''}`);
  }
};

const NOW = Date.UTC(2026, 10, 1, 13, 0, 0);

console.log('起播失败归因测试');
console.log('');
console.log('一、失败归因');

{
  ok('★ safeHost 取完整主机名', safeHost('https://Pul-Tenm.GKYKP.com/x') === 'pul-tenm.gkykp.com', safeHost('https://Pul-Tenm.GKYKP.com/x'));
  ok('★ 非法 URL 返回空串', safeHost('not a url') === '');

  ok('★ 网络不可达 → 系统性', classifyFailureReason('播放失败：网络不可达') === 'system');
  ok('★ 本地代理不可用 → 系统性', classifyFailureReason('本地代理不可用（503）') === 'system');
  ok('★ 被拦截 → 系统性', classifyFailureReason('域名解析到私网或回环地址，已拦截') === 'system');
  ok('★ 白名单 → 系统性', classifyFailureReason('目标域名不在白名单：xxx.com') === 'system');
  ok('★ 编码不支持 → 系统性', classifyFailureReason('该线路使用 H.265（HEVC）编码，当前系统无法解码。') === 'system');
  ok('★ HTTP 404 → 线路自身', classifyFailureReason('HTTP 404') === 'line');
  ok('★ 非 HLS → 线路自身', classifyFailureReason('非 HLS 索引') === 'line');
  ok('★ 清单加载失败 → 线路自身', classifyFailureReason('播放清单加载失败：线路可能已失效，或被本地代理拦截。') === 'line');
  ok('★ 空原因按线路自身处理', classifyFailureReason('') === 'line');
}

console.log('');
console.log('二、系统性故障的判定');

{
  const now = NOW;
  ok('★ 同一域名多次失败不算系统性', !isSystemicFailure([{ host: 'a.com', at: now - 1000 }, { host: 'a.com', at: now }], { now }));
  ok('★ 不同域名同时失败算系统性', isSystemicFailure([{ host: 'a.com', at: now - 1000 }, { host: 'b.com', at: now }], { now }));
  ok('★ 超出时间窗的不算', !isSystemicFailure([{ host: 'a.com', at: now - 200_000 }, { host: 'b.com', at: now - 100_000 }], { now }));
  ok('★ 空记录不算', !isSystemicFailure([], { now }));
}

console.log('');
console.log('三、系统性故障不污染线路记忆');

{
  const line = { id: 'l', name: 'x', url: 'https://a.com/1.m3u8', kind: 'm3u8' };
  const mem = recordLineAttempt({}, line, { ok: true, now: NOW });
  ok('★ 先记一次成功', mem['a.com|m3u8'].successes === 1, JSON.stringify(mem));

  const afterSystem = recordLineAttempt(mem, line, { ok: false, reason: '网络不可达', now: NOW + 1000, systemic: true });
  ok('★ ★ 系统性失败不增加尝试次数', afterSystem['a.com|m3u8'].attempts === 1, JSON.stringify(afterSystem['a.com|m3u8']));
  ok('★ 系统性失败不写 lastFailAt', afterSystem['a.com|m3u8'].lastFailAt === 0);
  ok('★ 系统性失败不写失败原因', afterSystem['a.com|m3u8'].lastFailReason === '');

  const afterLine = recordLineAttempt(afterSystem, line, { ok: false, reason: 'HTTP 404', now: NOW + 2000 });
  ok('★ 线路自身失败照常记录', afterLine['a.com|m3u8'].attempts === 2 && afterLine['a.com|m3u8'].lastFailAt === NOW + 2000);
}

{
  // 端到端：系统故障后，线路不应被降权
  const lines = [
    { id: 'good', name: '好线', url: 'https://good.com/a.m3u8', kind: 'm3u8', probeQualityTier: '1080p' },
    { id: 'bad', name: '坏线', url: 'https://bad.com/a.m3u8', kind: 'm3u8', probeQualityTier: '1080p' }
  ];
  let mem = {};
  mem = recordLineAttempt(mem, lines[0], { ok: true, now: NOW });
  mem = recordLineAttempt(mem, lines[1], { ok: false, reason: '网络不可达', now: NOW, systemic: true });

  // 关键断言：坏线**没有**被标成「本次失败」
  // （systemic 失败根本不写条目，所以 lineMemoryFor 返回 null）
  const badMemory = lineMemoryFor(mem, lines[1], NOW);
  ok('★ ★ 系统性故障后该线路不被标成失败', badMemory === null || badMemory.failedRecently === false, JSON.stringify(badMemory));

  // 两条「记忆相同」的线路，系统故障后仍保持原相对顺序
  const same1 = { id: 's1', name: 's1', url: 'https://s1.com/a.m3u8', kind: 'm3u8' };
  const same2 = { id: 's2', name: 's2', url: 'https://s2.com/a.m3u8', kind: 'm3u8' };
  let mem2 = recordLineAttempt({}, same1, { ok: false, reason: '网络不可达', now: NOW, systemic: true });
  mem2 = recordLineAttempt(mem2, same2, { ok: false, reason: '网络不可达', now: NOW, systemic: true });
  const ordered2 = orderLinesByMemory([same1, same2], mem2, NOW);
  ok('★ ★ 系统性故障后两条线保持原相对顺序（未被降权）', ordered2[0] === same1 && ordered2[1] === same2, ordered2.map(l => l.name).join(' > '));
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
