'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { copyToClipboard } from '@/lib/clipboard';
import { Header } from '@/components/header';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
import dynamic from 'next/dynamic';
const Anime4KLayer = dynamic(() => import('@/components/anime4k-layer').then((m) => m.Anime4KLayer), {
  ssr: false,
});
const LivePlayer = dynamic(() => import('@/components/live-player').then((m) => m.LivePlayer), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" />
    </div>
  ),
});
import { LiveChannelList, type LiveChannelItem } from '@/components/live-channel-list';
import { LiveEpgPanel } from '@/components/live-epg-panel';
import { Spinner } from '@/components/states';
import { useAuth } from '@/components/auth';
import { allLiveSources, useAppStore } from '@/lib/store';
import { aggregateLiveChannels } from '@/lib/live-aggregate';
import { cleanChannelName } from '@/lib/live/categories';
import type { LiveChannel } from '@/lib/types';
import { cn } from '@/lib/utils';
import { isTvEnv } from '@/lib/tv-focus';
import { SmartImage } from '@/components/smart-image';

/**
 * 直播页：左侧播放器 + 频道信息 + 节目单；右侧频道侧栏。
 * 状态由 URL 驱动（?url=&name=&group=&tvgId=&epg=），支持频道深链与刷新保持。
 * 换台路径：侧栏点击、非 TV 端全局 ↑↓/Backspace、TV 端媒体键 ChannelUp/ChannelDown（或 PageUp/PageDown）、
 * 信息条与播放器控制条上一台/下一台按钮（全屏可用；TV 上 ↑↓ 专用于焦点空间导航）。
 * 移动端侧栏为底部抽屉（右下角 FAB 呼出，选中频道后自动收起）。
 */
export default function LivePage() {
  return (
    <Suspense>
      <LiveContent />
    </Suspense>
  );
}

function LiveContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  // 精确订阅所需字段：任何其他 store 变化（如测活写回）不应触发本组件重渲染
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);
  const liveEnvSources = useAppStore((s) => s.liveEnvSources);
  const liveSubscriptions = useAppStore((s) => s.liveSubscriptions);
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const { verified } = useAuth();
  const [copied, setCopied] = useState(false);
  // 移动端频道抽屉开合
  const [listOpen, setListOpen] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  /** 直播播放器底层 <video>：供画质增强层使用 */
  const [liveVideo, setLiveVideo] = useState<HTMLVideoElement | null>(null);
  /** WebGPU 不可用时降级（直播端不叠加 WebGL 层，直接回原画面） */
  const [liveEnhanceFallback, setLiveEnhanceFallback] = useState(false);
  const enhanceMode = useAppStore((s) => s.enhanceMode);
  /** 侧栏上报的筛选排序结果（键盘换台沿此列表顺序）；ref 存储，不触发重渲染 */
  const filteredRef = useRef<LiveChannelItem[]>([]);
  /** 当前频道镜像：selectChannel 内读取最近一次播放的频道，用于记录"上一个频道" */
  const currentChannelRef = useRef<LiveChannelItem | undefined>(undefined);
  /** 上一个频道：退格键/按钮一键切回（电视遥控器 back 键习惯） */
  const lastChannelRef = useRef<LiveChannelItem | null>(null);

  // 仅聚合已启用的直播源（设置 → 直播源中的勾选状态）
  const sources = useMemo(() => {
    const selected = new Set(liveSelectedUrls);
    return allLiveSources({ liveEnvSources, liveSubscriptions }).filter((s) => selected.has(s.url));
  }, [liveSelectedUrls, liveEnvSources, liveSubscriptions]);

  // 聚合全部直播源的 M3U 解析结果（单源失败不影响整体）
  const playlistsQuery = useQuery({
    queryKey: ['livePlaylists', sources.map((s) => s.url).join('|')],
    queryFn: async () => {
      const results = await Promise.allSettled(sources.map((s) => api.livePlaylist(s.url)));
      return sources.map((source, i) => ({ source, result: results[i] }));
    },
    enabled: verified && sources.length > 0,
    staleTime: 10 * 60_000,
  });

  // 央视频官方源（/api/live/cctv，服务端 5min 缓存）：独立于 IPTV 源拉取，
  // 未配置任何 IPTV 源也能看央视；失败时只回退 IPTV，不阻塞页面
  const cctvQuery = useQuery({
    queryKey: ['liveCctv'],
    queryFn: ({ signal }) => api.liveCctv(false, signal),
    enabled: verified,
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const { channels, groups, failedCount } = useMemo(() => {
    const okSources: { url: string; epg?: string; channels: LiveChannel[] }[] = [];
    let failed = 0;
    for (const { source, result } of playlistsQuery.data ?? []) {
      if (result.status !== 'fulfilled') {
        failed++;
        continue;
      }
      okSources.push({ url: source.url, epg: source.epg, channels: result.value.channels });
    }
    // 同名频道跨源合并：一条频道多线路候选，默认取首选线路
    const merged = aggregateLiveChannels(okSources);
    const list: LiveChannelItem[] = merged.map((ch) => ({
      id: ch.id,
      name: ch.name,
      url: ch.url,
      logo: ch.logo,
      group: ch.group,
      tvgId: ch.tvgId,
      epg: ch.epg,
      sourceUrl: ch.candidates[0]?.sourceUrl,
      candidates: ch.candidates,
    }));

    // —— 央视频官方源合并 ——
    // cleanName 相同的官方频道与 IPTV 频道合并为一条：官方多清晰度线路排前，
    // IPTV 同名频道降为候选线路（官方线路测活失败时自动回退）。
    // 版权受限（geo）/需登录（auth）或全部档位失败的官方频道不出条目，直接由 IPTV 承担。
    const cctvChannels = (cctvQuery.data?.channels ?? []).filter((ch) => ch.qualities.length > 0);
    const byClean = new Map<string, number>();
    list.forEach((c, i) => {
      const k = cleanChannelName(c.name);
      if (!byClean.has(k)) byClean.set(k, i);
    });
    const replaced = new Set<number>();
    const officialList: LiveChannelItem[] = [];
    for (const ch of cctvChannels) {
      const clean = cleanChannelName(ch.name);
      const idx = byClean.get(clean);
      const iptv = idx !== undefined && !replaced.has(idx) ? list[idx] : undefined;
      const q0 = ch.qualities[0];
      officialList.push({
        id: `cctv:${ch.id}`,
        name: ch.name,
        url: q0.url,
        logo: ch.logo ?? iptv?.logo,
        group: '央视',
        // 官方源不带节目单元数据：合并时继承 IPTV 同名频道的 tvgId/epg
        tvgId: iptv?.tvgId,
        epg: iptv?.epg,
        sourceUrl: '/api/live/cctv',
        candidates: [
          ...ch.qualities.map((q) => ({ sourceUrl: '/api/live/cctv', url: q.url })),
          ...(iptv?.candidates ?? []),
        ],
        cctvDefn: q0.defn,
        cctvStatus: ch.status,
        cctvQualities: ch.qualities,
      });
      if (idx !== undefined) replaced.add(idx);
    }
    const finalList = [...officialList, ...list.filter((_, i) => !replaced.has(i))];

    const groups = [
      ...new Set(finalList.map((c) => c.group).filter((g): g is string => Boolean(g))),
    ].sort((a, b) => a.localeCompare(b, 'zh'));
    return { channels: finalList, groups, failedCount: failed };
  }, [playlistsQuery.data, cctvQuery.data]);

  // 当前频道：优先取列表内完整对象（含台标），否则由 URL 参数重建
  const currentUrl = searchParams.get('url') || '';
  const currentChannel = useMemo(() => {
    const found = channels.find((c) => c.url === currentUrl);
    if (found) return found;
    if (!currentUrl) return undefined;
    return {
      id: searchParams.get('tvgId') || currentUrl,
      url: currentUrl,
      name: searchParams.get('name') || '未知频道',
      group: searchParams.get('group') || undefined,
      tvgId: searchParams.get('tvgId') || undefined,
      epg: searchParams.get('epg') || undefined,
    } as LiveChannelItem;
  }, [channels, currentUrl, searchParams]);

  // 官方央视频可用频道数（含 IPTV 侧无源时是否显示空态的判断）
  const cctvChannelsCount = cctvQuery.data?.channels.filter((c) => c.qualities.length > 0).length ?? 0;

  useEffect(() => {
    setLogoFailed(false);
  }, [currentChannel?.url]);
  useEffect(() => {
    currentChannelRef.current = currentChannel;
  }, [currentChannel]);


  const selectChannel = useCallback(
    (c: LiveChannelItem) => {
      const cur = currentChannelRef.current;
      if (cur && cur.url !== c.url) lastChannelRef.current = cur;
      const sp = new URLSearchParams({ url: c.url, name: c.name });
      if (c.group) sp.set('group', c.group);
      if (c.tvgId) sp.set('tvgId', c.tvgId);
      if (c.epg) sp.set('epg', c.epg);
      router.replace(`/live?${sp.toString()}`, { scroll: false });
      useAppStore.getState().addLiveRecent({
        url: c.url,
        name: c.name,
        logo: c.logo,
        group: c.group,
        tvgId: c.tvgId,
        epg: c.epg,
        sourceUrl: c.sourceUrl,
      });
      /**
       * ★ 懒测活（2026-12-16）：默认不预先探测。
       *
       * 1501 个频道全量测活要跑很久，而用户通常只看其中几个；所以只在
       * **真正点进这个频道**时探一次，结果写回 liveProbeResults ——
       * 频道列表随之显示它的可用性/延迟（已有徽标逻辑会自动用上）。
       * 已有结果就不再重复探测（TTL 由 store 侧统一判断）。
       */
      if (!useAppStore.getState().liveProbeResults[c.url]) {
        void (async () => {
          try {
            const res = await fetch('/api/live/probe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ urls: [c.url] }),
            });
            if (!res.ok) return;
            const data = (await res.json()) as {
              results?: {
                url: string;
                ok: boolean;
                ms?: number;
                level?: 'segment' | 'manifest' | 'head';
                error?: string;
                codec?: string;
                timedOut?: boolean;
                kbps?: number;
              }[];
            };
            const hit = (data.results || []).find((x) => x.url === c.url);
            if (!hit) return;
            useAppStore.getState().setLiveProbeResults({
              [c.url]: {
                ok: hit.ok,
                ms: hit.ms,
                level: hit.level,
                error: hit.error,
                codec: hit.codec,
                timedOut: hit.timedOut,
                kbps: hit.kbps,
                timestamp: Date.now(),
              },
            });
          } catch {
            /* 探测失败不影响播放 */
          }
        })();
      }
    },
    [router]
  );

  // —— 跨源自动选优：当前线路测活失败时，自动切到同频道下一条可用线路 ——
  const failoverTriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const ch = currentChannel;
    if (!ch || (ch.candidates?.length ?? 0) < 2) return;
    if (failoverTriedRef.current.has(ch.url)) return; // 该线路已尝试过，避免循环切换
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const urls = ch.candidates!.map((c) => c.url);
        const res = await fetch('/api/live/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls }),
        });
        if (!res.ok || !alive) return;
        const data = (await res.json()) as { results?: { url: string; ok: boolean; ms?: number }[] };
        const okList = (data.results || []).filter((r) => r.ok).sort((a, b) => (a.ms ?? 9e9) - (b.ms ?? 9e9));
        if (okList.length > 0 && okList[0].url !== ch.url && alive) {
          // 当前线路不可用（或不是最快的可用线路且当前线路失败）→ 自动切换
          const currentDead = !okList.some((r) => r.url === ch.url);
          if (currentDead) {
            failoverTriedRef.current.add(ch.url);
            const best = ch.candidates!.find((c) => c.url === okList[0].url);
            if (best) {
              selectChannel({ ...ch, url: best.url, sourceUrl: best.sourceUrl });
            }
          }
        }
      } catch {
        /* 测活失败静默忽略 */
      }
    }, 2500);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [currentChannel, selectChannel]);

  const handleFilteredChange = useCallback((list: LiveChannelItem[]) => {
    filteredRef.current = list;
  }, []);

  /** 沿侧栏当前筛选排序的列表顺序切上一台/下一台（循环） */
  const switchChannelByOffset = useCallback(
    (delta: 1 | -1) => {
      const list = filteredRef.current;
      if (list.length === 0) return;
      const nowUrl = new URLSearchParams(window.location.search).get('url') || '';
      const idx = list.findIndex((c) => c.url === nowUrl);
      const next =
        idx === -1 ? (delta === 1 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
      selectChannel(list[next]);
    },
    [selectChannel]
  );

  const goPrevChannel = useCallback(() => switchChannelByOffset(-1), [switchChannelByOffset]);
  const goNextChannel = useCallback(() => switchChannelByOffset(1), [switchChannelByOffset]);

  /** 切回上一个频道（Backspace / 信息条按钮） */
  const backToPrevChannel = useCallback(() => {
    const prev = lastChannelRef.current;
    if (!prev) return;
    lastChannelRef.current = null;
    selectChannel(prev);
  }, [selectChannel]);

  /**
   * 键盘换台。
   * - TV：↑↓ 是遥控器焦点导航键，由 tv-focus 的空间导航接管，这里绝不拦截；
   *   换台走媒体键 ChannelUp/ChannelDown（或 PageUp/PageDown），Backspace 交给 tv-focus 返回键路由；
   *   信息条上的「上一个频道」按钮（data-tv-focusable）同样可用 OK 键切回。
   * - 非 TV（桌面/手机浏览器）：保留原行为 ↑↓ 切台、Backspace 切回上一频道。
   * 输入框/频道列表内始终让位（列表聚焦时由列表内 ↑↓ 管理光标）。
   */
  useEffect(() => {
    const tv = isTvEnv();
    const channelKeys: Record<string, 1 | -1> = tv
      ? { ChannelUp: 1, ChannelDown: -1, PageUp: -1, PageDown: 1 }
      : { ArrowDown: 1, ArrowUp: -1 };
    const onKeyDown = (e: KeyboardEvent) => {
      const isBack = !tv && e.key === 'Backspace';
      const delta = channelKeys[e.key];
      if (!isBack && delta === undefined) return;
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.closest('[data-channel-list]')) return;
      }
      e.preventDefault();
      if (isBack) backToPrevChannel();
      else switchChannelByOffset(delta);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [switchChannelByOffset, backToPrevChannel]);

  const handleSelect = useCallback(
    (c: LiveChannelItem) => {
      selectChannel(c);
      // 移动端抽屉：选中即收起
      setListOpen(false);
    },
    [selectChannel]
  );

  if (!verified) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-faint text-sm">等待访问验证...</p>
        </div>
      </div>
    );
  }

  const logo = currentChannel?.logo;
  const isFavorite = currentChannel ? liveFavorites.includes(currentChannel.url) : false;

  return (
    <div className="min-h-screen flex flex-col">
      <Header showSearch />
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
          {/* 主栏：播放器 + 信息条 + 节目单 */}
          <div className="min-w-0">
            <div className="relative aspect-video bg-black rounded-lg overflow-hidden">
              {currentUrl ? (
                <LivePlayer
                  url={currentUrl}
                  title={currentChannel?.name || '直播'}
                  onPrevChannel={goPrevChannel}
                  onNextChannel={goNextChannel}
                  onVideoReady={setLiveVideo}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-black">
                  <span className="live-dot" />
                  <p className="text-white/60 text-sm">
                    {sources.length === 0 && cctvChannelsCount === 0
                      ? liveEnvSources.length + liveSubscriptions.length > 0
                        ? '所有直播源均已停用，请在设置中勾选启用'
                        : cctvQuery.isLoading
                          ? '频道列表加载中...'
                          : '请先在设置中添加直播源（M3U 订阅）'
                      : playlistsQuery.isLoading || cctvQuery.isLoading
                        ? '频道列表加载中...'
                        : '从右侧选择一个频道开始观看'}
                  </p>
                </div>
              )}
              {/* 画质增强（直播）：跟随设置里的「画质增强」档位。
                  直播流统一走同源代理，video 已设 crossOrigin，WebGPU 纹理上传可用。 */}
              {currentUrl && liveVideo && enhanceMode !== 'off' && (
                enhanceMode === 'anime4k' && !liveEnhanceFallback ? (
                  <Anime4KLayer
                    video={liveVideo}
                    strength="fast"
                    onStatus={(st) => {
                      if (!st.ok) setLiveEnhanceFallback(true);
                    }}
                  />
                ) : null
              )}
            </div>

            {/* 频道信息条 */}
            {currentChannel && (
              <div className="bg-surface-raised border border-line rounded-lg p-3 mt-3 flex items-center gap-3">
                <div className="w-10 h-10 shrink-0 rounded bg-chip flex items-center justify-center overflow-hidden">
                  {logo && !logoFailed ? (
                    <SmartImage
                      url={logo}
                      mode={imageProxyMode}
                      customProxy={customImageProxy}
                      alt=""
                      className="w-full h-full object-contain"
                      onExhausted={() => setLogoFailed(true)}
                    />
                  ) : (
                    <span className="text-xs text-faint">{currentChannel.name.slice(0, 1)}</span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="live-dot shrink-0" />
                    <h1 className="text-sm font-semibold text-content truncate">{currentChannel.name}</h1>
                    {currentChannel.group && (
                      <span className="tag bg-chip text-faint shrink-0">{currentChannel.group}</span>
                    )}
                  </div>
                  <p className="text-xs text-faint truncate mt-0.5">{currentChannel.url}</p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    className={cn(
                      'rounded-md p-2 transition-colors',
                      lastChannelRef.current
                        ? 'text-muted hover:text-accent hover:bg-hover'
                        : 'text-faint/40 cursor-default'
                    )}
                    data-tv-focusable
                    aria-label="上一个频道"
                    title={lastChannelRef.current ? `上一个频道：${lastChannelRef.current.name}（Backspace）` : '暂无上一个频道'}
                    onClick={backToPrevChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M9 15L4 10l5-5m-5 5h10.5a5.5 5.5 0 015.5 5.5V17"
                      />
                    </svg>
                  </button>
                  <button
                    data-tv-focusable
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="上一台"
                    title="上一台（TV：ChannelUp/PageUp；电脑：↑）"
                    onClick={goPrevChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11 19l-7-7 7-7m8 14l-7-7 7-7"
                      />
                    </svg>
                  </button>
                  <button
                    data-tv-focusable
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="下一台"
                    title="下一台（TV：ChannelDown/PageDown；电脑：↓）"
                    onClick={goNextChannel}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M13 5l7 7-7 7M5 5l7 7-7 7"
                      />
                    </svg>
                  </button>
                  <button
                    data-tv-focusable
                    className={cn(
                      'rounded-md p-2 transition-colors',
                      isFavorite ? 'text-warning' : 'text-muted hover:text-warning hover:bg-hover'
                    )}
                    aria-label={isFavorite ? '取消收藏' : '收藏'}
                    title={isFavorite ? '取消收藏' : '收藏'}
                    onClick={() => useAppStore.getState().toggleLiveFavorite(currentChannel.url)}
                  >
                    <svg
                      className="w-4 h-4"
                      fill={isFavorite ? 'currentColor' : 'none'}
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
                      />
                    </svg>
                  </button>
                  <button
                    data-tv-focusable
                    className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                    aria-label="复制播放地址"
                    title="复制播放地址"
                    onClick={async () => {
                      const ok = await copyToClipboard(currentChannel.url);
                      if (ok) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }
                    }}
                  >
                    {copied ? (
                      <span className="text-[10px] text-success">已复制</span>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h8a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3"
                        />
                      </svg>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* 跨源线路切换：同名频道多候选时可手选 */}
            {(currentChannel?.candidates?.length ?? 0) > 1 && (
              <section className="bg-surface-raised border border-line rounded-lg p-3 mt-3">
                <h2 className="text-sm font-semibold text-content mb-2.5">
                  线路
                  <span className="ml-1.5 text-xs font-normal text-content-secondary">
                    {currentChannel!.candidates!.length} 条（同名频道跨源聚合）
                  </span>
                </h2>
                <div className="flex flex-wrap gap-2">
                  {currentChannel!.candidates!.map((cand: { sourceUrl: string; url: string }, i: number) => {
                    const active = cand.url === currentUrl;
                    return (
                      <button
                        key={cand.url}
                        data-tv-focusable
                        onClick={() => selectChannel({ ...currentChannel!, url: cand.url, sourceUrl: cand.sourceUrl })}
                        className={cn(
                          'px-2.5 py-1 rounded-md text-xs border transition-colors',
                          active
                            ? 'border-accent text-accent bg-accent/10'
                            : 'border-line text-content-secondary hover:text-content hover:bg-hover'
                        )}
                        title={cand.url}
                      >
                        线路 {i + 1}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 节目单 */}
            {currentChannel && (
              <section className="bg-surface-raised border border-line rounded-lg p-3 mt-3">
                <h2 className="text-sm font-semibold text-content mb-2.5">节目单</h2>
                <LiveEpgPanel epgUrl={currentChannel.epg} tvgId={currentChannel.tvgId} />
              </section>
            )}
          </div>

          {/* 移动端抽屉遮罩 */}
          {listOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/50 lg:hidden"
              aria-hidden="true"
              onClick={() => setListOpen(false)}
            />
          )}

          {/* 侧栏：桌面常驻 sticky；移动端底部抽屉 */}
          <aside
            className={cn(
              'bg-surface-raised border border-line flex-col overflow-hidden',
              'fixed inset-x-0 bottom-0 z-40 h-[75vh] rounded-t-2xl shadow-2xl',
              listOpen ? 'flex' : 'hidden',
              'lg:sticky lg:top-20 lg:flex lg:h-[calc(100vh-6.5rem)] lg:rounded-xl lg:shadow-none'
            )}
          >
            {/* 抽屉把手栏（仅移动端） */}
            <div className="flex items-center justify-between px-3 pt-3 pb-1 shrink-0 lg:hidden">
              <span className="text-sm font-semibold text-content">频道列表</span>
              <button
                className="rounded-md p-1.5 text-muted hover:text-content hover:bg-hover transition-colors"
                aria-label="关闭频道列表"
                onClick={() => setListOpen(false)}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="flex-1 min-h-0 flex flex-col">
              {(playlistsQuery.isLoading || cctvQuery.isLoading) && channels.length === 0 ? (
                <div className="flex-1 flex items-center justify-center">
                  <Spinner size="lg" />
                </div>
              ) : (
                <LiveChannelList
                  channels={channels}
                  groups={groups}
                  currentUrl={currentUrl}
                  onSelect={handleSelect}
                  onFilteredChange={handleFilteredChange}
                />
              )}
              {(failedCount > 0 || sources.length === 0 || cctvQuery.isError) && (
                <p className="text-[10px] text-faint px-3 py-1.5 border-t border-line shrink-0">
                  {sources.length === 0 && cctvChannelsCount === 0
                    ? liveEnvSources.length + liveSubscriptions.length > 0
                      ? '所有直播源均已停用，请在设置中勾选启用'
                      : cctvQuery.isError
                        ? '央视频官方源暂不可用，请在设置 → 直播源中添加 M3U 订阅'
                        : '暂无直播源，请在设置 → 直播源中添加'
                    : `${failedCount > 0 ? `${failedCount} 个订阅拉取失败 · ` : ''}${cctvQuery.isError ? '央视频官方源拉取失败 · ' : ''}共 ${sources.length + (cctvQuery.isError ? 0 : 1)} 个已启用源`}
                </p>
              )}
            </div>
          </aside>
        </div>

        {/* 移动端呼出频道列表的悬浮按钮 */}
        {!listOpen && (channels.length > 0 || cctvQuery.isLoading) && (
          <button
            data-tv-focusable
            className="fixed bottom-4 right-4 z-30 flex items-center gap-1.5 rounded-full bg-accent px-4 py-2.5 text-sm text-on-accent shadow-lg lg:hidden"
            onClick={() => setListOpen(true)}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 6h16M4 12h16M4 18h16"
              />
            </svg>
            频道
          </button>
        )}
      </main>
    </div>
  );
}
