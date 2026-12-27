/**
 * 赛事流自动抓取与对齐模块 (Live Stream Scraper & Matcher)
 *
 * 职责：
 * 1. 自动抓取并解析聚合站今日赛程与实时比赛房间；
 * 2. 队名与别名智能对齐（将本地球队代码如 LIV/MCI/MIL 匹配至聚合比赛）；
 * 3. 逆向调用直播信号接口，解密提取原始 .m3u8 直链与多线路；
 * 4. 融合央视 CCTV-5 / CCTV-5+ / 咪咕4K 广电与 OTT 体育直播源作为高可用保底。
 */

import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, sep } from "node:path";
import { makeHostResolver } from "./proxy.js";
import { guardedFetch } from "../src/core/net-guard.js";
import { ensureTvChannelsFile, tvChannelsConfigTarget } from "./tv-channels-paths.js";

/**
 * 线路探测前的主机公网校验
 *
 * ⚠️ 必须与代理转发侧用**同一套规则**：此前这里硬编码空规则 `{}`，
 * 于是 `proxy.allowFakeIp` / `allowLoopbackHosts` 等配置对探测完全不生效，
 * 会出现「探测判可用、代理却 403」的分叉。现在统一走 makeHostResolver(rules)。
 */
function probeHostResolver(rules = {}) {
  return makeHostResolver(rules);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

/**
 * 保底直播频道（**外置，不入库**）
 *
 * 这些直链带会话级签名参数（含客户端 IP、会话标识一类个人数据），且源站强校验
 * timestamp / encrypt —— 实测改 timestamp 返回 605、去掉 encrypt 返回 403，
 * 因此必然在某个时刻整体失效。放在源码里有两重问题：
 *   ① 个人标识随版本库外泄；② 每次失效都要改代码并重新构建。
 *
 * 现在改为运行时从 server/tv-channels.local.json 读取（已 .gitignore），
 * 仓库只保留 server/tv-channels.example.json 作模板。
 * 文件缺失时返回空数组 —— 保底能力自然降级，不影响聚合站线路。
 */
const SPORTS_CHANNEL_RE =
  /CCTV-?5|体育|咪咕|五星|广东体育|英超|西甲|意甲|德甲|法甲|欧冠|Sky\s*Sports|TNT\s*Sports|DAZN|ESPN|BeIN|Sport|Football|Soccer/i;

/**
 * 解析本地 IPTV / M3U 播放列表为保底频道对象
 * @param {string} text M3U 文本内容
 * @param {{ filterSports?: boolean }} opts
 * @returns {Array<{id:string, name:string, url:string, kind:string, isDirect:boolean, tag:string}>}
 */
export function parseM3uPlaylist(text, { filterSports = true } = {}) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);

  const out = [];
  let pendingName = '';
  let pendingGroup = '';

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const grpM = /group-title="([^"]*)"/i.exec(line);
      pendingGroup = grpM ? grpM[1].trim() : '';
      const commaIdx = line.lastIndexOf(',');
      pendingName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!/^https?:\/\//i.test(line)) {
      pendingName = '';
      pendingGroup = '';
      continue;
    }

    const rawName = pendingName || pendingGroup || 'IPTV 体育频道';
    const isSports = SPORTS_CHANNEL_RE.test(rawName) || SPORTS_CHANNEL_RE.test(pendingGroup);
    if (!filterSports || isSports) {
      out.push({
        id: `m3u-${out.length + 1}`,
        name: `IPTV · ${rawName}`,
        url: line,
        kind: 'm3u8',
        isDirect: true,
        tag: rawName.slice(0, 16)
      });
    }
    pendingName = '';
    pendingGroup = '';
  }

  return out;
}

/** 把 m3uFiles 中的相对路径限制在仓库根目录内，拒绝 ../ 越界与绝对路径逃逸 */
export function resolveM3uPath(filePath, root = ROOT) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const base = resolve(root);
  const abs = resolve(base, filePath.trim());
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  return abs;
}

/**
 * 保底频道配置的落点
 *
 * 桌面应用（Electron）注入 NIGHTOWL_USER_DATA → 读 userData 目录；
 * 纯 Node / 仓库模式 → 读仓库内 server/tv-channels.local.json。
 * 落点规则详见 server/tv-channels-paths.js（与维护工具共用同一份实现）。
 */
