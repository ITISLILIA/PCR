import { NextResponse } from 'next/server';
import { describeSourceError } from './describe-error';
import { guardRequest } from '@/lib/api-guard';
import { cmsRequestHeaders, filterRelevantResults, filterResultsForContent, normalizeTitle, parseSearchList } from '@/lib/cms-parser';
import { fetchUpstream, getCache, setCache } from '@/lib/fetch-utils';
import { runSearchBatch } from '@/lib/source/flymusics-search';
import { qhcysSearch } from '@/lib/source/qhcys';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import type { SearchResponse, SearchStreamEvent, SourceConfig, SourceSearchOutcome } from '@/lib/types';

export const runtime = 'nodejs';

interface SearchBody {
  wd: string;
  sources: SourceConfig[];
  filterAdult?: boolean;
}

/** 搜索结果短缓存：同一关键词 + 同一组源在 TTL 内直接返回（播放页返回搜索页等场景） */
const SEARCH_CACHE_TTL = 60 * 1000;

/** 缓存键：wd + 成人过滤 + 排序后的源地址集合（直接用完整字符串，避免哈希碰撞串缓存） */
function searchCacheKey(wd: string, sources: SourceConfig[], filterAdult: boolean): string {
  const urls = sources.map((s) => s.url.replace(/\/+$/, '')).sort().join('|');
  return `search:${wd}\n${filterAdult ? 1 : 0}\n${urls}`;
}

/**
 * 每个源最多抓取的页数。
 * 第一页响应会带回 pagecount（源站真实总页数），实际抓取页数 = min(pagecount, 该值)。
 * 默认 5；页与页之间并行请求，单页失败只丢弃该页。
 */
const SEARCH_MAX_PAGES = (() => {
  const n = parseInt(process.env.SEARCH_MAX_PAGES || '5', 10);
  if (!Number.isFinite(n)) return 5;
  return Math.min(50, Math.max(1, n));
})();

/**
 * 单源总死线（毫秒）：该源所有分页请求必须在时限内完成，到点中断在途请求并标记超时。
 * 没有它时慢源最坏要等「首页 8s + 后续页并行 8s」，拖垮整体响应。
 * 环境变量 SEARCH_SOURCE_TIMEOUT_MS 可配，默认 10s。
 */
const SEARCH_SOURCE_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.SEARCH_SOURCE_TIMEOUT_MS || '10000', 10);
  if (!Number.isFinite(n)) return 10000;
  return Math.min(60000, Math.max(3000, n));
})();

