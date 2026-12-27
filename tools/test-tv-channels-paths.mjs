/**
 * 保底频道配置落点测试（离线）
 *
 * 守住 v0.3.0 发版前发现的真问题：
 *   server/tv-channels.local.json 既不入 git，又被 electron-builder 排除在安装包外，
 *   而服务端 ROOT 指向 app bundle —— 安装版永远读不到配置，「官方直达」恒为空，
 *   并且 DMG 覆盖安装整包替换会把仓库里那份一起换掉。
 *
 * 这里锁住四件事：
 *   ① 落点优先级（显式 → 注入 → 已安装的 userData → 仓库）；
 *   ② M3U 基准目录随落点走，且仍拒绝越界路径；
 *   ③ 桌面应用首次运行会写出空模板（但**不写**占位直链的假线路）；
 *   ④ 已存在的配置绝不被覆盖（用户手工改过的内容不能丢）。
 *
 * ⚠️ 路径期望值一律用 resolve() 构造，不能硬编码 '/tmp/xx' 这类 POSIX 串：
 *    Windows 上 resolve('/tmp/xx') 是 'C:\tmp\xx'，硬编码断言在 Windows runner 上必红
 *    （发版工作流的 Windows job 会跑本测试）。
 *
 * 运行：node tools/test-tv-channels-paths.mjs
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
  APP_DIR_NAME,
  TV_CHANNELS_FILENAME,
  defaultUserDataDir,
  emptyConfigTemplate,
  ensureTvChannelsFile,
  tvChannelsConfigTarget
} from '../server/tv-channels-paths.js';
import { createTvChannelsLoader, loadTvChannelsFrom, resolveM3uPath } from '../server/scraper.js';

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

const tmpRoot = mkdtempSync(resolve(tmpdir(), 'nightowl-tvpaths-'));
const cleanup = () => rmSync(tmpRoot, { recursive: true, force: true });

/** 假仓库根与假目录（用 resolve 构造，保证跨平台一致） */
const FAKE_REPO = resolve('/repo');
const FAKE_TMP_DIR = resolve('/tmp/xx');
const FAKE_TMP_FILE = resolve(FAKE_TMP_DIR, TV_CHANNELS_FILENAME);
const FAKE_USER_DATA = resolve('/Users/x/Library/Application Support/NightOwl Terrace');

console.log('保底频道配置落点测试');
console.log('');

console.log('一、落点优先级');

{
  // ① 显式指定文件
  const t = tvChannelsConfigTarget({ explicit: FAKE_TMP_FILE, repoRoot: FAKE_REPO });
  ok('★ 显式指定文件：直接用它', t.source === 'explicit' && t.configPath === FAKE_TMP_FILE, JSON.stringify(t));
}

{
  // ① 显式指定目录 → 补上文件名
  const t = tvChannelsConfigTarget({ explicit: FAKE_TMP_DIR, repoRoot: FAKE_REPO });
  ok('★ 显式指定目录：补上文件名', t.configPath === FAKE_TMP_FILE, t.configPath);
}

{
  // ① 显式指定相对路径 → 相对仓库根解析
  const t = tvChannelsConfigTarget({ explicit: 'server/tv-channels.local.json', repoRoot: FAKE_REPO });
  ok(
    '★ 显式指定相对路径：相对仓库根',
    t.configPath === resolve(FAKE_REPO, 'server', TV_CHANNELS_FILENAME),
    t.configPath
  );
}

{
  // ② 桌面应用注入 → userData，且 M3U 基准 = userData
  const t = tvChannelsConfigTarget({ env: { NIGHTOWL_USER_DATA: FAKE_USER_DATA }, repoRoot: FAKE_REPO });
  ok('★ 注入 userData：读应用目录', t.source === 'env' && t.configPath.endsWith(TV_CHANNELS_FILENAME), JSON.stringify(t));
  ok('★ 注入 userData：M3U 基准同在 userData', t.root === FAKE_USER_DATA, t.root);
}

{
  // ③ 平台默认 userData 目录已存在 → 认定为「装过桌面版」
  const home = resolve(tmpRoot, 'home');
  const appDir = resolve(home, 'Library', 'Application Support', APP_DIR_NAME);
  mkdirSync(appDir, { recursive: true });
  const t = tvChannelsConfigTarget({ env: {}, repoRoot: FAKE_REPO, homeDir: home, platform: 'darwin' });
  ok('★ 默认 userData 目录存在：认安装版那份', t.source === 'app' && t.configPath.startsWith(appDir), JSON.stringify(t));
}

