'use client';

/**
 * 「当前 / 最近播放」快照 —— 遥控页（/devices）推送当前媒体时读取的唯一来源。
 *
 * 为什么需要这一层：
 * - 播放器状态（zustand player-store）只在内存里，SPA 内从 /music 跳到 /devices 还在，
 *   但用户直接刷新 /devices 就没了；所以额外写一份 localStorage 镜像兜底整页加载。
 * - 视频侧没有「当前正在看什么」的全局态（/watch 页状态全在 URL 与 IndexedDB 历史里），
 *   所以视频只认「最近观看记录」这一条真实数据，绝不自造。
 *
 * 本文件只放纯函数 + localStorage 读写，不碰网络、不碰 IndexedDB，便于单测。
 */

import type { MusicTrack } from '@/lib/types';
import type { PushMediaPayload } from '@/lib/device-link/protocol';

/** 音乐「最近播放」镜像的 localStorage key */
export const MUSIC_NOW_PLAYING_KEY = 'libretv-now-playing-music';

/**
 * 镜像有效期：12 小时。
 * 过期即视为「没有可推送的歌曲」——昨天听的歌不该在今天点推送时被当成「正在播放」。
 */
export const NOW_PLAYING_TTL_MS = 12 * 60 * 60 * 1000;

export interface NowPlayingSnapshot {
  track: MusicTrack;
  /** 快照时间（epoch ms），用于和视频历史比较谁更新 */
  at: number;
}

/** 曲目是否具备推送条件（服务端 /api/device/send 要求 title 与 url 都非空） */
export function isPushableTrack(track: MusicTrack | null | undefined): boolean {
  return Boolean(track && track.id && track.name);
}

/** 构造快照；曲目不可推送时返回 null（调用方据此不写镜像） */
export function musicSnapshotOf(
  track: MusicTrack | null | undefined,
  at: number = Date.now()
): NowPlayingSnapshot | null {
  if (!track || !isPushableTrack(track)) return null;
  return { track, at };
}

function isTrackLike(v: unknown): v is MusicTrack {
  if (!v || typeof v !== 'object') return false;
  const t = v as Record<string, unknown>;
  return typeof t.id === 'string' && typeof t.name === 'string' && Array.isArray(t.artist);
}

/** 写镜像（隐私模式下 localStorage 会抛，静默失败不影响播放） */
export function saveNowPlayingSnapshot(snapshot: NowPlayingSnapshot | null): void {
  if (typeof window === 'undefined') return;
  if (!snapshot) return;
  try {
    window.localStorage.setItem(MUSIC_NOW_PLAYING_KEY, JSON.stringify(snapshot));
  } catch {
    /* 隐私模式 / 配额满：镜像只是兜底，丢了不影响当前播放 */
  }
}

/** 读镜像；结构不合法或已过期一律当「没有」 */
export function readNowPlayingSnapshot(now: number = Date.now()): NowPlayingSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(MUSIC_NOW_PLAYING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { track?: unknown; at?: unknown };
    if (!isTrackLike(parsed.track)) return null;
    const at = Number(parsed.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    if (now - at > NOW_PLAYING_TTL_MS) return null;
    return { track: parsed.track, at };
  } catch {
    return null;
  }
}

/**
 * 曲目 → 推送载荷。
 * url 用音源内 id（服务端要求 url 非空），接收端 /music 按 title(+artist) 搜索后自动播放。
 */
export function buildMusicPushMedia(track: MusicTrack): PushMediaPayload | null {
  if (!isPushableTrack(track)) return null;
  return {
    kind: 'music',
    title: track.name,
    url: track.id,
    source: track.source,
    artist: (track.artist || []).join('/'),
  };
}

/** 视频直链判定：只有真媒体地址才能直接塞进 /watch?url=（绝不能拿网页地址冒充） */
export function isDirectMediaUrl(url: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const path = u.pathname.toLowerCase();
    return /\.(m3u8|mp4|flv|mkv|webm|ts)$/.test(path) || /\/m3u8\//.test(path);
  } catch {
    return false;
  }
}

export interface VideoPushInput {
  title: string;
  url: string;
  pic?: string;
  sourceKey?: string;
  episodeIndex?: number;
  totalEpisodes?: number;
}

/** 影片 → 推送载荷；标题带集号（多集时），无有效直链返回 null */
export function buildVideoPushMedia(input: VideoPushInput): PushMediaPayload | null {
  const title = (input.title || '').trim();
  const url = (input.url || '').trim();
  if (!title || !url || !isDirectMediaUrl(url)) return null;
  const total = Number(input.totalEpisodes) || 0;
  const idx = Number(input.episodeIndex) || 0;
  const withEpisode = total > 1 ? title + '（第 ' + (Math.min(Math.max(idx, 0), total - 1) + 1) + ' 集）' : title;
  return {
    kind: 'video',
    title: withEpisode,
    url,
    pic: input.pic,
    source: input.sourceKey || undefined,
  };
}
