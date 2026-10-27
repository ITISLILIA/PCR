'use client';

/**
 * 番剧接口的浏览器端封装。
 *
 * 所有失败都收敛成 AnimeApiError（带中文 message），页面据此展示
 * 「来源暂不可用」而不是白屏——上游采集站随时会挂，这是常态而不是异常。
 */

import type {
  AnimeDetail,
  AnimeEpisode,
  AnimeResultItem,
  AnimeRule,
  AnimeRuleListResponse,
  AnimeSearchResponse,
  DanmakuItem,
} from '@/lib/types';

export class AnimeApiError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'AnimeApiError';
    this.status = status;
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text) throw new AnimeApiError('服务端返回了空内容（HTTP ' + response.status + '）', response.status);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AnimeApiError('服务端返回的内容不是合法 JSON（HTTP ' + response.status + '）', response.status);
  }
}

/** 内置规则列表：失败时返回空数组，页面降级为「只按关键词搜」 */
export async function fetchAnimeRules(signal?: AbortSignal): Promise<AnimeRule[]> {
  const response = await fetch('/api/anime/rule', { signal, cache: 'no-store' });
  if (!response.ok) throw new AnimeApiError('读取番剧规则失败（HTTP ' + response.status + '）', response.status);
  const data = await readJson<AnimeRuleListResponse>(response);
  return Array.isArray(data.rules) ? data.rules : [];
}

export interface AnimeSearchResult {
  sourceKey: string;
  list: AnimeResultItem[];
  error?: string;
}

export async function searchAnime(keyword: string, sourceKey?: string, signal?: AbortSignal): Promise<AnimeSearchResult> {
  const params = new URLSearchParams({ q: keyword });
  if (sourceKey) params.set('source', sourceKey);
  const response = await fetch('/api/anime/search?' + params.toString(), { signal, cache: 'no-store' });
  if (!response.ok) {
    const data = await readJson<{ error?: string }>(response).catch(() => ({ error: undefined }));
    throw new AnimeApiError(data.error || '搜索失败（HTTP ' + response.status + '）', response.status);
  }
  const data = await readJson<AnimeSearchResponse>(response);
  return { sourceKey: data.sourceKey, list: Array.isArray(data.list) ? data.list : [], error: data.error };
}

export type AnimeDetailResult = AnimeDetail & { error?: string; diagnostics?: string[] };

export async function fetchAnimeDetail(sourceKey: string, url: string, title: string, signal?: AbortSignal): Promise<AnimeDetailResult> {
  const params = new URLSearchParams({ source: sourceKey, url, title });
  const response = await fetch('/api/anime/detail?' + params.toString(), { signal, cache: 'no-store' });
  if (!response.ok) {
    const data = await readJson<{ error?: string }>(response).catch(() => ({ error: undefined }));
    throw new AnimeApiError(data.error || '获取剧集失败（HTTP ' + response.status + '）', response.status);
  }
  return readJson<AnimeDetailResult>(response);
}

export interface AnimeMediaResult {
  url: string;
  playable: boolean;
  error?: string;
}

/** 把剧集地址细化成可直接播放的媒体地址 */
export async function resolveAnimeMedia(sourceKey: string, url: string, signal?: AbortSignal): Promise<AnimeMediaResult> {
  const params = new URLSearchParams({ source: sourceKey, url });
  const response = await fetch('/api/anime/episodes?' + params.toString(), { signal, cache: 'no-store' });
  if (!response.ok) {
    const data = await readJson<{ error?: string }>(response).catch(() => ({ error: undefined }));
    throw new AnimeApiError(data.error || '解析播放地址失败（HTTP ' + response.status + '）', response.status);
  }
  return readJson<AnimeMediaResult>(response);
}

export interface DanmakuResult {
  items: DanmakuItem[];
  error?: string;
}

/** 弹幕：没有配置弹幕库时服务端返回空列表，这里不视为错误 */
export async function fetchDanmaku(title: string, episode: string, signal?: AbortSignal): Promise<DanmakuResult> {
  const params = new URLSearchParams({ title });
  if (episode) params.set('episode', episode);
  try {
    const response = await fetch('/api/anime/danmaku?' + params.toString(), { signal, cache: 'no-store' });
    if (!response.ok) return { items: [], error: '弹幕加载失败（HTTP ' + response.status + '）' };
    const data = await readJson<DanmakuResult>(response);
    return { items: Array.isArray(data.items) ? data.items : [], error: data.error };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return { items: [], error: error instanceof Error ? error.message : '弹幕加载失败' };
  }
}

/** 取一个「当前可播」的剧集：优先已经带 .m3u8/.mp4 的，否则用第一条 */
export function pickFirstEpisode(detail: AnimeDetailResult): AnimeEpisode | null {
  const episodes = detail.episodes ?? [];
  if (!episodes.length) return null;
  return episodes.find((episode) => /\.(m3u8|mp4)(\?|$)/i.test(episode.url)) ?? episodes[0];
}
