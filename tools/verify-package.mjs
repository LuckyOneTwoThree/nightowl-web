/**
 * 打包产物自检（跨平台：本地 Mac 与 CI 共用同一份逻辑）
 *
 * 用法：node tools/verify-package.mjs [产物 resources/app 目录]
 *       不传参数时自动探测 release/ 下的 win-unpacked / win-arm64-unpacked。
 *
 * 背景：这套检查最初写成 CI 里的 pwsh —— 开发环境是 Mac 就永远执行不到，
 * 于是「自检自己写错」这种问题在本地根本发现不了（真实发生过：
 * 断言清单里误写了打包输入 build/，CI 上才失败）。
 * 移植成 node 脚本后，本地 electron-builder --dir 打包即可验证同一份逻辑。
 *
 * 检查两道：
 *   ① 相对 import 扫描 —— 逐一解析产物内 server / electron / src/core 模块的相对
 *      import，断言目标文件存在。曾抓到「scores.js → ../src/core/engine.js 未打包」。
 *      ⚠️ src/core 必须纳入扫描：它是运行时代码（server/scores.js、
 *         server/data-store.js 直接 import engine.js，engine → narrative → owl →
 *         stats 整条链都在 src/core 内），不扫则 engine.js 若引用未打包模块时
 *         安装版运行时崩、自检仍全绿。
 *   ② 关键运行时文件断言（src/core、src/data、dist、build/icon.png）。
 *      注意 build/icon.ico 是打包输入（生成 exe 图标），不在产物内，
 *      断言的是仓库根存在该文件；icon.png 是窗口/通知图标，必须进产物。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const STATIC = ARGS.includes('--static');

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

function finish() {
  console.log('');
  console.log('────────────────────────────────────────────────────');
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail > 0) {
    failures.forEach(f => console.log('  · ' + f));
    process.exit(1);
  }
}

/* ---------- 静态模式：不依赖 electron-builder 产物，PR CI 可跑 ---------- */
function matchFilesPattern(rel, pattern) {
  const p = pattern.replace(/^\.\//, '');
  if (p.endsWith('/**/*')) {
    const dir = p.slice(0, -5);
    return rel === dir || rel.startsWith(`${dir}/`);
  }
  if (p.endsWith('/**')) {
    const dir = p.slice(0, -3);
    return rel === dir || rel.startsWith(`${dir}/`);
  }
  if (p.includes('*')) {
    const escaped = p
      .split('*')
      .map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*');
    return new RegExp(`^${escaped}$`).test(rel);
  }
  return rel === p;
}

function isIncludedInBuildFiles(rel, files) {
  let included = false;
  for (const raw of files || []) {
    const neg = String(raw).startsWith('!');
    const pat = neg ? String(raw).slice(1) : String(raw);
    if (matchFilesPattern(rel, pat)) included = !neg;
  }
  return included;
}

if (STATIC) {
  console.log('打包自检（静态模式：源码相对 import + build.files 覆盖 + 敏感文件排除）');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const buildFiles = pkg.build?.files || [];

  console.log('');
  console.log('一、相对 import 可解析性（仓库源码 server + electron + src/core）');
  const scanTargets = [];
  const pushJs = dir => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) pushJs(p);
      else if (f.name.endsWith('.js') || f.name.endsWith('.mjs')) scanTargets.push(p);
    }
  };
  pushJs(join(ROOT, 'server'));
  pushJs(join(ROOT, 'src', 'core'));
  if (existsSync(join(ROOT, 'electron'))) {
    for (const f of readdirSync(join(ROOT, 'electron'))) {
      if (f.endsWith('.cjs') || f.endsWith('.mjs')) scanTargets.push(join(ROOT, 'electron', f));
    }
  }
  ok(`扫描模块数 ${scanTargets.length}`, scanTargets.length >= 16, '过少说明扫描范围失效');
  const missing = [];
  for (const file of scanTargets) {
    const text = readFileSync(file, 'utf8');
    const refs = [
      ...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g),
      ...text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g),
      ...text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)
    ].map(m => m[1]);
    for (const rel of refs) {
      const target = resolve(dirname(file), rel);
      if (!existsSync(target)) missing.push(`${file.replace(ROOT, '.')} → ${rel}`);
    }
  }
  ok('★ 所有相对 import 目标存在（0 缺失）', missing.length === 0,
    missing.slice(0, 6).join('；') + (missing.length > 6 ? ` … 共 ${missing.length}` : ''));

  console.log('');
  console.log('二、build.files 覆盖关键运行时文件');
  const required = [
    'electron/main.cjs',
    'electron/preload.cjs',
    'src/core/engine.js',
    'src/core/media.js',
    'src/data/fixtures.json',
    'src/data/fixtures-meta.json',
    'src/data/teams.json',
    'server/rules.json',
    'server/scraper-alias.json',
    'server/espn-alias.json',
    'build/icon.png',
    'package.json'
  ];
  for (const f of required) {
    ok(`${f} 存在且被 build.files 覆盖`,
      existsSync(join(ROOT, f)) && isIncludedInBuildFiles(f, buildFiles),
      existsSync(join(ROOT, f)) ? '未被 build.files 覆盖' : '仓库中不存在');
  }
  ok('build/icon.ico（exe 图标源）存在', existsSync(join(ROOT, 'build', 'icon.ico')));
  ok('electron-updater 仍是生产依赖',
    Boolean(pkg.dependencies?.['electron-updater']), JSON.stringify(pkg.dependencies || {}));

  console.log('');
  console.log('三、本地敏感文件不得进入产物');
  ok('server/*.local.json 被 build.files 排除',
    !isIncludedInBuildFiles('server/tv-channels.local.json', buildFiles));
  ok('server 嵌套目录 *.local.json 同样被 build.files 排除',
    !isIncludedInBuildFiles('server/nested/tv-channels.local.json', buildFiles));
  ok('server/cache/** 被 build.files 排除',
    !isIncludedInBuildFiles('server/cache/user-data/fixtures.json', buildFiles));

  console.log('');
  console.log('四、构建产物（若已执行 npm run build）');
  if (existsSync(join(ROOT, 'dist'))) {
    ok('dist/index.html 存在', existsSync(join(ROOT, 'dist', 'index.html')));
    const assets = join(ROOT, 'dist', 'assets');
    const hasChunks =
      existsSync(assets) &&
      readdirSync(assets).some(f => f.startsWith('index-') && (f.endsWith('.js') || f.endsWith('.css')));
    ok('dist chunk（index-*.js / *.css）', hasChunks);
  } else {
    console.log('  （dist 尚未构建，跳过产物断言；CI 在 npm run build 之后执行本步骤）');
  }

  finish();
  process.exit(0);
}

