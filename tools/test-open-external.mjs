/**
 * 外链打开 · 浏览器回退与失败提示测试（离线）
 *
 * 守的是两件事：
 *   1. 浏览器回退不能用 features 里的 noopener（规范规定此时 window.open 恒返回 null，
 *      新标签页已打开却会误报「打不开」）；拿到窗口后必须断开 opener 防 tabnabbing。
 *   2. 真的被拦截或桌面桥返回 false 时，必须给出带恢复动作的错误提示。
 */
import { openExternal } from '../src/lib/openExternal.js';
import { dismissToast, getToast } from '../src/lib/toast.js';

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
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function installWindow(desktop, openImpl) {
  const calls = [];
  globalThis.window = {
    desktop,
    open(url, target, features) {
      calls.push({ url, target, features });
      return openImpl ? openImpl(url, target, features) : null;
    }
  };
  return calls;
}

console.log('外链打开测试');
console.log('');
console.log('一、浏览器回退');

let lastOpened = null;
let openCalls = installWindow(undefined, (url, target, features) => {
  // 按 HTML 规范模拟：features 含 noopener / noreferrer 时返回 null
  if (features && /(?:^|,)\s*(?:noopener|noreferrer)\b/i.test(features)) return null;
  lastOpened = { opener: globalThis.window };
  return lastOpened;
});

dismissToast();
const browserOk = await openExternal('https://example.com/a');
ok('新标签页打开成功返回 true', browserOk === true);
ok('成功时不弹错误提示', getToast() === null);
ok('确实调用了 window.open', openCalls.length === 1, `实际 ${openCalls.length}`);
ok('target 为 _blank', openCalls[0]?.target === '_blank');
ok('不把 noopener 传进 features', !openCalls[0]?.features, `实际 ${openCalls[0]?.features}`);
ok('打开后断开 opener（防 tabnabbing）', lastOpened?.opener === null);

console.log('');
console.log('二、弹窗被拦截');

openCalls = installWindow(undefined, () => null);
dismissToast();
const blockedOk = await openExternal('https://example.com/b', 'YouTube 集锦');
ok('被拦截返回 false', blockedOk === false);
const blockedToast = getToast();
ok('弹出错误提示', blockedToast?.kind === 'error');
ok('提示带上名称', blockedToast?.message === '打不开「YouTube 集锦」', blockedToast?.message);
ok(
  '提供重试与复制链接',
  blockedToast?.actions?.map(a => a.label).join('/') === '重试/复制链接',
  blockedToast?.actions?.map(a => a.label).join('/')
);

console.log('');
console.log('三、桌面桥');

openCalls = installWindow({ openExternal: async () => false });
dismissToast();
ok('桌面桥返回 false 视为失败', (await openExternal('https://example.com/c')) === false);
ok('桌面桥失败弹错误提示', getToast()?.kind === 'error');
ok('桌面桥路径不调用 window.open', openCalls.length === 0);

openCalls = installWindow({ openExternal: async () => undefined });
dismissToast();
ok('旧 preload 返回 undefined 不算失败', (await openExternal('https://example.com/d')) === true);
ok('旧 preload 成功不弹错误提示', getToast() === null);

openCalls = installWindow({
  openExternal: async () => {
    throw new Error('boom');
  }
});
dismissToast();
ok('桌面桥抛错视为失败', (await openExternal('https://example.com/e')) === false);
ok('桌面桥抛错弹错误提示', getToast()?.kind === 'error');

console.log('');
dismissToast();
if (fail === 0) {
  console.log(`通过 ${pass} 项，失败 0 项`);
} else {
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  for (const f of failures) console.log(`  · ${f}`);
  process.exitCode = 1;
}
