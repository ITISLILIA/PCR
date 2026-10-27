import { createHash } from 'node:crypto';

import { NextRequest } from 'next/server';

import { fetchUpstreamJson } from '@/lib/fetch-utils';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { jsonError } from '@/lib/api-guard';
import {
  mergeDuplicateDanmakus,
  parseDandanplayComments,
} from '@/lib/anime/danmaku-parse';
import type { DanmakuEpisodeRef, DanmakuItem } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DANDAN_BASE = 'https://api.dandanplay.net';
/** 与 Kazumi 一致的签名版本号，服务端会校验 */
const DANDAN_SIGNATURE_VERSION = '1.3.0.0';

interface DandanPlayEpisode {
  episodeId?: number;
  episodeTitle?: string;
}

interface DandanSearchAnime {
  animeId?: number;
  animeTitle?: string;
  episodes?: DandanPlayEpisode[];
}

interface DandanSearchResponse {
  animes?: DandanSearchAnime[];
}

interface DandanCommentResponse {
  comments?: unknown[];
}

/**
 * dandanplay 的开放接口要求 appId/appKey 签名，密钥不在本仓库内（用户自备）。
 * 未配置时直接返回空列表 + 提示，不报错——弹幕是可选增强。
 */
function buildHeaders(path: string): Record<string, string> | null {
  const appId = process.env.DANDANPLAY_APP_ID?.trim();
  const appKey = process.env.DANDANPLAY_APP_KEY?.trim();
  if (!appId || !appKey) return null;
  const timestamp = Math.floor(Date.now() / 1000).toString();
  // 官方签名：base64(sha256(appId + timestamp + path + appKey))
  const signature = createHash('sha256')
    .update(appId + timestamp + path + appKey)
    .digest('base64');
  return {
    Accept: 'application/json',
    'X-AppId': appId,
    'X-Signature': signature,
    'X-Timestamp': timestamp,
    'X-Signature-Version': DANDAN_SIGNATURE_VERSION,
  };
}

/** 把「第3集 / 03 / EP3」这类剧集标题转成集数序号 */
function episodeIndexOf(title: string): number {
  const match = title.match(/(\d+)/);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : 0;
}

export async function GET(request: NextRequest) {
  const title = request.nextUrl.searchParams.get('title')?.trim() ?? '';
  const episode = request.nextUrl.searchParams.get('episode')?.trim() ?? '';
  const episodeIdParam = request.nextUrl.searchParams.get('episodeId')?.trim() ?? '';

  if (!title) return jsonError('缺少番剧标题 title', 400);
  if (title.length > 60) return jsonError('番剧标题过长（最多 60 字）', 400);

  const headers = buildHeaders('/api/v2/comment');
  if (!headers) {
    return Response.json(
      { items: [], error: '未配置弹幕库（设置 DANDANPLAY_APP_ID / DANDANPLAY_APP_KEY 后可用），已跳过弹幕' },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const searchPath = '/api/v2/search/episodes?anime=' + encodeURIComponent(title);
    const searchUrl = DANDAN_BASE + searchPath;
    if (!(await checkUpstreamAllowed(searchUrl)).ok) {
      return Response.json({ items: [], error: '弹幕库地址不可用' }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const searchHeaders = buildHeaders(searchPath) ?? headers;
    const search = await fetchUpstreamJson<DandanSearchResponse>(searchUrl, { headers: searchHeaders, timeoutMs: 10000, retries: 1 });
    const animes = search.animes ?? [];
    if (!animes.length) return Response.json({ items: [], error: '弹幕库没有匹配到该番剧' }, { headers: { 'Cache-Control': 'no-store' } });

    // 剧集匹配：优先用集数序号命中，其次取第一条有 episodeId 的
    const wanted = episodeIndexOf(episode || '1');
    let matchedAnime = animes[0];
    let matchedEpisode: DandanPlayEpisode | undefined;
    for (const anime of animes) {
      const episodes = anime.episodes ?? [];
      const hit = episodes.find((item) => item && episodeIndexOf(item.episodeTitle ?? '') === wanted) ?? episodes[0];
      if (hit?.episodeId) {
        matchedAnime = anime;
        matchedEpisode = hit;
        break;
      }
    }

    const episodeId = episodeIdParam && /^\d+$/.test(episodeIdParam) ? episodeIdParam : String(matchedEpisode?.episodeId ?? '');
    if (!episodeId) {
      return Response.json({ items: [], error: '弹幕库没有该集的弹幕' }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const commentPath = '/api/v2/comment/' + episodeId + '?withRelated=true&chConvert=1';
    const commentUrl = DANDAN_BASE + commentPath;
    if (!(await checkUpstreamAllowed(commentUrl)).ok) {
      return Response.json({ items: [], error: '弹幕库地址不可用' }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const commentHeaders = buildHeaders(commentPath) ?? headers;
    const comment = await fetchUpstreamJson<DandanCommentResponse>(commentUrl, { headers: commentHeaders, timeoutMs: 12000, retries: 1 });

    const items: DanmakuItem[] = mergeDuplicateDanmakus(parseDandanplayComments(comment.comments ?? []), { windowSeconds: 10 });
    const ref: DanmakuEpisodeRef = {
      animeId: Number(matchedAnime.animeId ?? 0),
      animeTitle: matchedAnime.animeTitle ?? title,
      episodeId: Number(episodeId),
      episodeTitle: matchedEpisode?.episodeTitle ?? episode,
    };
    return Response.json(
      { items: items.slice(0, 6000), episode: ref },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return Response.json(
      { items: [], error: '弹幕加载失败：' + (error instanceof Error ? error.message : '未知错误') },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