let appDir = ARGS.find(a => !a.startsWith('--'));
if (!appDir) {
  const candidates = [
    'release/win-unpacked/resources/app',
    'release/win-arm64-unpacked/resources/app',
    'release/linux-unpacked/resources/app'
  ];
  appDir = candidates.map(c => resolve(ROOT, c)).find(existsSync);
}
if (!appDir || !existsSync(appDir)) {
  console.error('✗ 未找到打包产物目录。先执行：npx electron-builder --win --dir --publish never');
  process.exit(1);
}
appDir = resolve(appDir);
console.log(`产物: ${appDir.replace(ROOT, '.')}`);

/* ---------- ① 相对 import 扫描 ---------- */
console.log('');
console.log('一、相对 import 可解析性（server + electron + src/core 全模块）');

const scanTargets = [];
const pushJs = dir => {
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) pushJs(p);
    else if (f.name.endsWith('.js') || f.name.endsWith('.mjs')) scanTargets.push(p);
  }
};
pushJs(join(appDir, 'server'));
pushJs(join(appDir, 'src', 'core'));
if (existsSync(join(appDir, 'electron'))) {
  for (const f of readdirSync(join(appDir, 'electron'))) {
    if (f.endsWith('.cjs') || f.endsWith('.mjs')) scanTargets.push(join(appDir, 'electron', f));
  }
}
ok(`扫描模块数 ${scanTargets.length}`, scanTargets.length >= 16, '过少说明 server/electron/src.core 未完整打包');

