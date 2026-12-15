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
import { musicApi, trackCoverUrl, coverProxyUrl, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useAppStore } from '@/lib/store';
import { enabledMusicSources } from '@/lib/music/source-registry';
import { playModeLabel } from '@/lib/music/player-core';
import { hasNativeMedia } from '@/lib/shell-bridge';
import { audioOutputPlan } from '@/lib/music/audio-output';
import { acquireAudioGraph, sharedAudioGraphOf as cachedAudioGraph, type AudioGraphCache, type SharedAudioGraph } from '@/lib/music/audio-graph';
import { useMusicPlayerActions } from '@/components/music-player-actions';
import type { MusicLyric } from '@/lib/types';
import { SmartImage } from './smart-image';
import { MusicLyricView, syncModeLabel } from './music-lyric';
import { MusicVisualizer, publishSpectrum } from './music-visualizer';
import type { LyricSyncMode } from '@/lib/music/lrc-parse';
import type { LyricSegment } from '@/lib/music/lrc-parse';
import {
  ChevronDownIcon,
  ExpandIcon,
  ListLoopIcon,
  MuteIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  SettingsIcon,
  ShuffleIcon,
  SingleLoopIcon,
  VolumeIcon,
} from './music-icons';

/** 控制层空闲多久后自动淡出（ms） */
const IDLE_MS = 3200;
/** 沉浸模式转场时长（ms） */
const TRANSITION_MS = 760;

/** 可视化偏好（与 music-visualizer 通过宿主 data-* 属性通信） */
type VizMode = 'bars' | 'ring';
type VizTheme = 'champagne' | 'amber' | 'cool';
interface VizPrefs { mode: VizMode; theme: VizTheme; gain: number }
const VIZ_STORAGE_KEY = 'ms-visualizer-prefs';
const DEFAULT_VIZ_PREFS: VizPrefs = { mode: 'bars', theme: 'champagne', gain: 1 };

/**
 * 齿轮面板音源清单：注册表内置端点 → 用户可见/搜索接口使用的 key。
 * 映射与 src/lib/music/sources.ts 的 REGISTRY_KEY 保持一致；只展示 enabled 的内置源。
 * 注册表 key（gdstudio / netease-cloud / kuwo / luoxue）不是 /api/music/search
 * 的直接参数，必须转成 client key，切换后才能在请求里看到新 source。
 */
const REGISTRY_TO_CLIENT_SOURCE: Record<string, 'netease' | 'joox' | 'kuwo' | 'luoxue'> = {
  gdstudio: 'netease',
  'netease-cloud': 'netease',
  kuwo: 'kuwo',
  luoxue: 'luoxue',
};
const MUSIC_SOURCE_CHOICES: { key: 'netease' | 'joox' | 'kuwo' | 'luoxue'; name: string }[] = (() => {
  const out: { key: 'netease' | 'joox' | 'kuwo' | 'luoxue'; name: string }[] = [];
  const seen = new Set<string>();
  for (const src of enabledMusicSources()) {
    const key = REGISTRY_TO_CLIENT_SOURCE[src.key];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // 名称取注册表里的短名；gdstudio 聚合名太长，面板里用更短的「网易云」
    out.push({ key, name: key === 'netease' ? '网易云' : key === 'kuwo' ? '酷我' : key === 'luoxue' ? '落雪' : 'Joox' });
  }
  return out;
})();
const MUSIC_BITRATE_CHOICES = [128, 192, 320] as const;

function loadVizPrefs(): VizPrefs {
  if (typeof window === 'undefined') return DEFAULT_VIZ_PREFS;
  try {
    const raw = window.localStorage.getItem(VIZ_STORAGE_KEY);
    if (!raw) return DEFAULT_VIZ_PREFS;
    const parsed = JSON.parse(raw) as Partial<VizPrefs>;
    return {
      mode: parsed.mode === 'ring' ? 'ring' : 'bars',
      theme: parsed.theme === 'amber' || parsed.theme === 'cool' ? parsed.theme : 'champagne',
      gain: typeof parsed.gain === 'number' && Number.isFinite(parsed.gain)
        ? Math.min(2.4, Math.max(0.6, parsed.gain))
        : 1,
    };
  } catch {
    return DEFAULT_VIZ_PREFS;
  }
}

function saveVizPrefs(prefs: VizPrefs) {
  try { window.localStorage.setItem(VIZ_STORAGE_KEY, JSON.stringify(prefs)); } catch { /* 隐私模式忽略 */ }
}

