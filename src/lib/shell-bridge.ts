/**
 * 壳桥接（Shell Bridge）—— web 侧与「Android / Android TV / Windows」三端壳通信的唯一入口。
 *
 * 协议见 /root/dc-deploy/docs/contracts.md §6，要点：
 * 1) 壳注入三个全局标记：__SHELL_IN_WEBVIEW__ / __SHELL_PLATFORM__ / __SHELL_GPU_ENHANCE__；
 * 2) 统一信封 { type, payload, id }，应答 { type: 'shell-response', id, ok, payload?, error? }；
 * 3) 发送通道优先 window.ShellNative.postMessage(JSON 字符串)，其次 ReactNativeWebView，
 *    再次 window.postMessage；壳 → web 反向下发调用全局 __SHELL_EMIT__(信封)。
 *
 * 本模块面向浏览器运行，但所有函数在 SSR / 非壳环境都必须安全降级（空操作 / 抛中文错误），
 * 页面可以无条件调用，不需要自己判断 isShell()。
 */

import type { MediaMeta, ShellDeviceInfo, ShellPlatform } from './types';
import { parseTrackSeq } from './music/native-track-sync';

export type ShellMessageType =
  | 'media-play'
  | 'media-pause'
  | 'media-seek'
  | 'media-meta'
  | 'media-queue'
  | 'media-stop'
  /** 用户拖音量条：壳内真正出声的是原生 ExoPlayer，音量必须单独下发 */
  | 'media-volume'
  | 'keep-awake-on'
  | 'keep-awake-off'
  | 'open-external'
  | 'download-url'
  | 'device-info'
  | 'haptic'
  | 'set-fullscreen'
  /** 仅 TV：确认已消费某条 tv-back（payload = { id }），壳据此取消 300ms 后的默认返回 */
  | 'tv-back-ack'
  /** 仅桌面壳：界面缩放，payload = { action: 'in' | 'out' | 'reset' } */
  | 'ui-zoom'
  /** 仅 TV 壳：直接打开壳设置菜单（音量/分辨率/扫码配对等原生项） */
  | 'open-settings'
  /**
   * web 热更新（不重装 APK 换前端）。
   * 壳侧实现：desktop-mobile/android/nodejs/.../HotUpdater.java，
   * 协议分发在 bridge/ShellProtocol.java 的 hot-update-* 分支。
   */
  | 'hot-update-info'
  | 'hot-update-check'
  | 'hot-update-apply'
  | 'hot-update-rollback'
  /**
   * 壳内下载落盘：把内嵌 Node 写好的文件搬进系统「下载」目录。
   * 背景：WebView 没有 FS Access，a.download 也不会被接收，
   * 所以下载必须走「分片写盘 -> 原生接管」这条链路（见 download-saver.ts）。
   */
  | 'download-adopt'
  /**
   * 媒体地址嗅探：壳在 WebView 网络层记下的 .m3u8/.mp4/.flv（新的在前）。
   * 小北平台源（flymusics:qq/youku/mgtv/bilibili/qiyi）只把真地址交给播放页自己的
   * JS，服务端解析不了，所以「下载本集」在拿到非直链时用这里最近的一条。
   */
  | 'sniffed-media'
  /**
   * DASH 音视频合并：B站 4K 这类源是 .mpd + 分开的 video/audio 两条流，
   * web 侧各下成一个 fMP4，壳里用 MediaMuxer 合回一个 MP4（不重新编码）。
   */
  | 'media-mux';

export type ShellInboundType = 'shell-response' | 'media-state' | 'tv-back' | 'app-visibility';

export interface ShellOutboundMessage {
  type: ShellMessageType;
  payload?: unknown;
  id?: string;
}

