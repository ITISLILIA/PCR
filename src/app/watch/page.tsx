'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
// 画质增强层（WebGL 后处理）：同样按需加载
const AnimeEnhanceLayer = dynamic(
  () => import('@/components/anime-enhance-layer').then((m) => m.AnimeEnhanceLayer),
  { ssr: false }
);
const Anime4KLayer = dynamic(() => import('@/components/anime4k-layer').then((m) => m.Anime4KLayer), {
  ssr: false,
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import { skipMarkKey, validateSegment, type SkipSegment } from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { PartyPanel } from '@/components/party-panel';
import type { PartyMedia } from '@/lib/party/protocol';
import { useToast } from '@/components/toast';
import { enqueueDownload } from '@/components/download-manager';
import { getShellPlatform, isShell, sniffedMediaUrls } from '@/lib/shell-bridge';
import type { SourceConfig } from '@/lib/types';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import {
  clearProgress,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
  toggleMediaFavorite,
  isMediaFavorite,
} from '@/lib/db';
import { cn } from '@/lib/utils';
import { TvWatchControls, TvWatchHints } from '@/components/tv-watch-controls';
import { isTvEnv } from '@/lib/tv-focus';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified } = useAuth();
  const { toast } = useToast();

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;

  const [reversed, setReversed] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [favOn, setFavOn] = useState(false);
  const [skipPanelOpen, setSkipPanelOpen] = useState(false);
  // 播放器对外暴露的精确时间读取接口（「记录当前」用），随播放器卸载置空
  const playerApiRef = useRef<PlayerSkipApi | null>(null);
  // 一起看：底层 <video> 用来读真实播放态（PlayerShell 没有回传 paused 给页面）
  const partyVideoRef = useRef<HTMLVideoElement | null>(null);
  // 播放框：小屏「跳过标记」抽屉要按它的底边算剩余高度，避免压住画面
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const [enhanceVideo, setEnhanceVideo] = useState<HTMLVideoElement | null>(null);
  const [enhanceFallback, setEnhanceFallback] = useState(false);
  const [sheetMaxHeight, setSheetMaxHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!skipPanelOpen) return;
    const measure = () => {
      // 桌面端抽屉贴右侧、整屏高，不受播放器位置影响
      if (window.matchMedia('(min-width: 1024px)').matches) {
        setSheetMaxHeight(undefined);
        return;
      }
      const box = playerFrameRef.current?.getBoundingClientRect();
      if (!box) {
        setSheetMaxHeight(undefined);
        return;
      }
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const room = viewport - box.bottom - 12;
      // 不超过视口 60%；矮窗下最多压到 160px，再小就没法用了
      setSheetMaxHeight(Math.round(Math.max(160, Math.min(viewport * 0.6, room))));
    };
    measure();
    // 只在打开与尺寸变化时测：跟着滚动实时改高度会让抽屉边滚边长，很晃
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [skipPanelOpen]);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });

  // 详情查询：无 id（纯直连链接分享）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  // —— 收藏（统一收藏夹 mediaFavorites，kind='video'）——
  const videoCover = detailQuery.data?.videoInfo?.cover;
  useEffect(() => {
    if (!sourceKey || !vodId) return;
    let alive = true;
    void isMediaFavorite('video', sourceKey, vodId).then((v) => alive && setFavOn(v));
    return () => {
      alive = false;
    };
  }, [sourceKey, vodId]);
  const toggleFav = async () => {
    if (!sourceKey || !vodId) return;
    const next = await toggleMediaFavorite({
      kind: 'video',
      sourceKey,
      targetId: vodId,
      title: videoTitle,
      cover: videoCover,
      subtitle: episodes.length > 1 ? `共 ${episodes.length} 集` : '电影',
    });
    setFavOn(next);
    toast(next ? '已加入收藏，在「收藏」里可找到' : '已取消收藏', 'success');
  };

  // 当前播放地址：优先取剧集列表中的当前集，其次直连 URL 参数。
  // 小北 main 源每集带多平台候选（episodeCandidates）：用户选了具体平台时，
  // 用该平台对应的播放地址（可实现「同一集切换解析平台」）。
  const episodeCandidates = useMemo(
    () => (detailQuery.data as { episodeCandidates?: { platform: string; url: string }[][] } | undefined)
      ?.episodeCandidates ?? [],
    [detailQuery.data]
  );
  const platformParam = (searchParams.get('platform') || '').trim();
  const currentUrl = useMemo(() => {
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      const cands = episodeCandidates[idx];
      if (platformParam && Array.isArray(cands)) {
        const hit = cands.find((c) => c.platform === platformParam);
        if (hit?.url) return hit.url;
      }
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [episodes, episodeCandidates, indexParam, directUrl, platformParam]);

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  // —— 一起看：以 source:vodId:集号 为媒体标识，切集会触发 room 里的 media-change ——
  const partyMedia = useCallback((): PartyMedia | null => {
    if (!currentUrl) return null;
    return {
      kind: 'video',
      title: videoTitle + (episodes.length > 1 ? `（第 ${currentIndex + 1} 集）` : ''),
      mediaId: `${sourceKey}:${vodId || currentUrl}:${currentIndex}`,
      duration: 0,
    };
  }, [currentUrl, videoTitle, episodes.length, currentIndex, sourceKey, vodId]);

  const applyPartySync = useCallback((position: number, playing: boolean) => {
    const api = playerApiRef.current;
    const video = partyVideoRef.current;
    if (api) api.seek(position);
    if (video) {
      if (playing && video.paused) void video.play().catch(() => undefined);
      if (!playing && !video.paused) video.pause();
    }
  }, []);

  // —— 平台集（iframe）：对方播放器不对外报进度，进度条会一直停在 0 ——
  // 这里按「真的在播就往前走」补一个估算时钟：若有时长，到点自动触发连播；
  // 界面上的进度仍以真实时长为准，估算只影响「播完没有」这一判断。
  const isIframeEpisode = /^https:\/\/tyjxbox\.bfmzdx\.cn\/\?url=v2\./.test(currentUrl || '');

  /**
   * 解析「下载本集」实际要下的地址。
   *
   * 小北平台源（flymusics:qq/youku/mgtv/bilibili/qiyi）详情给的是加密播放页
   * tyjxbox，真 m3u8 只在那个页面的 JS 里 —— 服务端实测返回 567 Access Restricted
   * （按 IP 拦），所以这条路走不通。但实测同名内容的聚合源 flymusics:main 用**同一个
   * vodId** 就能直接拿到腾讯 CDN 的 m3u8（231 片、无 EXT-X-KEY、无 BYTERANGE、
   * 分片 206 可取），于是按顺序兜底：
   *   1. 本来就是直链 → 直接用；
   *   2. 平台源 → 用同一个 id 去 flymusics:main 取同一集；
   *   3. 壳内 WebView 嗅探到的最近一条 m3u8（需要先播放过）。
   */
  const resolveDownloadUrl = useCallback(async (): Promise<{ url: string | null; dash: boolean }> => {
    if (!currentUrl) return { url: null, dash: false };
    if (/\.(m3u8|mp4|flv)(\?|$)/i.test(currentUrl)) return { url: currentUrl, dash: false };
    const isPlatformFly =
      !!source?.url?.startsWith('flymusics:') && !/^flymusics:(main|backup)$/.test(source.url);
    if (isPlatformFly && vodId) {
      try {
        const agg = { ...source, url: 'flymusics:main' } as SourceConfig;
        const d = await api.detail(vodId, agg);
        const ep = d.episodes?.[currentIndex];
        if (ep && /\.m3u8(\?|$)/i.test(ep)) return { url: ep, dash: false };
      } catch {
        // 聚合源也拿不到就继续往下兜
      }
    }
    const sniffed = await sniffedMediaUrls();
    const hls = sniffed.find((u) => /\.m3u8(\?|$)/i.test(u));
    if (hls) return { url: hls, dash: false };
    const progressive = sniffed.find((u) => /\.(mp4|flv)(\?|$)/i.test(u));
    if (progressive) return { url: progressive, dash: false };
    // B站 4K 这类源走的是 DASH（.mpd + 音视频两路分片）：壳里能下（下载器有 DASH 流程 +
    // 原生 MediaMuxer 合并），网页版没有原生合并能力，只能提示换源。
    const mpd = sniffed.find((u) => /\.mpd(\?|$)/i.test(u));
    if (mpd) {
      // DASH 合并在壳里靠 Android MediaMuxer，目前只有安卓手机壳支持
      const canDash = isShell() && getShellPlatform() === 'android';
      return { url: canDash ? mpd : null, dash: true };
    }
    return { url: null, dash: false };
  }, [currentUrl, source, vodId, currentIndex]);
  // 探测到的时长存在这里：playerApiRef 是 ref，时长变化不会触发重渲染，必须另存 state
  const [episodeDuration, setEpisodeDuration] = useState(0);
  useEffect(() => {
    setEpisodeDuration(0);
  }, [currentIndex, currentUrl]);
  const episodeDurationRef = useRef(0);
  episodeDurationRef.current = episodeDuration;

  // 跳过片段按剧名记忆：换集不变，换源到同名资源也能命中。
  // 标题缺失（直连链接）时退回 source:vodId，至少保证本源本片可用。
  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  // 中段两步态的起点：页面层持有，面板按钮与 Shift+S/E 共用同一份状态
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  // 换集清空中段两步态：起点属于上一集，不能和新集的位置拼成区间
  useEffect(() => setPendingStart(null), [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl]
  );

  // 进度恢复优先级：URL position 参数 > IndexedDB 记录
  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    if (urlPos > 0) return urlPos;
    if (!vodId) return 0;
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  }, [searchParams, sourceKey, vodId, currentIndex]);

  // 写入观看历史（进入页面即记录，进度后续增量更新）
  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    const timer = setTimeout(() => {
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: detailQuery.data?.videoInfo?.cover,
        episodeIndex: currentIndex,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      }).catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl]);

  // 播放中与暂停时的进度落盘逻辑一致，共用同一回调
  const handleProgress = useCallback(
    (position: number, duration: number) => {
      if (vodId) {
        saveProgress(sourceKey, vodId, currentIndex, position, duration).catch(() => {});
        updateHistoryProgress(sourceKey, vodId || currentUrl, position, duration).catch(() => {});
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  // 自动连播的 800ms 延迟切集要在卸载时取消，避免离开页面后跳转
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // goEpisode 是 useCallback，这里用 ref 拿最新引用，避免把整组参数写进 effect 依赖
  const goEpisodeRef = useRef(goEpisode);
  goEpisodeRef.current = goEpisode;

  // 平台集：对方播放器不给 ended，用「已知时长 + 计时」判断播完并自动接下一集
  useEffect(() => {
    if (!isIframeEpisode) return;
    if (!(episodeDuration > 0)) return;
    if (!store.autoplayNext) return;
    if (currentIndex >= episodes.length - 1) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const elapsed = (Date.now() - startedAt) / 1000;
      if (elapsed < episodeDuration) return;
      window.clearInterval(timer);
      goEpisodeRef.current(currentIndex + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isIframeEpisode, episodeDuration, store.autoplayNext, currentIndex, episodes.length]);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  const handleEnded = useCallback(() => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId]);

  // 快捷键（Shift+I/O/S/E）记录片段：校验后写入
  const handleRecordSegment = useCallback(
    (segment: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      // 中段命中时的表现取决于全局「自动跳过片段」，记完就说清楚，避免"标了却没反应"
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode]);

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  // TV 环境标记：只在电视上渲染遥控增强（普通浏览器/手机零副作用）
  const [isTv, setIsTv] = useState(false);
  useEffect(() => setIsTv(typeof window !== 'undefined' && isTvEnv(window)), []);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0">
            <h1 className="text-sm font-medium text-content truncate">{videoTitle}</h1>
            <p className="text-xs text-faint">
              {source.name}
              {episodes.length > 0 && ` · 第 ${currentIndex + 1}/${episodes.length} 集`}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              className="btn-ghost btn-sm"
              onClick={async () => {
                const { url, dash } = await resolveDownloadUrl();
                if (!url) {
                  toast(
                    dash
                      ? '这个源是 DASH 格式（B站 4K 等），目前仅支持安卓手机客户端下载'
                      : '这个源取不到下载地址：可以先播放几秒再点，或换一个源',
                    'info'
                  );
                  return;
                }
                enqueueDownload({
                  url,
                  // 多集才带集数后缀；单集影片（含电影）文件名就是纯标题
                  title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                  format: 'MP4',
                });
                // 「已加入下载队列」由 DownloadManager 在真正入队后提示：
                // 这里先提示的话，用户随后取消保存位置会出现「已加入→已取消」的矛盾
              }}
            >
              下载本集
            </button>
            <button
              className={cn('btn-ghost btn-sm', favOn && 'text-warning')}
              onClick={() => void toggleFav()}
              aria-pressed={favOn}
              title={favOn ? '取消收藏' : '收藏'}
            >
              {favOn ? '★ 已收藏' : '☆ 收藏'}
            </button>
            <button className="btn-ghost btn-sm" onClick={() => setSwitchOpen(true)}>
              切换资源
            </button>
          </div>
        </div>
      </header>

      {/* TV 遥控增强：返回键分级、M 换源、N/P 切集、播放常亮（非 TV 环境不挂载） */}
      {isTv && (
        <TvWatchControls
          switchOpen={switchOpen}
          onCloseSwitch={() => setSwitchOpen(false)}
          onOpenSwitchSource={() => setSwitchOpen(true)}
          canPrev={currentIndex > 0}
          canNext={episodes.length > 0 && currentIndex < episodes.length - 1}
          onPrevEpisode={() => goEpisode(currentIndex - 1)}
          onNextEpisode={() => goEpisode(currentIndex + 1)}
        />
      )}

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-4">
          <div>
            <div ref={playerFrameRef} className="relative aspect-video bg-black rounded-lg overflow-hidden">
              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  autoplayNext={store.autoplayNext}
                  skipMark={skipMark}
                  autoSkipSegments={store.autoSkipSegments}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  onPlayerApi={(api) => {
                    playerApiRef.current = api;
                    // 平台集只给时长不给位置：把它单独记下来驱动「播完就切下一集」
                    setEpisodeDuration(api?.getDuration() ?? 0);
                    const v = document.querySelector('video');
                    partyVideoRef.current = v instanceof HTMLVideoElement ? v : null;
                    setEnhanceVideo(v instanceof HTMLVideoElement ? v : null);
                  }}
                  onRecordSegment={handleRecordSegment}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined}
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleProgress}
                  onPause={handleProgress}
                  onEnded={handleEnded}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                  onRequestSwitchSource={() => setSwitchOpen(true)}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailQuery.isError ? '视频加载失败，请尝试其他资源' : '无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
              {/* 画质增强：Anime4K（WebGPU）优先，不支持的设备自动回退到基础增强。
                  档位来自设置里的「画质增强」，默认关闭。 */}
              {currentUrl && enhanceVideo && store.enhanceMode !== 'off' && (
                store.enhanceMode === 'anime4k' && !enhanceFallback ? (
                  <Anime4KLayer
                    video={enhanceVideo}
                    strength="quality"
                    onStatus={(s) => {
                      // WebGPU 不可用或初始化失败时降级到基础增强，避免黑屏
                      if (!s.ok) setEnhanceFallback(true);
                    }}
                  />
                ) : (
                  <AnimeEnhanceLayer
                    video={enhanceVideo}
                    enabled
                    strength="light"
                    onToggle={() => {}}
                    onStrengthChange={() => {}}
                  />
                )
              )}
            </div>

            {/* 操作栏 */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button
                className="btn-ghost btn-sm"
                disabled={currentIndex <= 0}
                onClick={() => goEpisode(currentIndex - 1)}
              >
                上一集
              </button>
              <button
                className="btn-ghost btn-sm"
                disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
                onClick={() => goEpisode(currentIndex + 1)}
              >
                下一集
              </button>
              <button
                className={cn('btn-ghost btn-sm', skipPanelOpen && 'bg-chip text-content')}
                aria-expanded={skipPanelOpen}
                aria-haspopup="dialog"
                onClick={() => setSkipPanelOpen((v) => !v)}
                title={
                  markedCount > 0
                    ? `本剧已标记 ${markedCount} 段${skipMark?.enabled === false ? '（本剧跳过已关闭）' : ''}`
                    : '标记片头 / 中段 / 片尾，供本剧各集自动跳过'
                }
              >
                跳过标记{markedCount > 0 ? ` (${markedCount})` : ''}
                {markedCount > 0 && skipMark?.enabled === false && (
                  <span className="ml-1 inline-block size-1.5 rounded-full bg-faint" aria-label="本剧跳过已关闭" />
                )}
              </button>
              <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-[#2563eb]"
                  checked={store.autoplayNext}
                  onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                />
                自动连播
              </label>
            </div>

            <SkipMarkPanel
              open={skipPanelOpen}
              onClose={() => setSkipPanelOpen(false)}
              markKey={markKey}
              pendingStart={pendingStart}
              onPendingStart={setPendingStart}
              mobileMaxHeight={sheetMaxHeight}
              getPlayerClock={() => {
                const api = playerApiRef.current;
                if (!api) return null;
                return {
                  currentTime: api.getCurrentTime(),
                  duration: api.getDuration(),
                  seek: (s) => api.seek(s),
                  pause: () => api.pause(),
                  isPaused: () => api.isPaused(),
                };
              }}
            />
          </div>

          {/* 剧集侧栏 */}
          <aside className="bg-surface-raised rounded-lg p-3 h-fit">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm font-semibold text-content">
                剧集列表{episodes.length > 0 && `（${episodes.length}）`}
              </h2>
              {/* 排列开关紧贴它所作用的列表：放在这里才看得出它管的是这一栏的顺序 */}
              {episodes.length > 1 && (
                <button
                  className="btn-ghost btn-sm shrink-0"
                  onClick={() => setReversed((v) => !v)}
                  aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                  title="调整剧集列表的排列顺序"
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>
            {/* 小北 main 源：同一集的多个解析平台，可切换（解决「某平台解析失败」） */}
            {(() => {
              const cands = episodeCandidates[currentIndex];
              if (!Array.isArray(cands) || cands.length <= 1) return null;
              const PLAT_LABEL: Record<string, string> = {
                qq: '腾讯', qiyi: '爱奇艺', youku: '优酷', bilibili: 'B站', mgtv: '芒果',
              };
              return (
                <div className="mb-2.5">
                  <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
                    <span className="text-[11px] text-faint">解析平台</span>
                    {cands.map((c) => {
                      const active = (platformParam || cands[0]?.platform) === c.platform;
                      return (
                        <button
                          key={c.platform}
                          type="button"
                          onClick={() => {
                            if (c.platform === platformParam) return;
                            const sp = new URLSearchParams(searchParams.toString());
                            sp.set('platform', c.platform);
                            router.replace(`?${sp.toString()}`, { scroll: false });
                          }}
                          data-tv-focusable
                          className={
                            'px-2 py-0.5 rounded text-[11px] border transition-colors ' +
                            (active
                              ? 'border-accent/50 bg-accent/15 text-accent'
                              : 'border-line text-faint hover:text-muted hover:border-line/80')
                          }
                        >
                          {PLAT_LABEL[c.platform] || c.platform}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10px] text-faint leading-relaxed">
                    某平台解析失败时，可切换到其他平台（同集不同来源）。
                  </p>
                </div>
              );
            })()}
            {episodes.length === 0 ? (
              detailQuery.isLoading ? (
                <LoadingState />
              ) : (
                <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集信息'} />
              )
            ) : (
              <div className="grid grid-cols-5 lg:grid-cols-4 gap-1.5 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1">
                {orderedEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    active={realIndex === currentIndex}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
            <p className="hidden md:block text-[10px] text-faint mt-3 leading-relaxed">
              快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · Alt+←/→ 切换集数
            </p>
            {isTv && <TvWatchHints />}

            {/* 一起看：进度同步（默认收起，点开才创建/加入房间） */}
            <div className="mt-3">
              <PartyPanel
                kind="video"
                currentMedia={partyMedia}
                getPosition={() => playerApiRef.current?.getCurrentTime() ?? 0}
                isPlaying={() => !partyVideoRef.current?.paused}
                applySync={(position, playing) => applyPartySync(position, playing)}
                compact
              />
            </div>
          </aside>
        </div>
      </main>

      {switchOpen && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          onClose={() => setSwitchOpen(false)}
        />
      )}
    </div>
  );
}

/** 集数按钮：激活时自动滚动进可视区（长剧列表） */
function EpisodeButton({ index, active, onClick }: { index: number; active: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      className={cn('btn btn-sm !px-1', active ? 'episode-active' : 'btn-ghost')}
      onClick={onClick}
    >
      {index + 1}
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

/** 首页按钮：直达首页，避免从外链进入时逐级 back */
function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}