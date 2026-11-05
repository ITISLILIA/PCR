/**
 * 原生播放器回传的单位契约（music media-state）。
 *
 * 为什么单独抽成函数并配单测：
 *   Android 侧 ShellProtocol.emitMediaState 在回传前已经做过 /1000.0，
 *   所以 web 收到的 position / duration **就是秒**；seek 反方向
 *   shellMediaSeek(positionSeconds) 同样是秒。全链路统一按秒。
 *
 * 曾经 web 侧又除了一次 1000，把 320 秒压成 0.32、111.4 秒压成 0.11，
 * 用户侧表现是「进度条焊死、歌词不动、曲长显示 0.2」——真机 CDP 实测
 * store.currentTime=0.111379 与 diag pos=111.4 对得上，才定位到这一行。
 * 这种「单位被静默改错」的 bug 不会报错、只会让 UI 慢慢死去，
 * 所以把换算集中在这里，任何改动都必须过 media-units.test.ts。
 */

/** 原生回传的位置（秒）→ store 用的秒；无效值返回 undefined 表示「不更新」。 */
export function nativePositionSeconds(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

/** 原生回传的曲长（秒）→ store 用的秒；<=0 视为未知，不覆盖已有曲长。 */
export function nativeDurationSeconds(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}