export interface MediaStatePayload {
  status: 'playing' | 'paused' | 'stopped' | 'buffering' | 'error' | 'diag';
  position?: number;
  duration?: number;
  /** status==='error' 时原生给的失败原因（ExoPlayer 错误码 + 消息） */
  reason?: string;
  /** 原生队列长度 / 当前下标（原生整队列托管时有效，用于自动连播对齐） */
  queueCount?: number;
  queueIndex?: number;
  /** 原生自动切歌序号：每次变化代表"原生已经自己换了一首" */
  trackSeq?: number;
}

export interface ShellInboundMessage {
  type: ShellInboundType | string;
  id?: string;
  ok?: boolean;
  payload?: unknown;
  error?: string;
}

/** 所有 web → 壳 的消息类型（壳侧可据此做白名单校验） */
export const SHELL_MESSAGE_TYPES: readonly ShellMessageType[] = [
  'media-play',
  'media-pause',
  'media-seek',
  'media-meta',
  'media-queue',
  'media-stop',
  'media-volume',
  'keep-awake-on',
  'keep-awake-off',
  'open-external',
  'download-url',
  'device-info',
  'haptic',
  'set-fullscreen',
  'tv-back-ack',
  // 桌面壳界面缩放：preload 直接发，壳侧改 zoomFactor 并写回 settings
  'ui-zoom',
  // TV 壳原生设置菜单（音量/分辨率/扫码配对）
  'open-settings',
];

/** 兼容既有命名（部分页面/文档写作 SHELL_TYPES） */
export const SHELL_TYPES = SHELL_MESSAGE_TYPES;

type ShellWindow = Window & {
  __SHELL_IN_WEBVIEW__?: boolean;
  __SHELL_PLATFORM__?: string;
  __SHELL_GPU_ENHANCE__?: boolean;
  /**
   * 壳自带原生播放器（目前只有安卓手机壳的 ExoPlayer 为 true）。
   * TV 壳 / Windows 壳只应答 media-* 而不真正播放，必须显式为 false，
   * 否则 web 会把音频交给"不存在的原生播放器"，表现为静音 + 进度不动。
   */
  __SHELL_MEDIA_NATIVE__?: boolean;
  __SHELL_VERSION__?: string;
  __SHELL_EMIT__?: (message: string | ShellInboundMessage) => void;
  __SHELL_BRIDGE_READY__?: boolean;
  ShellNative?: { postMessage?: (message: string) => void };
  ReactNativeWebView?: { postMessage?: (message: string) => void };
};

function shellWindow(): ShellWindow | null {
  if (typeof window === 'undefined') return null;
  return window as ShellWindow;
}

/** 平台取值收敛：壳传入非法值时按 'web' 处理 */
function normalizePlatform(value: string | undefined): ShellPlatform {
  if (value === 'android' || value === 'androidtv' || value === 'windows') return value;
  return 'web';
}

/**
 * 是否运行在壳里。
 *
 * 判断顺序（缺一不可，都是踩过的坑）：
 *   1) __SHELL_IN_WEBVIEW__ —— 桌面端 preload 与 TV 壳会注入；
 *   2) __SHELL_PLATFORM__   —— 同上；
 *   3) 原生通道本身      —— **关键兜底**：安卓手机壳 2.0.18 及以前只注入了
 *      __SHELL_SERVER_URL__ / __SHELL_ANDROID_BRIDGE__，`isShell()` 因此恒为 false，
 *      音乐在壳内仍走 Web <audio>、原生 ExoPlayer 从未出声（用户反馈「根本不播放」）。
 *      只要 ShellNative / ReactNativeWebView 存在，就一定在壳里，不需要标记。
 */
/**
 * 壳是否自带原生音频播放器（只有它为 true 时，web 才把出声与进度交给原生）。
 *
 * 缺省 true：只有明确声明 false 的壳才降级为「web <audio> 自己播」。
 * 手机安卓壳注入 true；TV 壳与 Windows 壳注入 false。
 */
export function hasNativeMedia(): boolean {
  return isShell() && shellWindow()?.__SHELL_MEDIA_NATIVE__ !== false;
}

