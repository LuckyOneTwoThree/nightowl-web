import { lazy, Suspense, useCallback, useEffect, useMemo, memo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useMediaQuery } from '../hooks/useMediaQuery.js';
import { shouldHideScore } from '../core/reveal.js';
import { datePart, liveMinute } from '../core/format.js';
import { teamName, leagueName } from '../data/index.js';
import { ts } from '../core/engine.js';
import { Button, Hint, IconButton, LiveDot, Meta, SectionLabel } from './atoms.jsx';
import HighlightsPanel from './HighlightsPanel.jsx';
import LiveMatchPanel from './LiveMatchPanel.jsx';
import MatchCanvas from './MatchCanvas.jsx';
import RecapTimeline from './RecapTimeline.jsx';
import { locateSection } from './locate.js';
import { openExternal } from '../lib/openExternal.js';
import { copyText } from '../lib/clipboard.js';
import { toast } from '../lib/toast.js';
import { sourceUrlFor } from '../core/watch-sources.js';
import { eventKey, shouldNotifyEvent } from '../core/live-events.js';
import { liveEventNotification, fullTimeNotification } from '../core/notifications.js';
import { autoSwitchDecision } from '../core/line-switch.js';
import { browserCodecEnv, precheckLineCodec, unsupportedCodecMessage } from '../core/codec-support.js';
import { buildLineSuffixes } from '../core/line-labels.js';
import { classifyFailureReason, isSystemicFailure, safeHost } from '../core/line-failure.js';
import { orderLinesByMemory, lineMemoryFor, recordLineAttempt } from '../core/line-memory.js';
import { useLiveSnapshot } from '../hooks/useLiveSnapshot.js';
import { loadLineMemory, saveLineMemory, LINE_MEMORY_CLEARED_EVENT } from './line-memory-storage.js';
import {
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconExternal,
  IconKeyboard,
  IconLive,
  IconReset,
  IconSignal,
  IconStop,
  IconSwitchLine,
  IconTheaterOff,
  IconTheaterOn,
  IconWarn
} from './icons.jsx';

/**
 * 播放器懒加载：ArtPlayer + hls.js 约 700KB，只在用户真正点播放时拉取 chunk
 */
const Player = lazy(() => import('./Player.jsx'));

/** 服务不可用时的最小回退清单 */
const FALLBACK_SOURCES = [
  {
    id: 'yangshipin',
    name: '央视频',
    kind: 'deeplink',
    homeUrl: 'https://yangshipin.cn/',
    searchTemplate: 'https://yangshipin.cn/search?keyword={q}',
    replayTemplate: 'https://yangshipin.cn/search?keyword={q}',
    highlightTemplate: 'https://yangshipin.cn/search?keyword={q}',
    leagues: ['PL', 'PD', 'SA', 'BL', 'FL', 'UCL']
  },
  { id: 'zhibo8', name: '直播吧', kind: 'portal', homeUrl: 'https://www.zhibo8.com/', searchTemplate: null }
];

function useWatchSources() {
  const [sources, setSources] = useState(FALLBACK_SOURCES);
  useEffect(() => {
    let alive = true;
    let retryTimer = null;
    const load = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      fetch('/api/watch-sources')
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then(j => {
          if (!alive) return;
          const all = [...(j.official || []), ...(j.watch || [])];
          if (all.length) setSources(all);
        })
        .catch(() => {
          /* 本地服务未启动 → 保持回退清单，稍后重试 */
          if (alive) retryTimer = setTimeout(load, 15000);
        });
    };
    load();
    const onVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') load();
    };
    document?.addEventListener?.('visibilitychange', onVisible);
    window.addEventListener('focus', load);
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
      document?.removeEventListener?.('visibilitychange', onVisible);
      window.removeEventListener('focus', load);
    };
  }, []);
  return sources;
}

const SHORTCUT_HINT =
  '播放中可用：F 全屏 · P 画中画 · M 静音 · 1–9 切换线路；视频画面聚焦时还支持 空格 暂停 · ← → 快退快进。输入框内快捷键不生效。';

/**
 * ⚠️ 下面三个组件必须定义在模块作用域，不能写在 PlayerStage 的渲染函数体内。
 *
 * 本组件的 now 每秒 tick 一次（倒计时与进行中分钟数需要），若这三个组件定义在
 * 渲染体内，每次渲染都会产生**新的函数引用**。React 按元素 type 的引用比较，
 * 引用变了就判定为不同组件 → 整棵子树 unmount 再重建。于是直播线路列表、官方平台
 * 链接、通知条每秒 DOM 反复销毁重建，键盘焦点每秒丢失（无法停留在线路按钮上）。
 * 定义在模块作用域后 type 引用恒定，React 正常复用 DOM；LineButton 再套一层
 * memo，列表项在 active 状态与选中回调未变时彻底跳过重渲染。
 */
function Notice({ n }) {
  return (
    <div
      role="status"
      className={`flex items-start justify-between gap-2 rounded-md px-2.5 py-1.5 text-2xs leading-relaxed ${
        n.tone === 'danger' ? 'bg-danger/10 text-danger' : 'bg-warn/10 text-warn'
      }`}
    >
      <span className="inline-flex min-w-0 items-start gap-1.5">
        <IconWarn size={12} className="mt-0.5" />
        <span className="min-w-0">{n.text}</span>
      </span>
      {n.action && (
        <button
          type="button"
          onClick={n.action.onClick}
          className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
        >
          {n.action.label}
        </button>
      )}
    </div>
  );
}

const LineButton = memo(function LineButton({ l, compact = false, active, onSelect, suffix = null, memory = null, codecUnsupported = false }) {
  const failed = !!memory?.failedRecently;
  const lastOk = !!memory && memory.lastOkAt > 0 && !failed;
  const mbpsText = l.probeBitrateKbps ? `${(l.probeBitrateKbps / 1000).toFixed(1)}M` : '';
  /**
   * 画质标签
   *
   * probeQualityResolved=false 表示这个档位只是**按码率估的**（没解出真实分辨率），
   * 加「≈」前缀如实告知用户，不把估计值冒充分辨率。
   */
  const qualityLabel = l.probeQualityResolved === false && l.probeQualityLabel ? `≈${l.probeQualityLabel}` : l.probeQualityLabel;
  const qualityBadge = qualityLabel
    ? mbpsText
      ? `${qualityLabel} ${mbpsText}`
      : qualityLabel
    : mbpsText;
  const isHighTier = l.probeQualityTier === '4k' || l.probeQualityTier === 'bluray';

  /**
   * 探测状态徽标：区分「源站没有这条流」与「被本地代理/网络拦截」
   *
   * 两者都播不了，但原因完全不同 —— 前者要换线路，后者要改本机环境
   * （例如开着 fake-ip 代理被判定为私网地址）。
   */
  const probeBadge =
    l.probeStatus === 'blocked'
      ? { text: '被拦截', cls: 'text-warn', title: `本地代理拒绝该线路：${l.probeReason || '原因未知'}` }
      : l.probeStatus === 'dead'
        ? { text: '已失效', cls: 'text-danger', title: `源站不可用：${l.probeReason || '无响应'}` }
        : null;

  /**
   * 编码徽标：告诉用户这条线路**在这台机器上**能不能播
   *
   * 只显示「本机不支持」这一种 —— 能播的线路标 H.265 只是信息，
   * 但「本机解不了」是必须提前告知的（否则用户点了才发现黑屏）。
   */
  const codecBadge = codecUnsupported ? { text: '本机不支持', cls: 'text-warn' } : null;
  const codecTitle = codecUnsupported
    ? unsupportedCodecMessage(l.probeCodec)
    : l.probeCodec === 'hevc'
      ? 'H.265 (HEVC) 编码'
      : l.probeCodec === 'h264'
        ? 'H.264 (AVC) 编码'
        : '';

  const canInAppWatch = typeof window !== 'undefined' && Boolean(window.desktop?.openWatchWindow);

  const title = [
    l.name,
    suffix ? `(${suffix})` : '',
    qualityBadge ? `· 实测 ${qualityBadge}` : '',
    l.probeWidth && l.probeHeight ? `· ${l.probeWidth}×${l.probeHeight}` : '',
    codecTitle ? `· ${codecTitle}` : '',
    !l.isDirect
      ? canInAppWatch
        ? '· 在应用内纯净观赛窗打开（已屏蔽弹窗广告）'
        : '· 需跳转外部浏览器观看'
      : '',
    failed ? `· 本次失败：${memory.failReason || '起播失败'}` : '',
    lastOk ? '· 上次可用' : '',
    memory ? `· 本机 ${memory.successes}/${memory.attempts} 次成功` : ''
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      onClick={() => onSelect(l)}
      aria-pressed={active}
      title={title}
      className={`inline-flex items-center justify-between gap-1.5 rounded-lg px-2.5 py-1.5 text-2xs transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none ${
        compact ? 'shrink-0 whitespace-nowrap' : 'w-full'
      } ${
        active
          ? 'bg-accent/12 font-semibold text-accent ring-1 ring-accent/30'
          : 'text-text-secondary hover:bg-surface-raised hover:text-text-primary'
      }`}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
        {active && <IconSignal size={11} className="shrink-0" />}
        <span className="truncate">{l.name}</span>
        {suffix && <span className="shrink-0 text-text-faint">· {suffix}</span>}
      </span>
      {compact ? (
        <span className="flex shrink-0 items-center gap-1">
          {qualityBadge && (
            <span className={isHighTier ? 'font-medium text-accent' : 'text-text-faint'}>{qualityBadge}</span>
          )}
          {!l.isDirect && <IconExternal size={10} className="shrink-0 text-text-faint" />}
          {probeBadge ? (
            <span className={`shrink-0 ${probeBadge.cls}`} title={probeBadge.title}>
              {probeBadge.text}
            </span>
          ) : codecBadge ? (
            <span className={`shrink-0 ${codecBadge.cls}`} title={codecTitle}>
              {codecBadge.text}
            </span>
          ) : failed ? (
            <span className="h-1 w-1 shrink-0 rounded-full bg-danger" title="本次失败" />
          ) : lastOk ? (
            <span className="h-1 w-1 shrink-0 rounded-full bg-resource" title="上次可用" />
          ) : null}
        </span>
      ) : (
        <span className="flex shrink-0 items-center gap-1">
          {failed && <span className="text-danger">本次失败</span>}
          {lastOk && <span className="text-resource">上次可用</span>}
          {probeBadge && (
            <span className={probeBadge.cls} title={probeBadge.title}>
              {probeBadge.text}
            </span>
          )}
          {codecBadge && (
            <span className={codecBadge.cls} title={codecTitle}>
              {codecBadge.text}
            </span>
          )}
          {qualityBadge && (
            <span className={isHighTier ? 'font-medium text-accent' : 'text-text-muted'}>{qualityBadge}</span>
          )}
          {l.isDirect ? (
            <Meta>直链</Meta>
          ) : canInAppWatch ? (
            <Meta>独立窗</Meta>
          ) : (
            <Meta className="inline-flex items-center gap-0.5">
              <IconExternal size={10} />
              外链
            </Meta>
          )}
        </span>
      )}
    </button>
  );
});

