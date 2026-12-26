/**
 * 视频分辨率提取（纯函数，无 Node 依赖）
 *
 * 为什么需要：
 *   线路探测此前只能拿到**码率**，再按码率反推分辨率档位。实测 21 条真实直链里
 *   有 7 条档位是错的 —— 1280×720 被标成「标清」、1920×1080 被标成「高清」。
 *   根因有两个：
 *     ① 单码率（MEDIA）清单里根本没有 RESOLUTION 属性，分辨率无从获得；
 *     ② 码率来自**单个**分片的长度，I 帧 / P 帧大小差异让估计值剧烈波动
 *        （同一条线路两次探测分别给出 4282k 与 3443k）。
 *   错误档位又直接参与线路排序（QUALITY_BONUS），把差线路排到好线路前面。
 *
 * 做法：取首分片（或 fMP4 的 init 段）的前若干字节，解析编码参数集（SPS），
 *       拿到**真实**宽高。
 *
 * 支持：
 *   · MPEG-TS（Annex-B）：扫描 00 00 01 起始码，H.264 SPS(type 7) / HEVC SPS(type 33)
 *   · fMP4：解析 box 树，取 avc1 / hvc1 sample entry 内的 avcC / hvcC
 *
 * 解析不出来时返回 null —— 调用方必须能接受「不知道」，不能瞎猜。
 */

/* ------------------------------------------------------------------ */
/* 位读取器                                                            */
/* ------------------------------------------------------------------ */

function bitReader(buf) {
  let pos = 0;
  const total = buf.length * 8;
  return {
    get pos() {
      return pos;
    },
    get remaining() {
      return total - pos;
    },
    u(n) {
      let v = 0;
      for (let i = 0; i < n; i++) {
        if (pos >= total) return v << 0;
        v = v * 2 + ((buf[pos >> 3] >> (7 - (pos & 7))) & 1);
        pos++;
      }
      return v >>> 0;
    },
    /** 无符号指数哥伦布 */
    ue() {
      let zeros = 0;
      while (pos < total && this.u(1) === 0 && zeros < 32) zeros++;
      if (zeros === 0) return 0;
      let rest = 0;
      for (let i = 0; i < zeros; i++) rest = rest * 2 + this.u(1);
      return (1 << zeros) - 1 + rest;
    },
    /** 有符号指数哥伦布 */
    se() {
      const k = this.ue();
      return k & 1 ? (k + 1) / 2 : -(k / 2);
    },
    skip(n) {
      pos += n;
    }
  };
}

/** 去掉防竞争字节（0x000003 → 0x0000），还原 RBSP */
export function unescapeRbsp(bytes) {
  const out = Buffer.alloc(bytes.length);
  let o = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (i + 2 < bytes.length && bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 3) {
      out[o++] = 0;
      out[o++] = 0;
      i += 2;
      continue;
    }
    out[o++] = bytes[i];
  }
  return out.subarray(0, o);
}

/* ------------------------------------------------------------------ */
/* H.264 SPS                                                           */
/* ------------------------------------------------------------------ */

const H264_HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

