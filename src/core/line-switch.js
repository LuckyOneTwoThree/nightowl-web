/**
 * 直播断流自动换线（纯函数）
 *
 * 只处理“下一条直链是谁”和“还允许自动尝试几次”；
 * 真正的起播、时间轴保留、提示由 PlayerStage 负责。
 */

/**
 * 下一条可直链；当前线路不在直链列表时从第一条开始。
 *
 * 服务端探测到的死链（probeOk === false）直接跳过 —— 实测线路可用率仅 40%，
 * 自动换线若还去试死链，2 次机会全浪费在必然失败的地址上。
 * 探测超时（probeOk === null）不跳过：那只是慢网，不是确证死链。
 *
 * canPlay 是可选的额外过滤（默认放行）。用于「本机解不了这条线的编码」这类
 * 与线路本身无关、但同样起不了播的情况 —— 不加的话自动换线会又挑回同一条 HEVC。
 *
 * @param {Array} lines
 * @param {string} activeId
 * @param {(line:object)=>boolean} [canPlay]
 */
export function nextDirectLine(lines, activeId, canPlay = null) {
  const direct = (lines || []).filter(l => l.isDirect && l.url && l.probeOk !== false);
  const playable = canPlay ? direct.filter(l => canPlay(l)) : direct;
  if (!playable.length) return null;
  const idx = playable.findIndex(l => l.id === activeId);
  if (idx < 0) return playable[0];
  if (playable.length < 2) return null;
  return playable[(idx + 1) % playable.length];
}

/**
 * 自动起播挑哪条直链
 *
 * 与 nextDirectLine 不同，这里没有「当前线路」可参照，只回答第一次起播选谁：
 * 优先本机编码能播的线路（可播线路里再优先 probeOk === true），避免先选中
 * HEVC 直链再走一遍编码预检失败 → 600ms 后换线的无效起播。
 * 若所有直链本机都播不了，仍返回一条（优先探测可用的），让用户看到明确的编码错误提示。
 * 探测到的死链（probeOk === false）不选；没有可用直链返回 null。
 *
 * @param {Array} lines
 * @param {(line:object)=>boolean} [canPlay]
 */
export function pickAutoPlayLine(lines, canPlay = null) {
  const direct = (lines || []).filter(l => l.isDirect && l.url && l.probeOk !== false);
  if (!direct.length) return null;
  if (canPlay) {
    const playable = direct.filter(l => canPlay(l));
    if (playable.length) return playable.find(l => l.probeOk === true) || playable[0];
  }
  return direct.find(l => l.probeOk === true) || direct[0];
}

/**
 * @param {object} opts
 * @param {Array} opts.lines
 * @param {string} opts.activeId
 * @param {number} [opts.attempts]
 * @param {number} [opts.maxAttempts]
 * @param {(line:object)=>boolean} [opts.canPlay] 额外的可播过滤
 * @returns {{switch:boolean, line?:object, reason?:string}}
 */
export function autoSwitchDecision({ lines, activeId, attempts = 0, maxAttempts = 2, canPlay = null }) {
  if (attempts >= maxAttempts) return { switch: false, reason: 'exhausted' };
  const line = nextDirectLine(lines, activeId, canPlay);
  if (!line) return { switch: false, reason: 'no-alternative' };
  if (line.id === activeId) return { switch: false, reason: 'same-line' };
  return { switch: true, line, reason: 'next-line' };
}
