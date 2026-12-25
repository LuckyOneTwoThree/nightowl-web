/**
 * 直播直链可用性探测
 *
 * 为什么需要：
 *   聚合站返回的线路质量参差（实测 TOT-ARS 前 15 条里 6 可用 / 4 条 HTTP 失败 / 6 条超时），
 *   而原排序只按线路名打分（咪咕 > 中文 > 其它），完全不看可用性。
 *   播放器自动选中第一条 + 自动换线最多 2 次 —— 换到的也很可能是死链，
 *   表现出来就是「有线路但点下去黑屏/转圈，换几条都不行」。
 *
 * 做法：
 *   · 并发探测前 N 条直链，GET 首字节即可（m3u8 索引很小，不必下载完整 body）；
 *   · 200 且内容像 HLS 索引视为可用；403/404 视为死链；超时不误判（可能是慢网）；
 *   · 结果按 URL 缓存 60s，避免每 30 秒刷新都重探；
 *   · 只返回探测结果，不改线路对象本身 —— 排序与标记由调用方决定，便于离线测试。
 */

import { guardedFetch } from './net-guard.js';

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TTL_MS = 60 * 1000;
const DEFAULT_MAX_REDIRECTS = 5;

function blockedResult(reason) {
  return {
    ok: false,
    reason,
    width: null,
    height: null,
    bitrateKbps: null,
    qualityTier: null,
    qualityLabel: null
  };
}

const cache = new Map(); // url -> { at, ok, reason }

/** 供测试清空缓存 */
export function resetProbeCache() {
  cache.clear();
}

function cachedResult(url, now, ttlMs) {
  const hit = cache.get(url);
  if (!hit || now - hit.at > ttlMs) return null;
  return hit;
}

/**
 * 解析 HLS m3u8 索引的画质与分片元信息（纯函数）
 *
 * 1. Master Playlist（含 #EXT-X-STREAM-INF）：提取所有变体中最大分辨率与 BANDWIDTH
 * 2. Media Playlist（含 #EXTINF）：提取首个分片 URL 与时长，供上层用 HEAD 估算码率
 *
 * @param {string} text m3u8 文本
 * @param {string} baseUrl 用于补全相对分片 URL 的基准地址
 * @returns {{ width:number|null, height:number|null, bitrateKbps:number|null, firstSegmentUrl:string|null, durationSec:number|null }}
 */
export function parseHlsMetadata(text, baseUrl = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);

  let width = null;
  let height = null;
  let bitrateKbps = null;
  let firstSegmentUrl = null;
  let durationSec = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resM = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
      const bwM = /(?:[:,]|^)BANDWIDTH=(\d+)/i.exec(line);
      const w = resM ? Number(resM[1]) : null;
      const h = resM ? Number(resM[2]) : null;
      const kbps = bwM ? Math.round(Number(bwM[1]) / 1000) : null;
      if (Number.isFinite(h) && (height == null || h > height)) {
        width = Number.isFinite(w) ? w : width;
        height = h;
      }
      if (Number.isFinite(kbps) && kbps > 0 && (bitrateKbps == null || kbps > bitrateKbps)) {
        bitrateKbps = kbps;
      }
    } else if (line.startsWith('#EXTINF:') && !firstSegmentUrl) {
      const dur = parseFloat(line.slice('#EXTINF:'.length));
      if (Number.isFinite(dur) && dur > 0) {
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j].startsWith('#')) {
            try {
              firstSegmentUrl = baseUrl ? new URL(lines[j], baseUrl).toString() : lines[j];
              durationSec = dur;
            } catch {
              firstSegmentUrl = null;
            }
            break;
          }
        }
      }
    }
  }

  return { width, height, bitrateKbps, firstSegmentUrl, durationSec };
}

/**
 * 依据分辨率与实测码率判定画质等级（纯函数）
 * @returns {{ tier: '4k'|'bluray'|'1080p'|'hd'|'sd'|null, label: string|null }}
 */
export function classifyQuality({ width = null, height = null, bitrateKbps = null } = {}) {
  const h = Number.isFinite(height) && height > 0 ? height : null;
  const kbps = Number.isFinite(bitrateKbps) && bitrateKbps > 0 ? bitrateKbps : null;
  if (h == null && kbps == null) return { tier: null, label: null };

  if ((h != null && h >= 2160) || (kbps != null && kbps >= 15000)) {
    return { tier: '4k', label: '4K' };
  }
  if ((h != null && h >= 1080 && kbps != null && kbps >= 6000) || (kbps != null && kbps >= 8000)) {
    return { tier: 'bluray', label: '蓝光' };
  }
  if ((h != null && h >= 1080) || (kbps != null && kbps >= 4000)) {
    return { tier: '1080p', label: '1080P' };
  }
  if ((h != null && h >= 720) || (kbps != null && kbps >= 2000)) {
    return { tier: 'hd', label: '高清' };
  }
  return { tier: 'sd', label: '标清' };
}

/**
 * 读取响应文本用于 HLS 判定：先只读前 256 字节，非 HLS 立即取消流，
 * 避免把 200 的大错误页整页下载；确认是 HLS 后再继续读完（上限 256KB）解析元信息。
 */
async function readProbeText(res, probeBytes = 256, maxBytes = 256 * 1024) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    await res.body?.cancel?.().catch(() => {});
    return { head: text.slice(0, probeBytes), text };
  }
  const decoder = new TextDecoder();
  let text = '';
  let head = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const piece =
        typeof chunk.value === 'string' ? chunk.value : decoder.decode(chunk.value, { stream: true });
      text += piece;
      if (head.length < probeBytes) head += piece.slice(0, probeBytes - head.length);
      if (text.length >= probeBytes) {
        if (!/#EXTM3U/i.test(head)) {
          await reader.cancel().catch(() => {});
          return { head, text: head };
        }
        if (text.length >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
    text += decoder.decode();
  } catch {
    await reader.cancel?.().catch(() => {});
  }
  return { head: head || text.slice(0, probeBytes), text };
}

