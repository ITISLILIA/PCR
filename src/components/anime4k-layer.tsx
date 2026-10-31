'use client';

/**
 * WebGPU 画质增强层（Anime4K）。
 *
 * 与 anime-enhance-layer 的分工：
 *   - anime-enhance-layer：WebGL 后处理（锐化/降噪），全平台可用，效果温和
 *   - 本组件：Anime4K CNN 超分（WebGPU），设备支持时效果显著更好
 *
 * 硬性前提：
 *   1) 浏览器必须支持 WebGPU（Chrome/Edge 113+、Safari 26+；**Android WebView 多数不支持**）
 *   2) video 元素必须带 crossOrigin（否则 GPU 纹理上传会因 CORS 被拒 → 黑屏）
 *
 * 任何一步失败都会**回退到原画面**（video 重新可见），绝不把黑屏留给用户。
 */
import { useEffect, useRef, useState } from 'react';

export type A4KStrength = 'fast' | 'quality';

interface Props {
  video: HTMLVideoElement | null;
  canvasClassName?: string;
  /** 画质档位：fast = 单次 CNNx2UL；quality = CNNx2UL + GANUUL 细节恢复 */
  strength?: A4KStrength;
  /** 失败或成功后回调（父层可据此提示用户） */
  onStatus?: (s: { ok: boolean; message?: string }) => void;
}

export function Anime4KLayer({ video, canvasClassName, strength = 'fast', onStatus }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    // WebGPU 能力检测：不支持直接回退，不尝试渲染
    if (typeof navigator === 'undefined' || !('gpu' in navigator)) {
      const msg = '当前环境不支持 WebGPU，已回退到基础画质增强';
      setFailed(msg);
      onStatus?.({ ok: false, message: msg });
      return;
    }

    let disposed = false;
    let restore: (() => void) | null = null;

    (async () => {
      try {
        const mod = await import('anime4k-webgpu');
        if (disposed) return;

        // 尺寸跟随源视频；过大会拖垮低端 GPU，封顶 1920 宽
        const vw = video.videoWidth || 1280;
        const vh = video.videoHeight || 720;
        const scale = vw > 1920 ? 1920 / vw : 2; // 超 1080p 不再放大，仅做恢复
        canvas.width = Math.round(vw * scale);
        canvas.height = Math.round(vh * scale);

        // 隐藏原 video（画布盖在上面）
        const prevVisibility = video.style.visibility;
        const prevOpacity = video.style.opacity;
        restore = () => {
          video.style.visibility = prevVisibility;
          video.style.opacity = prevOpacity;
        };
        video.style.visibility = 'hidden';

        await mod.render({
          video,
          canvas,
          pipelineBuilder: (device: GPUDevice, inputTexture: GPUTexture) => {
            // 类型要求：至少一个元素（元组）。单管线时直接返回 [pipe]
            if (scale > 1) {
              const up = new mod.CNNx2UL({ device, inputTexture });
              if (strength === 'quality') {
                const gan = new mod.GANUUL({ device, inputTexture: up.getOutputTexture() });
                return [up, gan] as [typeof up, typeof gan];
              }
              return [up] as unknown as [ReturnType<never>];
            }
            const gan = new mod.GANUUL({ device, inputTexture });
            return [gan] as unknown as [ReturnType<never>];
          },
        });
        onStatus?.({ ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '画质增强初始化失败';
        if (!disposed) {
          setFailed(msg);
          onStatus?.({ ok: false, message: msg });
          // 关键：失败必须还原原画面，否则用户看到黑屏
          restore?.();
        }
      }
    })();

    return () => {
      disposed = true;
      restore?.();
    };
  }, [video, strength, onStatus]);

  if (failed) return null;

  return (
    <canvas
      ref={canvasRef}
      className={canvasClassName ?? 'pointer-events-none absolute inset-0 h-full w-full'}
      aria-hidden
    />
  );
}