const missing = [];
for (const file of scanTargets) {
  const text = readFileSync(file, 'utf8');
  // 覆盖单/双引号的 from "..." 与 import("...")，以及 .cjs 里的 require('...')
  // （此前只认单引号 from，双引号写法与裸 require 对检查不可见）
  const refs = [
    ...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g),
    ...text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g),
    ...text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)
  ].map(m => m[1]);
  for (const rel of refs) {
    const target = resolve(dirname(file), rel);
    if (!existsSync(target)) {
      missing.push(`${file.replace(appDir, '.')} → ${rel}`);
    }
  }
}
ok('★ 所有相对 import 目标存在（0 缺失）', missing.length === 0,
  missing.slice(0, 6).join('；') + (missing.length > 6 ? ` … 共 ${missing.length}` : ''));

/* ---------- ② 关键运行时文件 ---------- */
console.log('');
console.log('二、关键运行时文件');
for (const f of [
  'src/core/engine.js',      // scores.js（保鲜）运行时依赖算法引擎 —— 曾整个目录漏打包
  'src/core/media.js',
  'src/data/fixtures.json',
  'src/data/fixtures-meta.json', // 赛季章：缺了它，跨赛季合并退化成"当同赛季"，上季比分灌进新赛季
  'src/data/teams.json',
  'server/rules.json',
  'server/scraper-alias.json',
  'server/espn-alias.json',
  'build/icon.png',          // 窗口与两处更新通知图标 —— files 清单曾漏掉，安装版图标失效
  'dist/index.html'
]) {
  ok(f, existsSync(join(appDir, f)));
}
// dist chunk 是带 hash 的（index-XXXX.js），按前缀扫描
const assets = join(appDir, 'dist', 'assets');
const hasChunks =
  existsSync(assets) &&
  readdirSync(assets).some(f => f.startsWith('index-') && (f.endsWith('.js') || f.endsWith('.css')));
ok('dist chunk（index-*.js / *.css）', hasChunks);

/* ---------- ②b 本地敏感文件不得进入产物 ---------- */
// `files: ["server/**/*"]` 会连本地运行时文件一起带走：
// tv-channels.local.json 含会话级签名与个人标识，server/cache 是保鲜写出的用户数据。
// .gitignore 只约束 git，electron-builder 不读它 —— 必须在这里显式挡住。
console.log('');
console.log('二·二、本地敏感文件（不得进入产物）');
const serverDir = join(appDir, 'server');
const findLocalJsonFiles = dir => {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) out.push(...findLocalJsonFiles(p));
    else if (f.isFile() && f.name.endsWith('.local.json')) out.push(p);
  }
  return out;
};
/**
 * 相对产物根的路径，统一用正斜杠
 *
 * 为什么不用字符串 replace 去掉前缀：
 *   Windows 上 join 出来的是反斜杠路径，`p.replace(`${appDir}/`, '')` 根本匹配不上，
 *   于是一长串本机绝对路径被原样打印出来（既难看又像泄露本机路径），
 *   跨平台的断言更没法写 —— v0.3.0 发版时 Windows job 就是这么红的。
 */
const relPosix = p => relative(appDir, p).split(sep).join('/');
const localJsonFiles = findLocalJsonFiles(serverDir).map(relPosix);
ok('产物不含 *.local.json（递归检查 server/，含嵌套目录）', localJsonFiles.length === 0, localJsonFiles.join('、'));
ok('产物不含 server/cache（运行时数据）', !existsSync(join(serverDir, 'cache')));
// 运行时 bare 依赖：electron-updater 是唯一 prod 依赖，误移 devDeps 时更新会静默失效
// （main.cjs 加载失败仅 console.warn），相对 import 扫描抓不到这种缺失
ok('产物含 node_modules/electron-updater（运行时更新依赖）',
  existsSync(join(appDir, 'node_modules', 'electron-updater')));

/* ---------- ③ 打包输入（在仓库根，不在产物内） ---------- */
console.log('');
console.log('三、打包输入（仓库根）');
ok('build/icon.ico（exe 图标源）', existsSync(join(ROOT, 'build', 'icon.ico')));

/* ---------- 结果 ---------- */
console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) {
  failures.forEach(f => console.log('  · ' + f));
  process.exit(1);
}
