'use client';

import { useState } from 'react';
import type { MusicAlbum, MusicArtist, MusicTrack } from '@/lib/types';
import { coverProxyUrl } from '@/lib/music/api-client';
import { cn, formatTime } from '@/lib/utils';
import { PlayIcon } from '@/components/music-icons';

/**
 * 歌手页（对齐网易云的歌手主页）。
 *
 * 以前点歌手是「把 50 首热歌塞进搜索结果并立刻开播」，用户既看不到 TA 是谁，
 * 也看不到 TA 发过哪些专辑。现在改成独立页面：
 *   头像 + 名字 + 别名 + 统计 + 简介，下面两个 tab —— 热门歌曲 / 专辑。
 */
export function MusicArtistPage({
  artist,
  tracks,
  albums,
  currentTrackId,
  playing,
  isTv,
  onBack,
  onPlayTrack,
  onPlayAll,
  onOpenAlbum,
}: {
  artist: MusicArtist;
  tracks: MusicTrack[];
  albums: MusicAlbum[];
  /** 当前播放曲目 id：用于高亮正在播的那一行 */
  currentTrackId?: string;
  playing?: boolean;
  isTv?: boolean;
  onBack: () => void;
  onPlayTrack: (t: MusicTrack) => void;
  onPlayAll: () => void;
  onOpenAlbum: (id: string, name: string) => void;
}) {
  const [tab, setTab] = useState<'songs' | 'albums'>('songs');
  const [bioOpen, setBioOpen] = useState(false);

  const alias = artist.alias?.filter(Boolean) ?? [];
  const avatar = artist.picUrl ? coverProxyUrl(artist.picUrl) : undefined;

  return (
    <section className="min-w-0" aria-label="歌手页">
      {/* 返回 + 头部 */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="btn-ghost btn-sm"
          data-tv-focusable={isTv ? '' : undefined}
          aria-label="返回搜索"
        >
          ← 返回
        </button>
      </div>

      <div className={cn('mt-3 flex gap-4', isTv && 'gap-6')}>
        <div
          className={cn(
            'relative shrink-0 overflow-hidden rounded-full bg-chip',
            isTv ? 'h-36 w-36' : 'h-24 w-24'
          )}
        >
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatar} alt={artist.name} className="h-full w-full object-cover" />
          ) : (
            <span className="flex h-full w-full items-center justify-center text-2xl text-faint">
              {artist.name.slice(0, 1)}
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <h1 className={cn('font-semibold text-content', isTv ? 'text-2xl' : 'text-xl')}>
            {artist.name}
          </h1>
          {alias.length > 0 && (
            <p className="mt-0.5 truncate text-xs text-faint">{alias.join(' / ')}</p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            {typeof artist.musicSize === 'number' && artist.musicSize > 0 && (
              <span>单曲 {artist.musicSize}</span>
            )}
            {albums.length > 0 && <span>专辑 {albums.length}</span>}
            {typeof artist.albumSize === 'number' && artist.albumSize > 0 && albums.length === 0 && (
              <span>专辑 {artist.albumSize}</span>
            )}
            {typeof artist.fansCount === 'number' && artist.fansCount > 0 && (
              <span>粉丝 {formatCount(artist.fansCount)}</span>
            )}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={tracks.length === 0}
              onClick={onPlayAll}
              data-tv-focusable={isTv ? '' : undefined}
            >
              <PlayIcon className="h-3.5 w-3.5" /> 播放热门歌曲
            </button>
          </div>
        </div>
      </div>

      {artist.briefDesc && (
        <div className="mt-3 rounded-md border border-line bg-chip/30 p-2.5">
          <p
            className={cn(
              'whitespace-pre-line text-xs leading-relaxed text-muted',
              !bioOpen && 'line-clamp-3'
            )}
          >
            {artist.briefDesc}
          </p>
          {artist.briefDesc.length > 90 && (
            <button
              type="button"
              className="mt-1 text-xs text-accent"
              onClick={() => setBioOpen((v) => !v)}
              data-tv-focusable={isTv ? '' : undefined}
            >
              {bioOpen ? '收起' : '展开全部'}
            </button>
          )}
        </div>
      )}

      {/* tab */}
      <div className="mt-4 flex gap-4 border-b border-line" role="tablist">
        {([
          ['songs', '热门歌曲', tracks.length],
          ['albums', '专辑', albums.length],
        ] as const).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            data-tv-focusable={isTv ? '' : undefined}
            className={cn(
              '-mb-px border-b-2 px-1 pb-2 text-sm transition-colors',
              tab === key
                ? 'border-accent text-accent'
                : 'border-transparent text-faint hover:text-content'
            )}
          >
            {label}
            <span className="ml-1 text-[11px] text-faint">{count}</span>
          </button>
        ))}
      </div>

      {tab === 'songs' && (
        <div className="mt-2">
          {tracks.length === 0 ? (
            <p className="py-6 text-center text-sm text-faint">这个歌手暂无可播放的歌曲</p>
          ) : (
            tracks.map((t, i) => {
              const active = t.id === currentTrackId;
              return (
                <button
                  key={t.source + ':' + t.id + ':' + i}
                  type="button"
                  onClick={() => onPlayTrack(t)}
                  data-tv-focusable={isTv ? '' : undefined}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-chip',
                    active && 'bg-chip/70'
                  )}
                >
                  <span className="w-6 shrink-0 text-right text-xs tabular-nums text-faint">
                    {active && playing ? '♪' : i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn('block truncate text-sm', active ? 'text-accent' : 'text-content')}>
                      {t.name}
                    </span>
                    {t.album && (
                      <span className="block truncate text-[11px] text-faint">{t.album}</span>
                    )}
                  </span>
                  {typeof t.duration === 'number' && t.duration > 0 && (
                    <span className="shrink-0 text-[11px] tabular-nums text-faint">
                      {formatTime(t.duration)}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}

      {tab === 'albums' && (
        <div className="mt-3">
          {albums.length === 0 ? (
            <p className="py-6 text-center text-sm text-faint">暂时拿不到这个歌手的专辑</p>
          ) : (
            <div
              className={cn(
                'grid gap-3',
                isTv ? 'grid-cols-3 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4'
              )}
            >
              {albums.map((al) => (
                <button
                  key={al.id}
                  type="button"
                  onClick={() => onOpenAlbum(al.id, al.name)}
                  data-tv-focusable={isTv ? '' : undefined}
                  className="group min-w-0 text-left"
                >
                  <span className="relative block aspect-square overflow-hidden rounded-lg bg-chip">
                    {al.picUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={coverProxyUrl(al.picUrl)}
                        alt={al.name}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform group-hover:scale-105"
                      />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center text-faint">♪</span>
                    )}
                  </span>
                  <span className="mt-1.5 block truncate text-xs text-content">{al.name}</span>
                  <span className="block text-[11px] text-faint">
                    {[al.publishTime?.slice(0, 4), al.trackCount ? al.trackCount + ' 首' : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** 粉丝数：超过 1 万显示成 12.3万，与网易云一致 */
function formatCount(n: number): string {
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
