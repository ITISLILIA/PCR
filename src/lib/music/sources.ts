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
 * 因此「音源」对用户暴露三个：网易云（netease）、Joox、酷我（kuwo）；
 * gdstudio 只是前两个音源背后的取链通道，不作为独立音源出现在 UI 上。
 */

import type { MusicTrack, MusicUrlResult, MusicLyric } from '@/lib/types';
import { fetchUpstream } from '@/lib/fetch-utils';
import { builtinMusicSources } from './source-registry';

/** 内部音源枚举：与 MusicTrack.source 一致 */
export type MusicSourceKey = 'netease' | 'joox' | 'kuwo';

export const MUSIC_SOURCE_KEYS: readonly MusicSourceKey[] = ['netease', 'joox', 'kuwo'] as const;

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
export function musicSourceEndpoint(key: MusicSourceKey): string {
  const entry = builtinMusicSources().find((s) => s.key === REGISTRY_KEY[key]);
  // 未配置时的回退常量：酷我指向 kuwoMusicApi，其余指向 gdstudio 聚合
  return entry?.url || (key === 'kuwo' ? KUWO_API : GD_API);
}

export function isMusicSourceKey(v: unknown): v is MusicSourceKey {
  return v === 'netease' || v === 'joox' || v === 'kuwo';
}

