/**
 * iOS 专用闸门。
 *
 * 背景：这套 web 端只针对 iPhone 做过兼容 —— iPhone Safari 没有 MediaSource，
 * m3u8 只能走原生 HLS（见 player-shell 的 setupNativeHls）。桌面/安卓浏览器虽然
 * 也能跑，但功能不对等（下载、后台播放等），而且公开站点本身风险大。
 * 所以除 iOS 外一律拦在门外。
 *
 * 放行的两种情况：
 *   · 原生壳内：APK 把 web 跑在 127.0.0.1:8080 / 8081（手机、TV、桌面壳都是）
 *     —— 必须放行，否则 App 自己打不开自己；
 *   · iOS / iPadOS：Safari、iOS 版 Chrome、添加到主屏幕的 PWA 都是 WebKit。
 */

const IOS_UA = /iPhone|iPad|iPod/i;

/** 回环地址：壳内 web 服务只监听这里 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 去掉端口并小写；非法 host 返回空串 */
export function hostnameOf(hostHeader: string | null | undefined): string {
  const raw = (hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  // IPv6 字面量形如 [::1]:8080
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(0, colon) : raw;
}

export function isLoopbackHost(hostHeader: string | null | undefined): boolean {
  return LOOPBACK_HOSTS.has(hostnameOf(hostHeader));
}

export function isIosUserAgent(ua: string | null | undefined): boolean {
  return IOS_UA.test(ua || '');
}

/** 该请求是否允许访问 web 端 */
export function isWebAccessAllowed(hostHeader: string | null | undefined, ua: string | null | undefined): boolean {
  return isLoopbackHost(hostHeader) || isIosUserAgent(ua);
}