export function isShell(): boolean {
  const w = shellWindow();
  if (!w) return false;
  if (w.__SHELL_IN_WEBVIEW__ === true) return true;
  const platform = w.__SHELL_PLATFORM__;
  if (platform === 'android' || platform === 'androidtv' || platform === 'windows') return true;
  // 标记缺失时的兜底：注入过原生通道 → 必然在壳内
  if (hasNativeChannel(w)) return true;
  return false;
}

export function getShellPlatform(): ShellPlatform {
  const w = shellWindow();
  if (!w) return 'web';
  const platform = normalizePlatform(w.__SHELL_PLATFORM__);
  if (platform !== 'web') return platform;
  /**
   * 平台标记缺失（老壳）时按 UA 推断：TV 壳会带 AndroidTV/电视 UA，
   * 手机壳 UA 里必有 "Android"。推断只影响界面细节，不影响协议。
   */
  if (hasNativeChannel(w) && typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) {
      return /TV|BRAVIA|MiBOX|SHIELD|Android TV/i.test(ua) ? 'androidtv' : 'android';
    }
    return 'windows';
  }
  return platform;
}

/** 是否具备壳层 GPU 增强（FSR）能力 */
export function hasGpuEnhance(): boolean {
  return shellWindow()?.__SHELL_GPU_ENHANCE__ === true;
}

export function getShellVersion(): string | undefined {
  const v = shellWindow()?.__SHELL_VERSION__;
  return typeof v === 'string' && v ? v : undefined;
}

export function setShellVersion(version: string): void {
  const w = shellWindow();
  if (!w) return;
  w.__SHELL_VERSION__ = version;
}

// ———————————————————— 收发 ————————————————————

type Listener = (msg: ShellInboundMessage) => void;
const listeners = new Set<Listener>();

function dispatch(msg: ShellInboundMessage): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(msg);
    } catch {
      // 单个监听器报错不能影响其它订阅者（媒体状态回调崩了不该拖垮 UI）
    }
  }
}

/**
 * 挂载全局入口 __SHELL_EMIT__：壳通过
 * webView.evaluateJavascript("window.__SHELL_EMIT__(<json>)") 反向下发消息。
 * 幂等：模块被多次加载时只挂一次。
 */
function ensureEmit(): void {
  const w = shellWindow();
  if (!w || w.__SHELL_BRIDGE_READY__) return;
  w.__SHELL_EMIT__ = (message: string | ShellInboundMessage) => {
    let parsed: ShellInboundMessage | null = null;
    try {
      parsed = typeof message === 'string' ? (JSON.parse(message) as ShellInboundMessage) : message;
    } catch {
      return;
    }
    if (parsed && typeof parsed.type === 'string') dispatch(parsed);
  };
  // JSON 字符串里带有引号等，壳调 evaluateJavascript 时用 JSON.stringify(信封) 即可
  w.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as unknown;
    const candidate = typeof data === 'string' ? tryParse(data) : (data as ShellInboundMessage | null);
    if (candidate && typeof candidate.type === 'string' && typeof candidate.type === 'string') {
      if (
        candidate.type === 'shell-response' ||
        candidate.type === 'media-state' ||
        candidate.type === 'tv-back' ||
        candidate.type === 'app-visibility'
      ) {
        dispatch(candidate);
      }
    }
  });
  w.__SHELL_BRIDGE_READY__ = true;
}

function tryParse(text: string): ShellInboundMessage | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object') return parsed as ShellInboundMessage;
    return null;
  } catch {
    return null;
  }
}

function hasNativeChannel(w: ShellWindow): boolean {
  return (
    typeof w.ShellNative?.postMessage === 'function' ||
    typeof w.ReactNativeWebView?.postMessage === 'function'
  );
}

