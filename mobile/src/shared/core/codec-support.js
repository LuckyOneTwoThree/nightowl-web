/**
 * 视频编码支持检测与播放错误翻译
 *
 * 为什么需要：
 *   实测咪咕 4K 线路是 **HEVC / H.265**（≈31 Mbps，单分片 23 MB）。
 *   本机 Electron 45 / Chromium 156 支持 hvc1/hev1，所以这台机器上能播；
 *   但换到 Linux 或不带硬解的 Windows 上，hls.js 会直接抛
 *   `manifestIncompatibleCodecsError` —— 而应用此前只会显示
 *   「HLS 致命错误：mediaError / manifestIncompatibleCodecsError」，
 *   用户完全不知道「这条线路是 H.265，你系统解不了，换一条」。
 *
 * 两件事分开做：
 *   1) **预检**（起播前）：线路已探测出 codec 时，若本机不支持该编码，
 *      直接给出可执行的中文提示，而不是让播放器失败后再报天书。
 *   2) **翻译**（失败后）：把 hls.js 的 error details 翻成人话。
 *
 * 检测环境被做成可注入参数，这样离线测试不需要真的浏览器。
 */

/** 编码标识（与 line-probe 的 probeCodec 取值一致） */
export const CODEC_H264 = 'h264';
export const CODEC_HEVC = 'hevc';

/** 编码的显示名 */
export const CODEC_LABELS = {
  [CODEC_H264]: 'H.264',
  [CODEC_HEVC]: 'H.265'
};

/**
 * 用到的 codec 字符串
 *
 * · H.265：hvc1（带参数集）与 hev1（参数集在别处）两种 sample entry 都要试，
 *   源站用哪种不固定，只试一种会漏判。
 * · H.264：avc1 baseline 足够通用。
 */
const PROBE_TYPES = {
  [CODEC_H264]: ['video/mp4; codecs="avc1.42E01E"'],
  [CODEC_HEVC]: ['video/mp4; codecs="hvc1.1.6.L93.B0"', 'video/mp4; codecs="hev1.1.6.L93.B0"']
};

/**
 * 检测本机对某编码的解码支持
 *
 * @param {string} codec 'h264' | 'hevc'
 * @param {object} [env] 注入的环境，便于离线测试
 * @param {{isTypeSupported?:(t:string)=>boolean}} [env.mediaSource]
 * @param {{canPlayType?:(t:string)=>string}} [env.video]
 * @returns {boolean|null} true=支持 / false=明确不支持 / null=无法判定
 */
export function isCodecSupported(codec, env = {}) {
  const types = PROBE_TYPES[codec];
  if (!types) return null;

  // MSE（hls.js 走这条路）是最贴近实际的判定：
  // hls.js 内部也是用 MediaSource.isTypeSupported 过滤变体的。
  const ms = env.mediaSource;
  if (ms && typeof ms.isTypeSupported === 'function') {
    try {
      const any = types.some(t => ms.isTypeSupported(t));
      if (any) return true;
      // MediaSource 明确说不支持，就不再看 canPlayType（原生播放器的 HEVC
      // 支持与 MSE 支持不是一回事，混起来会给出乐观的假阳性）。
      return false;
    } catch {
      /* 某些环境会抛，落到下面的 canPlayType */
    }
  }

  // 没有 MSE（如 Safari 原生 HLS）：用 video 元素的 canPlayType
  const video = env.video;
  if (video && typeof video.canPlayType === 'function') {
    try {
      const res = types.map(t => video.canPlayType(t));
      // 'probably' / 'maybe' 都算支持，'' 表示不支持
      return res.some(r => r === 'probably' || r === 'maybe');
    } catch {
      return null;
    }
  }
  return null;
}

/** 从浏览器全局里取检测环境（拿不到就返回空对象 → 判定为 null） */
export function browserCodecEnv() {
  const env = {};
  try {
    if (typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function') {
      env.mediaSource = MediaSource;
    }
  } catch {
    /* 忽略 */
  }
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      env.video = document.createElement('video');
    }
  } catch {
    /* 忽略 */
  }
  return env;
}

