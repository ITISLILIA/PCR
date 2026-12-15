'use client';

/**
 * 听歌模块的浏览器侧数据层：包一层 fetch（统一 401 处理 + 中文错误），
 * 以及播放器的 zustand 状态机。
 *
 * 注意：src/lib/client-api.ts 的 request 是模块私有、不导出，且音乐接口不做登录守卫，
 * 所以这里自带一个精简封装，语义与既有 request 保持一致（401 派发同一事件）。
 */

import type {
  MusicTrack,
  MusicSourceConfig,
  MusicUrlPayload,
  MusicLyric,
  MusicSearchType,
  MusicSearchResponse,
  MusicChart,
  MusicDetailResponse,
  MusicPlaylist,
} from '@/lib/types';
import type { AggregateItem } from './aggregate';
import { neteaseCoverUrl } from './netease-cover';
import { db } from '@/lib/db';
import { isBuiltinMusicSourceKey } from './source-registry';

/**
 * 音源目录：这里刻意复制「网易云 / Joox / 酷我 / 落雪」四条元数据，而**不从** src/lib/music/sources.ts 引入。
 * 原因：sources.ts 依赖 fetch-utils → ssrf（node:dns/promises），把服务端模块拉进客户端
 * 组件会让 webpack 报 UnhandledSchemeError。UI 只关心展示名与 key，重复这几行更安全。
 */
export type ClientMusicSourceKey = 'netease' | 'joox' | 'kuwo' | 'luoxue';

/** charts：该音源是否有榜单（决定首屏默认落在「排行榜」还是「搜索」Tab） */
export const CLIENT_MUSIC_SOURCES: readonly { key: ClientMusicSourceKey; name: string; charts: boolean }[] = [
  { key: 'netease', name: '网易云', charts: true },
  { key: 'joox', name: 'Joox', charts: false },
  { key: 'kuwo', name: '酷我', charts: false },
  { key: 'luoxue', name: '落雪', charts: false },
] as const;

/** 该音源是否有榜单（与服务端 listMusicCharts 的判定保持一致） */
export function clientSourceHasCharts(key: string | null | undefined): boolean {
  const k = normalizeClientSourceKey(key);
  return CLIENT_MUSIC_SOURCES.find((s) => s.key === k)?.charts === true;
}

/**
 * 默认音源 = 酷我（kuwo）。
 *
 * 为什么不是网易云：gdstudio 聚合通道 + music.163.com 在境外家宽下要么 30s 超时、
 * 要么回反爬验证页（实测设备端搜索 8~13s 后空列表），而酷我公共部署同一网络下
 * 搜索 5.6s / 直链 5.3s 且能出真实 mp3。默认值决定「打开就能听」，所以选可用的那个；
 * 用户仍可在音源切换里手动选网易云。
 */
export const DEFAULT_CLIENT_MUSIC_SOURCE: ClientMusicSourceKey = 'kuwo';

export function normalizeClientSourceKey(input: string | null | undefined): ClientMusicSourceKey {
  const v = (input || '').trim().toLowerCase();
  if (v === 'joox') return 'joox';
  if (v === 'kuwo' || v === '酷我') return 'kuwo';
  if (v === 'luoxue' || v === '落雪') return 'luoxue';
  if (v === 'netease' || v === '网易云') return 'netease';
  return DEFAULT_CLIENT_MUSIC_SOURCE;
}

export class MusicApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const UNAUTHORIZED_EVENT = 'libretv:unauthorized';

/** 音源管理面板增删改后广播，听歌页据此刷新自定义源下拉（配置本身仍在 IndexedDB） */
export const MUSIC_SOURCES_CHANGED_EVENT = 'libretv:music-sources-changed';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new MusicApiError('网络请求失败，请检查网络连接', 0);
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    throw new MusicApiError('需要登录', 401);
  }
  if (res.status === 503) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: 'setup' }));
    throw new MusicApiError('服务器未配置密码', 503);
  }
  if (!res.ok) {
    let msg = '请求失败 (' + res.status + ')';
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      /* 忽略解析失败 */
    }
    throw new MusicApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

/**
 * 直链接口的返回类型由契约（src/lib/types.ts）唯一定义：已包含 sourceKey / id /
 * resolvedSource / track，此处直接复用并 re-export，保证外部 import 不断。
 */
