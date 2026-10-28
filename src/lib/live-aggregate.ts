import type { LiveChannel } from './types';

/**
 * 直播频道聚合：把多个 M3U 源里的同名频道合并为一条，多线路候选按源顺序排列。
 * 同名判定用规范化台名（去分辨率/清晰度后缀、CCTV/央视别名归一）。
 */

/** 提取 CCTV 规范键（cctv1 / cctv5+ 等；+ 用 100+号 表示），非 CCTV 返回 null */
function cctvKey(s: string): string | null {
  const cnMap: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  let m = s.toUpperCase().match(/CCTV[-–— ]?(\d{1,2})(\+)?/);
  if (m) return 'cctv' + m[1] + (m[2] ? '+' : '');
  m = s.match(/央视(\d{1,2})套/);
  if (m) return 'cctv' + m[1];
  m = s.match(/央视(.)套/);
  if (m && cnMap[m[1]] !== undefined) return 'cctv' + cnMap[m[1]];
  return null;
}

/** 规范化台名：小写、去空白分隔、去清晰度/线路后缀、CCTV 别名归一 */
export function normalizeChannelName(name: string): string {
  let s = name.trim();
  const cctv = cctvKey(s);
  // 去掉括号备注与常见后缀
  s = s.replace(/[（(][^（）()]*[)）]/g, '');
  s = s.replace(/[\s_\-·・]+/g, '');
  s = s.replace(/(超清|高清|蓝光|标清|极清|FHD|HD|SD|50FPS)$/i, '');
  s = s.replace(/(电信|联通|移动|移动千兆|电信千兆|联通千兆|IPV6|IPV4|IPtv|IPTV)$/i, '');
  s = s.replace(/(超清|高清|蓝光|标清|FHD|HD|SD)$/i, '');
  if (cctv !== null) return cctv;
  return s.toLowerCase();
}

export interface AggregatedSourceRef {
  /** 来源订阅 url（liveSelectedUrls 意义上的 sourceUrl） */
  sourceUrl: string;
  /** 该线路的播放地址 */
  url: string;
}

export interface AggregatedChannel {
  id: string;
  name: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  epg?: string;
  /** 首选线路（当前生效） */
  url: string;
  /** 全部候选线路（含首选），按源顺序去重 */
  candidates: AggregatedSourceRef[];
}

/**
 * 合并多个源的频道列表：同名归一后合并，candidates 保留源顺序与出现顺序。
 * 单源场景等价于原样透传（每频道 candidates 只有 1 条）。
 */
export function aggregateLiveChannels(
  sources: { url: string; epg?: string; channels: LiveChannel[] }[]
): AggregatedChannel[] {
  const map = new Map<string, AggregatedChannel>();
  for (const src of sources) {
    for (const c of src.channels) {
      const key = normalizeChannelName(c.name) || c.name.toLowerCase();
      const ref: AggregatedSourceRef = { sourceUrl: src.url, url: c.url };
      const existing = map.get(key);
      if (existing) {
        if (!existing.candidates.some((x) => x.url === c.url)) existing.candidates.push(ref);
        // 补充台标/tvgId（首个非空胜出）
        if (!existing.logo && c.logo) existing.logo = c.logo;
        if (!existing.tvgId && c.tvgId) existing.tvgId = c.tvgId;
        if (existing.group === undefined && c.group) existing.group = c.group;
      } else {
        map.set(key, {
          id: c.id || key,
          name: c.name.trim(),
          logo: c.logo || undefined,
          group: c.group || undefined,
          tvgId: c.tvgId || undefined,
          epg: src.epg,
          url: c.url,
          candidates: [ref],
        });
      }
    }
  }
  return [...map.values()];
}
