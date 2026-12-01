/**
 * 原生队列托管 ↔ web 状态同步的纯决策逻辑。
 *
 * 背景（真机日志 2026-12-01）：
 * - 原生回传的 trackSeq 是「累计换歌次数」，是**字符串**（ShellProtocol 用
 *   String.valueOf），但 MediaStatePayload.trackSeq 是 number；解析层若只认
 *   number 就会永远拿到 undefined，web 只能退而用 queueIndex 判断换歌。
 * - queueIndex 是「本次下发给原生那一段队列」里的段内下标，会被「补发歌词」
 *   下发的单曲队列重置为 0。某次自动切歌的真实序列：
 *     trackSeq 变化 + queueIndex 1 → 紧接着 queueIndex 0（歌词补发重建）
 *   若把 queueIndex 的 0 当成换歌，UI 会从正在播的第 21 首被拽回第 20 首，
 *   声音却在 21 —— 用户看到「歌是别的，显示的是切歌签那个」。
 *
 * 规则：
 * - **trackSeq 是换歌的唯一可信信号**：它只在原生真的换歌时 ++（noteAutoAdvance）；
 *   队列重建（setMediaItems/PLAYLIST_CHANGED）不会动它。
 * - queueIndex 仅在 trackSeq 完全不可用时作为后备，且只在「同段内向前变化」时认，
 *   回落/重置为 0 一律不认（那是队列重建，不是换歌）。
 */

export interface TrackSyncSample {
  /** 原生 JSON.put 的是字符串数字，也兼容 number */
  trackSeq?: number | string;
  queueIndex?: number;
  queueCount?: number;
}

export interface TrackSyncState {
  seq: number | null;
  index: number;
}

/** 原生 trackSeq 可能是字符串数字（JSON 里 put(String)），也可能是 number。 */
export function parseTrackSeq(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
    return Number(raw);
  }
  return undefined;
}

/**
 * 判断这次 media-state 是否代表「换到了另一首」，并给出新的同步状态。
 * 返回 null 表示没换歌（调用方不要动 UI 曲目、也不要动播放头）。
 */
export function resolveTrackChange(
  sample: TrackSyncSample,
  prev: TrackSyncState,
): { next: TrackSyncState; globalIndexHint?: number } | null {
  const seq = parseTrackSeq(sample.trackSeq);
  const idx = sample.queueIndex;

  if (seq !== undefined) {
    const seqChanged = prev.seq === null || seq !== prev.seq;
    if (!seqChanged) return null;
    return {
      next: { seq, index: typeof idx === 'number' && idx >= 0 ? idx : prev.index },
      // 段内下标，由调用方 + segBase 还原全局下标
      globalIndexHint: typeof idx === 'number' && idx >= 0 ? idx : undefined,
    };
  }

  // trackSeq 缺失：退化为 queueIndex，只认「同段内向前推进」，忽略重置/回落
  if (typeof idx !== 'number' || idx < 0) return null;
  if (idx <= prev.index) {
    // 队列重建把下标打回 0，不是换歌；但要更新基准以免下次再误判
    return { next: { seq: prev.seq, index: idx } };
  }
  return { next: { seq: prev.seq, index: idx }, globalIndexHint: idx };
}