function OfficialLinks({ sources, match, limit = 99, replay = false }) {
  // 回放只列真正有回放搜索模板的官方平台；聚合导航（直播吧）不冒充“官方回放”
  const list = replay ? sources.filter(s => s.replayTemplate) : sources;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {list.slice(0, limit).map(s => {
        const url = sourceUrlFor(s, match, { replay });
        return (
          <a
            key={s.id}
            href={url}
            target="_blank"
            rel="noreferrer noopener"
            title={
              replay && match
                ? `搜索官方回放：${teamName(match.h)} vs ${teamName(match.a)}`
                : s.note || s.homeUrl
            }
            onClick={e => {
              if (window.desktop?.openWatchWindow && url) {
                e.preventDefault();
                void window.desktop.openWatchWindow(url, s.name).then(ok => {
                  if (!ok) void openExternal(url, s.name);
                });
              } else if (window.desktop?.openExternal && url) {
                e.preventDefault();
                void openExternal(url, s.name);
              }
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-2xs text-text-secondary transition-colors hover:bg-surface-raised/60 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
          >
            <IconExternal size={11} />
            {s.name}
          </a>
        );
      })}
    </div>
  );
}

/**
 * 线路空态面板（模块作用域定义，防止 now 每秒更新时组件树反复 unmount）
 *
 * 依据赛事生命周期精准表达：
 *   · 检索中：旋转动效与连接提示；
 *   · 延期：延期警示；
 *   · 终场：终场标志，引导官方平台录像/集锦；
 *   · 远期未开赛（距开球 > 30m）：消除误导，明确告知赛前 15~30 分钟才会接入；
 *   · 临近开赛（距开球 ≤ 30m）：雷达待命中，提供「立即检测」按钮；
 *   · 进行中无源：明确告知源站状态，提供「重新检索」按钮。
 */
function LineEmptyState({ loading, state, isNearKickoff, scrapeError, serviceDown, onRefresh }) {
  if (loading) {
    return (
      <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
        <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-accent">
          <IconReset className="animate-spin" size={14} />
        </span>
        <p className="text-xs font-medium text-text-primary">正在检索直播线路…</p>
        <p className="mt-1 text-2xs text-text-muted">正在连接聚合源与广播信号</p>
      </div>
    );
  }

  if (state === 'tbd') {
    // 940 场待定比赛此前会落到 live 分支，显示「源站推流可能受限，可重试检索」——
    // 承诺一个连开球时间都还没定的场次能靠重试解决。而且它确实会拿着占位时间
    // 去请求直播源，既慢又误导。
    return (
      <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
        <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-text-muted">
          <IconCalendar size={14} />
        </span>
        <p className="text-xs font-medium text-text-primary">开球时间待定</p>
        <p className="mt-1 text-2xs leading-relaxed text-text-muted max-w-[215px]">
          这场还没确定开球时间，确定后会自动同步；可先在官方平台关注
        </p>
      </div>
    );
  }

  if (state === 'pp') {
    return (
      <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
        <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-text-muted">
          <IconWarn size={14} />
        </span>
        <p className="text-xs font-medium text-text-primary">本场比赛已延期</p>
        <p className="mt-1 text-2xs text-text-muted">暂无直播信号安排</p>
      </div>
    );
  }

  if (state === 'finished' || state === 'ended_pending') {
    return (
      <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
        <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-text-muted">
          <IconCheck size={14} />
        </span>
        <p className="text-xs font-medium text-text-primary">比赛已终场</p>
        <p className="mt-1 text-2xs leading-relaxed text-text-muted max-w-[210px]">
          直播已关闭，可在右栏查看官方集锦，或去官方平台搜索本场回放
        </p>
      </div>
    );
  }

  if (state === 'sched') {
    if (isNearKickoff) {
      return (
        <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
          <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-accent/12 text-accent">
            <IconSignal className="animate-pulse" size={14} />
          </span>
          <p className="text-xs font-medium text-text-primary">信号接入中…</p>
          <p className="mt-1 text-2xs leading-relaxed text-text-muted max-w-[200px]">
            源站正在陆续推流，系统将自动同步
          </p>
          <div className="mt-2.5">
            <Button variant="ghost" size="sm" icon={<IconReset size={11} />} onClick={onRefresh}>
              立即检测
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="my-1.5 flex items-center gap-2 rounded-md border border-line-hairline bg-surface-raised/30 px-2.5 py-2 text-2xs leading-relaxed text-text-muted">
        <IconCalendar size={12} className="shrink-0 text-text-faint" />
        <span>线路通常在赛前 15~30 分钟接入；临近开赛时自动同步</span>
      </div>
    );
  }

  // state === 'live'
  return (
    <div className="my-2 flex flex-1 min-h-[115px] flex-col items-center justify-center rounded-lg border border-dashed border-line-hairline bg-surface-raised/30 p-3 text-center">
      <span className="mb-2 flex h-7 w-7 items-center justify-center rounded-full bg-surface-raised text-text-muted">
        {serviceDown || scrapeError ? <IconWarn className="text-warn" size={14} /> : <IconSignal size={14} />}
      </span>
      <p className="text-xs font-medium text-text-primary">
        {serviceDown ? '本地服务未连接' : scrapeError ? '聚合信号暂未响应' : '暂未检索到可用线路'}
      </p>
      <p className="mt-1 text-2xs leading-relaxed text-text-muted max-w-[215px]">
        {serviceDown
          ? '比分与线路都来自本地服务，重启应用即可恢复'
          : scrapeError
            ? '第三方信号站网络异常，建议使用下方官方平台'
            : '源站推流可能受限，可重试检索或使用下方官方平台'}
      </p>
      <div className="mt-2.5">
        <Button variant="ghost" size="sm" icon={<IconReset size={11} />} onClick={onRefresh}>
          {serviceDown ? '重新连接' : '重新检索'}
        </Button>
      </div>
    </div>
  );
}

/**
 * 主舞台播放大屏
 *
 * 版式：B 站 / YouTube 式「左视窗 + 右协同栏」，宽屏模式一键扩展为满屏剧场。
 *
 * 降噪要点：
 *   · 视窗中央此前又摆了一对大队徽 + 队名，与顶部常驻条、左栏 Hero 卡三处重复
 *     同一场对阵。现在对阵命名只保留顶部常驻条一处，中央只留状态与倒计时。
 *   · 移除金色径向光晕、LIVE 的 animate-ping 与线路激活点的 ping。
 *   · 「直播链路待接入 · 本地流代理与抓取对齐属 P3，尚未实现」是开发排期注释，
 *     且与实际实现脱节（代理早已可用，见设置抽屉的服务状态）。改为按真实状态说话。
 */
const SLEEP_PRESETS = [0, 30, 60, 'end'];
const SLEEP_END_BUFFER_MS = 5 * 60 * 1000;

function sleepDeadlineFor(preset, match) {
  if (preset === 0) return null;
  if (preset === 'end') {
    const kick = ts(match?.t);
    if (!Number.isFinite(kick)) return null;
    const end = kick + MATCH_DURATION_MS + SLEEP_END_BUFFER_MS;
    return end > Date.now() ? end : null;
  }
  return Date.now() + preset * 60_000;
}

function SleepTimerLabel({ deadlineTs }) {
  const [leftSec, setLeftSec] = useState(() =>
    deadlineTs ? Math.max(0, Math.ceil((deadlineTs - Date.now()) / 1000)) : 0
  );

  useEffect(() => {
    if (!deadlineTs) {
      setLeftSec(0);
      return undefined;
    }
    const tick = () => setLeftSec(Math.max(0, Math.ceil((deadlineTs - Date.now()) / 1000)));
    let timer = null;
    const syncVisibility = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        tick();
        timer = setInterval(tick, 1000);
      }
    };
    syncVisibility();
    document?.addEventListener?.('visibilitychange', syncVisibility);
    return () => {
      if (timer) clearInterval(timer);
      document?.removeEventListener?.('visibilitychange', syncVisibility);
    };
  }, [deadlineTs]);

  if (!deadlineTs) return '睡眠定时';
  const mm = String(Math.floor(leftSec / 60)).padStart(2, '0');
  const ss = String(leftSec % 60).padStart(2, '0');
  return `⏱ ${mm}:${ss}`;
}