/**
 * 共享音频分析图：同一个 <audio> 元素只能 createMediaElementSource 一次。
 * 全屏页会反复开关，若每次 open 都新建 AudioContext，第二次必抛 InvalidStateError
 * → 永远落入模拟模式；更严重的是若在退出时 close() 掉它，接管了 <audio> 输出的
 * 音频图被销毁，播放头会永久冻结（paused=false 但 currentTime 不动）——
 * 用户实测「点进播放器（沉浸模式）就不放了」。
 * 用 WeakMap 按 audio 元素缓存 ctx/analyser/outGain，跨开关复用、永不 close。
 *
 * 图形：source → analyser → outGain → destination。
 * 壳内（nativeMedia）声音由原生 ExoPlayer 出，Web <audio> 不能静音（否则 analyser
 * 恒为 0），改为把 outGain.gain 设 0 实现「听力上静音」；网页端 outGain=1 正常出声。
 */
const SHARED_AUDIO_GRAPH: AudioGraphCache = new WeakMap();
/** 暴露给 player-bar：图已建立时用 outGain 控制静音，而不是把 audio 元素 muted */
export function sharedAudioGraphOf(audio: HTMLAudioElement | null): SharedAudioGraph | undefined {
  return audio ? cachedAudioGraph(audio, SHARED_AUDIO_GRAPH) : undefined;
}
/**
 * 已被判定为「静音」的 (audio 元素, src) 组合。只在当前直链内记住，
 * 换歌 / seek 换 src / 退出再进时自动重新评估，绝不永久锁死模拟模式。
 */
const SILENT_AUDIO_SOURCES = new WeakMap<HTMLAudioElement, string>();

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
export function ambientFromColor(rgb: { r: number; g: number; b: number }) {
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
  /**
   * 亮强调色：同色相、饱和度提高（+30，上限 70）、明度 60–66%，
   * 保证在 obsidian 背景上做小圆点 handle / 细边框时足够醒目。
   */
  const accentRgb = hslToRgb(best.hue, Math.min(70, best.sat + 30), 64);
  const accent = `${accentRgb.r} ${accentRgb.g} ${accentRgb.b}`;
  return { c1: mk(0, 30), c2: mk(28, 22), c3: mk(-24, 26), accent, name: best.name };
}

