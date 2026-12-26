/**
 * 跨域分片 / 变体 / 密钥的代理链路回归测试
 *
 * 为什么需要这个文件：
 *   直播 CDN 常常把**主清单 / 变体清单 / 分片 / AES 密钥**放在不同域名上。
 *   此前只授权了线路 URL 里的那个主机，清单内部出现的主机没有任何授权路径 ——
 *   主清单取得到（200），变体清单与分片却 403，表现为「有线路但点下去黑屏」。
 *
 *   既有 tools/test-playback.mjs 全程只用单一主机，结构上不可能发现这个缺陷。
 *
 * 本文件锁住：
 *   ① 清单里出现的其它主机会被自动授权（变体 / 分片 / 密钥都能取到）；
 *   ② 自动授权只对**解析得到公网地址**的主机开放（SSRF 边界不被放宽）；
 *   ③ 自动发现的主机占独立配额，不挤占用户显式授权的名额。
 *
 * 运行：node tools/test-cross-host.mjs
 */

import http from 'node:http';
import { createServer } from '../server/index.js';
import { canAutoAuthorizeHost, createProxy } from '../server/proxy.js';
import { rewritePlaylist } from '../server/m3u8.js';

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

/* ================================================================== */
/* 上游源站：主清单在 A 域，变体 / 分片 / 密钥在 B 域                      */
/* ================================================================== */

const SEG = Buffer.alloc(4096, 9);
const KEY = Buffer.alloc(16, 3);

const MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
  'http://localhost:__PORT__/hls/1080/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
  'http://localhost:__PORT__/hls/360/index.m3u8',
  ''
].join('\n');

const MEDIA = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:4',
  '#EXT-X-KEY:METHOD=AES-128,URI="http://localhost:__PORT__/hls/1080/key/k1.key"',
  '#EXTINF:4.000,',
  'http://localhost:__PORT__/hls/1080/seg1.ts',
  '#EXT-X-ENDLIST',
  ''
].join('\n');

const origin = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/live/master.m3u8') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end(MASTER.replace(/__PORT__/g, String(origin.address().port)));
    return;
  }
  if (p === '/hls/1080/index.m3u8' || p === '/hls/360/index.m3u8') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end(MEDIA.replace(/__PORT__/g, String(origin.address().port)));
    return;
  }
  if (p.endsWith('.key')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': KEY.length });
    res.end(KEY);
    return;
  }
  if (p.endsWith('.ts')) {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': SEG.length });
    res.end(SEG);
    return;
  }
  res.writeHead(404);
  res.end('nope');
});

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const originPort = await listen(origin);

const testRules = {
  listen: { host: '127.0.0.1', port: 0 },
  proxy: {
    allowedHosts: [],
    allowedHostSuffixes: [],
    // 测试专用：上游跑在 127.0.0.1
    allowLoopbackHosts: true,
    forwardHeaders: ['Range', 'Accept'],
    upstreamHeaders: { Referer: '', 'User-Agent': 'nightowl-test' },
    timeoutMs: 5000,
    maxConcurrent: 8,
    maxPlaylistBytes: 1048576
  },
  scores: { enabled: false }
};

const srv = createServer(testRules, { warn() {}, error() {}, info() {} });
const proxyPort = await listen(srv);
const P = `http://127.0.0.1:${proxyPort}`;
const proxied = u => `${P}/api/proxy?url=${encodeURIComponent(u)}`;
const ORIGIN = `http://127.0.0.1:${originPort}`;

console.log('跨域分片 / 变体 / 密钥 代理链路测试');
console.log(`  上游 ${ORIGIN}（主清单在 127.0.0.1，其余在 localhost）`);
console.log(`  代理 ${P}`);
console.log('');

/* ================================================================== */
console.log('一、清单位置的主机被授权');

{
  const r = await fetch(`${P}/api/proxy/allow`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1' })
  });
  const j = await r.json();
  ok('授权主清单所在主机成功', j.ok === true, JSON.stringify(j));
}

/* ================================================================== */
console.log('');
console.log('二、清单内跨域主机的取回（修复前这一步是 403）');

