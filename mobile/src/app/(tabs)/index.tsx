import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { Image } from 'expo-image';
import {
  Bookmark,
  ChevronRight,
  MoonStar,
  Search,
  Sparkles,
  TriangleAlert,
} from 'lucide-react-native';

import { getFixtures, leagueName, storylines, teamColor, teamName } from '@data/index.js';
import {
  computeReplayPicks,
  computeTonight,
  evalOne,
  groupTonight,
  heroDisplayTier,
  heroTier,
  nightHeadline,
  sameNightLighterPicks,
  stateOf,
} from '@core/owl.js';
import { queueStatusOf } from '@core/queue.js';
import { unrevealedTonightIds } from '@core/reveal.js';
import { countdown as engineCountdown, owlIndex, PRODUCT_WEIGHTS, sleepTier, ts } from '@core/engine.js';
import { decisionStrip } from '@core/decision-strip.js';
import { formatSleepHours, sleepLedger } from '@core/sleep.js';
import {
  bjClock,
  bjDate,
  datePart,
  hm,
  humanCountdownShort,
  liveMinute,
  weekdayOf,
  zhDate,
} from '@core/format.js';
import { narrativeOf } from '@core/narrative.js';
import { syncNow } from '@/data/sync/run';
import { useSyncState } from '@/data/sync/useSync';
import { freshnessOf } from '@/data/fixtures';
import { impactFeedback } from '@/lib/feedback';
import { animateLayout } from '@/lib/layoutAnimation';
import { useNow } from '@/lib/useNow';
import { useAppStore, useDataRev, useMatchRevealed } from '@/state/app';
import { usePrefs, usePrefsStore } from '@/state/prefs';
import { useWatchLaterStore } from '@/state/queue';
import { toast } from '@/state/toast';
import { SleepNote } from '@/ui/SleepNote';
import { StopLossBanner } from '@/components/StopLossBanner';
import { useStopLossPrompt } from '@/lib/useStopLoss';
import { Button } from '@/ui/Button';
import { Card } from '@/ui/Card';
import { Chip } from '@/ui/Chip';
import { Crest } from '@/ui/Crest';
import { MatchRow } from '@/ui/MatchRow';
import { DecisionStrip } from '@/ui/DecisionStrip';
import { Screen } from '@/ui/Screen';
import { SectionHeader } from '@/ui/SectionHeader';
import { SleepBadge } from '@/ui/SleepBadge';
import { colors, fontSize, radius, spacing, withAlpha, weight } from '@/ui/theme';
import type { Entry, Match, Narrative, Tier } from '@/types';

type ReplayPick = Entry & { reason: string };
type FocalEntry = Omit<Entry, 'index'> & { index?: number };

