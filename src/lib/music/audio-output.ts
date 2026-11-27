/**
 * 共享音频图的统一音量职责（纯函数，便于测试）。
 *
 * 背景：createMediaElementSource 的输出受 <audio> 的 muted/volume 影响；一旦元素被
 * 静音，analyser 恒为 0，可视化永远是模拟。因此只要图已建立：
 *   - 元素本身必须 muted=false / volume=1（保证 analyser 拿到完整信号）；
 *   - 用户音量与静音、以及壳内「听力静音」全部由 outGain 承担。
 * 壳内声音由原生 ExoPlayer 出，outGain=0 避免双声道；网页端 outGain=用户音量。
 * 图未建立时维持旧逻辑：由元素承担音量/静音（壳内静音避免双声道）。
 */
export interface AudioOutputPlan {
  elementMuted: boolean;
  elementVolume: number;
  gain: number;
}

export function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/** graphExists：共享图是否已接管该 audio 元素 */
export function audioOutputPlan(
  graphExists: boolean,
  nativeMedia: boolean,
  muted: boolean,
  volume: number
): AudioOutputPlan {
  if (graphExists) {
    return {
      elementMuted: false,
      elementVolume: 1,
      // 壳内听力静音交给原生播放器；网页端 outGain 独自承担用户音量，
      // 元素保持 1，避免 0.3×0.3 的双重衰减。
      gain: nativeMedia ? 0 : (muted ? 0 : clampVolume(volume)),
    };
  }
  const eff = nativeMedia || muted ? 0 : clampVolume(volume);
  return { elementMuted: muted || nativeMedia, elementVolume: eff, gain: 1 };
}
