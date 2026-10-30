'use client';

/**
 * 遥控页（/devices）的「当前页面媒体」探测 —— 推送按钮的数据来源。
 *
 * 设计原则：**只读既有真实状态，绝不臆造**。三条来源：
 * 1. 音乐：player-store 的内存态（SPA 内从 /music 跳到 /devices 后仍在）+
 *    localStorage 镜像（整页刷新 / 直接打开 /devices 时兜底，由播放条写入，12h 过期）；
 * 2. 视频：IndexedDB 观看历史里最近一条（/watch 页自己写的真数据），
 *    再用 /api/detail 解析出该集的真实播放地址——解析不到就如实告诉用户，不猜 URL；
 * 3. 两者取「时间更新的那个」作为主推荐，另一个仍可作为次要按钮（见面板 UI）。
 *
 * 为什么视频不读全局「当前播放」：/watch 页状态全在 URL 与 IndexedDB 里，没有全局态，
 * 而 player-* 组件不在本任务改动范围。观看历史是唯一现成的真实来源。
 */

import { useMusicPlayer } from '@/lib/music/player-store';
import {
  buildMusicPushMedia,
  buildVideoPushMedia,
  isDirectMediaUrl,
  readNowPlayingSnapshot,
  type NowPlayingSnapshot,
} from '@/lib/music/now-playing';
import type { PushMediaPayload } from '@/lib/device-link/protocol';

/** 观看历史的「新鲜度」上限：超过就不再算「最近在看」 */
export const VIDEO_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
/** 解析剧集地址的死线（详情接口在慢网上可能要几秒） */
export const DETAIL_RESOLVE_TIMEOUT_MS = 20000;

export interface PushCandidate {
  kind: 'music' | 'video';
  /** 展示标题（歌曲名 / 影片名） */
  title: string;
  /** 展示副标题（歌手 / 集数与来源） */
  subtitle: string;
  /** 真正要发出去的载荷 */
  media: PushMediaPayload;
  /** 数据时间（epoch ms），用于决定「主推荐」 */
  at: number;
}

/** 探测结果：要么有候选，要么带明确原因（禁用按钮时展示给人看） */
export interface PushDetection {
  music: PushCandidate | null;
  video: PushCandidate | null;
  /** 没有候选时的中文原因（有候选时为 undefined） */
  musicReason?: string;
  videoReason?: string;
}

/** 读音乐候选：内存态优先，其次 localStorage 镜像 */
export function detectMusicCandidate(
  snapshot: NowPlayingSnapshot | null = readNowPlayingSnapshot(),
  memoryTrack = useMusicPlayer.getState().track
): PushCandidate | null {
  const track = memoryTrack ?? snapshot?.track ?? null;
  if (!track) return null;
  const media = buildMusicPushMedia(track);
  if (!media) return null;
  const at = memoryTrack ? Date.now() : (snapshot?.at ?? Date.now());
  return {
    kind: 'music',
    title: track.name,
    subtitle: (track.artist || []).join(' / ') || track.album || '未知歌手',
    media,
    at,
  };
}

/** 观看历史条目里推送所需的字段（只取需要的，避免把整张 Dexie 表类型拉进来） */
export interface WatchHistoryLike {
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  title: string;
  pic?: string;
  episodeIndex: number;
  totalEpisodes: number;
  timestamp: number;
}

/**
 * 历史条目 → 视频候选。
 * - vodId 本身是直链（无 id 参数进入播放页时 watch 页就是这么写的）→ 直接用它；
 * - 否则由调用方给出解析到的当前集地址（resolveVideoUrl）。
 */
export function videoCandidateFromHistory(
  entry: WatchHistoryLike,
  episodeUrl: string | null,
  now = Date.now()
): PushCandidate | null {
  if (!entry || now - entry.timestamp > VIDEO_HISTORY_TTL_MS) return null;
  const url = isDirectMediaUrl(entry.vodId) ? entry.vodId : episodeUrl;
  if (!url) return null;
  const media = buildVideoPushMedia({
    title: entry.title,
    url,
    pic: entry.pic,
    sourceKey: entry.sourceKey,
    episodeIndex: entry.episodeIndex,
    totalEpisodes: entry.totalEpisodes,
  });
  if (!media) return null;
  const total = Number(entry.totalEpisodes) || 0;
  const idx = Math.min(Math.max(Number(entry.episodeIndex) || 0, 0), Math.max(total - 1, 0));
  const subtitle = total > 1 ? '第 ' + (idx + 1) + ' 集 · 共 ' + total + ' 集' : '单集影片';
  return { kind: 'video', title: entry.title, subtitle, media, at: entry.timestamp };
}

/** 探测结论的人话原因：给禁用态按钮用 */
export function describeDetection(det: PushDetection): { music: string; video: string } {
  return {
    music:
      det.musicReason ||
      (det.music ? det.music.subtitle : '还没有播放过歌曲（先去听歌页播一首，或本机 12 小时内没有播放记录）'),
    video:
      det.videoReason || (det.video ? det.video.subtitle : '最近 24 小时没有观看记录（先去播放页看一集）'),
  };
}
