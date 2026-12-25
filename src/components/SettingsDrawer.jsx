import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestScoreSync, SYNC_STATUS_BUSY } from '../api/score-sync.js';
import { hm } from '../core/format.js';
import { ICS_RANGES } from '../core/ics.js';
import { defaultPrefs } from '../core/prefs.js';
import { queueWithMatches } from '../core/queue.js';
import {
  FOLLOWABLE_LEAGUES,
  getFixtures,
  LEAGUE_NAMES,
  leagueColor,
  leagueName,
  TEAM_MAP,
  teamName
} from '../data/index.js';
import { useBufferedRange } from '../hooks/useBufferedRange.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { exportMatchesToIcs } from '../lib/export-ics.js';
import { BrandLogo, Button, Chip, Crest, Fieldset, Hint, Meta, RemovableChip, Segmented, Switch, TogglePill } from './atoms.jsx';
import { IconClose, IconReset } from './icons.jsx';
import { clearLineMemory, loadLineMemory } from './line-memory-storage.js';
import TeamPicker from './TeamPicker.jsx';

const LEAGUE_RULE =
  '关注联赛会给该联赛的场次 +8 夜猫指数。仅当已选少于 6 个时生效 —— 全选等于没有偏好，加成为 0。';

const FOLLOWED_TEAM_RULE =
  '主队与客队任一方命中即视为「主队出战」：进入今晚之选的高优先区，并在背包规划里预算内必保。';

const SERVICE_RULE =
  '本机单机产品：赛程与算法只读本地快照，不联网也能完整使用；直播代理与比分保鲜需要本地服务在跑。';

const DRAWER_TABS = [
  { id: 'rules', label: '观赛与睡眠' },
  { id: 'quick', label: '关注与补看' },
  { id: 'system', label: '系统与数据' }
];

/**
 * 偏好与数据控制抽屉（右侧滑出，500px，三页签收口）
 *
 * 宽屏个人资产主力已升格为顶栏「我的看台」主视图；这里专注高频规则开关、
 * 看球过程中的快捷管理，以及桌面托盘/日历/底层服务诊断。
 */
