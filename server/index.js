/**
 * 本地服务入口
 *
 * 职责：静态资源托管 + /api/proxy 流代理 + /api/scores 保鲜。
 *
 * 硬边界（PRD §1.3）：**仅监听 127.0.0.1**，绝不 0.0.0.0，不对外暴露。
 */

import http from 'node:http';
import zlib from 'node:zlib';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, extname, normalize, sep } from 'node:path';
import { createProxy, loadRules, ProxyError, allowedLocalOrigin } from './proxy.js';
import { CSP_POLICY } from '../electron/csp.cjs';
import { syncScores, applyPatches, validateFixtures } from './scores.js';
import { getLiveSourcesForMatch } from './scraper.js';
import { loadFixtures, saveFixtures, freshness } from './data-store.js';
import { resolveHighlights } from './highlights.js';
import { resolveLive } from './live.js';
import { recordChecks, checksFor } from './check-log.js';
import { diffFixtures } from './schedule-diff.js';
import {
  ts,
  MATCH_DURATION_MS,
  evaluate,
  rivalryOf,
  nightOf,
  mondayOfWall,
  owlDay,
  planWeek,
  PRODUCT_PLAN_OPTS
} from '../src/core/engine.js';
import { summarizeDrama } from '../src/core/drama.js';
import { evaluateRadarSuspense, RADAR_VERDICT } from '../src/core/radar.js';
import { buildPlanIcs } from '../src/core/ics.js';
import { sleepProfileFromSearchParams } from '../src/core/sleep.js';
import { buildSyncBundle } from '../src/core/sync-bundle.js';
import { createLanPairManager, PAIR_MAX_BODY_BYTES } from './lan-pair.js';
import { rivalries, storylines, REC_MAP } from '../src/data/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST = resolve(ROOT, 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.m3u8': 'application/vnd.apple.mpegurl'
};

/**
 * 「这场已经查过了」的判定：过了完赛时间且仍无比分的场次，本轮一定被查过
 * （同步按联赛+日期拉取，这些日期都进了查询目标）。
 * 记录它，是为了让单场详情能说出「最后一次检查在几点」。
 */
export function pendingMatchIds(list, now = Date.now()) {
  const ids = [];
  for (const m of list || []) {
    if (!m || m.st !== 'sched' || m.tbd) continue;
    const kick = ts(m.t);
    if (!Number.isFinite(kick)) continue;
    if (now > kick + MATCH_DURATION_MS) ids.push(m.id);
  }
  return ids;
}

/** 至少有一个上游请求成功才把待录场次记为「已检查」；零请求/全失败不动新鲜度。 */
function hadSuccessfulRequest(result) {
  return Object.values(result?.bySource || {}).some(info => (info.ok || 0) > 0);
}

/**
 * 本轮「确实查过」的待录场次 id —— 唯一判定入口。
 *
 * 三个条件同时成立才算「查过」：
 *   1. 本轮至少有一个上游请求成功（零请求 / 全失败 → 一条都不记）；
 *   2. 该场次所属联赛**没有**报错（`result.errors[].league`）；
 *   3. 作用域内：单场重查（`matchId`）只算那一场，绝不外溢到其它联赛的待录场次。
 *
 * 为什么抽成函数：这段判定此前在两条路径上各写一份，后台路径修好了、手动/前台路径没修，
 * 于是「立即同步」与 `triggerSync` 会把请求失败的联赛也标成已检查 —— 数据说明里的
 * 「最后一次检查在 HH:mm」在撒谎。宁可显示「没查过」，也不要谎报「查过且上游没有」，
 * 这是本产品数据诚实承诺的底线。现在两条路径共用这一个入口，不会再分叉。
 */
export function checkedPendingIds(fixtures, result, { matchId = null, now = Date.now() } = {}) {
  if (!hadSuccessfulRequest(result)) return [];
  // 达到时间预算截断时本轮并未覆盖全部待查日期；宁可暂不记「已检查」，也不谎报整轮查过。
  if (result?.truncated) return [];
  const failed = new Set((result?.errors || []).map(e => e?.league).filter(Boolean));
  const scoped = matchId ? (fixtures || []).filter(m => m.id === matchId) : fixtures || [];
  const checked = failed.size === 0 ? scoped : scoped.filter(m => !failed.has(m.l));
  return pendingMatchIds(checked, now);
}

/**
 * JSON 响应：默认紧凑序列化，超过阈值且客户端支持时 gzip。
 *
 * 为什么不能再 pretty-print：`/api/fixtures` 有 1897 场，缩进两格后是 367KB，
 * 而前端每次窗口聚焦都会 refreshData 一次 —— 切一次窗口就多传 367KB。
 * 紧凑序列化 220KB，gzip 后 29KB（实测）。小响应不压：几十字节的头部开销不值当。
 */
const GZIP_THRESHOLD = 1024;

