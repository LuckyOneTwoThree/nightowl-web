/**
 * 直播流代理
 *
 * 职责：剥掉防盗链、重写 M3U8 里全部 URI、分片流式转发。
 *
 * 硬约束（《开工前技术检查清单》Step 2 / PRD §8）：
 *   1. 流转发必须用 `Readable.fromWeb(upstream.body).pipe(res)`
 *      —— Node 原生 fetch 返回的是 WHATWG ReadableStream，**没有 .pipe()**
 *         （实测 Node v22 / v26 均抛 `TypeError: b.pipe is not a function`）
 *   2. 仅监听 127.0.0.1（由 index.js 保证）
 *   3. 目标域名白名单：不在名单里一律拒绝，不做开放代理
 *   4. 请求头白名单：只放行 Range / Accept 等必要字段，不透传任意头
 *   5. 透传 Content-Type；**支持 Range 请求**（拖动与分片必需）
 *   6. 查询串完整透传（签名 URL 会过期，丢参数就 403）
 *   7. 缓存分级：m3u8 索引不缓存；分片长缓存
 *   8. 并发上限 + 单请求超时
 *   9. 失败语义：区分「上游无源」与「网络失败」，后者不缓存、不闩锁
 *  10. 流式转发，不做内存驻留（单场 1080p 数据量在 GB 级）
 */

import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { rewritePlaylist, isPlaylistResponse, cacheControlFor } from './m3u8.js';
import { isBenchmarkIp, isPrivateHost, isValidHost, isPublicIp } from '../src/core/net-guard.js';

export { isPrivateHost, isValidHost, isPublicIp, isBenchmarkIp };

const __dirname = dirname(fileURLToPath(import.meta.url));

export function loadRules() {
  return JSON.parse(readFileSync(resolve(__dirname, 'rules.json'), 'utf8'));
}

/** 失败语义：区分「上游确实没有」与「我们这边没连上」 */
export class ProxyError extends Error {
  constructor(kind, message, status = 502) {
    super(message);
    this.kind = kind; // 'blocked' | 'bad-request' | 'upstream-absent' | 'network'
    this.status = status;
  }
}

/** 域名是否在白名单内 */
export function isHostAllowed(hostname, rules, sessionAllowed = null) {
  const host = typeof hostname === 'string' ? hostname.trim().toLowerCase() : '';
  if (!host) return false;
  const p = rules.proxy || {};
  const exact = p.allowedHosts || [];
  const suffixes = p.allowedHostSuffixes || [];
  return (
    exact.some(h => typeof h === 'string' && h.trim().toLowerCase() === host) ||
    suffixes.some(s => {
      const clean = String(s || '').trim().toLowerCase().replace(/^\./, '');
      return clean ? host === clean || host.endsWith(`.${clean}`) : false;
    }) ||
    (sessionAllowed ? sessionAllowed.has(host) : false)
  );
}

/**
 * 内网 / 回环 / IP 字面量判定已抽到 src/core/net-guard.js（line-probe 与代理共用）。
 * 这里保留 re-export，既有调用方与测试无需改动。
 */

/**
 * 发起上游建连前校验域名解析出的 IP，拒绝私网 / 回环地址（DNS Rebinding 防护）。
 * allowedHosts 只是授权白名单，不豁免安全校验——精确命中的直播域名同样走解析校验 + 钉扎，
 * 否则域名过期被抢注或 DNS 投毒后指向内网时代理会照连。
 * 仅 allowLoopbackHosts（测试/本地调试显式开启）整体豁免。
 * 返回首个通过校验的 { address, family } 供底层 socket 钉死目标 IP（消除 TOCTOU）。
 */
