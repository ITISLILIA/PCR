/**
 * 音乐音量偏好的解析与默认值。
 *
 * 背景（2026-11-16 真根因）：player-store 里原先是
 * `const raw = Number(window.localStorage.getItem(VOLUME_KEY))`。
 * 全新安装 / 从没拖过音量条时 getItem 返回 null，而 **Number(null) === 0**，
 * 于是默认音量被解析成 0：歌在播、进度条在走、封面在转，就是一点声音都没有。
 * 手机壳有原生 ExoPlayer 兜底（音量走系统），所以只有电视 / 网页版暴露——
 * 这正是用户反馈的「电视端点了歌但不播」。
 *
 * 因此这里把「读偏好」抽成纯函数：先判 null / 空串，再转数字，非法值回落默认。
 */

/** 没有任何偏好时的默认音量 */
export const DEFAULT_VOLUME = 0.8;

/**
 * 把 localStorage 里的原始字符串解析成 0..1 的音量。
 *
 * - null（键不存在）/ '' / 空白  → DEFAULT_VOLUME
 * - 非数字 / 越界（<0 或 >1）/ NaN / Infinity → DEFAULT_VOLUME
 * - '0'（用户确实拖到了静音）→ 0，必须尊重
 */
export function parseVolumePreference(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return DEFAULT_VOLUME;
  const text = String(raw).trim();
  if (text === '') return DEFAULT_VOLUME;
  const n = Number(text);
  if (!Number.isFinite(n)) return DEFAULT_VOLUME;
  if (n < 0 || n > 1) return DEFAULT_VOLUME;
  return n;
}

/** 把任意输入夹到 0..1（setVolume 用） */
export function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(1, v));
}
