#!/usr/bin/env node
/**
 * LibreTV Plus 源库探活脚本（纯 Node，无第三方依赖）
 *
 * 用法：
 *   node scripts/probe-sources.mjs                 # 探活 ../../sources/libretv-sources.json
 *   node scripts/probe-sources.mjs --limit=10      # 只探前 10 条点播源（调试用）
 *   node scripts/probe-sources.mjs --json=report.json  # 额外写出机器可读报告
 *   node scripts/probe-sources.mjs --update         # 按最新结果回写清单的检测元数据（生成时间/实测耗时）
 *
 * 规则（与站点运行时一致）：
 * - 上游地址一律先过公网校验（等价 src/lib/ssrf.ts 的 isValidProxyUrl / isPrivateIP），内网地址直接判失败；
 * - 并发 <= 8，单请求超时 8s，失败不影响退出码（源失效是常态，不是脚本故障）；
 * - 点播源判定：?ac=list 能返回 class 数组（分类数）+ ?ac=videolist&wd= 能搜到结果 + 搜索结果的第一条详情能解析出 m3u8；
 * - 直播源判定：M3U 可解析出频道数 + 按中文关键词抽样（央视/卫视/省市/港澳台）校验频道流是否返回 #EXTM3U。
 */
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIST = path.resolve(HERE, '..', '..', 'sources', 'libretv-sources.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const CONCURRENCY = 8;
const TIMEOUT_MS = 8000;
const SEARCH_KEYWORD = '斗罗大陆';
/** 直播抽样关键词：只抽中文频道，避免全落在 IPv6 / 境外频道上 */
const LIVE_KEYWORDS = /CCTV|央视|卫视|凤凰|TVB|翡翠|TVBS|香港|澳门|台湾|京|沪|津|渝|冀|晋|辽|吉|黑|苏|浙|皖|闽|赣|鲁|豫|鄂|湘|粤|桂|琼|川|贵|云|陕|甘|青|宁|新|藏|蒙/;

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith('--' + name));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

// —— SSRF 白名单判定（与 src/lib/ssrf.ts 同规则，脚本保持零依赖故内联） ——
function isPrivateIP(ip) {
  let v = String(ip).trim().replace(/^\[+|\]+$/g, '');
  const mapped = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v.replace(/^0:0:0:0:0:/i, '::'));
  if (mapped) v = mapped[1];
  if (/^(127\.|0\.0\.0\.0$|::1$|::$|fe80:|fc|fd)/i.test(v)) return true;
  if (v.startsWith('10.') || v.startsWith('192.168.') || v.startsWith('169.254.') || v.startsWith('100.64.') || v.startsWith('192.0.0.')) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(v);
}

async function checkPublic(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '仅支持公网 http/https';
    const host = u.hostname.replace(/^\[+|\]+$/g, '');
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(host)) return '地址不在允许范围内';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      return isPrivateIP(host) ? '地址不在允许范围内（内网地址）' : null;
    }
    const addrs = await dns.lookup(host, { all: true });
    return addrs.some((a) => isPrivateIP(a.address)) ? '地址不在允许范围内（解析到内网）' : null;
  } catch {
    return null; // 解析失败不预判，交给请求本身报错（与站点运行时一致）
  }
}

async function fetchText(url, extraHeaders = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...extraHeaders },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      error: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? '超时' : String(err?.message || err).slice(0, 80),
    };
  }
}

/** 提取 m3u8 分集地址：$$$ 分组优先取含 m3u8 的线路，# 分集取 $ 之后 */
function pickM3u8(playUrl) {
  if (!playUrl) return '';
  const groups = String(playUrl).split('$$$');
  const group = groups.find((g) => /\.m3u8/i.test(g)) || groups[0] || '';
  for (const part of group.split('#')) {
    const idx = part.indexOf('$');
    const u = idx >= 0 ? part.slice(idx + 1) : part;
    if (/\.m3u8/i.test(u)) return u;
  }
  return '';
}

function parseM3uChannels(text) {
  const out = [];
  let title = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTINF/i.test(line)) {
      const stripped = line.replace(/[a-zA-Z0-9_-]+="[^"]*"/g, '');
      const comma = stripped.indexOf(',');
      title = (comma >= 0 ? stripped.slice(comma + 1) : stripped).trim();
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      const u = new URL(line, undefined);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.push({ name: title, url: u.href });
    } catch {
      /* 相对地址/非法地址忽略 */
    }
    title = '';
  }
  return out;
}

