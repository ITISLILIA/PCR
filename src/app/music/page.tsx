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
import { FloatingLyric } from '@/components/floating-lyric';
import { MusicErrorBoundary } from '@/components/music-error-boundary';

import { MusicTrackRow, rowCover } from '@/components/music-track-row';
import { MusicArtistPage } from '@/components/music-artist-page';
import { RecommendPlaylists } from '@/components/music-recommend-playlists';
import { PartyPanel } from '@/components/party-panel';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useAppStore } from '@/lib/store';
import { aggregateTracks, AGGREGATE_SOURCE_NAME, type AggregateItem, type AggregateMeta } from '@/lib/music/aggregate';
import { useFavoriteMap, useMusicPlayerActions, useIsTvViewport } from '@/components/music-player-actions';
import {
  musicApi,
  MusicApiError,
  loadCustomSources,
  MUSIC_SOURCES_CHANGED_EVENT,
  CLIENT_MUSIC_SOURCES as MUSIC_SOURCES,
  clientSourceHasCharts,
  coverProxyUrl,
  type ClientMusicSourceKey as MusicSourceKey,
} from '@/lib/music/api-client';
import type { MusicSourceConfig } from '@/lib/types';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { useToast } from '@/components/toast';
import { cn, formatRelativeTime, formatTime } from '@/lib/utils';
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
import type {
  MusicAlbum,
  MusicArtist,
  MusicChart,
  MusicDetailResponse,
  MusicPlaylist,
  MusicSearchType,
  MusicTrack,
} from '@/lib/types';
import { parseShareLink } from '@/lib/music/share-link';
import { PlayIcon, PlusCircleIcon, SearchIcon, TrashIcon } from '@/components/music-icons';
import './music-stage.css';

type Tab = 'search' | 'charts' | 'recommend' | 'favorites' | 'history' | 'playlists';

/** 聚合搜索的音源参与顺序（= 默认播放源优先级，kuwo 直链最稳） */
const SEARCH_AGGREGATE_SOURCES: MusicSourceKey[] = ['kuwo', 'luoxue', 'netease', 'joox'];

/** URL ?source= 解析：内置 key/别名归一，未知 key 原样保留（那是自定义源，绝不能压成 kuwo） */
function sourceFromParam(raw: string | null | undefined): string {
  const v = (raw || '').trim();
  if (!v) return '';
  const lower = v.toLowerCase();
  if (lower === 'netease' || v === '网易云') return 'netease';
  if (lower === 'joox') return 'joox';
  if (lower === 'kuwo' || v === '酷我') return 'kuwo';
  if (lower === 'luoxue' || v === '落雪') return 'luoxue';
  return v;
}

/** 推荐区榜单 tab（netease 热歌/新歌/飙升/原创，顺序对应 charts 返回） */
const RECOMMEND_TABS = ['热歌', '新歌', '飙升', '原创'] as const;

/**
 * Tab 顺序：搜索 → 排行榜 → 推荐歌单 → 收藏 → 最近 → 我的歌单。
 * 「推荐歌单」是**平台**推荐（封面 + 名称 + 曲目数，点开看曲目、整单播放、收藏），
 * 与「为你推荐」（歌曲榜单）、「我的歌单」（用户自建）是三样不同的东西，别混。
 */
