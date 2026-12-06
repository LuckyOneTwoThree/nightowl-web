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

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TTL_MS = 60 * 1000;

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

/** 探测单条直链；返回 { ok, reason }，超时返回 ok:null（未知，不误判） */
export async function probeLine(url, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchFn = fetch } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: ac.signal
    });
    // 索引必须读到内容才能确认是 HLS（只看状态码会把 200 的错误页当可用）
    const text = await res.text();
    await res.body?.cancel?.().catch(() => {});
    const isHls = /#EXTM3U/i.test(text.slice(0, 256));
    return {
      ok: res.ok && isHls,
      reason: !res.ok ? `HTTP ${res.status}` : (isHls ? null : '非 HLS 索引')
    };
  } catch (err) {
    const aborted = err?.name === 'AbortError' || /abort/i.test(err?.message || '');
    return { ok: null, reason: aborted ? 'timeout' : (err?.message || 'network') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 并发探测多条线路（有并发上限与缓存）
 * @returns {Map<string, {ok:boolean|null, reason:string|null}>} url -> 结果
 */
export async function probeLines(
  urls,
  { timeoutMs = DEFAULT_TIMEOUT_MS, concurrency = DEFAULT_CONCURRENCY, ttlMs = DEFAULT_TTL_MS, fetchFn = fetch, now = Date.now() } = {}
) {
  const unique = [...new Set((urls || []).filter(u => typeof u === 'string' && u))];
  const out = new Map();
  const todo = [];

  for (const url of unique) {
    const hit = cachedResult(url, now, ttlMs);
    if (hit) {
      out.set(url, { ok: hit.ok, reason: hit.reason });
    } else {
      todo.push(url);
    }
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
    while (cursor < todo.length) {
      const url = todo[cursor++];
      const result = await probeLine(url, { timeoutMs, fetchFn });
      out.set(url, result);
      if (result.ok !== null) {
        cache.set(url, { at: Date.now(), ok: result.ok, reason: result.reason });
      }
    }
  });
  await Promise.all(workers);
  return out;
}
