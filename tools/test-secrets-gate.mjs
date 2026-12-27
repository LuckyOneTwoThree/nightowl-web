/**
 * 隐私门禁回归测试（离线）
 *
 * 守住 P2-3 的三处盲区：
 *   1. .gitleaks.toml 官方域名 allowlist 不得放行带签名/个人参数的 URL；
 *   2. check-secrets 必须扫描 .env / 无扩展名 / 短行 / build / spike；
 *   3. verify-package 必须递归检查 server/ 下嵌套的 *.local.json。
 *
 * 运行：node tools/test-secrets-gate.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const CHECK_SECRETS = join(ROOT, 'tools/check-secrets.mjs');
const VERIFY_PACKAGE = join(ROOT, 'tools/verify-package.mjs');
// 测试夹具里的假 URL 拆开拼接，避免本文件自身触发 check-secrets 的签名直链规则
const SIGNED_URL = `http://abcdefghij?${'SecurityKey'}=12345678`;
const USERID_URL = `http://abcdefghij?${'userid'}=123456`;

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✅ ${name}`);
}

function makeTempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'nightowl-secrets-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      build: {
        files: [
          'server/**/*',
          '!server/*.local.json',
          '!server/**/*.local.json',
          '!server/cache/**'
        ]
      }
    })
  );
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function runCheckSecrets(root) {
  const r = spawnSync(NODE, [CHECK_SECRETS], {
    env: { ...process.env, NIGHTOWL_SECRETS_ROOT: root },
    encoding: 'utf8'
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function withTempRoot(fn) {
  const dir = makeTempRoot();
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('隐私门禁回归测试');
console.log('');

await check('干净临时工作区通过 check-secrets', () => {
  withTempRoot(dir => {
    const r = runCheckSecrets(dir);
    assert.equal(r.status, 0, r.out);
  });
});

await check('★ check-secrets 扫描 .env 中的签名直链', () => {
  withTempRoot(dir => {
    writeFileSync(join(dir, '.env'), `LIVE_URL=${SIGNED_URL}\n`);
    const r = runCheckSecrets(dir);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /\.env/);
  });
});

await check('★ check-secrets 扫描无扩展名文件', () => {
  withTempRoot(dir => {
    writeFileSync(join(dir, 'secret'), `${SIGNED_URL}\n`);
    const r = runCheckSecrets(dir);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /secret/);
  });
});

await check('★ check-secrets 不再跳过短行（<40 字符）', () => {
  withTempRoot(dir => {
    const line = SIGNED_URL;
    assert.ok(line.length < 40);
    writeFileSync(join(dir, 'short.txt'), `${line}\n`);
    const r = runCheckSecrets(dir);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /short\.txt/);
  });
});

await check('★ check-secrets 扫描 build/ 与 spike/ 目录', () => {
  withTempRoot(dir => {
    mkdirSync(join(dir, 'build'), { recursive: true });
    mkdirSync(join(dir, 'spike'), { recursive: true });
    writeFileSync(join(dir, 'build', 'leak.js'), `${SIGNED_URL}\n`);
    writeFileSync(join(dir, 'spike', 'leak.mjs'), `${USERID_URL}\n`);
    const r = runCheckSecrets(dir);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /build\/leak\.js/);
    assert.match(r.out, /spike\/leak\.mjs/);
  });
});

await check('★ gitleaks 官方域名 allowlist 只放行公开 URL，不放行签名/个人参数', () => {
  const toml = readFileSync(join(ROOT, '.gitleaks.toml'), 'utf8');
  const line = toml.split('\n').find(l => l.includes('miguvideo') && l.includes("'''"));
  assert.ok(line, '未找到官方域名 allowlist 正则');
  const pattern = /'''(.+)'''/.exec(line)?.[1];
  assert.ok(pattern, `无法解析正则：${line}`);
  const re = new RegExp(pattern);
  assert.equal(re.test('https://www.miguvideo.com/'), true);
  assert.equal(re.test('https://www.miguvideo.com/mgs/website/prd/search.html?keyword={q}'), true);
  assert.equal(re.test('https://www.qq.com/'), true);
  const signedOfficial = `https://www.miguvideo.com/live?${'SecurityKey'}=abcdef123456`;
  const encryptedOfficial = `https://www.miguvideo.com/live?${'encrypt'}=abcdef123456`;
  const useridOfficial = `https://www.qq.com/live?${'userid'}=123456`;
  assert.equal(re.test(signedOfficial), false);
  assert.equal(re.test(encryptedOfficial), false);
  assert.equal(re.test(useridOfficial), false);
});

await check('★ verify-package 递归检查 server/ 嵌套 *.local.json', () => {
  const appDir = mkdtempSync(join(tmpdir(), 'nightowl-pkg-'));
  try {
    const files = [
      'server/rules.json',
      'server/scraper-alias.json',
      'server/espn-alias.json',
      'src/core/engine.js',
      'src/core/media.js',
      'src/data/fixtures.json',
      'src/data/fixtures-meta.json',
      'src/data/teams.json',
      'build/icon.png',
      'dist/index.html',
      'dist/assets/index-abc.js',
      'node_modules/electron-updater/package.json',
      'electron/main.cjs',
      'electron/preload.cjs'
    ];
    for (let i = 0; i < 12; i++) files.push(`server/mod${i}.js`);
    for (const f of files) {
      const p = join(appDir, f);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.endsWith('.json') ? '{}' : '// stub\n');
    }
    const nested = join(appDir, 'server', 'nested', 'secret.local.json');
    mkdirSync(dirname(nested), { recursive: true });
    writeFileSync(nested, '{}');

    const bad = spawnSync(NODE, [VERIFY_PACKAGE, appDir], { encoding: 'utf8' });
    assert.equal(bad.status, 1, `${bad.stdout}${bad.stderr}`);
    // 路径分隔符两种都放过：verify-package 统一输出正斜杠，
    // 但断言不该因为平台差异而误报（Windows runner 上就是靠这一条守住排除规则的）
    assert.match(`${bad.stdout}${bad.stderr}`, /server[/\\]nested[/\\]secret\.local\.json/);

    rmSync(nested);
    const good = spawnSync(NODE, [VERIFY_PACKAGE, appDir], { encoding: 'utf8' });
    assert.equal(good.status, 0, `${good.stdout}${good.stderr}`);
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});

await check('verify-package 静态模式通过（含嵌套本地文件排除断言）', () => {
  const r = spawnSync(NODE, [VERIFY_PACKAGE, '--static'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});

console.log(`[test:secrets-gate] ${passed} passed`);
