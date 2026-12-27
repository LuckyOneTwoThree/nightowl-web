/**
 * 共享层校验的跨平台性测试（离线）
 *
 * 守住 v0.3.0 发版时踩到的坑：
 *   发版工作流的 Windows job 里 `npm run test:all` → verify:shared 报
 *     - drift: src/data/crests.ts（与 public/crests 不一致，请运行 npm run sync:crests）
 *   而同一份代码在 ubuntu 的 ci job 与本地 mac 上全绿。
 *
 *   根因：Windows runner 的 git checkout 默认把 LF 转成 CRLF（core.autocrlf=true），
 *   「运行时重算出来的内容」与「checkout 回来的文件」字节不同 —— 内容其实一样，
 *   却被字节比对判成 drift。只有发版 job 跑在 Windows 上，所以这个洞之前没人踩到。
 *
 * 这里锁住两件事：
 *   ① 换行符不同（CRLF）不该被判成漂移；
 *   ② 真实的内容差异仍然必须被抓出来（不能因为归一化而放水）。
 *
 * ⚠️ 测试会临时改写仓库文件，finally 里用**原始字节**还原 ——
 *    重新生成 LF 会在 Windows 上留下与仓库 blob 不一致的工作区。
 *
 * 运行：node tools/test-shared-eol.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VERIFY = resolve(ROOT, 'mobile/scripts/verify-shared.mjs');

/** 文件 → CRLF 字节 */
function toCrlf(buf) {
  return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
}

/** 跑一遍 verify:shared，返回是否通过（不抛，失败也拿到输出） */
function runVerify() {
  try {
    execFileSync(process.execPath, [VERIFY], { cwd: ROOT, stdio: 'pipe' });
    return { ok: true, output: '' };
  } catch (err) {
    return {
      ok: false,
      output: `${err.stdout || ''}${err.stderr || ''}`.trim()
    };
  }
}

/** 临时改写一个文件，callback 返回后用原始字节还原 */
function withPatchedFile(relPath, patch, fn) {
  const abs = resolve(ROOT, relPath);
  const original = readFileSync(abs);
  try {
    writeFileSync(abs, patch(original));
    return fn();
  } finally {
    writeFileSync(abs, original);
  }
}

console.log('共享层校验跨平台性测试');
console.log('');

const crestsPath = 'mobile/src/data/crests.ts';
const sharedModulePath = 'mobile/src/shared/core/line-memory.js';

console.log('一、换行符不同不该判成漂移');

{
  const r = withPatchedFile(crestsPath, toCrlf, runVerify);
  ok('★ crests.ts 为 CRLF 时校验仍通过', r.ok, r.output.slice(0, 300));
}

{
  const r = withPatchedFile(sharedModulePath, toCrlf, runVerify);
  ok('★ 共享层模块为 CRLF 时校验仍通过', r.ok, r.output.slice(0, 300));
}

console.log('');
console.log('二、真实漂移仍要被抓出来');

{
  const r = withPatchedFile(
    crestsPath,
    buf => Buffer.from(`${buf.toString('utf8')}\n// 故意改坏\n`, 'utf8'),
    runVerify
  );
  ok('★ 内容真变了：校验必须失败', !r.ok, r.output.slice(0, 300));
}

{
  const r = withPatchedFile(
    sharedModulePath,
    buf => Buffer.from(`${buf.toString('utf8')}\n// 故意改坏\n`, 'utf8'),
    runVerify
  );
  ok('★ 共享层内容真变了：校验必须失败', !r.ok, r.output.slice(0, 300));
}

console.log('');
console.log('三、还原后校验仍通过');

{
  const r = runVerify();
  ok('★ 还原后校验通过', r.ok, r.output.slice(0, 300));
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
