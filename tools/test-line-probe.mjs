/**
 * 直播直链可用性探测（纯函数 + 注入 fetchFn）测试
 *
 * 运行：node tools/test-line-probe.mjs
 */

import { probeLine, probeLines, parseHlsMetadata, classifyQuality, resetProbeCache } from '../src/core/line-probe.js';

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
console.log('三、★ HLS 画质解析与 HEAD 码率估算');
{
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    '720p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=9500000,RESOLUTION=1920x1080',
    '1080p.m3u8'
  ].join('\n');
  const mMeta = parseHlsMetadata(master, 'https://cdn.example.com/live/index.m3u8');
  ok('Master Playlist 取最高分辨率 1920x1080', mMeta.width === 1920 && mMeta.height === 1080);
  ok('Master Playlist 取最高码率 9500 kbps', mMeta.bitrateKbps === 9500);
  const mClass = classifyQuality(mMeta);
  ok('1080p + 9.5Mbps 判定为蓝光', mClass.tier === 'bluray' && mClass.label === '蓝光');

  const q4k = classifyQuality({ width: 3840, height: 2160, bitrateKbps: 31000 });
  ok('2160p + 31Mbps 判定为 4K', q4k.tier === '4k' && q4k.label === '4K');

  const qSd = classifyQuality({ bitrateKbps: 1200 });
  ok('1.2Mbps 无分辨率判定为标清', qSd.tier === 'sd' && qSd.label === '标清');

  resetProbeCache();
  const singleFf = async (url, opts = {}) => {
    if (opts.method === 'HEAD' && url === 'https://a/seg1.ts') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(1500000) }),
        body: { cancel: async () => {} }
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '#EXTM3U\n#EXTINF:6.0,\nseg1.ts\n',
      body: { cancel: async () => {} }
    };
  };
  // 1,500,000 bytes * 8 / (6.0 * 1000) = 2000 kbps -> 高清
  const singleRes = await probeLine('https://a/single.m3u8', { fetchFn: singleFf });
  ok('★ 单码率通过 HEAD Content-Length 估算码率 (2000 kbps)', singleRes.ok === true && singleRes.bitrateKbps === 2000, JSON.stringify(singleRes));
  ok('2000 kbps 判定为高清', singleRes.qualityTier === 'hd' && singleRes.qualityLabel === '高清');
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
