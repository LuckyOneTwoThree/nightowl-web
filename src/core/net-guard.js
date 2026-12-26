/**
 * 公网目标校验（纯 JS，无 Node 内置依赖，桌面 / 手机共享）
 *
 * 为什么独立成模块：
 *   server/proxy.js 的 SSRF 防护（拒绝 IP 字面量 / localhost / 内网名 + DNS 公网校验）
 *   此前只服务于代理；src/core/line-probe.js 探测第三方线路与 m3u8 首分片时直接
 *   fetch/HEAD，绕过了同一套边界。把纯函数部分抽到这里，两端共用同一判据。
 *
 * DNS 解析校验由调用方注入 resolveHost（Node 侧传 assertPublicDestination，
 * 手机端无 DNS API 时只做协议 + 主机名校验）。
 */

export function isPrivateHost(h) {
  if (typeof h !== 'string') return true;
  const host = h.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '').trim();
  if (!host) return true;
  // IPv4 字面量：无法可靠区分私网/公网，且合法源不用 IP，一律拒绝
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  // IPv6 字面量
  if (host.includes(':')) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
  // 单标签主机名（router / intranet / metadata）只在私网里解析得到
  if (!host.includes('.')) return true;
  return false;
}

export function isValidHost(h, allowLoopback = false) {
  if (typeof h !== 'string') return false;
  const clean = h.trim().replace(/\.+$/, '');
  if (!clean || clean.length > 253) return false;
  if (!/^[a-z0-9.-]+$/i.test(clean) || clean.startsWith('.')) return false;
  return allowLoopback ? true : !isPrivateHost(clean);
}

function normalizeIpv6(ip) {
  try {
    const parsed = new URL(`http://[${ip}]/`).hostname;
    return parsed.startsWith('[') && parsed.endsWith(']') ? parsed.slice(1, -1) : parsed;
  } catch {
    return ip;
  }
}

function isIpv4(s) {
  const parts = s.split('.');
  return parts.length === 4 && parts.every(x => /^\d{1,3}$/.test(x) && Number(x) <= 255);
}

function isIpv6(s) {
  if (!s || !/^[0-9a-f:.]+$/i.test(s)) return false;
  const parts = s.split('::');
  if (parts.length > 2) return false;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const all = [...head, ...tail];
  if (all.some(g => g === '' || !/^[0-9a-f]{1,4}$/i.test(g) && !g.includes('.'))) return false;
  let count = all.length;
  if (all.length && all[all.length - 1].includes('.')) {
    if (!isIpv4(all[all.length - 1])) return false;
    count = all.length + 1;
  }
  return parts.length === 2 ? count < 8 : count === 8;
}

/** 把已规范化的 IPv6 展开为 8 个 16 位整数（兼容 :: 压缩与内嵌 IPv4） */
function ipv6Hextets(ip) {
  const [headRaw, tailRaw] = ip.split('::');
  const expandV4 = arr => {
    if (!arr.length) return arr;
    const last = arr[arr.length - 1];
    if (!last.includes('.')) return arr;
    const v4 = last.split('.').map(Number);
    return [
      ...arr.slice(0, -1),
      ((v4[0] << 8) | v4[1]).toString(16),
      ((v4[2] << 8) | v4[3]).toString(16)
    ];
  };
  const head = expandV4(headRaw ? headRaw.split(':') : []);
  const tail = expandV4(tailRaw ? tailRaw.split(':') : []);
  const missing = 8 - head.length - tail.length;
  const full = tailRaw !== undefined ? [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail] : head;
  return full.map(h => parseInt(h, 16));
}

/**
 * 基准测试保留段 198.18.0.0/15（RFC 2544）
 *
 * 为什么单列：Clash / Clash Verge / Surge 等代理工具的 **fake-ip** 模式会把所有域名
 * 解析到这一段（典型 198.18.0.1/16），再由本机 TUN 把流量转回真实目的地。
 * 这类机器上 `dns.lookup` 返回的必然是 198.18.x.x —— 它既不是私网地址，
 * 也不是「域名指向内网」，而是一个**由本机代理接管的可路由地址**。
 *
 * 此前把整段当作非公网直接拒绝，结果是：开着 fake-ip 的机器上
 * 所有直播线路被判死链、本地代理对所有流返回 403，播放链路整体不可用。
 *
 * 放行它不构成 SSRF 风险：该段在公网不可路由、正常不会承载任何真实服务；
 * 若本机装有 fake-ip 代理，连接它等价于连接真实公网目的地。
 */
