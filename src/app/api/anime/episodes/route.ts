import { NextResponse } from 'next/server';

import { getAnimeRule } from '@/lib/anime/rule-store';
import { resolveEpisodeMedia } from '@/lib/anime/rule-engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/anime/episodes?source=规则key&url=剧集地址
 *
 * 把「播放页地址」细化为可直接播放的媒体地址（m3u8/mp4）。
 * 已经是媒体地址时原样返回，不多花一次请求。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sourceKey = (url.searchParams.get('source') || '').trim();
  const episodeUrl = (url.searchParams.get('url') || '').trim();
  if (!sourceKey) return NextResponse.json({ error: '缺少 source 参数（规则 key）' }, { status: 400 });
  if (!episodeUrl) return NextResponse.json({ error: '缺少 url 参数（剧集地址）' }, { status: 400 });

  const rule = getAnimeRule(sourceKey);
  if (!rule) return NextResponse.json({ error: '没有找到该番剧规则：' + sourceKey }, { status: 404 });

  const mediaUrl = await resolveEpisodeMedia(rule, episodeUrl);
  const playable = /\.(m3u8|mp4)(\?|$)/i.test(mediaUrl);
  return NextResponse.json({
    url: mediaUrl,
    playable,
    ...(playable ? {} : { error: '没有在播放页里找到 m3u8/mp4 地址，可能需要在客户端打开原页面' }),
  });
}
