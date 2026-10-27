'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { Icon } from '@/components/icon';
import { EmptyState, LoadingState, ErrorState } from '@/components/states';
import { fetchAnimeDetail, fetchAnimeRules, searchAnime, type AnimeDetailResult } from '@/lib/anime/api-client';
import { listAnimeHistory, type AnimeHistoryEntry } from '@/lib/db';
import type { AnimeResultItem, AnimeRule } from '@/lib/types';
import { cn } from '@/lib/utils';

/** 热门推荐：点击后走真实规则搜索（不依赖任何第三方榜单接口） */
/** 采集站图床有防盗链，统一走内置代理 */
function proxyImage(url: string | undefined): string | undefined {
  return url ? '/api/proxy?url=' + encodeURIComponent(url) : undefined;
}

const HOT_TITLES = ['孤独摇滚', '葬送的芙莉莲', '迷宫饭', '间谍过家家', '咒术回战', '进击的巨人', '钢之炼金术师', '凉宫春日的忧郁'];

/**
 * 番剧首页 /anime：
 *   ?q=关键词          搜索结果
 *   ?source&url&title  详情（从搜索结果点进来）
 *   无参数             首页（继续观看 + 热门）
 * 视图完全由 URL 驱动：遥控器返回键、刷新、分享链接都能还原。
 */
export default function AnimePage() {
  return (
    <Suspense>
      <AnimeContent />
    </Suspense>
  );
}

function AnimeContent() {
  const router = useRouter();
  const params = useSearchParams();
  const q = params.get('q')?.trim() ?? '';
  const sourceKey = params.get('source') ?? '';
  const detailUrl = params.get('url') ?? '';
  const titleParam = params.get('title') ?? '';
  const view: 'home' | 'search' | 'detail' = detailUrl ? 'detail' : q ? 'search' : 'home';

  const [keyword, setKeyword] = useState(q);

  useEffect(() => {
    setKeyword(q);
  }, [q]);

  const submit = useCallback(
    (text: string) => {
      const value = text.trim().slice(0, 50);
      if (!value) return;
      router.push('/anime?q=' + encodeURIComponent(value), { scroll: false });
    },
    [router],
  );

  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-6xl flex-1 px-3 py-4 sm:px-4">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <h1 className="mr-2 text-lg font-bold text-content">番剧</h1>
          <form
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              submit(keyword);
            }}
          >
            <div className="relative min-w-0 flex-1">
              <input
                type="search"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索番剧名，例如：孤独摇滚"
                data-tv-focusable
                className="w-full rounded-lg border border-line bg-card px-3 py-2 pl-9 text-sm text-content outline-none placeholder:text-faint focus:border-accent"
                maxLength={50}
              />
              <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
            </div>
            <button
              type="submit"
              data-tv-focusable
              className="shrink-0 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent-hover"
            >
              搜索
            </button>
          </form>
          {view !== 'home' ? (
            <Link href="/anime" data-tv-focusable className="shrink-0 rounded-lg border border-line px-3 py-2 text-sm text-muted hover:text-content">
              返回首页
            </Link>
          ) : null}
        </div>

        {view === 'home' ? <HomeView onPick={submit} /> : null}
        {view === 'search' ? <SearchView keyword={q} /> : null}
        {view === 'detail' ? <DetailView sourceKey={sourceKey} detailUrl={detailUrl} titleParam={titleParam} /> : null}
      </main>
      <SiteFooter />
    </div>
  );
}

function RuleBadges() {
  const { data } = useQuery({
    queryKey: ['anime', 'rules'],
    queryFn: () => fetchAnimeRules(),
    staleTime: 10 * 60 * 1000,
    retry: 1,
  });
  const rules: AnimeRule[] = data ?? [];
  if (!rules.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-faint">
      <span>可用来源：</span>
      {rules.map((rule) => (
        <span key={rule.key} className="rounded border border-line bg-card px-1.5 py-0.5">
          {rule.name}
        </span>
      ))}
    </div>
  );
}