export function rgbToHsl(r: number, g: number, b: number) {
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

export function hslToRgb(h: number, s: number, l: number) {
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
  /** 齿轮面板音源/音质：直接订阅全局设置 store，切换即持久化并影响下一次取链 */
  const musicSourceKey = useAppStore((s) => s.musicSourceKey);
  const musicBitrate = useAppStore((s) => s.musicBitrate);
  /** 悬浮歌词设置（与底部播放条快捷开关、悬浮窗共用同一份持久化状态） */
  const floatingLyric = useAppStore((s) => s.floatingLyric);
  const floatingLyricSize = useAppStore((s) => s.floatingLyricSize);
  const floatingLyricOpacity = useAppStore((s) => s.floatingLyricOpacity);
  const updateSettings = useAppStore((s) => s.updateSettings);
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
  const [ambient, setAmbient] = useState({ c1: '38 32 58', c2: '20 26 46', c3: '46 34 30', accent: '200 169 106', name: '深紫' });
  const [bgReady, setBgReady] = useState(false);
  const [entering, setEntering] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [segment, setSegment] = useState<LyricSegment>('verse');
  const [syncMode, setSyncMode] = useState<LyricSyncMode>('plain');
  const [strongScrim, setStrongScrim] = useState(false);
  const [audioReactive, setAudioReactive] = useState(false);
  /** 可视化偏好 + 全屏（底部控制栏驱动，写进 viz host 的 data-*） */
  const [vizPrefs, setVizPrefs] = useState<VizPrefs>(loadVizPrefs);
  const [vizFullscreen, setVizFullscreen] = useState(false);
  /** 律动设置行是否展开（点齿轮切换；空闲/退出时收起） */
  const [vizSettingsOpen, setVizSettingsOpen] = useState(false);
  /** idle 回调里读当前展开态用 ref，避免闭包拿到旧值 */
  const vizSettingsOpenRef = useRef(false);
  const vizHostRef = useRef<HTMLDivElement>(null);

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

  /**
   * 环境色：从封面提取主色（失败时退回中性深紫）。
   *
   * 取色链路：优先同源代理 /api/proxy?url=...（canvas 不被污染，无需 CORS）；
   * 代理失败再退回直链 + crossOrigin=anonymous；两条都失败就保留默认色。
   * 直链 CDN（p2.music.126.net）不保证返回 CORS 头，直接用它会 onerror 或污染 canvas。
   */
  useEffect(() => {
    if (!open || !cover) return;
    let cancelled = false;

    const sample = (img: HTMLImageElement) => {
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
        if (n > 0) setAmbient(ambientFromColor({ r: r / n, g: g / n, b: b / n }));
      } catch {
        /* 取不到像素（CORS/污染）：交给下一级降级，保留默认环境色 */
      }
    };

    const load = (url: string, crossOrigin: boolean, onFail: () => void) => {
      const img = new Image();
      if (crossOrigin) img.crossOrigin = 'anonymous';
      img.onload = () => sample(img);
      img.onerror = () => { if (!cancelled) onFail(); };
      img.src = url;
    };

    const proxy = coverProxyUrl(cover);
    if (proxy) {
      load(proxy, false, () => load(cover, true, () => { /* 直链也失败：保留默认色 */ }));
    } else {
      load(cover, true, () => { /* 无可用地址：保留默认色 */ });
    }

    return () => { cancelled = true; };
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
    const arm = () => {
      idleTimer.current = setTimeout(() => {
        /**
         * 律动设置展开时持续续期：用户在设置里停留超过 IDLE_MS 也不该被抽走。
         * 只靠 ref 读当前值，避免闭包拿到创建 timer 那一刻的旧状态。
         */
        if (vizSettingsOpenRef.current) {
          arm();
          return;
        }
        setControlsVisible(false);
      }, IDLE_MS);
    };
    arm();
  }, []);

  useEffect(() => {
    vizSettingsOpenRef.current = vizSettingsOpen;
    // 展开瞬间就续期，保证 idle 回调读到 true 并继续给控制栏续命
    if (vizSettingsOpen) wakeControls();
  }, [vizSettingsOpen, wakeControls]);

  useEffect(() => {
    if (!open) return;
    setVizSettingsOpen(false);
    wakeControls();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
      setVizSettingsOpen(false);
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

  useEffect(() => { saveVizPrefs(vizPrefs); }, [vizPrefs]);

  useEffect(() => {
    const onChange = () => setVizFullscreen(document.fullscreenElement === vizHostRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleVizFullscreen = useCallback(() => {
    const host = vizHostRef.current;
    if (!host) return;
    if (document.fullscreenElement === host) void document.exitFullscreen().catch(() => {});
    else void host.requestFullscreen?.().catch(() => {});
  }, []);

  // segment 用 ref 传递，避免音频图因歌词分段变化而重建
  const segmentRef = useRef(segment);
  useEffect(() => { segmentRef.current = segment; }, [segment]);

  // Web Audio 真实频谱：跨域音源会静音或抛错，失败则走明确标注的模拟模式
  useEffect(() => {
    if (!open) return;
    let ctx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let raf = 0;
    let disposed = false;
    let simulated = false;
    const data = new Uint8Array(0);
    const buf = new Uint8Array(64);
    /** 连续全零频谱的帧数：> 1.5s 且 playing 时判定为 CORS 静音/无音频设备，回落模拟模式 */
    let zeroFrames = 0;
    const ZERO_FRAMES_LIMIT = 90; // 约 1.5s @ 60fps

    const start = () => {
      const audio = document.querySelector<HTMLAudioElement>('audio');
      if (!audio) return;
      // 复用已建好的图：createMediaElementSource 对同一元素只能调一次
      const shared = cachedAudioGraph(audio, SHARED_AUDIO_GRAPH);
      const inShell = hasNativeMedia();
      const store = useMusicPlayer.getState();
      /**
       * 图是否已接管该 audio 元素，决定元素与 outGain 谁承担音量：
       *  - 已有图 / 建图成功：元素永远 unmuted + volume=1（analyser 拿到完整信号），
       *    用户音量与静音全部由 outGain 承担，壳内 outGain 固定 0（听力静音交给原生播放器）。
       *  - 尚无图且建图失败：维持旧逻辑，元素承担音量/静音，gain 不生效（不造成双声）。
       *
       * 关键：首次进全屏时 shared 为空，必须先用「无图」计划把元素设为安全值，
       * 但建图成功后**必须重新按「有图」计划同步**——否则元素停在用户旧音量（30%），
       * outGain 又停在旧计划值 1，静音进入时元素甚至还是 muted，analyser 恒 0。
       */
      const applyPlan = (graphExists: boolean) => {
        const plan = audioOutputPlan(graphExists, inShell, store.muted, store.volume);
        audio.muted = plan.elementMuted;
        audio.volume = plan.elementVolume;
        return plan;
      };
      applyPlan(Boolean(shared));
      if (shared) {
        ctx = shared.ctx;
        analyser = shared.analyser;
        // 复用图分支也要重新同步一次：volume/muted 可能在图建立后被改过，
        // 且首次建图若未走到接管同步（如旧版本的遗留状态）此处兜底修正。
        shared.outGain.gain.value = applyPlan(true).gain;
        // 浏览器自动播放策略下 ctx 可能被挂起，需要恢复
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
        // 只在「同一首歌」内沿用静音判定；换 src 后给一次重新评估机会
        if (SILENT_AUDIO_SOURCES.get(audio) === audio.currentSrc) {
          simulated = true;
          setAudioReactive(false);
        } else {
          setAudioReactive(true);
        }
      } else {
        const result = acquireAudioGraph(audio, { cache: SHARED_AUDIO_GRAPH });
        if (result.graph) {
          ctx = result.graph.ctx;
          analyser = result.graph.analyser;
          result.graph.outGain.gain.value = applyPlan(true).gain;
          if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
          setAudioReactive(true);
        } else {
          simulated = true;
          setAudioReactive(false);
          applyPlan(result.claimed);
        }
      }
      const draw = () => {
        if (disposed) return;
        let level = 0;
        let gotReal = false;
        if (analyser && !simulated) {
          // 每帧只读一次 analyser：level、低频柱与可视化共用同一份数据
          analyser.getByteFrequencyData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i += 1) sum += buf[i];
          level = sum / buf.length / 255;

          /**
           * 诚实性兜底：crossOrigin 未开 / 无音频设备时 createMediaElementSource
           * 的输出被静音，getByteFrequencyData 恒为 0，但图本身没抛错。
           * 若 playing 且连续 >1.5s 全零，认定实时分析不可用，回落模拟模式并改标注，
           * 绝不把死柱冒充「实时音频分析」。
           */
          const st = useMusicPlayer.getState();
          /**
           * 只在「用户想播 + 实际在播 + 没缓冲」时计数；暂停/切歌缓冲期不计，避免误判。
           *
           * 壳内例外：那里的信号源是给 analyser 用的静音 <audio>，浏览器若因自动播放
           * 策略拒绝 play()，频谱会恒 0，而 wanting/buffering 未必同时成立 ——
           * 旧条件一旦不满足就永远不回落模拟，画面就一直是死柱。
           * 所以壳内只看 playing，保证至少能退到模拟律动。
           */
          const counting = inShell ? st.playing : st.playing && st.wanting && !st.buffering;
          if (counting && sum === 0) {
            zeroFrames += 1;
            if (zeroFrames >= ZERO_FRAMES_LIMIT) {
              simulated = true;
              setAudioReactive(false);
              const el = document.querySelector<HTMLAudioElement>('audio');
              if (el) SILENT_AUDIO_SOURCES.set(el, el.currentSrc);
            }
          } else {
            zeroFrames = 0;
          }
          gotReal = !simulated;
        } else {
          // 模拟：缓慢呼吸，不与音频挂钩
          level = 0.25 + 0.2 * Math.sin(Date.now() / 1400);
        }
        audioLevelRef.current = level;
        // 传副本：可视化组件在它自己的 rAF 里消费，避免下一帧覆盖同一数组造成时序竞争
        publishSpectrum({ data: gotReal ? new Uint8Array(buf) : new Uint8Array(64), real: gotReal });
        // 人声段落降低背景动态强度，让文字优先
        const intensity = segment === 'verse' ? 0.55 : 1;
        const root = rootRef.current;
        if (root) {
          root.style.setProperty('--ms-audio-level', String(level.toFixed(3)));
          root.style.setProperty('--ms-audio-int', String(intensity));
        }
        // 频谱已由 publishSpectrum 交给 MusicVisualizer 绘制；此处只保留音频分析本身
        raf = requestAnimationFrame(draw);
      };
      draw();
    };

    start();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      // 绝不 disconnect 共享图的任何节点、也绝不 close ctx：
      // createMediaElementSource 之后 <audio> 的输出只走这条图，断开 source 或关掉 ctx
      // 都会让元素输出丢失，播放头永久冻结（paused=false 但 currentTime 不动）——
      // 用户实测「点进播放器（沉浸模式）就不放了」。图建一次，之后只增删绘制循环。
      void data;
    };
    // 关键：不能依赖 segment。createMediaElementSource 对同一 audio 只能调用一次，
    // 依赖 segment 会在拖动进度条（歌词分段变化）时重建音频图 -> 抛错 + 播放中断。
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
        // 无封面/取色失败时保持香槟金默认（CSS 中 --ms-accent 默认 200 169 106）
        ['--ms-accent' as string]: ambient.accent,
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
        音频可视化：条形 / 环形、三套克制主题、灵敏度可调、可全屏。
        频谱来自上面的 analyser；暂停由 data-paused 定格，跨域回落的模拟模式由 data-simulated 标注。
      */}
      <div
        ref={vizHostRef}
        className="ms-im-viz-host"
        data-mode={vizPrefs.mode}
        data-theme={vizPrefs.theme}
        data-gain={vizPrefs.gain}
        data-paused={playing ? undefined : 'true'}
        data-simulated={audioReactive ? undefined : 'true'}
        data-fullscreen={vizFullscreen ? 'true' : undefined}
      >
        <MusicVisualizer />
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
            yrc={lyric.yrc}
            krc={lyric.krc}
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
            {/* P1：24px 透明热区容器，视觉轨仍细，触屏拖动命中率更高 */}
            <div className="ms-range-hotzone">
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
              className="ms-range ms-range--progress"
              style={{ touchAction: 'none', backgroundSize: progressPct + '% 100%' }}
            />
            </div>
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
            <button
              type="button"
              className="ms-btn ms-btn--icon"
              data-tv-focusable
              data-active={vizSettingsOpen ? 'true' : undefined}
              aria-label="律动设置"
              aria-expanded={vizSettingsOpen ? 'true' : 'false'}
              title={vizSettingsOpen ? '收起律动设置' : '展开律动设置'}
              onClick={() => {
                wakeControls();
                setVizSettingsOpen((v) => !v);
              }}
            >
              <SettingsIcon className="h-5 w-5" />
            </button>
          </div>
          {buffering && <p className="mt-2 text-center text-xs opacity-60">缓冲中…</p>}
          <p className="mt-2 text-center text-[11px] opacity-40">
            歌词同步：{syncModeLabel(syncMode)} · 环境色：{ambient.name}
          </p>
          {/* 律动设置并入底部栏：跟随控制层空闲自动隐藏，不另起悬浮面板 */}
          <div className="ms-im-vizcontrols" role="group" aria-label="可视化设置"
            data-open={vizSettingsOpen ? 'true' : undefined}
            aria-hidden={vizSettingsOpen ? undefined : 'true'}
            onPointerDown={wakeControls}
            onFocusCapture={wakeControls}>
            <div className="ms-im-vizcontrols__inner">
              {/* 原有可视化选项：条形/环形、主题、灵敏度、可视化全屏（布局不动） */}
              <div className="ms-im-vizcontrols__line">
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={vizPrefs.mode === 'bars' ? 'true' : undefined}
                  onClick={() => setVizPrefs((p) => ({ ...p, mode: 'bars' }))}
                  aria-label="条形频谱" title="条形频谱">条形</button>
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={vizPrefs.mode === 'ring' ? 'true' : undefined}
                  onClick={() => setVizPrefs((p) => ({ ...p, mode: 'ring' }))}
                  aria-label="环形频谱" title="环形频谱">环形</button>
                <span className="ms-im-vizcontrols__sep" aria-hidden>·</span>
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={vizPrefs.theme === 'champagne' ? 'true' : undefined}
                  onClick={() => setVizPrefs((p) => ({ ...p, theme: 'champagne' }))}
                  aria-label="封面色主题" title="封面派生色（无封面时为香槟金）">封面</button>
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={vizPrefs.theme === 'amber' ? 'true' : undefined}
                  onClick={() => setVizPrefs((p) => ({ ...p, theme: 'amber' }))}
                  aria-label="琥珀主题" title="琥珀">琥珀</button>
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={vizPrefs.theme === 'cool' ? 'true' : undefined}
                  onClick={() => setVizPrefs((p) => ({ ...p, theme: 'cool' }))}
                  aria-label="冷蓝主题" title="冷蓝">冷蓝</button>
                <span className="ms-im-vizcontrols__sep" aria-hidden>·</span>
                <label className="ms-im-vizcontrols__gain" title="灵敏度">
                  <span className="opacity-60">灵敏度</span>
                  <input type="range" min={0.6} max={2.4} step={0.1} value={vizPrefs.gain}
                    aria-label="可视化灵敏度" data-tv-focusable
                    onChange={(e) => setVizPrefs((p) => ({ ...p, gain: Number(e.target.value) }))}
                    className="ms-range w-20" />
                  <span className="tabular-nums opacity-60">{vizPrefs.gain.toFixed(1)}x</span>
                </label>
                <button type="button" className="ms-btn ms-btn--icon" data-tv-focusable
                  onClick={toggleVizFullscreen}
                  aria-label={vizFullscreen ? '退出可视化全屏' : '可视化全屏'}
                  title={vizFullscreen ? '退出可视化全屏' : '可视化全屏'}>
                  <ExpandIcon className="h-4 w-4" />
                </button>
              </div>
              {/* 音源：注册表 enabled 的内置源，写入 store 后下一次搜索/取链立即生效 */}
              <div className="ms-im-vizcontrols__line" role="group" aria-label="音乐音源选择">
                <span className="ms-im-vizcontrols__label">音源</span>
                {MUSIC_SOURCE_CHOICES.map((src) => (
                  <button key={src.key} type="button" className="ms-btn" data-tv-focusable
                    data-active={musicSourceKey === src.key ? 'true' : undefined}
                    aria-label={'音源：' + src.name} title={'音源：' + src.name}
                    onClick={() => {
                      updateSettings({ musicSourceKey: src.key });
                      // 切换音源后立即用新源重取当前曲直链并续播，不等下一首
                      actions.retry();
                    }}>{src.name}</button>
                ))}
              </div>
              {/* 音质：写入 store.musicBitrate，取链走 musicBitrateOf() 即时生效 */}
              <div className="ms-im-vizcontrols__line" role="group" aria-label="音乐音质选择">
                <span className="ms-im-vizcontrols__label">音质</span>
                {MUSIC_BITRATE_CHOICES.map((br) => (
                  <button key={br} type="button" className="ms-btn" data-tv-focusable
                    data-active={musicBitrate === br ? 'true' : undefined}
                    aria-label={'音质 ' + br + ' kbps'} title={'音质 ' + br + ' kbps'}
                    onClick={() => {
                      updateSettings({ musicBitrate: br });
                      // 切档立即生效：用新码率重取当前曲直链并从当前播放位置续播
                      actions.retry();
                    }}>{br}k</button>
                ))}
              </div>
              {/* 悬浮歌词：开关 + 字号 + 透明度，与播放条快捷按钮/小窗共用同一份设置 */}
              <div className="ms-im-vizcontrols__line" role="group" aria-label="悬浮歌词设置">
                <span className="ms-im-vizcontrols__label">悬浮词</span>
                <button type="button" className="ms-btn" data-tv-focusable
                  data-active={floatingLyric ? 'true' : undefined}
                  aria-label={floatingLyric ? '关闭悬浮歌词' : '开启悬浮歌词'}
                  title={floatingLyric ? '关闭悬浮歌词' : '开启悬浮歌词'}
                  onClick={() => updateSettings({ floatingLyric: !floatingLyric })}>
                  {floatingLyric ? '开' : '关'}
                </button>
                <label className="ms-im-vizcontrols__gain" title="悬浮歌词字号">
                  <span className="opacity-60">字号</span>
                  <input type="range" min={0.8} max={1.4} step={0.05}
                    value={floatingLyricSize}
                    aria-label="悬浮歌词字号" data-tv-focusable
                    onChange={(e) => updateSettings({ floatingLyricSize: Number(e.target.value) })}
                    className="ms-range w-20" />
                  <span className="tabular-nums opacity-60">{floatingLyricSize.toFixed(2)}x</span>
                </label>
                <label className="ms-im-vizcontrols__gain" title="悬浮歌词不透明度：数值越小越透明">
                  <span className="opacity-60">不透明</span>
                  <input type="range" min={0.2} max={0.95} step={0.05}
                    value={floatingLyricOpacity}
                    aria-label="悬浮歌词背景透明度" data-tv-focusable
                    onChange={(e) => updateSettings({ floatingLyricOpacity: Number(e.target.value) })}
                    className="ms-range w-20" />
                  <span className="tabular-nums opacity-60">{Math.round(floatingLyricOpacity * 100)}%</span>
                </label>
              </div>
            </div>
          </div>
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