export default function SettingsDrawer({
  open,
  initialTab = 'rules',
  prefs,
  onPrefsChange,
  onClose,
  onRerunOnboarding,
  onReplaySplash,
  onDataRefresh,
  dataRev = 0,
  updateState,
  onOpenUpdateModal,
  watchLater = [],
  onRemoveWatchLater,
  onMarkWatchLaterWatched,
  onToggleWatchLater,
  onOpenMorningDigest,
  weekIds = null,
  desktopSettings = null,
  onDesktopSettingsChange,
  radarEnabled = true,
  onRadarEnabledChange,
  onOpenSeasonReport,
  onOpenLanPair,
  onOpenMeView = null,
  onManageTeams = null,
  returnFocusEl = null
}) {
  const leagueCount = prefs.followedLeagues.length;
  const bonusActive = leagueCount > 0 && leagueCount < 6;
  const closeBtnRef = useRef(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [activeTab, setActiveTab] = useState(initialTab);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab || 'rules');
    } else {
      setConfirmReset(false);
    }
  }, [open, initialTab]);

  useDialogFocus(open, closeBtnRef, returnFocusEl);

  const { health, refresh } = useServiceHealth(open);

  const [fresh, setFresh] = useState(null);
  const [lastSync, setLastSync] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const [freshAt, setFreshAt] = useState(0);

  useEffect(() => {
    if (!open) return undefined;
    setNowTs(Date.now());
    const timer = setInterval(() => setNowTs(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [open]);

  const loadFreshness = useCallback(async () => {
    try {
      const r = await fetch('/api/scores/status');
      if (!r.ok) return;
      const j = await r.json();
      setFresh(j?.freshness || null);
      setLastSync(j?.lastSync || null);
      setFreshAt(Date.now());
    } catch {
      setFresh(null);
      setLastSync(null);
      setFreshAt(0);
    }
  }, []);

  useEffect(() => {
    if (open) loadFreshness();
  }, [open, loadFreshness]);

  const [lineMemCount, setLineMemCount] = useState(0);
  useEffect(() => {
    if (!open) return;
    setLineMemCount(Object.keys(loadLineMemory()).length);
  }, [open]);

  /* ---- 日历导出（FR-09）---- */
  const [icsRange, setIcsRange] = useState('tonight');
  const [icsRemind, setIcsRemind] = useState(30);
  const [icsMsg, setIcsMsg] = useState(null);
  useEffect(() => {
    if (!open) setIcsMsg(null);
  }, [open]);

  const exportIcs = () => {
    setIcsMsg(null);
    try {
      const count = exportMatchesToIcs({
        fixtures: getFixtures(),
        range: icsRange,
        reminderMinutes: icsRemind,
        followedTeams: prefs.followedTeams,
        weekIds,
        nowTs: Date.now()
      });
      setIcsMsg({ ok: true, text: `已导出 ${count} 场` });
    } catch (err) {
      setIcsMsg({ ok: false, text: err?.message || '导出失败' });
    }
  };

  const runSync = async () => {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const outcome = await requestScoreSync({ apply: true });

      if (outcome.status === SYNC_STATUS_BUSY) {
        setSyncMsg({ ok: true, text: '已有同步任务在进行中，稍后自动更新' });
        await loadFreshness();
        refresh();
        return;
      }

      setSyncMsg({ ok: outcome.ok, degraded: !!outcome.degraded, text: outcome.text });
      if (outcome.ok && (outcome.status === 'updated' || outcome.status === 'partial_failure')) {
        await onDataRefresh?.({ fresh: true });
      }
      await loadFreshness();
      refresh();
    } catch (err) {
      setSyncMsg({ ok: false, text: err?.message || '同步失败' });
    } finally {
      setSyncing(false);
    }
  };

  const freshText = useMemo(() => {
    const endAt = fresh?.lastScoreEndAt || fresh?.lastScoreAt;
    if (!endAt) return '暂无已录比分';
    const elapsed = freshAt && nowTs > freshAt ? (nowTs - freshAt) / 3600000 : 0;
    const h = (fresh.staleHours ?? 0) + elapsed;
    if (h < 1) return '刚刚';
    if (h < 24) return `${h.toFixed(1)} 小时前`;
    return `${Math.floor(h / 24)} 天前`;
  }, [fresh, freshAt, nowTs]);

  const pendingSplit = useMemo(() => {
    const stale = Number(fresh?.stalePendingCount || 0);
    return { recent: Math.max(0, Number(fresh?.pendingCount || 0) - stale), stale };
  }, [fresh]);

  const syncText = useMemo(() => {
    if (!lastSync?.at) return '本次启动后未同步';
    const t = Date.parse(lastSync.at);
    if (!Number.isFinite(t)) return '时间未知';
    const h = (nowTs - t) / 3600000;
    if (h < 1 / 60) return '刚刚';
    if (h < 1) return `${Math.max(1, Math.round(h * 60))} 分钟前`;
    if (h < 24) return `${h.toFixed(1)} 小时前`;
    return `${Math.floor(h / 24)} 天前`;
  }, [lastSync, nowTs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: fresh/dataRev 是数据刷新触发器；body 读 getFixtures()
  const snapshotInfo = useMemo(() => {
    if (!open) return { count: '0', range: '—' };
    const list = getFixtures();
    const days = list.map(m => m.t.slice(0, 10)).sort();
    return {
      count: list.length.toLocaleString(),
      range: days.length ? `${days[0]} ~ ${days[days.length - 1]}` : '—'
    };
  }, [open, fresh, dataRev]);

  const patch = p => onPrefsChange({ ...prefs, ...p });
  const budgetSlider = useBufferedRange(prefs.weeklyBudget, v => patch({ weeklyBudget: v }));
  const toggleLeague = code =>
    patch({
      followedLeagues: prefs.followedLeagues.includes(code)
        ? prefs.followedLeagues.filter(x => x !== code)
        : [...prefs.followedLeagues, code]
    });

  const revokeSession = async () => {
    try {
      await fetch('/api/proxy/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true })
      });
    } finally {
      refresh();
    }
  };

  return (
    <>
      <div
        onClick={onClose}
        className={`fixed inset-0 z-scrim bg-black/60 transition-opacity ${
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        aria-hidden="true"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className={`fixed right-0 top-0 z-drawer flex h-full w-[min(500px,100vw)] flex-col border-l border-line-hairline bg-surface-panel shadow-pop transition-transform duration-200 ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
        aria-hidden={!open}
        inert={!open}
      >
        {/* 头部与三页签切换 */}
        <div className="border-b border-line-hairline px-5 pt-3.5 pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <BrandLogo size={24} rounded="md" />
              <div className="min-w-0">
                <h2 id="settings-title" className="font-headline text-base font-semibold text-text-primary">
                  偏好与数据
                </h2>
                <Meta className="mt-0.5 block truncate">
                  控制规则、个人关注快捷调整与本机服务诊断
                </Meta>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onOpenMeView && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    onClose();
                    onOpenMeView();
                  }}
                >
                  我的看台视图
                </Button>
              )}
              <button
                ref={closeBtnRef}
                type="button"
                onClick={onClose}
                aria-label="关闭设置"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-raised hover:text-text-primary"
              >
                <IconClose size={14} />
              </button>
            </div>
          </div>

          <div className="mt-3">
            <Segmented
              items={DRAWER_TABS}
              value={activeTab}
              onChange={setActiveTab}
              className="w-full [&>button]:flex-1 [&>button]:justify-center"
            />
          </div>
        </div>

        <div className="scrollbar-thin min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {activeTab === 'rules' && (
            <>
              <Fieldset title="熬夜额度与观赛规则">
                <div className="rounded-lg border border-line-hairline bg-surface-card px-3 py-2.5">
                  <div className="flex items-baseline justify-between">
                    <span className="text-xs text-text-secondary">每周额度</span>
                    <span className="font-num text-sm font-semibold tabular-nums text-resource">
                      {budgetSlider.value.toFixed(1)} 小时
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="8"
                    step="0.5"
                    value={budgetSlider.value}
                    onChange={e => budgetSlider.onChange(Number(e.target.value))}
                    onPointerUp={budgetSlider.commit}
                    onKeyUp={budgetSlider.commit}
                    onBlur={budgetSlider.commit}
                    className="mt-2 w-full accent-resource"
                    aria-label="每周熬夜额度"
                  />
                  <Meta className="mt-1 block">只约束熬夜场次；零成本（傍晚）场次不占额度。</Meta>
                </div>

                <div className="mt-2 space-y-1.5">
                  <SwitchRow
                    label="已赛场次默认隐藏比分"
                    hint="防剧透：列表与情报面板都只给「揭晓」入口，点开才显示比分。"
                    on={prefs.spoilerFree}
                    onChange={v => patch({ spoilerFree: v })}
                  />
                </div>
              </Fieldset>

              <Fieldset
                title="个人睡眠"
                hint="按自己的起床时间估算看完比赛后的剩余睡眠；支持区分工作日与周末（周五/六夜）起床时间。"
              >
                <SwitchRow
                  label="启用睡眠账本"
                  hint="启用后 Hero、周规划与比赛详情会显示个人剩余睡眠；低于底线会明确提示。"
                  on={prefs.sleepEnabled}
                  onChange={v => patch({ sleepEnabled: v })}
                />
                {prefs.sleepEnabled && (
                  <div className="mt-2 space-y-2 rounded-lg border border-line-hairline bg-surface-card px-3 py-2.5">
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-2xs text-text-muted">
                        工作日起床
                        <input
                          type="time"
                          value={prefs.sleepWakeTime || '07:30'}
                          onChange={e => patch({ sleepWakeTime: e.target.value })}
                          className="mt-1 block w-full rounded-md border border-line-control bg-surface-panel px-2 py-1 font-num text-xs text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
                          aria-label="起床时间"
                        />
                      </label>
                      <label className="text-2xs text-text-muted">
                        最低睡眠
                        <span className="ml-1 font-num text-text-primary">
                          {Number(prefs.sleepMinHours ?? 7).toFixed(1)}h
                        </span>
                        <input
                          type="range"
                          min="4"
                          max="10"
                          step="0.5"
                          value={prefs.sleepMinHours ?? 7}
                          onChange={e => patch({ sleepMinHours: Number(e.target.value) })}
                          className="mt-2 w-full accent-accent"
                          aria-label="最低睡眠小时数"
                        />
                      </label>
                    </div>

                    <div className="border-t border-line-hairline pt-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-2xs text-text-secondary">周五 / 周六夜（次日周末）晚起</span>
                        <Switch
                          on={prefs.sleepWeekendEnabled !== false}
                          onChange={v => patch({ sleepWeekendEnabled: v })}
                          label="周五/周六夜晚起"
                        />
                      </div>
                      {prefs.sleepWeekendEnabled !== false && (
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <div className="flex flex-wrap gap-1">
                            {['08:30', '09:00', '09:30', '10:00'].map(t => {
                              const active = (prefs.sleepWeekendWakeTime || '09:00') === t;
                              return (
                                <button
                                  key={t}
                                  type="button"
                                  onClick={() => patch({ sleepWeekendWakeTime: t })}
                                  className={`rounded px-1.5 py-0.5 font-num text-2xs tabular-nums transition-colors cursor-pointer ${
                                    active
                                      ? 'bg-accent/20 text-accent font-medium'
                                      : 'bg-surface-panel text-text-muted hover:text-text-primary'
                                  }`}
                                >
                                  {t}
                                </button>
                              );
                            })}
                          </div>
                          <input
                            type="time"
                            value={prefs.sleepWeekendWakeTime || '09:00'}
                            onChange={e => patch({ sleepWeekendWakeTime: e.target.value })}
                            className="w-24 rounded-md border border-line-control bg-surface-panel px-2 py-0.5 font-num text-xs text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
                            aria-label="周末起床时间"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </Fieldset>

              <Fieldset title="提醒" hint="通知仅在应用运行时生效；点击通知会回到对应比赛。">
                <div className="space-y-1.5">
                  <SwitchRow
                    label="赛前 15 分钟提醒"
                    hint="只提醒关注球队和今晚之选；窗口在前台也会提示。"
                    on={prefs.notifyBefore15}
                    onChange={v => patch({ notifyBefore15: v })}
                  />
                  <SwitchRow
                    label="进球 / 红牌 / 终场提醒"
                    hint="仅当前观看场次；窗口不在前台时提醒，防剧透开启且未揭晓时不提醒。"
                    on={prefs.notifyLiveEvents}
                    onChange={v => patch({ notifyLiveEvents: v })}
                  />
                  {onRadarEnabledChange && (
                    <SwitchRow
                      label="无剧透悬念唤醒雷达"
                      hint="仅对手动加入盯盘的凌晨场次（每晚最多 2 场）在 55'–70' 窗口检查悬念，绝不弹出比分。"
                      on={radarEnabled}
                      onChange={onRadarEnabledChange}
                    />
                  )}
                </div>
              </Fieldset>
            </>
          )}

          {activeTab === 'quick' && (
            <>
              <Fieldset
                title="关注球队"
                hint={FOLLOWED_TEAM_RULE}
                right={
                  <div className="flex items-center gap-2">
                    {prefs.followedTeams.length > 0 && (
                      <button
                        type="button"
                        onClick={() => patch({ followedTeams: [] })}
                        className="text-2xs text-text-faint transition-colors hover:text-text-primary"
                      >
                        清空
                      </button>
                    )}
                    {onManageTeams && (
                      <Button variant="default" size="xs" onClick={onManageTeams}>
                        添加 / 管理球队
                      </Button>
                    )}
                  </div>
                }
              >
                {onManageTeams ? (
                  prefs.followedTeams.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {prefs.followedTeams.map(id => (
                        <RemovableChip
                          key={id}
                          leading={<Crest id={id} size={14} />}
                          onRemove={() =>
                            patch({ followedTeams: prefs.followedTeams.filter(x => x !== id) })
                          }
                        >
                          {TEAM_MAP[id]?.zh || id}
                        </RemovableChip>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-line-hairline bg-surface-card/60 px-3 py-2 text-2xs text-text-muted">
                      <span>暂未关注主队</span>
                      <Button variant="ghost" size="xs" onClick={onManageTeams}>
                        挑选主队
                      </Button>
                    </div>
                  )
                ) : (
                  <TeamPicker
                    selected={prefs.followedTeams}
                    onChange={v => patch({ followedTeams: v })}
                    gridClass="grid-cols-5"
                    listClass="max-h-56"
                  />
                )}
              </Fieldset>

              <Fieldset
                title="关注联赛"
                hint={LEAGUE_RULE}
                right={
                  <Chip tone={bonusActive ? 'resource' : 'neutral'}>
                    {bonusActive ? '+8 生效' : leagueCount === 0 ? '未选择' : '全选 · +0'}
                  </Chip>
                }
              >
                <div className="flex flex-wrap gap-1">
                  {FOLLOWABLE_LEAGUES.map(code => (
                    <TogglePill
                      key={code}
                      on={prefs.followedLeagues.includes(code)}
                      onClick={() => toggleLeague(code)}
                      label={LEAGUE_NAMES[code]}
                      color={leagueColor(code)}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => patch({ followedLeagues: [...FOLLOWABLE_LEAGUES] })}
                  className="mt-1.5 text-2xs text-text-faint underline-offset-2 hover:text-text-secondary hover:underline"
                >
                  全选
                </button>
              </Fieldset>

              <Fieldset title="明早补看" hint="只保存比赛 ID 与状态，不保存比分；最多 10 条，7 天过期。">
                {(() => {
                  const entries = queueWithMatches(watchLater, getFixtures(), nowTs, { includeWatched: true }).sort(
                    (a, b) => String(a.match?.t || '').localeCompare(String(b.match?.t || ''))
                  );
                  const pending = entries.filter(({ item }) => item.status === 'pending');
                  const watched = entries.filter(({ item }) => item.status === 'watched');
                  if (!entries.length) {
                    return <Meta>还没有加入补看。可在比赛情报里点「明早补看」。</Meta>;
                  }
                  return (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 px-0.5">
                        <Meta>
                          {pending.length} 场待看
                          {watched.length > 0 ? ` · ${watched.length} 场已看` : ''}
                          {pending[0]?.match && !pending[0].match.tbd
                            ? ` · 最早 ${hm(pending[0].match.t)}`
                            : ''}
                        </Meta>
                        {onOpenMorningDigest && (
                          <Button variant="ghost" size="xs" onClick={onOpenMorningDigest}>
                            看摘要
                          </Button>
                        )}
                      </div>
                      {pending.length === 0 ? (
                        <Meta>待看已清空，已看过的场次仍在下面。</Meta>
                      ) : null}
                      {pending.map(({ item, match }) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-md border border-line-hairline bg-surface-card px-2.5 py-1.5"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-xs font-medium text-text-primary">
                              {match ? `${teamName(match.h)} vs ${teamName(match.a)}` : '比赛数据已移除'}
                            </p>
                            <Meta className="mt-0.5">
                              {match
                                ? `${leagueName(match.l)} · ${match.tbd ? '时间待定' : hm(match.t)}`
                                : item.id}
                            </Meta>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {match && onMarkWatchLaterWatched && (
                              <Button variant="ghost" size="xs" onClick={() => onMarkWatchLaterWatched(item.id)}>
                                已看
                              </Button>
                            )}
                            {onRemoveWatchLater && (
                              <Button variant="ghost" size="xs" onClick={() => onRemoveWatchLater(item.id)}>
                                移除
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                      {watched.length > 0 ? (
                        <>
                          <Meta className="pt-1">已看过</Meta>
                          {watched.map(({ item, match }) => (
                            <div
                              key={item.id}
                              className="flex items-center justify-between gap-2 rounded-md border border-line-hairline bg-surface-card px-2.5 py-1.5"
                            >
                              <div className="min-w-0">
                                <p className="truncate text-xs font-medium text-text-primary">
                                  {match ? `${teamName(match.h)} vs ${teamName(match.a)}` : '比赛数据已移除'}
                                </p>
                                <Meta className="mt-0.5">
                                  {match
                                    ? `${leagueName(match.l)} · ${match.tbd ? '时间待定' : hm(match.t)} · 已看过`
                                    : `${item.id} · 已看过`}
                                </Meta>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {match && onToggleWatchLater && (
                                  <Button variant="ghost" size="xs" onClick={() => onToggleWatchLater(match)}>
                                    重新补看
                                  </Button>
                                )}
                                {onRemoveWatchLater && (
                                  <Button variant="ghost" size="xs" onClick={() => onRemoveWatchLater(item.id)}>
                                    移除
                                  </Button>
                                )}
                              </div>
                            </div>
                          ))}
                        </>
                      ) : null}
                    </div>
                  );
                })()}
              </Fieldset>

              {(onOpenSeasonReport || onOpenLanPair) && (
                <Fieldset title="战报与跨端连接">
                  <div className="space-y-2">
                    {onOpenSeasonReport && (
                      <div className="flex items-center justify-between gap-2 rounded-md bg-surface-card px-3 py-2">
                        <Meta className="min-w-0 leading-normal">本机账本现算熬夜赛季账单，支持 PNG / JSON 导出</Meta>
                        <Button variant="default" size="xs" onClick={onOpenSeasonReport}>
                          查看赛季账单
                        </Button>
                      </div>
                    )}
                    {onOpenLanPair && (
                      <div className="flex items-center justify-between gap-2 rounded-md bg-surface-card px-3 py-2">
                        <Meta className="min-w-0 leading-normal">120 秒临时局域网端口，手机一扫双向合并</Meta>
                        <Button variant="default" size="xs" onClick={onOpenLanPair}>
                          局域网一扫同步
                        </Button>
                      </div>
                    )}
                  </div>
                </Fieldset>
              )}
            </>
          )}

          {activeTab === 'system' && (
            <>
              {desktopSettings && (
                <Fieldset
                  title="桌面"
                  hint="仅桌面端。托盘常驻后，即使窗口被关到托盘，已授权的提醒仍会发出。"
                >
                  <div className="space-y-1.5">
                    <SwitchRow
                      label="关闭窗口时最小化到托盘"
                      hint="默认关闭。开启后点 × 只是隐藏窗口，可从托盘图标唤回；只有托盘菜单的「退出」才真正结束进程。"
                      on={desktopSettings.closeToTray === true}
                      onChange={v => onDesktopSettingsChange?.({ closeToTray: v })}
                    />
                    <SwitchRow
                      label="开机自启"
                      hint="默认关闭。开启后登录时静默启动并常驻托盘，不自动弹出主窗口。"
                      on={desktopSettings.launchAtLogin === true}
                      onChange={v => onDesktopSettingsChange?.({ launchAtLogin: v })}
                    />
                    {!desktopSettings.closeToTray && (
                      <Meta className="text-text-faint">当前关闭窗口 = 直接退出，提醒链路会中断。</Meta>
                    )}
                    {desktopSettings.closeToTray && desktopSettings.trayAvailable === false && (
                      <Meta className="text-warn">系统托盘初始化失败，当前关闭窗口仍会直接退出应用。</Meta>
                    )}
                    {desktopSettings.launchAtLoginApplied === false && (
                      <Meta className="text-warn">
                        开机自启被系统拒绝或暂不可用{desktopSettings.launchAtLoginError ? `（${desktopSettings.launchAtLoginError}）` : ''}，已保持真实未启用状态。
                      </Meta>
                    )}
                    {desktopSettings.settingsSaved === false && (
                      <Meta className="text-warn">桌面设置写盘失败，重启后可能不会保留当前修改。</Meta>
                    )}
                    {typeof Notification !== 'undefined' && Notification.permission === 'denied' && (
                      <Meta className="text-warn">
                        系统通知已被拒绝：请到「系统设置 → 通知」允许夜猫看台，否则提醒不会出现。
                      </Meta>
                    )}
                  </div>
                </Fieldset>
              )}

              <Fieldset
                title="日历导出"
                hint="导出为 .ics 文件，双击可导入系统日历。只导出未开赛且开球时间已确定的场次；标题与说明不含比分。"
              >
                <div className="space-y-2">
                  <Segmented
                    items={ICS_RANGES.map(r => ({ id: r.id, label: r.label }))}
                    value={icsRange}
                    onChange={setIcsRange}
                    className="w-full [&>button]:flex-1 [&>button]:justify-center"
                  />
                  <Segmented
                    items={[
                      { id: 0, label: '不提醒' },
                      { id: 15, label: '提前 15 分钟' },
                      { id: 30, label: '提前 30 分钟' }
                    ]}
                    value={icsRemind}
                    onChange={setIcsRemind}
                    className="w-full [&>button]:flex-1 [&>button]:justify-center"
                  />
                  <div className="flex items-center gap-2">
                    <Button variant="ghost" size="xs" onClick={exportIcs}>
                      导出 .ics
                    </Button>
                    {icsMsg && (
                      <span className={`text-2xs ${icsMsg.ok ? 'text-resource' : 'text-warn'}`}>{icsMsg.text}</span>
                    )}
                  </div>
                  <Meta>文件会保存到系统下载目录；重复导出会生成新文件，覆盖与否由你决定。</Meta>
                </div>
              </Fieldset>

              <Fieldset title="数据与服务" hint={SERVICE_RULE}>
                <div className="space-y-1.5 rounded-lg border border-line-hairline bg-surface-card px-3 py-2.5 font-num text-2xs leading-relaxed tabular-nums text-text-secondary">
                  <p>
                    赛程快照 {snapshotInfo.count} 场 · {snapshotInfo.range}
                  </p>

                  {health ? (
                    <>
                      <p className="text-resource">本地服务运行中 · {health.listening}</p>
                      <p>
                        流代理 · 白名单 {health.proxy.allowedHosts + health.proxy.allowedHostSuffixes} 条 ·
                        会话授权 {health.proxy.sessionAllowedHosts} 个 · 并发 {health.proxy.activeRequests}/
                        {health.proxy.maxConcurrent}
                        {health.proxy.queuedRequests > 0 ? ` · 排队 ${health.proxy.queuedRequests}` : ''}
                      </p>
                      {health.proxy.sessionAllowedHosts > 0 && (
                        <button
                          type="button"
                          onClick={revokeSession}
                          title={`会话授权会在 ${Math.round(
                            (health.proxy.session?.ttlMs || 0) / 3600000
                          )} 小时后自动回收`}
                          className="text-text-muted underline underline-offset-2 transition-colors hover:text-accent"
                        >
                          清空会话授权
                        </button>
                      )}
                      <p>
                        比分保鲜 · {health.scores.enabled ? '已启用' : '已禁用'}
                        {health.scores.lastSync
                          ? ` · 上次 ${health.scores.lastSync.patches} 条补丁 / ${health.scores.lastSync.errors} 错`
                          : ' · 本次启动后未运行'}
                      </p>

                      <div className="mt-1.5 border-t border-line-hairline pt-1.5">
                        <p>
                          最新赛果 <span className="text-text-primary">{freshText}</span>
                          {pendingSplit.recent > 0 && (
                            <span className="text-warn"> · {pendingSplit.recent} 场待录比分</span>
                          )}
                          {pendingSplit.stale > 0 && (
                            <span className="text-warn"> · {pendingSplit.stale} 场上游未提供</span>
                          )}
                        </p>
                        <p className="mt-0.5">
                          上次同步 <span className="text-text-primary">{syncText}</span>
                          {lastSync?.truncated && (
                            <span className="text-warn">
                              {' '}
                              · 已达同步时限，尚余 {lastSync.remainingTargets} 项未查完
                            </span>
                          )}
                          {lastSync?.written?.ok === false && (
                            <span className="text-warn">
                              {' '}
                              · 上次写盘失败：{lastSync.written.reason || '未知原因'}
                            </span>
                          )}
                        </p>
                        <div className="mt-1 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={runSync}
                            disabled={syncing || !fresh?.writable}
                            title={
                              fresh?.writable
                                ? '从 ESPN / openfootball 拉取最新比分并写入本地数据'
                                : '当前没有可写的数据目录（桌面版才有），只能预览'
                            }
                            className="rounded border border-line-control bg-surface-raised px-2 py-0.5 text-2xs text-text-secondary transition-colors hover:text-accent hover:border-line-control disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {syncing ? '同步中…' : '立即同步比分'}
                          </button>
                          {syncMsg && (
                            <span
                              className={
                                syncMsg.ok ? (syncMsg.degraded ? 'text-warn' : 'text-resource') : 'text-danger'
                              }
                            >
                              {syncMsg.text}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="mt-1.5 border-t border-line-hairline pt-1.5">
                        <p>
                          线路记忆{' '}
                          <span className="text-text-primary">
                            {lineMemCount > 0 ? `${lineMemCount} 条本机经验` : '暂无记录'}
                          </span>
                        </p>
                        <p className="mt-0.5">
                          按域名记录起播成功与失败，用于把能用的线路排到前面；失败的当天沉底但不隐藏，7 天无数据自动衰减。
                        </p>
                        {lineMemCount > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              clearLineMemory();
                              setLineMemCount(0);
                            }}
                            className="mt-1 rounded border border-line-control bg-surface-raised px-2 py-0.5 text-2xs text-text-secondary transition-colors hover:border-line-control hover:text-accent"
                          >
                            清除线路记忆
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="text-warn">本地服务未启动</p>
                      <p className="text-text-muted">赛程与算法照常可用，播放与保鲜不可用</p>
                    </>
                  )}
                </div>
              </Fieldset>
            </>
          )}
        </div>

        {/* 底部常驻操作条 */}
        <div className="flex items-center justify-between gap-2 border-t border-line-hairline px-5 py-3">
          <div className="flex min-w-0 items-center gap-2 text-2xs text-text-faint">
            {confirmReset ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-warn">恢复默认？</span>
                <button
                  type="button"
                  onClick={() => {
                    onPrefsChange(defaultPrefs());
                    setConfirmReset(false);
                  }}
                  className="font-medium text-warn underline underline-offset-2 transition-colors hover:text-warn/80"
                >
                  确认
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="transition-colors hover:text-text-secondary"
                >
                  取消
                </button>
              </span>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmReset(true)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap transition-colors hover:text-text-secondary"
                >
                  <IconReset size={11} />
                  恢复默认
                </button>
                {onRerunOnboarding && (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={onRerunOnboarding}
                      className="shrink-0 whitespace-nowrap transition-colors hover:text-text-secondary"
                    >
                      重新引导
                    </button>
                  </>
                )}
                {onReplaySplash && (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={onReplaySplash}
                      className="shrink-0 whitespace-nowrap transition-colors hover:text-text-secondary"
                    >
                      开屏动画
                    </button>
                  </>
                )}
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {updateState?.status === 'available' ? (
              <button
                type="button"
                onClick={onOpenUpdateModal}
                className="group flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-accent/40 bg-accent/15 px-2.5 py-1 text-2xs font-medium text-accent shadow-[0_0_12px_rgba(245,185,66,0.25)] hover:bg-accent/25 transition-all cursor-pointer"
                title={`发现新版本 v${updateState?.info?.version || ''}`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                <span>发现新版</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenUpdateModal}
                title="检查 GitHub 最新版本"
                className="shrink-0 whitespace-nowrap text-2xs text-text-faint transition-colors hover:text-text-secondary"
              >
                检查更新
              </button>
            )}
            <Meta num className="shrink-0">
              v{__APP_VERSION__}
            </Meta>
            <Button variant="primary" onClick={onClose}>
              完成
            </Button>
          </div>
        </div>
      </aside>
    </>
  );
}

function useServiceHealth(open) {
  const [health, setHealth] = useState(null);
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick 是「手动刷新健康」的计数器，纯触发器
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    fetch('/api/health')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(j => {
        if (alive) setHealth(j);
      })
      .catch(() => {
        if (alive) setHealth(null);
      });
    return () => {
      alive = false;
    };
  }, [open, tick]);
  return { health, refresh: () => setTick(t => t + 1) };
}

function SwitchRow({ label, hint = null, on, onChange }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md bg-surface-card px-3 py-2">
      <span className="inline-flex min-w-0 items-center gap-1 text-xs text-text-secondary">
        <span className="truncate">{label}</span>
        {hint && <Hint content={hint} align="start" />}
      </span>
      <Switch on={on} onChange={onChange} label={label} />
    </div>
  );
}
