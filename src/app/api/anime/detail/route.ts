import { NextResponse } from 'next/server';

import { getAnimeRule } from '@/lib/anime/rule-store';
import { AnimeRuleError, fetchAnimeEpisodes } from '@/lib/anime/rule-engine';
import type { AnimeDetail, AnimeEpisode } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/anime/detail?source=规则key&url=详情页或详情接口地址&title=标题
 *
 * 返回 AnimeDetail（含 roads 与拍平后的 episodes）。
 * 剧集地址保持规则给出的原始形态：已经是 m3u8 就直接播，
 * 还是播放页则交给 /api/anime/episodes 再解析一层。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sourceKey = (url.searchParams.get('source') || '').trim();
  const detailUrl = (url.searchParams.get('url') || '').trim();
  const title = (url.searchParams.get('title') || '').trim();
  if (!sourceKey) return NextResponse.json({ error: '缺少 source 参数（规则 key）' }, { status: 400 });
  if (!detailUrl) return NextResponse.json({ error: '缺少 url 参数（详情页地址）' }, { status: 400 });

  const rule = getAnimeRule(sourceKey);
  if (!rule) return NextResponse.json({ error: '没有找到该番剧规则：' + sourceKey }, { status: 404 });

  try {
    const result = await fetchAnimeEpisodes(rule, detailUrl);
    const roads = result.items.roads;
    const episodes: AnimeEpisode[] = roads.flatMap((road) => road.episodes);
    const body: AnimeDetail & { error?: string; diagnostics?: string[] } = {
      sourceKey: rule.key,
      sourceName: rule.name,
      url: detailUrl,
      title: title || '番剧详情',
      episodes,
      roads,
    };
    if (!episodes.length) body.error = '详情页没有解析到剧集：' + (result.diagnostics.join('；') || '规则可能已过期');
    if (result.diagnostics.length) body.diagnostics = result.diagnostics;
    return NextResponse.json(body);
  } catch (error) {
    const message = error instanceof AnimeRuleError ? error.message : '上游请求失败';
    const body: AnimeDetail & { error: string } = {
      sourceKey: rule.key,
      sourceName: rule.name,
      url: detailUrl,
      title: title || '番剧详情',
      episodes: [],
      error: message,
    };
    return NextResponse.json(body);
  }
}
