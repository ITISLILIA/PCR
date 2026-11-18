import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from '@/lib/cms-parser';
import { fetchUpstream, getCache, setCache } from '@/lib/fetch-utils';
import { fetchFlyDetail } from '@/lib/source/flymusics';
import { resolveOfficialPageToM3u8 } from '@/lib/source/jxvip6';
import { encryptPlayPayload } from '@/lib/source/flymusics-playload';
import { isFlyPlatform } from '@/lib/source/flymusics';
import { qhcysDetail } from '@/lib/source/qhcys';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import type { SourceConfig, VideoDetail } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * 构造小北播放地址：**单层** tyjxbox 播放器页。
 *
 *   https://tyjxbox.bfmzdx.cn/?url=v2.<加密载荷>&v=<时间戳>
 *
 * 载荷由 encryptPlayPayload 生成（965d 模块算法，与 /encode 的 cd0e 完全不同，
 * 用错模块会直接「播放失败」且零解析请求）。
 *
 * 曾经错误地包了一层 videojx，但前端 iframe 识别只认 tyjxbox 开头的地址，
 * 包了 videojx 后识别失败，播放器把 HTML 页面当 m3u8 喂给 hls.js，
 * 于是报「播放列表格式无法解析」。detail 的 iframe 用 tyjxbox 单层即可。
 */
function buildTyjxboxPlayerUrl(officialPageUrl: string): string {
  const payload = encryptPlayPayload({ url: officialPageUrl });
  return 'https://tyjxbox.bfmzdx.cn/?url=v2.' + payload + '&v=' + Date.now();
}

/** 详情结果短缓存：换源测速/多人观看同一影片时避免重复打上游 */
const DETAIL_CACHE_TTL = 60 * 1000;

/** 小北加密源固定上游（同 /api/source/flymusics） */
const FLY_ENDPOINT = 'https://videoapi.flymusics.cn/encode';