function sendJSON(res, status, obj) {
  let body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  const acceptsGzip = String(res.req?.headers?.['accept-encoding'] || '').includes('gzip');
  if (acceptsGzip && body.length > GZIP_THRESHOLD) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    // 同一 URL 的响应会因 Accept-Encoding 而不同，缓存要带上这个维度
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

/** 目标路径是否位于 base 目录内（含 base 本身，拒绝同前缀兄弟目录） */
export function isPathInside(base, target) {
  const b = resolve(base);
  const t = resolve(target);
  return t === b || t.startsWith(b + sep);
}

/** 静态文件；找不到则回落到 index.html（前端单页） */
async function serveStatic(pathname, res) {
  if (!existsSync(DIST)) {
    sendJSON(res, 503, {
      error: 'dist 不存在',
      hint: '先执行 `npm run build`，或在开发模式下直接访问 Vite 的 5173 端口'
    });
    return;
  }

  // 防目录穿越：normalize 后必须仍在 DIST 内
  // decodeURIComponent 对 /%zz 这类非法百分号编码会抛 URIError（实测），
  // 落到通用 catch 会返回 500 —— 是客户端的坏请求，给 404 更准确
  let rel;
  try {
    rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  } catch {
    sendJSON(res, 404, { error: '非法路径编码', path: pathname });
    return;
  }
  let filePath = join(DIST, rel);
  if (!isPathInside(DIST, filePath)) {
    sendJSON(res, 403, { error: '非法路径' });
    return;
  }

  try {
    const st = await stat(filePath);
    if (st.isDirectory()) filePath = join(filePath, 'index.html');
  } catch {
    // ⚠️ 带扩展名的请求**不能**回落 index.html。
    //
    // 旧 chunk 被替换后（升级 / 强制刷新前），浏览器请求 /assets/index-OLD.js 会拿到一段 HTML：
    // <script type="module"> 解析 HTML 直接抛语法错误 → 白屏；而这个「HTML 当 JS」的错误响应
    // 还会被上面 /assets/ 的 immutable 规则缓存**一年**，用户只能清缓存自救。
    // 宁可 404，也不谎报 200。缓存头必须显式清掉（no-store），只换状态码不够 ——
    // 部分 WebView / 本地代理仍会缓存这个错误响应。
    const looksLikeFile =
      /^\/(assets|crests|fonts)\//.test(rel) || extname(rel) !== '';
    if (looksLikeFile) {
      const body = JSON.stringify({ error: 'not found', path: pathname });
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(body);
      return;
    }
    // 无扩展名 → 前端路由，正常回落单页入口
    filePath = join(DIST, 'index.html');
  }

  try {
    const buf = await readFile(filePath);
    const ext = extname(filePath).toLowerCase();
    // Vite 产物带内容哈希 → 可长期缓存；index.html 必须每次校验，
    // 否则界面更新后用户仍加载旧入口，指向已被替换的 assets。
    const isHashedAsset = /^\/assets\//.test(rel);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      // HTML 入口带 CSP：与 main.cjs 共用同一策略源，渲染门禁窗口也因此受约束
      ...(ext === '.html' ? { 'Content-Security-Policy': CSP_POLICY } : {})
    });
    res.end(buf);
  } catch {
    sendJSON(res, 404, { error: 'not found', path: pathname });
  }
}

/**
 * 读取并解析 JSON 请求体（限长，避免被大 body 打爆）
 *
 * ⚠️ 限长必须按**字节**而不是字符串长度：多字节字符（中文 3 字节、emoji 4 字节）
 *    在 JS 字符串里只占 1-2 个码元，按 .length 限长实际允许的体积是上限的 2-3 倍。
 */
export function readJsonBody(req, limit = 8192, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        req.pause?.();
      } catch {}
      finish(Object.assign(new Error('读取请求体超时'), { status: 408 }));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('data', c => {
      if (settled) return;
      total += Buffer.byteLength(c);
      if (total > limit) {
        try {
          req.pause?.();
        } catch {}
        finish(Object.assign(new Error('请求体超出限制'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks).toString('utf8');
        finish(null, buf ? JSON.parse(buf) : {});
      } catch (e) {
        finish(e);
      }
    });
    req.on('error', err => finish(err));
    req.on('aborted', () => finish(new Error('请求已中断')));
  });
}

/**
 * 请求体错误响应：先完整写回 JSON（413/408/400），响应结束后再销毁连接。
 * 此前先 req.destroy() 再返回错误，客户端常收到 ECONNRESET 而非可读的 JSON 错误。
 */
function sendBodyError(res, req, err, { prefix = '解析请求体失败', extra = {} } = {}) {
  const status = Number.isInteger(err?.status) ? err.status : 400;
  if (res.headersSent) return;
  if (status === 413 || status === 408) {
    res.setHeader('Connection', 'close');
    res.once('finish', () => {
      try {
        req.destroy();
      } catch {}
    });
  }
  sendJSON(res, status, { error: `${prefix}：${err?.message || err}`, ...extra });
}

/** 启动后延迟多久跑首轮后台保鲜（与 docs/DEVELOPMENT.md 的「启动 3 秒后」保持一致） */
export const STARTUP_SYNC_DELAY_MS = 3000;

