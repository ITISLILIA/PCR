import { NextRequest } from 'next/server';
import { searchMusic } from '@/lib/music/server';
import { aggregateTracks, AGGREGATE_LIMIT } from '@/lib/music/aggregate';
import type { MusicTrack } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 音乐聚合搜索：并发查多个可用源（6s 超时，Promise.allSettled），
 * 归一化后按「normalize(title)+normalize(artist)」合并同名同歌手条目，
 * 附 sources 数组，默认选优先级最高且 br 最高的源（defaultSource）。
 */

/** 单源搜索超时包装（6s；适配器内部超时偏长，route 层收紧） */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then((v) => {
      clearTimeout(t);
      resolve(v);
    }).catch((e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

const AGGREGATE_SOURCES = ['kuwo', 'luoxue', 'netease', 'joox'] as const;
const AGGREGATE_TIMEOUT_MS = 6000;

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const q = (sp.get('q') || sp.get('keyword') || '').trim().slice(0, 100);
  const limit = Math.min(Number(sp.get('limit')) || AGGREGATE_LIMIT, AGGREGATE_LIMIT);
  if (!q) {
    return Response.json(
      { keyword: q, items: [], sources: [], error: '缺少搜索关键词' },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const settled = await Promise.allSettled(
    AGGREGATE_SOURCES.map((source) =>
      withTimeout(searchMusic({ keyword: q, source, limit }), AGGREGATE_TIMEOUT_MS).then((r) => ({
        source,
        list: r.list as MusicTrack[],
      }))
    )
  );

  const results: { source: string; list: MusicTrack[] }[] = [];
  const sourceErrors: string[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled' && item.value.list.length > 0) results.push(item.value);
    else if (item.status === 'rejected') sourceErrors.push(String(item.reason?.message || item.reason));
  }

  const flat = results.flatMap((r) => r.list);
  const items = aggregateTracks(flat, limit);
  const hitSources = results.map((r) => r.source);

  return Response.json(
    {
      keyword: q,
      items,
      sources: hitSources,
      error: items.length === 0 ? '所有音源均无结果或暂时不可用' : null,
      detail: sourceErrors.length > 0 ? sourceErrors.join('; ') : undefined,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
