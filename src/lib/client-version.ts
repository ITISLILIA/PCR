/** 客户端发布版本与下载站地址：版本检测、版本详情页、全站更新提示共用这一份 */

export const GITHUB_URL = 'https://github.com/ITISLILIA/PCR';

/** 下载站根地址。注意必须带 www：裸域 lili123.eu.org 会 404（haproxy 按 SNI 分流的老配置） */
export const DOWNLOAD_SITE = 'https://www.lili123.eu.org/download/libretv/';

/** 与站点 /api/status 的 version（2.21.x 系）不同，这是**客户端发布版本**（2.0.x 系）。
 *  发版时必须同步改这里：Android/TV/Windows/macOS 四个包都读这个常量。
 *  版本规则：功能更新 +0.1，修 bug +0.01。 */
export const CLIENT_VERSION = '2.0.75-sp10';

/**
 * 版本号规则：
 *   x.y.z        —— 跨平台正式/预览发版
 *   x.y.z-spN    —— 单平台小补丁（例如只修安卓壳的 sp1、sp2…），主版本号不动
 * 解析失败一律当 0，保持旧行为（不抛错）。
 */
function parseVersion(v: string): { nums: number[]; sp: number } {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-sp(\d+))?$/i.exec((v || '').trim());
  if (!m) return { nums: [0, 0, 0], sp: 0 };
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], sp: m[4] ? Number(m[4]) : 0 };
}

export function compareVersion(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] > pb.nums[i]) return 1;
    if (pa.nums[i] < pb.nums[i]) return -1;
  }
  // 主版本相同：带 sp 的更新，sp 数字大的更新（不带 sp 视为 0）
  if (pa.sp > pb.sp) return 1;
  if (pa.sp < pb.sp) return -1;
  return 0;
}
