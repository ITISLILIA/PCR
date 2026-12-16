/**
 * 下载相关设置的本地存储。
 *
 * 与视频缓存设置（video-cache.ts）分开放：两者语义与生命周期无关，
 * 共用一个 key 会让「清空视频缓存」之类的操作意外重置下载偏好。
 */

import { isShell } from './shell-bridge';

const SETTINGS_KEY = 'libretv-download-settings';

export interface DownloadSettings {
  /**
   * 经服务器中转下载：m3u8 与分片全部经 /api/proxy 转发，用于直连被 CORS /
   * 防盗链 / 混合内容拦下的源。开启后整集流量都会经过服务器，
   * 带宽成本由部署者承担，因此默认关闭、由用户显式开启。
   */
  proxy: boolean;
}

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = { proxy: false };

export function normalizeDownloadSettings(input: unknown): DownloadSettings {
  const raw = (input ?? {}) as Partial<DownloadSettings>;
  return { proxy: raw.proxy === true };
}

/**
 * 壳内默认开启中转。
 *
 * 关键差别：壳里的 /api/proxy 跑在**用户手机本地**（127.0.0.1:8080 的内嵌 Node），
 * 所以壳内中转既不受 CORS 限制，也不占部署者带宽——正好补上 WebView 里分片
 * 直连被跨域拦下的坑。网页版仍默认关闭（那里的代理真的走服务器）。
 *
 * 用户显式关过（存了 {proxy:false}）就尊重他的选择。
 */
function defaultSettings(): DownloadSettings {
  const inShell = typeof window !== 'undefined' && isShell();
  return { proxy: inShell };
}

export function loadDownloadSettings(): DownloadSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? normalizeDownloadSettings(JSON.parse(raw)) : defaultSettings();
  } catch {
    return defaultSettings();
  }
}

export function saveDownloadSettings(next: Partial<DownloadSettings>): DownloadSettings {
  const merged = normalizeDownloadSettings({ ...loadDownloadSettings(), ...next });
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return merged;
}
