/**
 * 音乐服务端统一封装：搜索 / 直链 / 歌词 / 详情 / 榜单。
 *
 * 三条设计原则（对应 task-3 验收与 Lead 补充要求）：
 * 1. 探测式取链：拿到直链后必须用 Range: bytes=0-0 实际探测一次，
 *    只有 200/206 且 content-type 为音频才返回——上游给的直链里有相当一部分
 *    是 403 防盗链或已过期的签名地址，直接丢给 audio 元素只会得到「播放失败」。
 *    失败自动换下一个候选（同源换码率，再换另一个音源里的同一首歌）。
 * 2. 短 TTL 内存缓存 + 过期即弃：上游直链带时间戳签名（实测 URL 内含
 *    /20261027134156/），过期后必定 403。命中缓存后仍实际探测一次，
 *    避免「缓存把一条死链喂给播放器」。
 * 3. 永不 500：上游 503 / 限流 / 返回 HTML 全部收敛成 error 字段，
 *    路由层固定返回 200，前端按 error 展示中文提示并自动重试。
 *
 * 对外只暴露契约里的类型（src/lib/types.ts「听歌」小节）。
 */

import type {
  MusicTrack,
  MusicUrlResult,
  MusicUrlResponse,
  MusicLyric,
  MusicAlbum,
  MusicPlaylist,
  MusicArtist,
  MusicChart,
  MusicSearchType,
  MusicSearchResponse,
  MusicDetailResponse,
  MusicLyricResponse,
  MusicSourceConfig,
} from '@/lib/types';
import { fetchUpstream, fetchUpstreamJson } from '@/lib/fetch-utils';
import { customSourceAdapterKey } from './custom-source-config';
import { fetchKrc } from './krc-source';
import {
  GD_API,
  MUSIC_SOURCE_KEYS,
  MUSIC_URL_PRIORITY,
  dedupeTracks,
  getAdapter,
  normalizeGdPlaylistTrack,
  normalizeMusicSourceKey,
  neteaseOfficialLyric,
  neteaseOfficialSearch,
  rememberCoverLookup,
  type MusicSourceKey,
} from './sources';

/** trackFromQuery 缺歌名时的占位值；跨源回退要能识别它，不要当真歌名用 */
export const UNKNOWN_TRACK_NAME = '未知歌曲';

/** 直链缓存时长：Lead 要求 5~10 分钟，取 7 分钟 */
export const URL_CACHE_TTL_MS = 7 * 60 * 1000;
/** 歌曲列表/榜单缓存 */
const LIST_CACHE_TTL_MS = 5 * 60 * 1000;
const LYRIC_CACHE_TTL_MS = 30 * 60 * 1000;
const DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
/** 直链探测超时：超过就换下一个候选，用户等不起 */
export const PROBE_TIMEOUT_MS = 8000;
/**
 * 榜单拉取超时。gdstudio 的 types=playlist 一次要吐 ~480KB 原始网易云结构，
 * 实测：机房 1.4~3.0s，家用宽带（跨太平洋）最长 15.8s。
 * 原来写死 10s 会让正常家用网络直接吃到「音源响应超时」——这是真机上抓到的缺陷。
 */
export const CHART_TIMEOUT_MS = 25000;
/** 榜单过期兜底窗口：TTL 过后 1 小时内仍可拿旧数据顶一下慢网 */
const CHART_STALE_TTL_MS = 60 * 60 * 1000;
/** 搜索结果硬上限（与 route 层、契约一致） */
export const MUSIC_SEARCH_LIMIT = 50;

/**
 * 自建网易云音乐 API（稳定音源）。
 *
 * 为什么自建：此前榜单/歌单/详情全走 gdstudio（第三方聚合在线服务），
 * 上游一挂整个音乐 Tab 的榜单/歌单就空。本机部署 NeteaseCloudMusicApi，
 * 经 nginx 灰云子域 dl.lili123.eu.org/musicapi 暴露，实测只读接口
 * （toplist / playlist/detail / search / lyric）3 轮全部稳定。
 *
 * 直链注意：网易云 song/url 对数据中心 IP 有 -460 风控，直链仍走跨源
 * （酷我/落雪，见 MUSIC_URL_PRIORITY），NCM 只做榜单/歌单/歌手/搜索/歌词。
 */
export const NCM_BASE =
  process.env.LIBRETV_NCM_BASE || 'https://dl.lili123.eu.org/musicapi';

async function ncmGet<T>(path: string, params?: Record<string, string | number>): Promise<T> {
  const sp = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const qs = sp.toString();
  const url = NCM_BASE + path + (qs ? '?' + qs : '');
  const data = await fetchUpstreamJson<T>(url, { timeoutMs: CHART_TIMEOUT_MS, retries: 1 });
  if (data && typeof data === 'object' && 'code' in (data as Record<string, unknown>) && (data as { code?: number }).code === 200) return data;
  return data;
}

/** NCM 榜单列表（/toplist 返回 65 个官方榜单，远超 gdstudio 的 4 个） */
interface NcmChartListResp { list?: { id?: number | string; name?: string }[] }
export async function listMusicChartsNcm(): Promise<MusicChart[]> {
  const cacheKey = 'ncm:charts';
  const cached = cacheGet<MusicChart[]>(miscCache, cacheKey);
  if (cached) return cached;
  try {
    const data = await ncmGet<NcmChartListResp>('/toplist');
    const list = (data?.list || [])
      .filter((c) => c?.id != null && c?.name)
      .map((c) => ({ key: String(c.id), name: String(c.name), source: 'netease' as const }));
    if (list.length > 0) cacheSet(miscCache, cacheKey, list, LIST_CACHE_TTL_MS);
    return list;
  } catch {
    return [];
  }
}