{
  // ④ 兜底 → 仓库
  const home = resolve(tmpRoot, 'home-empty');
  const t = tvChannelsConfigTarget({ env: {}, repoRoot: FAKE_REPO, homeDir: home, platform: 'darwin' });
  ok(
    '★ 兜底落回仓库',
    t.source === 'repo' && t.configPath === resolve(FAKE_REPO, 'server', TV_CHANNELS_FILENAME),
    JSON.stringify(t)
  );
}

{
  // 显式指定仓库内的文件 → M3U 基准仍是仓库根（既有 "server/xxx.m3u" 写法不能失效）
  const t = tvChannelsConfigTarget({ explicit: resolve(FAKE_REPO, 'server', TV_CHANNELS_FILENAME), repoRoot: FAKE_REPO });
  ok('★ 仓库内配置：M3U 基准仍是仓库根', t.root === FAKE_REPO, t.root);
}

console.log('');
console.log('二、平台默认目录');

{
  const mac = defaultUserDataDir({ homeDir: resolve('/Users/x'), platform: 'darwin' });
  ok(
    '★ macOS：Library/Application Support/<App>',
    mac === resolve(resolve('/Users/x'), 'Library', 'Application Support', APP_DIR_NAME),
    mac
  );
  const winAppData = resolve('C:\\Users\\x\\AppData\\Roaming');
  const win = defaultUserDataDir({ appData: winAppData, platform: 'win32' });
  ok('★ Windows：%APPDATA%\\<App>', win === resolve(winAppData, APP_DIR_NAME), win);
  ok('★ 其它平台：不臆测', defaultUserDataDir({ platform: 'linux' }) === null);
}

console.log('');
console.log('三、M3U 基准与越界防护');

{
  const root = resolve(tmpRoot, 'root');
  ok('★ 基准目录内的相对路径可解析', resolveM3uPath('server/x.m3u', root) === resolve(root, 'server/x.m3u'));
  ok('★ 越界路径被拒绝', resolveM3uPath('../../etc/passwd', root) === null);
  ok('★ 绝对路径越界被拒绝', resolveM3uPath(resolve('/etc/passwd'), root) === null);
}

console.log('');
console.log('四、首次运行写模板');

{
  const dir = resolve(tmpRoot, 'seed');
  const cfg = resolve(dir, TV_CHANNELS_FILENAME);
  const r = ensureTvChannelsFile(cfg);
  ok('★ 缺失时写出模板', r.created === true && existsSync(cfg));
  const parsed = JSON.parse(readFileSync(cfg, 'utf8'));
  ok('★ 模板 channels 为空（不塞占位直链的假线路）', Array.isArray(parsed.channels) && parsed.channels.length === 0, JSON.stringify(parsed.channels));
  ok('★ 模板带说明', Array.isArray(parsed._readme) && parsed._readme.length > 0);

  // 再调一次不得覆盖（用户改过的内容不能丢）
  writeFileSync(cfg, JSON.stringify({ channels: [{ id: 'x', name: 'y', url: 'http://z/1.m3u8' }] }), 'utf8');
  const r2 = ensureTvChannelsFile(cfg);
  ok('★ 已存在则不覆盖', r2.created === false);
  ok('★ 已存在的内容保持原样', JSON.parse(readFileSync(cfg, 'utf8')).channels.length === 1);
}

{
  ok('★ emptyConfigTemplate 不含任何 url 字段', !JSON.stringify(emptyConfigTemplate()).includes('http'));
}

console.log('');
console.log('五、服务端读取');

{
  const dir = resolve(tmpRoot, 'read');
  mkdirSync(dir, { recursive: true });
  const cfg = resolve(dir, TV_CHANNELS_FILENAME);
  writeFileSync(cfg, JSON.stringify({ channels: [{ id: 'a', name: 'A', url: 'http://h/1.m3u8', kind: 'm3u8', isDirect: true, tag: 'A' }] }), 'utf8');
  const list = loadTvChannelsFrom(cfg, dir);
  ok('★ 从指定路径读到频道', list.length === 1 && list[0].id === 'a', JSON.stringify(list));
  ok('★ 路径不存在时降级为空数组', loadTvChannelsFrom(resolve(dir, 'nope.json'), dir).length === 0);
}

{
  // loader 在桌面应用模式下：配置缺失 → 自动写模板 → 读到 0 条（而不是抛错）
  const dir = resolve(tmpRoot, 'loader');
  mkdirSync(dir, { recursive: true });
  const cfg = resolve(dir, TV_CHANNELS_FILENAME);
  const loader = createTvChannelsLoader(cfg, dir);
  const list = loader();
  ok('★ loader 读不到配置时返回空数组', Array.isArray(list) && list.length === 0);
}

cleanup();

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
