/**
 * qhcys（www.qhcys.com → cj1nym.com）影视源适配器
 *
 * 该站不是标准苹果 CMS：302 跳到 Next.js 站，API 为私有 /api/mw-movie/*，
 * 字段是驼峰命名，且每个请求都要带 sign 头。
 *
 * 签名算法（2026-11-18 CDP 逆向，已用真实抓包 sign 逐字节验证）：
 *   h    = <params 按 key 字典序拼成 k=v&...> + '&key=' + KEY + '&t=' + <毫秒时间戳>
 *   sign = SHA1( MD5(h).hex ).hex
 * 参数值为原始字符串（签名时不 URL 编码，放 URL query 时才编码）。
 *
 * 链路：searchByWord → detail(episodeList) → v2/video/episode/url(m3u8)。
 * 取链返回的 m3u8 URL 内嵌 whip=<出口IP>，与发起请求的公网 IP 绑定，
 * 因此「取链」与「播放」必须由同一出口完成 —— PCR 后端与播放器在同机，天然满足。
 */
import { createHash } from 'node:crypto';
import { fetchUpstreamJson } from '@/lib/fetch-utils';
import type { SourceConfig, VideoDetail } from '@/lib/types';

/** 固定上游：www.qhcys.com 会 302 到这里，直接用最终域名省一跳 + 避开对裸域的误判 */
export const QHCYS_API = 'https://cj1nym.com/api/mw-movie';

/** 从站点 JS 模块 3516 提取的签名密钥 */
const SIGN_KEY = 'cb808529bae6b6be45ecfab29a4889bc';

function md5(s: string): string {
  return createHash('md5').update(s, 'utf8').digest('hex');
}
function sha1(s: string): string {
  return createHash('sha1').update(s, 'utf8').digest('hex');
}

/**
 * 生成 sign 头。params 的值必须是「原始字符串」（未 URL 编码）。
 * 空值（''/null/undefined）不参与排序拼接 —— 与站点 R(e) 实现一致。
 */
export function qhcysSign(params: Record<string, string | number | undefined | null>, t: number): string {
  const parts = Object.keys(params)
    .filter((k) => {
      const v = params[k];
      return v !== undefined && v !== null && String(v) !== '';
    })
    .sort()
    .map((k) => k + '=' + String(params[k]));
  let h = 'key=' + SIGN_KEY + '&t=' + t;
  if (parts.length) h = parts.join('&') + '&' + h;
  return sha1(md5(h));
}

/** qhcys 通用响应壳 */
interface QhcysEnvelope<T> {
  code: number;
  msg?: string;
  data?: T;
}

/** 统一请求封装：自动带 sign/t/deviceId/authorization，参数签名用原值、URL 用编码值 */
async function apiGet<T>(path: string, params: Record<string, string | number>): Promise<T> {
  const t = Date.now();
  const query = Object.keys(params)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
    .join('&');
  const url = QHCYS_API + path + (query ? '?' + query : '');
  const data = await fetchUpstreamJson<QhcysEnvelope<T>>(url, {
    timeoutMs: 12000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
      'Referer': 'https://cj1nym.com/',
      'Accept': 'application/json',
      sign: qhcysSign(params, t),
      t: String(t),
      deviceId: 'test-device',
      authorization: '',
    },
  });
  if (!data || data.code !== 200) {
    throw new Error(data?.msg ? 'qhcys: ' + data.msg : 'qhcys 请求失败');
  }
  return data.data as T;
}

// ————————————— 搜索 —————————————

export interface QhcysSearchItem {
  vodId: number;
  vodName: string;
  vodSub?: string;
  vodPic?: string;
  vodActor?: string;
  vodClass?: string;
  vodTotal?: number;
  vodPubdate?: string;
  vodRemarks?: string;
}

/** 搜索：返回 data.result.list（按关键词，最多 limit 条） */
export async function qhcysSearch(wd: string, page = 1, pageSize = 30): Promise<QhcysSearchItem[]> {
  // 只传这 3 个参数：实测多加 sourceCode:''/type:0 会让站点判「应用签名失败」
  // （站点对实际请求参数与签名参数的一致性有校验，空值/0 的处理与客户端不同）
  const data = await apiGet<{ result?: { list?: QhcysSearchItem[] }; list?: QhcysSearchItem[] }>(
    '/anonymous/video/searchByWord',
    { keyword: wd, pageNum: page, pageSize }
  );
  const list = data?.result?.list ?? data?.list ?? [];
  return Array.isArray(list) ? list : [];
}

// ————————————— 详情 / 取链 —————————————

interface QhcysEpisode {
  nid: number;
  name: string;
  playUrl: string | null;
  sort: number;
}

interface QhcysDetailData {
  vodId: number;
  vodName: string;
  vodPic?: string;
  vodContent?: string;
  vodActor?: string;
  vodDirector?: string;
  vodClass?: string;
  vodArea?: string;
  vodLang?: string;
  vodYear?: string;
  vodPubdate?: string;
  vodRemarks?: string;
  episodeList?: QhcysEpisode[];
}

interface QhcysPlayItem {
  flag: boolean;
  needLogin: boolean;
  resolution?: number;
  resolutionName?: string;
  url: string;
}

/** 去掉 HTML 标签（简介） */
function stripHtml(s?: string): string {
  if (!s) return '';
  return s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 详情：把 episodeList 的每一集解析成 m3u8 直链。
 * 集数可能很多，取链并发 + 单集失败保留空串（前端能区分），整源有 25s 预算。
 */
export async function qhcysDetail(id: string, source: SourceConfig): Promise<VideoDetail | null> {
  const d = await apiGet<QhcysDetailData>('/anonymous/video/detail', { id });
  if (!d || !d.vodId) return null;
  const episodes = d.episodeList ?? [];

  const budgetMs = 25_000;
  const deadline = Date.now() + budgetMs;
  const states = await Promise.all(
    episodes.map(async (ep) => {
      if (Date.now() + 2_000 > deadline) return '';
      try {
        const r = await apiGet<{ list?: QhcysPlayItem[] }>('/anonymous/v2/video/episode/url', {
          clientType: 1,
          id: String(d.vodId),
          nid: String(ep.nid),
        });
        const candidates = (r?.list ?? []).filter((it) => it.flag && it.url);
        if (!candidates.length) return '';
        // 优先高分辨率
        candidates.sort((a, b) => (b.resolution ?? 0) - (a.resolution ?? 0));
        return candidates[0].url;
      } catch {
        return '';
      }
    })
  );

  const videoInfo = {
    title: d.vodName || '',
    cover: typeof d.vodPic === 'string' ? d.vodPic : '',
    desc: stripHtml(d.vodContent),
    typeName: d.vodClass || '',
    year: d.vodYear || d.vodPubdate || '',
    area: d.vodArea || '',
    director: d.vodDirector || '',
    actor: d.vodActor || '',
    remarks: d.vodRemarks || '',
    sourceKey: source.key,
    sourceName: source.name,
    sourceUrl: source.url,
  };
  return { episodes: states, videoInfo };
}

/** 单集取链（播放页换源/重试时可能用到） */
export async function qhcysPlayUrl(id: string, nid: string): Promise<string> {
  const r = await apiGet<{ list?: QhcysPlayItem[] }>('/anonymous/v2/video/episode/url', {
    clientType: 1,
    id,
    nid,
  });
  const candidates = (r?.list ?? []).filter((it) => it.flag && it.url);
  if (!candidates.length) return '';
  candidates.sort((a, b) => (b.resolution ?? 0) - (a.resolution ?? 0));
  return candidates[0].url;
}