// MusicUrlResponse 由 src/lib/types.ts 唯一定义（契约 §10 C1），这里直接复用，
// 不再本地重声明，避免两处字段漂移。服务端额外语义：
// - expiresAt：服务端判定的直链有效期，前端据此提前续链；
// - resolvedSource：实际提供直链的音源（可能因版权差异换源）；
// - track：实际播放的那一条曲目，壳取链后直接交给原生播放器。

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  storedAt: number;
}

const urlCache = new Map<string, CacheEntry<MusicUrlResponse>>();
const miscCache = new Map<string, CacheEntry<unknown>>();
/** 同一曲目的并发取链合并：连续点两次「播放」不应打两次上游 */
const inflight = new Map<string, Promise<MusicUrlResponse>>();

function cacheGet<T>(map: Map<string, CacheEntry<unknown>>, key: string): T | undefined {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return hit.value as T;
}

/**
 * 过期兜底读：TTL 已过但数据还在时照旧返回。
 * 用途是「慢网下宁可给 5 分钟前的榜单，也不要给用户一个『音源响应超时』」——
 * 榜单这类数据几分钟的滞后完全无感，而错误页是硬伤。
 * 只保留 hardTtlMs 之内的条目，超过就真的当它不存在，避免陈旧数据无限续命。
 */
function cacheGetStale<T>(map: Map<string, CacheEntry<unknown>>, key: string, hardTtlMs: number): T | undefined {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.storedAt > hardTtlMs) {
    map.delete(key);
    return undefined;
  }
  return hit.value as T;
}

function cacheSet<T>(map: Map<string, CacheEntry<unknown>>, key: string, value: T, ttlMs: number): void {
  if (map.size > 800) {
    const now = Date.now();
    for (const [k, v] of map) if (now > v.expiresAt) map.delete(k);
    if (map.size > 800) map.clear();
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs, storedAt: Date.now() });
}

/** 强类型视图：让 urlCache 也能传给泛型 cacheGet/cacheSet */
const urlCacheView = urlCache as unknown as Map<string, CacheEntry<unknown>>;

/** 测试钩子：清空全部内存缓存（含在途请求表） */
export function __resetMusicCaches(): void {
  urlCache.clear();
  miscCache.clear();
  inflight.clear();
}

const AUDIO_MIME = /^(audio\/|application\/octet-stream|binary\/octet-stream)/i;

/**
 * 直链探测：Range 取首字节。只用 HEAD 不够——部分 CDN 对 HEAD 返回 200 但对 GET 403。
 * 返回 ok 或带中文原因的失败结果。
 */
export async function probeAudioUrl(
  url: string,
  fetcher: typeof fetchUpstream = fetchUpstream
): Promise<{ ok: boolean; reason?: string; contentType?: string }> {
  if (!url) return { ok: false, reason: '空地址' };
  try {
    const res = await fetcher(url, {
      timeoutMs: PROBE_TIMEOUT_MS,
      headers: { Range: 'bytes=0-0', 'User-Agent': 'PCR/2.0' },
    });
    if (res.status !== 200 && res.status !== 206) {
      try {
        await res.body?.cancel();
      } catch {
        /* 只关心头部，取消 body */
      }
      return { ok: false, reason: '直链不可用（HTTP ' + res.status + '）' };
    }
    const rawType = res.headers.get('content-type');
    const contentType = (rawType || '').toLowerCase();
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    // 只在「响应头明确声明了非音频类型」时拒绝（典型是 200 但内容是 HTML 拦截页，
    // 例如防盗链返回的 text/html）。没有 content-type 的 CDN 一律放行——
    // 缺头不等于坏链，拿它当失败会把可用直链误杀。
    if (rawType && !AUDIO_MIME.test(contentType) && !/mpegurl|mpeg|mp4|aac|flac|ogg/.test(contentType)) {
      return { ok: false, reason: '直链类型异常（' + contentType + '）', contentType };
    }
    return { ok: true, contentType };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : '直链探测失败' };
  }
}

// —— 搜索 ——

/** 搜索内部结果：带上「是否用了官方降级通道」，由 route 组装成 MusicSearchResponse */
export interface MusicSearchResult {
  list: MusicTrack[];
  source: MusicSourceKey;
  /** 数据来自官方备用通道（gdstudio 不可用时） */
  fallback?: boolean;
  error?: string;
}

export async function searchMusic(params: {
  keyword: string;
  source?: string | null;
  page?: number;
  limit?: number;
  /** 用户自定义音源配置（来自 /api/music/search?custom=...）；复用已有协议适配器 + URL 覆盖 */
  custom?: MusicSourceConfig | null;
}): Promise<MusicSearchResult> {
  const keyword = (params.keyword || '').trim().slice(0, 100);
  // 自定义源：按 type 映射到已有适配器；未知类型明确拒绝，不静默降级
  const customSource = params.custom ?? null;
  const customAdapterKey = customSource ? customSourceAdapterKey(customSource.type) : null;
  if (customSource && !customAdapterKey) {
    return { list: [], source: 'netease', error: `不支持的自定义音源类型「${customSource.type}」` };
  }
  if (customSource && customSource.enabled === false) {
    return { list: [], source: 'netease', error: '自定义音源已禁用，请先在音源管理中启用' };
  }
  const source: MusicSourceKey = customAdapterKey ?? normalizeMusicSourceKey(params.source);
  const endpoint = customSource?.url;
  const page = Math.max(1, Math.min(20, Number(params.page) || 1));
  const limit = Math.max(1, Math.min(MUSIC_SEARCH_LIMIT, Number(params.limit) || 20));
  if (!keyword) return { list: [], source };
  const cacheKey = 'search:' + source + ':' + (endpoint || '') + ':' + keyword + ':' + page + ':' + limit;
  const cached = cacheGet<MusicTrack[]>(miscCache, cacheKey);
  if (cached) return { list: cached, source };

  try {
    const adapter = getAdapter(source);
    const raw = await adapter.search({ keyword, page, limit, endpoint });
    const deduped = dedupeTracks(raw, MUSIC_SEARCH_LIMIT);
    const list = customSource ? deduped : await attachSearchCovers(deduped);
    if (list.length > 0) {
      cacheSet(miscCache, cacheKey, list, LIST_CACHE_TTL_MS);
      return { list, source };
    }
  } catch {
    // 落到下面的官方备用通道
  }

  // 自定义协议失败时保留源身份，不能把官方结果改标为用户端点的结果。
  if (customSource) {
    return { list: [], source, error: '自定义音源暂时不可用或没有匹配结果，请检查接口配置' };
  }

  // 降级：网易云官方搜索（joox 搜不到时也用它兜底，避免空结果）
  try {
    const list = await attachSearchCovers(
      dedupeTracks(await neteaseOfficialSearch(keyword, limit), MUSIC_SEARCH_LIMIT)
    );
    if (list.length > 0) {
      cacheSet(miscCache, cacheKey, list, LIST_CACHE_TTL_MS);
      return { list, source: 'netease', fallback: true };
    }
  } catch {
    /* 两条通道都挂了 */
  }
  return {
    list: [],
    source,
    error: '音源暂时不可用（上游限流或网络异常），请稍后重试',
  };
}

