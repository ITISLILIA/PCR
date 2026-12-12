/**
 * 音源适配器层。
 *
 * 上游实测结论（2026-10，详见 docs/contracts.md 的「听歌」小节）：
 * - gdstudio 聚合接口 https://music-api.gdstudio.xyz/api.php 只接受 source=netease|joox，
 *   其余（tencent/kuwo/kugou/migu/tidal/spotify...）一律返回 "Value of \`source\` is not supported."。
 *   它是**唯一能拿到 mp3 直链**的通道（types=url 返回带时效签名的 126.net 直链）。
 * - 网易云官方接口 music.163.com/api 的搜索/歌词免登录可用，但
 *   /api/song/enhance/player/url 对无 cookie 请求返回 url:null（code 404）——拿不到直链。
 * - 酷我（kuwo）走 kuwoMusicApi 公共部署 http://kuwo.bfmzdx.cn（**http 不是 https**，同源 bfmzdx.cn），
 *   三条腿实测可用：
 *     1) 搜索  GET /kuwo/search/searchMusicBykeyWord?key=<中文关键词>
 *          → {data:{list:[{pic,name,artist,rid},...]}}（30 条）。
 *          rid 形如 973001-C41E80A18D1448FA47086372999C7F43（纯字符串含连字符，不是纯数字）。
 *     2) 播放  GET /kuwo/url?mid=<rid>
 *          → {data:{code:200,url:'http://fsmobile.kugou.com/....mp3'}}。
 *          真实 mp3（ID3 v2.3.0，支持 Range 206）；**mp3 直链来自酷狗 CDN**（fsmobile.kugou.com）。
 *          data.code 必须是 200 才有 url，否则降级（当作无直链处理）。
 *     3) 歌词  GET /kuwo/lrc?musicId=<rid>
 *          → {data:{lrclist:[{time:'0',lineLyric:'...'},...]}}（time 是秒字符串）。
 *          适配器把 lrclist 转成标准 LRC 文本，复用现有 MusicLyric.lrc 结构。
 *
 * - 落雪（luoxue）走溯音 OIAPI 聚合 https://oiapi.net/api/Kuwo（落雪生态 qdy 聚合源的 SUYIN_KUWO_API 通道）：
 *     1) 搜索  GET /api/Kuwo?msg=<关键词>&n=<序号>&br=320k —— 接口一次只返回一条（n 是结果序号 1..N），
 *        data 里同时带 {id(酷我数字id), song, singer, album, picture, bitrate, url(带时效签名直链)}。
 *        搜索时并发取 n=1..5（实测 1.5s，全部带直链）。
 *     2) 取链  无法按 id 反查 → 用「歌名 歌手」重查并遍历 n=1..5 匹配 id（对齐 qdy 源的 strict 匹配策略），
 *        匹配不到就回退第一条。data.url 直接可用（kuwo.cn 官方 CDN，实测 Range 206 + audio/mpeg）。
 *     3) 歌词  OIAPI 无歌词接口，m.kuwo.cn 对数字 rid 返回查询失败 → 暂不提供（前端已有无词降级）。
 *
 * 因此「音源」对用户暴露四个：网易云（netease）、Joox、酷我（kuwo）、落雪（luoxue）；
 * gdstudio 只是前两个音源背后的取链通道，不作为独立音源出现在 UI 上。
 */

import type { MusicTrack, MusicUrlResult, MusicLyric } from '@/lib/types';
import { fetchUpstream } from '@/lib/fetch-utils';
import { builtinMusicSources } from './source-registry';
import { lyricHashFromId } from './krc-source';
import { neteaseCoverUrl } from './netease-cover';

/** 内部音源枚举：与 MusicTrack.source 一致 */
export type MusicSourceKey = 'netease' | 'joox' | 'kuwo' | 'luoxue';

export const MUSIC_SOURCE_KEYS: readonly MusicSourceKey[] = ['netease', 'luoxue', 'kuwo'] as const;

/**
 * 取链优先顺序：国内网络下 gdstudio 整体不可用（无 UA 403 / 带 UA 超时），
 * 所以网易云的直链基本拿不到；落雪（OIAPI 酷我聚合，走 kw-er.kuwo.cn 官方 CDN）
 * 与酷我（kuwoMusicApi）是可用的第二条腿，必须排在它前面。
 * 跨源回退 findCrossSourceCandidates 也复用这个顺序。
 */
export const MUSIC_URL_PRIORITY: readonly MusicSourceKey[] = ['luoxue', 'kuwo', 'netease'] as const;

export interface MusicSourceMeta {
  key: MusicSourceKey;
  name: string;
  /** 榜单是否可用（netease 有官方榜单，joox 无稳定的公开榜单接口，kuwo 本次先不做榜单） */
  charts: boolean;
}

/**
 * 用户可见音源的中文名。名称属于「展示层」，放在这里而不是注册表：
 * 注册表描述的是「音源 API 端点」（gdstudio / netease-cloud），
 * 而用户看到的是「网易云 / Joox」两个收听来源。
 */
const DISPLAY_NAME: Record<MusicSourceKey, string> = {
  netease: '网易云',
  joox: 'Joox',
  kuwo: '酷我',
  luoxue: '落雪',
};

/**
 * 注册表 key → 用户可见音源。新增一个音源时：
 * 1) 在 source-registry.ts 的 BUILTIN_SOURCES 里加一条端点；
 * 2) 在这里补一行 key 映射 + DISPLAY_NAME；
 * 3) 在 MUSIC_SOURCE_KEYS / ADAPTERS 里实现适配器。
 * 单一数据源（端点/地址/启用状态）来自注册表，不再本地硬编码重复。
 */
const REGISTRY_KEY: Record<MusicSourceKey, string> = {
  netease: 'gdstudio',
  joox: 'netease-cloud',
  kuwo: 'kuwo',
  luoxue: 'luoxue',
};

/**
 * 用户可见音源列表：由注册表派生，保证「端点地址/启用状态只改一处」。
 * charts 决定是否展示排行榜（仅网易云有官方榜单）。
 */
