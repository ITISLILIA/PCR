/** 客户端发布版本与下载站地址：版本检测、版本详情页、全站更新提示共用这一份 */

export const GITHUB_URL = 'https://github.com/ITISLILIA/PCR';

/** 下载站根地址。注意必须带 www：裸域 lili123.eu.org 会 404（haproxy 按 SNI 分流的老配置） */
export const DOWNLOAD_SITE = 'https://www.lili123.eu.org/download/libretv/';

/** 与站点 /api/status 的 version（2.21.x 系）不同，这是**客户端发布版本**（2.0.x 系）。
 *  发版时必须同步改这里：Android/TV/Windows/macOS 四个包都读这个常量。
 *  版本规则：功能更新 +0.1，修 bug +0.01。 */
export const CLIENT_VERSION = '2.0.39';

export function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}