function tvChannelsTarget() {
  return tvChannelsConfigTarget({ repoRoot: ROOT });
}

export function loadTvChannelsFrom(configPath, root) {
  const target = configPath ? { configPath, root: root ?? ROOT } : tvChannelsTarget();
  const { configPath: cfgPath, root: cfgRoot } = target;
  try {
    const raw = readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed.channels;
    const result = Array.isArray(list) ? list.filter(c => c && c.id && c.url) : [];

    const m3uFiles = !Array.isArray(parsed) && Array.isArray(parsed.m3uFiles) ? parsed.m3uFiles : [];
    const seen = new Set(result.map(c => c.url));
    for (const filePath of m3uFiles) {
      const abs = resolveM3uPath(filePath, cfgRoot);
      if (!abs) continue;
      try {
        const m3uText = readFileSync(abs, "utf8");
        for (const ch of parseM3uPlaylist(m3uText, { filterSports: true })) {
          if (!seen.has(ch.url)) {
            seen.add(ch.url);
            result.push(ch);
          }
        }
      } catch {
        /* 单个 M3U 文件缺失或不可读不影响其他频道 */
      }
    }

    return result;
  } catch {
    return [];
  }
}

function tvChannelsSignature(configPath, root) {
  try {
    const st = statSync(configPath);
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    const m3uFiles = !Array.isArray(parsed) && Array.isArray(parsed.m3uFiles) ? parsed.m3uFiles : [];
    const mtimes = m3uFiles.map(f => {
      const abs = resolveM3uPath(f, root);
      if (!abs) return "invalid";
      try {
        return `${abs}:${statSync(abs).mtimeMs}`;
      } catch {
        return `${abs}:missing`;
      }
    });
    return `${st.mtimeMs}|${mtimes.join(",")}`;
  } catch {
    return "missing";
  }
}

/** 按配置文件与 M3U 文件的 mtime 缓存/重载保底频道，更新本地文件无需重启服务 */
export function createTvChannelsLoader(configPath, root) {
  let cache = { signature: null, channels: [] };
  return () => {
    const target = configPath ? { configPath, root: root ?? ROOT } : tvChannelsTarget();
    let signature = tvChannelsSignature(target.configPath, target.root);
    /**
     * 桌面应用首次运行：userData 里还没有配置文件。
     * 写一份空模板 —— 不写则「官方直达」静默为空，用户根本不知道该去哪里填；
     * 写空列表（而不是复制带占位直链的 example）则不会凭空多出一条点开必然黑屏的假线路。
     */
    if (signature === "missing" && target.source === "env") {
      ensureTvChannelsFile(target.configPath);
      signature = tvChannelsSignature(target.configPath, target.root);
    }
    if (signature !== cache.signature) {
      cache = {
        signature,
        channels: signature === "missing" ? [] : loadTvChannelsFrom(target.configPath, target.root)
      };
    }
    return cache.channels;
  };
}

const loadTvSportsChannels = createTvChannelsLoader();

export function getTvSportsChannels() {
  return loadTvSportsChannels();
}

/**
 * 加载球队字典
 *
 * 分两层，避免同一份数据两处维护（漂移是这类映射最常见的失效方式）：
 *   ① teams.json 自动派生：zh 全称 / en 全称 / id —— teams 改了自动跟随
 *   ② server/scraper-alias.json 手工补充：中文简称、粤语译名、惯用别称
 *      （这些机器推不出来，只能人工维护；缺失项由 tools/check-scraper.mjs 持续发现）
 */
function loadTeamDictionary() {
  const map = new Map();
  try {
    const teams = JSON.parse(readFileSync(resolve(ROOT, "src/data/teams.json"), "utf8"));
    for (const t of teams) {
      map.set(t.zh, t.id);
      map.set(t.en, t.id);
      map.set(t.id, t.id);
    }
  } catch (e) {
    console.warn("[scraper] 无法加载 teams.json:", e.message);
  }

  try {
    const alias = JSON.parse(readFileSync(resolve(ROOT, "server/scraper-alias.json"), "utf8"));
    for (const [name, id] of Object.entries(alias.map || {})) {
      map.set(name, id);
    }
  } catch (e) {
    console.warn("[scraper] 无法加载 scraper-alias.json，仅用 teams 全称匹配:", e.message);
  }

  return map;
}