export async function assertPublicDestination(hostname, rules = {}, lookupFn = dnsLookup) {
  const host = typeof hostname === 'string' ? hostname.trim().toLowerCase().replace(/\.+$/, '') : '';
  if (!host) throw new ProxyError('bad-request', '缺少目标主机名', 400);
  if (rules?.proxy?.allowLoopbackHosts) return null;
  if (isIP(host)) {
    if (!isPublicIp(host)) throw new ProxyError('blocked', `拒绝访问私网或回环地址：${host}`, 403);
    return { address: host, family: isIP(host) };
  }
  if (isPrivateHost(host)) {
    throw new ProxyError('blocked', `拒绝访问内网主机：${host}`, 403);
  }
  let addrs;
  const dnsTimeoutMs =
    Number.isFinite(rules?.proxy?.dnsTimeoutMs) && rules.proxy.dnsTimeoutMs > 0
      ? rules.proxy.dnsTimeoutMs
      : 5000;
  let dnsTimer = null;
  try {
    addrs = await Promise.race([
      lookupFn(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        dnsTimer = setTimeout(() => {
          reject(new ProxyError('network', `域名解析超时（${dnsTimeoutMs}ms）：${host}`, 504));
        }, dnsTimeoutMs);
        if (typeof dnsTimer.unref === 'function') dnsTimer.unref();
      })
    ]);
  } catch (err) {
    if (err instanceof ProxyError) throw err;
    throw new ProxyError('network', `域名解析失败：${host}（${err?.code || err?.message || err}）`, 504);
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw new ProxyError('network', `域名未返回有效解析记录：${host}`, 504);
  }
  /**
   * 地址选择：不再「有一条非公网就整域拒绝」
   *
   * 此前用 `addrs.some(... !isPublicIp)` 判定 —— 只要解析结果里混入任意一条
   * 私网/保留地址就拒绝整个域名。这在两种真实场景下都会误杀：
   *   ① CDN 域名同时返回公网 A 记录与私网 A 记录（多运营商 DNS 常见）；
   *   ② fake-ip 代理把所有域名解析到 198.18.0.0/15（见 net-guard isBenchmarkIp）。
   *
   * 现在改为「挑一条可用地址并钉死」：优先公网地址，其次（在允许时）基准测试段。
   * 由于底层 socket 会把连接钉到选中的 IP，DNS Rebinding 防护并未削弱 ——
   * 攻击者无法把连接「改道」到解析结果里的私网地址。
   */
  const allowFakeIp = rules?.proxy?.allowFakeIp !== false;
  const usable = addrs.filter(
    entry =>
      entry?.address &&
      (isPublicIp(entry.address) || (allowFakeIp && isBenchmarkIp(entry.address)))
  );
  if (!usable.length) {
    throw new ProxyError('blocked', `域名解析到私网或回环地址，已拦截：${host}`, 403);
  }
  const chosen = usable.find(entry => isPublicIp(entry.address)) || usable[0];
  return {
    address: chosen.address,
    family: chosen.family === 6 || isIP(chosen.address) === 6 ? 6 : 4
  };
}

