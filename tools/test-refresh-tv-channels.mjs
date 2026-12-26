/**
 * 保底频道配置维护测试（离线）
 *
 * 守住三条：
 *   1) 手改 JSON 的三个易错点 —— 漏字段 / 误伤其它频道 / 抹掉用户自定义字段；
 *   2) 探测结果的展示口径必须区分「源站说没了」与「本机挡在前面」；
 *   3) 免签名直链与带签名直链要能区分开（前者长期有效，后者必然过期）。
 *
 * 运行：node tools/test-refresh-tv-channels.mjs
 */

import {
  addM3uFile,
  describeProbeResult,
  hasSessionSignature,
  isHttpUrl,
  mergeImportedChannels,
  normalizeChannel,
  readConfigShape,
  serializeConfig,
  setChannelUrl,
  slugifyId
} from '../src/core/tv-channels.js';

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

console.log('保底频道配置维护测试');
console.log('');
console.log('一、URL 校验与签名识别');

{
  ok('★ http(s) URL 合法', isHttpUrl('http://a.com/x.m3u8') && isHttpUrl('https://a.com/x.m3u8'));
  ok('★ 非 http 协议被拒', !isHttpUrl('ftp://a.com/x') && !isHttpUrl('file:///x'));
  ok('★ 空串被拒', !isHttpUrl(''));
  ok('★ 垃圾串被拒', !isHttpUrl('not a url'));

  /**
   * 示例值刻意取短（不足 8 位）
   *
   * 隐私门禁（tools/check-secrets.mjs）会把「带签名的直播直链」形态判为违规
   * —— 正则要求 SecurityKey / encrypt 后跟 8 位以上值。测试里的示例值
   * 缩短到 6 位，既能验证参数名识别，又不会长得像真的签名直链。
   * 门禁文件本身在 ALLOW_FILES 里，但那是给「说明特征词」用的，
   * 测试文件不是 —— 保持全仓库零命中更干净。
   */
  ok('★ 带 SecurityKey 的算带签名', hasSessionSignature('http://a.com/x.m3u8?SecurityKey=260912'));
  ok('★ 带 encrypt 的算带签名', hasSessionSignature('http://a.com/x.m3u8?encrypt=631a4f'));
  ok('★ 带 timestamp 的算带签名', hasSessionSignature('http://a.com/x.m3u8?timestamp=20260912220304'));
  ok('★ 参数名大小写不敏感', hasSessionSignature('http://a.com/x.m3u8?securitykey=abc123'));
  ok('★ 免签名直链不算带签名', !hasSessionSignature('http://gslbserv.itv.cmvideo.cn/index.m3u8?channel-id=FifastbLive'));
  ok('★ 普通查询参数不算签名', !hasSessionSignature('http://a.com/x.m3u8?foo=1&bar=2'));
}

console.log('');
console.log('二、频道规范化');

{
  const c = normalizeChannel({ name: 'CCTV-5 体育', url: 'http://a.com/x.m3u8' });
  ok('★ 补齐默认字段', c && c.kind === 'm3u8' && c.isDirect === true, JSON.stringify(c));
  ok('★ 缺 id 时由名称生成', c && c.id.length > 0, c?.id);
  ok('★ 保留已有 id', normalizeChannel({ id: 'tv-x', url: 'http://a.com/x' })?.id === 'tv-x');
  ok('★ 缺 url 返回 null', normalizeChannel({ id: 'a', name: 'x' }) === null);
  ok('★ 非法 url 返回 null', normalizeChannel({ id: 'a', url: 'javascript:alert(1)' }) === null);
  ok('★ isDirect:false 被保留', normalizeChannel({ id: 'a', url: 'http://a.com/x', isDirect: false })?.isDirect === false);
  ok('★ slugifyId 只留字母数字', slugifyId('CCTV-5 体育!') === 'cctv-5-体育', slugifyId('CCTV-5 体育!'));
}

console.log('');
console.log('三、配置读写不丢字段');