const TEAM_MAP = loadTeamDictionary();

/** 内存缓存 */
const cache = {
  schedule: { time: 0, data: [] },
  sources: new Map()
};

const SCHEDULE_TTL_MS = 60 * 1000;
const SOURCE_TTL_MS = 90 * 1000;

/** 线路缓存条目上限：按 gameId 累积，长时间运行必须封顶（简单 FIFO 淘汰） */
const MAX_SOURCE_CACHE = 200;

const MIRROR_BASES = [
  "https://www.88kanqiu.net",
  "https://www.88kanqiu.com",
  "https://www.88kanqiu.cc",
  "https://www.88kanqiu.one"
];
let activeMirror = MIRROR_BASES[0];
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

let scheduleInFlight = null;
const sourcesInFlight = new Map();

/** 抓取聚合站全量赛程与房间列表（带多镜像自动容灾 + 并发 in-flight 去重） */
export async function fetchSchedule(force = false) {
  const now = Date.now();
  if (!force && cache.schedule.time && now - cache.schedule.time < SCHEDULE_TTL_MS) {
    return cache.schedule.data;
  }
  if (!force && scheduleInFlight) {
    return scheduleInFlight;
  }

  const run = (async () => {
    let html = null;
    let lastErr = null;

    for (const base of MIRROR_BASES) {
      try {
        const res = await fetch(base, {
          headers: { "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(6000)
        });
        if (res.ok) {
          html = await res.text();
          activeMirror = base;
          break;
        }
        void res.body?.cancel().catch(() => {});
      } catch (e) {
        lastErr = e;
      }
    }

    if (!html) {
      throw new Error(`获取赛程失败，全部镜像均不可达: ${lastErr?.message || '未知错误'}`);
    }

    const games = parseScheduleHtml(html, activeMirror);

    if (games.length === 0 && html.length > 2000) {
      const liveLinks = html.match(/\/live\/\d+\/play/gi) || [];
      const cardSignals = (html.match(/group-game-item/gi) || []).length;
      const teamSignals = (html.match(/class="[^"]*team-name[^"]*"/gi) || []).length;
      if (liveLinks.length >= 3 || cardSignals >= 3 || teamSignals >= 6) {
        throw new Error(
          `页面结构已变化：HTML 含 ${html.length} 字符、${liveLinks.length} 个直播链接、${cardSignals} 个比赛卡片、${teamSignals} 个队名节点，但正则未匹配到任何场次（疑似站点改版）`
        );
      }
    }

    cache.schedule = { time: Date.now(), data: games };
    return games;
  })();

  if (!force) scheduleInFlight = run;
  try {
    return await run;
  } finally {
    if (scheduleInFlight === run) scheduleInFlight = null;
  }
}

/**
 * 从聚合站首页 HTML 解析赛程（导出供离线回归测试直接调用）
 *
 * ⚠️ 测试必须调用本函数，不能自己重写一遍解析逻辑 ——
 *    此前 check-scraper.mjs 复制了一份匹配规则，结构上不可能发现解析本身的缺陷。
 */
export function parseScheduleHtml(html, baseUrl = "") {
  const items = [...String(html || "").matchAll(/class="[^"]*group-game-item[^"]*"[\s\S]*?href=['"](\/live\/(\d+)\/play)['"][^>]*>([\s\S]*?)<\/a>/gi)];

  const games = [];
  for (const item of items) {
    const playUrl = item[1];
    const gameId = item[2];
    const statusText = item[3].replace(/<[^>]+>/g, "").trim();
    const snippet = item[0];

    const teamMatches = [...snippet.matchAll(/class="team-name"[^>]*>([^<]+)/g)].map(t => t[1].trim());
    if (teamMatches.length >= 2) {
      const homeRaw = teamMatches[0];
      const awayRaw = teamMatches[1];
      const homeId = TEAM_MAP.get(homeRaw);
      const awayId = TEAM_MAP.get(awayRaw);

      const timeMatch = snippet.match(/class="[^"]*category-game-time[^"]*"[^>]*>([^<]+)/);
      const timeStr = timeMatch ? timeMatch[1].trim() : "";

      games.push({
        gameId,
        playUrl: (baseUrl || activeMirror) + playUrl,
        homeRaw,
        awayRaw,
        homeId: homeId || null,
        awayId: awayId || null,
        time: timeStr,
        statusText,
        isLive: statusText.includes("直播中") || statusText.includes("进行中"),
        isUpcoming: statusText.includes("未开始") || statusText.includes("预约")
      });
    }
  }

  return games;
}

/** 逆向解密 88看球/JRS 房间接口提取原始线路（带并发 in-flight 去重） */
export async function fetchGameSources(gameId, force = false) {
  const now = Date.now();
  const cached = cache.sources.get(gameId);
  if (!force && cached && now - cached.time < SOURCE_TTL_MS) {
    return cached.data;
  }
  if (!force && sourcesInFlight.has(gameId)) {
    return sourcesInFlight.get(gameId);
  }

  const run = (async () => {
    let json = null;
  let lastErr = null;

  for (const base of [activeMirror, ...MIRROR_BASES.filter(b => b !== activeMirror)]) {
    try {
      const sourceApiUrl = base + "/live/" + gameId + "/source?share_id=" + gameId;
      const res = await fetch(sourceApiUrl, {
        headers: {
          "User-Agent": USER_AGENT,
          "Referer": base + "/live/" + gameId + "/play"
        },
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        json = await res.json();
        break;
      }
      void res.body?.cancel().catch(() => {});
    } catch (e) {
      lastErr = e;
    }
  }

  if (!json) {
    throw new Error("获取房间线路失败: " + (lastErr?.message || '未知错误'));
  }

  if (!json?.data || typeof json.data !== "string") {
    throw new Error(`房间 ${gameId} 接口返回结构异常：缺少 data 字段（疑似接口改版）`);
  }

  let decodedJson;
  try {
    const rawData = json.data;
    const base64Payload = rawData.slice(6, -2);
    const decodedStr = Buffer.from(base64Payload, "base64").toString("utf8");
    decodedJson = JSON.parse(decodedStr);
  } catch (err) {
    throw new Error(`房间 ${gameId} 载荷解密/解析失败：${err.message}`);
  }

  if (!decodedJson || typeof decodedJson !== "object" || !Array.isArray(decodedJson.links)) {
    throw new Error(`房间 ${gameId} 载荷结构异常：缺少 links 数组（疑似接口改版）`);
  }
  const links = decodedJson.links;
  const lines = [];

  for (let i = 0; i < links.length; i++) {
    const item = links[i];
    if (!item || typeof item.url !== 'string' || !item.url.trim()) continue;
    let streamUrl = item.url.trim();
    let name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : ("线路 " + (i + 1));
    let isDirect = false;
    let kind = "other";

    if (streamUrl.includes("play.88player.top/m3u8.html?url=")) {
      const u = streamUrl.split("url=")[1];
      if (u) {
        try {
          streamUrl = decodeURIComponent(u);
        } catch {
          continue;
        }
        isDirect = true;
        kind = "m3u8";
      }
    } else if (streamUrl.endsWith(".m3u8") || streamUrl.includes(".m3u8?")) {
      isDirect = true;
      kind = "m3u8";
    } else if (
      streamUrl.includes("embed.st") ||
      streamUrl.includes("sportsteam") ||
      streamUrl.includes("taifood-blog") ||
      streamUrl.includes("/embed/") ||
      streamUrl.includes("/play/")
    ) {
      kind = "embed";
    }

    let label = name;
    if (/migu/i.test(name)) {
      label = "原画 · 咪咕源";
    } else if (/中文|高清|国内/i.test(name) || /线路[A-Z0-9]+/i.test(name)) {
      label = "超清 · 中文解说 (" + name.replace("线路", "线") + ")";
    } else if (/English|Sky|TNT|DAZN|Paramount/i.test(name)) {
      const src = name.match(/\((.*?)\)/)?.[1] || name.split("-")[1] || "原声";
      label = "英文原声 (" + src.trim() + ")";
    }

    lines.push({
      id: "live-" + gameId + "-" + i,
      name: label,
      rawName: name,
      url: streamUrl,
      kind,
      isDirect
    });
  }

    cache.sources.set(gameId, { time: Date.now(), data: lines });
    // FIFO 淘汰：Map 保持插入顺序，超限时删最旧的一条
    if (cache.sources.size > MAX_SOURCE_CACHE) {
      const oldest = cache.sources.keys().next().value;
      if (oldest !== undefined) cache.sources.delete(oldest);
    }
    return lines;
  })();

  if (!force) sourcesInFlight.set(gameId, run);
  try {
    return await run;
  } finally {
    if (sourcesInFlight.get(gameId) === run) sourcesInFlight.delete(gameId);
  }
}

/**
 * 保底源健康探测
 *
 * 为什么需要：TV_SPORTS_CHANNELS 是带签名的 URL。实测服务端**强校验** timestamp 与 encrypt
 * （改 timestamp → 605，去掉 encrypt → 403），因此必然在某个时刻整体失效。
 * 失效后如果照旧返回，用户点下去就是一片黑 —— 属于「静默失败」。
 * 这里做带 TTL 的探测：失效的源不进入线路列表，并在响应里回报，由界面明确提示。
 */
const channelProbe = { time: 0, results: new Map() };
const CHANNEL_PROBE_TTL_MS = 10 * 60 * 1000;

export async function probeChannels(force = false, rules = {}) {
  const now = Date.now();
  if (!force && channelProbe.time && now - channelProbe.time < CHANNEL_PROBE_TTL_MS) {
    return channelProbe.results;
  }

  const channels = getTvSportsChannels();
  const results = new Map();
  const resolveHost = probeHostResolver(rules);
  await Promise.all(
    channels.map(async ch => {
      let ok = false;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 6000);
      try {
        const got = await guardedFetch(ch.url, { signal: ac.signal }, { resolveHost });
        if (got.ok) {
          const res = got.res;
          /**
           * 必须确认内容真的是 HLS 索引
           *
           * 此前只看 `res.ok` —— 源站返回一个 200 的 HTML 错误页时也算「存活」，
           * 于是失效频道被留在线路列表里，用户点下去仍然黑屏。
           * 现在读前 256 字节确认存在 #EXTM3U，读完即取消流，不把整页下载下来。
           */
          const reader = res.body?.getReader?.();
          if (!reader) {
            const text = await res.text();
            ok = /#EXTM3U/i.test(text);
          } else {
            const decoder = new TextDecoder();
            let head = '';
            try {
              for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                const piece =
                  typeof chunk.value === 'string' ? chunk.value : decoder.decode(chunk.value, { stream: true });
                head += piece.slice(0, 256 - head.length);
                if (head.length >= 256 || /#EXTM3U/i.test(head)) {
                  if (!/#EXTM3U/i.test(head)) await reader.cancel().catch(() => {});
                  break;
                }
              }
            } catch {
              /* 读取中断：按不可用处理 */
            }
            ok = /#EXTM3U/i.test(head);
            await reader.cancel?.().catch(() => {});
          }
        }
      } catch {
        ok = false;
      } finally {
        clearTimeout(timer);
      }
      results.set(ch.id, ok);
    })
  );

  channelProbe.time = now;
  channelProbe.results = results;

  const dead = channels.filter(c => results.get(c.id) === false).map(c => c.tag);
  if (dead.length) {
    console.warn(
      `[scraper] 保底频道已失效（签名过期），请更新 server/tv-channels.local.json：${dead.join('、')}`
    );
  }
  return results;
}

/** "HH:mm" → 当日分钟数；无法解析返回 NaN */
function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * 为本场比赛在聚合站赛程中找出对应房间
 *
 * 两条纪律：
 *   ① **只做双方全等匹配，禁止单队兜底。** 单队兜底实测 329/329 全部误配
 *      （本地「曼联 vs 萨巴赫」→ 播「曼联 vs 曼城」）。静默错配比匹配不到危险得多。
 *   ② **多候选时必须按开球时刻做邻近度排序。** 聚合站同一对阵可能同时存在多个房间
 *      （实测当日 48 条匹配里就有 2 组重复对阵，如「科莫 vs 帕尔马」同时挂着 21:00 与 00:30
 *      两个房间）。原先直接用 find 取第一条，一周双赛 / 杯赛场景会静默播错场 ——
 *      而且界面显示的队名与用户要的一模一样，肉眼看不出来。
 *
 * 导出本函数是为了让 tools/check-scraper.mjs 能直接测**真实逻辑**；
 * 此前测试自己重写了一遍同样的匹配，结构上不可能发现这里的缺陷。
 *
 * @param {Array} schedule fetchSchedule() 的结果
 * @param {{h:string, a:string, t?:string}} match h/a 为球队 id，t 为本场北京墙钟时间
 */
export function findRoomFor(schedule, { h, a, t }) {
  const cands = (schedule || []).filter(
    g =>
      g.homeId &&
      g.awayId &&
      ((g.homeId === h && g.awayId === a) || (g.homeId === a && g.awayId === h))
  );

  if (!cands.length) return { room: null, candidates: 0, ambiguous: false, pickedBy: 'none' };
  if (cands.length === 1) return { room: cands[0], candidates: 1, ambiguous: false, pickedBy: 'only' };

  const targetMin = minutesOf(t ? String(t).split('T')[1] : '');
  if (Number.isNaN(targetMin)) {
    // 拿不到本场时刻就没法排序 —— 保持旧行为但显式标记，交由上层决定是否提示
    return { room: cands[0], candidates: cands.length, ambiguous: true, pickedBy: 'first' };
  }

  const scored = cands
    .map(room => {
      const rm = minutesOf(room.time);
      const diff = Number.isNaN(rm)
        ? Infinity
        : Math.min(Math.abs(rm - targetMin), 1440 - Math.abs(rm - targetMin)); // 跨零点环绕
      return { room, diff };
    })
    .sort((x, y) => x.diff - y.diff);

  return {
    room: scored[0].room,
    candidates: cands.length,
    // 两个候选一样近（或都无法解析时刻）→ 结果不可信，上层应降低置信度
    ambiguous: scored.length > 1 && !(scored[0].diff < scored[1].diff),
    pickedBy: 'time-proximity'
  };
}

/**
 * 依据赛事信息（主队代码、客队代码、开球时刻）自动查找匹配的直播线路
 */
export async function getLiveSourcesForMatch({ matchId, h, a, date, t, rules = {} }) {
  let matched = { room: null, candidates: 0, ambiguous: false, pickedBy: 'none' };
  let lines = [];
  let unmatchedTeams = [];
  let scrapeError = null;

  try {
    const schedule = await fetchSchedule();

    // 匹配规则见 findRoomFor：双方全等 + 开球时刻邻近度
    matched = findRoomFor(schedule, { h, a, t });

    // 未匹配到的队名一并回报，供 tools/check-scraper.mjs 持续发现别名缺口
    // （聚合站是综合体育站，MLB / NBA 等本就该匹配不到，这是预期内的噪声）
    unmatchedTeams = schedule
      .filter(g => !g.homeId || !g.awayId)
      .map(g => `${g.homeRaw} / ${g.awayRaw}`);

    if (matched.room?.gameId) {
      const rawLines = await fetchGameSources(matched.room.gameId);
      lines.push(...rawLines);
    }
  } catch (err) {
    // 不再吞成「成功但没匹配到」：抓取失败（镜像全挂）与「今天确实没这场」是两件事，
    // 前者是环境问题、后者是事实，界面必须能区分，否则用户只会看到「暂未匹配到直链」。
    scrapeError = err.message;
    console.warn("[scraper] 获取聚合信号出错:", err.message);
  }

  // 追加常驻保底源（CCTV5 / CCTV5+ / 咪咕）：探测失效的直接剔除，不给死线路
  const probe = await probeChannels(false, rules);
  const tvDown = [];
  for (const tv of getTvSportsChannels()) {
    if (probe.get(tv.id) === false) {
      tvDown.push(tv.tag);
      continue;
    }
    lines.push(tv);
  }

  // 5. 去重与智能排序：原生直链优先（咪咕/中文 > 其它直链 > 电视广播源 > 网页内嵌）
  const seenUrls = new Set();
  const deduped = [];
  for (const l of lines) {
    if (!l.url || seenUrls.has(l.url)) continue;
    seenUrls.add(l.url);
    deduped.push(l);
  }

  // 直链可用性探测：把实测死链（403/404）沉到底部，可用的排前面。
  // ⚠️ 探测有总预算，超时不再等待剩余线路 —— 不能让"质量优化"把首屏拖成 10 秒。
  // 探测失败（超时）标 ok:null，不误判为死链，保留用户手动尝试的机会。
  const { probeLines } = await import('../src/core/line-probe.js');
  const probeTargets = deduped.filter(l => l.isDirect && l.url && /^https?:\/\//.test(l.url));
  let probeResults = new Map();
  try {
    probeResults = await Promise.race([
      probeLines(probeTargets.map(l => l.url), {
        timeoutMs: 2500,
        concurrency: 8,
        // 与代理转发同一套判定口径：探测说可用、代理却 403 的分叉必须消失
        resolveHost: probeHostResolver(rules)
      }),
      new Promise(resolve => setTimeout(() => resolve(new Map()), 5000))
    ]);
  } catch {
    // 探测本身失败不影响原有返回 —— 线路还是能手动点的
  }
  for (const l of deduped) {
    const r = probeResults.get(l.url);
    if (r) {
      l.probeOk = r.ok;       // true=可用 / false=不可用 / null=未知（超时）
      l.probeStatus = r.status; // ok | dead（源站没有）| blocked（本地拦截）| unknown
      l.probeReason = r.reason;
      if (r.width) l.probeWidth = r.width;
      if (r.height) l.probeHeight = r.height;
      if (r.bitrateKbps) l.probeBitrateKbps = r.bitrateKbps;
      if (r.codec) l.probeCodec = r.codec;
      if (r.qualityTier) l.probeQualityTier = r.qualityTier;
      if (r.qualityLabel) l.probeQualityLabel = r.qualityLabel;
      // 档位是否来自真实分辨率（false = 只是按码率估的，界面要加「≈」）
      l.probeQualityResolved = r.qualityResolved === true;
    }
  }

  /**
   * 排序：可用性 → 画质 → 来源偏好
   *
   * 为什么要拆成三档而不是一锅炖的加权：
   *   此前把「来源偏好」（咪咕 100 / 中文 90 / 直链 80 …，跨度 90 分）和
   *   「画质加成」（最高 35 分）直接相加 —— 来源偏好完全压过画质，
   *   一条 720p 的咪咕线会排在一条 1080p 的中文线前面。
   *   现在画质权重放大到 100 分一档，来源偏好只在同档位内做取舍。
   */
  const QUALITY_RANK = { '4k': 6, bluray: 5, '1080p': 4, hd: 3, sd: 2 };
  /** 分辨率未知（探测超时 / 解不出参数集）按标清档处理，不至于沉底 */
  const QUALITY_UNKNOWN_RANK = 2;
  const DEAD_SCORE = -1000;

  const scoreLine = (l) => {
    // 探测明确的死链最先沉底；可用线路优先；未知（超时）保持原位置
    if (l.probeOk === false) return DEAD_SCORE;
    const lid = String(l.id ?? '');
    let source;
    if (l.isDirect && /咪咕/i.test(l.name)) source = 10;
    else if (l.isDirect && /中文|超清/i.test(l.name)) source = 9;
    else if (l.isDirect && !lid.startsWith('tv-') && !lid.startsWith('m3u-')) source = 8;
    else if (lid.startsWith('tv-') || lid.startsWith('m3u-')) source = 7;
    else if (l.kind === 'embed') source = 3;
    else source = 0;
    const quality = QUALITY_RANK[l.probeQualityTier] ?? QUALITY_UNKNOWN_RANK;
    return quality * 100 + source;
  };

  deduped.sort((a, b) => scoreLine(b) - scoreLine(a));

  const room = matched.room;
  return {
    ok: true,
    matched: Boolean(room),
    // 匹配质量：多候选时是否已按开球时刻选定、结果是否可信
    matchCandidates: matched.candidates,
    matchAmbiguous: matched.ambiguous,
    matchPickedBy: matched.pickedBy,
    gameId: room?.gameId || null,
    gameTitle: room ? room.homeRaw + " vs " + room.awayRaw : null,
    statusText: room?.statusText || null,
    isLive: room?.isLive || false,
    // 抓取环节失败（如四个镜像全挂）。非 null 时界面应与「今天确实没这场」区分开
    scrapeError,
    // 保底源失效清单（签名过期等）。非空时界面应明确提示，而不是让用户点了没反应
    tvChannelsDown: tvDown,
    // 保底配置的落点路径：界面要告诉用户「官方直达」该去哪里填/更新
    tvChannelsConfigPath: tvChannelsTarget().configPath,
    // 聚合站里没能匹配到球队的条目，用于持续补别名（含 MLB/NBA 等非足球噪声）
    unmatchedTeams: unmatchedTeams.slice(0, 30),
    lines: deduped
  };
}