export default function TonightScreen() {
  const router = useRouter();
  const prefs = usePrefs();
  const rev = useDataRev();
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, [])
  );
  const source = useAppStore(state => state.source);
  const revealedIds = useAppStore(state => state.revealedIds);
  const now = useNow(30_000, focused);
  const { syncing, quickSyncing, syncError } = useSyncState();
  const setPrefs = usePrefsStore(state => state.setPrefs);
  const [showFinished, setShowFinished] = useState(false);
  const [checking, setChecking] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const spoilerExcludedIds = useMemo(
    () => unrevealedTonightIds(getFixtures(), now, prefs.spoilerFree, revealedIds),
    [now, prefs.spoilerFree, revealedIds, rev]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const tonight = useMemo(
    () => computeTonight(now, prefs, { excludeIds: spoilerExcludedIds }),
    [now, prefs, rev, spoilerExcludedIds]
  ) as {
    night: string;
    slice: Match[];
    hero: Entry | null;
    extras: Entry[];
    focal: FocalEntry | null;
    minefieldIds: Set<string>;
    // 今夜状态计数（不是枚举）：hero 为 null 可能是全 tbd / 全完赛 / 比分未到 / 真无赛
    nightState: {
      total: number;
      live: number;
      upcoming: number;
      tbd: number;
      finished: number;
      pending: number;
    };
  };

  const hero = tonight.hero;
  const listSlice = useMemo(
    () => (hero ? tonight.slice.filter(match => match.id !== hero.m.id) : tonight.slice),
    [tonight.slice, hero]
  );
  const groups = useMemo(() => groupTonight(listSlice, now), [listSlice, now]) as {
    live: Match[];
    upcoming: Match[];
    finished: Match[];
  };
  const liveCount = groups.live.length + (hero && stateOf(hero.m, now) === 'live' ? 1 : 0);

  const watchLaterItems = useWatchLaterStore(state => state.items);
  const manualIds = useMemo(() => watchLaterItems.map(item => item.id), [watchLaterItems]);
  const manualIdSet = useMemo(() => new Set(manualIds), [manualIds]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const replay = useMemo(
    () =>
      computeReplayPicks(now, prefs, 3, {
        manualIds,
        excludeIds: spoilerExcludedIds,
      }) as ReplayPick[],
    [now, prefs, rev, manualIds, spoilerExcludedIds]
  );

  const isQuietTonight =
    !hero &&
    groups.live.length === 0 &&
    groups.upcoming.length === 0 &&
    groups.finished.length === 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const nextUpcoming = useMemo(() => {
    if (!isQuietTonight) return [] as Match[];
    const focalId = tonight.focal?.m.id;
    return getFixtures()
      .filter(
        m =>
          m.st === 'sched' &&
          !m.tbd &&
          ts(m.t) > now &&
          m.id !== focalId
      )
      .sort((a, b) => ts(a.t) - ts(b.t))
      .slice(0, 5);
  }, [isQuietTonight, tonight.focal, now, rev]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const fallbackReplays = useMemo(() => {
    if (replay.length > 0) return [] as ReplayPick[];
    const REPLAY_FALLBACK_WINDOW = 21 * 86_400_000;
    const all = getFixtures();
    const standingsCache = new Map();
    const candidates: Array<{ score: number; pick: ReplayPick }> = [];
    for (const m of all) {
      if (m.st !== 'done' || !m.sc) continue;
      const age = now - ts(m.t);
      if (age <= 0 || age > REPLAY_FALLBACK_WINDOW) continue;
      const evaluated = evalOne(m, prefs, now, {
        fixtures: all,
        standingsCache,
        excludeIds: spoilerExcludedIds,
      }) as {
        ev: Entry['ev'];
        index: number;
      };
      const isManual = manualIdSet.has(m.id);
      const isReplayFlag = Boolean(
        (evaluated.ev?.rec as { replay?: boolean } | undefined)?.replay
      );
      const isFollowed = evaluated.ev?.isFollowed === true;
      if (!isManual && !isFollowed && !isReplayFlag && (evaluated.ev?.star ?? 0) < 2) {
        continue;
      }
      // 防剧透下未揭晓场次不得用总进球生成 reason/排序/过滤（PRD FR-M1-04）。
      const hidden = prefs.spoilerFree && !revealedIds[m.id];
      const scMatch = hidden ? null : String(m.sc || '').trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
      const totalGoals = scMatch ? Number(scMatch[1]) + Number(scMatch[2]) : null;
      if (!hidden && totalGoals === 0 && !isManual && !isFollowed && !isReplayFlag) continue;
      const score =
        (isManual ? 100 : 0) +
        (isFollowed ? 30 : 0) +
        (isReplayFlag ? 15 : 0) +
        (!hidden && totalGoals !== null && totalGoals >= 3 ? 5 : 0) +
        (hidden && evaluated.ev?.rivalry ? 5 : 0) +
        evaluated.index;
      const reason = isManual
        ? '你的待看清单'
        : isFollowed
          ? '关注球队回顾'
          : isReplayFlag
            ? '值得补看'
            : !hidden && totalGoals !== null && totalGoals >= 3
              ? '场面开放'
              : evaluated.ev?.rivalry
                ? '德比看点'
                : '近期回看';
      candidates.push({
        score,
        pick: {
          m,
          ev: evaluated.ev,
          index: evaluated.index,
          reason,
        },
      });
    }
    return candidates
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(item => item.pick);
  }, [replay.length, now, prefs, rev, manualIdSet, spoilerExcludedIds, revealedIds]);

  const shownReplays = replay.length > 0 ? replay : fallbackReplays;
  const replaySectionTitle = replay.length > 0 ? '最近值得补看' : '近期精彩回顾';

  const heroNarrative = useMemo(
    () => (hero ? (narrativeOf(hero.m, hero.ev, storylines) as Narrative) : null),
    [hero]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const freshness = useMemo(
    () => freshnessOf(getFixtures(), now, source),
    [now, source, rev]
  );
  const pendingSplit = useMemo(() => {
    const stale = Number(freshness.stalePendingCount || 0);
    return { stale, recent: Math.max(0, freshness.pendingCount - stale) };
  }, [freshness]);
  const stopLoss = useStopLossPrompt(tonight.hero?.m ?? null, prefs, now, focused);

  // 首次睡眠价值预览：只在引导完成、尚未启用、也未跳过时出现一次。
  // 先给结论（看完还剩多少睡眠），再问是否启用，避免开口就要设置。
  const sleepPreview = useMemo(() => {
    if (!prefs.onboardingDone || prefs.sleepEnabled || prefs.sleepPromptDismissed) return null;
    const target = hero?.m ?? tonight.focal?.m ?? null;
    if (!target?.t) return null;
    const ledger = sleepLedger(target.t, {
      enabled: true,
      wakeTime: prefs.sleepWakeTime,
      weekendEnabled: prefs.sleepWeekendEnabled,
      weekendWakeTime: prefs.sleepWeekendWakeTime,
      minSleep: prefs.sleepMinHours,
    });
    if (!ledger.valid || !ledger.ready) return null;
    // 比赛已经结束就不再做「看完还剩多少」的预告。
    if ((ledger.endTs ?? 0) < now) return null;
    // 只带出原始值：sleepLedger 的联合返回里这些字段只存在于成功分支，
    // 直接透传会把 undefined 泄漏到 props 类型上。
    return {
      wakeClock: String(ledger.wakeClock ?? prefs.sleepWakeTime),
      remainingHours: Number(ledger.remainingHours ?? 0),
      overWake: ledger.overWake === true,
      belowFloor: ledger.belowFloor === true,
      minSleep: Number(ledger.profile?.minSleep ?? prefs.sleepMinHours),
    };
  }, [prefs, hero, tonight.focal, now]);

  const refresh = useCallback(async () => {
    try {
      await syncNow();
    } catch {
      // 同步失败时保留本地数据，错误由 syncError 展示
    }
  }, []);

  const pullRefresh = useCallback(() => {
    setChecking(true);
    setRefreshNote(null);
    void syncNow({ quick: true })
      .then(outcome => {
        if (outcome.busy) {
          setRefreshNote('后台同步中，稍后再试');
          return;
        }
        if (outcome.status === 'failed') {
          setRefreshNote('比分同步失败，沿用本地数据');
        } else if (outcome.status === 'partial_failure') {
          setRefreshNote(`已更新 ${outcome.changed} 场，部分来源失败`);
        } else if (outcome.status === 'updated') {
          setRefreshNote(`已更新 ${outcome.changed} 场比分`);
        } else if (outcome.status === 'not_needed') {
          setRefreshNote('暂无可检查的比分');
        } else {
          setRefreshNote('暂无比分更新');
        }
      })
      .catch(() => {
        setRefreshNote(null);
      })
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    if (!refreshNote) return undefined;
    const timer = setTimeout(() => setRefreshNote(null), 2400);
    return () => clearTimeout(timer);
  }, [refreshNote]);

  const openMatch = useCallback(
    (id: string) => router.push({ pathname: '/match/[id]', params: { id } }),
    [router]
  );

  const openHero = useCallback(() => {
    if (!hero) return;
    // 卡片主体只负责进入详情；直播播放由下面的独立 CTA 触发。
    router.push({ pathname: '/match/[id]', params: { id: hero.m.id } });
  }, [hero, router]);

  const openHeroWatch = useCallback(() => {
    if (!hero) return;
    router.push({ pathname: '/match/[id]', params: { id: hero.m.id, watch: '1' } });
  }, [hero, router]);

  const todayLabel = `${bjDate(now)} ${weekdayOf(bjDate(now))}`;

  return (
    <Screen
      scroll
      onRefresh={pullRefresh}
      refreshing={checking}
      overlay={
        <StopLossBanner
          context={stopLoss.context}
          notice={stopLoss.notice}
          onSleep={stopLoss.sleep}
          onSnooze={stopLoss.snooze}
          onIgnore={stopLoss.ignore}
        />
      }
    >
      <View style={styles.header}>
        <View style={styles.brandBlock}>
          <Image
            source={require('../../../assets/brand/logo.png')}
            style={styles.brandLogo}
            contentFit="cover"
            accessibilityLabel="夜猫看台"
          />
          <View style={styles.headerText}>
            <Text style={styles.brand}>夜猫看台</Text>
            <Text style={styles.subline}>
              {todayLabel} · {bjClock(now, false)} 北京
            </Text>
          </View>
        </View>
        <Pressable
          onPress={() => router.push('/search')}
          style={styles.iconButton}
          hitSlop={3}
          accessibilityLabel="搜索球队或比赛"
        >
          <Search size={18} color={colors.textSecondary} />
        </Pressable>
      </View>

      <View style={styles.contextRow}>
        {syncing || quickSyncing || checking ? (
          <ActivityIndicator size="small" color={colors.accent} />
        ) : (
          <View style={styles.contextDot} />
        )}
        <Text style={styles.contextText}>
          {syncing || quickSyncing
            ? '正在更新比分…'
            : checking
              ? '正在检查比分…'
              : refreshNote ??
                `今晚 ${tonight.slice.length} 场${
                  liveCount > 0 ? ` · ${liveCount} 场进行中` : ''
                }${
                  pendingSplit.recent > 0
                    ? ` · ${pendingSplit.recent} 场待录`
                    : pendingSplit.stale > 0
                      ? ` · ${pendingSplit.stale} 场上游缺分`
                      : ''
                }`}
        </Text>
      </View>

      {syncError ? (
        <View style={styles.errorBanner}>
          <TriangleAlert size={14} color={colors.warn} />
          <Text style={styles.errorText} numberOfLines={2}>
            {/* 用真实消息，不要硬编码「沿用本地数据」：
                partial_failure 时补丁其实已经落盘，「我的」页显示的也是真话，
                同一件事在一个 App 里不该有三种说法。 */}
            {syncError}
          </Text>
          <Pressable onPress={refresh} hitSlop={16}>
            <Text style={styles.errorAction}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {hero ? (
        <HeroCard
          hero={hero}
          narrative={heroNarrative}
          now={now}
          level={heroTier(hero.index) as 'highlight' | 'standard' | 'weak'}
          prefs={prefs}
          excludedIds={spoilerExcludedIds}
          onPress={openHero}
          onWatch={openHeroWatch}
          onOpenMatch={openMatch}
        />
      ) : tonight.focal ? (
        <FocalCard
          entry={tonight.focal}
          now={now}
          headline={
            tonight.nightState.total > 0 ? nightHeadline(tonight.nightState).title : null
          }
          onPress={() => openMatch(tonight.focal!.m.id)}
        />
      ) : (
        <Card style={styles.emptyHero}>
          <Text style={styles.emptyTitle}>{nightHeadline(tonight.nightState).title}</Text>
          <Text style={styles.emptyText}>{nightHeadline(tonight.nightState).hint}</Text>
          <Button
            label="查看赛程"
            variant="secondary"
            onPress={() => router.push('/schedule')}
            style={styles.emptyAction}
          />
        </Card>
      )}

      {sleepPreview ? (
        <SleepSetupCard
          wakeClock={sleepPreview.wakeClock}
          remaining={formatSleepHours(sleepPreview.remainingHours)}
          overWake={sleepPreview.overWake}
          belowFloor={sleepPreview.belowFloor}
          minSleep={sleepPreview.minSleep}
          onEnable={() => setPrefs({ sleepEnabled: true, sleepPromptDismissed: true })}
          onDismiss={() => setPrefs({ sleepPromptDismissed: true })}
        />
      ) : null}

      {prefs.followedTeams.length === 0 ? (
        <Pressable
          onPress={() => router.push('/team-picker')}
          accessibilityRole="button"
          accessibilityLabel="管理关注球队"
          style={({ pressed }) => [styles.prompt, pressed && styles.pressed]}
        >
          <View style={styles.promptIcon}>
            <Sparkles size={16} color={colors.accent} />
          </View>
          <View style={styles.promptText}>
            <Text style={styles.promptTitle}>关注球队，推荐会更准</Text>
            <Text style={styles.promptSub}>今晚之选会优先你关注的球队</Text>
          </View>
          <ChevronRight size={16} color={colors.textFaint} />
        </Pressable>
      ) : null}

      {groups.live.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader title="进行中" count={groups.live.length} live />
          <View style={styles.list}>
            {groups.live.map((match, idx) => (
              <MatchRow
                key={match.id}
                match={match}
                now={now}
                prefs={prefs}
                excludeIds={spoilerExcludedIds}
                minefield={tonight.minefieldIds.has(match.id)}
                isLast={idx === groups.live.length - 1}
                onPress={() => openMatch(match.id)}
              />
            ))}
          </View>
        </View>
      ) : null}

      {isQuietTonight ? (
        <View style={styles.section}>
          <SectionHeader
            title="接下来的重点赛程"
            count={nextUpcoming.length}
            actionLabel="全部赛程"
            onAction={() => router.push('/schedule')}
          />
          {nextUpcoming.length > 0 ? (
            <View style={styles.list}>
              {nextUpcoming.map((match, idx) => (
                <MatchRow
                  key={match.id}
                  match={match}
                  now={now}
                  prefs={prefs}
                  excludeIds={spoilerExcludedIds}
                  showDate
                  isLast={idx === nextUpcoming.length - 1}
                  onPress={() => openMatch(match.id)}
                />
              ))}
            </View>
          ) : null}
          <View style={styles.quietActions}>
            <Button
              label="查看完整赛程"
              variant="secondary"
              onPress={() => router.push('/schedule')}
              style={styles.quietActionBtn}
            />
            <Button
              label="下周熬夜规划"
              variant="secondary"
              onPress={() => router.push('/plan')}
              style={styles.quietActionBtn}
            />
          </View>
        </View>
      ) : (
        <View style={styles.section}>
          <SectionHeader
            title="未开赛"
            count={groups.upcoming.length}
            actionLabel={groups.upcoming.length > 8 ? '全部赛程' : undefined}
            onAction={groups.upcoming.length > 8 ? () => router.push('/schedule') : undefined}
          />
          {groups.upcoming.length > 0 ? (
            <View style={styles.list}>
              {groups.upcoming.slice(0, 8).map((match, idx, arr) => (
                <MatchRow
                  key={match.id}
                  match={match}
                  now={now}
                  prefs={prefs}
                  excludeIds={spoilerExcludedIds}
                  minefield={tonight.minefieldIds.has(match.id)}
                  isLast={idx === arr.length - 1}
                  onPress={() => openMatch(match.id)}
                />
              ))}
            </View>
          ) : (
            <Card style={styles.smallCard}>
              <Text style={styles.emptyText}>今晚未开赛场次已全部开球或待定。</Text>
            </Card>
          )}
        </View>
      )}

      {groups.finished.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader
            title="已结束"
            count={groups.finished.length}
            actionLabel={showFinished ? '收起' : '展开'}
            onAction={() => {
              animateLayout();
              setShowFinished(value => !value);
            }}
          />
          {showFinished ? (
            <View style={styles.list}>
              {groups.finished.map((match, idx) => (
                <MatchRow
                  key={match.id}
                  match={match}
                  now={now}
                  prefs={prefs}
                  excludeIds={spoilerExcludedIds}
                  isLast={idx === groups.finished.length - 1}
                  onPress={() => openMatch(match.id)}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {shownReplays.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader title={replaySectionTitle} count={shownReplays.length} />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.replayRow}
          >
            {shownReplays.map(pick => (
              <Pressable
                key={pick.m.id}
                onPress={() => openMatch(pick.m.id)}
                accessibilityRole="button"
                accessibilityLabel={`${pick.reason}，${teamName(pick.m.h)} 对 ${teamName(pick.m.a)}`}
                style={({ pressed }) => [styles.replayCard, pressed && styles.pressed]}
              >
                <View style={styles.replayTop}>
                  <Chip tone="default">{pick.reason}</Chip>
                  <Text style={styles.replayIndex}>{pick.index.toFixed(1)}</Text>
                </View>
                <View style={styles.replayTeams}>
                  <View style={styles.replayTeam}>
                    <Crest id={pick.m.h} size={22} />
                    <Text style={styles.replayTeamName} numberOfLines={1}>
                      {teamName(pick.m.h)}
                    </Text>
                  </View>
                  <View style={styles.replayTeam}>
                    <Crest id={pick.m.a} size={22} />
                    <Text style={styles.replayTeamName} numberOfLines={1}>
                      {teamName(pick.m.a)}
                    </Text>
                  </View>
                </View>
                <Text style={styles.replayMeta}>
                  {leagueName(pick.m.l)} · {pick.m.t.slice(5, 10).replace('-', '/')} {hm(pick.m.t)}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      <View style={styles.footer}>
        <Text style={styles.footerText}>
          数据来源：{freshness.source === 'stored' ? '本地同步数据' : '内置快照'}
          {freshness.lastScoreAt
            ? ` · 最近比分 ${bjDate(Date.parse(freshness.lastScoreAt))}`
            : ''}
        </Text>
        <Text style={styles.footerText}>
          {freshness.pendingCount > 0
            ? [
                pendingSplit.recent > 0 ? `${pendingSplit.recent} 场已开球但比分待录` : '',
                pendingSplit.stale > 0 ? `${pendingSplit.stale} 场上游未提供` : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : '比分已保持新鲜'}
        </Text>
      </View>
    </Screen>
  );
}

function HeroCard({
  hero,
  narrative,
  now,
  level,
  prefs,
  excludedIds,
  onPress,
  onWatch,
  onOpenMatch,
}: {
  hero: Entry;
  narrative: Narrative | null;
  now: number;
  level: 'highlight' | 'standard' | 'weak';
  prefs: ReturnType<typeof usePrefs>;
  excludedIds?: Set<string> | null;
  onPress: () => void;
  onWatch: () => void;
  onOpenMatch: (id: string) => void;
}) {
  const tier = sleepTier(hero.m.t) as Tier;
  const countdown = engineCountdown(ts(hero.m.t), now);
  const isLive = stateOf(hero.m, now) === 'live';
  // 防剧透开启且未揭晓时不泄露比分；已揭晓但上游还没回填时如实说待更新。
  const scoreVisible = useMatchRevealed(hero.m.id, prefs.spoilerFree);
  const watchLater = useWatchLaterStore(state => state.items);
  const toggleWatchLater = useWatchLaterStore(state => state.toggle);
  const queueState = queueStatusOf(watchLater, hero.m.id);
  const isQueued = queueState === 'pending';
  const hasScore = /^\d+-\d+$/.test(hero.m.sc || '');
  const liveScore = isLive && scoreVisible && hasScore ? hero.m.sc : null;
  const liveScoreNote = isLive && !liveScore ? (scoreVisible ? '比分待更新' : '比分未揭晓') : null;

  // 决策条：与桌面同一份语义，移动端折成 2×2；同一屏只出现一次。
  const decision = useMemo(() => {
    const alternatives = sameNightLighterPicks(hero.m, prefs, 50, now, {
      excludeIds: excludedIds,
    }).filter(
      alt => queueStatusOf(watchLater, alt.m.id) !== 'watched'
    );
    const strip = decisionStrip({
      match: hero.m,
      index: hero.index,
      prefs,
      now,
      alternatives,
      followed: hero.ev?.isFollowed === true,
      spoilerFree: prefs.spoilerFree === true,
      revealed: scoreVisible,
    });
    const alt = strip.alternativeId
      ? alternatives.find(item => item.m.id === strip.alternativeId) ?? null
      : null;
    return { strip, alt };
  }, [hero, prefs, now, watchLater, scoreVisible, excludedIds]);
  // 档位由决策条裁决：看完会低于睡眠底线时不再给金色「今晚之选 · 焦点夜」（与桌面端同源 A1）
  const effectiveLevel = (heroDisplayTier(hero, decision.strip) || level) as
    | 'highlight'
    | 'standard'
    | 'weak';
  const weak = effectiveLevel === 'weak';
  const isHighlight = effectiveLevel === 'highlight';
  const energyFill = Math.max(1, Math.min(5, Math.ceil(hero.index / 6)));

  return (
    <View>
      <LinearGradient
        colors={
          weak
            ? [withAlpha(teamColor(hero.m.h), 0.12), colors.card, colors.card]
            : [
                withAlpha(teamColor(hero.m.h), isHighlight ? 0.25 : 0.2),
                colors.card,
                withAlpha(teamColor(hero.m.a), isHighlight ? 0.2 : 0.14),
              ]
        }
        locations={[0, 0.55, 1]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={[
          styles.hero,
          isHighlight && styles.heroHighlight,
          weak && styles.heroWeak,
        ]}
      >
        <Pressable
          onPress={() => {
            impactFeedback();
            onPress();
          }}
          accessibilityRole="button"
          accessibilityLabel={`今晚之选，${teamName(hero.m.h)} 对 ${teamName(hero.m.a)}`}
          style={({ pressed }) => [pressed && styles.pressed]}
        >
        <View style={styles.heroTop}>
          <View style={styles.heroTopLeft}>
            <View style={styles.eyebrowRow}>
              {isHighlight ? <Sparkles size={11} color={colors.accent} /> : null}
              <Text
                style={[
                  styles.heroEyebrow,
                  isHighlight && styles.heroEyebrowHighlight,
                ]}
              >
                {isHighlight
                  ? '今晚之选 · 焦点夜'
                  : weak
                    ? '今夜平淡 · 若熬夜看这一场'
                    : '今晚之选'}
              </Text>
            </View>
            <Text style={styles.heroLeague}>
              {leagueName(hero.m.l)}
              {hero.m.r ? ` · 第 ${hero.m.r} 轮` : ''}
            </Text>
          </View>
          <SleepBadge tier={tier} size="md" showZh />
        </View>

        <View style={styles.teams}>
          <View style={styles.team}>
            <Crest id={hero.m.h} size={62} />
            <Text style={styles.teamName} numberOfLines={1}>
              {teamName(hero.m.h)}
            </Text>
          </View>
          <View style={styles.center}>
            {isLive ? (
              <>
                {liveScore ? <Text style={styles.heroLiveScore}>{liveScore}</Text> : null}
                <View style={styles.heroLivePill}>
                  <View style={styles.heroLiveDot} />
                  <Text style={styles.heroLiveLabel}>LIVE</Text>
                </View>
                <Text style={styles.heroLiveMinute}>{liveMinute(ts(hero.m.t), now)}'</Text>
                {liveScoreNote ? (
                  <Text style={styles.heroLiveNote}>{liveScoreNote}</Text>
                ) : null}
              </>
            ) : (
              <>
                <Text style={styles.vs}>VS</Text>
                <Text style={styles.time}>{hm(hero.m.t)}</Text>
                <Text style={styles.countdown}>{humanCountdownShort(countdown)}</Text>
              </>
            )}
          </View>
          <View style={styles.team}>
            <Crest id={hero.m.a} size={62} />
            <Text style={styles.teamName} numberOfLines={1}>
              {teamName(hero.m.a)}
            </Text>
          </View>
        </View>

        <View style={styles.metrics}>
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>夜猫指数</Text>
            <View style={styles.metricIndexRow}>
              <Text style={styles.metricAccent}>{hero.index.toFixed(1)}</Text>
              <View style={styles.energyBarRow}>
                {[1, 2, 3, 4, 5].map(step => (
                  <View
                    key={step}
                    style={[
                      styles.energyTick,
                      step <= energyFill ? styles.energyTickOn : styles.energyTickOff,
                    ]}
                  />
                ))}
              </View>
            </View>
          </View>
          <View style={styles.metricDivider} />
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>看点</Text>
            <Text style={styles.metricValue}>{hero.ev.star} 星</Text>
          </View>
          <View style={styles.metricDivider} />
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>开球</Text>
            <Text style={styles.metricValue}>{hm(hero.m.t)}</Text>
          </View>
        </View>

        <SleepNote match={hero.m} prefs={prefs} style={styles.heroSleep} />

        {narrative ? (
          <View style={styles.narrative}>
            <Text style={styles.headline} numberOfLines={2}>
              {narrative.headline}
            </Text>
            {narrative.lines.slice(0, 1).map(line => (
              <Text key={line} style={styles.line} numberOfLines={1}>
                · {line}
              </Text>
            ))}
          </View>
        ) : null}

        {weak ? (
          <View style={styles.weakNotice}>
            <MoonStar size={13} color={colors.textMuted} />
            <Text style={styles.weakText}>指数偏低，今晚可以量力而行</Text>
          </View>
        ) : null}
        </Pressable>

        <DecisionStrip
          decision={decision.strip}
          match={hero.m}
          alternativeLabel={decision.alt ? `换 ${hm(decision.alt.m.t)} 那场` : null}
          onSelectAlternative={() => {
            if (!decision.alt) return;
            impactFeedback();
            onOpenMatch(decision.alt.m.id);
          }}
        />

        {isLive ? (
          <Pressable
            onPress={() => {
              impactFeedback();
              onWatch();
            }}
            accessibilityRole="button"
            accessibilityLabel="看直播"
            style={({ pressed }) => [styles.cta, pressed && styles.pressed]}
          >
            <Text style={styles.ctaText}>看直播</Text>
            <ChevronRight size={16} color={colors.accentInk} />
          </Pressable>
        ) : (
          <View style={styles.ctaRow}>
            <Pressable
              onPress={() => {
                impactFeedback();
                onPress();
              }}
              accessibilityRole="button"
              accessibilityLabel="查看比赛详情"
              style={({ pressed }) => [
                styles.cta,
                styles.ctaFlex,
                weak && styles.ctaSecondary,
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.ctaText, weak && styles.ctaTextSecondary]} numberOfLines={1}>
                {weak ? '查看详情' : '查看比赛'}
              </Text>
              <ChevronRight
                size={16}
                color={weak ? colors.textSecondary : colors.accentInk}
              />
            </Pressable>
            <Pressable
              onPress={() => {
                impactFeedback();
                const res = toggleWatchLater(hero.m);
                if (!res.ok) {
                  toast.error(
                    res.reason === 'full'
                      ? '补看队列已满，请先在「我的」移除旧条目'
                      : '更新补看失败'
                  );
                  return;
                }
                if (res.action === 'added') toast.success('已加入明早补看');
                else if (res.action === 'removed') toast.info('已移出明早补看');
                else if (res.action === 'restored') toast.success('已恢复为待补看');
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: isQueued }}
              accessibilityLabel={isQueued ? '已加入明早补看，点击移出' : '加入明早补看'}
              style={({ pressed }) => [
                styles.ctaQueue,
                (isQueued || decision.strip.verdict === 'defer') && styles.ctaQueueHighlight,
                pressed && styles.pressed,
              ]}
            >
              <Bookmark
                size={15}
                color={isQueued || decision.strip.verdict === 'defer' ? colors.accent : colors.textSecondary}
              />
              <Text
                numberOfLines={1}
                style={[
                  styles.ctaQueueText,
                  (isQueued || decision.strip.verdict === 'defer') && styles.ctaQueueTextHighlight,
                ]}
              >
                {isQueued ? '已入补看' : '明早补看'}
              </Text>
            </Pressable>
          </View>
        )}
      </LinearGradient>
    </View>
  );
}

function FocalCard({
  entry,
  now,
  headline,
  onPress,
}: {
  entry: FocalEntry;
  now: number;
  /** 今晚确实有场次（只是都已结束 / 待定）时的说明，避免把「有 18 场」说成「今晚没球」 */
  headline?: string | null;
  onPress: () => void;
}) {
  const countdown = engineCountdown(ts(entry.m.t), now);
  const tier = sleepTier(entry.m.t) as Tier;
  const kickDay = datePart(entry.m.t);
  const focalIndex =
    typeof entry.index === 'number' && Number.isFinite(entry.index)
      ? entry.index
      : Number(owlIndex(entry.ev, entry.m, PRODUCT_WEIGHTS) ?? 0);
  const focalNarrative = useMemo(
    () => narrativeOf(entry.m, entry.ev, storylines) as Narrative,
    [entry]
  );

  return (
    <LinearGradient
      colors={[
        withAlpha(teamColor(entry.m.h), 0.16),
        colors.card,
        withAlpha(teamColor(entry.m.a), 0.12),
      ]}
      locations={[0, 0.55, 1]}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={styles.hero}
    >
      <Pressable
        onPress={() => {
          impactFeedback();
          onPress();
        }}
        accessibilityRole="button"
        accessibilityLabel={`下一场焦点战，${teamName(entry.m.h)} 对 ${teamName(entry.m.a)}`}
        style={({ pressed }) => [styles.heroBody, pressed && styles.pressed]}
      >
        <View style={styles.heroTop}>
          <View style={styles.heroTopLeft}>
            <View style={styles.eyebrowRow}>
              <MoonStar size={11} color={colors.accent} />
              <Text style={styles.heroEyebrow}>
                {headline ? `今夜休赛 · ${headline}` : '今夜无球日 · 下一场焦点战'}
              </Text>
            </View>
            <Text style={styles.heroLeague}>
              {leagueName(entry.m.l)}
              {entry.m.r ? ` · 第 ${entry.m.r} 轮` : ''}
            </Text>
          </View>
          <SleepBadge tier={tier} size="md" showZh />
        </View>

        <View style={styles.teams}>
          <View style={styles.team}>
            <Crest id={entry.m.h} size={54} />
            <Text style={styles.teamName} numberOfLines={1}>
              {teamName(entry.m.h)}
            </Text>
          </View>
          <View style={styles.center}>
            <Text style={styles.focalDate}>
              {zhDate(kickDay)} · {weekdayOf(kickDay)}
            </Text>
            <Text style={styles.time}>{hm(entry.m.t)}</Text>
            <Text style={styles.focalCountdown}>{humanCountdownShort(countdown)}</Text>
          </View>
          <View style={styles.team}>
            <Crest id={entry.m.a} size={54} />
            <Text style={styles.teamName} numberOfLines={1}>
              {teamName(entry.m.a)}
            </Text>
          </View>
        </View>

        <View style={styles.metrics}>
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>夜猫指数</Text>
            <Text style={styles.metricAccent}>{focalIndex.toFixed(1)}</Text>
          </View>
          <View style={styles.metricDivider} />
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>看点</Text>
            <Text style={styles.metricValue}>{'★'.repeat(Math.max(1, entry.ev?.star || 1))}</Text>
          </View>
          <View style={styles.metricDivider} />
          <View style={styles.metric}>
            <Text style={styles.metricLabel}>开球时间</Text>
            <Text style={styles.metricValue}>
              {zhDate(kickDay)} {hm(entry.m.t)}
            </Text>
          </View>
        </View>

        {focalNarrative?.headline ? (
          <View style={styles.narrative}>
            <Text style={styles.headline} numberOfLines={2}>
              {focalNarrative.headline}
            </Text>
            {focalNarrative.lines?.[0] ? (
              <Text style={styles.line} numberOfLines={2}>
                {focalNarrative.lines[0]}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>
    </LinearGradient>
  );
}

function SleepSetupCard({
  wakeClock,
  remaining,
  overWake,
  belowFloor,
  minSleep,
  onEnable,
  onDismiss,
}: {
  wakeClock: string;
  remaining: string;
  overWake: boolean;
  belowFloor: boolean;
  minSleep: number;
  onEnable: () => void;
  onDismiss: () => void;
}) {
  const consequence = overWake
    ? `按 ${wakeClock} 起床，这场看完正好到起床点`
    : `按 ${wakeClock} 起床，这场看完约剩 ${remaining}`;

  return (
    <Card style={styles.sleepCard}>
      <View style={styles.sleepHeader}>
        <View style={styles.sleepIcon}>
          <MoonStar size={15} color={colors.accent} />
        </View>
        <Text style={styles.sleepTitle}>把熬夜换算成睡眠</Text>
      </View>
      <Text style={styles.sleepBody}>{consequence}</Text>
      {belowFloor && !overWake ? (
        <Text style={styles.sleepWarn}>低于你设的 {minSleep}h 底线，到点会提醒你停</Text>
      ) : (
        <Text style={styles.sleepHint}>启用后到止损点会提醒，明早也能直接看结果</Text>
      )}
      <View style={styles.sleepActions}>
        <Button label="启用个人睡眠账本" onPress={onEnable} style={styles.sleepPrimary} />
        <Button label="暂不启用" variant="ghost" onPress={onDismiss} style={styles.sleepGhost} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: spacing.xs,
  },
  brandBlock: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  brandLogo: { width: 36, height: 36, borderRadius: radius.control },
  headerText: { gap: 2 },
  brand: { color: colors.text, fontSize: fontSize.xl, fontWeight: weight.title, letterSpacing: 0.6 },
  subline: { color: colors.textFaint, fontSize: fontSize.xs, letterSpacing: 0.3 },
  iconButton: {
    width: 38,
    height: 38,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  contextRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  contextDot: { width: 5, height: 5, borderRadius: radius.pill, backgroundColor: colors.accent },
  contextText: { color: colors.textMuted, fontSize: fontSize.sm },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: 'rgba(224,168,46,0.35)',
    backgroundColor: 'rgba(224,168,46,0.08)',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  errorText: { flex: 1, color: colors.textSecondary, fontSize: fontSize.xs },
  errorAction: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  hero: {
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: withAlpha(colors.text, 0.08),
    padding: spacing.lg,
    gap: spacing.md,
    overflow: 'hidden',
  },
  heroHighlight: {
    borderColor: withAlpha(colors.accent, 0.35),
  },
  heroWeak: {
    borderColor: colors.hairline,
  },
  heroSleep: { marginTop: -2 },
  heroTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  heroTopLeft: { gap: 3 },
  eyebrowRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  heroEyebrow: {
    color: colors.textFaint,
    fontSize: fontSize.xs,
    fontWeight: weight.title,
    letterSpacing: 1,
  },
  heroEyebrowHighlight: {
    color: colors.accent,
  },
  heroLeague: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    fontWeight: weight.title,
    letterSpacing: 0.3,
  },
  tierPill: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    backgroundColor: colors.panel,
  },
  tierText: { fontSize: fontSize.xs, fontWeight: weight.title },
  teams: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.xs,
  },
  team: { flex: 1, alignItems: 'center', gap: spacing.sm, minWidth: 0 },
  teamName: {
    color: colors.text,
    fontSize: fontSize.base,
    fontWeight: weight.title,
    maxWidth: 112,
    textAlign: 'center',
  },
  center: { width: 96, alignItems: 'center', gap: 1 },
  vs: { color: colors.textFaint, fontSize: fontSize.xs, fontWeight: weight.title, letterSpacing: 1.4 },
  time: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: weight.title,
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
  },
  heroLivePill: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  heroLiveDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.live },
  heroLiveLabel: { color: colors.live, fontSize: fontSize.xs, fontWeight: weight.title },
  heroLiveScore: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  heroLiveMinute: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  heroLiveNote: { color: colors.textMuted, fontSize: fontSize.xs, fontWeight: weight.title },
  countdown: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  metrics: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderTopWidth: 1,
    borderTopColor: withAlpha(colors.text, 0.07),
    paddingTop: spacing.md,
  },
  metric: { flex: 1, gap: 3 },
  metricLabel: { color: colors.textFaint, fontSize: fontSize.xs, letterSpacing: 0.4 },
  metricIndexRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  metricAccent: {
    color: colors.accent,
    fontSize: fontSize.base,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  energyBarRow: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  energyTick: { width: 3, height: 10, borderRadius: 1.5 },
  energyTickOn: { backgroundColor: colors.accent },
  energyTickOff: { backgroundColor: withAlpha(colors.text, 0.14) },
  metricValue: {
    color: colors.textSecondary,
    fontSize: fontSize.md,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  metricDivider: { width: StyleSheet.hairlineWidth, height: 22, backgroundColor: withAlpha(colors.text, 0.1) },
  narrative: {
    borderTopWidth: 1,
    borderTopColor: withAlpha(colors.text, 0.07),
    paddingTop: spacing.md,
    gap: spacing.xs,
  },
  headline: { color: colors.text, fontSize: fontSize.base, fontWeight: weight.title, lineHeight: 21 },
  line: { color: colors.textMuted, fontSize: fontSize.sm, lineHeight: 18 },
  weakNotice: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  weakText: { color: colors.textMuted, fontSize: fontSize.xs },
  ctaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  cta: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.control,
    backgroundColor: colors.accent,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  ctaFlex: { flex: 1, minWidth: 0 },
  ctaQueue: {
    minHeight: 44,
    flexShrink: 0,
    paddingHorizontal: spacing.md,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.control,
    backgroundColor: colors.panel,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  ctaQueueHighlight: {
    borderColor: withAlpha(colors.accent, 0.45),
    backgroundColor: colors.goldSoft,
  },
  ctaQueueText: { color: colors.textSecondary, fontSize: fontSize.sm, fontWeight: weight.title },
  ctaQueueTextHighlight: { color: colors.accent },
  ctaSecondary: {
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderColor: colors.control,
  },
  ctaText: { color: colors.accentInk, fontSize: fontSize.md, fontWeight: weight.title },
  ctaTextSecondary: { color: colors.textSecondary, fontWeight: weight.title },
  heroBody: {
    gap: spacing.md,
  },
  focalDate: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    fontVariant: ['tabular-nums'],
  },
  focalCountdown: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  quietActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quietActionBtn: {
    flex: 1,
  },
  emptyHero: { gap: spacing.sm },
  emptyTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: weight.title },
  emptyText: { color: colors.textMuted, fontSize: fontSize.sm, lineHeight: 19 },
  emptyAction: { marginTop: spacing.sm, alignSelf: 'flex-start' },
  prompt: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.panel,
    padding: spacing.md,
  },
  promptIcon: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.goldSoft,
  },
  promptText: { flex: 1, gap: 2 },
  promptTitle: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title },
  promptSub: { color: colors.textFaint, fontSize: fontSize.xs },
  sleepCard: { gap: spacing.sm },
  sleepHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  sleepIcon: {
    width: 28,
    height: 28,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.goldSoft,
  },
  sleepTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: weight.title },
  sleepBody: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    lineHeight: 19,
    fontVariant: ['tabular-nums'],
  },
  sleepHint: { color: colors.textFaint, fontSize: fontSize.xs, lineHeight: 16 },
  sleepWarn: { color: colors.warn, fontSize: fontSize.xs, lineHeight: 16, fontWeight: weight.title },
  sleepActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs },
  sleepPrimary: { flexGrow: 1, flexShrink: 1, minHeight: 44 },
  sleepGhost: { minHeight: 44, paddingHorizontal: spacing.md },
  section: { gap: spacing.sm },
  list: {
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.card,
    overflow: 'hidden',
  },
  smallCard: { paddingVertical: spacing.md },
  replayRow: { gap: spacing.md, paddingRight: spacing.lg },
  replayCard: {
    width: 232,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.card,
    padding: spacing.md,
    gap: spacing.sm,
  },
  replayTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  replayIndex: {
    color: colors.textSecondary,
    fontSize: fontSize.md,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  replayTeams: { gap: 5 },
  replayTeam: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  replayTeamName: { color: colors.text, fontSize: fontSize.md, fontWeight: weight.title, flex: 1 },
  replayMeta: { color: colors.textFaint, fontSize: fontSize.xs },
  footer: { gap: 3, paddingTop: spacing.sm },
  footerText: { color: colors.textFaint, fontSize: fontSize.xs, textAlign: 'center' },
  pressed: { opacity: 0.9, transform: [{ scale: 0.995 }] },
});