export type { MusicUrlPayload };

/**
 * 兼容旧调用方的可选覆盖值。**新代码不得依赖它做路由**：
 * 自定义源配置一律按曲目自己的 sourceKey / source 从 IndexedDB 现查，
 * 这样刷新页面、切换选中源、列表增删改之后旧收藏/历史里的歌仍能正确取链/取词。
 */
let legacyActiveCustomSource: MusicSourceConfig | null = null;

/** @deprecated 仅保留导出兼容；api-client 不再依赖这个单例决定 custom 参数 */
export function setActiveCustomSource(source: MusicSourceConfig | null): void {
  legacyActiveCustomSource = source && source.enabled !== false ? source : null;
}

/** @deprecated 仅保留导出兼容；实际生效值请从 IndexedDB 按曲目 key 读取 */
export function getActiveCustomSource(): MusicSourceConfig | null {
  return legacyActiveCustomSource;
}

/** 客户端音源 key（netease/joox/kuwo/luoxue）与服务端内置 key（gdstudio 等）都视为内置，不查库 */
function isBuiltinSourceKey(key: string): boolean {
  return isBuiltinMusicSourceKey(key) || CLIENT_MUSIC_SOURCES.some((s) => s.key === key);
}

/**
 * 读取全部自定义音源配置（含停用项）。
 * 这里直接读 Dexie 表而不是 listCustomMusicSources()：后者吞掉 IndexedDB 异常返回 []，
 * 会让「配置读取失败」伪装成「没有自定义源」，进而丢掉 custom 参数静默回落到官方源。
 * 读取失败必须抛出，由调用方给出明确错误。
 */
export async function loadCustomSources(): Promise<MusicSourceConfig[]> {
  try {
    return await db.customMusicSources.toArray();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new MusicApiError('自定义音源配置读取失败：' + detail, 0);
  }
}

/** 按 key 从 IndexedDB 查一条自定义源；内置 key 直接返回 null（完全不查库） */
export async function lookupCustomSource(key: string | null | undefined): Promise<MusicSourceConfig | null> {
  const k = (key || '').trim();
  if (!k || isBuiltinSourceKey(k)) return null;
  const list = await loadCustomSources();
  return list.find((s) => s && s.key === k) ?? null;
}

/** 把自定义源配置写进查询参数（服务端会严格校验，非法值直接报错） */
function attachCustom(sp: URLSearchParams, source?: MusicSourceConfig | null): void {
  if (!source) return;
  sp.set('custom', JSON.stringify({
    key: source.key, name: source.name, url: source.url, type: source.type, enabled: source.enabled,
    ...(source.searchTypes ? { searchTypes: source.searchTypes } : {}),
  }));
}

/**
 * 解析某首歌/某次搜索真正要用的自定义源。
 * - 显式传入的 source（调用方自己查好的配置）优先，兼容既有 url/lyric/search 签名；
 * - 否则按曲目自己的 key 现查 IndexedDB，与「当前选中源」解耦；
 * - 内置 key 一律返回 null，不查库、不改变既有行为；
 * - 查不到（已删除）或已停用一律抛错，绝不返回 null 让服务端把请求当官方源处理。
 */
async function resolveTrackCustom(
  key: string | undefined,
  explicit: MusicSourceConfig | null | undefined,
  label: string
): Promise<MusicSourceConfig | null> {
  if (explicit !== undefined && explicit !== null) {
    if (explicit.enabled === false) {
      throw new MusicApiError('自定义音源「' + explicit.name + '」已停用，' + label + '失败', 0);
    }
    return explicit;
  }
  const k = (key || '').trim();
  if (!k || isBuiltinSourceKey(k)) return null; // 内置：零 DB 访问
  const hit = await lookupCustomSource(k);
  if (!hit) {
    throw new MusicApiError('自定义音源「' + k + '」已不存在（可能已删除），' + label + '失败', 0);
  }
  if (hit.enabled === false) {
    throw new MusicApiError('自定义音源「' + hit.name + '」已停用，' + label + '失败', 0);
  }
  return hit;
}

