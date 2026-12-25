/**
 * 「明早补看」队列 · 桌面 / 手机共用纯函数
 *
 * 只保存比赛 ID、所属夜晚、加入时间与状态；不保存比分，避免本地缓存绕过防剧透。
 * 队列最多 10 条、保留 7 天；重复加入幂等；已看/移除后不再出现在待看列表。
 */

import { owlDay } from './engine.js';
import { clampTimestamp } from './sync-clock.js';

export const WATCH_LATER_LIMIT = 10;
export const WATCH_LATER_TTL_MS = 7 * 24 * 3600000;

export const WATCH_LATER_STATUS = Object.freeze({
  PENDING: 'pending',
  WATCHED: 'watched'
});

function isItem(value) {
  return (
    value &&
    typeof value.id === 'string' &&
    value.id &&
    Number.isFinite(value.addedAt) &&
    (value.status === WATCH_LATER_STATUS.PENDING || value.status === WATCH_LATER_STATUS.WATCHED)
  );
}

export function normalizeQueue(items, now = Date.now()) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!isItem(item) || item.addedAt < 0) continue;
    const addedAt = clampTimestamp(item.addedAt, now, -1);
    if (addedAt < 0 || now - addedAt > WATCH_LATER_TTL_MS) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({
      id: item.id,
      night: typeof item.night === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.night) ? item.night : '',
      addedAt,
      status: item.status,
      watchedAt:
        item.status === WATCH_LATER_STATUS.WATCHED
          ? clampTimestamp(item.watchedAt, now, null)
          : null
    });
  }
  const keep = new Set(
    [...out]
      .sort((a, b) => b.addedAt - a.addedAt)
      .slice(0, WATCH_LATER_LIMIT)
      .map(item => item.id)
  );
  return out.filter(item => keep.has(item.id));
}

/** 加入队列；重复加入幂等，满 10 条返回 full，不静默丢弃旧条目 */
export function addToQueue(items, match, now = Date.now()) {
  const queue = normalizeQueue(items, now);
  if (!match?.id) {
    return { ok: false, reason: 'invalid-match', queue, added: false };
  }
  if (queue.some(item => item.id === match.id)) {
    return { ok: true, reason: 'exists', queue, added: false };
  }
  const pendingCount = queue.filter(item => item.status === WATCH_LATER_STATUS.PENDING).length;
  if (pendingCount >= WATCH_LATER_LIMIT) {
    return { ok: false, reason: 'full', queue, added: false };
  }
  // 已看条目留给后续摘要，但不能永久占住新条目的名额；队列满时先淘汰最旧的已看项。
  let base = queue;
  if (base.length >= WATCH_LATER_LIMIT) {
    const oldestWatched = base
      .filter(item => item.status === WATCH_LATER_STATUS.WATCHED)
      .sort((a, b) => a.addedAt - b.addedAt)[0];
    if (!oldestWatched) return { ok: false, reason: 'full', queue, added: false };
    base = base.filter(item => item.id !== oldestWatched.id);
  }
  const night =
    !match.tbd && typeof match.t === 'string' && match.t.includes('T') ? owlDay(match.t) : '';
  return {
    ok: true,
    reason: 'added',
    added: true,
    queue: [
      ...base,
      {
        id: match.id,
        night,
        addedAt: now,
        status: WATCH_LATER_STATUS.PENDING,
        watchedAt: null
      }
    ]
  };
}

export function removeFromQueue(items, id, now = Date.now()) {
  return normalizeQueue(items, now).filter(item => item.id !== id);
}

export function markQueueWatched(items, id, now = Date.now()) {
  return normalizeQueue(items, now).map(item =>
    item.id === id ? { ...item, status: WATCH_LATER_STATUS.WATCHED, watchedAt: now } : item
  );
}

export function pendingQueue(items, now = Date.now()) {
  return normalizeQueue(items, now)
    .filter(item => item.status === WATCH_LATER_STATUS.PENDING)
    .sort((a, b) => a.addedAt - b.addedAt);
}

/**
 * 某个比赛在补看队列中的状态。
 *
 * none     -> 尚未加入
 * pending  -> 待补看（显示「已入补看 · 取消」）
 * watched  -> 已看过（显示「已看过 · 重新补看」）
 *
 * 不能只用 pendingQueue 判断：已看条目仍占一个队列位置，也需要可逆入口。
 */
export function queueStatusOf(items, id, now = Date.now()) {
  if (!id) return 'none';
  const item = normalizeQueue(items, now).find(entry => entry.id === id);
  return item?.status || 'none';
}

/**
 * 补看按钮的统一状态机：未加入 -> 加入；待看 -> 移出；已看 -> 恢复待看。
 * 队列满时不静默丢弃任何条目。
 */
export function toggleQueue(items, match, now = Date.now()) {
  if (!match?.id) {
    return { ok: false, reason: 'invalid-match', action: 'invalid', state: 'none', queue: normalizeQueue(items, now) };
  }
  const queue = normalizeQueue(items, now);
  const status = queueStatusOf(queue, match.id, now);

  if (status === WATCH_LATER_STATUS.PENDING) {
    return {
      ok: true,
      action: 'removed',
      state: 'none',
      queue: removeFromQueue(queue, match.id, now)
    };
  }

  if (status === WATCH_LATER_STATUS.WATCHED) {
    const night =
      !match.tbd && typeof match.t === 'string' && match.t.includes('T') ? owlDay(match.t) : '';
    return {
      ok: true,
      action: 'restored',
      state: 'pending',
      queue: queue.map(item =>
        item.id === match.id
          ? {
              ...item,
              status: WATCH_LATER_STATUS.PENDING,
              addedAt: now,
              watchedAt: null,
              night: match.tbd ? '' : night || item.night
            }
          : item
      )
    };
  }

  const result = addToQueue(queue, match, now);
  return {
    ...result,
    action: result.added ? 'added' : result.reason || 'exists',
    state: result.added ? 'pending' : 'none'
  };
}

/** 队列展示 DTO：去掉明文比分，只保留展示所需的脱敏字段 */
function sanitizeQueueMatch(match) {
  if (!match) return null;
  const { sc, ...safe } = match;
  return safe;
}

/**
 * 队列展示：匹配本地 fixtures；默认只列待看，管理视图可用 includeWatched 把已看也列出来。
 * 不返回比分（match 为脱敏副本，去掉 sc；需要比分的揭晓视图自行按 id 查完整 fixtures）。
 */
export function queueWithMatches(items, fixtures, now = Date.now(), options = {}) {
  const source = options.includeWatched
    ? normalizeQueue(items, now).sort((a, b) => a.addedAt - b.addedAt)
    : pendingQueue(items, now);
  const map = new Map((fixtures || []).map(m => [m.id, m]));
  return source.map(item => {
    const match = map.get(item.id) || null;
    const liveNight =
      match && !match.tbd && typeof match.t === 'string' && match.t.includes('T')
        ? owlDay(match.t)
        : match?.tbd
          ? ''
          : item.night;
    return {
      item: liveNight !== item.night ? { ...item, night: liveNight } : item,
      match: sanitizeQueueMatch(match)
    };
  });
}
