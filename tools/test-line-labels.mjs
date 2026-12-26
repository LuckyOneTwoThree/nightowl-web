/**
 * 同名线路消歧测试（离线）
 *
 * 守住 P2：同名线路必须能被用户分辨开。
 * 实测 25 条线路里「超清 · 中文解说 (线H2)」出现 3 次，
 * 而且这 3 条**同域同路径**（pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8，
 * 只有 txSecret 查询串不同），只靠域名区分不开 —— 必须逐级降级到真正能区分的属性。
 *
 * 运行：node tools/test-line-labels.mjs
 */

import { buildLineSuffixes, hostLabel } from '../src/core/line-labels.js';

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

console.log('同名线路消歧测试');
console.log('');
console.log('一、主机标签');

{
  ok('★ 主机标签取注册域', hostLabel('https://pul-tenm.gkykp.com/live/x.m3u8') === 'gkykp', hostLabel('https://pul-tenm.gkykp.com/live/x.m3u8'));
  ok('★ 两段域名取第一段', hostLabel('https://gkykp.com/x.m3u8') === 'gkykp', hostLabel('https://gkykp.com/x.m3u8'));
  ok('★ 非法 URL 返回空串', hostLabel('not a url') === '');
}

console.log('');
console.log('二、分级降级消歧');

{
  // 场景 A：同名但不同域 → 用主机标签区分
  const lines = [
    { id: 'a', name: '超清 · 中文解说 (线H2)', url: 'https://pul-tenm.gkykp.com/live/hd-en-1.m3u8' },
    { id: 'b', name: '超清 · 中文解说 (线H2)', url: 'https://rrty-sound.hunbiad.cn/rrty/hd.m3u8' }
  ];
  const s = buildLineSuffixes(lines);
  ok('★ 同名不同域：用主机标签区分', s.get('a') === 'gkykp' && s.get('b') === 'hunbiad', `${s.get('a')} / ${s.get('b')}`);
}

{
  // 场景 B（实测）：同名、同域、同路径，只有码率不同 → 必须落到画质签名
  const lines = [
    { id: 'h2a', name: '超清 · 中文解说 (线H2)', url: 'https://pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8?txSecret=aaa', probeWidth: 1920, probeHeight: 1080, probeBitrateKbps: 9057 },
    { id: 'h2b', name: '超清 · 中文解说 (线H2)', url: 'https://pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8?txSecret=bbb', probeWidth: 1920, probeHeight: 1080, probeBitrateKbps: 6200 },
    { id: 'h2c', name: '超清 · 中文解说 (线H2)', url: 'https://pul-tenm.gkykp.com/live/hd-en-1-4558720.m3u8?txSecret=ccc', probeWidth: 1920, probeHeight: 1080, probeBitrateKbps: 4100 }
  ];
  const s = buildLineSuffixes(lines);
  const vals = [s.get('h2a'), s.get('h2b'), s.get('h2c')];
  ok('★ ★ 同名同域同路径：后缀两两不同（用户能分辨）', new Set(vals).size === 3, vals.join(' / '));
  ok('★ 后缀含分辨率信息', vals.every(v => String(v).includes('1080p')), vals.join(' / '));
}

{
  // 场景 C：完全一样 → 序号兜底
  const lines = [
    { id: 'x1', name: '同名', url: 'https://a.com/1.m3u8' },
    { id: 'x2', name: '同名', url: 'https://a.com/1.m3u8' }
  ];
  const s = buildLineSuffixes(lines);
  ok('★ 完全相同：序号兜底且仍能区分', s.get('x1') !== s.get('x2'), `${s.get('x1')} / ${s.get('x2')}`);
}

{
  // 场景 D：不同名 → 不加后缀
  const lines = [
    { id: 'n1', name: '线A', url: 'https://a.com/1.m3u8' },
    { id: 'n2', name: '线B', url: 'https://b.com/2.m3u8' }
  ];
  const s = buildLineSuffixes(lines);
  ok('★ 不同名不加后缀', s.get('n1') === null && s.get('n2') === null);
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
