/**
 * Kazumi 规则引擎（Next.js 版）。
 *
 * 兼容 Kazumi（Predidit/Kazumi）插件规则的核心语义：
 *  - searchMode=api：搜索走 JSON 接口，用 JSONPath 取列表/名称/来源；
 *  - chapterMode=api：章节走 JSON 接口，支持 nested（roads→episodes）与
 *    delimited（"名称\$地址#名称\$地址" 这种字符串）两种格式；
 *  - searchMode/chapterMode=xpath：直接对 HTML 跑 XPath 选择器；
 *  - 混合规则（如 moonci：搜索 JSON + 章节 HTML）同样支持；
 *  - 搜索 URL 里的 @keyword / {keyword} 都会被 URL 编码后的关键词替换，
 *    相对地址用 baseURL 归一化。
 *
 * 与 Kazumi 的差异（都是为了在服务端更安全/更好用）：
 *  - 所有上游请求都走 LibreTV 的 fetchUpstream（超时 + 重试 + 逐跳 SSRF 校验）；
 *  - 不执行规则里的自定义 JS（Kazumi 的 captchaScript），遇到验证页直接报可读错误；
 *  - 章节页若是「网页」而不是「直链 m3u8」，会继续在页面里找播放地址
 *    （video/source/iframe/常见的 <script> 变量），找不到就原样返回详情页地址，
 *    由播放页的换源面板兜底。
 */

import type { AnimeEpisode, AnimeResultItem, AnimeRule } from '../types';
import { fetchUpstream } from '../fetch-utils';
import { getAttribute, parseHtml, textContent, type DomElement } from './html-dom';
import { selectElements } from './xpath';
import { isJsonPathSelector, readJsonPath, readJsonPathFirst, textOf } from './jsonpath';
import { buildSearchUrl } from './rule-types';

export class AnimeRuleError extends Error {
  /** 机器可读的错误码，便于前端区分「规则坏了」和「站点挂了」 */
  code: 'invalid_rule' | 'upstream' | 'parse' | 'captcha' | 'unsupported';
  constructor(code: AnimeRuleError['code'], message: string) {
    super(message);
    this.name = 'AnimeRuleError';
    this.code = code;
  }
}

export interface RuleParseResult<T> {
  items: T;
  /** 解析过程中的告警（如某个条目缺字段被跳过），用于接口返回与排障 */
  diagnostics: string[];
}

const MAX_ITEMS = 60;

/** 把相对地址归一化为绝对地址；已是绝对地址则原样返回 */
export function resolveUrl(baseUrl: string, raw: string): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  try {
    return new URL(value, baseUrl || undefined).href;
  } catch {
    return value;
  }
}

/** 取节点文本并压掉多余空白（规则里的 searchName 常用） */
function nodeText(node: DomElement | null): string {
  if (!node) return '';
  return textContent(node).replace(/\s+/g, ' ').trim();
}

/** 元素的 href/src 等地址属性：XPath 规则里 <a> 通常就指 href */
function nodeHref(node: DomElement | null): string {
  if (!node) return '';
  for (const name of ['href', 'data-href', 'data-url', 'src', 'data-src', 'data-original']) {
    const value = getAttribute(node, name);
    if (value) return value.trim();
  }
  return '';
}

/**
 * 按 JSONPath 取值；不含 $ 时按「XPath 选择器」处理，返回首个匹���元素的文本或属性。
 * 章节规则里 $ 是 JSONPath，而 .//a 是 XPath —— 用首个字符区分即可。
 */
