'use client';

/**
 * 全屏播放页：大封面 + 歌词常显（TV 大字号档）+ 完整控制。
 *
 * 手机/桌面/TV 三套布局：
 * - 手机竖屏：封面在上、歌词在下、控制条贴底；
 * - 桌面：左右两栏（封面+信息 / 歌词），两侧有上一首/下一首；
 * - TV（min-width 1200px）：歌词字号走 tv 档且常显，控件带 data-tv-focusable。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import { musicApi, trackCoverUrl, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { playModeLabel, refreshLabel } from '@/lib/music/player-core';
import { useMusicPlayerActions } from '@/components/music-player-actions';
import type { MusicLyric } from '@/lib/types';
import { SmartImage } from './smart-image';
import { MusicLyricView } from './music-lyric';
import { useToast } from './toast';
import {
  ListLoopIcon,
  MusicNoteIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  ShuffleIcon,
  SingleLoopIcon,
  VolumeIcon,
  ChevronDownIcon,
  RefreshIcon,
} from './music-icons';

export function MusicFullscreen() {
  const open = useMusicPlayer((s) => s.fullscreen);
  const track = useMusicPlayer((s) => s.track);
  const playing = useMusicPlayer((s) => s.playing);
  const buffering = useMusicPlayer((s) => s.buffering);
  const currentTime = useMusicPlayer((s) => s.currentTime);
  const duration = useMusicPlayer((s) => s.duration);
  const volume = useMusicPlayer((s) => s.volume);
  const muted = useMusicPlayer((s) => s.muted);
  const rate = useMusicPlayer((s) => s.rate);
  const mode = useMusicPlayer((s) => s.mode);
  const refresh = useMusicPlayer((s) => s.refresh);
  const error = useMusicPlayer((s) => s.error);
  const setFullscreen = useMusicPlayer((s) => s.setFullscreen);
  const setVolume = useMusicPlayer((s) => s.setVolume);
  const setMuted = useMusicPlayer((s) => s.setMuted);
  const setRate = useMusicPlayer((s) => s.setRate);
  const cycleMode = useMusicPlayer((s) => s.cycleMode);
  const actions = useMusicPlayerActions();
  const { toast } = useToast();

  const [lyric, setLyric] = useState<MusicLyric>({});
  const [lyricError, setLyricError] = useState<string | null>(null);
  const [lyricLoading, setLyricLoading] = useState(false);
  const [liked, setLiked] = useState(false);
  const [playlists, setPlaylists] = useState<{ id: string; name: string }[]>([]);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const cover = trackCoverUrl(track ?? undefined);

  // 歌词：切歌时重新拉
  useEffect(() => {
    if (!open || !track) return;
    let cancelled = false;
    setLyricLoading(true);
    setLyricError(null);
    musicApi.lyric(track)
      .then((d) => {
        if (cancelled) return;
        setLyric(d.lyric || {});
        setLyricError(d.error || null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLyricError(err instanceof MusicApiError ? err.message : '歌词加载失败');
      })
      .finally(() => {
        if (!cancelled) setLyricLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, track]);

  // 收藏状态
  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    import('@/lib/db')
      .then((m) => m.isMusicFavorite(track.sourceKey, track.id))
      .then((v) => {
        if (!cancelled) setLiked(v);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [track]);

  // 全屏：锁 body 滚动 + Esc/遥控返回关闭
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setFullscreen]);

  const progressPct = useMemo(() => {
    const total = duration || track?.duration || 0;
    if (!total) return 0;
    return Math.min(100, (currentTime / total) * 100);
  }, [currentTime, duration, track?.duration]);

  if (!open) return null;

  const onSeek = (sec: number) => actions.seek(sec);

  return (
    <div className="fixed inset-0 z-50 bg-page/98 backdrop-blur-xl overflow-y-auto" role="dialog" aria-modal="true" aria-label="全屏播放页">
      <div className="min-h-full flex flex-col max-w-7xl mx-auto px-4 sm:px-6 py-3">
        {/* 顶栏 */}
        <div className="flex items-center justify-between shrink-0">
          <button
            type="button"
            data-tv-focusable
            onClick={() => setFullscreen(false)}
            className="inline-flex items-center gap-1 text-sm text-muted hover:text-content rounded-md px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            aria-label="收起播放页"
          >
            <ChevronDownIcon className="w-5 h-5" />
            收起
          </button>
          <p className="text-xs text-faint truncate max-w-[50%]">
            {track ? track.name + ' - ' + track.artist.join(' / ') : ''}
          </p>
          <span className="w-16" />
        </div>

        <div className="flex-1 grid lg:grid-cols-[minmax(280px,34%)_1fr] gap-6 lg:gap-10 py-4 items-stretch">
          {/* 左：封面 + 信息 */}
          <div className="flex flex-col items-center justify-center gap-4">
            <div
              className={cn(
                'relative rounded-2xl overflow-hidden shadow-2xl bg-chip',
                'w-[62vw] max-w-[320px] aspect-square lg:w-full lg:max-w-none'
              )}
            >
              {cover ? (
                <SmartImage url={cover} mode="proxy" alt={track?.name || '封面'} className="w-full h-full object-cover" loading="eager" />
              ) : (
                <MusicNoteIcon className="w-16 h-16 absolute inset-0 m-auto text-faint" />
              )}
              {buffering && (
                <span className="absolute inset-0 bg-black/40 flex items-center justify-center">
                  <span className="w-8 h-8 border-4 border-white/30 border-t-white rounded-full animate-spin" />
                </span>
              )}
            </div>
            <div className="text-center px-2">
              <h1 className="text-xl sm:text-2xl font-semibold text-content break-words">{track?.name || '未在播放'}</h1>
              <p className="text-sm text-muted mt-1">{track?.artist.join(' / ') || '—'}</p>
              {track?.album && <p className="text-xs text-faint mt-0.5">{track.album}</p>}
              {(refreshLabel(refresh) || error) && (
                <p className={cn('text-xs mt-2', refresh.failed || error ? 'text-danger' : 'text-warning')}>
                  {refreshLabel(refresh) || error}
                </p>
              )}
              <div className="flex items-center justify-center gap-2 mt-3">
                <button
                  type="button"
                  data-tv-focusable
                  className={cn('btn-ghost btn-sm', liked && '!text-danger')}
                  onClick={async () => {
                    if (!track) return;
                    const now = await actions.toggleFavorite(track);
                    setLiked(now);
                    toast(now ? '已收藏' : '已取消收藏', 'success');
                  }}
                >
                  {liked ? '已收藏' : '收藏'}
                </button>
                <button
                  type="button"
                  data-tv-focusable
                  className="btn-ghost btn-sm"
                  onClick={async () => {
                    const list = await actions.listPlaylists();
                    setPlaylists(list.map((p) => ({ id: p.id, name: p.name })));
                    setPlaylistOpen((v) => !v);
                  }}
                >
                  加入歌单
                </button>
                <button
                  type="button"
                  data-tv-focusable
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    if (!track) return;
                    void actions.download(track);
                  }}
                >
                  下载
                </button>
              </div>
              {playlistOpen && (
                <div className="mt-2 inline-block text-left rounded-lg border border-line bg-surface shadow-xl py-1 min-w-[160px]">
                  {playlists.length === 0 && (
                    <button
                      type="button"
                      data-tv-focusable
                      className="block w-full px-3 py-2 text-sm text-content hover:bg-hover"
                      onClick={async () => {
                        if (!track) return;
                        const name = `我的歌单 ${new Date().toLocaleDateString('zh-CN')}`;
                        await actions.createPlaylistWithTrack(name, track);
                        setPlaylistOpen(false);
                        toast('已新建歌单并加入', 'success');
                      }}
                    >
                      新建歌单并加入
                    </button>
                  )}
                  {playlists.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      data-tv-focusable
                      className="block w-full text-left px-3 py-2 text-sm text-content hover:bg-hover"
                      onClick={async () => {
                        if (!track) return;
                        const ok = await actions.addToPlaylist(p.id, track);
                        setPlaylistOpen(false);
                        toast(ok ? '已加入「' + p.name + '」' : '这首歌已在歌单里', ok ? 'success' : 'info');
                      }}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 右：歌词常显（TV 大字号） */}
          <div ref={panelRef} className="min-h-[220px] lg:min-h-0 lg:h-[calc(100vh-260px)] rounded-xl border border-line bg-card/60 p-2">
            <MusicLyricView
              lrc={lyric.lrc}
              tlyric={lyric.tlyric}
              position={currentTime}
              loading={lyricLoading}
              error={lyricError}
              size="tv"
              onSeek={onSeek}
            />
          </div>
        </div>

        {/* 底：进度 + 控制 */}
        <div className="shrink-0 pb-3">
          <div className="flex items-center gap-3">
            <span className="text-xs text-faint tabular-nums w-12 text-right">{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={Math.max(1, duration || track?.duration || 1)}
              step={0.5}
              value={currentTime}
              aria-label="播放进度"
              data-tv-focusable
              onChange={(e) => onSeek(Number(e.target.value))}
              className="flex-1 h-1.5 accent-[rgb(var(--c-accent))] cursor-pointer"
              style={{ backgroundSize: progressPct + '% 100%' }}
            />
            <span className="text-xs text-faint tabular-nums w-12">{formatTime(duration || track?.duration || 0)}</span>
          </div>

          <div className="flex items-center justify-center gap-3 sm:gap-5 mt-3">
            <button
              type="button"
              data-tv-focusable
              onClick={cycleMode}
              title={playModeLabel(mode)}
              aria-label={playModeLabel(mode)}
              className="p-2.5 rounded-md text-muted hover:text-content hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              {mode === 'single' ? <SingleLoopIcon className="w-6 h-6" /> : mode === 'shuffle' ? <ShuffleIcon className="w-6 h-6" /> : <ListLoopIcon className="w-6 h-6" />}
            </button>
            <button
              type="button"
              data-tv-focusable
              onClick={actions.prev}
              aria-label="上一首"
              className="p-2.5 rounded-md text-content hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <PrevIcon className="w-8 h-8" />
            </button>
            <button
              type="button"
              data-tv-focusable
              onClick={actions.toggle}
              aria-label={playing ? '暂停' : '播放'}
              className="w-16 h-16 rounded-full bg-accent text-on-accent inline-flex items-center justify-center hover:bg-accent-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              {playing ? <PauseIcon className="w-8 h-8" /> : <PlayIcon className="w-8 h-8" />}
            </button>
            <button
              type="button"
              data-tv-focusable
              onClick={actions.next}
              aria-label="下一首"
              className="p-2.5 rounded-md text-content hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <NextIcon className="w-8 h-8" />
            </button>
            {refresh.failed ? (
              <button
                type="button"
                data-tv-focusable
                onClick={actions.retry}
                className="btn-ghost btn-sm"
                aria-label="重连音源"
              >
                <RefreshIcon className="w-4 h-4" /> 重连
              </button>
            ) : (
              <span className="w-10" />
            )}
          </div>

          <div className="flex items-center justify-center gap-3 mt-2">
            <button
              type="button"
              data-tv-focusable
              aria-label={muted ? '取消静音' : '静音'}
              onClick={() => setMuted(!muted)}
              className="p-1.5 rounded text-muted hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              {muted || volume === 0 ? <MuteIcon className="w-5 h-5" /> : <VolumeIcon className="w-5 h-5" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              aria-label="音量"
              data-tv-focusable
              onChange={(e) => {
                setVolume(Number(e.target.value));
                if (Number(e.target.value) > 0 && muted) setMuted(false);
              }}
              className="w-28 h-1.5 accent-[rgb(var(--c-accent))] cursor-pointer"
            />
            <select
              value={rate}
              onChange={(e) => setRate(Number(e.target.value))}
              aria-label="播放速度"
              data-tv-focusable
              className="bg-chip border border-line rounded-md text-xs px-1.5 py-1 text-muted"
            >
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                <option key={r} value={r}>
                  {r}x
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </div>
  );
}
