import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { checkUpstreamAllowed } from '@/lib/ssrf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 音乐分享短链解析。
 *
 * 背景：网易云 / QQ 音乐的 App 分享文案里的都是短链（163cn.tv/xxx、c6.y.qq.com/xxx），
 * 客户端拿不到真实资源 id。此端点跟随一次跳转拿到目标 URL，从中提取 id 与类型。
 *
 * 实测（2026-10-30）：163cn.tv/xxx → 302 → https://y.music.163.com/m/user?id=<数字>
 * 用户主页的 uid 可直接查「喜欢的音乐」等歌单（/api/user/playlist?uid=）。
 *
 * 请求：GET /api/music/resolve-share?url=<短链>
 * 响应：200 { platform, kind, id } / 400 参数或平台不合法 / 502 上游失败
 */
const ALLOWED_HOSTS = [
  '163cn.tv', '163cn.com',
  'c6.y.qq.com', 'c.y.qq.com', 'u.y.qq.com', 'y.qq.com',
];

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const target = (new URL(req.url).searchParams.get('url') || '').trim();
  if (!/^https?:\/\//.test(target)) {
    return NextResponse.json({ error: '无效的链接' }, { status: 400 });
  }
  let host = '';
  try {
    host = new URL(target).hostname.toLowerCase();
  } catch {
    return NextResponse.json({ error: '无效的链接' }, { status: 400 });
  }
  if (!ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h))) {
    return NextResponse.json({ error: '只支持网易云 / QQ 音乐的分享链接' }, { status: 400 });
  }

  const verdict = await checkUpstreamAllowed(target);
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.reason }, { status: 403 });
  }

  // 手动跟随跳转：拿 Location 里的 id，不落最终页面（那个页面是 SPA，无服务端数据）。
  // 注意必须用**原生 fetch**：fetchUpstream 默认 safeRedirects（自动逐跳跟随到最终页面），
  // 会把 302 的 Location 吞掉，返回 200 的 SPA 页面——短链解析就失效了。
  let current = target;
  let finalUrl = '';
  for (let hop = 0; hop < 3; hop++) {
    const stepVerdict = await checkUpstreamAllowed(current);
    if (!stepVerdict.ok) {
      return NextResponse.json({ error: stepVerdict.reason }, { status: 403 });
    }
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        Accept: '*/*',
      },
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }
    finalUrl = current;
    break;
  }
  if (!finalUrl) finalUrl = current;

  // 从最终 URL 提取平台与 id
  try {
    const u = new URL(finalUrl);
    const h = u.hostname.toLowerCase();
    const isNetease = /163\.com$/.test(h) || /music\.163\.com$/.test(h);
    const isQQ = /qq\.com$/.test(h);

    const idQuery = /[?&](?:id|playlist)=(\d+)/.exec(u.search)?.[1] ?? null;
    const idPath = /\/(?:playlist|user|song|album)\/(\d+)/.exec(u.pathname)?.[1] ?? null;
    const id = idQuery ?? idPath;
    if (!id) {
      return NextResponse.json({ error: '跳转后的链接里解析不出资源 id' }, { status: 502 });
    }

    if (isNetease) {
      // /m/user?id= 与 /user?id= 均为用户主页 → 取「喜欢的音乐」等歌单列表
      const isUser = /\/m\/user/.test(u.pathname) || /\/user/.test(u.pathname) || /[?&]id=/.test(u.search) === false && false;
      return NextResponse.json({ platform: 'netease', kind: isUser ? 'user' : 'playlist', id, finalUrl });
    }
    if (isQQ) {
      return NextResponse.json({ platform: 'qq', kind: 'playlist', id, finalUrl });
    }
    return NextResponse.json({ error: '跳转目标不是网易云 / QQ 音乐页面' }, { status: 502 });
  } catch {
    return NextResponse.json({ error: '跳转后的链接解析失败' }, { status: 502 });
  }
}
