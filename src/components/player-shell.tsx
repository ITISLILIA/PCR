'use client';

import { useEffect, useRef, useState } from 'react';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';
import { pickHlsMode } from '@/lib/hls-mode';

import { PlaybackRecovery, describeHlsError } from '@/lib/playback-recovery';
import { createHlsLoader } from '@/lib/hls-loader';
import {
  getVideoPrefetcher,
  getNextEpisodePrefetcher,
} from '@/lib/video-prefetcher';
import { loadCacheSettings } from '@/lib/video-cache';
import { formatTime } from '@/lib/utils';
import './player-cinema.css';
import { prefersTouchPointer } from '@/lib/touch-pointer';
import {
  findActiveSegment,
  findCrossedEnding,
  resolveSegments,
  SEGMENT_COLORS,
  SEGMENT_LABELS,
  type ResolvedSegment,
  type SkipMark,
  type SkipSegment,
} from '@/lib/skip-marks';
import {
  ART_DEFAULT_CONTROL_HIDE_MS,
  DESKTOP_CONTROL_HIDE_MS,
  TOUCH_CONTROL_HIDE_MS,
} from '@/lib/control-hide';
import { isTvEnv } from '@/lib/tv-focus';

/** 片段时间统一保留 1 位小数：与面板展示保持一致，避免浮点尾巴 */
const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * 播放器外壳：ArtPlayer + hls.js（旧版 player.js 的 React 化）。
 * 保留：广告分片过滤、自动连播回调、进度回调、快捷键、移动端长按倍速、错误恢复。
 * 移除：DOM 手工操作、watch.html 跳转链、localStorage 状态总线。
 *
 * 关键设计：ArtPlayer 实例只在挂载时创建一次，换集（url 变化）只「切换 HLS 源」
 * 而不销毁重建。否则在「网页全屏（页面全屏）」下整实例重建会丢失全屏上下文、
 * 重建 <video> 元素，触发「黑屏有声」的渲染竞态。
 */

/** 暴露给播放页的读取接口：「记录当前」需要比 5s 节流进度回调更精确的位置 */
export interface PlayerSkipApi {
  getCurrentTime(): number;
  getDuration(): number;
  /** 跳转到指定位置（「试跳」/标记片段起点用） */
  seek(seconds: number): void;
  /** 暂停播放：记录标记前先定格，避免点击到读取之间视频继续走 */
  pause(): void;
  /** 当前是否处于暂停状态 */
  isPaused(): boolean;
}

interface PlayerShellProps {
  url: string;
  title: string;
  adFilter: boolean;
  autoplayNext: boolean;
  /** 当前剧的跳过片段标记（父级按归一化剧名查好后传入，换集/换源不变） */
  skipMark?: SkipMark;
  /**
   * 自动跳过标记的片段：片头/中段跳到片段末尾，片尾（连续播放越过起点）结束本集。
   * 是否连播下一集仍由 autoplayNext 决定。
   */
  autoSkipSegments: boolean;
  /** 中段两步态的起点：由页面层持有，面板与快捷键共用同一份状态 */
  pendingStart: number | null;
  /** 更新中段起点；null 表示取消或已消费 */
  onPendingStart: (start: number | null) => void;
  /** 播放器创建/销毁时回调，供播放页读取精确播放位置 */
  onPlayerApi?: (api: PlayerSkipApi | null) => void;
  /** 快捷键（Shift+I/O/S/E）记录片段时回调，由父级做校验与写入 */
  onRecordSegment?: (segment: SkipSegment) => void;
  /** 剧集标识 `${source}:${vodId}:${episodeIndex}`（片段缓存按集淘汰的分组键） */
  episodeKey?: string;
  /** 下一集 m3u8 地址：当前集预取完成后预热下一集前 7 分钟 */
  nextUrl?: string;
  nextEpisodeKey?: string;
  /** 进度恢复：优先 URL position，其次查询该回调（返回 0 表示无记录） */
  getRestorePosition?: () => number | Promise<number>;
  onTimeUpdate?: (position: number, duration: number) => void;
  onEnded?: () => void;
  onPause?: (position: number, duration: number) => void;
  /**
   * 实测画质（视频高度，像素）。
   * 单码率 m3u8 / 直链的分辨率只能等解码后才知道，播放一次后回写缓存，
   * 下次搜索同一部剧就能直接显示画质，不必再探测。
   */
  onQuality?: (height: number) => void;
  /** 恢复策略判源不可用（重试耗尽/格式硬失败）时回调：父级弹出换源面板 */
  onRequestSwitchSource?: (reason: string) => void;
  /** 控制条上的上一集 / 下一集：不在播放器里也能切集，省得回到页面按钮 */
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
}

