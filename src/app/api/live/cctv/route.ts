import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getCctvLive } from '@/lib/live/cctv-official';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * CCTV 官方（央视频）直播频道列表。
 * GET /api/live/cctv?force=1
 * 返回标准化频道（cleanName + 台标 + status + 多清晰度 m3u8 线路）。
 * 服务端已带官方要求的 User-Agent 取票；结果缓存 5 分钟（force=1 跳过）。
 * 版权受限频道（cctv3/5/5+/16 等）如实返回 status='geo'，不造假数据。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const force = new URL(req.url).searchParams.get('force') === '1';
  try {
    const data = await getCctvLive(force);
    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '央视频接口请求失败', 502);
  }
}
