import { useEffect, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useKeepAwake } from 'expo-keep-awake';
import * as ScreenOrientation from 'expo-screen-orientation';
import { useEventListener } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { ChevronLeft, ListVideo, MoonStar, RefreshCw, VolumeX } from 'lucide-react-native';

import { autoSwitchDecision } from '@core/line-switch.js';
import { MATCH_DURATION_MS, ts } from '@core/engine.js';
import { teamName } from '@data/index.js';

import { usePlayerStore } from '@/state/player';
import { usePrefs } from '@/state/prefs';
import { StopLossBanner } from '@/components/StopLossBanner';
import { useStopLossPrompt } from '@/lib/useStopLoss';
import { useNow } from '@/lib/useNow';
import { useReduceMotion } from '@/lib/useReduceMotion';
import { durations } from '@/ui/motion';
import { colors, fontSize, radius, spacing, weight } from '@/ui/theme';
import type { Match } from '@/types';
import type { StreamLine } from '@/data/useLiveSources';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MUTED_KEY = 'nightowl:player:muted:v1';

export default function PlayerScreen() {
  const router = useRouter();
  const session = usePlayerStore(state => state.session);
  const setActive = usePlayerStore(state => state.setActive);

  if (!session) {
    return <EmptyPlayer onBack={() => router.back()} message="没有可播放的线路" />;
  }

  const lines = session.lines.filter(line => line.isDirect && line.url);
  const active =
    lines.find(line => line.id === session.activeId) ?? lines[0] ?? null;

  if (!active) {
    return <EmptyPlayer onBack={() => router.back()} message="当前线路不是原生可播放格式" />;
  }

  return (
    <PlayerView
      key={session.match.id}
      match={session.match}
      lines={lines}
      active={active}
      onSelect={setActive}
      onBack={() => router.back()}
    />
  );
}

const SLEEP_PRESETS = [0, 30, 60, 'end'] as const;
type SleepPreset = (typeof SLEEP_PRESETS)[number];
const SLEEP_END_BUFFER_MS = 5 * 60 * 1000;

