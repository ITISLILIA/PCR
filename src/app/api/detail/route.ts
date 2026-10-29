import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from '@/lib/cms-parser';
import { fetchUpstream, getCache, setCache } from '@/lib/fetch-utils';
import { fetchFlyDetail } from '@/lib/source/flymusics';
import { resolveOfficialPageToM3u8 } from '@/lib/source/jxvip6';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import type { SourceConfig, VideoDetail } from '@/lib/types';

export const runtime = 'nodejs';

/** 详情结果短缓存：换源测速/多人观看同一影片时避免重复打上游 */
const DETAIL_CACHE_TTL = 60 * 1000;

/** 小北加密源固定上游（同 /api/source/flymusics） */
const FLY_ENDPOINT = 'https://videoapi.flymusics.cn/encode';

function parseSource(raw: string | null): SourceConfig | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as SourceConfig;
    // flymusics:main / flymusics:backup 是内置小北源伪地址，合法
    if (!obj || !(obj.url === 'flymusics:main' || obj.url === 'flymusics:backup' || /^https?:\/\//.test(obj.url || ''))) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * 视频详情：优先走列表接口 ?ac=videolist&ids=，
 * 拿不到播放地址时（部分源需要爬详情页）降级到 detail 页 HTML 提取。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const source = parseSource(url.searchParams.get('source'));
  const baseUrl = (url.searchParams.get('baseUrl') || '').trim(); // 可选：详情页根地址

  if (!id || !/^[\w-]+$/.test(id)) {
    return NextResponse.json({ error: '无效的视频ID' }, { status: 400 });
  }
  if (!source) {
    return NextResponse.json({ error: '无效的点播源配置' }, { status: 400 });
  }

  try {
    // 详情页根地址：显式 detail 优先，其次 baseUrl 参数，最后用接口地址的 origin 推导
    // （Apple CMS 的详情页通常与接口同域）。脏 URL 会让 new URL 抛错，由外层 catch 兜底
    const detailRoot = (source.detail || baseUrl || new URL(source.url).origin).replace(/\/+$/, '');
    const cacheKey = `detail:${source.url}|${detailRoot}|${id}`;
    const cached = getCache<VideoDetail>(cacheKey);
    if (cached) {
      return NextResponse.json(cached);
    }

    // 小北源（flymusics 加密 MacCMS）：url 形如 flymusics:main / flymusics:backup，走专用解密通道
    const flyMatch = /^flymusics:(main|backup)$/.exec(source.url);
    if (flyMatch) {
      const flySource = flyMatch[1] as 'main' | 'backup';
      const flyVerdict = await checkUpstreamAllowed(FLY_ENDPOINT);
      if (!flyVerdict.ok) {
        return NextResponse.json({ error: flyVerdict.reason }, { status: 400 });
      }
      const flyCacheKey = `flymusics:${flySource}|${id}`;
      const flyCached = getCache<VideoDetail>(flyCacheKey);
      if (flyCached) return NextResponse.json(flyCached);
      const flyDetail = await fetchFlyDetail(flySource, id);
      if (!flyDetail || flyDetail.episodes.length === 0) {
        return NextResponse.json({ error: '未找到播放资源' }, { status: 404 });
      }
      if (flySource === 'main') {
        // 官方解析页（bilibili 等）→ m3u8：单次可达 5~15s，多集必须并行 + 总预算，
        // 否则 30 集番剧会串行卡满 60s 死线（实测）。超预算的集保留原始页面 url（前端可换源）。
        const RESOLVE_BUDGET_MS = 25_000;
        const deadline = Date.now() + RESOLVE_BUDGET_MS;
        const resolved = await Promise.all(
          flyDetail.episodePlatforms.map(async (ep) => {
            const remain = deadline - Date.now();
            if (remain <= 2_000) return ep.url; // 预算耗尽：保留原 url，不再发起新解析
            try {
              const r = await resolveOfficialPageToM3u8(ep.url, ep.platform);
              return r ? r.m3u8Url : ep.url;
            } catch {
              return ep.url;
            }
          })
        );
        const anyResolved = resolved.some((u, i) => u !== flyDetail.episodes[i]);
        flyDetail.episodes = resolved;
        (flyDetail as VideoDetail & { parseRequired?: boolean }).parseRequired = !anyResolved;
      }
      setCache(flyCacheKey, flyDetail, DETAIL_CACHE_TTL);
      return NextResponse.json(flyDetail);
    }

    // 用户可控地址发起服务端请求，先过 SSRF 校验（协议白名单 + 内网/保留地址）
    const listVerdict = await checkUpstreamAllowed(source.url);
    if (!listVerdict.ok) {
      return NextResponse.json({ error: listVerdict.reason }, { status: 400 });
    }

    let resolved: VideoDetail | null = null;

    // 1) 标准列表接口
    const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
    const res = await fetchUpstream(api, { timeoutMs: 10000, headers: cmsRequestHeaders() });
    if (res.ok) {
      const data = await res.json();
      try {
        const detail = parseDetail(data, source);
        if (detail.episodes.length > 0) {
          resolved = detail;
        }
        // 有详情但无播放地址 → 继续尝试详情页
      } catch {
        // 列表接口无内容 → 继续尝试详情页
      }
    }

    // 2) 详情页 HTML 提取
    if (!resolved && /^https?:\/\//.test(detailRoot)) {
      const detailVerdict = await checkUpstreamAllowed(detailRoot);
      if (!detailVerdict.ok) {
        return NextResponse.json({ error: detailVerdict.reason }, { status: 400 });
      }
      const detailUrl = `${detailRoot}/index.php/vod/detail/id/${id}.html`;
      const detailRes = await fetchUpstream(detailUrl, {
        timeoutMs: 10000,
        headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
      });
      if (detailRes.ok) {
        const html = await detailRes.text();
        resolved = parseDetailPageHtml(html, source);
      }
    }

    if (!resolved || resolved.episodes.length === 0) {
      return NextResponse.json({ error: '未找到播放资源' }, { status: 404 });
    }
    setCache(cacheKey, resolved, DETAIL_CACHE_TTL);
    return NextResponse.json(resolved);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取详情失败' },
      { status: 502 }
    );
  }
}
