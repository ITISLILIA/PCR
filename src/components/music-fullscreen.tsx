'use client';

/**
 * 全屏沉浸模式（重构版）。
 *
 * 转场（500–800ms 连续）：界面淡出 → 封面扩展融入背景 → 背景色提取扩散 → 歌词移到屏幕中心放大 → 辅助信息隐去。
 * 背景：封面动态模糊层 + 深色渐变遮罩 + 缓慢流动色彩光带 + 低密度粒子 + 空间纵深光影。
 * 音频驱动：Web Audio AnalyserNode 真实频谱；跨域音源会污染分析，try/catch 失败后走
 *   「模拟模式」并在 UI 上明确标注，绝不把模拟动画描述成实时音频分析。
 *
 * 退出时播放进度 / 歌词位置 / 播放状态保持连续（不会重新开始播放）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import { musicApi, trackCoverUrl, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { playModeLabel } from '@/lib/music/player-core';
import { useMusicPlayerActions } from '@/components/music-player-actions';
import type { MusicLyric } from '@/lib/types';
import { SmartImage } from './smart-image';
import { MusicLyricView, syncModeLabel } from './music-lyric';
import type { LyricSyncMode } from '@/lib/music/lrc-parse';
import type { LyricSegment } from '@/lib/music/lrc-parse';
import {
  ChevronDownIcon,
  ListLoopIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  ShuffleIcon,
  SingleLoopIcon,
  VolumeIcon,
} from './music-icons';

/** 控制层空闲多久后自动淡出（ms） */
const IDLE_MS = 3200;
/** 沉浸模式转场时长（ms） */
const TRANSITION_MS = 760;

/**
 * 共享音频分析图：同一个 <audio> 元素只能 createMediaElementSource 一次。
 * 全屏页会反复开关，若每次 open 都新建 AudioContext，第二次必抛 InvalidStateError
 * → 永远落入模拟模式；更严重的是若在退出时 close() 掉它，接管了 <audio> 输出的
 * 音频图被销毁，播放头会永久冻结（paused=false 但 currentTime 不动）——
 * 用户实测「点进播放器（沉浸模式）就不放了」。
 * 用 WeakMap 按 audio 元素缓存 ctx/analyser，跨开关复用、永不 close。
 */
interface SharedAudioGraph { ctx: AudioContext; analyser: AnalyserNode }
const SHARED_AUDIO_GRAPH = new WeakMap<HTMLAudioElement, SharedAudioGraph>();

/** 环境色调色板（低饱和，按封面主色挑选） */
interface AmbientPalette { hue: number; sat: number; name: string }

const AMBIENT_PALETTES: AmbientPalette[] = [
  { hue: 275, sat: 26, name: '深紫' },
  { hue: 218, sat: 30, name: '午夜蓝' },
  { hue: 36, sat: 30, name: '琥珀' },
  { hue: 353, sat: 26, name: '暗红' },
  { hue: 158, sat: 22, name: '墨绿' },
] as const;

/** 由封面主色计算低饱和环境三色（HSL → RGB 三元组字符串） */
function ambientFromColor(rgb: { r: number; g: number; b: number }) {
  const { h } = rgbToHsl(rgb.r, rgb.g, rgb.b);
  // 选色相最接近的调色板，保证低饱和、不刺眼
  let best = AMBIENT_PALETTES[0];
  let bestD = Infinity;
  for (const p of AMBIENT_PALETTES) {
    const d = Math.min(Math.abs(p.hue - h), 360 - Math.abs(p.hue - h));
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  const mk = (dh: number, dl: number) => {
    const c = hslToRgb((best.hue + dh + 360) % 360, best.sat, dl);
    return `${c.r} ${c.g} ${c.b}`;
  };
  return { c1: mk(0, 30), c2: mk(28, 22), c3: mk(-24, 26), name: best.name };
}

function rgbToHsl(r: number, g: number, b: number) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return { h, s, l };
}

function hslToRgb(h: number, s: number, l: number) {
  const sn = s / 100, ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
}

