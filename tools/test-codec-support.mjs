/**
 * 编解码支持预检与错误翻译测试（离线）
 *
 * 守住 P2 的两条：
 *   1) HEVC 线路在解不了的机器上，起播前就要给出可执行提示（而不是黑屏 + 天书）；
 *   2) hls.js 的 error details 必须翻译成人话。
 *
 * 运行：node tools/test-codec-support.mjs
 */

import {
  CODEC_HEVC,
  CODEC_H264,
  describeHlsError,
  isCodecSupported,
  precheckLineCodec,
  unsupportedCodecMessage
} from '../src/core/codec-support.js';
import { autoSwitchDecision, nextDirectLine, pickAutoPlayLine } from '../src/core/line-switch.js';

let pass = 0;
let fail = 0;
const failures = [];
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ❌ ${name}${detail ? `\n       ${detail}` : ''}`);
  }
};

/** 构造一个可控的 MSE 环境 */
const mseEnv = (supportedTypes) => ({
  mediaSource: {
    isTypeSupported: t => supportedTypes.includes(t)
  }
});

console.log('编解码支持预检测试');
console.log('');
console.log('一、编码支持检测');

{
  ok('★ H.265 被 MSE 支持时返回 true', isCodecSupported(CODEC_HEVC, mseEnv(['video/mp4; codecs="hvc1.1.6.L93.B0"'])) === true);
  ok('★ H.265 只支持 hev1 时也算支持', isCodecSupported(CODEC_HEVC, mseEnv(['video/mp4; codecs="hev1.1.6.L93.B0"'])) === true);
  ok('★ H.265 完全不支持时返回 false', isCodecSupported(CODEC_HEVC, mseEnv([])) === false);
  ok('★ H.264 支持时返回 true', isCodecSupported(CODEC_H264, mseEnv(['video/mp4; codecs="avc1.42E01E"'])) === true);
  ok('★ 未知编码返回 null（判定不了）', isCodecSupported('av1', mseEnv([])) === null);
  ok('★ 无环境时返回 null（不误判）', isCodecSupported(CODEC_HEVC, {}) === null);
}

{
  // MSE 明确说不支持时，不能因为 video.canPlayType 说支持就放行
  const env = {
    mediaSource: { isTypeSupported: () => false },
    video: { canPlayType: () => 'probably' }
  };
  ok('★ MSE 说不支持时不看 canPlayType（避免假阳性）', isCodecSupported(CODEC_HEVC, env) === false);
}

{
  // 没有 MSE 的环境（如 Safari 原生 HLS）走 canPlayType
  ok('★ 无 MSE 时用 canPlayType：probably 视为支持', isCodecSupported(CODEC_HEVC, { video: { canPlayType: () => 'probably' } }) === true);
  ok('★ 无 MSE 时用 canPlayType：空串视为不支持', isCodecSupported(CODEC_HEVC, { video: { canPlayType: () => '' } }) === false);
}

console.log('');
console.log('二、起播前预检');

{
  const hevcLine = { id: 'a', url: 'https://a.com/x.m3u8', kind: 'm3u8', probeCodec: 'hevc' };
  const h264Line = { id: 'b', url: 'https://b.com/x.m3u8', kind: 'm3u8', probeCodec: 'h264' };
  const unknownLine = { id: 'c', url: 'https://c.com/x.m3u8', kind: 'm3u8' };

  ok('★ 本机不支持 H.265 时拦下', precheckLineCodec(hevcLine, mseEnv([])).ok === false);
  ok('★ 拦截时给出可执行提示（提到换线路）', precheckLineCodec(hevcLine, mseEnv([])).message.includes('换一条'), precheckLineCodec(hevcLine, mseEnv([])).message);
  ok('★ 本机支持 H.265 时放行', precheckLineCodec(hevcLine, mseEnv(['video/mp4; codecs="hvc1.1.6.L93.B0"'])).ok === true);
  ok('★ H.264 线路不受影响', precheckLineCodec(h264Line, mseEnv(['video/mp4; codecs="avc1.42E01E"'])).ok === true);
  ok('★ 探测不出编码的线路不拦（判定不了就放行）', precheckLineCodec(unknownLine, mseEnv([])).ok === true);
  ok('★ 环境无 API 时不拦', precheckLineCodec(hevcLine, {}).ok === true);
}

{
  ok('★ H.265 的提示文案明确点名 H.265', unsupportedCodecMessage(CODEC_HEVC).includes('H.265'));
  ok('★ 未知编码无提示', unsupportedCodecMessage('av1') === '');
}

console.log('');
console.log('三、错误翻译');

{
  ok('★ 编解码不兼容 → 说人话', describeHlsError('manifestIncompatibleCodecsError').includes('编码'));
  ok('★ 清单加载失败 → 说人话', describeHlsError('manifestLoadError').includes('清单'));
  ok('★ 分片加载失败 → 说人话', describeHlsError('fragLoadError').includes('分片'));
  ok('★ 缓冲耗尽 → 提到网速', describeHlsError('bufferStalledError').includes('网速'));
  ok('★ 未知 details 仍给出兜底文案', describeHlsError('someNewDetails').length > 0);
  ok('★ 未知 details 带 reason 时用 reason', describeHlsError('weird', { reason: '源站返回 403' }).includes('403'));
  ok('★ 空 details 也有兜底', describeHlsError('').length > 0);
}

console.log('');
console.log('四、自动换线跳过本机解不了的线路');

{
  const lines = [
    { id: 'hevc', url: 'https://a.com/1.m3u8', isDirect: true, probeOk: true, probeCodec: 'hevc' },
    { id: 'h264', url: 'https://b.com/2.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' },
    { id: 'h264b', url: 'https://c.com/3.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' }
  ];
  const canPlay = l => l.probeCodec !== 'hevc';
  const next = nextDirectLine(lines, 'hevc', canPlay);
  ok('★ 换线时跳过本机解不了的 HEVC', next && next.id !== 'hevc', next?.id);

  const decision = autoSwitchDecision({ lines, activeId: 'hevc', attempts: 0, maxAttempts: 2, canPlay });
  ok('★ autoSwitchDecision 也跳过 HEVC', decision.switch && decision.line.id !== 'hevc', decision.line?.id);

  // 不传 canPlay 时行为不变（向后兼容）：按原始顺序取下一条
  const legacy = nextDirectLine(lines, 'hevc');
  ok('★ 不传 canPlay 时保持原有行为', legacy && legacy.id === 'h264', legacy?.id);
}

console.log('');
console.log('五、自动起播优先本机可播线路');

{
  const canPlay = l => l.probeCodec !== 'hevc';
  const lines = [
    { id: 'hevc', url: 'https://a.com/1.m3u8', isDirect: true, probeOk: true, probeCodec: 'hevc' },
    { id: 'h264', url: 'https://b.com/2.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' },
    { id: 'h264b', url: 'https://c.com/3.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' }
  ];
  const pick = pickAutoPlayLine(lines, canPlay);
  ok('★ 自动起播优先本机可播线路（跳过 HEVC）', pick?.id === 'h264', pick?.id);

  const probeOrder = [
    { id: 'h264-null', url: 'https://a.com/1.m3u8', isDirect: true, probeOk: null, probeCodec: 'h264' },
    { id: 'h264-ok', url: 'https://b.com/2.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' },
    { id: 'hevc-ok', url: 'https://c.com/3.m3u8', isDirect: true, probeOk: true, probeCodec: 'hevc' }
  ];
  const pickProbeOk = pickAutoPlayLine(probeOrder, canPlay);
  ok('★ 可播线路内优先 probeOk === true', pickProbeOk?.id === 'h264-ok', pickProbeOk?.id);

  const allUnplayable = [
    { id: 'hevc1', url: 'https://a.com/1.m3u8', isDirect: true, probeOk: null, probeCodec: 'hevc' },
    { id: 'hevc2', url: 'https://b.com/2.m3u8', isDirect: true, probeOk: true, probeCodec: 'hevc' }
  ];
  const fallback = pickAutoPlayLine(allUnplayable, canPlay);
  ok('★ 全部不可播时仍回退返回一条（不返回 null）', fallback?.id === 'hevc2', JSON.stringify(fallback));

  const deadFirst = [
    { id: 'dead', url: 'https://a.com/1.m3u8', isDirect: true, probeOk: false, probeCodec: 'h264' },
    { id: 'alive', url: 'https://b.com/2.m3u8', isDirect: true, probeOk: true, probeCodec: 'h264' }
  ];
  ok('★ probeOk === false 的死链不被选中', pickAutoPlayLine(deadFirst, canPlay)?.id === 'alive');
  ok('★ 只有死链时不选中任何线路', pickAutoPlayLine([deadFirst[0]], canPlay) === null);

  const noDirect = [
    { id: 'embed', url: '', isDirect: false, probeOk: true, probeCodec: 'h264' },
    { id: 'empty', url: '', isDirect: true, probeOk: true, probeCodec: 'h264' }
  ];
  ok('★ 无直链返回 null', pickAutoPlayLine(noDirect, canPlay) === null);
  ok('★ 空列表返回 null', pickAutoPlayLine([], canPlay) === null);
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
