/**
 * 歌词播放头「真实时钟」辅助（纯函数 + 小状态机，可在 Node 单测中直接跑）。
 *
 * 背景：视图拿到的 position 通常是 4Hz 的 store 快照（原生壳由 media-state 回传，
 * Web 端由 timeupdate/250ms 轮询写回）。直接拿它画逐字渐变会看到明显跳帧。
 *
 * 规则（与 music-lyric.tsx 的 rAF 配合）：
 * - Web 端不用这里外推：直接读 <audio>.currentTime（浏览器自己就是高分辨率真实时钟）；
 * - 原生端用 useMusicPlayer 的 playing/currentTime 作为真值源：
 *   · 暂停立刻冻结，绝不继续外推；
 *   · seek / 位置突变立刻吸附到新真值；
 *   · 两次真值之间最多外推 550ms（且不超过已知时长），绝不产生无界假进度；
 *   · position=0（还没真正开始播）不外推，避免开头凭空跑出一截。
 */
export interface LyricClockOptions {
  /** 两次真值之间允许的最大外推（毫秒），默认 550 */
  maxExtrapolationMs?: number;
  /** 判定为 seek 的位置偏差（秒），默认 0.3 */
  seekThresholdSec?: number;
}

const DEFAULT_MAX_EXTRAPOLATION_MS = 550;
const DEFAULT_SEEK_THRESHOLD_SEC = 0.3;

/**
 * 从最近一次真值样本外推到 nowMs。
 * 纯函数：playing=false、position<=0、时长已知且已到结尾时都不再前进。
 */
export function extrapolatePosition(
  base: number,
  baseAtMs: number,
  nowMs: number,
  playing: boolean,
  maxExtrapolationMs = DEFAULT_MAX_EXTRAPOLATION_MS,
  duration?: number,
): number {
  if (!Number.isFinite(base)) return 0;
  if (!playing || base <= 0) return base;
  const elapsed = Math.max(0, nowMs - baseAtMs) / 1000;
  let capSec = Math.max(0, maxExtrapolationMs) / 1000;
  if (Number.isFinite(duration) && (duration ?? 0) > base) {
    capSec = Math.min(capSec, (duration as number) - base);
  }
  return base + Math.min(elapsed, capSec);
}

/** 有界的原生播放头跟踪器。 */
export class LyricClock {
  private base = 0;
  private baseAtMs = 0;
  private playing = false;
  private duration: number | undefined;
  private started = false;
  private readonly maxExtrapolationMs: number;
  private readonly seekThresholdSec: number;

  constructor(options: LyricClockOptions = {}) {
    this.maxExtrapolationMs = Number.isFinite(options.maxExtrapolationMs)
      ? Math.max(0, options.maxExtrapolationMs as number)
      : DEFAULT_MAX_EXTRAPOLATION_MS;
    this.seekThresholdSec = Number.isFinite(options.seekThresholdSec)
      ? Math.max(0, options.seekThresholdSec as number)
      : DEFAULT_SEEK_THRESHOLD_SEC;
  }

  /**
   * 喂入一个新的真值样本（原生 store 每次更新时调用）。
   * 返回吸附后的位置；seek / pause / 播放状态翻转都会立即生效。
   */
  sample(position: number, playing: boolean, nowMs: number, duration?: number): number {
    if (!Number.isFinite(position)) return this.started ? this.read(nowMs) : 0;

    // 上一次样本按当前时刻应该走到哪；偏差过大即视为 seek。
    const expected = this.started
      ? extrapolatePosition(this.base, this.baseAtMs, nowMs, this.playing, this.maxExtrapolationMs, this.duration)
      : position;
    const backwardTolerance = Math.max(0.05, this.seekThresholdSec / 2);
    const jumped = !this.started
      || position < this.base - backwardTolerance
      || Math.abs(position - expected) > this.seekThresholdSec
      || playing !== this.playing;

    this.base = position;
    this.baseAtMs = nowMs;
    this.playing = playing;
    this.duration = Number.isFinite(duration) ? duration : undefined;
    this.started = true;
    // jumped 时 base 已是新位置，外推自然从新位置重新开始；无需额外分支。
    void jumped;
    return position;
  }

  /** 不喂新样本，只读当前时刻的外推位置（rAF 每帧调用）。 */
  read(nowMs: number): number {
    if (!this.started) return 0;
    return extrapolatePosition(this.base, this.baseAtMs, nowMs, this.playing, this.maxExtrapolationMs, this.duration);
  }

  /** 显式暂停：停在精确位置，之后 read 不再前进。 */
  pause(position: number, nowMs: number): number {
    return this.sample(position, false, nowMs, this.duration);
  }

  /** 显式 seek：立刻吸附，保留当前播放状态。 */
  seek(position: number, nowMs: number): number {
    if (!Number.isFinite(position)) return this.read(nowMs);
    this.base = position;
    this.baseAtMs = nowMs;
    this.started = true;
    return position;
  }
}