export function normalizeSearchType(input: string | null | undefined): MusicSearchType {
  const v = (input || '').trim().toLowerCase();
  if (v === 'album' || v === 'artist' || v === 'playlist') return v;
  return 'song';
}

// —— 自建 NCM 多类型搜索（歌曲/专辑/歌手/歌单） ——

const NCM_SEARCH_TYPE_CODE: Record<MusicSearchType, string> = { song: '1', album: '10', artist: '100', playlist: '1000' };
const NCM_SEARCH_RESULT_KEY: Record<MusicSearchType, string> = { song: 'songs', album: 'albums', artist: 'artists', playlist: 'playlists' };

interface NcmSearchResp {
  result?: {
    songs?: unknown[];
    albums?: unknown[];
    artists?: unknown[];
    playlists?: unknown[];
    songCount?: number;
    albumCount?: number;
    artistCount?: number;
    playlistCount?: number;
  };
}

export interface NcmSearchResult {
  tracks: MusicTrack[];
  albums: MusicAlbum[];
  artists: MusicArtist[];
  playlists: MusicPlaylist[];
  total: number;
  error?: string;
}

/**
 * 上游专辑发行时间是毫秒时间戳（数字）或已格式化字符串，统一成 YYYY-MM-DD。
 * 解析不出就返回 undefined（前端不显示年份，而不是显示 "Invalid Date"）。
 */
function ymdOf(v: number | string | null | undefined): string | undefined {
  if (v == null || v === '') return undefined;
  const ms = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(ms) || ms <= 0) {
    // 上游偶尔直接给 "2019-11-01" 这种串
    const s = String(v).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined;
  }
  // 秒级时间戳（部分接口）先放大到毫秒
  const msAbs = ms < 1e12 ? ms * 1000 : ms;
  const d = new Date(msAbs);
  if (Number.isNaN(d.getTime())) return undefined;
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

function albumArtistOf(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v
      .map((x) => (x && typeof x === 'object' ? String((x as { name?: unknown }).name ?? '') : ''))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (v && typeof v === 'object') {
    const name = (v as { name?: unknown }).name;
    return name ? [String(name).trim()] : [];
  }
  return [];
}

/**
 * 多类型搜索：NCM /search?type=1|10|100|1000。
 * 自建 NCM 是唯一稳定支持四类搜索的通道（gdstudio/kuwo 只出歌曲），
 * 榜单/歌单/歌手/专辑全部走它。返回原始网易云结构。
 */
export async function searchNcmByType(
  type: MusicSearchType,
  keyword: string,
  page = 1,
  limit = 20,
): Promise<NcmSearchResult> {
  const empty: NcmSearchResult = { tracks: [], albums: [], artists: [], playlists: [], total: 0 };
  const kw = (keyword || '').trim().slice(0, 100);
  if (!kw) return empty;
  const p = Math.max(1, Math.min(100, Number(page) || 1));
  const lim = Math.max(1, Math.min(MUSIC_SEARCH_LIMIT, Number(limit) || 20));
  try {
    const data = await ncmGet<NcmSearchResp>('/search', {
      keywords: kw,
      type: NCM_SEARCH_TYPE_CODE[type],
      limit: lim,
      offset: (p - 1) * lim,
    });
    const r = (data?.result || {}) as Record<string, unknown>;
    const raw = r[NCM_SEARCH_RESULT_KEY[type]];
    if (!Array.isArray(raw)) return empty;
    const out: NcmSearchResult = { tracks: [], albums: [], artists: [], playlists: [], total: 0 };
    for (const x of raw) {
      const it = x as Record<string, unknown>;
      if (!it?.id || !it?.name) continue;
      if (type === 'song') {
        const t = normalizeGdPlaylistTrack(x as never, 'netease');
        if (t) out.tracks.push(t);
      } else if (type === 'album') {
        out.albums.push({
          id: String(it.id),
          name: String(it.name),
          artist: albumArtistOf(it.artist ?? it.artists),
          picUrl: typeof it.picUrl === 'string' ? it.picUrl : undefined,
          trackCount: typeof it.size === 'number' ? it.size : undefined,
          source: 'netease',
        });
      } else if (type === 'artist') {
        out.artists.push({
          id: String(it.id),
          name: String(it.name),
          picUrl: typeof it.picUrl === 'string' ? it.picUrl : undefined,
          albumSize: typeof it.albumSize === 'number' ? it.albumSize : undefined,
          source: 'netease',
        });
      } else {
        const creator = it.creator as { nickname?: unknown } | undefined;
        out.playlists.push({
          id: String(it.id),
          name: String(it.name),
          cover: typeof it.coverImgUrl === 'string' ? it.coverImgUrl : undefined,
          creator: creator?.nickname ? String(creator.nickname) : undefined,
          trackCount: typeof it.trackCount === 'number' ? it.trackCount : undefined,
          description: typeof it.description === 'string' ? it.description : undefined,
          source: 'netease',
        });
      }
    }
    out.total = out.tracks.length + out.albums.length + out.artists.length + out.playlists.length;
    return out;
  } catch {
    return empty;
  }
}

