'use client';

/**
 * 底部常驻播放条 —— 整个听歌模块的播放引擎。
 *
 * 职责（不只 UI）：
 * 1. 持有唯一的 <audio> 元素，负责取直链（/api/music/url）、播放、进度、音量、倍速；
 * 2. **直链失效自动续播**：error 且 currentTime>0 → 重新取链 → seek 回原位，最多 3 次，
 *    期间显示「正在重连音源」（逻辑见 src/lib/music/player-core.ts，纯函数可单测）；
 * 3. 直链到期前 20 秒主动续链（needsUrlRefresh），避免正好播到边界断流；
 * 4. 与三端壳联动：MediaSession 元数据/动作 + shell 消息（media-play/pause/seek/meta/stop）；
 * 5. 手机 / 桌面 / 电视三套布局：用 matchMedia(pointer:coarse) 与 min-width 断点切换，
 *    所有可点按钮带 data-tv-focusable，供 tv-dev 的 D-pad 焦点环接管。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import {
  musicApi,
  trackCoverUrl,
  coverProxyUrl,
  MusicApiError,
  bindCover,
} from '@/lib/music/api-client';
import { artworkEntries, nowPlayingMeta as normalizeNowPlaying } from '@/lib/music/now-playing-meta';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useAppStore } from '@/lib/store';
import type { MusicTrack } from '@/lib/types';
import { musicSnapshotOf, saveNowPlayingSnapshot } from '@/lib/music/now-playing';
import {
  beginRefresh,
  endRefresh,
  normalizeDuration,
  playModeLabel,
  refreshLabel,
  resetRefresh,
  resumePosition,
  shouldRefreshUrl,
  shouldSaveProgress,
  MAX_REFRESH_RETRY,
  SINGLE_LOOP_GAP_MS,
} from '@/lib/music/player-core';
import { hasNativeMedia, isShell, shellMediaPause, shellMediaPlay, shellMediaQueue, shellMediaSeek, shellMediaStop, shellMediaMeta, shellMediaVolume, shellKeepAwake, onMediaState } from '@/lib/shell-bridge';
import { diag } from '@/lib/diag-log';
import { musicBitrateOf, nativeDurationSeconds, nativePositionSeconds } from '@/lib/music/media-units';
import { resolveTrackChange } from '@/lib/music/native-track-sync';
import { SmartImage } from './smart-image';
import { useToast } from './toast';
import {
  ExpandIcon,
  ListLoopIcon,
  LyricIcon,
  MusicNoteIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  QueueIcon,
  RefreshIcon,
  ShuffleIcon,
  SingleLoopIcon,
  VolumeIcon,
} from './music-icons';
import { registerPlayerHandle } from './music-player-actions';
import { sharedAudioGraphOf } from './music-fullscreen';
import { audioOutputPlan } from '@/lib/music/audio-output';
import { MusicLyricPanel } from './music-lyric-panel';
import { MusicQueuePanel } from './music-queue-panel';

/**
 * 进度条拖动时的本地值（避免拖动中每帧被 store 回滚）。
 *
 * 关键：WebView 里 pointerup/pointercancel 经常丢失（手指抬起事件不到 DOM），
 * 单纯依赖 pointer 事件会让 dragging 卡在 true，进度条停在拖动值或反过来被
 * currentTime 拉回——用户感觉「拖不动」。因此加两条保险：
 *   1) 任何一次 input/change 都把 dragging 置为 true（不等 pointerdown）
 *   2) 超时 1200ms 无新输入自动结束拖动（兜底，避免永久卡住）
 */
/** 原生队列预取：当前曲之后最多提前取好几首直链 */
const PREFETCH_AHEAD = 3;

function useSeekingValue(current: number, duration: number, onCommit?: (v: number) => void) {
  const [dragging, setDragging] = useState(false);
  const [value, setValue] = useState(0);
  const lastInputRef = useRef(0);
  const draggingRef = useRef(false);
  useEffect(() => { draggingRef.current = dragging; }, [dragging]);
  useEffect(() => {
    if (!dragging) setValue(current);
  }, [current, dragging]);
  // 兜底：拖动中超过 1.2s 没有新输入就认为松手了
  useEffect(() => {
    if (!dragging) return;
    const t = setInterval(() => {
      if (Date.now() - lastInputRef.current > 1200) {
        setDragging(false);
        if (onCommit) onCommit(value);
      }
    }, 300);
    return () => clearInterval(t);
  }, [dragging, value, onCommit]);
  return {
    value: dragging ? value : current,
    duration,
    dragging,
    // 不依赖 pointerdown：任何输入都进入拖动态
    begin: () => { lastInputRef.current = Date.now(); setDragging(true); },
    change: (v: number) => { lastInputRef.current = Date.now(); setDragging(true); setValue(v); },
    end: () => { setDragging(false); if (onCommit) onCommit(value); },
  };
}

/**
 * 判断两条直链是否指向同一个音频资源（忽略查询串与协议差异）。
 *
 * 音乐直链是带签名的 CDN 地址，同一首歌重取一次参数就全变了，
 * 但 pathname 不变。原生侧一旦把"参数变了"当成换歌，就会 setMediaItem+prepare，
 * 把播放头清零（用户日志里 18 秒突然回到 0.5 秒就是它）。
 */
function sameMediaUri(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const ua = new URL(a, 'https://x.invalid');
    const ub = new URL(b, 'https://x.invalid');
    return ua.hostname === ub.hostname && ua.pathname === ub.pathname;
  } catch {
    return false;
  }
}

