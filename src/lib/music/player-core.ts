/**
 * 播放队列与「直链失效自动续播」的纯逻辑层（无 React、无 DOM，可在 Node 单测里跑）。
 *
 * Lead 的硬性要求：audio 触发 error 且 currentTime > 0 时，必须重新请求 /api/music/url
 * 并把播放位置 seek 回去，最多重试 3 次，期间 UI 显示「正在重连音源」。
 * 这里把「该不该重试 / 还剩几次 / 重试后该 seek 到哪」做成纯函数，
 * 避免把这段关键逻辑埋在 useEffect 里无法测试。
 */

import type { MusicTrack } from '@/lib/types';

export type PlayMode = 'list' | 'single' | 'shuffle';

/** 最大重连续播次数（Lead 指定 3 次） */
export const MAX_REFRESH_RETRY = 3;

/**
 * 单曲重复时，音频真正 ended 后要重新播放的间隔（毫秒）。
 * 0 会让某些浏览器立即触发第二次 ended，导致音源被反复取链。
 */
export const SINGLE_LOOP_GAP_MS = 120;

/** 队列项：曲目 + 统一的去重键（音源 key 不同但同一首歌不应重复入队） */
export interface QueueItem {
  track: MusicTrack;
  /** source + ':' + id */
  key: string;
}

export function queueKeyOf(track: Pick<MusicTrack, 'source' | 'id'>): string {
  return (track.source || 'netease') + ':' + track.id;
}

export function makeQueueItem(track: MusicTrack): QueueItem {
  return { track, key: queueKeyOf(track) };
}

/** 构建播放队列：按 key 去重，保留首次出现的顺序 */
export function buildQueue(tracks: readonly MusicTrack[], startIndex = 0): { queue: QueueItem[]; index: number } {
  const seen = new Set<string>();
  const queue: QueueItem[] = [];
  let index = 0;
  const startKey = tracks[startIndex] ? queueKeyOf(tracks[startIndex]) : '';
  for (const t of tracks) {
    const k = queueKeyOf(t);
    if (seen.has(k)) continue;
    seen.add(k);
    if (k === startKey) index = queue.length;
    queue.push({ track: t, key: k });
  }
  return { queue, index };
}

/**
 * 计算下一首/上一首的下标。
 * - list：到尾回绕到 0；shuffle：随机且不与当前重复（队列长度 1 时原地）；
 * - single：由 finished 控制（单曲循环在 ended 时重播同一首），此处按 list 处理，
 *   这样用户手动点「下一首」仍能切歌——与主流播放器一致。
 */
export function nextIndex(
  index: number,
  length: number,
  mode: PlayMode,
  rand: () => number = Math.random
): number {
  if (length <= 0) return -1;
  if (length === 1) return 0;
  if (mode === 'shuffle') {
    // 保证不重复选到自己：在 [0, length-2] 里取，再跳过当前，等价于取模映射
    const pick = Math.floor(rand() * (length - 1));
    return pick >= index ? pick + 1 : pick;
  }
  return (index + 1) % length;
}

export function prevIndex(index: number, length: number, mode: PlayMode, rand: () => number = Math.random): number {
  if (length <= 0) return -1;
  if (length === 1) return 0;
  if (mode === 'shuffle') return nextIndex(index, length, mode, rand);
  return (index - 1 + length) % length;
}

/** 上一首的实际行为：播放超过 3 秒时先回到开头（主流播放器约定） */
export const PREV_RESTART_THRESHOLD_S = 3;

export function resolvePrevAction(currentTime: number, index: number, length: number, mode: PlayMode): { kind: 'restart' } | { kind: 'index'; index: number } {
  if (currentTime > PREV_RESTART_THRESHOLD_S) return { kind: 'restart' };
  return { kind: 'index', index: prevIndex(index, length, mode) };
}

// —— 直链失效自动续播 ——

export interface RefreshState {
  /** 已重试次数 */
  attempts: number;
  /** 是否处于「正在重连音源」状态 */
  retrying: boolean;
  /** 彻底失败（次数用尽）后给用户看的中文提示 */
  failed: boolean;
  error?: string;
}

