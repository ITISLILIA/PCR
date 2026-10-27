'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  createEnhanceRenderer,
  isLowPerformanceDevice,
  type EnhanceRenderer,
  type EnhanceStrength,
  type EnhanceStats,
} from '@/lib/anime/enhance';
import { cn } from '@/lib/utils';

export interface AnimeEnhanceLayerProps {
  /** 播放页通过 onPlayerApi 之后自行 querySelector 拿到的 <video>；null 表示还没就绪 */
  video: HTMLVideoElement | null;
  /** 手动开关（默认关闭，低性能设备强制关闭） */
  enabled: boolean;
  strength: EnhanceStrength;
  onToggle: (enabled: boolean) => void;
  onStrengthChange: (strength: EnhanceStrength) => void;
  className?: string;
}

/**
 * 画质增强叠加层：一块覆盖在 <video> 上的 <canvas>。
 *
 * 不修改 player-shell 内部：拿到 video 后把帧绘制到本组件的 canvas 上，
 * 视频元素本身用 CSS 隐藏。任何一帧取不到（跨域/未就绪）或渲染器创建失败，
 * 立刻撤销隐藏并停掉动画帧 —— 用户看到的是原始画面，而不是黑屏。
 */
export function AnimeEnhanceLayer({ video, enabled, strength, onToggle, onStrengthChange, className }: AnimeEnhanceLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<EnhanceRenderer | null>(null);
  const rafRef = useRef<number | null>(null);
  const failureRef = useRef(0);
  const [paused, setPaused] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [stats, setStats] = useState<EnhanceStats | null>(null);
  const lowPerf = useRef(false);

  useEffect(() => {
    lowPerf.current = isLowPerformanceDevice();
  }, []);

  const stop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  // 关闭增强时把 video 还原为可见
  const restoreVideo = useCallback(() => {
    if (!video) return;
    video.style.visibility = '';
    video.style.opacity = '';
  }, [video]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const effective = enabled && !lowPerf.current;
    if (!canvas || !video || !effective) {
      stop();
      rendererRef.current?.dispose();
      rendererRef.current = null;
      restoreVideo();
      setNotice(null);
      setStats(null);
      return;
    }

    const renderer = createEnhanceRenderer(canvas, video, strength === 'off' ? 'light' : strength);
    if (!renderer) {
      setNotice('当前设备不支持 WebGL 画质增强，已回退为原始画面');
      restoreVideo();
      return;
    }
    rendererRef.current = renderer;
    failureRef.current = 0;

    // 画布铺满 video 的显示区域
    const syncSize = () => {
      const rect = video.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.resize(Math.max(2, rect.width * dpr), Math.max(2, rect.height * dpr));
    };
    syncSize();
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    resizeObserver?.observe(video);

    const loop = () => {
      rafRef.current = requestAnimationFrame(loop);
      if (video.paused && renderer.isActive()) return;
      const ok = renderer.render();
      if (ok) {
        failureRef.current = 0;
        video.style.visibility = 'hidden';
        setStats(renderer.getStats());
        return;
      }
      failureRef.current += 1;
      // 连续 45 帧取不到（约 0.75 秒）就认为不可用，彻底回退
      if (failureRef.current > 45) {
        stop();
        renderer.dispose();
        rendererRef.current = null;
        restoreVideo();
        setNotice('画质增强已自动关闭（视频源不支持逐帧读取），画面已回退为原始效果');
        onToggle(false);
      }
    };
    rafRef.current = requestAnimationFrame(loop);

    return () => {
      stop();
      resizeObserver?.disconnect();
      renderer.dispose();
      rendererRef.current = null;
      restoreVideo();
    };
    // strength 变化单独处理，避免重建上下文
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, enabled, restoreVideo, stop]);

  useEffect(() => {
    if (strength !== 'off') rendererRef.current?.setStrength(strength);
  }, [strength]);

  // 低性能设备兜底：用户仍想开时必须点两次确认
  const handleToggle = () => {
    if (!enabled && lowPerf.current) {
      setPaused(true);
      return;
    }
    setPaused(false);
    onToggle(!enabled);
  };

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-200',
          enabled && !lowPerf.current ? 'opacity-100' : 'opacity-0',
          className,
        )}
      />
      <div className="pointer-events-auto absolute right-3 top-3 z-20 flex flex-col items-end gap-1 text-xs">
        <button
          type="button"
          data-tv-focusable
          onClick={handleToggle}
          className={cn(
            'rounded-full border px-3 py-1 backdrop-blur transition-colors',
            enabled && !lowPerf.current
              ? 'border-accent/60 bg-accent/20 text-accent'
              : 'border-line/60 bg-black/45 text-white/80 hover:text-white',
          )}
          title={lowPerf.current ? '当前设备性能较低，画质增强默认关闭' : '画质增强（WebGL 实时锐化）'}
        >
          画质增强 {enabled && !lowPerf.current ? '已开' : '关闭'}
        </button>
        {enabled && !lowPerf.current ? (
          <div className="flex gap-1">
            {(['light', 'strong'] as const).map((level) => (
              <button
                key={level}
                type="button"
                data-tv-focusable
                onClick={() => onStrengthChange(level)}
                className={cn(
                  'rounded-full border px-2 py-0.5 backdrop-blur',
                  strength === level ? 'border-accent/60 bg-accent/20 text-accent' : 'border-line/60 bg-black/45 text-white/70',
                )}
              >
                {level === 'light' ? '轻' : '强'}
              </button>
            ))}
            {stats ? (
              <span className="rounded-full bg-black/45 px-2 py-0.5 text-[10px] text-white/60">
                {stats.videoWidth}×{stats.videoHeight} · {stats.fps}fps
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      {paused || notice ? (
        <div className="pointer-events-auto absolute inset-x-0 bottom-16 z-20 mx-auto w-[min(92%,420px)] rounded-lg border border-line bg-surface/95 p-3 text-xs text-muted shadow-lg">
          {notice ?? '当前设备性能较低（CPU 核心较少），开启画质增强可能导致卡顿。'}
          {paused ? (
            <div className="mt-2 flex justify-end gap-2">
              <button type="button" data-tv-focusable className="rounded border border-line px-2 py-1" onClick={() => setPaused(false)}>
                算了
              </button>
              <button
                type="button"
                data-tv-focusable
                className="rounded bg-accent px-2 py-1 text-on-accent"
                onClick={() => {
                  setPaused(false);
                  onToggle(true);
                }}
              >
                仍然开启
              </button>
            </div>
          ) : (
            <div className="mt-2 flex justify-end">
              <button type="button" data-tv-focusable className="rounded border border-line px-2 py-1" onClick={() => setNotice(null)}>
                知道了
              </button>
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}
