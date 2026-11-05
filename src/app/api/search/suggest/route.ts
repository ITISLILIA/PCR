import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream } from '@/lib/fetch-utils';
import { fetchDoubanRecommend } from '@/lib/douban';
import { looksLikePinyin, rankByPinyin, pinyinScore, toSuggestItems, type SuggestItem } from '@/lib/search-suggest';

export const runtime = 'nodejs';

/**
 * 搜索联想。
 *
 * 中文输入：走豆瓣的 suggest 接口（覆盖全、带海报，纯 GET，贵在快）。
 * 拼音/首字母：豆瓣 suggest 对 lxh 这类缩写直接返回空数组，所以改用本地拼音索引
 *   匹配豆瓣热榜片名（热榜本来就有 10 分钟缓存，等于零额外上游请求）。
 *
 * 任何一步失败都降级成空列表，绝不把错误抛给输入框。
 */

const SUGGEST_API = 'https://movie.douban.com/j/subject_suggest';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const CACHE_TTL = 30 * 60 * 1000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; items: SuggestItem[] }>();

/** 拼音索引覆盖的豆瓣榜单：热榜之外再补「最新」，否则冷门片首字母永远联想不到 */
const PINDEX_TAGS: { type: 'movie' | 'tv'; tag: string }[] = [
  { type: 'movie', tag: '热门' },
  { type: 'tv', tag: '热门' },
  { type: 'movie', tag: '最新' },
  { type: 'tv', tag: '最新' },
];

async function doubanSuggest(q: string): Promise<SuggestItem[]> {
  const res = await fetchUpstream(`${SUGGEST_API}?q=${encodeURIComponent(q)}`, {
    timeoutMs: 4000,
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const raw = (await res.json()) as { title?: string; img?: string; type?: string; sub_title?: string }[];
  if (!Array.isArray(raw)) return [];
  return toSuggestItems(raw, 10);
}

async function pinyinSuggest(q: string, limit: number): Promise<SuggestItem[]> {
  const boards = await Promise.all(
    PINDEX_TAGS.map((t) => fetchDoubanRecommend(t.type, t.tag, 0, 50).catch(() => []))
  );
  const pool: { title: string; cover?: string; typeName?: string }[] = [];
  const seen = new Set<string>();
  for (const list of boards) {
    for (const item of list) {
      if (!item.title || seen.has(item.title)) continue;
      seen.add(item.title);
      pool.push({ title: item.title, cover: item.cover, typeName: item.isTv ? 'tv' : 'movie' });
    }
  }
  return rankByPinyin(q, pool)
    .filter(({ item, score }) => score > 0 && (score >= 55 || itemsShownOk(item.title, q)))
    .slice(0, limit)
    .map(({ item }) => ({ text: item.title, title: item.title, cover: item.cover, typeName: item.typeName, via: 'pinyin' as const }));
}

/** 松散匹配（得分 15~40）容易带进一堆不相关片名，仅当标题里有对应汉字时才放行 */
function itemsShownOk(title: string, q: string): boolean {
  return pinyinScore(q, title) >= 70;
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
  if (!q) return NextResponse.json({ items: [] });

  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return NextResponse.json({ items: hit.items });

  let items: SuggestItem[] = [];
  try {
    items = looksLikePinyin(q) ? await pinyinSuggest(q, 8) : await doubanSuggest(q);
    // 拼音联想命中少时，再让豆瓣试一次（用户可能直接打了英文片名）
    if (items.length === 0) items = await doubanSuggest(q);
  } catch {
    items = [];
  }

  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { at: Date.now(), items });
  return NextResponse.json({ items });
}