export function isBenchmarkIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const clean = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const parts = clean.split('.');
  if (parts.length !== 4) return false;
  const [a, b] = parts.map(Number);
  if (!parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return false;
  return a === 198 && (b === 18 || b === 19);
}

/**
 * 校验已解析的 IP 地址是否属于公网单播地址（防 DNS Rebinding / 域名指回内网）
 */
export function isPublicIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const rawClean = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ver = isIpv4(rawClean) ? 4 : isIpv6(rawClean) ? 6 : 0;
  const ip = ver === 6 ? normalizeIpv6(rawClean) : rawClean;
  if (ver === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && parts[2] === 100) return false;
    if (a === 203 && b === 0 && parts[2] === 113) return false;
    if (a === 192 && b === 88 && parts[2] === 99) return false; // 6to4 relay anycast
    if (a >= 224) return false;
    return true;
  }
  if (ver === 6) {
    if (ip === '::' || ip === '::1') return false;
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice('::ffff:'.length);
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return isPublicIp(tail);
      const hex = tail.split(':');
      if (hex.length === 2) {
        const hi = parseInt(hex[0], 16);
        const lo = parseInt(hex[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPublicIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
        }
      }
      return false;
    }
    // 其余以 :: 开头的地址（IPv4-compatible 等已废弃段）一律拒绝
    if (ip.startsWith('::')) return false;
    const h = ipv6Hextets(ip);
    if (h.length !== 8 || h.some(n => !Number.isFinite(n))) return false;
    const [h0, h1] = h;
    if (h0 === 0x2002) return false; // 2002::/16 6to4
    if (h0 === 0x2001) {
      if (h1 === 0x0000) return false; // 2001::/32 Teredo
      if (h1 === 0x0002 && h[2] === 0) return false; // 2001:2::/48 benchmarking
      if ((h1 & 0xfff0) === 0x0010) return false; // 2001:10::/28 ORCHID
      if ((h1 & 0xfff0) === 0x0020) return false; // 2001:20::/28 ORCHIDv2
      if (h1 === 0x0db8) return false; // 2001:db8::/32 documentation
    }
    if (h0 === 0x3fff && (h1 & 0xf000) === 0) return false; // 3fff::/20 documentation
    if (h0 === 0x0064 && h1 === 0xff9b) return false; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
    if (h0 === 0x0100 && h1 === 0 && h[2] === 0 && h[3] === 0) return false; // 100::/64 discard
    if ((h0 & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
    if ((h0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
    if ((h0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    return true;
  }
  return false;
}

/** 校验待抓取 URL：仅 http(s)，拒绝 IP 字面量 / localhost / 内网名 / 单标签主机 */
export function validatePublicUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return { ok: false, reason: '非法地址' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: `不支持的协议 ${u.protocol}` };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isPrivateHost(host)) {
    return { ok: false, reason: `拒绝访问内网或回环地址：${host}` };
  }
  if (!isValidHost(host)) {
    return { ok: false, reason: `非法主机名：${host}` };
  }
  return { ok: true, url: u };
}

/**
 * 带公网校验的 fetch：每一跳（含重定向）都重新校验协议 + 主机 + DNS 解析结果。
 * 返回 { ok:true, res, finalUrl } 或 { ok:false, reason }；网络异常直接抛出由调用方处理。
 */
export async function guardedFetch(rawUrl, init = {}, { fetchFn = fetch, resolveHost = null, maxRedirects = 5 } = {}) {
  let current = String(rawUrl || '');
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = validatePublicUrl(current);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (typeof resolveHost === 'function') {
      try {
        await resolveHost(check.url.hostname);
      } catch (err) {
        return { ok: false, reason: err?.message || `目标地址校验失败：${check.url.hostname}` };
      }
    }
    const res = await fetchFn(current, { ...init, redirect: 'manual' });
    const status = Number(res?.status || 0);
    const location = res?.headers?.get?.('location');
    if (status >= 300 && status < 400 && location) {
      try {
        await res.body?.cancel?.();
      } catch {
        /* 无 body 或已关闭 */
      }
      let next;
      try {
        next = new URL(location, current).toString();
      } catch {
        return { ok: false, reason: '重定向地址非法' };
      }
      current = next;
      continue;
    }
    return { ok: true, res, finalUrl: current };
  }
  return { ok: false, reason: `重定向次数超限（${maxRedirects}）` };
}
