'use client';

/**
 * 沉浸页音乐可视化（MusicVisualizer）。
 *
 * 设计：
 *  - 两种模式：动态条形（classic bars）/ 环形（ring spectrum），经 ref 切换，不触发 React 每帧重渲染；
 *  - 三套克制主题（香槟金 / 琥珀 / 冷蓝），颜色全部取自 --ms-* 变量与封面派生色；
 *  - 灵敏度增益（0.6–2.4）存 localStorage，滑杆默认隐藏，交互时唤出；
 *  - 全屏模式用 Fullscreen API，仅作用于可视化容器本身；
 *  - 复用 music-fullscreen.tsx 建立的共享 AudioContext/AnalyserNode（WeakMap 缓存），
 *    这里只 getByteFrequencyData 读取，绝不新建 AudioContext、不 close/disconnect；
 *  - 跨域无法接入实时分析时，沿用「模拟模式」并保留诚实标注，绝不伪装成实时数据；
 *  - 暂停时 data-paused 让画面静止；prefers-reduced-motion 只画一帧静态频谱。
 */

import { useEffect, useRef, useState } from 'react';
import { ExpandIcon } from './music-icons';

/**
 * 共享频谱帧桥：music-fullscreen.tsx 的 Web Audio 循环每帧把 64 段频谱写进来，
 * 可视化组件只读不改，不新建 AudioContext、不碰共享图的生命周期。
 */
export interface SpectrumFrame {
  data: Uint8Array;
  real: boolean;
}
const spectrumSinks = new Set<(frame: SpectrumFrame) => void>();
export function publishSpectrum(frame: SpectrumFrame) {
  for (const sink of spectrumSinks) sink(frame);
}
function subscribeSpectrum(sink: (frame: SpectrumFrame) => void) {
  spectrumSinks.add(sink);
  return () => { spectrumSinks.delete(sink); };
}

const STORAGE_KEY = 'ms-visualizer-prefs';
type VizMode = 'bars' | 'ring';
type VizTheme = 'champagne' | 'amber' | 'cool';

interface VizPrefs {
  mode: VizMode;
  theme: VizTheme;
  gain: number;
}

const DEFAULT_PREFS: VizPrefs = { mode: 'bars', theme: 'champagne', gain: 1 };

function loadPrefs(): VizPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<VizPrefs>;
    return {
      mode: parsed.mode === 'ring' ? 'ring' : 'bars',
      theme: parsed.theme === 'amber' || parsed.theme === 'cool' ? parsed.theme : 'champagne',
      gain: typeof parsed.gain === 'number' && Number.isFinite(parsed.gain)
        ? Math.min(2.4, Math.max(0.6, parsed.gain))
        : 1,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(prefs: VizPrefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式/配额满：忽略，不影响播放 */
  }
}

/** 画布里能读到的 CSS 变量（仅 --ms-*，不引入新颜色） */
function readPalette(styles: CSSStyleDeclaration) {
  const read = (name: string, fallback: string) => {
    const v = styles.getPropertyValue(name).trim();
    return v || fallback;
  };
  return {
    champagne: read('--ms-champagne', '200 169 106'),
    softWhite: read('--ms-soft-white', '232 236 241'),
    amb1: read('--ms-amb-1', '38 32 58'),
    amb2: read('--ms-amb-2', '20 26 46'),
    amb3: read('--ms-amb-3', '46 34 30'),
  };
}

/** 常驻入口的小图标（齿轮/可视化），只描边、不引入新颜色 */
function SettingsIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h7M15 18h5" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="13" cy="18" r="2" />
    </svg>
  );
}

