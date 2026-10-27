import { NextResponse } from 'next/server';

import { getAnimeRule, listAnimeRules } from '@/lib/anime/rule-store';
import { AnimeRuleError, searchAnime } from '@/lib/anime/rule-engine';
import type { AnimeSearchResponse, AnimeResultItem } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/anime/search?q=关键词&source=规则key
 *
 * - 不传 source 时按内置规则顺序依次尝试，返回第一个有结果的规则（多源聚合）；
 * - 上游失败一律 200 + error 字段，前端显示「来源暂不可用」而不是整页报错。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const keyword = (url.searchParams.get('q') || url.searchParams.get('keyword') || '').trim();
  const sourceKey = (url.searchParams.get('source') || '').trim();
  if (!keyword) {
    return NextResponse.json({ error: '缺少搜索关键词 q' }, { status: 400 });
  }
  if (keyword.length > 50) {
    return NextResponse.json({ error: '搜索关键词过长（最多 50 字）' }, { status: 400 });
  }

  const rules = sourceKey ? [getAnimeRule(sourceKey)].filter((rule) => rule !== null) : listAnimeRules();
  if (!rules.length) {
    return NextResponse.json(
      { sourceKey, list: [], error: sourceKey ? '没有找到该番剧规则：' + sourceKey : '没有可用的番剧规则' } satisfies AnimeSearchResponse,
      { status: 200 },
    );
  }

  const errors: string[] = [];
  for (const rule of rules) {
    try {
      const result = await searchAnime(rule, keyword);
      if (result.items.length) {
        const body: AnimeSearchResponse = {
          sourceKey: rule.key,
          list: result.items,
        };
        return NextResponse.json(body);
      }
      errors.push(rule.name + '：没有找到相关番剧');
    } catch (error) {
      const message = error instanceof AnimeRuleError ? error.message : '请求失败';
      errors.push(rule.name + '：' + message);
    }
  }

  const body: AnimeSearchResponse & { list: AnimeResultItem[] } = {
    sourceKey: sourceKey || rules[0]?.key || '',
    list: [],
    error: errors.length ? errors.join('；') : '没有找到相关番剧',
  };
  return NextResponse.json(body);
}
