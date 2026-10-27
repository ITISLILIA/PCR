/**
 * jxvip6 播放地址解析器（jxvip6.bfmzdx.cn/api.php）
 *
 * 把 main 源返回的「官方平台播放页」（v.qq.com 等 HTML 页）解析成可播的媒体 CDN 直链。
 * 实测：GET/POST https://jxvip6.bfmzdx.cn/api.php?url=<官方页> ；
 *   响应 {code,msg,title,type:'m3u8',url,from,time}，code=200 时 url 即 omts.tc.qq.com 签名 m3u8。
 *   平台选择性：当前仅腾讯(v.qq.com)页 code=200，优酷/芒果/B站/爱奇艺 code=404（降级返回 null）。
 * 从任意 IP 直连可达、无 WAF。请求需带前端站 Origin/Referer。
 */
import { fetchUpstream } from '@/lib/fetch-utils';

const JX_ENDPOINT = 'https://jxvip6.bfmzdx.cn/api.php';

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
 * 解析官方播放页为可播直链。失败（非 200 / 无 url）返回 null，由调用方降级。
 */
export async function resolveOfficialPageToM3u8(
  officialPageUrl: string
): Promise<JxResolved | null> {
  if (!/^https?:\/\//.test(officialPageUrl)) return null;
  const target = `${JX_ENDPOINT}?url=${encodeURIComponent(officialPageUrl)}`;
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
