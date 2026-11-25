'use client';

/**
 * 听歌模块的全局播放器状态（zustand）。
 *
 * 关键点：
 * - 播放器实例（<audio>）由常驻组件 MusicPlayerBar 持有，这里只放「意图」与「状态」；
 * - 直链失效续播的计数放在 store 里，UI（播放条 / 全屏页）都能读到「正在重连音源」；
 * - 历史与进度写 Dexie 的动作也放这里，保证只有一处写库。
 */

import { create } from 'zustand';
import type { MusicTrack } from '@/lib/types';
import { upsertMusicHistory } from '@/lib/db';
import { DEFAULT_VOLUME, clampVolume, parseVolumePreference } from './volume';
import type { AggregateMeta } from './aggregate';
import {
  buildQueue,
  makeQueueItem,
  nextIndex,
  nextPlayMode,
  prevIndex,
  resolvePrevAction,
  resetRefresh,
  type PlayMode,
  type QueueItem,
  type RefreshState,
  IDLE_REFRESH,
} from './player-core';

export interface MusicPlayerState {
  queue: QueueItem[];
  index: number;
  /** 当前曲目 */
  track: MusicTrack | null;
  /** 播放直链（由 player 组件请求 /api/music/url 后写入） */
  src: string | null;
  /** 直链过期时间（epoch ms） */
  expiresAt: number | null;
  /** 直链实际来自哪个音源（可能因版权换源） */
  resolvedSource: string | null;
  playing: boolean;
  /** 用户意图播放（与 playing 区分：加载中时 playing=false 但 buffering=true） */
  wanting: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  /** 倍速 */
  rate: number;
  mode: PlayMode;
  refresh: RefreshState;
  /** 全屏播放页是否展开 */
  fullscreen: boolean;
  /** 舞台模式：standard=标准（封面+队列+歌词预览） / lyric=歌词 / immersive=全屏沉浸 */
  stageMode: StageMode;
  /** 歌词面板开关（歌词模式 / 标准模式的歌词预览都受它控制） */
  lyricOn: boolean;
  /** 歌词字号档位 */
  lyricSize: LyricSize;
  /** 歌词偏移校准（毫秒，正值=歌词提前） */
  lyricOffset: number;
  /** 是否显示译文层（双语） */
  lyricBilingual: boolean;
  /** 当前曲目的音源输出设备（setSinkId；浏览器不支持时为 null） */
  sinkId: string | null;
  /** 当前曲目的封面（延迟解析） */
  cover: string | null;
  error: string | null;
  /** 聚合搜索的换源元数据（trackKey -> 可用源列表），仅内存，不进 Dexie */
  aggregateMeta: AggregateMeta;
  /** 无缝换源的落点秒数：新直链 canplay 时 seek 回去继续播（null=无待恢复） */
  pendingSeek: number | null;

  playTrack: (track: MusicTrack, list?: MusicTrack[]) => void;
  setQueue: (tracks: MusicTrack[], startIndex: number) => void;
  setSrc: (payload: { src: string; expiresAt?: number; resolvedSource?: string; cover?: string }) => void;
  setPlaying: (playing: boolean) => void;
  setBuffering: (v: boolean) => void;
  setTime: (current: number, duration: number) => void;
  setVolume: (v: number) => void;
  setMuted: (v: boolean) => void;
  setRate: (v: number) => void;
  setMode: (mode: PlayMode) => void;
  cycleMode: () => void;
  setRefresh: (state: RefreshState) => void;
  setFullscreen: (open: boolean) => void;
  setStageMode: (mode: StageMode) => void;
  setLyricOn: (on: boolean) => void;
  setLyricSize: (size: LyricSize) => void;
  setLyricOffset: (ms: number) => void;
  setLyricBilingual: (on: boolean) => void;
  setSinkId: (id: string | null) => void;
  setCover: (url: string | null) => void;
  setError: (msg: string | null) => void;
  setAggregateMeta: (meta: AggregateMeta) => void;
  setPendingSeek: (sec: number | null) => void;
  toggle: () => void;
  next: (auto?: boolean) => void;
  prev: () => { kind: 'restart' } | { kind: 'index'; index: number };
  jumpTo: (index: number) => void;
  removeFromQueue: (key: string) => void;
  /** 播放进度写库（节流由调用方控制） */
  saveHistory: (position: number) => void;
}

