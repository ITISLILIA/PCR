import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getCache, setCache } from '@/lib/fetch-utils';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { fetchFlyDetail, type FlySource } from '@/lib/source/flymusics';
import { resolveOfficialPageToM3u8 } from '@/lib/source/jxvip6';
import type { VideoDetail } from '@/lib/types';

export const runtime = 'nodejs';

/** 详情结果短缓存：避免重复打加密上游 */
const DETAIL_CACHE_TTL = 60 * 1000;

/** 加密 MacCMS 上游固定地址（用户不可控，仍按 SSRF 流程过校验） */
const FLY_ENDPOINT = 'https://videoapi.flymusics.cn/encode';

function parseSource(raw: string | null): FlySource | null {
  if (raw === 'main' || raw === 'backup') return raw;
  return null;
}

/**
 * flymusics 加密 MacCMS 视频详情：GET ?source=backup&id=5353
 * - backup 源 episodes 是标准 m3u8 直链，可直接播；
 * - main 源 episodes 是官方平台播放页（v.qq.com 等 HTML 页），响应带 parseRequired:true 标注，
 *   需解析层转 m3u8 后才能播（本次不接）。
 * 搜索接口（search_batch_* + proof 协议）暂未实现，留 TODO。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const source = parseSource(url.searchParams.get('source'));

  if (!id || !/^[\w-]+$/.test(id)) {
    return NextResponse.json({ error: '无效的视频ID' }, { status: 400 });
  }
  if (!source) {
    return NextResponse.json({ error: '无效的源（可选 main / backup）' }, { status: 400 });
  }

  try {
    const cacheKey = `flymusics:${source}|${id}`;
    const cached = getCache<VideoDetail & { parseRequired?: boolean }>(cacheKey);
    if (cached) {
      return NextResponse.json(cached);
    }

    // 固定上游地址也走 SSRF 校验，保持与 detail 路由同一把尺子
    const verdict = await checkUpstreamAllowed(FLY_ENDPOINT);
    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.reason }, { status: 400 });
    }

    const detail = await fetchFlyDetail(source, id);
    if (!detail || detail.episodes.length === 0) {
      return NextResponse.json({ error: '未找到播放资源' }, { status: 404 });
    }

    // main 源播放地址是官方平台播放页（v.qq.com 等 HTML），逐条按其平台引擎（见 jxvip6）解析成可播 m3u8；
    // 解析不出的平台（引擎不可达/未覆盖）保留原地址并标注 parseRequired。
    const result: VideoDetail & { parseRequired?: boolean } = detail;
    if (source === 'main') {
      const resolved: string[] = [];
      let anyResolved = false;
      for (const ep of detail.episodePlatforms) {
        const r = await resolveOfficialPageToM3u8(ep.url, ep.platform);
        if (r) {
          resolved.push(r.m3u8Url);
          anyResolved = true;
        } else {
          resolved.push(ep.url);
        }
      }
      result.episodes = resolved;
      result.parseRequired = !anyResolved;
    }

    setCache(cacheKey, result, DETAIL_CACHE_TTL);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取详情失败' },
      { status: 502 }
    );
  }
}
