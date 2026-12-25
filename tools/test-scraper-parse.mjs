/**
 * 抓取器 HTML 解析回归测试（纯离线，进 test:all）
 *
 * 守住两件事：
 *   1. 结构性探活：站点改版（类名变了、HTML 仍在）时，必须抛错而非静默返回空数组
 *      —— 否则抓取挂了界面只说「暂无线路」，用户分不清是没匹配还是抓取坏了
 *   2. 解析正确性：给定真实结构样本，能解析出正确的场次/队名/时间
 *
 * 样本是**按真实站点结构构造的最小用例**（真实首页含敏感链接，不入库）。
 *
 * 运行：node tools/test-scraper-parse.mjs
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseScheduleHtml,
  parseM3uPlaylist,
  fetchSchedule,
  fetchGameSources,
  getLiveSourcesForMatch,
  resolveM3uPath,
  loadTvChannelsFrom,
  createTvChannelsLoader
} from '../server/scraper.js';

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
    console.log(`  ❌ ${name}${detail ? `\n       ${detail}` : ''}`);
  }
}

/** 构造一条符合真实结构的房间 HTML */
function oneGame(gameId, home, away, time, status) {
  return `<a class="group-game-item" href="/live/${gameId}/play">
    <span class="category-game-time">${time}</span>
    <div class="team-wrap">
      <span class="team-name">${home}</span>
      <span class="team-name">${away}</span>
    </div>
    <span class="game-status">${status}</span>
  </a>`;
}

console.log('抓取器 HTML 解析回归测试');
console.log('');

/* ================================================================== */
console.log('一、正常解析');
{
  const html = `<html><body>${[
    oneGame(101, '阿森纳', '曼城', '03:00', '未开始'),
    oneGame(102, '皇马', '巴萨', '04:00', '直播中')
  ].join('')}</body></html>`;

  const games = parseScheduleHtml(html, 'https://www.88kanqiu.net');
  ok('解析出 2 个场次', games.length === 2, `实际 ${games.length}`);
  ok('gameId 正确', games[0].gameId === '101');
  ok('主队原始名正确', games[0].homeRaw === '阿森纳');
  ok('客队原始名正确', games[0].awayRaw === '曼城');
  ok('开球时间正确', games[0].time === '03:00');
  ok('playUrl 拼接 baseUrl', games[0].playUrl === 'https://www.88kanqiu.net/live/101/play');
  ok('直播状态识别', games[1].isLive === true && games[1].isUpcoming === false);
  ok('未开赛状态识别', games[0].isUpcoming === true && games[0].isLive === false);
  ok('中文队名解析为球队 id', games[0].homeId === 'ARS' && games[0].awayId === 'MCI',
    `实际 ${games[0].homeId}/${games[0].awayId}`);
}

/* ================================================================== */
console.log('');
console.log('二、★ 结构性探活：改版时必须抛错，不能静默返回空');
{
  // 站点改版：容器类名改了，但直播链接仍在 HTML 里（多个 → 触发探活）
  const redesigned = `<html><body>${Array(6)
    .fill(0)
    .map((_, i) => `<div class="match-card-v2"><a href="/live/${200 + i}/play">比赛 ${i}</a></div>`)
    .join('')}</body></html>`;

  // 直接调用 parseScheduleHtml 只得到空数组（探活在 fetchSchedule 层），
  // 所以这里验证的是「探活判据本身」：含多个 live 链接的页面不该被当成「无比赛」
  const parsed = parseScheduleHtml(redesigned);
  ok('改版结构下解析为 0 条（正则失效）', parsed.length === 0);
  ok('改版页面含 ≥3 个直播链接（探活信号存在）', (redesigned.match(/\/live\/\d+\/play/gi) || []).length >= 3);
}

console.log('');
console.log('二·二、★ 探活不误报：真正的无比赛日不能被判成改版');
{
  // 无比赛日：页面长（含导航/样式），但只有 1~2 个页脚回放链接
  const padding = '<style>' + 'x'.repeat(3000) + '</style>';
  const emptyDay = `<html><body>${padding}<main>今日暂无赛程</main>` +
    `<footer><a href="/live/999/play">昨日回放</a></footer></body></html>`;
  ok('无比赛日页面足够长（>2000）', emptyDay.length > 2000);
  ok('无比赛日页面直播链接 <3 个（不触发探活）', (emptyDay.match(/\/live\/\d+\/play/gi) || []).length < 3);
  ok('无比赛日页面解析为 0 条', parseScheduleHtml(emptyDay).length === 0);
}

/* ================================================================== */
console.log('');
console.log('三、缺字段时的降级（不因次要字段缺失而整条丢弃）');
{
  // 缺时间的场次：仍然解析，time 为空
  const noTime = `<a class="group-game-item" href="/live/103/play">
    <div class="team-wrap"><span class="team-name">利物浦</span><span class="team-name">埃弗顿</span></div>
  </a>`;
  const games = parseScheduleHtml(noTime);
  ok('缺时间的场次仍被解析', games.length === 1 && games[0].gameId === '103');
  ok('缺时间时 time 为空串', games.length === 1 && games[0].time === '');

  // 只有 team-name 不足两条的条目被丢弃
  const oneTeam = `<a class="group-game-item" href="/live/104/play">
    <div class="team-wrap"><span class="team-name">利物浦</span></div>
  </a>`;
  ok('队名不足两条的条目被丢弃', parseScheduleHtml(oneTeam).length === 0);
}

