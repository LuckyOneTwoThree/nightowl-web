import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getFixtures, setFixtures, storylines, teamName } from './data/index.js';
import { countdown as engineCountdown, ts, MATCH_DURATION_MS, sleepTier, mondayOfWall, nightOf, owlDay } from './core/engine.js';
import { hm, humanCountdownShort } from './core/format.js';
import { STANDINGS_LEAGUES } from './core/standings.js';
import { loadPrefs, loadPrefsUpdatedAt, savePrefs } from './lib/prefs-storage.js';
import { sleepProfileFromPrefs } from './core/sleep.js';
import { normalizeQueue, queueStatusOf } from './core/queue.js';
import { isPrematchDue, prematchNotification } from './core/notifications.js';
import {
  computeTonight,
  computeWeek,
  computeScheduleRows,
  defaultScheduleFilters,
  liveCountAt,
  stateOf,
  evalOne,
  computeReplayPicks
} from './core/owl.js';
import { narrativeOf } from './core/narrative.js';
import { unrevealedTonightIds } from './core/reveal.js';
import { buildSyncBundle } from './core/sync-bundle.js';
import { normalizePrefs } from './core/prefs.js';

import TopBar from './components/TopBar.jsx';
import CommandPalette from './components/CommandPalette.jsx';
import TonightView, { INDEX_HINT } from './components/TonightView.jsx';
import IntelPanel from './components/IntelPanel.jsx';
import PlayerStage from './components/PlayerStage.jsx';
import NextUpRail from './components/NextUpRail.jsx';
import Onboarding, { shouldShowOnboarding, markOnboardingDone } from './components/Onboarding.jsx';
import SplashScreen from './components/SplashScreen.jsx';
import StopLossBanner from './components/StopLossBanner.jsx';
import DigestSessionBar from './components/DigestSessionBar.jsx';
import ScheduleChanges from './components/ScheduleChanges.jsx';

const WeekView = lazy(() => import('./components/WeekView.jsx'));
const ScheduleView = lazy(() => import('./components/ScheduleView.jsx'));
const MeView = lazy(() => import('./components/MeView.jsx'));
const StandingsModal = lazy(() => import('./components/StandingsModal.jsx'));
const SeasonReportModal = lazy(() => import('./components/SeasonReportModal.jsx'));
const LanPairModal = lazy(() => import('./components/LanPairModal.jsx'));
const SettingsDrawer = lazy(() => import('./components/SettingsDrawer.jsx'));
const UpdateModal = lazy(() => import('./components/UpdateModal.jsx'));
const MorningDigest = lazy(() => import('./components/MorningDigest.jsx'));
const FollowedTeamsModal = lazy(() => import('./components/FollowedTeamsModal.jsx'));
import { filterRelevantChanges } from './core/schedule-change.js';
import {
  getMorningDigest,
  morningDigestNight
} from './core/morning.js';
import { createDigestSession, digestPosition, stepDigest } from './core/digest-session.js';
import {
  loadMorningDigestDismissed,
  saveMorningDigestDismissed
} from './components/morning-digest-storage.js';
import { IconClose } from './components/icons.jsx';
import { ToastHost } from './components/ToastHost.jsx';
import { compareSemver } from './core/semver.js';
import { requestScoreSync, SYNC_STATUS_BUSY } from './api/score-sync.js';
import { useDataHealth } from './hooks/useDataHealth.js';
import { useWatchLater } from './hooks/useWatchLater.js';
import { useStopLoss } from './hooks/useStopLoss.js';
import { useOverlayStack } from './hooks/useOverlayStack.js';
import { useFixturesRefresh } from './hooks/useFixturesRefresh.js';
import {
  EMPTY_WEEK_OVERRIDES,
  togglePinnedMatch,
  toggleExcludedMatch,
  toggleBlockedNight
} from './core/week-overrides.js';
import {
  loadWeekOverrides,
  loadWeekUpdatedAt,
  loadWeekOverridesUpdatedAt,
  saveWeekOverrides,
  saveWeekUpdatedAt,
  saveWeekOverridesUpdatedAt
} from './components/week-overrides-storage.js';
import { loadRevealed, saveRevealed } from './components/reveal-storage.js';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { VIEW_COMMANDS, ACTION_COMMANDS, buildMatchCommands } from './core/command-palette.js';
import { planSecondHalfCutIn } from './core/second-half.js';
import {
  RADAR_VERDICT,
  RADAR_VERDICT_META,
  isRadarWindowActive,
  isRadarWindowExpired
} from './core/radar.js';
import {
  applyDiaryPatch,
  deleteDiaryEntry,
  loadDiary,
  saveDiary
} from './components/diary-storage.js';
import {
  loadRadarState,
  saveRadarState,
  toggleCutInId,
  toggleWatchRadarId
} from './components/radar-storage.js';

/**
 * 比赛 id → 记录（O(1) 取用）
 *
 * ⚠️ 必须在组件内按 dataRev 重建，不能做成模块级常量：
 * 模块级会被锁定在「构建期内联的快照」上，于是出现「左栏列表已显示比分，
 * 右栏却在说『等待比分录入』」的自相矛盾 —— 因为右栏的 activeMatch 取自这里。
 * （这是热更新改造时漏掉的一处，实测截图暴露。）
 */
function buildMatchMap() {
  const map = {};
  for (const m of getFixtures()) map[m.id] = m;
  return map;
}

const VALID_VIEWS = ['tonight', 'week', 'schedule', 'me'];

/** 读取 URL 深链（?view=week&match=PL-12-ARS-MCI），使三个视图可直接分享/刷新定位 */
function initialFromUrl() {
  try {
    const sp = new URLSearchParams(window.location.search);
    const v = sp.get('view');
    return {
      view: VALID_VIEWS.includes(v) ? v : 'tonight',
      matchId: sp.get('match') || null
    };
  } catch {
    return { view: 'tonight', matchId: null };
  }
}

// 浮层专用懒加载壳：chunk 加载/渲染失败时丢弃该浮层并复位 open flag
// （否则 overlayOpen 恒真、主 UI 持续 inert，鼠标用户没有可见出口）；
// 视图级懒加载仍交给根 ErrorBoundary 显示可见错误屏。
function LazyOverlay({ children, onError }) {
  return (
    <ErrorBoundary fallback={null} onError={onError}>
      <Suspense fallback={null}>{children}</Suspense>
    </ErrorBoundary>
  );
}

