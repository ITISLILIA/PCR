/**
 * 选播放内核。
 *
 * - `hlsjs`：浏览器有 MediaSource（MSE），用 hls.js —— 功能最全
 *   （倍速微调、预取、致命错误恢复、换源重试都在这一侧）。
 * - `native`：没有 MSE，但能原生解 m3u8。**iPhone Safari 就是这一类**：
 *   它没有 MSE，`Hls.isSupported()` 返回 false，hls.js 根本挂不上；
 *   而 `video.src = '*.m3u8'` 由 WebKit 自己解析，能正常播。
 * - `unsupported`：两样都没有（极老的安卓 WebView 等），只能报错。
 */
export type HlsMode = 'hlsjs' | 'native' | 'unsupported';

/**
 * @param mseSupported Hls.isSupported() 的结果
 * @param nativeSupport video.canPlayType('application/vnd.apple.mpegurl') 的返回值
 */
export function pickHlsMode(mseSupported: boolean, nativeSupport: string): HlsMode {
  if (mseSupported) return 'hlsjs';
  const s = (nativeSupport || '').trim().toLowerCase();
  return s === 'maybe' || s === 'probably' ? 'native' : 'unsupported';
}
