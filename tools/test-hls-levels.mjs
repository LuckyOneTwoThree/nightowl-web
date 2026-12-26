/**
 * 清晰度档位映射测试（离线）
 *
 * 守住 P1-6 的两条：
 *   1) 线路列表必须按**真实画质**排序 —— 此前前端重排把服务端算好的画质顺序整个覆盖了；
 *   2) 多码率 MASTER 清单的清晰度档位要能正确映射并区分「自动」。
 *
 * 运行：node tools/test-hls-levels.mjs
 */

import { currentHlsLevelIndex, describeHlsLevels } from '../src/core/hls-levels.js';
import { lineQualityRank, orderLinesByMemory } from '../src/core/line-memory.js';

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

const NOW = Date.UTC(2026, 10, 1, 13, 0, 0);

console.log('清晰度档位与画质排序测试');
console.log('');
console.log('一、hls.js 档位映射');

{
  const levels = describeHlsLevels([
    { height: 720, width: 1280, bitrate: 3_000_000 },
    { height: 1080, width: 1920, bitrate: 6_000_000 },
    { height: 2160, width: 3840, bitrate: 20_000_000 }
  ]);
  ok('★ 档位数与输入一致', levels.length === 3, String(levels.length));
  ok('★ 按分辨率从高到低排序（1080p 在 720p 前）', levels[0].height === 2160 && levels[1].height === 1080 && levels[2].height === 720, levels.map(l => l.height).join(' > '));
  ok('★ 保留原始 index（切换时用它写回 hls.currentLevel）', levels.find(l => l.height === 1080)?.index === 1, JSON.stringify(levels));
  ok('★ 档位文案含分辨率与码率', levels.find(l => l.height === 1080)?.label === '1080p · 6.0M', levels.find(l => l.height === 1080)?.label);
}

{
  // 缺失分辨率的档位不能被丢掉，只能排在有分辨率的后面
  const levels = describeHlsLevels([{ height: null, width: null, bitrate: 800_000 }, { height: 720, width: 1280, bitrate: 3_000_000 }]);
  ok('★ 缺失分辨率的档位保留但排在后面', levels.length === 2 && levels[0].height === 720 && levels[1].height === null, JSON.stringify(levels));
  ok('★ 无分辨率时文案退回码率', levels[1].label === '0.8M', levels[1].label);
}

{
  ok('空输入返回空数组', describeHlsLevels([]).length === 0);
  ok('非数组输入返回空数组', describeHlsLevels(null).length === 0);
}

console.log('');
console.log('二、当前档位（自动 vs 手动）');

{
  ok('★ autoLevelEnabled 为真时返回 -1（自动）', currentHlsLevelIndex({ autoLevelEnabled: true, currentLevel: 2 }) === -1);
  ok('★ 手动锁定档位时返回该档位', currentHlsLevelIndex({ autoLevelEnabled: false, currentLevel: 2 }) === 2);
  ok('★ 无 hls 实例时返回 -1', currentHlsLevelIndex(null) === -1);
  ok('★ 非法 currentLevel 折成 -1', currentHlsLevelIndex({ autoLevelEnabled: false, currentLevel: -3 }) === -1);
}

console.log('');
console.log('三、画质排序（前端重排不得覆盖画质维度）');

{
  const mk = (name, tier) => ({
    id: name,
    name,
    url: `https://${name}.com/a.m3u8`,
    kind: 'm3u8',
    isDirect: true,
    probeQualityTier: tier
  });
  const uhd = mk('uhd', '4k');
  const fhd = mk('fhd', '1080p');
  const hd = mk('hd', 'hd');
  const sd = mk('sd', 'sd');

  // 给 720p 更好的「本机成功率」也不能压过 4K —— 画质优先
  let mem = {};
  for (let i = 0; i < 5; i++) mem = { ...mem, ...{} };
  const ordered = orderLinesByMemory([sd, hd, fhd, uhd], {}, NOW);
  ok('★ 无本机记忆时按画质从高到低', ordered.map(l => l.name).join(' > ') === 'uhd > fhd > hd > sd', ordered.map(l => l.name).join(' > '));
}

{
  const mk = (name, tier) => ({
    id: name,
    name,
    url: `https://${name}.com/a.m3u8`,
    kind: 'm3u8',
    isDirect: true,
    probeQualityTier: tier
  });
  const uhd = mk('uhd', '4k');
  const sd = mk('sd', 'sd');
  // 让 sd 拥有压倒性的本机成功率（10 次全成），画质仍应优先
  const mem = { 'sd.com|m3u8': { attempts: 10, successes: 10, lastOkAt: NOW - 1000, lastFailAt: 0 } };
  const ordered = orderLinesByMemory([sd, uhd], mem, NOW);
  ok('★ 本机成功率再高也不能压过更高画质', ordered[0] === uhd, ordered.map(l => l.name).join(' > '));
}

{
  const mk = (name, extra) => ({
    id: name,
    name,
    url: `https://${name}.com/a.m3u8`,
    kind: 'm3u8',
    isDirect: true,
    ...extra
  });
  const dead = mk('dead', { probeOk: false, probeQualityTier: '4k' });
  const live = mk('live', { probeOk: true, probeQualityTier: 'sd' });
  const ordered = orderLinesByMemory([dead, live], {}, NOW);
  ok('★ 探测不可用的线路沉底（即使标着 4K）', ordered[ordered.length - 1] === dead, ordered.map(l => l.name).join(' > '));
  ok('★ 画质档位权重：4k > 1080p > hd > sd', lineQualityRank({ probeQualityTier: '4k' }) > lineQualityRank({ probeQualityTier: '1080p' }) && lineQualityRank({ probeQualityTier: '1080p' }) > lineQualityRank({ probeQualityTier: 'hd' }) && lineQualityRank({ probeQualityTier: 'hd' }) > lineQualityRank({ probeQualityTier: 'sd' }));
  ok('★ 未探测的线路按未知档处理（不低于 sd）', lineQualityRank({}) >= lineQualityRank({ probeQualityTier: 'sd' }), String(lineQualityRank({})));
  ok('★ 探测失败的线路权重为 -1', lineQualityRank({ probeOk: false }) === -1);
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
