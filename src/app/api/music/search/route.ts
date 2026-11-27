import { NextRequest, NextResponse } from 'next/server';
import { searchMusicResponse, describeMusicError, MUSIC_SEARCH_LIMIT } from '@/lib/music/server';
import { parseCustomSourceParam } from '@/lib/music/custom-source-config';

// 音乐接口只读公开数据，不挂登录守卫（契约 §7）；上游失败一律 HTTP 200 + 中文 error
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const q = (sp.get('q') || sp.get('keyword') || '').trim();
    if (!q) {
      return NextResponse.json({ sourceKey: 'netease', type: 'song', list: [], error: '请输入搜索关键词' });
    }
    const limitRaw = Number(sp.get('limit'));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MUSIC_SEARCH_LIMIT, Math.floor(limitRaw)) : 20;
    const parsedCustom = parseCustomSourceParam(sp.get('custom'));
    if (!parsedCustom.ok) {
      return NextResponse.json({ sourceKey: '', type: 'song', list: [], error: parsedCustom.error }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const data = await searchMusicResponse({
      keyword: q,
      source: sp.get('source'),
      type: sp.get('type'),
      page: Number(sp.get('page')) || 1,
      limit,
      custom: parsedCustom.source,
    });
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { sourceKey: 'netease', type: 'song', list: [], error: describeMusicError(err) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