export function MusicFullscreen() {
  const open = useMusicPlayer((s) => s.fullscreen);
  const track = useMusicPlayer((s) => s.track);
  const playing = useMusicPlayer((s) => s.playing);
  const buffering = useMusicPlayer((s) => s.buffering);
  const currentTime = useMusicPlayer((s) => s.currentTime);
  const duration = useMusicPlayer((s) => s.duration);
  const volume = useMusicPlayer((s) => s.volume);
  const muted = useMusicPlayer((s) => s.muted);
  const mode = useMusicPlayer((s) => s.mode);
  const lyricSize = useMusicPlayer((s) => s.lyricSize);
  const lyricOffset = useMusicPlayer((s) => s.lyricOffset);
  const lyricBilingual = useMusicPlayer((s) => s.lyricBilingual);
  const setFullscreen = useMusicPlayer((s) => s.setFullscreen);
  const setVolume = useMusicPlayer((s) => s.setVolume);
  const setMuted = useMusicPlayer((s) => s.setMuted);
  const cycleMode = useMusicPlayer((s) => s.cycleMode);
  /** 舞台档位：标准 / 歌词 / 沉浸（顶栏按钮可切） */
  const stageMode = useMusicPlayer((s) => s.stageMode);
  const actions = useMusicPlayerActions();

  const [lyric, setLyric] = useState<MusicLyric>({});
  const [lyricError, setLyricError] = useState<string | null>(null);
  const [lyricLoading, setLyricLoading] = useState(false);
  const [ambient, setAmbient] = useState({ c1: '38 32 58', c2: '20 26 46', c3: '46 34 30', name: '深紫' });
  const [bgReady, setBgReady] = useState(false);
  const [entering, setEntering] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [segment, setSegment] = useState<LyricSegment>('verse');
  const [syncMode, setSyncMode] = useState<LyricSyncMode>('plain');
  const [strongScrim, setStrongScrim] = useState(false);
  const [audioReactive, setAudioReactive] = useState(false);

  /**
   * 沉浸页进度条拖动本地值：拖动期间不被原生进度回滚，松手才真正 seek。
   *
   * 之前的坑：只监听 pointerup/pointercancel。WebView 里手指抬起事件经常丢失，
   * 拖完既不 seek 也卡住拖动态（用户实测「进度条拖不动」）。现在三条路兜底：
   *   1) 任意 input 都进入拖动态（不等 pointerdown）
   *   2) 松手（pointerup/pointercancel/change/blur）都提交
   *   3) 1.2 秒没有新输入自动提交，避免永久卡住
   */
  const [seekValue, setSeekValue] = useState<number | null>(null);
  const seekDraggingRef = useRef(false);
  const lastSeekInputRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const audioLevelRef = useRef(0);
  /**
   * 封面必须订阅 store：服务端批量/取链解析出来的 cover 是异步写入 store 的，
   * 之前用 trackCoverUrl(track)（本地 base64(picId) 公式，已全面 404）拿不到图，
   * 沉浸页背景与封面扩展动画于是整块缺失（用户实测「没有封面」）。
   */
  const storeCover = useMusicPlayer((s) => s.cover);
  const cover = storeCover ?? trackCoverUrl(track ?? undefined);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 歌词：切歌时重新拉
  useEffect(() => {
    if (!open || !track) return;
    let cancelled = false;
    setLyricLoading(true);
    setLyricError(null);
    musicApi.lyric(track)
      .then((d) => {
        if (cancelled) return;
        setLyric(d.lyric || {});
        setLyricError(d.error || null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLyricError(err instanceof MusicApiError ? err.message : '歌词加载失败');
      })
      .finally(() => {
        if (!cancelled) setLyricLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, track]);

  // 环境色：从封面提取主色（失败时退回中性深紫）
  useEffect(() => {
    if (!open || !cover) return;
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      try {
        const c = document.createElement('canvas');
        c.width = 24;
        c.height = 24;
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 24, 24);
        const data = ctx.getImageData(0, 0, 24, 24).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
        }
        setAmbient(ambientFromColor({ r: r / n, g: g / n, b: b / n }));
      } catch {
        /* 跨域取不到像素：保留默认环境色 */
      }
    };
    img.src = cover;
    return () => {
      cancelled = true;
    };
  }, [open, cover]);

  // 入场：转场结束后停在稳定态
  useEffect(() => {
    if (!open) return;
    setEntering(true);
    setBgReady(false);
    const t1 = setTimeout(() => setBgReady(true), 120);
    const t2 = setTimeout(() => setEntering(false), TRANSITION_MS);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [open]);

  // 锁 body 滚动 + Esc 退出
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setFullscreen]);

  // 控制层：鼠标移动 / 点击 / 键盘唤起，空闲淡出；触屏靠明确点击
  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setControlsVisible(false), IDLE_MS);
  }, []);

  useEffect(() => {
    if (!open) return;
    wakeControls();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, [open, wakeControls]);

  // 背景亮度受限：歌词区实测偏亮时自动增强暗部遮罩
  useEffect(() => {
    if (!open) return;
    const el = document.querySelector<HTMLElement>('.ms-im-lyric');
    if (!el) return;
    const check = () => {
      const rect = el.getBoundingClientRect();
      // 歌词区占屏比例越大，越需要压暗背景，保证文字可读
      const ratio = (rect.width * rect.height) / (window.innerWidth * window.innerHeight);
      setStrongScrim(ratio > 0.34);
    };
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, [open]);

  // segment 用 ref 传递，避免音频图因歌词分段变化而重建
  const segmentRef = useRef(segment);
  useEffect(() => { segmentRef.current = segment; }, [segment]);

  // Web Audio 真实频谱：跨域音源会静音或抛错，失败则走明确标注的模拟模式
  useEffect(() => {
    if (!open) return;
    let ctx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let source: MediaElementAudioSourceNode | null = null;
    let raf = 0;
    let disposed = false;
    let simulated = false;
    const data = new Uint8Array(0);
    const buf = new Uint8Array(64);

    const start = () => {
      const audio = document.querySelector<HTMLAudioElement>('audio');
      if (!audio) return;
      // 复用已建好的图：createMediaElementSource 对同一元素只能调一次
      const shared = SHARED_AUDIO_GRAPH.get(audio);
      if (shared) {
        ctx = shared.ctx;
        analyser = shared.analyser;
        // 浏览器自动播放策略下 ctx 可能被挂起，需要恢复
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
        setAudioReactive(true);
      } else {
        try {
          const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AC) throw new Error('no AudioContext');
          ctx = new AC();
          // 跨域音源无 CORS 时这里会静音或抛错——必须 try/catch
          source = ctx.createMediaElementSource(audio);
          analyser = ctx.createAnalyser();
          analyser.fftSize = 128;
          source.connect(analyser);
          analyser.connect(ctx.destination);
          SHARED_AUDIO_GRAPH.set(audio, { ctx, analyser });
          setAudioReactive(true);
        } catch {
          // 明确标注的模拟模式：不谎称是实时音频分析
          simulated = true;
          setAudioReactive(false);
          try { ctx?.close(); } catch { /* noop */ }
          ctx = null;
        }
      }
      const canvas = canvasRef.current;
      if (!canvas) return;
      const c2d = canvas.getContext('2d');
      if (!c2d) return;
      const draw = () => {
        if (disposed) return;
        const w = canvas.width, h = canvas.height;
        c2d.clearRect(0, 0, w, h);
        let level = 0;
        if (analyser && !simulated) {
          analyser.getByteFrequencyData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i += 1) sum += buf[i];
          level = sum / buf.length / 255;
        } else {
          // 模拟：缓慢呼吸，不与音频挂钩
          level = 0.25 + 0.2 * Math.sin(Date.now() / 1400);
        }
        audioLevelRef.current = level;
        // 人声段落降低背景动态强度，让文字优先
        const intensity = segment === 'verse' ? 0.55 : 1;
        const root = rootRef.current;
        if (root) {
          root.style.setProperty('--ms-audio-level', String(level.toFixed(3)));
          root.style.setProperty('--ms-audio-int', String(intensity));
        }
        /*
         * 声源球（.ms-im-orb）靠 --orb-audio 决定旋转速度与光晕强度。
         * 模拟模式下 level 是缓慢正弦，球体照样会有「呼吸」，不会变成静止贴图；
         * 这里直接写元素变量而不是走 React state，避免每秒 60 次重渲染。
         */
        const orb = orbRef.current;
        if (orb) orb.style.setProperty('--orb-audio', String(Math.max(0, Math.min(1, level)).toFixed(3)));
        // 低频波形（真实数据才有意义）
        if (analyser && !simulated) {
          const bars = 28;
          const bw = w / bars;
          c2d.fillStyle = 'rgba(200, 169, 106, 0.5)';
          for (let i = 0; i < bars; i += 1) {
            const v = buf[Math.floor((i / bars) * buf.length)] / 255;
            const bh = Math.max(2, v * h * 0.5);
            c2d.fillRect(i * bw + 1, h - bh, bw - 2, bh);
          }
        }
        raf = requestAnimationFrame(draw);
      };
      const resize = () => {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
      };
      resize();
      window.addEventListener('resize', resize);
      draw();
      return () => window.removeEventListener('resize', resize);
    };

    const cleanupResize = start();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      cleanupResize?.();
      // 绝不 disconnect 共享图的任何节点、也绝不 close ctx：
      // createMediaElementSource 之后 <audio> 的输出只走这条图，断开 source 或关掉 ctx
      // 都会让元素输出丢失，播放头永久冻结（paused=false 但 currentTime 不动）——
      // 用户实测「点进播放器（沉浸模式）就不放了」。图建一次，之后只增删绘制循环。
      void source;
      void data;
    };
    // 关键：不能依赖 segment。createMediaElementSource 对同一 audio 只能调用一次，
    // 依赖 segment 会在拖动进度条（歌词分段变化）时重建音频图 -> 抛错 + 播放中断 + canvas 闪烁。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上，段切变不能重建音频图
  }, [open]);

  /** 提交一次 seek 并退出拖动态（幂等：重复调用只生效一次） */
  const commitSeek = useCallback((v: number | null) => {
    if (!seekDraggingRef.current) return;
    seekDraggingRef.current = false;
    setSeekValue(null);
    if (v != null && Number.isFinite(v)) onSeekRef.current(v);
  }, []);

  const onSeekRef = useRef<(sec: number) => void>(() => {});

  /** 拖动兜底：1.2 秒没有新输入就认为松手了 */
  useEffect(() => {
    const t = setInterval(() => {
      if (!seekDraggingRef.current) return;
      if (Date.now() - lastSeekInputRef.current > 1200) commitSeek(seekValue);
    }, 300);
    return () => clearInterval(t);
  }, [seekValue, commitSeek]);

  const progressPct = useMemo(() => {
    const shown = seekValue ?? currentTime;
    const total = duration || track?.duration || 0;
    if (!total) return 0;
    return Math.min(100, (shown / total) * 100);
  }, [seekValue, currentTime, duration, track?.duration]);

  if (!open) return null;

  const onSeek = (sec: number) => actions.seek(sec);
  onSeekRef.current = onSeek;

  return (
    <div
      ref={rootRef}
      className={cn('ms-immersive music-stage', entering ? 'ms-im-enter' : undefined)}
      role="dialog"
      aria-modal="true"
      aria-label="沉浸播放"
      style={{
        ['--ms-amb-1' as string]: ambient.c1,
        ['--ms-amb-2' as string]: ambient.c2,
        ['--ms-amb-3' as string]: ambient.c3,
      }}
      onMouseMove={wakeControls}
      onClick={wakeControls}
      onKeyDown={wakeControls}
      onTouchStart={wakeControls}
    >
      {/* 背景：封面动态模糊 + 遮罩 + 光带 + 粒子 + 纵深 + 音频光晕 */}
      <div className="ms-im-bg" data-ready={bgReady ? 'true' : undefined} style={{ backgroundImage: cover ? `url(${cover})` : undefined }} />
      <div className={cn('ms-im-scrim', strongScrim && 'ms-im-scrim--strong')} />
      <div className="ms-im-bands">
        <span className="ms-im-band ms-im-band--1" />
        <span className="ms-im-band ms-im-band--2" />
        <span className="ms-im-band ms-im-band--3" />
      </div>
      <div className="ms-im-aura" />
      <canvas ref={canvasRef} className="ms-im-canvas" aria-hidden="true" />
      <div className="ms-im-particles" aria-hidden="true">
        {PARTICLES.map((p) => (
          <span
            key={p.id}
            className="ms-im-particle"
            style={{
              left: p.left,
              bottom: p.bottom,
              width: p.size,
              height: p.size,
              opacity: 0,
              animationDuration: p.dur,
              animationDelay: p.delay,
              ['--px' as string]: p.dx,
            }}
          />
        ))}
      </div>
      {/*
        声源球：环纹 + 漫射球体 + 轨道线。颜色全部取自封面主色（--ms-amb-*）与香槟金，
        能量来自上面的 --orb-audio，暂停时由 data-paused 把动画停住。
      */}
      <div
        ref={orbRef}
        className="ms-im-orb"
        data-paused={playing ? undefined : 'true'}
        aria-hidden="true"
      >
        <span className="ms-im-orb__glow" />
        <span className="ms-im-orb__orbit" />
        <span className="ms-im-orb__orbit--inner" />
        <span className="ms-im-orb__rings" />
        <span className="ms-im-orb__rings ms-im-orb__rings--alt" />
        <span className="ms-im-orb__sphere" />
      </div>
      <div className="ms-im-depth" />

      {/* 入场：封面扩展融入背景 */}
      {entering && cover && (
        <div className="ms-im-cover-bloom">
          <SmartImage url={cover} mode="proxy" alt="" className="h-full w-full object-cover" loading="eager" />
        </div>
      )}

      <div className="ms-im-body">
        <div className="ms-im-topbar" data-visible={controlsVisible ? 'true' : undefined}>
          <button type="button" className="ms-btn" onClick={() => setFullscreen(false)} aria-label="退出沉浸模式">
            <ChevronDownIcon className="h-4 w-4" /> 退出
          </button>
          <div className="min-w-0 flex-1 text-center">
            <p className="truncate text-sm font-medium">{track?.name || '未在播放'}</p>
            <p className="truncate text-xs opacity-60">{track?.artist.join(' / ') || '—'}</p>
          </div>
          {/*
            舞台档位切换：标准（封面 + 歌词预览）/ 歌词（大歌词）/ 沉浸（纯视觉）。
            没有这个入口时，用户进了全屏就再也回不到「只放封面」的视图——
            早先靠 L 键，但触屏设备没有键盘。
          */}
          <button
            type="button"
            className="ms-btn"
            onClick={() => {
              const st = useMusicPlayer.getState();
              st.setStageMode(st.stageMode === 'immersive' ? 'lyric' : st.stageMode === 'lyric' ? 'standard' : 'immersive');
            }}
            aria-label="切换舞台视图"
            title="标准 / 歌词 / 沉浸"
            data-tv-focusable
          >
            {stageMode === 'immersive' ? '沉浸' : stageMode === 'lyric' ? '歌词' : '标准'}
          </button>
          <span className="ms-badge" data-tone={audioReactive ? undefined : 'sim'} title={audioReactive ? '正在使用实时音频分析驱动视觉' : '音源跨域，无法接入实时分析，当前为模拟动态效果'}>
            {audioReactive ? '实时音频分析' : '模拟动态效果'}
          </span>
        </div>

        <div className="ms-im-lyric" data-entering={entering ? 'true' : undefined}>
          <MusicLyricView
            lrc={lyric.lrc}
            tlyric={lyric.tlyric}
            position={currentTime}
            loading={lyricLoading}
            error={lyricError}
            size={lyricSize}
            offsetMs={lyricOffset}
            bilingual={lyricBilingual}
            cinema
            onSeek={onSeek}
            onSegment={setSegment}
            onMode={setSyncMode}
            className="w-full max-h-full"
          />
        </div>

        <div className="ms-im-controls" data-visible={controlsVisible ? 'true' : undefined}>
          <div className="mx-auto flex max-w-3xl items-center gap-3">
            <span className="w-12 text-right text-xs tabular-nums opacity-70">{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={Math.max(1, duration || track?.duration || 1)}
              step={0.5}
              value={seekValue ?? currentTime}
              aria-label="播放进度"
              data-tv-focusable
              onPointerDown={() => {
                seekDraggingRef.current = true;
                lastSeekInputRef.current = Date.now();
              }}
              onPointerUp={() => commitSeek(seekValue)}
              onPointerCancel={() => commitSeek(seekValue)}
              onPointerLeave={() => commitSeek(seekValue)}
              onInput={(e: React.FormEvent<HTMLInputElement>) => {
                // 拖动中只更新本地显示值，不逐帧 seek（避免频繁打断缓冲）
                seekDraggingRef.current = true;
                lastSeekInputRef.current = Date.now();
                setSeekValue(Number((e.target as HTMLInputElement).value));
              }}
              onChange={(e) => {
                // 桌面/键盘：change 即提交；触屏拖动中 change 也会在 input 之后触发，
                // 此时不提交，等 pointerup 或超时兜底（否则一拖就中断缓冲）
                const v = Number(e.target.value);
                lastSeekInputRef.current = Date.now();
                setSeekValue(v);
                if (!seekDraggingRef.current) onSeek(v);
              }}
              onBlur={() => commitSeek(seekValue)}
              className="ms-range"
              style={{ touchAction: 'none', backgroundSize: progressPct + '% 100%' }}
            />
            <span className="w-12 text-xs tabular-nums opacity-70">{formatTime(duration || track?.duration || 0)}</span>
          </div>

          <div className="mx-auto mt-3 flex max-w-md items-center justify-center gap-4">
            <button type="button" className="ms-btn ms-btn--icon" onClick={cycleMode} aria-label={playModeLabel(mode)} title={playModeLabel(mode)} data-tv-focusable>
              {mode === 'single' ? <SingleLoopIcon className="h-5 w-5" /> : mode === 'shuffle' ? <ShuffleIcon className="h-5 w-5" /> : <ListLoopIcon className="h-5 w-5" />}
            </button>
            <button type="button" className="ms-btn ms-btn--icon" onClick={actions.prev} aria-label="上一首" data-tv-focusable>
              <PrevIcon className="h-6 w-6" />
            </button>
            <button
              type="button"
              className="ms-btn ms-btn--primary ms-btn--icon !h-14 !w-14"
              onClick={actions.toggle}
              aria-label={playing ? '暂停' : '播放'}
              data-tv-focusable
            >
              {playing ? <PauseIcon className="h-7 w-7" /> : <PlayIcon className="h-7 w-7" />}
            </button>
            <button type="button" className="ms-btn ms-btn--icon" onClick={actions.next} aria-label="下一首" data-tv-focusable>
              <NextIcon className="h-6 w-6" />
            </button>
            <button type="button" className="ms-btn ms-btn--icon" onClick={() => setMuted(!muted)} aria-label={muted ? '取消静音' : '静音'} data-tv-focusable>
              {muted || volume === 0 ? <MuteIcon className="h-5 w-5" /> : <VolumeIcon className="h-5 w-5" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              aria-label="音量"
              data-tv-focusable
              onChange={(e) => {
                setVolume(Number(e.target.value));
                if (Number(e.target.value) > 0 && muted) setMuted(false);
              }}
              className="ms-range w-24"
            />
          </div>
          {buffering && <p className="mt-2 text-center text-xs opacity-60">缓冲中…</p>}
          <p className="mt-2 text-center text-[11px] opacity-40">
            歌词同步：{syncModeLabel(syncMode)} · 环境色：{ambient.name}
          </p>
        </div>
      </div>
    </div>
  );
}

/** 低密度粒子：固定参数，避免每次渲染抖动 */
const PARTICLES = Array.from({ length: 14 }, (_, i) => ({
  id: i,
  left: `${(i * 37) % 96 + 2}%`,
  bottom: `${-10 - (i % 5) * 6}%`,
  size: `${2 + (i % 3)}px`,
  dur: `${26 + (i % 6) * 5}s`,
  delay: `${(i * 2.7) % 24}s`,
  dx: `${((i % 7) - 3) * 8}px`,
}));

export default MusicFullscreen;