export const MUSIC_SOURCES: readonly MusicSourceMeta[] = (() => {
  const registry = builtinMusicSources();
  const out: MusicSourceMeta[] = [];
  for (const key of MUSIC_SOURCE_KEYS) {
    const entry = registry.find((s) => s.key === REGISTRY_KEY[key]);
    // 注册表里被显式停用的音源不在 UI 出现（enabled === false）
    if (entry && entry.enabled === false) continue;
    // charts：仅网易云有官方榜单；joox 无稳定公开榜单接口，kuwo 本次先不做榜单
    out.push({ key, name: DISPLAY_NAME[key] ?? entry?.name ?? key, charts: key === 'netease' });
  }
  return out;
})();

/** 音源的 API 端点（从注册表取，供服务端适配器使用；未配置时回退常量） */
export function musicSourceEndpoint(key: MusicSourceKey, override?: string): string {
  if (override) return override;
  const entry = builtinMusicSources().find((s) => s.key === REGISTRY_KEY[key]);
  // 未配置时的回退常量：酷我指向 kuwoMusicApi，其余指向 gdstudio 聚合
  if (key === 'kuwo') return entry?.url || KUWO_API;
  if (key === 'luoxue') return entry?.url || LUOXUE_API;
  return entry?.url || GD_API;
}

export function isMusicSourceKey(v: unknown): v is MusicSourceKey {
  return v === 'netease' || v === 'joox' || v === 'kuwo' || v === 'luoxue';
}

/** 把各种别名归一化成内部枚举（URL 参数、用户设置都可能传 gdstudio / netease-cloud 等） */
export function normalizeMusicSourceKey(input: string | null | undefined): MusicSourceKey {
  const v = (input || '').trim().toLowerCase();
  if (v === 'joox') return 'joox';
  // kuwo / 酷我 均视为酷我
  if (v === 'kuwo' || v === '酷我') return 'kuwo';
  // luoxue / 落雪 均视为落雪（OIAPI 酷我聚合通道）
  if (v === 'luoxue' || v === '落雪') return 'luoxue';
  // netease / netease-cloud / gdstudio / 网易云 均视为网易云
  return 'netease';
}

export function musicSourceName(key: string): string {
  const hit = MUSIC_SOURCES.find((s) => s.key === key);
  return hit?.name ?? '网易云';
}

/** 上游聚合网关（取链通道，不是音源） */
export const GD_API = 'https://music-api.gdstudio.xyz/api.php';
/** 网易云官方接口（搜索/歌词） */
export const NETEASE_API = 'https://music.163.com/api';
/** 酷我音乐 API（kuwoMusicApi 公共部署；**http 不是 https**） */
export const KUWO_API = 'http://kuwo.bfmzdx.cn';
/** 溯音 OIAPI（落雪生态聚合通道；qdy 聚合源 SUYIN_KUWO_API 同源） */
export const LUOXUE_API = 'https://oiapi.net/api/Kuwo';

/**
 * 酷我通道超时：家宽跨洋实测单次 5~16s（机房 1~2s），默认 8s 会平白丢请求。
 * 三个接口（搜索 / 取链 / 歌词）都放宽到 18s，比 CHART_TIMEOUT_MS 略短。
 */
const KUWO_TIMEOUT_MS = 18000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function neteaseHeaders(): Record<string, string> {
  return {
    'User-Agent': UA,
    Referer: 'https://music.163.com/',
    'Content-Type': 'application/x-www-form-urlencoded',
  };
}

/**
 * 统一的上游 JSON 请求：走 fetchUpstream（内含逐跳 SSRF 校验与超时），
 * 并把「上游返回 HTML（限流页）」收敛成可读中文错误。
 */
