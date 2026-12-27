/**
 * 保底频道配置（tv-channels.local.json）的落点解析
 *
 * 为什么单独抽一层（v0.3.0 发版前发现的真问题）：
 *   server/tv-channels.local.json 存的是带签名的直链（含会话标识一类个人数据），
 *   既不入 git，又被 electron-builder 的 `!server/*.local.json` 排除在安装包外；
 *   而服务端 ROOT 指向 app bundle（.../Resources/app）——
 *   于是**安装版永远读不到配置**：「官方直达」恒为空，
 *   并且 DMG 覆盖安装是整包替换，仓库里那份配置也会随升级一起没了。
 *
 * 落点规则（server 与 tools 共用同一份实现，避免两边各写一套又漂移）：
 *   ① 显式指定（工具 --config）                → 用它
 *   ② 桌面应用注入 NIGHTOWL_USER_DATA          → <userData>/tv-channels.local.json
 *   ③ 平台默认 userData 目录已存在（应用跑过）→ <默认 userData>/tv-channels.local.json
 *   ④ 兜底                                     → <仓库>/server/tv-channels.local.json
 *
 * 规则③的意义：工具是纯 Node 跑的，拿不到注入的 NIGHTOWL_USER_DATA，
 *   但「这台机器装过桌面版」这件事可以从默认 userData 目录是否存在判断出来 ——
 *   有了它，「npm run tv:channels」改的就是正在安装的那份，而不是仓库里那份。
 *
 * ⚠️ m3uFiles 的解析基准（root）：
 *   - 仓库落点 → 仓库根（保持既有配置里的 "server/xxx.m3u" 相对写法可用）
 *   - userData 落点 → userData 目录（M3U 必须与配置同处一地，
 *     resolveM3uPath 会拒绝越出 root 的路径，这是有意的目录逃逸防护）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/** 配置文件名（server 与 tools 共用，避免两处各写一个字符串） */
export const TV_CHANNELS_FILENAME = 'tv-channels.local.json';

/**
 * Electron 应用名
 *
 * 必须与 package.json 的 build.productName 一致 —— app.getPath('userData')
 * 在 macOS 上取的是 ~/Library/Application Support/<app.getName()>,
 * 而 app.getName() 来自打包后的 package.json（electron-builder 写入 productName）。
 */
export const APP_DIR_NAME = 'NightOwl Terrace';

/**
 * 平台默认的 userData 目录
 *
 * macOS   : ~/Library/Application Support/<App>
 * Windows : %APPDATA%\<App>
 * 其它     : 无从推断，返回 null（走仓库落点）
 *
 * @param {{ homeDir?: string, appData?: string, platform?: string }} env
 * @returns {string|null}
 */
export function defaultUserDataDir({ homeDir, appData, platform } = {}) {
  const p = platform || process.platform;
  if (p === 'darwin' && homeDir) {
    return resolve(homeDir, 'Library', 'Application Support', APP_DIR_NAME);
  }
  if (p === 'win32' && appData) {
    return resolve(appData, APP_DIR_NAME);
  }
  return null;
}

/**
 * 解析保底频道配置的落点
 *
 * @param {object} opts
 * @param {string} [opts.explicit]  显式指定（--config），文件或目录均可
 * @param {object} [opts.env]       环境变量（默认 process.env）
 * @param {string} opts.repoRoot     仓库根目录
 * @param {string} [opts.homeDir]    用户主目录
 * @param {string} [opts.appData]    Windows 的 %APPDATA%
 * @param {string} [opts.platform]   平台标识
 * @returns {{ configPath: string, root: string, source: 'explicit'|'env'|'app'|'repo' }}
 */
export function tvChannelsConfigTarget({
  explicit,
  env = process.env,
  repoRoot,
  homeDir,
  appData,
  platform
} = {}) {
  // ① 显式指定：给目录就补上文件名
  if (explicit && String(explicit).trim()) {
    const raw = String(explicit).trim();
    const p = isAbsolute(raw) ? raw : resolve(repoRoot, raw);
    const looksLikeDir = !p.endsWith(TV_CHANNELS_FILENAME);
    const configPath = looksLikeDir ? resolve(p, TV_CHANNELS_FILENAME) : p;
    // 仓库内的配置沿用「仓库根」作 M3U 基准；仓库外的用配置所在目录
    const insideRepo = configPath === repoRoot || configPath.startsWith(repoRoot + sep);
    return {
      configPath,
      root: insideRepo ? repoRoot : dirname(configPath),
      source: 'explicit'
    };
  }

  // ② 桌面应用注入了 userData —— 安装版/开发版 Electron 走这条
  const injected = env?.NIGHTOWL_USER_DATA;
  if (injected && String(injected).trim()) {
    const dir = resolve(String(injected).trim());
    return { configPath: resolve(dir, TV_CHANNELS_FILENAME), root: dir, source: 'env' };
  }

  // ③ 平台默认 userData 目录已存在 → 应用在这台机器上跑过
  const appDir = defaultUserDataDir({
    homeDir: homeDir ?? env?.HOME ?? env?.USERPROFILE,
    appData: appData ?? env?.APPDATA,
    platform
  });
  if (appDir && existsSync(appDir)) {
    return { configPath: resolve(appDir, TV_CHANNELS_FILENAME), root: appDir, source: 'app' };
  }

  // ④ 兜底：仓库内
  return {
    configPath: resolve(repoRoot, 'server', TV_CHANNELS_FILENAME),
    root: repoRoot,
    source: 'repo'
  };
}

/**
 * 空配置模板
 *
 * 为什么给的是空 channels 而不是把 example.json 原样复制过去：
 *   example.json 里那条是占位直链（url 写着「请填入你自己的签名直链」），
 *   复制过去会在线路列表里多出一条点开必然黑屏的假线路。
 *   这里只留说明与空列表 —— 用户照着说明填，或直接用工具 --add 写入。
 */
export function emptyConfigTemplate() {
  return {
    _readme: [
      '本机保底直播频道配置（官方直达）。',
      '每条字段：id / name / url / kind(m3u8) / isDirect(true) / tag',
      '保存后服务按文件 mtime 热重载，无需重启应用。',
      '推荐用工具维护（路径即本文件）：',
      '  node tools/refresh-tv-channels.mjs --config "<本文件路径>" --list',
      '  node tools/refresh-tv-channels.mjs --config "<本文件路径>" --add "频道名" "<m3u8 直链>"',
      '直链通常带签名会过期（源站返回 HTTP 605），失效时界面会提示「官方直达暂不可用」。',
      '长期有效的替代方案：--m3u 导入免签名的本地 IPTV 列表。'
    ],
    channels: []
  };
}

/**
 * 确保配置文件存在；不存在则写空模板
 *
 * @returns {{ created: boolean, path: string }}
 */
export function ensureTvChannelsFile(configPath) {
  if (existsSync(configPath)) return { created: false, path: configPath };
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(emptyConfigTemplate(), null, 2)}\n`, 'utf8');
    return { created: true, path: configPath };
  } catch {
    // 只读目录（权限异常）不该拖垮整个服务：保底能力降级为空即可
    return { created: false, path: configPath };
  }
}

/**
 * 读配置原文（不存在返回 null）
 */
export function readTvChannelsFile(configPath) {
  try {
    return readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
}
