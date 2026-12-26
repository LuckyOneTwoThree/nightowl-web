/**
 * hls.js 多码率档位 → 界面清晰度控件的数据映射
 *
 * 为什么要单独抽出来：
 *   1) Player.jsx 里是 React 组件内的回调，离线测试无法直接断言；
 *      抽成纯函数后可以像 line-probe 一样用 node 直接跑测试。
 *   2) 「自动档」的语义必须和 hls.js 对齐 —— hls.js 用 currentLevel = -1 表示
 *      交给 ABR 自适应。如果这里用别的约定（例如 null），界面上的选中态
 *      会和实际播放档位不一致（表现为「选了 1080p 其实在播 720p」）。
 *
 * 约定：
 *   · 档位按分辨率从高到低排序（hls.js 的 levels 数组本身是按 bitrate 升序的，
 *     而用户看的是「清晰度」，1080p 应该排在 720p 前面）。
 *   · height 缺失的档位排在有分辨率的档位之后，但不被丢弃。
 *   · active = -1 表示「自动」。
 */

/** 排序用的分辨率权重；缺失分辨率的档位按最低分辨率算 */
function levelSortKey(lvl) {
  const h = Number.isFinite(lvl?.height) ? lvl.height : 0;
  const b = Number.isFinite(lvl?.bitrate) ? lvl.bitrate : 0;
  return h * 1e6 + b;
}

/**
 * 把 hls.js 的 level 列表转成界面用的档位数组
 *
 * @param {Array} hlsLevels hls.js 的 hls.levels
 * @returns {Array<{index:number,height:number|null,width:number|null,bitrate:number|null,label:string}>}
 */
export function describeHlsLevels(hlsLevels) {
  if (!Array.isArray(hlsLevels) || hlsLevels.length === 0) return [];
  return hlsLevels
    .map((lvl, index) => {
      const height = Number.isFinite(lvl?.height) ? lvl.height : null;
      const width = Number.isFinite(lvl?.width) ? lvl.width : null;
      const bitrate = Number.isFinite(lvl?.bitrate) ? lvl.bitrate : null;
      return {
        index,
        height,
        width,
        bitrate,
        label: buildLabel(height, bitrate)
      };
    })
    .sort((a, b) => levelSortKey(b) - levelSortKey(a));
}

/**
 * 档位显示文案：优先用分辨率，其次码率
 *
 * ⚠️ 单位：hls.js 的 level.bitrate 单位是 **bit/s**（不是 kbps、也不是 bps），
 *    除以 1e6 才是 Mbps。除以 1000 会把 6 Mbps 显示成「6000.0M」。
 */
function buildLabel(height, bitrate) {
  if (height) {
    const mbps = bitrate ? ` · ${(bitrate / 1e6).toFixed(1)}M` : '';
    return `${height}p${mbps}`;
  }
  if (bitrate) return `${(bitrate / 1e6).toFixed(1)}M`;
  return '未知';
}

/**
 * 求当前生效的档位序号
 *
 * @param {object} hls hls.js 实例
 * @returns {number} 档位 index；-1 表示「自动」
 */
export function currentHlsLevelIndex(hls) {
  if (!hls) return -1;
  // autoLevelEnabled 为真时 hls.currentLevel 仍是具体档位，
  // 但用户视角是「自动」，所以这里统一折成 -1
  if (hls.autoLevelEnabled) return -1;
  const idx = hls.currentLevel;
  return Number.isInteger(idx) && idx >= 0 ? idx : -1;
}