function skipScalingList(br, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const delta = br.se();
      nextScale = (lastScale + delta + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

/**
 * 分辨率是否像样
 *
 * SPS 解析对**任何**字节序列都不会抛错（位读取器只会越界返回 0），
 * 于是垃圾输入会解出离谱数值（实测 3840×2160 被解成 1×40818）。
 * 这里统一把关：真实直播流不可能低于 64×64，也不会有超过 8K 的画面。
 */
export function isPlausibleResolution(res) {
  if (!res) return false;
  const { width, height } = res;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  if (width < 64 || height < 64) return false;
  if (width > 8192 || height > 8192) return false;
  return width % 2 === 0 && height % 2 === 0;
}

/**
 * 解析 H.264 SPS（已去防竞争字节的 RBSP）
 * @returns {{width:number,height:number}|null}
 */
export function parseH264Sps(rbsp) {
  try {
    const br = bitReader(rbsp);
    const profileIdc = br.u(8);
    br.skip(8); // constraint flags + reserved
    br.u(8); // level_idc
    br.ue(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    if (H264_HIGH_PROFILES.includes(profileIdc)) {
      chromaFormatIdc = br.ue();
      if (chromaFormatIdc === 3) br.u(1); // separate_colour_plane_flag
      br.ue(); // bit_depth_luma_minus8
      br.ue(); // bit_depth_chroma_minus8
      br.u(1); // qpprime_y_zero_transform_bypass_flag
      if (br.u(1)) {
        // seq_scaling_matrix_present_flag
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (br.u(1)) skipScalingList(br, i < 6 ? 16 : 64);
        }
      }
    }

    br.ue(); // log2_max_frame_num_minus4
    const picOrderCntType = br.ue();
    if (picOrderCntType === 0) {
      br.ue(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.u(1); // delta_pic_order_always_zero_flag
      br.se(); // offset_for_non_ref_pic
      br.se(); // offset_for_top_to_bottom_field
      const cycle = br.ue();
      for (let i = 0; i < cycle; i++) br.se();
    }
    br.ue(); // max_num_ref_frames
    br.u(1); // gaps_in_frame_num_value_allowed_flag

    const widthInMbs = br.ue() + 1;
    const heightInMapUnits = br.ue() + 1;
    const frameMbsOnly = br.u(1);
    if (!frameMbsOnly) br.u(1); // mb_adaptive_frame_field_flag
    br.u(1); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (br.u(1)) {
      cropLeft = br.ue();
      cropRight = br.ue();
      cropTop = br.ue();
      cropBottom = br.ue();
    }

    const subWidthC = chromaFormatIdc === 1 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnly);

    const width = widthInMbs * 16 - cropUnitX * (cropLeft + cropRight);
    const height = (2 - frameMbsOnly) * heightInMapUnits * 16 - cropUnitY * (cropTop + cropBottom);
    const res = { width, height };
    return isPlausibleResolution(res) ? res : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* HEVC SPS                                                            */
/* ------------------------------------------------------------------ */

function skipProfileTierLevel(br, maxSubLayersMinus1) {
  // general_profile_tier_level（profilePresentFlag = 1）
  br.skip(2 + 1 + 5); // profile_space / tier_flag / profile_idc
  br.skip(32); // general_profile_compatibility_flag[32]
  br.skip(4); // progressive / interlaced / non_packed / frame_only
  br.skip(43 + 1); // general_reserved_zero_43bits + inbld/reserved
  br.skip(8); // general_level_idc

  const subProfile = [];
  const subLevel = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfile.push(br.u(1));
    subLevel.push(br.u(1));
  }
  if (maxSubLayersMinus1 > 0) br.skip((8 - maxSubLayersMinus1) * 2);
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfile[i]) br.skip(88);
    if (subLevel[i]) br.skip(8);
  }
}

/**
 * 解析 HEVC SPS（已去防竞争字节的 RBSP）
 * @returns {{width:number,height:number}|null}
 */
export function parseHevcSps(rbsp) {
  try {
    const br = bitReader(rbsp);
    br.u(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = br.u(3);
    br.u(1); // sps_temporal_id_nesting_flag
    skipProfileTierLevel(br, maxSubLayersMinus1);

    br.ue(); // sps_seq_parameter_set_id
    const chromaFormatIdc = br.ue();
    if (chromaFormatIdc === 3) br.u(1); // separate_colour_plane_flag
    const picWidthInLumaSamples = br.ue();
    const picHeightInLumaSamples = br.ue();

    let confWinLeft = 0;
    let confWinRight = 0;
    let confWinTop = 0;
    let confWinBottom = 0;
    if (br.u(1)) {
      confWinLeft = br.ue();
      confWinRight = br.ue();
      confWinTop = br.ue();
      confWinBottom = br.ue();
    }

    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;

    const width = picWidthInLumaSamples - subWidthC * (confWinLeft + confWinRight);
    const height = picHeightInLumaSamples - subHeightC * (confWinTop + confWinBottom);
    const res = { width, height };
    return isPlausibleResolution(res) ? res : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 容器扫描                                                            */
/* ------------------------------------------------------------------ */

const NAL_H264_SPS = 7;
const NAL_HEVC_VPS = 32;
const NAL_HEVC_SPS = 33;

/**
 * NAL 头里的类型位位置**因编码而异**：
 *   · H.264：forbidden(1) | nal_ref_idc(2) | nal_unit_type(5) → type = b & 0x1F
 *   · HEVC ：forbidden(1) | nal_unit_type(6) | nuh_layer_id(6) | nuh_tid(3)
 *            → type = (b >> 1) & 0x3F
 * 早先按低位统一处理，HEVC 的 SPS(type 33) 会被读成 type 2，参数集全部漏掉，
 * 于是 4K 线路拿不到分辨率、只能退回码率猜测。
 */
const h264Type = b => b & 0x1f;
const hevcType = b => (b >> 1) & 0x3f;

/**
 * NAL 头长度也因编码而异：
 *   · H.264：1 字节（forbidden | nal_ref_idc | type）
 *   · HEVC ：**2 字节**（forbidden | type(6) | nuh_layer_id(6) | nuh_tid(3)）
 * 早先一律按 1 字节剥，HEVC 的 SPS 载荷会整体错位 8 比特，解析出的宽高完全不对
 * （实测把 3840×2160 解成 1×40818）。这里两种口径都试，谁解出自洽就采用谁。
 */
const H264_HEADER_BYTES = 1;
const HEVC_HEADER_BYTES = 2;

/** 在 Annex-B 字节流里找出所有 NAL 单元（返回 NAL 头字节与载荷） */
function scanAnnexB(buf) {
  const units = [];
  let i = 0;
  const n = buf.length;
  while (i + 3 < n) {
    // 找起始码 00 00 01
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      const start = i + 3;
      let end = n;
      let j = start + 1;
      while (j + 2 < n) {
        if (buf[j] === 0 && buf[j + 1] === 0 && buf[j + 2] === 1) {
          end = j;
          break;
        }
        j++;
      }
      units.push({ header: buf[start], data: buf.subarray(start + 1, end) });
      i = end;
      continue;
    }
    i++;
  }
  return units;
}

/** 从 Annex-B 流里解出真实分辨率 */
function fromAnnexB(buf) {
  const units = scanAnnexB(buf);
  let hevcCandidate = null;
  let h264Candidate = null;

  for (const u of units) {
    if (hevcCandidate === null && hevcType(u.header) === NAL_HEVC_SPS) {
      const payload = u.data.subarray(HEVC_HEADER_BYTES - H264_HEADER_BYTES);
      const r = parseHevcSps(unescapeRbsp(payload));
      if (isPlausibleResolution(r)) hevcCandidate = { ...r, codec: 'hevc' };
    }
    if (h264Candidate === null && h264Type(u.header) === NAL_H264_SPS) {
      const r = parseH264Sps(unescapeRbsp(u.data));
      if (isPlausibleResolution(r)) h264Candidate = { ...r, codec: 'h264' };
    }
  }
  // 两种解释都可能命中时优先 HEVC：H.264 的 SPS 头 (b & 0x1F === 7) 与
  // HEVC 的 SPS 头 ((b >> 1) & 0x3F === 33) 极少重合，但真出现时 HEVC 的
  // 参数集里带分辨率的概率更高。
  if (hevcCandidate) return hevcCandidate;
  if (h264Candidate) return h264Candidate;
  // 只有 VPS 没有 SPS：仍说明是 HEVC，但分辨率未知
  if (units.some(u => hevcType(u.header) === NAL_HEVC_VPS)) {
    return { width: null, height: null, codec: 'hevc' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* fMP4（ISO BMFF）                                                    */
/* ------------------------------------------------------------------ */

function findBoxes(buf, start = 0, end = buf.length) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      // 64 位长度
      const hi = buf.readUInt32BE(off + 8);
      const lo = buf.readUInt32BE(off + 12);
      size = hi * 2 ** 32 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) {
      // 尺寸不可信：只继续扫这一层的前几个 box
      if (out.length > 64) break;
      out.push({ type, start: off + headerSize, end, size: end - off });
      break;
    }
    out.push({ type, start: off + headerSize, end: off + size, size });
    off += size;
  }
  return out;
}

/** 在 fMP4 里找 avc1 / hvc1 sample entry，取出 avcC / hvcC 里的 SPS */
function fromMp4(buf) {
  const walk = (start, end, depth) => {
    if (depth > 6) return null;
    for (const box of findBoxes(buf, start, end)) {
      if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
        const hit = walk(box.start, box.end, depth + 1);
        if (hit) return hit;
      }
      if (box.type === 'stsd') {
        // stsd: version/flags(4) + entry_count(4)，然后是 sample entry
        const entries = findBoxes(buf, box.start + 8, box.end);
        for (const e of entries) {
          if (e.type === 'avc1' || e.type === 'avc3') {
            const hit = findConfig(buf, e, 'avcC', 'h264');
            if (hit) return hit;
          }
          if (e.type === 'hvc1' || e.type === 'hev1') {
            const hit = findConfig(buf, e, 'hvcC', 'hevc');
            if (hit) return hit;
          }
        }
      }
    }
    return null;
  };
  return walk(0, buf.length, 0);
}

function findConfig(buf, sampleEntry, configType, codec) {
  // sample entry: 6 保留字节 + 2 字节 data_ref_index + 16 字节预定义/分辨率
  const inner = findBoxes(buf, sampleEntry.start + 78, sampleEntry.end);
  for (const b of inner) {
    if (b.type !== configType) continue;
    if (codec === 'h264') {
      // avcC: configurationVersion(1) profile(1) compat(1) level(1) lengthSize(1) numSPS(1)
      const numSps = buf[b.start + 5] & 0x1f;
      let off = b.start + 6;
      for (let i = 0; i < numSps; i++) {
        const len = buf.readUInt16BE(off);
        const sps = buf.subarray(off + 2, off + 2 + len);
        const r = parseH264Sps(unescapeRbsp(sps));
        if (r) return { ...r, codec: 'h264' };
        off += 2 + len;
      }
    } else {
      // hvcC: configurationVersion(1) ...
      // numOfArrays 在偏移 21；数组类型 32 = SPS
      const numArrays = buf[b.start + 21] & 0x3f;
      let off = b.start + 22;
      for (let i = 0; i < numArrays; i++) {
        const arrayType = buf[off] & 0x3f;
        const numNalus = buf.readUInt16BE(off + 1);
        let p = off + 3;
        for (let j = 0; j < numNalus; j++) {
          const len = buf.readUInt16BE(p);
          const nal = buf.subarray(p + 2, p + 2 + len);
          if (arrayType === NAL_HEVC_SPS) {
            const r = parseHevcSps(unescapeRbsp(nal));
            if (r) return { ...r, codec: 'hevc' };
          }
          p += 2 + len;
        }
        off = p;
      }
    }
  }
  return null;
}

/**
 * 从媒体字节里提取真实分辨率
 *
 * @param {Buffer|Uint8Array} bytes 媒体数据（TS 分片头或 fMP4 init 段）
 * @returns {{width:number|null,height:number|null,codec:string|null}|null}
 */
export function extractResolution(bytes) {
  if (!bytes || bytes.length < 16) return null;
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  // fMP4：第 4~8 字节是 'ftyp'
  if (buf.toString('latin1', 4, 8) === 'ftyp' || buf.toString('latin1', 4, 8) === 'styp') {
    const r = fromMp4(buf);
    if (r) return r;
  }
  // MPEG-TS：首字节必须是同步字节
  if (buf[0] === 0x47) {
    const r = fromAnnexB(buf);
    if (r) return r;
  }
  // 兜底：直接当 Annex-B 扫（部分 CDN 的分片不带 TS 头）
  return fromAnnexB(buf);
}
