/**
 * 平台「推荐歌单」（发现页那种：封面 + 歌单名 + 曲目数）—— 服务端抓取与归一化。
 *
 * 与项目里已有的两种「歌单」严格区分：
 * - 「我的歌单」= 用户自建（src/lib/db.ts musicPlaylist 表），本模块不碰；
 * - 「为你推荐」= 歌曲榜单（server.ts 的 NETEASE_CHARTS 热歌/新歌/飙升/原创），本模块不碰；
 * - 本模块只做**平台推荐歌单**：一串 {id, name, cover, trackCount} 卡片，
 *   点进去用既有 /api/music/detail?type=playlist 拉曲目。
 *
 * 数据源与容错（两条通道都免登录可用，Lead 已独立复核）：
 * 1. 主通道 music.163.com/api/personalized/playlist —— 顶层字段 **result**；
 * 2. 备用通道 music.163.com/api/playlist/list —— 顶层字段 **playlists**。
 *    两者字段路径不同，因此**各写一个 parse 函数**，不做 data.result || data.playlists 这类合并解包：
 *    字段名对不上时合并写法会静默拿空数组，出问题也定位不到是哪条通道挂的。
 *
 * 三条硬规则：
 * - 字段缺失的条目整条丢弃，绝不渲染半张破卡（没有 id / 没有名字 = 不可点 → 直接丢）；
 * - 通道返回非 200 或结构不符 → 换下一条通道；两条都挂 → 返回空数组 + 中文 error；
 * - 永不抛错：上游异常一律收敛成 error 字段，路由层固定 200。
 */

import type { MusicPlaylist } from '@/lib/types';
import { fetchUpstream } from '@/lib/fetch-utils';

/** 主通道：网易云「个人推荐」歌单（免登录公开接口） */
export const NETEASE_PERSONALIZED_URL = 'https://music.163.com/api/personalized/playlist';
/** 备用通道：网易云歌单广场按热度（免登录公开接口） */
export const NETEASE_TOPLIST_URL = 'https://music.163.com/api/playlist/list';

/**
 * 推荐歌单拉取超时。
 *
 * 沿用 commit 967ea47 的教训：推荐区曾因 6s 早退在慢网（跨洋家宽）下常态空屏，
 * 后来放宽到 15s 才稳定。这里服务端直接给 25s（与 CHART_TIMEOUT_MS 同档），
 * 前端不做「到点就放弃」的计时器——宁可让用户多等两秒，也不要给他们一个假的空状态。
 */
export const RECOMMEND_TIMEOUT_MS = 25000;

/** 推荐歌单缓存时长：5 分钟，与歌曲列表同档 */
export const RECOMMEND_CACHE_TTL_MS = 5 * 60 * 1000;
/** 过期兜底：TTL 过后 1 小时内仍可拿旧数据顶慢网（与榜单一致） */
export const RECOMMEND_STALE_TTL_MS = 60 * 60 * 1000;

/** 单次最多返回多少张卡片 */
export const RECOMMEND_PLAYLIST_LIMIT = 12;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function neteaseHeaders(): Record<string, string> {
  return { 'User-Agent': UA, Referer: 'https://music.163.com/' };
}

interface CacheEntry {
  playlists: MusicPlaylist[];
  storedAt: number;
  expiresAt: number;
}

const recommendCache = new Map<string, CacheEntry>();

/** 测试钩子：清空推荐缓存 */
export function __resetRecommendCache(): void {
  recommendCache.clear();
}

/** 上游「一条原始歌单」的宽松视图：两条通道字段名不同，取值时逐个兜底 */
interface RawPlaylistLike {
  id?: unknown;
  name?: unknown;
  coverImgUrl?: unknown;
  picUrl?: unknown;
  cover?: unknown;
  trackCount?: unknown;
  trackNumber?: unknown;
  creator?: { nickname?: unknown } | unknown;
  copywriter?: unknown;
}

