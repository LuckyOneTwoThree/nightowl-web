/**
 * fake-ip 与多地址解析回归测试
 *
 * 为什么需要这个文件：
 *   开着 Clash / Clash Verge / Surge 的 **fake-ip** 模式时，本机 DNS 会把所有域名
 *   解析到 198.18.0.0/15（RFC 2544 基准测试段）。此前应用把整段判成「非公网」并
 *   **整域拒绝**，结果是：所有直播线路被判死链、本地代理对所有流返回 403，
 *   播放链路整体不可用（实测自动起播候选 0 条）。
 *
 * 本文件锁住三条行为：
 *   ① 198.18.0.0/15 可被识别并放行（可用配置关闭）；
 *   ② 解析结果里混入私网地址时**不再整域拒绝**，改为挑一条可用地址并钉死；
 *   ③ 全部地址都是私网时仍然拦截（SSRF 防护不削弱）。
 *
 * 运行：node tools/test-fake-ip.mjs
 */

import { assertPublicDestination } from '../server/proxy.js';
import { isBenchmarkIp, isPublicIp } from '../src/core/net-guard.js';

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

/** 构造一个假的 lookupFn，返回固定地址列表 */
function fakeLookup(addrs) {
  return async () => addrs.map(a => ({ address: a.address, family: a.family ?? 4 }));
}

console.log('fake-ip 与多地址解析回归测试');
console.log('');

/* ================================================================== */
console.log('一、198.18.0.0/15 的识别');

ok('isBenchmarkIp 认得 198.18.1.58', isBenchmarkIp('198.18.1.58') === true);
ok('isBenchmarkIp 认得 198.19.255.1', isBenchmarkIp('198.19.255.1') === true);
ok('isBenchmarkIp 不认得 198.20.0.1', isBenchmarkIp('198.20.0.1') === false);
ok('isBenchmarkIp 不认得 192.168.1.1', isBenchmarkIp('192.168.1.1') === false);
ok('isBenchmarkIp 不认得公网 223.5.5.5', isBenchmarkIp('223.5.5.5') === false);
ok('isBenchmarkIp 对非字符串返回 false', isBenchmarkIp(null) === false && isBenchmarkIp(123) === false);
ok(
  'isPublicIp 仍把基准测试段判为非公网（安全原语不放宽）',
  isPublicIp('198.18.1.58') === false
);

/* ================================================================== */
console.log('');
console.log('二、fake-ip 机器上的真实场景（DNS 全部返回 198.18.x.x）');

{
  const lookupFn = fakeLookup([{ address: '198.18.1.58' }]);
  let result = null;
  let err = null;
  try {
    result = await assertPublicDestination('gslbserv.itv.cmvideo.cn', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('★ 默认放行 fake-ip 段（不再整域拒绝）', !err && result?.address === '198.18.1.58', err?.message);
}

{
  const lookupFn = fakeLookup([{ address: '198.18.1.58' }]);
  let err = null;
  try {
    await assertPublicDestination('gslbserv.itv.cmvideo.cn', { proxy: { allowFakeIp: false } }, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('allowFakeIp=false 时恢复严格拦截', !!err && err.kind === 'blocked', err?.message);
}

/* ================================================================== */
console.log('');
console.log('三、多地址解析：混入私网不再整域拒绝（改为挑可用地址并钉死）');

{
  const lookupFn = fakeLookup([
    { address: '223.5.5.5' },
    { address: '10.0.0.5' }
  ]);
  let result = null;
  let err = null;
  try {
    result = await assertPublicDestination('cdn.example.com', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('★ 公网 + 私网混合 → 选公网地址而非拒绝', !err && result?.address === '223.5.5.5', err?.message);
}

{
  const lookupFn = fakeLookup([
    { address: '198.18.1.9' },
    { address: '223.5.5.5' }
  ]);
  let result = null;
  let err = null;
  try {
    result = await assertPublicDestination('cdn.example.com', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('★ fake-ip + 公网混合 → 优先公网地址', !err && result?.address === '223.5.5.5', err?.message);
}

/* ================================================================== */
console.log('');
console.log('四、SSRF 防护不得削弱');

{
  const lookupFn = fakeLookup([{ address: '10.0.0.5' }, { address: '192.168.1.9' }]);
  let err = null;
  try {
    await assertPublicDestination('internal.corp', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('全部为私网地址 → 仍然拦截', !!err && err.kind === 'blocked', err?.message);
}

{
  const lookupFn = fakeLookup([{ address: '169.254.169.254' }]);
  let err = null;
  try {
    await assertPublicDestination('metadata.google.internal', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('云 metadata 地址 → 仍然拦截', !!err && err.kind === 'blocked', err?.message);
}

{
  const lookupFn = fakeLookup([{ address: '127.0.0.1' }]);
  let err = null;
  try {
    await assertPublicDestination('localhost.example', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('回环地址 → 仍然拦截', !!err && err.kind === 'blocked', err?.message);
}

{
  const lookupFn = fakeLookup([{ address: '10.0.0.5' }]);
  let result = null;
  let err = null;
  try {
    result = await assertPublicDestination('internal.corp', { proxy: { allowLoopbackHosts: true } }, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('allowLoopbackHosts 开启时不拦截（调试开关仍生效）', !err && result === null, err?.message);
}

{
  const lookupFn = fakeLookup([]);
  let err = null;
  try {
    await assertPublicDestination('empty.example', {}, lookupFn);
  } catch (e) {
    err = e;
  }
  ok('空解析结果 → 明确报 network 错误', !!err && err.kind === 'network', err?.message);
}

/* ================================================================== */
console.log('');
console.log('─'.repeat(52));
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('');
  console.log('失败明细：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
