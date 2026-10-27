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
  MusicUrlPayload,
  MusicLyric,
  MusicSearchType,
  MusicSearchResponse,
  MusicChart,
  MusicDetailResponse,
} from '@/lib/types';

/**
 * 音源目录：这里刻意复制「网易云 / Joox / 酷我」三条元数据，而**不从** src/lib/music/sources.ts 引入。
 * 原因：sources.ts 依赖 fetch-utils → ssrf（node:dns/promises），把服务端模块拉进客户端
 * 组件会让 webpack 报 UnhandledSchemeError。UI 只关心展示名与 key，重复这几行更安全。
 */
export type ClientMusicSourceKey = 'netease' | 'joox' | 'kuwo';

export const CLIENT_MUSIC_SOURCES: readonly { key: ClientMusicSourceKey; name: string }[] = [
  { key: 'netease', name: '网易云' },
  { key: 'joox', name: 'Joox' },
  { key: 'kuwo', name: '酷我' },
] as const;

export function normalizeClientSourceKey(input: string | null | undefined): ClientMusicSourceKey {
  const v = (input || '').trim().toLowerCase();
  if (v === 'joox') return 'joox';
  if (v === 'kuwo' || v === '酷我') return 'kuwo';
  return 'netease';
}

export class MusicApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const UNAUTHORIZED_EVENT = 'libretv:unauthorized';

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

export const musicApi = {
  search: (params: { q: string; source?: string; page?: number; limit?: number; type?: MusicSearchType }, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q: params.q });
    if (params.source) sp.set('source', params.source);
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.type) sp.set('type', params.type);
    return request<MusicSearchResponse>('/api/music/search?' + sp.toString(), { signal });
  },

  url: (track: MusicTrack, br = 320, signal?: AbortSignal) => {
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
    return request<MusicUrlPayload>('/api/music/url?' + sp.toString(), { signal });
  },

  lyric: (track: Pick<MusicTrack, 'id' | 'source' | 'lyricId'>, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ source: track.source, id: track.lyricId || track.id });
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

  detail: (params: { type: 'album' | 'playlist' | 'artist'; id: string; source?: string }, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ type: params.type, id: params.id });
    if (params.source) sp.set('source', params.source);
    return request<MusicDetailResponse>('/api/music/detail?' + sp.toString(), { signal });
  },
};

/** 封面地址：统一走内置代理（126.net 有 Referer 校验），失败由 SmartImage 回退直连 */
export function coverProxyUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  return '/api/proxy?url=' + encodeURIComponent(url);
}

/** 网易云封面直连规则（与 server 侧 sources.ts 保持同一公式，前端首屏无需多打一次接口） */
export function neteaseCoverDirect(picId: string | undefined, size = 300): string | undefined {
  if (!picId || !/^\d+$/.test(picId)) return undefined;
  const encoded = btoa(picId);
  return 'https://p2.music.126.net/' + encoded + '/' + picId + '.jpg?param=' + size + 'y' + size;
}

/** 曲目的展示用封面（原始 URL，未代理） */
export function trackCoverUrl(track: Pick<MusicTrack, 'picId' | 'source'> | null | undefined): string | undefined {
  if (!track?.picId) return undefined;
  if (track.source === 'netease') return neteaseCoverDirect(track.picId);
  return undefined;
}