function postRaw(w: ShellWindow, payload: ShellOutboundMessage): void {
  const json = JSON.stringify(payload);
  if (typeof w.ShellNative?.postMessage === 'function') {
    w.ShellNative.postMessage(json);
    return;
  }
  if (typeof w.ReactNativeWebView?.postMessage === 'function') {
    w.ReactNativeWebView.postMessage(json);
    return;
  }
  // 兜底：本窗口 postMessage（Electron preload / 普通浏览器调试均可用）
  w.postMessage(payload, '*');
}

/**
 * 无条件发一条消息；非壳环境静默丢弃（页面无需判断环境）。
 */
export function sendToShell(type: ShellMessageType, payload?: unknown): void {
  const w = shellWindow();
  if (!w) return;
  ensureEmit();
  if (!isShell() && !hasNativeChannel(w)) return;
  try {
    postRaw(w, { type, payload });
  } catch {
    // 壳通道异常（WebView 已销毁等）不能让页面崩掉
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingRequest>();
let requestSeq = 0;

function nextRequestId(): string {
  requestSeq += 1;
  return `req_${Date.now().toString(36)}_${requestSeq}`;
}

/**
 * 请求/应答模式：带 id 发消息，等待壳回 { type:'shell-response', id, ok, payload }。
 * 超时（默认 4s）或壳返回 ok=false 时 reject，错误信息为中文。
 */
/**
 * 取壳里嗅探到的媒体直链（新的在前）。不在壳内时返回空数组，调用方按「拿不到」处理。
 */
export async function sniffedMediaUrls(): Promise<string[]> {
  if (!isShell()) return [];
  try {
    const r = await requestShell<{ items?: string[] }>('sniffed-media', {}, 1200);
    return Array.isArray(r?.items) ? r.items : [];
  } catch {
    return [];
  }
}

export function requestShell<T = unknown>(type: ShellMessageType, payload?: unknown, timeoutMs = 4000): Promise<T> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('当前不在客户端环境，无法与壳通信'));
  }
  ensureEmit();
  const w = window as ShellWindow;
  if (!isShell() && !hasNativeChannel(w)) {
    return Promise.reject(new Error('当前不在壳内运行，该功能不可用'));
  }
  const id = nextRequestId();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('壳响应超时，请确认客户端版本'));
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    try {
      postRaw(w, { type, payload, id });
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('与客户端壳的通信通道已断开'));
    }
  });
}

/** 订阅壳 → web 消息，返回取消函数 */
export function onShellMessage(handler: (msg: ShellInboundMessage) => void): () => void {
  ensureEmit();
  listeners.add(handler);
  return () => {
    listeners.delete(handler);
  };
}

// 全局应答分发：模块加载时就挂上，页面首次 import 即生效
if (typeof window !== 'undefined') {
  ensureEmit();
  listeners.add((msg) => {
    if (msg.type !== 'shell-response' || !msg.id) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === false) entry.reject(new Error(msg.error || '客户端壳处理失败'));
    else entry.resolve(msg.payload);
  });
}

// ———————————————————— 业务封装 ————————————————————

/** 把直链交给原生播放器后台播放（Android: ExoPlayer + MediaSessionService） */
export function shellMediaPlay(uri: string, meta?: MediaMeta): void {
  if (!uri) return;
  sendToShell('media-play', { uri, meta });
}

export function shellMediaPause(): void {
  sendToShell('media-pause', {});
}

/** 跳转到指定秒 */
export function shellMediaSeek(positionSeconds: number, uri?: string): void {
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0) return;
  // 带上 uri：原生据此判断"网页要拖的是不是它当前这首"，不一致就不 seek，
  // 避免自动切歌瞬间用旧播放头把新歌拖回开头。
  sendToShell('media-seek', uri ? { position: positionSeconds, uri } : { position: positionSeconds });
}

