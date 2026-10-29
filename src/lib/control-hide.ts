/**
 * 控制栏自动隐藏策略（ArtPlayer.CONTROL_HIDE_TIME，全局 static）。
 *
 * 该值是共享状态：恢复时一律回到**库默认值**而不是「进入时的快照」——
 * 点播 / 直播两个播放器先后挂载时，快照可能已经是被上一个组件改过的值
 * （如触屏设为 MAX_SAFE_INTEGER），互相污染会把「触屏常驻」泄漏到桌面。
 * 本应用是唯一写入方，库默认值即安全基准。
 */
export const ART_DEFAULT_CONTROL_HIDE_MS = 3000;
/** 桌面：鼠标停止移动 / 离开播放器后快速收起 */
export const DESKTOP_CONTROL_HIDE_MS = 800;
/**
 * 触屏：与桌面同为定时隐藏，但给更长的 3.5s（真机反馈常驻控制栏遮画面下半部，
 * 且 WebView 里点按 toggle 常被自绘层吞掉导致永不收起）。
 * 3.5s 内完成点按足够；ArtPlayer 按 CONTROL_HIDE_TIME 自动收起。
 * 点播 / 直播两个播放器先后挂载时以 ART_DEFAULT_CONTROL_HIDE_MS 为恢复基准。
 */
export const TOUCH_CONTROL_HIDE_MS = 3500;
