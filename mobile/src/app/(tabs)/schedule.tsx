import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Check, ChevronDown, Search, X } from 'lucide-react-native';

import { LEAGUE_ORDER, getFixtures, leagueName } from '@data/index.js';
import {
  computeScheduleRows,
  owlDayOffset,
} from '@core/owl.js';
import { nightOf } from '@core/engine.js';
import { unrevealedTonightIds } from '@core/reveal.js';
import { weekdayOf, zhDate } from '@core/format.js';
import { syncNow } from '@/data/sync/run';
import StandingsPanel from '@/components/StandingsPanel';
import { animateLayout } from '@/lib/layoutAnimation';
import { useNow } from '@/lib/useNow';
import { useAppStore, useDataRev } from '@/state/app';
import { usePrefs } from '@/state/prefs';
import { useSyncState } from '@/data/sync/useSync';
import { Chip } from '@/ui/Chip';
import { EmptyState } from '@/ui/EmptyState';
import { MatchRow } from '@/ui/MatchRow';
import { SegmentedControl } from '@/ui/SegmentedControl';
import { Sheet } from '@/ui/Sheet';
import { colors, fontSize, radius, spacing, weight } from '@/ui/theme';
import type { Match } from '@/types';

type Row =
  | { type: 'date'; key: string; date: string; count: number; tbdCount?: number }
  | { type: 'match'; key: string; m: Match };

type DateSection = {
  date: string;
  count: number;
  tbdCount: number;
  data: Match[];
};

type Filters = {
  leagues: string[];
  onlyFollowed: boolean;
  query: string;
};

const DEFAULT_FILTERS = (): Filters => ({
  leagues: [...LEAGUE_ORDER],
  onlyFollowed: false,
  query: '',
});