export default function App() {
  /**
   * 时间基准：这里**只保留 30 秒粒度**。
   *
   * 秒级刷新被下沉到真正需要它的两个组件（TopBar 的时钟、PlayerStage 的倒计时）。
   * 原因：App 每秒重渲染会连带重渲染当前视图 —— 赛程视图的 rows.map 会因此
   * 每秒重建 2000+ 个 React 元素（含 1897 次 evalOne 调用）。
   * 实测静置 10 秒主线程占用 89ms（约 9% CPU，今晚视图 3.5%），
   * 对一个常驻的桌面应用就是持续发热与耗电。
   */
  const [clockTs, setClockTs] = useState(() => Date.now());
  useEffect(() => {
    let t = null;
    const syncVisibility = () => {
      if (t) {
        clearInterval(t);
        t = null;
      }
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        setClockTs(Date.now());
        t = setInterval(() => setClockTs(Date.now()), 30000);
      }
    };
    syncVisibility();
    document?.addEventListener?.('visibilitychange', syncVisibility);
    return () => {
      if (t) clearInterval(t);
      document?.removeEventListener?.('visibilitychange', syncVisibility);
    };
  }, []);
  const minuteKey = Math.floor(clockTs / 60000);

  // ---- 偏好（本地存储）----
  const [prefs, setPrefsState] = useState(() => loadPrefs());

  const setPrefs = useCallback((next, opts) => {
    setPrefsState(next);
    savePrefs(next, opts);
  }, []);

  // ---- 明早补看（本地单机，只存比赛 ID / 夜晚 / 状态，不存比分）----
  const {
    watchLater,
    addWatchLater,
    toggleWatchLater,
    removeWatchLater,
    markWatchLaterWatched,
    commitWatchLater
  } = useWatchLater();

  // ---- 明早补看摘要 / 连续补看会话 ----
  const [morningDigestOpen, setMorningDigestOpen] = useState(false);
  const [morningDismissed, setMorningDismissed] = useState(() => loadMorningDigestDismissed());
  /* 连续补看会话：{ ids, cursor }，null 表示没在连看。
     只存 id 快照 + 游标（见 core/digest-session.js），比赛对象每次从 matchMap 取当前值。 */
  const [digestSession, setDigestSession] = useState(null);

  // ---- 观赛情绪印章账本 + 60'切入 & 悬念雷达 ----
  const [diary, setDiary] = useState(() => loadDiary());
  const [seasonReportOpen, setSeasonReportOpen] = useState(false);
  const [radarState, setRadarState] = useState(() => loadRadarState());
  const radarPollTsRef = useRef(new Map());

  const handleSaveDiary = useCallback(patch => {
    setDiary(prev => applyDiaryPatch(prev, patch));
  }, []);
  const handleRemoveDiary = useCallback(matchId => {
    setDiary(prev => deleteDiaryEntry(prev, matchId));
  }, []);
  const handleImportDiary = useCallback(nextDiary => {
    setDiary(saveDiary(nextDiary));
  }, []);

  const radarStateRef = useRef(radarState);
  radarStateRef.current = radarState;

  const handleToggleCutIn = useCallback(matchId => {
    const next = saveRadarState(toggleCutInId(radarStateRef.current, matchId).state);
    radarStateRef.current = next;
    setRadarState(next);
  }, []);
  const handleToggleRadar = useCallback(matchId => {
    const next = saveRadarState(toggleWatchRadarId(radarStateRef.current, matchId).state);
    radarStateRef.current = next;
    setRadarState(next);
  }, []);
  const handleToggleRadarEnabled = useCallback(enabled => {
    const next = saveRadarState({ ...radarStateRef.current, enabled });
    radarStateRef.current = next;
    setRadarState(next);
  }, []);
  const openSeasonReport = useCallback(() => setSeasonReportOpen(true), []);
  const closeSeasonReport = useCallback(() => setSeasonReportOpen(false), []);

  // ---- M5: 同窗置顶小窗看球（Mini Mode）----
  const [miniMode, setMiniMode] = useState(false);
  const miniModeRef = useRef(miniMode);
  miniModeRef.current = miniMode;
  const handleToggleMiniMode = useCallback(next => {
    const target = typeof next === 'boolean' ? next : !miniModeRef.current;
    miniModeRef.current = target;
    setMiniMode(target);
    window.desktop?.setMiniMode?.(target);
  }, []);

  // ---- M6: 局域网一扫同步 / 被窝手机接力 ----
  const [lanPairOpen, setLanPairOpen] = useState(false);
  const [lanPairSession, setLanPairSession] = useState(null);
  const [lanPairLoading, setLanPairLoading] = useState(false);
  const [lanPairNotice, setLanPairNotice] = useState(null);
  const lastPairOptsRef = useRef({ mode: 'sync', handoff: null });
  const lastAppliedMergedAtRef = useRef(0);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  // ---- 桌面外壳设置（关闭到托盘 / 开机自启）----
  // 存在主进程：这两项要在窗口创建前生效，不能只放 localStorage
  const [desktopSettings, setDesktopSettings] = useState(null);
  useEffect(() => {
    let alive = true;
    window.desktop
      ?.getDesktopSettings?.()
      .then(s => {
        if (alive && s) setDesktopSettings(s);
      })
      .catch(() => {
        /* 主进程不可用：按非桌面环境处理（设置区不显示这两项） */
      });
    return () => {
      alive = false;
    };
  }, []);

  const updateDesktopSettings = useCallback(async patch => {
    const api = window.desktop;
    if (!api?.setDesktopSettings) return;
    try {
      const next = await api.setDesktopSettings(patch);
      if (next) setDesktopSettings(next);
    } catch {
      /* 写入失败时保持旧值，界面不会假装成功 */
    }
  }, []);

  // 托盘菜单的导航动作（今晚 / 赛程 / 本周 / 我的）；若正处于迷你小窗则先展开回标准视口
  useEffect(() => {
    const unsub = window.desktop?.onNavigate?.(payload => {
      if (payload?.view && VALID_VIEWS.includes(payload.view)) {
        setMiniMode(prev => {
          if (prev) window.desktop?.setMiniMode?.(false);
          return false;
        });
        setView(payload.view);
      }
    });
    return unsub;
  }, []);

  // ---- 视图与选中 ----
  const boot = useMemo(initialFromUrl, []);
  const [view, setView] = useState(boot.view);
  // 周视图看哪一周：0=本周，正数未来、负数过去。只移动锚点，可排性仍用真实 now（见 core/owl.js）
  const [weekOffset, setWeekOffset] = useState(0);
  const [weekOverridesByWeek, setWeekOverridesByWeek] = useState(() => loadWeekOverrides());
  const [weekUpdatedAtByWeek, setWeekUpdatedAtByWeek] = useState(() => loadWeekUpdatedAt());
  const [weekOverridesUpdatedAt, setWeekOverridesUpdatedAt] = useState(() => loadWeekOverridesUpdatedAt());
  const [activeMatchId, setActiveMatchId] = useState(() => {
    if (boot.matchId) return boot.matchId;
    try {
      const initTonight = computeTonight(Date.now(), prefs);
      return initTonight.hero?.m?.id || initTonight.focal?.m?.id || null;
    } catch {
      return null;
    }
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [revealed, setRevealed] = useState(() => loadRevealed());

  const startLanPairSession = useCallback(
    async ({ mode = 'sync', handoff = null, displayHost = null } = {}) => {
      lastPairOptsRef.current = { mode, handoff, displayHost };
      setLanPairLoading(true);
      setLanPairNotice(null);
      try {
        const bundle = buildSyncBundle(
          {
            prefsUpdatedAt: loadPrefsUpdatedAt(),
            prefs: prefsRef.current,
            weekOverridesUpdatedAt,
            weekUpdatedAtByWeek,
            weekOverridesByWeek,
            watchLater,
            revealedIds: [...revealed],
            diary
          },
          Date.now()
        );
        const res = await fetch('/api/pair/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode, handoff, displayHost, bundle })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          setLanPairSession({ active: false, error: data.error || `HTTP ${res.status}` });
        } else {
          setLanPairSession(data);
        }
      } catch (err) {
        setLanPairSession({ active: false, error: String(err?.message || err) });
      } finally {
        setLanPairLoading(false);
      }
    },
    [weekOverridesUpdatedAt, weekOverridesByWeek, weekUpdatedAtByWeek, watchLater, revealed, diary]
  );

  const openLanPair = useCallback(
    (opts = { mode: 'sync', handoff: null }) => {
      setLanPairOpen(true);
      void startLanPairSession(opts);
    },
    [startLanPairSession]
  );

  const closeLanPair = useCallback(() => {
    setLanPairOpen(false);
    setLanPairNotice(null);
    void fetch('/api/pair/stop', { method: 'POST' }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!lanPairOpen) return undefined;
    let alive = true;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try {
        const res = await fetch('/api/pair/status');
        if (!res.ok) return;
        const data = await res.json();
        if (!alive) return;
        if (data.active) {
          setLanPairSession(prev => ({ ...(prev || {}), ...data }));
        } else {
          setLanPairSession(prev => (prev && !prev.error ? { ...prev, active: false } : prev));
        }
        if (data.latestMergedAt && data.latestMergedAt > lastAppliedMergedAtRef.current && data.merged) {
          lastAppliedMergedAtRef.current = data.latestMergedAt;
          const m = data.merged;
          if (m.prefs) {
            setPrefs(
              normalizePrefs(m.prefs, prefsRef.current),
              Number.isFinite(m.prefsUpdatedAt) ? { updatedAt: m.prefsUpdatedAt } : undefined
            );
          }
          if (m.weekOverridesByWeek) {
            const minKey = mondayOfWall(nightOf(Date.now()));
            setWeekOverridesByWeek(saveWeekOverrides(m.weekOverridesByWeek, minKey));
            if (m.weekUpdatedAtByWeek) {
              setWeekUpdatedAtByWeek(saveWeekUpdatedAt(m.weekUpdatedAtByWeek, minKey));
            }
            setWeekOverridesUpdatedAt(saveWeekOverridesUpdatedAt(m.weekOverridesUpdatedAt));
          }
          if (Array.isArray(m.watchLater)) commitWatchLater(m.watchLater);
          if (Array.isArray(m.revealedIds)) {
            const nextRevealed = saveRevealed(new Set([...revealedRef.current, ...m.revealedIds]));
            revealedRef.current = nextRevealed;
            setRevealed(nextRevealed);
          }
          if (m.diary) handleImportDiary(m.diary);
          setLanPairNotice('已收到手机端同步数据，并完成双向无损合并');
        }
      } catch {}
    };
    const timer = setInterval(poll, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [lanPairOpen, setPrefs, commitWatchLater, handleImportDiary]);
  const [filters, setFilters] = useState(() => defaultScheduleFilters());
  // 完整积分榜是参考视图：{ league, matchId }；matchId 为空表示从赛程入口全局查看
  const [standingsState, setStandingsState] = useState(null);

  // 首次引导：未完成标记且未设主队时展示（跳过或完成都会写入标记，不再骚扰）
  const [onboardingOpen, setOnboardingOpen] = useState(() => shouldShowOnboarding(prefs));
  const closeOnboarding = useCallback(() => {
    // Esc 与点击关闭也必须落标记，否则下次启动会再次弹出；
    // 跳过/完成按钮自己也会写一次，重复写入是幂等的。
    markOnboardingDone();
    setOnboardingOpen(false);
  }, []);
  const rerunOnboarding = () => {
    setSettingsOpen(false);
    setOnboardingOpen(true);
  };

  // 桌面端自动更新状态
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateState, setUpdateState] = useState({
    status: 'idle', // 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
    info: null,
    progress: null,
    message: null
  });

  // 用户本次会话是否已关闭过自动提醒 Toast
  const [toastDismissed, setToastDismissed] = useState(() => {
    try {
      return sessionStorage.getItem('nightowl:update_toast_dismissed') === '1';
    } catch {
      return false;
    }
  });

  const handleDismissToast = useCallback(() => {
    setToastDismissed(true);
    try {
      sessionStorage.setItem('nightowl:update_toast_dismissed', '1');
    } catch {}
  }, []);

  /* 浮层开关收口在 App；焦点进场与归还由各弹窗自己的 useDialogFocus 负责 ——
     一处实现，新增弹窗不需要再回到这里登记。 */
  const [settingsTab, setSettingsTab] = useState('rules');
  const [teamsModalOpen, setTeamsModalOpen] = useState(false);
  const openSettings = useCallback((tab = 'rules') => {
    setSettingsTab(typeof tab === 'string' ? tab : 'rules');
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);
  const openMyTeams = useCallback(() => {
    setTeamsModalOpen(true);
  }, []);
  const closeMyTeams = useCallback(() => {
    setTeamsModalOpen(false);
  }, []);
  const openPalette = useCallback(() => {
    setPaletteOpen(true);
  }, []);
  const closePalette = useCallback(() => {
    setPaletteOpen(false);
  }, []);
  const openUpdateModal = useCallback(() => {
    setUpdateModalOpen(true);
  }, []);
  const closeUpdateModal = useCallback(() => {
    setUpdateModalOpen(false);
  }, []);

  useEffect(() => {
    if (!window.desktop?.onUpdaterEvent) return;
    const unsub = window.desktop.onUpdaterEvent(payload => {
      setUpdateState(prev => ({
        ...prev,
        ...payload,
        info: payload.info || (payload.version ? { ...prev.info, version: payload.version } : prev.info)
      }));
    });
    return unsub;
  }, []);

  // 挂载后 1.5 秒自动发起静默更新检测（桌面端调 IPC，Web 端探 GitHub API）
  useEffect(() => {
    const timer = setTimeout(async () => {
      if (window.desktop?.checkForUpdates) {
        window.desktop.checkForUpdates();
      } else {
        // Web 浏览器环境静默探测
        try {
          const res = await fetch('https://api.github.com/repos/LuckyOneTwoThree/nightowl-web/releases/latest');
          if (!res.ok) return;
          const data = await res.json();
          const latestTag = (data.tag_name || '').replace(/^v/, '');
          if (latestTag && compareSemver(latestTag, __APP_VERSION__) > 0) {
            setUpdateState({
              status: 'available',
              info: {
                version: latestTag,
                releaseDate: data.published_at ? data.published_at.slice(0, 10) : null,
                releaseNotes: data.body || '',
                downloadUrl: data.html_url
              },
              progress: null,
              message: null
            });
          }
        } catch {
          // 静默探测网络异常不阻塞
        }
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, []);

  /**
   * 更新就绪 / 通知被点击 → 自动把更新面板弹出来
   *
   * 主流产品的做法：下载完成不是静默记一笔，而是**主动告诉用户并给出下一步**。
   * main.cjs 在系统通知被点击时会带 focusModal:true —— 那是最明确的安装意图。
   */
  useEffect(() => {
    if (updateState.status === 'downloaded' || updateState.focusModal) {
      setUpdateModalOpen(true);
    }
  }, [updateState.status, updateState.focusModal]);

  /** 顶栏气泡的显示条件：有新版本或有已下载待安装的版本 */
  const updateAvailable =
    updateState.status === 'available' || updateState.status === 'downloaded';

  const handleCheckUpdate = useCallback(() => {
    if (window.desktop?.checkForUpdates) {
      setUpdateState(prev => ({ ...prev, status: 'checking', message: null }));
      window.desktop.checkForUpdates();
    }
  }, []);

  const handleDownloadUpdate = useCallback(() => {
    if (window.desktop?.downloadUpdate) {
      setUpdateState(prev => ({ ...prev, status: 'downloading', message: null }));
      window.desktop.downloadUpdate();
    }
  }, []);

  const handleInstallUpdate = useCallback(() => {
    if (window.desktop?.quitAndInstall) {
      window.desktop.quitAndInstall();
    }
  }, []);

  // 开屏动画：只在首次安装启动时展示；之后可在设置中主动回放。
  // 用 localStorage 而不是 sessionStorage —— 常驻桌面工具每次启动都阻断 2 秒
  // 与「3 秒决策」的产品目标相冲突。
  const [splashOpen, setSplashOpen] = useState(() => {
    try {
      return localStorage.getItem('nightowl:splash_shown') !== '1';
    } catch {
      return true;
    }
  });

  const handleCloseSplash = useCallback(() => {
    setSplashOpen(false);
    try {
      localStorage.setItem('nightowl:splash_shown', '1');
    } catch {}
  }, []);

  // 首次启动时开屏在最上层；引导必须先等开屏退场再挂载。
  // 否则 TeamPicker 的 autoFocus 发生在被开屏遮住的 DOM 里，开屏一关焦点落到 body。
  const onboardingVisible = onboardingOpen && !splashOpen;

  const replaySplash = useCallback(() => {
    setSettingsOpen(false);
    setSplashOpen(true);
  }, []);

  const revealedRef = useRef(revealed);
  revealedRef.current = revealed;

  // 仅在用户显式把防剧透从关切到开时清空揭晓记录；
  // LAN 同步路径直接走 setPrefs，不会误清刚合并进来的 revealedIds。
  const handleUserPrefsChange = useCallback(
    (next, opts) => {
      const wasSpoilerFree = prefsRef.current?.spoilerFree;
      setPrefs(next, opts);
      if (!wasSpoilerFree && next?.spoilerFree) {
        const cleared = saveRevealed([]);
        revealedRef.current = cleared;
        setRevealed(cleared);
      }
    },
    [setPrefs]
  );

  const reveal = useCallback(id => {
    const next = new Set(revealedRef.current);
    next.add(id);
    const saved = saveRevealed(next);
    revealedRef.current = saved;
    setRevealed(saved);
  }, []);

  // ---- 数据热更新（dataRev / refreshData / 竞态保护 / focus 校准收在 hook 里）----
  // 打包后 fixtures 是构建期内联的快照，保鲜同步把新比分写到了 userData。
  // 启动时（以及点「立即同步」后）从 /api/fixtures 拉最新数据替换掉它，
  // dataRev 变化会让下面所有派生数据重算 —— 否则「刚结束的比赛」会一直显示待录比分。
  const { dataRev, refreshData, bumpDataRev } = useFixturesRefresh();
  const lastSyncTriggerRef = useRef(0);

  // 当前/前一夜猫日已完赛但未揭晓的场次：积分榜、近况、赛季统计、stakes 与比赛详情共用同一集合。
  // 必须由 App 统一计算，不能每个面板各自判断（旧实现正是这样漏掉积分榜和球队页的）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: dataRev/clockTs 是失效触发器；body 读 getFixtures()
  const spoilerExcludedIds = useMemo(
    () => unrevealedTonightIds(getFixtures(), clockTs, prefs.spoilerFree, revealed),
    [clockTs, prefs.spoilerFree, revealed, dataRev]
  );

  // 数据健康 / 计划有变 / 单场重查：一套状态与轮询收在 hook 里
  const {
    dataHealth,
    scheduleChanges,
    dismissedChangesAt,
    dismissScheduleChanges,
    refreshHealth,
    recheckMatch,
    recheckingMatchId,
    recheckMsg
  } = useDataHealth({ refreshData });

  const triggerSync = useCallback(async () => {
    const now = Date.now();
    // 防抖：10 秒内不重复发起同步，避免短时间频繁触发
    if (now - lastSyncTriggerRef.current < 10000) return;
    lastSyncTriggerRef.current = now;

    const outcome = await requestScoreSync({ apply: true });

    // 409 = 后台已有一轮在跑。等它结束后再刷新，而不是立刻再打一次。
    // 旧实现只等 2 秒就放弃，用户要等下一次 120 秒健康轮询才看到比分。
    if (outcome.status === SYNC_STATUS_BUSY) {
      const startedAt = Date.now();
      const pollCompletion = async () => {
        if (Date.now() - startedAt > 120000) return;
        try {
          const sr = await fetch('/api/scores/status');
          if (sr.ok) {
            const sj = await sr.json();
            if (sj?.syncing) {
              setTimeout(pollCompletion, 3000);
              return;
            }
            await refreshData({ fresh: true });
            await refreshHealth();
            return;
          }
        } catch {}
        setTimeout(pollCompletion, 3000);
      };
      setTimeout(pollCompletion, 1500);
      return;
    }

    // 网络失败不占住 10s 防抖：否则本次启动/切视图的自动同步失败后，
    // 用户在 10 秒内的手动「立即同步」会被静默忽略。
    if (!outcome.ok) {
      if (outcome.httpStatus === 0) lastSyncTriggerRef.current = 0;
      return;
    }

    // 写盘失败 / 全部来源失败已在判据函数里归为 ok:false（HTTP 200 不等于写盘成功）；
    // 走到这里说明响应可采信 —— 包括 partial_failure：补丁已经落盘，只是有来源没响应。
    // partial 也必须应用 payload.fixtures，否则用户要等 120s 健康轮询才看到比分，
    // 而顶栏还写着「同步失败」。这是旧实现里 partial 分支永远走不到的原因。
    if (outcome.payload?.fixtures?.length && setFixtures(outcome.payload.fixtures)) {
      bumpDataRev();
    } else if (outcome.status === 'updated' || outcome.status === 'partial_failure') {
      refreshData({ fresh: true });
    }
  }, [refreshData, refreshHealth, bumpDataRev]);

  // 每次刚启动/进入就检查是否有未同步完赛比分，有则立即更新
  useEffect(() => {
    refreshData().then(data => {
      const currentList = data?.fixtures || getFixtures();
      const hasUnsynced = (data?.freshness?.pendingCount > 0) ||
        currentList.some(m => m.st === 'sched' && !m.tbd && Date.now() > ts(m.t) + MATCH_DURATION_MS);
      if (hasUnsynced) {
        triggerSync();
      }
    });
  }, [refreshData, triggerSync]);

  // 切换到「比赛日程」视图时，仅首次检查近 48 小时内刚完赛且未落比分的场次，避免上游长期缺分的老场次造成每次切页死循环全量同步
  const scheduleSyncCheckedRef = useRef(false);
  useEffect(() => {
    if (view !== 'schedule' || scheduleSyncCheckedRef.current) return;
    scheduleSyncCheckedRef.current = true;
    const now = Date.now();
    const hasRecentUnsynced = getFixtures().some(m => {
      if (m.st !== 'sched' || m.tbd) return false;
      const endTs = ts(m.t) + MATCH_DURATION_MS;
      return now > endTs && now - endTs <= 48 * 3600_000;
    });
    if (hasRecentUnsynced) {
      triggerSync();
    }
  }, [view, triggerSync]);

  useEffect(() => {
    // 比赛窗口内（开球后 3 小时）每 5 分钟主动补一次；窗口隐藏/最小化托盘时暂停。
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      const hasActive = getFixtures().some(
        m => m.st === 'sched' && !m.tbd && now >= ts(m.t) && now - ts(m.t) <= 3 * 3600000
      );
      if (hasActive) triggerSync();
    }, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [triggerSync]);

  // ---- 派生数据（分钟粒度重算，故意不依赖秒级 now）----
  // biome-ignore lint/correctness/useExhaustiveDependencies: minuteKey/dataRev 是缓存失效触发器，body 读的是模块级 getFixtures() 与 Date.now()
  const tonight = useMemo(
    () => computeTonight(Date.now(), prefs, { excludeIds: spoilerExcludedIds }),
    [minuteKey, prefs, dataRev, spoilerExcludedIds]
  );

  const manualReplayIds = useMemo(
    () => normalizeQueue(watchLater).map(item => item.id),
    [watchLater]
  );

  // 最近值得补看：只扫描最近 96h（REPLAY_WINDOW_MS），排除今晚已在赛程里的场次；不新增数据源
  // biome-ignore lint/correctness/useExhaustiveDependencies: 同上：靠 minuteKey/dataRev 失效，不把它们读进 body
  const replayPicks = useMemo(
    () =>
      computeReplayPicks(Date.now(), prefs, 3, {
        manualIds: manualReplayIds,
        excludeIds: spoilerExcludedIds
      }),
    [minuteKey, prefs, dataRev, manualReplayIds, spoilerExcludedIds]
  );

  /**
   * 托盘倒计时（分钟粒度）
   *
   * 只在桌面端生效；文本由渲染层算好推给主进程 —— 算法与数据都在这一侧，
   * 主进程不重复一份赛程逻辑（否则两条口径迟早打架）。
   * 跟随 30 秒时钟刷新，与顶栏时钟同一时间基准。
   */
  useEffect(() => {
    const api = window.desktop;
    if (!api?.setTrayTitle) return;
    const m = tonight?.hero?.m || tonight?.focal?.m || null;
    if (!m) {
      api.setTrayTitle('今晚无推荐');
      return;
    }
    const cd = engineCountdown(ts(m.t), clockTs);
    api.setTrayTitle(
      cd.over ? `${teamName(m.h)} vs ${teamName(m.a)} · 已开球` : `${hm(m.t)} · 还有 ${humanCountdownShort(cd)}`
    );
  }, [tonight, clockTs]);

  // 赛前 15 分钟提醒：关注球队 + 今晚之选；同一场只提醒一次
  const notifiedPrematchRef = useRef(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: 每分钟/每次数据更新都检查一次赛前提醒；clockTs 是心跳，不是数据
  useEffect(() => {
    if (!prefs.notifyBefore15 || !window.desktop?.notify) return;
    const now = Date.now();
    const followed = new Set(prefs.followedTeams);
    const heroId = tonight.hero?.m.id || null;

    for (const m of getFixtures()) {
      if (m.st !== 'sched' || m.tbd) continue;
      const isHero = m.id === heroId;
      const isFollowed = followed.has(m.h) || followed.has(m.a);
      if (!isHero && !isFollowed) continue;
      if (!isPrematchDue(m, now)) continue;
      if (notifiedPrematchRef.current.has(m.id)) continue;

      notifiedPrematchRef.current.add(m.id);
      const msg = prematchNotification(m, { isHero });
      window.desktop.notify({
        ...msg,
        matchId: m.id,
        kind: 'prematch',
        silentWhenFocused: false
      });
    }
  }, [clockTs, dataRev, prefs.notifyBefore15, prefs.followedTeams, tonight.hero]);

  // 下半场 60' 切入唤醒 + 55'–70' 无剧透悬念唤醒雷达（受控节能调度，最多盯盘 2 场）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖 clockTs / dataRev 按分钟检查，避免每帧重复请求
  useEffect(() => {
    const api = window.desktop;
    const now = Date.now();
    const night = nightOf(now);
    const list = getFixtures();
    const byId = new Map(list.map(m => [m.id, m]));
    const sleepProfile = sleepProfileFromPrefs(prefs);

    const cutInFiredKeys = [];
    const existingFired = new Set(radarState.firedKeys || []);

    for (const id of radarState.cutInIds || []) {
      const m = byId.get(id);
      if (!m) continue;
      const fireKey = `${owlDay(m.t) || night}|${id}|cutin`;
      if (existingFired.has(fireKey)) continue;
      const plan = planSecondHalfCutIn(m, sleepProfile, now);
      if (plan.eligible && now >= plan.alarmAt - 60000 && now <= plan.cutInAt) {
        cutInFiredKeys.push(fireKey);
        existingFired.add(fireKey);
        api?.notify?.({
          title: '下半场 60\' 切入窗口将到',
          body: `${teamName(m.h)} vs ${teamName(m.a)} 即将进入 60 分钟下半场阶段，准备切入观赛。`,
          matchId: id,
          kind: 'cutin',
          silentWhenFocused: false
        });
      }
    }

    const targets = radarState.enabled ? (radarState.watchIds || []).slice(0, 2) : [];
    const expiredUpdates = [];
    const activeToFetch = [];

    for (const id of targets) {
      const m = byId.get(id);
      if (!m) continue;
      const radarKey = `${owlDay(m.t) || night}|${id}|radar`;
      if (existingFired.has(radarKey)) continue;
      if (isRadarWindowExpired(m, now)) {
        expiredUpdates.push({ id, radarKey });
        continue;
      }
      if (!isRadarWindowActive(m, now)) continue;
      const lastPoll = radarPollTsRef.current.get(id) || 0;
      if (now - lastPoll < 180_000) continue;
      activeToFetch.push({ id, m, radarKey });
    }

    if (cutInFiredKeys.length > 0 || expiredUpdates.length > 0) {
      const expiredIdSet = new Set(expiredUpdates.map(u => u.id));
      const expiredKeys = expiredUpdates.map(u => u.radarKey);
      setRadarState(prev => {
        const nextVerdicts = { ...(prev.verdicts || {}) };
        for (const { id } of expiredUpdates) {
          nextVerdicts[id] = nextVerdicts[id] || {
            verdict: RADAR_VERDICT.UNAVAILABLE,
            minuteLabel: null,
            updatedAt: now
          };
        }
        return saveRadarState({
          ...prev,
          firedKeys: [...(prev.firedKeys || []), ...cutInFiredKeys, ...expiredKeys],
          watchIds: (prev.watchIds || []).filter(w => !expiredIdSet.has(w)),
          verdicts: nextVerdicts
        });
      });
    }

    if (activeToFetch.length === 0) return undefined;

    const ac = new AbortController();
    let cancelled = false;
    const followedParam = encodeURIComponent((prefs.followedTeams || []).join(','));

    void Promise.all(
      activeToFetch.map(async ({ id, m, radarKey }) => {
        try {
          const r = await fetch(`/api/radar?matchId=${encodeURIComponent(id)}&followedTeams=${followedParam}`, {
            signal: ac.signal
          });
          if (!r.ok || cancelled) return null;
          const dto = await r.json();
          if (!dto?.verdict || cancelled) return null;
          // 仅在真实拿到有效响应后记入 180s 节流时间戳，防止 abort 或网络闪断误锁 3 分钟
          radarPollTsRef.current.set(id, Date.now());
          return { id, m, radarKey, dto };
        } catch {
          return null;
        }
      })
    ).then(results => {
      if (cancelled) return;
      const resolved = results.filter(x => x && x.dto.verdict !== RADAR_VERDICT.UNAVAILABLE);
      if (resolved.length === 0) return;

      const resolvedIds = new Set(resolved.map(x => x.id));
      const resolvedKeys = resolved.map(x => x.radarKey);
      const updatedAt = Date.now();

      setRadarState(prev => {
        const nextVerdicts = { ...(prev.verdicts || {}) };
        for (const { id, dto } of resolved) {
          nextVerdicts[id] = {
            verdict: dto.verdict,
            minuteLabel: dto.minuteLabel || null,
            updatedAt
          };
        }
        return saveRadarState({
          ...prev,
          firedKeys: [...(prev.firedKeys || []), ...resolvedKeys],
          watchIds: (prev.watchIds || []).filter(w => !resolvedIds.has(w)),
          verdicts: nextVerdicts
        });
      });

      for (const { id, m, dto } of resolved) {
        const meta = RADAR_VERDICT_META[dto.verdict] || RADAR_VERDICT_META[RADAR_VERDICT.WORTH_WAKING];
        api?.notify?.({
          title: `${meta.notifyTitle} · ${teamName(m.h)} vs ${teamName(m.a)}`,
          body: meta.notifyBody,
          matchId: id,
          kind: 'radar',
          silentWhenFocused: false
        });
      }
    });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [clockTs, dataRev, radarState.enabled, radarState.cutInIds, radarState.watchIds, prefs]);

  // 点击系统通知 → 回到对应比赛
  useEffect(() => {
    if (!window.desktop?.onNotificationFocus) return undefined;
    return window.desktop.onNotificationFocus(payload => {
      if (!payload?.matchId) return;
      setView('tonight');
      setActiveMatchId(payload.matchId);
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 靠 minuteKey 刷新当前夜猫周键
  const activeWeekKey = useMemo(
    () => mondayOfWall(nightOf(Date.now() + weekOffset * 7 * 86400000)),
    [weekOffset, minuteKey]
  );
  const activeWeekOverrides = weekOverridesByWeek[activeWeekKey] || EMPTY_WEEK_OVERRIDES;

  const weekOverridesRef = useRef(weekOverridesByWeek);
  weekOverridesRef.current = weekOverridesByWeek;
  const weekUpdatedAtRef = useRef(weekUpdatedAtByWeek);
  weekUpdatedAtRef.current = weekUpdatedAtByWeek;

  const updateActiveWeekOverrides = useCallback(
    updater => {
      const nowMs = Date.now();
      const minWeekKey = mondayOfWall(nightOf(nowMs));
      const prevOverrides = weekOverridesRef.current;
      const cur = prevOverrides[activeWeekKey] || EMPTY_WEEK_OVERRIDES;
      const nextForWeek = updater(cur);
      const savedOverrides = saveWeekOverrides({ ...prevOverrides, [activeWeekKey]: nextForWeek }, minWeekKey);
      const savedUpdatedAt = saveWeekUpdatedAt({ ...weekUpdatedAtRef.current, [activeWeekKey]: nowMs }, minWeekKey);
      const savedGlobalTs = saveWeekOverridesUpdatedAt(nowMs);
      weekOverridesRef.current = savedOverrides;
      weekUpdatedAtRef.current = savedUpdatedAt;
      setWeekOverridesByWeek(savedOverrides);
      setWeekUpdatedAtByWeek(savedUpdatedAt);
      setWeekOverridesUpdatedAt(savedGlobalTs);
    },
    [activeWeekKey]
  );

  const handleTogglePinMatch = useCallback(
    matchId => updateActiveWeekOverrides(ov => togglePinnedMatch(ov, matchId)),
    [updateActiveWeekOverrides]
  );
  const handleToggleExcludeMatch = useCallback(
    matchId => updateActiveWeekOverrides(ov => toggleExcludedMatch(ov, matchId)),
    [updateActiveWeekOverrides]
  );
  const handleToggleBlockNight = useCallback(
    nightStr => updateActiveWeekOverrides(ov => toggleBlockedNight(ov, nightStr)),
    [updateActiveWeekOverrides]
  );
  const handleResetWeekOverrides = useCallback(
    () => updateActiveWeekOverrides(() => EMPTY_WEEK_OVERRIDES),
    [updateActiveWeekOverrides]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: 靠 minuteKey/dataRev 失效；body 读 Date.now() 与模块级 fixtures
  const week = useMemo(
    () =>
      view === 'week'
        ? computeWeek(Date.now(), prefs, {
            weekOffset,
            overrides: activeWeekOverrides,
            excludeIds: spoilerExcludedIds
          })
        : null,
    [view, minuteKey, prefs, dataRev, weekOffset, activeWeekOverrides, spoilerExcludedIds]
  );

  /**
   * 「本周精选」的场次 ID（供设置里的日历导出与「计划有变」关联过滤复用）。
   * 只在设置抽屉打开或存在未关闭的赛程变动时计算，避免平时多跑一次背包规划。
   * 已经在「本周规划」视图时直接复用，避免同一份数据算两遍。
   */
  const needCurrentWeekBest =
    settingsOpen || view === 'me' || !!(scheduleChanges?.items?.length && dismissedChangesAt !== scheduleChanges.at);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 同 week：靠 dataRev/minuteKey 失效
  const weekBestIds = useMemo(() => {
    if (!needCurrentWeekBest) return null;
    const currentWeekKey = mondayOfWall(nightOf(Date.now()));
    const w =
      view === 'week' && week && weekOffset === 0
        ? week
        : computeWeek(Date.now(), prefs, {
            weekOffset: 0,
            overrides: weekOverridesByWeek[currentWeekKey] || EMPTY_WEEK_OVERRIDES,
            excludeIds: spoilerExcludedIds
          });
    return new Set(w.plan.best.map(e => e.m.id));
  }, [needCurrentWeekBest, view, week, weekOffset, prefs, weekOverridesByWeek, dataRev, minuteKey, spoilerExcludedIds]);

  const visibleScheduleChanges = useMemo(() => {
    if (!scheduleChanges?.items?.length) return null;
    const ids = new Set();
    if (tonight.hero?.m.id) ids.add(tonight.hero.m.id);
    for (const e of tonight.extras || []) {
      if (e?.m?.id) ids.add(e.m.id);
    }
    if (weekBestIds) {
      for (const id of weekBestIds) ids.add(id);
    }
    for (const item of normalizeQueue(watchLater)) {
      if (item.status === 'pending') ids.add(item.id);
    }
    const filtered = filterRelevantChanges(scheduleChanges, {
      followedTeams: prefs.followedTeams,
      followedLeagues: prefs.followedLeagues,
      matchIds: [...ids]
    });
    return filtered?.items?.length ? filtered : null;
  }, [scheduleChanges, tonight, weekBestIds, watchLater, prefs.followedTeams, prefs.followedLeagues]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 靠 dataRev 失效；body 读模块级 fixtures
  const scheduleRows = useMemo(
    () => (view === 'schedule' ? computeScheduleRows(Date.now(), prefs, filters) : []),
    [view, prefs, filters, dataRev]
  );

  // ---- 顶栏「进行中」计数（随 30 秒时钟与数据修订版本刷新）----
  // biome-ignore lint/correctness/useExhaustiveDependencies: clockTs/dataRev 是刷新触发器；liveCountAt 内部读 Date.now() 与最新 fixtures
  const liveCount = useMemo(() => liveCountAt(Date.now()), [clockTs, dataRev]);
  const pendingQueueCount = useMemo(
    () => normalizeQueue(watchLater).filter(item => item.status === 'pending').length,
    [watchLater]
  );

  // 按 dataRev 重建：保鲜同步后右栏也要拿到新记录（含比分），不能停在构建期快照
  // ⚠️ 必须在下面的「首屏锁定」effect 之前声明 —— 该 effect 的依赖数组里含 matchMap，
  //    const 的 TDZ 会让「先使用、后声明」在渲染期直接抛 ReferenceError。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 数据版本变化即重建索引；buildMatchMap 读模块级 fixtures
  const matchMap = useMemo(buildMatchMap, [dataRev]);
  const activeMatch = activeMatchId ? matchMap[activeMatchId] || null : null;

  // ---- 止损提醒：状态 / 触发 / 三个动作都收在 useStopLoss 里 ----
  // 浮层是否挡住视线：一处定义，供「是否消费止损提示」和「是否渲染横幅」共用。
  // 分开写两份清单的结果是两边会漂移 —— 早晨摘要曾被渲染侧排除、消费侧没排除，
  // 于是提醒在用户看不见的情况下被永久用掉。
  const anyOverlayOpen = !!(
    settingsOpen || onboardingOpen || splashOpen || updateModalOpen
    || standingsState || seasonReportOpen || lanPairOpen || morningDigestOpen || paletteOpen || teamsModalOpen
  );
  const {
    stopLossContext,
    stopLossNotice,
    stopPlaybackRequest,
    handleStopLossSleep,
    handleStopLossSnooze,
    handleStopLossIgnore
  } = useStopLoss({
    activeMatchId,
    activeMatch,
    clockTs,
    prefs,
    // 浮层打开时既不弹、也不消费「今晚已提示」的状态（useStopLoss 在 blocked 时直接
    // return），所以这份清单必须与渲染条件同源 —— 见 anyOverlayOpen。
    blocked: anyOverlayOpen,
    addWatchLater,
    markWatchLaterWatched
  });

  /**
   * 当前选中是否属于左栏当前列表。
   *
   * 右栏的后续赛程/历史交锋/近况会指向当前视图之外的比赛；
   * 这时只切右栏、不重置左栏筛选，用一条轻提示说明“正在预览”。
   */
  const activeInView = useMemo(() => {
    if (!activeMatchId) return false;
    if (view === 'tonight') {
      return (
        tonight.slice.some(m => m.id === activeMatchId) ||
        replayPicks.some(p => p.m.id === activeMatchId) ||
        tonight.focal?.m.id === activeMatchId
      );
    }
    if (view === 'week') {
      return !!week && week.matches.some(m => m.id === activeMatchId);
    }
    if (view === 'schedule') {
      return scheduleRows.some(row => row.type === 'match' && row.m.id === activeMatchId);
    }
    return false;
  }, [view, activeMatchId, tonight, replayPicks, week, scheduleRows]);

  /**
   * 每个视图各自的「上次选中」。
   *
   * 此前「回到当前视图」固定跳到该视图最该看的**第一场**：用户在周视图选了
   * 周三那场，切去今晚再切回来，点按钮却回到周一 —— 上下文被动丢失。
   * 这里只记「确实属于该视图的选择」，预览态（视图外比赛）不入账。
   */
  const [lastInView, setLastInView] = useState({});
  useEffect(() => {
    if (!activeMatchId || !activeInView) return;
    setLastInView(prev => (prev[view] === activeMatchId ? prev : { ...prev, [view]: activeMatchId }));
  }, [activeMatchId, activeInView, view]);

  /** 预览态的“回到当前视图”落点：优先该视图上次选中的那场，其次最该看的一场 */
  const firstInViewId = useMemo(() => {
    if (view === 'tonight') {
      return tonight.hero?.m.id || tonight.focal?.m.id || tonight.slice[0]?.id || null;
    }
    if (view === 'week' && week) {
      return (
        week.plan.best[0]?.m.id ||
        week.plan.zeroList[0]?.m.id ||
        week.matches[0]?.id ||
        null
      );
    }
    if (view === 'schedule') {
      const first = scheduleRows.find(row => row.type === 'match');
      return first?.m.id || null;
    }
    return null;
  }, [view, tonight, week, scheduleRows]);

  /** 记忆可能已过期（比赛结束 / 被筛选掉），失效时回退到最该看的一场 */
  const returnToViewId = useMemo(() => {
    const remembered = lastInView[view];
    if (!remembered) return firstInViewId;
    if (view === 'tonight') {
      const stillThere =
        tonight.slice.some(m => m.id === remembered) ||
        replayPicks.some(p => p.m.id === remembered) ||
        tonight.focal?.m.id === remembered;
      return stillThere ? remembered : firstInViewId;
    }
    if (view === 'week') {
      return week?.matches.some(m => m.id === remembered) ? remembered : firstInViewId;
    }
    if (view === 'schedule') {
      return scheduleRows.some(row => row.type === 'match' && row.m.id === remembered)
        ? remembered
        : firstInViewId;
    }
    return firstInViewId;
  }, [view, firstInViewId, lastInView, tonight, replayPicks, week, scheduleRows]);

  const activeIntel = useMemo(() => {
    if (!activeMatch) return null;
    const { ev, index } = evalOne(activeMatch, prefs, clockTs, { excludeIds: spoilerExcludedIds });
    const tier = sleepTier(activeMatch.t);
    const narrative = narrativeOf(activeMatch, ev, storylines);
    return { ev, index, tier, narrative };
  }, [activeMatch, prefs, clockTs, spoilerExcludedIds]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 靠 dataRev/clockTs 失效；body 读 getFixtures()
  const morningDigestAuto = useMemo(
    () =>
      getMorningDigest(watchLater, getFixtures(), clockTs, prefs.sleepWakeTime, {
        weekendEnabled: prefs.sleepWeekendEnabled,
        weekendWakeTime: prefs.sleepWeekendWakeTime
      }),
    [watchLater, dataRev, clockTs, prefs.sleepWakeTime, prefs.sleepWeekendEnabled, prefs.sleepWeekendWakeTime]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: 同上（强制版）
  const morningDigestAll = useMemo(
    () =>
      getMorningDigest(watchLater, getFixtures(), clockTs, prefs.sleepWakeTime, {
        force: true,
        weekendEnabled: prefs.sleepWeekendEnabled,
        weekendWakeTime: prefs.sleepWeekendWakeTime
      }),
    [watchLater, dataRev, clockTs, prefs.sleepWakeTime, prefs.sleepWeekendEnabled, prefs.sleepWeekendWakeTime]
  );
  useEffect(() => {
    if (
      !prefs.sleepEnabled || !morningDigestAuto.canShow || morningDigestOpen ||
      morningDismissed.night === morningDigestAuto.night ||
      settingsOpen || onboardingOpen || splashOpen || updateModalOpen || standingsState || seasonReportOpen || lanPairOpen || paletteOpen || teamsModalOpen
    ) {
      return;
    }
    setMorningDigestOpen(true);
  }, [
    prefs.sleepEnabled, morningDigestAuto, morningDigestOpen, morningDismissed,
    settingsOpen, onboardingOpen, splashOpen, updateModalOpen, standingsState, seasonReportOpen, lanPairOpen, paletteOpen, teamsModalOpen
  ]);
  const closeMorningDigest = useCallback(() => {
    const night = morningDigestAll.night || morningDigestNight(clockTs);
    setMorningDigestOpen(false);
    setMorningDismissed({ night });
    saveMorningDigestDismissed(night);
  }, [morningDigestAll.night, clockTs]);

  // 「N 场已看」：已看条目会被 pendingQueue 过滤掉，摘要列表里看不到，
  // 因此要按「同一夜晚 + watched」单独统计后传进去（否则那个文案恒为 0）。
  const morningWatchedCount = useMemo(() => {
    const night = morningDigestAll.night;
    if (!night) return 0;
    return normalizeQueue(watchLater).filter(
      item => item.night === night && item.status === 'watched'
    ).length;
  }, [watchLater, morningDigestAll.night]);

  // 空态 CTA「明早补看 · N 场」必须与摘要实际内容同口径（只算摘要那一夜的 pending），
  // 不能用全队列 pending 总数——跨夜条目会让 CTA 显示 N>0 却打开空摘要
  const morningPendingCount = useMemo(
    () => morningDigestAll.items.filter(entry => entry.item.status === 'pending').length,
    [morningDigestAll]
  );

  /* ---- 连续补看（P1-5） ----
     摘要的主行动不再是「稍后再看」而是「开始依序补看」：连看的动作是「看下一场」，
     清单的动作才是「逐条点开再退回来」。会话只持 id 快照 + 游标，
     已看/待看仍然是补看队列这一个事实源 —— 会话自己不记状态。 */
  const queueWatchedIds = useMemo(
    () => new Set(normalizeQueue(watchLater).filter(item => item.status === 'watched').map(item => item.id)),
    [watchLater]
  );
  const digestPositionInfo = useMemo(
    () => digestPosition(digestSession, queueWatchedIds),
    [digestSession, queueWatchedIds]
  );
  const digestMatch = digestPositionInfo.id ? matchMap[digestPositionInfo.id] || null : null;

  const startDigestSession = useCallback(() => {
    const ids = (morningDigestAll.items || []).filter(e => e.match).map(e => e.match.id);
    if (!ids.length) return;
    // 从第一条还没看的开始：已经标记过「已看」的条目不该让用户再点一次
    const firstPending = ids.find(id => !queueWatchedIds.has(id)) || ids[0];
    setDigestSession(createDigestSession(ids, firstPending));
    closeMorningDigest();
    closeSettings();
    closePalette();
    setActiveMatchId(firstPending);
    setView(prev => (prev === 'me' ? 'tonight' : prev));
  }, [morningDigestAll.items, queueWatchedIds, closeMorningDigest, closeSettings, closePalette]);

  const exitDigestSession = useCallback(() => setDigestSession(null), []);

  const stepDigestSession = useCallback(
    direction => {
      if (!digestSession) return;
      const next = stepDigest(digestSession, direction);
      setDigestSession(next);
      const id = digestPosition(next).id;
      if (id && id !== activeMatchId) setActiveMatchId(id);
    },
    [digestSession, activeMatchId]
  );

  /**
   * 标记已看并前进。
   *
   * 「没有回顾资源」的场次也走这条路 —— 标记已看是用户此刻唯一有意义的动作，
   * 但队列仍然由用户显式确认，不因为资源缺失就自动帮他勾掉。
   * 后面没有未看条目时直接结束会话（否则游标会停在原地，按钮看起来没反应）。
   */
  const markDigestWatchedAndNext = useCallback(() => {
    if (!digestSession) return;
    const currentId = digestPositionInfo.id;
    if (!currentId) return;
    markWatchLaterWatched(currentId);

    const skip = new Set(queueWatchedIds);
    skip.add(currentId);
    const hasMorePending = digestSession.ids
      .slice(digestSession.cursor + 1)
      .some(id => !skip.has(id));
    if (!hasMorePending) {
      setDigestSession(null);
      return;
    }
    const next = stepDigest(digestSession, 1, skip);
    setDigestSession(next);
    const id = digestPosition(next).id;
    if (id && id !== activeMatchId) setActiveMatchId(id);
  }, [digestSession, digestPositionInfo.id, queueWatchedIds, markWatchLaterWatched, activeMatchId]);

  // ---- 首屏自动锁定今晚之选（用户零点击即有内容）----
  // ⚠️ 深链 ?match=XXX 可能已失效：分享链接过期、热更新后该场被移除、手填错误。
  // 此时 activeMatchId 非空但 matchMap 里查不到 → 右栏永久空态，刷新也不自愈
  // （旧逻辑只判 activeMatchId 非空就 return）。查不到就降级到今晚之选，
  // URL 同步 effect 会把失效 id 顺手改掉，下次刷新即自愈。
  useEffect(() => {
    if (activeMatchId && matchMap[activeMatchId]) return;
    if (tonight.hero) setActiveMatchId(tonight.hero.m.id);
    else if (tonight.focal) setActiveMatchId(tonight.focal.m.id);
  }, [tonight, activeMatchId, matchMap]);

  // 无球日的「下一场焦点战」倒计时：只在降级状态下出现，30 秒时钟足够。
  // 主舞台的倒计时不在这里 —— 它由 PlayerStage 自己按秒刷新（见该组件），
  // 免得一个次要文本把整个 App 拖进秒级重渲染。
  const countdownText = useMemo(() => {
    if (!tonight.focal) return '--';
    return humanCountdownShort(engineCountdown(ts(tonight.focal.m.t), clockTs));
  }, [tonight.focal, clockTs]);

  const select = useCallback(id => setActiveMatchId(id), []);
  const selectAndLeaveMe = useCallback(id => {
    setActiveMatchId(id);
    setView(prev => (prev === 'me' ? 'tonight' : prev));
  }, []);

  /**
   * 切场把右栏拉回顶部。
   *
   * 右栏是整列滚动（视频 + 情报 + 回顾），用户在情报中部换一场后，
   * 新比赛的画面会被留在视口上方看不到 —— 看起来像"点了没反应"。
   */
  const rightPaneRef = useRef(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换比赛时右栏回到顶部；body 只碰 ref
  useEffect(() => {
    const el = rightPaneRef.current;
    if (el) el.scrollTop = 0;
  }, [activeMatchId]);

  const openStandings = useCallback((league, matchId = null) => {
    setStandingsState({ league, matchId });
  }, []);
  const closeStandings = useCallback(() => {
    setStandingsState(null);
  }, []);
  const openStandingsForActive = useCallback(() => {
    const league = activeMatch && STANDINGS_LEAGUES.includes(activeMatch.l) ? activeMatch.l : 'PL';
    openStandings(league, league === activeMatch?.l ? activeMatch.id : null);
  }, [activeMatch, openStandings]);

  // 视图与选中同步到 URL（可分享 / 可刷新定位）
  useEffect(() => {
    const sp = new URLSearchParams();
    sp.set('view', view);
    if (activeMatchId) sp.set('match', activeMatchId);
    window.history.replaceState(null, '', `?${sp.toString()}`);
  }, [view, activeMatchId]);

  // 命令面板：视图/操作 + 全量比赛；列表数据只随 dataRev 重建
  // biome-ignore lint/correctness/useExhaustiveDependencies: 打开面板/数据更新时重建命令列表；body 读 getFixtures()
  const paletteItems = useMemo(
    () => [...VIEW_COMMANDS, ...ACTION_COMMANDS, ...buildMatchCommands(getFixtures())],
    [dataRev, paletteOpen]
  );

  useEffect(() => {
    const onKey = e => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      if (paletteOpen) {
        closePalette();
        return;
      }
      if (settingsOpen || onboardingOpen || updateModalOpen || splashOpen || standingsState || seasonReportOpen || lanPairOpen || teamsModalOpen || morningDigestOpen) return;
      openPalette();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, settingsOpen, onboardingOpen, updateModalOpen, splashOpen, standingsState, seasonReportOpen, lanPairOpen, teamsModalOpen, morningDigestOpen, openPalette, closePalette]);

  const runPaletteItem = useCallback(item => {
    const action = item?.action;
    if (!action) return;
    setPaletteOpen(false);
    if (action.type === 'view') {
      setView(action.view);
      return;
    }
    if (action.type === 'settings') {
      setSettingsOpen(true);
      return;
    }
    if (action.type === 'season-report') {
      setSeasonReportOpen(true);
      return;
    }
    if (action.type === 'lan-pair') {
      openLanPair({ mode: 'sync', handoff: null });
      return;
    }
    if (action.type === 'sync') {
      triggerSync();
      return;
    }
    if (action.type === 'match') {
      const id = action.matchId;
      setActiveMatchId(id);
      const m = getFixtures().find(x => x.id === id);
      if (m && tonight.slice.some(x => x.id === id)) {
        setView('tonight');
      } else if (m) {
        setView('schedule');
        setFilters({ ...defaultScheduleFilters(), date: 'all', query: teamName(m.h) });
      }
    }
  }, [tonight, triggerSync, openLanPair]);

  // ---- 浮层栈：背景 inert / Esc 只关最上层 / 打开顺序决定层级（实现见 hooks/useOverlayStack）----
  const { overlayOpen, inertFor, triggerElFor } = useOverlayStack({
    flags: {
      settings: settingsOpen,
      onboarding: onboardingVisible,
      update: updateModalOpen,
      standings: !!standingsState,
      season: seasonReportOpen,
      lanPair: lanPairOpen,
      palette: paletteOpen,
      morning: morningDigestOpen,
      teams: teamsModalOpen
    },
    splashOpen,
    closers: {
      settings: closeSettings,
      onboarding: closeOnboarding,
      update: closeUpdateModal,
      standings: closeStandings,
      season: closeSeasonReport,
      lanPair: closeLanPair,
      palette: closePalette,
      morning: closeMorningDigest,
      teams: closeMyTeams
    }
  });

  useEffect(() => {
    if (!miniMode) return undefined;
    const onEsc = e => {
      if (e.key === 'Escape' && !overlayOpen) {
        e.preventDefault();
        handleToggleMiniMode(false);
      }
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [miniMode, overlayOpen, handleToggleMiniMode]);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden stage-atmosphere text-text-primary">
      <h1 className="sr-only">夜猫看台 · 今晚观赛决策台</h1>
      <div className="flex min-h-0 flex-1 flex-col" inert={overlayOpen || undefined}>
        {/* TopBar 的时钟、PlayerStage 的倒计时各自内部按秒刷新，不走这里 */}
        <div className={miniMode ? 'hidden' : 'shrink-0'}>
          <TopBar
            view={view}
            onViewChange={setView}
            liveCount={liveCount}
            pendingQueueCount={pendingQueueCount}
            prefs={prefs}
            dataHealth={dataHealth}
            onOpenSettings={() => openSettings('rules')}
            onOpenSettingsTab={openSettings}
            onOpenMyTeams={openMyTeams}
            onOpenPalette={openPalette}
            updateAvailable={updateAvailable}
            updateVersion={updateState.info?.version}
            onOpenUpdate={() => {
              openUpdateModal();
              if (updateState.status === 'idle') handleCheckUpdate();
            }}
            onOpenStandings={openStandingsForActive}
          />
        </div>

        {/* 主工作区：左栏黄金比例（330-390px） + 右栏核心主舞台（~75%）；
            「我的看台」全画幅工作台期间用 CSS 隐藏右栏而不卸载 PlayerStage，防止正在播的直播断流 */}
        <main className="flex min-h-0 flex-1 overflow-hidden">
          {!miniMode && view === 'me' && (
            <Suspense fallback={null}>
              <MeView
                prefs={prefs}
                onPrefsChange={handleUserPrefsChange}
                now={clockTs}
                watchLater={watchLater}
                onRemoveWatchLater={removeWatchLater}
                onMarkWatchLaterWatched={markWatchLaterWatched}
                onToggleWatchLater={toggleWatchLater}
                onOpenMorningDigest={() => setMorningDigestOpen(true)}
                diary={diary}
                revealed={revealed}
                onOpenSeasonReport={openSeasonReport}
                onOpenLanPair={() => openLanPair({ mode: 'sync', handoff: null })}
                onOpenSettings={openSettings}
                onManageTeams={openMyTeams}
                onOpenMatch={selectAndLeaveMe}
                onGoTonight={() => setView('tonight')}
                weekIds={weekBestIds}
                radarEnabled={radarState.enabled}
              />
            </Suspense>
          )}
          {/* 左栏：决策与列表 */}
          <section
            className={
              miniMode || view === 'me'
                ? 'hidden'
                : 'flex min-h-0 w-[330px] lg:w-[345px] xl:w-[355px] 2xl:w-[390px] shrink-0 flex-col overflow-hidden border-r border-line-hairline bg-surface-panel p-4'
            }
          >
          {/* 计划有变（FR-05）：一次同步检测到的与用户相关的改期/延期，关闭后本轮不再出现 */}
          {visibleScheduleChanges && dismissedChangesAt !== scheduleChanges?.at && (
            <div className="mb-2 shrink-0">
              <ScheduleChanges
                changes={visibleScheduleChanges}
                onDismiss={dismissScheduleChanges}
                onSelect={select}
              />
            </div>
          )}
          <div key={view} className="animate-view-enter flex min-h-0 flex-1 flex-col">
            {view === 'tonight' && (
              <TonightView
                tonight={tonight}
                now={clockTs}
                activeMatchId={activeMatchId}
                onSelect={select}
                prefs={prefs}
                revealed={revealed}
                onReveal={reveal}
                countdownText={countdownText}
                replayPicks={replayPicks}
                onWatchLater={toggleWatchLater}
                watchLater={watchLater}
                onOpenSettings={openSettings}
                onGoWeek={() => setView('week')}
                onOpenMorningDigest={() => setMorningDigestOpen(true)}
                queueCount={morningPendingCount}
                excludedIds={spoilerExcludedIds}
              />
            )}

            {view === 'week' && week && (
              <Suspense fallback={null}>
                <WeekView
                  week={week}
                  prefs={prefs}
                  now={clockTs}
                  activeMatchId={activeMatchId}
                  onSelect={select}
                  onBudgetChange={v => setPrefs({ ...prefs, weeklyBudget: v })}
                  weekOffset={weekOffset}
                  onWeekOffsetChange={setWeekOffset}
                  onTogglePinMatch={handleTogglePinMatch}
                  onToggleExcludeMatch={handleToggleExcludeMatch}
                  onToggleBlockNight={handleToggleBlockNight}
                  onResetWeekOverrides={handleResetWeekOverrides}
                  revealed={revealed}
                  onReveal={reveal}
                  dataRev={dataRev}
                />
              </Suspense>
            )}

            {view === 'schedule' && (
              <Suspense fallback={null}>
                <ScheduleView
                  rows={scheduleRows}
                  filters={filters}
                  onFiltersChange={setFilters}
                  prefs={prefs}
                  onPrefsChange={handleUserPrefsChange}
                  now={clockTs}
                  activeMatchId={activeMatchId}
                  onSelect={select}
                  revealed={revealed}
                  onReveal={reveal}
                  onOpenStandings={openStandings}
                  excludedIds={spoilerExcludedIds}
                />
              </Suspense>
            )}
          </div>
          {view === 'tonight' && tonight.slice.length < 3 && (
            <div className="shrink-0 pt-3">
              <NextUpRail
                match={activeMatch || tonight.focal?.m || tonight.hero?.m || null}
                now={clockTs}
                onSelect={select}
                onOpenWeek={() => setView('week')}
                onOpenSchedule={() => setView('schedule')}
              />
            </div>
          )}
          </section>

          {/* 右栏：转播舞台 + 情报中枢 */}
          <section
            ref={rightPaneRef}
            className={
              !miniMode && view === 'me'
                ? 'hidden'
                : miniMode
                  ? 'flex min-h-0 flex-1 flex-col overflow-hidden p-0'
                  : 'scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto p-4'
            }
          >
            <div className={miniMode ? 'flex h-full w-full flex-col' : 'mx-auto flex w-full max-w-[1800px] 2xl:max-w-full flex-col gap-3'}>
              {/* 连续补看会话条取代「正在查看」提示条：连看时已经有位置指示，
                  两条都贴顶会互相遮挡，而它们说的是同一件事 */}
              {!miniMode && digestSession && digestMatch && (
                <div className="sticky top-0 z-30">
                  <DigestSessionBar
                    match={digestMatch}
                    position={digestPositionInfo}
                    onPrev={() => stepDigestSession(-1)}
                    onNext={() => stepDigestSession(1)}
                    onMarkWatchedAndNext={markDigestWatchedAndNext}
                    onExit={exitDigestSession}
                  />
                </div>
              )}
              {!miniMode && activeMatch && !activeInView && !digestSession && (
                <div
                  role="status"
                  className="sticky top-0 z-20 flex animate-view-enter items-center justify-between gap-3 rounded-lg border border-line-hairline bg-surface-panel/95 px-3 py-1.5 shadow-card backdrop-blur-xl motion-reduce:animate-none"
                >
                  <span className="min-w-0 truncate text-xs text-text-secondary">
                    正在查看：{teamName(activeMatch.h)} vs {teamName(activeMatch.a)}
                    <span className="text-text-faint">
                      {' '}·{' '}
                      {activeMatch.tbd
                        ? '时间待定'
                        : `${activeMatch.t.slice(5, 10).replace('-', '/')} ${activeMatch.t.split('T')[1]}`}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => returnToViewId && setActiveMatchId(returnToViewId)}
                    disabled={!returnToViewId}
                    className="shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-raised hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    回到当前视图
                  </button>
                </div>
              )}
              <PlayerStage
                match={activeMatch}
                state={activeMatch ? stateOf(activeMatch, clockTs) : 'sched'}
                isOverlayOpen={overlayOpen || (!miniMode && view === 'me')}
                spoilerFree={prefs.spoilerFree}
                revealed={activeMatch ? revealed.has(activeMatch.id) : false}
                onReveal={reveal}
                notifyLiveEvents={prefs.notifyLiveEvents}
                excludedIds={spoilerExcludedIds}
                stopRequest={stopPlaybackRequest}
                miniMode={miniMode}
                onToggleMiniMode={handleToggleMiniMode}
                onStartHandoff={handoff => openLanPair({ mode: 'handoff', handoff })}
                underVideo={
                  <IntelPanel
                    match={activeMatch}
                    prefs={prefs}
                    intel={activeIntel}
                    matchChecks={dataHealth?.checks || {}}
                    onRecheckMatch={recheckMatch}
                    recheckingId={recheckingMatchId}
                    recheckMsg={recheckMsg}
                    excludedIds={spoilerExcludedIds}
                    spoilerFree={prefs.spoilerFree === true}
                    revealed={activeMatch ? revealed.has(activeMatch.id) : false}
                    indexHint={INDEX_HINT}
                    isHeroMatch={!!tonight.hero && activeMatch?.id === tonight.hero.m.id}
                    onSelect={select}
                    onOpenStandings={openStandings}
                    now={clockTs}
                    watchLaterState={activeMatch ? queueStatusOf(watchLater, activeMatch.id) : 'none'}
                    onWatchLater={() => toggleWatchLater(activeMatch)}
                    radarState={radarState}
                    onToggleCutIn={handleToggleCutIn}
                    onToggleRadar={handleToggleRadar}
                    diaryEntry={activeMatch ? diary.entries?.[activeMatch.id] || null : null}
                    onSaveDiary={handleSaveDiary}
                    onRemoveDiary={handleRemoveDiary}
                    onOpenSeasonReport={openSeasonReport}
                  />
                }
              />
            </div>
          </section>
        </main>
      </div>

      {/* 止损条是非阻断提示，但摘要模态打开时它不能仍可 Tab 到（模态语义优先） */}
      {!anyOverlayOpen && (
        <StopLossBanner
          context={stopLossContext}
          notice={stopLossNotice}
          onSleep={handleStopLossSleep}
          onSnooze={handleStopLossSnooze}
          onIgnore={handleStopLossIgnore}
        />
      )}

      {morningDigestOpen && (
        <LazyOverlay onError={() => setMorningDigestOpen(false)}>
          <div inert={inertFor('morning') || undefined}>
            <MorningDigest
              open={morningDigestOpen}
              items={morningDigestAll.items}
              watchedCount={morningWatchedCount}
              revealed={revealed}
              onReveal={reveal}
              onMarkRead={markWatchLaterWatched}
              onOpenMatch={id => {
                closeMorningDigest();
                selectAndLeaveMe(id);
              }}
              onClose={closeMorningDigest}
              onStartSession={startDigestSession}
              diary={diary}
              onSaveDiary={handleSaveDiary}
              onRemoveDiary={handleRemoveDiary}
              onOpenSeasonReport={() => {
                closeMorningDigest();
                openSeasonReport();
              }}
              returnFocusEl={triggerElFor('morning')}
            />
          </div>
        </LazyOverlay>
      )}

      {paletteOpen && (
        <div inert={inertFor('palette') || undefined}>
          <CommandPalette
            items={paletteItems}
            onClose={closePalette}
            onRun={runPaletteItem}
            returnFocusEl={triggerElFor('palette')}
          />
        </div>
      )}

      {settingsOpen && (
        <LazyOverlay onError={() => setSettingsOpen(false)}>
          <div inert={inertFor('settings') || undefined}>
            <SettingsDrawer
              open={settingsOpen}
              initialTab={settingsTab}
              prefs={prefs}
              onPrefsChange={handleUserPrefsChange}
              onClose={closeSettings}
              onOpenMeView={() => setView('me')}
              onManageTeams={openMyTeams}
              onRerunOnboarding={rerunOnboarding}
              onReplaySplash={replaySplash}
              onDataRefresh={refreshData}
              dataRev={dataRev}
              updateState={updateState}
              watchLater={watchLater}
              onRemoveWatchLater={removeWatchLater}
              onMarkWatchLaterWatched={markWatchLaterWatched}
              onToggleWatchLater={toggleWatchLater}
              onOpenMorningDigest={() => {
                closeSettings();
                setMorningDigestOpen(true);
              }}
              weekIds={weekBestIds}
              desktopSettings={desktopSettings}
              onDesktopSettingsChange={updateDesktopSettings}
              radarEnabled={radarState.enabled}
              onRadarEnabledChange={handleToggleRadarEnabled}
              onOpenSeasonReport={() => {
                closeSettings();
                openSeasonReport();
              }}
              onOpenLanPair={() => {
                closeSettings();
                openLanPair({ mode: 'sync', handoff: null });
              }}
              onOpenUpdateModal={() => {
                openUpdateModal();
                if (updateState.status === 'idle') {
                  handleCheckUpdate();
                }
              }}
              returnFocusEl={triggerElFor('settings')}
            />
          </div>
        </LazyOverlay>
      )}

      {onboardingVisible && (
        <div inert={inertFor('onboarding') || undefined}>
          <Onboarding
            open={onboardingVisible}
            prefs={prefs}
            onPrefsChange={handleUserPrefsChange}
            onClose={closeOnboarding}
          />
        </div>
      )}

      {splashOpen && <SplashScreen onClose={handleCloseSplash} />}

      {!!standingsState && (
        <LazyOverlay onError={() => setStandingsState(null)}>
          <div inert={inertFor('standings') || undefined}>
            <StandingsModal
              open={!!standingsState}
              initialLeague={standingsState?.league}
              match={standingsState?.matchId ? matchMap[standingsState.matchId] || null : null}
              now={clockTs}
              dataRev={dataRev}
              spoilerFree={prefs.spoilerFree}
              revealed={revealed}
              onClose={closeStandings}
              returnFocusEl={triggerElFor('standings')}
            />
          </div>
        </LazyOverlay>
      )}

      {seasonReportOpen && (
        <LazyOverlay onError={closeSeasonReport}>
          <div inert={inertFor('season') || undefined}>
            <SeasonReportModal
              open={seasonReportOpen}
              diary={diary}
              prefs={prefs}
              revealedIds={revealed}
              onImportDiary={handleImportDiary}
              onOpenMatch={id => selectAndLeaveMe(id)}
              onClose={closeSeasonReport}
              returnFocusEl={triggerElFor('season')}
            />
          </div>
        </LazyOverlay>
      )}

      {lanPairOpen && (
        <LazyOverlay onError={() => setLanPairOpen(false)}>
          <div inert={inertFor('lanPair') || undefined}>
            <LanPairModal
              open={lanPairOpen}
              session={lanPairSession}
              loading={lanPairLoading}
              syncNotice={lanPairNotice}
              onSwitchHost={host => void startLanPairSession({ ...lastPairOptsRef.current, displayHost: host })}
              onRestart={() => void startLanPairSession(lastPairOptsRef.current)}
              onClose={closeLanPair}
              returnFocusEl={triggerElFor('lanPair')}
            />
          </div>
        </LazyOverlay>
      )}

      {teamsModalOpen && (
        <LazyOverlay onError={() => setTeamsModalOpen(false)}>
          <div inert={inertFor('teams') || undefined}>
            <FollowedTeamsModal
              open={teamsModalOpen}
              selected={prefs.followedTeams}
              onChange={v => setPrefs({ ...prefs, followedTeams: v })}
              onClose={closeMyTeams}
              returnFocusEl={triggerElFor('teams')}
            />
          </div>
        </LazyOverlay>
      )}

      {updateModalOpen && (
        <LazyOverlay onError={() => setUpdateModalOpen(false)}>
          <div inert={inertFor('update') || undefined}>
            <UpdateModal
              open={updateModalOpen}
              onClose={closeUpdateModal}
              currentVersion={__APP_VERSION__}
              updateState={updateState}
              onCheck={handleCheckUpdate}
              onDownload={handleDownloadUpdate}
              onInstall={handleInstallUpdate}
              returnFocusEl={triggerElFor('update')}
            />
          </div>
        </LazyOverlay>
      )}

      {/* 发现新版本时的轻量主动浮动提醒（避免用户不知道有更新） */}
      {updateAvailable && !toastDismissed && !updateModalOpen && !settingsOpen && !onboardingOpen && !splashOpen && !standingsState && !seasonReportOpen && !lanPairOpen && !teamsModalOpen && !paletteOpen && !morningDigestOpen && (
        <aside
          aria-label="版本更新提醒"
          className="fixed bottom-5 right-5 z-modal flex max-w-sm items-center gap-3 rounded-xl border border-accent/40 bg-surface-card/95 p-3.5 shadow-pop backdrop-blur-xl transition-all duration-300"
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-text-primary">
              发现新版本 {updateState.info?.version ? `v${updateState.info.version}` : ''}
            </p>
            <p className="mt-0.5 text-2xs text-text-secondary">
              有最新功能与体验优化可用，建议更新
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={openUpdateModal}
              className="rounded-lg bg-accent px-2.5 py-1 text-2xs font-semibold text-accent-ink transition-transform hover:brightness-110 active:scale-95 cursor-pointer"
            >
              查看
            </button>
            <button
              type="button"
              onClick={handleDismissToast}
              className="rounded-lg p-1 text-text-muted transition-colors hover:bg-surface-raised hover:text-text-primary cursor-pointer"
              aria-label="关闭提醒"
              title="稍后提醒"
            >
              <IconClose size={14} />
            </button>
          </div>
        </aside>
      )}

      {/* 全局提示不参与 backdrop 的 inert：它常常是浮层内动作的结果（复制链接、外链失败） */}
      <ToastHost />
    </div>
  );
}