function PlayerView({
  match,
  lines,
  active,
  onSelect,
  onBack,
}: {
  match: Match;
  lines: StreamLine[];
  active: StreamLine;
  onSelect: (id: string) => void;
  onBack: () => void;
}) {
  const insets = useSafeAreaInsets();
  const prefs = usePrefs();
  const now = useNow(30_000);
  const [panelOpen, setPanelOpen] = useState(false);
  // panelOpen 要在 useStopLossPrompt 之前声明（TDZ）。面板展开时横幅不渲染（见下方
  // `!panelOpen ? <StopLossBanner/>`），所以此时必须阻止消费「今晚已提示」的状态 ——
  // 否则用户在全屏面板里根本看不到提醒，额度却被永久用掉了。
  const stopLoss = useStopLossPrompt(match, prefs, now, true, panelOpen);
  const [notice, setNotice] = useState<string | null>(null);
  const [sleepPreset, setSleepPreset] = useState<SleepPreset>(0);
  const [sleepDeadline, setSleepDeadline] = useState<number | null>(null);
  const [sleepTick, setSleepTick] = useState<number>(() => Date.now());
  const [hudVisible, setHudVisible] = useState(true);
  const [muted, setMuted] = useState(true);
  const hudOpacity = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotion();
  const attemptsRef = useRef(0);
  const mutedRef = useRef(true);
  const firstSourceRef = useRef(true);
  const replaceSeqRef = useRef(0);
  const replaceChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastGoodIdRef = useRef(active.id);
  const stateRef = useRef({ lines, activeId: active.id });
  stateRef.current = { lines, activeId: active.id };

  useKeepAwake();

  useEffect(() => {
    const target = hudVisible || panelOpen ? 1 : 0;
    if (reduceMotion) {
      hudOpacity.setValue(target);
      return;
    }
    Animated.timing(hudOpacity, {
      toValue: target,
      duration: durations.base,
      useNativeDriver: true,
    }).start();
  }, [hudVisible, panelOpen, hudOpacity, reduceMotion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: active.id 是切场触发器；换场后重新计时 HUD 自动隐藏
  useEffect(() => {
    if (!hudVisible || panelOpen) return undefined;
    const timer = setTimeout(() => setHudVisible(false), 4000);
    return () => clearTimeout(timer);
  }, [hudVisible, panelOpen, active.id]);

  // 选线面板打开时，Android 返回键先关面板而不是直接退出播放页
  useEffect(() => {
    if (!panelOpen) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setPanelOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [panelOpen]);

  const initialSourceRef = useRef({
    uri: active.url,
    headers: { 'User-Agent': USER_AGENT },
    contentType: (active.kind === 'm3u8' ? 'hls' : undefined) as 'hls' | undefined,
  });

  const player = useVideoPlayer(
    initialSourceRef.current,
    instance => {
      instance.loop = false;
      // 夜间首次起播默认静音；用户显式选择过的偏好在下面异步恢复。
      instance.muted = true;
      instance.play();
    }
  );

  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(MUTED_KEY)
      .then(value => {
        if (!alive) return;
        if (value === 'false') {
          setMuted(false);
        }
      })
      .catch(() => {
        /* 读不到偏好时保持安全的静音默认值 */
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    mutedRef.current = muted;
    player.muted = muted;
  }, [muted, player]);

  useEffect(() => {
    if (firstSourceRef.current) {
      firstSourceRef.current = false;
      lastGoodIdRef.current = active.id;
      return undefined;
    }
    let alive = true;
    const seq = ++replaceSeqRef.current;
    const run = async () => {
      // 串行化换源：快速连续切线时旧请求先排队，轮到自己时若已被新选择取代就直接放弃，
      // 避免旧请求后完成把原生播放源覆盖回旧线路。
      await replaceChainRef.current.catch(() => {});
      if (!alive || seq !== replaceSeqRef.current) return;
      try {
        // 原生控制面板静音不经过 React state：换线前先采纳播放器真实静音态，
        // 否则 mutedRef 停在旧值，replaceAsync 后会把用户静音强制恢复成外放
        if (player.muted !== mutedRef.current) {
          mutedRef.current = player.muted;
          setMuted(player.muted);
        }
        await player.replaceAsync({
          uri: active.url,
          headers: { 'User-Agent': USER_AGENT },
          contentType: active.kind === 'm3u8' ? 'hls' : undefined,
        });
        if (!alive || seq !== replaceSeqRef.current) return;
        lastGoodIdRef.current = active.id;
        // 自动换线不能把夜间静音重置为外放。
        player.muted = mutedRef.current;
        player.play();
      } catch {
        if (!alive || seq !== replaceSeqRef.current) return;
        setNotice('换线失败，请选择其他线路');
        setPanelOpen(true);
        const prev = lastGoodIdRef.current;
        if (prev && prev !== active.id) onSelect(prev);
      }
    };
    const pending = run();
    replaceChainRef.current = pending;
    return () => {
      alive = false;
    };
  }, [player, active.url, active.kind, active.id, onSelect]);

  useEffect(() => {
    ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE).catch(() => {});
    return () => {
      ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEventListener(player, 'statusChange', ({ status }) => {
    if (status !== 'error') return;
    const current = stateRef.current;
    const decision = autoSwitchDecision({
      lines: current.lines,
      activeId: current.activeId,
      attempts: attemptsRef.current,
      maxAttempts: 2,
    }) as { switch: boolean; line?: StreamLine; reason?: string };

    if (decision.switch && decision.line) {
      attemptsRef.current += 1;
      setNotice(`线路异常，已切换到 ${decision.line.name}`);
      onSelect(decision.line.id);
    } else {
      setNotice('线路不可用，请选择其他线路或返回官方入口');
      setPanelOpen(true);
    }
  });

  const selectLine = (id: string) => {
    attemptsRef.current = 0;
    setPanelOpen(false);
    onSelect(id);
  };

  useEffect(() => {
    if (!sleepDeadline) return undefined;
    setSleepTick(Date.now());
    const id = setInterval(() => {
      const current = Date.now();
      setSleepTick(current);
      if (current >= sleepDeadline) {
        setSleepDeadline(null);
        setSleepPreset(0);
        try {
          player.pause();
        } catch {}
        setMuted(true);
        setNotice('睡眠定时已到：已暂停播放，晚安');
      }
    }, 1000);
    return () => clearInterval(id);
  }, [sleepDeadline, player]);

  const cycleSleepTimer = () => {
    const idx = SLEEP_PRESETS.indexOf(sleepPreset);
    let nextPreset: SleepPreset = 0;
    let deadline: number | null = null;
    for (let step = 1; step <= SLEEP_PRESETS.length; step++) {
      const candidate = SLEEP_PRESETS[(idx + step) % SLEEP_PRESETS.length];
      let candidateDeadline: number | null = null;
      if (candidate === 'end') {
        const kick = ts(match.t);
        if (Number.isFinite(kick)) {
          const end = kick + MATCH_DURATION_MS + SLEEP_END_BUFFER_MS;
          if (end > Date.now()) candidateDeadline = end;
        }
      } else if (candidate > 0) {
        candidateDeadline = Date.now() + candidate * 60_000;
      }
      if (candidate === 0 || candidateDeadline != null) {
        nextPreset = candidate;
        deadline = candidateDeadline;
        break;
      }
    }
    setSleepPreset(nextPreset);
    if (nextPreset === 0) {
      setSleepDeadline(null);
      setNotice('已关闭睡眠定时');
    } else {
      setSleepTick(Date.now());
      setSleepDeadline(deadline);
      setNotice(
        nextPreset === 'end'
          ? '已设睡眠定时：本场完赛后 5 分钟自动暂停'
          : `已设睡眠定时：${nextPreset} 分钟后自动暂停`
      );
    }
    setHudVisible(true);
  };

  const sleepLeftText = sleepDeadline
    ? (() => {
        const s = Math.max(0, Math.ceil((sleepDeadline - sleepTick) / 1000));
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      })()
    : null;

  return (
    <View
      style={styles.root}
      onTouchStart={() => {
        if (!hudVisible) setHudVisible(true);
      }}
    >
      <StatusBar hidden />
      <VideoView
        player={player}
        style={styles.video}
        nativeControls
        contentFit="contain"
        fullscreenOptions={{ enable: true }}
        allowsPictureInPicture
      />

      <Animated.View
        pointerEvents={hudVisible || panelOpen ? 'box-none' : 'none'}
        style={[
          styles.topBar,
          { top: insets.top + spacing.sm, opacity: hudOpacity },
        ]}
      >
        <Pressable onPress={onBack} style={styles.topButton} hitSlop={2} accessibilityLabel="返回">
          <ChevronLeft size={20} color={colors.text} />
        </Pressable>
        <View style={styles.titlePill}>
          <View style={styles.liveDot} />
          <Text style={styles.title} numberOfLines={1}>
            {teamName(match.h)} vs {teamName(match.a)} · {active.name}
            {sleepLeftText ? ` · ⏱ ${sleepLeftText}` : ''}
          </Text>
        </View>
        <Pressable
          onPress={cycleSleepTimer}
          style={[styles.sleepButton, Boolean(sleepLeftText) && styles.sleepButtonOn]}
          accessibilityRole="button"
          accessibilityLabel={
            sleepLeftText ? `睡眠定时剩余 ${sleepLeftText}，点击切换` : '开启睡眠定时'
          }
        >
          <MoonStar size={16} color={sleepLeftText ? colors.accent : colors.text} />
        </Pressable>
        <Pressable
          onPress={() => {
            setHudVisible(true);
            setPanelOpen(value => !value);
          }}
          style={styles.topButton}
          hitSlop={2}
          accessibilityLabel="选择线路"
        >
          <ListVideo size={18} color={colors.text} />
        </Pressable>
      </Animated.View>

      {notice ? (
        <View style={[styles.notice, { bottom: insets.bottom + 96 }]}>
          <RefreshCw size={14} color={colors.accent} />
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}

      {muted && hudVisible ? (
        <Pressable
          onPress={() => {
            setMuted(false);
            void AsyncStorage.setItem(MUTED_KEY, 'false');
            setHudVisible(true);
          }}
          accessibilityRole="button"
          accessibilityLabel="开启声音"
          style={[styles.mutePrompt, { bottom: insets.bottom + 60 }]}
        >
          <VolumeX size={15} color={colors.accent} />
          <Text style={styles.mutePromptText}>点击开启声音</Text>
        </Pressable>
      ) : null}

      {panelOpen ? (
        <View
          style={[
            styles.panel,
            {
              paddingBottom: insets.bottom + spacing.md,
              maxHeight: 260,
            },
          ]}
        >
          <View style={styles.panelHeader}>
            <Text style={styles.panelTitle}>切换线路</Text>
            <Text style={styles.panelHint}>{lines.length} 条可播放</Text>
          </View>
          <ScrollView showsVerticalScrollIndicator={false}>
            {lines.map(line => {
              const selected = line.id === active.id;
              return (
                <Pressable
                  key={line.id}
                  onPress={() => selectLine(line.id)}
                  style={({ pressed }) => [
                    styles.lineRow,
                    selected && styles.lineRowActive,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={styles.lineText}>
                    <Text style={styles.lineName} numberOfLines={1}>
                      {line.name}
                    </Text>
                    <Text style={styles.lineMeta}>
                      {line.kind === 'm3u8' ? 'HLS 直链' : line.kind.toUpperCase()}
                    </Text>
                  </View>
                  {selected ? <Text style={styles.current}>当前</Text> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {/* 播放器是独立路由：首页/详情的止损提示在这里看不到，必须在播放页再挂一次。 */}
      {!panelOpen ? (
        <StopLossBanner
          context={stopLoss.context}
          notice={stopLoss.notice}
          onSnooze={stopLoss.snooze}
          onIgnore={stopLoss.ignore}
          onSleep={() => {
            if (stopLoss.sleep()) {
              player.pause();
              setNotice('已停止播放，明早补看');
            }
          }}
        />
      ) : null}
    </View>
  );
}

function EmptyPlayer({ onBack, message }: { onBack: () => void; message: string }) {
  return (
    <View style={styles.emptyRoot}>
      <StatusBar style="light" />
      <Text style={styles.emptyText}>{message}</Text>
      <Pressable onPress={onBack} style={styles.emptyButton}>
        <ChevronLeft size={16} color={colors.accentInk} />
        <Text style={styles.emptyButtonText}>返回</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  video: { flex: 1 },
  topBar: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  topButton: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(11,14,21,0.72)',
    borderWidth: 1,
    borderColor: colors.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sleepButton: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(11,14,21,0.72)',
    borderWidth: 1,
    borderColor: colors.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sleepButtonOn: {
    borderColor: colors.accent,
    backgroundColor: colors.goldSoft,
  },
  titlePill: {
    flex: 1,
    height: 34,
    maxWidth: 340,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(11,14,21,0.78)',
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.live,
  },
  title: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title, flexShrink: 1 },
  notice: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(11,14,21,0.9)',
    borderWidth: 1,
    borderColor: colors.control,
  },
  noticeText: { color: colors.textSecondary, fontSize: fontSize.xs },
  mutePrompt: {
    position: 'absolute',
    alignSelf: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(11,14,21,0.9)',
    borderWidth: 1,
    borderColor: colors.control,
  },
  mutePromptText: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(15,19,28,0.98)',
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  panelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  panelTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: weight.title },
  panelHint: { color: colors.textFaint, fontSize: fontSize.xs },
  lineRow: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.hairline,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.control,
  },
  lineRowActive: { backgroundColor: colors.goldSoft },
  lineText: { flex: 1, gap: 2 },
  lineName: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title },
  lineMeta: { color: colors.textFaint, fontSize: fontSize.xs },
  current: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  pressed: { opacity: 0.75 },
  emptyRoot: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
    padding: spacing.xl,
  },
  emptyText: { color: colors.textSecondary, fontSize: fontSize.base },
  emptyButton: {
    height: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  emptyButtonText: { color: colors.accentInk, fontSize: fontSize.md, fontWeight: weight.title },
});
