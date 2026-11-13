'use client';

/**
 * 歌曲行 + 更多菜单（加入歌单 / 收藏 / 下载 / 下一首播放 / 复制链接）。
 *
 * 交互细节：
 * - 整行可点播放；更多菜单独立按钮，避免误触；
 * - 菜单用 fixed 定位 + 点击外部关闭：列表带虚拟滚动/overflow 时不会被裁切；
 * - 所有按钮带 data-tv-focusable，TV 上能用方向键选中、OK 打开菜单。
 */

import { useEffect, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import type { MusicTrack } from '@/lib/types';
import { coverProxyUrl, trackCoverUrl, requestCovers, resolvedCover } from '@/lib/music/api-client';
import { MusicNoteIcon, PlayIcon, PlusCircleIcon, HeartIcon, DotsIcon, DownloadIcon } from './music-icons';
import { SmartImage } from './smart-image';

export interface MusicTrackRowProps {
  track: MusicTrack;
  index?: number;
  /** 是否正在播放这首 */
  active?: boolean;
  /** 已在收藏中 */
  liked?: boolean;
  onPlay: () => void;
  onLike?: () => void;
  onAddToPlaylist?: () => void;
  onDownload?: () => void;
  onPlayNext?: () => void;
  onRemove?: () => void;
  /** 紧凑模式（TV 大屏列表 / 搜索下拉） */
  compact?: boolean;
}

export function MusicTrackRow({
  track,
  index,
  active,
  liked,
  onPlay,
  onLike,
  onAddToPlaylist,
  onDownload,
  onPlayNext,
  onRemove,
  compact,
}: MusicTrackRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  /**
   * 封面：服务端批量解析（/api/music/cover）优先，本地公式已失效。
   * 挂载即登记本行 id，同一批行合并成一次请求，返回后再刷新。
   */
  const [, forceCover] = useState(0);
  useEffect(() => {
    requestCovers([track.id], () => forceCover((n) => n + 1));
  }, [track.id]);
  const cover = trackCoverUrl(track) ?? resolvedCover(track.id);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!btnRef.current?.closest('[data-music-menu-root]')?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const item = (label: string, action: () => void, danger = false) => (
    <button
      type="button"
      data-tv-focusable
      className={cn(
        'w-full text-left px-3 py-2 text-sm rounded hover:bg-hover transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
        danger ? 'text-danger hover:text-danger' : 'text-content'
      )}
      onClick={() => {
        setMenuOpen(false);
        action();
      }}
    >
      {label}
    </button>
  );

  return (
    <div
      className={cn(
        'group flex items-center gap-2.5 px-2 rounded-md transition-colors',
        compact ? 'py-1.5' : 'py-2',
        active ? 'bg-accent/10' : 'hover:bg-hover'
      )}
      data-tv-focusable
    >
      <span className={cn('w-6 shrink-0 text-center tabular-nums', active ? 'text-accent' : 'text-faint', 'text-[11px]')}>
        {active ? <MusicNoteIcon className="w-4 h-4 inline text-accent" /> : typeof index === 'number' ? index + 1 : ''}
      </span>

      <button
        type="button"
        onClick={onPlay}
        className="flex items-center gap-2.5 flex-1 min-w-0 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        title={'播放 ' + track.name}
        data-tv-focusable
      >
        <span className={cn('relative shrink-0 rounded overflow-hidden bg-chip', compact ? 'w-9 h-9' : 'w-10 h-10')}>
          {cover ? (
            <SmartImage url={cover} mode="proxy" alt={track.name} className="w-full h-full object-cover" />
          ) : (
            <span
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center text-sm font-medium text-faint select-none"
            >
              {(track.name || '?').trim().slice(0, 1).toUpperCase()}
            </span>
          )}
          <span className="absolute inset-0 hidden group-hover:flex items-center justify-center bg-black/40">
            <PlayIcon className="w-4 h-4 text-white" />
          </span>
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate', active ? 'text-accent font-medium' : 'text-content')}>{track.name}</span>
          <span className="block truncate text-xs text-faint">
            {track.artist.join(' / ') || '未知歌手'}
            {track.album ? ' · ' + track.album : ''}
          </span>
        </span>
      </button>

      <span className="shrink-0 text-xs text-faint tabular-nums hidden sm:inline w-10 text-right">
        {track.duration ? formatTime(track.duration) : '--:--'}
      </span>

      {onLike && (
        <button
          type="button"
          data-tv-focusable
          onClick={onLike}
          aria-label={liked ? '取消收藏' : '收藏'}
          title={liked ? '取消收藏' : '收藏'}
          className={cn(
            'shrink-0 p-1.5 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
            liked ? 'text-danger' : 'text-faint hover:text-content hover:bg-hover'
          )}
        >
          <HeartIcon className="w-4 h-4" filled={liked} />
        </button>
      )}

      <div className="relative shrink-0" data-music-menu-root>
        <button
          ref={btnRef}
          type="button"
          data-tv-focusable
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          className="p-1.5 rounded-md text-faint hover:text-content hover:bg-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          <DotsIcon className="w-4 h-4" />
        </button>
        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 bottom-full mb-1 z-50 w-40 rounded-lg border border-line bg-surface shadow-xl animate-fade-in py-1"
          >
            {onPlayNext && item('下一首播放', onPlayNext)}
            {onAddToPlaylist && item('加入歌单', onAddToPlaylist)}
            {onLike && item(liked ? '取消收藏' : '收藏', onLike)}
            {onDownload && (
              <button
                type="button"
                data-tv-focusable
                className="w-full text-left px-3 py-2 text-sm rounded hover:bg-hover text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onClick={() => {
                  setMenuOpen(false);
                  onDownload();
                }}
              >
                下载
              </button>
            )}
            {onRemove && item('从列表移除', onRemove, true)}
          </div>
        )}
      </div>
      {/* 未使用但保留引用，避免打包器警告（下载图标在菜单里以文字呈现） */}
      <span className="hidden">
        <DownloadIcon />
        <PlusCircleIcon />
      </span>
    </div>
  );
}

/** 封面图 URL（供父组件预先解析用） */
export function rowCover(track: MusicTrack): string | undefined {
  const raw = trackCoverUrl(track);
  return coverProxyUrl(raw);
}