/**
 * CORS 来源策略：只放行本机回环来源（深度复审 P0-2）
 *
 * 为什么需要：服务只绑 127.0.0.1，但**浏览器的跨域请求不认这个限制**。
 * 此前 OPTIONS 预检无脑回 ACAO:* + ACAH:*、/api/proxy/allow 不校验来源、
 * 代理响应也带 ACAO:* —— 任意外部网页都能（a）授权任意主机、（b）借代理
 * 读回内网内容（本机实测确认）。这直接击穿了「不做开放代理」的核心设计。
 *
 * 为什么回环来源足够：应用自身的请求永远是同源 —— Electron 窗口加载
 * 127.0.0.1:3100 本身；dev 模式走 Vite 的 /api 服务端代理（changeOrigin:false
 * 会把浏览器来源 127.0.0.1:5173 原样转发，仍属回环）。回环策略还天然覆盖
 * 端口回退（3100-3104）与 dev/preview 端口，无需逐个枚举。
 * 攻击者要拿到回环来源，须先在本机起服务并让用户加载 —— 那已是本地代码执行，
 * 门槛远高于「访问任意外部网页」。
 *
 * 返回值：允许时返回该来源串（用于回填 ACAO）；拒绝或无来源时返回 null。
 * 无 Origin 头（同源 GET / 非浏览器请求）不需要 CORS 头，也返回 null。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function allowedLocalOrigin(req, rules) {
  const origin = req?.headers?.origin;
  if (!origin) return null;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if ((u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOSTS.has(u.hostname)) {
    return origin;
  }
  // rules 里可额外放行（如内网开发机），默认为空
  const extra = rules?.proxy?.allowedOrigins || [];
  return extra.includes(origin) ? origin : null;
}

/** 只挑白名单里的请求头回传上游 */
function pickHeaders(incoming, rules) {
  const allow = new Set((rules.proxy?.forwardHeaders || []).map(h => h.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (allow.has(k.toLowerCase()) && v != null) out[k] = String(v);
  }
  return out;
}

/**
 * 并发闸门
 *
 * 两个方向都必须有超时，否则是两条独立的死路：
 *   · 持有 slot 的请求不释放 → 由 handle 里的 idle 计时器兜住
 *   · 排队的请求永远等不到 slot → 由这里的 queueTimeoutMs 兜住
 * 缺任何一条，上游僵住都能把播放链路拖死。
 */
function createSemaphore(max, queueTimeoutMs = 0) {
  let active = 0;
  const queue = [];

  return {
    async acquire() {
      if (active < max) {
        active++;
        return;
      }
      await new Promise((resolve, reject) => {
        const entry = { resolve, timer: null };
        if (queueTimeoutMs > 0) {
          entry.timer = setTimeout(() => {
            const i = queue.indexOf(entry);
            if (i >= 0) queue.splice(i, 1);
            reject(
              new ProxyError(
                'network',
                `等待并发槽位超时（${queueTimeoutMs}ms）—— 并发 ${active}/${max}，排队 ${queue.length}`,
                503
              )
            );
          }, queueTimeoutMs);
        }
        queue.push(entry);
      });
      // 槽位由 release() 直接移交给队首，active 已包含该槽位，这里不能再自增
    },
    release() {
      const next = queue.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        next.resolve();
        return;
      }
      if (active > 0) active--;
    },
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    }
  };
}

/**
 * 构造「主机可达性判定器」
 *
 * 为什么抽出来：线路探测（scraper → line-probe）与实际转发（proxy）必须用**同一套**
 * 公网校验口径。此前探测侧硬编码 `assertPublicDestination(host, {})` —— 空规则，
 * 于是 `allowFakeIp`、`allowLoopbackHosts` 等配置对探测完全无效，两边判定可以
 * 悄悄分叉（探测说可用、代理却 403）。
 *
 * 返回的函数满足 line-probe 需要的 `resolveHost(host)` 签名。
 */
export function makeHostResolver(rules = {}, lookupFn = dnsLookup) {
  return host => assertPublicDestination(host, rules, lookupFn);
}

/**
 * 某主机是否可以被「自动发现」授权
 *
 * 自动授权只对**解析得到公网地址**的主机开放：解析到私网 / 回环 / 失败一律拒绝，
 * SSRF（内网服务、云 metadata）路径依然被堵死。单独导出是为了能离线断言这条边界。
 */
export async function canAutoAuthorizeHost(host, rules = {}, lookupFn = dnsLookup) {
  try {
    await assertPublicDestination(host, rules, lookupFn);
    return true;
  } catch {
    return false;
  }
}

/**
 * 创建代理实例
 *
 * @param {object} rules 外置规则
 * @param {object} log
 * @param {Set<string>} sessionAllowed 会话级白名单
 *
 * 会话级授权的设计意图：
 *   代理的硬要求是"不做开放代理"。但用户**手动提供一条直链**时，其域名不可能预先写进
 *   rules.json。因此提供「用户本机会话内显式授权」：前端在播放前 POST /api/proxy/allow
 *   声明该域名，服务端加入**内存 Set**（不写盘、重启即失效、上限 50 个）。
 *   这样既不是开放代理（需显式授权 + 仅 127.0.0.1 可达），又能正常使用。
 *
 * 会话级请求头：
 *   很多源站校验收看来源（Referer）或登录态（Cookie）。用户从浏览器 DevTools
 *   「Copy as cURL」拿到的正是这些头。这里允许用户在授权时一并提交，**仅存内存**，
 *   且只作用于其声明的那个域名。
 *   ⚠️ 用户提交的是**自己的**会话信息，仅发往其指定的域名，不落盘、不外发。
 */
