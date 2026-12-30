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
    'https://live.example.com/good.m3u8': { status: 200, body: '#EXTM3U\n#EXTINF:6,\nseg.ts\n' },
    'https://live.example.com/404.m3u8': { status: 404, body: 'not found' },
    'https://live.example.com/html.m3u8': { status: 200, body: '<html>error page</html>' },
    'https://live.example.com/slow.m3u8': 'TIMEOUT'
  });
  const good = await probeLine('https://live.example.com/good.m3u8', { fetchFn: ff });
  ok('★ HLS 索引 → 可用', good.ok === true, JSON.stringify(good));

  const notFound = await probeLine('https://live.example.com/404.m3u8', { fetchFn: ff });
  ok('★ HTTP 404 → 死链', notFound.ok === false && /404/.test(notFound.reason), JSON.stringify(notFound));

  const html = await probeLine('https://live.example.com/html.m3u8', { fetchFn: ff });
  ok('★ 200 但不是 HLS（错误页）→ 死链', html.ok === false && /HLS/.test(html.reason), JSON.stringify(html));

  const slow = await probeLine('https://live.example.com/slow.m3u8', { fetchFn: ff });
  ok('★ 超时 → 未知（不误判为死链）', slow.ok === null && slow.reason === 'timeout', JSON.stringify(slow));
  ok('★ 超时结果结构与正常返回一致（codec=null / qualityResolved=false）',
    slow.codec === null && slow.qualityResolved === false, JSON.stringify(slow));

  // status 区分「源站没有」与「本地拦截」——两者都播不了，但对用户的解释完全不同
  ok('可用线路 status=ok', good.status === 'ok', JSON.stringify(good.status));
  ok('★ HTTP 404 → status=dead（源站没有）', notFound.status === 'dead', JSON.stringify(notFound.status));
  ok('★ 非 HLS 错误页 → status=dead', html.status === 'dead', JSON.stringify(html.status));
  ok('★ 超时 → status=unknown', slow.status === 'unknown', JSON.stringify(slow.status));
}

console.log('');
console.log('一·四、★ 被本地策略拦截与源站失效必须区分');
{
  resetProbeCache();
  // resolveHost 抛错 = 主机校验不通过（域名不在白名单 / 解析到私网）
  const blocked = await probeLine('https://blocked.example.com/x.m3u8', {
    fetchFn: async () => {
      throw new Error('should not fetch');
    },
    resolveHost: async () => {
      throw new Error('域名解析到私网或回环地址，已拦截：blocked.example.com');
    }
  });
  ok('★ 主机校验不通过 → ok=false', blocked.ok === false, JSON.stringify(blocked));
  ok('★ 主机校验不通过 → status=blocked（不是 dead）', blocked.status === 'blocked', JSON.stringify(blocked.status));
  ok('★ 拦截原因保留下来供界面展示', /私网|拦截/.test(blocked.reason || ''), blocked.reason);
}

console.log('');
console.log('一·五、★ 非 HLS 响应只读前 256 字节并取消流');
{
  resetProbeCache();
  let bytesRead = 0;
  let cancelled = false;
  const bigHtml = '<html>' + 'x'.repeat(200000) + '</html>';
  const encoder = new TextEncoder();
  const bytes = encoder.encode(bigHtml);
  const streamingFetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (bytesRead >= bytes.length) return { done: true, value: undefined };
          const end = Math.min(bytesRead + 4096, bytes.length);
          const value = bytes.slice(bytesRead, end);
          bytesRead = end;
          return { done: false, value };
        },
        cancel: async () => {
          cancelled = true;
        }
      })
    }
  });
  const res = await probeLine('https://live.example.com/huge-html.m3u8', { fetchFn: streamingFetch });
  ok('★ 200 大错误页判定为非 HLS', res.ok === false && /HLS/.test(res.reason || ''), JSON.stringify(res));
  ok('★ 只读取前 256 字节即取消流', bytesRead <= 4096 && cancelled === true, `bytesRead=${bytesRead} cancelled=${cancelled}`);
}

console.log('');
console.log('二、并发探测与缓存');
{
  resetProbeCache();
  const ff = fakeFetch({
    'https://live.example.com/1.m3u8': { status: 200, body: '#EXTM3U\n' },
    'https://live.example.com/2.m3u8': { status: 403, body: 'forbidden' },
    'https://live.example.com/3.m3u8': { status: 200, body: '#EXTM3U\n' }
  });
  const urls = ['https://live.example.com/1.m3u8', 'https://live.example.com/2.m3u8', 'https://live.example.com/3.m3u8'];
  const r1 = await probeLines(urls, { fetchFn: ff });
  ok('★ 三条全部探测', r1.size === 3, `size=${r1.size}`);
  ok('可用/死链判定正确', r1.get('https://live.example.com/1.m3u8').ok === true && r1.get('https://live.example.com/2.m3u8').ok === false);

  // 再次调用：命中的是缓存，故意传一个会抛错的 fetchFn 验证没真发请求
  const r2 = await probeLines(urls, { fetchFn: async () => { throw new Error('should not fetch'); } });
  ok('★ 60s 内复用缓存，不重复探测', r2.size === 3 && r2.get('https://live.example.com/3.m3u8').ok === true);

  resetProbeCache();
  const dedup = await probeLines([...urls, 'https://live.example.com/1.m3u8'], { fetchFn: ff });
  ok('重复 URL 去重', dedup.size === 3, `size=${dedup.size}`);
}

