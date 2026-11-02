/**
 * flymusics 加密 MacCMS 客户端（videoapi.flymusics.cn/encode）
 *
 * - 加解密见 ./flymusics-crypto（自定义 Base32 + AES-256-CBC + HMAC-SHA256 私有协议）。
 * - 上游请求走 src/lib/fetch-utils 的 fetchUpstream：带 SSRF 校验 + 安全跳转 + 超时，
 *   请求头按 tools/fly.js 的 postFly（Origin/Referer 指向 videox.bfmzdx.cn 前端站）。
 * - detail 走本文件；搜索走 ./flymusics-search 的 search_batch_* + proof 协议（已实现）。
 * - main 源 vod_play_url 是官方平台播放页（非 m3u8），需要解析层才能播（本次不接，只标注）；
 *   backup 源是标准 m3u8 直链，可直接播。
 */
import { fetchUpstream } from '@/lib/fetch-utils';
import type { VideoDetail } from '@/lib/types';
import { decryptApiPayload, encryptApiPayload } from './flymusics-crypto';
import { isFlyRetryable } from './flymusics-search';
import { extractEpisodesWithPlatform, extractAlignedEpisodesWithSources, type EpisodeWithPlatform } from './flymusics-episodes';

export type FlySource = 'main' | 'backup' | 'qq' | 'youku' | 'mgtv' | 'bilibili' | 'qiyi';

/** 具体视频平台（main 源可再细分为各平台独立源） */
export const FLY_PLATFORMS = ['qq', 'youku', 'mgtv', 'bilibili', 'qiyi'] as const;
export type FlyPlatform = (typeof FLY_PLATFORMS)[number];

export function isFlyPlatform(v: string): v is FlyPlatform {
  return (FLY_PLATFORMS as readonly string[]).includes(v);
}

export interface FlyDetailResult extends VideoDetail {
  /** 每集带平台标签（main 源用于选 jxvip6 解析引擎） */
  episodePlatforms: EpisodeWithPlatform[];
  /** 每集的多平台备选（按稳定序 qq>qiyi>youku>bilibili>mgtv）；具体平台源只含该平台 */
  alignedSources: { sources: { platform: string; url: string }[] }[];
  /** 请求的平台在本片没有资源，已回退到其它平台（前端可据此提示一次） */
  requestedPlatformMiss?: boolean;
}

/** 加密 MacCMS 上游端点（固定地址，非用户可控，服务端仍按 SSRF 流程过校验） */
const FLY_ENDPOINT = 'https://videoapi.flymusics.cn/encode';

/** 与 fly.js postFly 一致的请求头（Origin/Referer 为前端站，后端校验来源） */
function flyRequestHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/plain;charset=UTF-8',
    Origin: 'https://videox.bfmzdx.cn',
    Referer: 'https://videox.bfmzdx.cn/',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
    Accept: '*/*',
  };
}

interface MacCmsVod {
  vod_id?: unknown;
  vod_name?: unknown;
  vod_pic?: unknown;
  vod_content?: unknown;
  vod_play_from?: unknown;
  vod_play_url?: unknown;
  type_name?: unknown;
  vod_year?: unknown;
  vod_area?: unknown;
  vod_director?: unknown;
  vod_actor?: unknown;
  vod_remarks?: unknown;
}