export function createServer(rules = loadRules(), log = console, deps = {}) {
  // 依赖注入：让集成测试可以用假数据验证端点语义，而不是真的联网 + 写盘。
  // 生产调用（server/index.js 直接运行、electron/main.cjs）不传 deps，行为不变。
  const syncScoresImpl = deps.syncScores || syncScores;
  const loadFixturesImpl = deps.loadFixtures || loadFixtures;
  const saveFixturesImpl = deps.saveFixtures || saveFixtures;
  const resolveHighlightsImpl = deps.resolveHighlights || resolveHighlights;
  const resolveLiveImpl = deps.resolveLive || resolveLive;
  const backgroundSync = deps.backgroundSync !== false;

  const proxy = createProxy(rules, log);
  const lanPairMgr = createLanPairManager();
  let latestPairMerged = null;
  let latestPairMergedAt = 0;
  let cachedLocalBundle = buildSyncBundle({});
  let syncing = false;
  let lastSync = null;
  /**
   * 本轮同步检测到的赛程变动（PRD FR-05）
   *
   * 只在服务端算得出：只有这里同时握有「同步前」与「同步后」两份 fixtures。
   * 渲染层读取它并提示「计划有变」，关掉提示由渲染层自己记状态，服务端不做已读。
   */
  let syncRunSeq = 0;
  let lastChanges = null;
  let lastChangesRunId = 0;
  const recordChanges = (before, after, label, { mergePrev = false, runId = 0 } = {}) => {
    try {
      const items = diffFixtures(before, after);
      if (!items.length) return;
      let combined = items;
      if (mergePrev && runId && lastChangesRunId === runId && Array.isArray(lastChanges?.items)) {
        const byId = new Map();
        for (const item of lastChanges.items) {
          if (item?.id) byId.set(item.id, item);
        }
        for (const item of items) {
          if (item?.id) byId.set(item.id, item);
        }
        combined = [...byId.values()];
      }
      lastChangesRunId = runId;
      lastChanges = { at: Date.now(), label, items: combined.slice(0, 100), count: combined.length };
      log.log?.(`[changes] ${label}检测到 ${items.length} 场赛程变动`);
    } catch (err) {
      log.warn?.(`[changes] 差异计算失败（不影响同步）: ${err?.message || err}`);
    }
  };

  const recordPendingChecks = (ids, now = Date.now()) => {
    try {
      if (ids?.length) recordChecks(ids, now);
    } catch (err) {
      log.warn?.(`[checks] 记录失败（不影响同步）: ${err?.message || err}`);
    }
  };

  /**
   * 来源校验：浏览器跨域请求不认「只绑 127.0.0.1」这个限制，
   * 任意外部网页原本可以驱动本服务的写接口（授权主机 / 触发同步）。
   * 只放行本机回环来源（见 proxy.js 的 allowedLocalOrigin）。
   * 同源请求与非浏览器请求不带 Origin，直接放行。
   */
  const rejectForeignOrigin = (req, res, { blockCrossSiteFetch = false } = {}) => {
    if (req.headers.origin && !allowedLocalOrigin(req, rules)) {
      sendJSON(res, 403, { error: `来源不在允许列表：${req.headers.origin}（仅允许本机回环来源）` });
      return true;
    }
    if (blockCrossSiteFetch && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      sendJSON(res, 403, { error: '禁止跨站触发此接口（Sec-Fetch-Site: cross-site）' });
      return true;
    }
    return false;
  };

  /**
   * Host 校验（防 DNS rebinding）。
   *
   * 只做 Origin 校验是不够的：外部页面把 `evil.example` 解析到 127.0.0.1 后，
   * 浏览器认为这是**同源** GET，根本不发 Origin 头，于是能直接读
   * /api/fixtures、/api/live、/api/live-sources（后者还会触发外网抓取）。
   * 只放行真正指向本机、且端口是本服务实际监听端口的 Host。
   *
   * 端口取 server.address()，不能用 rules.listen.port —— Electron 会回退到 3101–3104。
   */
  const isAllowedHost = host => {
    if (!host) return true; // HTTP/1.0 或本机裸 socket 客户端可能不带 Host
    const port = server.address()?.port;
    if (!port) return true;
    const h = String(host).toLowerCase();
    // 允许省略端口的回环写法：HTTP/1.1 对默认端口可省，本机调试脚本常这么发。
    // 这不削弱防护 —— rebinding 场景下浏览器填的 Host 是攻击者域名，改不了。
    return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`
      || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
  };

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }
    try {
      // 放进 try：畸形 Host 头曾能让 new URL() 抛错并逃逸成 unhandled rejection，
      // 而本服务与 Electron 主进程同进程 —— 那一下会直接把整个应用带走。
      const url = new URL(req.url, 'http://127.0.0.1');
      const { pathname, searchParams } = url;

      /* ---------------- 健康检查 ---------------- */
      if (pathname === '/api/health') {
        // 报「真实绑定端口」而不是配置端口：Electron 在 3100 被占用时会回退到
        // 3101–3104（见 electron/main.cjs 的 PORT_CANDIDATES），此时若还报
        // rules.listen.port 就是错的。server.address() 在 listen 之后才拿得到。
        const bound = server.address();
        const listening = bound && typeof bound === 'object'
          ? `${bound.address}:${bound.port}`
          : `${rules.listen.host}:${rules.listen.port}`;
        sendJSON(res, 200, {
          ok: true,
          listening,
          proxy: {
            allowedHosts: rules.proxy?.allowedHosts?.length || 0,
            allowedHostSuffixes: rules.proxy?.allowedHostSuffixes?.length || 0,
            sessionAllowedHosts: proxy.sessionAllowed.size,
            session: proxy.sessionStats,
            activeRequests: proxy.gate.active,
            queuedRequests: proxy.gate.queued,
            maxConcurrent: rules.proxy?.maxConcurrent
          },
          scores: {
            enabled: rules.scores?.enabled !== false,
            syncing,
            lastSync
          },
          highlights: {
            enabled: rules.highlights?.enabled !== false
          },
          live: {
            enabled: rules.live?.enabled !== false
          }
        });
        return;
      }

      /* ---------------- 会话级域名授权 ---------------- */
      if (pathname === '/api/proxy/allow' && req.method === 'POST') {
        // 外部网页原本可以跨域调用本接口把任意主机写进会话白名单
        // （预检此前无脑放行，实测确认）。必须校验来源。
        if (rejectForeignOrigin(req, res)) return;
        try {
          const body = await readJsonBody(req);
          const list = Array.isArray(body.hosts) ? body.hosts : [body.host];
          const result = [];
          for (const h of list.filter(Boolean)) {
            const r = proxy.allowHost(h, body.headers || null);
            result.push({ host: h, ...r });
          }
          sendJSON(res, 200, {
            ok: result.every(r => r.ok),
            results: result,
            sessionCount: proxy.sessionAllowed.size,
            note: `自定义请求头仅存于本机会话内存，不写盘、重启失效；授权 ${Math.round(
              proxy.sessionStats.ttlMs / 3600000
            )} 小时后自动回收`
          });
        } catch (err) {
          sendBodyError(res, req, err);
        }
        return;
      }

      /* ---------------- 会话授权回收 ---------------- */
      if (pathname === '/api/proxy/revoke' && req.method === 'POST') {
        if (rejectForeignOrigin(req, res)) return;
        try {
          const body = await readJsonBody(req);
          if (body.all === true) {
            const r = proxy.revokeAll();
            sendJSON(res, 200, { ok: true, ...r, sessionCount: proxy.sessionAllowed.size });
          } else if (body.host) {
            const r = proxy.revokeHost(body.host);
            sendJSON(res, 200, { ok: true, ...r, sessionCount: proxy.sessionAllowed.size });
          } else {
            const pruned = proxy.pruneSessions();
            sendJSON(res, 200, { ok: true, pruned, sessionCount: proxy.sessionAllowed.size });
          }
        } catch (err) {
          sendBodyError(res, req, err);
        }
        return;
      }

      /* ---------------- 流代理 ---------------- */
      if (pathname === '/api/proxy') {
        if (req.method === 'OPTIONS') {
          // 只放行本机回环来源；外部来源或跨站预检直接拒绝，actual request 也就发不出来
          if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
          // 允许的头取自转发白名单 + POST body 需要的 content-type，不再无脑回 *
          const acah = [...(rules.proxy?.forwardHeaders || []), 'content-type']
            .map(h => h.toLowerCase())
            .join(', ');
          const preflightHeaders = {
            'Access-Control-Allow-Headers': acah,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            Vary: 'Origin'
          };
          const origin = allowedLocalOrigin(req, rules);
          if (origin) preflightHeaders['Access-Control-Allow-Origin'] = origin;
          res.writeHead(204, preflightHeaders);
          res.end();
          return;
        }
        // 实际 GET/POST 同样校验来源：外部网页虽然读不到响应体（ACAO 受限），
        // 但无 Origin 的 <img>/<video> 跨站 GET 仍会带 Sec-Fetch-Site: cross-site，
        // 不拦就能驱动代理流量、占用并发槽。同源 / 非浏览器请求不带该头，照旧放行。
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        await proxy.handle(searchParams, req, res);
        return;
      }

      /* ---------------- 保鲜 ---------------- */
      // 数据新鲜度：界面据此显示「数据更新于 X · 落后 N 场待录」，
      // 而不是让用户误以为应用坏了
      if (pathname === '/api/scores/status' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res)) return;
        try {
          const fixtures = await loadFixturesImpl();
          const fresh = freshness(fixtures);
          sendJSON(res, 200, {
            ok: true,
            syncing,
            freshness: fresh,
            lastSync,
            // 单场「最后检查时间」：只回待录场次的，数量通常个位数到几十条
            checks: checksFor(pendingMatchIds(fixtures)),
            // 本轮同步检测到的赛程变动（开球时间 ≥5 分钟变化 / 延期 / 恢复）
            changes: lastChanges,
            note: fresh.writable
              ? '可写数据目录已就绪，支持在应用内同步比分'
              : '当前没有可写的数据目录（纯预览模式），同步结果不会保存'
          });
        } catch (err) {
          sendJSON(res, 500, { error: String(err?.message || err) });
        }
        return;
      }

      // 当前生效的赛程数据（前端启动时拉取，用于把静态快照热更新为最新数据）
      if (pathname === '/api/fixtures' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res)) return;
        try {
          const fixtures = await loadFixturesImpl();
          sendJSON(res, 200, {
            ok: true,
            count: fixtures.length,
            freshness: freshness(fixtures),
            fixtures
          });
        } catch (err) {
          sendJSON(res, 500, { error: String(err?.message || err) });
        }
        return;
      }

      /* ---------------- 赛后集锦 ---------------- */
      if (pathname === '/api/highlights' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        const matchId = searchParams.get('matchId') || '';
        try {
          const fixtures = await loadFixturesImpl();
          const match = fixtures.find(m => m.id === matchId);
          if (!match) {
            sendJSON(res, 404, { ok: false, videos: [], error: '比赛不存在' });
            return;
          }
          if (match.st !== 'done') {
            sendJSON(res, 200, { ok: false, videos: [], reason: 'not-finished' });
            return;
          }
          const force = searchParams.get('refresh') === '1';
          const result = await resolveHighlightsImpl(match, { rules, log, force });
          sendJSON(res, 200, { matchId, ...result });
        } catch (err) {
          sendJSON(res, 500, { ok: false, videos: [], error: String(err?.message || err) });
        }
        return;
      }

      /* ---------------- 实时比分与关键事件 ---------------- */
      if (pathname === '/api/live' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        const matchId = searchParams.get('matchId') || '';
        try {
          const fixtures = await loadFixturesImpl();
          const match = fixtures.find(m => m.id === matchId);
          if (!match) {
            sendJSON(res, 404, { ok: false, error: '比赛不存在' });
            return;
          }
          const force = searchParams.get('refresh') === '1';
          const result = await resolveLiveImpl(match, { rules, log, force });
          sendJSON(res, 200, { matchId, ...result });
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String(err?.message || err) });
        }
        return;
      }

      /* ---------------- 赛后回顾（与实时同一份 ESPN 解析，只对已完赛开放） ---------------- */
      if (pathname === '/api/recap' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        const matchId = searchParams.get('matchId') || '';
        try {
          const fixtures = await loadFixturesImpl();
          const match = fixtures.find(m => m.id === matchId);
          if (!match) {
            sendJSON(res, 404, { ok: false, error: '比赛不存在' });
            return;
          }
          if (match.st !== 'done') {
            sendJSON(res, 200, { ok: false, reason: 'not-finished', events: [] });
            return;
          }
          const force = searchParams.get('refresh') === '1';
          const result = await resolveLiveImpl(match, { rules, log, force });
          sendJSON(res, 200, { matchId, ...result });
        } catch (err) {
          sendJSON(res, 500, { ok: false, events: [], error: String(err?.message || err) });
        }
        return;
      }

      /* ---------------- 无剧透剧情心电图（仅返回脱敏标签与中性脉冲分钟） ---------------- */
      if (pathname === '/api/drama' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        const matchId = searchParams.get('matchId') || '';
        try {
          const fixtures = await loadFixturesImpl();
          const match = fixtures.find(m => m.id === matchId);
          if (!match) {
            sendJSON(res, 404, { ok: false, error: '比赛不存在' });
            return;
          }
          let events = null;
          if (match.st === 'done') {
            const force = searchParams.get('refresh') === '1';
            try {
              const result = await resolveLiveImpl(match, { rules, log, force });
              if (Array.isArray(result?.events) && result.events.length > 0) {
                events = result.events;
              }
            } catch {
              // ESPN summary 拉取失败时，退回本地终场比分做粗粒度诚实降级
            }
          }
          const summary = summarizeDrama(match, events);
          sendJSON(res, 200, { ok: summary.available, matchId, ...summary });
        } catch (err) {
          sendJSON(res, 500, {
            ok: false,
            available: false,
            hasEvents: false,
            tags: [],
            pulseMinutes: [],
            error: String(err?.message || err)
          });
        }
        return;
      }

      /* ---------------- 无剧透悬念唤醒雷达（严禁下发比分与球队事件） ---------------- */
      if (pathname === '/api/radar' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        const matchId = searchParams.get('matchId') || '';
        const followedParam = searchParams.get('followedTeams') || '';
        const followedTeams = followedParam ? followedParam.split(',').map(s => s.trim()).filter(Boolean) : [];
        try {
          const fixtures = await loadFixturesImpl();
          const match = fixtures.find(m => m.id === matchId);
          if (!match) {
            sendJSON(res, 404, { ok: false, error: '比赛不存在' });
            return;
          }
          const force = searchParams.get('refresh') === '1';
          let snapshot = null;
          try {
            snapshot = await resolveLiveImpl(match, { rules, log, force });
          } catch {
            snapshot = null;
          }
          const ev = evaluate(match, REC_MAP, rivalries, storylines, followedTeams, []);
          const context = {
            isDerby: Boolean(rivalryOf(match, rivalries)),
            isFollowed: followedTeams.includes(match.h) || followedTeams.includes(match.a),
            star: ev?.star || 0
          };
          const radarSnapshot = snapshot
            ? { ...snapshot, minute: snapshot.minute ?? snapshot.minuteLabel }
            : snapshot;
          const dto = evaluateRadarSuspense(match, radarSnapshot, context);
          sendJSON(res, 200, {
            ok: dto.verdict !== RADAR_VERDICT.UNAVAILABLE,
            ...dto
          });
        } catch (err) {
          sendJSON(res, 500, {
            ok: false,
            matchId: matchId || null,
            verdict: RADAR_VERDICT.UNAVAILABLE,
            minuteLabel: null,
            error: String(err?.message || err)
          });
        }
        return;
      }

      if (pathname === '/api/scores/sync' && req.method === 'POST') {
        if (rejectForeignOrigin(req, res)) return;
        if (rules.scores?.enabled === false) {
          sendJSON(res, 503, { error: '保鲜模块已禁用（rules.scores.enabled=false）' });
          return;
        }
        if (syncing) {
          sendJSON(res, 409, { error: '已有同步任务进行中' });
          return;
        }
        syncing = true;
        const startedAt = Date.now();
        try {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            // 非法/超长请求体是客户端问题，不能静默降级成 dry-run 后回 200。
            sendBodyError(res, req, err);
            return;
          }
          // apply=true 时写回用户数据目录；否则只预览（保持旧行为）
          const apply = body?.apply === true || searchParams.get('apply') === '1';
          const allMonths = body?.allMonths === true || searchParams.get('all') === '1';
          const rawMonths =
            body?.months ?? (searchParams.get('months') ? searchParams.get('months').split(',') : null);
          let months = null;
          if (rawMonths === 'all' || (Array.isArray(rawMonths) && rawMonths.length === 1 && rawMonths[0] === 'all')) {
            months = 'all';
          } else if (rawMonths !== null && rawMonths !== undefined) {
            const validMonths =
              Array.isArray(rawMonths) &&
              rawMonths.length > 0 &&
              rawMonths.length <= 36 &&
              rawMonths.every(
                m =>
                  typeof m === 'string' &&
                  /^\d{6}$/.test(m) &&
                  Number(m.slice(4, 6)) >= 1 &&
                  Number(m.slice(4, 6)) <= 12
              );
            if (!validMonths) {
              sendJSON(res, 400, { error: 'months 参数无效：需为 YYYYMM 数组（最多 36 个）' });
              return;
            }
            months = [...new Set(rawMonths)];
          }
          const rawBackfill = body?.backfillDays ?? searchParams.get('backfill') ?? 0;
          const backfillNum =
            typeof rawBackfill === 'number'
              ? rawBackfill
              : typeof rawBackfill === 'string' && rawBackfill.trim() !== ''
                ? Number(rawBackfill)
                : Number.NaN;
          if (!Number.isInteger(backfillNum) || backfillNum < 0 || backfillNum > 365) {
            sendJSON(res, 400, { error: 'backfillDays 参数无效：需为 0–365 的整数' });
            return;
          }
          const backfillDays = backfillNum;
          const matchId =
            typeof body?.matchId === 'string' ? body.matchId : searchParams.get('matchId') || '';
          const fixtures = await loadFixturesImpl();
          if (matchId && !fixtures.some(m => m.id === matchId)) {
            sendJSON(res, 404, { error: '比赛不存在', matchId });
            return;
          }
          const result = await syncScoresImpl({
            fixtures,
            rules,
            months,
            allMonths,
            backfillDays,
            // 单场重查：只查该场所在联赛的那几天，不惊动整轮保鲜
            onlyMatchIds: matchId ? [matchId] : null,
            log
          });
          let written = null;
          let nextFixtures = null;
          if (apply && result.patches.size > 0) {
            const { fixtures: next, changed } = applyPatches(fixtures, result.patches);
            const issues = validateFixtures(next);
            if (issues.length) {
              // 与 CLI 一致：校验不通过就绝不写盘，宁可这次不同步
              written = { ok: false, reason: '校验未通过，已放弃写盘', issues: issues.slice(0, 5) };
            } else {
              const saved = saveFixturesImpl(next) || { ok: false, reason: '写盘结果缺失' };
              written = { ...saved, changed };
              if (saved.ok === true) {
                recordChanges(fixtures, next, '手动同步', { runId: ++syncRunSeq });
                // 单场重查只记这一场：别的待录场次这次根本没查，不能一起标成「已检查」。
                // 写盘成功才记录；写盘失败与 dry-run 都不写 score-checks.json。
                recordPendingChecks(checkedPendingIds(fixtures, result, { matchId }));
              }
              // 只有真正写盘成功才把新数据回传前端。
              // 否则前端会拿未落盘的比分替换内存数据 —— 界面显示已更新，重启后却回滚。
              if (saved.ok === true) nextFixtures = next;
            }
          } else if (apply) {
            written = { ok: true, changed: 0, note: '没有需要写入的补丁' };
            // 上游可达但本轮无补丁，也已经查过这一轮；与后台路径同口径记录检查时间。
            recordPendingChecks(checkedPendingIds(fixtures, result, { matchId }));
          }

          lastSync = {
            at: new Date().toISOString(),
            ms: Date.now() - startedAt,
            patches: result.patches.size,
            attempted: result.attempted !== false,
            truncated: !!result.truncated,
            remainingTargets: result.remainingTargets || 0,
            completedLeagues: result.completedLeagues || [],
            applied: !!apply && written?.ok === true,
            written,
            errors: result.errors.length,
            stats: result.stats,
            bySource: result.bySource
          };
          sendJSON(res, 200, {
            ok: true,
            dryRun: !apply,
            summary: lastSync,
            fixtures: nextFixtures,
            conflicts: result.conflicts.slice(0, 20),
            incompleteScore: (result.incompleteScore || []).slice(0, 20),
            unmatchedCount: result.unmatched.length,
            patches: [...result.patches.entries()].slice(0, 50).map(([id, p]) => ({ id, ...p }))
          });
        } catch (err) {
          sendJSON(res, 500, { error: String(err?.message || err) });
        } finally {
          syncing = false;
        }
        return;
      }

      /* ---------------- 观赛源注册表 ---------------- */
      if (pathname === '/api/watch-sources') {
        if (rejectForeignOrigin(req, res)) return;
        try {
          const reg = JSON.parse(await readFile(resolve(ROOT, 'server/watch-sources.json'), 'utf8'));
          sendJSON(res, 200, {
            official: reg.official || [],
            watch: reg.watch || []
          });
        } catch (err) {
          sendJSON(res, 500, { error: `注册表读取失败：${err.message}` });
        }
        return;
      }

      /* ---------------- 自动赛事直播源 ---------------- */
      if (pathname === '/api/live-sources') {
        // 该接口会联网抓取并自动授权代理域名，只允许显式 POST 写语义并校验来源，
        // 阻止外部网页通过 <img>/<link> 等无 Origin 跨站 GET 驱动本机抓流与白名单授权。
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJSON(res, 405, { ok: false, error: 'Method Not Allowed (use POST)', lines: [] });
          return;
        }
        let body = {};
        try {
          body = await readJsonBody(req, 8192);
        } catch (err) {
          sendBodyError(res, req, err, { prefix: '请求体无效', extra: { ok: false, lines: [] } });
          return;
        }
        const matchId = typeof body.matchId === 'string' ? body.matchId : '';
        const h = typeof body.h === 'string' ? body.h : '';
        const a = typeof body.a === 'string' ? body.a : '';
        const date = typeof body.date === 'string' ? body.date : '';
        const t = typeof body.t === 'string' ? body.t : '';

        try {
          const result = await getLiveSourcesForMatch({ matchId, h, a, date, t, rules });

          // 自动将抓取到的各线路域名授权给当前代理会话，无需用户手动登记
          for (const line of result.lines || []) {
            try {
              if (line.url && (line.url.startsWith('http://') || line.url.startsWith('https://'))) {
                const u = new URL(line.url);
                proxy.allowHost(u.hostname);
              }
            } catch {}
          }

          sendJSON(res, 200, result);
        } catch (err) {
          log.warn?.(`[scraper] 获取直播源失败: ${err.message}`);
          sendJSON(res, 500, { ok: false, error: err.message, lines: [] });
        }
        return;
      }

      /* ---------------- M5: 本周精选计划日历订阅 ---------------- */
      if (pathname === '/api/calendar/plan.ics' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        try {
          const nowTs = Date.now();
          const fixtures = await loadFixturesImpl();
          const idsParam = searchParams.get('ids') || '';
          const explicitIds = idsParam ? idsParam.split(',').map(s => s.trim()).filter(Boolean) : [];
          const teamsParam = searchParams.get('teams') || '';
          const leaguesParam = searchParams.get('leagues') || '';
          const followedTeams = teamsParam ? teamsParam.split(',').map(s => s.trim()).filter(Boolean) : [];
          const followedLeagues = leaguesParam ? leaguesParam.split(',').map(s => s.trim()).filter(Boolean) : [];
          // ⚠️ 必须先判空再 Number()：Number(null) === 0 会把未传 budget/remind 静默清零。
          const rawBudget = searchParams.get('budget');
          const budgetNum = rawBudget !== null && rawBudget !== '' ? Number(rawBudget) : NaN;
          const weeklyBudget = Number.isFinite(budgetNum) ? Math.max(0, Math.min(8, budgetNum)) : 4.0;
          const rawRemind = searchParams.get('remind');
          const remindNum = rawRemind !== null && rawRemind !== '' ? Number(rawRemind) : NaN;
          const reminderMinutes = Number.isFinite(remindNum) ? Math.max(0, Math.min(180, remindNum)) : 30;
          const sleepProfile = sleepProfileFromSearchParams(searchParams);

          let picks = [];
          if (explicitIds.length > 0) {
            const byId = new Map(fixtures.map(m => [m.id, m]));
            picks = explicitIds.map(id => byId.get(id)).filter(Boolean);
          } else {
            const weekStartStr = mondayOfWall(nightOf(nowTs));
            const dayDates = [];
            for (let i = 0; i < 7; i++) {
              const d = new Date(Date.parse(`${weekStartStr}T00:00:00Z`) + i * 86400000);
              dayDates.push(d.toISOString().slice(0, 10));
            }
            const weekPool = fixtures.filter(m => {
              if (!m || m.st !== 'sched' || m.tbd) return false;
              const kick = ts(m.t);
              if (!Number.isFinite(kick) || kick <= nowTs) return false;
              return dayDates.includes(owlDay(m.t));
            });
            const plan = planWeek(weekPool, REC_MAP, rivalries, storylines, followedTeams, weeklyBudget, followedLeagues, {
              ...PRODUCT_PLAN_OPTS,
              nowTs
            });
            picks = Array.isArray(plan?.best) ? plan.best.map(e => e.m) : [];
          }

          let icsText;
          try {
            icsText = buildPlanIcs(picks, sleepProfile, { now: nowTs, reminderMinutes });
          } catch (err) {
            // 空集必须明确报错，不能返回 200 空日历（PRD FR-09）
            if (/暂无可导出/.test(String(err?.message || ''))) {
              sendJSON(res, 422, { ok: false, error: '没有可导出的场次' });
              return;
            }
            throw err;
          }

          const headers = {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Cache-Control': 'no-store'
          };
          if (searchParams.get('download') === '1') {
            headers['Content-Disposition'] = 'attachment; filename="nightowl-week-plan.ics"';
          }
          const body = Buffer.from(icsText, 'utf8');
          headers['Content-Length'] = body.length;
          res.writeHead(200, headers);
          res.end(body);
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String(err?.message || err) });
        }
        return;
      }

      /* ---------------- M6: 局域网一扫同步 / 被窝接力（隔离微服务器管理） ---------------- */
      if (pathname === '/api/pair/status' && req.method === 'GET') {
        if (rejectForeignOrigin(req, res, { blockCrossSiteFetch: true })) return;
        // 轮询状态只回必要字段：pin/token 与内含 token 的 pairUri 已在 /api/pair/start 下发，
        // 不再随每次轮询重复暴露；merged 仅在手机端确实同步过时返回。
        const { pin: _pin, token: _token, pairUri: _pairUri, ...status } = lanPairMgr.getStatus();
        sendJSON(res, 200, {
          ok: true,
          ...status,
          latestMergedAt: latestPairMergedAt,
          merged: latestPairMergedAt ? latestPairMerged : null
        });
        return;
      }

      if (pathname === '/api/pair/start' && req.method === 'POST') {
        if (rejectForeignOrigin(req, res)) return;
        let body = {};
        try {
          body = await readJsonBody(req, PAIR_MAX_BODY_BYTES);
        } catch (err) {
          sendBodyError(res, req, err, { extra: { ok: false } });
          return;
        }
        try {
          cachedLocalBundle = buildSyncBundle(body.bundle || {});
          latestPairMerged = null;
          latestPairMergedAt = 0;
          const safeDisplayHost =
            typeof body.displayHost === 'string' && /^[a-zA-Z0-9.-]{1,64}$/.test(body.displayHost.trim())
              ? body.displayHost.trim()
              : null;
          const status = await lanPairMgr.startSession({
            mode: body.mode === 'handoff' ? 'handoff' : 'sync',
            displayHost: safeDisplayHost,
            ttlMs: body.ttlMs,
            getLocalBundle: () => cachedLocalBundle || {},
            onMergedBundle: merged => {
              cachedLocalBundle = merged;
              latestPairMerged = merged;
              latestPairMergedAt = Date.now();
            },
            handoff: body.handoff || null
          });
          sendJSON(res, 200, { ok: true, ...status });
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String(err?.message || err) });
        }
        return;
      }

      if (pathname === '/api/pair/stop' && req.method === 'POST') {
        if (rejectForeignOrigin(req, res)) return;
        await lanPairMgr.stopSession();
        cachedLocalBundle = null;
        latestPairMerged = null;
        latestPairMergedAt = 0;
        sendJSON(res, 200, { ok: true, active: false });
        return;
      }

      /* ---------------- 静态资源 ---------------- */
      // 未匹配的 /api/* 必须回 404：回落 index.html 会让客户端把坏路径当成功解析。
      if (pathname.startsWith('/api/')) {
        sendJSON(res, 404, { error: 'not found', path: pathname });
        return;
      }
      await serveStatic(pathname, res);
    } catch (err) {
      if (err instanceof ProxyError) {
        log.warn?.(`[proxy] ${err.kind}: ${err.message}`);
        sendJSON(res, err.status, { error: err.message, kind: err.kind });
        return;
      }
      log.error?.('[server] 未捕获错误:', err);
      if (!res.headersSent) sendJSON(res, 500, { error: String(err?.message || err) });
      else res.destroy();
    }
  });

  /** 合并后台多阶段同步的结果：任一阶段的错误/写盘失败都不能被后一阶段覆盖掉。 */
  const combineSyncStages = infos => {
    const list = infos.filter(Boolean);
    if (!list.length) return null;
    const bySource = {};
    const stats = {};
    for (const info of list) {
      for (const [key, value] of Object.entries(info.bySource || {})) {
        const current = bySource[key] || { events: 0, requests: 0, ok: 0, failed: 0 };
        bySource[key] = {
          events: current.events + (value.events || 0),
          requests: current.requests + (value.requests || 0),
          ok: current.ok + (value.ok || 0),
          failed: current.failed + (value.failed || 0)
        };
      }
      for (const [key, value] of Object.entries(info.stats || {})) {
        if (typeof value === 'number') stats[key] = (stats[key] || 0) + value;
      }
    }
    const errors = list.reduce((sum, info) => sum + (info.errors || 0), 0);
    const patches = list.reduce((sum, info) => sum + (info.patches || 0), 0);
    const changed = list.reduce((sum, info) => sum + (info.written?.changed || 0), 0);
    const failedWrites = list.filter(info => info.written?.ok === false);
    return {
      at: new Date().toISOString(),
      ms: list.reduce((sum, info) => sum + (info.ms || 0), 0),
      patches,
      attempted: list.some(info => info.attempted !== false),
      truncated: list.some(info => info.truncated === true),
      remainingTargets: list.reduce((sum, info) => sum + (info.remainingTargets || 0), 0),
      applied: list.some(info => info.applied),
      written: failedWrites.length
        ? { ok: false, changed, reason: failedWrites[0].written.reason || '写盘失败' }
        : { ok: true, changed },
      errors,
      error: list.map(info => info.error).filter(Boolean).join('；') || undefined,
      stats,
      bySource
    };
  };

  /** 执行一轮同步并落盘；返回下一阶段应使用的 fixtures 与本阶段结果。 */
  const runSyncStage = async (fixtures, sources, label, { mergeChanges = false, runId = 0 } = {}) => {
    const startedAt = Date.now();
    const result = await syncScoresImpl({ fixtures, rules, sources, log });
    let written = { ok: true, changed: 0, note: '没有需要写入的补丁' };
    let applied = false;
    let nextFixtures = fixtures;
    // 只记录「本次确实查到的联赛」的场次：某联赛请求失败时不该被标成已检查。
    recordPendingChecks(checkedPendingIds(fixtures, result));
    if (result.patches.size > 0) {
      const { fixtures: next, changed } = applyPatches(fixtures, result.patches);
      const issues = validateFixtures(next);
      if (issues.length) {
        written = { ok: false, reason: '校验未通过，已放弃写盘', issues: issues.slice(0, 5) };
      } else {
        const saved = saveFixturesImpl(next) || { ok: false, reason: '写盘结果缺失' };
        if (saved.ok === true) recordChanges(fixtures, next, label, { mergePrev: mergeChanges, runId });
        // ⚠️ 不能不看 saved.ok 就报「完成」：数据目录不可写时 saveFixtures 返回
        //    {ok:false, reason}，此时日志在撒谎、lastSync.applied 也错报为 true。
        written = { ...saved, changed };
        applied = saved.ok === true;
        if (applied) nextFixtures = next;
        log[applied ? 'log' : 'warn']?.(
          applied
            ? `[scores] ${label}完成：写入 ${changed} 场新完赛比分 (${Date.now() - startedAt}ms)`
            : `[scores] ${label}写盘失败：${saved?.reason || '未知原因'}（${changed} 场未落盘）`
        );
      }
    }
    // 即使没有补丁也要记录「这次检查发生过」；否则设置页会永远显示
    // 「本次启动后未运行」，用户无法区分健康自检与从未执行。
    return {
      fixtures: nextFixtures,
      info: {
        at: new Date().toISOString(),
        ms: Date.now() - startedAt,
        patches: result.patches.size,
        attempted: result.attempted !== false,
        truncated: !!result.truncated,
        remainingTargets: result.remainingTargets || 0,
        applied,
        written,
        errors: result.errors.length,
        stats: result.stats,
        bySource: result.bySource
      }
    };
  };

  // 自动化后台常态保鲜：先跑 ESPN 快通道让当前比分尽快可见，再用 openfootball 补全历史/时间。
  // openfootball 在部分网络会走 curl 兜底，单轮可达数十秒；不能让它拖住首屏比分。
  const runBackgroundSync = async () => {
    if (rules.scores?.enabled === false || syncing) return;
    syncing = true;
    let fixtures = null;
    let espnOk = true;
    const stages = [];
    const recordFailure = (label, message) => {
      log.warn?.(`[scores] ${label}异常: ${message}`);
      stages.push({
        at: new Date().toISOString(),
        ms: 0,
        patches: 0,
        attempted: true,
        applied: false,
        // 本阶段异常不等于写盘失败：写盘结果由已完成阶段的 info 保留。
        written: { ok: true, changed: 0, note: '本阶段异常，未写盘' },
        errors: 1,
        stats: {},
        bySource: {},
        error: `[${label}] ${message}`
      });
    };
    const runId = ++syncRunSeq;
    try {
      fixtures = await loadFixturesImpl();
      try {
        const stage = await runSyncStage(fixtures, ['espn'], '后台快检', { runId });
        fixtures = stage.fixtures;
        stages.push(stage.info);
      } catch (err) {
        espnOk = false;
        recordFailure('后台快检', err?.message || String(err));
      }
      try {
        const stage = await runSyncStage(
          fixtures,
          espnOk ? ['openfootball'] : undefined,
          espnOk ? '后台补全' : '后台完整保鲜',
          { mergeChanges: true, runId }
        );
        fixtures = stage.fixtures;
        stages.push(stage.info);
      } catch (err) {
        recordFailure('后台补全', err?.message || String(err));
      }
    } catch (err) {
      recordFailure('后台保鲜', err?.message || String(err));
    } finally {
      lastSync = combineSyncStages(stages);
      syncing = false;
    }
  };

  // 测试注入 backgroundSync:false 时不启动定时器，避免假数据被后台任务干扰。
  let startupTimer = null;
  let cronTimer = null;
  if (backgroundSync) {
    startupTimer = setTimeout(runBackgroundSync, STARTUP_SYNC_DELAY_MS);
    cronTimer = setInterval(runBackgroundSync, 30 * 60 * 1000);
  }

  server.on('close', () => {
    if (startupTimer) clearTimeout(startupTimer);
    if (cronTimer) clearInterval(cronTimer);
    void lanPairMgr.stopSession();
  });

  return server;
}

/* ---------------- 直接运行时启动 ---------------- */
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rules = loadRules();
  const { host, port } = rules.listen || { host: '127.0.0.1', port: 3100 };

  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.error(`✖ 拒绝启动：监听地址必须是 127.0.0.1，当前为 ${host}（PRD §1.3 硬边界）`);
    process.exit(1);
  }

  const server = createServer(rules);
  server.listen(port, host, () => {
    console.log(`夜猫看台 · 本地服务`);
    console.log(`  监听      http://${host}:${port}`);
    console.log(`  流代理    /api/proxy?url=<encoded>`);
    console.log(`  保鲜预览  POST /api/scores/sync`);
    if (!(rules.proxy?.allowedHosts?.length || rules.proxy?.allowedHostSuffixes?.length)) {
      console.log(`  ⚠️  代理白名单为空 → /api/proxy 一律拒绝（安全默认）。请先在 server/rules.json 填入直播域名。`);
    }
  });
}
