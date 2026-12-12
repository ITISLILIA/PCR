import { NextRequest, NextResponse } from 'next/server';
import { fetchNeteaseCovers, coverLookupOf, resolveTrackCoverCached } from '@/lib/music/sources';
import { qqCoverUrl } from '@/lib/music/qq-cover';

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
  const size = [120, 300, 500, 800].includes(sizeRaw) ? sizeRaw : 300;

  /**
   * QQ 专辑封面直连：?qqMid=<albumMid>。
   *
   * 规则来自拆包学习（见 qq-cover.ts）：只要 albumMid 就能拼出
   * https://y.qq.com/music/photo_new/T002R{size}x{size}M000{albumMid}.jpg，
   * 不需要任何上游调用。QQ 只有 300 / 800 两档，120/500 就近取 300 / 800。
   */
  const qqMid = (sp.get('qqMid') || '').trim();
  if (qqMid) {
    const url = qqCoverUrl(qqMid, size >= 500 ? 800 : 300);
    return NextResponse.json(
      url
        ? { covers: { [qqMid]: url }, missing: [] }
        : { covers: {}, missing: [qqMid], error: 'albumMid 不合法' },
      { headers: { 'Cache-Control': 'private, max-age=3600' } }
    );
  }

  if (!raw) {
    return NextResponse.json({ covers: {}, missing: [] }, { headers: { 'Cache-Control': 'no-store' } });
  }
  // 一次最多 100 个 id，避免被当成爬虫
  /**
   * id 不一定是纯数字：落雪 / 酷我的曲目 id 就是裸数字，但把「含字母的短 id」
   * 也放行（历史上出现过 'MUSIC_440613' 这类前缀形式）。真正的过滤靠下面
   * 是否存在可解析的封面来源，不做正则一刀切。
   */
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_-]{1,40}$/.test(s))
    .slice(0, 100);

  const covers: Record<string, string> = {};
  let error: string | undefined;

  /**
   * 先查「跨源封面记录」：搜索/取链时我们已经把这批 id 匹配到落雪或酷我的真曲目，
   * 它的封面是现成 URL（kwimg*.kuwo.cn）。网易云的 song detail 对这些 id 一无所知
   * （picId 属于另一个命名空间），不查这里就只能是灰块。
   */
  const rest: string[] = [];
  await Promise.all(
    ids.map(async (id) => {
      const known = coverLookupOf(id);
      if (!known) {
        rest.push(id);
        return;
      }
      try {
        const url = await resolveTrackCoverCached(
          { picId: known.picId, source: known.source } as Parameters<typeof resolveTrackCoverCached>[0],
          size
        );
        if (url) covers[id] = url;
        else rest.push(id);
      } catch {
        rest.push(id);
      }
    })
  );

  if (rest.length > 0) {
    try {
      Object.assign(covers, await fetchNeteaseCovers(rest, size));
    } catch {
      error = '封面服务暂时不可用';
    }
  }
  const missing = ids.filter((id) => !covers[id]);
  return NextResponse.json(
    { covers, missing, error },
    // 封面几乎不变，浏览器/壳缓存 1 天，服务端另有 6 小时缓存
    { headers: { 'Cache-Control': 'public, max-age=86400' } },
  );
}
