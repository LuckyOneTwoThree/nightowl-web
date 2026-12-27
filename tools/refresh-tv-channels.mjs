#!/usr/bin/env node
/**
 * 保底直播频道配置维护工具
 *
 * 背景：
 *   server/tv-channels.local.json 里的直链带**会话级签名**
 *   （SecurityKey / encrypt / timestamp，含客户端 IP 一类个人数据），
 *   源站强校验这组参数 —— 实测改 timestamp 返回 605、去掉 encrypt 返回 403。
 *   所以它必然整体失效，只能由用户本机手工更新；这个文件也不入 git。
 *
 *   手改 JSON 有三件易错的事，本工具把它们收进可断言的纯函数：
 *   ① 漏字段（id / name / kind / isDirect / tag 缺一不可）；
 *   ② 换 URL 时误伤其它频道；
 *   ③ 写回时抹掉用户自己加的备注字段。
 *
 * 用法：
 *   node tools/refresh-tv-channels.mjs                 体检：逐条探测并报告
 *   node tools/refresh-tv-channels.mjs --set tv-cctv5 "<新直链>"
 *   node tools/refresh-tv-channels.mjs --add "<名称>" "<直链>" [--tag <标签>]
 *   node tools/refresh-tv-channels.mjs --m3u server/iptv-sports.local.m3u
 *   node tools/refresh-tv-channels.mjs --list
 *
 * 选项：
 *   --set <id> <url>     替换某条频道的直链（只动这一条）
 *   --add <name> <url>   新增一条频道
 *   --m3u <path>         从本地 M3U 导入体育频道（免签名，长期有效，推荐）
 *   --list               只列出配置，不联网
 *   --json               以 JSON 输出体检结果（便于脚本消费）
 *   --no-probe           跳过联网探测
 *   --config <path>      指定配置文件（文件或目录均可）；默认按落点规则自动解析
 *
 * 落点规则（与 server/tv-channels-paths.js 同一份实现）：
 *   ① --config 显式指定              ② NIGHTOWL_USER_DATA（桌面应用注入）
 *   ③ 平台默认 userData 目录已存在   ④ 仓库内 server/tv-channels.local.json
 *   —— ③ 让「npm run tv:channels」改的就是正在安装的那份，而不是仓库里那份。
 *
 * 退出码：0 = 全部频道可用 / 操作成功；1 = 有频道不可用；2 = 参数或文件错误。
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, sep } from 'node:path';
import { makeHostResolver } from '../server/proxy.js';
import { loadRules } from '../server/proxy.js';
import { guardedFetch } from '../src/core/net-guard.js';
import { parseM3uPlaylist } from '../server/scraper.js';
import {
  TV_CHANNELS_FILENAME,
  ensureTvChannelsFile,
  tvChannelsConfigTarget
} from '../server/tv-channels-paths.js';
import {
  addM3uFile,
  describeProbeResult,
  hasSessionSignature,
  mergeImportedChannels,
  normalizeChannel,
  readConfigShape,
  serializeConfig,
  setChannelUrl
} from '../src/core/tv-channels.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const PROBE_TIMEOUT_MS = 8000;

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = { set: null, add: null, m3u: null, list: false, json: false, probe: true, tag: '', config: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--set') out.set = { id: argv[++i], url: argv[++i] };
    else if (a === '--add') out.add = { name: argv[++i], url: argv[++i] };
    else if (a === '--m3u') out.m3u = argv[++i];
    else if (a === '--tag') out.tag = argv[++i];
    else if (a === '--config') out.config = argv[++i];
    else if (a === '--list') out.list = true;
    else if (a === '--json') out.json = true;
    else if (a === '--no-probe') out.probe = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else return { error: `未知参数：${a}` };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 探测                                                                */
/* ------------------------------------------------------------------ */

/**
 * 探测一条直链是否还活着
 *
 * 与 server/scraper.js 的保底探测同一口径：
 *   · 走 guardedFetch（公网校验，与代理侧一致，避免「探测说可用、代理却 403」）；
 *   · **必须确认内容真的是 HLS 索引** —— 只看 res.ok 的话，
 *     源站返回 200 的 HTML 错误页也会被当成「存活」。
 *
 * @returns {{ok:boolean, reason:string}}
 */
async function probeChannel(url, resolveHost) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const got = await guardedFetch(url, { signal: ac.signal }, { resolveHost });
    if (!got.ok) return { ok: false, reason: got.reason || '地址校验失败' };
    const res = got.res;
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };

    const reader = res.body?.getReader?.();
    if (!reader) {
      const text = await res.text();
      return { ok: /#EXTM3U/i.test(text), reason: /#EXTM3U/i.test(text) ? '' : '非 HLS 索引' };
    }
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
    const ok = /#EXTM3U/i.test(head);
    await reader.cancel?.().catch(() => {});
    return { ok, reason: ok ? '' : '非 HLS 索引' };
  } catch (err) {
    return { ok: false, reason: err?.name === 'AbortError' ? '超时' : err?.message || '请求失败' };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

function loadConfig(configPath) {
  if (!existsSync(configPath)) {
    console.error(`找不到配置文件：${configPath}`);
    console.error('可先复制模板：cp server/tv-channels.example.json server/tv-channels.local.json');
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`配置文件不是合法 JSON：${err.message}`);
    process.exit(2);
  }
  return readConfigShape(parsed);
}