/** 供 /api/music/search 直接使用：组包成契约里的 MusicSearchResponse */
export async function searchMusicResponse(params: {
  keyword: string;
  source?: string | null;
  type?: string | null;
  page?: number;
  limit?: number;
  custom?: MusicSourceConfig | null;
}): Promise<MusicSearchResponse> {
  const type = normalizeSearchType(params.type);
  // 专辑 / 歌手 / 歌单：走自建 NCM（唯一稳定支持四类搜索的通道）
  if (type !== 'song') {
    const res = await searchNcmByType(type, params.keyword, params.page, params.limit);
    const response: MusicSearchResponse = {
      sourceKey: 'netease',
      type,
      list: res.tracks,
      albums: res.albums,
      artists: res.artists,
      playlists: res.playlists,
      total: res.total,
    };
    if (res.error) response.error = res.error;
    else if (res.total === 0) response.error = '没有找到相关内容，换个关键词试试';
    return response;
  }
  const result = await searchMusic({
    keyword: params.keyword,
    source: params.source,
    page: params.page,
    limit: params.limit,
    custom: params.custom,
  });
  // 自定义源：把返回曲目的 sourceKey / source 改写成自定义 key，
  // 这样前端播放时 musicApi.url/lyric 才能凭 sourceKey 命中并附上 custom 参数。
  const list = params.custom
    ? result.list.map((t) => ({ ...t, sourceKey: params.custom!.key, source: params.custom!.key }))
    : result.list;
  const response: MusicSearchResponse = {
    sourceKey: params.custom?.key ?? result.source,
    type: 'song',
    list,
    total: list.length,
  };
  if (result.error) response.error = result.error;
  return response;
}

// —— 直链（探测式校验 + 候选回退 + 缓存） ——

/** 同一首歌在另一个音源里的候选：按「歌名 + 主歌手」反查 */
async function findCrossSourceCandidates(track: Pick<MusicTrack, 'name' | 'artist' | 'source'>): Promise<MusicTrack[]> {
  const primary = track.artist?.[0] || '';
  /**
   * 「未知歌曲」是 trackFromQuery 在缺少 name 时填的占位值，不是真歌名。
   * 拿它去反查只会搜到一堆同名的占位结果，再被歌名精确匹配挡掉 —— 白等一轮超时。
   * 没有真歌名时直接放弃跨源回退（调用方会返回中文错误，前端有换源入口）。
   */
  if (!track.name || track.name === UNKNOWN_TRACK_NAME) return [];
  const keyword = (track.name + ' ' + primary).trim();
  if (!keyword) return [];
  const out: MusicTrack[] = [];
  // 按「国内可用性」排序：先落雪/酷我（直连 kw-er.kuwo.cn / kuwoMusicApi），最后才是走 gdstudio 的网易云
  for (const key of MUSIC_URL_PRIORITY) {
    if (!MUSIC_SOURCE_KEYS.includes(key)) continue;
    if (key === track.source) continue;
    try {
      const list = await getAdapter(key).search({ keyword, page: 1, limit: 10 });
      const matched = list.filter(
        (t) =>
          t.name.trim().toLowerCase() === track.name.trim().toLowerCase() &&
          (primary ? t.artist.some((a) => a.includes(primary) || primary.includes(a)) : true)
      );
      out.push(...matched.slice(0, 2));
    } catch {
      /* 单个音源失败不影响其它候选 */
    }
  }
  return out;
}

/**
 * 给搜索结果补封面与封面解析所需的记录。
 *
 * 背景：搜索列表常来自另一个音源（榜单是网易云的，条目只有 id + 歌名 +
 * 一个**不能用于 song detail 的 picId**），前端拿 id 去 /api/music/cover 必然空，
 * 于是整页都是灰块。而播放取链会跨源落到落雪，那时曲目 id 与封面都是真实的。
 *
 * 做法：对缺封面的条目按需跑一遍「和取链完全相同」的跨源匹配（结果走同一份
 * 上游缓存，不额外压上游），把落雪版曲目记进 coverLookup —— /api/music/cover
 * 优先查它，能直接把封面给前端；同时回填 picId（落雪的 picture 是完整 URL）。
 *
 * 只处理前 SEARCH_COVER_LIMIT 首（聚合搜索一页 50 首，全查会把首屏拖到十几秒），
 * 其余交给前端懒加载时再补。整段失败静默：没有封面不影响搜索。
 */
export const SEARCH_COVER_LIMIT = 8;

/**
 * 上游 OIAPI 对没有专辑封面的歌会给一个站点 logo 占位图（h5s.kuwo.cn/.../logo.*），
 * 用它还不如让前端显示首字母色块 —— 这里直接视为「没有封面」。
 */
function isPlaceholderPic(picId: string | undefined): boolean {
  if (!picId) return true;
  return /h5s\.kuwo\.cn\/.*logo/i.test(picId);
}

