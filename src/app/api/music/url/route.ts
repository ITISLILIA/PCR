import { NextRequest, NextResponse } from 'next/server';
import { resolveMusicUrl, trackFromQuery, describeMusicError } from '@/lib/music/server';
import { resolveTrackCover } from '@/lib/music/sources';
import { parseCustomSourceParam } from '@/lib/music/custom-source-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 取播放直链。
 * 服务端已完成「探测式校验 + 换候选 + 7 分钟缓存」，因此这里返回的 url
 * 一定是刚刚实测可访问的音频地址；失败也只回 HTTP 200 + 中文 error。
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const id = (sp.get('id') || '').trim();
  const brRaw = Number(sp.get('br'));
  /**
   * 缺省码率取 128 而不是 320。
   *
   * 音乐是长期后台播放，320k 一首约 9 MB、一小时约 140 MB；蜂窝网络下用户
   * 根本没意识到在烧流量（「每次都最高太费流量了」）。现在客户端会显式传
   * br（设置里可选 128/192/320，默认省流），这里的缺省值只服务于
   * 直接调 API 的脚本与老版本客户端，同样取省流档。
   */
  const br = brRaw === 192 || brRaw === 320 ? brRaw : 128;
  if (!id) {
    return NextResponse.json(
      { sourceKey: 'netease', id: '', br, error: '缺少歌曲 id' },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
  try {
    const track = trackFromQuery({
      id,
      source: sp.get('source'),
      name: sp.get('name'),
      artist: sp.get('artist'),
      album: sp.get('album'),
      picId: sp.get('picId'),
      duration: sp.get('duration'),
    });
    const parsedCustom = parseCustomSourceParam(sp.get('custom'));
    if (!parsedCustom.ok) {
      return NextResponse.json({ sourceKey: '', id, br, error: parsedCustom.error }, { headers: { 'Cache-Control': 'no-store' } });
    }
    // resolveMusicUrl 直接返回契约里的 MusicUrlResponse（含 sourceKey/id），无需再拼字段
    const result = await resolveMusicUrl({ track, br, custom: parsedCustom.source });
    if (!result.url) {
      return NextResponse.json(
        { ...result, error: result.error || '该曲目暂无可用播放地址' },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    /**
     * 封面随取链下发：网易云旧公式 base64(picId) 已失效（实测 404），
     * 前端没有任何可靠途径自行拼出封面地址，只能由服务端 song detail 现取。
     * 拿不到不影响播放，故失败静默。
     */
    /**
     * 没有 picId 时直接用歌曲 id 走 song detail：封面与播放共用同一个 id，
     * 前端点歌时往往没带上 picId，不能因此丢掉封面。
     */
    const src = result.track ?? track;
    const cover = await resolveTrackCover(
      src.picId ? src : { ...src, picId: src.id },
      300,
    ).catch(() => null);
    // 直链本身带时效签名：允许浏览器/壳短时缓存，避免拖动进度条反复取链
    return NextResponse.json(
      cover ? { ...result, cover } : result,
      { headers: { 'Cache-Control': 'private, max-age=60' } }
    );
  } catch (err) {
    return NextResponse.json(
      { sourceKey: 'netease', id, br, error: describeMusicError(err) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
