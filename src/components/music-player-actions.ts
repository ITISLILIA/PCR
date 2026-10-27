'use client';

/**
 * 听歌模块共用的「播放器动作桥」。
 *
 * 底部播放条（MusicPlayerBar）持有唯一的 <audio>，但全屏页 / 列表 / 快捷键也需要
 * 播放、暂停、seek、下载等动作。这里把 audio 元素注册成模块级单例，
 * 让任意组件都能拿到同一套动作，避免出现两个 audio 抢声道的情况。
 */

import { useEffect, useState } from 'react';
import type { MusicTrack } from '@/lib/types';
import {
  addMusicFavorite,
  addTrackToMusicPlaylist,
  createMusicPlaylist,
  isMusicFavorite,
  listMusicPlaylists,
  toggleMusicFavorite,
  type MusicPlaylistEntry,
} from '@/lib/db';
import { useMusicPlayer } from '@/lib/music/player-store';

/** 由 MusicPlayerBar 注册的真实播放器句柄 */
export interface PlayerHandle {
  audio: () => HTMLAudioElement | null;
  requestUrl: (track: MusicTrack) => Promise<string | null>;
  seek: (seconds: number) => void;
  retry: () => void;
}

let handle: PlayerHandle | null = null;

export function registerPlayerHandle(h: PlayerHandle | null): void {
  handle = h;
}

export function getPlayerHandle(): PlayerHandle | null {
  return handle;
}

export interface PlayerActions {
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seek: (seconds: number) => void;
  retry: () => void;
  playTrack: (track: MusicTrack, list?: MusicTrack[]) => void;
  toggleFavorite: (track: MusicTrack) => Promise<boolean>;
  isFavorite: (track: MusicTrack) => Promise<boolean>;
  listPlaylists: () => Promise<MusicPlaylistEntry[]>;
  addToPlaylist: (playlistId: string, track: MusicTrack) => Promise<boolean>;
  createPlaylistWithTrack: (name: string, track: MusicTrack) => Promise<MusicPlaylistEntry | null>;
  addPlaylist: (playlist: MusicPlaylistEntry) => void;
  download: (track: MusicTrack) => Promise<void>;
}

function triggerDownload(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const actions: PlayerActions = {
  toggle: () => useMusicPlayer.getState().toggle(),
  next: () => useMusicPlayer.getState().next(),
  prev: () => {
    const action = useMusicPlayer.getState().prev();
    if (action.kind === 'restart') {
      const audio = handle?.audio();
      if (audio) audio.currentTime = 0;
    }
  },
  seek: (seconds) => {
    if (handle) return handle.seek(seconds);
    const audio = document.querySelector<HTMLAudioElement>('audio');
    if (audio) audio.currentTime = seconds;
  },
  retry: () => handle?.retry(),
  playTrack: (track, list) => useMusicPlayer.getState().playTrack(track, list),
  toggleFavorite: (track) => toggleMusicFavorite(track),
  isFavorite: (track) => isMusicFavorite(track.sourceKey, track.id),
  listPlaylists: () => listMusicPlaylists(),
  addToPlaylist: (playlistId, track) => addTrackToMusicPlaylist(playlistId, track),
  createPlaylistWithTrack: async (name, track) => {
    try {
      return await createMusicPlaylist(name, { tracks: [track] });
    } catch {
      return null;
    }
  },
  addPlaylist: (playlist) => {
    const state = useMusicPlayer.getState();
    const first = playlist.tracks[0];
    if (!first) return;
    state.playTrack(first, playlist.tracks);
  },
  download: async (track) => {
    // 直链由服务端探测校验；下载沿用同一接口，再交给浏览器下载器 / 壳
    const data = await import('@/lib/music/api-client').then((m) => m.musicApi.url(track, 320));
    if (!data.url) {
      throw new Error(data.error || '该曲目暂不支持下载');
    }
    const safe = (track.artist[0] || '未知歌手').replace(/[\\/:*?"<>|]/g, '_');
    triggerDownload(data.url, safe + ' - ' + track.name.replace(/[\\/:*?"<>|]/g, '_') + '.mp3');
  },
};

/** Hook：稳定引用 + 收藏状态联动 */
export function useMusicPlayerActions(): PlayerActions {
  return actions;
}

/** 收藏状态 hook（列表行用） */
export function useFavoriteMap(tracks: MusicTrack[]): { map: Record<string, boolean>; toggle: (t: MusicTrack) => void } {
  const [map, setMap] = useState<Record<string, boolean>>({});
  const keyOf = (t: MusicTrack) => t.sourceKey + '::' + t.id;

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const next: Record<string, boolean> = {};
      for (const t of tracks.slice(0, 100)) {
        try {
          next[keyOf(t)] = await isMusicFavorite(t.sourceKey, t.id);
        } catch {
          next[keyOf(t)] = false;
        }
      }
      if (!cancelled) setMap(next);
    };
    void load();
    return () => {
      cancelled = true;
    };
    // tracks 内容变化才重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracks.map((t) => keyOf(t)).join(',')]);

  const toggle = (t: MusicTrack) => {
    const key = keyOf(t);
    const next = !map[key];
    setMap((m) => ({ ...m, [key]: next }));
    void (next ? addMusicFavorite(t) : import('@/lib/db').then((m) => m.removeMusicFavorite(t.sourceKey, t.id))).catch(() => {
      setMap((m) => ({ ...m, [key]: !next }));
    });
  };

  return { map, toggle };
}

/** 是否是 TV 大屏（供布局档位使用） */
export function useIsTvViewport(): boolean {
  const [tv, setTv] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1200px)');
    const sync = () => setTv(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);
  return tv;
}
