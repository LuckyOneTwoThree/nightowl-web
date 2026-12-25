import { useCallback, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  ignoreStopLoss,
  markStopLossPrompted,
  shouldStopLossPrompt,
  sleepStopLoss,
  snoozeStopLoss,
  stopLossNightKey,
} from '@core/stop-loss.js';
import { sleepProfileFromPrefs } from '@core/sleep.js';
import type { Match } from '@/types';
import type { Prefs } from '@/state/prefs';
import { useWatchLaterStore } from '@/state/queue';

const KEY = 'nightowl:stopLoss:v1';
const MAX_NIGHTS = 14;

function pruneStates(states: Record<string, NightState>): Record<string, NightState> {
  const keys = Object.keys(states).sort();
  if (keys.length <= MAX_NIGHTS) return states;
  const kept = keys.slice(-MAX_NIGHTS);
  const next: Record<string, NightState> = {};
  for (const key of kept) next[key] = states[key];
  return next;
}

type NightState = {
  status: string;
  snoozeUntil: number;
  snoozeCount: number;
};

type StopLossContext = {
  night: string;
  ledger: any;
  match: Match;
};

type SleepPrefs = Pick<
  Prefs,
  'sleepEnabled' | 'sleepWakeTime' | 'sleepWeekendEnabled' | 'sleepWeekendWakeTime' | 'sleepMinHours'
>;

export function useStopLossPrompt(
  match: Match | null,
  prefs: SleepPrefs,
  now: number,
  enabled = true,
  /**
   * 视线被浮层挡住时为 true：既不弹、也不消费「今晚已提示」的状态。
   *
   * 桌面端此前只在消费侧漏了早晨摘要一项，横幅就再也没出现过 —— 因为
   * `markStopLossPrompted` 是不可逆的终态，而一夜只有一次提醒。
   * 手机上「观看入口」是原生 Modal（永远盖在上面）、播放器面板展开时也不渲染横幅，
   * 这两种情况都必须先拦住，否则用户在完全没看见的情况下就把今晚的止损额度用掉了。
   */
  blocked = false
) {
  const [states, setStates] = useState<Record<string, NightState>>({});
  const statesRef = useRef(states);
  statesRef.current = states;
  const [loaded, setLoaded] = useState(false);
  const hasLoadedRef = useRef(false);
  const [context, setContext] = useState<StopLossContext | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const addWatchLater = useWatchLaterStore(state => state.add);
  const markWatchLaterWatched = useWatchLaterStore(state => state.markWatched);

  const writeState = useCallback((night: string, state: NightState) => {
    const next = pruneStates({ ...statesRef.current, [night]: state });
    statesRef.current = next;
    setStates(next);
    void AsyncStorage.setItem(KEY, JSON.stringify(next)).catch(() => {});
  }, []);

  // 切场收起上一场的卡片，避免旧场次提示覆盖新场次。
  // biome-ignore lint/correctness/useExhaustiveDependencies: match?.id 是切场重置触发器
  useEffect(() => {
    setContext(null);
    setNotice(null);
  }, [match?.id]);

  useEffect(() => {
    if (enabled) return;
    setContext(null);
    setNotice(null);
  }, [enabled]);

  // 首次挂载读取 + 后续重新聚焦（enabled 由 false→true）同步一次持久化状态，
  // 避免首页与比赛详情各自持有的 hook 之间状态漂移；同时避免挂载期双读与 loaded 抖动。
  useEffect(() => {
    if (!enabled && hasLoadedRef.current) return;
    let alive = true;
    AsyncStorage.getItem(KEY)
      .then(raw => {
        if (!alive || !raw) return;
        const saved = JSON.parse(raw) as Record<string, NightState>;
        if (saved && typeof saved === 'object') {
          const pruned = pruneStates(saved);
          statesRef.current = pruned;
          setStates(pruned);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (alive) {
          hasLoadedRef.current = true;
          setLoaded(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [enabled]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: prefs 字段级依赖——只在睡眠相关设置变化时重新评估，避免无关偏好变更触发提示
  useEffect(() => {
    if (!enabled || blocked || !loaded || !match || !prefs.sleepEnabled || context) return;
    const night = stopLossNightKey(match);
    if (!night) return;
    const prompt = shouldStopLossPrompt(match, sleepProfileFromPrefs(prefs), now, states[night] as any);
    if (!prompt) return;
    setContext({ ...prompt, match } as StopLossContext);
    setNotice(null);
    writeState(night, markStopLossPrompted(states[night] as any) as NightState);
  }, [
    enabled,
    blocked,
    loaded,
    match,
    prefs.sleepEnabled,
    prefs.sleepWakeTime,
    prefs.sleepWeekendEnabled,
    prefs.sleepWeekendWakeTime,
    prefs.sleepMinHours,
    now,
    states,
    context,
    writeState,
  ]);

  useEffect(() => {
    if (!context) return;
    if (now > context.ledger.endTs) {
      setContext(null);
      setNotice(null);
    }
  }, [now, context]);

  const sleep = useCallback(() => {
    if (!context) return false;
    const result = addWatchLater(context.match);
    if (!result?.ok) {
      setNotice(
        result?.reason === 'full'
          ? '补看队列已满，请先在「我的 → 明早补看」移除旧条目'
          : '加入补看失败'
      );
      return false;
    }
    writeState(context.night, sleepStopLoss(statesRef.current[context.night]) as NightState);
    setContext(null);
    setNotice(null);
    return true;
  }, [context, addWatchLater, writeState]);

  const snooze = useCallback(() => {
    if (!context) return;
    writeState(context.night, snoozeStopLoss(statesRef.current[context.night]) as NightState);
    setContext(null);
    setNotice(null);
  }, [context, writeState]);

  const ignore = useCallback(() => {
    if (!context) return;
    markWatchLaterWatched(context.match.id);
    writeState(context.night, ignoreStopLoss(statesRef.current[context.night]) as NightState);
    setContext(null);
    setNotice(null);
  }, [context, markWatchLaterWatched, writeState]);

  return { context, notice, sleep, snooze, ignore };
}