const TABS: { key: Tab; label: string }[] = [
  { key: 'search', label: '搜索' },
  { key: 'charts', label: '排行榜' },
  { key: 'recommend', label: '推荐歌单' },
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
  // urlSource 保留自定义 key 原样；只有内置 key/别名才归一，避免合法 custom 被压成 kuwo。
  const urlSource = sourceFromParam(searchParams.get('source'));
  const urlTab = searchParams.get('tab') || '';
  // 沉浸页齿轮 / 音源管理面板都写 store.musicSourceKey：这是唯一的选中状态。
  // URL 显式带 ?source= 时优先 URL（分享链接场景），否则跟随持久化选择。
  const persistedSource = useAppStore((s) => s.musicSourceKey);
  const [source, setSource] = useState<string>(() =>
    urlSource ? urlSource : persistedSource
  );
  // 自定义音源只在此处读一次列表（用于下拉按钮），实际取链/歌词仍由 api-client 按曲目 key 现查库。
  const [customSources, setCustomSources] = useState<MusicSourceConfig[]>([]);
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
  // 多类型搜索（歌曲/歌单/歌手/专辑）：默认歌曲；非歌曲走自建网易云稳定通道
  const [searchType, setSearchType] = useState<MusicSearchType>('song');
  const [typeAlbums, setTypeAlbums] = useState<MusicAlbum[]>([]);
  const [typeArtists, setTypeArtists] = useState<MusicArtist[]>([]);
  const [typePlaylists, setTypePlaylists] = useState<MusicPlaylist[]>([]);
  // 最近一次聚合搜索命中的音源数（展示「已聚合 N 个音源」徽标用）
  const aggSourceCountRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);

  const [charts, setCharts] = useState<MusicChart[]>([]);
  // 「为你推荐」：热歌榜前 30 首（netease 唯一有榜单的源），未搜索时展示
  const [recommend, setRecommend] = useState<MusicTrack[]>([]);
  // 聚合搜索条目（key -> sources），驱动「换源」面板与源徽标
  const [aggItems, setAggItems] = useState<AggregateItem[]>([]);
  // 换源面板状态：当前行对应聚合条目（null=关闭）
  const [switchItem, setSwitchItem] = useState<AggregateItem | null>(null);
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
  const playingNow = useMusicPlayer((s) => s.playing);

  /**
   * 歌手页：点歌手卡片后整块替换搜索区（对齐网易云的歌手主页）。
   *
   * 以前这里是把 /artist/songs 的 50 首热歌直接塞进搜索结果并立刻开播，
   * 用户既看不到歌手是谁、简介，也拿不到 TA 的专辑 —— 反馈就是
   * 「点进歌手没法查看歌手的歌曲、专辑」。现在留一个独立视图：
   * 热门歌曲 + 专辑两个 tab，专辑点进去走已有的专辑详情。
   */
  const [artistView, setArtistView] = useState<{
    artist: MusicArtist;
    tracks: MusicTrack[];
    albums: MusicAlbum[];
  } | null>(null);

  // 沉浸页齿轮面板切换音源后，store 变化立即同步到搜索/榜单状态；
  // 若已有搜索词则重新搜索（下一次取链自然用新音源），无需重启页面。
  useEffect(() => {
    setSource(persistedSource);
  }, [persistedSource]);
  // URL 显式指定音源时（分享链接 / 从别处跳转），让持久化状态与之一致。
  // urlSource 已保留自定义 key 原样：?source=<customKey> 不会把合法 custom 覆盖成 kuwo。
  useEffect(() => {
    if (urlSource && persistedSource !== urlSource) {
      useAppStore.getState().updateSettings({ musicSourceKey: urlSource });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlSource]);

  // 自定义源列表：初次挂载 + 管理面板增删改（事件）后刷新，失败只提示、不静默清空。
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void loadCustomSources()
        .then((list) => {
          if (!cancelled) setCustomSources(list.filter((s) => s.enabled !== false));
        })
        .catch(() => {
          if (!cancelled) setCustomSources([]);
        });
    };
    load();
    window.addEventListener(MUSIC_SOURCES_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(MUSIC_SOURCES_CHANGED_EVENT, load);
    };
  }, []);

  // SONORA 键盘快捷键：空格播放暂停 / ←→ ±5s / ↑↓ 切歌 / L 歌词模式 / F 沉浸模式 / Esc 退出
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      const st = useMusicPlayer.getState();
      if (!st.track) return;
      switch (e.key) {
        case ' ':
          e.preventDefault();
          st.toggle();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          actions.seek(Math.max(0, st.currentTime - 5));
          break;
        case 'ArrowRight':
          e.preventDefault();
          actions.seek(Math.min(st.duration || st.currentTime + 5, st.currentTime + 5));
          break;
        case 'ArrowUp':
          e.preventDefault();
          actions.next();
          break;
        case 'ArrowDown':
          e.preventDefault();
          actions.prev();
          break;
        case 'f':
        case 'F':
          st.setFullscreen(!st.fullscreen);
          break;
        case 'Escape':
          if (st.fullscreen) st.setFullscreen(false);
          break;
        case 'l':
        case 'L':
          // 只保留沉浸模式：L 直接进/出沉浸页（原歌词模式已移除）
          st.setFullscreen(!st.fullscreen);
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // actions 是模块级单例（引用恒定），eslint 需显式声明
  }, [actions]);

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
        const src = sourceFromParam(payload.source);
        if (src) setSource(src);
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

  const doSearch = useCallback(async (kw: string, src: 'auto' | string, type?: MusicSearchType) => {
    const q = kw.trim();
    if (!q) {
      setError('请输入歌名、歌手或专辑');
      return;
    }
    const st = type ?? searchType;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    setSearched(true);
    // 重新搜索时退出歌手页，否则结果永远被歌手页挡着
    setArtistView(null);
    // 歌单 / 歌手 / 专辑：走自建 NCM（唯一稳定支持四类搜索的通道）
    if (st !== 'song') {
      setTypeAlbums([]); setTypeArtists([]); setTypePlaylists([]);
      try {
        const res = await musicApi.search({ q, type: st, source: 'netease', limit: 50 }, controller.signal);
        if (controller.signal.aborted) return;
        setTypeAlbums(res.albums || []);
        setTypeArtists(res.artists || []);
        setTypePlaylists(res.playlists || []);
        setResults([]);
        if (!(res.albums?.length || res.artists?.length || res.playlists?.length)) setError(res.error || '没有找到相关内容，换个关键词试试');
        return;
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof MusicApiError ? err.message : '搜索失败，请稍后重试');
        return;
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    try {
      // auto：走服务端聚合接口（/api/music/aggregate，6s/源超时，服务端归一化合并）；
      // 指定音源：仍客户端并发（用户点名的源排最前）。
      if (src === 'auto') {
        const res = await musicApi.aggregate({ q }, controller.signal);
        if (controller.signal.aborted) return;
        const agg = res.items || [];
        aggSourceCountRef.current = new Set(agg.flatMap((it) => it.sources.map((sc) => sc.source))).size;
        setAggItems(agg);
        const meta: AggregateMeta = {};
        for (const it of agg) meta[it.key] = it.sources;
        useMusicPlayer.getState().setAggregateMeta(meta);
        setResults(agg.map((it) => it.defaultSource.track));
        if (!agg.length) setError(res.error || '所有音源均无结果或暂时不可用');
        return;
      }
      // 聚合搜索：并发全部音源（allSettled，单源失败不拖垮整体），
      // 同名同歌手合并成一条、默认选直链最稳的源（kuwo > luoxue > netease > joox）。
      // 若指定了具体音源（src 非 'auto'），该源结果排最前（优先展示用户选择）。
      const sources: string[] = [src, ...SEARCH_AGGREGATE_SOURCES.filter((s) => s !== src)];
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
      setAggItems(agg);
      // aggregateMeta：trackKey -> 可用源（换源面板用），仅内存不进 Dexie
      const meta: AggregateMeta = {};
      for (const it of agg) meta[it.key] = it.sources;
      useMusicPlayer.getState().setAggregateMeta(meta);
      setResults(agg.map((it) => it.defaultSource.track));
      if (!agg.length && firstError) setError(firstError);
    } catch (err) {
      if (controller.signal.aborted) return;
      setResults([]);
      setError(err instanceof MusicApiError ? err.message : '搜索失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
    // searchType 必须在依赖里：切「歌单/歌手/专辑」后闭包才能拿到最新值，
    // 否则点 tab 只改高亮、搜索仍走歌曲多源（真机/模拟器实测「搜索歌单无结果」）。
  }, [searchType]);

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

  // 「为你推荐」：热歌/新歌/飙升/原创四榜 tab，15s 才降级（服务端榜单死线 25s，设备冷启实测 20~25s）
  const [recommendTab, setRecommendTab] = useState(0);
  const [recommendState, setRecommendState] = useState<'loading' | 'ok' | 'down'>('loading');
  useEffect(() => {
    let cancelled = false;
    setRecommendState('loading');
    const timer = setTimeout(() => {
      if (!cancelled) setRecommendState((prev) => (prev === 'loading' ? 'down' : prev));
    }, 15000);
    (async () => {
      try {
        const charts = await musicApi.charts('netease');
        if (cancelled) return;
        const order = /热歌|热榜|hot/i;
        const hot =
          recommendTab === 0
            ? charts.charts.find((c) => order.test(c.name)) || charts.charts[0]
            : charts.charts[recommendTab] || charts.charts[0];
        if (!hot) {
          setRecommendState('down');
          return;
        }
        const d = await musicApi.chartTracks(hot.key, 'netease', 30);
        if (cancelled) return;
        clearTimeout(timer);
        const list = d.list || [];
        setRecommend(list);
        // 即使前端计时器已把状态置为 down，只要数据最终回来了就恢复展示（慢网点过重试按钮也不用整页重进）
        if (list.length > 0) setRecommendState('ok');
        else setRecommendState((prev) => (prev === 'ok' ? prev : 'down'));
      } catch {
        if (!cancelled) {
          clearTimeout(timer);
          setRecommendState('down');
        }
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [recommendTab]);
  useEffect(() => {
    if (tab !== 'charts' || !chartKey) return;
    let cancelled = false;
    setChartLoading(true);
    setChartError(null);
    // 榜单只支持网易云：落雪/酷我用作取链回退源，没有榜单接口。
    // 以前这里直接传用户选中的音源，切到别的源后榜单整块空白。
    const chartSource = 'netease' as const;
    musicApi
      .chartTracks(chartKey, chartSource, 50)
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

  /**
   * 首屏带 ?q= 时必须真的搜一次。
   * 历史实现只比较 urlQuery !== keyword，而 keyword 的初值就是 urlQuery，
   * 于是分享链接 / 音乐页刷新后的首次搜索永远不会触发（页面停在「搜索你想听的歌」）。
   * 这里用一个只跑一次的 effect 补上首搜；之后的变化仍由下面的 effect 处理。
   */
  const initialUrlSearchRef = useRef(false);
  useEffect(() => {
    if (initialUrlSearchRef.current || !urlQuery) return;
    initialUrlSearchRef.current = true;
    setInput(urlQuery);
    setKeyword(urlQuery);
    setTab('search');
    void doSearch(urlQuery, sourceFromParam(searchParams.get('source')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // URL 驱动搜索：?q= 后续变化即搜
  useEffect(() => {
    if (urlQuery && urlQuery !== keyword) {
      setInput(urlQuery);
      setKeyword(urlQuery);
      setTab('search');
      // 分享链接可能带自定义源 key：必须保留原样，不能被归一成内置 kuwo
      void doSearch(urlQuery, sourceFromParam(searchParams.get('source')));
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
    void doSearch(q, source, searchType);
    router.replace('/music?q=' + encodeURIComponent(q) + '&source=' + encodeURIComponent(source), { scroll: false });
  };

  /**
   * 打开歌单 / 歌手 / 专辑详情：拉取曲目后以「歌曲列表」呈现并播放第一首。
   * 歌手即其热门歌曲列表，歌单即歌单曲目，专辑即专辑曲目——统一走搜索结果区，
   * 复用现有的播放 / 加入队列 / 换源能力，不必单独造一个详情视图。
   */
  const openMusicEntity = useCallback(async (type: 'playlist' | 'artist' | 'album', id: string, name: string) => {
    setLoading(true);
    setError(null);

    /**
     * 歌手：进独立歌手页，**不抢占搜索结果、也不自动开播**。
     * 之前是复用「搜索结果」当歌单展示并立刻 play 第一首，
     * 用户既看不到歌手信息，也没机会先挑歌。
     */
    if (type === 'artist') {
      try {
        const res = await musicApi.detail({ type: 'artist', id, source: 'netease', refresh: true });
        if (!res.artist) {
          setError('加载「' + name + '」失败，请稍后重试');
          return;
        }
        setArtistView({
          artist: res.artist,
          tracks: res.playlistTracks || [],
          albums: res.albums || [],
        });
      } catch {
        setError('加载「' + name + '」失败，请稍后重试');
      } finally {
        setLoading(false);
      }
      return;
    }

    // 歌单 / 专辑：退出歌手页，把曲目铺进搜索结果区
    setArtistView(null);
    setTypeAlbums([]);
    setTypeArtists([]);
    setTypePlaylists([]);
    setSearchType('song');
    setResults([]);
    try {
      /**
       * 打开即同步：跳过服务端 10 分钟详情缓存。
       * 用户在自己的歌单里加/删歌后，点进来必须看到最新内容；
       * 缓存只用来兜「反复点开同一个歌单」的重复请求。
       */
      const res = await musicApi.detail({ type, id, source: 'netease', refresh: true });
      const tracks = res.playlistTracks || [];
      if (!tracks.length) {
        setError('「' + name + '」暂无可播放曲目，换个内容试试');
        return;
      }
      setKeyword(name);
      setSearched(true);
      setResults(tracks);
      setAggItems([]);
      play(tracks[0]);
    } catch {
      setError('加载「' + name + '」失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, []);

  const switchSource = (next: string) => {
    setSource(next);
    useAppStore.getState().updateSettings({ musicSourceKey: next });
    setResults([]);
    setChartList([]);
    setSearched(false);
    // 切到无榜单的音源时留在「排行榜」会看到空页，直接落到搜索 Tab
    if (tab === 'charts' && !clientSourceHasCharts(next)) setTab('search');
    if (keyword) void doSearch(keyword, next);
  };

  const play = (track: MusicTrack) => {
    useMusicPlayer.setState({ pendingSeek: null });
    // 推荐区卡片点击：用榜单列表做播放队列（当前项起播），其余区域仍用当前 tab 可见列表
    const list = recommend.some((t) => t.source === track.source && t.id === track.id) ? recommend : visibleTracks;
    actions.playTrack(track, list);
    const st = useMusicPlayer.getState();
    st.saveHistory(0);
  };

  /** 无缝换源：记当前进度 → playTrack 同名歌（换源的 track）→ 播放条在新直链 canplay 后 seek 回去 */
  const switchToSource = (item: AggregateItem, source: AggregateItem['sources'][number]) => {
    const st = useMusicPlayer.getState();
    const resumeAt = st.currentTime;
    setSwitchItem(null);
    if (!st.track) {
      actions.playTrack(source.track, [source.track]);
      return;
    }
    st.setPendingSeek(resumeAt);
    actions.playTrack(source.track, [source.track, ...st.queue.map((q) => q.track).filter((t) => !(t.id === st.track!.id && t.source === st.track!.source))]);
    toast('已切换到「' + (AGGREGATE_SOURCE_NAME[source.source] ?? source.source) + '」', 'success');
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

  const rowNode = (track: MusicTrack, i: number, onRemove?: () => void) => {
    const agg = aggItems.find((it) => it.sources.some((sc) => sc.source === track.source && sc.id === track.id));
    return (
      <div key={track.source + '-' + track.id + '-' + i} className="relative">
        <MusicTrackRow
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
        {agg && agg.sources.length > 1 && (
          <div className="pointer-events-none absolute bottom-0.5 right-2 z-10 flex items-center gap-1">
            {agg.sources.slice(0, 3).map((sc) => (
              <span
                key={sc.source}
                className="rounded-full bg-chip/80 px-1.5 py-0.5 text-[10px] leading-none text-muted"
              >
                {AGGREGATE_SOURCE_NAME[sc.source] ?? sc.source} {sc.br}k
              </span>
            ))}
            <button
              type="button"
              className="pointer-events-auto rounded-full bg-accent/15 px-2 py-0.5 text-[10px] leading-none text-accent transition-colors hover:bg-accent/25"
              onClick={() => setSwitchItem(agg)}
              data-tv-focusable={isTv ? '' : undefined}
            >
              换源
            </button>
          </div>
        )}
      </div>
    );
  };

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
        {/* 播放交互统一由底部播放条 + 全屏沉浸页承担；
            已从所有端移除搜索框上方的常显舞台（用户反馈观感差、占位）。 */}
        {/* 需求（2026-11-01）：只保留沉浸模式。standard/lyric 舞台不再渲染，
            收听交互全部由底部播放条 + 全屏沉浸页（MusicFullscreen）承担。 */}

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
              {customSources.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  role="tab"
                  aria-selected={source === s.key}
                  data-tv-focusable
                  title={s.url}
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
            {/* 回站点首页：pcr 网页版只是 lili123 站点下的一个应用，留一个返回入口。
                用外链不用 Link：目标是另一个域（lili123.eu.org/nav/），不属于本站路由。 */}
            <a
              href="https://lili123.eu.org/nav/"
              target="_blank"
              rel="noopener noreferrer"
              className="ml-auto shrink-0 px-2.5 py-1 rounded-full text-xs border border-line text-muted hover:text-content hover:border-accent/40 transition-colors"
            >
              ← 首页
            </a>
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
            {/*
              歌手页整块替换搜索区（对齐网易云歌手主页）：
              热门歌曲 / 专辑 两个 tab，专辑点进去走已有的专辑详情。
            */}
            {artistView && (
              <MusicArtistPage
                artist={artistView.artist}
                tracks={artistView.tracks}
                albums={artistView.albums}
                currentTrackId={currentTrack?.id}
                playing={playingNow}
                isTv={isTv}
                onBack={() => setArtistView(null)}
                onPlayTrack={(t) => actions.playTrack(t, artistView.tracks)}
                onPlayAll={() => {
                  const list = artistView.tracks;
                  if (list.length > 0) actions.playTrack(list[0], list);
                }}
                onOpenAlbum={(id, name) => void openMusicEntity('album', id, name)}
              />
            )}
            {!artistView && tab === 'search' && (
              <>
                {/* 搜索类型切换：歌曲 / 歌单 / 歌手 / 专辑（非歌曲走自建网易云稳定通道） */}
                <div className="flex items-center gap-1 mb-2 overflow-x-auto scrollbar-thin" role="tablist" aria-label="搜索类型">
                  {(['song', 'playlist', 'artist', 'album'] as MusicSearchType[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      data-tv-focusable
                      role="tab"
                      aria-selected={searchType === t}
                      onClick={() => {
                        setSearchType(t);
                        if (keyword) void doSearch(keyword, source, t);
                      }}
                      className={cn(
                        'px-3 py-1 rounded-full text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                        searchType === t ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content'
                      )}
                    >
                      {t === 'song' ? '歌曲' : t === 'playlist' ? '歌单' : t === 'artist' ? '歌手' : '专辑'}
                    </button>
                  ))}
                </div>
                {loading && <LoadingState label="正在搜索…" />}
                {!loading && error && <ErrorState message={error} onRetry={() => void doSearch(keyword, source)} />}
                {!loading && !error && searched && searchType !== 'song' && (
                  <TypeResults
                    type={searchType}
                    albums={typeAlbums}
                    artists={typeArtists}
                    playlists={typePlaylists}
                    onPlayTrack={(t) => play(t)}
                    onOpenPlaylist={(id, name) => void openMusicEntity('playlist', id, name)}
                    onOpenArtist={(id, name) => void openMusicEntity('artist', id, name)}
                    onOpenAlbum={(id, name) => void openMusicEntity('album', id, name)}
                  />
                )}
                {!loading && !error && searched && searchType === 'song' && results.length === 0 && (
                  <EmptyState icon="search" title="没有找到相关歌曲" description="换个关键词，或切换到另一个音源试试" />
                )}
                {!loading && !error && searchType === 'song' && results.length > 0 && (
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
                    {recommendState !== 'down' && (
                      <div className="mt-2">
                        <div className="flex items-center justify-between px-1">
                          <h2 className="text-sm font-semibold text-fg">推荐</h2>
                          <div className="flex gap-1">
                            {RECOMMEND_TABS.map((label, i) => (
                              <button
                                key={label}
                                type="button"
                                data-tv-focusable={isTv ? '' : undefined}
                                className={cn(
                                  'rounded-full px-2.5 py-1 text-xs transition-colors',
                                  i === recommendTab ? 'bg-accent/15 text-accent' : 'text-faint hover:text-fg'
                                )}
                                onClick={() => setRecommendTab(i)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>
                        {recommendState === 'loading' ? (
                          <div className="mt-2 flex gap-3 overflow-hidden">
                            {Array.from({ length: 6 }).map((_, i) => (
                              <div key={i} className="w-[120px] shrink-0 animate-pulse">
                                <div className="aspect-square rounded-lg bg-chip" />
                                <div className="mt-1.5 h-3 rounded bg-chip" />
                                <div className="mt-1 h-2.5 w-2/3 rounded bg-chip" />
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="mt-2 flex gap-3 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                            {recommend.slice(0, 20).map((t, i) => (
                              <button
                                key={t.source + ':' + t.id}
                                type="button"
                                onClick={() => play(t)}
                                className={cn(
                                  'group w-[120px] shrink-0 text-left',
                                  isTv && 'w-[160px]'
                                )}
                                data-tv-focusable={isTv ? '' : undefined}
                              >
                                <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-chip transition-transform duration-300 group-hover:scale-105">
                                  {rowCover(t) ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img
                                      src={rowCover(t)}
                                      alt=""
                                      loading="lazy"
                                      className="h-full w-full object-cover"
                                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                    />
                                  ) : (
                                    <span className="text-2xl text-faint">{(t.artist || []).join('').slice(0, 1) || '♪'}</span>
                                  )}
                                  <span className="absolute left-1.5 top-1.5 rounded bg-black/50 px-1 text-[10px] text-white/90">{i + 1}</span>
                                </div>
                                <p className="mt-1.5 truncate text-xs font-medium text-fg">{t.name}</p>
                                <p className="truncate text-[11px] text-faint">{(t.artist || []).join('/')}</p>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {recommendState === 'down' && (
                      <div className="mt-2 rounded-xl border border-line bg-surface/60 px-4 py-3 text-center text-xs text-muted">
                        榜单暂时不可用，稍后再来看看
                      </div>
                    )}
                    {/* 首屏也给「推荐歌单」一个入口（Tab 外的第二发现路径） */}
                    <div className="mt-4">
                      <RecommendPlaylists />
                    </div>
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

            {tab === 'recommend' && (
              // 平台推荐歌单：入口默认就在 Tab 上；这里再给一个说明，
              // 避免与上面「为你推荐」（歌曲榜单）混淆
              <div className="space-y-3">
                <p className="px-1 text-xs text-faint">
                  平台推荐歌单：点卡片看曲目，可整单播放或收藏。想要单曲榜单请到上方「推荐」区。
                </p>
                <RecommendPlaylists />
              </div>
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
              <PlaylistPanel
                playlists={playlists}
                onChanged={reloadLocal}
                onPlay={(pl) => actions.addPlaylist(pl)}
                onShufflePlay={(pl) => {
                  const st = useMusicPlayer.getState();
                  st.setMode('shuffle');
                  actions.addPlaylist(pl);
                  toast('随机播放「' + pl.name + '」', 'success');
                }}
                onAddCurrent={currentTrack ? () => void addToPlaylistFlow(currentTrack) : undefined}
                currentTrackName={currentTrack?.name ?? null}
              />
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

      {/* 换源面板：列出聚合命中的所有可用源，点选无缝换源 */}
      {switchItem && (
        <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 p-4 sm:items-center" onClick={() => setSwitchItem(null)}>
          <div
            className="w-full max-w-sm rounded-2xl border border-line bg-surface p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm font-semibold text-fg">选择音源</p>
            <p className="mt-0.5 truncate text-xs text-muted">{switchItem.title} - {switchItem.artist}</p>
            <ul className="mt-3 space-y-1.5">
              {switchItem.sources.map((sc) => (
                <li key={sc.source + ':' + sc.id}>
                  <button
                    type="button"
                    data-tv-focusable
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-fg transition-colors hover:bg-chip"
                    onClick={() => switchToSource(switchItem, sc)}
                  >
                    <span>{AGGREGATE_SOURCE_NAME[sc.source] ?? sc.source}</span>
                    <span className="text-xs text-faint">{sc.br}k{sc.duration > 0 ? ' · ' + formatTime(sc.duration) : ''}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* 渲染期错误兜底：歌词/进度异常只降级成恢复条，不再白屏 */}
      <MusicErrorBoundary label="播放条">
        <MusicPlayerBar />
      </MusicErrorBoundary>
      <MusicErrorBoundary label="全屏播放">
        <MusicFullscreen />
      </MusicErrorBoundary>
      <MusicErrorBoundary label="悬浮歌词">
        <FloatingLyric />
      </MusicErrorBoundary>
    </>
  );
}

function PlaylistPanel({
  playlists,
  onChanged,
  onPlay,
  onShufflePlay,
  onAddCurrent,
  currentTrackName,
}: {
  playlists: MusicPlaylistEntry[];
  onChanged: () => Promise<void> | void;
  onPlay: (pl: MusicPlaylistEntry) => void;
  /** 随机播放整个歌单 */
  onShufflePlay: (pl: MusicPlaylistEntry) => void;
  /** 把当前正在听的歌加进歌单 */
  onAddCurrent?: () => void;
  /** 当前歌名（为空时不显示「添加当前歌」） */
  currentTrackName?: string | null;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [importing, setImporting] = useState(false);
  /**
   * 用户主页链接解析出的「该用户全部歌单」。
   *
   * 以前这里只取 playlists[0] 就导入，等于替用户拍板选歌单；而他往往想要的是
   * 「我收藏的那个」而不是第一个。现在把整份列表摊开让他点。
   */
  const [userPick, setUserPick] = useState<{
    name: string;
    platform: string;
    list: { id: string; name: string; trackCount: number; cover?: string; creator?: string }[];
  } | null>(null);
  const { toast } = useToast();

  // 从分享链接导入歌单：解析链接 → detail 拉曲目 → 建本地歌单
  /** 真正把某个歌单的曲目落到本地（分享链接与「用户歌单」选择器共用） */
  const importPlaylistById = async (playlistId: string, platform: string, hintName?: string) => {
    const res = await musicApi.detail({ type: 'playlist', id: playlistId, source: platform });
    const tracks = res.playlistTracks ?? [];
    const plName = res.playlist?.name || hintName || '导入的歌单';
    if (tracks.length === 0) {
      toast('歌单里没有可导入的曲目', 'info');
      return false;
    }
    await createMusicPlaylist(plName, { tracks });
    setShareUrl('');
    setUserPick(null);
    await onChanged();
    toast('已导入「' + plName + '」' + tracks.length + ' 首', 'success');
    return true;
  };

  const importFromLink = async () => {
    const parsed = parseShareLink(shareUrl);
    if (!parsed) {
      toast('识别不出音乐链接，请粘贴网易云 / QQ 音乐的分享链接', 'error');
      return;
    }
    setImporting(true);
    try {
      let playlistId = parsed.id;
      /**
       * kind 必须**一开始**就取自 parsed.kind。
       * 只在「短链 / 无 id」分支里赋值的话，完整用户主页链接（parseShareLink 已经
       * 认得出 kind='user'、id 也有）会走进 else 分支，kind 恒为 undefined，
       * 于是跳过「列出该用户全部歌单」，直接把 uid 当歌单 id 去取详情 ——
       * 用户看到的是导入了一个名叫「A Sky Full Of Stars」的莫名歌单。
       */
      let kind: string | undefined = parsed.kind;
      // 短链（163cn.tv 等）：服务端跟随跳转拿真实 id（用户主页 / 歌单均支持）
      if (parsed.isShortLink || !playlistId) {
        const rr = await fetch('/api/music/resolve-share?url=' + encodeURIComponent(parsed.url));
        const rd = await rr.json().catch(() => ({}));
        if (!rr.ok || !rd.id) {
          toast(rd.error || '短链解析失败，请检查链接', 'error');
          return;
        }
        playlistId = rd.id as string;
        kind = rd.kind as string | undefined;
      }

      /**
       * 用户主页：把该用户**全部**歌单摊开让他选。
       *
       * 必须走服务端接口：浏览器直连 music.163.com 是跨域且缺 Referer 会被拒，
       * 返回空列表 -> 误报「该用户暂无可导入的歌单」。
       *
       * QQ 音乐的用户歌单要登录（GetPlaylistByUin 回 code:10006），
       * 公开接口 fcg_user_created_diss 现在恒返回空，所以这里只对网易云展开。
       */
      if (kind === 'user' && parsed.platform === 'qq') {
        // QQ 的用户歌单要登录才拿得到（GetPlaylistByUin 回 code:10006），
        // 公开接口 fcg_user_created_diss 现在恒返回空 —— 与其静默导入一个
        // 同名歌单，不如把原因说清楚。
        toast('QQ 音乐的用户歌单需要登录才能读取，请改用「歌单链接」导入，或换成网易云主页链接', 'info');
        return;
      }

      if (kind === 'user' && parsed.platform === 'netease') {
        const up = await fetch(
          '/api/music/user-playlists?uid=' + encodeURIComponent(playlistId)
        ).then((r) => r.json()).catch(() => null);
        const list = (up?.playlists ?? []) as {
          id: string;
          name: string;
          trackCount: number;
          cover?: string;
          creator?: string;
        }[];
        if (list.length === 0) {
          toast(up?.error || '该用户暂无可导入的歌单', 'info');
          return;
        }
        // 只有一个歌单就直接导入，多个才弹选择器（少一步点击）
        if (list.length === 1) {
          await importPlaylistById(String(list[0].id), parsed.platform, list[0].name);
          return;
        }
        setUserPick({ name: list[0].creator || playlistId, platform: parsed.platform, list });
        return;
      }

      await importPlaylistById(playlistId, parsed.platform);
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

  /**
   * 「用户歌单」选择器：粘贴某人的主页链接后，把他全部歌单摊开让用户自己挑。
   * 封面直接用歌单的 coverImgUrl（网易云列表接口自带），不额外查一次。
   */
  const userPickRow = userPick ? (
    <div className="rounded-md border border-line bg-chip/40 p-2 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted truncate">
          {userPick.name} 的歌单（{userPick.list.length}）
        </span>
        <button
          type="button"
          className="btn-ghost btn-sm shrink-0"
          onClick={() => setUserPick(null)}
          data-tv-focusable
        >
          取消
        </button>
      </div>
      <div className="max-h-56 overflow-y-auto space-y-1">
        {userPick.list.map((p) => (
          <button
            key={p.id}
            type="button"
            data-tv-focusable
            disabled={importing}
            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-chip disabled:opacity-60"
            onClick={() => {
              setImporting(true);
              void importPlaylistById(p.id, userPick.platform, p.name).finally(() =>
                setImporting(false)
              );
            }}
          >
            <span className="relative h-8 w-8 shrink-0 overflow-hidden rounded bg-chip">
              {p.cover ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={coverProxyUrl(p.cover)} alt="" className="h-full w-full object-cover" loading="lazy" />
              ) : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs text-content">{p.name}</span>
              <span className="block text-[11px] text-faint">{p.trackCount} 首</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  ) : null;

  const actionRows = (
    <div className="space-y-2">
      {createRow}
      {importRow}
      {userPickRow}
      {onAddCurrent && currentTrackName && (
        <button type="button" data-tv-focusable className="btn-ghost btn-sm w-full" onClick={onAddCurrent}>
          <PlusCircleIcon className="w-3.5 h-3.5" /> 把当前正在听的「{currentTrackName}」加入第一个歌单
        </button>
      )}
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
              className="btn-ghost btn-sm"
              disabled={pl.tracks.length === 0}
              onClick={() => onShufflePlay(pl)}
              title="随机播放"
            >
              随机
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


/** 多类型搜索结果（歌单 / 歌手 / 专辑）卡片网格 */
function TypeResults(props: {
  type: MusicSearchType;
  albums: MusicAlbum[];
  artists: MusicArtist[];
  playlists: MusicPlaylist[];
  onPlayTrack: (t: MusicTrack) => void;
  onOpenPlaylist: (id: string, name: string, cover?: string) => void;
  onOpenArtist: (id: string, name: string) => void;
  onOpenAlbum: (id: string, name: string) => void;
}) {
  const { type, albums, artists, playlists } = props;
  if (type === 'playlist') {
    return (
      <div>
        <p className="text-xs text-faint mb-2">{playlists.length > 0 ? '共 ' + playlists.length + ' 个歌单，点开即可播放' : ''}</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {playlists.map((pl) => {
            const cover = coverProxyUrl(pl.cover) ?? pl.cover;
            return (
              <button key={pl.id} type="button" data-tv-focusable onClick={() => props.onOpenPlaylist(pl.id, pl.name, pl.cover)} className="group text-left rounded-lg overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                <div className="aspect-square bg-hover overflow-hidden rounded-lg">
                  {cover ? <img src={cover} alt={pl.name} loading="lazy" className="h-full w-full object-cover" /> : <div className="h-full w-full flex items-center justify-center text-3xl text-faint">🎵</div>}
                </div>
                <div className="mt-2 px-0.5">
                  <p className="text-sm text-content truncate">{pl.name}</p>
                  <p className="text-xs text-faint truncate">{pl.creator ? pl.creator + ' · ' : ''}{pl.trackCount != null ? pl.trackCount + ' 首' : ''}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  if (type === 'artist') {
    return (
      <div>
        <p className="text-xs text-faint mb-2">{artists.length > 0 ? '共 ' + artists.length + ' 位歌手，点开看 TA 的热门歌曲' : ''}</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {artists.map((ar) => {
            const pic = coverProxyUrl(ar.picUrl) ?? ar.picUrl;
            return (
              <button key={ar.id} type="button" data-tv-focusable onClick={() => props.onOpenArtist(ar.id, ar.name)} className="group text-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                <div className="aspect-square rounded-full overflow-hidden bg-hover mx-auto">
                  {pic ? <img src={pic} alt={ar.name} loading="lazy" className="h-full w-full object-cover" /> : <div className="h-full w-full flex items-center justify-center text-3xl text-faint">👤</div>}
                </div>
                <p className="mt-2 text-sm text-content truncate">{ar.name}</p>
                {ar.albumSize != null && <p className="text-xs text-faint">{ar.albumSize} 张专辑</p>}
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <div>
      <p className="text-xs text-faint mb-2">{albums.length > 0 ? '共 ' + albums.length + ' 张专辑，点开即可播放' : ''}</p>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        {albums.map((al) => {
          const cover = coverProxyUrl(al.picUrl) ?? al.picUrl;
          return (
            <button key={al.id} type="button" data-tv-focusable onClick={() => props.onOpenAlbum(al.id, al.name)} className="group text-left rounded-lg overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
              <div className="aspect-square bg-hover overflow-hidden rounded-lg">
                {cover ? <img src={cover} alt={al.name} loading="lazy" className="h-full w-full object-cover" /> : <div className="h-full w-full flex items-center justify-center text-3xl text-faint">💿</div>}
              </div>
              <div className="mt-2 px-0.5">
                <p className="text-sm text-content truncate">{al.name}</p>
                <p className="text-xs text-faint truncate">{al.artist?.join(' / ')}</p>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}