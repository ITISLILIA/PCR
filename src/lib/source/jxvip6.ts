/**
 * jxvip6 播放地址解析器（jxvip6.bfmzdx.cn 平台解析引擎）
 *
 * 把 main 源返回的「官方平台播放页」（v.qq.com 等 HTML 页）解析成可播的媒体 CDN 直链。
 * 每个官方平台有独立解析引擎端点（实测映射）：
 *   qq(腾讯)   -> /api.php          （默认引擎）
 *   qiyi(爱奇艺) -> /qiyi/api.php
 *   youku(优酷)  -> /huohua/api.php
 *   bilibili(B站)-> /huohua/api.php （与优酷同引擎）
 *   mgtv(芒果)   -> /kedou/api.php
 * 响应 {code,msg,title,type:'m3u8',url,from,time}，code=200 时 url 即 omts.tc.qq.com 等签名 m3u8。
 * 平台引擎可达性随上游波动：任一引擎解析失败一律降级返回 null，由调用方保留原地址。
 * 请求需带前端站 Origin/Referer。
 */
import { fetchUpstream } from '@/lib/fetch-utils';

const JX_BASE = 'https://jxvip6.bfmzdx.cn';

/** 官方平台 -> jxvip6 解析引擎路径 */
export const JX_ENGINE_BY_PLATFORM: Record<string, string> = {
  qq: '/api.php',
  qiyi: '/qiyi/api.php',
  youku: '/huohua/api.php',
  bilibili: '/huohua/api.php',
  mgtv: '/kedou/api.php',
};

/** 默认引擎（无平台标签或未知平台时用腾讯默认） */
const DEFAULT_ENGINE = '/api.php';

function jxRequestHeaders(): Record<string, string> {
  return {
    Origin: 'https://videox.bfmzdx.cn',
    Referer: 'https://videox.bfmzdx.cn/',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
    Accept: '*/*',
  };
}

export interface JxResolved {
  title?: string;
  /** 可播媒体直链（omts.tc.qq.com 签名 m3u8/TS） */
  m3u8Url: string;
  type?: string;
}

/**
 * 从官方播放页 URL 猜测平台键（qq/qiyi/youku/bilibili/mgtv）。
 * 用于没有 vod_play_from 标签、只有裸地址时选引擎。
 */
export function detectPlatformFromUrl(officialPageUrl: string): string | undefined {
  const u = officialPageUrl.toLowerCase();
  if (u.includes('v.qq.com') || u.includes('.qq.com')) return 'qq';
  if (u.includes('iqiyi.com') || u.includes('qiyi.com')) return 'qiyi';
  if (u.includes('youku.com')) return 'youku';
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili';
  if (u.includes('mgtv.com')) return 'mgtv';
  return undefined;
}

/**
 * 解析官方播放页为可播直链。
 * platform：可选平台键（来自 vod_play_from）；缺省时从 URL 猜测；再缺省用默认引擎。
 * 失败（非 200 / 无 url）返回 null，由调用方降级。
 */
export async function resolveOfficialPageToM3u8(
  officialPageUrl: string,
  platform?: string
): Promise<JxResolved | null> {
  if (!/^https?:\/\//.test(officialPageUrl)) return null;
  const key = (platform || detectPlatformFromUrl(officialPageUrl) || '').toLowerCase();
  const engine = JX_ENGINE_BY_PLATFORM[key] || DEFAULT_ENGINE;
  const target = `${JX_BASE}${engine}?url=${encodeURIComponent(officialPageUrl)}`;
  let res: Response;
  try {
    res = await fetchUpstream(target, {
      method: 'GET',
      headers: jxRequestHeaders(),
      timeoutMs: 15000,
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  const d = data as { code?: unknown; title?: unknown; type?: unknown; url?: unknown };
  if (d?.code !== 200) return null;
  const url = typeof d.url === 'string' ? d.url.trim() : '';
  if (!/^https?:\/\//.test(url)) return null;
  return {
    title: typeof d.title === 'string' ? d.title : undefined,
    type: typeof d.type === 'string' ? d.type : undefined,
    m3u8Url: url,
  };
}