{
  // 模拟用户的配置文件：带 _readme、m3uFiles、以及频道上的自定义字段
  const original = {
    _readme: ['我的备注'],
    channels: [
      { id: 'tv-a', name: '频道A', url: 'http://a.com/1.m3u8', kind: 'm3u8', isDirect: true, tag: 'A', myNote: '别删我' },
      { id: 'tv-b', name: '频道B', url: 'http://b.com/1.m3u8', kind: 'm3u8', isDirect: true, tag: 'B' }
    ],
    m3uFiles: ['server/iptv-sports.local.m3u'],
    customTopLevel: { keep: true }
  };
  const shape = readConfigShape(original);
  ok('★ 读出 2 条频道', shape.channels.length === 2);
  ok('★ 读出 m3uFiles', shape.m3uFiles.length === 1);
  ok('★ 顶层自定义字段被保留', shape.extra.customTopLevel?.keep === true);

  const text = serializeConfig(shape);
  const back = JSON.parse(text);
  ok('★ ★ 写回后 _readme 还在', back._readme?.[0] === '我的备注');
  ok('★ ★ 写回后顶层自定义字段还在', back.customTopLevel?.keep === true);
  ok('★ ★ 写回后频道自定义字段还在', back.channels[0].myNote === '别删我');
  ok('★ ★ 写回后 m3uFiles 还在', back.m3uFiles?.[0] === 'server/iptv-sports.local.m3u');
  ok('★ ★ 往返后频道数不变', back.channels.length === 2);
  ok('★ 写回的文件以换行结尾', text.endsWith('\n'));

  // 顶层数组（旧写法）也要能读
  const arr = readConfigShape([{ id: 'x', url: 'http://a.com/x' }]);
  ok('★ 兼容顶层数组写法', arr.channels.length === 1 && arr.m3uFiles.length === 0);

  // 坏数据
  ok('★ 非对象输入不炸', readConfigShape(null).channels.length === 0);
  ok('★ channels 非数组不炸', readConfigShape({ channels: 'x' }).channels.length === 0);
  ok('★ 非法频道被剔除', readConfigShape({ channels: [{ id: 'a' }, { id: 'b', url: 'http://ok.com/x' }] }).channels.length === 1);
}

console.log('');
console.log('四、替换 URL 不误伤其它频道');

{
  const channels = readConfigShape({
    channels: [
      { id: 'tv-a', name: 'A', url: 'http://a.com/1.m3u8', tag: 'TA' },
      { id: 'tv-b', name: 'B', url: 'http://b.com/1.m3u8', tag: 'TB' }
    ]
  }).channels;

  const r = setChannelUrl(channels, 'tv-a', 'http://new.com/9.m3u8');
  ok('★ 替换成功', r.ok === true);
  ok('★ 只动了目标频道', r.channels[0].url === 'http://new.com/9.m3u8' && r.channels[1].url === 'http://b.com/1.m3u8');
  ok('★ 目标频道其它字段保留', r.channels[0].tag === 'TA' && r.channels[0].name === 'A');
  ok('★ 原数组不被改（不可变）', channels[0].url === 'http://a.com/1.m3u8');

  const bad = setChannelUrl(channels, 'tv-a', 'not-a-url');
  ok('★ 非法 URL 被拒', bad.ok === false && !!bad.reason);
  const missing = setChannelUrl(channels, 'tv-nope', 'http://x.com/1.m3u8');
  ok('★ id 不存在时报错', missing.ok === false && missing.reason.includes('tv-nope'));
}

console.log('');
console.log('五、M3U 导入去重');

{
  const existing = [{ id: 'tv-a', name: 'A', url: 'http://a.com/1.m3u8', kind: 'm3u8', isDirect: true, tag: 'A' }];
  const imported = [
    { id: 'm3u-1', name: 'IPTV · CCTV-5', url: 'http://iptv.com/c5.m3u8' },
    { id: 'm3u-2', name: '重复', url: 'http://a.com/1.m3u8' },
    { id: 'm3u-3', name: '非法', url: 'javascript:x' }
  ];
  const r = mergeImportedChannels(existing, imported);
  ok('★ 新增 1 条', r.added === 1, JSON.stringify(r));
  ok('★ 跳过 2 条（重复 + 非法）', r.skipped === 2);
  ok('★ 已有频道未被覆盖', r.channels[0].tag === 'A');
  ok('★ 原有数组不被改', existing.length === 1);
  ok('★ 导入后共 2 条', r.channels.length === 2);

  const r2 = addM3uFile(['server/a.m3u'], 'server/a.m3u');
  ok('★ 重复的 m3uFiles 不重复登记', r2.added === false && r2.m3uFiles.length === 1);
  const r3 = addM3uFile(['server/a.m3u'], 'server/b.m3u');
  ok('★ 新的 m3uFiles 追加', r3.added === true && r3.m3uFiles.length === 2);
}

console.log('');
console.log('六、探测结果展示口径');

{
  ok('★ 可用', describeProbeResult(true).label === '可用');
  ok('★ 605 → 已失效（换直链）', describeProbeResult(false, 'HTTP 605').label === '已失效');
  ok('★ 605 的提示提到签名', describeProbeResult(false, 'HTTP 605').hint.includes('签名'));
  ok('★ 403 → 被拒绝', describeProbeResult(false, 'HTTP 403').label === '被拒绝');
  ok('★ 私网拦截 → 被拦截（warn）', describeProbeResult(false, '域名解析到私网或回环地址，已拦截').tone === 'warn');
  ok('★ 拦截的提示说改本机设置', describeProbeResult(false, '目标域名不在白名单').hint.includes('本机'));
  ok('★ 超时 → warn', describeProbeResult(false, '超时').tone === 'warn');
  ok('★ 未知原因 → danger', describeProbeResult(false, '某未知错误').tone === 'danger');
  ok('★ 空原因也有文案', describeProbeResult(false, '').hint.length > 0);
}

console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('');
  for (const f of failures) console.log(`  ❌ ${f}`);
  process.exit(1);
}