export const IDLE_REFRESH: RefreshState = { attempts: 0, retrying: false, failed: false };

export interface MediaErrorInfo {
  /** audio 元素的 error.code（0 = 无错误） */
  code: number;
  /** 出错时的播放位置（秒） */
  currentTime: number;
  /** 媒体时长（秒），0 表示还没加载出来 */
  duration: number;
}

/**
 * 判定一次 audio error 是否应该触发「重新取链 + 续播」。
 *
 * 刻意**不**看 error.code：浏览器对 403/404/网络中断给出的 code 因内核而异
 * （Chrome 多为 MEDIA_ERR_SRC_NOT_SUPPORTED=4，Safari 多为 MEDIA_ERR_NETWORK=2），
 * 而「能播了一部分后突然失败」几乎等价于直链过期或源站限流，统一走重连即可。
 */
export function shouldRefreshUrl(err: MediaErrorInfo): boolean {
  if (!Number.isFinite(err.currentTime)) return false;
  // currentTime > 0：已经播过一段，说明 URL 曾经有效 → 是「过期/失效」，值得重连
  return err.currentTime > 0;
}

/**
 * 记录一次重试。返回新的状态与「是否还允许继续重试」。
 * 次数用尽后 failed=true，UI 应显示「音源重连失败」并允许用户手动重试。
 */
export function beginRefresh(state: RefreshState, error?: string): { state: RefreshState; canRetry: boolean } {
  const attempts = state.attempts + 1;
  if (attempts > MAX_REFRESH_RETRY) {
    return { state: { attempts: state.attempts, retrying: false, failed: true, error }, canRetry: false };
  }
  return { state: { attempts, retrying: true, failed: false, error }, canRetry: true };
}

export function endRefresh(state: RefreshState): RefreshState {
  return { ...state, retrying: false };
}

/** 换曲目时重置重试计数 */
export function resetRefresh(): RefreshState {
  return { ...IDLE_REFRESH };
}

/**
 * 续播的 seek 位置：以出错时刻的位置为准，最多不越过已知时长。
 * 拖到末尾附近出错时不要把位置卡在 duration 上（会立刻触发 ended）。
 */
export function resumePosition(errorAt: number, knownDuration: number, currentDuration: number): number {
  const total = currentDuration > 0 ? currentDuration : knownDuration;
  const pos = Math.max(0, errorAt - 0.25);
  if (total > 0) return Math.min(pos, Math.max(0, total - 1));
  return pos;
}

/** 重连期间给用户看的中文文案 */
export function refreshLabel(state: RefreshState): string | null {
  if (state.failed) return '音源重连失败，请手动重试';
  if (!state.retrying) return null;
  return state.attempts > 1 ? `正在重连音源（第 ${state.attempts}/3 次）` : '正在重连音源';
}

// —— 播放进度持久化节流 ——

/** 进度写库的最小间隔：每帧都写 IndexedDB 会把主线程拖死 */
export const PROGRESS_SAVE_INTERVAL_MS = 5000;

export function shouldSaveProgress(lastSavedAt: number, now: number, deltaSinceLast: number): boolean {
  if (deltaSinceLast > 30) return true;
  return now - lastSavedAt >= PROGRESS_SAVE_INTERVAL_MS;
}

/** 音频时长（ms/秒）归一化：部分源给毫秒，超过 1000 的一律按毫秒处理 */
export function normalizeDuration(value: number | undefined | null): number {
  if (!value || !Number.isFinite(value) || value <= 0) return 0;
  const v = Number(value);
  return v > 1000 ? Math.round(v / 1000) : Math.round(v);
}

export const PLAY_MODE_ORDER: readonly PlayMode[] = ['list', 'single', 'shuffle'] as const;

export function nextPlayMode(mode: PlayMode): PlayMode {
  const i = PLAY_MODE_ORDER.indexOf(mode);
  return PLAY_MODE_ORDER[(i + 1) % PLAY_MODE_ORDER.length];
}

export function playModeLabel(mode: PlayMode): string {
  if (mode === 'single') return '单曲循环';
  if (mode === 'shuffle') return '随机播放';
  return '列表循环';
}