/** 把各种别名归一化成内部枚举（URL 参数、用户设置都可能传 gdstudio / netease-cloud 等） */
export function normalizeMusicSourceKey(input: string | null | undefined): MusicSourceKey {
  const v = (input || '').trim().toLowerCase();
  if (v === 'joox') return 'joox';
  // kuwo / 酷我 均视为酷我
  if (v === 'kuwo' || v === '酷我') return 'kuwo';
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

const PIC_HOST = 'https://p2.music.126.net';

/**
 * 网易云封面直连地址：picId（pic_str）→ https://p2.music.126.net/<base64(id)>/<id>.jpg?param=300y300
 * 实测可用；但 126.net 对部分来源有 Referer 校验，前端仍会经 /api/proxy 代理兜底。
 */
export function neteasePicUrl(picId: string, size = 300): string | null {
  if (!picId || !/^\d+$/.test(picId)) return null;
  const encoded = Buffer.from(picId, 'utf8').toString('base64');
  return PIC_HOST + '/' + encoded + '/' + picId + '.jpg?param=' + size + 'y' + size;
}

// —— 适配器接口 ——

export interface SearchParams {
  keyword: string;
  page: number;
  limit: number;
}

export interface MusicAdapter {
  key: MusicSourceKey;
  /** 搜索曲目 */
  search(params: SearchParams): Promise<MusicTrack[]>;
  /** 取播放直链（未做探测校验，由 server.ts 统一校验） */
  resolveUrl(track: Pick<MusicTrack, 'id' | 'urlId' | 'source'>, br: number): Promise<MusicUrlResult>;
  /** 取歌词 */
  lyric(track: Pick<MusicTrack, 'id' | 'lyricId' | 'source'>): Promise<MusicLyric>;
  /** 封面地址：能给现成 URL 就直接给，否则给出待解析的 picId */
  pic(picId: string, size?: number): PicSpec;
}

// —— gdstudio 通道（两个音源共用取链逻辑） ——

async function gdSearch(source: MusicSourceKey, keyword: string, count: number, page = 1): Promise<MusicTrack[]> {
  const sp = new URLSearchParams({
    types: 'search',
    source,
    name: keyword,
    count: String(Math.min(50, Math.max(1, count))),
    pages: String(Math.max(1, page)),
  });
  const data = await upstreamJson<GdTrack[] | { detail?: string }>(GD_API + '?' + sp.toString());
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

async function gdUrl(source: MusicSourceKey, id: string, br: number): Promise<MusicUrlResult> {
  const sp = new URLSearchParams({ types: 'url', source, id, br: String(br) });
  const data = await upstreamJson<GdUrlPayload>(GD_API + '?' + sp.toString());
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
  detail?: string;
}

function pickLrc(v: string | { lyric?: string } | undefined): string | undefined {
  if (!v) return undefined;
  if (typeof v === 'string') return v;
  return v.lyric;
}

async function gdLyric(source: MusicSourceKey, id: string): Promise<MusicLyric> {
  const sp = new URLSearchParams({ types: 'lyric', source, id });
  const data = await upstreamJson<GdLyricPayload>(GD_API + '?' + sp.toString());
  return {
    lrc: pickLrc(data?.lyric) ?? pickLrc(data?.lrc),
    tlyric: pickLrc(data?.tlyric),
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
async function kuwoSearch(keyword: string, limit: number): Promise<MusicTrack[]> {
  const sp = new URLSearchParams({ key: keyword });
  const data = await upstreamJson<{ data?: { list?: KuwoSearchItem[] } }>(
    musicSourceEndpoint('kuwo') + '/kuwo/search/searchMusicBykeyWord?' + sp.toString()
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
async function kuwoUrl(rid: string, br: number): Promise<MusicUrlResult> {
  const sp = new URLSearchParams({ mid: rid });
  const data = await upstreamJson<KuwoUrlPayload>(
    musicSourceEndpoint('kuwo') + '/kuwo/url?' + sp.toString()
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
async function kuwoLyric(rid: string): Promise<MusicLyric> {
  const sp = new URLSearchParams({ musicId: rid });
  const data = await upstreamJson<KuwoLyricPayload>(
    musicSourceEndpoint('kuwo') + '/kuwo/lrc?' + sp.toString()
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
export const kuwoAdapter: MusicAdapter = {
  key: 'kuwo',
  search: ({ keyword, limit }) => kuwoSearch(keyword, limit),
  resolveUrl: ({ urlId, id }, br) => kuwoUrl(urlId || id, br),
  lyric: ({ lyricId, id }) => kuwoLyric(lyricId || id),
  // kuwo 搜索结果的 pic 已经是完整 URL，直接放 PicSpec.url 走前端封面链路
  pic: (picId) => (picId ? { url: picId } : null),
};

export const neteaseAdapter: MusicAdapter = {
  key: 'netease',
  search: ({ keyword, page, limit }) => gdSearch('netease', keyword, limit, page),
  resolveUrl: ({ urlId, id }, br) => gdUrl('netease', urlId || id, br),
  lyric: ({ lyricId, id }) => gdLyric('netease', lyricId || id),
  pic: (picId, size = 300) => {
    const url = neteasePicUrl(picId, size);
    return url ? { url } : { picId, source: 'netease' };
  },
};

export const jooxAdapter: MusicAdapter = {
  key: 'joox',
  search: ({ keyword, page, limit }) => gdSearch('joox', keyword, limit, page),
  resolveUrl: ({ urlId, id }, br) => gdUrl('joox', urlId || id, br),
  lyric: ({ lyricId, id }) => gdLyric('joox', lyricId || id),
  // joox 封面 id 是 16 位 hex，网易云的 base64 规则不适用 → 交给 types=pic 现取
  pic: (picId) => ({ picId, source: 'joox' }),
};

export const ADAPTERS: Record<MusicSourceKey, MusicAdapter> = {
  netease: neteaseAdapter,
  joox: jooxAdapter,
  kuwo: kuwoAdapter,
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

/** 解析任意曲目的封面 URL（不抛错，拿不到返回 null） */
export async function resolveTrackCover(track: Pick<MusicTrack, 'picId' | 'source'>, size = 300): Promise<string | null> {
  if (!track.picId) return null;
  const spec = getAdapter(track.source).pic(track.picId, size);
  if (!spec) return null;
  if ('url' in spec) return spec.url;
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
  const data = await upstreamJson<{ lrc?: { lyric?: string }; tlyric?: { lyric?: string } }>(
    NETEASE_API + '/song/lyric?' + sp.toString(),
    { headers: neteaseHeaders() }
  );
  return { lrc: data?.lrc?.lyric, tlyric: data?.tlyric?.lyric };
}