/**
 * 把整个播放队列交给原生（含每首的直链、标题、歌手）。
 *
 * 为什么需要：壳内 <audio> 是静音的，出声的是原生 ExoPlayer。只下发"当前一首"时
 * 播完就没有下一项，原生停在 IDLE，表现为「不会自动连播」（用户实测）。
 * 整队列下发后由 ExoPlayer 自己顺着播，后台/息屏也不受影响。
 */
export function shellMediaQueue(
  items: {
    uri: string;
    title?: string;
    artist?: string;
    album?: string;
    artwork?: string;
    /** LRC 原文：系统锁屏 / 第三方「正在播放」的歌词都从 MediaMetadata.extras 读 */
    lyrics?: string;
  }[],
  index = 0,
): void {
  const clean = items.filter((it) => it?.uri);
  if (clean.length === 0) return;
  // 每首都带上专辑与封面：原生切到下一首时用它填 MediaMetadata，
  // 通知栏 / 锁屏 / 车机 / 原子随身听才不会在自动连播后丢图丢专辑。
  sendToShell('media-queue', {
    uris: clean.map((it) => it.uri),
    titles: clean.map((it) => it.title ?? ''),
    artists: clean.map((it) => it.artist ?? ''),
    albums: clean.map((it) => it.album ?? ''),
    artworks: clean.map((it) => it.artwork ?? ''),
    lyrics: clean.map((it) => it.lyrics ?? ''),
    index: Math.max(0, Math.min(index, clean.length - 1)),
  });
}

/** 更新锁屏 / 通知栏元数据 */
export function shellMediaMeta(meta: MediaMeta): void {
  if (!meta?.title) return;
  sendToShell('media-meta', meta);
}

export function shellMediaStop(): void {
  sendToShell('media-stop', {});
}

/**
 * 把用户音量下发给原生播放器。
 *
 * 壳内有原生播放器时，出声的是原生 ExoPlayer，网页 <audio> 是静音占位元素
 * （它的 volume/muted 会被 audioOutputPlan 强制成 0，避免双声道）。
 * 不把音量发下来，音量条拖动在原生播放时完全没反应。
 */
export function shellMediaVolume(volume: number, muted: boolean): void {
  const v = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0;
  sendToShell('media-volume', { volume: muted ? 0 : v, muted });
}

/** 屏幕常亮（TV 上播放必须开） */
export function shellKeepAwake(on: boolean): void {
  sendToShell(on ? 'keep-awake-on' : 'keep-awake-off', {});
}

/** 用系统浏览器打开外链（壳内 WebView 里的 <a> 直接跳会被拦） */
export function shellOpenExternal(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  if (!isShell()) {
    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  sendToShell('open-external', { url });
}

/**
 * 交壳内下载器下载。壳不支持时返回 false（调用方回退到网页下载）。
 */
export async function shellDownload(url: string, filename: string, mime?: string): Promise<boolean> {
  if (!isShell()) return false;
  try {
    const result = await requestShell<{ ok?: boolean }>('download-url', { url, filename, mime }, 8000);
    return !(result && result.ok === false);
  } catch {
    return false;
  }
}

export async function shellDeviceInfo(): Promise<ShellDeviceInfo | null> {
  if (!isShell()) return null;
  try {
    const info = await requestShell<ShellDeviceInfo>('device-info', {});
    return info && typeof info === 'object' ? info : null;
  } catch {
    return null;
  }
}

/** 触感反馈（移动端） */
export function shellHaptic(style: 'light' | 'medium' | 'heavy' = 'light'): void {
  if (!isShell()) {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(style === 'heavy' ? 30 : style === 'medium' ? 18 : 8);
    }
    return;
  }
  sendToShell('haptic', { style });
}

/** 壳层全屏 / 沉浸式（TV 隐藏系统 UI） */
export function shellSetFullscreen(on: boolean): void {
  sendToShell('set-fullscreen', { on });
}

/** tv-back 消费确认：有多个订阅者时，任意一个返回 true 即视为已消费 */
let tvBackConsumed = false;