export async function attachSearchCovers(tracks: MusicTrack[]): Promise<MusicTrack[]> {
  const need = tracks.filter((t) => isPlaceholderPic(t.picId)).slice(0, SEARCH_COVER_LIMIT);
  // 占位 logo 一律清掉：即使匹配不到更好的，也不让前端把站点 logo 当专辑封面
  const cleaned = tracks.map((t) => (isPlaceholderPic(t.picId) ? { ...t, picId: undefined } : t));
  if (need.length === 0) return cleaned;
  const resolved = new Map<string, MusicTrack>();
  await Promise.all(
    need.map(async (t) => {
      try {
        const alts = await findCrossSourceCandidates(t);
        const alt = alts.find((a) => !isPlaceholderPic(a.picId));
        if (!alt) return;
        resolved.set(t.id, alt);
        rememberCoverLookup(t.id, alt);
      } catch {
        /* 单个失败不影响其它曲目 */
      }
    })
  );
  if (resolved.size === 0) return cleaned;
  return cleaned.map((t) => {
    const alt = resolved.get(t.id);
    return alt ? { ...t, picId: alt.picId } : t;
  });
}

function brCandidates(br: number): number[] {
  const primary = Math.max(128, Math.min(999, Number(br) || 320));
  // 高码率常因版权降级到 128：依次尝试，避免「320 没货就报错」
  return Array.from(new Set([primary, 320, 192, 128].filter((b) => b <= Math.max(primary, 320))));
}

/**
 * 取播放直链。
 *
 * 候选顺序：曲目自身 → 同曲目换码率 → 另一音源里的同一首歌（版权交叉回退）。
 * 每个候选都要过 probeAudioUrl；全部失败返回带中文 error 的结果（HTTP 仍 200）。
 */
export async function resolveMusicUrl(params: {
  track: MusicTrack;
  br?: number;
  /** 测试注入 */
  probe?: typeof probeAudioUrl;
  /** 跨源回退开关：单测里关掉以免打真实网络 */
  crossSource?: boolean;
  /** 用户自定义音源配置（自定义源取链用其 URL 覆盖内置端点） */
  custom?: MusicSourceConfig | null;
}): Promise<MusicUrlResponse> {
  const { track } = params;
  const br = Number(params.br) || 320;
  const probe = params.probe ?? probeAudioUrl;
  const allowCross = params.crossSource ?? true;
  const customSource = params.custom ?? null;
  const customAdapterKey = customSource ? customSourceAdapterKey(customSource.type) : null;
  if (customSource && !customAdapterKey) {
    return { sourceKey: track.sourceKey, id: track.id, br, error: `不支持的自定义音源类型「${customSource.type}」` };
  }
  if (customSource && customSource.enabled === false) {
    return { sourceKey: track.sourceKey, id: track.id, br, error: '自定义音源已禁用，请先在音源管理中启用' };
  }
  const endpoint = customSource?.url;
  const cacheKey = 'url:' + (customAdapterKey || track.source) + ':' + (endpoint || '') + ':' + track.id + ':' + br;

  const cached = urlCache.get(cacheKey);
  if (cached && cached.value.url && Date.now() <= cached.expiresAt) {
    // 缓存命中仍要判活：签名直链的过期时间不受我们控制
    const verdict = await probe(cached.value.url);
    if (verdict.ok) {
      const expiresAt = Math.min(cached.value.expiresAt ?? Infinity, Date.now() + URL_CACHE_TTL_MS);
      return { ...cached.value, expiresAt };
    }
    urlCache.delete(cacheKey);
  }

  const running = inflight.get(cacheKey);
  if (running) return running;

  const task = (async (): Promise<MusicUrlResponse> => {
    const attempt = async (cand: { track: MusicTrack; br: number }): Promise<MusicUrlResponse | null> => {
      try {
        // 自定义源：强制使用按 type 映射的适配器 + 用户填写的端点，不用跨源回退
        const adapter = customAdapterKey ? getAdapter(customAdapterKey) : getAdapter(cand.track.source);
        const result = await adapter.resolveUrl(cand.track, cand.br, endpoint);
        if (!result.url) return null;
        const verdict = await probe(result.url);
        if (!verdict.ok) return null;
        // 跨源命中时记下真实封面来源：搜索列表的 id 与它一一对应
        if (cand.track.source !== track.source) {
          rememberCoverLookup(track.id, cand.track);
        }
        return {
          sourceKey: cand.track.sourceKey,
          id: track.id,
          url: result.url,
          br: result.br || cand.br,
          size: result.size,
          expiresAt: Date.now() + URL_CACHE_TTL_MS,
          resolvedSource: cand.track.source,
          track: cand.track,
        };
      } catch {
        return null;
      }
    };

    for (const b of brCandidates(br)) {
      const hit = await attempt({ track, br: b });
      if (hit) {
        cacheSet(urlCacheView, cacheKey, hit, URL_CACHE_TTL_MS);
        return hit;
      }
    }

    // 自定义源不做跨源回退：用户选定的源必须「说到做到」，否则等于静默换源
    if (allowCross && !customSource) {
      try {
        const cross = await findCrossSourceCandidates(track);
        for (const alt of cross) {
          const hit = await attempt({ track: alt, br: 320 });
          if (hit) {
            cacheSet(urlCacheView, cacheKey, hit, URL_CACHE_TTL_MS);
            return hit;
          }
        }
      } catch {
        /* 交叉回退失败不改变错误语义 */
      }
    }

    return {
      sourceKey: track.sourceKey,
      id: track.id,
      br,
      error: '这首歌暂时拿不到播放地址：已依次尝试落雪、酷我与网易云，可能是版权付费曲目，或当前网络访问不到上游音源',
    };
  })();

  inflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflight.delete(cacheKey);
  }
}

/**
 * 判断一条已签发的直链是否需要刷新（前端播放器与壳共用同一判定）。
 * 提前 20 秒刷新，避免「正好播到边界时断流」。
 */
export function needsUrlRefresh(result: Pick<MusicUrlResult, 'expiresAt'>, now = Date.now()): boolean {
  if (!result.expiresAt) return false;
  return now >= result.expiresAt - 20_000;
}

// —— 歌词 ——

type LyricPayload = MusicLyric;

