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
import { extractResolution } from './video-meta.js';

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TTL_MS = 60 * 1000;
const DEFAULT_MAX_REDIRECTS = 5;

function blockedResult(reason) {
  return {
    ok: false,
    // status 区分「被本地策略拦截」与「源站确实没有这条流」：
    //   blocked = 域名不在白名单 / 解析到私网 / 非法主机名（本地环境问题）
    //   dead    = 源站返回 404 / 403 / 410，或返回的不是 HLS（源站问题）
    // 两者都不可播，但对用户的解释完全不同，不能混为一谈。
    status: 'blocked',
    reason,
    width: null,
    height: null,
    bitrateKbps: null,
    codec: null,
    qualityTier: null,
    qualityLabel: null,
    qualityResolved: false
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
 * 2. Media Playlist（含 #EXTINF）：提取分片 URL 与时长，供上层用 HEAD 估算码率
 * 3. 额外收集 init 段（#EXT-X-MAP）与多个分片地址：分别用于取真实分辨率与稳定码率
 *
 * @param {string} text m3u8 文本
 * @param {string} baseUrl 用于补全相对分片 URL 的基准地址
 * @returns {{ width:number|null, height:number|null, bitrateKbps:number|null, firstSegmentUrl:string|null, durationSec:number|null, segmentUrls:string[], initSegmentUrl:string|null }}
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
  let initSegmentUrl = null;
  const segmentUrls = [];
  const segmentDurations = [];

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
    } else if (line.startsWith('#EXT-X-MAP:')) {
      // fMP4 的初始化段：分辨率参数集在里面（avcC / hvcC）
      const m = /URI="([^"]+)"/i.exec(line);
      if (m && m[1]) {
        try {
          initSegmentUrl = baseUrl ? new URL(m[1], baseUrl).toString() : m[1];
        } catch {
          initSegmentUrl = null;
        }
      }
    } else if (line.startsWith('#EXTINF:')) {
      const dur = parseFloat(line.slice('#EXTINF:'.length));
      if (Number.isFinite(dur) && dur > 0) {
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j].startsWith('#')) {
            let url = null;
            try {
              url = baseUrl ? new URL(lines[j], baseUrl).toString() : lines[j];
            } catch {
              url = null;
            }
            if (url) {
              if (!firstSegmentUrl) {
                firstSegmentUrl = url;
                durationSec = dur;
              }
              segmentDurations.push(dur);
              // 只留前几个分片用于采样：够用来估计码率，又不会让探测变慢
              if (segmentUrls.length < 4) segmentUrls.push(url);
            }
            break;
          }
        }
      }
    }
  }

  return {
    width,
    height,
    bitrateKbps,
    firstSegmentUrl,
    durationSec,
    segmentUrls,
    initSegmentUrl,
    segmentDurations
  };
}

/**
 * 依据分辨率与实测码率判定画质等级（纯函数）
 *
 * **分辨率优先**：拿到真实宽高时，档位完全由分辨率决定，码率只用来区分
 * 「1080P」与「蓝光」（同为 1080p，高码率即接近蓝光画质）。
 *
 * 此前是「码率优先」，于是 1280×720 @ 2.1Mbps 被标成「标清」（实测），
 * 1920×1080 @ 2.7Mbps 被标成「高清」—— 21 条真实直链里 7 条档位是错的，
 * 而档位又直接参与线路排序。
 *
 * 分辨率未知时（探测超时 / 分片解不出参数集）才退回码率估计，
 * 并用 resolved:false 标明这是估计值，界面据此加「≈」前缀，不冒充分辨率。
 *
 * @returns {{ tier:'4k'|'bluray'|'1080p'|'hd'|'sd'|null, label:string|null, resolved:boolean }}
 */
