/**
 * 防剧透的唯一视图模型
 *
 * 比分可见性不是某一个页面的局部判断，而是「当前夜猫日 + 已完赛 + 未揭晓」的
 * 共享事实。此前的实现把这段判断复制到 WatchSheet、积分榜、球队页和比赛统计里，
 * 每漏一处就能从聚合数据（积分、净胜球、近况、赛季攻防）反推出赛果。
 *
 * 约定：
 *   · desktop 的 revealed 是 Set；mobile store 的 revealedIds 是对象；
 *   · 这里同时兼容 Set / Array / object，调用方不再各自写 has。
 *   · 排除「当前夜猫日 + 前一夜猫日」已完赛但未揭晓的场次，覆盖 06:00 后的
 *     晨间补看窗口；不扩大到整季历史，历史视图仍由各统计函数自己的 cutoffTs 控制。
 */

import { isFinished, nightOf, owlDay } from './engine.js';

export function hasRevealed(revealed, id) {
  if (!revealed || !id) return false;
  if (typeof revealed.has === 'function') return revealed.has(id);
  if (Array.isArray(revealed)) return revealed.includes(id);
  return !!revealed[id];
}

/** 比分是否允许显示：关掉防剧透，或该场已经揭晓 */
export function isScoreVisible(spoilerFree, revealed) {
  return !spoilerFree || !!revealed;
}

/**
 * 这场现在是否要藏比分（防剧透开、且尚未揭晓）
 *
 * 存在的理由：这条判断此前在 8 个组件里各写一遍（MatchRow / MatchCanvas /
 * LiveMatchPanel / RecapTimeline / HighlightsPanel / PlayerStage ×2 / ScoreText），
 * 每处都写成 `spoilerFree && !revealed`。规则一旦要改（比如「进行中且未揭晓也藏」），
 * 漏改一处就是一条能从比分反推出赛果的缝。名字也统一成正向问题，读起来不用二次取反。
 */
export function shouldHideScore(spoilerFree, revealed) {
  return !isScoreVisible(spoilerFree, revealed);
}

/** 直播比分只在允许显示时返回，供 WatchSheet 等入口复用；不改变调用方状态。 */
export function liveScoreForDisplay(score, spoilerFree, revealed) {
  return isScoreVisible(spoilerFree, revealed) ? score : null;
}

/**
 * 当前夜猫日与前一夜猫日、已完赛但尚未揭晓的场次 ID 集合。
 *
 * 06:00 后 nightOf 滚到当天，昨夜凌晨完赛的场次 owlDay 仍是前一天；只排除
 * 当前夜猫日会让晨间补看窗口的排除集变空。这里固定覆盖两个夜猫日，既堵住
 * 06:00–23:59 的盲区，也不把整季历史都隐藏掉。
 *
 * @param {Array} fixtures 全量赛程（必须走 getFixtures()）
 * @param {number} nowTs 当前时间
 * @param {boolean} spoilerFree 是否开启防剧透
 * @param {Set|Array|Object} revealed 已揭晓集合
 */
export function unrevealedTonightIds(fixtures, nowTs, spoilerFree, revealed) {
  const out = new Set();
  if (!spoilerFree) return out;
  const nights = new Set([nightOf(nowTs), nightOf(nowTs - 86400000)]);
  for (const m of fixtures || []) {
    if (!m || !m.id || !m.sc) continue;
    if (!isFinished(m)) continue;
    if (!nights.has(owlDay(m.t))) continue;
    if (hasRevealed(revealed, m.id)) continue;
    out.add(m.id);
  }
  return out;
}

export const WATCH_HINT_LEVEL = Object.freeze({
  HIGH: 'high',
  NORMAL: 'normal',
  LOW: 'low',
});

/**
 * Spoiler-free post-match watchability hint derived purely from total goals
 * and match rating (`ev.star`), intentionally merging 0-0 and low-star 1-goal
 * matches into `'low'` so users cannot reverse-infer exact scorelines.
 */
export function completedWatchHint(match, ev = null) {
  if (!match || match.st !== 'done' || typeof match.sc !== 'string') return null;
  const parsed = match.sc.trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
  if (!parsed) return null;

  const totalGoals = Number(parsed[1]) + Number(parsed[2]);
  const star = Number.isFinite(ev?.star) ? ev.star : 0;
  const followed = !!ev?.isFollowed;

  if (totalGoals >= 3 || (totalGoals === 2 && star >= 3)) {
    return {
      level: WATCH_HINT_LEVEL.HIGH,
      label: '推荐先看集锦',
      shortLabel: '推荐集锦',
    };
  }
  if (totalGoals === 0 || (totalGoals === 1 && !followed && star < 2)) {
    return {
      level: WATCH_HINT_LEVEL.LOW,
      label: '场面平淡 · 可直接揭晓',
      shortLabel: '场面平淡',
    };
  }
  return {
    level: WATCH_HINT_LEVEL.NORMAL,
    label: '常规场面 · 按需补看',
    shortLabel: '按需补看',
  };
}
