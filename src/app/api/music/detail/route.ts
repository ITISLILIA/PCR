import { NextRequest, NextResponse } from 'next/server';
import { fetchMusicDetailResponse, describeMusicError } from '@/lib/music/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const typeRaw = (sp.get('type') || 'playlist').trim().toLowerCase();
  const type = typeRaw === 'album' || typeRaw === 'artist' ? typeRaw : 'playlist';
  const id = (sp.get('id') || '').trim();
  if (!id) {
    return NextResponse.json({ error: '缺少 id 参数' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const data = await fetchMusicDetailResponse({
      type,
      id,
      source: sp.get('source'),
      refresh: sp.get('refresh') === '1',
    });
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch (err) {
    return NextResponse.json({ error: describeMusicError(err) }, { headers: { 'Cache-Control': 'no-store' } });
  }
}