export function PlayerShell({
  url,
  title,
  adFilter,
  autoplayNext,
  skipMark,
  autoSkipSegments,
  pendingStart,
  onPendingStart,
  onPlayerApi,
  onRecordSegment,
  episodeKey,
  nextUrl,
  nextEpisodeKey,
  getRestorePosition,
  onTimeUpdate,
  onEnded,
  onPause,
  onQuality,
  onRequestSwitchSource,
  onPrevEpisode,
  onNextEpisode,
  hasPrevEpisode,
  hasNextEpisode,
}: PlayerShellProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const ambientRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  // TV 遥控器没有字母键/鼠标：额外挂两个可聚焦按钮（倍速/全屏），普通端保持原样
  const [isTv, setIsTv] = useState(false);
  const hlsRef = useRef<Hls | null>(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  // 起播前的品牌占位图（沿用旧版 nomedia 素材），实际开始播放后隐藏
  const [showPoster, setShowPoster] = useState(true);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 缓冲 / 点击反馈 / 进度条悬浮预览：三个纯视觉状态，全部由真实媒体事件驱动。
  // 不伪造预览帧：抓不到帧时只显示时间戳（跨域流画不进 canvas 是常态）。
  const [buffering, setBuffering] = useState(false);
  const [pulse, setPulse] = useState<{ kind: 'play' | 'pause'; id: number } | null>(null);
  const [preview, setPreview] = useState<{ left: number; time: number; dataUrl: string; hasFrame: boolean } | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // 影子 video 首次 hover 时还没加载完：先记下目标时间，等它能 seek 了再补画帧
  const pendingPreviewTimeRef = useRef<number | null>(null);

  // 始终持有最新 props/回调，避免重建播放器
  const propsRef = useRef({
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  });
  propsRef.current = {
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  };

  /** 上报实测画质：多次上报取大值由调用方决定，这里只管把拿到的高度传出去 */
  const reportQuality = (height: number) => {
    if (height > 0) propsRef.current.onQuality?.(height);
  };

  // 跨集共享、每次换集重置的播放链路状态
  // 媒体健康度：音频轨可播不代表视频轨正常（「黑屏但有声」的假死态）。
  // 仅当有分片真正进入 MSE buffer 后才视为恢复，错误遮罩才能被清除。
  const mediaHealthyRef = useRef(true);

  // —— tyjxbox 播放器 iframe 模式（小北 main 源）——
  /**
   * 服务端 /api/detail 对 jxvip6 解析失败的集数，直接生成小北真实的播放器地址：
   *   https://tyjxbox.bfmzdx.cn/?url=v2.<加密载荷>&v=<时间戳>
   * （载荷是 encryptApiPayload({url: 平台页})，与 videox 站点 buildMainPlayableUrl 一致。）
   * tyjxbox 页面自代 zwplayer/dashjs，按平台分流 xnxstd 家族解析 API，5 平台实测全部可出流。
   *
   * url 已是 tyjxbox 地址时渲染 iframe 播放层替代 HLS。
   * 代价：iframe 模式没有倍速/跳过片头等增强（对方播放器自理），进度上报不可用。
   */
  const isTyjxboxPlayerUrl = (u: string): boolean =>
    /^https:\/\/tyjxbox\.bfmzdx\.cn\/\?url=v2\./.test(u);
  const isIframeEpisode = isTyjxboxPlayerUrl(url);
  const iframeSrc = isIframeEpisode ? url : null;
  // 平台集的真实 <video>：iframe 里播，这里静默解析同一份地址只为拿时长（见下方 noteIframeDuration）。
  // 无画面、无声音、不自动播放，放 onPlayerApi 是为了让 watch 页的进度/跳过片尾逻辑照常工作。
  const iframeVideoRef = useRef<HTMLVideoElement | null>(null);
  /** iframe 平台集的容器：TV 上必须拿到焦点，遥控器按键才会进到官方播放器里 */
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const iframeDetachRef = useRef<(() => void) | null>(null);
  // 探测到的真实媒体地址（m3u8/blob）；有它就说明我们能自己播，可接管 iframe
  const iframeMediaUrlRef = useRef<string | null>(null);
  const [iframeTakeover, setIframeTakeover] = useState(false);
  const playbackStartedRef = useRef(false);
  // 起播阶段的 video 元素级错误允许自愈重试一次（重建 hls/MSE）
  const videoErrorRetryUsedRef = useRef(false);
  // 进度恢复每集只执行一次（MANIFEST_PARSED 可能因代理回退再次触发）
  const restoredRef = useRef(false);
  // 某些 HLS 源在 MANIFEST_PARSED 时 duration 仍未就绪，延迟到媒体元数据可用后恢复
  const restoreCleanupRef = useRef<(() => void) | null>(null);
  // timeupdate 续跑预取的游标：必须按集清零，否则会沿用上一集的时间戳推迟首次续跑
  const lastPrefetchEnsureRef = useRef(0);
  // setupHls 可能改走代理形式，video:error 重试要用最近一次的地址
  const currentMediaUrlRef = useRef(url);
  // 本集的恢复策略实例：跨直连/代理两级重建共享计数
  const recoveryRef = useRef<PlaybackRecovery | null>(null);
  // 自然播完标记，卸载时不回写进度（避免覆盖「已看完」记录）
  const endedRef = useRef(false);
  // 跳过片段：每集已处理的片段（按 type:start 去重），换集时重置（见 loadEpisode）
  const handledSegmentsRef = useRef<Set<string>>(new Set());
  // 被「撤销」过的片段：本集不再自动跳（否则撤回到片段内会被立刻再跳走），但仍保留提示按钮
  const suppressedAutoRef = useRef<Set<string>>(new Set());
  // 上一次 timeupdate 的位置：用于区分「连续播放越过片尾」与「拖动进度条」
  const lastSampleRef = useRef(0);
  // 跳过按钮提示；用 ref 比较，避免 timeupdate 每 250ms 触发重渲染
  const [skipPrompt, setSkipPrompt] = useState<ResolvedSegment | null>(null);
  const skipPromptRef = useRef<ResolvedSegment | null>(null);
  // 刚跳过的片段：给一个撤销窗口，误标导致跳掉正片时不必手动拖回去
  const [undoSkip, setUndoSkip] = useState<{ from: number; segment: ResolvedSegment } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showHint = (text: string) => {
    setHint(text);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(''), 2500);
  };

  // 与 watch 页一致：客户端判断，SSR 上先按非 TV 渲染，挂载后再补上遥控按钮
  useEffect(() => setIsTv(isTvEnv()), []);

  /**
   * ★ TV：iframe 平台集必须自动抢焦点（2026-12-16 遥控适配）。
   *
   * 现在 PCR 有两条播放路径：
   *   1) 直链 / HLS —— Artplayer + <video>，按键由我们自己处理，遥控全可控；
   *   2) 平台集 —— iframe 里跑对方官方播放器。
   * 第 2 条的关键约束：**iframe 只认自己的键盘事件**，外层页面既拿不到也转发不了。
   * 所以进到 iframe 模式后必须把焦点交给它，否则方向键/OK 全被 TvFocusRoot 的
   * 空间导航吞掉，用户看到的就是「播放器按什么都没反应」。
   * 换集时 iframe 会因 key 变化重建，这里同样重新抢一次。
   */
  useEffect(() => {
    if (!iframeSrc || !isTv) return;
    const el = iframeRef.current;
    if (!el) return;
    const grab = () => {
      const node = iframeRef.current;
      if (!node) return;
      try {
        node.focus({ preventScroll: true });
      } catch {
        /* 老内核不支持 preventScroll，忽略 */
      }
    };
    // 两次：首屏时 TvFocusRoot 会在 350ms 左右把焦点重置到第一个可聚焦元素，
    // 只抢一次会被它覆盖；800ms 那次是兜底。
    const t1 = setTimeout(grab, 300);
    const t2 = setTimeout(grab, 800);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [iframeSrc, isTv]);

  /**
   * TV 遥控器倍速：1 → 1.25 → 1.5 → 2 → 1。
   * 与移动端长按倍速（touchstart/touchend 捕获并恢复 originalRate）互不干扰：
   * 这里只改播放速度本身，并把 defaultPlaybackRate 同步到同一值，
   * 使已有的 video:ratechange 跨集保持机制继续生效（换集/代理重建不丢倍速）。
   */
  const cycleTvPlaybackRate = () => {
    const video = artRef.current?.video as HTMLVideoElement | undefined;
    if (!video) return;
    const rates = [1, 1.25, 1.5, 2];
    const idx = rates.findIndex((r) => Math.abs(video.playbackRate - r) < 0.01);
    const next = rates[(idx + 1) % rates.length];
    video.playbackRate = next;
    video.defaultPlaybackRate = next;
    showHint(`${next} 倍速`);
  };

  /** TV 遥控器全屏/退出全屏：复用 ArtPlayer 的 fullscreen 属性（等价于原 F 快捷键） */
  const toggleTvFullscreen = () => {
    const art = artRef.current;
    if (!art) return;
    art.fullscreen = !art.fullscreen;
    showHint(art.fullscreen ? '已进入全屏' : '已退出全屏');
  };

  // 片段缓存开启时调大 hls.js 自身缓冲，缓冲之外的空窗由预取器补齐
  const buildHlsConfig = (): Partial<HlsConfig> => {
    const p = propsRef.current;
    const cacheSettings = loadCacheSettings();
    const cacheEnabled = cacheSettings.enabled && !!p.episodeKey;
    return {
      debug: false,
      enableWorker: true,
      backBufferLength: 90,
      maxBufferLength: cacheEnabled ? 120 : 30,
      maxMaxBufferLength: cacheEnabled ? 600 : 60,
      maxBufferSize: (cacheEnabled ? 90 : 30) * 1000 * 1000,
      maxBufferHole: 0.5,
      fragLoadingMaxRetry: 6,
      fragLoadingRetryDelay: 1000,
      manifestLoadingMaxRetry: 3,
      manifestLoadingRetryDelay: 1000,
      startLevel: -1,
      abrEwmaDefaultEstimate: 500_000,
      appendErrorMaxRetry: 5,
      // 组合 loader：广告过滤（blockAd 随设置）+ 片段缓存命中（cacheEnabled）
      loader: createHlsLoader(Hls, { blockAd: p.adFilter }) as unknown as HlsConfig['loader'],
    };
  };

  // 当前集预取（episodeKey 缺省 = 关闭，见 ensure 内部 settings.enabled 判断）
  const ensurePrefetch = (mediaUrl: string, currentTime: number, horizonSeconds?: number) => {
    const p = propsRef.current;
    if (!p.episodeKey) return;
    getVideoPrefetcher().ensure({
      m3u8Url: mediaUrl,
      currentTime,
      episodeKey: p.episodeKey,
      horizonSeconds,
      onProgress: (stats) => {
        // 当前集预取完成且存在下一集：用独立预取器预热下一集前 7 分钟
        if (stats.state === 'done' && p.nextUrl && p.nextEpisodeKey) {
          getNextEpisodePrefetcher().ensure({
            m3u8Url: p.nextUrl,
            currentTime: 0,
            episodeKey: p.nextEpisodeKey,
            horizonSeconds: 420,
          });
        }
      },
    });
  };

  /** 切换提示状态；值相同直接返回，避免 timeupdate 高频 setState */
  const updateSkipPrompt = (next: ResolvedSegment | null) => {
    const prev = skipPromptRef.current;
    const same =
      prev === next ||
      (prev !== null &&
        next !== null &&
        prev.type === next.type &&
        prev.start === next.start &&
        prev.end === next.end);
    if (same) return;
    skipPromptRef.current = next;
    setSkipPrompt(next);
  };

  /** 片段去重键：按类型 + 起点，同一集内每段只处理一次 */
  const segmentKey = (s: ResolvedSegment) => `${s.type}:${s.start}`;

  /** 进度条区间可视化：在进度条轨道叠加半透明色带（颜色与面板图例共用 SEGMENT_COLORS） */
  const renderSkipMarks = () => {
    const art = artRef.current;
    const progress = art?.template.$progress;
    if (!progress) return;
    progress.querySelectorAll('[data-skip-segment]').forEach((el: Element) => el.remove());
    const duration = art.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const segments = resolveSegments(propsRef.current.skipMark, duration);
    for (const seg of segments) {
      const el = document.createElement('div');
      el.dataset.skipSegment = '1';
      el.title = `跳过${SEGMENT_LABELS[seg.type]}`;
      const left = (seg.start / duration) * 100;
      const width = Math.max(0.4, ((seg.end - seg.start) / duration) * 100);
      el.style.cssText = `position:absolute;left:${left}%;width:${width}%;top:0;bottom:0;background:${SEGMENT_COLORS[seg.type]};pointer-events:none;`;
      progress.appendChild(el);
    }
  };

  /**
   * 跳到片段末尾并续跑预取；同步 lastSampleRef，避免下一拍被误判为「连续越过片尾」。
   * 返回是否成功：媒体未就绪导致赋值失败时返回 false，调用方不置已处理标记，
   * 下一次 timeupdate 会重新判定（保证「可重试」）。
   */
  const skipTo = (seconds: number): boolean => {
    const art = artRef.current;
    if (!art || !Number.isFinite(seconds) || seconds < 0) return false;
    try {
      art.currentTime = seconds;
    } catch {
      return false;
    }
    lastSampleRef.current = seconds;
    ensurePrefetch(currentMediaUrlRef.current, seconds);
    return true;
  };

  /** 记录一次跳过（跳转前的位置）：给 12s 撤销窗口，误标导致跳掉正片时不用手动拖回去 */
  const rememberSkip = (from: number, segment: ResolvedSegment) => {
    setUndoSkip({ from, segment });
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => setUndoSkip(null), 12_000);
  };

  const undoLastSkip = () => {
    const last = undoSkip;
    if (!last) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    // 撤销后把片段从「已处理」移除（按钮会重新出现），同时本集不再自动跳它：
    // 否则回到片段内会被下一次 timeupdate 立刻再跳走，形成"撤销→又被跳过"的死循环
    handledSegmentsRef.current.delete(segmentKey(last.segment));
    suppressedAutoRef.current.add(segmentKey(last.segment));
    skipTo(last.from);
    setUndoSkip(null);
    showHint('已撤回跳过');
  };

  /**
   * 跳过片尾：与自然播完共用 onEnded 链路（清进度 + 依 autoplayNext 连播下一集）。
   * endedRef 置 true 同时阻止 video:ended 重复回调，也避免卸载时把片尾进度回写。
   */
  const finishBySkip = (ending?: ResolvedSegment) => {
    const art = artRef.current;
    if (ending) handledSegmentsRef.current.add(segmentKey(ending));
    endedRef.current = true;
    updateSkipPrompt(null);
    setUndoSkip(null);
    try {
      art?.pause();
    } catch {
      /* 忽略 */
    }
    showHint('已跳过片尾');
    propsRef.current.onEnded?.();
  };

  /**
   * 初始化/切换 HLS。allowProxyFallback：直连致命网络错误（CORS/防盗链/分片被拒）时，
   * 自动改走同源 cookie 鉴权的 /api/proxy 重试一次。
   * 注意：不销毁 ArtPlayer，只销毁并重建 hls，从而保留网页全屏等播放器状态。
   */
  const setupHls = (video: HTMLVideoElement, mediaUrl: string, allowProxyFallback: boolean) => {
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    currentMediaUrlRef.current = mediaUrl;

    /**
     * 不发 Referer：不少采集站 CDN 有防盗链 WAF，看到陌生 Referer 直接回 444
     * （实测 vv.jisuzyv.com / play.hhuus.com 就是这种）。不带 Referer 时普遍放行。
     * APK 里的 ExoPlayer 本来也不发 Referer，网页端对齐它能少掉一大类
     * 「有的源能播、有的源播不了」的随机差异。
     * 用 setAttribute 而不是属性赋值：TS 的 HTMLVideoElement 类型里没有
     * referrerPolicy（只有 iframe 有），但浏览器对 media 元素支持这个属性。
     */
    video.setAttribute('referrerpolicy', 'no-referrer');

    let restoreInFlight = false;
    const restoreAndStart = async () => {
      if (restoredRef.current || restoreInFlight) return;

      // MANIFEST_PARSED 早于 loadedmetadata 的 HLS 源很常见；没有有效时长时
      // 先不消费 restoredRef，等 loadedmetadata/durationchange 后再重试。
      const duration = artRef.current?.duration || video.duration || 0;
      if (!Number.isFinite(duration) || duration <= 0) return;

      restoreInFlight = true;
      try {
        const saved = (await propsRef.current.getRestorePosition?.()) ?? 0;
        const currentDuration = artRef.current?.duration || video.duration || duration;
        let prefetchAnchor = video.currentTime;
        if (saved > 10 && Number.isFinite(currentDuration) && saved < currentDuration - 2) {
          if (artRef.current) artRef.current.currentTime = saved;
          prefetchAnchor = saved;
          showHint(`已从 ${formatTime(saved)} 继续播放`);
        }
        restoredRef.current = true;
        restoreCleanupRef.current?.();
        restoreCleanupRef.current = null;
        ensurePrefetch(mediaUrl, prefetchAnchor);
        video.play().catch(() => {});
      } catch {
        // IndexedDB 读取失败时不阻塞播放，后续事件仍可再次尝试恢复。
      } finally {
        restoreInFlight = false;
      }
    };

    const restoreEvents = ['loadedmetadata', 'durationchange', 'canplay'] as const;
    const onRestoreEvent = () => { void restoreAndStart(); };
    restoreEvents.forEach((event) => video.addEventListener(event, onRestoreEvent));
    restoreCleanupRef.current = () => {
      restoreEvents.forEach((event) => video.removeEventListener(event, onRestoreEvent));
    };

    /**
     * 原生 HLS 播放（iOS Safari 专用）。
     *
     * 两处与 hls.js 路径的差别：
     * 1) 必须摘掉 crossOrigin —— moreVideoAttr 设了 anonymous，那会强制 CORS，
     *    而采集站的 m3u8 普遍没有 Access-Control-Allow-Origin，加了就加载失败；
     * 2) 没有 hls.js 的恢复机制，失败时只能「直连→代理重试一次 → 弹换源面板」。
     */
    const setupNativeHls = (v: HTMLVideoElement, url: string) => {
      /**
       * 摘掉 crossOrigin 是关键：media 元素在**没有** crossorigin 属性时，
       * 请求属于 no-cors，WebKit 自己拉 m3u8 与分片、不经过 fetch ——
       * **因此不受 CORS 限制**，也不需要 /api/proxy 中转。
       * 这正是「视频数据不经过服务器」能成立的原因。
       */
      v.removeAttribute('crossorigin');
      const onError = () => {
        const code = v.error?.code;
        /**
         * 原生路径**故意不回落 /api/proxy**：代理会让整集流量过服务器，
         * 与「视频不经过服务器」的目标冲突。这里只报错并引导换源
         * （换源面板测速后会自动切到能直连的源）。
         */
        setError('视频加载失败' + (code ? '（错误码 ' + code + '）' : ''));
        propsRef.current.onRequestSwitchSource?.('原生 HLS 加载失败，请换源');
      };
      v.addEventListener('error', onError);
      const prevCleanup = restoreCleanupRef.current;
      restoreCleanupRef.current = () => {
        prevCleanup?.();
        v.removeEventListener('error', onError);
      };
      v.src = url;
      v.load();
      // 元数据若已就绪（同一元素复用），直接尝试恢复进度
      void restoreAndStart();
    };

    /**
     * iPhone Safari 没有 MediaSource（MSE），hls.js 的 attachMedia 根本挂不上，
     * m3u8 直接播不了。这类浏览器改走**原生 HLS**：把 m3u8 交给 video.src，
     * Safari 自己解析。桌面 Chrome / 安卓 / 桌面 Safari 都支持 MSE，仍走 hls.js
     * （倍速微调、预取、换源恢复那些增强只有 hls.js 路径有）。
     */
    const mode = pickHlsMode(Hls.isSupported(), video.canPlayType('application/vnd.apple.mpegurl'));
    if (mode === 'native') {
      setupNativeHls(video, mediaUrl);
      return;
    }
    if (mode === 'unsupported') {
      setError('当前浏览器不支持 HLS 播放，请换用其他浏览器');
      return;
    }

    const hls = new Hls(buildHlsConfig());
    hlsRef.current = hls;
    hls.loadSource(mediaUrl);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      recoveryRef.current?.markHealthy();
      // master playlist 的档位高度：多码率源在这里就能拿到上限
      const heights = hls.levels
        .map((level) => level.height)
        .filter((h): h is number => typeof h === 'number' && h > 0);
      if (heights.length > 0) reportQuality(Math.max(...heights));
      // 进度恢复改由 restoreAndStart 处理：duration 未就绪时不消费标记，挂事件重试
      void restoreAndStart();
    });
    // 播放链路恢复（FRAG_LOADED / MANIFEST_PARSED）：静默窗外清零连续失败计数
    hls.on(Hls.Events.FRAG_LOADED, () => recoveryRef.current?.markHealthy());
    // 单码率源在 MANIFEST 阶段拿不到 height（清单尚未解析），这里补一次。
    // 注意 data.level 是档位下标，分辨率在 levelInfo 上
    hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
      const height = data.levelInfo?.height;
      if (typeof height === 'number') reportQuality(height);
    });
    // 分片真正进入 MSE buffer 才算媒体恢复：此时视频轨可渲染，错误态可解除
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      mediaHealthyRef.current = true;
    });

    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;
      const recovery = recoveryRef.current;
      if (!recovery) return;
      const decision = recovery.onFatal(data.type, data.details);
      switch (decision.action) {
        case 'ignore':
          break;
        case 'retry': {
          // 前两次重试保留直连；达到退避阈值或清单级错误时升级为代理形式
          // （同源 cookie 鉴权，规避 CORS/防盗链/分片被拒）
          if (
            allowProxyFallback &&
            !mediaUrl.startsWith('/api/proxy') &&
            (decision.attempt >= 2 || data.details === 'manifestLoadError')
          ) {
            showHint('直连失败，改用代理重试...');
            setupHls(video, `/api/proxy?url=${encodeURIComponent(mediaUrl)}`, false);
            return;
          }
          showHint(`${decision.reason}（第 ${decision.attempt} 次）...`);
          recovery.schedule(decision.delayMs, () => hls.startLoad());
          break;
        }
        case 'recover-media': {
          showHint(`${decision.reason}（第 ${decision.attempt} 次）...`);
          if (decision.swapAudio) hls.swapAudioCodec?.();
          hls.recoverMediaError();
          break;
        }
        case 'switch-source': {
          // 播放中失败：提示 + 弹换源面板（父级未提供回调时同样 setError）。
          // 起播失败：同样弹面板 —— 面板测速后若当前源确实不可用会「自动切换到最快可用源」，
          // 用户不用手动挨个试源；面板同时保留手动选择能力，覆盖自动切换没命中的场景。
          const message = `${describeHlsError(data.type, data.details)}：${decision.reason}`;
          if (propsRef.current.onRequestSwitchSource) {
            if (playbackStartedRef.current) showHint(message);
            else setError(`视频加载失败，${message}，正在尝试切换其他视频源…`);
            propsRef.current.onRequestSwitchSource(decision.reason);
          } else {
            setError(`视频加载失败，${message}，请尝试其他视频源`);
          }
          break;
        }
      }
    });
  };

  /** 换集：重置每集状态并切换到新 HLS 源（不重建 ArtPlayer）。 */
  const loadEpisode = (targetUrl: string) => {
    if (!targetUrl) return;
    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    lastPrefetchEnsureRef.current = 0;
    // 跳过片段按集重置：上一集已处理过不意味新一集也处理过
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;
    endedRef.current = false;
    updateSkipPrompt(null);
    setUndoSkip(null);
    recoveryRef.current = new PlaybackRecovery();
    // 换集时清掉上一集的预取窗口，避免带宽被旧集占用
    getVideoPrefetcher().stop();
    setError('');
    setShowPoster(true);
    const art = artRef.current;
    if (!art) return;
    setupHls(art.video, targetUrl, true);
  };

  // —— 创建播放器（仅一次，挂载即创建） ——
  useEffect(() => {
    // 平台集走 iframe，容器 <div> 根本不在 DOM 里：此时不建 Artplayer（原先靠 ref 为空兜底，
    // 但那个判断会随渲染顺序偶尔为真，明确用地址判定更稳）。
    if (isTyjxboxPlayerUrl(propsRef.current.url)) return;
    if (!containerRef.current || !propsRef.current.url) return;
    // 接管后的地址是探测出来的真实清单，不是 props 里的 tyjxbox 页面地址
    const initialUrl = iframeTakeover ? iframeMediaUrlRef.current || propsRef.current.url : propsRef.current.url;
    // ArtPlayer 默认 3 秒才隐藏控制栏；桌面失去鼠标悬停后缩短为 0.8 秒。
    // 触屏没有 hover，自动隐藏会让按钮来不及点（issue #937）：改为常驻，
    // 由「点按视频 toggle」收起。CONTROL_HIDE_TIME 是 static，创建后修改立即生效。
    // 触屏与桌面统一「活动显示 + 定时隐藏」：常驻控制栏会遮住画面下半部
    //（真机反馈 m07968），且 WebView 点按 toggle 事件常被自绘层吞掉导致永不收起。
    // 触屏用更长的 3.5s 隐藏时间，点按钮依然来得及。
    const touchPointer = prefersTouchPointer();
    Artplayer.CONTROL_HIDE_TIME = touchPointer ? TOUCH_CONTROL_HIDE_MS : DESKTOP_CONTROL_HIDE_MS;

    // 初始化每集状态
    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    recoveryRef.current = new PlaybackRecovery();
    endedRef.current = false;
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;

    let lastSave = 0;

    const art = new Artplayer({
      container: containerRef.current,
      url: initialUrl,
      type: 'm3u8',
      volume: 0.8,
      autoplay: true,
      pip: true,
      autoMini: true,
      screenshot: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      fullscreen: true,
      fullscreenWeb: true,
      miniProgressBar: true,
      mutex: true,
      backdrop: true,
      playsInline: true,
      airplay: true,
      hotkey: false,
      theme: '#C8A96A',
      lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
      moreVideoAttr: { crossOrigin: 'anonymous', playsInline: true },
      // 上/下集放在播放键右侧：换集是看剧最高频的动作，不该让用户滚回页面下方找按钮
      controls: [
        {
          name: 'prev-episode',
          index: 11,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 6h2v12H6V6zm3.5 6l8.5 6V6l-8.5 6z"/></svg>',
          tooltip: '上一集 (Alt+←)',
          click: () => {
            if (propsRef.current.hasPrevEpisode) propsRef.current.onPrevEpisode?.();
          },
        },
        {
          name: 'next-episode',
          index: 12,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
          tooltip: '下一集 (Alt+→)',
          click: () => {
            if (propsRef.current.hasNextEpisode) propsRef.current.onNextEpisode?.();
          },
        },
      ],
      customType: {
        m3u8: (video: HTMLVideoElement, mediaUrl: string) => {
          setupHls(video, mediaUrl, true);
        },
      },
    });
    artRef.current = art;

    // 进度条区间可视化：初始渲染一次，换集 duration 变化时重绘
    renderSkipMarks();
    art.on('video:durationchange', renderSkipMarks);
    // 全屏切换 / 播放器尺寸变化会重建控件，色带随之被清掉，这里补一次重绘
    art.on('fullscreen', renderSkipMarks);
    art.on('fullscreenWeb', renderSkipMarks);
    art.on('resize', renderSkipMarks);

    /**
     * 倍速跨集保持（issue #955）。
     *
     * 换源会让媒体元素重新走一遍 load 算法，而该算法只动一个播放属性：
     * `playbackRate = defaultPlaybackRate`。所以只要让 defaultPlaybackRate 始终
     * 等于用户选的倍速，这次「归位」就变成空操作——而且一次覆盖全部重载路径：
     * 换集、直连失败转代理、video:error 重建，以及 hls.js 内部
     * recoverMediaError 的 detach/attach（那条路径不经过 setupHls，只在
     * loadEpisode 里补写 playbackRate 是够不着的）。
     *
     * 判断依据：归位时新值必然等于 defaultPlaybackRate，跳过即可。必须跳过——
     * 归位确实会派发 ratechange，无差别同步会把默认值自己写成 1，机制当场失效。
     */
    art.on('video:ratechange', () => {
      const video = art.video;
      if (video && video.playbackRate !== video.defaultPlaybackRate) {
        video.defaultPlaybackRate = video.playbackRate;
      }
    });

    // 播放页「记录当前」需要精确时间：不能依赖 5s 节流的 onTimeUpdate
    propsRef.current.onPlayerApi?.({
      getCurrentTime: () => {
        const current = artRef.current?.currentTime;
        return typeof current === 'number' && Number.isFinite(current) ? current : 0;
      },
      getDuration: () => {
        const duration = artRef.current?.duration;
        return typeof duration === 'number' && Number.isFinite(duration) ? duration : 0;
      },
      seek: (seconds) => {
        if (!Number.isFinite(seconds) || seconds < 0) return;
        try {
          artRef.current.currentTime = seconds;
        } catch {
          /* 忽略 */
        }
      },
      pause: () => {
        try {
          artRef.current?.pause();
        } catch {
          /* 忽略 */
        }
      },
      isPaused: () => artRef.current?.video?.paused ?? true,
    });

    /**
     * 读解码后的真实分辨率。
     * 单码率 m3u8 / mp4 直链的清单里没有画质字段，服务端无论如何探测不到，
     * 只有 video 元素的 videoHeight 是真的——这是「播放一次即记住画质」链路的唯一数据源。
     * loadedmetadata 在部分浏览器上 videoHeight 仍为 0，因此 resize / canplay / playing
     * 各补一次机会，不能只赌单一事件时机。
     */
    const reportVideoHeight = () => {
      const height = art.video?.videoHeight;
      if (typeof height === 'number' && height > 0) reportQuality(height);
    };
    art.on('video:loadedmetadata', reportVideoHeight);
    art.on('video:canplay', reportVideoHeight);
    // resize 不在 ArtPlayer 的视频事件转发表里，直接挂原生事件
    art.video?.addEventListener('resize', reportVideoHeight);

    art.on('video:loadedmetadata', () => {
      // ArtPlayer 运行时支持 title 选项（类型定义未覆盖），用于界面标题展示
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (art as any).title = propsRef.current.title;
      } catch { /* 忽略 */ }
    });

    art.on('video:playing', () => {
      playbackStartedRef.current = true;
      setShowPoster(false);
      // 仅在媒体真正恢复（有分片进入 buffer）后清错误遮罩：
      // 否则「视频轨挂了、音频轨先播出来」时会清掉遮罩，留下黑屏假死态
      if (mediaHealthyRef.current) setError('');
      reportVideoHeight();
    });
    art.on('video:error', () => {
      mediaHealthyRef.current = false;
      // 起播阶段的 video 元素级错误（MSE/解码偶发失败）：重建一次播放链路自愈，
      // 而不是直接钉死错误遮罩——重建后视频轨重新 append，黑屏有声即可解除
      if (!playbackStartedRef.current && !videoErrorRetryUsedRef.current) {
        videoErrorRetryUsedRef.current = true;
        showHint('播放异常，正在重试...');
        setupHls(art.video, currentMediaUrlRef.current, true);
        return;
      }
      setError('视频播放失败，请尝试其他视频源');
    });
    art.on('video:timeupdate', () => {
      const now = Date.now();
      if (now - lastSave > 5000) {
        lastSave = now;
        propsRef.current.onTimeUpdate?.(art.currentTime, art.duration);
      }
      // 每 30s 续跑一次前向预取窗口（ensure 幂等，窗口未覆盖足够余量才会重建）
      if (now - lastPrefetchEnsureRef.current > 30_000) {
        lastPrefetchEnsureRef.current = now;
        // 用 currentMediaUrlRef（代理回退后的实际地址）：否则预取的 key 与
        // loader 读取的 key 不一致，缓存永不命中且直连 fetch 白耗流量
        ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      }

      // —— 跳过片段判定 ——
      const p = propsRef.current;
      const current = art.currentTime;
      const duration = art.duration;
      const previous = lastSampleRef.current;
      lastSampleRef.current = current;
      const segments = resolveSegments(p.skipMark, duration);

      // 结尾片段：只认连续播放越过起点；拖动进度条、刚写入标记、进度恢复造成的大跳变
      // 都不自动结束，只显示按钮由用户决定。是否结束由合并后的 autoSkipSegments 控制
      // （片头/中段跳段，片尾结束本集，是否连播下一集仍看 autoplayNext）。
      if (
        p.autoSkipSegments &&
        restoredRef.current &&
        playbackStartedRef.current &&
        findCrossedEnding(segments, previous, current)
      ) {
        const ending = segments.find(
          (s) => s.type === 'ending' && previous < s.start && current >= s.start
        );
        finishBySkip(ending);
        return;
      }

      // 片头/中段片段：命中则自动跳到末尾（同一类操作，共用 autoSkipSegments 开关）；
      // 已处理过的片段本集不再反复拉扯。
      const active = findActiveSegment(segments, current);
      if (
        active &&
        active.type !== 'ending' &&
        p.autoSkipSegments &&
        !handledSegmentsRef.current.has(segmentKey(active)) &&
        !suppressedAutoRef.current.has(segmentKey(active)) &&
        restoredRef.current &&
        playbackStartedRef.current
      ) {
        if (skipTo(active.end)) {
          handledSegmentsRef.current.add(segmentKey(active));
          rememberSkip(current, active);
          showHint(active.type === 'opening' ? '已跳过片头' : '已跳过中段');
        }
      }

      // 按钮提示：当前落在某个未处理片段内（结尾片段显示「跳过片尾」）
      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:seeked', () => {
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      // seek 是用户主动行为：拉平采样基准，避免下一拍被误判为「连续越过片尾」。
      // 暂停中 seek 不会触发 timeupdate，这里也同步刷新按钮的显隐。
      const current = art.currentTime;
      lastSampleRef.current = current;
      const segments = resolveSegments(propsRef.current.skipMark, art.duration);
      const active = findActiveSegment(segments, current);
      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:pause', () => {
      // 跳过片尾会主动 pause：此时已按「看完」处理，不能再把片尾位置写回进度
      if (!endedRef.current) propsRef.current.onPause?.(art.currentTime, art.duration);
      // 暂停 = 预取黄金窗口：解除限速并无限铺满整集（用户主动行为，带宽占用可接受）
      // waiting 触发的限速在此解除，否则黄金窗口会被 500ms 轮询冻结
      getVideoPrefetcher().setThrottled(false);
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime, 0);
    });
    art.on('video:waiting', () => {
      // 卡顿：预取临时让出带宽给播放
      getVideoPrefetcher().setThrottled(true);
      setBuffering(true);
    });
    art.on('video:canplay', () => setBuffering(false));
    art.on('video:play', () => setBuffering(false));
    art.on('video:playing', () => {
      getVideoPrefetcher().setThrottled(false);
      setBuffering(false);
    });
    // 主动暂停不是缓冲：不能让环形指示一直转
    art.on('video:pause', () => setBuffering(false));
    art.on('video:ended', () => {
      // finishBySkip 已经手动走过结束链路：这里不能重复触发 onEnded
      if (endedRef.current) return;
      endedRef.current = true;
      updateSkipPrompt(null);
      propsRef.current.onEnded?.();
    });

    // —— 键盘快捷键（旧版 hotkey:false + 自定义逻辑的移植） ——
    const shortcuts = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // 输入框或按钮获得焦点时不劫持按键：否则空格会吞掉按钮的默认激活
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.closest('button')) return;
      const current = artRef.current;
      if (!current) return;
      if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); return; } // 由父层处理集数切换
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); return; }
      switch (e.key) {
        case 'ArrowLeft':
          if (current.currentTime > 5) { current.currentTime -= 5; showHint('快退 5s'); e.preventDefault(); }
          break;
        case 'ArrowRight':
          if (current.duration - current.currentTime > 5) { current.currentTime += 5; showHint('快进 5s'); e.preventDefault(); }
          break;
        case 'ArrowUp':
          if (current.volume < 1) { current.volume = Math.min(1, current.volume + 0.1); showHint(`音量 ${Math.round(current.volume * 100)}%`); e.preventDefault(); }
          break;
        case 'ArrowDown':
          if (current.volume > 0) { current.volume = Math.max(0, current.volume - 0.1); showHint(`音量 ${Math.round(current.volume * 100)}%`); e.preventDefault(); }
          break;
        case ' ':
          current.toggle(); showHint('播放/暂停'); e.preventDefault();
          break;
        case 'f': case 'F':
          current.fullscreen = !current.fullscreen; e.preventDefault();
          break;
        // 标记类快捷键一律要求 Shift：这几键会直接写盘并影响整部剧，
        // 单键太容易误触（误记片头 = 之后每集都被跳过一大段）
        case 'i': case 'I':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'opening',
            start: 0,
            end: round1(current.currentTime),
          });
          e.preventDefault();
          break;
        case 'o': case 'O':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'ending',
            start: round1(current.currentTime),
            end: -1,
          });
          e.preventDefault();
          break;
        case 's': case 'S':
          if (!e.shiftKey) break;
          propsRef.current.onPendingStart(round1(current.currentTime));
          showHint('片段起点已记录，播放到终点后按 Shift+E');
          e.preventDefault();
          break;
        case 'e': case 'E': {
          if (!e.shiftKey) break;
          const start = propsRef.current.pendingStart;
          if (start === null) {
            showHint('请先按 Shift+S 记录片段起点');
          } else {
            const end = round1(current.currentTime);
            propsRef.current.onPendingStart(null);
            propsRef.current.onRecordSegment?.({ type: 'middle', start, end });
          }
          e.preventDefault();
          break;
        }
      }
    };
    document.addEventListener('keydown', shortcuts);

    // —— 点击播放/暂停的中央脉冲反馈 ——
    // 只在状态真的翻转后给反馈：toggle 被浏览器策略挡下（自动播放限制）时不出图形，
    // 否则会得到一个「按了但没播」的假确认。
    const firePulse = (kind: 'play' | 'pause') => {
      setPulse({ kind, id: Date.now() });
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => setPulse(null), 520);
    };
    art.on('video:play', () => firePulse('play'));
    art.on('video:pause', () => firePulse('pause'));

    // —— 进度条悬浮预览：真实抓帧 ——
    // 用一个静音的影子 video 去 seek 目标时间点，画进 canvas 当缩略图。
    // 跨域流会污染画布（getImageData 抛错），此时只显示时间戳，绝不塞假图。
    // ArtPlayer 会在 resize/全屏时重建控件 DOM，初始化时抓到的进度条元素可能失效。
    // 所以监听挂在稳定的 .art-bottom 上做事件委托，每次事件现查进度条位置。
    const bottomEl = (containerRef.current?.querySelector('.art-bottom') ??
      null) as HTMLElement | null;
    const findProgressEl = () =>
      (containerRef.current?.querySelector('.art-control-progress') ?? null) as HTMLElement | null;
    // 影子 video 必须挂自己的 Hls 实例：Chromium 的 <video> 不认 m3u8，
    // 直接 src=清单 永远解不出帧，预览卡就只剩时间戳。
    let shadowHls: Hls | null = null;
    const getShadowVideo = () => {
      if (!previewVideoRef.current) {
        const v = document.createElement('video');
        v.muted = true;
        v.crossOrigin = 'anonymous';
        v.preload = 'auto';
        previewVideoRef.current = v;
        const hls = new Hls(buildHlsConfig());
        hls.loadSource(currentMediaUrlRef.current);
        hls.attachMedia(v);
        shadowHls = hls;
      }
      return previewVideoRef.current;
    };
    const grabFrame = (time: number): { dataUrl: string; hasFrame: boolean } => {
      const v = getShadowVideo();
      if (!v.videoWidth || !Number.isFinite(time)) return { dataUrl: '', hasFrame: false };
      if (!previewCanvasRef.current) previewCanvasRef.current = document.createElement('canvas');
      const canvas = previewCanvasRef.current;
      canvas.width = 168;
      canvas.height = 94;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { dataUrl: '', hasFrame: false };
      try {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        return { dataUrl: canvas.toDataURL('image/webp', 0.6), hasFrame: true };
      } catch {
        // 画布被污染：只给时间戳
        return { dataUrl: '', hasFrame: false };
      }
    };
    const onProgressHover = (e: MouseEvent) => {
      const el = findProgressEl();
      const duration = art.duration;
      if (!el || !Number.isFinite(duration) || duration <= 0) return;
      const rect = el.getBoundingClientRect();
      const frameRect = containerRef.current?.getBoundingClientRect();
      // 进度条本体只有几像素高，鼠标稍微偏一点就落空。命中判定放宽到整行，
      // 只在水平方向做钳制——纵向不判，否则预览卡会时有时无。
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const time = ratio * duration;
      // 预览卡挂在 .cinema-frame 上，left 要换算到画面容器坐标系
      const left = frameRect ? e.clientX - frameRect.left : rect.left + ratio * rect.width;
      const v = getShadowVideo();
      pendingPreviewTimeRef.current = time;
      // 影子 video 还没准备好时不画帧，只显示时间戳；等 loadedmetadata/seeked 补画
      if (v.readyState >= 1) {
        try { v.currentTime = time; } catch { /* 忽略 */ }
      }
      setPreview({ left, time, ...grabFrame(time) });
    };
    const onProgressLeave = () => setPreview(null);
    const onShadowSeeked = () => {
      setPreview((prev) => (prev ? { ...prev, ...grabFrame(prev.time) } : prev));
    };
    if (bottomEl) {
      // 用捕获阶段：控制条上的子元素不会吃掉事件，且鼠标在进度条上下几像素内也能命中
      bottomEl.addEventListener('mousemove', onProgressHover, true);
      bottomEl.addEventListener('mouseleave', onProgressLeave, true);
    }
    const onShadowLoaded = () => {
      const pending = pendingPreviewTimeRef.current;
      if (pending !== null) {
        pendingPreviewTimeRef.current = null;
        try { previewVideoRef.current!.currentTime = pending; } catch { /* 忽略 */ }
      }
    };
    const shadowVideo = getShadowVideo();
    shadowVideo.addEventListener('seeked', onShadowSeeked);
    shadowVideo.addEventListener('loadedmetadata', onShadowLoaded);

    // —— 画面外环境辉光：真实取画面主色 ——
    // 每 1.5s 把当前帧画到 12x12 画布上求平均色（加权，暗部权重低，避免黑场把辉光拉没）。
    // 跨域未开 CORS 的流会污染画布，drawImage 之后 getImageData 抛错 —— 这种情况静默放弃，
    // 保留 CSS 里的默认回落色，绝不伪造一个颜色充数。
    const glowCanvas = document.createElement('canvas');
    glowCanvas.width = 12;
    glowCanvas.height = 12;
    const glowCtx = glowCanvas.getContext('2d', { willReadFrequently: true });
    const node = ambientRef.current;
    let glowR = 200, glowG = 169, glowB = 106; // 默认香槟金
    const sampleAmbient = () => {
      const video = art.video;
      if (!video || !glowCtx || !node || !video.videoWidth) return;
      try {
        glowCtx.drawImage(video, 0, 0, glowCanvas.width, glowCanvas.height);
        const data = glowCtx.getImageData(0, 0, glowCanvas.width, glowCanvas.height).data;
        let r = 0, g = 0, b = 0, w = 0;
        for (let i = 0; i < data.length; i += 4) {
          const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          // 近黑像素（黑边/暗场）几乎不贡献颜色，否则整场电影的辉光都被压成灰
          const weight = lum < 24 ? 0.15 : 1;
          r += data[i] * weight; g += data[i + 1] * weight; b += data[i + 2] * weight; w += weight;
        }
        if (!w) return;
        const tr = Math.round(r / w), tg = Math.round(g / w), tb = Math.round(b / w);
        // 缓动逼近：辉光是氛围，不该跟着剪辑一帧一跳
        glowR += (tr - glowR) * 0.25;
        glowG += (tg - glowG) * 0.25;
        glowB += (tb - glowB) * 0.25;
        node.style.setProperty('--cinema-glow', `${Math.round(glowR)} ${Math.round(glowG)} ${Math.round(glowB)}`);
      } catch {
        /* 画布被跨域污染：保留回落色 */
      }
    };
    const glowTimer = setInterval(sampleAmbient, 1500);
    // 辉光只在真正播放起来之后亮起，避免起播黑屏时先泛出一层光
    const enableAmbient = () => ambientRef.current?.classList.add('cinema-ambient-on');
    art.on('video:playing', enableAmbient);

    // —— 移动端长按 3 倍速 ——
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let isLongPress = false;
    let originalRate = 1.0;
    const el = containerRef.current;

    // 全屏时播放器覆盖整个视口，无法依赖 mouseleave 判断“移出播放器”。
    // 改为按鼠标活动计时：停止移动后快速收起控制栏，移动时立即显示。
    let controlHideTimer: ReturnType<typeof setTimeout> | null = null;
    const showControlsOnPointerMove = () => {
      art.controls.show = true;
      stageRef.current?.classList.remove('cinema-stage-idle');
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = setTimeout(() => {
        if (!art.setting.show) art.controls.show = false;
        stageRef.current?.classList.add('cinema-stage-idle');
      }, 2500);
    };
    const hideControlsOnMouseLeave = () => {
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = null;
      art.controls.show = false;
      stageRef.current?.classList.add('cinema-stage-idle');
    };
    // 桌面：mousemove 显示 + 失焦收起；触屏：pointermove 显示（拖动/点按时触发），
    // 收起交给 ArtPlayer 内建 CONTROL_HIDE_TIME(3.5s) 定时器。
    // 触屏不监听 mousemove/mouseleave：iOS 点按视频的合成事件序列是
    // mousemove → click，若 mousemove 先把 show 置 true，紧跟的 ArtPlayer
    // click toggle 会把它翻回 false——控制栏「闪一下即隐」（issue #937）。
    if (!touchPointer) {
      el?.addEventListener('mousemove', showControlsOnPointerMove);
      el?.addEventListener('mouseleave', hideControlsOnMouseLeave);
      showControlsOnPointerMove();
    } else {
      el?.addEventListener(
        'pointermove',
        (e) => {
          // 手指离开屏幕后的合成 mousemove 不再触发；pointerType==='touch' 才是真触摸
          if ((e as PointerEvent).pointerType === 'touch') showControlsOnPointerMove();
        },
        { passive: true }
      );
    }

    /**
     * 长按加速。误触是这块最大的坑：用户手搭在屏幕上、滑动、或想点控制栏，
     * 都会凑够 500ms 直接跳 3 倍速，观感就是"莫名其妙开始快放"。
     * 因此加大三重门槛：
     *   1) 按住时长 700ms（原来 500ms）
     *   2) 期间手指移动不超过 8px（原来只要不 trigger touchmove 就算按住，
     *      轻微抖动根本拦不住）
     *   3) 必须单指（多指是缩放/误按）
     */
    let touchStartX = 0;
    let touchStartY = 0;
    const onTouchStart = (e: TouchEvent) => {
      if (art.video?.paused) return;
      // 已有触控在处理时忽略新手指：否则第二指会把 originalRate 捕获成 3.0，
      // 松手后倍速永久卡在 3x；旧定时器句柄也会被覆盖成无法清除的幽灵触发
      if (isLongPress || longPressTimer) return;
      // 多指一律不进入长按（缩放、误按第二根手指）
      if (e.touches.length > 1) return;
      // 控制栏 / 设置面板上的长按不触发倍速（按住进度条拖动、长按倍速菜单项会误触）
      if ((e.target as HTMLElement).closest?.('.art-controls, .art-settings')) return;
      const t0 = e.touches[0];
      touchStartX = t0?.clientX ?? 0;
      touchStartY = t0?.clientY ?? 0;
      originalRate = art.video.playbackRate;
      longPressTimer = setTimeout(() => {
        if (art.video?.paused) return;
        art.video.playbackRate = 3.0;
        isLongPress = true;
        showHint('3 倍速');
      }, 700);
    };
    const onTouchEnd = () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
      if (isLongPress) {
        art.video.playbackRate = originalRate;
        isLongPress = false;
        showHint(`${originalRate} 倍速`);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      // 手指一移动就取消长按：这样"想滑一下""想点别处"不会被判成长按加速
      if (!isLongPress && longPressTimer) {
        const t = e.touches[0];
        if (t) {
          const dx = Math.abs(t.clientX - touchStartX);
          const dy = Math.abs(t.clientY - touchStartY);
          if (dx > 8 || dy > 8) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
        }
      }
      if (isLongPress) e.preventDefault();
    };
    // ArtPlayer 的 contextmenu 组件只在桌面端初始化（移动端构造函数里跳过 init），
    // 长按倍速因而会连带呼出系统原生菜单/气泡。播放器表面没有可用的原生菜单，统一抑制
    const onContextMenu = (e: Event) => e.preventDefault();
    el?.addEventListener('touchstart', onTouchStart, { passive: false });
    el?.addEventListener('touchend', onTouchEnd);
    el?.addEventListener('touchcancel', onTouchEnd);
    el?.addEventListener('touchmove', onTouchMove, { passive: false });
    el?.addEventListener('contextmenu', onContextMenu);

    // 卸载与页面隐藏时保存进度
    const saveOnHide = () => {
      if (document.visibilityState === 'hidden' && !endedRef.current) {
        propsRef.current.onPause?.(art.currentTime, art.duration);
      }
    };
    document.addEventListener('visibilitychange', saveOnHide);

    return () => {
      // 卸载前刷一次最终进度，避免丢失最后几秒。
      // 已自然播完的集数不回写，避免覆盖 onEnded 里清除的「已看完」记录
      if (!endedRef.current) {
        try {
          propsRef.current.onPause?.(art.currentTime, art.duration);
        } catch { /* 忽略 */ }
      }
      document.removeEventListener('keydown', shortcuts);
      document.removeEventListener('visibilitychange', saveOnHide);
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      el?.removeEventListener('touchstart', onTouchStart);
      el?.removeEventListener('touchend', onTouchEnd);
      el?.removeEventListener('touchcancel', onTouchEnd);
      el?.removeEventListener('touchmove', onTouchMove);
      el?.removeEventListener('contextmenu', onContextMenu);
      art.video?.removeEventListener('resize', reportVideoHeight);
      const sv: HTMLVideoElement | null = previewVideoRef.current;
      if (sv) {
        sv.removeEventListener('seeked', onShadowSeeked);
        sv.removeEventListener('loadedmetadata', onShadowLoaded);
        sv.pause();
        sv.removeAttribute('src');
      }
      shadowHls?.destroy();
      shadowHls = null;
      previewVideoRef.current = null;
      if (bottomEl) {
        bottomEl.removeEventListener('mousemove', onProgressHover, true);
        bottomEl.removeEventListener('mouseleave', onProgressLeave, true);
      }
      el?.removeEventListener('mousemove', showControlsOnPointerMove);
      el?.removeEventListener('mouseleave', hideControlsOnMouseLeave);
      if (controlHideTimer) clearTimeout(controlHideTimer);
      clearInterval(glowTimer);
      restoreCleanupRef.current?.();
      restoreCleanupRef.current = null;
      Artplayer.CONTROL_HIDE_TIME = ART_DEFAULT_CONTROL_HIDE_MS;
      hlsRef.current?.destroy();
      hlsRef.current = null;
      recoveryRef.current?.dispose();
      getVideoPrefetcher().stop();
      // 播放页可能仍持有读取接口：销毁前显式置空，避免「记录当前」读到已销毁实例。
      // iframe 模式下 <video> 不重建（切换集只换 src），置空由时长探测 effect 自己负责，
      // 这里再置空会把刚回填的时长抹掉，表现为「iframe 集进度条又变回 0」。
      if (!isIframeEpisode) propsRef.current.onPlayerApi?.(null);
      art.destroy();
      artRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // —— 上/下集禁用态：走 ArtPlayer 的 controls API 更新样式，不直接改 DOM ——
  // 直接 querySelector 改 style 在控件重建（切全屏/播放器重绘）后不会恢复，且依赖内部 class 名。
  useEffect(() => {
    const controls = artRef.current?.controls;
    if (!controls) return;
    controls.update({
      name: 'prev-episode',
      style: { opacity: hasPrevEpisode ? '1' : '0.4', pointerEvents: hasPrevEpisode ? 'auto' : 'none' },
    });
    controls.update({
      name: 'next-episode',
      style: { opacity: hasNextEpisode ? '1' : '0.4', pointerEvents: hasNextEpisode ? 'auto' : 'none' },
    });
  }, [hasPrevEpisode, hasNextEpisode, url]);

  // —— 标记变化：重置采样基准并立即刷新提示 ——
  // 刚写入片段时当前时间可能恰好等于新边界，若沿用上一拍采样会被判成
  // 「连续越过」而当场触发；把基准拉平后本集只保留手动按钮，下一集才自动。
  // 顺带覆盖暂停中修改标记的场景（没有 timeupdate 也要让按钮即时出现/消失）。
  useEffect(() => {
    const art = artRef.current;
    if (!art) return;
    const current = art.currentTime;
    lastSampleRef.current = Number.isFinite(current) ? current : 0;
    const segments = resolveSegments(skipMark, art.duration);
    const active = findActiveSegment(segments, current);
    const prompt =
      active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
    updateSkipPrompt(prompt);
    renderSkipMarks();
  }, [skipMark]);

  // —— 换集：仅切换 HLS 源，不重建播放器（保留网页全屏等状态） ——
  const firstUrlRef = useRef(true);
  useEffect(() => {
    // tyjxbox 播放器地址走 iframe 层（见上方 isTyjxboxPlayerUrl），HLS 不参与
    if (isTyjxboxPlayerUrl(url)) return;
    // 挂载时的首次由创建 effect 的 customType 触发，跳过避免重复加载
    if (firstUrlRef.current) { firstUrlRef.current = false; return; }
    loadEpisode(url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  /**
   * 平台集（iframe）拿到时长后回填给 watch 页。
   *
   * iframe 里的播放状态我们读不到，但「这一集多长」只要解析一次就能知道：
   * 进度条、跳转、跳过片尾、连播判定全都依赖 duration，缺了它就等于没有进度。
   * 这里把隐藏 <video> 的读取接口交给上层，位置按 0 处理——真正的播放进度由对方播放器掌握。
   */
  const noteIframeDuration = (seconds: number, mediaUrl?: string) => {
    if (!iframeVideoRef.current) return;
    const v = iframeVideoRef.current;
    iframeMediaUrlRef.current = mediaUrl ?? null;
    propsRef.current.onPlayerApi?.({
      getCurrentTime: () => Number(v.currentTime) || 0,
      getDuration: () => seconds,
      seek: (s: number) => {
        try {
          v.currentTime = s;
        } catch {
          /* 清单还没就绪，忽略 */
        }
      },
      pause: () => {
        try {
          v.pause();
        } catch {
          /* 忽略 */
        }
      },
      isPaused: () => v.paused,
    });
  };

  // —— 平台集（iframe）的时长探测 ——
  // iframe 同源策略拿不到对方播放器状态，时长与 ended 都缺失，后果是「进度条一直 0、跳不了、不会连播」。
  // 做法：在隐藏的 <video> 里用 hls.js 把同一份 tyjxbox 地址再解析一次，只读 duration。
  // tyjxbox 页面自己解析成功后优先用真实媒体地址续播；解析不出来就退到上方 iframe，由对方播放器兜底。
  useEffect(() => {
    const video = iframeVideoRef.current;
    if (!video) return;
    if (!iframeSrc) {
      iframeDetachRef.current?.();
      iframeDetachRef.current = null;
      return;
    }
    iframeDetachRef.current?.();
    iframeMediaUrlRef.current = null;
    // 换集/换平台时先退回「未接管」，否则新一集会被上一集的接管状态直接带进播放器分支
    setIframeTakeover(false);
    let alive = true;
    video.muted = true;
    video.volume = 0;
    video.setAttribute('playsinline', '');

    // HLS 侧：拿到 duration 立即回填，然后断开解码省资源
    const hls = new Hls({
      debug: false,
      enableWorker: true,
      maxBufferLength: 4,
      maxBufferSize: 4 * 1000 * 1000,
      manifestLoadingMaxRetry: 3,
      fragLoadingMaxRetry: 2,
      autoStartLoad: true,
    });
    let reported = 0;
    const pushDuration = (mediaUrl?: string) => {
      const d = Number(video.duration);
      if (Number.isFinite(d) && d > 0 && Math.abs(d - reported) > 0.5) {
        reported = d;
        noteIframeDuration(d, mediaUrl);
      }
    };
    // 我们自己解析出来了：说明这份地址我们能直接放，不再依赖对方页面。
    // 接管后走播放器常规链路（进度/倍速/跳过片尾/连播全部恢复），代价是失去对方播放器的
    // 画质切换按钮——但同一份清单里本来就只有解析服务给的那一档，切不切都一样。
    const takeOver = () => {
      if (!alive) return;
      setIframeTakeover(true);
      hls.destroy();
    };
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      // 分辨率与时长都拿得到才算真解析成功；只读清单时不下载分片
      const levels = hls.levels?.length ?? 0;
      hls.stopLoad();
      pushDuration(iframeSrc);
      if (levels > 0) takeOver();
    });
    hls.on(Hls.Events.MEDIA_ATTACHED, () => {
      // 让媒体元素自己去拉一次清单：hls.js 在 MANIFEST_PARSED 时 video.duration 可能仍未就绪
      pushDuration(iframeSrc);
    });
    if (Hls.isSupported()) hls.attachMedia(video);
    hls.loadSource(iframeSrc);

    // URL 侧：tyjxbox 在解析成功时会把地址同步到 location，部分场景下会直接给出 m3u8。
    // 这里只做「能读到就直接用」的尝试，读不到（跨域/未变化）就静默放弃。
    let poll = 0;
    const timer = window.setInterval(() => {
      if (++poll > 80) {
        window.clearInterval(timer);
        return;
      }
      pushDuration(iframeSrc);
    }, 250);

    iframeDetachRef.current = () => {
      alive = false;
      window.clearInterval(timer);
      hls.destroy();
      video.removeAttribute('src');
    };
    return () => {
      if (iframeDetachRef.current) {
        iframeDetachRef.current();
        iframeDetachRef.current = null;
      } else {
        window.clearInterval(timer);
        hls.destroy();
      }
      void alive;
    };
  }, [iframeSrc]);

  // —— 广告过滤开关变化：重建 HLS loader（无需重建整个播放器） ——
  const firstAdFilterRef = useRef(true);
  useEffect(() => {
    if (firstAdFilterRef.current) { firstAdFilterRef.current = false; return; }
    if (artRef.current && hlsRef.current) {
      // 用当前实际媒体地址：代理回退生效时切广告过滤不应跳回直连形式
      loadEpisode(currentMediaUrlRef.current || propsRef.current.url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adFilter]);

  return (
    <div ref={stageRef} className="cinema-stage relative w-full h-full">
      {/* 画面外环境辉光：颜色由 JS 按画面主色写入 --cinema-glow */}
      <div ref={ambientRef} className="cinema-ambient" aria-hidden="true" />
      <div className="cinema-frame absolute inset-0">
      {/* 我们自己能解析出来时就接管播放（iframeTakeover），此时 iframe 整体撤掉，
          <video> 由 ArtPlayer 接管，进度/倍速/连播全部恢复常规行为。 */}
      {iframeSrc && !iframeTakeover ? (
        /* 平台页 iframe 播放：小北 main 源的官方平台集（见上方注释）。
           allow/crossorigin 缺省——对方页面自带解析逻辑，不注入任何脚本。 */
        <iframe
          /* key 必须绑 url：换集/换平台时 src 变化，但 React 会复用同一个 iframe
             节点——浏览器对同一 iframe 仅改 src 不一定重新导航，表现就是
             「连播到下一集没反应」或仍停在上集。加 key 强制重建。 */
          key={iframeSrc}
          ref={iframeRef}
          /* tabIndex 是遥控器能否操作它的前提：iframe 拿不到焦点，方向键/OK
             就全被外层吞掉，官方播放器一动不动（TV 上「按什么都没反应」）。 */
          tabIndex={0}
          src={iframeSrc}
          className="absolute inset-0 w-full h-full border-0 bg-black outline-none"
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          referrerPolicy="origin"
          title={title}
        />
      ) : null}
      {/* 探测用的媒体元素：iframe 模式下隐藏（只读时长）；接管后原地变成真正的画面层。
          不重建节点——重建会把已经解析好的 hls.js 实例和播放位置一起丢掉。 */}
      {iframeSrc ? (
        <video
          ref={iframeVideoRef}
          className={
            iframeTakeover
              ? 'w-full h-full object-contain bg-black'
              : 'absolute w-px h-px opacity-0 pointer-events-none'
          }
          aria-hidden={iframeTakeover ? undefined : true}
          playsInline
          muted={!iframeTakeover}
          preload="auto"
        />
      ) : null}
      {/* iframe 里播完不会给我们 ended，连播只能手动触发，所以在画面上常驻一个「下一集」。
          位置必须避开平台播放器自己的控制条：原来贴 bottom-3 right-3，正好压在
          iframe 里的「全屏」按钮上，用户想点全屏总是误触到这里（真机反馈）。
          现在抬到控制条上方（bottom-20 ≈ 80px），并缩小一点降低遮挡。 */}
      {iframeSrc && !iframeTakeover && propsRef.current.hasNextEpisode && (
        <button
          type="button"
          aria-label="下一集"
          className="absolute bottom-20 right-3 z-10 rounded-full bg-black/60 px-2.5 py-1 text-[11px] leading-tight text-white/90 backdrop-blur-sm transition-colors hover:bg-black/85 active:scale-95"
          onClick={() => propsRef.current.onNextEpisode?.()}
        >
          下一集 ›
        </button>
      )}
      {(!iframeSrc || iframeTakeover) && (
        <>
      <div ref={containerRef} className="w-full h-full" style={{ WebkitTouchCallout: 'none' }} />
      {/* TV 遥控入口：React 渲染在 ArtPlayer 容器之外，切全屏/控件重绘都不会丢失。
          两个按钮带 data-tv-focusable，方向键可聚焦、OK 触发 onClick；
          非 TV 环境完全不渲染，桌面/手机 UI 零变化。 */}
      {isTv && (
        <div
          className="absolute right-3 bottom-20 z-20 flex flex-col gap-2"
          style={{ pointerEvents: 'none' }}
          aria-label="播放遥控操作"
        >
          <button
            type="button"
            data-tv-focusable
            aria-label="倍速"
            onClick={cycleTvPlaybackRate}
            className="rounded-full bg-black/75 px-4 py-2 text-sm font-medium text-white shadow-lg outline-none focus:ring-2 focus:ring-accent"
            style={{ pointerEvents: 'auto' }}
          >
            倍速
          </button>
          <button
            type="button"
            data-tv-focusable
            aria-label="全屏/放大"
            onClick={toggleTvFullscreen}
            className="rounded-full bg-black/75 px-4 py-2 text-sm font-medium text-white shadow-lg outline-none focus:ring-2 focus:ring-accent"
            style={{ pointerEvents: 'auto' }}
          >
            全屏
          </button>
        </div>
      )}
      {showPoster && !error && !iframeSrc && (
        <div
          className="absolute inset-0 bg-black pointer-events-none"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        />
      )}
      {/* 起播加载：胶片式光影过渡（替代 ArtPlayer 的旋转圈） */}
      {showPoster && !error && !iframeSrc && (
        <div className="cinema-loader" aria-hidden="true">
          <div className="cinema-filmstrip">
            <i /><i /><i /><i /><i />
          </div>
        </div>
      )}
      {/* 缓冲：精密环形指示（真实 waiting/canplay 驱动，不模拟） */}
      {buffering && !error && !iframeSrc && (
        <svg className="cinema-buffer" viewBox="0 0 54 54" aria-hidden="true">
          <circle className="cinema-buffer-track" cx="27" cy="27" r="24" />
          <circle className="cinema-buffer-arc" cx="27" cy="27" r="24" strokeDasharray="38 113" />
        </svg>
      )}
      {/* 点击播放/暂停的中央脉冲：状态翻转后 520ms 内融入画面 */}
      {pulse && !error && !iframeSrc && (
        <div key={pulse.id} className="cinema-pulse" aria-hidden="true">
          {pulse.kind === 'play' ? (
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
          )}
        </div>
      )}
      {/* 进度条悬浮预览卡：真实抓帧；抓不到时只给时间戳 */}
      {preview && !error && !iframeSrc && (
        <div className="cinema-preview" style={{ left: preview.left }} aria-hidden="true">
          {preview.hasFrame ? (
            // 运行时 canvas 抓帧（data URL），不是静态资源：next/image 无法优化，
            // 且它的 loader 会走网络请求，反而把预览延迟放大
            // eslint-disable-next-line @next/next/no-img-element
            <img className="cinema-preview-frame" src={preview.dataUrl} alt="" />
          ) : (
            <div className="cinema-preview-frame" />
          )}
          <div className="cinema-preview-time">{formatTime(preview.time)}</div>
        </div>
      )}
      </>
      )}{/* iframeSrc 三元闭合 */}
      {!error && skipPrompt && (
        <button
          type="button"
          className="absolute bottom-16 left-1/2 -translate-x-1/2 z-10 rounded-full bg-black/70 px-4 py-2 text-sm text-white transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => {
            if (skipPrompt.type === 'ending') {
              finishBySkip(skipPrompt);
              return;
            }
            const from = artRef.current?.currentTime ?? 0;
            if (skipTo(skipPrompt.end)) {
              handledSegmentsRef.current.add(segmentKey(skipPrompt));
              rememberSkip(from, skipPrompt);
              updateSkipPrompt(null);
              showHint(skipPrompt.type === 'opening' ? '已跳过片头' : '已跳过中段');
            }
          }}
        >
          {skipPrompt.type === 'ending'
            ? '跳过片尾'
            : skipPrompt.type === 'opening'
              ? '跳过片头'
              : '跳过中段'}
        </button>
      )}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80">
          <p className="text-danger text-sm">{error}</p>
          <button className="btn-ghost text-xs" onClick={() => location.reload()}>
            重新加载
          </button>
        </div>
      )}
      {(hint || undoSkip) && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-sm text-white animate-fade-in">
          {/* 撤销窗口比普通提示长：hint 已淡出时仍要让用户知道刚才跳过了什么 */}
          <span className="pointer-events-none">
            {hint || (undoSkip ? `已跳过${SEGMENT_LABELS[undoSkip.segment.type]}` : '')}
          </span>
          {undoSkip && (
            <button
              type="button"
              className="pointer-events-auto shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={undoLastSkip}
            >
              撤销
            </button>
          )}
        </div>
      )}
      {autoplayNext && !error && (
        <div className="absolute bottom-16 right-3 text-[10px] text-muted bg-black/50 px-2 py-0.5 rounded pointer-events-none">
          自动连播已开启
        </div>
      )}
      </div>
    </div>
  );
}
