import { NextRequest, NextResponse } from 'next/server';
import { fetchRecommendedPlaylists, describeRecommendError } from '@/lib/music/recommend';

// 音乐接口只读公开数据，不挂登录守卫（契约 §7）；上游失败一律 HTTP 200 + 中文 error
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 平台推荐歌单（发现页那种）。
 *
 * GET /api/music/playlists?limit=12
 * - limit：返回卡片数，默认 12，上限 12；
 * - refresh=1：绕过服务端缓存（前端「重试」按钮用）。
 *
 * 拿不到就返回 { playlists: [], error }，**绝不编造歌单**；
 * 前端据 error + 空数组渲染「暂无推荐」与重试入口。
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const limitRaw = Number(sp.get('limit'));
  try {
    const data = await fetchRecommendedPlaylists({
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined,
      force: sp.get('refresh') === '1',
    });
    return NextResponse.json(
      {
        playlists: data.playlists,
        total: data.playlists.length,
        ms: data.ms,
        fallback: data.fallback,
        stale: data.stale,
        error: data.error,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return NextResponse.json(
      { playlists: [], total: 0, error: describeRecommendError(err) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
