'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { Icon } from '@/components/icon';
import { LoadingState, EmptyState } from '@/components/states';
import type { PlayerSkipApi } from '@/components/player-shell';
import { AnimeDanmakuLayer, DEFAULT_DANMAKU_SETTINGS, loadDanmakuSettings, saveDanmakuSettings, type DanmakuSettings } from '@/components/anime-danmaku';
import { AnimeEnhanceLayer } from '@/components/anime-enhance-layer';
import { fetchAnimeDetail, resolveAnimeMedia, type AnimeDetailResult } from '@/lib/anime/api-client';
import type { EnhanceStrength } from '@/lib/anime/enhance';
import { upsertAnimeHistory } from '@/lib/db';
import { cn } from '@/lib/utils';

const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="flex h-[56.25vw] max-h-[70vh] w-full items-center justify-center">
      <LoadingState label="播放器加载中…" />
    </div>
  ),
});

/** 番剧播放页：/anime/play?source=&url=&title=&index=&name= */
export default function AnimePlayPage() {
  return (
    <Suspense>
      <AnimePlayContent />
    </Suspense>
  );
}

function AnimePlayContent() {
  const params = useSearchParams();
  const sourceKey = params.get('source') ?? '';
  const detailUrl = params.get('url') ?? '';
  const episodeUrl = params.get('ep') ?? '';
  const titleParam = params.get('title') ?? '';
  const indexParam = Number(params.get('index') ?? '0');

  const [detail, setDetail] = useState<AnimeDetailResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [index, setIndex] = useState(Number.isFinite(indexParam) ? indexParam : 0);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [enhanceOn, setEnhanceOn] = useState(false);
  const [strength, setStrength] = useState<EnhanceStrength>('light');
  const [danmaku, setDanmaku] = useState<DanmakuSettings>(DEFAULT_DANMAKU_SETTINGS);
  const [danmakuStatus, setDanmakuStatus] = useState<string | null>(null);
  /** 弹幕必须与真实播放时间同步：直接读 <video>，不依赖播放器 5s 节流的进度回调 */
  const [playback, setPlayback] = useState<{ time: number; playing: boolean }>({ time: 0, playing: false });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const playerApiRef = useRef<PlayerSkipApi | null>(null);

  // 弹幕设置持久化（默认关闭，低性能设备即使是老数据也强制关）
  useEffect(() => {
    const saved = loadDanmakuSettings();
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 0 : 0;
    setDanmaku(cores > 0 && cores <= 4 ? { ...saved, enabled: false } : saved);
  }, []);

  const updateDanmaku = useCallback((patch: Partial<DanmakuSettings>) => {
    setDanmaku((prev) => {
      const next = { ...prev, ...patch };
      saveDanmakuSettings(next);
      return next;
    });
  }, []);

  // 载入详情（用于选集与更多剧集）
  useEffect(() => {
    if (!sourceKey || !detailUrl) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchAnimeDetail(sourceKey, detailUrl, titleParam, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setDetail(data);
        if (data.error && !data.episodes?.length) setError(data.error);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '获取剧集失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [sourceKey, detailUrl, titleParam]);

  const episodes = useMemo(() => detail?.episodes ?? [], [detail]);
  const current = episodes[index];
  const playTarget = current?.url || episodeUrl;

  // 解析成可直接播放的媒体地址
  useEffect(() => {
    if (!playTarget) return;
    if (/\.(m3u8|mp4)(\?|$)/i.test(playTarget)) {
      setMediaUrl(playTarget);
      setMediaError(null);
      return;
    }
    const controller = new AbortController();
    setMediaLoading(true);
    setMediaError(null);
    resolveAnimeMedia(sourceKey, playTarget, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.playable && result.url) setMediaUrl(result.url);
        else {
          setMediaUrl(null);
          setMediaError(result.error ?? '该剧集暂时无法解析出播放地址');
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setMediaUrl(null);
        setMediaError(err instanceof Error ? err.message : '解析播放地址失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setMediaLoading(false);
      });
    return () => controller.abort();
  }, [playTarget, sourceKey]);

  // 记录观看进度
  const onTimeUpdate = useCallback(
    (position: number, duration: number) => {
      if (!detail || !current) return;
      void upsertAnimeHistory({
        sourceKey,
        sourceName: detail.sourceName,
        animeId: detail.url,
        title: detail.title,
        cover: detail.cover,
        detailUrl: detail.url,
        episodeIndex: current.index,
        episodeName: current.name,
        roadIndex: current.roadIndex,
        position,
        duration,
        totalEpisodes: episodes.length,
      });
    },
    [detail, current, sourceKey, episodes.length],
  );

  // 播放器 API → 拿到底层 <video>，交给画质增强与弹幕层
  const onPlayerApi = useCallback((api: PlayerSkipApi | null) => {
    playerApiRef.current = api;
    const found = stageRef.current?.querySelector('video') ?? document.querySelector('video');
    setVideo(found instanceof HTMLVideoElement ? found : null);
  }, []);

  /**
   * 弹幕时间轴：以真实 <video> 的 currentTime/paused 为准，500ms 轮询。
   * 播放器抛出的 onTimeUpdate 是 5s 节流的（为了省存储写入），拿它驱动弹幕会出现
   * 整段弹幕迟到几秒才倾泻；而弹幕层的跳变保护（>3s 清空）又会把这些迟到弹幕
   * 判成拖动而丢弃——结果是弹幕几乎不出。所以这里单独读真实播放头。
   * 暂停时停止轮询，避免白耗一个定时器。
   */
  useEffect(() => {
    if (!danmaku.enabled || !video) {
      setPlayback((prev) => (prev.playing ? { ...prev, playing: false } : prev));
      return;
    }
    const tick = () => {
      setPlayback((prev) => {
        const next = { time: video.currentTime, playing: !video.paused };
        // 同一秒内不重复 setState，避免每 500ms 触发一次弹幕层重算
        if (Math.abs(next.time - prev.time) < 0.4 && next.playing === prev.playing) return prev;
        return next;
      });
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [danmaku.enabled, video]);

  // 遥控器返回键：优先面板/返回列表
  const detailHref = '/anime?source=' + encodeURIComponent(sourceKey) + '&url=' + encodeURIComponent(detailUrl) + '&title=' + encodeURIComponent(titleParam);

  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-6xl flex-1 px-3 py-4 sm:px-4">
        <div className="mb-3 flex items-center gap-2 text-sm">
          <Link href={detailHref} className="inline-flex items-center gap-1 text-muted hover:text-accent" data-tv-focusable>
            <Icon name="undo" className="h-4 w-4" />
            返回详情
          </Link>
          <span className="text-faint">/</span>
          <span className="truncate font-medium text-content">{detail?.title ?? titleParam}</span>
          {current ? <span className="shrink-0 text-faint">{current.name}</span> : null}
        </div>

        <div ref={stageRef} className="relative overflow-hidden rounded-xl border border-line bg-black">
          {mediaUrl ? (
            <>
              <PlayerShell
                url={mediaUrl}
                title={(detail?.title ?? titleParam) + (current ? ' ' + current.name : '')}
                adFilter
                autoplayNext={false}
                autoSkipSegments={false}
                pendingStart={null}
                onPendingStart={() => {}}
                onPlayerApi={onPlayerApi}
                onTimeUpdate={onTimeUpdate}
                episodeKey={sourceKey + ':' + detailUrl + ':' + index}
                hasPrevEpisode={index > 0}
                hasNextEpisode={index < episodes.length - 1}
                onPrevEpisode={() => setIndex((i) => Math.max(0, i - 1))}
                onNextEpisode={() => setIndex((i) => Math.min(episodes.length - 1, i + 1))}
              />
              <AnimeDanmakuLayer
                title={detail?.title ?? titleParam}
                episode={current?.name ?? String(index + 1)}
                currentTime={playback.time}
                playing={playback.playing}
                settings={danmaku}
                onSettingsChange={updateDanmaku}
                onStatus={setDanmakuStatus}
              />
              <AnimeEnhanceLayer
                video={video}
                enabled={enhanceOn}
                strength={strength}
                onToggle={setEnhanceOn}
                onStrengthChange={setStrength}
              />
            </>
          ) : mediaLoading ? (
            <div className="flex h-[40vh] items-center justify-center">
              <LoadingState label="正在解析播放地址…" />
            </div>
          ) : mediaError ? (
            <div className="p-6">
              <EmptyState title="暂时无法播放这一集" description={mediaError + '，可以换个来源或换一集试试'} />
            </div>
          ) : (
            <div className="flex h-[40vh] items-center justify-center text-sm text-muted">正在准备播放器…</div>
          )}
        </div>

        {loading ? <div className="mt-4"><LoadingState label="加载剧集…" /></div> : null}
        {error ? (
          <p className="mt-3 rounded-lg border border-line bg-card px-3 py-2 text-sm text-muted">
            {error}
            <Link href="/anime" className="ml-2 text-accent hover:underline">返回番剧首页</Link>
          </p>
        ) : null}

        {episodes.length ? (
          <section className="mt-4 space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-content">选集（共 {episodes.length} 集）</h2>
              {danmakuStatus ? <span className="text-xs text-faint">{danmakuStatus}</span> : null}
            </div>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-6 lg:grid-cols-8">
              {episodes.map((episode, i) => (
                <button
                  key={episode.id + '-' + i}
                  type="button"
                  data-tv-focusable
                  onClick={() => setIndex(i)}
                  className={cn(
                    'truncate rounded-lg border px-2 py-2 text-xs transition-colors',
                    i === index
                      ? 'border-accent bg-accent/15 text-accent'
                      : 'border-line bg-card text-muted hover:border-accent/60 hover:text-content',
                  )}
                  title={episode.name}
                >
                  {episode.name || '第' + (i + 1) + '集'}
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter />
    </div>
  );
}