/** 音量等偏好持久化（localStorage 足以，不进 zustand persist 以免和服务端渲染打架） */
const VOLUME_KEY = 'libretv-music-volume';
const MODE_KEY = 'libretv-music-mode';
const LYRIC_KEY = 'libretv-music-lyric';

/**
 * 舞台模式：三模式互斥。
 * - standard  标准：中央大封面 + 右侧队列/歌词预览 + 底部固定控制栏
 * - lyric     歌词：以歌词为主视觉
 * - immersive 全屏沉浸：环境色背景 + 影院级歌词排版
 */
export type StageMode = 'standard' | 'lyric' | 'immersive';

/** 歌词字号档位（与 music-lyric 的 LyricSize 对齐） */
export type LyricSize = 'normal' | 'large' | 'tv';

interface LyricPrefs {
  on: boolean;
  size: LyricSize;
  offset: number;
  bilingual: boolean;
}

function readLyricPrefs(): LyricPrefs {
  const fallback: LyricPrefs = { on: true, size: 'large', offset: 0, bilingual: true };
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(LYRIC_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<LyricPrefs>;
    return {
      on: typeof p.on === 'boolean' ? p.on : fallback.on,
      size: p.size === 'normal' || p.size === 'large' || p.size === 'tv' ? p.size : fallback.size,
      offset: Number.isFinite(p.offset) ? Math.max(-5000, Math.min(5000, Number(p.offset))) : 0,
      bilingual: typeof p.bilingual === 'boolean' ? p.bilingual : fallback.bilingual,
    };
  } catch {
    return fallback;
  }
}

function writeLyricPrefs(p: LyricPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LYRIC_KEY, JSON.stringify(p));
  } catch {
    /* 隐私模式下写不进去不影响播放 */
  }
}

/**
 * 读取音量偏好。
 *
 * 坑（2026-11-16 用户实测「电视端点了歌但不播」的真根因之一）：
 * 原先是 `const raw = Number(window.localStorage.getItem(VOLUME_KEY))`。
 * 全新安装、从没拖过音量条时 getItem 返回 null，而 Number(null) === 0，
 * 于是默认音量被解析成 0——歌在播、进度在走、封面在转，就是没声音。
 * 手机壳有原生播放器（音量走系统）不暴露，电视 / 网页版必现。
 * 解析规则与测试见 ./volume.ts。
 */
function readVolume(): number {
  if (typeof window === 'undefined') return DEFAULT_VOLUME;
  try {
    return parseVolumePreference(window.localStorage.getItem(VOLUME_KEY));
  } catch {
    // 隐私模式 / 存储被禁用
    return DEFAULT_VOLUME;
  }
}

function readMode(): PlayMode {
  if (typeof window === 'undefined') return 'list';
  const raw = window.localStorage.getItem(MODE_KEY);
  return raw === 'single' || raw === 'shuffle' ? raw : 'list';
}

