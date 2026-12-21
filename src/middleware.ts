import { NextResponse, type NextRequest } from 'next/server';
import { isWebAccessAllowed } from '@/lib/ios-gate';

/**
 * iOS 专用闸门（详见 src/lib/ios-gate.ts）。
 *
 * 只放行两类请求：
 *   · 回环地址（原生壳把 web 跑在 127.0.0.1:8080/8081，手机/TV/桌面壳都是）；
 *   · iOS / iPadOS 的 UA。
 * 其余一律 403 —— 桌面和安卓打开只看到一个说明页，拿不到任何内容。
 *
 * 放在 middleware 而不是页面里：要在**渲染之前**拦住，否则非 iOS 也能靠
 * 查看源码/直接调 API 拿到内容。
 */

const BLOCK_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>仅支持 iPhone 访问</title>
<style>
html,body{margin:0;height:100%;background:#0b101a;color:#dbe7ff;
font:15px/1.7 -apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif}
body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
.box{max-width:26rem;text-align:center}
h1{font-size:1.15rem;margin:0 0 .6rem;font-weight:600}
p{margin:.4rem 0;color:#8fa3c4;font-size:.9rem}
code{background:#16233c;padding:.15rem .4rem;border-radius:.3rem;font-size:.82rem;color:#9fc6ff}
</style></head><body><div class="box">
<h1>仅支持 iPhone 访问</h1>
<p>PCR 网页版只为 iOS 做过兼容（iPhone 没有 MediaSource，走原生 HLS）。</p>
<p>安卓、电视、Windows 请下载对应客户端：<code>dl.lili123.eu.org/download/libretv/</code></p>
</div></body></html>`;

export function middleware(req: NextRequest) {
  const host = req.headers.get('host');
  const ua = req.headers.get('user-agent');
  if (isWebAccessAllowed(host, ua)) return NextResponse.next();

  // 部署在子路径（basePath=/pcr）时 pathname 可能带前缀，用 includes 判断更稳
  const isApi = req.nextUrl.pathname.includes('/api/');
  if (isApi) {
    return NextResponse.json(
      { error: '网页版仅支持 iOS 访问' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  return new NextResponse(BLOCK_HTML, {
    status: 403,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** 静态资源不走闸门：拦的是内容，不是 _next 产物 */
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
