'use client';

/**
 * 平台「推荐歌单」区块（发现页那种：封面 + 歌单名 + 曲目数）。
 *
 * 与另外两个容易混淆的东西划清边界：
 * - 「为你推荐」= 歌曲榜单（热歌/新歌/飙升/原创），在本组件之外，不动；
 * - 「我的歌单」= 用户自建（IndexedDB），在本组件之外，不动；
 * - 本组件只展示**平台推荐歌单**卡片，点开看曲目、整单播放、收藏。
 *
 * 诚实性要求：
 * - 服务端拿不到就渲染「暂无推荐」+ 重试入口，绝不编造歌单；
 * - 不做「N 秒后放弃」的早退计时器（先例 commit 967ea47：6s 早退让慢网常态空屏，
 *   后来放宽到 15s）。这里只给「还在加载」的诚实提示，等服务端死线（25s）自己返回；
 * - 慢网兜底数据（stale）会显式标注「上次取到的」，不伪装成刚抓的。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MusicPlaylist, MusicTrack } from '@/lib/types';
import { musicApi, MusicApiError, coverProxyUrl } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { isMediaFavorite, toggleMediaFavorite } from '@/lib/db';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { PlayIcon, RefreshIcon, HeartIcon } from '@/components/music-icons';
import { MusicTrackRow } from '@/components/music-track-row';
import { useToast } from '@/components/toast';
import { cn } from '@/lib/utils';

/** 卡片数量：一行能横滑 6 张，两行 12 张足够「发现」用 */
export const RECOMMEND_CARD_LIMIT = 12;

type LoadState = 'loading' | 'ok' | 'empty' | 'error';

interface RecommendBlockState {
  state: LoadState;
  playlists: MusicPlaylist[];
  error?: string;
  /** 给的是上次缓存的数据 */
  stale?: boolean;
  /** 服务端抓取耗时（ms），展示「音源 xx ms」用 */
  ms?: number;
}

/** 歌单封面：优先走内置代理（126.net 有 Referer 校验），失败回退直连 */
export function playlistCoverUrl(cover: string | undefined): string | undefined {
  if (!cover) return undefined;
  return coverProxyUrl(cover);
}

/** 曲目数文案：拿不到就诚实留空，不编一个数 */
export function trackCountLabel(pl: Pick<MusicPlaylist, 'trackCount'>): string {
  const n = Number(pl.trackCount);
  return Number.isFinite(n) && n > 0 ? n + ' 首' : '';
}