/** 有任意一种歌词内容就算「有词」；yrc-only 是合法形态，不能被兜底覆盖。 */
function hasLyricContent(lyric: LyricPayload | null | undefined): boolean {
  if (!lyric) return false;
  const has = (v: string | undefined): boolean => Boolean(v && v.trim());
  return has(lyric.lrc) || has(lyric.tlyric) || has(lyric.rlyric) || has(lyric.yrc) || has(lyric.krc);
}

export async function fetchMusicLyric(
  track: Pick<MusicTrack, 'id' | 'lyricId' | 'lyricHash' | 'source' | 'name' | 'artist'>,
  custom?: MusicSourceConfig | null
): Promise<MusicLyric> {
  // 禁用的自定义源必须在任何适配器调用 / 出网之前明确拒绝：
  // 旧实现只把 endpoint 置空，getAdapter() 仍会用默认端点发请求 —— 等于静默换源。
  if (custom && custom.enabled === false) {
    throw new Error('自定义音源已禁用，无法获取歌词');
  }
  const customAdapterKey = custom ? customSourceAdapterKey(custom.type) : null;
  const endpoint = custom ? custom.url : undefined;
  // 单一 cache key：有词结果（含 yrc-only）整体缓存；空结果不缓存，
  // 上游恢复后下一次请求自然拿到新词，无需按响应类型分桶。
  const key = 'lyric:' + (customAdapterKey || track.source) + ':' + (endpoint || '') + ':' +
    (track.lyricId || track.id) + ':' + (track.lyricHash || '');
  const cached = cacheGet<LyricPayload>(miscCache, key);
  if (cached && hasLyricContent(cached)) return cached;
  let out: LyricPayload = {};
  try {
    out = (await getAdapter(customAdapterKey || track.source).lyric(track, endpoint)) as LyricPayload;
  } catch {
    out = {};
  }
  if (!hasLyricContent(out) && !customAdapterKey && normalizeMusicSourceKey(track.source) === 'netease') {
    // gdstudio 歌词通道挂了 → 官方接口（自定义源不做官方兜底，避免静默换源）
    try {
      out = (await neteaseOfficialLyric(track.lyricId || track.id)) as LyricPayload;
    } catch {
      out = {};
    }
  }
  if (!custom && track.source === 'kuwo' && !out.yrc && !out.krc) {
    const krc = await fetchKrc(track);
    if (krc) out = { ...out, krc };
  }
  // 纯音乐 / 无歌词不缓存：上游偶发返回空，缓存空结果会让用户一直看不到词
  if (hasLyricContent(out)) cacheSet(miscCache, key, out, LYRIC_CACHE_TTL_MS);
  return out;
}

/** 供 /api/music/lyric 使用 */
export async function fetchMusicLyricResponse(
  track: Pick<MusicTrack, 'id' | 'lyricId' | 'lyricHash' | 'source' | 'name' | 'artist'>,
  custom?: MusicSourceConfig | null
): Promise<MusicLyricResponse> {
  try {
    const lyric = await fetchMusicLyric(track, custom);
    if (!hasLyricContent(lyric as LyricPayload)) return { lyric, error: '该曲目暂无歌词' };
    return { lyric };
  } catch (err) {
    return { lyric: {}, error: describeMusicError(err) };
  }
}

// —— 榜单 ——

/** 网易云官方榜单 id（实测免登录可读，gdstudio types=playlist 能取出曲目） */
export const NETEASE_CHARTS: readonly MusicChart[] = [
  { key: '3778678', name: '热歌榜', source: 'netease' },
  { key: '3779629', name: '新歌榜', source: 'netease' },
  { key: '19723756', name: '飙升榜', source: 'netease' },
  { key: '2884035', name: '原创榜', source: 'netease' },
] as const;

/** 榜单列表（不发网络请求：前端首屏即可渲染 Tab） */
export function listMusicCharts(source?: string | null): MusicChart[] {
  const key = normalizeMusicSourceKey(source);
  // Joox 无稳定的公开榜单接口：返回空列表 + 由路由给出说明，而不是伪造一个假榜单
  if (key !== 'netease') return [];
  return NETEASE_CHARTS.map((c) => ({ ...c }));
}

export interface MusicChartResult {
  chart: MusicChart;
  list: MusicTrack[];
  error?: string;
}

/** 拉取榜单曲目（走 gdstudio types=playlist，返回的是网易云原始结构） */
/**
 * NCM /playlist/detail 的返回（网易云原始结构，tracks 可经 normalizeGdPlaylistTrack 归一化）。
 */
interface NcmPlaylistDetail {
  playlist?: {
    id?: number | string;
    name?: string;
    coverImgUrl?: string;
    trackCount?: number;
    tracks?: unknown[];
    creator?: { nickname?: string };
  };
}

