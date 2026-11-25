'use client';

/**
 * 沉浸页音乐可视化（MusicVisualizer）。
 *
 * 设计：
 *  - 两种模式：动态条形（classic bars）/ 环形（ring spectrum），经 ref 切换，不触发 React 每帧重渲染；
 *  - 三套克制主题（香槟金 / 琥珀 / 冷蓝），颜色全部取自 --ms-* 变量与封面派生色；
 *  - 模式/主题/灵敏度由宿主 data-mode / data-theme / data-gain 传入，
 *    状态与滑杆由 music-fullscreen 底部控制栏统一管理（含 localStorage 持久化）；
 *  - 全屏由底部栏按钮驱动，组件只响应 data-fullscreen 属性；
 *  - 复用 music-fullscreen.tsx 建立的共享 AudioContext/AnalyserNode（WeakMap 缓存），
 *    这里只 getByteFrequencyData 读取，绝不新建 AudioContext、不 close/disconnect；
 *  - 跨域无法接入实时分析时，沿用「模拟模式」并保留诚实标注，绝不伪装成实时数据；
 *  - 暂停时 data-paused 让画面静止；prefers-reduced-motion 只画一帧静态频谱。
 */

import { useEffect, useRef } from 'react';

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

type VizMode = 'bars' | 'ring';
type VizTheme = 'champagne' | 'amber' | 'cool';

/** 画布里能读到的 CSS 变量（仅 --ms-*，不引入新颜色） */
function readPalette(styles: CSSStyleDeclaration) {
  const read = (name: string, fallback: string) => {
    const v = styles.getPropertyValue(name).trim();
    return v || fallback;
  };
  return {
    // 「封面」主题优先跟随封面派生的强调色，读不到再退回香槟金
    champagne: read('--ms-accent', '') || read('--ms-champagne', '200 169 106'),
    softWhite: read('--ms-soft-white', '232 236 241'),
    amb1: read('--ms-amb-1', '38 32 58'),
    amb2: read('--ms-amb-2', '20 26 46'),
    amb3: read('--ms-amb-3', '46 34 30'),
  };
}

export function MusicVisualizer() {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** 每帧配置用 ref 传递，绘制循环只读 ref，避免 React 重渲染 */
  const prefsRef = useRef({ mode: 'bars' as VizMode, theme: 'champagne' as VizTheme, gain: 1 });
  const pausedRef = useRef(false);
  const simulatedRef = useRef(false);

  /**
   * 从宿主 data-* 属性同步配置。music-fullscreen 底部栏改设置时写属性，
   * 这里用 MutationObserver 监听，不触发 React 重渲染。
   */
  useEffect(() => {
    const own = hostRef.current;
    if (!own) return;
    /**
     * ★ 配置写在父级 .ms-im-viz-host（music-fullscreen.tsx）上，不在组件自身 .ms-viz 上。
     * 之前监听自身导致读到 undefined，模式/主题/灵敏度/暂停全部失效——画布永远画默认条形。
     */
    const source = (own.closest('.ms-im-viz-host') as HTMLElement | null) ?? own;
    const sync = () => {
      const mode = source.dataset.mode;
      const theme = source.dataset.theme;
      const gain = Number(source.dataset.gain);
      prefsRef.current = {
        mode: mode === 'ring' ? 'ring' : 'bars',
        theme: theme === 'amber' || theme === 'cool' ? theme : 'champagne',
        gain: Number.isFinite(gain) ? Math.min(2.4, Math.max(0.6, gain)) : 1,
      };
      pausedRef.current = source.dataset.paused === 'true';
      simulatedRef.current = source.dataset.simulated === 'true';
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(source, { attributes: true, attributeFilter: ['data-mode', 'data-theme', 'data-gain', 'data-paused', 'data-simulated'] });
    return () => observer.disconnect();
  }, []);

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

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      unsubscribe();
      // 不 close/不 disconnect：共享音频图跨开关复用，销毁会导致播放头冻结
    };
  }, []);

  return (
    <div ref={hostRef} className="ms-viz" aria-hidden="true">
      <canvas ref={canvasRef} className="ms-viz__canvas" />
    </div>
  );
}