export function MusicPlayerBar() {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** 重连锁时要续播到的位置（store 会被原生状态回写，不能当作续播依据） */
  const resumeAtRef = useRef<number | null>(null);
  /** 原生自动切歌序号：只处理一次，避免同一事件反复改写 store */
  const nativeSeqRef = useRef(-1); // -1 = 还没收到过原生 trackSeq
  /** 原生上一次回传的队列下标（-1 = 还没收到过），与 trackSeq 一起作为换歌判据。 */
  const nativeIdxRef = useRef(-1);
  /** 队列下发序号：异步取链期间用户切歌就作废旧结果 */
  const queueSeqRef = useRef(0);
  /** 这次下发给原生的队列「从第几首开始」（原生回传的 queueIndex 是段内下标） */
  const nativeSegBaseRef = useRef(0);
  /** 原生当前托管的是哪条直链：src 重取后字符串会变，同一直链不该再触发重建 */
  const nativeSrcRef = useRef<string | null>(null);
  /** 原生是否已经在托管队列（托管后单曲下发一律跳过） */
  const nativeQueueLiveRef = useRef(false);
  /**
   * 已下发给原生的「队列段身份」签名（段内全部歌曲 key 拼接）。
   * 自动切歌时原生自己前移到下一首，队列内容（歌曲集合）没变、只是 index 指针前移，
   * 此时若再 shellMediaQueue 会重建队列、偶发把播放头打回 0（真机偶发复现）。
   * 用这个签名识别「段没变、只是指针动了」，跳过重建。
   */
  const nativeQueueKeysRef = useRef<string>('');
  /**
   * 上次下发整段队列时「当前曲目的身份 + 段基准」。
   * 回前台 / 重取链会让 src 的签名参数变化，但如果曲目身份没变、直链指向同一资源，
   * 就不能再下发整段（setMediaItems 会把播放头打回 0）。
   */
  const nativeQueuedKeyRef = useRef<string | null>(null);
  /** 队列里逐首的 LRC 原文（下标相对已下发的连续可播段） */
  const nativeLyricsRef = useRef<string[]>([]);
  /** 心跳日志节流：上次记录的状态与时间（详见 media-state 处理里的注释） */
  const lastLoggedStatusRef = useRef<string>('');
  const lastLoggedAtRef = useRef(0);
  const state = useMusicPlayer();
  /**
   * 当前项的稳定标识（曲目 key）。
   *
   * 直接把它写成 `state.queue[state.index]?.key` 会触发 react-hooks 的
   * "complex expression in the dependency array" 警告——链接器无法静态比对，
   * 轻微换写法就可能少依赖一次、导致换歌后队列不重建。提成变量后依赖可被静态检查。
   */
  const currentQueueKey = state.queue[state.index]?.key;
  /** 当前曲封面：store 解析结果优先，异步到达，effect/队列下发都读这个 ref */
  const coverRef = useRef<string | undefined>(undefined);
  /**
   * 只有「壳自带的原生播放器」才接管出声与进度。
   * 手机安卓壳有 ExoPlayer（ShellProtocol 实现 media-*），TV 壳只是应答 ok
   * （见 androidtv ShellBridge 的 media-* 分支），Windows 壳也不是 media3。
   * 拿不到这个能力标记时按「有原生播放器」处理，保持手机端既有行为。
   */
  const nativeMedia = hasNativeMedia();

  /**
   * 把真实播放器暴露给全屏页 / 列表的动作桥（src/components/music-player-actions.ts）。
   * 全页面只允许存在这一个 <audio>，所有 seek/重连锁定到同一句柄。
   */
  useEffect(() => {
    registerPlayerHandle({
      audio: () => audioRef.current,
      requestUrl: (t) => loadUrl(t).then(() => useMusicPlayer.getState().src),
      seek: (sec) => {
        const audio = audioRef.current;
        if (!audio) return;
        const target = Math.max(0, Math.min(sec, audio.duration || sec));
        audio.currentTime = target;
        useMusicPlayer.setState({ currentTime: target });
        // 壳内交给原生：以原生实际加载的那条直链为准（src 可能已被签名刷新过）
        if (nativeMedia) shellMediaSeek(target, nativeSrcRef.current ?? undefined);
      },
      retry: () => {
        useMusicPlayer.setState({ refresh: resetRefresh() });
        void refreshUrlAndResume(useMusicPlayer.getState().currentTime);
      },
    });
    return () => registerPlayerHandle(null);
    // loadUrl / refreshUrlAndResume 均为 useCallback 稳定引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * timeupdate 轮询兜底（真机 Android WebView 有不触发 timeupdate 的情况：
   * 进度条不走、歌词不动，最终卡死崩溃）。250ms 轮询读 audio.currentTime
   * 直接同步 zustand；timeupdate 正常触发时两者写同一值，无副作用。
   * 仅在播放中启用轮询，暂停即停，避免空转耗电。
   */
  useEffect(() => {
    // 有原生播放器的壳：播放头以 media-state 为准，轮询会互相打架。
    // 没有原生播放器的壳（TV / Windows）必须靠这里驱动，否则进度条和歌词完全不动。
    if (nativeMedia) return;
    const id = window.setInterval(() => {
      const audio = audioRef.current;
      if (!audio || audio.paused) return;
      // 1s 内收到过原生 timeupdate 就不重复写（节流，同时保留「活着」心跳）
      const pos = audio.currentTime;
      const s = useMusicPlayer.getState();
      if (Math.abs((s.currentTime ?? 0) - pos) < 0.05) return;
      useMusicPlayer.setState({
        currentTime: pos,
        duration: Number.isFinite(audio.duration) ? audio.duration : s.duration,
      });
    }, 250);
    return () => window.clearInterval(id);
  }, [nativeMedia]);

  const handleNext = useCallback(() => {
    useMusicPlayer.getState().next();
  }, []);

  const handlePrev = useCallback(() => {
    const action = useMusicPlayer.getState().prev();
    if (action.kind === 'restart') {
      const audio = audioRef.current;
      if (audio) audio.currentTime = 0;
    }
  }, []);
  const { toast } = useToast();
  const [lyricOpen, setLyricOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [isTv, setIsTv] = useState(false);
  const lastSaveRef = useRef(0);
  const lastSavePosRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestedKeyRef = useRef('');

  const { track, src, playing, wanting, buffering, currentTime, duration, volume, muted, rate, mode, refresh, error } = state;
  /** 音质档位（设置页与播放条共用同一个持久化值） */
  const musicBitrate = useAppStore((s) => s.musicBitrate);
  /** 桌面悬浮歌词快捷开关（与全屏齿轮面板、悬浮窗共用同一持久化字段） */
  const floatingLyric = useAppStore((s) => s.floatingLyric);
  coverRef.current = coverProxyUrl(state.cover ?? trackCoverUrl(track)) || undefined;

  // 设备形态：粗指针（手机/平板）与 TV 大屏
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const coarse = window.matchMedia('(pointer: coarse)');
    const tv = window.matchMedia('(min-width: 1200px)');
    const sync = () => setIsTv(tv.matches);
    sync();
    coarse.addEventListener?.('change', sync);
    tv.addEventListener?.('change', sync);
    return () => {
      coarse.removeEventListener?.('change', sync);
      tv.removeEventListener?.('change', sync);
    };
  }, []);

  // —— 取直链 ——
  const loadUrl = useCallback(
    async (target: NonNullable<typeof track>) => {
      const key = target.source + ':' + target.id;
      requestedKeyRef.current = key;
      useMusicPlayer.setState({ buffering: true, error: null });
      try {
        const data = await musicApi.url(target, musicBitrateOf());
        // 取链期间用户已经切歌：丢弃这次结果
        if (requestedKeyRef.current !== key) return;
        if (!data.url) {
          useMusicPlayer.setState({ buffering: false, playing: false, wanting: false, error: data.error || '该曲目暂无可用播放地址' });
          return;
        }
        diag('info', 'music', '取链成功', {
          src: data.resolvedSource ?? target.source,
          ext: (data.url.split('?')[0].match(/\.[a-z0-9]+$/i)?.[0] ?? '').toLowerCase(),
        });
        // 封面只能由服务端现取（网易云 base64(picId) 公式已全面 404）
        if (data.cover) diag('info', 'music', '封面已取', { cover: data.cover.slice(0, 60) });
        // 把封面绑到「当前曲目 id」上：/api/music/url 可能换源返回了另一首（id 不同），
        // 不绑的话 playTrack 换出来的新对象拿不到封面，MediaSession 与通知栏就是空的
        if (data.cover) bindCover(useMusicPlayer.getState().track?.id ?? target.id, data.cover);
        if (data.cover) bindCover(target.id, data.cover);
        useMusicPlayer.setState({
          src: data.url,
          expiresAt: data.expiresAt ?? null,
          resolvedSource: data.resolvedSource ?? target.source,
          cover: data.cover ?? useMusicPlayer.getState().cover,
          error: null,
        });
      } catch (err) {
        if (requestedKeyRef.current !== key) return;
        const msg = err instanceof MusicApiError ? err.message : '取播放地址失败，请稍后重试';
        useMusicPlayer.setState({ buffering: false, playing: false, wanting: false, error: msg });
      }
    },
    []
  );

  useEffect(() => {
    if (track && wanting && !src) void loadUrl(track);
    // 仅当「想播但没有直链」时才取链；src 变化由下面的播放 effect 处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.id, track?.source, wanting, src]);

  /**
   * 壳内：把整个队列托管给原生，实现自动连播。
   *
   * 触发时机只有「队列或当前下标变化」。原生拿到整队列后自己顺着播，
   * 播到下一首时回传 trackSeq，上面的 media-state 处理再同步 UI。
   * 不在这里逐首下发 media-play：那样每首歌都要等 web 决策一次，
   * 后台/息屏时 web 被挂起，必然出现「放完一首就停」（用户实测）。
   */
  useEffect(() => {
    if (!nativeMedia) return;
    const st = useMusicPlayer.getState();
    if (st.queue.length === 0 || st.index < 0) return;
    const seq = ++queueSeqRef.current;
    void (async () => {
      /**
       * 当前这首一定有直链（src）；后面**连续几首**也提前取好（最多预取 3 首），
       * 这样原生播完自动跳下一首时立刻有流，不会因为要等 web 取链而卡住。
       * 服务端有 7 分钟直链缓存，同一首歌不会重复请求上游，预取成本很低。
       */
      const uris: string[] = st.queue.map(() => '');
      /**
       * 当前曲的直链：优先用 store 里已取到的 src，其次读 <audio> 的 src，
       * 都没有就**现场取一次**。
       *
       * 为什么必须现场取：点歌时 store 先清空 src（playTrack 里 src:null），
       * 紧接着单曲 effect 才异步取链。若本 effect 这时已经跑了，就会拿到空串，
       * 而 uris[index] 为空会让下面「连续可播段」的长度算成 0 → 整段队列不下发，
       * 原生只剩一个 MediaItem，播完就停（自动连播失效的直接原因）。
       */
      let cur = audioRef.current?.src || st.src || '';
      if (!cur) {
        try {
          const d = await musicApi.url(st.queue[st.index].track, musicBitrateOf());
          if (queueSeqRef.current !== seq) return;
          cur = d.url || '';
        } catch {
          /* 取不到就退化成只下发后续预取到的部分 */
        }
      }
      /**
       * Bug2（真机日志 2026-12-01）：回到前台 / 重取链后 src 签名参数变了，
       * 队列 effect 因 src 依赖重跑并重新 setMediaItems，把播放头从 151.8s 打回 0。
       * 若「当前曲目身份 + 段基准没变」且新直链与原生已托管的直链指向同一资源，
       * 就只更新记忆、不重建队列——原生会继续从当前位置播。
       * 注意必须在 cur 确定后判断（要比对同一资源），且只挡同一首：换歌时 key 变化不挡。
       */
      const queueKey = `${st.index}:${st.queue[st.index].key}`;
      if (
        nativeQueueLiveRef.current &&
        nativeQueuedKeyRef.current === queueKey &&
        cur &&
        nativeSrcRef.current &&
        sameMediaUri(nativeSrcRef.current, cur)
      ) {
        diag('info', 'music', '队列跳过重建(同曲目重取链)', { index: st.index });
        return;
      }
      if (cur) uris[st.index] = cur;
      if (st.mode !== 'single') {
        let prefetched = 0;
        for (let i = st.index + 1; i < st.queue.length && prefetched < PREFETCH_AHEAD; i++) {
          prefetched++;
          try {
            const d = await musicApi.url(st.queue[i].track, musicBitrateOf());
            if (d.url) uris[i] = d.url;
          } catch {
            /* 这一首取不到就跳过，原生播到它之前会停，UI 侧仍可手动切歌 */
          }
        }
      }
      // 期间用户已经切歌/换队列：丢弃这次结果
      if (queueSeqRef.current !== seq) return;
      // 只把「连续可播」的一段交给原生：中间有空洞会让整段播放在第 N 首断掉
      let end = st.index;
      while (end + 1 < uris.length && uris[end + 1]) end++;
      /**
       * 每首都按「正在播放」规范清洗后下发：单行标题、歌手用「, 」连接、
       * 专辑与封面逐首带上。原生自动连播切歌时直接用这份元数据填 MediaMetadata，
       * 通知栏 / 锁屏 / 车机 / 原子随身听在连播后也不会丢专辑名和封面。
       */
      /**
       * 歌词：系统「正在播放」（锁屏、原子随身听等）只认 MediaMetadata.extras 里的
       * 歌词串，而 MediaSession 没有独立的歌词字段。所以把 LRC 原文随队列一起下发，
       * 原生在 onAddMediaItems 时补进 extras。
       *
       * 只在壳内取（web 端走自己的歌词面板，不需要这份），且串行取、每首最多等 3.5 秒：
       * 歌词拿不到不该拖慢起播，也不该让整段队列下发失败。
       */
      const lyricsOf = async (i: number, seqNow: number): Promise<string> => {
        if (!nativeMedia) return '';
        try {
          const r = await Promise.race([
            musicApi.lyric(st.queue[i].track),
            new Promise<null>((res) => setTimeout(() => res(null), 3500)),
          ]);
          if (queueSeqRef.current !== seqNow) return '';
          /**
           * 上游给的很杂：网易云是纯 LRC 文本，酷我是 [mm:ss.xx] 行，
           * 个别源会把整段 JSON.stringify 回来。只有真 LRC（首行有时间戳）
           * 才下发，否则宁可不给，免得系统「正在播放」里出现一坨乱码。
           */
          const raw = r?.lyric?.lrc;
          if (typeof raw !== 'string') return '';
          const text = raw.trim();
          if (!/^\[\d{1,3}:\d{1,2}/.test(text)) return '';
          // 单条 extras 有大小限制，正常 LRC 也就几 KB，超长截断避免 IPC 失败
          return text.length > 20000 ? text.slice(0, 20000) : text;
        } catch {
          return '';
        }
      };
      const items: {
        uri: string;
        title: string;
        artist: string;
        album: string;
        artwork?: string;
        lyrics?: string;
      }[] = [];
      for (let i = st.index; i <= end; i++) {
        const q = st.queue[i];
        const meta = normalizeNowPlaying(q.track);
        items.push({
          uri: uris[i],
          title: meta.title,
          artist: meta.artist,
          album: meta.album,
          artwork: (i === st.index ? coverRef.current : undefined) || coverProxyUrl(trackCoverUrl(q.track)) || undefined,
        });
      }
      // 只给「当前这首」和下一首取歌词：整段都取会拖慢下发，而原生真正要显示的
      // 也只有正在播的那首；切到第二首时队列会因 trackSeq 变化再走一遍本 effect。
      for (let i = 0; i <= Math.min(1, items.length - 1); i++) {
        items[i].lyrics = await lyricsOf(st.index + i, seq);
      }
      if (queueSeqRef.current !== seq) return;
      // 歌词是异步补进 items 的，队列对象本身没变：单独写进 ref，
      // 供「队列没变、只缺歌词」时补发一次（见下面的补发 effect）。
      nativeLyricsRef.current = items.map((it) => it.lyrics ?? '');
      nativeQueueLiveRef.current = true;
      const newSrc = items[0]?.uri ?? nativeSrcRef.current;
      /**
       * 关键：区分「队列内容真的变了」和「只是自动切歌让 index 指针前移」。
       *
       * 自动切歌时原生自己前移到下一首，队列内容（歌曲集合）没变，只是 index 变了。
       * 此时原生已持有整段队列并正在播新歌，若再 shellMediaQueue(items, 0) 会
       * setMediaItems 重建队列：新歌刚起步在缓冲时 getCurrentPosition()≈0，
       * startPos=0 就把播放头打回开头 —— 偶发表现为「自动切歌后（回前台时）从头重播」。
       *
       * 所以这里按「段内歌曲集合」判断：集合没变就跳过下发，原生继续播；
       * 同时**不更新** segBase（原生队列仍是原始 [A,B,C,D…]），queueIndex 在原队列里
       * 继续累加，trackSeq→全局 index 的映射依然正确。只有队列内容真变了才重建+重设 segBase。
       */
      const queueKeys = st.queue.map((q) => q.key).join('|');
      const segmentUnchanged =
        nativeQueueLiveRef.current && nativeQueueKeysRef.current === queueKeys;
      nativeQueueKeysRef.current = queueKeys;
      nativeSrcRef.current = newSrc;
      if (!useMusicPlayer.getState().wanting) {
        diag('info', 'music', '暂停中，暂不下发队列', { count: items.length });
        return;
      }
      if (segmentUnchanged) {
        diag('info', 'music', '队列段未变，跳过重建(自动切歌)', { index: st.index });
        return;
      }
      nativeSegBaseRef.current = st.index;
      shellMediaQueue(items, 0);
      nativeQueuedKeyRef.current = `${st.index}:${st.queue[st.index].key}`;
      diag('info', 'music', '原生队列已下发', { count: items.length, index: st.index });
    })();
    /**
     * 触发时机：队列内容变化 / 切歌 / 壳能力变化。
     *
     * 为什么依赖里要放「当前曲身份」而不是只看 length+index：同一歌单里换歌时
     * 长度不变、下标也可能不变（例如重播第 1 首），只靠这两个值 effect 根本不会重跑，
     * 原生就一直拿着上一次的队列（用户实测：自动连播不生效）。
     */
  }, [state.queue.length, state.index, currentQueueKey, src, nativeMedia]);

  /**
   * 补发歌词（已停用，真机日志 2026-12-01）：
   *
   * 这个 effect 早期用「只有 1 首的队列」补歌词，会调用 shellMediaQueue([单曲], 0)，
   * 把主 effect 刚下发的整段队列（4 首）替换成 1 首，导致：
   *   · 原生 queueIndex 被打回 0 → web 把 UI 从正在播的第 21 首拽回第 20 首（bug1）；
   *   · 队列重建 → 播放头归零（bug2 的一部分）。
   * 现在主队列 effect 在下发前已经 await 取好了当前+下一首歌词（items[i].lyrics），
   * 不再需要单独补发。保留本 effect 空实现仅为留档，避免有人再加回来。
   */
  useEffect(() => {
    if (!nativeMedia) return;
    void nativeLyricsRef.current; // 保留引用，防止 lint 报未使用
  }, [nativeMedia, state.index, currentQueueKey]);

  /**
   * 封面晚到补齐：队列下发时封面可能还没解析出来（/api/music/url 尚未返回），
   * 原生 MediaItem 建好后不会自己回看 store。这里走 media-meta 只更新元信息，
   * 不重建 MediaItem、不打回播放头。
   */
  useEffect(() => {
    if (!nativeMedia || !isShell()) return;
    const artwork = coverRef.current;
    if (!artwork) return;
    const t = useMusicPlayer.getState().track;
    if (!t) return;
    const meta = normalizeNowPlaying(t);
    shellMediaMeta({ title: meta.title, artist: meta.artist, album: meta.album, artwork });
  }, [state.cover, state.track?.id, nativeMedia]);

  /**
   * 流式播放（边下边播）。
   *
   * 主流播放器不会「整首下载完再放」：音频走渐进式下载，浏览器拿到头部
   * metadata 就能起播，剩余部分在后台继续拉，拖进度条时用 Range 请求补。
   * 这里显式把 preload 设成 auto（部分壳默认 metadata）并保证 crossOrigin
   * 与直链模式一致，避免 CDN 侧返回 206 被拒。
   *
   * 真正决定「快」的是服务端：/api/music/url 只做 Range: bytes=0-0 探测
   * （拿到首个字节即返回，不等整文件），直链再带 7 分钟缓存。
   */
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.preload = 'auto';
  }, [src]);

  // —— 播放 / 暂停（由用户意图驱动） ——
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !src) return;
    /**
     * 壳内有原生播放器时，出声的是原生 ExoPlayer，这个 <audio> 是静音的占位元素。
     * 它的 play() 在直链重取/切歌/回前台的时序竞争下会偶发 reject（AbortError 等），
     * 但原生一直在正常播 —— 若据此置 error 就会误报「播放失败，请重试」，
     * 而声音其实没断。所以原生托管播放时跳过这个静音元素的 play()，交给原生。
     */
    if (wanting) {
      /**
       * ★ 壳内也必须真的 play() 这个元素（2026-12-15 修「律动动画不律动」）。
       *
       * 以前这里第一行是 if (nativeMedia) return; —— 壳内永远不播这个元素。
       * 但它正是沉浸页 AnalyserNode 的信号源：元素不播 ⇒ 频谱恒 0 ⇒
       * 可视化柱子一根都不动（用户反馈「律动动画不律动了」）。
       *
       * 元素本身不会出声：建好音频图后由 outGain.gain=0 负责静音，
       * 图还没建时 audioOutputPlan 会把元素直接 muted。所以这里让它播是安全的，
       * 只是它的 play() 在直链重取/切歌/回前台的时序竞争下会偶发 reject，
       * 而原生 ExoPlayer 一直在正常播 —— 绝不能据此置 error 误报「播放失败」。
       */
      audio.play().catch((err: unknown) => {
        if (nativeMedia) return; // 原生托管出声，这里的 reject 与用户无关
        // 自动播放策略：浏览器在无用户手势时会拒绝 play()，此时提示用户点一下
        const message = err instanceof Error && /NotAllowed/i.test(err.name + err.message)
          ? '浏览器拦截了自动播放，请点击播放按钮开始'
          : '播放失败，请重试';
        useMusicPlayer.setState({ playing: false, buffering: false, error: message });
      });
    } else {
      audio.pause();
    }
  }, [wanting, src, nativeMedia]);

  /**
   * 音量 / 静音 / 倍速。
   *
   * 依赖里必须带 `track`：没有曲目时组件渲染的是精简分支
   * （`return <audio ref={audioRef} preload="auto" />`），选了歌之后才换成
   * 带 src 的完整 audio —— 那是**另一个 DOM 节点**。只写 [volume, muted, nativeMedia]
   * 的话这个 effect 在换节点时不会重跑，新 audio 就保持浏览器默认音量/静音态，
   * 表现为「选了歌，进度在走但没声音」。
   */
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    /**
     * 共享音频图建立后，createMediaElementSource 的输出受元素 muted/volume 影响：
     * 元素静音 ⇒ analyser 恒 0 ⇒ 可视化永远「模拟」。此时必须让元素保持未静音、
     * 音量 1；壳内听力上的静音交给图里的 outGain.gain=0（见 music-fullscreen.tsx）。
     * 图尚未建立（用户还没进过全屏）时维持原逻辑：壳内 Web <audio> 静音避免双声道。
     */
    const graph = sharedAudioGraphOf(audio);
    // 统一职责：元素音量/静音与 outGain 只能有一方承担用户音量，
    // 所有路径共用 audioOutputPlan，避免双重衰减或换曲后元素被重新静音。
    const plan = audioOutputPlan(Boolean(graph), nativeMedia, muted, volume);
    if (graph) graph.outGain.gain.value = plan.gain;
    audio.muted = plan.elementMuted;
    audio.volume = plan.elementVolume;
    // 原生托管：出声的是原生 ExoPlayer，音量必须单独下发，否则拖动音量条无反应。
    if (nativeMedia) shellMediaVolume(volume, muted);
  }, [volume, muted, nativeMedia, track, src]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio) audio.playbackRate = rate;
  }, [rate, src]);

  /**
   * 壳内：交给原生 ExoPlayer 出声，Web <audio> 静音但继续"跑"。
   *
   * 为什么这么改：此前原生服务和 <audio> 同时播放同一条直链——两个播放器抢音频焦点，
   * 且 App 切后台时系统只保活原生的那个，于是：
   *   · 后台声音还在，但 Web 端进度/歌词全停（UI 与实际不同步）
   *   · 切回前台 <audio> 被重置，触发续链 → 跳回第一秒（用户实测）
   * 现在 Web <audio> 只作为"时间轴驱动"（静音），声音全部由原生出，
   * 原生通过 media-state 回传 position/duration 供 UI 使用。
   */
  /**
   * 远程调试钩子：把当前播放状态和"按下播放"的能力挂到 window。
   *
   * 音乐的问题只在真的播起来时暴露，而远程测试机上没人能点歌。
   * 自检脚本据此读播放头、触发一次与用户点播放完全相同的下发。
   * 只在壳内挂载，不影响普通网页。
   */
  useEffect(() => {
    if (!isShell()) return;
    const w = window as unknown as Record<string, unknown>;
    w.__pcrMusicState = () => {
      const s = useMusicPlayer.getState();
      return {
        currentTime: s.currentTime,
        duration: s.duration,
        playing: s.playing,
        buffering: s.buffering,
        track: s.track?.name ?? null,
      };
    };
    w.__pcrDiag = { log: diag };
    /**
     * 自检入口（仅调试包会派发 pcr-autotest-play）。
     *
     * 以前只 setState({src})，而原生下发有两条必经门槛：
     *   · 单曲 effect：if (!nativeMedia || !src || !track) return;
     *   · 队列 effect：if (queue.length === 0 || index < 0) return;
     * 没有 track 和 queue 时两条都不走，表现为「自检触发了但什么都没播」。
     * 这里补一首占位曲目建好队列，让自检走的是和用户点歌完全相同的路径。
     */
    const onAuto = (e: Event) => {
      const d = (e as CustomEvent).detail as { url?: string; id?: string } | undefined;
      if (!d?.url) return;
      const st0 = useMusicPlayer.getState();
      const probe: MusicTrack = st0.track ?? {
        sourceKey: 'netease',
        id: d.id || '509781655',
        source: 'netease',
        name: '自检曲目',
        artist: [],
        album: '',
        duration: st0.duration || 0,
      };
      useMusicPlayer.setState({
        queue: st0.queue.length > 0 ? st0.queue : [{ track: probe, key: 'netease:' + probe.id }],
        index: st0.index >= 0 ? st0.index : 0,
        track: probe,
        src: d.url,
        wanting: true,
        playing: false,
        buffering: true,
      });
      diag('info', 'music', '自检触发播放', { src: String(d.url).slice(0, 40) });
    };
    window.addEventListener('pcr-autotest-play', onAuto);
    return () => window.removeEventListener('pcr-autotest-play', onAuto);
  }, []);

  useEffect(() => {
    if (!nativeMedia || !src || !track) return;
    /**
     * TV 壳没有原生播放器（ShellBridge 对 media-* 只应答 ok），
     * 声音必须由 Web <audio> 出：所以 TV 上绝不能静音，也绝不能跳过 timeupdate，
     * 否则就是用户看到的「进度条和歌词不动」。
     */
    if (!nativeMedia) return;
    const audio = audioRef.current;
    // 静音：避免与原生 ExoPlayer 双声道叠加。
    // 同时彻底降为 0 音量：部分机型 muted 属性被 ExoPlayer 抢焦点后会失效，
    // 出现"两个声音叠在一起"。
    if (audio) {
      /**
       * 换曲（src 变化）时不能再无条件把元素静音：图建立后 analyser 需要元素有信号，
       * 壳内听力静音由 outGain=0 负责。这里用与音量 effect 同一套计划，
       * 保证「换歌后 analyser 恒 0」不再发生。
       */
      const graph = sharedAudioGraphOf(audio);
      const plan = audioOutputPlan(Boolean(graph), nativeMedia, useMusicPlayer.getState().muted, useMusicPlayer.getState().volume);
      if (graph) graph.outGain.gain.value = plan.gain;
      audio.muted = plan.elementMuted;
      audio.volume = plan.elementVolume;
    }
    /**
     * 同一首歌、原生已经在放同一条直链时不要再下发 media-play。
     *
     * 用户的日志里播放头会从 18.1 秒突然回到 0.5 秒：那是原生 setMediaItem+prepare
     * 把播放位置清零。触发它的正是"重新取链后 src 变了"——直链带签名参数，
     * 同一首歌重取一次字符串就不同，于是 play() 认为换歌了，整首重开。
     * 这里用「同一首歌 + 原生已有队列」挡掉重复下发；真正换歌由下面的队列 effect 负责。
     */
    const curUri = nativeSrcRef.current;
    if (curUri && sameMediaUri(curUri, src)) return;
    nativeSrcRef.current = src;
    shellMediaPlay(src, {
      title: track.name,
      artist: track.artist.join(' / '),
      album: track.album,
      // 通知栏/锁屏封面：优先用服务端解析到的封面（本地公式已失效）
      artwork: coverProxyUrl(state.cover ?? trackCoverUrl(track)) ?? undefined,
      duration: duration || track.duration,
      id: track.id,
    });
    // 只在直链变化时下发一次，避免进度更新时反复调用原生层
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, nativeMedia]);

  /**
   * 壳内进度以原生播放器为准：<audio> 在后台会被系统挂起，它的 currentTime
   * 不再可靠。订阅 media-state 把原生的 position/duration 写回 store。
   */
  useEffect(() => {
    if (!nativeMedia) return;
    return onMediaState((st) => {
      const patch: { currentTime?: number; duration?: number; playing?: boolean; buffering?: boolean } = {};
      /**
       * 位置只在原生真的在播、或明确暂停时才写。
       * 之前的版本只在 playWhenReady 为真时原生才上报进度，缓冲/恢复期间一律静默，
       * web 侧于是既没有进度条走动也没有歌词滚动（用户实测「进度条和歌词不动」）。
       *
       * ★ 单位契约（2026-11-05 真机 CDP 实测定位）：
       *   ShellProtocol.emitMediaState 在 Android 侧已经做过 /1000.0，
       *   回传给 web 的 position/duration **就是秒**（seek 方向 shellMediaSeek 也是秒）。
       *   这里曾又除了一次 1000，把 320 秒压成 0.32、111.4 秒压成 0.11，
       *   表现正是用户反复反馈的「进度条焊死、歌词不动、曲长 0.2」。
       *   绝不能再除；也不要改用毫秒——全链路统一按秒。
       */
      // 换算集中到 media-units（原生回传即秒，绝不能除 1000），改动必须过 media-units.test.ts
      const posSt = st.status;
      const posSec = posSt === 'paused' ? undefined : nativePositionSeconds(st.position);
      /**
       * 暂停态**绝不写位置**。
       * 原生暂停时可能回传 -1（未知）或缓冲被卸掉后的 0，写进去就是
       * 「一按暂停，进度条和歌词跳回开头」，用户读成「暂停后重新播放」。
       * 暂停期间进度就停在用户按下那一刻，恢复播放后原生会立刻回传真实位置。
       */
      if (posSec !== undefined) patch.currentTime = posSec;
      const durSec = nativeDurationSeconds(st.duration);
      if (durSec !== undefined) patch.duration = durSec;
      if (st.status === 'playing') { patch.playing = true; patch.buffering = false; }
      else if (st.status === 'paused') {
        /**
         * 原生 pause 有两种来源：用户按暂停、以及 ExoPlayer 音频输出交接时的瞬时停顿。
         * 后者会让进度条无故停住。只在原生明确报告非播放中且已有进度回传时才认。
         */
        patch.playing = false;
      }
      else if (st.status === 'buffering') patch.buffering = true;
      if (Object.keys(patch).length > 0) useMusicPlayer.setState(patch);
      /**
       * 原生自己播到下一首（整队列托管）：把 store 的曲目同步过去，
       * 否则 UI 会一直显示上一首，而声音已经换了（「自动连播但对不上歌名」）。
       * seq 变化只处理一次。
       */
      /**
       * 换歌判据（真机日志 2026-12-01 修正）：
       * **trackSeq 是唯一可信信号**。原生 noteAutoAdvance 只在真换歌时 ++；
       * 队列重建（补发歌词 / 回前台）不会动它，但会把 queueIndex 打回 0。
       * 旧逻辑把 queueIndex 也当换歌信号，于是「自动切到 21 → 歌词补发把
       * queueIndex 打回 0」被误判成切回 20，UI 显示成上一首（用户反馈的 bug）。
       * 现统一交给 resolveTrackChange：trackSeq 优先，queueIndex 仅在
       * trackSeq 完全缺失时作为「同段内向前推进」的后备。
       */
      const change = resolveTrackChange(
        { trackSeq: st.trackSeq, queueIndex: st.queueIndex, queueCount: st.queueCount },
        { seq: nativeSeqRef.current >= 0 ? nativeSeqRef.current : null, index: nativeIdxRef.current }
      );
      if (change) {
        // 必须在覆盖基准之前判断「是不是首次」：覆盖后 ref 恒有值会永远当非首次
        const hadBaseline = nativeIdxRef.current >= 0 || nativeSeqRef.current >= 0;
        const first = !hadBaseline;
        nativeSeqRef.current = change.next.seq ?? -1;
        nativeIdxRef.current = change.next.index;
        /**
         * 原生回传的 queueIndex 是「本次下发给它的那一段」里的下标，不是整个歌单的下标。
         * 下发时只挑了「从当前首开始连续可播」的一段，所以这里要先还原成全局下标，
         * 否则连播第二首就会对错歌名（甚至越界）。
         */
        const st2 = useMusicPlayer.getState();
        const segBase = nativeSegBaseRef.current;
        const globalIndex = segBase + (change.globalIndexHint ?? 0);
        /**
         * sameTrack：还原后的全局下标就是当前 UI 曲目 → 不是换歌，绝不动播放头。
         * 只有 trackSeq 明确变化且真的换到另一首时才对齐 UI。
         */
        const sameTrack = globalIndex === st2.index;
        if (!first && !sameTrack && globalIndex >= 0 && globalIndex < st2.queue.length) {
          // 不动 src/wanting：原生已经在放新歌了，这里只对齐 UI 曲目
          const nextTrack = st2.queue[globalIndex].track;
          useMusicPlayer.setState({
            index: globalIndex,
            track: nextTrack,
            currentTime: 0,
            // 新歌时长以「原生回传的真实值」为准；source duration 只是源数据估算，
            // 不能回落到上一首的 st2.duration（会显示上一首的曲长）。
            duration: st2.duration || nextTrack.duration || 0,
            playing: true,
            wanting: true,
            error: null,
            cover: null,
          });
          diag('info', 'music', '原生自动切歌', { index: globalIndex });
        } else if (!first && sameTrack && posSec !== undefined && posSec < 3) {
          // 同一首从头重播（列表循环到它自己）：把 UI 进度对齐到开头，别停在上一轮的位置
          useMusicPlayer.setState({ currentTime: posSec });
        }
      }
      if (st.status === 'diag') {
        // 原生侧的内部决策（seek 被忽略、队列被跳过等）：用户看不到，只能靠日志
        diag('info', 'music', 'native-diag', { reason: st.reason ?? '' });
        return;
      }
      if (st.status === 'error') {
        // 原生播放失败此前完全静默（诊断日志里一条都没有），这里必须打出来
        diag('error', 'music', 'native-error', { reason: st.reason ?? '未知' });
        return;
      }
      /**
       * 原生状态心跳：**必须节流**。
       *
       * 原生每 500ms 回传一次，而诊断日志是 300 条环形缓冲——不节流的话 2.5 分钟
       * 就被心跳刷满，「原生队列已下发」「原生自动切歌」「取链成功」这些关键决策
       * 全被挤掉，等于白装日志（用户反馈过「没日志可发」）。所以：
       *   · 状态变化（playing↔paused↔buffering）立刻记一条；
       *   · 同状态每 10 秒最多记一条，只用来确认「整体还在走」。
       */
      const nowMs = Date.now();
      const statusChanged = st.status !== lastLoggedStatusRef.current;
      if (statusChanged || nowMs - lastLoggedAtRef.current >= 10_000) {
        lastLoggedStatusRef.current = st.status;
        lastLoggedAtRef.current = nowMs;
        diag('info', 'music', 'media-state', {
          status: st.status,
          pos: typeof st.position === 'number' ? Math.round(st.position * 10) / 10 : undefined,
          dur: typeof st.duration === 'number' ? Math.round(st.duration) : undefined,
        });
      }
    });
  }, [nativeMedia]);

  /**
   * 「最近播放」镜像：写 localStorage 供遥控页（/devices）推送当前媒体时读取。
   *
   * 为什么要镜像：player-store 只是内存态，SPA 内从 /music 跳到 /devices 还在，
   * 但用户直接刷新 /devices 或从书签打开就没了。这里在曲目变化时落一份，
   * 遥控页读取时按 12h TTL 判新鲜度（见 src/lib/music/now-playing.ts）。
   * 写失败（隐私模式）静默——镜像只是兜底，不能影响播放。
   */
  useEffect(() => {
    saveNowPlayingSnapshot(musicSnapshotOf(track));
  }, [track]);

  /**
   * MediaSession：锁屏 / 耳机线控 / 通知栏 / 车机 / 第三方「正在播放」读取器
   * （安卓上原子随身听、系统音乐控制中心都走这里）。
   *
   * 元数据必须按 W3C Media Session 规范给：单行纯文本、歌手用「, 」分隔、
   * artwork 的 sizes 必须是真实尺寸。以前写死 300x300 + 「/」分隔，部分系统会
   * 显示成一长串或被判成非法而整块丢弃 —— 统一走 normalizeNowPlaying。
   * 同时把这套规范元数据下发给桌面壳（Windows 任务栏 / macOS 正在播放），
   * 让全端显示一致。
   */
  useEffect(() => {
    const meta = normalizeNowPlaying(track);
    /**
     * 封面优先级：store.cover（/api/music/url 现取的，最可靠）→ 本地已解析的
     * trackCoverUrl。曾经只认 trackCoverUrl，而它依赖按 id 查 override，点歌后
     * 换源得到的那首不在列表里 → 系统「正在播放」永远没有封面。
     */
    const rawCover = state.cover || trackCoverUrl(track);
    const art = artworkEntries(coverProxyUrl(rawCover));
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      if (!track) {
        ms.metadata = null;
      } else {
        try {
          ms.metadata = new MediaMetadata({
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            artwork: art,
          });
        } catch {
          /* 老浏览器忽略 */
        }
      }
      ms.playbackState = playing ? 'playing' : 'paused';
    }
    // 桌面壳：任务栏缩略图/悬停卡片与系统「正在播放」
    if (isShell() && track) {
      shellMediaMeta({
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        artwork: art[0]?.src,
      });
    }
  }, [track, playing, state.cover]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => useMusicPlayer.setState({ wanting: true })],
      ['pause', () => useMusicPlayer.setState({ wanting: false })],
      ['previoustrack', () => void handlePrev()],
      ['nexttrack', () => void handleNext()],
      ['seekto', (d) => {
        const pos = (d as MediaSessionActionDetails).seekTime ?? 0;
        const audio = audioRef.current;
        if (!audio) return;
        audio.currentTime = pos;
        useMusicPlayer.setState({ currentTime: pos });
        if (nativeMedia) shellMediaSeek(pos, nativeSrcRef.current ?? undefined);
      }],
    ];
    for (const [action, handler] of handlers) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* 不支持的动作忽略 */
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          ms.setActionHandler(action, null);
        } catch {
          /* ignore */
        }
      }
    };
    // handlePrev/handleNext 由下方定义，均为稳定引用（useCallback）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // —— 直链到期前主动续链 ——
  useEffect(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    const expiresAt = useMusicPlayer.getState().expiresAt;
    if (!expiresAt || !playing) return;
    const delay = Math.max(5000, expiresAt - Date.now() - 20_000);
    refreshTimerRef.current = setTimeout(() => {
      const cur = useMusicPlayer.getState();
      if (!cur.track || !cur.playing) return;
      void refreshUrlAndResume(cur.currentTime);
    }, delay);
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.expiresAt, playing]);

  /**
   * 重新取链并续播到指定位置。
   * 供三条路径共用：audio error、到期前续链、用户手动点「重连」。
   */
  const refreshUrlAndResume = useCallback(
    async (resumeAt: number) => {
      const cur = useMusicPlayer.getState();
      const target = cur.track;
      if (!target) return;
      const { state: nextState, canRetry } = beginRefresh(cur.refresh);
      useMusicPlayer.setState({ refresh: nextState });
      if (!canRetry) {
        useMusicPlayer.setState({ playing: false, wanting: false, buffering: false });
        toast(refreshLabel(nextState) || '音源重连失败', 'error');
        return;
      }
      const key = target.source + ':' + target.id;
      requestedKeyRef.current = key;
      try {
        // 加时间戳参数，绕开浏览器对同一直链的失败缓存
        const data = await musicApi.url(target, musicBitrateOf());
        if (requestedKeyRef.current !== key) return;
        if (!data.url) {
          const { state: s2 } = beginRefresh(useMusicPlayer.getState().refresh);
          useMusicPlayer.setState({ refresh: s2, playing: false, wanting: false, buffering: false });
          toast(data.error || '音源重连失败', 'error');
          return;
        }
        const audio = audioRef.current;
        /**
         * ★ 壳内不碰播放头（2026-12-16 修「外部打断后从头播/播上一首」）。
         *
         * 壳内出声的是原生 ExoPlayer，它自己持有队列与播放头；web 的 currentTime
         * 只是它的回显，被外部音频焦点打断时可能停在旧值（真机日志：原生 paused
         * pos=93.5，而 web 记的 at=18）。这里若把 18 写回 store 再 seek，
         * 原生就被拖回 18s —— 用户看到的就是「打断之后从头/从上一首开始播」。
         *
         * 所以壳内只刷新直链与到期时间，位置完全交给原生：
         * 不写 currentTime、不动 audio.currentTime、不 seek。
         */
        const inShellNow = hasNativeMedia();
        const seekTo = resumePosition(resumeAt, useMusicPlayer.getState().duration, audio?.duration ?? 0);
        resumeAtRef.current = inShellNow ? null : seekTo;
        useMusicPlayer.setState({
          src: data.url,
          expiresAt: data.expiresAt ?? null,
          resolvedSource: data.resolvedSource ?? target.source,
          ...(inShellNow ? {} : { currentTime: seekTo }),
          refresh: endRefresh(useMusicPlayer.getState().refresh),
          wanting: true,
          buffering: true,
        });
        if (audio && !inShellNow) {
          audio.currentTime = seekTo;
          void audio.play().catch(() => {});
        }
        toast('已重新连接音源，续播中', 'success');
      } catch (err) {
        const { state: s2, canRetry: canRetry2 } = beginRefresh(useMusicPlayer.getState().refresh);
        useMusicPlayer.setState({ refresh: s2 });
        if (!canRetry2) {
          useMusicPlayer.setState({ playing: false, wanting: false, buffering: false });
          toast('音源重连失败，请换一首或稍后重试', 'error');
        } else {
          // 还有次数：延迟后自动再试
          setTimeout(() => void refreshUrlAndResume(resumeAt), 800);
        }
        void err;
      }
    },
    [toast]
  );

  const handleEnded = useCallback(() => {
    /**
     * 壳内 Audio 元素静音，且后台时会被系统挂起，ended 根本不可靠；
     * 自动连播由原生整队列负责（见下面的 media-queue），这里只在原生
     * 也报告队列已尽时做一次兜底。
     */
    if (nativeMedia) return;
    useMusicPlayer.getState().saveHistory(useMusicPlayer.getState().duration);
    const mode = useMusicPlayer.getState().mode;
    if (mode === 'single') {
      // 单曲循环：稍等再重播，避免立刻再次触发 ended
      setTimeout(() => {
        const audio = audioRef.current;
        if (audio) {
          audio.currentTime = 0;
          void audio.play().catch(() => {});
        }
      }, SINGLE_LOOP_GAP_MS);
      return;
    }
    useMusicPlayer.getState().next(true);
  }, [nativeMedia]);

  /**
   * 封面：本地公式已不可信（网易云 base64(picId) 实测 404），
   * 真正的封面地址来自 /api/music/url 返回的 cover（服务端 song detail 的 album.picUrl）。
   * 这里只在「能本地算出」时覆盖，否则保留取链写入的 cover，绝不主动清空——
   * 之前无条件 setState({cover:null}) 会把刚取到的封面抹掉，表现为「音乐没有封面」。
   */
  useEffect(() => {
    if (!track) return;
    const direct = trackCoverUrl(track);
    if (direct) useMusicPlayer.setState({ cover: direct });
  }, [track]);

  /**
   * 切前后台留痕：本次「切后台停止 / 切回进度跳 0」的问题都发生在这个边界上，
   * 没有记录就只能靠猜。只记状态与时间点，不记曲名与账号。
   */
  useEffect(() => {
    const onVisible = (visible: boolean) => {
      const st = useMusicPlayer.getState();
      diag('info', 'music', visible ? '回到前台' : '切到后台', {
        playing: st.playing,
        wanting: st.wanting,
        buffering: st.buffering,
        at: Math.round(st.currentTime || 0),
      });
    };
    const handler = () => onVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  }, []);

  // 壳内告知暂停/播放状态 + 屏幕常亮（TV 播放必需）
  useEffect(() => {
    if (!isShell()) return;
    /**
     * 注意：屏幕常亮对所有壳都下发（电视上尤其需要，否则播着播着息屏），
     * 但 media-play/pause 只有带原生播放器的壳才发——TV / Windows 壳没有
     * 原生播放器，发了也没人播，反而会让 store 与真实出声脱节。
     */
    shellKeepAwake(playing);
    if (!nativeMedia) return;
    /**
     * 用户意图优先于原生回传的状态。
     * 之前只在 playing 翻转时下发；而「点暂停 → 原生缓冲未完成又自己开播」会让
     * playing 被 media-state 重新写成 true，于是下发 media-play，声音继续。
     * 这里改由 wanting 驱动：wanting=false 就压住原生（holdPaused 会清 playWhenReady）。
     */
    if (!wanting) {
      shellMediaPause();
      return;
    }
    /**
     * wanting=true 就直接下发播放，**不要再判 playing**。
     *
     * 这里原来是 if (playing) play else pause：用户点暂停后 wanting 与 playing
     * 同时为 false，再点播放只把 wanting 置回 true、playing 仍是 false，
     * 于是又走进 else 发了一次 media-pause —— 表现就是「暂停之后再也播不起来」。
     * 以前能播，是靠壳内 <audio> 的 onPlaying 回声把 playing 打回 true 兜住的；
     * 那个回声现在被 nativeMedia 挡住了（它本来就不该改壳内状态），隐患才露出来。
     *
     * 播放态的唯一真相来源是原生回传的 media-state：用户想播就告诉原生播，
     * 真实状态由它回传，UI 不再自己推演。
     */
    shellMediaPlay(useMusicPlayer.getState().src ?? '', {
      title: track?.name ?? '',
      artist: track?.artist.join(' / '),
      album: track?.album,
      /**
       * 封面必须一起下发：原生拿不到 artwork 就完全不会去下载，
       * 系统「正在播放」/原子随身听/锁屏的 artwork 永远是 null（只剩歌名）。
       * coverRef 里是已经解析好的 /api/proxy 地址，原生 ArtFetcher 会转成回环地址去取。
       */
      artwork: coverRef.current ?? undefined,
      duration: duration || track?.duration,
      id: track?.id,
    });
    // 只在意图/播放状态翻转时同步，进度更新不重复下发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, wanting, nativeMedia]);

  useEffect(() => {
    if (!nativeMedia) return;
    return () => shellMediaStop();
  }, [nativeMedia]);

  const seek = (pos: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = Math.max(0, Math.min(pos, duration || audio.duration || 0));
    audio.currentTime = target;
    useMusicPlayer.setState({ currentTime: audio.currentTime });
    // 壳内出声的是原生播放器：seek 必须同时下发给它，否则只是"网页时间轴"跳了。
    // 带上原生真正加载的直链：store.src 可能已被重新取链刷新成新的签名值，
    // 原生按 uri 匹配会判定"不是这首"而直接忽略这次 seek（表现为拖了没反应）。
    if (nativeMedia) shellMediaSeek(target, nativeSrcRef.current ?? undefined);
  };

  const cover = state.cover || trackCoverUrl(track);
  // 拖动结束（或超时兜底）时真正 seek 到目标位置
  const progress = useSeekingValue(currentTime, duration, (v) => {
    const audio = audioRef.current;
    if (!audio) return;
    const d = duration || audio.duration || 0;
    const target = Math.max(0, Math.min(v, d));
    audio.currentTime = target;
    useMusicPlayer.setState({ currentTime: target });
    // 壳内拖进度条：原生必须收到同一个位置，否则"网页跳了、声音没跳"（用户实测拖不动）
    if (nativeMedia) shellMediaSeek(target, nativeSrcRef.current ?? undefined);
  });
  const hasTrack = Boolean(track);

  // 无曲目时不占位（避免首页底部留白）
  if (!hasTrack) {
    return <audio ref={audioRef} preload="auto" crossOrigin="anonymous" />;
  }

  const modeIcon =
    mode === 'single' ? <SingleLoopIcon className="w-5 h-5" /> : mode === 'shuffle' ? <ShuffleIcon className="w-5 h-5" /> : <ListLoopIcon className="w-5 h-5" />;

  const connecting = Boolean(refresh.retrying) || (buffering && wanting);

  return (
    <>
      {/* 播放引擎：唯一的 audio 元素 */}
      <audio
        ref={audioRef}
        src={src || undefined}
        preload="auto"
        /**
         * 网易云 CDN（m801.music.126.net）支持 CORS（Access-Control-Allow-Origin: *、
         * Allow-Headers/Methods 含 Range），直链跨域且未开 CORS 模式时 Web Audio 会把
         * createMediaElementSource 的输出静音 → analyser 全 0，可视化变成一排死柱。
         * 开 anonymous 后频谱可读；壳内声音仍走原生 ExoPlayer，Web audio 本就静音，
         * 这里只让时间轴驱动 + 分析器可读，不影响播放与续链（src 变化时 React 保留同一节点）。
         */
        crossOrigin="anonymous"
        onPlay={() => {
          // 壳内 <audio> 是静音占位，onPlay 只是原生 ExoPlayer 的"回声"：
          // 若也把 wanting 置 true，用户点暂停后这里又把意图改回播放，
          // 1109 分支随即下发 media-play 把原生重新拉起 —— 表现为「按了暂停又自己唱起来」。
          // 壳内播放状态唯一可信来源是原生回传的 media-state，这里直接忽略。
          if (nativeMedia) return;
          useMusicPlayer.setState({ playing: true, buffering: false, wanting: true });
        }}
        /**
         * 壳内音频元素的 play/pause 不是"事实"，只是"回声"：
         * ExoPlayer 从暂停恢复时会短暂 detach/re-attach 音频输出，WebView 的
         * MediaElement 随即收到一次 pause，把 store 的 playing 打成 false。
         * 结果：页面以为已暂停 → 关掉屏幕常亮、下发 media-pause 把原生也停了，
         * 表现为「切到后台/切回来之后就不播了」（用户实测）。
         * 壳内播放状态唯一可信来源是原生回传的 media-state，这里直接忽略。
         */
        onPause={() => { if (!nativeMedia) useMusicPlayer.setState({ playing: false }); }}
        /**
         * 同 onPlay / onPause：壳内这两个事件也只是 ExoPlayer 的回声。
         * onPlaying 尤其危险 —— 它会把 playing 打回 true，用户暂停后
         * 「playing 翻转」又触发一轮同步：虽然 wanting 分支会压住原生，
         * 但 UI 会闪一下播放态，还白白多一次 pause/play 来回。
         */
        onWaiting={() => { if (!nativeMedia) useMusicPlayer.setState({ buffering: true }); }}
        onPlaying={() => { if (!nativeMedia) useMusicPlayer.setState({ buffering: false, playing: true }); }}
        onLoadStart={() => {
          // 新直链（换曲 / 重连锁）开始加载：播放头先归零，避免拿上一首的进度去续播
          if (nativeMedia) return;
          resumeAtRef.current = null;
        }}
        onCanPlay={(e) => {
                  const st = useMusicPlayer.getState();
                  useMusicPlayer.setState({ buffering: false });
                  if (isShell()) {
                    /**
                     * 壳内不做任何 seek：出声的是原生 ExoPlayer，它有自己的播放头。
                     * 拿挂起的 Web 进度去设 el.currentTime 只会让两边越跑越偏。
                     */
                    return;
                  }
                  // 续播位置以 ref 为准（store 可能已被原生/其它事件改写）
                  const resumeAt = resumeAtRef.current ?? st.pendingSeek;
                  resumeAtRef.current = null;
                  if (resumeAt != null) {
                    useMusicPlayer.setState({ pendingSeek: null });
                    const el = e.currentTarget;
                    try {
                      el.currentTime = resumeAt;
                      st.setTime(resumeAt, st.duration);
                      if (st.wanting) void el.play().catch(() => {});
                    } catch {
                      /* seek 失败不影响播放 */
                    }
                  }
                }}
        onTimeUpdate={(e) => {
          const audio = e.currentTarget;
          /**
           * 壳内音频元素只负责"喂曲"给原生，它的时间轴与真实出声不同步
           * （后台被挂起、恢复后被重置为 0）。这里若把它的 currentTime 写进 store，
           * 就会出现「切回前台进度条先跳 0 再跳回来」（用户实测）。
           * 壳内的播放头一律以 media-state 为准。
           */
          if (nativeMedia) return;
          const pos = audio.currentTime;
          useMusicPlayer.setState({
            currentTime: pos,
            duration: Number.isFinite(audio.duration) ? audio.duration : useMusicPlayer.getState().duration,
          });
          // 进度写库节流：每 5 秒或位置跳变 30 秒以上才写一次
          if (shouldSaveProgress(lastSaveRef.current, Date.now(), Math.abs(pos - lastSavePosRef.current))) {
            lastSaveRef.current = Date.now();
            lastSavePosRef.current = pos;
            useMusicPlayer.getState().saveHistory(pos);
          }
        }}
        onLoadedMetadata={(e) => {
          const audio = e.currentTarget;
          useMusicPlayer.setState({ duration: normalizeDuration(audio.duration) || useMusicPlayer.getState().duration });
        }}
        onEnded={handleEnded}
        onError={(e) => {
          // 壳内有原生播放器时，出声的是原生 ExoPlayer，这个 <audio> 是静音占位。
          // 切后台 / 直链重取 / 回前台的时序竞争会让静音元素偶发触发 error 事件，
          // 但原生一直在正常播 —— 若据此置 error 就会误报「音频加载失败」。
          if (nativeMedia) return;
          const audio = e.currentTarget;
          const st = useMusicPlayer.getState();
          /**
           * 续播位置不能取 audio.currentTime：
           * Android WebView 切后台再回来时，音频元素会被系统重置，此时
           * audio.currentTime 已经是 0。拿它去续链就会「跳回第一秒」（用户实测）。
           * 正确做法是用 store 里最后一次记录的播放头，并在它为 0/不可信时
           * 退回 pendingSeek。只有两者都拿不到才从 0 开始。
           */
          const remembered = Math.max(st.currentTime || 0, st.pendingSeek ?? 0);
          const live = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
          // 元素被重置（live 明显小于已记录进度）时，以记录的为准
          const resumeFrom = live > 1 ? live : remembered;
          const info = { code: audio.error?.code ?? 0, currentTime: resumeFrom, duration: audio.duration };
          diag('warn', 'music', '音频元素报错', {
            code: info.code,
            live: Math.round(live),
            remembered: Math.round(remembered),
            attempts: refresh.attempts,
          });
          // 直链失效（签名过期 / 源站限流）：自动重新取链并续播到原位置
          if (shouldRefreshUrl(info) && refresh.attempts <= MAX_REFRESH_RETRY) {
            void refreshUrlAndResume(resumeFrom);
          } else if (useMusicPlayer.getState().src) {
            useMusicPlayer.setState({ playing: false, wanting: false, buffering: false, error: '音频加载失败，请重试或换一首' });
          }
        }}
      />

      {/* 底部常驻播放条：手机紧凑 / 桌面信息完整 / TV 大字号 */}
      <div
        className={cn(
          'fixed left-0 right-0 z-40 border-t border-line bg-surface/95 backdrop-blur',
          // 小屏：底部导航栏式两段布局；桌面：单行三段
          'bottom-0',
          'px-3 sm:px-4',
          isTv ? 'py-3' : 'py-2'
        )}
        role="contentinfo"
        aria-label="音乐播放条"
      >
        {/* 进度条：整条宽度，手机上也能精确拖 */}
        <div className="flex items-center gap-2 mb-1.5">
          <span className={cn('tabular-nums text-faint shrink-0', isTv ? 'text-sm w-14 text-right' : 'text-[11px] w-10 text-right')}>
            {formatTime(progress.value)}
          </span>
          <input
            type="range"
            min={0}
            max={Math.max(1, duration || track?.duration || 1)}
            step={0.5}
            value={progress.value}
            aria-label="播放进度"
            data-tv-focusable
            className="flex-1 h-1.5 accent-[rgb(var(--c-accent))] cursor-pointer"
            onPointerDown={progress.begin}
            onInput={(e: React.FormEvent<HTMLInputElement>) => progress.change(Number(e.currentTarget.value))}
            onChange={(e) => progress.change(Number(e.target.value))}
            onPointerUp={progress.end}
            onPointerCancel={progress.end}
            onTouchStart={progress.begin}
            onTouchEnd={progress.end}
            onTouchCancel={progress.end}
            onBlur={progress.end}
            style={{ touchAction: 'none' }}
            onKeyDown={(e) => {
              // TV 遥控左右键微调 5 秒
              if (e.key === 'ArrowRight') seek(Math.min((duration || 0), progress.value + 5));
              if (e.key === 'ArrowLeft') seek(Math.max(0, progress.value - 5));
            }}
          />
          <span className={cn('tabular-nums text-faint shrink-0', isTv ? 'text-sm w-14' : 'text-[11px] w-10')}>
            {formatTime(duration || track?.duration || 0)}
          </span>
        </div>

        <div className={cn('flex items-center gap-3', isTv && 'gap-5')}>
          {/* 封面 + 歌名（点击展开全屏播放页） */}
          <button
            type="button"
            data-tv-focusable
            onClick={() => useMusicPlayer.setState({ fullscreen: true })}
            className="flex items-center gap-2.5 min-w-0 flex-1 sm:flex-none sm:max-w-[34%] text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            title="展开播放页"
            aria-label="展开播放页"
          >
            <span className={cn('relative shrink-0 overflow-hidden rounded-md bg-chip', isTv ? 'w-14 h-14' : 'w-10 h-10 sm:w-11 sm:h-11')}>
              {cover ? (
                <SmartImage url={cover} mode="proxy" alt={track?.name || '封面'} className="w-full h-full object-cover" />
              ) : (
                <MusicNoteIcon className="w-5 h-5 absolute inset-0 m-auto text-faint" />
              )}
              {connecting && (
                <span className="absolute inset-0 bg-black/50 flex items-center justify-center">
                  <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" aria-hidden />
                </span>
              )}
            </span>
            <span className="min-w-0">
              <span className={cn('block truncate font-medium text-content', isTv ? 'text-lg' : 'text-sm')}>
                {track?.name}
              </span>
              <span className={cn('block truncate text-muted', isTv ? 'text-sm' : 'text-xs')}>
                {connecting
                  ? refreshLabel(refresh) || '正在缓冲…'
                  : error
                    ? error
                    : track?.artist.join(' / ') || '未知歌手'}
              </span>
            </span>
          </button>

          {/* 控制区 */}
          <div className={cn('flex items-center gap-1 shrink-0', isTv && 'gap-2')}>
            <IconBtn label={playModeLabel(mode)} onClick={() => state.cycleMode()} tv={isTv} active={mode !== 'list'}>
              {modeIcon}
            </IconBtn>
            <IconBtn label="上一首" onClick={() => void handlePrev()} tv={isTv} className="hidden xs:inline-flex sm:inline-flex">
              <PrevIcon className={isTv ? 'w-7 h-7' : 'w-6 h-6'} />
            </IconBtn>
            <button
              type="button"
              data-tv-focusable
              onClick={() => state.toggle()}
              aria-label={playing ? '暂停' : '播放'}
              title={playing ? '暂停' : '播放'}
              className={cn(
                'inline-flex items-center justify-center rounded-full bg-accent text-on-accent hover:bg-accent-hover transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                isTv ? 'w-14 h-14' : 'w-10 h-10'
              )}
            >
              {playing ? <PauseIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} /> : <PlayIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />}
            </button>
            <IconBtn label="下一首" onClick={() => void handleNext()} tv={isTv}>
              <NextIcon className={isTv ? 'w-7 h-7' : 'w-6 h-6'} />
            </IconBtn>
            {refresh.failed && (
              <IconBtn label="重连音源" onClick={() => { useMusicPlayer.setState({ refresh: resetRefresh() }); void refreshUrlAndResume(currentTime); }} tv={isTv}>
                <RefreshIcon className={isTv ? 'w-7 h-7' : 'w-6 h-6'} />
              </IconBtn>
            )}
          </div>

          {/* 右侧：音量（桌面） / 歌词 / 队列 / 详情 */}
          <div className="hidden lg:flex items-center gap-2 shrink-0">
            <IconBtn label={muted ? '取消静音' : '静音'} onClick={() => state.setMuted(!muted)} tv={isTv}>
              {muted || volume === 0 ? <MuteIcon className="w-5 h-5" /> : <VolumeIcon className="w-5 h-5" />}
            </IconBtn>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              aria-label="音量"
              data-tv-focusable
              className={cn('accent-[rgb(var(--c-accent))] cursor-pointer', isTv ? 'w-32 h-2' : 'w-24 h-1.5')}
              onChange={(e) => {
                state.setVolume(Number(e.target.value));
                if (Number(e.target.value) > 0 && muted) state.setMuted(false);
              }}
            />
            <select
              value={rate}
              aria-label="播放速度"
              data-tv-focusable
              className="bg-chip border border-line rounded-md text-xs px-1.5 py-1 text-muted"
              onChange={(e) => state.setRate(Number(e.target.value))}
            >
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                <option key={r} value={r}>
                  {r}x
                </option>
              ))}
            </select>
            {/*
              音质快切：切档后立刻用新码率重取当前曲的直链并从当前播放位置续播，
              不必等这首放完。默认省流 128k —— 320k 一首约 9 MB，移动网络下
              整张专辑就是一百多兆（用户实测「每次都最高太费流量」）。
            */}
            <select
              value={String(musicBitrate)}
              aria-label="音质"
              title="音质：码率越高越费流量，切档立即生效"
              data-tv-focusable
              className="bg-chip border border-line rounded-md text-xs px-1.5 py-1 text-muted"
              onChange={(e) => {
                const next = Number(e.target.value) === 320 ? 320 : Number(e.target.value) === 192 ? 192 : 128;
                useAppStore.getState().updateSettings({ musicBitrate: next as 128 | 192 | 320 });
                void refreshUrlAndResume(useMusicPlayer.getState().currentTime);
              }}
            >
              <option value="128">128k</option>
              <option value="192">192k</option>
              <option value="320">320k</option>
            </select>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <IconBtn label="歌词" onClick={() => setLyricOpen((v) => !v)} tv={isTv} active={lyricOpen}>
              <LyricIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />
            </IconBtn>
            <IconBtn
              label={floatingLyric ? '关闭悬浮歌词' : '开启桌面悬浮歌词（可拖动、半透明）'}
              onClick={() => useAppStore.getState().updateSettings({ floatingLyric: !floatingLyric })}
              tv={isTv}
              active={floatingLyric}
            >
              <FloatingLyricIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />
            </IconBtn>
            <IconBtn label="播放队列" onClick={() => setQueueOpen((v) => !v)} tv={isTv} active={queueOpen}>
              <QueueIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />
            </IconBtn>
            <IconBtn
              label="歌词模式"
              onClick={() => {
                const st = useMusicPlayer.getState();
                st.setStageMode(st.stageMode === 'lyric' ? 'standard' : 'lyric');
              }}
              tv={isTv}
              className="hidden sm:inline-flex"
            >
              <LyricIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />
            </IconBtn>
            <IconBtn label="全屏播放页" onClick={() => useMusicPlayer.setState({ fullscreen: true })} tv={isTv} className="hidden sm:inline-flex">
              <ExpandIcon className={isTv ? 'w-7 h-7' : 'w-5 h-5'} />
            </IconBtn>
          </div>
        </div>

        {/* 歌词浮层（桌面/手机共用） */}
        {lyricOpen && (
          <MusicLyricPanel onClose={() => setLyricOpen(false)} />
        )}
        {queueOpen && <MusicQueuePanel onClose={() => setQueueOpen(false)} />}
      </div>
    </>
  );
}

/** 悬浮歌词快捷开关图标（小窗 + 三行歌词），避免改动共享的 music-icons.tsx */
function FloatingLyricIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M6.5 9h7M6.5 12.5h11M6.5 16h8" />
    </svg>
  );
}

function IconBtn({
  label,
  onClick,
  children,
  tv,
  active,
  className,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  tv?: boolean;
  active?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-tv-focusable
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={cn(
        'inline-flex items-center justify-center rounded-md transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
        tv ? 'p-2.5' : 'p-1.5',
        active ? 'text-accent' : 'text-muted hover:text-content hover:bg-hover',
        className
      )}
    >
      {children}
    </button>
  );
}