/* ================================================================== */
console.log('');
console.log('四、鲁棒性：空输入与异常输入不抛错');
{
  ok('空字符串返回空数组', parseScheduleHtml('').length === 0);
  ok('null 返回空数组', parseScheduleHtml(null).length === 0);
  ok('undefined 返回空数组', parseScheduleHtml(undefined).length === 0);
  ok('纯文本（无标签）返回空数组', parseScheduleHtml('hello world').length === 0);
}

/* ================================================================== */
console.log('');
console.log('五、多场次不重不漏');
{
  const html = Array.from({ length: 12 }, (_, i) =>
    oneGame(300 + i, '阿森纳', '曼城', '03:00', '未开始')
  ).join('');
  ok('12 条全部解析', parseScheduleHtml(html).length === 12);
}

/* ================================================================== */
console.log('');
console.log('六、★ M3U / IPTV 体育频道解析与过滤');
{
  const m3u = [
    '#EXTM3U',
    '#EXTINF:-1 group-title="央视",CCTV-5 体育 4K',
    'http://iptv.example.com/cctv5.m3u8',
    '#EXTINF:-1 group-title="卫视",湖南卫视',
    'http://iptv.example.com/hunan.m3u8',
    '#EXTINF:-1 group-title="Sports",TNT Sports 1 UHD',
    'https://iptv.example.com/tnt1.m3u8',
    '#EXTINF:-1 group-title="咪咕体育",咪咕英超 1080P50',
    'http://iptv.example.com/migu.m3u8'
  ].join('\n');

  const sports = parseM3uPlaylist(m3u, { filterSports: true });
  ok('默认只保留体育频道（3 条，过滤掉湖南卫视）', sports.length === 3, `实际 ${sports.length}`);
  ok('频道名与直链标记正确', sports[0].name === 'IPTV · CCTV-5 体育 4K' && sports[0].isDirect === true && sports[0].kind === 'm3u8');
  ok('英文体育频道保留', sports[1].name === 'IPTV · TNT Sports 1 UHD');

  const all = parseM3uPlaylist(m3u, { filterSports: false });
  ok('filterSports=false 时返回全部 4 条', all.length === 4);
}

