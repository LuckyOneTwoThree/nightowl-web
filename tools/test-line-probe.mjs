/**
 * 直播直链可用性探测（纯函数 + 注入 fetchFn）测试
 *
 * 运行：node tools/test-line-probe.mjs
 */

import { probeLine, probeLines, resetProbeCache } from '../src/core/line-probe.js';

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

const fakeFetch = responses => async (url) => {
  const r = responses[url];
  if (!r) throw new Error('unknown url');
  if (r === 'TIMEOUT') {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    text: async () => r.body,
    body: { cancel: async () => {} }
  };
};

console.log('直播直链可用性探测测试');
console.log('');

resetProbeCache();

console.log('一、单条探测判据');
{
  const ff = fakeFetch({
    'https://a/good.m3u8': { status: 200, body: '#EXTM3U\n#EXTINF:6,\nseg.ts\n' },
    'https://a/404.m3u8': { status: 404, body: 'not found' },
    'https://a/html.m3u8': { status: 200, body: '<html>error page</html>' },
    'https://a/slow.m3u8': 'TIMEOUT'
  });
  const good = await probeLine('https://a/good.m3u8', { fetchFn: ff });
  ok('★ HLS 索引 → 可用', good.ok === true, JSON.stringify(good));

  const notFound = await probeLine('https://a/404.m3u8', { fetchFn: ff });
  ok('★ HTTP 404 → 死链', notFound.ok === false && /404/.test(notFound.reason), JSON.stringify(notFound));

  const html = await probeLine('https://a/html.m3u8', { fetchFn: ff });
  ok('★ 200 但不是 HLS（错误页）→ 死链', html.ok === false && /HLS/.test(html.reason), JSON.stringify(html));

  const slow = await probeLine('https://a/slow.m3u8', { fetchFn: ff });
  ok('★ 超时 → 未知（不误判为死链）', slow.ok === null && slow.reason === 'timeout', JSON.stringify(slow));
}

console.log('');
console.log('二、并发探测与缓存');
{
  resetProbeCache();
  const ff = fakeFetch({
    'https://a/1.m3u8': { status: 200, body: '#EXTM3U\n' },
    'https://a/2.m3u8': { status: 403, body: 'forbidden' },
    'https://a/3.m3u8': { status: 200, body: '#EXTM3U\n' }
  });
  const urls = ['https://a/1.m3u8', 'https://a/2.m3u8', 'https://a/3.m3u8'];
  const r1 = await probeLines(urls, { fetchFn: ff });
  ok('★ 三条全部探测', r1.size === 3, `size=${r1.size}`);
  ok('可用/死链判定正确', r1.get('https://a/1.m3u8').ok === true && r1.get('https://a/2.m3u8').ok === false);

  // 再次调用：命中的是缓存，故意传一个会抛错的 fetchFn 验证没真发请求
  const r2 = await probeLines(urls, { fetchFn: async () => { throw new Error('should not fetch'); } });
  ok('★ 60s 内复用缓存，不重复探测', r2.size === 3 && r2.get('https://a/3.m3u8').ok === true);

  resetProbeCache();
  const dedup = await probeLines([...urls, 'https://a/1.m3u8'], { fetchFn: ff });
  ok('重复 URL 去重', dedup.size === 3, `size=${dedup.size}`);
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