export function createProxy(rules = loadRules(), log = console, sessionAllowed = new Set(), deps = {}) {
  const lookupFn = deps.lookup || dnsLookup;
  const gate = createSemaphore(
    rules.proxy?.maxConcurrent || 16,
    rules.proxy?.queueTimeoutMs ?? 30000
  );

  /**
   * 会话授权有效期
   * 为什么必须有：会话白名单**只进不出**曾是真实缺陷 ——
   * index.js 每次拉直播源都会把抓到的线路域名批量授权，而全仓没有任何回收路径。
   * 50 个名额被历史域名占满后，用户连手动授权自己那条流都做不到，只能重启进程；
   * 同时也架空了「显式授权」的设计意图（自动授权本不该长期驻留）。
   */
  const SESSION_TTL_MS = rules.proxy?.sessionTtlMs ?? 6 * 3600 * 1000;
  const sessionHeaders = new Map(); // host -> { Referer?, Cookie? }
  const sessionGrantedAt = new Map(); // host -> 最近一次授权/复用的时间戳
  const sessionOrigin = new Map(); // host -> 'user' | 'discovered'（决定占用哪档配额）

  /**
   * 配额分档
   *
   * 用户显式授权与「清单内自动发现」分开计数：
   *   · 用户档维持原语义与上限（50），不被自动发现挤占 —— 否则看几场球就把
   *     用户手动授权自己那条流的名额用光；
   *   · 自动发现档给独立上限，因为一次播放可能牵出多个 CDN 主机
   *     （主清单 / 变体清单 / 分片 / 密钥各在不同域），50 远远不够。
   */
  const MAX_SESSION_HOSTS = 50;
  const MAX_DISCOVERED_HOSTS = rules.proxy?.maxDiscoveredHosts ?? 120;

  const countByOrigin = origin => {
    let n = 0;
    for (const o of sessionOrigin.values()) if (o === origin) n++;
    return n;
  };

  /** 回收超过 TTL 的授权，返回回收数量 */
  const pruneSessions = () => {
    if (!(SESSION_TTL_MS > 0)) return 0;
    const now = Date.now();
    let removed = 0;
    for (const [host, at] of [...sessionGrantedAt]) {
      if (now - at > SESSION_TTL_MS) {
        sessionAllowed.delete(host);
        sessionHeaders.delete(host);
        sessionGrantedAt.delete(host);
        sessionOrigin.delete(host);
        removed++;
      }
    }
    return removed;
  };

  /** 显式撤销某个域名的会话授权 */
  const revokeHost = host => {
    const clean = typeof host === 'string' ? host.trim().toLowerCase() : '';
    const had = !!clean && sessionAllowed.has(clean);
    if (clean) {
      sessionAllowed.delete(clean);
      sessionHeaders.delete(clean);
      sessionGrantedAt.delete(clean);
      sessionOrigin.delete(clean);
    }
    return { ok: true, removed: had };
  };

  /** 清空全部会话授权 */
  const revokeAll = () => {
    const n = sessionAllowed.size;
    sessionAllowed.clear();
    sessionHeaders.clear();
    sessionGrantedAt.clear();
    sessionOrigin.clear();
    return { ok: true, removed: n };
  };

  const allowHost = (host, headers = null, { origin = 'user' } = {}) => {
    pruneSessions();
    const cleanHost = typeof host === 'string' ? host.trim().toLowerCase() : '';
    if (!isValidHost(cleanHost, !!(rules.proxy && rules.proxy.allowLoopbackHosts))) {
      return { ok: false, reason: '非法主机名（IP 字面量 / localhost / 内网名一律拒绝）' };
    }
    if (sessionAllowed.has(cleanHost) && !headers) {
      sessionGrantedAt.set(cleanHost, Date.now()); // 复用即续期
      return { ok: true, already: true };
    }
    if (!sessionAllowed.has(cleanHost)) {
      const cap = origin === 'discovered' ? MAX_DISCOVERED_HOSTS : MAX_SESSION_HOSTS;
      const used = countByOrigin(origin);
      if (used >= cap) {
        return {
          ok: false,
          reason:
            origin === 'discovered'
              ? `自动发现的域名已达上限（${cap}），可等待过期回收或调用 /api/proxy/revoke 清空`
              : `会话白名单已达上限（${cap}），可等待过期回收或调用 /api/proxy/revoke 清空`
        };
      }
    }
    sessionAllowed.add(cleanHost);
    sessionGrantedAt.set(cleanHost, Date.now());
    sessionOrigin.set(cleanHost, origin);

    if (headers && typeof headers === 'object') {
      const clean = {};
      for (const k of ['Referer', 'Cookie', 'Origin']) {
        const v = headers[k];
        if (typeof v === 'string' && v.trim()) clean[k] = v.trim();
      }
      if (Object.keys(clean).length) sessionHeaders.set(cleanHost, clean);
    }
    return { ok: true };
  };

  /**
   * 清单内跨域主机自动授权
   *
   * 为什么需要：直播 CDN 常常把**主清单 / 变体清单 / 分片 / AES 密钥**放在不同域名上。
   * 此前只授权了线路 URL 的主机，清单内部出现的主机没有任何授权路径 ——
   * 主清单取得到（200），变体清单与分片却 403，表现为「有线路但点下去黑屏」。
   *
   * 为什么这不构成开放代理：
   *   ① 触发方必须先取到一份清单，而清单来自**已授权**的主机；
   *   ② 每个新主机都要通过 assertPublicDestination —— 解析不到公网地址的一律不授权，
   *      SSRF 到内网 / metadata 的路径依然被堵死；
   *   ③ 仍受会话配额（自动发现独立一档）与 TTL 约束，只存内存。
   *
   * @param {string[]} urls 清单里出现过的绝对地址
   * @returns {Promise<string[]>} 新授权的主机名
   */
  async function authorizeDiscoveredHosts(urls) {
    const candidates = new Set();
    for (const u of urls || []) {
      try {
        const host = new URL(u).hostname.toLowerCase();
        if (!host || isHostAllowed(host, rules, sessionAllowed)) continue;
        candidates.add(host);
      } catch {
        /* 非法地址忽略 */
      }
    }
    const granted = [];
    for (const host of candidates) {
      // 公网校验失败（私网 / 回环 / 解析失败）→ 不授权，请求时仍会 403
      if (!(await canAutoAuthorizeHost(host, rules, lookupFn))) continue;
      const r = allowHost(host, null, { origin: 'discovered' });
      if (r.ok) granted.push(host);
    }
    return granted;
  }

  /**
   * 拉取上游，并**逐跳复核重定向**
   *
   * ⚠️ 此前用 redirect: 'follow'，而 isHostAllowed 只在 handle 里对初始 URL 检查一次，
   *    跳转目标不再复核 —— 授权主机一旦 302 到未授权的内部地址，代理照常取回内容，
   *    白名单形同虚设（本机实测确认）。会话头同样只按初始主机解析一次，
   *    会跟着重定向链继续发给跳转目标（用户给 A 的 Cookie 流向了 B）。
   *
   * 改为手动逐跳跟随：每一跳都重新过 isHostAllowed、重新解析**本跳主机**的会话头，
   * 并限制总跳数防止重定向环。允许的跳数取自 rules，默认 5。
   */
  async function requestPinnedHop(urlStr, headers, signal, pinnedAddr) {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'https:' ? https : http;
    const reqOpts = {
      method: 'GET',
      headers,
      signal
    };
    if (pinnedAddr) {
      reqOpts.lookup = (_hostname, opts, cb) => {
        if (typeof opts === 'function') {
          opts(null, pinnedAddr.address, pinnedAddr.family);
          return;
        }
        if (opts?.all) {
          cb(null, [{ address: pinnedAddr.address, family: pinnedAddr.family }]);
        } else {
          cb(null, pinnedAddr.address, pinnedAddr.family);
        }
      };
      if (parsed.protocol === 'https:') {
        reqOpts.servername = parsed.hostname;
      }
    }
    return new Promise((resolveReq, rejectReq) => {
      const upstreamReq = transport.request(parsed, reqOpts, inRes => {
        const respHeaders = new Headers();
        for (const [k, val] of Object.entries(inRes.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) {
            for (const item of val) respHeaders.append(k, String(item));
          } else {
            respHeaders.set(k, String(val));
          }
        }
        const status = inRes.statusCode || 502;
        resolveReq({
          status,
          ok: status >= 200 && status < 300,
          url: urlStr,
          headers: respHeaders,
          body: Readable.toWeb(inRes)
        });
      });
      upstreamReq.on('error', rejectReq);
      upstreamReq.end();
    });
  }

  async function fetchUpstream(target, incomingHeaders, timeoutMs, ac) {
    const maxRedirects = rules.proxy?.maxRedirects || 5;
    let url = target;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const hopHost = new URL(url).hostname;
      const pinnedAddr = await assertPublicDestination(hopHost, rules, lookupFn);
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      let res;
      try {
        // 优先级：用户会话头（按本跳主机解析）> 请求自带（白名单内）> rules 里的上游头
        const custom = sessionHeaders.get(hopHost) || {};
        res = await requestPinnedHop(
          url,
          {
            ...(rules.proxy?.upstreamHeaders || {}),
            ...incomingHeaders,
            ...custom
          },
          ac.signal,
          pinnedAddr
        );
      } finally {
        clearTimeout(timer);
      }

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        // 无论是否继续跳转，都先丢弃本跳 body：拒绝重定向时同样不能把连接挂住。
        try {
          await res.body?.cancel();
        } catch {
          /* 无 body 或已关闭，忽略 */
        }
        // 相对 Location 按本跳 URL 解析（//host、/path、相对路径都要处理）
        const next = new URL(location, url);
        if (next.protocol !== 'https:' && next.protocol !== 'http:') {
          throw new ProxyError('bad-request', `重定向协议不支持 ${next.protocol}`, 400);
        }
        if (!isHostAllowed(next.hostname, rules, sessionAllowed)) {
          /**
           * 跳转目标不在白名单
           *
           * 先按「清单内自动发现」的口径处理：目标主机解析得到公网地址就授权。
           * 源站把请求 302 到 CDN 另一个域是常态（实测咪咕 4K 就是如此），
           * 此前这一跳直接 403，播放根本起不来。
           * 解析到私网 / 回环 / 失败 → 仍然拒绝（SSRF 防护不放宽）。
           */
          let granted = false;
          if (await canAutoAuthorizeHost(next.hostname, rules, lookupFn)) {
            granted = allowHost(next.hostname, null, { origin: 'discovered' }).ok;
          }
          if (!granted) {
            throw new ProxyError('blocked', `重定向目标不在白名单：${next.hostname}`, 403);
          }
        }
        url = next.toString();
        continue;
      }

      // 手动跟随时 res.url 就是最终实际请求的 URL，供 m3u8 重写基准使用
      return res;
    }
    throw new ProxyError('network', `重定向次数超限（${maxRedirects}）`, 502);
  }

  /**
   * 处理一次 /api/proxy 请求
   * @param {URLSearchParams} query 形如 { url: 'https://...' }
   */
  async function handle(query, req, res) {
    pruneSessions(); // 每次请求前顺手回收过期授权，避免白名单只进不出
    const raw = query.get('url');
    if (!raw) throw new ProxyError('bad-request', '缺少 url 参数', 400);

    let target;
    try {
      target = new URL(raw);
    } catch {
      throw new ProxyError('bad-request', 'url 参数不是合法地址', 400);
    }

    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new ProxyError('bad-request', `不支持的协议 ${target.protocol}`, 400);
    }

    if (!isHostAllowed(target.hostname, rules, sessionAllowed)) {
      throw new ProxyError('blocked', `目标域名不在白名单：${target.hostname}`, 403);
    }

    const timeoutMs = rules.proxy?.timeoutMs || 15000;
    const idleMs = rules.proxy?.streamIdleTimeoutMs ?? 30000;
    await gate.acquire();

    // 释放必须幂等：一条请求存在多条退出路径（上游失败 / 空 body / M3U8 写回 / 流结束 / 异常），
    // 直接各处调 gate.release() 会重复扣减。实测 health 里 active 变成了 -12，
    // 一旦为负，`active < max` 恒成立，并发闸门等于失效。
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      gate.release();
    };

    // AbortController 建在 handle 作用域：必须能覆盖「等到响应头」之后的 body 阶段
    const ac = new AbortController();

    /**
     * body 阶段的静默超时
     *
     * 用 idle（长时间无数据）而不是总时长：直播流本就该持续数小时，
     * 用总时长会误杀正常播放；而「长时间一个字节都没有」才是真异常
     * （上游僵住、中间设备黑洞）。触发时 abort 上游并销毁响应，slot 由 releaseOnce 归还。
     */
    let idleTimer = null;
    const armIdle = () => {
      if (!(idleMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        log.warn?.(`[proxy] 上游静默超过 ${idleMs}ms，中断连接：${target.hostname}`);
        ac.abort();
        res.destroy();
        releaseOnce();
      }, idleMs);
    };
    const disarmIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    let upstream;
    const onPreUpstreamClose = () => {
      disarmIdle();
      ac.abort();
      releaseOnce();
    };
    if (res.destroyed || req.destroyed) {
      releaseOnce();
      return;
    }
    res.once('close', onPreUpstreamClose);
    try {
      upstream = await fetchUpstream(target.toString(), pickHeaders(req.headers, rules), timeoutMs, ac);
    } catch (err) {
      res.off?.('close', onPreUpstreamClose);
      disarmIdle();
      releaseOnce();
      // 逐跳复核抛出的 blocked / bad-request 是明确的策略判定，必须保留语义与状态码，
      // 不能被吞成 504 网络错误（否则健康检查分不清「上游连不上」与「跳转被拒绝」）
      if (err instanceof ProxyError) throw err;
      const msg = err?.name === 'AbortError' ? `上游超时（${timeoutMs}ms）` : `连接上游失败：${err?.message || err}`;
      // 网络失败不缓存、不闩锁 —— 下次请求照常重试
      throw new ProxyError('network', msg, 504);
    }
    res.off?.('close', onPreUpstreamClose);
    if (res.destroyed || req.destroyed) {
      try {
        await upstream.body?.cancel();
      } catch {}
      disarmIdle();
      releaseOnce();
      return;
    }

    try {
      const contentType = upstream.headers.get('content-type') || '';
      const finalBaseUrl = upstream.url || target.toString();
      const finalPath = (() => {
        try {
          const u = new URL(finalBaseUrl);
          return u.pathname + u.search;
        } catch {
          return target.pathname + target.search;
        }
      })();

      /* ---- 304 Not Modified：透传条件缓存命中响应 ---- */
      if (upstream.status === 304) {
        try {
          await upstream.body?.cancel();
        } catch {
          /* 忽略 */
        }
        const headers304 = {};
        const cors304 = allowedLocalOrigin(req, rules);
        if (cors304) headers304['Access-Control-Allow-Origin'] = cors304;
        for (const h of ['etag', 'last-modified', 'cache-control']) {
          const v = upstream.headers.get(h);
          if (v) headers304[h.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
        }
        disarmIdle();
        res.writeHead(304, headers304);
        res.end();
        releaseOnce();
        return;
      }

      /* ---- 上游无源：明确区别于网络失败 ---- */
      if (!upstream.ok) {
        // 失败响应也要消费/取消 body，否则 keep-alive 连接与并发槽位会被挂住。
        try {
          await upstream.body?.cancel();
        } catch {
          /* 忽略 */
        }
        releaseOnce();
        const kind = upstream.status === 404 || upstream.status === 410 ? 'upstream-absent' : 'network';
        throw new ProxyError(kind, `上游返回 ${upstream.status}`, upstream.status === 404 ? 404 : 502);
      }

      /* ---- M3U8：必须整体读出并重写 ---- */
      if (isPlaylistResponse(contentType, finalPath)) {
        // readLimited 同样会无限期等待上游 —— 一并纳入 idle 保护。
        // 客户端在读取期间断开时，与流式分支一样要中断上游并归还槽位，
        // 否则并发闸门要等读完成或 idle 超时才释放（有 4MB 上限兜底，但仍占槽）。
        res.on('close', () => {
          disarmIdle();
          ac.abort();
          releaseOnce();
        });
        armIdle();
        const buf = await readLimited(upstream, rules.proxy?.maxPlaylistBytes || 4194304);
        disarmIdle();
        const raw = Buffer.from(buf).toString('utf8');
        const { text, absoluteUrls } = rewritePlaylist(raw, finalBaseUrl);

        /**
         * 清单内跨域主机自动授权（必须在把清单交给播放器之前完成）
         *
         * 播放器拿到清单后立刻会请求变体清单 / 分片 / 密钥；那些请求走的是
         * /api/proxy?url=<其它域的地址>，若此刻还没授权 → 403 → 黑屏。
         */
        const discovered = await authorizeDiscoveredHosts(absoluteUrls);
        if (discovered.length) {
          log.info?.(`[proxy] 清单内新授权 ${discovered.length} 个域名：${discovered.join('、')}`);
        }

        const playlistHeaders = {
          'Content-Type': contentType || 'application/vnd.apple.mpegurl',
          'Cache-Control': cacheControlFor(finalBaseUrl, contentType),
          'Content-Length': Buffer.byteLength(text)
        };
        const corsOrigin = allowedLocalOrigin(req, rules);
        if (corsOrigin) playlistHeaders['Access-Control-Allow-Origin'] = corsOrigin;
        res.writeHead(200, playlistHeaders);
        res.end(text);
        releaseOnce();
        return;
      }

      /* ---- 分片 / 其它媒体：流式转发，零内存驻留 ---- */
      const headers = {
        'Content-Type': contentType || 'application/octet-stream',
        'Cache-Control': cacheControlFor(finalBaseUrl, contentType)
      };
      const mediaCorsOrigin = allowedLocalOrigin(req, rules);
      if (mediaCorsOrigin) headers['Access-Control-Allow-Origin'] = mediaCorsOrigin;
      // Range 相关响应头必须透传，否则拖动会失败
      for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const v = upstream.headers.get(h);
        if (v) headers[h.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase())] = v;
      }

      res.writeHead(upstream.status, headers);

      if (!upstream.body) {
        disarmIdle();
        res.end();
        releaseOnce();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body);
      // 每收到一段数据就重置静默计时；结束 / 出错 / 断开时解除
      nodeStream.on('data', armIdle);
      nodeStream.on('end', disarmIdle);
      nodeStream.on('error', err => {
        disarmIdle();
        log.warn?.(`[proxy] 流转发中断：${err.message}（${target.hostname}）`);
        res.destroy();
      });
      res.on('close', () => {
        disarmIdle();
        ac.abort();
        nodeStream.destroy();
        releaseOnce();
      });

      armIdle(); // 启动静默计时：若首段数据迟迟不来，同样要被中断
      nodeStream.pipe(res);
    } catch (err) {
      disarmIdle();
      releaseOnce();
      if (err instanceof ProxyError) throw err;
      throw new ProxyError('network', `转发失败：${err?.message || err}`, 502);
    }
  }

  return {
    handle,
    gate,
    rules,
    allowHost,
    revokeHost,
    revokeAll,
    pruneSessions,
    sessionAllowed,
    get sessionStats() {
      return {
        count: sessionAllowed.size,
        max: MAX_SESSION_HOSTS,
        ttlMs: SESSION_TTL_MS,
        oldestGrantedAt: sessionGrantedAt.size ? Math.min(...sessionGrantedAt.values()) : null
      };
    },
    isAllowed: h => isHostAllowed(h, rules, sessionAllowed)
  };
}

/** 限制读取体积，防止上游返回超大 body 撑爆内存 */
async function readLimited(response, maxBytes) {
  const chunks = [];
  let total = 0;
  const reader = response.body?.getReader?.();
  if (!reader) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new ProxyError('network', 'playlist 体积超限', 502);
    return ab;
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ProxyError('network', 'playlist 体积超限', 502);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