export const musicApi = {
  search: async (params: { q: string; source?: string; page?: number; limit?: number; type?: MusicSearchType; custom?: MusicSourceConfig | null }, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q: params.q });
    if (params.source) sp.set('source', params.source);
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.type) sp.set('type', params.type);
    // 搜索时 source 参数即自定义 key：与选中源解耦，按它现查 IndexedDB
    const custom = await resolveTrackCustom(params.source, params.custom, '搜索');
    attachCustom(sp, custom);
    return request<MusicSearchResponse>('/api/music/search?' + sp.toString(), { signal });
  },

  /** 聚合搜索：并发多源、同名同歌手合并、默认选 br 最高可用源 */
  aggregate: (params: { q: string; limit?: number }, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q: params.q });
    if (params.limit) sp.set('limit', String(params.limit));
    return request<{ items: AggregateItem[]; sources: string[]; error?: string; detail?: string }>(
      '/api/music/aggregate?' + sp.toString(),
      { signal }
    );
  },

  url: async (track: MusicTrack, br = 320, signal?: AbortSignal, custom?: MusicSourceConfig | null) => {
    const sp = new URLSearchParams({
      source: track.source,
      id: track.id,
      br: String(br),
      name: track.name,
      artist: track.artist.join('/'),
      album: track.album,
    });
    if (track.picId) sp.set('picId', track.picId);
    if (track.duration) sp.set('duration', String(track.duration));
    attachCustom(sp, await resolveTrackCustom(track.sourceKey || track.source, custom, '取链'));
    return request<MusicUrlPayload>('/api/music/url?' + sp.toString(), { signal });
  },

  lyric: async (track: Pick<MusicTrack, 'id' | 'source' | 'sourceKey' | 'lyricId' | 'lyricHash' | 'name' | 'artist'>, signal?: AbortSignal, custom?: MusicSourceConfig | null) => {
    const sp = new URLSearchParams({ source: track.source, id: track.lyricId || track.id });
    // Lead 补充：歌词 hash / 歌名 / 歌手必须原样透传（酷狗 KRC 与同名歌区分依赖它们）
    if (track.lyricHash) sp.set('hash', track.lyricHash);
    if (track.name) sp.set('name', track.name);
    if (track.artist?.length) sp.set('artist', track.artist.join('/'));
    attachCustom(sp, await resolveTrackCustom(track.sourceKey || track.source, custom, '获取歌词'));
    return request<{ lyric: MusicLyric; error?: string }>('/api/music/lyric?' + sp.toString(), { signal });
  },

  charts: (source: string, signal?: AbortSignal) =>
    request<{ charts: MusicChart[]; error?: string }>('/api/music/charts?source=' + encodeURIComponent(source), { signal }),

  chartTracks: (chartKey: string, source: string, limit = 50, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ chart: chartKey, source, limit: String(limit) });
    return request<{ charts: MusicChart[]; list: MusicTrack[]; chart?: MusicChart; error?: string }>(
      '/api/music/charts?' + sp.toString(),
      { signal }
    );
  },

  detail: (
    params: { type: 'album' | 'playlist' | 'artist'; id: string; source?: string; refresh?: boolean },
    signal?: AbortSignal
  ) => {
    const sp = new URLSearchParams({ type: params.type, id: params.id });
    if (params.source) sp.set('source', params.source);
    // 打开歌单/专辑时强制回源，保证看到云端最新内容（缓存只用来兜慢请求）
    if (params.refresh) sp.set('refresh', '1');
    return request<MusicDetailResponse>('/api/music/detail?' + sp.toString(), { signal });
  },

  /**
   * 平台推荐歌单（封面 + 歌单名 + 曲目数）。
   * 服务端拿不到时返回 { playlists: [], error }，前端渲染「暂无推荐」+ 重试，绝不编造。
   */
  recommendedPlaylists: (
    params: { limit?: number; refresh?: boolean } = {},
    signal?: AbortSignal
  ) => {
    const sp = new URLSearchParams();
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.refresh) sp.set('refresh', '1');
    const qs = sp.toString();
    return request<MusicRecommendPlaylistsResponse>('/api/music/playlists' + (qs ? '?' + qs : ''), { signal });
  },
};

/** /api/music/playlists 响应：playlists 可能为空数组（此时 error 说明原因） */
export interface MusicRecommendPlaylistsResponse {
  playlists: MusicPlaylist[];
  total?: number;
  /** 服务端抓取耗时（ms） */
  ms?: number;
  /** 主通道挂了、用了备用通道 */
  fallback?: boolean;
  /** 慢网兜底：给的是上次缓存 */
  stale?: boolean;
  error?: string;
}

