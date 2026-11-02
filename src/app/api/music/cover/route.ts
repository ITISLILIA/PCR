import { NextRequest, NextResponse } from 'next/server';
import { fetchNeteaseCovers } from '@/lib/music/sources';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 批量取封面（目前只接了网易云）。
 *
 * 为什么要有这个接口：网易云旧公式 base64(picId) 已经全面 404，封面只能走官方
 * song detail 的 album.picUrl 现取。搜索结果一页 30 首，逐首请求既慢又容易被限流，
 * 所以这里一次批量解析并缓存（进程内 6 小时）。
 *
 * 用法：GET /api/music/cover?ids=1,2,3&size=300
 * 返回：{ covers: { "<songId>": "<url>" }, missing: ["<songId>"] }
 * 拿不到封面的 id 放 missing，前端保持占位图，不视为错误。
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const raw = (sp.get('ids') || '').trim();
  const sizeRaw = Number(sp.get('size'));
  const size = [120, 300, 500].includes(sizeRaw) ? sizeRaw : 300;
  if (!raw) {
    return NextResponse.json({ covers: {}, missing: [] }, { headers: { 'Cache-Control': 'no-store' } });
  }
  // 一次最多 100 个 id，避免被当成爬虫
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d{1,20}$/.test(s))
    .slice(0, 100);

  let covers: Record<string, string> = {};
  let error: string | undefined;
  try {
    covers = await fetchNeteaseCovers(ids, size);
  } catch {
    error = '封面服务暂时不可用';
  }
  const missing = ids.filter((id) => !covers[id]);
  return NextResponse.json(
    { covers, missing, error },
    // 封面几乎不变，浏览器/壳缓存 1 天，服务端另有 6 小时缓存
    { headers: { 'Cache-Control': 'public, max-age=86400' } },
  );
}
