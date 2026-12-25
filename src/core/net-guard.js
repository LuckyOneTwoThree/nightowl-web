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
    if (ip.startsWith('64:ff9b::') || ip.startsWith('64:ff9b:1::') || ip.startsWith('100::')) {
      return false;
    }
    const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
    if ((firstHextet & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return false;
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