export default function PlayerStage({
  match,
  state,
  isOverlayOpen = false,
  spoilerFree = true,
  revealed = false,
  onReveal,
  notifyLiveEvents = true,
  underVideo = null,
  excludedIds = null,
  stopRequest = 0,
  miniMode = false,
  onToggleMiniMode,
  onStartHandoff
}) {
  // 分钟级状态时钟（liveMinute 与 30 分钟临近判定仅需半分钟粒度，后台失焦时自动停表），
  // 秒级倒计时全部下沉到 KickoffCountdown / SleepTimerLabel 叶子组件，避免每秒整棵舞台重渲染。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let t = null;
    const syncVisibility = () => {
      if (t) {
        clearInterval(t);
        t = null;
      }
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        setNow(Date.now());
        t = setInterval(() => setNow(Date.now()), 30000);
      }
    };
    syncVisibility();
    document?.addEventListener?.('visibilitychange', syncVisibility);
    return () => {
      if (t) clearInterval(t);
      document?.removeEventListener?.('visibilitychange', syncVisibility);
    };
  }, []);

  const sources = useWatchSources();
  const [theaterMode, setTheaterMode] = useState(false);
  const [theaterLinesExpanded, setTheaterLinesExpanded] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(16 / 9);
  const [videoMeta, setVideoMeta] = useState(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换场把画面比例复位；body 只调 setState
  useEffect(() => {
    setAspectRatio(16 / 9);
    setVideoMeta(null);
  }, [match?.id]);

  const [streamUrl, setStreamUrl] = useState(null);
  const [streamKind, setStreamKind] = useState(null);
  const [error, setError] = useState(null);

  // M5: 睡眠定时（关闭 / 30 分钟 / 60 分钟 / 本场完赛后 +5 分钟，PRD FR-M5-04）
  const [sleepTimerPreset, setSleepTimerPreset] = useState(0);
  const [sleepDeadlineTs, setSleepDeadlineTs] = useState(null);
  const [sleepDoneNotice, setSleepDoneNotice] = useState(null);

  const cycleSleepTimer = useCallback(() => {
    const idx = SLEEP_PRESETS.indexOf(sleepTimerPreset);
    let nextPreset = 0;
    let nextDeadline = null;
    for (let step = 1; step <= SLEEP_PRESETS.length; step++) {
      const candidate = SLEEP_PRESETS[(idx + step) % SLEEP_PRESETS.length];
      const deadline = sleepDeadlineFor(candidate, match);
      if (candidate === 0 || deadline != null) {
        nextPreset = candidate;
        nextDeadline = deadline;
        break;
      }
    }
    setSleepTimerPreset(nextPreset);
    setSleepDoneNotice(null);
    setSleepDeadlineTs(nextDeadline);
  }, [sleepTimerPreset, match]);

  /**
   * 无视频流时的侧轨折叠（P1-2）
   *
   * 赛前状态下一整列 315px 的线路栏会占掉近三分之一的横向空间，而此刻
   * 用户真正要决定的是「看不看」，不是「用哪条线」。折叠成 52px 状态轨，
   * 保留线路数量与接入状态（不隐藏「当前没有可播线路」这种真实信息）。
   * 只在 ≥1280 生效：更窄时整栏本来就纵向铺在画面下方，再折成竖轨只会更难按。
   */
  const wideStage = useMediaQuery('(min-width: 1280px)');
  const [railCollapsed, setRailCollapsed] = useState(true);
  const [compactLinesOpen, setCompactLinesOpen] = useState(false);
  const railExpandRef = useRef(null);

  /* 这三个判断只依赖 state 与 streamUrl，提前到早退之前算，
     好让「是否有侧轨」参与渲染决策时不违反 hooks 调用顺序。 */
  const live = state === 'live';
  const finished = state === 'finished' || state === 'ended_pending';
  // 有长回顾/直播面板时，把情报放进主列，填满画面下方的空间；
  // 赛前短侧栏仍保持「视频 + 侧栏」的广播台布局。
  const stackIntel = finished || (live && !streamUrl);
  const railMode = wideStage && !streamUrl && railCollapsed && !stackIntel;
  // <1280 赛前：线路横条铺在画面下方时默认折叠成一行状态条。
  // 展开态约 210px 高，会把情报面板整块推下首屏（1120×700 实测首屏只剩情报 tab 条）。
  const compactLines = !wideStage && !streamUrl && !stackIntel && !compactLinesOpen;

  // 开播即展开：播放期间线路、画质、停止都在侧栏里，52px 会藏掉操作。
  useEffect(() => {
    if (streamUrl) setRailCollapsed(false);
  }, [streamUrl]);

  // 「查看线路」这类页内定位落到折叠侧轨上时，先展开再高亮。
  useEffect(() => {
    const onLocate = event => {
      if (event.detail?.id !== 'match-lines') return;
      // 同步刷新：高亮 class 由 DOM 直接添加，晚一帧会被 React 重渲染抹掉。
      if (railMode) flushSync(() => setRailCollapsed(false));
      else if (compactLines) flushSync(() => setCompactLinesOpen(true));
    };
    window.addEventListener('nightowl:locate', onLocate);
    return () => window.removeEventListener('nightowl:locate', onLocate);
  }, [railMode, compactLines]);

  // 宽屏（≥1280）由右侧竖栏接管线路。清掉窄屏的横条展开态，
  // 否则「1120 展开 → 拉宽 → 缩回 1120」会带着展开的横条回来（intelTop 372→589），
  // 把情报面板重新推出首屏，默认收起就失去意义。
  // 切场/停播回到赛前同样重置：展开态属于上一场，不该残留到下一场。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 三者都是重置触发器；body 只做收起
  useEffect(() => {
    setCompactLinesOpen(false);
  }, [wideStage, match?.id, streamUrl]);

  // 广播行（赛前 / 有视频直播）里右栏高度跟随画面卡片：
  // 内容短于画面时拉伸补齐，长于画面时栏内滚动，避免任一侧露出大片空白。
  const videoCardRef = useRef(null);
  const [videoCardH, setVideoCardH] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换场要重新量一次画面卡片高度（同一节点会被复用）；body 只用 ResizeObserver
  useEffect(() => {
    const stacked = state === 'finished' || state === 'ended_pending' || (state === 'live' && !streamUrl);
    if (theaterMode || stacked) {
      setVideoCardH(0);
      return undefined;
    }
    const el = videoCardRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(entries => {
      const entry = entries[0];
      // contentRect 不含边框；用 borderBox 尺寸与视觉高度一致
      const h = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height);
      setVideoCardH(prev => (Math.abs(prev - h) < 1 ? prev : h));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [theaterMode, state, streamUrl, match?.id]);

  const [lines, setLines] = useState([]);
  /**
   * 编解码能力环境（一次性取，避免每次起播都创建 video 元素）
   *
   * 探测结果在整个进程生命周期内不变，所以只取一次。
   */
  const codecEnvRef = useRef(null);
  if (codecEnvRef.current === null) codecEnvRef.current = browserCodecEnv();
  /** 本机能不能播这条线路（编码维度；死链由 nextDirectLine 自己过滤） */
  const canPlayLineRef = useRef(null);
  if (canPlayLineRef.current === null) {
    canPlayLineRef.current = line => precheckLineCodec(line, codecEnvRef.current).ok;
  }
  /**
   * 本机线路经验（PRD FR-07）：按域名 + 类型记录尝试/成功，用于排序。
   * 只在组件挂载时读一次 —— 它属于"上一次运行留下的经验"，本会话内的更新走 state。
   */
  const [lineMemory, setLineMemory] = useState(() => loadLineMemory());
  const lineMemoryRef = useRef(lineMemory);
  lineMemoryRef.current = lineMemory;
  const [loadingLines, setLoadingLines] = useState(false);
  const [activeLineId, setActiveLineId] = useState(null);
  const [liveInfo, setLiveInfo] = useState(null);
  /** 本地服务不可达（fetch 本身失败），要区别于「上游没返回线路」 */
  const [serviceDown, setServiceDown] = useState(false);

  // 实时快照（比分 / 分钟 / 事件）连轮询与竞态保护一起收进 hook
  const {
    snapshot: liveSnapshot,
    loading: liveLoading,
    refreshing: liveRefreshing,
    refresh: refreshLive
  } = useLiveSnapshot({ matchId: match?.id || null, state });
  const [lineNotice, setLineNotice] = useState(null);

  /**
   * 展示顺序 = 本地成功率优先（失败当天降权），无经验的线路保持服务端原顺序且始终可见。
   * 排序只在展示层做：服务端返回的线路列表本身不改，便于排查「为什么这条在前」。
   */
  const orderedLines = useMemo(() => orderLinesByMemory(lines, lineMemory), [lines, lineMemory]);

  /**
   * 记录一次起播结果；只有真正开始播放才算成功（见 Player 的 onFirstPlay）
   *
   * system=true 表示这是**系统性故障**（断网 / 代理挂了 / 全域名被拦截），
   * 不是这条线本身坏了 —— 此时不写进线路记忆，
   * 否则一次全局故障会把所有域名一起标成「本次失败」24 小时。
   */
  const rememberLine = useCallback((line, ok, reason, system = false) => {
    if (!line) return;
    const next = recordLineAttempt(lineMemoryRef.current, line, { ok, reason, systemic: system });
    lineMemoryRef.current = next;
    setLineMemory(next);
    saveLineMemory(next);
  }, []);

  /** 真正开始播放才算这条线路成功（由 Player 的 video:playing 回调触发） */
  const handleFirstPlay = useCallback(() => {
    rememberLine(linesRef.current.find(l => l.id === activeLineIdRef.current), true);
  }, [rememberLine]);

  // 用户在设置里清除线路记忆后，本组件（常驻挂载）要立刻按默认顺序重排
  useEffect(() => {
    const onCleared = () => {
      lineMemoryRef.current = {};
      setLineMemory({});
    };
    window.addEventListener(LINE_MEMORY_CLEARED_EVENT, onCleared);
    return () => window.removeEventListener(LINE_MEMORY_CLEARED_EVENT, onCleared);
  }, []);

  // 同名线路加后缀做区分：聚合站会给不同房间起同样的名字。
  // 实测 25 条线路里「超清 · 中文解说 (线H2)」出现 3 次，而且这 3 条
  // **同域同路径**（pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8，
  // 只有 txSecret 查询串不同）—— 只靠域名区分不开，
  // 必须逐级降级到真正能区分的属性，详见 core/line-labels.js。
  const lineLabels = useMemo(() => {
    const suffixes = buildLineSuffixes(orderedLines);
    const map = new Map();
    for (const l of orderedLines) {
      map.set(l.id, { suffix: suffixes.get(l.id) || null, memory: lineMemoryFor(lineMemory, l) });
    }
    return map;
  }, [orderedLines, lineMemory]);

  /**
   * 本机解不了的编码（按线路 id 记）
   *
   * 编码支持与否在整个进程内不变，所以只算一次。
   */
  const codecUnsupportedMap = useMemo(() => {
    const map = new Map();
    for (const l of orderedLines) {
      if (!precheckLineCodec(l, codecEnvRef.current).ok) map.set(l.id, true);
    }
    return map;
  }, [orderedLines]);

  // 宽屏模式下紧凑单行精选线路（激活线路必在视野内，最多 3 条以确保严格单行不换行）
  const visibleTheaterLines = useMemo(() => {
    if (theaterLinesExpanded || orderedLines.length <= 3) return orderedLines;
    const activeIdx = orderedLines.findIndex(l => l.id === activeLineId);
    if (activeIdx < 0 || activeIdx < 3) return orderedLines.slice(0, 3);
    return [...orderedLines.slice(0, 2), orderedLines[activeIdx]];
  }, [orderedLines, theaterLinesExpanded, activeLineId]);

  const fetchSeqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const stopPlayback = useCallback(() => {
    fetchSeqRef.current += 1;
    selectSeqRef.current += 1;
    setStreamUrl(null);
    setStreamKind(null);
    setVideoMeta(null);
    setActiveLineId(null);
    setError(null);
    setSleepTimerPreset(0);
    setSleepDeadlineTs(null);
  }, []);

  /**
   * 外部受控停止：止损「现在睡」需要真正切断应用内播放，而不是只把比赛加入补看。
   * 用请求 ID 而非布尔值/计数器，避免 PlayerStage 重新挂载或切场时误触发。
   */
  const lastStopRequestRef = useRef(stopRequest);
  useEffect(() => {
    if (stopRequest === lastStopRequestRef.current) return;
    lastStopRequestRef.current = stopRequest;
    stopPlayback();
    setTheaterMode(false);
    setTheaterLinesExpanded(false);
  }, [stopRequest, stopPlayback]);

  /**
   * 选中线路切换播放
   *
   * 必须定义在下面的 useEffect 之前并进入其依赖数组：原实现定义在 effect 之后，
   * 靠「effect 回调异步执行时 const 已初始化」侥幸可用，属于隐式闭包依赖。
   */
  const selectLine = useCallback(async line => {
    const seq = ++selectSeqRef.current;
    const currentMatchId = matchRef.current?.id || null;
    setError(null);

    if (line.isDirect && line.url) {
      setActiveLineId(line.id);
      try {
        const u = new URL(line.url);
        const res = await fetch('/api/proxy/allow', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host: u.hostname })
        });
        // 慢 allow 返回时用户可能已换线或切场：后到的旧请求不能覆盖新选择
        if (seq !== selectSeqRef.current) return;
        if ((matchRef.current?.id || null) !== currentMatchId) return;

        // 服务端在白名单满 / 主机非法时回 HTTP 200 + {ok:false}。
        // 只看 fetch 是否 throw 会把这种情况当成授权成功 —— 起播后代理回 403，
        // 播放器归因为「线路失败」并白白消耗自动换线额度，用户永远看不到真实原因。
        const body = await res.json().catch(() => null);
        const failedItem = Array.isArray(body?.results) ? body.results.find(r => r && r.ok === false) : null;
        if (!res.ok || body?.ok === false) {
          setActiveLineId(null); // 没起播成功就不该高亮成「正在使用」
          const reason =
            failedItem?.reason
            || body?.reason
            || (res.ok ? '本地代理未授权该线路' : `本地代理不可用（${res.status}）`);
          setError(reason);
          // 代理/白名单问题是**本机环境**问题，不是这条线坏了 ——
          // 不记入线路记忆，否则一次全局拦截会把所有域名一起标成失败。
          if (classifyFailureReason(reason) === 'system') {
            rememberLine(line, false, reason, true);
            setLineNotice('本地代理拒绝了该线路（环境问题），本次失败不计入线路评价');
          }
          return;
        }

        /**
         * 编解码预检：本机能不能解这条线路的编码
         *
         * 实测咪咕 4K 是 HEVC（H.265，3840×2160）。
         * ⚠️ 本机实测（Electron 45.3.2 / Chromium 156）：
         *    MediaSource.isTypeSupported('video/mp4; codecs="hvc1..."') 返回 **false**，
         *    video.canPlayType 同理为空 —— 也就是说这台机器上咪咕 4K 是**播不了**的，
         *    hls.js 会抛 manifestIncompatibleCodecsError。
         *    探测阶段已经知道线路的真实 codec（probeCodec），
         *    所以起播前就能给出「换一条 H.264 线路」这种可执行的提示。
         *
         * 判定不了（环境没暴露 API）时不拦，交给播放器自己试。
         *
         * 注意：本机解不了 ≠ 线路坏了，所以**不记入线路成功率记忆**。
         */
        const codecCheck = precheckLineCodec(line, codecEnvRef.current);
        if (!codecCheck.ok) {
          setActiveLineId(null);
          setError(codecCheck.message);
          // 用户显然想看这条线，直接帮他换下一条本机能播的
          const fallback = autoSwitchDecision({
            lines: linesRef.current,
            activeId: line.id,
            attempts: autoSwitchRef.current.count,
            maxAttempts: 2,
            canPlay: canPlayLineRef.current
          });
          if (fallback.switch) {
            autoSwitchRef.current.count += 1;
            setLineNotice(`${codecCheck.message} 已自动切换到备用线路（${autoSwitchRef.current.count}/2）`);
            setTimeout(() => {
              if (matchRef.current?.id !== currentMatchId) return;
              // 用选择序号守卫「用户没有手动切走」：上面刚 setActiveLineId(null)，
              // 重渲染后 activeLineIdRef.current 已是 null，拿它和 line.id 比会恒早退。
              // 手动换线 / 停播都会经 selectLine / stopPlayback 递增序号，仍然能阻止抢切。
              if (seq !== selectSeqRef.current) return;
              selectLine(fallback.line);
            }, 600);
          }
          return;
        }

        setStreamUrl(line.url);
        setStreamKind(line.kind || null);

        /**
         * 起播前先探一次代理，把**真实失败原因**取回来
         *
         * 此前只有 hls.js 的错误类型能到界面（"HLS 致命错误：manifestLoadError"），
         * 而本地代理返回的 403 正文 —— 「域名解析到私网或回环地址，已拦截」、
         * 「目标域名不在白名单：xxx」—— 全部被丢掉。用户只看到一句天书，
         * 根本不知道是线路死了、还是本机代理/网络环境挡在前面。
         *
         * 这里先 GET 一次清单（只有 m3u8 才做，mp4 会把整个文件拉下来）：
         *   · 成功 → 说明代理链路通，交给播放器；
         *   · 失败 → 直接把代理给的 error 展示出来，不再让播放器报天书。
         * 预检本身失败（网络抖动）不阻断播放，交给播放器照常报错。
         */
        if ((line.kind || 'm3u8') === 'm3u8') {
          try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 8000);
            const probeRes = await fetch(`/api/proxy?url=${encodeURIComponent(line.url)}`, {
              signal: ac.signal
            });
            clearTimeout(timer);
            if (seq !== selectSeqRef.current) return;
            if ((matchRef.current?.id || null) !== currentMatchId) return;
            if (!probeRes.ok) {
              const errBody = await probeRes.json().catch(() => null);
              setActiveLineId(null);
              setStreamUrl(null);
              setStreamKind(null);
              setError(errBody?.error || `本地代理返回 ${probeRes.status}`);
              return;
            }
            // 读掉响应体，避免连接悬挂
            await probeRes.text().catch(() => '');
          } catch {
            /* 预检失败不阻断播放 */
          }
        }
      } catch (e) {
        if (seq !== selectSeqRef.current) return;
        if ((matchRef.current?.id || null) !== currentMatchId) return;
        setActiveLineId(null);
        setError(`起播失败：${e.message}`);
      }
    } else if (line.url) {
      if (window.desktop?.openWatchWindow) {
        const opened = await window.desktop.openWatchWindow(line.url, line.name);
        if (!opened) void openExternal(line.url, line.name);
      } else {
        void openExternal(line.url, line.name);
      }
    }
    // rememberLine 是 useCallback([]) 得到的稳定引用，加进依赖不会引发重建
  }, [rememberLine]);

  const matchRef = useRef(match);
  matchRef.current = match;

  const stateRef = useRef(state);
  stateRef.current = state;

  const activeLineIdRef = useRef(activeLineId);
  activeLineIdRef.current = activeLineId;

  const linesRef = useRef(orderedLines);
  linesRef.current = orderedLines;

  const autoSwitchRef = useRef({ matchId: null, count: 0 });
  /** 最近一次已处理的播放错误：用于合并 hls.js 与 <video> 的重复上报 */
  const lastErrorRef = useRef(null);
  /** 最近失败记录（域名 + 时间）：用于判定「不同域名集体失败 = 系统性故障」 */
  const recentFailuresRef = useRef([]);

  // 切场后的第一帧 state 里可能还留着上一场的快照：按 matchId 过滤后再对外暴露，
  // 避免用上一场比分渲染新队名，也避免通知基线把旧事件当成新比赛的历史。
  // liveSnapshot 由 useLiveSnapshot 提供（内部已按 matchId 过滤）

  /** 用户主动换线：重置自动换线计数，避免手动操作后仍被“已尝试 2 次”卡住 */
  const manualSelectLine = useCallback(
    line => {
      autoSwitchRef.current.count = 0;
      selectLine(line);
    },
    [selectLine]
  );

  /**
   * 播放器错误：优先自动切下一条直链
   *
   * 只对直链生效；最多自动尝试 2 次，之后保留错误让用户手动处理。
   * 600ms 延迟 + 当前线路校验：用户在这段时间手动换线时不再抢切。
   */
  const handlePlayerError = useCallback(
    message => {
      const msg = String(message || '播放失败');
      const currentMatch = matchRef.current;
      const expectedLineId = activeLineIdRef.current;

      // 同一次起播失败会从两条通道到达：hls.js 的 fatal error，以及 <video> 的
      // media error（artplayer 转成 art.on('error')）。两条都记一次的话，
      // 「最多自动尝试 2 次」会在一次故障里被吃掉一半，提示还会写成「已切换（2/2）」
      // 而实际只切了 1 条。这里按「同一线路 + 800ms 内」合并。
      const now = Date.now();
      const last = lastErrorRef.current;
      if (last && last.line === expectedLineId && now - last.at < 800) return;
      lastErrorRef.current = { line: expectedLineId, at: now };

      /**
       * 失败归因：是这条线坏了，还是本机环境坏了？
       *
       * · 原因文本命中系统特征（网络不可达 / 代理不可用 / 被拦截 / 编码不支持）→ 系统性；
       * · 或者短时间内**不同域名**集体失败 → 系统性（断网 / DNS / 代理挂了）。
       * 系统性故障不写进线路记忆 —— 否则一次全局故障把整份记忆污染。
       */
      const failedLine = linesRef.current.find(l => l.id === expectedLineId);
      const byReason = classifyFailureReason(msg) === 'system';
      const host = failedLine?.url ? safeHost(failedLine.url) : '';
      recentFailuresRef.current = [...recentFailuresRef.current, { host, at: now }].slice(-20);
      const byPattern = isSystemicFailure(recentFailuresRef.current, { now });
      const systemic = byReason || byPattern;

      // 记下这条线路失败过：当天它会沉到列表后面（不禁用、不隐藏）
      rememberLine(failedLine, false, msg, systemic);
      if (systemic) {
        setLineNotice('检测到本机网络或代理异常，本次失败不计入线路评价');
      }
      const decision = autoSwitchDecision({
        lines: linesRef.current,
        activeId: expectedLineId,
        attempts: autoSwitchRef.current.count,
        maxAttempts: 2,
        // 自动换线也要跳过本机解不了的编码（否则会跳回同一条 HEVC 白折腾一次）
        canPlay: canPlayLineRef.current
      });

      if (!decision.switch) {
        setError(
          decision.reason === 'exhausted' ? `${msg}（已自动尝试 2 条线路）` : msg
        );
        return;
      }

      autoSwitchRef.current.count += 1;
      setError(null);
      setLineNotice(`当前线路中断，已自动切换到备用线路（${autoSwitchRef.current.count}/2）`);

      setTimeout(() => {
        if (matchRef.current?.id !== currentMatch?.id) return;
        if (activeLineIdRef.current !== expectedLineId) return;
        selectLine(decision.line);
      }, 600);
    },
    [selectLine, rememberLine]
  );

  // 切场时重置自动换线计数与提示
  useEffect(() => {
    autoSwitchRef.current = { matchId: match?.id || null, count: 0 };
    // 不同场次可能命中同一条线路 id：上一个场的错误记录不能吞掉新场的上报
    lastErrorRef.current = null;
    setLineNotice(null);
  }, [match?.id]);

  // 自动切换提示 6 秒后消失，不长期占据线路区
  useEffect(() => {
    if (!lineNotice) return undefined;
    const timer = setTimeout(() => setLineNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [lineNotice]);

  // ArtPlayer 实例（由 Player 的 onReady 回传）：快捷键的全屏/画中画/静音操作走它
  const artRef = useRef(null);
  const handlePlayerReady = useCallback(art => {
    artRef.current = art;
  }, []);

  /**
   * 多码率清晰度档位（由 Player 从 hls.js 上报）
   *
   * 只有 MASTER 清单才会有多档；单码率流（实测的聚合站线路几乎全是单码率）
   * 不会有这个列表，此时不显示切换控件。
   */
  const [hlsLevels, setHlsLevels] = useState([]);
  const [currentLevel, setCurrentLevel] = useState(null);
  // 当前线路的 hls 实例；Player 通过 onHlsInstance 单向通知这里（不反传 ref，
  // 避免组件内已有 hlsRef 时出现两份引用互相覆盖）
  const hlsInstanceRef = useRef(null);
  const handleLevels = useCallback((levels, active) => {
    setHlsLevels(Array.isArray(levels) ? levels : []);
    if (typeof active === 'number') setCurrentLevel(active);
  }, []);
  const handleHlsInstance = useCallback(hls => {
    hlsInstanceRef.current = hls || null;
    // 传 null 表示上一条流已销毁（换线路 / 停止播放），
    // 此时清掉清晰度列表，避免控件残留上一条流的档位
    if (!hls) {
      setHlsLevels([]);
      setCurrentLevel(null);
    }
  }, []);

  // M5: 睡眠定时到期：改用精准 setTimeout 到期触发，不依赖秒级组件重渲染
  useEffect(() => {
    if (!sleepDeadlineTs) return undefined;
    const delay = Math.max(0, sleepDeadlineTs - Date.now());
    const timer = setTimeout(() => {
      setSleepDeadlineTs(null);
      setSleepTimerMin(0);
      const art = artRef.current;
      if (art && !art.destroyed) {
        try {
          art.pause();
          art.muted = true;
        } catch {}
      }
      setSleepDoneNotice('睡眠定时已到：已自动暂停播放，早点休息');
      try {
        if (window.desktop?.notify) {
          window.desktop.notify({
            title: '夜猫看台 · 睡眠定时已到',
            body: '已为你暂停播放，晚安',
            kind: 'sleep',
            silentWhenFocused: false
          });
        } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification('夜猫看台 · 睡眠定时已到', {
            body: '已为你暂停播放，晚安'
          });
        }
      } catch {}
    }, delay);
    return () => clearTimeout(timer);
  }, [sleepDeadlineTs]);

  /**
   * 播放中的作用域快捷键：F 全屏 · P 画中画 · M 静音 · 1–9 切换直链线路
   *
   * 此前 SHORTCUT_HINT 承诺过这些键但从未实现（UI 文案撒谎）。
   * 作用域：仅在 streamUrl 存在（正在播放）时绑定；浮层打开不响应；
   * 输入框/文本域/可编辑元素聚焦时让给用户输入；带修饰键的组合不拦截。
   * 空格/方向键仍由 ArtPlayer 内建热键在视频聚焦时处理，不在这里重复。
   */
  useEffect(() => {
    if (!streamUrl) return undefined;
    const onKey = e => {
      if (isOverlayOpen || e.repeat) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (
        t &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      ) {
        return;
      }
      const art = artRef.current;
      if (!art || art.destroyed) return;
      const key = e.key.toLowerCase();

      if (key === 'f') {
        e.preventDefault();
        art.fullscreen = !art.fullscreen;
      } else if (key === 'p') {
        e.preventDefault();
        art.pip = !art.pip;
      } else if (key === 'm') {
        e.preventDefault();
        art.muted = !art.muted;
      } else if (key >= '1' && key <= '9') {
        // 1–9 直达第 N 条直链；超出的编号忽略，不回绕（回绕容易切回刚断的那条）
        const direct = linesRef.current.filter(l => l.isDirect && l.url);
        const target = direct[Number(key) - 1];
        if (target) {
          e.preventDefault();
          manualSelectLine(target);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [streamUrl, isOverlayOpen, manualSelectLine]);

  const liveNotifyRef = useRef({
    matchId: null,
    initialized: false,
    keys: new Set(),
    state: null
  });

  /**
   * 拉取/刷新直播线路
   * @param {{ reset?: boolean, autoPlay?: boolean }} opts
   *   reset: 是否在请求前重置现有线路（切场时为 true；手动刷新/自动轮询为 false，避免列表和画面闪烁）
   *   autoPlay: 抓到直链后是否在比赛进行中自动起播
   */
  const fetchLines = useCallback(
    async ({ reset = false, autoPlay = true } = {}) => {
      const currentMatch = matchRef.current;
      if (!currentMatch) return;

      const seq = ++fetchSeqRef.current;

      if (reset) {
        stopPlayback();
        // stopPlayback 会自增序号，这里重取一次确保当前请求持有最新序号
        fetchSeqRef.current = seq;
        setLines([]);
        setLiveInfo(null);
        setTheaterLinesExpanded(false);
      }
      setLoadingLines(true);

      try {
        const res = await fetch('/api/live-sources', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            matchId: currentMatch.id || '',
            h: currentMatch.h || '',
            a: currentMatch.a || '',
            date: datePart(currentMatch.t) || '',
            t: currentMatch.t || ''
          })
        });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();

        // 避免慢请求（切场或同场并发刷新）覆盖更新的线路状态
        if (seq !== fetchSeqRef.current) return;
        if (matchRef.current?.id !== currentMatch.id) return;

        setLiveInfo(data);
        setServiceDown(false);
        const available = data.lines || [];
        setLines(available);

        // 进行中的比赛若抓到可用直链且尚未起播，自动选中第一条起播
        if (autoPlay && stateRef.current === 'live' && available.length > 0 && !activeLineIdRef.current) {
          // 服务端已探测过线路可用性：优先选明确可用的直链，跳过探测到的死链。
          // 全都没探测结果时退回原行为（第一条直链），不能因为探测失败就没有自动起播。
          const direct = available.filter(l => l.isDirect && l.url && l.probeOk !== false);
          const pick = direct.find(l => l.probeOk === true) || direct[0];
          if (pick) selectLine(pick);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        if (matchRef.current?.id !== currentMatch.id) return;
        // fetch 本身失败 = 本地服务没起来，不是「源站推流受限」。
        // 归因错了会让用户一直点「重新检索」，而真正该做的是重启应用。
        // 设置页对同一现象的口径是「本地服务未启动」，这里必须一致。
        setServiceDown(true);
        console.warn('[PlayerStage] 获取直播线路失败:', err.message);
      } finally {
        if (seq === fetchSeqRef.current && matchRef.current?.id === currentMatch.id) {
          setLoadingLines(false);
        }
      }
    },
    [selectLine, stopPlayback]
  );

  // 切换场次时全量重置并拉取；已完赛场次不再抓直播源，避免把回放/下一场当成直播。
  // 只依赖 match.id：比赛进行中同步为 done 时不要重跑本 effect，否则会中断正在看的画面。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 故意不依赖 match.st —— 直播中同步为 done 时重跑会中断播放（见上）
  useEffect(() => {
    if (!match?.id) return;
    // 切场必须同时清空上一场的实时快照与通知基线：
    //   · 否则新场次接口返回前，画布/实时面板会用上一场比分渲染新队名；
    //   · 通知基线若保留旧场次事件，新场次首个快照里的历史进球会被误判成“新事件”补发。
    // 实时快照由 useLiveSnapshot 按 matchId 自行清空；这里只重置通知基线
    liveNotifyRef.current = { matchId: null, initialized: false, keys: new Set(), state: null };
    if (match.st === 'done') {
      stopPlayback();
      setLines([]);
      setLiveInfo(null);
      setTheaterLinesExpanded(false);
      return;
    }
    // 待定场次：t 是整轮的占位时间，拿它去抓源既查不到也不该查
    // （940 场会走到这里）。等真实开球时间公布后，match 更新会重新触发本 effect。
    if (match.tbd) {
      stopPlayback();
      setLines([]);
      setLiveInfo(null);
      setServiceDown(false);
      return;
    }
    // 远期已定档场次（距开球超过 24 小时）不立即联网抓源：进入临界窗口后再由下方
    // 定时器触发，避免切到任意未来场次就触发聚合站抓取与代理域名授权。
    if (match.st === 'sched') {
      const kick = ts(match.t);
      if (Number.isFinite(kick) && kick - Date.now() > 24 * 60 * 60 * 1000) {
        stopPlayback();
        setLines([]);
        setLiveInfo(null);
        setServiceDown(false);
        return;
      }
    }
    fetchLines({ reset: true, autoPlay: true });
    // match.tbd 进依赖（原始布尔值，不是推导值）：开球时间公布后 tbd 由 true 变 false，
    // 只有 id 不变，不加这一项就永远不会去抓源。
  }, [match?.id, match?.tbd, fetchLines, stopPlayback]);

  // 开球瞬间（由 sched 转换为 live 时）自动探测最新推流并起播
  const prevStateRef = useRef(state);
  useEffect(() => {
    if (prevStateRef.current !== 'live' && state === 'live') {
      fetchLines({ reset: false, autoPlay: true });
    }
    prevStateRef.current = state;
  }, [state, fetchLines]);

  /**
   * 进球/红牌/终场系统通知
   *
   * 第一次快照只做基线，不补发历史事件；之后只对新增事件提醒。
   * 防剧透未揭晓时全部静默；窗口在前台时由主进程再抑制一次。
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: 按场次重置通知基线；body 读 match 的多个字段，node 身份变化不该重跑
  useEffect(() => {
    if (!liveSnapshot?.ok || !match) return;
    const ref = liveNotifyRef.current;

    if (ref.matchId !== match.id) {
      ref.matchId = match.id;
      ref.initialized = false;
      ref.keys = new Set();
      ref.state = liveSnapshot.state;
    }

    const events = liveSnapshot.events || [];
    const keys = events.map(eventKey);

    if (!ref.initialized) {
      ref.initialized = true;
      ref.keys = new Set(keys);
      ref.state = liveSnapshot.state;
      return;
    }

    const canNotify =
      notifyLiveEvents &&
      !shouldHideScore(spoilerFree, revealed) &&
      Boolean(window.desktop?.notify);

    if (canNotify) {
      for (const ev of events) {
        const key = eventKey(ev);
        if (ref.keys.has(key)) continue;
        ref.keys.add(key);
        if (!shouldNotifyEvent(ev)) continue;
        const msg = liveEventNotification(match, liveSnapshot, ev, { spoilerFree, revealed });
        window.desktop.notify({
          ...msg,
          matchId: match.id,
          kind: 'live-event',
          silentWhenFocused: true
        });
      }

      if (ref.state !== 'finished' && liveSnapshot.state === 'finished') {
        const msg = fullTimeNotification(match, liveSnapshot, { spoilerFree, revealed });
        window.desktop.notify({
          ...msg,
          matchId: match.id,
          kind: 'fulltime',
          silentWhenFocused: true
        });
      }
    } else {
      // 静默时也要把新事件记入基线，避免用户揭晓后把旧事件一次性补发
      for (const key of keys) ref.keys.add(key);
    }

    ref.state = liveSnapshot.state;
  }, [liveSnapshot, match?.id, notifyLiveEvents, spoilerFree, revealed]);

  // 临界窗口自动静默探活机制（赛前 30 分钟 ~ 比赛进行中且缺源）
  // 远期场次不立即抓源，按小时粒度重算一次，进入 24 小时窗口后才会挂上临界定时器。
  const schedHourBucket =
    state === 'sched' && match?.t ? Math.floor((ts(match.t) - now) / 3600000) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: schedHourBucket 是小时粒度的重算触发器，body 不直接读它
  useEffect(() => {
    if (!match?.t) return;
    if (lines.length > 0 || state === 'finished' || state === 'ended_pending' || state === 'pp') {
      return;
    }

    const kickTs = ts(match.t);
    const diffMs = kickTs - Date.now();
    let pollInterval = null;
    let enterTimer = null;

    const startPolling = () => {
      if (pollInterval) return;
      pollInterval = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        fetchLines({ reset: false, autoPlay: true });
      }, 45000);
    };

    if (state === 'live') {
      // 正在比赛中但暂无线路，立即启动 45 秒轮询
      startPolling();
    } else if (state === 'sched') {
      const nearThreshold = 30 * 60 * 1000;
      if (diffMs <= nearThreshold) {
        // 已经在 30 分钟临界接入窗口内
        startPolling();
      } else {
        // 距开赛较远，定时在进入 30 分钟窗口时静默拉取并启动轮询
        const delayUntilNear = diffMs - nearThreshold;
        if (delayUntilNear > 0 && delayUntilNear < 24 * 60 * 60 * 1000) {
          enterTimer = setTimeout(() => {
            fetchLines({ reset: false, autoPlay: true });
            startPolling();
          }, delayUntilNear);
        }
      }
    }

    return () => {
      if (pollInterval) clearInterval(pollInterval);
      if (enterTimer) clearTimeout(enterTimer);
    };
  }, [match?.t, state, lines.length, fetchLines, schedHourBucket]);

  const proxyUrl = streamUrl ? `/api/proxy?url=${encodeURIComponent(streamUrl)}` : null;

  /** 快速切到下一个可用直链 */
  const nextLine = () => {
    const directLines = orderedLines.filter(l => l.isDirect && l.url);
    if (!directLines.length) return;
    const currIdx = directLines.findIndex(l => l.id === activeLineId);
    manualSelectLine(directLines[(currIdx + 1) % directLines.length]);
  };

  /** Match Center 的“播放”动作：优先直链，没有直链但有内嵌线路就打开，否则重新检测 */
  const playFirstLine = () => {
    const line = orderedLines.find(l => l.isDirect && l.url) || orderedLines.find(l => l.url);
    if (line) {
      manualSelectLine(line);
      return;
    }
    fetchLines({ reset: false, autoPlay: true });
  };

  /** 协同模式滚到右栏线路，剧场模式滚到视频下方的紧凑线路条 */
  const showLines = () => {
    locateSection(document.getElementById('match-lines') ? 'match-lines' : 'match-lines-theater', {
      focus: true
    });
  };

  /** 「情报」同样只是页内定位；高亮与焦点是目标已在视口内时的唯一反馈 */
  const showIntel = () => {
    locateSection('intel-panel', { focus: true });
  };

  if (!match) {
    return (
      <div className="dark flex aspect-video max-h-[46vh] w-full items-center justify-center rounded-xl bg-stage-bg">
        <p className="text-xs text-text-muted">从左侧选择一场比赛</p>
      </div>
    );
  }

  const kickTs = ts(match.t);
  const minute = live ? liveMinute(kickTs, now) : 0;
  const postponed = state === 'pp';
  const diffMs = kickTs - now;
  const isNearKickoff = state === 'sched' && diffMs <= 30 * 60 * 1000 && diffMs >= 0;
  const directLines = orderedLines.filter(l => l.isDirect && l.url);

  /* ---------------- 状态提示：按真实状态说话，不写死排期文案 ---------------- */
  const notices = [];
  if (sleepDoneNotice) {
    notices.push({ tone: 'warn', text: sleepDoneNotice, action: { label: '知道了', onClick: () => setSleepDoneNotice(null) } });
  }
  if (error) {
    notices.push({
      tone: 'danger',
      text: error,
      action: directLines.length > 1 ? { label: '换一条线路', onClick: nextLine } : null
    });
  }
  if (lineNotice) {
    notices.push({ tone: 'warn', text: lineNotice, action: null });
  }
  if (liveInfo?.scrapeError && (live || isNearKickoff)) {
    notices.push({ tone: 'warn', text: '聚合站未响应，已回退到官方平台直达', action: null });
  }
  if (liveInfo?.matchAmbiguous) {
    notices.push({ tone: 'warn', text: '同一对阵存在多个房间，已按开球时间选择，请确认画面', action: null });
  }
  if (liveInfo?.tvChannelsDown?.length && (live || isNearKickoff)) {
    // 把保底配置的落点路径一并给出 —— 这是用户唯一能自助修复的线索
    // （签名过期只能换直链，而直链要写进那个文件；安装版的文件在 userData 里）
    const cfgPath = liveInfo.tvChannelsConfigPath;
    notices.push({
      tone: 'warn',
      text:
        `官方直达暂不可用：${liveInfo.tvChannelsDown.join('、')}（签名已过期）。` +
        `可改用下方官方平台${cfgPath ? `，或更新 ${cfgPath}` : ''}。`,
      action: null
    });
  }
  // 被本地代理拦截 ≠ 源站失效：前者要改本机环境（网络代理 / DNS），后者换线路就行
  const blockedLines = orderedLines.filter(l => l.probeStatus === 'blocked');
  if (blockedLines.length && (live || isNearKickoff)) {
    notices.push({
      tone: 'warn',
      text: `${blockedLines.length} 条线路被本地代理拦截：${blockedLines[0].probeReason || '原因未知'}。若是 DNS / 代理软件问题，请检查本机网络设置。`,
      action: null
    });
  }

  /* ---------------- 视频核心屏 ---------------- */
  const triggerHandoff = () => {
    if (!onStartHandoff || !match) return;
    onStartHandoff({
      matchId: match.id,
      title: `${teamName(match.h)} vs ${teamName(match.a)}`,
      lines: orderedLines
    });
  };

  const stageControls = (
    <>
      {streamUrl && videoMeta?.width && videoMeta?.height && (
        <span
          title="当前视频流真实分辨率"
          className="hidden sm:inline-flex rounded bg-white/[0.08] px-1.5 py-0.5 font-num text-2xs tabular-nums text-text-secondary"
        >
          {videoMeta.width}×{videoMeta.height}
        </span>
      )}
      {/**
       * 清晰度切换（仅多码率 MASTER 清单才有意义）
       *
       * ArtPlayer 自带的清晰度菜单按 URL 切换，走 hls.js 时不适用；
       * 这里直接改 hls.currentLevel。单码率流不会显示这个控件。
       *
       * 第一项「自动」对应 hls.js 的 currentLevel = -1（ABR 自适应），
       * 保留自动档是因为手动锁死一档反而可能把码率顶到带宽不够的那一档。
       */}
      {hlsLevels.length > 1 && (
        <label className="inline-flex items-center gap-1 rounded bg-white/[0.08] px-1.5 py-0.5 text-2xs text-text-secondary">
          <span className="hidden sm:inline">清晰度</span>
          <select
            value={String(currentLevel ?? -1)}
            onChange={e => {
              const idx = Number(e.target.value);
              setCurrentLevel(idx);
              const hls = hlsInstanceRef.current;
              if (hls) hls.currentLevel = idx;
            }}
            className="bg-transparent font-num tabular-nums outline-none"
            title="切换清晰度"
          >
            <option value="-1" className="bg-surface text-text-primary">
              自动
            </option>
            {hlsLevels.map(lvl => (
              <option key={lvl.index} value={String(lvl.index)} className="bg-surface text-text-primary">
                {lvl.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {streamUrl && (
        <button
          type="button"
          onClick={async () => {
            const ok = await copyText(streamUrl);
            if (ok) toast.success('已复制直链，可粘贴到 IINA / mpv 播放');
            else toast.error('复制直链失败');
          }}
          title="复制当前直播直链（可用于 IINA / mpv / PotPlayer 硬解播放）"
          className="inline-flex h-6 items-center justify-center rounded-md bg-white/[0.08] px-1.5 text-2xs text-text-secondary transition-colors hover:bg-white/[0.16] hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
        >
          复制直链
        </button>
      )}
      {sleepDeadlineTs && (
        <button
          type="button"
          onClick={cycleSleepTimer}
          title="点击切换或关闭睡眠定时"
          className="rounded-md bg-white/[0.12] px-1.5 py-0.5 font-num text-2xs tabular-nums text-accent transition-colors hover:bg-white/[0.2]"
        >
          <SleepTimerLabel deadlineTs={sleepDeadlineTs} />
        </button>
      )}
      {onToggleMiniMode && (
        <button
          type="button"
          onClick={() => onToggleMiniMode(!miniMode)}
          title={miniMode ? '还原主窗口' : '小窗悬浮看球'}
          aria-label={miniMode ? '还原主窗口' : '小窗悬浮看球'}
          className="inline-flex h-6 items-center justify-center rounded-md bg-white/[0.08] px-1.5 text-2xs text-text-secondary transition-colors hover:bg-white/[0.16] hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
        >
          {miniMode ? '还原' : '小窗'}
        </button>
      )}
      {!miniMode && (
        <button
          type="button"
          onClick={() => setTheaterMode(v => !v)}
          title={theaterMode ? '切换为协同模式' : '切换为宽屏剧场'}
          aria-label={theaterMode ? '切换为协同模式' : '切换为宽屏剧场'}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-white/[0.08] text-text-secondary transition-colors hover:bg-white/[0.14] hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
        >
          {theaterMode ? <IconTheaterOff /> : <IconTheaterOn />}
        </button>
      )}
    </>
  );

  const VideoScreen = (
    <div
      ref={videoCardRef}
      style={
        miniMode
          ? undefined
          : {
              aspectRatio: `${aspectRatio}`
            }
      }
      className={`dark relative isolate z-0 w-full overflow-hidden bg-stage-bg transition-all duration-200 ${
        miniMode
          ? 'h-full rounded-none border-0 shadow-none'
          : `rounded-xl border border-line-hairline shadow-2xl ${
              !streamUrl
                ? 'max-h-[38vh] min-h-[240px] xl:max-h-[52vh] xl:min-h-[300px]'
                : ''
            }`
      } ${isOverlayOpen ? 'pointer-events-none select-none' : ''}`}
    >
      {streamUrl ? (
        <Suspense
          fallback={
            <div className="flex h-full w-full items-center justify-center bg-black">
              <span className="text-xs text-text-muted">正在载入播放器…</span>
            </div>
          }
        >
          <Player
            src={proxyUrl}
            kind={streamKind}
            onError={handlePlayerError}
            onAspectRatio={setAspectRatio}
            onVideoMeta={setVideoMeta}
            onReady={handlePlayerReady}
            onFirstPlay={handleFirstPlay}
            onLevels={handleLevels}
            onHlsInstance={handleHlsInstance}
          />
        </Suspense>
      ) : (
        <MatchCanvas
          match={match}
          state={state}
          isNearKickoff={isNearKickoff}
          liveData={liveSnapshot}
          lines={orderedLines}
          loadingLines={loadingLines}
          spoilerFree={spoilerFree}
          revealed={revealed}
          onReveal={() => onReveal?.(match.id)}
          onPlay={playFirstLine}
          onRefreshLines={() => fetchLines({ reset: false, autoPlay: true })}
          onScrollToIntel={showIntel}
          onShowLines={showLines}
          onScrollToRecap={() => locateSection('match-recap', { focus: true })}
          onScrollToHighlights={() => locateSection('match-highlights', { focus: true })}
          topControls={!miniMode ? stageControls : null}
        />
      )}

      {/* 顶部视频渐变常驻条：仅在播放视频或迷你小窗模式下悬浮覆盖画面；
          非播放看板态的工具按钮已并入 MatchCanvas 顶栏文档流，防止遮挡开球时间。 */}
      {(streamUrl || miniMode) && (
        <div
          style={miniMode ? { WebkitAppRegion: 'drag' } : undefined}
          className="pointer-events-none absolute inset-x-0 top-0 z-overlay flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-semibold text-text-primary">
              {teamName(match.h)} vs {teamName(match.a)}
            </span>
            {!miniMode && (
              <span className="shrink-0 text-2xs text-text-muted">
                {leagueName(match.l)} 第 {match.r} 轮
              </span>
            )}
          </div>
          <div
            style={miniMode ? { WebkitAppRegion: 'no-drag' } : undefined}
            className="pointer-events-auto flex shrink-0 items-center gap-2"
          >
            {live && streamUrl && (
              <span className="inline-flex items-center gap-1.5">
                <LiveDot />
                <span className="font-num text-2xs font-medium tabular-nums text-live">
                  {liveSnapshot?.minuteLabel || `${minute}′`}
                </span>
                {liveSnapshot?.ok &&
                  liveSnapshot.state !== 'postponed' &&
                  !shouldHideScore(spoilerFree, revealed) && (
                    <span className="font-num text-2xs font-semibold tabular-nums text-text-primary">
                      {liveSnapshot.score?.h ?? '—'}-{liveSnapshot.score?.a ?? '—'}
                    </span>
                  )}
              </span>
            )}
            {stageControls}
          </div>
        </div>
      )}
    </div>
  );

  /* ---------------- 线路按钮（两种模式共用，组件定义见模块作用域） ---------------- */

  /* ---------------- 右侧协同栏 ---------------- */
  // 广播行：栏高钉在画面卡片高度（短则拉伸、长则栏内滚动）；
  // 堆叠分支：栏随主列等高拉伸，不做上限。
  // 赛前无流且已折叠时收成 52px 状态轨（仅 ≥1280），播放/终场一律回到整栏。
  const expandRail = () => {
    setRailCollapsed(false);
    // 不用 rAF：Windows 隐藏窗口会节流 rAF（见 App.jsx restoreFocus 同类修复）
    setTimeout(() => {
      document.getElementById('match-lines')?.focus?.({ preventScroll: true });
    }, 0);
  };
  const collapseRail = () => {
    setRailCollapsed(true);
    setTimeout(() => railExpandRef.current?.focus?.({ preventScroll: true }), 0);
  };

  const lineStatusText = live
    ? orderedLines.length > 0
      ? `直播线路 ${orderedLines.length} 条`
      : '直播线路：当前无可用'
    : postponed
      ? '直播线路：比赛已延期'
      : isNearKickoff
        ? '直播线路：信号接入中'
        : orderedLines.length > 0
          ? `直播线路 ${orderedLines.length} 条`
          : '直播线路：待开播';

  const ControlSidebar = (
    <div
      className={`broadcast-sheen flex w-full shrink-0 flex-col rounded-2xl border border-line-hairline bg-surface-panel/75 shadow-card backdrop-blur-xl transition-all min-h-0 ${
        railMode
          ? 'items-center gap-1.5 p-1.5 xl:w-[52px] xl:p-1.5'
          : compactLines
            ? 'px-3 py-2'
            : 'p-3 xl:w-[315px] xl:p-4'
      } ${
        stackIntel || railMode || compactLines
          ? ''
          : 'xl:max-h-[var(--rail-h)] xl:overflow-y-auto xl:overscroll-contain scrollbar-thin'
      }`}
      style={stackIntel || railMode || compactLines ? undefined : { '--rail-h': videoCardH ? `${videoCardH}px` : 'none' }}
    >
      {live && (
        <LiveMatchPanel
          match={match}
          data={liveSnapshot}
          loading={liveLoading}
          refreshing={liveRefreshing}
          onRefresh={refreshLive}
          spoilerFree={spoilerFree}
          revealed={revealed}
          onReveal={() => onReveal?.(match.id)}
        />
      )}

      {!finished && (
        <>
          <div
            id="match-lines"
            tabIndex={-1}
            aria-label="直播线路"
            className={
              railMode
                ? 'flex w-full shrink-0 scroll-mt-4 flex-col items-center gap-1.5 focus:outline-none'
                : 'flex scroll-mt-4 items-center justify-between gap-2 shrink-0 focus:outline-none'
            }
          >
            {railMode ? (
              <>
                <span
                  title={lineStatusText}
                  aria-label={lineStatusText}
                  className="inline-flex flex-col items-center gap-0.5"
                >
                  <IconLive className={live ? 'text-live' : 'text-text-faint'} />
                  <span className="font-num text-2xs leading-none tabular-nums text-text-muted">
                    {orderedLines.length > 0 ? orderedLines.length : '—'}
                  </span>
                </span>
                <IconButton
                  label={loadingLines ? '正在检测线路…' : '刷新线路'}
                  onClick={() => fetchLines({ reset: false, autoPlay: true })}
                  disabled={loadingLines}
                >
                  <IconReset className={loadingLines ? 'animate-spin text-accent' : ''} size={12} />
                </IconButton>
                {sources[0] ? (
                  <a
                    href={sourceUrlFor(sources[0], match, { replay: false })}
                    target="_blank"
                    rel="noreferrer noopener"
                    title={`官方平台：${sources[0].name}`}
                    aria-label={`官方平台：${sources[0].name}`}
                    onClick={e => {
                      const url = sourceUrlFor(sources[0], match, { replay: false });
                      if (window.desktop?.openExternal && url) {
                        e.preventDefault();
                        void openExternal(url, sources[0].name);
                      }
                    }}
                    className="no-drag inline-flex h-6 w-6 items-center justify-center rounded-md border border-line-hairline bg-surface-raised/60 text-text-secondary transition-colors hover:border-line-control hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
                  >
                    <IconExternal size={12} />
                  </a>
                ) : null}
                <IconButton
                  ref={railExpandRef}
                  label="展开线路与官方平台"
                  aria-expanded={false}
                  onClick={expandRail}
                >
                  <IconChevronLeft size={13} />
                </IconButton>
                {/* 折叠态的身份标签：此前只有 4 个无文字图标，用户无法判断这条竖条属于谁 */}
                <span
                  aria-hidden="true"
                  className="mt-0.5 select-none text-2xs tracking-widest text-text-faint"
                  style={{ writingMode: 'vertical-rl' }}
                >
                  线路
                </span>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-2">
                  <IconLive className={live ? 'text-live' : 'text-text-faint'} />
                  <span className="text-xs font-medium text-text-primary">直播线路</span>
                  <Meta num>
                    {orderedLines.length > 0
                      ? `${orderedLines.length} 条`
                      : live
                        ? '无可用'
                        : postponed
                          ? '已延期'
                          : isNearKickoff
                            ? '接入中'
                            : '待开播'}
                  </Meta>
                </span>
                <div className="flex items-center gap-1">
                  {!compactLines && directLines.length > 1 && (
                    <Button variant="ghost" icon={<IconSwitchLine />} onClick={nextLine}>
                      换线
                    </Button>
                  )}
                  <IconButton
                    label={loadingLines ? '正在检测线路…' : '刷新线路'}
                    onClick={() => fetchLines({ reset: false, autoPlay: true })}
                    disabled={loadingLines}
                  >
                    <IconReset className={loadingLines ? 'animate-spin text-accent' : ''} size={12} />
                  </IconButton>
                  {wideStage && !streamUrl && !stackIntel && (
                    <IconButton
                      label="收起线路侧栏"
                      aria-expanded={true}
                      onClick={collapseRail}
                    >
                      <IconChevronRight size={13} />
                    </IconButton>
                  )}
                  {compactLines && (
                    <IconButton
                      label="展开线路与官方平台"
                      aria-expanded={false}
                      onClick={() => setCompactLinesOpen(true)}
                    >
                      <IconChevronDown size={13} />
                    </IconButton>
                  )}
                  {!wideStage && !streamUrl && !stackIntel && !compactLines && (
                    <IconButton
                      label="收起线路面板"
                      aria-expanded={true}
                      onClick={() => setCompactLinesOpen(false)}
                    >
                      <IconChevronUp size={13} />
                    </IconButton>
                  )}
                </div>
              </>
            )}
          </div>

          {/* 折叠时不渲染线路列表：52px 里塞不下按钮，留一个藏起来的空壳只会误导读屏 */}
          {!railMode &&
            !compactLines &&
            (orderedLines.length > 0 ? (
              // 1120 宽度下用两列压缩高度；xl 协同模式再回到单列。
              // 只有一条线路时不要切成两列 —— 否则单按钮只占半行，右半边整块留白。
              <div
                className={`scrollbar-thin mt-2.5 grid min-h-[48px] max-h-[220px] content-start gap-1.5 overflow-y-auto pr-1 ${
                  orderedLines.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
                } xl:min-h-[56px] xl:grid-cols-1`}
              >
                {orderedLines.map(l => {
                  const meta = lineLabels.get(l.id);
                  return (
                    <LineButton
                      key={l.id}
                      l={l}
                      active={activeLineId === l.id}
                      onSelect={manualSelectLine}
                      suffix={meta?.suffix}
                      memory={meta?.memory}
                      codecUnsupported={codecUnsupportedMap.has(l.id)}
                    />
                  );
                })}
              </div>
            ) : (
              <LineEmptyState
                loading={loadingLines}
                state={state}
                isNearKickoff={isNearKickoff}
                scrapeError={liveInfo?.scrapeError}
                serviceDown={serviceDown}
                onRefresh={() => fetchLines({ reset: false, autoPlay: true })}
              />
            ))}
        </>
      )}

      {notices.length > 0 && (
        <div className="mt-2.5 shrink-0 space-y-1.5">
          {notices.map((n, i) => (
            <Notice key={i} n={n} />
          ))}
        </div>
      )}

      {!compactLines && (
        <>
          <div id="match-recap" tabIndex={-1} aria-label="赛后回顾" className="shrink-0 scroll-mt-4 focus:outline-none">
            <RecapTimeline match={match} spoilerFree={spoilerFree} revealed={revealed} />
          </div>

          <div id="match-highlights" tabIndex={-1} aria-label="官方集锦" className="shrink-0 scroll-mt-4 focus:outline-none">
            <HighlightsPanel
              match={match}
              sources={sources}
              spoilerFree={spoilerFree}
              revealed={revealed}
              onReveal={() => onReveal?.(match.id)}
            />
          </div>
        </>
      )}

      {!railMode && !compactLines && (
        <div className="mt-2.5 shrink-0 border-t border-line-hairline pt-3">
          <SectionLabel>{finished ? '官方全场回放' : '官方平台'}</SectionLabel>
          <div className="mt-1.5">
            <OfficialLinks sources={sources} match={match} replay={finished} />
          </div>
        </div>
      )}

      {!streamUrl && !railMode && !compactLines && (
        <div className="mt-auto flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line-hairline pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {onStartHandoff && !finished && (
              <button
                type="button"
                onClick={triggerHandoff}
                className="shrink-0 whitespace-nowrap rounded-md border border-accent/35 bg-accent/10 px-2 py-0.5 text-2xs font-medium text-accent transition-colors hover:bg-accent/20 cursor-pointer"
              >
                手机接力看
              </button>
            )}
            <Meta className="whitespace-nowrap">官方平台直达</Meta>
          </div>
          <Hint
            content="官方平台直达链接跳转官方站点或站内搜索；本机代理仅转发公开直播线路，不托管、不录制任何音视频内容。"
            align="end"
          />
        </div>
      )}

      {streamUrl && (
        <div className="mt-auto flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-line-hairline pt-3">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Hint content={SHORTCUT_HINT} align="start">
              <IconKeyboard size={12} />
            </Hint>
            <button
              type="button"
              onClick={cycleSleepTimer}
              title="点击切换睡眠定时（关闭/30分钟/60分钟/本场完赛后+5分钟）"
              className={`shrink-0 whitespace-nowrap rounded-md border px-1.5 py-0.5 font-num text-2xs tabular-nums transition-colors cursor-pointer ${
                sleepDeadlineTs
                  ? 'border-accent/40 bg-accent/10 text-accent'
                  : 'border-line-hairline text-text-secondary hover:border-accent/30 hover:text-text-primary'
              }`}
            >
              <SleepTimerLabel deadlineTs={sleepDeadlineTs} />
            </button>
            {onStartHandoff && (
              <button
                type="button"
                onClick={triggerHandoff}
                title="生成局域网二维码，无缝交棒给手机继续播"
                className="shrink-0 whitespace-nowrap rounded-md border border-line-hairline px-1.5 py-0.5 text-2xs text-text-secondary transition-colors hover:border-accent/40 hover:text-accent cursor-pointer"
              >
                手机接力
              </button>
            )}
          </span>
          <Button variant="danger" icon={<IconStop />} onClick={stopPlayback}>
            停止
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <div className={miniMode ? 'h-full w-full' : 'flex w-full flex-col gap-2.5'}>
      <div
        className={
          miniMode
            ? 'h-full w-full'
            : theaterMode
              ? 'flex w-full flex-col gap-2.5'
              : 'flex w-full flex-col gap-3 xl:flex-row'
        }
      >
        <div
          className={
            miniMode
              ? 'h-full w-full'
              : theaterMode
                ? 'w-full'
                : stackIntel
                  ? 'flex min-w-0 flex-1 flex-col gap-3'
                  : 'flex min-w-0 flex-1 flex-col'
          }
        >
          <div className={miniMode ? 'flex h-full w-full' : 'player-adaptive-video flex min-w-0'}>
            {VideoScreen}
          </div>
          {!miniMode && !theaterMode && stackIntel ? underVideo : null}
        </div>
        {!miniMode && !theaterMode ? ControlSidebar : null}
      </div>

      {!miniMode && theaterMode && (
        <>

          {!theaterLinesExpanded ? (
            <div
              id="match-lines-theater"
              tabIndex={-1}
              aria-label="直播线路"
              className="flex w-full scroll-mt-4 items-center justify-between gap-2.5 rounded-xl border border-line-hairline bg-surface-card px-3 py-2 shadow-card focus:outline-none"
            >
              <div className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5">
                <span className="mr-1 inline-flex shrink-0 items-center gap-1.5">
                  <IconLive className={live ? 'text-live' : 'text-text-faint'} />
                  <span className="text-xs font-medium text-text-primary">线路</span>
                </span>
                {orderedLines.length > 0 ? (
                  <>
                    {visibleTheaterLines.map(l => (
                      <LineButton
                        key={l.id}
                        l={l}
                        compact
                        active={activeLineId === l.id}
                        onSelect={manualSelectLine}
                        codecUnsupported={codecUnsupportedMap.has(l.id)}
                      />
                    ))}
                    {lines.length > 3 && (
                      <Button variant="ghost" icon={<IconChevronDown />} onClick={() => setTheaterLinesExpanded(true)}>
                        全部 {orderedLines.length}
                      </Button>
                    )}
                    {directLines.length > 1 && (
                      <Button variant="ghost" icon={<IconSwitchLine />} onClick={nextLine}>
                        换线
                      </Button>
                    )}
                  </>
                ) : (
                  <div className="flex items-center gap-2 text-2xs text-text-muted">
                    <span className="text-text-muted">
                      {loadingLines
                        ? '正在检索线路…'
                        : finished
                        ? '比赛已终场'
                        : postponed
                        ? '比赛已延期'
                        : live
                        ? '暂无可播线路'
                        : isNearKickoff
                        ? '信号接入中（正等待推流）'
                        : '未开赛（线路通常在赛前 15~30 分钟接入）'}
                    </span>
                    <button
                      type="button"
                      onClick={() => fetchLines({ reset: false, autoPlay: true })}
                      disabled={loadingLines}
                      title="检测线路"
                      aria-label="检测线路"
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-text-secondary hover:bg-surface-raised hover:text-text-primary transition-colors disabled:opacity-40"
                    >
                      <IconReset size={11} className={loadingLines ? 'animate-spin text-accent' : ''} />
                      <span>{loadingLines ? '检测中' : '检测'}</span>
                    </button>
                  </div>
                )}
              </div>
              <div className="shrink-0">
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={cycleSleepTimer}
                    className={`shrink-0 whitespace-nowrap rounded-md border px-2 py-1 font-num text-2xs tabular-nums transition-colors cursor-pointer ${
                      sleepDeadlineTs
                        ? 'border-accent/40 bg-accent/10 text-accent'
                        : 'border-line-hairline text-text-secondary hover:border-accent/30 hover:text-text-primary'
                    }`}
                  >
                    <SleepTimerLabel deadlineTs={sleepDeadlineTs} />
                  </button>
                  {onStartHandoff && (
                    <Button variant="ghost" onClick={triggerHandoff}>
                      手机接力
                    </Button>
                  )}
                  {streamUrl && (
                    <Button variant="danger" icon={<IconStop />} onClick={stopPlayback}>
                      停止
                    </Button>
                  )}
                  <OfficialLinks sources={sources} match={match} limit={streamUrl ? 3 : 5} replay={finished} />
                </div>
              </div>
            </div>
          ) : (
            <div
              id="match-lines-theater"
              tabIndex={-1}
              aria-label="全部线路"
              className="w-full scroll-mt-4 rounded-xl border border-line-hairline bg-surface-card p-3 shadow-card focus:outline-none"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex shrink-0 items-center gap-2">
                  <span className="whitespace-nowrap text-xs font-medium text-text-primary">全部线路</span>
                  <Meta num>{orderedLines.length} 条</Meta>
                  {directLines.length > 1 && (
                    <Button variant="ghost" icon={<IconSwitchLine />} onClick={nextLine}>
                      换线
                    </Button>
                  )}
                </span>
                <span className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={cycleSleepTimer}
                    className={`shrink-0 whitespace-nowrap rounded-md border px-2 py-1 font-num text-2xs tabular-nums transition-colors cursor-pointer ${
                      sleepDeadlineTs
                        ? 'border-accent/40 bg-accent/10 text-accent'
                        : 'border-line-hairline text-text-secondary hover:border-accent/30 hover:text-text-primary'
                    }`}
                  >
                    <SleepTimerLabel deadlineTs={sleepDeadlineTs} />
                  </button>
                  {onStartHandoff && (
                    <Button variant="ghost" onClick={triggerHandoff}>
                      手机接力
                    </Button>
                  )}
                  <OfficialLinks sources={sources} match={match} replay={finished} />
                  {streamUrl && (
                    <Button variant="danger" icon={<IconStop />} onClick={stopPlayback}>
                      停止
                    </Button>
                  )}
                  <Button variant="ghost" icon={<IconChevronUp />} onClick={() => setTheaterLinesExpanded(false)}>
                    收起
                  </Button>
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {orderedLines.map(l => {
                  const meta = lineLabels.get(l.id);
                  return (
                    <LineButton
                      key={l.id}
                      l={l}
                      active={activeLineId === l.id}
                      onSelect={manualSelectLine}
                      suffix={meta?.suffix}
                      memory={meta?.memory}
                      codecUnsupported={codecUnsupportedMap.has(l.id)}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* 剧场模式此前不渲染 ControlSidebar，换线/错误提示与停止按钮整体消失，
              播放出错时是无声失败 —— notices 必须在剧场分支独立呈现 */}
          {notices.length > 0 && (
            <div className="shrink-0 space-y-1.5">
              {notices.map((n, i) => (
                <Notice key={i} n={n} />
              ))}
            </div>
          )}

          {underVideo}

          {finished && (
            <div className="w-full rounded-xl border border-line-hairline bg-surface-card px-3 pb-3 shadow-card">
              <div id="match-recap" className="scroll-mt-4">
                <RecapTimeline match={match} spoilerFree={spoilerFree} revealed={revealed} />
              </div>
              <div id="match-highlights" className="scroll-mt-4">
                <HighlightsPanel
                  match={match}
                  sources={sources}
                  spoilerFree={spoilerFree}
                  revealed={revealed}
                  onReveal={() => onReveal?.(match.id)}
                />
              </div>
            </div>
          )}
        </>
      )}

      {/* 非剧场且非堆叠：情报在主行下方（堆叠时它在视频正下方，见上面的左列） */}
      {!miniMode && !theaterMode && !stackIntel ? underVideo : null}
    </div>
  );
}