export default function ScheduleScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ q?: string; date?: string; nav?: string }>();
  const prefs = usePrefs();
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
  const handleOpenMatch = useCallback(
    (id: string) => {
      router.push({ pathname: '/match/[id]', params: { id } });
    },
    [router]
  );
  const { syncing, quickSyncing } = useSyncState();

  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [selectedDate, setSelectedDate] = useState<string | 'all' | null>(null);
  const [mode, setMode] = useState<'schedule' | 'standings'>('schedule');
  const [tableLeague, setTableLeague] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const appliedParams = useRef<string | null>(null);

  const today = nightOf(now);
  const activeDate = selectedDate ?? today;

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const spoilerExcludedIds = useMemo(
    () => unrevealedTonightIds(getFixtures(), now, prefs.spoilerFree, revealedIds),
    [now, prefs.spoilerFree, revealedIds, rev]
  );

  useEffect(() => {
    const key = `${params.nav ?? ''}|${params.q ?? ''}|${params.date ?? ''}`;
    if (appliedParams.current === key) return;
    appliedParams.current = key;
    if (params.q) {
      setFilters(current => ({ ...current, query: params.q as string }));
    }
    if (params.date) {
      setSelectedDate(params.date);
    }
  }, [params.nav, params.q, params.date]);

  const todayTs = useMemo(() => Date.parse(`${today}T12:00:00Z`), [today]);
  const dates = useMemo(
    () => Array.from({ length: 15 }, (_, index) => owlDayOffset(index - 2, todayTs)),
    [todayTs]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev 是数据修订触发器；body 读模块级 fixtures
  const rows = useMemo(() => {
    if (mode === 'standings' || filters.leagues.length === 0) return [] as Row[];
    return computeScheduleRows(0, prefs, {
      leagues: filters.leagues,
      onlyFollowed: filters.onlyFollowed,
      query: filters.query,
    }) as Row[];
  }, [mode, prefs, filters, rev]);

  // 日期条计数必须与当前筛选后的列表同口径：
  // 只看意甲时，日期卡不应继续显示全季 23 场。
  const counts = useMemo(() => {
    const map: Record<string, { count: number; tbdCount: number }> = {};
    for (const row of rows) {
      if (row.type === 'date') {
        map[row.date] = { count: row.count, tbdCount: row.tbdCount ?? 0 };
      }
    }
    return map;
  }, [rows]);

  const followedDates = useMemo(() => {
    const s = new Set<string>();
    if (!prefs.followedTeams.length) return s;
    let curDate = '';
    for (const row of rows) {
      if (row.type === 'date') {
        curDate = row.date;
      } else if (
        curDate &&
        (prefs.followedTeams.includes(row.m.h) || prefs.followedTeams.includes(row.m.a))
      ) {
        s.add(curDate);
      }
    }
    return s;
  }, [rows, prefs.followedTeams]);

  const visibleRows = useMemo(() => {
    if (activeDate === 'all') return rows;
    const start = rows.findIndex(row => row.type === 'date' && row.date === activeDate);
    if (start < 0) return [];
    let end = rows.length;
    for (let index = start + 1; index < rows.length; index += 1) {
      if (rows[index].type === 'date') {
        end = index;
        break;
      }
    }
    return rows.slice(start, end);
  }, [rows, activeDate]);

  const sections = useMemo(() => {
    const result: DateSection[] = [];
    let current: DateSection | null = null;
    for (const row of visibleRows) {
      if (row.type === 'date') {
        current = {
          date: row.date,
          count: row.count,
          tbdCount: row.tbdCount ?? 0,
          data: [],
        };
        result.push(current);
      } else if (current) {
        current.data.push(row.m);
      }
    }
    return result.filter(section => section.data.length > 0);
  }, [visibleRows]);

  const refresh = useCallback(() => {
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
        setRefreshNote('比分更新失败，沿用本地数据');
      })
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    if (!refreshNote) return undefined;
    const timer = setTimeout(() => setRefreshNote(null), 2400);
    return () => clearTimeout(timer);
  }, [refreshNote]);

  const allLeaguesSelected = filters.leagues.length === LEAGUE_ORDER.length;
  const standingsLeague = useMemo(() => {
    const supported = filters.leagues.filter(code => code !== 'SCG');
    return supported.length === 1 ? supported[0] : 'PL';
  }, [filters.leagues]);
  // 在赛程页内切换模式时保留榜单联赛选择；筛选条件变化后再回到筛选联赛
  // biome-ignore lint/correctness/useExhaustiveDependencies: standingsLeague 是重置触发器；筛选推导联赛变化时清掉页内选择
  useEffect(() => {
    setTableLeague(null);
  }, [standingsLeague]);
  const activeTableLeague = tableLeague ?? standingsLeague;
  const leagueFilterLabel = allLeaguesSelected
    ? '全部联赛'
    : filters.leagues.length === 0
      ? '未选联赛'
      : `${filters.leagues.length} 个联赛`;
  const filtersDirty = !allLeaguesSelected || filters.onlyFollowed;
  const hasFollowedTeams = prefs.followedTeams.length > 0;
  const onlyFollowedWithoutTeams = filters.onlyFollowed && !hasFollowedTeams;

  const toggleLeague = (code: string) => {
    setFilters(current => {
      const selected = current.leagues.includes(code);
      const leagues = selected
        ? current.leagues.filter(item => item !== code)
        : [...current.leagues, code];
      return { ...current, leagues };
    });
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <View style={styles.modeControl}>
            <SegmentedControl
              value={mode}
              onChange={value => {
                animateLayout();
                setMode(value === 'standings' ? 'standings' : 'schedule');
              }}
              options={[
                { key: 'schedule', label: '赛程' },
                { key: 'standings', label: '积分榜' },
              ]}
            />
          </View>
          <Pressable
            onPress={() => router.push('/search')}
            style={styles.iconButton}
            hitSlop={2}
            accessibilityLabel="搜索球队或比赛"
          >
            <Search size={18} color={colors.textSecondary} />
          </Pressable>
        </View>
        <Text style={[styles.subline, mode === 'schedule' && (checking || syncing || quickSyncing || refreshNote) && styles.sublineNote]}>
          {mode === 'standings'
            ? '本地已同步赛果 · 同分简化排序'
            : checking
              ? '正在检查比分…'
              : syncing || quickSyncing
                ? '正在更新比分…'
                : refreshNote ?? '全季赛程 · 北京时间 · 夜猫日口径'}
        </Text>
      </View>

      {mode === 'standings' ? (
        <StandingsPanel
          initialLeague={activeTableLeague}
          onLeagueChange={setTableLeague}
        />
      ) : (
        <>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.dateScroll}
        contentContainerStyle={styles.dateStrip}
      >
        <Pressable
          onPress={() => setSelectedDate('all')}
          accessibilityRole="button"
          accessibilityState={{ selected: activeDate === 'all' }}
          accessibilityLabel="全季赛程"
          style={[styles.dateCard, styles.allCard, activeDate === 'all' && styles.dateCardActive]}
        >
          <Text style={[styles.dateWeekday, activeDate === 'all' && styles.dateActiveText]}>
            全季
          </Text>
          <Text style={[styles.dateDay, activeDate === 'all' && styles.dateActiveText]}>
            {rows.filter(row => row.type === 'match').length}
          </Text>
          <Text style={styles.dateCount}>场</Text>
        </Pressable>
        {dates.map(date => {
          const active = activeDate === date;
          const isToday = date === today;
          const dateInfo = counts[date];
          const count = dateInfo?.count ?? 0;
          const tbdCount = dateInfo?.tbdCount ?? 0;
          const hasFollowed = followedDates.has(date);
          return (
            <Pressable
              key={date}
              onPress={() => setSelectedDate(date)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${zhDate(date)} ${weekdayOf(date)}，${
                count > 0 && tbdCount === count ? `待定 ${count} 场` : `${count} 场`
              }`}
              style={[
                styles.dateCard,
                isToday && !active && styles.dateCardToday,
                active && styles.dateCardActive,
              ]}
            >
              {hasFollowed ? <View style={styles.dateFollowDot} /> : null}
              <Text style={[styles.dateWeekday, active && styles.dateActiveText]}>
                {isToday ? '今天' : weekdayOf(date).replace('周', '')}
              </Text>
              <Text style={[styles.dateDay, active && styles.dateActiveText]}>
                {date.slice(8)}
              </Text>
              <Text style={[styles.dateCount, active && styles.dateActiveCount]}>
                {count > 0 ? (tbdCount === count ? `待定 ${count}` : `${count} 场`) : '—'}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <View style={styles.filterBlock}>
        <View style={styles.filterRow}>
          <Chip
            icon={<ChevronDown size={13} color={colors.textMuted} />}
            onPress={() => setFiltersOpen(true)}
          >
            {leagueFilterLabel}
          </Chip>
          <Chip
            selected={filters.onlyFollowed}
            onPress={() => {
              if (!hasFollowedTeams && !filters.onlyFollowed) {
                router.push('/team-picker');
                return;
              }
              setFilters(current => ({ ...current, onlyFollowed: !current.onlyFollowed }));
            }}
          >
            只看关注
          </Chip>
          {activeDate !== today ? (
            <Chip tone="accent" onPress={() => setSelectedDate(today)}>
              回到今天
            </Chip>
          ) : null}
          {filtersDirty ? (
            <Pressable
              onPress={() =>
                setFilters(current => ({
                  ...current,
                  leagues: [...LEAGUE_ORDER],
                  onlyFollowed: false,
                }))
              }
              hitSlop={8}
              style={styles.resetHit}
            >
              <Text style={styles.reset}>重置</Text>
            </Pressable>
          ) : null}
        </View>
        {filters.query ? (
          <View style={styles.queryRow}>
            <Text style={styles.queryText} numberOfLines={1}>
              搜索：{filters.query}
            </Text>
            <Pressable
              hitSlop={15}
              onPress={() => setFilters(current => ({ ...current, query: '' }))}
              accessibilityLabel="清除搜索"
            >
              <X size={14} color={colors.textMuted} />
            </Pressable>
          </View>
        ) : null}
      </View>

      <View style={styles.listWrap}>
        <SectionList<Match, DateSection>
          sections={sections}
          keyExtractor={item => item.id}
          showsVerticalScrollIndicator={false}
          stickySectionHeadersEnabled
          refreshing={checking}
          onRefresh={refresh}
          contentContainerStyle={styles.listContent}
          renderSectionHeader={({ section }) => (
            <View style={styles.dateHeader}>
              <Text style={styles.dateHeaderText}>{zhDate(section.date)}</Text>
              <Text style={styles.dateHeaderWeek}>{weekdayOf(section.date)}</Text>
              <Text style={styles.dateHeaderCount}>
                {section.tbdCount > 0
                  ? `${section.count} 场（待定 ${section.tbdCount}）`
                  : `${section.count} 场`}
              </Text>
            </View>
          )}
          renderItem={({ item, index, section }) => {
            const isFirst = index === 0;
            const isLast = index === section.data.length - 1;
            return (
              <View
                style={[
                  styles.matchWrap,
                  isFirst && styles.matchWrapFirst,
                  isLast && styles.matchWrapLast,
                ]}
              >
                <MatchRow
                  match={item}
                  now={now}
                  prefs={prefs}
                  excludeIds={spoilerExcludedIds}
                  isLast={isLast}
                  onPress={handleOpenMatch}
                />
              </View>
            );
          }}
          ListEmptyComponent={
            <EmptyState
              icon={<Search size={20} color={colors.textMuted} />}
              title={onlyFollowedWithoutTeams ? '还没有关注球队' : '这一天没有比赛'}
              description={
                onlyFollowedWithoutTeams
                  ? '先添加关注球队，或关闭「只看关注」查看全部场次。'
                  : filters.query
                    ? '当前搜索或筛选条件下没有匹配的场次。'
                    : '换个日期，或查看全季赛程。'
              }
              actionLabel={onlyFollowedWithoutTeams ? '去添加关注' : '查看全部'}
              onAction={() => {
                if (onlyFollowedWithoutTeams) {
                  router.push('/team-picker');
                  return;
                }
                setSelectedDate('all');
                setFilters(DEFAULT_FILTERS());
              }}
            />
          }
        />
      </View>
        </>
      )}

      <Sheet visible={filtersOpen} onClose={() => setFiltersOpen(false)} title="筛选联赛">
        <View style={styles.sheetHeader}>
          <Text style={styles.sheetHint}>选择要显示的联赛</Text>
          <View style={styles.sheetActions}>
            <Pressable
              onPress={() =>
                setFilters(current => ({ ...current, leagues: [...LEAGUE_ORDER] }))
              }
              hitSlop={8}
              style={styles.resetHit}
            >
              <Text style={styles.reset}>全选</Text>
            </Pressable>
            <Pressable
              onPress={() => setFilters(current => ({ ...current, leagues: [] }))}
              hitSlop={8}
              style={styles.resetHit}
            >
              <Text style={styles.reset}>清空</Text>
            </Pressable>
          </View>
        </View>
        <View style={styles.leagueChips}>
          {LEAGUE_ORDER.map(code => {
            const active = filters.leagues.includes(code);
            return (
              <Chip
                key={code}
                selected={active}
                icon={active ? <Check size={12} color={colors.accent} /> : undefined}
                onPress={() => toggleLeague(code)}
              >
                {leagueName(code)}
              </Chip>
            );
          })}
        </View>
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs,
    paddingBottom: spacing.sm,
    gap: 2,
  },
  headerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  modeControl: { flex: 1, minWidth: 0 },
  subline: { color: colors.textFaint, fontSize: fontSize.xs, marginTop: 2 },
  sublineNote: { color: colors.textMuted },
  iconButton: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  dateScroll: { flexGrow: 0, flexShrink: 0, height: 78 },
  dateStrip: { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.xs },
  dateCard: {
    width: 54,
    minHeight: 66,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.panel,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
  },
  allCard: { width: 58 },
  resetHit: { minHeight: 32, justifyContent: 'center' },
  reset: { color: colors.textMuted, fontSize: fontSize.xs, fontWeight: weight.title },
  dateCardToday: { borderColor: colors.control },
  dateCardActive: { borderColor: colors.accent, backgroundColor: colors.raised },
  dateFollowDot: {
    position: 'absolute',
    top: 5,
    right: 5,
    width: 5,
    height: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  dateWeekday: { color: colors.textFaint, fontSize: fontSize.xs },
  dateDay: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: weight.title,
    fontVariant: ['tabular-nums'],
  },
  dateCount: { color: colors.textFaint, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  dateActiveText: { color: colors.accent },
  dateActiveCount: { color: colors.textSecondary },
  filterBlock: { paddingTop: spacing.sm, gap: spacing.sm },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  sheetHint: { color: colors.textMuted, fontSize: fontSize.sm },
  sheetActions: { flexDirection: 'row', gap: spacing.md },
  leagueChips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  queryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.control,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  queryText: { flex: 1, color: colors.textSecondary, fontSize: fontSize.xs },
  listWrap: { flex: 1, minHeight: 0, marginTop: spacing.sm },
  listContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxl },
  dateHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: colors.bg,
  },
  dateHeaderText: { color: colors.text, fontSize: fontSize.md, fontWeight: weight.title },
  dateHeaderWeek: { color: colors.textFaint, fontSize: fontSize.xs },
  dateHeaderCount: { marginLeft: 'auto', color: colors.textFaint, fontSize: fontSize.xs, fontVariant: ['tabular-nums'] },
  matchWrap: {
    backgroundColor: colors.card,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: colors.hairline,
    overflow: 'hidden',
  },
  matchWrapFirst: {
    borderTopWidth: 1,
    borderTopLeftRadius: radius.card,
    borderTopRightRadius: radius.card,
  },
  matchWrapLast: {
    borderBottomWidth: 1,
    borderBottomLeftRadius: radius.card,
    borderBottomRightRadius: radius.card,
    marginBottom: spacing.xs,
  },
});