function saveConfig(configPath, shape) {
  writeFileSync(configPath, serializeConfig(shape), 'utf8');
}

/**
 * 解析配置落点，并把「仓库里那份」迁移到应用真正会读的位置
 *
 * 为什么需要迁移：应用读的是 userData（安装版）/ 仓库（开发）两处之一，
 * 而用户此前维护的是仓库里那份。改落点后不迁移的话，用户会以为配置还在，
 * 应用却读不到 —— 表现为「官方直达凭空消失」。
 *
 * @returns {{ target: object, migratedFrom: string|null }}
 */
function resolveTarget(explicit) {
  const target = tvChannelsConfigTarget({ explicit, repoRoot: ROOT });
  let migratedFrom = null;
  if (!existsSync(target.configPath)) {
    const repoConfig = resolve(ROOT, 'server', TV_CHANNELS_FILENAME);
    if (target.source !== 'repo' && existsSync(repoConfig)) {
      try {
        mkdirSync(dirname(target.configPath), { recursive: true });
        copyFileSync(repoConfig, target.configPath);
        migratedFrom = repoConfig;
      } catch (err) {
        console.error(`迁移仓库配置到 ${target.configPath} 失败：${err.message}`);
        process.exit(2);
      }
    } else {
      // 连仓库里都没有 → 建一份空模板，让用户知道去哪儿填
      ensureTvChannelsFile(target.configPath);
    }
  }
  return { target, migratedFrom };
}

/** 落点的人类可读说明（打印出来，避免用户以为改的是另一份文件） */
function describeTarget(target) {
  const labels = {
    explicit: '命令行指定',
    env: '桌面应用 userData',
    app: '已安装桌面版的 userData',
    repo: '仓库目录'
  };
  return `${target.configPath}（${labels[target.source] || target.source}）`;
}