function stringOf(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function positiveIntOf(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function creatorNameOf(v: RawPlaylistLike): string | undefined {
  const c = v.creator;
  if (c && typeof c === 'object') {
    const nick = (c as { nickname?: unknown }).nickname;
    const s = stringOf(nick);
    if (s) return s;
  }
  return undefined;
}

/**
 * 单条原始数据 → MusicPlaylist。
 * 缺 id 或缺 name 返回 null（不可点击 / 不可描述 = 丢弃，绝不渲染半张卡）。
 * 缺 cover / trackCount 仍保留卡片——那些只是展示降级，不影响「点进去听」。
 */
export function normalizeRecommendPlaylist(raw: unknown, source = 'netease'): MusicPlaylist | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as RawPlaylistLike;
  const id = stringOf(v.id);
  const name = stringOf(v.name);
  if (!id || !name) return null;
  const cover = stringOf(v.coverImgUrl) || stringOf(v.picUrl) || stringOf(v.cover);
  const trackCount = positiveIntOf(v.trackCount) ?? positiveIntOf(v.trackNumber);
  const description = stringOf(v.copywriter);
  const playlist: MusicPlaylist = { id, name, source };
  if (cover) playlist.cover = cover;
  if (trackCount !== undefined) playlist.trackCount = trackCount;
  const creator = creatorNameOf(v);
  if (creator) playlist.creator = creator;
  if (description) playlist.description = description;
  return playlist;
}

/** 从任意数组里逐条归一化；坏条目直接跳过 */
function collectFrom(list: unknown, source: string, limit: number): MusicPlaylist[] {
  if (!Array.isArray(list)) return [];
  const out: MusicPlaylist[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const pl = normalizeRecommendPlaylist(item, source);
    if (!pl || seen.has(pl.id)) continue;
    seen.add(pl.id);
    out.push(pl);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 主通道解析：数据在顶层 result。
 * 结构不符（没有 result 数组）抛错，由调用方切备用通道——这样「哪条通道挂了」在 error 里可区分。
 */
export function parsePersonalizedPayload(data: unknown, limit = RECOMMEND_PLAYLIST_LIMIT): MusicPlaylist[] {
  const result = (data as { result?: unknown } | null)?.result;
  if (!Array.isArray(result)) throw new Error('个人推荐接口结构不符（缺少 result 数组）');
  return collectFrom(result, 'netease', limit);
}

/**
 * 备用通道解析：数据在顶层 playlists。
 * 注意与主通道字段路径不同，故意分成两个函数，避免合并解包。
 */
export function parseToplistPayload(data: unknown, limit = RECOMMEND_PLAYLIST_LIMIT): MusicPlaylist[] {
  const playlists = (data as { playlists?: unknown } | null)?.playlists;
  if (!Array.isArray(playlists)) throw new Error('歌单广场接口结构不符（缺少 playlists 数组）');
  return collectFrom(playlists, 'netease', limit);
}

/** 构造上游 URL（主通道需 limit；备用通道需 cat/order/limit/offset） */
export function personalizedUrl(limit: number): string {
  const sp = new URLSearchParams({ limit: String(limit) });
  return NETEASE_PERSONALIZED_URL + '?' + sp.toString();
}

export function toplistUrl(limit: number): string {
  const sp = new URLSearchParams({ cat: '全部', order: 'hot', limit: String(limit), offset: '0' });
  return NETEASE_TOPLIST_URL + '?' + sp.toString();
}

export interface RecommendResult {
  playlists: MusicPlaylist[];
  /** 两条通道都失败时的中文说明；成功时无此字段 */
  error?: string;
  /** 数据来自备用通道（主通道挂了） */
  fallback?: boolean;
  /** 慢网兜底：返回的是上次缓存的旧数据 */
  stale?: boolean;
  /** 实际抓取耗时（ms），排查慢网用 */
  ms?: number;
}

/** 单次上游抓取：非 200 抛错，JSON 解析失败抛错 */
async function fetchJson(url: string, fetcher: typeof fetchUpstream): Promise<unknown> {
  const res = await fetcher(url, {
    timeoutMs: RECOMMEND_TIMEOUT_MS,
    retries: 1,
    headers: neteaseHeaders(),
  });
  if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
  return (await res.json()) as unknown;
}

/**
 * 拉平台推荐歌单。
 *
 * 顺序：内存缓存 → 主通道（result）→ 备用通道（playlists）→ 过期缓存兜底 → 空数组 + error。
 * 永不抛错，永不编造：拿不到就是空数组 + 中文原因。
 */
export async function fetchRecommendedPlaylists(params: {
  limit?: number;
  /** 测试注入：默认走 fetchUpstream（含 SSRF 校验与超时） */
  fetcher?: typeof fetchUpstream;
  /** 强制绕过缓存（前端「重试」按钮用） */
  force?: boolean;
} = {}): Promise<RecommendResult> {
  const limit = Math.max(1, Math.min(RECOMMEND_PLAYLIST_LIMIT, Number(params.limit) || RECOMMEND_PLAYLIST_LIMIT));
  const fetcher = params.fetcher ?? fetchUpstream;
  const cacheKey = 'recommend:' + limit;
  const now = Date.now();

  if (!params.force) {
    const hit = recommendCache.get(cacheKey);
    if (hit && now <= hit.expiresAt) return { playlists: hit.playlists };
  }

  const started = Date.now();
  const failures: string[] = [];

  // 主通道：personalized（result）
  try {
    const data = await fetchJson(personalizedUrl(limit), fetcher);
    const playlists = parsePersonalizedPayload(data, limit);
    if (playlists.length > 0) {
      recommendCache.set(cacheKey, {
        playlists,
        storedAt: Date.now(),
        expiresAt: Date.now() + RECOMMEND_CACHE_TTL_MS,
      });
      return { playlists, ms: Date.now() - started };
    }
    failures.push('个人推荐为空');
  } catch (err) {
    failures.push('个人推荐：' + (err instanceof Error ? err.message : String(err)));
  }

  // 备用通道：歌单广场（playlists）
  try {
    const data = await fetchJson(toplistUrl(limit), fetcher);
    const playlists = parseToplistPayload(data, limit);
    if (playlists.length > 0) {
      recommendCache.set(cacheKey, {
        playlists,
        storedAt: Date.now(),
        expiresAt: Date.now() + RECOMMEND_CACHE_TTL_MS,
      });
      return { playlists, fallback: true, ms: Date.now() - started };
    }
    failures.push('歌单广场为空');
  } catch (err) {
    failures.push('歌单广场：' + (err instanceof Error ? err.message : String(err)));
  }

  // 慢网兜底：TTL 已过但数据还在，先给旧的（明确 stale，UI 加一句提示）
  const stale = recommendCache.get(cacheKey);
  if (stale && Date.now() - stale.storedAt <= RECOMMEND_STALE_TTL_MS && stale.playlists.length > 0) {
    return {
      playlists: stale.playlists,
      stale: true,
      error: '音源响应慢，先展示上次取到的推荐歌单',
      ms: Date.now() - started,
    };
  }

  return {
    playlists: [],
    error: '暂时取不到推荐歌单（' + failures.join('；') + '），可稍后重试',
    ms: Date.now() - started,
  };
}

/** 缓存写回（单测/预热用） */
export function __seedRecommendCache(playlists: MusicPlaylist[], limit = RECOMMEND_PLAYLIST_LIMIT): void {
  recommendCache.set('recommend:' + limit, {
    playlists,
    storedAt: Date.now(),
    expiresAt: Date.now() + RECOMMEND_CACHE_TTL_MS,
  });
}

/**
 * 把任意上游异常收敛成中文错误文案。
 * 与 server.ts 的 describeMusicError 同语义，但本模块自包含：
 * 只依赖 fetch-utils，不把整条音源适配器链拉进单测。
 */
export function describeRecommendError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/503|502|504|限流|非 JSON|not JSON/.test(msg)) return '音源暂时不可用（上游限流），请稍后重试';
  if (/timeout|aborted|超时/i.test(msg)) return '音源响应超时，请稍后重试';
  return msg ? '取推荐歌单失败：' + msg : '取推荐歌单失败，请稍后重试';
}