async function upstreamJson<T>(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<T> {
  const res = await fetchUpstream(url, {
    ...init,
    timeoutMs,
    headers: { ...(init.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    // 上游高峰期会返回 nginx 503 的 HTML 页
    throw new Error('上游返回了非 JSON 内容（音源可能限流，请稍后重试）');
  }
}

// —— 曲目归一化 ——

function asArtistList(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v
      .map((x) =>
        typeof x === 'string'
          ? x
          : typeof x === 'object' && x && 'name' in x
            ? String((x as { name: unknown }).name)
            : ''
      )
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}

/** gdstudio types=search 的条目 */
export interface GdTrack {
  id: string | number;
  name?: string;
  artist?: unknown;
  album?: string;
  pic_id?: string | number;
  url_id?: string | number;
  lyric_id?: string | number;
  source?: string;
}

export function normalizeGdTrack(raw: GdTrack, fallbackKey: MusicSourceKey = 'netease'): MusicTrack | null {
  const id = raw?.id == null ? '' : String(raw.id);
  const name = (raw?.name || '').trim();
  if (!id || !name) return null;
  const source = isMusicSourceKey(raw.source) ? raw.source : fallbackKey;
  return {
    sourceKey: source,
    id,
    source,
    name,
    artist: asArtistList(raw.artist),
    album: (raw.album || '').trim(),
    picId: raw.pic_id == null ? undefined : String(raw.pic_id),
    urlId: raw.url_id == null ? id : String(raw.url_id),
    lyricId: raw.lyric_id == null ? id : String(raw.lyric_id),
    duration: 0,
  };
}

/** gdstudio playlist 接口的 track 条目（原始为网易云结构：ar/al/dt/pic_str） */
interface GdPlaylistTrack {
  id?: string | number;
  name?: string;
  ar?: { name?: string }[];
  artists?: { name?: string }[];
  al?: { name?: string; pic_str?: string; pic?: number; id?: number | string };
  album?: { name?: string; pic_str?: string; pic?: number; id?: number | string };
  dt?: number;
  duration?: number;
}

export function normalizeGdPlaylistTrack(raw: GdPlaylistTrack, source: MusicSourceKey = 'netease'): MusicTrack | null {
  const id = raw?.id == null ? '' : String(raw.id);
  const name = (raw?.name || '').trim();
  if (!id || !name) return null;
  const album = raw.al || raw.album || {};
  const picId = album.pic_str ? String(album.pic_str) : album.pic != null ? String(album.pic) : undefined;
  const durationMs = raw.dt ?? raw.duration ?? 0;
  const albumId = album.id == null ? undefined : String(album.id);
  return {
    sourceKey: source,
    id,
    source,
    name,
    artist: asArtistList(raw.ar ?? raw.artists),
    album: (album.name || '').trim(),
    albumId: albumId || undefined,
    picId,
    urlId: id,
    lyricId: id,
    duration: durationMs > 1000 ? Math.round(durationMs / 1000) : Math.round(durationMs),
  };
}

/**
 * 搜索引擎返回的曲目没有时长：不额外打一次上游，
 * 由播放器在拿到音频元数据后回填（见 music player 的 duration 同步）。
 */
export function dedupeKeyOf(track: Pick<MusicTrack, 'source' | 'id'>): string {
  return track.source + ':' + track.id;
}

/**
 * 搜索去重：先按 source:id 精确去重，再按「歌名+歌手集合」去掉跨源重复，
 * 保留排序靠前（热度更高）的那条。上限默认 50，与契约一致。
 */
export function dedupeTracks(list: readonly MusicTrack[], limit = 50): MusicTrack[] {
  const seenId = new Set<string>();
  const seenName = new Set<string>();
  const out: MusicTrack[] = [];
  for (const t of list) {
    if (!t || !t.id) continue;
    const idKey = dedupeKeyOf(t);
    if (seenId.has(idKey)) continue;
    const nameKey = t.name.trim().toLowerCase() + '|' + [...(t.artist || [])].sort().join('/');
    if (seenName.has(nameKey)) continue;
    seenId.add(idKey);
    seenName.add(nameKey);
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

// —— 封面 ——

/**
 * 封面解析结果：要么是现成 URL（gdstudio types=pic 已经给全），
 * 要么是「需要再打一次 types=pic」的裸 picId。前端只认最终 URL。
 */
export type PicSpec = { url: string } | { picId: string; source: MusicSourceKey } | null;



/**
 * 网易云封面直连。
 *
 * ★ 2026-12-12 纠正了 2026-11-02 的错误结论。
 *   当时把中间那段写成 base64(picId)（对数字串做 base64），拿到 404，于是判定
 *   「官方公式已失效，那段 == 结尾的串是独立 token、无法由 picId 推导」。
 *   实际算法是：picId 与 magic 串 '3go8&$8*3*3h0k(2)2' 逐字节 XOR → MD5 → base64
 *   （**保留 '=' 填充**，只把 +/ 换成 -_）。实现与实测记录见 netease-cover.ts：
 *   picId=109951163038292176 → yD9vbpuILH-tqNRIaP640g== → 200 image/jpg 48809B，
 *   正是当初被当成「无法推导」的那一段。
 *
 * 所以封面可以纯构造，不必再为每首歌打一次 song detail。
 */
export function neteasePicUrl(picId: string, size = 300): string | null {
  return neteaseCoverUrl(picId, size);
}

/** album.picUrl 的缓存：封面在单次会话里反复用到，避免每次渲染都打一次上游 */
const COVER_TTL_MS = 6 * 60 * 60 * 1000;
const COVER_MAX = 800;
const coverCache = new Map<string, { url: string | null; at: number }>();
/** oiapi 按「歌名 歌手」回查结果的缓存（封面 + 真实曲目 id），命中与否都缓存 */
const lookupCache = new Map<string, { value: OiapiTrack | null; expiresAt: number }>();

function withSize(raw: string, size: number): string {
  if (size === 300) return raw;
  return raw.replace(/\?param=\d+y\d+$/, '?param=' + size + 'y' + size);
}

/**
 * 批量取封面：**一次请求最多 200 个 id**（实测 3 个 id 一次返回 3 张）。
 *
 * 为什么必须批量：搜索结果一页 30 首，逐首取封面就是 30 个上游请求，
 * 列表要等十几秒才出图，还容易触发频率限制。批量后一页一次请求。
 */
/** 单首封面补齐：批量接口静默丢歌时逐首再问一次 */
async function fetchNeteaseOneCover(id: string, size: number): Promise<string | null> {
  const api =
    'https://music.163.com/api/song/detail/?ids=' +
    encodeURIComponent('[' + id + ']') +
    '&appver=8.10.05';
  const data = await upstreamJson<{ songs?: { id?: number | string; album?: { picUrl?: string } }[] }>(
    api,
    { headers: neteaseHeaders() },
    6000,
  );
  const song = (data?.songs ?? []).find((s) => String(s?.id ?? '') === id);
  const raw = song?.album?.picUrl;
  return typeof raw === 'string' && raw.startsWith('http') ? withSize(raw, size) : null;
}

export async function fetchNeteaseCovers(ids: string[], size = 300): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const need: string[] = [];
  for (const id of ids) {
    if (!id || !/^\d{1,20}$/.test(id)) continue;
    const hit = coverCache.get(id + '@' + size);
    if (hit && Date.now() - hit.at < COVER_TTL_MS) {
      if (hit.url) out[id] = hit.url;
      continue;
    }
    if (!need.includes(id)) need.push(id);
  }
  // 一次最多 200 个，超出分批
  for (let i = 0; i < need.length; i += 200) {
    const chunk = need.slice(i, i + 200);
    const got = new Map<string, string>();
    let failed = false;
    try {
      const api =
        'https://music.163.com/api/song/detail/?ids=' +
        encodeURIComponent('[' + chunk.join(',') + ']') +
        '&appver=8.10.05';
      const data = await upstreamJson<{ songs?: { id?: number | string; album?: { picUrl?: string } }[] }>(
        api,
        { headers: neteaseHeaders() },
        8000,
      );
      for (const song of data?.songs ?? []) {
        const sid = String(song?.id ?? '');
        const raw = song?.album?.picUrl;
        if (sid && typeof raw === 'string' && raw.startsWith('http')) got.set(sid, withSize(raw, size));
      }
    } catch {
      failed = true;
    }
    /*
     * 网易云 song detail 对「查不到的 id」不是报错，而是静默丢歌：批量里只要混进一个
     * 它不认识或已下架的 id，整批可能整条返回 songs:[]（实测搜索结果里的 id 全部落空，
     * 而老 id 509781655 正常）。所以缺的那几首要单独再问一次，一次一首。
     */
    const missing = chunk.filter((id) => !got.has(id));
    if (!failed && missing.length > 0 && missing.length <= 12) {
      for (const id of missing) {
        try {
          const one = await fetchNeteaseOneCover(id, size);
          if (one) got.set(id, one);
        } catch {
          /* 单首失败不算整批失败 */
        }
      }
    }
    for (const id of chunk) {
      const url = got.get(id) ?? null;
      if (url) out[id] = url;
      rememberCover(id, size, url, url ? undefined : failed ? 60_000 : undefined);
    }
  }
  return out;
}

function rememberCover(songId: string, size: number, url: string | null, ttlOverrideMs?: number) {
  if (coverCache.size >= COVER_MAX) coverCache.clear();
  const at = ttlOverrideMs ? Date.now() - COVER_TTL_MS + ttlOverrideMs : Date.now();
  coverCache.set(songId + '@' + size, { url, at });
}

/** 网易云官方 song detail 取封面（带 Referer/UA，免登录可用） */
export async function fetchNeteaseCover(songId: string, size = 300): Promise<string | null> {
  if (!songId || !/^\d{1,20}$/.test(songId)) return null;
  const hit = coverCache.get(songId + '@' + size);
  if (hit && Date.now() - hit.at < COVER_TTL_MS) return hit.url;
  const batch = await fetchNeteaseCovers([songId], size);
  return batch[songId] ?? null;
}

// —— 适配器接口 ——

export interface SearchParams {
  keyword: string;
  page: number;
  limit: number;
  /** 自定义音源 API 根地址覆盖（不传则用注册表内置端点） */
  endpoint?: string;
}

export interface MusicAdapter {
  key: MusicSourceKey;
  /** 搜索曲目 */
  search(params: SearchParams): Promise<MusicTrack[]>;
  /** 取播放直链（未做探测校验，由 server.ts 统一校验）；endpoint 为自定义源覆盖地址 */
  resolveUrl(track: Pick<MusicTrack, 'id' | 'urlId' | 'source' | 'name' | 'artist'>, br: number, endpoint?: string): Promise<MusicUrlResult>;
  /** 取歌词；endpoint 为自定义源覆盖地址 */
  lyric(track: Pick<MusicTrack, 'id' | 'lyricId' | 'source' | 'name' | 'artist'>, endpoint?: string): Promise<MusicLyric>;
  /** 封面地址：能给现成 URL 就直接给，否则给出待解析的 picId */
  pic(picId: string, size?: number): PicSpec;
  /**
   * 搜索条目没有封面时（结果是别的音源的曲目：只带 id 与歌名，不带 album/pic），
   * 用「歌名 + 主歌手」回查本音源拿封面。拿不到返回 null，绝不抛错。
   */
  searchCover?(track: Pick<MusicTrack, 'name' | 'artist'>): Promise<string | null>;
}

// —— gdstudio 通道（两个音源共用取链逻辑） ——

async function gdSearch(source: MusicSourceKey, keyword: string, count: number, page = 1, endpoint?: string): Promise<MusicTrack[]> {
  const sp = new URLSearchParams({
    types: 'search',
    source,
    name: keyword,
    count: String(Math.min(50, Math.max(1, count))),
    pages: String(Math.max(1, page)),
  });
  const data = await upstreamJson<GdTrack[] | { detail?: string }>((endpoint || GD_API) + '?' + sp.toString());
  if (!Array.isArray(data)) {
    const detail = (data as { detail?: string })?.detail;
    throw new Error(detail ? '音源不可用：' + detail : '音源返回格式异常');
  }
  const out: MusicTrack[] = [];
  for (const raw of data) {
    const t = normalizeGdTrack(raw, source);
    if (t) out.push(t);
  }
  return out;
}

interface GdUrlPayload {
  url?: string;
  br?: number;
  size?: number;
  error?: string;
  detail?: string;
}

async function gdUrl(source: MusicSourceKey, id: string, br: number, endpoint?: string): Promise<MusicUrlResult> {
  const sp = new URLSearchParams({ types: 'url', source, id, br: String(br) });
  const data = await upstreamJson<GdUrlPayload>((endpoint || GD_API) + '?' + sp.toString());
  if (!data || typeof data !== 'object') return { br, error: '音源返回格式异常' };
  if (!data.url) {
    return {
      br,
      size: data.size,
      error: data.detail || data.error || '该曲目暂无可播放地址（可能为版权付费曲目）',
    };
  }
  return { url: data.url.replace(/^http:\/\//, 'https://'), br: data.br || br, size: data.size };
}

interface GdLyricPayload {
  lyric?: string;
  lrc?: string | { lyric?: string };
  tlyric?: string | { lyric?: string };
  /** 逐字歌词（网易云 YRC 原始文本 `[start,dur]字(rel,dur,0)...`）；实测 gdstudio 当前不返回此字段，仅做契约透传 */
  yrc?: string | { lyric?: string };
  detail?: string;
}

function pickLrc(v: string | { lyric?: string } | undefined): string | undefined {
  if (!v) return undefined;
  if (typeof v === 'string') return v;
  return v.lyric;
}

async function gdLyric(source: MusicSourceKey, id: string, endpoint?: string): Promise<MusicLyric> {
  const sp = new URLSearchParams({ types: 'lyric', source, id });
  const data = await upstreamJson<GdLyricPayload>((endpoint || GD_API) + '?' + sp.toString());
  return {
    lrc: pickLrc(data?.lyric) ?? pickLrc(data?.lrc),
    tlyric: pickLrc(data?.tlyric),
    yrc: pickLrc(data?.yrc),
  };
}

// —— 酷我（kuwoMusicApi）通道 ——

/** kuwo /kuwo/search/searchMusicBykeyWord 的单条结果 */
export interface KuwoSearchItem {
  rid?: string | number;
  name?: string;
  artist?: string;
  pic?: string;
  album?: string;
  duration?: string | number;
}

/**
 * 酷我搜索。
 * 端点：GET /kuwo/search/searchMusicBykeyWord?key=<关键词>
 * 返回 {data:{list:[{pic,name,artist,rid},...]}}（30 条）。
 * rid 形如 973001-C41E80A18D1448FA47086372999C7F43（纯字符串含连字符）。
 * 该接口不支持分页，limit 只做本地截断（对齐其它音源的上限语义）。
 */
async function kuwoSearch(keyword: string, limit: number, endpoint?: string): Promise<MusicTrack[]> {
  const sp = new URLSearchParams({ key: keyword });
  const data = await upstreamJson<{ data?: { list?: KuwoSearchItem[] } }>(
    musicSourceEndpoint('kuwo', endpoint) + '/kuwo/search/searchMusicBykeyWord?' + sp.toString(),
    {},
    KUWO_TIMEOUT_MS
  );
  const rawList = data?.data?.list;
  if (!Array.isArray(rawList)) throw new Error('酷我返回格式异常');
  const cap = Math.min(50, Math.max(1, limit));
  const out: MusicTrack[] = [];
  for (const raw of rawList) {
    const t = normalizeKuwoTrack(raw);
    if (t) out.push(t);
    if (out.length >= cap) break;
  }
  return out;
}

/** 归一化 kuwo 搜索条目：rid 一律存字符串（含连字符，绝不能当数字处理） */
export function normalizeKuwoTrack(raw: KuwoSearchItem): MusicTrack | null {
  const rid = raw?.rid == null ? '' : String(raw.rid).trim();
  const name = (raw?.name || '').trim();
  if (!rid || !name) return null;
  return {
    sourceKey: 'kuwo',
    id: rid,
    source: 'kuwo',
    name,
    artist: asArtistList(raw.artist),
    album: (raw.album || '').trim(),
    // pic 是完整封面 URL，直接当 picId 存（kuwoAdapter.pic 会原样返回）
    picId: raw.pic ? String(raw.pic) : undefined,
    urlId: rid,
    lyricId: rid,
    lyricHash: lyricHashFromId(rid),
    duration: kuwoDurationSeconds(raw.duration),
  };
}

/** kuwo 的 duration 可能是秒字符串/数字，也可能缺失；统一成秒（取不到为 0） */
function kuwoDurationSeconds(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
  // 保留小数秒（kuwo lrclist 的 time 是秒字符串，含小数），不要四舍五入到整秒
  return Number.isFinite(n) && n > 0 ? n : 0;
}

interface KuwoUrlPayload {
  data?: { code?: number; url?: string; msg?: string };
}

/**
 * 酷我取直链。GET /kuwo/url?mid=<rid> → {data:{code:200,url:'http://fsmobile.kugou.com/....mp3'}}。
 * data.code 必须是 200 才有 url，否则降级（返回 error 而非抛错，走 server.ts 的候选回退）。
 * 直链来自酷狗 CDN（fsmobile.kugou.com），真实 mp3（ID3 v2.3.0，支持 Range 206）。
 */
async function kuwoUrl(rid: string, br: number, endpoint?: string): Promise<MusicUrlResult> {
  const sp = new URLSearchParams({ mid: rid });
  const data = await upstreamJson<KuwoUrlPayload>(
    musicSourceEndpoint('kuwo', endpoint) + '/kuwo/url?' + sp.toString(),
    {},
    KUWO_TIMEOUT_MS
  );
  const inner = data?.data;
  if (!inner || typeof inner !== 'object') return { br, error: '酷我返回格式异常' };
  // data.code 必须是 200 才有 url，否则降级（版权/付费/下架曲目）
  if (inner.code !== 200 || !inner.url) {
    return { br, error: inner.msg || '该曲目暂无可播放地址（可能为版权付费曲目）' };
  }
  return { url: inner.url, br };
}

interface KuwoLyricPayload {
  data?: { lrclist?: { time?: string | number; lineLyric?: string }[] };
}

/**
 * 酷我歌词。GET /kuwo/lrc?musicId=<rid> → {data:{lrclist:[{time:'0',lineLyric:'...'}]}}。
 * time 是**秒字符串**；这里转成标准 LRC 文本（[mm:ss.xx]行）复用 MusicLyric.lrc 结构。
 */
async function kuwoLyric(rid: string, endpoint?: string): Promise<MusicLyric> {
  const sp = new URLSearchParams({ musicId: rid });
  const data = await upstreamJson<KuwoLyricPayload>(
    musicSourceEndpoint('kuwo', endpoint) + '/kuwo/lrc?' + sp.toString(),
    {},
    KUWO_TIMEOUT_MS
  );
  const lrclist = data?.data?.lrclist;
  if (!Array.isArray(lrclist)) return {};
  const lrc = kuwoLrclistToLrc(lrclist);
  return lrc ? { lrc } : {};
}

/** 把 kuwo 的 lrclist（time 为秒字符串）转成标准 LRC 文本；空列表返回空串 */
export function kuwoLrclistToLrc(
  lrclist: readonly { time?: string | number; lineLyric?: string }[]
): string {
  const lines: string[] = [];
  for (const item of lrclist) {
    const sec = kuwoDurationSeconds(item?.time);
    const text = (item?.lineLyric ?? '').toString();
    lines.push('[' + formatLrcTime(sec) + ']' + text);
  }
  return lines.join('\n');
}

/** 秒 → [mm:ss.xx]（毫秒两位，对齐标准 LRC） */
function formatLrcTime(sec: number): string {
  const total = Math.max(0, Math.round(sec * 100));
  const mm = Math.floor(total / 6000);
  const ss = Math.floor((total % 6000) / 100);
  const xx = total % 100;
  return String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0') + '.' + String(xx).padStart(2, '0');
}

// —— 三个音源适配器 ——

/** 网易云：搜索/取链/歌词走 gdstudio 通道，封面可按 126.net 规则直出 URL */
/**
 * 酷我：走 kuwoMusicApi 公共部署（KUWO_API），三条腿独立于 gdstudio。
 * 注意 rid 是「数字-十六进制」的复合字符串（如 973001-C41E80A18D1448FA47086372999C7F43），
 * 取链/取词都必须原样传递，不要做数字校验或截断。
 */
// —— 落雪（OIAPI 酷我聚合通道） ——

/** OIAPI 单条结果（/api/Kuwo 的 data 字段） */
interface OiapiTrack {
  id?: number | string;
  rid?: string;
  song?: string;
  singer?: string;
  album?: string;
  picture?: string;
  bitrate?: string | number;
  format?: string;
  time?: number | string;
  url?: string;
}

/** OIAPI 一次只回一条；搜索时并发取前 N 个序号（实测 n=1..5 共 1.5s） */
const LUOXUE_PROBE_SLOTS = 5;
const LUOXUE_TIMEOUT_MS = 15000;
/** 溯音 OIAPI 站点根（酷狗歌词 Kggc 等其它端点也挂在这里） */
const OIAPI_ROOT = 'https://oiapi.net';

async function oiapiFetch(n: number, msg: string, br: string, endpoint?: string): Promise<OiapiTrack | null> {
  const sp = new URLSearchParams({ msg, n: String(n), br });
  try {
    const data = await upstreamJson<{ code?: number; data?: OiapiTrack | null }>(
      musicSourceEndpoint('luoxue', endpoint) + '?' + sp.toString(),
      {},
      LUOXUE_TIMEOUT_MS
    );
    // code===1 才是命中；-1 = 请至少输入歌名等参数错误
    if (data?.code !== 1 || !data.data) return null;
    return data.data;
  } catch {
    return null;
  }
}

/** 并发取序号 1..N，按序去重合并（保持 OIAPI 的相关度顺序） */
async function oiapiSearchRaw(keyword: string, slots: number, br: string, endpoint?: string): Promise<OiapiTrack[]> {
  const ns = Array.from({ length: Math.min(slots, LUOXUE_PROBE_SLOTS) }, (_, i) => i + 1);
  const settled = await Promise.all(ns.map((n) => oiapiFetch(n, keyword, br, endpoint)));
  const out: OiapiTrack[] = [];
  const seen = new Set<string>();
  for (const item of settled) {
    if (!item) continue;
    const id = item.id == null ? '' : String(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

/**
 * 用「歌名 + 歌手」在 OIAPI 回查一条曲目的完整信息（含 picture 封面、真实曲目 id）。
 *
 * 为什么需要：搜索结果经常来自另一个音源（比如榜单是网易云的，条目只带 id 与歌名，
 * 没有 album / pic），而 oiapi 的 picture 是唯一可靠的封面来源。用它回查一次即可
 * 同时补上封面与真实 id（落雪的取链本来就按关键词重查，不依赖 id）。
 */
export async function oiapiLookup(keyword: string, name?: string, artist?: string): Promise<OiapiTrack | null> {
  const q = [name, artist].filter(Boolean).join(' ').trim();
  if (!q) return null;
  const key = 'oiapi:lookup:' + q.toLowerCase();
  const hit = lookupCache.get(key);
  if (hit && Date.now() <= hit.expiresAt) return hit.value;
  let picked: OiapiTrack | null = null;
  try {
    const raws = await oiapiSearchRaw(q, 2, '128k');
    const wantName = (name || '').trim().toLowerCase();
    const wantArtist = (artist || '').trim();
    // 先找歌名完全相同的；否则取第一条（oiapi 的相关度排序已经够好）
    picked =
      raws.find((r) => (r.song || '').trim().toLowerCase() === wantName) ??
      raws.find((r) => !wantArtist || String(r.singer || '').includes(wantArtist)) ??
      raws[0] ??
      null;
  } catch {
    picked = null;
  }
  // 命中与否都缓存：查不到的歌不要反复打上游（60 秒后允许重试）
  lookupCache.set(key, { value: picked, expiresAt: Date.now() + (picked ? COVER_TTL_MS : 60_000) });
  if (lookupCache.size > 500) {
    const first = lookupCache.keys().next();
    if (!first.done) lookupCache.delete(first.value);
  }
  return picked;
}

/** 落雪封面回查：拿到 picture 就直接用 */
async function oiapiCoverByKeyword(name: string, artist?: string): Promise<string | null> {
  const hit = await oiapiLookup('', name, artist);
  const pic = hit?.picture;
  if (typeof pic !== 'string' || !/^https?:\/\//i.test(pic)) return null;
  // oiapi 对没有专辑封面的歌会返回站点占位 logo，当作没有封面处理
  if (/h5s\.kuwo\.cn\/.*logo/i.test(pic)) return null;
  return pic;
}

/** br 数字 → OIAPI 档位（它只认 128k/320k/flac；flac 实际给 320 mp3，统一收敛到 320k/128k） */
function oiapiBr(br: number): string {
  return br > 128 ? '320k' : '128k';
}

async function luoxueSearch(keyword: string, limit: number, endpoint?: string): Promise<MusicTrack[]> {
  const raws = await oiapiSearchRaw(keyword, LUOXUE_PROBE_SLOTS, '320k', endpoint);
  if (raws.length === 0) throw new Error('落雪音源返回为空（OIAPI 无结果或限流）');
  const cap = Math.min(20, Math.max(1, limit));
  const out: MusicTrack[] = [];
  for (const raw of raws) {
    const id = raw.id == null ? '' : String(raw.id);
    const name = (raw.song || '').trim();
    if (!id || !name) continue;
    out.push({
      sourceKey: 'luoxue',
      id,
      source: 'luoxue',
      name,
      artist: asArtistList(raw.singer),
      album: (raw.album || '').trim(),
      picId: raw.picture ? String(raw.picture) : undefined,
      // urlId 存「id|歌名|歌手」：取链必须按关键词重查（OIAPI 不支持按 id 反查）
      urlId: [id, name, asArtistList(raw.singer)[0] || ''].join('|'),
      // lyricId 存「歌名|首歌手」：落雪无歌词通道，取词时用酷狗歌词 API 按关键词搜
      lyricId: [name, asArtistList(raw.singer)[0] || ''].join('|'),
      duration: typeof raw.time === 'number' ? raw.time : parseFloat(String(raw.time || 0)) || 0,
    });
    if (out.length >= cap) break;
  }
  return out;
}

async function luoxueUrl(urlId: string, br: number, fallback?: { name?: string; artist?: string }, endpoint?: string): Promise<MusicUrlResult> {
  // urlId 只有裸 id（/api/music/url?id= 重建的 track 不带「|歌名|歌手」后缀）时，用 track 自带的歌名/歌手兜底
  const [id, name, artist] = urlId.includes('|') ? urlId.split('|') : [urlId, fallback?.name || '', fallback?.artist || ''];
  const msg = [name, artist].filter(Boolean).join(' ').trim() || fallback?.name || '';
  if (!msg) return { br, error: '落音乐源缺少查询关键词' };
  const raws = await oiapiSearchRaw(msg, LUOXUE_PROBE_SLOTS, oiapiBr(br), endpoint);
  // strict 匹配 id（qdy 源同款策略）；匹配不到回退第一条
  const hit = raws.find((r) => String(r.id) === id) || raws[0];
  if (!hit) return { br, error: '落雪音源未找到该曲目（可能已下架或限流）' };
  if (!hit.url) return { br, error: '落雪音源暂无可用播放地址' };
  return { url: hit.url, br: Math.round(parseFloat(String(hit.bitrate || br)) || br) };
}

/**
 * 酷狗歌词（溯音 OIAPI Kggc）：按「歌名 歌手」搜索，code=1 时 message 就是 LRC 文本。
 * 给落雪等无歌词通道兜底；失败静默返回空对象（前端走无词降级）。
 */
export async function kugcLyric(lyricId: string | undefined, name?: string, artist?: string): Promise<MusicLyric> {
  // lyricId 是 luoxueSearch 存的「歌名|首歌手」；裸 track（重建）用 name/artist 兜底
  const [lidName, lidArtist] = lyricId && lyricId.includes('|') ? lyricId.split('|') : [lyricId || '', ''];
  const keyword = [lidName || name, lidArtist || artist].filter(Boolean).join(' ').trim();
  if (!keyword) return {};
  try {
    const sp = new URLSearchParams({ msg: keyword, n: '1', type: 'json' });
    const data = await upstreamJson<{ code?: number; message?: string }>(
      OIAPI_ROOT + '/api/Kggc?' + sp.toString(),
      {},
      LUOXUE_TIMEOUT_MS
    );
    const lrc = typeof data?.message === 'string' ? data.message.replace(/^\uFEFF/, '') : '';
    // 正常 LRC 至少含一行 [mm:ss] 时间标签（头部可能是 [id:]/[ar:] 等元数据标签）；错误文案不含 → 视为无词
    if (data?.code === 1 && /^\[\d{1,2}:\d{2}/m.test(lrc)) return { lrc };
    return {};
  } catch {
    return {};
  }
}

export const luoxueAdapter: MusicAdapter = {
  key: 'luoxue',
  search: ({ keyword, limit, endpoint }) => luoxueSearch(keyword, limit, endpoint),
  resolveUrl: ({ urlId, id, name, artist }, br, endpoint) => luoxueUrl(urlId || id, br, { name, artist: artist?.[0] }, endpoint),
  // 落雪本身无歌词通道 → 借溯音 OIAPI 的「酷狗歌词」按歌名+歌手搜（实测稻香/酸橙色信笺均命中）
  lyric: ({ lyricId, name, artist }, endpoint) => endpoint ? Promise.resolve({}) : kugcLyric(lyricId, name, artist?.[0]),
  /**
   * oiapi 的 picture 一定是完整 URL（kwimg*.kuwo.cn/...）。
   * 曾经统一写成 pic(picId) => ({picId, source})，落雪结果被送去网易云 song detail
   * 现取，id 对不上必然返回空 —— 表现为「搜索出来的歌全是灰块没封面」。
   */
  pic: (picId) => (picId && /^https?:\/\//i.test(picId) ? { url: picId } : picId ? { picId, source: 'kuwo' } : null),
  /** 搜索只给了裸 id（没有 picture）时，用「歌名 + 歌手」回查 oiapi 拿封面与真实曲目 id */
  searchCover: ({ name, artist }) => oiapiCoverByKeyword(name, artist?.[0]),
};

export const kuwoAdapter: MusicAdapter = {
  key: 'kuwo',
  search: ({ keyword, limit, endpoint }) => kuwoSearch(keyword, limit, endpoint),
  resolveUrl: ({ urlId, id }, br, endpoint) => kuwoUrl(urlId || id, br, endpoint),
  lyric: ({ lyricId, id }, endpoint) => kuwoLyric(lyricId || id, endpoint),
  // kuwo 搜索结果的 pic 已经是完整 URL，直接放 PicSpec.url 走前端封面链路
  pic: (picId) => (picId ? { url: picId } : null),
};

export const neteaseAdapter: MusicAdapter = {
  key: 'netease',
  search: ({ keyword, page, limit, endpoint }) => gdSearch('netease', keyword, limit, page, endpoint),
  resolveUrl: ({ urlId, id }, br, endpoint) => gdUrl('netease', urlId || id, br, endpoint),
  lyric: ({ lyricId, id }, endpoint) => gdLyric('netease', lyricId || id, endpoint),
  // 网易云封面必须现取 album.picUrl（本地拼装公式已失效），交给 resolveTrackCover 走 song detail
  pic: (picId) => ({ picId, source: 'netease' }),
};

export const jooxAdapter: MusicAdapter = {
  key: 'joox',
  search: ({ keyword, page, limit, endpoint }) => gdSearch('joox', keyword, limit, page, endpoint),
  resolveUrl: ({ urlId, id }, br, endpoint) => gdUrl('joox', urlId || id, br, endpoint),
  lyric: ({ lyricId, id }, endpoint) => gdLyric('joox', lyricId || id, endpoint),
  // joox 封面 id 是 16 位 hex，网易云的 base64 规则不适用 → 交给 types=pic 现取
  pic: (picId) => ({ picId, source: 'joox' }),
};

export const ADAPTERS: Record<MusicSourceKey, MusicAdapter> = {
  netease: neteaseAdapter,
  joox: jooxAdapter,
  kuwo: kuwoAdapter,
  luoxue: luoxueAdapter,
};

export function getAdapter(key: string | null | undefined): MusicAdapter {
  return ADAPTERS[normalizeMusicSourceKey(key)];
}

/**
 * 通过 gdstudio types=pic 取封面真实 URL（适配器给不出直连地址时用）。
 * 例如 joox 的封面，或 picId 不是纯数字的脏数据。
 */
export async function fetchPicViaGd(picId: string, source: MusicSourceKey, size = 300): Promise<string | null> {
  if (!picId) return null;
  try {
    const sp = new URLSearchParams({ types: 'pic', source, id: picId, size: String(size) });
    const data = await upstreamJson<{ url?: string }>(GD_API + '?' + sp.toString(), {}, 6000);
    return typeof data?.url === 'string' && data.url ? data.url : null;
  } catch {
    return null;
  }
}

/**
 * 搜索结果 id → 跨源匹配到的「真曲目」封面参数（picId + source）。
 *
 * 搜索列表里网易云的 picId 不能用于 song detail（另一个命名空间），但同一首歌
 * 在落雪/酷我那边有真实封面。取链时我们已经匹配过一次，顺手记下来，
 * /api/music/cover 优先用它，避免再跑一遍上游。
 */
const coverLookup = new Map<string, { picId: string; source: MusicSourceKey; at: number }>();

/** 记录一条「搜索 id → 真实封面来源」（进程内 6 小时，最多 2000 条） */
export function rememberCoverLookup(
  searchId: string,
  alt: Pick<MusicTrack, 'picId' | 'source'>,
  ttlOverrideMs?: number
): void {
  if (!searchId || !alt.picId) return;
  if (coverLookup.size >= 2000) coverLookup.clear();
  const at = ttlOverrideMs ? Date.now() - COVER_TTL_MS + ttlOverrideMs : Date.now();
  coverLookup.set(searchId, { picId: alt.picId, source: normalizeMusicSourceKey(alt.source), at });
}

/** 查一条搜索 id 的跨源封面来源（未命中返回 null） */
export function coverLookupOf(
  searchId: string
): { picId: string; source: MusicSourceKey } | null {
  const hit = coverLookup.get(searchId);
  if (!hit) return null;
  if (Date.now() - hit.at >= COVER_TTL_MS) {
    coverLookup.delete(searchId);
    return null;
  }
  return { picId: hit.picId, source: hit.source };
}

/**
 * 带缓存的封面解析（进程内 6 小时）：/api/music/cover 批量接口用它，避免同一批
 * 曲目被不同组件反复解析时重复打上游。
 */
const resolvedCoverCache = new Map<string, { url: string | null; at: number }>();

export async function resolveTrackCoverCached(
  track: Pick<MusicTrack, 'picId' | 'source'>,
  size = 300
): Promise<string | null> {
  const key = (track.source || 'netease') + '|' + (track.picId || '') + '|' + size;
  const hit = resolvedCoverCache.get(key);
  if (hit && Date.now() - hit.at < COVER_TTL_MS) return hit.url;
  const url = await resolveTrackCover(track, size).catch(() => null);
  if (resolvedCoverCache.size >= COVER_MAX) resolvedCoverCache.clear();
  resolvedCoverCache.set(key, { url, at: Date.now() });
  return url;
}

/** 解析任意曲目的封面 URL（不抛错，拿不到返回 null） */
export async function resolveTrackCover(track: Pick<MusicTrack, 'picId' | 'source'>, size = 300): Promise<string | null> {
  if (!track.picId) return null;
  const spec = getAdapter(track.source).pic(track.picId, size);
  if (!spec) return null;
  if ('url' in spec) return spec.url;
  if (spec.source === 'netease') return fetchNeteaseCover(spec.picId, size);
  return fetchPicViaGd(spec.picId, spec.source, size);
}

// —— 网易云官方接口（gdstudio 挂掉时的降级通道） ——

export interface NeteaseOfficialSong {
  id: number | string;
  name: string;
  artists?: { name?: string }[];
  album?: { name?: string; picId?: number | string };
  duration?: number;
}

/** 官方 POST 搜索：gdstudio 全挂时的备用通道（免登录可用） */
export async function neteaseOfficialSearch(keyword: string, limit = 20): Promise<MusicTrack[]> {
  const body = new URLSearchParams({
    s: keyword,
    type: '1',
    offset: '0',
    limit: String(limit),
  }).toString();
  const data = await upstreamJson<{ result?: { songs?: NeteaseOfficialSong[] } }>(
    NETEASE_API + '/search/get',
    { method: 'POST', headers: neteaseHeaders(), body }
  );
  const songs = data?.result?.songs;
  if (!Array.isArray(songs)) return [];
  const out: MusicTrack[] = [];
  for (const s of songs) {
    const id = s?.id == null ? '' : String(s.id);
    if (!id || !s.name) continue;
    out.push({
      sourceKey: 'netease',
      id,
      source: 'netease',
      name: s.name,
      artist: (s.artists || []).map((a) => a?.name || '').filter(Boolean),
      album: s.album?.name || '',
      picId: s.album?.picId != null ? String(s.album.picId) : undefined,
      urlId: id,
      lyricId: id,
      duration: s.duration ? Math.round(s.duration / 1000) : 0,
    });
  }
  return out;
}

/** 官方歌词接口（gdstudio 歌词失败时降级） */
export async function neteaseOfficialLyric(id: string): Promise<MusicLyric> {
  const sp = new URLSearchParams({ id, lv: '-1', tv: '-1' });
  // 实测（2026-11，id=186016/25706282）：官方接口当前不返回 yrc；
  // 这里保留契约字段，一旦上游给出即可透传，不伪造。
  const data = await upstreamJson<{ lrc?: { lyric?: string }; tlyric?: { lyric?: string }; yrc?: { lyric?: string } }>(
    NETEASE_API + '/song/lyric?' + sp.toString(),
    { headers: neteaseHeaders() }
  );
  return { lrc: data?.lrc?.lyric, tlyric: data?.tlyric?.lyric, yrc: data?.yrc?.lyric };
}