export function MusicVisualizer() {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** 每帧配置用 ref 传递，绘制循环只读 ref，避免 React 重渲染 */
  const prefsRef = useRef<VizPrefs>(DEFAULT_PREFS);
  const pausedRef = useRef(false);
  const simulatedRef = useRef(false);
  const [prefs, setPrefs] = useState<VizPrefs>(loadPrefs);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  /** 控件空闲自动隐藏计时器（6s），任何交互都重置 */
  const controlsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { prefsRef.current = prefs; savePrefs(prefs); }, [prefs]);

  /** 唤出控件并启动 6 秒空闲计时；重复调用会重置计时，避免触屏「闪一下就没」 */
  const showControls = () => {
    setControlsVisible(true);
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = setTimeout(() => setControlsVisible(false), 6000);
  };

  /** 立即收起控件（鼠标离开等场景） */
  const hideControls = () => {
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = null;
    setControlsVisible(false);
  };

  useEffect(() => () => {
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
  }, []);

  /** 播放状态由外部 data-paused / data-simulated 属性写入（music-fullscreen 负责） */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    pausedRef.current = host.dataset.paused === 'true';
    simulatedRef.current = host.dataset.simulated === 'true';
  });

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;

    let latest: SpectrumFrame | null = null;
    const unsubscribe = subscribeSpectrum((frame) => { latest = frame; });
    let raf = 0;
    let disposed = false;
    let phase = 0;
    let lastTime = 0;
    const buf = new Uint8Array(64);
    const smoothed = new Float32Array(64);
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };

    const drawFrame = (now: number) => {
      if (disposed) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx2d.clearRect(0, 0, w, h);
      const { mode, theme, gain } = prefsRef.current;

      const dt = lastTime ? Math.min(64, now - lastTime) : 16;
      lastTime = now;
      const frozen = pausedRef.current || reduceMotion;
      if (!frozen) {
        // 频谱：复用 music-fullscreen 的 analyser 帧；模拟模式下用呼吸波形（明确标注）
        const real = Boolean(latest?.real && !simulatedRef.current);
        if (real && latest) buf.set(latest.data);
        if (!pausedRef.current) phase += dt / 1000;

        for (let i = 0; i < buf.length; i += 1) {
          let v: number;
          if (real) {
            v = buf[i] / 255;
          } else {
            // 模拟：缓慢呼吸，绝不冒充实时分析
            v = 0.18 + 0.16 * Math.sin(phase * 0.9 + i * 0.28) + 0.06 * Math.sin(phase * 2.1 + i * 0.11);
            v = Math.max(0, Math.min(1, v));
          }
          const target = Math.max(0, Math.min(1, v * gain));
          // 上升快、回落慢，画面更顺滑
          smoothed[i] += (target - smoothed[i]) * (target > smoothed[i] ? 0.45 : 0.14);
        }
      }
      // 暂停/降级时跳过平滑更新，保留最后一帧静态频谱（画面静止）

      const css = getComputedStyle(host);
      const pal = readPalette(css);
      const colors = theme === 'amber'
        ? { primary: pal.amb3, secondary: pal.champagne }
        : theme === 'cool'
          ? { primary: pal.amb2, secondary: pal.softWhite }
          : { primary: pal.champagne, secondary: pal.amb1 };
      const cPrimary = 'rgb(' + colors.primary;
      const cSecondary = 'rgb(' + colors.secondary;
      // 背景元素：整体不透明度压低，不与歌词抢注意力
      ctx2d.globalAlpha = 0.62;

      if (mode === 'bars') {
        const bars = 32;
        const bw = w / bars;
        for (let i = 0; i < bars; i += 1) {
          const v = smoothed[Math.floor((i / bars) * smoothed.length)];
          const bh = Math.max(2 * (w / 320), v * h * 0.78);
          const x = i * bw + bw * 0.18;
          const y = h - bh;
          const gradient = ctx2d.createLinearGradient(0, h, 0, y);
          gradient.addColorStop(0, cSecondary + ' / 0.2)');
          gradient.addColorStop(1, cPrimary + ' / 0.95)');
          ctx2d.fillStyle = gradient;
          ctx2d.fillRect(x, y, bw * 0.64, bh);
        }
      } else {
        const cx = w / 2;
        const cy = h / 2;
        const baseR = Math.min(w, h) * 0.28;
        const segments = 48;
        for (let i = 0; i < segments; i += 1) {
          const v = smoothed[Math.floor((i / segments) * smoothed.length)];
          const a0 = (i / segments) * Math.PI * 2 - Math.PI / 2;
          const a1 = ((i + 0.72) / segments) * Math.PI * 2 - Math.PI / 2;
          const r0 = baseR;
          const r1 = baseR + Math.max(2 * (w / 320), v * Math.min(w, h) * 0.2);
          ctx2d.strokeStyle = (i % 2 === 0 ? cPrimary : cSecondary) + ' / ' + (0.35 + v * 0.6).toFixed(3) + ')';
          ctx2d.lineWidth = Math.max(1.2, (w / 320) * 2.4);
          ctx2d.lineCap = 'round';
          ctx2d.beginPath();
          ctx2d.moveTo(cx + Math.cos(a0) * r0, cy + Math.sin(a0) * r0);
          ctx2d.lineTo(cx + Math.cos(a1) * r1, cy + Math.sin(a1) * r1);
          ctx2d.stroke();
        }
        // 中心留空的一圈基线，避免变成实心圆盘
        ctx2d.strokeStyle = cSecondary + ' / 0.18)';
        ctx2d.lineWidth = Math.max(1, w / 320);
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, baseR - 4 * (w / 320), 0, Math.PI * 2);
        ctx2d.stroke();
      }
      ctx2d.globalAlpha = 1;

      if (!reduceMotion) raf = requestAnimationFrame(drawFrame);
      // 暂停时画面定格（仍在低频空转但相位/频谱冻结），恢复播放自动继续
    };

    resize();
    drawFrame(0);
    window.addEventListener('resize', resize);

    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === host);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      unsubscribe();
      // 不 close/不 disconnect：共享音频图跨开关复用，销毁会导致播放头冻结
    };
  }, []);

  // 外部 data-paused / data-simulated 属性变化时同步到绘制循环（暂停定格、恢复继续跑）
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    pausedRef.current = host.dataset.paused === 'true';
    simulatedRef.current = host.dataset.simulated === 'true';
  });

  /** 点按常驻入口按钮切换显隐（按钮在歌词层之上，触屏/TV 都够得到） */
  const onEntryClick = () => {
    if (controlsVisible) hideControls();
    else showControls();
  };

  /** 键盘 / 电视遥控：Tab 聚焦到容器后 Enter 或空格唤出/收起控件 */
  const onHostKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return; // 控件内部按键交给控件自身
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (controlsVisible) hideControls();
      else showControls();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideControls();
    }
  };

  const toggleFullscreen = () => {
    const host = hostRef.current;
    if (!host) return;
    if (document.fullscreenElement === host) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void host.requestFullscreen?.().catch(() => {});
    }
  };

  return (
    <div
      ref={hostRef}
      className="ms-viz"
      data-mode={prefs.mode}
      data-theme={prefs.theme}
      data-fullscreen={isFullscreen ? 'true' : undefined}
      data-controls={controlsVisible ? 'true' : undefined}
      tabIndex={0}
      role="group"
      aria-label="音乐可视化设置：按回车或点按唤出控件"
      onMouseEnter={showControls}
      onMouseLeave={() => { if (window.matchMedia('(hover: hover)').matches) hideControls(); }}
      onFocus={showControls}
      onKeyDown={onHostKeyDown}
    >
      <canvas ref={canvasRef} className="ms-viz__canvas" aria-hidden="true" />
      {/* 常驻入口：z-index 高于 .ms-im-body，触屏点按 / 遥控 Tab+Enter 都能命中 */}
      <button type="button" className="ms-viz__entry"
        onClick={onEntryClick}
        aria-label={controlsVisible ? '收起可视化设置' : '打开可视化设置'}
        aria-expanded={controlsVisible ? 'true' : undefined}
        title="可视化设置：模式 / 主题 / 灵敏度 / 全屏">
        <SettingsIcon className="h-4 w-4" />
      </button>
      <div className="ms-viz__controls" data-visible={controlsVisible ? 'true' : undefined}
        onPointerDown={(e) => { e.stopPropagation(); showControls(); }}
        onClick={(e) => { e.stopPropagation(); showControls(); }}>
        <div className="ms-viz__row" role="group" aria-label="可视化模式">
          <button type="button" className="ms-viz__btn" data-active={prefs.mode === 'bars' ? 'true' : undefined}
            onClick={() => setPrefs((p) => ({ ...p, mode: 'bars' }))} title="条形频谱">条形</button>
          <button type="button" className="ms-viz__btn" data-active={prefs.mode === 'ring' ? 'true' : undefined}
            onClick={() => setPrefs((p) => ({ ...p, mode: 'ring' }))} title="环形频谱">环形</button>
        </div>
        <div className="ms-viz__row" role="group" aria-label="配色主题">
          <button type="button" className="ms-viz__btn" data-active={prefs.theme === 'champagne' ? 'true' : undefined}
            onClick={() => setPrefs((p) => ({ ...p, theme: 'champagne' }))} title="香槟金">香槟</button>
          <button type="button" className="ms-viz__btn" data-active={prefs.theme === 'amber' ? 'true' : undefined}
            onClick={() => setPrefs((p) => ({ ...p, theme: 'amber' }))} title="琥珀">琥珀</button>
          <button type="button" className="ms-viz__btn" data-active={prefs.theme === 'cool' ? 'true' : undefined}
            onClick={() => setPrefs((p) => ({ ...p, theme: 'cool' }))} title="冷蓝">冷蓝</button>
        </div>
        <label className="ms-viz__row ms-viz__gain" title="灵敏度增益">
          <span>灵敏度</span>
          <input type="range" min={0.6} max={2.4} step={0.1} value={prefs.gain}
            onChange={(e) => setPrefs((p) => ({ ...p, gain: Number(e.target.value) }))}
            aria-label="可视化灵敏度" />
          <span className="ms-viz__gain-value">{prefs.gain.toFixed(1)}x</span>
        </label>
        <button type="button" className="ms-viz__btn ms-viz__fullscreen" onClick={toggleFullscreen}
          title={isFullscreen ? '退出全屏' : '可视化全屏'} aria-label={isFullscreen ? '退出可视化全屏' : '可视化全屏'}>
          <ExpandIcon className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