export async function fetchMusicChart(chartKey: string, limit = 50): Promise<MusicChartResult> {
  const key = (chartKey || '').trim();
  const known = NETEASE_CHARTS.find((c) => c.key === key);
  const fallbackName = known?.name || '网易云榜单';
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const cacheKey = 'chart:' + key + ':' + cap;
  const cached = cacheGet<{ list: MusicTrack[]; chart: MusicChart }>(miscCache, cacheKey);
  if (cached) return cached;

  let lastErr: unknown;
  // 首选：自建 NCM（稳定，榜单 65 个全支持）
  try {
    const data = await ncmGet<NcmPlaylistDetail>('/playlist/detail', { id: key });
    const tracks = data?.playlist?.tracks;
    if (!Array.isArray(tracks) || tracks.length === 0) throw new Error('榜单数据格式异常');
    const list: MusicTrack[] = [];
    for (const raw of tracks) {
      const t = normalizeGdPlaylistTrack(raw as never, 'netease');
      if (t) list.push(t);
      if (list.length >= cap) break;
    }
    const chart: MusicChart = {
      key,
      name: data.playlist?.name || fallbackName,
      source: 'netease',
      cover: data.playlist?.coverImgUrl,
      trackIds: list.map((t) => t.id),
    };
    const value = { chart, list };
    if (list.length > 0) cacheSet(miscCache, cacheKey, value, LIST_CACHE_TTL_MS);
    return value;
  } catch (err) {
    lastErr = err;
  }

  // 兜底：gdstudio types=playlist
  try {
    const sp = new URLSearchParams({ types: 'playlist', source: 'netease', id: key });
    const res = await fetchUpstream(GD_API + '?' + sp.toString(), {
      timeoutMs: CHART_TIMEOUT_MS,
      retries: 1,
    });
    if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
    const data = (await res.json()) as NcmPlaylistDetail;
    const tracks = data?.playlist?.tracks;
    if (!Array.isArray(tracks)) throw new Error('榜单数据格式异常');
    const list: MusicTrack[] = [];
    for (const raw of tracks) {
      const t = normalizeGdPlaylistTrack(raw as never, 'netease');
      if (t) list.push(t);
      if (list.length >= cap) break;
    }
    const chart: MusicChart = {
      key,
      name: data.playlist?.name || fallbackName,
      source: 'netease',
      cover: data.playlist?.coverImgUrl,
      trackIds: list.map((t) => t.id),
    };
    const value = { chart, list };
    if (list.length > 0) cacheSet(miscCache, cacheKey, value, LIST_CACHE_TTL_MS);
    return value;
  } catch (err) {
    lastErr = err;
  }

  // 慢网兜底：有旧数据就先给旧的（带一句说明），别把用户堵在错误页
  const stale = cacheGetStale<{ list: MusicTrack[]; chart: MusicChart }>(
    miscCache,
    cacheKey,
    CHART_STALE_TTL_MS
  );
  if (stale && stale.list.length > 0) {
    return { ...stale, error: '音源响应慢，先展示上次取到的榜单' };
  }
  return { chart: { key, name: fallbackName, source: 'netease' }, list: [], error: describeMusicError(lastErr) };
}

// —— 详情（专辑 / 歌单 / 歌手） ——

function tracksFrom(raw: unknown[], source: MusicSourceKey = 'netease'): MusicTrack[] {
  const out: MusicTrack[] = [];
  for (const item of raw) {
    const t = normalizeGdPlaylistTrack(item as never, source);
    if (t) out.push(t);
  }
  return out;
}

/**
 * 专辑 / 歌单 / 歌手详情。
 * gdstudio 只稳定支持 playlist（返回网易云原始结构）；album/artist 不支持时
 * 明确告知用户去搜索，而不是返回空白页。
 */