async function probeVod(entry) {
  const base = String(entry.url).replace(/\/+$/, '');
  const blocked = await checkPublic(base);
  if (blocked) return { kind: 'vod', name: entry.name, url: base, ok: false, error: blocked };

  const list = await fetchText(base + '?ac=list');
  if (!list.ok) {
    return { kind: 'vod', name: entry.name, url: base, ok: false, ms: list.ms, error: list.error || 'HTTP ' + list.status };
  }
  let categories = 0;
  try {
    const json = JSON.parse(list.text);
    categories = Array.isArray(json?.class) ? json.class.length : 0;
  } catch {
    return { kind: 'vod', name: entry.name, url: base, ok: false, ms: list.ms, error: '分类接口返回非 JSON' };
  }
  if (!categories) return { kind: 'vod', name: entry.name, url: base, ok: false, ms: list.ms, error: '分类接口无 class 数据' };

  const search = await fetchText(base + '?ac=videolist&wd=' + encodeURIComponent(SEARCH_KEYWORD));
  let hits = 0;
  let firstId = '';
  if (search.ok) {
    try {
      const json = JSON.parse(search.text);
      const arr = Array.isArray(json?.list) ? json.list : [];
      hits = arr.length;
      firstId = arr[0]?.vod_id ? String(arr[0].vod_id) : '';
    } catch {
      /* 搜索失败按 0 命中处理 */
    }
  }

  // 端到端：详情能否解析出可访问的 m3u8（这一步最能反映"能不能真的看"）
  let playOk = false;
  let playMs = 0;
  let playError = '';
  if (firstId) {
    const detail = await fetchText(base + '?ac=videolist&ids=' + encodeURIComponent(firstId));
    let m3u8 = '';
    if (detail.ok) {
      try {
        const json = JSON.parse(detail.text);
        m3u8 = pickM3u8(json?.list?.[0]?.vod_play_url);
      } catch {
        /* ignore */
      }
    }
    if (!m3u8) {
      playError = '详情中未找到 m3u8 地址';
    } else {
      const head = await fetchText(m3u8, { Range: 'bytes=0-2047' });
      playMs = head.ms;
      playOk = head.ok && /^#EXTM3U/.test(head.text.trim());
      if (!playOk) playError = head.error || '播放地址返回 HTTP ' + head.status;
    }
  } else {
    playError = '搜索无结果，无法验证播放';
  }

  return {
    kind: 'vod',
    name: entry.name,
    url: base,
    ok: categories > 0 && hits > 0 && playOk,
    listMs: list.ms,
    searchMs: search.ms,
    categories,
    searchHits: hits,
    playMs,
    playOk,
    playError: playOk ? undefined : playError,
  };
}