function parseSource(raw: string | null): SourceConfig | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as SourceConfig;
    // flymusics:* 是内置小北源伪地址，合法（main/backup 聚合源 + 五个平台拆分源）
    if (
      !obj ||
      !(
        /^flymusics:(main|backup|qq|youku|mgtv|bilibili|qiyi)$/.test(obj.url || '') ||
        /^qhcys:default$/.test(obj.url || '') ||
        /^https?:\/\//.test(obj.url || '')
      )
    )
      return null;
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

    // qhcys（www.qhcys.com）：私有签名 API + 驼峰字段，产出 m3u8 直链
    if (source.url === 'qhcys:default') {
      const qhCached = getCache<VideoDetail>(`qhcys:${id}`);
      if (qhCached) return NextResponse.json(qhCached);
      try {
        const detail = await qhcysDetail(id, source);
        if (!detail || detail.episodes.length === 0) {
          return NextResponse.json({ error: '未找到播放资源（qhcys）' }, { status: 404 });
        }
        setCache(`qhcys:${id}`, detail, DETAIL_CACHE_TTL);
        return NextResponse.json(detail);
      } catch (err) {
        return NextResponse.json(
          { error: err instanceof Error ? err.message : 'qhcys 详情获取失败' },
          { status: 502 }
        );
      }
    }

    // 小北源（flymusics 加密 MacCMS）：url 形如 flymusics:main / flymusics:backup，走专用解密通道
    const flyMatch = /^flymusics:(main|backup|qq|youku|mgtv|bilibili|qiyi)$/.exec(source.url);
    if (flyMatch) {
      const flySource = flyMatch[1] as 'main' | 'backup' | 'qq' | 'youku' | 'mgtv' | 'bilibili' | 'qiyi';
      const flyVerdict = await checkUpstreamAllowed(FLY_ENDPOINT);
      if (!flyVerdict.ok) {
        return NextResponse.json({ error: flyVerdict.reason }, { status: 400 });
      }
      const flyCacheKey = `flymusics:${flySource}|${id}`;
      const flyCached = getCache<VideoDetail>(flyCacheKey);
      if (flyCached) return NextResponse.json(flyCached);
      // —— 诊断轨迹 ——
      // 小北源依赖中国大陆出口 + 上游限流，远程无法复现「某个源打不开」。
      // 这里把每个关键节点如实记下来，随响应一起返回，前端写进诊断日志，
      // 用户一键复制就能定位到底是哪一环断了。
      const diag: string[] = [];
      diag.push('requested=' + flySource + ' id=' + id);
      const flyDetail = await fetchFlyDetail(flySource, id);
      if (!flyDetail || flyDetail.episodes.length === 0) {
        diag.push('result=empty');
        return NextResponse.json(
          { error: '未找到播放资源', diagnostics: diag },
          { status: 404 }
        );
      }
      diag.push('episodes=' + flyDetail.episodes.length);
      if (flyDetail.requestedPlatformMiss) {
        diag.push('platformMiss=true(已回退其它平台)');
      }
      // 每集的多平台备选（main 源 5 平台），前端播放页可切换
      const alignedCandidates = flyDetail.alignedSources ?? [];
      // 具体平台源（qq/youku/mgtv/bilibili/qiyi）：全部走 tyjxbox 播放器页。
      // 原因（2026-11-01 实测）：jxvip6 只能吐腾讯 defaultts 单档低清，且无清晰度切换；
      // tyjxbox 播放器自带多码率 UI（含 4K），是站点真实播放路径。
      if (isFlyPlatform(flySource)) {
        const platformStates = flyDetail.episodePlatforms.map((ep) => ({
          url: buildTyjxboxPlayerUrl(ep.url),
          state: 'iframe' as const,
        }));
        flyDetail.episodes = platformStates.map((s) => s.url);
        const pe = flyDetail as VideoDetail & {
          parseRequired?: boolean;
          episodeParseState?: string[];
          episodeCandidates?: { platform: string; url: string }[][];
        };
        pe.parseRequired = false;
        pe.episodeParseState = platformStates.map((s) => s.state);
        pe.episodeCandidates = alignedCandidates.map((cand) =>
          cand.sources.map((src2) => ({
            platform: src2.platform,
            url: buildTyjxboxPlayerUrl(src2.url),
          }))
        );
        diag.push('mode=tyjxbox-iframe');
        (flyDetail as VideoDetail & { diagnostics?: string[] }).diagnostics = diag;
        setCache(flyCacheKey, flyDetail, DETAIL_CACHE_TTL);
        return NextResponse.json(flyDetail);
      }

      if (flySource === 'main') {
        // 官方解析页（bilibili 等）→ m3u8：单次可达 5~15s，多集必须并行 + 总预算，
        // 否则 30 集番剧会串行卡满 60s 死线（实测）。超预算的集保留原始页面 url（前端可换源）。
        const RESOLVE_BUDGET_MS = 25_000;
        const deadline = Date.now() + RESOLVE_BUDGET_MS;
        // 逐集记录解析结果。此前只算一个 anyResolved 汇总布尔：
        // 整部片只要有一集成功就算「可播」，一集没成就整部判「不可播」被前端剔掉——
        // 用户看到的就是「搜到了这部片，但可选源里没有」。现在把每集的真实状态带出去，
        // 前端能区分「可播 / 需解析 / 解析失败」，而不是二选一。
        const states = await Promise.all(
          flyDetail.episodePlatforms.map(async (ep) => {
            const remain = deadline - Date.now();
            if (remain <= 2_000) {
              // 预算耗尽：保留原 url，标记为未解析（不是失败，下次重试可能成功）
              return { url: ep.url, state: 'unresolved' as const };
            }
            try {
              const r = await resolveOfficialPageToM3u8(ep.url, ep.platform);
              return r
                ? { url: r.m3u8Url, state: 'ok' as const }
                : { url: buildTyjxboxPlayerUrl(ep.url), state: 'iframe' as const };
            } catch {
              // jxvip6 解析失败不代表不能播：小北真实播放路径是 tyjxbox 播放器页
              // （v2.<加密载荷>），它内部按平台分流到 xnxstd 家族解析 API，
              // 5 平台实测全部 200（qq/youku/mgtv/bilibili/qiyi）。
              // 直接把 tyjxbox 播放器地址给前端 iframe 播放。
              return { url: buildTyjxboxPlayerUrl(ep.url), state: 'iframe' as const };
            }
          })
        );
        const resolved = states.map((s) => s.url);
        const anyResolved = states.some((s) => s.state === 'ok');
        flyDetail.episodes = resolved;
        const enriched = flyDetail as VideoDetail & {
          parseRequired?: boolean;
          episodeParseState?: string[];
          /** 解析失败集中在哪些平台 —— 前端用来给出「该平台解析服务不可用」的具体说明 */
          unresolvedPlatforms?: string[];
          /** 每集的多平台备选：videojx 两层播放地址，前端播放页可切换平台 */
          episodeCandidates?: { platform: string; url: string }[][];
        };
        enriched.episodeCandidates = alignedCandidates.map((cand, i) =>
          cand.sources.map((src2) => ({
            platform: src2.platform,
            // 与 states 逻辑一致：主来源 jxvip6 成功用直链，否则给 videojx 两层兜底
            url:
              states[i]?.state === 'ok' && src2.platform === flyDetail.episodePlatforms[i]?.platform
                ? states[i].url
                : buildTyjxboxPlayerUrl(src2.url),
          }))
        );
        enriched.parseRequired = !anyResolved;
        enriched.episodeParseState = states.map((s) => s.state);
        const badPlatforms = new Set<string>();
        states.forEach((s, i) => {
          // 'iframe' = 已给 tyjxbox 播放器兜底地址，不算失败
          if (s.state === 'unresolved') {
            const p = flyDetail.episodePlatforms[i]?.platform;
            if (p) badPlatforms.add(p);
          }
        });
        enriched.unresolvedPlatforms = [...badPlatforms];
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