function HomeView({ onPick }: { onPick: (keyword: string) => void }) {
  const [history, setHistory] = useState<AnimeHistoryEntry[]>([]);

  useEffect(() => {
    let alive = true;
    listAnimeHistory(12)
      .then((entries) => {
        if (alive) setHistory(entries);
      })
      .catch(() => {
        if (alive) setHistory([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div className="space-y-6">
      {history.length ? (
        <section className="space-y-2">
          <h2 className="text-sm font-medium text-content">继续观看</h2>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {history.map((entry) => (
              <Link
                key={entry.id}
                data-tv-focusable
                href={
                  '/anime/play?source=' +
                  encodeURIComponent(entry.sourceKey) +
                  '&url=' +
                  encodeURIComponent(entry.detailUrl ?? entry.animeId) +
                  '&title=' +
                  encodeURIComponent(entry.title) +
                  '&index=' +
                  entry.episodeIndex
                }
                className="flex items-center gap-2 rounded-lg border border-line bg-card p-2 hover:border-accent/60"
              >
                {entry.cover ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={proxyImage(entry.cover)}
                    alt=""
                    className="h-14 w-10 shrink-0 rounded object-cover"
                    loading="lazy"
                  />
                ) : (
                  <div className="h-14 w-10 shrink-0 rounded bg-surface" />
                )}
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-content">{entry.title}</p>
                  <p className="truncate text-[11px] text-faint">{entry.episodeName || '第' + (entry.episodeIndex + 1) + '集'}</p>
                </div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium text-content">热门推荐</h2>
          <span className="text-xs text-faint">点击直接按标题搜索</span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {HOT_TITLES.map((title) => (
            <button
              key={title}
              type="button"
              data-tv-focusable
              onClick={() => onPick(title)}
              className="rounded-lg border border-line bg-card px-3 py-3 text-left text-sm text-content transition-colors hover:border-accent/60 hover:text-accent"
            >
              {title}
            </button>
          ))}
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-content">使用说明</h2>
        <ul className="list-inside list-disc space-y-1 text-xs leading-relaxed text-muted">
          <li>番剧内容来自公开采集站，通过内置规则解析，不需要登录。</li>
          <li>搜不到时换个关键词（试试日文原名），或稍后再试——上游站点偶尔会抖动。</li>
          <li>播放页支持整理剧集线路、逐集连播、弹幕与 WebGL 画质增强（低性能设备默认关闭）。</li>
        </ul>
        <RuleBadges />
      </section>
    </div>
  );
}

function SearchView({ keyword }: { keyword: string }) {
  const query = useQuery({
    queryKey: ['anime', 'search', keyword],
    queryFn: () => searchAnime(keyword),
    staleTime: 5 * 60 * 1000,
    retry: 0,
  });

  if (query.isLoading) return <LoadingState label={'正在搜索「' + keyword + '」…'} />;
  if (query.isError) {
    return (
      <ErrorState
        message={'搜索失败：' + (query.error instanceof Error ? query.error.message : '上游来源暂时不可用') + '，可以换个关键词或者稍后再试。'}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const list: AnimeResultItem[] = query.data?.list ?? [];
  if (!list.length) {
    return (
      <EmptyState
        title="没有找到相关番剧"
        description={(query.data?.error ? query.data.error + '；' : '') + '换个关键词试试，比如用日文原名。'}
      />
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-faint">
        共 {list.length} 条 · 来源 {list[0]?.sourceName ?? ''}
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {list.map((item) => (
          <Link
            key={item.sourceKey + item.id}
            data-tv-focusable
            href={
              '/anime?source=' +
              encodeURIComponent(item.sourceKey) +
              '&url=' +
              encodeURIComponent(item.detailUrl) +
              '&title=' +
              encodeURIComponent(item.title)
            }
            className="group overflow-hidden rounded-lg border border-line bg-card transition-colors hover:border-accent/60"
          >
            <div className="relative aspect-[3/4] w-full overflow-hidden bg-surface">
              {item.cover ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={proxyImage(item.cover)}
                  alt={item.title}
                  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                  loading="lazy"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-faint">暂无封面</div>
              )}
            </div>
            <div className="p-2">
              <p className="line-clamp-2 text-xs font-medium text-content" title={item.title}>
                {item.title}
              </p>
              {item.altTitle ? <p className="mt-0.5 truncate text-[11px] text-faint">{item.altTitle}</p> : null}
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}

function DetailView({ sourceKey, detailUrl, titleParam }: { sourceKey: string; detailUrl: string; titleParam: string }) {
  const query = useQuery<AnimeDetailResult>({
    queryKey: ['anime', 'detail', sourceKey, detailUrl],
    queryFn: () => fetchAnimeDetail(sourceKey, detailUrl, titleParam),
    staleTime: 5 * 60 * 1000,
    retry: 0,
  });

  const [roadIndex, setRoadIndex] = useState(0);
  const detail = query.data;
  const roads = useMemo(() => {
    if (!detail) return [] as { name: string; episodes: NonNullable<typeof detail>['episodes'] }[];
    if (detail.roads?.length) return detail.roads;
    return detail.episodes?.length ? [{ name: detail.sourceName, episodes: detail.episodes }] : [];
  }, [detail]);
  const activeRoad = roads[Math.min(roadIndex, Math.max(0, roads.length - 1))];
  const episodes = activeRoad?.episodes ?? [];

  const playHref = useCallback(
    (index: number) =>
      '/anime/play?source=' +
      encodeURIComponent(sourceKey) +
      '&url=' +
      encodeURIComponent(detailUrl) +
      '&title=' +
      encodeURIComponent(detail?.title ?? titleParam) +
      '&index=' +
      index,
    [sourceKey, detailUrl, detail?.title, titleParam],
  );

  if (query.isLoading) return <LoadingState label="正在读取剧集…" />;
  if (query.isError) {
    return (
      <ErrorState
        message={'读取剧集失败：' + (query.error instanceof Error ? query.error.message : '来源暂时不可用') + '，可以返回换个结果试试。'}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (!detail) return <EmptyState title="没有数据" description="请返回重新搜索。" />;

  return (
    <div className="space-y-4">
      <div className="flex gap-4">
        <div className="h-40 w-28 shrink-0 overflow-hidden rounded-lg bg-surface sm:h-52 sm:w-36">
          {detail.cover ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={proxyImage(detail.cover)} alt={detail.title} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-faint">暂无封面</div>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 className="text-base font-bold text-content sm:text-lg">{detail.title || titleParam}</h2>
          <p className="text-xs text-faint">
            来源 {detail.sourceName}
            {detail.altTitle ? ' · ' + detail.altTitle : ''}
          </p>
          {detail.episodes?.length ? <p className="text-xs text-muted">共 {detail.episodes.length} 集</p> : null}
          {episodes.length ? (
            <Link
              href={playHref(0)}
              data-tv-focusable
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent-hover"
            >
              <Icon name="bolt" className="h-4 w-4" />
              从第 1 集开始播放
            </Link>
          ) : null}
          {detail.description ? (
            <p className="line-clamp-4 pt-1 text-xs leading-relaxed text-muted">{detail.description}</p>
          ) : null}
          {query.data?.error ? (
            <p className="rounded border border-line bg-card px-2 py-1 text-xs text-muted">{query.data.error}</p>
          ) : null}
        </div>
      </div>

      {roads.length > 1 ? (
        <div className="flex flex-wrap gap-1.5">
          {roads.map((road, i) => (
            <button
              key={road.name + i}
              type="button"
              data-tv-focusable
              onClick={() => setRoadIndex(i)}
              className={cn(
                'rounded border px-2 py-1 text-xs',
                i === roadIndex ? 'border-accent bg-accent/15 text-accent' : 'border-line bg-card text-muted',
              )}
            >
              {'线路 ' + (i + 1) + (road.name ? '·' + road.name : '')}
            </button>
          ))}
        </div>
      ) : null}

      {episodes.length ? (
        <section className="space-y-2">
          <h3 className="text-sm font-medium text-content">选集</h3>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6 lg:grid-cols-8">
            {episodes.map((episode, i) => (
              <Link
                key={episode.id + '-' + i}
                href={playHref(i)}
                data-tv-focusable
                title={episode.name}
                className="truncate rounded-lg border border-line bg-card px-2 py-2 text-center text-xs text-muted hover:border-accent/60 hover:text-content"
              >
                {episode.name || '第' + (i + 1) + '集'}
              </Link>
            ))}
          </div>
        </section>
      ) : (
        <EmptyState title="没有解析到剧集" description="该来源的剧集结构可能变了，可以返回换个搜索结果。" />
      )}
    </div>
  );
}