/**
 * TV 遥控器返回键订阅（可注册多个，任一消费即生效）。
 *
 * handler 返回 true 表示 web 已消费（关掉弹层 / 退出全屏 / 退出播放页）：
 *  bridge 会自动向壳回一条 `{ type:'tv-back-ack', payload:{ id } }`，
 *  壳收到后 **取消** 300ms 后的默认返回（退出页面 / 退出应用）。
 * 返回 false 或 undefined（所有订阅者都没处理）时壳照常执行自己的返回逻辑。
 *
 * `id` 来自壳在 tv-back 信封里带的 id（§6.3 / §6.5），壳用它把自己那条等待项对上。
 */
export function onTvBack(handler: () => boolean | void): () => void {
  const unsubscribe = onShellMessage((msg) => {
    if (msg.type !== 'tv-back') return;
    let consumed = false;
    try {
      consumed = handler() === true;
    } catch {
      // 页面处理器抛错不应阻断「返回键已被处理」的判定——吞掉异常，按未消费继续
      consumed = false;
    }
    if (!consumed) return;
    tvBackConsumed = true;
    sendToShell('tv-back-ack', { id: msg.id });
  });
  return () => {
    unsubscribe();
    // 最后一个订阅者注销时清掉本次的消费标记
    if (listeners.size === 0) tvBackConsumed = false;
  };
}

/** 本轮 tv-back 是否已被 web 侧消费（调试 / 测试用；不传给壳） */
export function isTvBackConsumed(): boolean {
  return tvBackConsumed;
}

/** 手动回确认（一般不需要；`onTvBack` 会自动回） */
export function shellTvBackAck(id?: string): void {
  sendToShell('tv-back-ack', { id });
}

/**
 * 打开电视壳的原生设置菜单（修改服务器地址、扫码配对、分辨率等）。
 * 只在 TV 壳里有意义：其它壳没有这个菜单，调用会被忽略。
 */
export function shellOpenSettings(): void {
  sendToShell('open-settings');
}

/** 原生播放器状态回调（播放/暂停/缓冲） */
export function onMediaState(handler: (state: MediaStatePayload) => void): () => void {
  return onShellMessage((msg) => {
    if (msg.type !== 'media-state') return;
    const payload = (msg.payload ?? {}) as Partial<MediaStatePayload>;
    if (!payload.status) return;
    handler({
      status: payload.status,
      position: typeof payload.position === 'number' ? payload.position : undefined,
      duration: typeof payload.duration === 'number' ? payload.duration : undefined,
      reason: typeof payload.reason === 'string' ? payload.reason : undefined,
      queueCount: typeof payload.queueCount === 'number' ? payload.queueCount : undefined,
      queueIndex: typeof payload.queueIndex === 'number' ? payload.queueIndex : undefined,
      // 原生 JSON.put 的是字符串（String.valueOf(trackChangeSeq)），只认 number 会让
      // 「原生自动切歌」信号永远丢失，UI 只能靠会被队列重建污染的 queueIndex 猜，
      // 于是自动连播后显示成上一首。这里兼容字符串数字。
      trackSeq: parseTrackSeq(payload.trackSeq),
    });
  });
}

/** 应用前后台切换 */
export function onAppVisibility(handler: (visible: boolean) => void): () => void {
  return onShellMessage((msg) => {
    if (msg.type !== 'app-visibility') return;
    const payload = (msg.payload ?? {}) as { visible?: boolean };
    handler(payload.visible !== false);
  });
}

/** 清空所有待应答请求（页面卸载时调用，避免悬挂 Promise） */
export function disposeShellBridge(): void {
  for (const [id, entry] of Array.from(pending.entries())) {
    clearTimeout(entry.timer);
    entry.reject(new Error('页面已卸载，请求取消'));
    pending.delete(id);
  }
  listeners.clear();
}