export function RecommendPlaylists() {
  const { toast } = useToast();
  const [s, setS] = useState<RecommendBlockState>({ state: 'loading', playlists: [] });
  const [openId, setOpenId] = useState<string | null>(null);
  const [tracks, setTracks] = useState<MusicTrack[]>([]);
  const [tracksLoading, setTracksLoading] = useState(false);
  const [tracksError, setTracksError] = useState<string | null>(null);
  const [liked, setLiked] = useState<Record<string, boolean>>({});
  const aliveRef = useRef(true);

  const load = useCallback(async (refresh = false) => {
    setS({ state: 'loading', playlists: [] });
    try {
      const d = await musicApi.recommendedPlaylists({ limit: RECOMMEND_CARD_LIMIT, refresh });
      if (!aliveRef.current) return;
      const playlists = d.playlists ?? [];
      if (playlists.length > 0) {
        setS({ state: 'ok', playlists, stale: d.stale, ms: d.ms, error: d.stale ? d.error : undefined });
      } else {
        setS({ state: 'empty', playlists: [], error: d.error });
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setS({
        state: 'error',
        playlists: [],
        error: err instanceof MusicApiError ? err.message : '取推荐歌单失败，请稍后重试',
      });
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void load();
    return () => {
      aliveRef.current = false;
    };
  }, [load]);

  // 收藏状态：卡片封面上的小心心（与媒体收藏夹同一张表，kind='playlist'）
  useEffect(() => {
    if (s.playlists.length === 0) return;
    let cancelled = false;
    void (async () => {
      const next: Record<string, boolean> = {};
      for (const pl of s.playlists) {
        try {
          next[pl.id] = await isMediaFavorite('playlist', pl.source || 'netease', pl.id);
        } catch {
          next[pl.id] = false;
        }
      }
      if (!cancelled) setLiked(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [s.playlists]);

  const toggleLike = async (pl: MusicPlaylist) => {
    const next = await toggleMediaFavorite({
      kind: 'playlist',
      sourceKey: pl.source || 'netease',
      targetId: pl.id,
      title: pl.name,
      cover: pl.cover,
      subtitle: trackCountLabel(pl) ? '推荐歌单 · ' + trackCountLabel(pl) : '推荐歌单',
      meta: 'recommend',
    });
    setLiked((m) => ({ ...m, [pl.id]: next }));
    toast(next ? '已收藏歌单「' + pl.name + '」，在「我的收藏」可找到' : '已取消收藏', 'success');
  };

  // 打开详情：拉曲目（复用既有 /api/music/detail?type=playlist）
  const openDetail = async (pl: MusicPlaylist) => {
    if (openId === pl.id) {
      setOpenId(null);
      return;
    }
    setOpenId(pl.id);
    setTracks([]);
    setTracksError(null);
    setTracksLoading(true);
    try {
      const d = await musicApi.detail({ type: 'playlist', id: pl.id, source: pl.source || 'netease' });
      if (!aliveRef.current) return;
      const list = d.playlistTracks ?? [];
      setTracks(list);
      if (list.length === 0) setTracksError(d.error || '这个歌单暂时取不到曲目');
    } catch (err) {
      if (!aliveRef.current) return;
      setTracksError(err instanceof MusicApiError ? err.message : '歌单曲目加载失败');
    } finally {
      if (aliveRef.current) setTracksLoading(false);
    }
  };

  const currentTrack = useMusicPlayer((st) => st.track);

  /** 整单播放：把整个歌单作为播放队列，从第一首起播 */
  const playAll = (list: MusicTrack[], shuffle = false) => {
    if (list.length === 0) return;
    const st = useMusicPlayer.getState();
    st.setMode(shuffle ? 'shuffle' : 'list');
    st.playTrack(list[0], list);
    toast(shuffle ? '随机播放 ' + list.length + ' 首' : '开始播放 ' + list.length + ' 首', 'success');
  };

  const detailPlaylist = useMemo(
    () => s.playlists.find((p) => p.id === openId) ?? null,
    [s.playlists, openId]
  );

  if (s.state === 'loading') {
    // 不做早退：慢网就慢慢等，但把「在等什么」说清楚（21s 后才出现提示，避免闪一下）
    return (
      <section aria-label="推荐歌单">
        <SectionHead hint="正在从音源取推荐…" />
        <div className="mt-2 flex gap-3 overflow-hidden">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="w-[120px] shrink-0 animate-pulse">
              <div className="aspect-square rounded-lg bg-chip" />
              <div className="mt-1.5 h-3 rounded bg-chip" />
              <div className="mt-1 h-2.5 w-1/2 rounded bg-chip" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (s.state === 'error') {
    return (
      <section aria-label="推荐歌单">
        <SectionHead />
        <ErrorState message={s.error || '取推荐歌单失败'} onRetry={() => void load(true)} retryLabel="重新获取" />
      </section>
    );
  }

  if (s.state === 'empty') {
    return (
      <section aria-label="推荐歌单">
        <SectionHead />
        <EmptyState
          icon="link"
          title="暂无推荐歌单"
          description={s.error || '音源暂时没有返回推荐歌单，稍后再试'}
          action={
            <button type="button" className="btn-ghost btn-sm" onClick={() => void load(true)} data-tv-focusable>
              <RefreshIcon className="w-3.5 h-3.5" /> 重试
            </button>
          }
        />
      </section>
    );
  }

  return (
    <section aria-label="推荐歌单">
      <SectionHead
        onRefresh={() => void load(true)}
        hint={
          s.stale
            ? '音源响应慢，先展示上次取到的'
            : s.playlists.length + ' 个歌单' + (s.ms ? ' · 音源 ' + s.ms + ' ms' : '')
        }
      />
      <div className="mt-2 flex gap-3 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {s.playlists.map((pl) => {
          const cover = playlistCoverUrl(pl.cover);
          const active = openId === pl.id;
          return (
            <div key={pl.id} className="w-[120px] shrink-0">
              <button
                type="button"
                data-tv-focusable
                onClick={() => void openDetail(pl)}
                aria-expanded={active}
                className={cn('group w-full text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40', active && 'ring-2 ring-accent/60')}
              >
                <div className="relative aspect-square overflow-hidden rounded-lg bg-chip">
                  {cover ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={cover}
                      alt=""
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                      onError={(e) => {
                        // 代理失败回退直连；直连再失败就留占位（不隐藏成破图）
                        const el = e.currentTarget;
                        if (pl.cover && el.src !== pl.cover) {
                          el.src = pl.cover;
                        } else {
                          el.style.display = 'none';
                        }
                      }}
                    />
                  ) : (
                    <span className="flex h-full w-full items-center justify-center text-2xl text-faint">♫</span>
                  )}
                  <span className="absolute right-1 top-1 rounded bg-black/50 px-1 text-[10px] leading-tight text-white/90">
                    {trackCountLabel(pl) || '歌单'}
                  </span>
                  <span
                    role="button"
                    tabIndex={0}
                    aria-label={liked[pl.id] ? '取消收藏歌单' : '收藏歌单'}
                    className={cn(
                      'absolute bottom-1 right-1 rounded-full bg-black/45 p-1 transition-opacity',
                      liked[pl.id] ? 'text-rose-400 opacity-100' : 'text-white/80 opacity-0 group-hover:opacity-100'
                    )}
                    onClick={(e) => {
                      e.stopPropagation();
                      void toggleLike(pl);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        void toggleLike(pl);
                      }
                    }}
                  >
                    <HeartIcon className="h-3.5 w-3.5" filled={liked[pl.id]} />
                  </span>
                </div>
                <p className="mt-1.5 line-clamp-2 text-xs font-medium leading-snug text-fg">{pl.name}</p>
              </button>
            </div>
          );
        })}
      </div>

      {detailPlaylist && (
        <div className="mt-3 rounded-xl border border-line bg-surface/70 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">{detailPlaylist.name}</p>
            <button
              type="button"
              data-tv-focusable
              disabled={tracks.length === 0}
              onClick={() => playAll(tracks)}
              className="btn-primary btn-sm"
            >
              <PlayIcon className="h-3.5 w-3.5" /> 整单播放
            </button>
            <button
              type="button"
              data-tv-focusable
              disabled={tracks.length === 0}
              onClick={() => playAll(tracks, true)}
              className="btn-ghost btn-sm"
            >
              随机
            </button>
            <button
              type="button"
              data-tv-focusable
              onClick={() => void toggleLike(detailPlaylist)}
              className="btn-ghost btn-sm"
              aria-pressed={Boolean(liked[detailPlaylist.id])}
            >
              <HeartIcon className="h-3.5 w-3.5" filled={Boolean(liked[detailPlaylist.id])} />
              {liked[detailPlaylist.id] ? '已收藏' : '收藏歌单'}
            </button>
            <button
              type="button"
              data-tv-focusable
              onClick={() => setOpenId(null)}
              className="btn-ghost btn-sm"
              aria-label="收起歌单详情"
            >
              收起
            </button>
          </div>
          {tracksLoading && <LoadingState label="正在取歌单曲目…" />}
          {!tracksLoading && tracksError && (
            <p className="mt-2 text-xs text-amber-400/90">{tracksError}</p>
          )}
          {!tracksLoading && tracks.length > 0 && (
            <>
              <p className="mt-2 text-xs text-faint">共 {tracks.length} 首（该歌单在音源里可能更多，这里只取到前 {tracks.length} 首）</p>
              <div className="mt-1 max-h-[50vh] overflow-y-auto scrollbar-thin pr-1">
                {tracks.map((t, i) => (
                  <MusicTrackRow
                    key={t.source + '-' + t.id + '-' + i}
                    track={t}
                    index={i}
                    active={currentTrack?.id === t.id && currentTrack?.source === t.source}
                    onPlay={() => {
                      useMusicPlayer.setState({ pendingSeek: null });
                      useMusicPlayer.getState().playTrack(t, tracks);
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function SectionHead({ hint, onRefresh }: { hint?: string; onRefresh?: () => void }) {
  return (
    <div className="flex items-center justify-between px-1">
      <h2 className="text-sm font-semibold text-fg">推荐歌单</h2>
      <div className="flex items-center gap-2">
        {hint && <span className="text-[11px] text-faint">{hint}</span>}
        {onRefresh && (
          <button
            type="button"
            data-tv-focusable
            onClick={onRefresh}
            aria-label="刷新推荐歌单"
            className="rounded p-1 text-faint hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