/** URL 里的签名参数不打印 —— 终端回滚、截图、日志都可能外泄 */
function safeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return '(无法解析)';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    console.error('用法：node tools/refresh-tv-channels.mjs [--set <id> <url>] [--add <名称> <url>] [--m3u <路径>] [--list] [--json] [--no-probe]');
    process.exit(2);
  }
  if (args.help) {
    console.log(
      [
        '保底直播频道配置维护',
        '',
        '  node tools/refresh-tv-channels.mjs                    体检：逐条探测并报告',
        '  node tools/refresh-tv-channels.mjs --set <id> <url>   替换某条频道的直链',
        '  node tools/refresh-tv-channels.mjs --add <名称> <url> 新增一条频道',
        '  node tools/refresh-tv-channels.mjs --m3u <路径>       从本地 M3U 导入（免签名）',
        '  node tools/refresh-tv-channels.mjs --list             只列出配置，不联网',
        '  node tools/refresh-tv-channels.mjs --config <路径>    指定配置文件（文件或目录）'
      ].join('\n')
    );
    return;
  }

  const { target, migratedFrom } = resolveTarget(args.config);
  const CONFIG_PATH = target.configPath;
  console.log(`配置落点：${describeTarget(target)}`);
  if (migratedFrom) {
    console.log(`已把仓库里的配置迁移过来：${migratedFrom}`);
    console.log('（应用读的是上面这个落点，以后改这一份即可）');
  }

  const shape = loadConfig(CONFIG_PATH);

  /* ---------- 写操作 ---------- */
  if (args.set || args.add || args.m3u) {
    let channels = shape.channels;

    if (args.set) {
      const r = setChannelUrl(channels, args.set.id, args.set.url);
      if (!r.ok) {
        console.error(`替换失败：${r.reason}`);
        console.error('可用 --list 查看现有频道 id');
        process.exit(2);
      }
      channels = r.channels;
      console.log(`已更新频道 ${r.channel.id} 的直链`);
      console.log(`  ${safeUrl(r.channel.url)}`);
    }

    if (args.add) {
      const ch = normalizeChannel({ name: args.add.name, url: args.add.url, tag: args.tag });
      if (!ch) {
        console.error('新增失败：地址不是合法的 http(s) URL');
        process.exit(2);
      }
      const merged = mergeImportedChannels(channels, [ch]);
      channels = merged.channels;
      console.log(`已新增频道 ${ch.id}（${ch.name}）`);
    }

    let m3uFiles = shape.m3uFiles;
    if (args.m3u) {
      const abs = resolve(target.root, args.m3u);
      if (!existsSync(abs)) {
        console.error(`M3U 文件不存在：${abs}`);
        process.exit(2);
      }
      const text = readFileSync(abs, 'utf8');
      const imported = parseM3uPlaylist(text, { filterSports: true });
      const merged = mergeImportedChannels(channels, imported);
      channels = merged.channels;
      /**
       * 登记路径用**相对配置落点基准目录**的写法
       *
       * 存绝对路径的话，换台机器/换个目录就失效了；而 m3uFiles 的读取逻辑
       * （resolveM3uPath）本来就支持相对基准目录的写法。
       *
       * 基准目录之外的一律拒绝登记：resolveM3uPath 只认基准目录内的相对路径，
       * 登记一个读不到的文件等于留一条永远失效的记录，反而误导排查。
       */
      if (!abs.startsWith(target.root + sep)) {
        console.error(`M3U 文件必须位于 ${target.root} 内：${abs}`);
        console.error('（m3uFiles 只支持相对基准目录的路径，避免换机后失效）');
        process.exit(2);
      }
      const relPath = abs.slice(target.root.length + 1);
      const added = addM3uFile(m3uFiles, relPath);
      m3uFiles = added.m3uFiles;
      console.log(
        `已从 ${args.m3u} 导入：新增 ${merged.added} 条，跳过 ${merged.skipped} 条（重复或地址非法）`
      );
      console.log(`  已在 m3uFiles 登记：${relPath}${added.added ? '' : '（已存在）'}`);
      console.log('  免签名的 IPTV 直链通常能长期使用，比带签名的聚合源更省心。');
    }

    saveConfig(CONFIG_PATH, { channels, m3uFiles, extra: shape.extra });
    console.log(`\n已写入 ${CONFIG_PATH}`);
    console.log('服务按文件 mtime 热重载，无需重启。');
    if (args.probe) return await report(channels);
    return 0;
  }

  /* ---------- 只列出 ---------- */
  if (args.list) {
    for (const c of shape.channels) {
      const sign = hasSessionSignature(c.url) ? '（带签名，会过期）' : '（免签名）';
      console.log(`  ${c.id.padEnd(16)} ${c.name.padEnd(22)} ${sign}`);
      console.log(`  ${' '.repeat(16)} ${safeUrl(c.url)}`);
    }
    if (shape.m3uFiles.length) {
      console.log('\n  本地 M3U 列表：');
      for (const f of shape.m3uFiles) console.log(`    · ${f}`);
    }
    return;
  }

  /* ---------- 默认：体检 ---------- */
  // 退出码要透出：有频道失效时返回 1，方便 CI / 脚本判断
  return await report(shape.channels);
}

/**
 * 逐条探测并报告
 * @returns {Promise<number>} 全部可用返回 0，否则 1
 */
async function report(channels) {
  const rules = loadRules();
  const resolveHost = makeHostResolver(rules);
  const results = [];

  console.log('保底频道体检中…\n');
  for (const c of channels) {
    const r = await probeChannel(c.url, resolveHost);
    const desc = describeProbeResult(r.ok, r.reason);
    results.push({ id: c.id, name: c.name, tag: c.tag, ok: r.ok, reason: r.reason, ...desc });
    const mark = r.ok ? '✅' : desc.tone === 'warn' ? '⚠️ ' : '❌';
    console.log(`  ${mark} ${c.id.padEnd(16)} ${c.name}`);
    console.log(`     ${safeUrl(c.url)}`);
    console.log(`     ${desc.label}${r.reason && !r.ok ? ` · ${r.reason}` : ''}`);
    if (!r.ok && desc.hint) console.log(`     → ${desc.hint}`);
  }

  const dead = results.filter(r => !r.ok);
  console.log('');
  console.log(`共 ${results.length} 条，可用 ${results.length - dead.length} 条，失效 ${dead.length} 条`);
  if (dead.length) {
    console.log('');
    console.log('失效频道的处理办法（按推荐顺序）：');
    console.log('  ① 从咪咕 App / 官网抓一条新直链，再执行：');
    console.log('       node tools/refresh-tv-channels.mjs --set <id> "<新直链>"');
    console.log('  ② 或改用免签名的本地 IPTV 列表（长期有效）：');
    console.log('       node tools/refresh-tv-channels.mjs --m3u server/iptv-sports.local.m3u');
    console.log('     （M3U 里用 #EXTINF 写频道名，系统会自动只保留体育频道）');
    console.log('  提示：以上命令作用于上面打印的那个落点；换机器请加 --config <路径>。');
  }
  return dead.length ? 1 : 0;
}

main()
  .then(code => {
    process.exitCode = code ?? 0;
  })
  .catch(err => {
    console.error(`执行失败：${err?.message || err}`);
    process.exitCode = 2;
  });