/**
 * 探测单条直链；返回 { ok, reason, width, height, bitrateKbps, qualityTier, qualityLabel }，超时返回 ok:null
 *
 * 安全边界：入口与每一跳重定向都校验协议 + 主机（拒绝 IP 字面量 / localhost / 内网名 / 单标签名），
 * 并通过 resolveHost 对 DNS 解析结果做公网校验（Node 侧注入 assertPublicDestination）。
 * 首分片 HEAD 同样走这套校验，避免第三方 m3u8 把本机变成盲 SSRF。
 */
export async function probeLine(
  url,
  { timeoutMs = DEFAULT_TIMEOUT_MS, fetchFn = fetch, resolveHost = null, maxRedirects = DEFAULT_MAX_REDIRECTS } = {}
) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const got = await guardedFetch(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: ac.signal },
      { fetchFn, resolveHost, maxRedirects }
    );
    if (!got.ok) return blockedResult(got.reason);
    const res = got.res;
    // 索引必须读到内容才能确认是 HLS（只看状态码会把 200 的错误页当可用）；
    // 非 HLS 只读前 256 字节就取消，避免下载整页错误内容。
    const { head, text } = await readProbeText(res);
    const isHls = /#EXTM3U/i.test(head);
    const ok = res.ok && isHls;
    if (!ok) {
      return {
        ok: false,
        reason: !res.ok ? `HTTP ${res.status}` : '非 HLS 索引',
        width: null,
        height: null,
        bitrateKbps: null,
        qualityTier: null,
        qualityLabel: null
      };
    }

    const meta = parseHlsMetadata(text, got.finalUrl);
    let bitrateKbps = meta.bitrateKbps;

    // 单码率 Media Playlist 没写 BANDWIDTH：发一次轻量 HEAD 读取分片 Content-Length 估算码率
    if (!bitrateKbps && meta.firstSegmentUrl && meta.durationSec > 0) {
      const headAc = new AbortController();
      const headTimer = setTimeout(() => headAc.abort(), Math.min(1500, timeoutMs));
      try {
        const headGot = await guardedFetch(
          meta.firstSegmentUrl,
          { method: 'HEAD', headers: { 'User-Agent': 'Mozilla/5.0' }, signal: headAc.signal },
          { fetchFn, resolveHost, maxRedirects: Math.min(2, maxRedirects) }
        );
        if (headGot.ok) {
          const headRes = headGot.res;
          await headRes?.body?.cancel?.().catch(() => {});
          if (headRes?.ok) {
            const len = Number(headRes.headers?.get?.('content-length'));
            if (Number.isFinite(len) && len > 0) {
              bitrateKbps = Math.round((len * 8) / (meta.durationSec * 1000));
            }
          }
        }
      } catch {
        /* 探测码率失败不影响线路本身可用性 */
      } finally {
        clearTimeout(headTimer);
      }
    }

    const q = classifyQuality({ width: meta.width, height: meta.height, bitrateKbps });
    return {
      ok: true,
      reason: null,
      width: meta.width,
      height: meta.height,
      bitrateKbps,
      qualityTier: q.tier,
      qualityLabel: q.label
    };
  } catch (err) {
    const aborted = err?.name === 'AbortError' || /abort/i.test(err?.message || '');
    return {
      ok: null,
      reason: aborted ? 'timeout' : (err?.message || 'network'),
      width: null,
      height: null,
      bitrateKbps: null,
      qualityTier: null,
      qualityLabel: null
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 并发探测多条线路（有并发上限与缓存）
 * @returns {Map<string, {ok:boolean|null, reason:string|null, width:number|null, height:number|null, bitrateKbps:number|null, qualityTier:string|null, qualityLabel:string|null}>} url -> 结果
 */
export async function probeLines(
  urls,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = DEFAULT_CONCURRENCY,
    ttlMs = DEFAULT_TTL_MS,
    fetchFn = fetch,
    resolveHost = null,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    now = Date.now()
  } = {}
) {
  const unique = [...new Set((urls || []).filter(u => typeof u === 'string' && u))];
  const out = new Map();
  const todo = [];

  for (const url of unique) {
    const hit = cachedResult(url, now, ttlMs);
    if (hit) {
      out.set(url, {
        ok: hit.ok,
        reason: hit.reason,
        width: hit.width ?? null,
        height: hit.height ?? null,
        bitrateKbps: hit.bitrateKbps ?? null,
        qualityTier: hit.qualityTier ?? null,
        qualityLabel: hit.qualityLabel ?? null
      });
    } else {
      todo.push(url);
    }
  }

  let cursor = 0;
  const workerCount = Math.max(
    1,
    Math.min(Number.isFinite(concurrency) ? Math.trunc(concurrency) : DEFAULT_CONCURRENCY, todo.length)
  );
  const workers = Array.from({ length: todo.length ? workerCount : 0 }, async () => {
    while (cursor < todo.length) {
      const url = todo[cursor++];
      const result = await probeLine(url, { timeoutMs, fetchFn, resolveHost, maxRedirects });
      out.set(url, result);
      if (result.ok !== null) {
        cache.set(url, { at: now, ...result });
      }
    }
  });
  await Promise.all(workers);
  return out;
}
