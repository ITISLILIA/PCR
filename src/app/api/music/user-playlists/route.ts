import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream } from '@/lib/fetch-utils';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 网易云用户歌单列表（供「用户主页短链导入」使用）。
 *
 * 为什么必须走服务端：浏览器里直接 fetch music.163.com 是跨域请求，且缺 Referer/UA 会被
 * 网易云拒（返回空 playlist）—— 前端因此误报「该用户暂无可导入的歌单」。
 * 实测（2026-11-01）：服务端带 Referer 请求 uid=3227012289 正常返回 4 个歌单
 * （含「lixuand喜欢的音乐」21 首）；浏览器直连返回空。
 *
 * GET /api/music/user-playlists?uid=<数字>
 * 响应：200 { playlists: [{ id, name, trackCount, cover }] } / 400 参数非法 / 502 上游失败
 */
const NETEASE_API = 'https://music.163.com/api/user/playlist';

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const uid = (new URL(req.url).searchParams.get('uid') || '').trim();
  if (!/^\d{1,20}$/.test(uid)) {
    return NextResponse.json({ error: 'uid 不合法' }, { status: 400 });
  }

  try {
    const res = await fetchUpstream(NETEASE_API + '?uid=' + encodeURIComponent(uid) + '&limit=30', {
      timeoutMs: 20000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Referer: 'https://music.163.com/',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      return NextResponse.json({ error: '上游返回 HTTP ' + res.status }, { status: 502 });
    }
    const data = (await res.json()) as {
      code?: number;
      playlist?: { id?: number; name?: string; trackCount?: number; coverImgUrl?: string }[];
    };
    if (data?.code !== 200) {
      return NextResponse.json({ error: '上游返回异常' }, { status: 502 });
    }
    const playlists = (data.playlist ?? [])
      .filter((p) => p?.id != null)
      .map((p) => ({
        id: String(p.id),
        name: p.name ?? '未命名歌单',
        trackCount: p.trackCount ?? 0,
        cover: p.coverImgUrl,
      }));
    return NextResponse.json({ playlists }, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取用户歌单失败' },
      { status: 502 }
    );
  }
}
