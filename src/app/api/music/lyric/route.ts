import { NextRequest, NextResponse } from 'next/server';
import { fetchMusicLyricResponse, describeMusicError } from '@/lib/music/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const id = (sp.get('id') || '').trim();
  const source = sp.get('source') || 'netease';
  const name = (sp.get('name') || '').trim() || undefined;
  const artist = (sp.get('artist') || '').trim() || undefined;
  if (!id) {
    return NextResponse.json({ lyric: {}, error: '缺少歌曲 id' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const data = await fetchMusicLyricResponse({ id, lyricId: id, source, name: name || '未知歌曲', artist: artist ? [artist] : [] });
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch (err) {
    return NextResponse.json(
      { lyric: {}, error: describeMusicError(err) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
