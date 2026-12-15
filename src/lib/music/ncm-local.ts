import 'server-only';

/**
 * 网易云「本地直连」客户端 —— 只在 App 内嵌 Node 里生效。
 *
 * 背景（2026-12-15 实测）：
 *   我们自建的 NeteaseCloudMusicApi 走的是 eapi/weapi 加密通道，在数据中心 IP 上被风控：
 *     /song/url/v1 → {"code":-460,"message":"检测到您的网络环境存在风险，请稍后再试"}
 *   但**裸 API**（music.163.com/api/*）没有被风控，只是要 cookie：
 *     /api/song/enhance/player/url?ids=[..] → {"code":404,"url":null}（= 未登录，不是风控）
 *     /api/v6/playlist/detail?id=  → 200 正常
 *     /api/song/lyric             → 正常
 *     /api/user/playlist/?uid=&offset=&limit= → 正常
 *   所以：拿用户自己的 cookie、从**用户设备的出口 IP** 打裸 API，就能拿到官方直链
 *   （付费账号按自己的权益拿到对应音质），这就是「个人本地音源」。
 *
 * 安全边界：这些接口**只允许**在 App 内嵌 Node 上访问。
 * 判断依据是请求的 Host 必须是回环地址；部署在公网域名上的那份会直接 403，
 * 用户的 cookie 永远不会经过我们的服务器。
 */

/** 公网部署一律拒绝：cookie 只能在本机进程里用 */
export function isLoopbackRequest(req: Request): boolean {
  const host = (req.headers.get('host') || '').toLowerCase();
  const bare = host.replace(/:\d+$/, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]';
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 从请求头取用户登录态；格式就是 CookieManager 返回的整串 cookie */
export function cookieFromRequest(req: Request): string {
  const raw = req.headers.get('x-ncm-cookie') || '';
  // 只放行 cookie 里合法的字符，避免头注入
  return raw.replace(/[\r\n]/g, '').trim();
}

/**
 * 调裸 API。cookie 为空也允许（公开接口照常可用）。
 */
export async function ncmPlain<T>(
  path: string,
  params: Record<string, string | number | undefined>,
  cookie: string,
  opts: { method?: 'GET' | 'POST'; timeoutMs?: number } = {}
): Promise<T> {
  const url = new URL('https://music.163.com' + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Referer: 'https://music.163.com/',
    Accept: 'application/json, text/plain, */*',
  };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(url.toString(), {
    method: opts.method ?? 'GET',
    headers,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('网易云返回 HTTP ' + res.status);
  return (await res.json()) as T;
}

export interface NcmLocalProfile {
  userId: number;
  nickname: string;
  avatarUrl?: string;
  vipType?: number;
}

/** 账号信息（未登录返回 null） */
export async function localAccount(cookie: string): Promise<NcmLocalProfile | null> {
  const data = await ncmPlain<{
    account?: { id?: number; vipType?: number } | null;
    profile?: { userId?: number; nickname?: string; avatarUrl?: string; vipType?: number } | null;
  }>('/api/nuser/account/get', {}, cookie);
  const p = data?.profile;
  if (!p?.userId) return null;
  return {
    userId: p.userId,
    nickname: p.nickname || '网易云用户',
    avatarUrl: p.avatarUrl,
    vipType: p.vipType ?? data?.account?.vipType,
  };
}

export interface NcmLocalPlaylist {
  id: string;
  name: string;
  trackCount: number;
  cover?: string;
  creator?: string;
  privacy?: number;
}

/** 我的歌单（带 cookie 时包含私密歌单） */
export async function localPlaylists(cookie: string, uid: number): Promise<NcmLocalPlaylist[]> {
  const data = await ncmPlain<{
    playlist?: {
      id?: number;
      name?: string;
      trackCount?: number;
      coverImgUrl?: string;
      privacy?: number;
      creator?: { nickname?: string };
    }[];
  }>('/api/user/playlist/', { uid, offset: 0, limit: 1000 }, cookie);
  return (data?.playlist ?? [])
    .filter((p) => p?.id != null)
    .map((p) => ({
      id: String(p.id),
      name: p.name ?? '未命名歌单',
      trackCount: p.trackCount ?? 0,
      cover: p.coverImgUrl,
      creator: p.creator?.nickname,
      privacy: p.privacy,
    }));
}

export interface NcmLocalUrl {
  id: string;
  url?: string;
  br?: number;
  /** 上游 code：200 成功，404 无版权/未登录 */
  code?: number;
  fee?: number;
}

/**
 * 官方直链（个人音源的核心）。
 *
 * br 只是「请求的上限」，实际返回哪个音质由账号权益决定：
 * 付费账号拿到 320k/无损，免费账号拿到 128k 或 30s 试听。
 */
export async function localSongUrl(ids: string[], cookie: string, br = 320000): Promise<NcmLocalUrl[]> {
  const data = await ncmPlain<{
    data?: { id?: number | string; url?: string | null; br?: number; code?: number; fee?: number }[];
  }>('/api/song/enhance/player/url', { ids: JSON.stringify(ids.map((x) => Number(x))), br }, cookie);
  return (data?.data ?? []).map((d) => ({
    id: String(d.id ?? ''),
    url: d.url ?? undefined,
    br: d.br,
    code: d.code,
    fee: d.fee,
  }));
}
