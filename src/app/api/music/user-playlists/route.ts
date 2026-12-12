import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream } from '@/lib/fetch-utils';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 用户歌单列表（网易云 uid / QQ 音乐 uin）。
 *
 * 做法取自拆包学习「我的歌词」(com.mylrc.mymusic)：它把「某人有哪些歌单」做成
 * **两条无需登录的公开接口**，用户粘一个主页链接就能把他全部歌单列出来：
 *
 *   · 网易云：http://music.163.com/api/user/playlist/?offset=0&limit=1000&uid=<uid>
 *     —— 关键是 limit=1000。我们原先写死 limit=30，歌单多的人后半截被截断，
 *        用户会以为「我的歌单少了一半」。实测 uid=32953014 返回 27 个。
 *   · QQ 音乐：http://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=<uin>&format=json
 *     —— **必须带 Referer: https://y.qq.com/**，否则回 code:5000 Referer error。
 *
 * 为什么必须走服务端：浏览器直连是跨域，且缺 Referer/UA 会被上游拒（返回空 playlist），
 * 前端因此误报「该用户暂无可导入的歌单」。实测（2026-11-01）：服务端带 Referer 请求
 * uid=3227012289 正常返回 4 个歌单（含「lixuand喜欢的音乐」21 首）；浏览器直连返回空。
 *
 * GET /api/music/user-playlists?uid=<数字>                → 网易云
 * GET /api/music/user-playlists?platform=qq&uin=<数字>    → QQ 音乐
 * 响应：200 { platform, playlists: [{ id, name, trackCount, cover, creator }] }
 *       400 参数非法 / 502 上游失败
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NETEASE_USER_PLAYLIST = 'https://music.163.com/api/user/playlist/';
const QQ_USER_DISS = 'http://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss';

interface OutPlaylist {
  id: string;
  name: string;
  trackCount: number;
  cover?: string;
  creator?: string;
}

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

function fail(msg: string) {
  return NextResponse.json({ error: msg }, { status: 502 });
}

/** 网易云：uid → 该用户全部歌单（含「喜欢的音乐」） */
async function neteasePlaylists(uid: string) {
  const res = await fetchUpstream(
    NETEASE_USER_PLAYLIST + '?uid=' + encodeURIComponent(uid) + '&offset=0&limit=1000',
    {
      timeoutMs: 20000,
      headers: { 'User-Agent': UA, Referer: 'https://music.163.com/', Accept: 'application/json' },
    }
  );
  if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
  const data = (await res.json()) as {
    code?: number;
    playlist?: {
      id?: number;
      name?: string;
      trackCount?: number;
      coverImgUrl?: string;
      creator?: { nickname?: string };
    }[];
  };
  if (data?.code !== 200) throw new Error('上游返回异常');
  const playlists: OutPlaylist[] = (data.playlist ?? [])
    .filter((p) => p?.id != null)
    .map((p) => ({
      id: String(p.id),
      name: p.name ?? '未命名歌单',
      trackCount: p.trackCount ?? 0,
      cover: p.coverImgUrl,
      creator: p.creator?.nickname,
    }));
  return playlists;
}

/**
 * QQ 音乐：uin → 该用户创建的歌单。
 *
 * 字段名上游不统一（dissid / diss_id，logo / cover），这里按别名兜底，
 * 避免上游改个大小写就整页空白。
 */
async function qqPlaylists(uin: string) {
  const res = await fetchUpstream(QQ_USER_DISS + '?hostuin=' + encodeURIComponent(uin) + '&format=json', {
    timeoutMs: 20000,
    // Referer 是硬要求：少了它上游直接回 {code:5000, message:'Referer error!'}
    headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('上游返回 HTTP ' + res.status);
  const data = (await res.json()) as {
    code?: number;
    message?: string;
    data?: {
      disslist?: {
        dissid?: number | string;
        diss_id?: number | string;
        dissname?: string;
        diss_name?: string;
        logo?: string;
        cover?: string;
        song_cnt?: number;
        songcnt?: number;
        songnum?: number;
        nickname?: string;
      }[];
    };
  };
  if (data?.code !== 0) throw new Error(data?.message || '上游返回异常');
  const list = data.data?.disslist ?? [];
  return list
    .map((d): OutPlaylist | null => {
      const id = d.dissid ?? d.diss_id;
      if (id == null || id === 0) return null;
      return {
        id: String(id),
        name: d.dissname ?? d.diss_name ?? '未命名歌单',
        trackCount: d.song_cnt ?? d.songcnt ?? d.songnum ?? 0,
        cover: d.logo ?? d.cover,
        creator: d.nickname,
      };
    })
    .filter((p): p is OutPlaylist => p != null);
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const platform = (sp.get('platform') || 'netease').trim().toLowerCase();

  try {
    if (platform === 'qq') {
      const uin = (sp.get('uin') || sp.get('uid') || '').trim();
      if (!/^\d{1,20}$/.test(uin)) return bad('uin 不合法');
      const playlists = await qqPlaylists(uin);
      return NextResponse.json(
        { platform: 'qq', playlists },
        { headers: { 'Cache-Control': 'private, max-age=300' } }
      );
    }

    if (platform !== 'netease') return bad('platform 只支持 netease / qq');
    const uid = (sp.get('uid') || '').trim();
    if (!/^\d{1,20}$/.test(uid)) return bad('uid 不合法');
    const playlists = await neteasePlaylists(uid);
    return NextResponse.json(
      { platform: 'netease', playlists },
      { headers: { 'Cache-Control': 'private, max-age=300' } }
    );
  } catch (err) {
    return fail(err instanceof Error ? err.message : '获取用户歌单失败');
  }
}