export async function fetchMusicDetailResponse(params: {
  type: 'album' | 'playlist' | 'artist';
  id: string;
  source?: string | null;
  /**
   * 强制回源，跳过 10 分钟详情缓存（仍会写回缓存）。
   *
   * 用户在自己的歌单里加/删歌后，点进来必须看到最新内容；详情缓存只是给
   * 「反复点开同一个歌单」提速用的，不该拦住这种「打开即同步」的场景。
   */
  refresh?: boolean;
}): Promise<MusicDetailResponse> {
  const { type } = params;
  const id = (params.id || '').trim();
  const source = normalizeMusicSourceKey(params.source);
  if (!id) return { error: '缺少 id 参数' };
  const cacheKey = 'detail:' + type + ':' + source + ':' + id;
  if (!params.refresh) {
    const cached = cacheGet<MusicDetailResponse>(miscCache, cacheKey);
    if (cached) return cached;
  }

  // 歌单详情：NCM /playlist/detail 优先，失败回落 gdstudio
  if (type === 'playlist') {
    try {
      const data = await ncmGet<NcmPlaylistDetail>('/playlist/detail', { id });
      const p = data?.playlist;
      if (p && Array.isArray(p.tracks)) {
        const tracks = tracksFrom(p.tracks, 'netease');
        const playlist: MusicPlaylist = {
          id: p.id != null ? String(p.id) : id,
          name: p.name || '歌单',
          cover: p.coverImgUrl,
          creator: p.creator?.nickname,
          trackCount: p.trackCount ?? tracks.length,
          source: 'netease',
        };
        const value: MusicDetailResponse = { playlist, playlistTracks: tracks };
        cacheSet(miscCache, cacheKey, value, DETAIL_CACHE_TTL_MS);
        return value;
      }
      throw new Error('歌单数据格式异常');
    } catch {
      // 落到 gdstudio
    }
    try {
      const sp = new URLSearchParams({ types: 'playlist', source, id });
      const res = await fetchUpstream(GD_API + '?' + sp.toString(), {
        timeoutMs: CHART_TIMEOUT_MS,
        retries: 1,
      });
      if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
      const data = (await res.json()) as {
        playlist?: {
          id?: string | number; name?: string; coverImgUrl?: string; cover?: string;
          creator?: { nickname?: string }; trackCount?: number; description?: string; tracks?: unknown[];
        };
        detail?: string;
      };
      const p = data?.playlist;
      if (!p) throw new Error(data?.detail || '歌单数据格式异常');
      const tracks = tracksFrom(Array.isArray(p.tracks) ? p.tracks : [], source);
      const playlist: MusicPlaylist = {
        id: p.id != null ? String(p.id) : id,
        name: p.name || '歌单',
        cover: p.coverImgUrl || p.cover,
        creator: p.creator?.nickname,
        trackCount: p.trackCount ?? tracks.length,
        description: p.description,
        source,
      };
      const value: MusicDetailResponse = { playlist, playlistTracks: tracks };
      cacheSet(miscCache, cacheKey, value, DETAIL_CACHE_TTL_MS);
      return value;
    } catch (err) {
      return { error: describeMusicError(err) };
    }
  }

  /**
   * 歌手详情：/artist/detail + /artist/songs（热门 50 首）+ /artist/album（专辑）。
   *
   * 以前这里只取 detail + songs，前端拿到 50 首热歌就直接开播、没有歌手页，
   * 用户反馈「点进歌手看不到 TA 的歌和专辑」。现在把专辑一起带回去，
   * 前端渲染成网易云那样的歌手页：头像 + 简介 + 热门歌曲 / 专辑 两个 tab。
   */
  if (type === 'artist') {
    try {
      const [data, songsData, albumData] = await Promise.all([
        ncmGet<{
          data?: {
            artist?: {
              id?: number | string;
              name?: string;
              picUrl?: string;
              img1v1Url?: string;
              cover?: string;
              alias?: unknown[];
              trans?: string;
              albumSize?: number;
              musicSize?: number;
              fansCount?: number;
              briefDesc?: string;
            };
          };
        }>('/artist/detail', { id }),
        ncmGet<{ songs?: unknown[] }>('/artist/songs', { id, limit: 50 }),
        // 专辑拿不到不算致命：热门歌曲仍然要能播
        ncmGet<{
          hotAlbums?: {
            id?: number | string;
            name?: string;
            picUrl?: string;
            size?: number;
            publishTime?: number | string;
          }[];
        }>('/artist/album', { id, limit: 50 }).catch(() => ({ hotAlbums: [] as never[] })),
      ]);
      const a = data?.data?.artist;
      if (!a || !a.id) throw new Error('歌手数据格式异常');
      const alias = Array.isArray(a.alias)
        ? a.alias.map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      const artist: MusicArtist = {
        id: String(a.id),
        name: a.name || '歌手',
        picUrl: a.picUrl || a.img1v1Url || a.cover,
        albumSize: a.albumSize,
        source: 'netease',
        alias: alias.length ? alias : undefined,
        briefDesc: a.briefDesc?.trim() || undefined,
        musicSize: typeof a.musicSize === 'number' ? a.musicSize : undefined,
        fansCount: typeof a.fansCount === 'number' ? a.fansCount : undefined,
      };
      // 热门歌曲：/artist/songs 归一化后放进 playlistTracks（前端统一读它展示并播放）
      const tracks = tracksFrom(Array.isArray(songsData?.songs) ? songsData.songs : [], 'netease');
      const rawAlbums = Array.isArray(albumData?.hotAlbums) ? albumData.hotAlbums : [];
      const albums: MusicAlbum[] = rawAlbums
        .map((raw): MusicAlbum | null => {
          if (raw?.id == null) return null;
          return {
            id: String(raw.id),
            name: raw.name || '专辑',
            // 专辑的艺人就是当前歌手，上游 hotAlbums 不带 artist 字段
            artist: a.name ? [a.name] : [],
            picUrl: raw.picUrl,
            publishTime: ymdOf(raw.publishTime),
            trackCount: typeof raw.size === 'number' ? raw.size : undefined,
            source: 'netease',
          };
        })
        .filter((x): x is MusicAlbum => x !== null);
      const value: MusicDetailResponse = { artist, playlistTracks: tracks, albums };
      cacheSet(miscCache, cacheKey, value, DETAIL_CACHE_TTL_MS);
      return value;
    } catch {
      return { error: '歌手详情暂不可用，请稍后重试' };
    }
  }

  // 专辑详情：NCM /album
  try {
    const data = await ncmGet<{
      album?: { id?: number | string; name?: string; artist?: { name?: string }; coverUrl?: string; picUrl?: string; size?: number };
      songs?: unknown[];
    }>('/album', { id });
    const al = data?.album;
    if (!al || !al.id) throw new Error('专辑数据格式异常');
    const album: MusicAlbum = {
      id: String(al.id),
      name: al.name || '专辑',
      artist: al.artist?.name ? [al.artist.name] : [],
      picUrl: al.coverUrl || al.picUrl,
      trackCount: al.size,
      source: 'netease',
    };
    const tracks = tracksFrom(Array.isArray(data?.songs) ? data.songs : [], 'netease');
    const value: MusicDetailResponse = { album, playlistTracks: tracks };
    cacheSet(miscCache, cacheKey, value, DETAIL_CACHE_TTL_MS);
    return value;
  } catch (err) {
    return { error: describeMusicError(err) };
  }
}

export function makeArtist(id: string, name: string, picUrl?: string, source = 'netease'): MusicArtist {
  return { id, name, picUrl, source };
}

export function makeAlbum(id: string, name: string, artist: string[], source = 'netease'): MusicAlbum {
  return { id, name, artist, source };
}

/** 把曲目归一成「可播放的 MusicTrack」，路由层解析 URL 前统一走一遍 */
export function trackFromQuery(params: {
  id: string;
  source?: string | null;
  name?: string | null;
  artist?: string | null;
  album?: string | null;
  picId?: string | null;
  duration?: string | number | null;
}): MusicTrack {
  const source = normalizeMusicSourceKey(params.source);
  const duration = Number(params.duration);
  return {
    sourceKey: source,
    id: params.id,
    source,
    name: (params.name || '').trim() || UNKNOWN_TRACK_NAME,
    artist: (params.artist || '')
      .split(/[\/,、&]/)
      .map((s) => s.trim())
      .filter(Boolean),
    album: (params.album || '').trim(),
    picId: params.picId || undefined,
    urlId: params.id,
    lyricId: params.id,
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
  };
}

/** 供路由层使用：把任意上游异常收敛成中文错误文案 */
export function describeMusicError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/503|502|504|限流|非 JSON|not JSON/.test(msg)) return '音源暂时不可用（上游限流），请稍后重试';
  if (/timeout|aborted|超时/i.test(msg)) return '音源响应超时，请稍后重试';
  if (!msg) return '音源未知错误';
  return msg;
}

export type { MusicSourceKey };
