import { useCallback, useMemo, useState } from 'react';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import {
  Ban,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Pin,
  RotateCcw,
  SkipForward,
  TriangleAlert,
  X,
} from 'lucide-react-native';

import { getFixtures, leagueName, teamName } from '@data/index.js';
import { computeWeek } from '@core/owl.js';
import { unrevealedTonightIds } from '@core/reveal.js';
import { detectCrunchPeriods } from '@core/crunch.js';
import { buildPlanIcs } from '@core/ics.js';
import { normalizeSleepProfile, sleepProfileFromPrefs } from '@core/sleep.js';
import { mondayOfWall, nightOf, owlDay, sleepTier, PRODUCT_PLAN_OPTS } from '@core/engine.js';
import { hasAnyWeekOverride, normalizeWeekOverrides } from '@core/week-overrides.js';
import { weekRiskBands, weekBestEmptyState } from '@core/week-risk.js';
import { hm, hmCost, zhDate } from '@core/format.js';
import { animateLayout } from '@/lib/layoutAnimation';
import { useNow } from '@/lib/useNow';
import { useAppStore, useDataRev } from '@/state/app';
import { usePrefs, usePrefsStore } from '@/state/prefs';
import { toast } from '@/state/toast';
import { useWeekOverridesStore } from '@/state/weekOverrides';
import { Button } from '@/ui/Button';
import { Card } from '@/ui/Card';
import { Chip } from '@/ui/Chip';
import { Crest } from '@/ui/Crest';
import { Screen } from '@/ui/Screen';
import { SectionHeader } from '@/ui/SectionHeader';
import { SleepBadge } from '@/ui/SleepBadge';
import { WeekRiskBand } from '@/ui/WeekRiskBand';
import { WEEKLY_BUDGET_OPTIONS as BUDGETS } from '@/ui/budgetOptions';
import type { WeekRisk } from '@/ui/WeekRiskBand';
import { colors, fontSize, leagueColor, radius, spacing, tierColor, withAlpha, weight } from '@/ui/theme';
import type { Entry, Ev, Match } from '@/types';

type WeekData = {
  weekStartStr: string;
  matches: Match[];
  plan: {
    best: Entry[];
    alt: Entry[];
    evs: Entry[];
    zeroList: Entry[];
    zeroCount: number;
    budget: number;
    used: number;
    overBudgetHours?: number;
    pinnedIds?: string[];
    kickoffGroups: KickoffGroup[];
  };
  minefield: Array<{ m: Match; ev: Ev; reason: string }>;
  days: Array<{ date: string; count: number; cost: number; matches: Match[] }>;
  actionableDays: Array<{ date: string; count: number; cost: number; matches: Match[] }>;
  advice: string;
};

type KickoffGroup = {
  t: string;
  entries: Entry[];
  chosen: Entry;
};

const DAY_MS = 86_400_000;
/** 周一 → 周日，与 core 的 weekday 序号一一对应 */
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
/** 精选名额上限以算法配置为唯一出处 */
const PLAN_MAX_PICKS = PRODUCT_PLAN_OPTS.maxPicks;