/** AbortSignal.timeout / 源级死线中断均以 TimeoutError 语义呈现（直接抛出或挂在 cause 上） */
function isTimeoutError(err: unknown): boolean {
  const candidates: unknown[] = [err, err instanceof Error ? err.cause : undefined];
  return candidates.some((e) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'));
}


/**
 * 服务端聚合搜索：并行请求所有选中源，任一源失败不影响整体。
 * 每个源先取第一页并读取 pagecount，再并行抓取后续页（上限 SEARCH_MAX_PAGES），
 * 整源受 SEARCH_SOURCE_TIMEOUT_MS 总死线约束。
 * 旧版在浏览器里打满 N 个请求（暴露用户 IP、无法缓存、超时失控），现全部上移。
 */
/**
 * 小北搜索批次：按关键词缓存 90 秒，并合流同一关键词的在途请求。
 *
 * 背景：源列表里 5 个平台源（腾讯/优酷/芒果/B站/爱奇艺）共享同一套 search_batch 协议。
 * 若每个源各调一次 runSearchBatch，会并发开出 5 个批次，上游软限流直接 522，
 * 表现就是「搜索里根本没有小北源」。合流后一次搜索只打一次上游。
 */
const FLY_BATCH_TTL_MS = 90 * 1000;
const flyBatchCache = new Map<string, { at: number; data: Record<string, Record<string, unknown>[]> }>();
const flyBatchInflight = new Map<string, Promise<Record<string, Record<string, unknown>[]>>>();

async function getFlyBatch(wd: string): Promise<Record<string, Record<string, unknown>[]>> {
  const key = wd.trim().toLowerCase();
  const hit = flyBatchCache.get(key);
  if (hit && Date.now() - hit.at < FLY_BATCH_TTL_MS) return hit.data;

  const running = flyBatchInflight.get(key);
  if (running) return running;

  const task = (async () => {
    const data: Record<string, Record<string, unknown>[]> = { main: [], backup: [] };
    await runSearchBatch(wd, (h) => {
      if (Array.isArray(h.list)) data[h.source] = h.list as Record<string, unknown>[];
    });
    flyBatchCache.set(key, { at: Date.now(), data });
    // 缓存别无限涨：超过 60 个关键词就清最早的一批
    if (flyBatchCache.size > 60) {
      const oldest = [...flyBatchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
      for (const [k] of oldest) flyBatchCache.delete(k);
    }
    return data;
  })();

  flyBatchInflight.set(key, task);
  try {
    return await task;
  } finally {
    flyBatchInflight.delete(key);
  }
}

async function searchSource(source: SourceConfig, wd: string): Promise<SourceSearchOutcome> {
  const start = Date.now();
  const finish = (outcome: Omit<SourceSearchOutcome, 'ms'>): SourceSearchOutcome => ({
    ...outcome,
    ms: Date.now() - start,
  });
  // qhcys（www.qhcys.com → cj1nym.com）：私有签名 API，伪协议 qhcys:default
  if (source.url.startsWith('qhcys:')) {
    try {
      const list = await qhcysSearch(wd, 1, 30);
      return finish({
        sourceKey: source.key,
        ok: true,
        list: list.slice(0, 30).map((v) => ({
          sourceKey: source.key,
          sourceName: source.name,
          vodId: String(v.vodId ?? ''),
          name: String(v.vodName ?? ''),
          pic: typeof v.vodPic === 'string' ? v.vodPic : '',
          typeName: typeof v.vodClass === 'string' ? v.vodClass : '',
          year: typeof v.vodPubdate === 'string' ? v.vodPubdate.slice(0, 4) : '',
          remarks: typeof v.vodRemarks === 'string' ? v.vodRemarks : '',
          sourceUrl: source.url,
          isAdult: source.isAdult,
        })),
      });
    } catch (e) {
      return finish({
        sourceKey: source.key,
        ok: false,
        list: [],
        error: e instanceof Error ? e.message : 'qhcys 源搜索失败',
      });
    }
  }
  // 小北源（flymusics）：search_batch proof 协议已于 2026-10-30 完全跑通，
  // 直连上游搜索（open -> 三个 part 并发 proof -> poll），不再依赖本地索引兜底。
  // source.url 形如 flymusics:main / flymusics:backup，决定聚合结果里取哪一路源。
  if (source.url.startsWith('flymusics:')) {
    try {
      const want = source.url.slice('flymusics:'.length);
      // 5 个平台拆分源共用同一次上游搜索：各自独立调 runSearchBatch 会并发开
      // 5 个批次，小北上游对短时间重复请求有软限流（522），结果全部失败、
      // 用户看到「根本没有小北源」。这里按关键词做 90s 缓存 + 在途合流。
      const batch = await getFlyBatch(wd);
      let list: Record<string, unknown>[] = [];
      {
        const wantSource = want === 'backup' || want === 'quark' ? want : 'main';
        list = batch[wantSource] ?? [];
      }
      return finish({
        sourceKey: source.key,
        ok: true,
        list: list.slice(0, 30).map((v) => ({
          sourceKey: source.key,
          sourceName: source.name,
          vodId: String(v.vod_id ?? ''),
          name: String(v.vod_name ?? ''),
          pic: typeof v.vod_pic === 'string' ? v.vod_pic : '',
          typeName: typeof v.type_name === 'string' ? v.type_name : '',
          year: typeof v.vod_year === 'string' ? v.vod_year : '',
          remarks: typeof v.vod_remarks === 'string' ? v.vod_remarks : '',
          sourceUrl: source.url,
          isAdult: source.isAdult,
        })),
      });
    } catch (e) {
      return finish({
        sourceKey: source.key,
        ok: false,
        list: [],
        error: e instanceof Error ? e.message : '小北源搜索失败',
      });
    }
  }

  if (!/^https?:\/\//.test(source.url || '')) {
    return finish({ sourceKey: source.key, ok: false, list: [], error: '无效的源地址' });
  }
  // 用户可控地址发起服务端请求，必须先过 SSRF 校验（协议白名单 + 内网/保留地址）
  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) {
    return finish({ sourceKey: source.key, ok: false, list: [], error: verdict.reason });
  }

  // 死线到点中断该源所有在途分页请求，避免后台继续空耗
  const controller = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<SourceSearchOutcome>((resolve) => {
    deadlineTimer = setTimeout(() => {
      controller.abort(new DOMException('源搜索超时', 'TimeoutError'));
      resolve(
        finish({
          sourceKey: source.key,
          ok: false,
          list: [],
          error: `请求超时（>${Math.round(SEARCH_SOURCE_TIMEOUT_MS / 1000)}s）`,
          timedOut: true,
        })
      );
    }, SEARCH_SOURCE_TIMEOUT_MS);
  });

  const base = source.url.replace(/\/+$/, '');
  const fetchPage = async (page: number) => {
    const api = `${base}?ac=videolist&wd=${encodeURIComponent(wd)}&pg=${page}`;
    const res = await fetchUpstream(api, {
      timeoutMs: 8000,
      headers: cmsRequestHeaders(),
      signal: controller.signal,
    });
    if (!res.ok) {
      // 403/503 常见两种完全不同的原因，报同一句「HTTP 403」会误导：
      //   a) 源站真的坏了；
      //   b) 出口 IP 被 Cloudflare 的人机验证拦住（返回 "Just a moment..." 挑战页）。
      // 后者换出口（IPv6 / 代理 / 手机热点）往往立刻恢复，必须让用户看得出来。
      const mitigated = res.headers.get('cf-mitigated') === 'challenge';
      if (mitigated || res.status === 403 || res.status === 503) {
        const body = mitigated ? '' : await res.text().catch(() => '');
        if (mitigated || /just a moment|challenge-platform|cf-browser-verification|cf-chl/i.test(body.slice(0, 4000))) {
          throw new Error('被 Cloudflare 人机验证拦截（该出口 IP 被拦，换网络或代理后可用）');
        }
      }
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  };

  const run = async (): Promise<SourceSearchOutcome> => {
    const first = await fetchPage(1);
    const list = parseSearchList(first, source);
    // 源站真实总页数与配置上限取较小者；pagecount 缺失或非法时视为 1 页
    const rawPageCount = parseInt(String((first as { pagecount?: unknown }).pagecount ?? '1'), 10);
    const pageCount = Math.min(Number.isFinite(rawPageCount) ? Math.max(1, rawPageCount) : 1, SEARCH_MAX_PAGES);
    if (pageCount > 1) {
      const extraPages = await Promise.all(
        Array.from({ length: pageCount - 1 }, (_, i) => i + 2).map(async (page) => {
          try {
            return parseSearchList(await fetchPage(page), source);
          } catch {
            return [];
          }
        })
      );
      list.push(...extraPages.flat());
    }
    return { sourceKey: source.key, ok: true, list };
  };

  try {
    // 死线先到时 run 仍会在后台被 abort 并 reject，必须先挂 catch 防未处理 rejection
    const runPromise = run()
      .then(finish)
      .catch((err: unknown): SourceSearchOutcome =>
        finish({
          sourceKey: source.key,
          ok: false,
          list: [],
          error: describeSourceError(err),
          timedOut: isTimeoutError(err),
        })
      );
    return await Promise.race([runPromise, deadline]);
  } catch (err) {
    return finish({
      sourceKey: source.key,
      ok: false,
      list: [],
      error: describeSourceError(err),
      timedOut: isTimeoutError(err),
    });
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/** 合并 + 去重 + 过滤 + 排序，stream 与非 stream 两种模式共用 */
function aggregateOutcomes(outcomes: SourceSearchOutcome[], wd: string, filterAdult: boolean): SearchResponse {
  const seen = new Set<string>();
  let list = outcomes.flatMap((o) => o.list).filter((item) => {
    const key = `${item.sourceKey}_${item.vodId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 内容过滤是固定行为：不再跟随用户开关（客户端也已无法关闭），分类名与片名双重命中
  list = filterResultsForContent(list, true);
  void filterAdult;
  // 部分源站做分词/OR 模糊搜索（搜「摔跤吧！爸爸」返回一堆「爸爸XXX」），按关键词过滤
  list = filterRelevantResults(list, wd);

  // 精确命中（忽略标点差异）排在最前，其余按名称（与旧版一致），名称相同按源名
  const exact = normalizeTitle(wd);
  list.sort((a, b) => {
    const aExact = normalizeTitle(a.name || '') === exact ? 0 : 1;
    const bExact = normalizeTitle(b.name || '') === exact ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    const nameCompare = (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN');
    if (nameCompare !== 0) return nameCompare;
    return (a.sourceName || '').localeCompare(b.sourceName || '', 'zh-Hans-CN');
  });

  const failures = outcomes
    .filter((o) => !o.ok)
    .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut }));

  return { list, failures };
}

/**
 * 服务端聚合搜索：
 * - 默认返回完整 JSON（换源流程使用）；
 * - `?stream=1` 以 NDJSON 逐源推送（完成一个推一条，健康源的结果不再等坏源超时），
 *   最终推送聚合后的 done 事件并写入短缓存。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: SearchBody;
  try {
    body = (await req.json()) as SearchBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const wd = (body.wd || '').trim();
  if (!wd || wd.length > 100) {
    return NextResponse.json({ error: '搜索关键词无效' }, { status: 400 });
  }
  if (!Array.isArray(body.sources) || body.sources.length === 0) {
    return NextResponse.json({ error: '请至少选择一个点播源' }, { status: 400 });
  }
  const sources = body.sources.slice(0, 50);
  /**
   * 内容过滤是固定策略：无论客户端传什么（包括 filterAdult:false）都过滤。
   * 保留读取只是为了维持缓存键的形状，避免老客户端请求串味。
   */
  const filterAdult = true;

  const cacheKey = searchCacheKey(wd, sources, filterAdult);
  const cached = getCache<SearchResponse>(cacheKey);
  if (cached) {
    // 流式模式下缓存命中也要走 done 事件，客户端解析逻辑保持单一
    if (new URL(req.url).searchParams.get('stream') === '1') {
      const event: SearchStreamEvent = { type: 'done', list: cached.list, failures: cached.failures };
      return new Response(JSON.stringify(event) + '\n', {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return NextResponse.json(cached);
  }

  const isStream = new URL(req.url).searchParams.get('stream') === '1';
  if (!isStream) {
    const outcomes = await Promise.all(sources.map((source) => searchSource(source, wd)));
    const payload = aggregateOutcomes(outcomes, wd, filterAdult);
    setCache(cacheKey, payload, SEARCH_CACHE_TTL);
    return NextResponse.json(payload);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: SearchStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
        } catch {
          closed = true; // 客户端已断开
        }
      };

      // 逐源结算即推送；outcomes 按下标回填保证聚合顺序稳定
      const outcomes: SourceSearchOutcome[] = new Array(sources.length);
      await Promise.all(
        sources.map(async (source, i) => {
          const outcome = await searchSource(source, wd);
          outcomes[i] = outcome;
          // 中间结果与最终结果共用去重和过滤规则，避免无关/成人条目短暂出现在页面上。
          const { list } = aggregateOutcomes([outcome], wd, filterAdult);
          send({ type: 'source', ...outcome, list });
        })
      );

      const payload = aggregateOutcomes(outcomes, wd, filterAdult);
      setCache(cacheKey, payload, SEARCH_CACHE_TTL);
      send({ type: 'done', list: payload.list, failures: payload.failures });
      closed = true;
      try {
        controller.close();
      } catch { /* 已断开 */ }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  });
}