/**
 * 本机不支持某编码时给用户的中文提示
 *
 * @param {string} codec
 * @returns {string} 空串表示无需提示（支持或未知）
 */
export function unsupportedCodecMessage(codec) {
  if (codec === CODEC_HEVC) {
    return '该线路使用 H.265（HEVC）编码，当前系统无法解码。换一条 H.264 线路即可观看。';
  }
  if (codec === CODEC_H264) {
    return '该线路使用 H.264 编码，当前系统无法解码。请检查系统编码器支持。';
  }
  return '';
}

/**
 * 把 hls.js 的 error details 翻成人话
 *
 * @param {string} details hls.js ErrorDetails
 * @param {object} [extra]
 * @param {string} [extra.reason] hls.js 附带的 reason（部分错误才有信息量）
 * @returns {string}
 */
export function describeHlsError(details, extra = {}) {
  const reason = extra.reason ? String(extra.reason) : '';
  switch (details) {
    case 'manifestLoadError':
      return '播放清单加载失败：线路可能已失效，或被本地代理拦截。';
    case 'manifestLoadTimeOut':
      return '播放清单加载超时：线路无响应。';
    case 'manifestParsingError':
      return '播放清单解析失败：源站返回的内容不是有效的 HLS。';
    case 'manifestIncompatibleCodecsError':
      return '该线路的编码格式当前系统不支持（常见于 H.265/HEVC），请换一条线路。';
    case 'levelLoadError':
      return '清晰度清单加载失败。';
    case 'levelLoadTimeOut':
      return '清晰度清单加载超时。';
    case 'levelEmptyError':
      return '该线路没有可播放的清晰度档位。';
    case 'levelSwitchError':
      return '切换清晰度失败。';
    case 'fragLoadError':
      return '视频分片加载失败：线路中断或源站拒绝。';
    case 'fragLoadTimeOut':
      return '视频分片加载超时：网速跟不上或线路卡住。';
    case 'fragParsingError':
      return '视频分片解析失败。';
    case 'fragDecryptError':
      return '视频分片解密失败：源站密钥不可用。';
    case 'keyLoadError':
      return '加密密钥加载失败。';
    case 'keyLoadTimeOut':
      return '加密密钥加载超时。';
    case 'bufferAddCodecError':
    case 'bufferIncompatibleCodecsError':
      return '系统解码器无法处理该线路的编码格式（常见于 H.265/HEVC），请换一条线路。';
    case 'bufferAppendError':
    case 'bufferAppendingError':
      return '视频数据写入播放缓冲失败。';
    case 'bufferAppendNoProgress':
      return '播放缓冲长时间无进展：网速跟不上这条线路的码率。';
    case 'bufferStalledError':
      return '播放缓冲耗尽：网速跟不上这条线路的码率。';
    case 'bufferFullError':
      return '播放缓冲已满：解码速度跟不上。';
    case 'attachMediaError':
      return '播放器挂载失败：浏览器拒绝接管媒体元素。';
    case 'mediaSourceRequiresReset':
      return '媒体源需要重置才能继续播放。';
    case 'internalException':
      return '播放器内部异常，请重试或换一条线路。';
    default:
      if (reason) return `播放失败：${reason}`;
      return `播放失败${details ? `（${details}）` : ''}`;
  }
}

/**
 * 起播前的编码预检
 *
 * @param {object} line 线路对象（用 probeCodec）
 * @param {object} [env] 注入环境
 * @returns {{ok:boolean, codec:string|null, message:string}}
 */
export function precheckLineCodec(line, env = {}) {
  const codec = line?.probeCodec || null;
  if (!codec) return { ok: true, codec: null, message: '' };
  const supported = isCodecSupported(codec, env);
  // null = 判定不了（环境没暴露 API）→ 不拦，让播放器自己去试
  if (supported === false) {
    return { ok: false, codec, message: unsupportedCodecMessage(codec) };
  }
  return { ok: true, codec, message: '' };
}
