/**
 * flymusics vod_play_from / vod_play_url -> 带平台标签的分集地址。
 *
 * MacCMS 格式：
 *   vod_play_from = qq$$$youku$$$mgtv$$$bilibili$$$qiyi   （平台键，$$$ 分隔）
 *   vod_play_url  = 集名$URL#集名$URL$$$集名$URL...        （每组对应一个平台）
 * 两者的 $$$ 分组是位置一一对应的：第 i 组播放地址属于第 i 个平台。
 */

export interface EpisodeWithPlatform {
  /** 播放地址（main 源是官方平台页，backup 源是 m3u8 直链） */
  url: string;
  /** 平台键（qq/qiyi/youku/bilibili/mgtv…），用于选 jxvip6 解析引擎；backup 源无 */
  platform?: string;
}

/**
 * 提取带平台标签的分集地址。
 * 保持与 extractEpisodesFromPlayUrl 一致的「优先取含 m3u8 的线路」策略（对 backup 有意义）；
 * 对 main 源（全官方页、无 m3u8）回退第一条线路，但每条都带上对应平台标签。
 */
export function extractEpisodesWithPlatform(
  playFrom: string | undefined,
  playUrl: string
): EpisodeWithPlatform[] {
  if (!playUrl) return [];
  const fromKeys = (playFrom || '')
    .split('$$$')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  // 按平台分组，保留平台键
  const groups: { platform?: string; eps: EpisodeWithPlatform[] }[] = playUrl.split('$$$').map((group, i) => {
    const platform = fromKeys[i];
    const eps: EpisodeWithPlatform[] = group
      .split('#')
      .map((ep): EpisodeWithPlatform | undefined => {
        const parts = ep.split('$');
        const url = parts.length > 1 ? parts.slice(1).join('$') : '';
        return url.startsWith('http://') || url.startsWith('https://') ? { url, platform } : undefined;
      })
      .filter((e): e is EpisodeWithPlatform => e !== undefined);
    return { platform, eps };
  });

  const filled = groups.filter((g) => g.eps.length > 0);
  if (filled.length === 0) return [];
  // 若存在含 m3u8 直链的线路（backup 源）：优先取该线路，避免网页中转页。
  // 否则（main 源全部是官方平台页，每个平台一组）：返回所有平台的分集。
  const withM3u8 = filled.find((g) => g.eps.some((e) => e.url.includes('.m3u8')));
  if (withM3u8) return withM3u8.eps;
  return filled.flatMap((g) => g.eps);
}