export const useMusicPlayer = create<MusicPlayerState>((set, get) => ({
  queue: [],
  index: -1,
  track: null,
  src: null,
  expiresAt: null,
  resolvedSource: null,
  playing: false,
  wanting: false,
  buffering: false,
  currentTime: 0,
  duration: 0,
  volume: readVolume(),
  muted: false,
  rate: 1,
  mode: readMode(),
  refresh: { ...IDLE_REFRESH },
  fullscreen: false,
  stageMode: 'standard',
  // 需求（2026-10-31）：音乐主页不要常显歌词——它会把搜索/榜单/歌单内容挤走，
  // 且无曲目时留下歌名占位。歌词仍可在「全屏沉浸模式」里开启（用户主动点）。
  // 此前 readLyricPrefs().on 默认开，导致主页一直挂歌词预览。
  lyricOn: false,
  lyricSize: readLyricPrefs().size,
  lyricOffset: readLyricPrefs().offset,
  lyricBilingual: readLyricPrefs().bilingual,
  sinkId: null,
  cover: null,
  error: null,
  aggregateMeta: {},
  pendingSeek: null,

  playTrack: (track, list) => {
    const target = list && list.length > 0 ? list : (get().queue.length > 0 ? get().queue.map((q) => q.track) : [track]);
    const startIndex = Math.max(0, target.findIndex((t) => t.id === track.id && t.source === track.source));
    const { queue, index } = buildQueue(target, startIndex);
    set({
      queue,
      index,
      track,
      src: null,
      expiresAt: null,
      resolvedSource: null,
      playing: false,
      wanting: true,
      buffering: true,
      currentTime: 0,
      duration: track.duration || 0,
      refresh: { ...IDLE_REFRESH },
      error: null,
      cover: null,
    });
  },

  setQueue: (tracks, startIndex) => {
    const { queue, index } = buildQueue(tracks, startIndex);
    const track = queue[index]?.track ?? null;
    set({
      queue,
      index,
      track,
      src: null,
      expiresAt: null,
      resolvedSource: null,
      playing: false,
      wanting: true,
      buffering: true,
      currentTime: 0,
      duration: track?.duration || 0,
      refresh: { ...IDLE_REFRESH },
      error: null,
      cover: null,
    });
  },

  setSrc: ({ src, expiresAt, resolvedSource, cover }) =>
    set((s) => ({
      src,
      expiresAt: expiresAt ?? null,
      resolvedSource: resolvedSource ?? s.track?.source ?? null,
      cover: cover ?? s.cover,
      error: null,
    })),

  setPlaying: (playing) => set({ playing }),
  setBuffering: (buffering) => set({ buffering }),
  setTime: (current, duration) =>
    set((s) => ({
      currentTime: current,
      // 时长以音频元数据为准（搜索结果的 duration 常为 0）
      duration: duration > 0 ? duration : s.duration,
    })),
  /**
   * 调音量。
   *
   * 1) 夹到 0..1（NaN 回落默认值，避免 <input type=range> 传进空串时音量变成 NaN，
   *    HTMLMediaElement.volume = NaN 会直接抛 IndexSizeError 并被静默吞掉——表现为"拖了没反应"）；
   * 2) 拖到 0 视为静音，拖回非 0 时**自动解除静音**（否则用户把音量推上去还是没声音，
   *    电视上尤其容易卡死在这个状态：muted=true 时 audio.volume 被强制写 0）。
   */
  setVolume: (v) => {
    const volume = clampVolume(v);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(VOLUME_KEY, String(volume));
      } catch {
        /* 隐私模式忽略 */
      }
    }
    set({ volume, muted: volume === 0 });
  },
  setMuted: (muted) => set({ muted }),
  setRate: (rate) => set({ rate }),
  setMode: (mode) => {
    if (typeof window !== 'undefined') window.localStorage.setItem(MODE_KEY, mode);
    set({ mode });
  },
  cycleMode: () => {
    const mode = nextPlayMode(get().mode);
    if (typeof window !== 'undefined') window.localStorage.setItem(MODE_KEY, mode);
    set({ mode });
  },
  setRefresh: (refresh) => set({ refresh }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  setStageMode: (stageMode) => set({ stageMode }),
  setLyricOn: (lyricOn) => {
    set({ lyricOn });
    writeLyricPrefs({ on: lyricOn, size: get().lyricSize, offset: get().lyricOffset, bilingual: get().lyricBilingual });
  },
  setLyricSize: (lyricSize) => {
    set({ lyricSize });
    writeLyricPrefs({ on: get().lyricOn, size: lyricSize, offset: get().lyricOffset, bilingual: get().lyricBilingual });
  },
  setLyricOffset: (lyricOffset) => {
    set({ lyricOffset });
    writeLyricPrefs({ on: get().lyricOn, size: get().lyricSize, offset: lyricOffset, bilingual: get().lyricBilingual });
  },
  setLyricBilingual: (lyricBilingual) => {
    set({ lyricBilingual });
    writeLyricPrefs({ on: get().lyricOn, size: get().lyricSize, offset: get().lyricOffset, bilingual: lyricBilingual });
  },
  setSinkId: (sinkId) => set({ sinkId }),
  setCover: (cover) => set({ cover }),
  setError: (error) => set({ error }),
  setAggregateMeta: (aggregateMeta) => set({ aggregateMeta }),
  setPendingSeek: (pendingSeek) => set({ pendingSeek }),

  toggle: () => {
    const { track, wanting } = get();
    if (!track) return;
    /**
     * 按「用户意图」切换，而不是按「是否已经出声」。
     *
     * 起播/缓冲期间 wanting=true 但 playing=false（或反过来被原生事件短暂改写）。
     * 旧实现用 playing 判断：缓冲中点暂停走 else 分支，把 wanting 又设成 true，
     * 暂停被吞掉——用户看到「点了暂停却还在转圈/还在播」，只能再点一次。
     * 这也是「点击播放会一直卡缓冲，暂停就播放了」的一半成因。
     * 以 wanting 为准后，点一次暂停就真的停（同时清掉 buffering，
     * 避免暂停后还显示缓冲中）。
     */
    if (wanting) set({ wanting: false, playing: false, buffering: false });
    else set({ wanting: true });
  },

  next: (auto = false) => {
    const { queue, index, mode } = get();
    if (queue.length === 0) return;
    // 单曲循环且是自然播完：重播当前（手动点下一首仍切歌）
    if (mode === 'single' && auto) {
      set({ src: null, currentTime: 0, wanting: true });
      const track = queue[index]?.track ?? null;
      set({ track });
      return;
    }
    const ni = nextIndex(index, queue.length, mode);
    if (ni < 0) return;
    const track = queue[ni].track;
    set({
      index: ni,
      track,
      src: null,
      expiresAt: null,
      resolvedSource: null,
      currentTime: 0,
      duration: track.duration || 0,
      refresh: { ...resetRefresh() },
      wanting: true,
      playing: false,
      buffering: true,
      error: null,
      cover: null,
    });
  },

  prev: () => {
    const { currentTime, index, queue, mode } = get();
    const action = resolvePrevAction(currentTime, index, queue.length, mode);
    if (action.kind === 'index') {
      const track = queue[action.index].track;
      set({
        index: action.index,
        track,
        src: null,
        currentTime: 0,
        duration: track.duration || 0,
        refresh: { ...resetRefresh() },
        wanting: true,
        playing: false,
        buffering: true,
        error: null,
        cover: null,
      });
    }
    return action;
  },

  jumpTo: (index) => {
    const { queue } = get();
    const item = queue[index];
    if (!item) return;
    set({
      index,
      track: item.track,
      src: null,
      expiresAt: null,
      resolvedSource: null,
      currentTime: 0,
      duration: item.track.duration || 0,
      refresh: { ...resetRefresh() },
      wanting: true,
      playing: false,
      buffering: true,
      error: null,
      cover: null,
    });
  },

  removeFromQueue: (key) => {
    const { queue, index } = get();
    const pos = queue.findIndex((q) => q.key === key);
    if (pos < 0) return;
    const nextQueue = queue.filter((q) => q.key !== key);
    if (nextQueue.length === 0) {
      set({ queue: [], index: -1, track: null, src: null, playing: false, wanting: false, currentTime: 0, duration: 0 });
      return;
    }
    if (pos < index) set({ queue: nextQueue, index: index - 1 });
    else if (pos === index) {
      const ni = Math.min(index, nextQueue.length - 1);
      const track = nextQueue[ni].track;
      set({
        queue: nextQueue,
        index: ni,
        track,
        src: null,
        currentTime: 0,
        duration: track.duration || 0,
        refresh: { ...resetRefresh() },
        cover: null,
      });
    } else set({ queue: nextQueue });
  },

  saveHistory: (position) => {
    const { track } = get();
    if (!track) return;
    // 写库失败不能影响播放（隐私模式/配额满时 IndexedDB 会抛）
    void upsertMusicHistory({
      sourceKey: track.sourceKey,
      trackId: track.id,
      source: track.source,
      name: track.name,
      artist: track.artist,
      album: track.album,
      picId: track.picId,
      duration: Math.round(get().duration) || track.duration || 0,
      position: Math.max(0, Math.round(position)),
    }).catch(() => {});
  },
}));

/** 非 hook 场景下读取当前曲目（MediaSession、壳消息用） */
export function currentTrack(): MusicTrack | null {
  return useMusicPlayer.getState().track;
}

/** 队列项 → 播放队列（供「下一首播放」等一次性插入使用） */
export function toQueueItems(tracks: readonly MusicTrack[]): QueueItem[] {
  return tracks.map(makeQueueItem);
}

export { prevIndex, nextIndex };
