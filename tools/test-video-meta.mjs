/**
 * 视频分辨率提取回归测试
 *
 * 为什么需要这个文件：
 *   线路探测此前只能靠**码率**反推分辨率，实测 21 条真实直链里 7 条档位是错的
 *   （1280×720 被标成「标清」、1920×1080 被标成「高清」）。而档位又直接参与
 *   线路排序，把差线路排到好线路前面。
 *
 *   现在改为直接解 SPS 取真实宽高。本文件用**真实抓取**下来的 SPS 作为固定样本，
 *   锁住解析结果 —— 一旦解析逻辑回退（例如 NAL 头长度按 1 字节处理、
 *   HEVC 类型位用低位掩码），这里会立刻失败。
 *
 * 运行：node tools/test-video-meta.mjs
 */

import { extractResolution, parseH264Sps, parseHevcSps, unescapeRbsp } from '../src/core/video-meta.js';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ❌ ${name}${detail ? `\n       ${detail}` : ''}`);
  }
}

/**
 * 真实抓取的 SPS 样本（来源：咪咕 4K 与某中文台 1080p 直播流）
 *
 * 注意两种 NAL 头的长度差异：
 *   · H.264 头 1 字节（0x67），RBSP 从第 2 字节起
 *   · HEVC  头 **2 字节**（0x42 0x01），RBSP 从第 3 字节起
 *   HEVC 的 nal_unit_type 在 bit6..bit1，VPS(type 32) 的头字节是 0x40。
 */
const H264_SPS = '640033acd301e0089f97014202020280000003008000001970200009a5b80004d455251403c58b4e';
const HEVC_NAL = '4201' + '042140000000800000000000990000a001e020021c58d19e491b2bc040fc0000000400';

const hex = s => Buffer.from(s, 'hex');

console.log('视频分辨率提取回归测试');
console.log('');

/* ================================================================== */
console.log('一、H.264 SPS');

{
  const r = parseH264Sps(unescapeRbsp(hex(H264_SPS)));
  ok('★ 解析出 1920×1080', r?.width === 1920 && r?.height === 1080, JSON.stringify(r));
}

{
  const r = parseH264Sps(unescapeRbsp(hex(H264_SPS)));
  ok('宽高都是偶数（合法）', r && r.width % 2 === 0 && r.height % 2 === 0, JSON.stringify(r));
}

{
  const r = parseH264Sps(unescapeRbsp(hex('0000')));
  ok('空/垃圾输入返回 null 而不是抛错', r === null, JSON.stringify(r));
}

/* ================================================================== */
console.log('');
console.log('二、HEVC SPS（NAL 头是 2 字节，类型位在 bit6..bit1）');

{
  // HEVC：跳过 2 字节 NAL 头，再去防竞争字节
  const r = parseHevcSps(unescapeRbsp(hex(HEVC_NAL).subarray(2)));
  ok('★ 解析出 3840×2160', r?.width === 3840 && r?.height === 2160, JSON.stringify(r));
}

{
  // 若错误地按 1 字节头剥，RBSP 会整体错位 8 比特，解出 1×40818 这种离谱值
  const wrong = parseHevcSps(unescapeRbsp(hex(HEVC_NAL).subarray(1)));
  ok('★ 按 1 字节头剥会解析失败（证明 2 字节头是必需的）', wrong === null, JSON.stringify(wrong));
}

{
  const r = parseHevcSps(unescapeRbsp(hex('0000')));
  ok('空/垃圾输入返回 null 而不是抛错', r === null, JSON.stringify(r));
}

/* ================================================================== */
console.log('');
console.log('三、从整段媒体字节里提取（Annex-B 起点）');

{
  // 构造：00 00 01 <H264 SPS 头 0x67> + SPS 载荷
  const seg = Buffer.concat([hex('000001'), hex('67'), hex(H264_SPS)]);
  const r = extractResolution(seg);
  ok('★ H.264 段 → 1920×1080 / h264', r?.width === 1920 && r?.height === 1080 && r?.codec === 'h264', JSON.stringify(r));
}

{
  // 构造：00 00 01 <HEVC SPS 头 0x42 0x01> + RBSP
  const seg = Buffer.concat([hex('000001'), hex(HEVC_NAL)]);
  const r = extractResolution(seg);
  ok('★ HEVC 段 → 3840×2160 / hevc', r?.width === 3840 && r?.height === 2160 && r?.codec === 'hevc', JSON.stringify(r));
}

{
  // 只有 VPS 没有 SPS：能认出是 HEVC，但分辨率未知（必须诚实返回 null）
  const seg = Buffer.concat([hex('000001'), hex('4001'), hex('00000000000000000000000000000000')]);
  const r = extractResolution(seg);
  ok('只有 VPS → codec=hevc 且宽高为 null（不瞎猜）', r?.codec === 'hevc' && r?.width === null && r?.height === null, JSON.stringify(r));
}

{
  const r = extractResolution(hex('4740111e00'));
  ok('无法识别时返回 null', r === null, JSON.stringify(r));
}

{
  const r = extractResolution(null);
  ok('null 输入安全', r === null);
}

/* ================================================================== */
console.log('');
console.log('四、防呆：解析错位不得产出离谱结果');

{
  // 把 SPS 载荷整体右移若干比特，解析结果必须为空或仍自洽，不得出现 1×40818 这类值
  const raw = hex(H264_SPS);
  const shifted = Buffer.from(raw);
  shifted.copyWithin(1, 0, raw.length - 1);
  shifted[0] = 0xff;
  const r = parseH264Sps(unescapeRbsp(shifted));
  const sane = !r || (r.width >= 64 && r.height >= 64 && r.width <= 8192 && r.height <= 8192);
  ok('错位输入不产出离谱宽高', sane, JSON.stringify(r));
}

console.log('');
console.log('─'.repeat(52));
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('');
  console.log('失败明细：');
  failures.forEach(f => console.log(`  · ${f}`));
  process.exit(1);
}
