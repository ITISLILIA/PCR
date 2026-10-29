'use client';

/**
 * 听歌主页。
 *
 * 结构：
 * - 顶部：搜索框（回车即搜）+ 音源切换（网易云 / Joox）+ Tab（搜索 / 排行榜 / 收藏 / 历史 / 歌单）
 * - 列表区：歌曲行（封面、歌名、歌手、时长、更多菜单）
 * - 底部：常驻播放条（MusicPlayerBar）+ 全屏播放页（MusicFullscreen）
 *
 * 三端布局：手机单列紧凑；桌面两栏（排行榜侧栏）；TV 大屏大字号 + data-tv-focusable。
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { MusicPlayerBar } from '@/components/music-player-bar';
import { MusicFullscreen } from '@/components/music-fullscreen';
import { MusicErrorBoundary } from '@/components/music-error-boundary';
import { MusicStage } from '@/components/music-stage';
import { MusicTrackRow } from '@/components/music-track-row';
import { PartyPanel } from '@/components/party-panel';
import dynamic from 'next/dynamic';
// TV 大屏舞台按需加载：只在电视视口下渲染，普通浏览器不下载这块 chunk
const TvMusicStage = dynamic(() => import('@/components/tv-music-stage').then((mod) => mod.TvMusicStage), {
  ssr: false,
  loading: () => <div className="h-40 rounded-2xl bg-chip animate-pulse" />,
});
import { useMusicPlayer } from '@/lib/music/player-store';
import { aggregateTracks } from '@/lib/music/aggregate';
import { useFavoriteMap, useMusicPlayerActions, useIsTvViewport } from '@/components/music-player-actions';
import {
  musicApi,
  MusicApiError,
  CLIENT_MUSIC_SOURCES as MUSIC_SOURCES,
  normalizeClientSourceKey as normalizeMusicSourceKey,
  clientSourceHasCharts,
  type ClientMusicSourceKey as MusicSourceKey,
} from '@/lib/music/api-client';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { useToast } from '@/components/toast';
import { cn, formatRelativeTime } from '@/lib/utils';
import {
  addTrackToMusicPlaylist,
  createMusicPlaylist,
  deleteMusicPlaylist,
  listMusicFavorites,
  listMusicHistory,
  listMusicPlaylists,
  removeMusicHistory,
  clearMusicHistory,
  type MusicFavoriteEntry,
  type MusicHistoryEntry,
  type MusicPlaylistEntry,
} from '@/lib/db';
import type { MusicChart, MusicTrack } from '@/lib/types';
import { parseShareLink } from '@/lib/music/share-link';
import { PlayIcon, PlusCircleIcon, SearchIcon, TrashIcon } from '@/components/music-icons';
import './music-stage.css';

type Tab = 'search' | 'charts' | 'favorites' | 'history' | 'playlists';

/** 聚合搜索的音源参与顺序（= 默认播放源优先级，kuwo 直链最稳） */
const SEARCH_AGGREGATE_SOURCES: MusicSourceKey[] = ['kuwo', 'luoxue', 'netease', 'joox'];

const TABS: { key: Tab; label: string }[] = [
  { key: 'search', label: '搜索' },
  { key: 'charts', label: '排行榜' },
  { key: 'favorites', label: '我的收藏' },
  { key: 'history', label: '最近播放' },
  { key: 'playlists', label: '我的歌单' },
];

function favToTrack(f: MusicFavoriteEntry): MusicTrack {
  return {
    sourceKey: f.sourceKey,
    id: f.trackId,
    source: f.source,
    name: f.name,
    artist: f.artist,
    album: f.album || '',
    picId: f.picId,
    urlId: f.trackId,
    lyricId: f.trackId,
    duration: f.duration || 0,
  };
}

function histToTrack(h: MusicHistoryEntry): MusicTrack {
  return {
    sourceKey: h.sourceKey,
    id: h.trackId,
    source: h.source,
    name: h.name,
    artist: h.artist,
    album: h.album || '',
    picId: h.picId,
    urlId: h.trackId,
    lyricId: h.trackId,
    duration: h.duration || 0,
  };
}

export default function MusicPage() {
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <MusicPageContent />
    </Suspense>
  );
}

function MusicPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { toast } = useToast();
  const actions = useMusicPlayerActions();
  const isTv = useIsTvViewport();

  const urlQuery = searchParams.get('q') || '';
  const urlSource = normalizeMusicSourceKey(searchParams.get('source'));
  const urlTab = searchParams.get('tab') || '';

  const [source, setSource] = useState<MusicSourceKey>(urlSource);
  // 默认 Tab：给了 ?q= 就搜索；否则有榜单的音源进「排行榜」，无榜单（酷我/Joox）直接进「搜索」，
  // 避免默认音源下首屏就显示「该音源暂无排行榜」这种空页。
  const [tab, setTab] = useState<Tab>(() => {
    if (TABS.some((t) => t.key === urlTab)) return urlTab as Tab;
    if (urlQuery) return 'search';
    return clientSourceHasCharts(urlSource) ? 'charts' : 'search';
  });
  const [input, setInput] = useState(urlQuery);
  const [keyword, setKeyword] = useState(urlQuery);

  const [results, setResults] = useState<MusicTrack[]>([]);
  // 最近一次聚合搜索命中的音源数（展示「已聚合 N 个音源」徽标用）
  const aggSourceCountRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);

  const [charts, setCharts] = useState<MusicChart[]>([]);
  // 「为你推荐」：热歌榜前 30 首（netease 唯一有榜单的源），未搜索时展示
  const [recommend, setRecommend] = useState<MusicTrack[]>([]);
  const [chartKey, setChartKey] = useState<string>('');
  const [chartList, setChartList] = useState<MusicTrack[]>([]);
  const [chartLoading, setChartLoading] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);
  const [chartReloadTick, setChartReloadTick] = useState(0);

  const [favorites, setFavorites] = useState<MusicFavoriteEntry[]>([]);
  const [history, setHistory] = useState<MusicHistoryEntry[]>([]);
  const [playlists, setPlaylists] = useState<MusicPlaylistEntry[]>([]);

  const abortRef = useRef<AbortController | null>(null);
  const currentTrack = useMusicPlayer((s) => s.track);

  // —— 设备互连推送消费（tv-device-link-receiver 存入）——
  // payload: {kind:'music', title, artist?, source?}：按歌名搜索后自动播第一首（匹配歌手优先）
  const pendingPushRef = useRef<{ title: string; artist?: string } | null>(null);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('libretv-music-push');
      if (!raw) return;
      sessionStorage.removeItem('libretv-music-push');
      const payload = JSON.parse(raw) as { kind?: string; title?: string; artist?: string; source?: string };
      if (payload.kind !== 'music' || !payload.title) return;
      if (payload.source) {
        const src = normalizeMusicSourceKey(payload.source);
        if (src && clientSourceHasCharts !== undefined) setSource(src);
      }
      pendingPushRef.current = { title: payload.title, artist: payload.artist };
      setKeyword(payload.title);
      setTab('search');
      void doSearch(payload.title, source);
    } catch {
      /* 忽略坏 payload */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 搜索结果回来后消费推送：挑第一首（有 artist 时优先匹配歌手名）
  useEffect(() => {
    const pending = pendingPushRef.current;
    if (!pending || results.length === 0) return;
    pendingPushRef.current = null;
    const picked =
      (pending.artist && results.find((t) => t.artist.some((a) => a.includes(pending.artist!)))) ||
      results[0];
    play(picked);
    toast('已开始播放推送：' + picked.name, 'success');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results]);

  const visibleTracks = useMemo<MusicTrack[]>(() => {
    if (tab === 'search') return results;
    if (tab === 'charts') return chartList;
    if (tab === 'favorites') return favorites.map(favToTrack);
    if (tab === 'history') return history.map(histToTrack);
    return [];
  }, [tab, results, chartList, favorites, history]);

  const favoritesMap = useFavoriteMap(visibleTracks);

  const doSearch = useCallback(async (kw: string, src: 'auto' | MusicSourceKey) => {
    const q = kw.trim();
    if (!q) {
      setError('请输入歌名、歌手或专辑');
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    setSearched(true);
    try {
      // 聚合搜索：并发全部音源（allSettled，单源失败不拖垮整体），
      // 同名同歌手合并成一条、默认选直链最稳的源（kuwo > luoxue > netease > joox）。
      // 若指定了具体音源（src 非 'auto'），该源结果排最前（优先展示用户选择）。
      const sources: MusicSourceKey[] = src === 'auto' ? SEARCH_AGGREGATE_SOURCES : [src, ...SEARCH_AGGREGATE_SOURCES.filter((s) => s !== src)];
      const settled = await Promise.allSettled(
        sources.map((s) => musicApi.search({ q, source: s, limit: 50 }, controller.signal))
      );
      if (controller.signal.aborted) return;
      const merged: MusicTrack[] = [];
      let firstError = '';
      let okCount = 0;
      settled.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          okCount += 1;
          merged.push(...(r.value.list || []));
          if (!firstError && r.value.error) firstError = r.value.error;
        } else if (i === 0) {
          // 用户指定的首选源失败时提示（其余源失败静默——聚合本就容忍部分失败）
        }
      });
      if (okCount === 0) {
        setResults([]);
        setError(firstError || '搜索失败，请稍后重试');
        return;
      }
      const agg = aggregateTracks(merged);
      aggSourceCountRef.current = new Set(merged.map((t) => t.source)).size;
      setResults(agg.map((it) => it.defaultSource.track));
      if (!agg.length && firstError) setError(firstError);
    } catch (err) {
      if (controller.signal.aborted) return;
      setResults([]);
      setError(err instanceof MusicApiError ? err.message : '搜索失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  // 排行榜列表：切音源重新拉
  useEffect(() => {
    let cancelled = false;
    musicApi
      .charts(source)
      .then((d) => {
        if (cancelled) return;
        setCharts(d.charts);
        if (d.charts.length > 0) {
          setChartKey((prev) => (prev && d.charts.some((c) => c.key === prev) ? prev : d.charts[0].key));
          setChartError(null);
        } else {
          setChartList([]);
          setChartError(d.error || '该音源暂无排行榜');
        }
      })
      .catch(() => {
        if (!cancelled) setChartError('排行榜加载失败，请稍后重试');
      });
    return () => {
      cancelled = true;
    };
  }, [source]);

  // 「为你推荐」：mount 拉一次热歌榜前 30（静默失败——推荐是锦上添花，不提示错误）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const charts = await musicApi.charts('netease');
        const hot = charts.charts.find((c) => /热歌|热榜|hot/i.test(c.name)) || charts.charts[0];
        if (!hot || cancelled) return;
        const d = await musicApi.chartTracks(hot.key, 'netease', 30);
        if (!cancelled) setRecommend(d.list || []);
      } catch {
        // 静默：推荐加载失败不提示
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (tab !== 'charts' || !chartKey) return;
    let cancelled = false;
    setChartLoading(true);
    setChartError(null);
    musicApi
      .chartTracks(chartKey, source, 50)
      .then((d) => {
        if (cancelled) return;
        setChartList(d.list || []);
        if (d.error) setChartError(d.error);
      })
      .catch((err: unknown) => {
        if (!cancelled) setChartError(err instanceof MusicApiError ? err.message : '榜单加载失败');
      })
      .finally(() => {
        if (!cancelled) setChartLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, chartKey, source, chartReloadTick]);

  const reloadLocal = useCallback(async () => {
    try {
      const [fav, his, pl] = await Promise.all([listMusicFavorites(), listMusicHistory(), listMusicPlaylists()]);
      setFavorites(fav);
      setHistory(his);
      setPlaylists(pl);
    } catch {
      /* IndexedDB 不可用（隐私模式）时静默 */
    }
  }, []);

  useEffect(() => {
    void reloadLocal();
  }, [reloadLocal]);

  // URL 驱动搜索：?q= 变化即搜
  useEffect(() => {
    if (urlQuery && urlQuery !== keyword) {
      setInput(urlQuery);
      setKeyword(urlQuery);
      setTab('search');
      void doSearch(urlQuery, normalizeMusicSourceKey(searchParams.get('source')));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery]);

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = input.trim();
    if (!q) {
      toast('请输入歌名、歌手或专辑', 'info');
      return;
    }
    setKeyword(q);
    setTab('search');
    void doSearch(q, source);
    router.replace('/music?q=' + encodeURIComponent(q) + '&source=' + source, { scroll: false });
  };

  const switchSource = (next: MusicSourceKey) => {
    setSource(next);
    setResults([]);
    setChartList([]);
    setSearched(false);
    // 切到无榜单的音源时留在「排行榜」会看到空页，直接落到搜索 Tab
    if (tab === 'charts' && !clientSourceHasCharts(next)) setTab('search');
    if (keyword) void doSearch(keyword, next);
  };

  const play = (track: MusicTrack) => {
    actions.playTrack(track, visibleTracks);
    const st = useMusicPlayer.getState();
    st.saveHistory(0);
  };

  const addToPlaylistFlow = async (track: MusicTrack) => {
    try {
      const list = await listMusicPlaylists();
      if (list.length === 0) {
        const created = await createMusicPlaylist(`我的歌单 ${new Date().toLocaleDateString('zh-CN')}`, { tracks: [track] });
        toast('已新建歌单「' + created.name + '」并加入', 'success');
        void reloadLocal();
        return;
      }
      const ok = await addTrackToMusicPlaylist(list[0].id, track);
      toast(ok ? '已加入歌单「' + list[0].name + '」' : '这首歌已在歌单里', ok ? 'success' : 'info');
      void reloadLocal();
    } catch {
      toast('加入歌单失败', 'error');
    }
  };

  const download = async (track: MusicTrack) => {
    try {
      await actions.download(track);
      toast('已开始下载', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : '下载失败', 'error');
    }
  };

  const rowNode = (track: MusicTrack, i: number, onRemove?: () => void) => (
    <MusicTrackRow
      key={track.source + '-' + track.id + '-' + i}
      track={track}
      index={i}
      active={currentTrack?.id === track.id && currentTrack?.source === track.source}
      liked={Boolean(favoritesMap.map[track.sourceKey + '::' + track.id])}
      onPlay={() => play(track)}
      onLike={() => {
        favoritesMap.toggle(track);
        void reloadLocal();
      }}
      onAddToPlaylist={() => void addToPlaylistFlow(track)}
      onDownload={() => void download(track)}
      onRemove={onRemove}
      compact={isTv}
    />
  );

  const listHeader = (count: number, hint?: string) => (
    <div className="flex items-center justify-between px-2 pb-1">
      <p className="text-xs text-faint">{hint || '共 ' + count + ' 首'}</p>
      {count > 0 && (
        <button
          type="button"
          data-tv-focusable
          className="inline-flex items-center gap-1 text-xs text-accent hover:underline rounded px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={() => play(visibleTracks[0])}
        >
          <PlayIcon className="w-3.5 h-3.5" /> 播放全部
        </button>
      )}
    </div>
  );

  return (
    <>
      <Header />
      <main className={cn('max-w-6xl mx-auto px-4', isTv ? 'pb-40 pt-4' : 'pb-40 pt-3')}>
        {/* TV 大屏：封面 + 常显歌词的舞台（普通浏览器不渲染） */}
        {isTv && (
          <div className="mb-5">
            <TvMusicStage />
          </div>
        )}
        {/* 标准模式舞台：中央大封面 + 右侧队列/歌词预览（有曲目时才出现） */}
        <MusicStage />

        {/* 搜索区 */}
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <form className="flex-1 min-w-[220px] flex items-center gap-2" onSubmit={submit} role="search">
              <div className="relative flex-1">
                <SearchIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
                <input
                  className={cn('input w-full', isTv ? 'h-12 pl-9 text-lg' : 'h-10 pl-9')}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="搜索歌名、歌手或专辑…"
                  aria-label="搜索音乐"
                  maxLength={100}
                  enterKeyHint="search"
                  data-tv-focusable
                />
              </div>
              <button type="submit" className={cn('btn-primary shrink-0', isTv && 'h-12 px-5 text-lg')} data-tv-focusable>
                搜索
              </button>
            </form>
            <div className="flex items-center gap-1" role="tablist" aria-label="音源切换">
              {MUSIC_SOURCES.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  role="tab"
                  aria-selected={source === s.key}
                  data-tv-focusable
                  onClick={() => switchSource(s.key)}
                  className={cn(
                    'px-2.5 py-1 rounded-full text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                    source === s.key ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content'
                  )}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1 overflow-x-auto scrollbar-thin border-b border-line">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                data-tv-focusable
                onClick={() => setTab(t.key)}
                aria-current={tab === t.key}
                className={cn(
                  'px-3 py-2 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                  tab === t.key ? 'border-accent text-accent font-medium' : 'border-transparent text-muted hover:text-content',
                  isTv && 'text-lg px-4'
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* 内容区 */}
        <div className={cn('mt-3', tab === 'charts' && 'grid lg:grid-cols-[180px_1fr] gap-4')}>
          {tab === 'charts' && (
            <aside className="flex lg:flex-col gap-1 overflow-x-auto scrollbar-thin lg:overflow-visible">
              {charts.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  data-tv-focusable
                  onClick={() => setChartKey(c.key)}
                  className={cn(
                    'shrink-0 text-left px-3 py-2 rounded-md text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                    chartKey === c.key ? 'bg-accent/10 text-accent font-medium' : 'text-muted hover:text-content hover:bg-hover',
                    isTv && 'text-lg'
                  )}
                >
                  {c.name}
                </button>
              ))}
              {charts.length === 0 && (
                <p className="text-xs text-faint px-2 py-2 leading-relaxed">
                  该音源暂无排行榜
                  <br />
                  切到「网易云」可听热歌榜
                </p>
              )}
            </aside>
          )}

          <section className="min-w-0">
            {tab === 'search' && (
              <>
                {loading && <LoadingState label="正在搜索…" />}
                {!loading && error && <ErrorState message={error} onRetry={() => void doSearch(keyword, source)} />}
                {!loading && !error && searched && results.length === 0 && (
                  <EmptyState icon="search" title="没有找到相关歌曲" description="换个关键词，或切换到另一个音源试试" />
                )}
                {!loading && !error && results.length > 0 && (
                  <>
                    {listHeader(results.length, '搜索「' + keyword + '」共 ' + results.length + ' 首' + (aggSourceCountRef.current > 1 ? ' · 已聚合 ' + aggSourceCountRef.current + ' 个音源' : ''))}
                    <div>{results.map((t, i) => rowNode(t, i))}</div>
                  </>
                )}
                {!searched && !loading && (
                  <>
                    <EmptyState
                      icon="search"
                      title="搜索你想听的歌"
                      description="同名同歌手自动聚合多个音源，默认选直链最稳的；也可以切到「排行榜」直接听热歌榜。"
                    />
                    {recommend.length > 0 && (
                      <div className="mt-2">
                        <div className="flex items-center justify-between px-1">
                          <h2 className="text-sm font-semibold text-fg">为你推荐</h2>
                          <span className="text-xs text-faint">热歌榜</span>
                        </div>
                        <div className="mt-2 flex gap-3 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                          {recommend.slice(0, 20).map((t) => (
                            <button
                              key={t.source + ':' + t.id}
                              type="button"
                              onClick={() => actions.playTrack(t, recommend)}
                              className={cn(
                                'group w-[120px] shrink-0 text-left',
                                isTv && 'w-[160px]'
                              )}
                              data-tv-focusable={isTv ? '' : undefined}
                            >
                              <div className="flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-chip transition-transform duration-300 group-hover:scale-105">
                                <span className="text-2xl text-faint">{(t.artist || []).join('').slice(0, 1) || '♪'}</span>
                              </div>
                              <p className="mt-1.5 truncate text-xs font-medium text-fg">{t.name}</p>
                              <p className="truncate text-[11px] text-faint">{(t.artist || []).join('/')}</p>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {tab === 'charts' && (
              <>
                {chartLoading && <LoadingState label="榜单加载中…" />}
                {/* 有数据就先把数据放出来：慢网下服务端会回「上次取到的榜单」+ 一句提示，
                    这时把整页换成错误页反而更糟。错误页只在真的没数据时才占屏。 */}
                {!chartLoading && chartError && chartList.length === 0 && (
                  <ErrorState message={chartError} onRetry={() => setChartReloadTick((v) => v + 1)} />
                )}
                {!chartLoading && !chartError && chartList.length === 0 && (
                  <EmptyState icon="link" title="该榜单暂无数据" description="音源可能限流，稍后再试" />
                )}
                {!chartLoading && chartList.length > 0 && (
                  <>
                    {chartError && (
                      <p className="mb-2 text-xs text-amber-400/90">{chartError}</p>
                    )}
                    {listHeader(
                      chartList.length,
                      (charts.find((c) => c.key === chartKey)?.name || '榜单') + ' · ' + chartList.length + ' 首'
                    )}
                    <div>{chartList.map((t, i) => rowNode(t, i))}</div>
                  </>
                )}
              </>
            )}

            {tab === 'favorites' && (
              <>
                {favorites.length === 0 ? (
                  <EmptyState icon="link" title="还没有收藏的歌" description="在歌曲右侧点收藏，就会出现在这里" />
                ) : (
                  <>
                    {listHeader(favorites.length, '我的收藏 · ' + favorites.length + ' 首')}
                    <div>{visibleTracks.map((t, i) => rowNode(t, i))}</div>
                  </>
                )}
              </>
            )}

            {tab === 'history' && (
              <>
                <div className="flex items-center justify-between px-2 pb-1">
                  <p className="text-xs text-faint">最近播放 · {history.length} 首</p>
                  {history.length > 0 && (
                    <button
                      type="button"
                      data-tv-focusable
                      className="inline-flex items-center gap-1 text-xs text-muted hover:text-danger rounded px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                      onClick={async () => {
                        await clearMusicHistory().catch(() => {});
                        void reloadLocal();
                        toast('已清空播放历史', 'success');
                      }}
                    >
                      <TrashIcon className="w-3.5 h-3.5" /> 清空
                    </button>
                  )}
                </div>
                {history.length === 0 ? (
                  <EmptyState icon="clock" title="还没有播放记录" description="播放过的歌会自动记录，便于随时回到这里" />
                ) : (
                  <div className="mt-1">
                    {history.map((h, i) => (
                      <div key={h.id} className="flex items-center gap-2 pr-1">
                        <div className="flex-1 min-w-0">{rowNode(histToTrack(h), i)}</div>
                        <span className="text-[11px] text-faint shrink-0 hidden sm:inline">{formatRelativeTime(h.timestamp)}</span>
                        <button
                          type="button"
                          data-tv-focusable
                          aria-label="从历史移除"
                          className="p-1 rounded text-faint hover:text-danger shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                          onClick={async () => {
                            await removeMusicHistory(h.sourceKey, h.trackId).catch(() => {});
                            void reloadLocal();
                          }}
                        >
                          <TrashIcon className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {tab === 'playlists' && (
              <PlaylistPanel playlists={playlists} onChanged={reloadLocal} onPlay={(pl) => actions.addPlaylist(pl)} />
            )}
          </section>
        </div>

        <SiteFooter />
      </main>

      {/* 一起听：进度同步（music 模式），挂在播放条上方以免遮挡控制栏 */}
      <div className="mx-auto w-full max-w-7xl px-4 pb-2">
        <PartyPanel
          kind="music"
          currentMedia={() => {
            const track = useMusicPlayer.getState().track;
            if (!track) return null;
            return {
              kind: 'music',
              title: track.name + (track.artist?.length ? ' - ' + track.artist[0] : ''),
              mediaId: `${track.sourceKey || track.source}:${track.id}`,
              duration: track.duration || 0,
            };
          }}
          getPosition={() => useMusicPlayer.getState().currentTime}
          isPlaying={() => useMusicPlayer.getState().playing}
          applySync={(position, playing, media) => {
            const st = useMusicPlayer.getState();
            const current = st.track;
            const targetId = media ? `${media.kind}:${media.mediaId}` : '';
            const currentId = current ? `music:${current.sourceKey || current.source}:${current.id}` : '';
            if (targetId && currentId && targetId !== currentId) {
              // 切歌：指令里带了新媒体信息就直接在音乐库里找同名同 id 的曲目播放
              // 简化：只 seek；跨曲同步需要两端都认识该曲，留给调用方通过 playTrack 链路接上
              return;
            }
            actions.seek(position);
            if (playing !== st.playing) actions.toggle();
          }}
          compact
        />
      </div>

      {/* 渲染期错误兜底：歌词/进度异常只降级成恢复条，不再白屏 */}
      <MusicErrorBoundary label="播放条">
        <MusicPlayerBar />
      </MusicErrorBoundary>
      <MusicErrorBoundary label="全屏播放">
        <MusicFullscreen />
      </MusicErrorBoundary>
    </>
  );
}

function PlaylistPanel({
  playlists,
  onChanged,
  onPlay,
}: {
  playlists: MusicPlaylistEntry[];
  onChanged: () => Promise<void> | void;
  onPlay: (pl: MusicPlaylistEntry) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [importing, setImporting] = useState(false);
  const { toast } = useToast();

  // 从分享链接导入歌单：解析链接 → detail 拉曲目 → 建本地歌单
  const importFromLink = async () => {
    const parsed = parseShareLink(shareUrl);
    if (!parsed) {
      toast('识别不出音乐链接，请粘贴网易云 / QQ 音乐的分享链接', 'error');
      return;
    }
    if (parsed.isShortLink || !parsed.id) {
      toast('这是短链接，暂只支持直接的歌单 / 用户主页链接', 'info');
      return;
    }
    setImporting(true);
    try {
      const res = await musicApi.detail({ type: 'playlist', id: parsed.id, source: parsed.platform });
      const tracks = res.playlistTracks ?? [];
      const plName = res.playlist?.name || '导入的歌单';
      if (tracks.length === 0) {
        toast('歌单里没有可导入的曲目', 'info');
        return;
      }
      await createMusicPlaylist(plName, { tracks });
      setShareUrl('');
      await onChanged();
      toast('已导入「' + plName + '」' + tracks.length + ' 首', 'success');
    } catch {
      toast('导入失败，请检查链接', 'error');
    } finally {
      setImporting(false);
    }
  };

  const create = async () => {
    const name = newName.trim();
    try {
      await createMusicPlaylist(name || `我的歌单 ${playlists.length + 1}`);
      setNewName('');
      await onChanged();
      toast('歌单已创建', 'success');
    } catch {
      toast('创建歌单失败', 'error');
    }
  };

  const createRow = (
    <div className="flex gap-2">
      <input
        className="input flex-1 h-9"
        placeholder="新建歌单名称"
        value={newName}
        maxLength={60}
        aria-label="歌单名称"
        data-tv-focusable
        onChange={(e) => setNewName(e.target.value)}
      />
      <button type="button" className="btn-primary btn-sm" onClick={() => void create()} data-tv-focusable>
        <PlusCircleIcon className="w-4 h-4" /> 新建
      </button>
    </div>
  );

  // 从分享链接导入歌单（网易云 / QQ 音乐）
  const importRow = (
    <div className="flex gap-2">
      <input
        className="input flex-1 h-9"
        placeholder="粘贴网易云 / QQ 音乐分享链接导入歌单"
        value={shareUrl}
        aria-label="分享链接"
        data-tv-focusable
        onChange={(e) => setShareUrl(e.target.value)}
      />
      <button
        type="button"
        className="btn-ghost btn-sm"
        disabled={importing || !shareUrl.trim()}
        onClick={() => void importFromLink()}
        data-tv-focusable
      >
        {importing ? '导入中…' : '导入'}
      </button>
    </div>
  );

  const actionRows = (
    <div className="space-y-2">
      {createRow}
      {importRow}
    </div>
  );

  if (playlists.length === 0) {
    return (
      <div className="space-y-3">
        {actionRows}
        <EmptyState icon="plus" title="还没有歌单" description="在歌曲的更多菜单里选择「加入歌单」，或粘贴分享链接导入" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {actionRows}
      {playlists.map((pl) => (
        <div key={pl.id} className="card p-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-tv-focusable
              className="flex-1 min-w-0 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              onClick={() => setOpenId((v) => (v === pl.id ? null : pl.id))}
            >
              <p className="text-sm text-content font-medium truncate">{pl.name}</p>
              <p className="text-xs text-faint">{pl.tracks.length} 首</p>
            </button>
            <button
              type="button"
              data-tv-focusable
              className="btn-ghost btn-sm"
              disabled={pl.tracks.length === 0}
              onClick={() => onPlay(pl)}
            >
              <PlayIcon className="w-3.5 h-3.5" /> 播放
            </button>
            <button
              type="button"
              data-tv-focusable
              aria-label="删除歌单"
              className="p-1.5 rounded text-faint hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              onClick={async () => {
                await deleteMusicPlaylist(pl.id).catch(() => {});
                await onChanged();
                toast('歌单已删除', 'success');
              }}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          </div>
          {openId === pl.id && (
            <ul className="mt-2 pt-2 border-t border-line space-y-1">
              {pl.tracks.length === 0 && <li className="text-xs text-faint py-1">歌单还是空的</li>}
              {pl.tracks.map((t, i) => (
                <li key={t.id + i}>
                  <MusicTrackRow
                    track={t}
                    index={i}
                    onPlay={() => useMusicPlayer.getState().playTrack(t, pl.tracks)}
                    compact
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}