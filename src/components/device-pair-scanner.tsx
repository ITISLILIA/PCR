'use client';

/**
 * 扫码配对面板（手机端）。
 *
 * 为什么需要它：设备互连的信令原本只活在同一台 PCR 服务器的内存里，
 * 而各端内嵌服务都绑定 127.0.0.1 —— 手机根本连不到电视的服务器，
 * 所以「同一 WiFi 自动发现」在真机上基本不可用。
 *
 * 这个面板的做法：电视端展示二维码（内容是 pcr://pair?host=<局域网地址>&tk=<票据>），
 * 手机扫到后直接跳到那个地址的 /connect?tk=... —— 也就是**连电视自己的服务**，
 * 之后的配对与遥控都在电视的服务器里完成，不再依赖公网或第三方。
 *
 * 扫码能力：优先用浏览器内置 BarcodeDetector（Chrome/Edge 支持），
 * 不支持就退回手动输入地址（电视上会同时显示可手抄的地址）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/icon';
import { parsePairTarget } from '@/lib/device-link/pairing';

type DetectorLike = {
  detect: (source: HTMLVideoElement | ImageBitmapSource) => Promise<{ rawValue: string }[]>;
};
type DetectorCtor = new (options?: { formats?: string[] }) => DetectorLike;

/** 取全局 BarcodeDetector（不支持时返回 null） */
function getDetectorCtor(): DetectorCtor | null {
  const w = window as unknown as { BarcodeDetector?: DetectorCtor };
  return typeof w.BarcodeDetector === 'function' ? w.BarcodeDetector : null;
}

export interface DevicePairScannerProps {
  /** 扫到 / 输入合法地址后的回调（已规范化） */
  onResolved: (target: { base: string; ticket: string }) => void;
}

export function DevicePairScanner({ onResolved }: DevicePairScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [scanning, setScanning] = useState(false);
  const [manual, setManual] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(true);

  const stop = useCallback(() => {
    const s = streamRef.current;
    if (s) {
      for (const t of s.getTracks()) t.stop();
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setScanning(false);
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(async () => {
    setError(null);
    const Ctor = getDetectorCtor();
    if (!Ctor) {
      setSupported(false);
      setError('这台设备的浏览器不支持扫码，请在下面手动输入电视上显示的地址。');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setSupported(false);
      setError('无法访问摄像头，请在下面手动输入电视上显示的地址。');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      const v = videoRef.current;
      if (!v) return;
      v.srcObject = stream;
      await v.play().catch(() => undefined);
      setScanning(true);

      const detector = new Ctor({ formats: ['qr_code'] });
      let alive = true;
      const tick = async () => {
        if (!alive) return;
        const video = videoRef.current;
        if (video && video.readyState >= 2) {
          try {
            const codes = await detector.detect(video);
            const raw = codes[0]?.rawValue;
            if (raw) {
              const target = parsePairTarget(raw);
              if (target) {
                alive = false;
                stop();
                onResolved(target);
                return;
              }
            }
          } catch {
            // 单帧识别失败很常见（对焦/模糊），继续下一帧
          }
        }
        if (alive) window.setTimeout(tick, 350);
      };
      void tick();
      return () => {
        alive = false;
      };
    } catch (err) {
      // 区分「用户拒绝/系统没授权」和「设备真的没有摄像头」，否则安卓上只看到
      // 一句笼统的「打开摄像头失败」，根本不知道要去系统设置里开权限。
      const name = (err as { name?: string } | null)?.name ?? '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setError('没有摄像头权限。请在系统设置里允许 PCR 使用相机后重试，或在下面手动输入电视上显示的地址。');
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setError('没有找到可用的摄像头，请在下面手动输入电视上显示的地址。');
      } else {
        setError('打开摄像头失败，请检查权限，或在下面手动输入电视上显示的地址。');
      }
      stop();
    }
  }, [onResolved, stop]);

  const submitManual = useCallback(() => {
    const target = parsePairTarget(manual.trim());
    if (!target) {
      setError('地址格式不对，应形如 192.168.1.5:8081/connect');
      return;
    }
    setError(null);
    onResolved(target);
  }, [manual, onResolved]);

  return (
    <div className="rounded-2xl bg-surface border border-line p-4">
      <div className="flex items-center gap-2 mb-2">
        <Icon name="link" className="w-4 h-4 text-content" />
        <h2 className="text-sm font-medium text-content">扫码连接电视</h2>
      </div>
      <p className="text-xs text-muted mb-3">
        在电视上打开「设备互连」显示二维码，用这台手机扫一下即可。
      </p>

      <div className="relative rounded-xl overflow-hidden bg-black/60 aspect-square max-w-xs mx-auto">
        <video
          ref={videoRef}
          className="w-full h-full object-cover"
          playsInline
          muted
          aria-label="扫码取景"
        />
        {!scanning && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-muted text-xs px-6 text-center">
            <Icon name="search" className="w-6 h-6" />
            <span>{supported ? '点下方按钮开始扫码' : '当前环境不支持扫码'}</span>
          </div>
        )}
      </div>

      <div className="flex gap-2 mt-3">
        {!scanning ? (
          <button
            type="button"
            onClick={() => void start()}
            data-tv-focusable
            className="flex-1 rounded-xl bg-content text-surface text-sm py-2.5 font-medium"
          >
            开始扫码
          </button>
        ) : (
          <button
            type="button"
            onClick={stop}
            data-tv-focusable
            className="flex-1 rounded-xl bg-hover text-content text-sm py-2.5 font-medium"
          >
            停止
          </button>
        )}
      </div>

      <div className="mt-4 pt-3 border-t border-line">
        <label className="block text-xs text-muted mb-1" htmlFor="pair-manual">
          或手动输入电视上显示的地址
        </label>
        <div className="flex gap-2">
          <input
            id="pair-manual"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder="192.168.1.5:8081/connect"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="flex-1 min-w-0 rounded-xl bg-canvas border border-line px-3 py-2 text-sm text-content placeholder:text-faint"
          />
          <button
            type="button"
            onClick={submitManual}
            data-tv-focusable
            className="rounded-xl bg-content text-surface text-sm px-4 font-medium shrink-0"
          >
            连接
          </button>
        </div>
      </div>

      {error && <p className="text-xs text-amber-500 mt-2">{error}</p>}
    </div>
  );
}