let variantUrl = null;
{
  const r = await fetch(proxied(`${ORIGIN}/live/master.m3u8`));
  const body = await r.text();
  ok('主清单 → 200', r.status === 200, String(r.status));
  ok('主清单 URI 已重写为代理地址', body.includes('/api/proxy?url='));

  // 从重写后的清单里取出变体清单的代理地址
  const line = body.split('\n').find(l => l.includes('/api/proxy?url=') && l.includes('index.m3u8'));
  ok('主清单含变体清单条目', !!line);
  variantUrl = line ? line.trim() : null;
}

{
  const r = await fetch(P + variantUrl);
  const body = await r.text();
  ok('★ 跨域变体清单 → 200（不再 403）', r.status === 200, String(r.status));
  ok('★ 变体清单的分片 URI 已重写', body.includes('/api/proxy?url='));
}

{
  const r = await fetch(`${P}/api/proxy?url=${encodeURIComponent(`${ORIGIN}/hls/1080/seg1.ts`.replace('127.0.0.1', 'localhost'))}`);
  const buf = Buffer.from(await r.arrayBuffer());
  ok('★ 跨域分片 → 200 且字节无损', r.status === 200 && buf.equals(SEG), `${r.status} len=${buf.length}`);
}

{
  const r = await fetch(`${P}/api/proxy?url=${encodeURIComponent(`${ORIGIN}/hls/1080/key/k1.key`.replace('127.0.0.1', 'localhost'))}`);
  const buf = Buffer.from(await r.arrayBuffer());
  ok('★ 跨域 AES 密钥 → 200 且字节无损', r.status === 200 && buf.equals(KEY), `${r.status} len=${buf.length}`);
}

/* ================================================================== */
console.log('');
console.log('三、SSRF 边界：只对解析得到公网地址的主机自动授权');

const fakeLookup = addrs => async () => addrs.map(a => ({ address: a.address, family: 4 }));

ok(
  '解析到公网地址 → 允许自动授权',
  (await canAutoAuthorizeHost('cdn.example.com', {}, fakeLookup([{ address: '223.5.5.5' }]))) === true
);
ok(
  '★ 解析到私网地址 → 拒绝自动授权',
  (await canAutoAuthorizeHost('internal.corp', {}, fakeLookup([{ address: '10.0.0.5' }]))) === false
);
ok(
  '★ 解析到云 metadata → 拒绝自动授权',
  (await canAutoAuthorizeHost('meta.example', {}, fakeLookup([{ address: '169.254.169.254' }]))) === false
);
ok(
  '解析失败 → 拒绝自动授权',
  (await canAutoAuthorizeHost('dead.example', {}, async () => [])) === false
);
ok(
  'fake-ip 段 → 允许自动授权（与代理同一口径）',
  (await canAutoAuthorizeHost('cdn.example.com', {}, fakeLookup([{ address: '198.18.1.7' }]))) === true
);

/* ================================================================== */
console.log('');
console.log('四、配额：自动发现不挤占用户显式授权名额');

{
  const session = new Set();
  const p = createProxy(
    { ...testRules.proxy, sessionTtlMs: 60000 },
    { warn() {}, error() {}, info() {} },
    session,
    { lookup: fakeLookup([{ address: '223.5.5.5' }]) }
  );
  // 用户档填满
  for (let i = 0; i < 50; i++) p.allowHost(`u${i}.example.com`);
  ok('用户档 50 个名额已满', p.allowHost('overflow.example.com').ok === false);

  const discovered = p.allowHost('cdn.example.com', null, { origin: 'discovered' });
  ok('★ 自动发现仍可授权（独立配额）', discovered.ok === true, JSON.stringify(discovered));
}

/* ================================================================== */
console.log('');
console.log('五、重写器要交出清单里的全部绝对地址');

{
  const r = rewritePlaylist(MASTER.replace(/__PORT__/g, String(originPort)), `${ORIGIN}/live/master.m3u8`);
  ok('变体清单地址被收集', r.absoluteUrls.some(u => u.includes('/hls/1080/index.m3u8')));
  const media = rewritePlaylist(MEDIA.replace(/__PORT__/g, String(originPort)), `${ORIGIN}/hls/1080/index.m3u8`);
  ok('分片地址被收集', media.absoluteUrls.some(u => u.includes('seg1.ts')));
  ok('★ AES 密钥地址被收集', media.absoluteUrls.some(u => u.includes('k1.key')));
}

srv.close();
origin.close();

console.log('');
console.log('─'.repeat(52));
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('');
  console.log('失败明细：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
