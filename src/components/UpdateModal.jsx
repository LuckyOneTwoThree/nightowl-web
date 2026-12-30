import { useState, useEffect, useCallback, useRef } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { compareSemver } from '../core/semver.js';
import { BrandLogo, Button } from './atoms.jsx';
import { IconClose, IconWarn } from './icons.jsx';
import { openExternal } from '../lib/openExternal.js';

const REPO_OWNER = 'LuckyOneTwoThree';
const REPO_NAME = 'nightowl-web';
const RELEASES_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const GITHUB_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

export default function UpdateModal({
  open,
  onClose,
  currentVersion = __APP_VERSION__,
  updateState,
  onCheck,
  onDownload,
  onInstall,
  returnFocusEl = null
}) {
  const isDesktop = !!window.desktop?.isDesktop;
  // ad-hoc 签名的 designated requirement 是 cdhash，Squirrel 校验必然拒绝新包，
  // 所以 macOS 不提供应用内下载/安装，只能走 DMG 覆盖安装。
  const isMac = isDesktop && window.desktop?.platform === 'darwin';
  const closeBtnRef = useRef(null);

  // 弹窗打开时背景已 inert，焦点必须进入对话框；关闭时还回原处（hook 内统一处理）。
  useDialogFocus(open, closeBtnRef, returnFocusEl);

  // Web 回退状态（纯浏览器环境通过 GitHub API 探测）
  const [webCheck, setWebCheck] = useState({
    loading: false,
    checked: false,
    available: false,
    latestTag: null,
    publishedAt: null,
    body: '',
    downloadUrl: null,
    error: null
  });

  const checkWebUpdate = useCallback(async () => {
    setWebCheck(prev => ({ ...prev, loading: true, error: null }));
    try {
      const res = await fetch(GITHUB_API_URL);
      if (!res.ok) throw new Error(`GitHub API 响应异常 (${res.status})`);
      const data = await res.json();
      const latestTag = (data.tag_name || '').replace(/^v/, '');
      // 语义化比较，不能用 latestTag !== currentVersion：
      // 开发版/本地构建的版本号可能**领先**线上（如 0.2.0 对 0.1.9），
      // 字符串不等会把这种情况误报成「发现新版本」。
      const hasNew = latestTag && compareSemver(latestTag, currentVersion) > 0;
      const asset = data.assets?.find(a => a.name.endsWith('.exe')) || data.assets?.[0];

      setWebCheck({
        loading: false,
        checked: true,
        available: hasNew,
        // 存去掉 v 前缀的版本号：渲染处会统一补 v，与桌面端 info.version 口径一致
        latestTag: latestTag || null,
        publishedAt: data.published_at ? data.published_at.slice(0, 10) : null,
        body: data.body || '无更新说明',
        downloadUrl: asset?.browser_download_url || data.html_url || RELEASES_PAGE_URL,
        error: null
      });
    } catch (err) {
      setWebCheck(prev => ({
        ...prev,
        loading: false,
        checked: true,
        error: err.message || '获取 GitHub 最新版本失败'
      }));
    }
  }, [currentVersion]);

  // 每次打开弹窗且非桌面端都重新探测：
  // 只探测一次会让「发现新版本」在首次关闭后永远停留在旧结果，后续发布再也看不到。
  useEffect(() => {
    if (open && !isDesktop) checkWebUpdate();
  }, [open, isDesktop, checkWebUpdate]);

  // Escape 关闭已上收到 App 的浮层栈统一派发（一次 Esc 只关最上层）；这里不再各自监听。

  if (!open) return null;

  // 状态归一化
  const status = isDesktop ? (updateState?.status || 'idle') : (
    webCheck.loading ? 'checking' :
    webCheck.error ? 'error' :
    webCheck.available ? 'available' :
    webCheck.checked ? 'not-available' : 'idle'
  );

  const targetVersion = isDesktop
    ? (updateState?.info?.version || '最新版')
    : (webCheck.latestTag || '最新版');

  const releaseNotes = isDesktop
    ? (updateState?.info?.releaseNotes || '性能优化与体验增强')
    : webCheck.body;

  const handleOpenReleasePage = () => {
    const targetUrl = (!isDesktop && webCheck.downloadUrl) ? webCheck.downloadUrl : RELEASES_PAGE_URL;
    void openExternal(targetUrl, 'Release 页面');
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="版本更新"
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/75 px-4 backdrop-blur-md transition-opacity duration-200"
    >
      <div className="relative flex w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-line-control bg-surface-card/95 shadow-[0_20px_50px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.12)]">
        {/* 顶部环境流光装饰条 */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-1 rounded-t-2xl bg-gradient-to-r from-accent/40 via-accent to-accent/40" />

        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-line-hairline px-5 py-4">
          <div className="flex items-center gap-2.5">
            <BrandLogo size={30} rounded="lg" withGlow />
            <div>
              <h2 className="text-sm font-semibold text-text-primary">夜猫看台 · 版本升级</h2>
              <p className="text-2xs text-text-muted">
                当前安装版本 <span className="font-num text-text-secondary">v{currentVersion}</span>
              </p>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-raised hover:text-text-primary cursor-pointer"
          >
            <IconClose size={15} />
          </button>
        </div>

        {/* 内容展示区 */}
        <div className="flex flex-col gap-4 p-5 text-xs text-text-secondary">
          {/* 状态 1：正在检查 */}
          {status === 'checking' && (
            <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-accent border-t-transparent" />
              <p className="text-xs text-text-muted">正在连接 GitHub Releases 查询最新构建...</p>
            </div>
          )}

          {/* 状态 2：已是最新版本 */}
          {status === 'not-available' && (
            <div className="flex flex-col items-center justify-center gap-2 py-6 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-resource/15 text-resource">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <p className="font-medium text-text-primary">当前已是最新版本</p>
              <p className="text-2xs text-text-muted">
                {updateState?.message || '您的夜猫看台桌面端保持在最新状态，无需更新。'}
              </p>
            </div>
          )}

          {/* 状态 3：发现新版本（等待下载） */}
          {status === 'available' && (
            <div className="flex flex-col gap-3.5">
              <div className="flex items-center justify-between rounded-lg border border-accent/25 bg-accent/10 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="inline-block h-2 w-2 rounded-full bg-accent animate-pulse" />
                  <span className="font-semibold text-accent">发现新版本</span>
                </div>
                <span className="font-num font-semibold text-text-primary">v{targetVersion}</span>
              </div>

              {/* 更新日志区域 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-2xs font-medium text-text-muted">更新内容与修复：</span>
                <div className="scrollbar-thin max-h-36 overflow-y-auto rounded-lg border border-line-hairline bg-surface-panel p-3 text-2xs leading-relaxed text-text-secondary whitespace-pre-line font-body">
                  {releaseNotes}
                </div>
              </div>

              {isMac && (
                <p className="text-2xs leading-relaxed text-text-faint">
                  macOS 版请下载 DMG 覆盖安装，数据与偏好会保留；ad-hoc 签名下应用内自动更新不可用。
                </p>
              )}
            </div>
          )}

          {/* 状态 4：下载中 */}
          {status === 'downloading' && (
            <div className="flex flex-col gap-3 py-2">
              <div className="flex items-center justify-between text-2xs">
                <span className="font-medium text-accent">正在下载新版本...</span>
                <span className="font-num font-semibold text-text-primary">{updateState?.progress?.percent || 0}%</span>
              </div>

              {/* 进度条 */}
              <div className="relative h-2 w-full overflow-hidden rounded-full bg-surface-raised">
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-accent shadow-pop transition-all duration-300"
                  style={{ width: `${updateState?.progress?.percent || 0}%` }}
                />
              </div>

              {/* 速度与大小 */}
              <div className="flex items-center justify-between text-2xs text-text-faint font-num">
                <span>速度：{formatBytes(updateState?.progress?.bytesPerSecond)}/s</span>
                <span>
                  {formatBytes(updateState?.progress?.transferred)} / {formatBytes(updateState?.progress?.total)}
                </span>
              </div>
            </div>
          )}

          {/* 状态 5：下载完成待重启 */}
          {status === 'downloaded' && (
            <div className="flex flex-col items-center justify-center gap-2.5 py-4 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-accent/20 text-accent">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <p className="font-medium text-text-primary">新版本下载就绪！</p>
              <p className="text-2xs text-text-muted">
                点击下方按钮将退出并自动安装更新，所有观赛数据与偏好将完整保留。
              </p>
            </div>
          )}

          {/* 状态 6：错误异常 */}
          {status === 'error' && (
            <div className="flex flex-col gap-2 rounded-lg border border-danger/30 bg-danger/10 p-3 text-2xs leading-relaxed text-danger">
              <div className="flex items-center gap-1.5 font-medium">
                <IconWarn size={14} />
                <span>更新检测或下载未成功</span>
              </div>
              <p className="text-text-secondary/90">
                {updateState?.message || webCheck?.error || '网络连接超时或 GitHub 暂无法访问。'}
              </p>
            </div>
          )}
        </div>

        {/* 底部按钮操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-2xl border-t border-line-hairline bg-surface-panel px-5 py-3.5">
          <button
            type="button"
            onClick={handleOpenReleasePage}
            className="shrink-0 whitespace-nowrap text-2xs text-text-muted underline underline-offset-4 hover:text-accent transition-colors cursor-pointer"
          >
            GitHub Release 页面
          </button>

          <div className="flex shrink-0 items-center gap-2">
            {status === 'available' && isDesktop && !isMac && (
              <Button variant="primary" onClick={onDownload}>
                立即下载更新
              </Button>
            )}

            {status === 'available' && (isMac || !isDesktop) && (
              <Button variant="primary" onClick={handleOpenReleasePage}>
                {isMac ? '下载 DMG 安装包' : '下载最新安装包'}
              </Button>
            )}

            {status === 'downloaded' && isDesktop && (
              <Button variant="primary" onClick={onInstall}>
                立即重启安装
              </Button>
            )}

            {(status === 'not-available' || status === 'error') && (
              <Button variant="default" onClick={isDesktop ? onCheck : checkWebUpdate}>
                重新检查
              </Button>
            )}

            <Button variant="ghost" onClick={onClose}>
              {status === 'downloaded' ? '稍后' : '关闭'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