export default function PlanScreen() {
  const router = useRouter();
  const prefs = usePrefs();
  const setBudget = usePrefsStore(state => state.setBudget);
  const rev = useDataRev();
  const revealedIds = useAppStore(state => state.revealedIds);
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, [])
  );
  const now = useNow(60_000, focused);
  const [weekOffset, setWeekOffset] = useState(0);
  const [showZero, setShowZero] = useState(false);
  const [showMinefield, setShowMinefield] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const byWeek = useWeekOverridesStore(state => state.byWeek);
  const setPin = useWeekOverridesStore(state => state.setPin);
  const togglePin = useWeekOverridesStore(state => state.togglePin);
  const toggleExclude = useWeekOverridesStore(state => state.toggleExclude);
  const toggleBlockNight = useWeekOverridesStore(state => state.toggleBlockNight);
  const resetWeek = useWeekOverridesStore(state => state.resetWeek);

  const currentWeekStart = useMemo(() => mondayOfWall(nightOf(now)) as string, [now]);
  const activeWeekKey = useMemo(
    () => mondayOfWall(nightOf(now + weekOffset * 7 * DAY_MS)) as string,
    [now, weekOffset]
  );
  const activeOverrides = useMemo(
    () =>
      weekOffset >= 0
        ? normalizeWeekOverrides(byWeek[activeWeekKey])
        : { pinnedIds: [], excludedIds: [], blockedNights: [] },
    [byWeek, activeWeekKey, weekOffset]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const spoilerExcludedIds = useMemo(
    () => unrevealedTonightIds(getFixtures(), now, prefs.spoilerFree, revealedIds),
    [now, prefs.spoilerFree, revealedIds, rev]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const week = useMemo(
    // 周偏移只移动「看哪一周」的锚点；可排性始终用真实 now（后移 now 会把未来周
    // 前半段误判成历史，见 core computeWeek 的 weekOffset 语义）
    () =>
      computeWeek(now, prefs, {
        weekOffset,
        overrides: weekOffset >= 0 ? activeOverrides : undefined,
        excludeIds: spoilerExcludedIds,
      }) as unknown as WeekData,
    [now, weekOffset, prefs, rev, activeOverrides, spoilerExcludedIds]
  );

  const start = week.weekStartStr;
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + 6 * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const plan = week.plan;
  const remain = Math.max(0, plan.budget - plan.used);

  type CrunchReport = {
    alerts: Array<{
      teamId: string;
      windowDays: number;
      startDate: string;
      endDate: string;
      matchCount: number;
      nightCount: number;
      maxTier: string;
      highlightedIds: string[];
      tbdSkipped: number;
    }>;
    totalTbdSkipped: number;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const crunchReport = useMemo(
    () => detectCrunchPeriods(prefs.followedTeams, getFixtures(), now) as CrunchReport,
    [prefs.followedTeams, now, rev]
  );

  const handleExportPlanIcs = async () => {
    try {
      const sleepProfile =
        prefs.sleepEnabled === true ? normalizeSleepProfile(sleepProfileFromPrefs(prefs)) : null;
      const ics = buildPlanIcs(plan.best, sleepProfile, { now });
      const file = new File(Paths.cache, `nightowl-plan-${start}.ics`);
      if (!file.exists) file.create();
      await file.write(ics);
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, {
          mimeType: 'text/calendar',
          dialogTitle: '导出本周计划 ICS',
        });
      } else {
        await Share.share({ title: '夜猫看台 · 本周精选计划', message: ics });
      }
      toast.success(`已生成 ${plan.best.length} 场周计划 ICS（不含比分）`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出周计划 ICS 失败');
    }
  };

  /* 一周风险带：哪晚最重、到几点、是否越过睡眠底线。
     参照线用「起床时间 − 最低睡眠」，和 P0 的睡眠账本同源；没设作息时 core 会给默认值
     并标 assumed，界面必须说明这是默认线，不能冒充用户自己的作息。 */
  const risk = useMemo(
    () =>
      weekRiskBands(
        week,
        {
          enabled: prefs.sleepEnabled,
          wakeTime: prefs.sleepWakeTime,
          weekendEnabled: prefs.sleepWeekendEnabled,
          weekendWakeTime: prefs.sleepWeekendWakeTime,
          minSleep: prefs.sleepMinHours,
        },
        now
      ) as unknown as WeekRisk,
    [
      week,
      prefs.sleepEnabled,
      prefs.sleepWakeTime,
      prefs.sleepWeekendEnabled,
      prefs.sleepWeekendWakeTime,
      prefs.sleepMinHours,
      now,
    ]
  );

  const hasAnyMatches = week.actionableDays.some(day => day.count > 0);

  /* 点某一晚 → 原地只看那晚：精选 / 零成本 / 雷区 / 备选一起收窄。
     再点一次同一天取消。筛选是视图层的事，不动预算与背包结果。 */
  const inNight = useCallback(
    (matchTime: string) => !selectedDay || owlDay(matchTime) === selectedDay,
    [selectedDay]
  );
  const bestShown = useMemo(() => plan.best.filter(e => inNight(e.m.t)), [plan.best, inNight]);
  const zeroShown = useMemo(() => plan.zeroList.filter(e => inNight(e.m.t)), [plan.zeroList, inNight]);
  const altShown = useMemo(() => plan.alt.filter(e => inNight(e.m.t)), [plan.alt, inNight]);
  const mineShown = useMemo(
    () => week.minefield.filter(item => inNight(item.m.t)),
    [week.minefield, inNight]
  );
  const activeBand = useMemo(
    () => (selectedDay ? risk.bands.find(b => b.date === selectedDay) ?? null : null),
    [risk.bands, selectedDay]
  );
  /**
   * 该晚「其他场次」：既不在精选、也不在零成本 / 雷区 / 备选里的比赛。
   *
   * 只看某一晚之后，如果那晚的场次恰好都没被算法选中，页面上就没有任何入口了。
   * 这份补集只在这时出现，且排掉上面已经列过的 id —— 不做重复展示。
   */
  const nightExtras = useMemo(() => {
    if (!selectedDay) return [];
    const day = week.actionableDays.find(d => d.date === selectedDay);
    if (!day) return [];
    const shown = new Set([
      ...bestShown.map(e => e.m.id),
      ...zeroShown.map(e => e.m.id),
      ...altShown.map(e => e.m.id),
      ...mineShown.map(item => item.m.id)
    ]);
    return day.matches.filter(m => !shown.has(m.id));
  }, [selectedDay, week.actionableDays, bestShown, zeroShown, altShown, mineShown]);
  const kickoffGroupByMatch = useMemo(() => {
    const map = new Map<string, KickoffGroup>();
    for (const group of plan.kickoffGroups || []) {
      for (const entry of group.entries) {
        map.set(entry.m.id, group);
      }
    }
    return map;
  }, [plan.kickoffGroups]);

  const periodLabel =
    weekOffset === 0 ? '本周规划' : weekOffset > 0 ? '未来周规划' : '历史周规划';
  const weekWord = weekOffset === 0 ? '本周' : '该周';
  /** 风险是前瞻语义：历史周只保留赛程事实，不显示风险带/风险建议。 */
  const showRisk = weekOffset >= 0;

  /* 「精选为空」的语义由 core 纯函数判定（与桌面端同一份），界面只负责措辞。
     此前手机端只看 plan.evs，零成本场次被静默排除，会出现
     「精选 0 + 零成本顺带 N」却说「暂无可安排的未开赛场次」的矛盾。 */
  const bestEmpty = useMemo(() => {
    const state = weekBestEmptyState({
      best: plan.best,
      zeroCount: plan.zeroCount,
      evs: plan.evs,
      tbdCount: risk.tbdCount,
      hasScheduled: hasAnyMatches,
      past: !showRisk
    });
    const text =
      state.kind === 'past'
        ? '历史周没有可计划的未开赛场次'
        : state.kind === 'tbd'
          ? `${weekWord}暂无已定场次，${state.tbdCount} 场时间待定`
          : state.kind === 'zero-only'
            ? `${weekWord}没有需要熬夜预算的场次；另有 ${state.zeroCount} 场睡前开球，可在「零成本顺带」里安排`
            : state.kind === 'no-match'
              ? `${weekWord}暂无比赛`
              : '当前预算下暂未选出场次';
    return { ...state, text };
  }, [plan.best, plan.zeroCount, plan.evs, risk.tbdCount, hasAnyMatches, showRisk, weekWord]);

  const openMatch = (id: string) =>
    router.push({ pathname: '/match/[id]', params: { id } });

  const changeWeek = (delta: number) => {
    void Haptics.selectionAsync();
    setSelectedDay(null);
    setShowZero(false);
    setShowMinefield(false);
    setWeekOffset(value => value + delta);
  };

  return (
    <Screen scroll>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>{periodLabel}</Text>
          <Text style={styles.subline}>
            {start.slice(5).replace('-', '/')} – {end.slice(5).replace('-', '/')} 夜
          </Text>
        </View>
        <View style={styles.weekNav}>
          <Pressable onPress={() => changeWeek(-1)} style={styles.navButton} hitSlop={6} accessibilityLabel="上一周">
            <ChevronLeft size={18} color={colors.textSecondary} />
          </Pressable>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync();
              setSelectedDay(null);
              setShowZero(false);
              setShowMinefield(false);
              setWeekOffset(0);
            }}
            hitSlop={7}
            style={[styles.todayButton, weekOffset === 0 && styles.todayButtonActive]}
          >
            <Text style={[styles.todayText, weekOffset === 0 && styles.todayTextActive]}>
              本周
            </Text>
          </Pressable>
          <Pressable onPress={() => changeWeek(1)} style={styles.navButton} hitSlop={6} accessibilityLabel="下一周">
            <ChevronRight size={18} color={colors.textSecondary} />
          </Pressable>
        </View>
      </View>

      <Card tone="panel" style={styles.budgetCard}>
        <View style={styles.budgetTop}>
          <View>
            <Text style={styles.eyebrow}>睡眠预算</Text>
            <Text style={styles.budgetValue}>
              {plan.budget.toFixed(1)}
              <Text style={styles.budgetUnit}> 小时 / 周</Text>
            </Text>
          </View>
          <View style={styles.budgetStats}>
            <Text style={styles.budgetStat}>已用 {hmCost(plan.used)}</Text>
            {(plan.overBudgetHours ?? 0) > 0 ? (
              <Text style={styles.budgetStatWarn}>超支 {hmCost(plan.overBudgetHours!)}</Text>
            ) : (
              <Text style={styles.budgetStat}>结余 {hmCost(remain)}</Text>
            )}
          </View>
        </View>
        {plan.budget > 0 ? (
          <View style={styles.budgetBarTrack}>
            {plan.best.map(entry => {
              const t = sleepTier(entry.m.t);
              if (t.cost <= 0) return null;
              const pct = Math.min(100, (t.cost / plan.budget) * 100);
              return (
                <View
                  key={entry.m.id}
                  style={[
                    styles.budgetBarSegment,
                    {
                      width: `${pct}%`,
                      backgroundColor: tierColor(t.tier),
                    },
                  ]}
                />
              );
            })}
          </View>
        ) : null}
        <View style={styles.budgetRow}>
          {BUDGETS.map(hours => (
            <Chip
              key={hours}
              selected={plan.budget === hours}
              onPress={() => {
                void Haptics.selectionAsync();
                setBudget(hours);
              }}
            >
              {hours}h
            </Chip>
          ))}
        </View>
        {showRisk && hasAnyWeekOverride(activeOverrides) ? (
          <View style={styles.overrideBar}>
            <Text style={styles.overrideSummary} numberOfLines={1}>
              已微调：
              {[
                activeOverrides.pinnedIds.length ? `固定 ${activeOverrides.pinnedIds.length}` : '',
                activeOverrides.excludedIds.length ? `跳过 ${activeOverrides.excludedIds.length}` : '',
                activeOverrides.blockedNights.length ? `禁看 ${activeOverrides.blockedNights.length} 晚` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync();
                animateLayout();
                resetWeek(activeWeekKey);
                toast.info('已恢复自动排期');
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="恢复自动排期"
              style={({ pressed }) => [styles.overrideResetBtn, pressed && styles.pressed]}
            >
              <RotateCcw size={12} color={colors.accent} />
              <Text style={styles.overrideResetText}>恢复自动排期</Text>
            </Pressable>
          </View>
        ) : null}
        <Text style={styles.hint}>
          零成本 S0 场次不占额度，但同一时段仍只能看一场；背包最多 5 场，是本周可安排的场次上限。
        </Text>
      </Card>

      {weekOffset === 0 && (crunchReport.alerts.length > 0 || crunchReport.totalTbdSkipped > 0) ? (
        <View style={styles.section}>
          <SectionHeader
            title="未来 14 天魔鬼赛程预警"
            count={crunchReport.alerts.length || undefined}
          />
          <Card style={styles.crunchCard}>
            {crunchReport.alerts.map(alert => (
              <View key={alert.teamId} style={styles.crunchRow}>
                <View style={styles.crunchTextCol}>
                  <Text style={styles.crunchTitle}>
                    {teamName(alert.teamId)} · {alert.startDate.slice(5)}–{alert.endDate.slice(5)}
                  </Text>
                  <Text style={styles.crunchMeta}>
                    {alert.windowDays} 天内 {alert.matchCount} 场（{alert.nightCount} 夜场 · 最高{' '}
                    {alert.maxTier}）
                  </Text>
                </View>
                {alert.highlightedIds[0] ? (
                  <Pressable
                    onPress={() => openMatch(alert.highlightedIds[0])}
                    accessibilityRole="button"
                    accessibilityLabel={`查看 ${teamName(alert.teamId)} 密集期首战`}
                    style={({ pressed }) => [styles.crunchBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.crunchBtnText}>看首战</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {crunchReport.totalTbdSkipped > 0 ? (
              <Text style={styles.hint}>
                已排除 {crunchReport.totalTbdSkipped} 场开球时间待定（TBD）场次，定档后自动重算。
              </Text>
            ) : null}
          </Card>
        </View>
      ) : null}

      {showRisk ? (
        <View style={styles.section}>
          <SectionHeader title={`${weekWord}风险带`} />
          <Card tone="panel">
            <WeekRiskBand
              risk={risk}
              selectedDate={selectedDay}
              onSelectDate={date => {
                void Haptics.selectionAsync();
                animateLayout();
                setSelectedDay(date);
                if (date) {
                  setShowZero(false);
                  setShowMinefield(false);
                }
              }}
              weekWord={weekWord}
            />
          </Card>
          {selectedDay ? (
            <View style={styles.filterBar}>
              <Text style={styles.filterText} numberOfLines={1}>
                只看 {activeBand ? `周${WEEKDAYS[activeBand.weekday]} · ` : ''}
                {zhDate(selectedDay)}
                {activeBand && activeBand.count > 0 ? ` · ${activeBand.count} 场` : ''}
              </Text>
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync();
                  animateLayout();
                  const blocked = toggleBlockNight(activeWeekKey, selectedDay, currentWeekStart);
                  toast.info(blocked ? '已设为禁看夜 · 自动重排本周' : '已取消禁看夜');
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={activeBand?.blocked ? '取消禁看夜' : '设为禁看夜'}
                style={({ pressed }) => [
                  styles.blockNightChip,
                  activeBand?.blocked && styles.blockNightChipActive,
                  pressed && styles.pressed,
                ]}
              >
                <Ban size={12} color={activeBand?.blocked ? colors.warn : colors.textSecondary} />
                <Text
                  style={[
                    styles.blockNightText,
                    activeBand?.blocked && styles.blockNightTextActive,
                  ]}
                >
                  {activeBand?.blocked ? '取消禁看' : '禁看此夜'}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync();
                  animateLayout();
                  setSelectedDay(null);
                }}
                hitSlop={13}
                accessibilityRole="button"
                accessibilityLabel="清除夜晚筛选"
                style={({ pressed }) => [styles.filterClear, pressed && styles.pressed]}
              >
                <X size={13} color={colors.textMuted} />
                <Text style={styles.filterClearText}>清除</Text>
              </Pressable>
            </View>
          ) : null}
          {week.advice ? <Text style={styles.advice}>{week.advice}</Text> : null}
        </View>
      ) : (
        <View style={styles.section}>
          <SectionHeader title="历史周" />
          <Card tone="panel">
            <Text style={styles.hint}>历史周只保留赛程记录，不提供风险判断；风险带只回答接下来还要熬到几点。</Text>
          </Card>
        </View>
      )}

      <View style={styles.section}>
        <SectionHeader
          title={`${weekWord}精选`}
          count={bestShown.length}
          right={
            <View style={styles.headerRight}>
              <Text style={styles.ratio}>{plan.best.length} / {PLAN_MAX_PICKS}</Text>
              {showRisk && plan.best.length > 0 ? (
                <Pressable
                  onPress={() => void handleExportPlanIcs()}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel="导出本周计划 ICS"
                  style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.exportBtnText}>导出 ICS</Text>
                </Pressable>
              ) : null}
            </View>
          }
        />
        {bestShown.length > 0 ? (
          <View style={styles.list}>
            {bestShown.map(entry => {
              const isPinned = activeOverrides.pinnedIds.includes(entry.m.id);
              return (
                <PickRow
                  key={entry.m.id}
                  entry={entry}
                  kickoffGroup={kickoffGroupByMatch.get(entry.m.id)}
                  interactive={showRisk}
                  isPinned={isPinned}
                  onPress={() => openMatch(entry.m.id)}
                  onTogglePin={() => {
                    void Haptics.selectionAsync();
                    animateLayout();
                    const pinned = togglePin(activeWeekKey, entry.m.id, currentWeekStart);
                    toast.info(pinned ? '已固定进本周精选' : '已取消固定');
                  }}
                  onExclude={() => {
                    void Haptics.selectionAsync();
                    animateLayout();
                    toggleExclude(activeWeekKey, entry.m.id, currentWeekStart);
                    toast.info('已跳过，已自动顺位备选场次');
                  }}
                  onSwapWithGroupItem={altId => {
                    void Haptics.selectionAsync();
                    animateLayout();
                    if (isPinned) togglePin(activeWeekKey, entry.m.id, currentWeekStart);
                    toggleExclude(activeWeekKey, entry.m.id, currentWeekStart);
                    setPin(activeWeekKey, altId, true, currentWeekStart);
                    toast.success('已切换同开球替换场次');
                  }}
                  onOpenAlt={openMatch}
                />
              );
            })}
          </View>
        ) : (
          <Card tone="panel" style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {selectedDay
                ? `${zhDate(selectedDay)}没有排进精选的场次`
                : bestEmpty.text}
            </Text>
            {!selectedDay && plan.evs.length > 0 && plan.budget < 8 ? (
              <Button
                label="预算增加 1 小时"
                variant="secondary"
                onPress={() => {
                  // 落到「下一个合法档位」，而不是 budget + 1：
                  // 档位是 [0,1,2,3,4,5,6,8]，从 6 加 1 会得到 7 —— 三个选择器
                  // 全部 selected=false，用户以为没生效，得再点一次才到 8。
                  const next = BUDGETS.find(h => h > plan.budget);
                  if (next != null) setBudget(next);
                }}
                style={styles.addBudget}
              />
            ) : null}
          </Card>
        )}
      </View>

      {zeroShown.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader
            title="零成本顺带"
            count={zeroShown.length}
            actionLabel={showZero ? '收起' : '展开'}
            onAction={() => {
              animateLayout();
              setShowZero(value => !value);
            }}
          />
          {showZero ? (
            <View style={styles.list}>
              {zeroShown.map(entry => (
                <Pressable
                  key={entry.m.id}
                  onPress={() => openMatch(entry.m.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`${teamName(entry.m.h)} 对 ${teamName(entry.m.a)}，指数 ${entry.index.toFixed(1)}`}
                  style={({ pressed }) => [styles.zeroRow, pressed && styles.pressed]}
                >
                  <Text style={styles.zeroTime}>{hm(entry.m.t)}</Text>
                  <Text style={styles.zeroTeams} numberOfLines={1}>
                    {teamName(entry.m.h)} vs {teamName(entry.m.a)}
                  </Text>
                  <Text style={styles.zeroIndex}>{entry.index.toFixed(1)}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {mineShown.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader
            title={`${weekWord}雷区`}
            count={mineShown.length}
            actionLabel={mineShown.length > 4 ? (showMinefield ? '收起' : '查看全部') : undefined}
            onAction={
              mineShown.length > 4
                ? () => {
                    animateLayout();
                    setShowMinefield(value => !value);
                  }
                : undefined
            }
          />
          <View style={styles.list}>
            {(showMinefield ? mineShown : mineShown.slice(0, 4)).map(item => (
              <Pressable
                key={item.m.id}
                onPress={() => openMatch(item.m.id)}
                accessibilityRole="button"
                accessibilityLabel={`${teamName(item.m.h)} 对 ${teamName(item.m.a)}，雷区，${hm(item.m.t)}`}
                style={({ pressed }) => [styles.mineRow, pressed && styles.pressed]}
              >
                <TriangleAlert size={15} color={colors.warn} />
                <View style={styles.mineText}>
                  <Text style={styles.mineTeams} numberOfLines={1}>
                    {teamName(item.m.h)} vs {teamName(item.m.a)}
                  </Text>
                  <Text style={styles.mineReason} numberOfLines={1}>
                    {item.reason}
                  </Text>
                </View>
                <Text style={styles.mineTime}>{hm(item.m.t)}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {altShown.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader title="备选" count={altShown.length} />
          <View style={styles.list}>
            {altShown.map(entry => (
              <View key={entry.m.id} style={styles.altCardRow}>
                <Pressable
                  onPress={() => openMatch(entry.m.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`${teamName(entry.m.h)} 对 ${teamName(entry.m.a)}，指数 ${entry.index.toFixed(1)}`}
                  style={({ pressed }) => [styles.altRow, pressed && styles.pressed]}
                >
                  <View style={styles.altDate}>
                    <Text style={styles.altTime}>{hm(entry.m.t)}</Text>
                    <Text style={styles.altDay}>{zhDate(entry.m.t.split('T')[0])}</Text>
                  </View>
                  <Text style={styles.altTeams} numberOfLines={1}>
                    {teamName(entry.m.h)} vs {teamName(entry.m.a)}
                  </Text>
                  <Text style={styles.altIndex}>{entry.index.toFixed(1)}</Text>
                </Pressable>
                {showRisk ? (
                  <Pressable
                    onPress={() => {
                      void Haptics.selectionAsync();
                      animateLayout();
                      togglePin(activeWeekKey, entry.m.id, currentWeekStart);
                      toast.success('已固定入选本周精选');
                    }}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={`固定入选 ${teamName(entry.m.h)} 对 ${teamName(entry.m.a)}`}
                    style={({ pressed }) => [styles.altPinBtn, pressed && styles.pressed]}
                  >
                    <Pin size={12} color={colors.accent} />
                    <Text style={styles.altPinText}>固定入选</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {nightExtras.length > 0 ? (
        <View style={styles.section}>
          <SectionHeader title="该晚其他场次" count={nightExtras.length} />
          <View style={styles.list}>
            {nightExtras.map(m => (
              <Pressable
                key={m.id}
                onPress={() => openMatch(m.id)}
                accessibilityRole="button"
                accessibilityLabel={`${teamName(m.h)} 对 ${teamName(m.a)}，${hm(m.t)}`}
                style={({ pressed }) => [styles.otherRow, pressed && styles.pressed]}
              >
                <Text style={styles.otherTime}>{hm(m.t)}</Text>
                <Text style={styles.otherTeams} numberOfLines={1}>
                  {teamName(m.h)} vs {teamName(m.a)}
                </Text>
                <SleepBadge tier={sleepTier(m.t)} />
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      <Text style={styles.footer}>
        「{weekWord}精选」按睡眠预算与看点做二维背包，不是睡眠额度；零成本场次不计入。
      </Text>
    </Screen>
  );
}

function PickRow({
  entry,
  kickoffGroup,
  interactive,
  isPinned,
  onPress,
  onTogglePin,
  onExclude,
  onSwapWithGroupItem,
  onOpenAlt,
}: {
  entry: Entry;
  kickoffGroup?: KickoffGroup;
  interactive: boolean;
  isPinned: boolean;
  onPress: () => void;
  onTogglePin: () => void;
  onExclude: () => void;
  onSwapWithGroupItem: (altId: string) => void;
  onOpenAlt: (altId: string) => void;
}) {
  const [groupOpen, setGroupOpen] = useState(false);
  const match = entry.m;
  const tier = sleepTier(match.t);
  const night = owlDay(match.t);
  const dateLabel =
    night === match.t.slice(0, 10)
      ? match.t.slice(5, 10).replace('-', '/')
      : `${night.slice(5).replace('-', '/')} 夜`;
  const groupAlternatives = kickoffGroup
    ? kickoffGroup.entries.filter(x => x.m.id !== match.id)
    : [];
  const groupSize = kickoffGroup?.entries.length ?? 0;
  const stakeLabel = entry.ev.stakes?.label;
  const reason = entry.ev.isFollowed
    ? stakeLabel
      ? `主队出战 · ${stakeLabel}`
      : '主队出战'
    : entry.ev.rivalry
      ? entry.ev.rivalry
      : stakeLabel
        ? stakeLabel
        : entry.ev.keyNode
          ? '故事线关键节点'
          : entry.ev.star >= 3
            ? '焦点战'
            : '跨联赛焦点';

  return (
    <View style={[styles.pickCard, isPinned && styles.pickCardPinned]}>
      <View style={[styles.pickBar, { backgroundColor: leagueColor(match.l) }]} />
      <View style={styles.pickBody}>
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={`${teamName(match.h)} 对 ${teamName(match.a)}，${dateLabel} ${hm(match.t)}，指数 ${entry.index.toFixed(1)}`}
          style={({ pressed }) => [styles.pickMainPressable, pressed && styles.pressed]}
        >
          <View style={styles.pickTime}>
            <Text style={styles.pickTimeText}>{hm(match.t)}</Text>
            <Text style={styles.pickDate}>{dateLabel}</Text>
          </View>
          <View style={styles.pickMain}>
            <View style={styles.pickTop}>
              <Text style={styles.pickLeague}>{leagueName(match.l)}</Text>
              <SleepBadge tier={tier} />
              {isPinned ? (
                <View style={styles.pinnedPill}>
                  <Text style={styles.pinnedPillText}>已固定</Text>
                </View>
              ) : null}
              <Text style={styles.pickIndex}>{entry.index.toFixed(1)}</Text>
            </View>
            <View style={styles.pickTeams}>
              <Crest id={match.h} size={20} />
              <Text style={styles.pickTeamName} numberOfLines={1}>
                {teamName(match.h)}
              </Text>
              <Text style={styles.pickVs}>vs</Text>
              <Crest id={match.a} size={20} />
              <Text style={styles.pickTeamName} numberOfLines={1}>
                {teamName(match.a)}
              </Text>
            </View>
            <Text style={styles.pickReason} numberOfLines={1}>
              {reason}
            </Text>
          </View>
        </Pressable>

        {groupAlternatives.length > 0 ? (
          <View style={styles.groupBlock}>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync();
                animateLayout();
                setGroupOpen(v => !v);
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityState={{ expanded: groupOpen }}
              style={({ pressed }) => [styles.groupToggleBtn, pressed && styles.pressed]}
            >
              <Text style={styles.pickConflict} numberOfLines={1}>
                同时开球其他 {groupAlternatives.length} 场（共 {groupSize} 场）
              </Text>
              {groupOpen ? (
                <ChevronUp size={14} color={colors.warn} />
              ) : (
                <ChevronDown size={14} color={colors.warn} />
              )}
            </Pressable>
            {groupOpen ? (
              <View style={styles.groupList}>
                {groupAlternatives.map(alt => (
                  <View key={alt.m.id} style={styles.groupAltRow}>
                    <Pressable
                      onPress={() => onOpenAlt(alt.m.id)}
                      hitSlop={6}
                      accessibilityRole="button"
                      style={({ pressed }) => [styles.groupAltInfo, pressed && styles.pressed]}
                    >
                      <Text style={styles.groupAltLeague}>{leagueName(alt.m.l)}</Text>
                      <Text style={styles.groupAltTeams} numberOfLines={1}>
                        {teamName(alt.m.h)} vs {teamName(alt.m.a)}
                      </Text>
                      <Text style={styles.groupAltIndex}>{alt.index.toFixed(1)}</Text>
                    </Pressable>
                    {interactive ? (
                      <Pressable
                        onPress={() => onSwapWithGroupItem(alt.m.id)}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={`换看 ${teamName(alt.m.h)} 对 ${teamName(alt.m.a)}`}
                        style={({ pressed }) => [styles.groupSwapBtn, pressed && styles.pressed]}
                      >
                        <Text style={styles.groupSwapText}>换看</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {interactive ? (
          <View style={styles.pickActions}>
            <Pressable
              onPress={onTogglePin}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={isPinned ? '取消固定本场' : '固定本场'}
              style={({ pressed }) => [
                styles.pickActionBtn,
                isPinned && styles.pickActionBtnActive,
                pressed && styles.pressed,
              ]}
            >
              <Pin size={12} color={isPinned ? colors.accent : colors.textSecondary} />
              <Text style={[styles.pickActionText, isPinned && styles.pickActionTextActive]}>
                {isPinned ? '取消固定' : '固定本场'}
              </Text>
            </Pressable>
            <Pressable
              onPress={onExclude}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="换掉本场"
              style={({ pressed }) => [styles.pickActionBtn, pressed && styles.pressed]}
            >
              <SkipForward size={12} color={colors.textSecondary} />
              <Text style={styles.pickActionText}>换掉本场</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: spacing.xs,
  },
  title: { color: colors.text, fontSize: fontSize.xxl, fontWeight: weight.title, letterSpacing: 0.3 },
  subline: { color: colors.textFaint, fontSize: fontSize.xs, marginTop: 2 },
  weekNav: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  navButton: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  todayButton: {
    minHeight: 30,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  todayButtonActive: { borderColor: colors.accent, backgroundColor: colors.goldSoft },
  todayText: { color: colors.textMuted, fontSize: fontSize.xs, fontWeight: weight.title },
  todayTextActive: { color: colors.accent },
  budgetCard: { gap: spacing.sm },
  budgetTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  eyebrow: { color: colors.textFaint, fontSize: fontSize.xs, fontWeight: weight.title },
  budgetValue: {
    color: colors.resource,
    fontSize: fontSize.xxl,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  budgetUnit: { color: colors.textMuted, fontSize: fontSize.sm, fontWeight: weight.label },
  budgetStats: { alignItems: 'flex-end', gap: 3 },
  budgetStat: { color: colors.textMuted, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  budgetStatWarn: {
    color: colors.warn,
    fontSize: fontSize.xs,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  overrideBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingTop: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.hairline,
  },
  overrideSummary: {
    flex: 1,
    minWidth: 0,
    color: colors.accent,
    fontSize: fontSize.xs,
    fontWeight: weight.title,
  },
  overrideResetBtn: {
    minHeight: 32,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: withAlpha(colors.accent, 0.35),
    backgroundColor: colors.goldSoft,
  },
  overrideResetText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  budgetBarTrack: {
    height: 7,
    borderRadius: radius.pill,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    flexDirection: 'row',
    overflow: 'hidden',
    gap: 2,
  },
  budgetBarSegment: {
    height: '100%',
    borderRadius: radius.pill,
  },
  budgetRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, paddingTop: spacing.xs },
  hint: { color: colors.textFaint, fontSize: fontSize.xs, lineHeight: 17 },
  section: { gap: spacing.sm },
  ratio: { color: colors.textFaint, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  exportBtn: {
    minHeight: 32,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: withAlpha(colors.accent, 0.35),
    backgroundColor: withAlpha(colors.accent, 0.08),
    alignItems: 'center',
    justifyContent: 'center',
  },
  exportBtnText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  filterBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    minHeight: 34,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: withAlpha(colors.accent, 0.28),
    backgroundColor: withAlpha(colors.accent, 0.06),
  },
  filterText: { flex: 1, minWidth: 0, color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  blockNightChip: {
    minHeight: 32,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.control,
    backgroundColor: colors.panel,
  },
  blockNightChipActive: {
    borderColor: withAlpha(colors.warn, 0.5),
    backgroundColor: 'rgba(224,168,46,0.12)',
  },
  blockNightText: { color: colors.textSecondary, fontSize: fontSize.xs, fontWeight: weight.title },
  blockNightTextActive: { color: colors.warn },
  filterClear: { flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 3, paddingVertical: 4 },
  filterClearText: { color: colors.textMuted, fontSize: fontSize.xs },
  list: {
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.card,
    overflow: 'hidden',
  },
  emptyCard: { alignItems: 'center', gap: spacing.xs },
  emptyTitle: { color: colors.textSecondary, fontSize: fontSize.sm, textAlign: 'center' },
  addBudget: { marginTop: spacing.sm, minHeight: 44 },
  pickCard: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  pickCardPinned: {
    backgroundColor: withAlpha(colors.accent, 0.03),
  },
  pickBar: { width: 3, alignSelf: 'stretch' },
  pickBody: { flex: 1 },
  pickMainPressable: {
    flexDirection: 'row',
    minHeight: 80,
  },
  pickTime: { width: 60, padding: spacing.md, gap: 2 },
  pickTimeText: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  pickDate: { color: colors.textFaint, fontSize: fontSize.xs },
  pickMain: { flex: 1, paddingVertical: spacing.md, paddingRight: spacing.md, gap: 6 },
  pickTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  pickLeague: { color: colors.textMuted, fontSize: fontSize.xs },
  pinnedPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: withAlpha(colors.accent, 0.4),
    backgroundColor: colors.goldSoft,
  },
  pinnedPillText: { color: colors.accent, fontSize: 10, fontWeight: weight.title },
  pickIndex: {
    marginLeft: 'auto',
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  pickTeams: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pickTeamName: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.label, maxWidth: '34%' },
  pickVs: { color: colors.textFaint, fontSize: fontSize.xs },
  pickReason: { color: colors.textFaint, fontSize: fontSize.xs },
  groupBlock: {
    paddingLeft: 60,
    paddingRight: spacing.md,
    paddingBottom: spacing.xs,
    gap: spacing.xs,
  },
  groupToggleBtn: {
    minHeight: 32,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
    borderRadius: radius.control,
    backgroundColor: 'rgba(224,168,46,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(224,168,46,0.22)',
  },
  pickConflict: { flex: 1, color: colors.warn, fontSize: fontSize.xs, fontWeight: weight.title },
  groupList: {
    gap: 4,
    paddingTop: 2,
  },
  groupAltRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingLeft: spacing.sm,
    borderRadius: radius.control,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  groupAltInfo: {
    flex: 1,
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  groupAltLeague: { color: colors.textFaint, fontSize: fontSize.xs },
  groupAltTeams: { flex: 1, color: colors.textSecondary, fontSize: fontSize.xs },
  groupAltIndex: { color: colors.textMuted, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  groupSwapBtn: {
    minHeight: 32,
    flexShrink: 0,
    paddingHorizontal: spacing.sm,
    justifyContent: 'center',
    alignItems: 'center',
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.hairline,
  },
  groupSwapText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  pickActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  pickActionBtn: {
    minHeight: 32,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm + 2,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.panel,
  },
  pickActionBtnActive: {
    borderColor: withAlpha(colors.accent, 0.45),
    backgroundColor: colors.goldSoft,
  },
  pickActionText: { color: colors.textSecondary, fontSize: fontSize.xs, fontWeight: weight.label },
  pickActionTextActive: { color: colors.accent, fontWeight: weight.title },
  zeroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  zeroTime: {
    width: 42,
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontVariant: ['tabular-nums'],
  },
  zeroTeams: { flex: 1, color: colors.textSecondary, fontSize: fontSize.sm },
  zeroIndex: { color: colors.textMuted, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  mineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 58,
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  mineText: { flex: 1, gap: 2 },
  mineTeams: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title },
  mineReason: { color: colors.textFaint, fontSize: fontSize.xs },
  mineTime: { color: colors.textMuted, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  advice: { color: colors.textMuted, fontSize: fontSize.xs, lineHeight: 18, marginTop: spacing.sm },
  otherRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  otherTime: {
    width: 40,
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontVariant: ['tabular-nums'],
  },
  otherTeams: { flex: 1, color: colors.textSecondary, fontSize: fontSize.xs },
  altCardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
    gap: spacing.sm,
  },
  altRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 52,
    paddingLeft: spacing.md,
  },
  altPinBtn: {
    minHeight: 32,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: withAlpha(colors.accent, 0.35),
    backgroundColor: colors.goldSoft,
  },
  altPinText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: weight.title },
  altDate: { width: 70, gap: 1 },
  altTime: { color: colors.textSecondary, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  altDay: { color: colors.textFaint, fontSize: fontSize.xs },
  altTeams: { flex: 1, color: colors.textSecondary, fontSize: fontSize.sm },
  altIndex: { color: colors.textMuted, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  footer: { color: colors.textFaint, fontSize: fontSize.xs, lineHeight: 17, textAlign: 'center' },
  crunchCard: {
    borderColor: withAlpha(colors.warn, 0.35),
    backgroundColor: withAlpha(colors.warn, 0.08),
    gap: spacing.sm,
  },
  crunchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  crunchTextCol: { flex: 1, gap: 2 },
  crunchTitle: { color: colors.text, fontSize: fontSize.sm, fontWeight: weight.title },
  crunchMeta: { color: colors.warn, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  crunchBtn: {
    minHeight: 44,
    flexShrink: 0,
    paddingHorizontal: spacing.md,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: withAlpha(colors.warn, 0.4),
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  crunchBtnText: { color: colors.warn, fontSize: fontSize.xs, fontWeight: weight.title },
  pressed: { opacity: 0.8 },
});