/** 封面地址：统一走内置代理（126.net 有 Referer 校验），失败由 SmartImage 回退直连 */
export function coverProxyUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  return '/api/proxy?url=' + encodeURIComponent(url);
}

/**
 * 网易云封面直连规则（与 server 侧 sources.ts 保持同一公式，前端首屏无需多打一次接口）。
 *
 * 算法见 netease-cover.ts：picId XOR magic → MD5 → base64（**保留 == 填充**）。
 * 早先这里写的是 btoa(picId)（对数字串做 base64），必然 404 —— 那正是
 * 「官方公式已失效、封面只能现调 song detail」这个错误结论的来源。
 */
export function neteaseCoverDirect(picId: string | undefined, size = 300): string | undefined {
  return neteaseCoverUrl(picId, size) ?? undefined;
}

/**
 * 覆盖封面（批量解析结果）。Map 是模块级单例：搜索列表、歌单、队列共用，
 * 组件重渲染不重复请求；缓存命中直接同步返回，首帧就能出图。
 */
const coverOverrides = new Map<string, string>();
let pendingCoverIds = new Set<string>();
let coverTimer: ReturnType<typeof setTimeout> | null = null;

/** 已解析到的封面（同步；未解析返回 undefined） */
export function resolvedCover(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return coverOverrides.get(id);
}

/**
 * 批量补封面：一页 30 首只打一次 /api/music/cover。
 *
 * 为什么必须批量：网易云旧公式 base64(picId) 已全面 404，封面只能由服务端
 * song detail 现取；逐首请求会让列表「先出一行图、再出一条请求」地拖十几秒。
 * 请求按 120ms 合并（同一帧内挂载的多行合成一次请求），成功后触发 once 回调刷新。
 */
export function requestCovers(ids: (string | undefined)[], onReady?: () => void): void {
  let added = false;
  for (const id of ids) {
    if (!id || coverOverrides.has(id) || pendingCoverIds.has(id)) continue;
    pendingCoverIds.add(id);
    added = true;
  }
  if (added && onReady) coverReadyListeners.add(onReady);
  else if (onReady && !added) return;
  if (!added || coverTimer) return;
  coverTimer = setTimeout(() => {
    coverTimer = null;
    const batch = Array.from(pendingCoverIds).slice(0, 100);
    pendingCoverIds = new Set(Array.from(pendingCoverIds).slice(100));
    void fetch('/api/music/cover?size=300&ids=' + batch.join(','))
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { covers?: Record<string, string> } | null) => {
        const covers = d?.covers ?? {};
        for (const [k, v] of Object.entries(covers)) if (v) coverOverrides.set(k, v);
        // 没拿到的也记下来，避免反复重试（服务端也有 6h 缓存）
        for (const id of batch) if (!covers[id]) coverOverrides.set(id, '');
        for (const fn of coverReadyListeners) fn();
        coverReadyListeners.clear();
      })
      .catch(() => {
        for (const id of batch) coverOverrides.set(id, '');
        for (const fn of coverReadyListeners) fn();
        coverReadyListeners.clear();
      });
  }, 120);
}

const coverReadyListeners = new Set<() => void>();

/**
 * 预绑定封面：搜索结果与队列在点歌前就把真实封面写进了 overrides，
 * 但 playTrack 会换成一个新曲目对象，trackCoverUrl 只认 override 的 id。
 * 这里把当前曲目的封面提前绑到它的 id 上，UI、MediaSession 与原生通知栏
 * 才能立刻显示封面（否则要等下一次 /api/music/cover 才有）。
 */
export function bindCover(id: string | undefined, url: string | undefined | null): void {
  if (!id || !url) return;
  coverOverrides.set(id, url);
}

/** 曲目的展示用封面（原始 URL，未代理） */
export function trackCoverUrl(track: Pick<MusicTrack, 'picId' | 'source'> | null | undefined): string | undefined {
  // 服务端批量解析结果优先（本地公式已失效）
  const override = resolvedCover((track as { id?: string } | null | undefined)?.id);
  if (override) return override;
  if (!track?.picId) return undefined;
  if (track.source === 'netease') return neteaseCoverDirect(track.picId);
  return undefined;
}
