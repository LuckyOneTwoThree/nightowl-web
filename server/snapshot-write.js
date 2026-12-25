/**
 * 内置快照写盘纪律（sync-scores / repair-snapshot-* 共用）
 *
 * 为什么必须集中在这里：
 *   fixtures-meta.json 的 rev 是全局修订时刻，用户侧 mergeFixtures 用
 *   「内置 rev vs 用户字段写入时刻」裁决谁新听谁的。只要 rev 被推进，
 *   所有早于新 rev 的用户字段都会被内置旧值覆盖 —— 哪怕本轮根本没拿到补丁、
 *   上游部分失败、被时间预算截断，或只同步了部分月份/数据源。
 *   因此「写盘 + 推进 rev」必须同时满足：有真实改动、本轮完整成功、非局部同步。
 */

import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';

/**
 * 本轮是否允许写盘并推进内置 rev。
 *
 * @param {object} opts
 * @param {number} opts.changed 实际改动场次数
 * @param {boolean} [opts.attempted=true] 本轮是否真的发出过上游请求
 * @param {Array} [opts.errors=[]] 上游请求失败列表
 * @param {boolean} [opts.truncated=false] 是否因时间预算被截断
 * @param {boolean} [opts.partial=false] 是否为局部同步（--months / --sources）
 */
export function canAdvanceSnapshot({
  changed = 0,
  attempted = true,
  errors = [],
  truncated = false,
  partial = false
} = {}) {
  if (!(Number(changed) > 0)) return false;
  if (attempted === false) return false;
  if (Array.isArray(errors) && errors.length > 0) return false;
  if (truncated) return false;
  if (partial) return false;
  return true;
}

/**
 * 原子写 JSON：临时文件 + rename，写后读回校验可解析。
 * 任何一步失败都抛错，并清理临时文件，绝不留下半截文件。
 *
 * @param {string} filePath
 * @param {any} value
 * @param {{ pretty?: boolean, trailingNewline?: boolean }} [opts]
 */
export function writeJsonAtomic(filePath, value, { pretty = false, trailingNewline = false } = {}) {
  const body = `${JSON.stringify(value, null, pretty ? 2 : 0)}${trailingNewline ? '\n' : ''}`;
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, filePath);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed === null || parsed === undefined) {
      throw new Error('写后校验失败：JSON 内容为空');
    }
    return parsed;
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 临时文件可能已被 rename 或从未创建 */
    }
    throw err;
  }
}
