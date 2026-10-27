import { NextRequest, NextResponse } from 'next/server';
import { listMusicCharts, fetchMusicChart, describeMusicError } from '@/lib/music/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 不带 chart 参数：返回榜单列表（纯内存，不发上游请求）。
 * 带 chart=<key>：返回该榜单曲目（?chart=3778678&limit=50）。
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  try {
    const chartKey = (sp.get('chart') || sp.get('key') || '').trim();
    const charts = listMusicCharts(sp.get('source'));
    if (!chartKey) {
      const body: Record<string, unknown> = { charts };
      if (charts.length === 0) body.error = '该音源暂无排行榜，已切换为搜索模式';
      return NextResponse.json(body, { headers: { 'Cache-Control': 'private, max-age=300' } });
    }
    const limit = Number(sp.get('limit')) || 50;
    const result = await fetchMusicChart(chartKey, limit);
    const body: Record<string, unknown> = { charts, list: result.list, chart: result.chart };
    if (result.error) body.error = result.error;
    return NextResponse.json(body, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch (err) {
    return NextResponse.json(
      { charts: [], error: describeMusicError(err) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