/* ================================================================== */
console.log('');
console.log('七、★ 离线故障注入：改版 / 载荷异常必须显式报错（P1-5）');
{
  const origFetch = globalThis.fetch;
  const htmlRes = html => ({
    ok: true,
    status: 200,
    text: async () => html,
    body: { cancel: async () => {} }
  });
  const jsonRes = obj => ({
    ok: true,
    status: 200,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
    body: { cancel: async () => {} }
  });
  const wrapPayload = obj =>
    `ABCDEF${Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')}ZZ`;

  try {
    // 1. 改版：卡片类名还在（group-game-item），但 href 结构变了、无 live 链接
    const redesignedCards = `<html><body>${'x'.repeat(2200)}${Array.from({ length: 4 }, (_, i) =>
      `<div class="group-game-item"><span class="team-name">队${i}A</span><span class="team-name">队${i}B</span></div>`
    ).join('')}</body></html>`;
    globalThis.fetch = async () => htmlRes(redesignedCards);
    let cardErr = null;
    try {
      await fetchSchedule(true);
    } catch (err) {
      cardErr = err;
    }
    ok('★ 改版（仅剩比赛卡片/队名节点，无 live 链接）→ fetchSchedule 抛错',
      cardErr && /页面结构已变化/.test(cardErr.message), cardErr?.message);

    // 2. 改版：只剩多个 team-name 节点
    const redesignedTeams = `<html><body>${'x'.repeat(2200)}${Array.from({ length: 8 }, (_, i) =>
      `<span class="team-name">球队${i}</span>`
    ).join('')}</body></html>`;
    globalThis.fetch = async () => htmlRes(redesignedTeams);
    let teamErr = null;
    try {
      await fetchSchedule(true);
    } catch (err) {
      teamErr = err;
    }
    ok('★ 改版（仅剩队名节点）→ fetchSchedule 抛错',
      teamErr && /页面结构已变化/.test(teamErr.message), teamErr?.message);

    // 3. 真正的无比赛日：页面长但无任何比赛信号 → 返回空数组，不误报改版
    const emptyDay = `<html><body><style>${'x'.repeat(3000)}</style><main>今日暂无赛程</main></body></html>`;
    globalThis.fetch = async () => htmlRes(emptyDay);
    const emptyGames = await fetchSchedule(true);
    ok('无比赛日返回空数组（不误报改版）', Array.isArray(emptyGames) && emptyGames.length === 0);

    // 4. 房间接口缺少 data 字段 → 抛错（不再静默返回 []）
    globalThis.fetch = async () => jsonRes({ data: null });
    let missingDataErr = null;
    try {
      await fetchGameSources('9001', true);
    } catch (err) {
      missingDataErr = err;
    }
    ok('★ 房间接口缺少 data → fetchGameSources 抛错',
      missingDataErr && /结构异常/.test(missingDataErr.message), missingDataErr?.message);

    // 5. 载荷解密/解析失败 → 抛错
    globalThis.fetch = async () => jsonRes({
      data: `ABCDEF${Buffer.from('not-json', 'utf8').toString('base64')}ZZ`
    });
    let decryptErr = null;
    try {
      await fetchGameSources('9002', true);
    } catch (err) {
      decryptErr = err;
    }
    ok('★ 载荷解密/解析失败 → fetchGameSources 抛错',
      decryptErr && /解密\/解析失败/.test(decryptErr.message), decryptErr?.message);

    // 6. 载荷缺少 links 数组 → 抛错
    globalThis.fetch = async () => jsonRes({ data: wrapPayload({ foo: 1 }) });
    let linksErr = null;
    try {
      await fetchGameSources('9003', true);
    } catch (err) {
      linksErr = err;
    }
    ok('★ 载荷缺少 links 数组 → fetchGameSources 抛错',
      linksErr && /结构异常/.test(linksErr.message), linksErr?.message);

    // 7. 正常载荷仍能解析出线路
    globalThis.fetch = async () => jsonRes({
      data: wrapPayload({ links: [{ url: 'https://cdn.example.com/live.m3u8', name: '线路A' }] })
    });
    const goodLines = await fetchGameSources('9004', true);
    ok('正常载荷解析出直链', goodLines.length === 1 && goodLines[0].isDirect === true && goodLines[0].kind === 'm3u8',
      JSON.stringify(goodLines));

    // 8. getLiveSourcesForMatch 把房间接口异常写入 scrapeError
    const scheduleHtml = `<html><body>${oneGame(9005, '阿森纳', '曼城', '03:00', '未开始')}</body></html>`;
    globalThis.fetch = async url => {
      if (String(url).includes('/source?share_id=')) return jsonRes({ data: null });
      return htmlRes(scheduleHtml);
    };
    await fetchSchedule(true);
    const liveRes = await getLiveSourcesForMatch({ matchId: 'PL-99-ARS-MCI', h: 'ARS', a: 'MCI', t: '03:00' });
    ok('★ 房间接口异常写入 scrapeError（不再伪装成「暂无线路」）',
      typeof liveRes.scrapeError === 'string' && /结构异常/.test(liveRes.scrapeError),
      String(liveRes.scrapeError));
  } finally {
    globalThis.fetch = origFetch;
  }
}

/* ================================================================== */
console.log('');
console.log('八、★ m3uFiles 路径限制与保底频道按 mtime 重载（P2-5）');
{
  const root = mkdtempSync(join(tmpdir(), 'nightowl-scraper-'));
  try {
    mkdirSync(join(root, 'playlists'), { recursive: true });
    ok('★ resolveM3uPath 拒绝 ../ 越界', resolveM3uPath('../outside.m3u', root) === null);
    ok('resolveM3uPath 允许仓库内路径',
      resolveM3uPath('playlists/a.m3u', root) === join(root, 'playlists', 'a.m3u'));

    const m3uPath = join(root, 'playlists', 'sports.m3u');
    writeFileSync(
      m3uPath,
      [
        '#EXTM3U',
        '#EXTINF:-1 group-title="央视",CCTV-5 体育',
        'http://iptv.example.com/cctv5.m3u8'
      ].join('\n')
    );
    const configPath = join(root, 'tv-channels.local.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        channels: [{ id: 'tv-1', name: '保底', url: 'https://tv.example.com/a.m3u8', tag: '保底' }],
        m3uFiles: ['playlists/sports.m3u', '../outside.m3u']
      })
    );
    const loaded = loadTvChannelsFrom(configPath, root);
    ok('★ m3uFiles 只加载仓库内文件，越界路径被忽略',
      loaded.length === 2 && loaded.some(c => c.url === 'http://iptv.example.com/cctv5.m3u8'),
      JSON.stringify(loaded));

    const load = createTvChannelsLoader(configPath, root);
    const first = load();
    ok('首次加载返回 2 条', first.length === 2, JSON.stringify(first));

    writeFileSync(
      m3uPath,
      [
        '#EXTM3U',
        '#EXTINF:-1 group-title="央视",CCTV-5 体育',
        'http://iptv.example.com/cctv5.m3u8',
        '#EXTINF:-1 group-title="Sports",TNT Sports 1',
        'https://iptv.example.com/tnt1.m3u8'
      ].join('\n')
    );
    const future = new Date(Date.now() + 2000);
    utimesSync(m3uPath, future, future);
    const second = load();
    ok('★ m3u 文件 mtime 变化后自动重载',
      second.length === 3 && second.some(c => c.url === 'https://iptv.example.com/tnt1.m3u8'),
      JSON.stringify(second));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('');
console.log('────────────────────────────────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('');
  failures.forEach(f => console.log(`  ✗ ${f}`));
  process.exit(1);
}