function str(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

/**
 * 按 id 取片详情。
 * 返回 PCR VideoDetail（episodes 为分集直链）；失败时返回 null 并由调用方给中文错误。
 * 搜索（search_batch_* + proof）见 ./flymusics-search。
 */
/**
 * 上游 detail 结果缓存（按 ids，60s）。
 *
 * 5 个平台拆分源（qq/youku/mgtv/bilibili/qiyi）过滤的是**同一份**上游数据，
 * 此前每个源都独立打一次上游：一次换源面板展开就会并发 5 个请求，
 * 小北上游对短时重复请求软限流（522），于是「未测到 / 看不了」。
 * 这里缓存原始 vod 数据，平台过滤只做本地筛选。
 */
const UPSTREAM_TTL_MS = 60 * 1000;
const upstreamCache = new Map<string, { at: number; vod: MacCmsVod }>();

async function fetchUpstreamVod(ids: string): Promise<MacCmsVod | null> {
  const cached = upstreamCache.get(ids);
  if (cached && Date.now() - cached.at < UPSTREAM_TTL_MS) return cached.vod;

  const delays = [600, 1800];
  let payload: unknown;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      // 上游只认 main/backup：平台拆分是本地过滤，绝不能把平台名当 source 发上游（会 400）
      const body = encryptApiPayload({ action: 'detail', source: 'main', ids });
      const res = await fetchUpstream(FLY_ENDPOINT, {
        method: 'POST',
        headers: flyRequestHeaders(),
        body,
        timeoutMs: 15000,
      });
      if (!res.ok) {
        const err = new Error(`上游请求失败: HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const raw = await res.text();
      try {
        payload = decryptApiPayload(raw);
      } catch {
        throw new Error('响应解密失败（协议版本或 MAC 校验不通过）');
      }
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < delays.length && isFlyRetryable(e)) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      throw lastErr;
    }
  }
  const list = (payload as { list?: unknown })?.list;
  if (!Array.isArray(list) || list.length === 0) return null;
  const vod = list[0] as MacCmsVod;
  upstreamCache.set(ids, { at: Date.now(), vod });
  if (upstreamCache.size > 200) upstreamCache.clear();
  return vod;
}

export async function fetchFlyDetail(
  source: FlySource,
  ids: string
): Promise<FlyDetailResult | null> {
  // 5 个平台拆分源过滤的是同一份上游数据，统一走 fetchUpstreamVod 的 60s 缓存，
  // 避免一次换源面板展开就并发 5 个上游请求（会触发软限流 522）。
  const vod = await fetchUpstreamVod(ids);
  if (!vod) return null;
  const allPlatforms = extractEpisodesWithPlatform(
    str(vod.vod_play_from),
    str(vod.vod_play_url) ?? ''
  );
  // source 为具体平台时只保留该平台的分集（拆分为独立源：腾讯/优酷/芒果/B站/爱奇艺）
  const episodePlatforms = isFlyPlatform(source)
    ? allPlatforms.filter((e) => (e.platform || '').toLowerCase() === source)
    : allPlatforms;
  /**
   * 该平台在这部片里没有分集时的处理。
   *
   * 背景：上游 search_batch 的结果里不含 vod_play_from，所以搜索阶段无法知道
   * 「这部片在哪个平台有资源」——5 个平台源的搜索结果必然是同一批片子。
   * 用户于是会遇到「列表显示已完结，点进去却是未找到播放资源」。
   *
   * 直接返回 null 会把这个矛盾原样丢给用户。更好的做法是**回退到聚合视图**：
   * 用其它平台的分集顶上先把片子放出来（播放页本来就有平台切换条），
   * 同时在结果里标记 requestedPlatformMiss，前端可据此提示「该平台暂无此片」。
   */
  const requestedPlatformMiss = isFlyPlatform(source) && episodePlatforms.length === 0;
  const effectivePlatforms = requestedPlatformMiss ? allPlatforms : episodePlatforms;
  if (effectivePlatforms.length === 0) return null;
  const episodes = effectivePlatforms.map((e) => e.url);
  // 每集多平台备选（切平台 UI 用）；source 为具体平台时只保留该平台
  const allAligned = extractAlignedEpisodesWithSources(
    str(vod.vod_play_from),
    str(vod.vod_play_url) ?? ''
  );
  const alignedSources = isFlyPlatform(source)
    ? allAligned.map((item) => ({
        sources: item.sources.filter((sc) => (sc.platform || '').toLowerCase() === source),
      }))
    : allAligned;
  return {
    episodes,
    episodePlatforms: effectivePlatforms,
    alignedSources,
    requestedPlatformMiss,
    videoInfo: {
      title: str(vod.vod_name),
      cover: str(vod.vod_pic),
      desc: str(vod.vod_content),
      typeName: str(vod.type_name),
      year: str(vod.vod_year),
      area: str(vod.vod_area),
      director: str(vod.vod_director),
      actor: str(vod.vod_actor),
      remarks: str(vod.vod_remarks),
      sourceKey: `flymusics-${source}`,
      sourceName: source === 'main' ? 'flymusics主源' : 'flymusics备用源',
      sourceUrl: FLY_ENDPOINT,
    },
  };
}