async function probeLive(entry) {
  const url = String(entry.url);
  const blocked = await checkPublic(url);
  if (blocked) return { kind: 'live', name: entry.name, url, ok: false, error: blocked };

  const res = await fetchText(url);
  if (!res.ok) return { kind: 'live', name: entry.name, url, ok: false, ms: res.ms, error: res.error || 'HTTP ' + res.status };
  if (!/^\s*#EXTM3U/i.test(res.text)) return { kind: 'live', name: entry.name, url, ok: false, ms: res.ms, error: '不是 M3U 播放列表' };

  const channels = parseM3uChannels(res.text);
  const groups = new Set(channels.map((c) => (c.name.match(/^\S*/) || [''])[0]).filter(Boolean));
  const picked = channels.filter((c) => LIVE_KEYWORDS.test(c.name));
  // 均匀抽 6 个中文频道，串行校验（避免把自家服务器打出风控）
  const step = Math.max(1, Math.floor(picked.length / 6));
  const samples = [];
  for (let i = 0; i < picked.length && samples.length < 6; i += step) samples.push(picked[i]);
  let sampledOk = 0;
  for (const ch of samples) {
    const head = await fetchText(ch.url, { Range: 'bytes=0-2047' });
    if (head.ok && /^#EXTM3U/.test(head.text.trim())) sampledOk += 1;
  }

  const epg = typeof entry.epg === 'string' && entry.epg ? await checkPublic(entry.epg) : null;
  return {
    kind: 'live',
    name: entry.name,
    url,
    ok: channels.length > 0 && (samples.length === 0 || sampledOk > 0),
    ms: res.ms,
    channels: channels.length,
    liveGroups: groups.size,
    sampled: samples.length,
    sampledOk,
    epg,
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

function pad(s, n) {
  const str = String(s ?? '');
  // 中文按 2 列宽计算，保证终端表格对齐
  const w = [...str].reduce((acc, ch) => acc + (/[\u4e00-\u9fa5\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
}

async function main() {
  const listPath = arg('list', DEFAULT_LIST);
  if (!fs.existsSync(listPath)) {
    console.error('找不到源清单：' + listPath);
    process.exit(1);
  }
  const list = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  const limit = Number(arg('limit', 0)) || 0;
  let vod = Array.isArray(list.sources) ? list.sources : [];
  let live = Array.isArray(list.liveSources) ? list.liveSources : [];
  if (limit) {
    vod = vod.slice(0, limit);
    live = live.slice(0, limit);
  }

  console.log('LibreTV Plus 源库探活  并发=' + CONCURRENCY + '  超时=' + TIMEOUT_MS + 'ms');
  console.log('清单：' + listPath);
  console.log('开始时间：' + new Date().toISOString());

  const startedAll = Date.now();
  const vodResults = await mapLimit(vod, CONCURRENCY, probeVod);
  console.log('\n== 点播采集站（' + vodResults.filter((r) => r.ok).length + '/' + vodResults.length + ' 通过）==');
  console.log(pad('状态', 6) + pad('源名', 16) + pad('分类', 6) + pad('搜索', 6) + pad('列表ms', 8) + pad('搜索ms', 8) + pad('播放ms', 8) + '说明');
  for (const r of vodResults) {
    console.log(
      pad(r.ok ? '✅' : '❌', 6) +
        pad(r.name, 16) +
        pad(r.categories ?? '-', 6) +
        pad(r.searchHits ?? '-', 6) +
        pad(r.listMs ?? '-', 8) +
        pad(r.searchMs ?? '-', 8) +
        pad(r.playMs ?? '-', 8) +
        (r.error || r.playError || '')
    );
  }

  const liveResults = await mapLimit(live, CONCURRENCY, probeLive);
  console.log('\n== 直播源（' + liveResults.filter((r) => r.ok).length + '/' + liveResults.length + ' 通过）==');
  console.log(pad('状态', 6) + pad('源名', 22) + pad('频道', 7) + pad('抽样', 8) + pad('耗时ms', 8) + '说明');
  for (const r of liveResults) {
    console.log(
      pad(r.ok ? '✅' : '❌', 6) +
        pad(r.name, 22) +
        pad(r.channels ?? '-', 7) +
        pad(r.sampled ? r.sampledOk + '/' + r.sampled : '-', 8) +
        pad(r.ms ?? '-', 8) +
        (r.error || (r.epg ? 'EPG 不可用' : ''))
    );
  }

  const report = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAll,
    concurrency: CONCURRENCY,
    timeoutMs: TIMEOUT_MS,
    summary: {
      vodTotal: vodResults.length,
      vodOk: vodResults.filter((r) => r.ok).length,
      liveTotal: liveResults.length,
      liveOk: liveResults.filter((r) => r.ok).length,
    },
    sources: vodResults,
    liveSources: liveResults,
  };

  const jsonOut = arg('json', '');
  if (jsonOut && jsonOut !== true) {
    fs.writeFileSync(path.resolve(process.cwd(), String(jsonOut)), JSON.stringify(report, null, 2));
    console.log('\n报告已写入：' + path.resolve(process.cwd(), String(jsonOut)));
  }

  if (arg('update', false) === true) {
    const recent = (results) => results.filter((r) => r.ok).map((r) => r.url);
    const keepOk = (arr, okUrls) => arr.filter((e) => okUrls.includes(String(e.url).replace(/\/+$/, '')));
    const next = {
      ...list,
      generatedAt: report.generatedAt,
      health: { vod: report.summary.vodOk, vodTotal: report.summary.vodTotal, live: report.summary.liveOk, liveTotal: report.summary.liveTotal },
      sources: keepOk(vod, recent(vodResults)),
      liveSources: keepOk(live, recent(liveResults)),
    };
    fs.writeFileSync(listPath, JSON.stringify(next, null, 2) + '\n');
    console.log('已回写清单（剔除本次未通过的源）：' + listPath);
  }

  console.log('\n总耗时：' + ((Date.now() - startedAll) / 1000).toFixed(1) + 's');
  // 源失效是常态：只要脚本自身跑通就返回 0，便于放进 CI 定时任务
  process.exit(0);
}

main().catch((err) => {
  console.error('探活脚本异常：' + (err?.stack || err));
  process.exit(1);
});