export function classifyQuality({ width = null, height = null, bitrateKbps = null } = {}) {
  const h = Number.isFinite(height) && height > 0 ? height : null;
  const kbps = Number.isFinite(bitrateKbps) && bitrateKbps > 0 ? bitrateKbps : null;
  if (h == null && kbps == null) return { tier: null, label: null, resolved: false };

  // ① 有真实分辨率：档位由分辨率决定
  if (h != null) {
    if (h >= 2160) return { tier: '4k', label: '4K', resolved: true };
    // 1080p 且码率足够高 → 蓝光画质（蓝光本就是「高码率 1080p」的市场叫法）
    if (h >= 1080) {
      if (kbps != null && kbps >= 6000) return { tier: 'bluray', label: '蓝光', resolved: true };
      return { tier: '1080p', label: '1080P', resolved: true };
    }
    if (h >= 720) return { tier: 'hd', label: '高清', resolved: true };
    return { tier: 'sd', label: '标清', resolved: true };
  }

  // ② 分辨率未知：按码率估计，标明是估计值（界面据此加「≈」前缀，不冒充分辨率）
  if (kbps == null) return { tier: null, label: null, resolved: false };
  if (kbps >= 15000) return { tier: '4k', label: '4K', resolved: false };
  if (kbps >= 8000) return { tier: 'bluray', label: '蓝光', resolved: false };
  if (kbps >= 4000) return { tier: '1080p', label: '1080P', resolved: false };
  if (kbps >= 2000) return { tier: 'hd', label: '高清', resolved: false };
  return { tier: 'sd', label: '标清', resolved: false };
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
 * 读取响应开头的若干字节（超出即取消流）
 *
 * 源站可能忽略 Range 直接返回完整分片（4K 分片可达 20MB+），
 * 因此这里只取前 N 字节就 cancel，绝不把整片下载下来。
 */
async function readFirstBytes(res, maxBytes) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.subarray(0, maxBytes);
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) break;
    }
  } catch {
    /* 读取中断：用已读到的部分继续 */
  }
  await reader.cancel?.().catch(() => {});
  const out = new Uint8Array(Math.min(total, maxBytes));
  let off = 0;
  for (const c of chunks) {
    if (off >= out.length) break;
    const take = Math.min(c.byteLength, out.length - off);
    out.set(c.subarray(0, take), off);
    off += take;
  }
  return out;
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
        status: 'dead',
        reason: !res.ok ? `HTTP ${res.status}` : '非 HLS 索引',
        width: null,
        height: null,
        bitrateKbps: null,
        codec: null,
        qualityTier: null,
        qualityLabel: null,
        qualityResolved: false
      };
    }

    const meta = parseHlsMetadata(text, got.finalUrl);
    let bitrateKbps = meta.bitrateKbps;
    let width = meta.width;
    let height = meta.height;
    let codec = null;

    /**
     * 码率：抽样多个分片取中位数
     *
     * 此前只 HEAD **首个**分片 —— I 帧分片通常是 P 帧的 3~4 倍大，
     * 于是估计值剧烈抖动（实测同一条线路两次探测得到 4282k 与 3443k，
     * 直接导致画质档位在「高清 / 1080P」之间乱跳）。取多个分片的中位数更稳。
     */
    if (!bitrateKbps && meta.segmentUrls.length) {
      const samples = [];
      for (let i = 0; i < meta.segmentUrls.length; i++) {
        const segUrl = meta.segmentUrls[i];
        const dur = meta.segmentDurations[i] || meta.durationSec;
        const headAc = new AbortController();
        const headTimer = setTimeout(() => headAc.abort(), Math.min(1500, timeoutMs));
        try {
          const headGot = await guardedFetch(
            segUrl,
            { method: 'HEAD', headers: { 'User-Agent': 'Mozilla/5.0' }, signal: headAc.signal },
            { fetchFn, resolveHost, maxRedirects: Math.min(2, maxRedirects) }
          );
          if (headGot.ok) {
            const headRes = headGot.res;
            await headRes?.body?.cancel?.().catch(() => {});
            if (headRes?.ok) {
              const len = Number(headRes.headers?.get?.('content-length'));
              if (Number.isFinite(len) && len > 0 && dur > 0) {
                samples.push(Math.round((len * 8) / (dur * 1000)));
              }
            }
          }
        } catch {
          /* 探测码率失败不影响线路本身可用性 */
        } finally {
          clearTimeout(headTimer);
        }
      }
      if (samples.length) {
        samples.sort((a, b) => a - b);
        bitrateKbps = samples[Math.floor(samples.length / 2)];
      }
    }

    /**
     * 真实分辨率：取 init 段或首分片的头部字节解 SPS
     *
     * 单码率清单里没有 RESOLUTION 属性，不解参数集就只能靠码率猜分辨率 ——
     * 实测 21 条真实直链里有 7 条因此标错档位。这里直接读真实宽高。
     * 只取前 64KB：SPS 位于分片开头的 PES 包内（实测偏移 645 字节）。
     */
    if (!width || !height) {
      const probeUrl = meta.initSegmentUrl || meta.firstSegmentUrl;
      if (probeUrl) {
        const segAc = new AbortController();
        const segTimer = setTimeout(() => segAc.abort(), Math.min(2000, timeoutMs));
        try {
          const segGot = await guardedFetch(
            probeUrl,
            {
              headers: {
                'User-Agent': 'Mozilla/5.0',
                Range: 'bytes=0-65535'
              },
              signal: segAc.signal
            },
            { fetchFn, resolveHost, maxRedirects: Math.min(2, maxRedirects) }
          );
          if (segGot.ok && segGot.res.ok) {
            const bytes = await readFirstBytes(segGot.res, 65536);
            const meta2 = extractResolution(bytes);
            if (meta2) {
              if (meta2.width && meta2.height) {
                width = meta2.width;
                height = meta2.height;
              }
              codec = meta2.codec || null;
            }
          } else {
            await segGot.res?.body?.cancel?.().catch(() => {});
          }
        } catch {
          /* 取不到分辨率不影响可用性判定 */
        } finally {
          clearTimeout(segTimer);
        }
      }
    }

    const q = classifyQuality({ width, height, bitrateKbps });
    return {
      ok: true,
      status: 'ok',
      reason: null,
      width,
      height,
      bitrateKbps,
      codec,
      qualityTier: q.tier,
      qualityLabel: q.label,
      qualityResolved: q.resolved
    };
  } catch (err) {
    const aborted = err?.name === 'AbortError' || /abort/i.test(err?.message || '');
    return {
      ok: null,
      status: 'unknown',
      reason: aborted ? 'timeout' : (err?.message || 'network'),
      width: null,
      height: null,
      bitrateKbps: null,
      codec: null,
      qualityTier: null,
      qualityLabel: null,
      qualityResolved: false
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
        status: hit.status ?? (hit.ok === true ? 'ok' : hit.ok === null ? 'unknown' : 'dead'),
        reason: hit.reason,
        width: hit.width ?? null,
        height: hit.height ?? null,
        bitrateKbps: hit.bitrateKbps ?? null,
        codec: hit.codec ?? null,
        qualityTier: hit.qualityTier ?? null,
        qualityLabel: hit.qualityLabel ?? null,
        qualityResolved: hit.qualityResolved ?? false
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
