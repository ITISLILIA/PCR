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
/**
 * 上游 vod_play_from 的平台键归一化。
 *
 * 实测该字段的取值并不总是干净的 'qq'/'youku'：可能是 'qq_4k'、'youkuHD'、
 * 'qq2'、'bilibili4K' 这类带后缀的写法，也可能大小写混杂。此前用 === 精确比较，
 * 带后缀时全部匹配不上 → 每个平台源过滤后都是空 → 用户看到「未探测到，看不了」，
 * 而同一部片在小北官网上却能正常播放。
 *
 * 规则：取键的首段（按 _ - . 空格 切分），再按前缀归一到五个平台。
 */
export type FlyPlatformKey = 'qq' | 'youku' | 'mgtv' | 'bilibili' | 'qiyi';

const PLATFORM_PREFIXES: { key: FlyPlatformKey; aliases: string[] }[] = [
  { key: 'qq', aliases: ['qq', 'tencent', 'tx'] },
  { key: 'youku', aliases: ['youku', 'yk'] },
  { key: 'mgtv', aliases: ['mgtv', 'mango', 'mg'] },
  { key: 'bilibili', aliases: ['bilibili', 'bili', 'b站'] },
  { key: 'qiyi', aliases: ['qiyi', 'iqiyi', 'aiqiyi'] },
];

export function normalizePlatformKey(raw: string | undefined): FlyPlatformKey | undefined {
  if (!raw) return undefined;
  const head = raw.toLowerCase().trim().split(/[\s_.\-|]+/)[0];
  if (!head) return undefined;
  for (const p of PLATFORM_PREFIXES) {
    if (p.aliases.includes(head)) return p.key;
  }
  // 前缀兜底：'qq2' / 'youkuhd' / 'bilibili4k'
  for (const p of PLATFORM_PREFIXES) {
    if (p.aliases.some((a) => head.startsWith(a))) return p.key;
  }
  return undefined;
}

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
    // 归一化平台键：容忍 qq_4k / youkuHD 等带后缀写法（精确比较会全部漏掉）
    const platform = normalizePlatformKey(fromKeys[i]);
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
  const withM3u8 = filled.find((g) => g.eps.some((e) => e.url.includes('.m3u8')));
  if (withM3u8) return withM3u8.eps;

  // main 源：每个平台一组官方页。多平台是「同一批集数的不同来源」，不是更多集！
  // 此前 flatMap 把 5 个平台的电影条目摊成 5 集（用户实测：一部电影显示成 5 集，
  // 每集还是不同平台，点进去像"其他集"）。正确做法：
  //   1) 各平台集数一致 -> 按位置对齐，每集取一个主平台（qq 优先），其余记为备选
  //   2) 集数不一致    -> 取集数最多的平台的分集列表（防止错位）
  if (filled.length === 1) return filled[0].eps;

  const counts = new Set(filled.map((g) => g.eps.length));
  if (counts.size === 1) {
    // 按位置对齐：每集优先用 qq（腾讯解析链最稳），其余平台记录到 url 备选（暂只用主源）
    const order = ['qq', 'qiyi', 'youku', 'bilibili', 'mgtv'];
    const byPlatform = new Map(filled.map((g) => [g.platform, g.eps]));
    const primary =
      order.find((p) => byPlatform.has(p)) ?? filled[0].platform ?? '';
    return byPlatform.get(primary) ?? filled[0].eps;
  }
  // 集数不一致：以集数最多的平台为准
  const richest = filled.reduce((a, b) => (b.eps.length > a.eps.length ? b : a));
  return richest.eps;
}


/** 一集的多平台来源（按解析稳定性排序，主来源在最前） */
export interface EpisodeSourceCandidate {
  platform: string;
  /** 官方平台播放页 URL（main 源） */
  url: string;
}

/**
 * 多平台对齐 + 每集保留全部平台备选。
 * 返回值：
 *   episodes[i].sources = 该集所有平台的官方页地址（按 qq>qiyi>youku>bilibili>mgtv 稳定序）
 * 用于 /api/detail 生成「同集多平台切换」候选。
 */
export function extractAlignedEpisodesWithSources(
  playFrom: string | undefined,
  playUrl: string
): { sources: EpisodeSourceCandidate[] }[] {
  if (!playUrl) return [];
  const fromKeys = (playFrom || '')
    .split('$$$')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

  const groups = playUrl.split('$$$').map((group, i) => ({
    // 与 extractEpisodesWithPlatform 一致：归一化平台键
    platform: normalizePlatformKey(fromKeys[i]),
    urls: group
      .split('#')
      .map((ep) => {
        const parts = ep.split('$');
        const url = parts.length > 1 ? parts.slice(1).join('$') : '';
        return url.startsWith('http://') || url.startsWith('https://') ? url : undefined;
      })
      .filter((u): u is string => !!u),
  }));

  const filled = groups.filter((g) => g.urls.length > 0);
  if (filled.length === 0) return [];

  // 各平台集数一致才能对齐；否则取最多的平台单独成集（无备选）
  const counts = new Set(filled.map((g) => g.urls.length));
  if (counts.size !== 1) {
    const richest = filled.reduce((a, b) => (b.urls.length > a.urls.length ? b : a));
    return richest.urls.map((u) => ({ sources: [{ platform: richest.platform || 'unknown', url: u }] }));
  }

  // 稳定排序：qq 最优先（解析链最稳 + 免登录）
  const order = ['qq', 'qiyi', 'youku', 'bilibili', 'mgtv'];
  const sorted = [...filled].sort(
    (a, b) => (order.indexOf(a.platform || '') + 99) - (order.indexOf(b.platform || '') + 99)
  );

  const episodeCount = sorted[0].urls.length;
  const out: { sources: EpisodeSourceCandidate[] }[] = [];
  for (let i = 0; i < episodeCount; i++) {
    out.push({
      sources: sorted
        .filter((g) => g.urls[i])
        .map((g) => ({ platform: g.platform || 'unknown', url: g.urls[i] })),
    });
  }
  return out;
}