function pickJson(document: unknown, selector: string | undefined, fallback = ''): string {
  if (!selector) return fallback;
  const value = readJsonPathFirst(document, selector);
  return textOf(value) || fallback;
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------

/** 一条规则的搜索：返回番剧条目列表（不联网时可单测 parse 部分） */
export function parseSearchResponse(
  rule: AnimeRule,
  payload: { kind: 'json'; data: unknown } | { kind: 'html'; html: string },
): RuleParseResult<AnimeResultItem[]> {
  const diagnostics: string[] = [];
  const items: AnimeResultItem[] = [];
  const listSelector = rule.searchList ?? '';

  if (payload.kind === 'json' || isJsonPathSelector(listSelector)) {
    if (payload.kind !== 'json') {
      throw new AnimeRuleError('parse', '规则声明了 JSONPath 搜索，但响应不是 JSON');
    }
    const rows = readJsonPath(payload.data, listSelector || '$[*]');
    for (const [index, row] of rows.slice(0, MAX_ITEMS).entries()) {
      const title = pickJson(row, rule.searchName);
      const source = pickJson(row, rule.searchResult);
      if (!title || !source) {
        diagnostics.push('搜索结果第 ' + (index + 1) + ' 条缺少标题或链接，已跳过');
        continue;
      }
      const cover = pickJson(row, rule.searchCover);
      // 先取规则自定义的详情地址模板（{id} 占位），否则按 baseUrl 归一化
      const detailTemplate = detailUrlTemplateOf(rule);
      const detailRaw = detailTemplate
        ? detailTemplate.split('{id}').join(encodeURIComponent(source))
        : resolveUrl(rule.baseUrl, source);
      items.push({
        id: source,
        title,
        cover: cover ? resolveUrl(rule.baseUrl, cover) : undefined,
        detailUrl: detailRaw,
        sourceKey: rule.key,
        sourceName: rule.name,
      });
    }
    return { items, diagnostics };
  }

  // XPath 搜索：必须拿到 HTML
  if (payload.kind !== 'html') {
    throw new AnimeRuleError('parse', '规则声明了 XPath 搜索，但响应不是 HTML');
  }
  const root = documentElementOf(payload.html);
  const nodes = listSelector ? selectElements(listSelector, root) : [];
  if (!nodes.length) {
    diagnostics.push('搜索页没有匹配到任何条目（规则可能过期或站点结构已改版）');
    return { items, diagnostics };
  }
  for (const [index, node] of nodes.slice(0, MAX_ITEMS).entries()) {
    const nameNode = rule.searchName ? selectElements(rule.searchName, node)[0] ?? null : null;
    const linkNode = rule.searchResult
      ? selectElements(rule.searchResult, node)[0] ?? null
      : selectElements('.//a', node)[0] ?? null;
    const title = nodeText(nameNode) || nodeText(linkNode);
    const hrefRaw = nodeHref(linkNode) || nodeHref(nameNode);
    if (!title || !hrefRaw) {
      diagnostics.push('搜索结果第 ' + (index + 1) + ' 个节点缺少标题或链接，已跳过');
      continue;
    }
    const detailUrl = resolveUrl(rule.baseUrl, hrefRaw);
    const coverRaw = rule.searchCover ? nodeHref(selectElements(rule.searchCover, node)[0] ?? null) : '';
    items.push({
      id: detailUrl,
      title,
      cover: coverRaw ? resolveUrl(rule.baseUrl, coverRaw) : undefined,
      detailUrl,
      sourceKey: rule.key,
      sourceName: rule.name,
    });
  }
  return { items, diagnostics };
}

/** 规则的详情地址模板：AnimeRule 上没有独立字段，沿用 raw 里的扩展字段 */
function detailUrlTemplateOf(rule: AnimeRule): string {
  const extra = rule as AnimeRule & { detailUrl?: string };
  return typeof extra.detailUrl === 'string' ? extra.detailUrl : '';
}

function documentElementOf(html: string): DomElement {
  const doc = parseHtml(html);
  const element = doc.children.find((node): node is DomElement => node.type === 'element');
  if (!element) throw new AnimeRuleError('parse', '上游返回的 HTML 为空或无法解析');
  return element;
}
// ---------------------------------------------------------------------------
// 章节（剧集）
// ---------------------------------------------------------------------------

/** delimited 格式的默认分隔符（与 Kazumi 的 ApiChapterConfig 默认值一致） */
const ROAD_SEP = '$$$';
const EPISODE_SEP = '#';
const FIELD_SEP = '$';

/** 解析「名称\$地址#名称\$地址」这种字符串列表（Kazumi delimited 格式） */
export function parseDelimitedList(raw: string): { name: string; url: string }[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  const out: { name: string; url: string }[] = [];
  for (const entry of text.split(EPISODE_SEP)) {
    const piece = entry.trim();
    if (!piece) continue;
    const index = piece.indexOf(FIELD_SEP);
    if (index < 0) {
      // 没有名称段时整条当地址（部分站点只给链接）
      out.push({ name: '', url: piece });
      continue;
    }
    out.push({ name: piece.slice(0, index).trim(), url: piece.slice(index + FIELD_SEP.length).trim() });
  }
  return out;
}

function episodeNameOrIndex(name: string, index: number): string {
  const cleaned = name.replace(/\s+/g, '');
  return cleaned || '第' + (index + 1) + '集';
}

/**
 * 解析章节响应 → 线路列表。
 * 兼容三种常见形态：
 *  1. JSON + delimited：$.info.vod_play_from / $.info.vod_play_url（苹果 CMS 系）
 *  2. JSON + nested：$.data.episodes[*] 之类
 *  3. HTML + XPath：chapterRoads 选线路，chapterResult 在每条线路里选剧集
 */
export function parseChapterResponse(
  rule: AnimeRule,
  payload: { kind: 'json'; data: unknown } | { kind: 'html'; html: string },
): RuleParseResult<{ roads: { name: string; episodes: AnimeEpisode[] }[] }> {
  const diagnostics: string[] = [];
  const roadsSelector = rule.chapterRoads ?? '';
  const episodeSelector = rule.chapterResult ?? '';

  if (isJsonPathSelector(roadsSelector) || isJsonPathSelector(episodeSelector)) {
    if (payload.kind !== 'json') {
      throw new AnimeRuleError('parse', '规则声明了 JSONPath 章节，但响应不是 JSON');
    }
    const roads: { name: string; episodes: AnimeEpisode[] }[] = [];

    // 形态 1：苹果 CMS 的 from/url 双字符串
    const fromRaw = readJsonPath(payload.data, roadsSelector)[0];
    const urlRaw = readJsonPath(payload.data, episodeSelector)[0];
    // 单集站点（如 girigirilove 的剧场版）只有一条 "1080P$url" 记录、没有 # 分隔符，
    // 也要走 delimited 分支，不能用『含 # 才算 delimited』把整条线路丢掉。
    if (typeof fromRaw === 'string' && typeof urlRaw === 'string' && urlRaw.trim()) {
      const roadNames = fromRaw.split(ROAD_SEP).map((name) => name.trim());
      const groups = urlRaw.split(ROAD_SEP);
      for (const [roadIndex, group] of groups.entries()) {
        const episodes: AnimeEpisode[] = [];
        for (const [index, item] of parseDelimitedList(group).entries()) {
          if (!item.url) continue;
          episodes.push({
            id: rule.key + ':' + roadIndex + ':' + index,
            name: episodeNameOrIndex(item.name, index),
            url: resolveUrl(rule.baseUrl, item.url),
            index,
            roadIndex,
            roadName: roadNames[roadIndex] || '线路' + (roadIndex + 1),
          });
        }
        if (episodes.length) {
          roads.push({ name: roadNames[roadIndex] || '线路' + (roadIndex + 1), episodes });
        } else {
          diagnostics.push('线路 ' + (roadIndex + 1) + ' 没有有效剧集，已跳过');
        }
      }
      if (roads.length) return { items: { roads }, diagnostics };
    }

    // 形态 2：nested。roadsPath 命中多个对象，每个对象里再用 episodesPath
    const roadNodes = readJsonPath(payload.data, roadsSelector || '$');
    for (const [roadIndex, roadNode] of roadNodes.entries()) {
      const episodes: AnimeEpisode[] = [];
      const episodeNodes = readJsonPath(roadNode, episodeSelector || '$[*]');
      for (const [index, node] of episodeNodes.entries()) {
        const url = pickJson(node, '$.playUrl') || pickJson(node, '$.url') ||
          pickJson(node, '$.link') || pickJson(node, '$.episodeUrl') || pickJson(node, '$.hls');
        const name = pickJson(node, '$.title') || pickJson(node, '$.name') ||
          pickJson(node, '$.episodeLabel') || pickJson(node, '$.episodeName');
        if (!url) {
          diagnostics.push('线路 ' + (roadIndex + 1) + ' 的第 ' + (index + 1) + ' 集缺少播放地址，已跳过');
          continue;
        }
        episodes.push({
          id: rule.key + ':' + roadIndex + ':' + index,
          name: episodeNameOrIndex(name, index),
          url: resolveUrl(rule.baseUrl, url),
          index,
          roadIndex,
          roadName: pickJson(roadNode, '$.name') || '线路' + (roadIndex + 1),
        });
      }
      if (episodes.length) {
        roads.push({ name: pickJson(roadNode, '$.name') || '线路' + (roadIndex + 1), episodes });
      } else {
        diagnostics.push('线路 ' + (roadIndex + 1) + ' 没有有效剧集，已跳过');
      }
    }
    return { items: { roads }, diagnostics };
  }

  if (payload.kind !== 'html') {
    throw new AnimeRuleError('parse', '规则声明了 XPath 章节，但响应不是 HTML');
  }
  const root = documentElementOf(payload.html);
  const roadNodes = roadsSelector ? selectElements(roadsSelector, root) : [];
  const roads: { name: string; episodes: AnimeEpisode[] }[] = [];
  for (const [roadIndex, roadNode] of roadNodes.entries()) {
    const episodes: AnimeEpisode[] = [];
    const links = episodeSelector ? selectElements(episodeSelector, roadNode) : [];
    for (const [index, link] of links.entries()) {
      const href = nodeHref(link);
      if (!href) continue;
      episodes.push({
        id: rule.key + ':' + roadIndex + ':' + index,
        name: episodeNameOrIndex(nodeText(link), index),
        url: resolveUrl(rule.baseUrl, href),
        index,
        roadIndex,
        roadName: '线路' + (roadIndex + 1),
      });
    }
    if (episodes.length) {
      roads.push({ name: '线路' + (roadIndex + 1), episodes });
    } else {
      diagnostics.push('线路 ' + (roadIndex + 1) + ' 没有有效剧集，已跳过');
    }
  }
  if (!roads.length) diagnostics.push('详情页没有匹配到剧集（规则可能过期）');
  return { items: { roads }, diagnostics };
}

/**
 * 从播放页 HTML 里找真正的媒体地址。
 * 现在的番剧站大多把 m3u8 藏在播放器脚本里，这里覆盖几种最常见写法；
 * 找不到就返回空，由调用方回退到详情页地址。
 */
export function extractPlayableUrl(html: string, pageUrl: string): string {
  const patterns = [
    /"(?:url|videoUrl|playUrl|m3u8|hls)"\s*:\s*"([^"]+?\.m3u8[^"]*)"/i,
    /'(?:url|videoUrl|playUrl|m3u8|hls)'\s*:\s*'([^']+?\.m3u8[^']*)'/i,
    /(https?:\\\/\\\/[^"'\s]+?\.m3u8[^"'\s]*)/i,
    /(https?:\/\/[^"'\s<>]+?\.m3u8[^"'\s<>]*)/i,
    /(https?:\/\/[^"'\s<>]+?\.mp4[^"'\s<>]*)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (!match) continue;
    const raw = (match[1] ?? match[0]).replace(/\\\//g, '/').replace(/\\u0026/g, '&');
    return resolveUrl(pageUrl, raw);
  }
  try {
    const root = documentElementOf(html);
    for (const selector of ['//video[@src]', '//video/source[@src]', '//source[@src]', '//iframe[@src]']) {
      const node = selectElements(selector, root)[0];
      const src = nodeHref(node);
      if (src && /\.(m3u8|mp4)|player|play/i.test(src)) return resolveUrl(pageUrl, src);
    }
  } catch {
    /* 页面不是合法 HTML 时忽略 */
  }
  return '';
}

// ---------------------------------------------------------------------------
// 联网执行
// ---------------------------------------------------------------------------

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

function requestHeaders(rule: AnimeRule, extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent': UA,
    Accept: 'application/json, text/html, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: rule.baseUrl ? rule.baseUrl + '/' : 'https://www.bing.com/',
    ...(rule.headers ?? {}),
    ...(extra ?? {}),
  };
}

async function fetchText(url: string, rule: AnimeRule): Promise<{ text: string; finalUrl: string }> {
  const res = await fetchUpstream(url, {
    headers: requestHeaders(rule),
    timeoutMs: 12000,
    retries: 1,
  });
  if (!res.ok) throw new AnimeRuleError('upstream', '上游返回 HTTP ' + res.status);
  const text = await res.text();
  return { text, finalUrl: url };
}

function looksLikeJson(text: string): boolean {
  const head = text.trimStart()[0];
  return head === '{' || head === '[';
}

/** 搜索：真实联网执行一条规则 */
export async function searchAnime(rule: AnimeRule, keyword: string): Promise<RuleParseResult<AnimeResultItem[]>> {
  const url = buildSearchUrl(rule, keyword);
  if (!url) throw new AnimeRuleError('invalid_rule', '规则的搜索地址缺少 {keyword} 占位符');
  const { text } = await fetchText(url, rule);
  if (looksLikeJson(text)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new AnimeRuleError('parse', '上游返回的 JSON 无法解析');
    }
    return parseSearchResponse(rule, { kind: 'json', data });
  }
  return parseSearchResponse(rule, { kind: 'html', html: text });
}

/**
 * 从详情地址里抠出站内 id（…/25684、…?vod_id=25684、…/id/25684.html 都能命中）。
 */
function extractIdFromUrl(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '';
  const query = text.match(/[?&](?:vod_id|id|vid|aid)=(\d+)/i);
  if (query) return query[1];
  const path = text.match(/\/(\d+)(?:\.html?)?\/?(?:[?#].*)?$/);
  if (path) return path[1];
  return '';
}

/**
 * 详情 + 剧集：真实联网执行一条规则。
 *
 * JSONPath 规则（girigirilove / sorani 这类搜索返回 JSON、详情却是 SPA 网页的站）
 * 必须先走 detailUrl 模板拼出的 JSON 接口：直接抓网页只会拿到空壳，
 * parseChapterResponse 面对 HTML 也无从解析。模板缺失时才退回网页地址。
 */
export async function fetchAnimeEpisodes(
  rule: AnimeRule,
  detailUrl: string,
): Promise<RuleParseResult<{ roads: { name: string; episodes: AnimeEpisode[] }[] }>> {
  const jsonChapter = isJsonPathSelector(rule.chapterRoads ?? '') || isJsonPathSelector(rule.chapterResult ?? '');
  const template = detailUrlTemplateOf(rule);
  const candidates: string[] = [];
  if (jsonChapter && template) {
    const id = extractIdFromUrl(detailUrl);
    if (id && template.includes('{id}')) candidates.push(template.replace(/\{id\}/g, encodeURIComponent(id)));
    if (!candidates.length) candidates.push(template.replace(/\{id\}/g, encodeURIComponent(extractIdFromUrl(detailUrl) || detailUrl)));
  }
  candidates.push(detailUrl || rule.baseUrl);

  let lastError: Error | null = null;
  for (const target of candidates) {
    try {
      const { text } = await fetchText(target, rule);
      if (looksLikeJson(text)) {
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          throw new AnimeRuleError('parse', '上游返回的 JSON 无法解析');
        }
        return parseChapterResponse(rule, { kind: 'json', data });
      }
      // 规则要 JSON 却拿到 HTML：换下一个候选地址，别把空壳当结果
      if (jsonChapter) {
        lastError = new AnimeRuleError('parse', '规则声明了 JSONPath 章节，但响应不是 JSON');
        continue;
      }
      return parseChapterResponse(rule, { kind: 'html', html: text });
    } catch (error) {
      lastError = error instanceof Error ? error : new AnimeRuleError('upstream', '上游请求失败');
    }
  }
  throw lastError ?? new AnimeRuleError('upstream', '上游请求失败');
}

/** 把剧集地址细化成真正的 m3u8（用于「剧集地址是播放页」的老式站点） */
export async function resolveEpisodeMedia(rule: AnimeRule, episodeUrl: string): Promise<string> {
  if (/\.(m3u8|mp4)(\?|$)/i.test(episodeUrl)) return episodeUrl;
  try {
    const { text } = await fetchText(episodeUrl, rule);
    return extractPlayableUrl(text, episodeUrl) || episodeUrl;
  } catch {
    // 播放页抓不到就原样返回，由播放器换源兜底
    return episodeUrl;
  }
}
