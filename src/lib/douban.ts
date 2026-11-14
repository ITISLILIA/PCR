import type { DoubanItem } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';

/**
 * 豆瓣推荐数据获取（服务端直连，带内存缓存与降级链）。
 * 旧版在浏览器里经公共 CORS 代理请求豆瓣（隐私差且不稳定），
 * 重构后由服务端直连，仅在直连被拒时降级到公共代理。
 */

const DOUBAN_API = 'https://movie.douban.com/j/search_subjects';
const CACHE_TTL = 10 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface DoubanRawSubject {
  id: string;
  title: string;
  cover: string;
  rate: string;
  url?: string;
}

function configuredProxyPrefix(): string[] {
  const out: string[] = [];
  const own = (process.env.FALLBACK_CORS_PROXY || '').trim();
  if (own) out.push(own);
  return out;
}

/** 公共 CORS 镜像：形如 https://host/?url= ，后面接 encodeURIComponent(原始地址) */
const MIRRORS = [
  'https://api.allorigins.win/raw?url=',
  'https://corsproxy.io/?url=',
  'https://api.codetabs.com/v1/proxy/?quest=',
];

/** 并发请求所有镜像，谁先拿到有效 subjects 就用谁（其余请求由超时自然结束） */
async function raceMirrors(
  target: string,
  headers: Record<string, string>
): Promise<DoubanRawSubject[] | undefined> {
  const parse = (text: string): DoubanRawSubject[] | undefined => {
    try {
      const data = JSON.parse(text) as { subjects?: DoubanRawSubject[] };
      return Array.isArray(data.subjects) && data.subjects.length > 0 ? data.subjects : undefined;
    } catch {
      return undefined;
    }
  };
  const tasks = MIRRORS.map(async (base) => {
    const res = await fetchUpstream(base + encodeURIComponent(target), {
      timeoutMs: 9000,
      headers: { Accept: headers.Accept },
    });
    if (!res.ok) return undefined;
    return parse(await res.text());
  });
  try {
    return await Promise.any(
      tasks.map((t) => t.then((v) => (v ? v : Promise.reject(new Error('empty')))))
    );
  } catch {
    return undefined;
  }
}


/**
 * 拉取豆瓣推荐列表。
 *
 * 降级链：固定代理（可选）→ 服务端直连 → 公共镜像并发竞速。
 * 2026-11 实测大陆网络下 movie.douban.com 时常直接超时，桌面/电视首页因此整块空白，
 * 而手机端偶尔命中缓存看似正常——所以这里必须有多路兜底。
 */
export async function fetchDoubanRecommend(
  type: 'movie' | 'tv',
  tag: string,
  pageStart: number,
  pageSize: number
): Promise<DoubanItem[]> {
  const cacheKey = 'douban:' + type + ':' + tag + ':' + pageStart + ':' + pageSize;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const target =
    DOUBAN_API +
    '?type=' + type +
    '&tag=' + encodeURIComponent(tag) +
    '&sort=recommend&page_limit=' + pageSize +
    '&page_start=' + pageStart;
  const headers = {
    'User-Agent': UA,
    Referer: 'https://movie.douban.com/',
    Accept: 'application/json, text/plain, */*',
  };

  const parse = (text: string): DoubanRawSubject[] | undefined => {
    try {
      const data = JSON.parse(text) as { subjects?: DoubanRawSubject[] };
      return Array.isArray(data.subjects) && data.subjects.length > 0 ? data.subjects : undefined;
    } catch {
      return undefined;
    }
  };

  let raw: DoubanRawSubject[] | undefined;

  // 0) 进程内配置的固定代理（可选）
  for (const proxy of configuredProxyPrefix()) {
    try {
      const res = await fetchUpstream(proxy + encodeURIComponent(target), { timeoutMs: 8000, headers });
      if (res.ok) raw = parse(await res.text());
      if (raw) break;
    } catch {
      /* 继续 */
    }
  }

  // 1) 服务端直连
  if (!raw) {
    try {
      const res = await fetchUpstream(target, { timeoutMs: 8000, headers });
      if (res.ok) raw = parse(await res.text());
    } catch {
      /* 走后续降级 */
    }
  }

  // 2) 并发打一组公共镜像（任意一个先成功即用）
  if (!raw) raw = await raceMirrors(target, headers);

  if (!raw) throw new Error('豆瓣推荐获取失败');

  const items: DoubanItem[] = raw.map((s) => ({
    id: s.id,
    title: s.title,
    cover: s.cover,
    rating: s.rate && s.rate !== '0' ? s.rate : undefined,
    isTv: type === 'tv',
  }));

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}