console.log('');
console.log('二·五、缓存时钟与并发下限');
{
  resetProbeCache();
  const ff = fakeFetch({
    'https://live.example.com/cached.m3u8': { status: 200, body: '#EXTM3U\n' }
  });
  const fixedNow = 1_800_000_000_000;
  const first = await probeLines(['https://live.example.com/cached.m3u8'], { fetchFn: ff, now: fixedNow });
  ok('首次探测写入缓存', first.get('https://live.example.com/cached.m3u8').ok === true);
  // 传入 now 已过期（超过 TTL）→ 必须重新探测，证明缓存时间用的是传入 now 而非 Date.now()
  const expired = await probeLines(['https://live.example.com/cached.m3u8'], {
    fetchFn: async () => { throw new Error('should refetch after ttl'); },
    now: fixedNow + 61 * 1000
  });
  ok('★ 缓存 TTL 以传入 now 为准（过期后重新探测）', expired.get('https://live.example.com/cached.m3u8').ok === null);

  resetProbeCache();
  const ff2 = fakeFetch({
    'https://live.example.com/c0.m3u8': { status: 200, body: '#EXTM3U\n' },
    'https://live.example.com/c1.m3u8': { status: 200, body: '#EXTM3U\n' }
  });
  const zero = await probeLines(
    ['https://live.example.com/c0.m3u8', 'https://live.example.com/c1.m3u8'],
    { fetchFn: ff2, concurrency: 0, now: fixedNow }
  );
  ok('★ concurrency=0 仍处理全部待探测 URL', zero.size === 2 && zero.get('https://live.example.com/c0.m3u8').ok === true && zero.get('https://live.example.com/c1.m3u8').ok === true, `size=${zero.size}`);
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
  ok('★ 无分辨率时标明是估计值（resolved=false）', qSd.resolved === false);

  // ★ 分辨率优先：码率不得覆盖真实分辨率（这是此前 7/21 档位错误的根因）
  const hdLow = classifyQuality({ width: 1280, height: 720, bitrateKbps: 2153 });
  ok('★ 1280×720 @ 2.1Mbps → 高清（此前误标标清）',
    hdLow.tier === 'hd' && hdLow.label === '高清' && hdLow.resolved === true,
    JSON.stringify(hdLow));

  const fhdLow = classifyQuality({ width: 1920, height: 1080, bitrateKbps: 2709 });
  ok('★ 1920×1080 @ 2.7Mbps → 1080P（此前误标高清）',
    fhdLow.tier === '1080p' && fhdLow.label === '1080P' && fhdLow.resolved === true,
    JSON.stringify(fhdLow));

  const hdHigh = classifyQuality({ width: 1280, height: 720, bitrateKbps: 8606 });
  ok('★ 1280×720 @ 8.6Mbps 仍是高清（码率不得冒充 4K/蓝光）',
    hdHigh.tier === 'hd' && hdHigh.label === '高清', JSON.stringify(hdHigh));

  const uhd = classifyQuality({ width: 3840, height: 2160, bitrateKbps: 31000 });
  ok('★ 3840×2160 → 4K', uhd.tier === '4k' && uhd.label === '4K' && uhd.resolved === true,
    JSON.stringify(uhd));

  const sd = classifyQuality({ width: 640, height: 360, bitrateKbps: 9000 });
  ok('★ 640×360 @ 9Mbps 仍是标清（高码率低分辨率不算高清）',
    sd.tier === 'sd' && sd.label === '标清', JSON.stringify(sd));

  const none = classifyQuality({});
  ok('★ 分辨率与码率都未知 → tier 为 null（不瞎标）',
    none.tier === null && none.label === null && none.resolved === false, JSON.stringify(none));

  resetProbeCache();
  const singleFf = async (url, opts = {}) => {
    if (opts.method === 'HEAD' && url === 'https://live.example.com/seg1.ts') {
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
  const singleRes = await probeLine('https://live.example.com/single.m3u8', { fetchFn: singleFf });
  ok('★ 单码率通过 HEAD Content-Length 估算码率 (2000 kbps)', singleRes.ok === true && singleRes.bitrateKbps === 2000, JSON.stringify(singleRes));
  ok('2000 kbps 判定为高清', singleRes.qualityTier === 'hd' && singleRes.qualityLabel === '高清');
}

console.log('');
console.log('四、★ SSRF 防护：私网 / 回环 / 重定向 / 首分片 / DNS');
{
  resetProbeCache();
  let called = 0;
  const shouldNotFetch = async () => {
    called++;
    throw new Error('should not fetch');
  };

  for (const [label, url] of [
    ['IPv4 回环', 'http://127.0.0.1:8080/secret.m3u8'],
    ['IPv4 私网', 'http://192.168.1.10/live.m3u8'],
    ['云 metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['localhost', 'http://localhost/live.m3u8'],
    ['.local 内网名', 'http://router.local/live.m3u8'],
    ['.internal 内网名', 'http://api.internal/live.m3u8'],
    ['单标签主机名', 'http://router/live.m3u8']
  ]) {
    const r = await probeLine(url, { fetchFn: shouldNotFetch });
    ok(`★ 拒绝 ${label}（不发请求）`, r.ok === false && /内网|回环|拒绝/.test(r.reason || ''), JSON.stringify(r));
  }
  ok('被拒绝的目标一次 fetch 都没有发出', called === 0, `called=${called}`);

  const badProto = await probeLine('file:///etc/passwd', { fetchFn: shouldNotFetch });
  ok('拒绝非 http(s) 协议', badProto.ok === false && /协议/.test(badProto.reason || ''), JSON.stringify(badProto));

  const dnsBlocked = await probeLine('https://rebind.example.com/live.m3u8', {
    fetchFn: shouldNotFetch,
    resolveHost: async () => {
      throw new Error('域名解析到私网或回环地址，已拦截：rebind.example.com');
    }
  });
  ok('★ DNS 解析到私网时拒绝（resolveHost 抛错）',
    dnsBlocked.ok === false && /拦截/.test(dnsBlocked.reason || ''), JSON.stringify(dnsBlocked));

  // 重定向到内网：只请求第一跳，第二跳被拦下
  const redirectCalls = [];
  const redirectFf = async (url) => {
    redirectCalls.push(url);
    if (url === 'https://cdn.example.com/start.m3u8') {
      return {
        ok: false,
        status: 302,
        headers: new Headers({ location: 'http://127.0.0.1:9000/secret.m3u8' }),
        body: { cancel: async () => {} }
      };
    }
    throw new Error('should not follow redirect to private host');
  };
  const redirected = await probeLine('https://cdn.example.com/start.m3u8', { fetchFn: redirectFf });
  ok('★ 重定向到内网被拦截（不跟随）',
    redirected.ok === false && /内网|回环|拒绝/.test(redirected.reason || '') && redirectCalls.length === 1,
    JSON.stringify({ redirected, redirectCalls }));

  // 重定向到公网：逐跳复核后正常探测
  const publicRedirectCalls = [];
  const publicRedirectFf = async (url) => {
    publicRedirectCalls.push(url);
    if (url === 'https://cdn.example.com/start.m3u8') {
      return {
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://cdn2.example.com/live.m3u8' }),
        body: { cancel: async () => {} }
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8\n',
      body: { cancel: async () => {} }
    };
  };
  const publicRedirected = await probeLine('https://cdn.example.com/start.m3u8', { fetchFn: publicRedirectFf });
  ok('重定向到公网：逐跳复核后正常探测',
    publicRedirected.ok === true && publicRedirectCalls.length === 2, JSON.stringify(publicRedirected));

  // m3u8 首分片指向内网：不得发 HEAD
  const segCalls = [];
  const privateSegFf = async (url, opts = {}) => {
    segCalls.push({ url, method: opts.method || 'GET' });
    return {
      ok: true,
      status: 200,
      text: async () => '#EXTM3U\n#EXTINF:6.0,\nhttp://192.168.1.10/seg.ts\n',
      body: { cancel: async () => {} }
    };
  };
  const privateSeg = await probeLine('https://cdn.example.com/private-seg.m3u8', { fetchFn: privateSegFf });
  ok('★ 首分片指向内网时不发 HEAD（线路索引本身仍可用）',
    privateSeg.ok === true && privateSeg.bitrateKbps === null && segCalls.length === 1,
    JSON.stringify({ privateSeg, segCalls }));

  // probeLines 透传 resolveHost
  resetProbeCache();
  const linesDns = await probeLines(['https://rebind2.example.com/live.m3u8'], {
    fetchFn: shouldNotFetch,
    resolveHost: async () => {
      throw new Error('域名解析到私网或回环地址，已拦截');
    }
  });
  ok('probeLines 同样执行 DNS 公网校验',
    linesDns.get('https://rebind2.example.com/live.m3u8')?.ok === false,
    JSON.stringify([...linesDns]));
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  console.log('\n失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
