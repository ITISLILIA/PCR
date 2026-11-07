'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  addSearchHistory,
  clearSearchHistory,
  db,
  findMusicIndex,
  readMusicCache,
  rememberMusic,
  rememberSuggestions,
  removeSearchHistory,
  readSuggestions,
  restoreSearchHistory,
} from '@/lib/db';
import { diag } from '@/lib/diag-log';
import { looksLikePinyin, pinyinScore, type MusicSuggestItem, type SuggestItem } from '@/lib/search-suggest';
import { cn } from '@/lib/utils';
import { useToast } from './toast';
import { Icon } from './icon';

/** 下拉最多展示条数，与 db 层 MAX_SEARCH_HISTORY 保持一致 */
const HISTORY_LIMIT = 10;

/**
 * 「最近搜索」下拉的交互逻辑：聚焦展开、输入时按关键字过滤（浏览器地址栏式交互）。
 * 首页搜索框与顶栏搜索框共用本 hook 与下方 SearchHistoryDropdown，避免两处实现分叉。
 */
export function useSearchHistory(input: string) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  /** 键盘高亮项下标，-1 表示未选中 */
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);

  const history = useQuery({
    queryKey: ['searchHistory'],
    queryFn: () => db.searchHistory.orderBy('timestamp').reverse().limit(HISTORY_LIMIT).toArray(),
  });

  const matches = useMemo(() => {
    const all = history.data ?? [];
    const keyword = input.trim().toLowerCase();
    return keyword ? all.filter((h) => h.text.toLowerCase().includes(keyword)) : all;
  }, [history.data, input]);

  // —— 搜索联想 ——
  // 遥控器/TV 端一个字一个字选太慢，手机上又常打错字，所以只要输入非空就补候选。
  // 中文走服务端豆瓣 suggest；拼音/首字母走服务端热榜拼音索引 + 本地已联想过的片名。
  const suggestQuery = input.trim();
  /**
   * 音乐索引同步：进听歌页才拉（走客户端自己的 fetch，自动带登录态与代理）。
   * 榜单接口与听歌页共用同一份服务端缓存，所以基本上不会多花一次请求。
   * 索引过期判据用 6 小时，失败静默——联想是锦上添花，不能因此报错或阻塞输入。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.pathname.startsWith('/music')) return;
    let cancelled = false;
    (async () => {
      const cache = await readMusicCache().catch(() => ({ songs: [], syncAt: 0 }));
      if (cancelled || Date.now() - cache.syncAt < 6 * 60 * 60 * 1000) return;
      try {
        const res = await fetch('/api/music/charts', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { charts?: { source?: string; key?: string }[] };
        const first = (data.charts ?? []).find((c) => c.source === 'netease' && c.key);
        if (!first?.key) return;
        const listRes = await fetch(`/api/music/playlists?id=${encodeURIComponent(first.key)}`, { cache: 'no-store' });
        if (!listRes.ok) return;
        const listData = (await listRes.json()) as { playlists?: { name?: string; artist?: string | string[] }[] };
        const songs = (listData.playlists ?? []).map((t) => ({
          name: t.name || '',
          artist: Array.isArray(t.artist) ? t.artist.join(' / ') : t.artist || '',
        }));
        if (!cancelled && songs.length > 0) await rememberMusic(songs);
      } catch {
        // 静默：联想索引失败不影响听歌
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * 音乐联想：影视库里没有的（歌名/歌手）在影视联想之后并排给出，一眼能分清。
   * 只用本地索引匹配、不额外打请求——索引由 /api/music/charts 落库，随榜单更新。
   */
  const musicSuggestions = useQuery({
    queryKey: ['musicSuggest', suggestQuery],
    enabled: suggestQuery.length >= 1,
    staleTime: 5 * 60 * 1000,
    queryFn: async (): Promise<MusicSuggestItem[]> => {
      // 拼音匹配放在 IndexedDB 查询里算，不把整份索引读进内存
      return findMusicIndex(suggestQuery, 3).catch(() => []);
    },
  });

  const suggestions = useQuery({
    queryKey: ['searchSuggest', suggestQuery],
    enabled: suggestQuery.length >= 1,
    staleTime: 5 * 60 * 1000,
    // 输错一个字就立刻重查，不用等停顿太久
    placeholderData: (prev) => prev,
    queryFn: async (): Promise<SuggestItem[]> => {
      const local = await readSuggestions(400);
      const wantPinyin = looksLikePinyin(suggestQuery);
      const localHit = wantPinyin
        ? local
            .map((e) => ({ e, score: pinyinScore(suggestQuery, e.q) }))
            .filter((x) => x.score >= 55)
            .sort((a, b) => b.score - a.score)
            .slice(0, 6)
            .map(({ e }) => ({ text: e.q, title: e.q, cover: e.cover, typeName: e.typeName, via: 'pinyin' as const }))
        : local
            .filter((e) => e.q.toLowerCase().includes(suggestQuery.toLowerCase()))
            .slice(0, 4)
            .map((e) => ({ text: e.q, title: e.q, cover: e.cover, typeName: e.typeName, via: 'pinyin' as const }));
      let remote: SuggestItem[] = [];
      try {
        const res = await fetch(`/api/search/suggest?q=${encodeURIComponent(suggestQuery)}`, { cache: 'no-store' });
        if (res.ok) {
          const data = (await res.json()) as { items?: SuggestItem[] };
          remote = data.items ?? [];
          rememberSuggestions(remote);
        }
      } catch (err) {
        diag('warn', 'search', '联想请求失败', { msg: err instanceof Error ? err.message : String(err) });
      }
      const seen = new Set<string>();
      const out: SuggestItem[] = [];
      for (const item of [...remote, ...localHit]) {
        if (!item.text || seen.has(item.text)) continue;
        seen.add(item.text);
        out.push(item);
        if (out.length >= 8) break;
      }
      return out;
    },
  });

  const suggestItems = useMemo(
    () => (suggestQuery && !matches.some((m) => m.text === suggestQuery) ? suggestions.data ?? [] : []),
    [suggestQuery, matches, suggestions.data]
  );

  const musicItems = useMemo(() => {
    if (!suggestQuery) return [];
    const taken = new Set(suggestItems.map((s) => s.title));
    return (musicSuggestions.data ?? []).filter((m) => !taken.has(m.title)).slice(0, 3);
  }, [suggestQuery, suggestItems, musicSuggestions.data]);

  /**
   * 联想是否还在路上。
   * 用户反馈「联想不明显」的真实观感来源：打完字到结果回来之间下拉是空的，
   * 看起来就像这个功能不存在。所以加载态也要把面板撑开并显示一行「正在联想…」。
   */
  const suggestLoading =
    suggestQuery.length >= 1 &&
    suggestItems.length === 0 &&
    musicItems.length === 0 &&
    (suggestions.isFetching || musicSuggestions.isFetching || suggestions.isPending);

  // 唯一命中项与输入内容完全一致时不展开：否则会盖住用户刚敲进去的内容
  const visible =
    open &&
    (matches.length > 0 || suggestItems.length > 0 || musicItems.length > 0 || suggestLoading) &&
    !(matches.length === 1 && matches[0].text === input.trim());

  // 点按下拉之外的任意位置收起
  useEffect(() => {
    if (!visible) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [visible]);

  const close = () => {
    setOpen(false);
    setActiveIndex(-1);
  };

  /** 记录一次搜索；顺带刷新下拉数据（历史也会在播放页被写入） */
  const record = (text: string) => {
    addSearchHistory(text)
      .then(() => history.refetch())
      .catch(() => {});
  };

  const remove = (text: string) => {
    setActiveIndex(-1);
    removeSearchHistory(text).then(() => history.refetch());
  };

  const clearAll = async () => {
    const snapshot = history.data ?? [];
    if (snapshot.length === 0) return;
    close();
    await clearSearchHistory();
    await history.refetch();
    // 轻量破坏性操作：给一次撤销机会，不打断式弹确认
    toast('已清空搜索记录', 'info', {
      action: {
        label: '撤销',
        onClick: () => {
          restoreSearchHistory(snapshot).then(() => history.refetch());
        },
      },
    });
  };

  const onFocus = () => {
    setOpen(true);
    history.refetch();
  };

  // 键盘上下键与 Enter 在两段列表之间连续移动：联想在前、历史在后
  const options = useMemo(
    () => [...suggestItems.map((s) => s.text), ...musicItems.map((m) => m.text), ...matches.map((m) => m.text)],
    [suggestItems, musicItems, matches]
  );

  const onKeyDown = (
    e: KeyboardEvent<HTMLInputElement>,
    onPick: (text: string) => void,
    onPickMusic?: (item: MusicSuggestItem) => void
  ) => {
    if (e.key === 'Escape') {
      close();
      return;
    }
    if (!visible) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (i <= 0 ? options.length - 1 : i - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0 && options[activeIndex]) {
      // 有高亮项时 Enter 采用该项，不再提交输入框原文
      e.preventDefault();
      applyActive(onPick, onPickMusic);
    }
  };

  /** 高亮项落在音乐候选段时按音乐处理（跳听歌页并播放），否则当影视关键词搜索 */
  function applyActive(onPick: (text: string) => void, onPickMusic?: (item: MusicSuggestItem) => void) {
    const mi = activeIndex - suggestItems.length;
    if (mi >= 0 && mi < musicItems.length && onPickMusic) {
      onPickMusic(musicItems[mi]);
      return;
    }
    const text = options[activeIndex];
    if (text) onPick(text);
  }

  return {
    visible,
    matches,
    suggestItems,
    musicItems,
    suggestLoading,
    suggestPending: suggestLoading,
    activeIndex,
    containerRef,
    close,
    record,
    remove,
    clearAll,
    onFocus,
    onKeyDown,
    /** 输入变化时清掉键盘高亮，避免指向已过滤掉的项 */
    resetActive: () => setActiveIndex(-1),
  };
}

/**
 * 最近搜索浮层：紧贴输入框下方，与输入框「拼成同一个面板」。
 * - 不留间隙、不画上边框、上角为直角：上圆角与上边框由输入框容器补齐，
 *   因此接缝处既不会出现缝隙，也不会出现双线；
 * - 外框取 accent 色，与输入框的聚焦边框同色，避免拼接处「上半蓝、下半灰」断色；
 * - 左右内边距与输入框文字（pl-4）对齐，使下拉文字与输入内容在同一条竖线上；
 * - 作为浮层不占文档流，出现/消失不会引起下方内容跳动。
 */
export function SearchHistoryDropdown({
  id,
  matches,
  suggestItems = [],
  suggestLoading = false,
  musicItems = [],
  onPickMusic,
  activeIndex,
  onPick,
  onRemove,
  onClearAll,
}: {
  /** 同时作为 listbox 的 id 前缀：外部输入框用 aria-controls 指向它 */
  id: string;
  matches: { text: string }[];
  /** 联想候选（片名），排在最近搜索之前 */
  suggestItems?: SuggestItem[];
  /** 联想还在路上：下拉里显示一行「正在联想…」，避免打完字面板空空如也 */
  suggestLoading?: boolean;
  /** 音乐联想（歌名/歌手），排在影视联想之后 */
  musicItems?: MusicSuggestItem[];
  /** 点音乐候选：跳听歌页并直接播放，不当作影视搜索词 */
  onPickMusic?: (item: MusicSuggestItem) => void;
  activeIndex: number;
  onPick: (text: string) => void;
  onRemove: (text: string) => void;
  onClearAll: () => void;
}) {
  const hasSuggest = suggestItems.length > 0 || musicItems.length > 0 || suggestLoading;
  return (
    <div
      className={cn(
        'absolute left-0 right-0 top-full z-40 overflow-hidden text-left',
        'rounded-b-xl border-x border-b border-accent bg-surface-raised shadow-2xl animate-fade-in'
      )}
    >
      {suggestItems.length > 0 && (
        <div className="flex items-center gap-1.5 pl-4 pr-2 py-2 border-b border-line text-xs text-faint">
          <Icon name="search" className="w-3.5 h-3.5" />
          猜你想找
        </div>
      )}
      <ul
        id={id}
        role="listbox"
        aria-label={hasSuggest ? '搜索联想' : '最近搜索'}
        className="max-h-[min(70vh,400px)] overflow-y-auto scrollbar-thin py-1"
      >
        {suggestLoading && (
          <li
            className="flex items-center gap-2 pl-4 pr-2 py-2.5 text-sm text-faint"
            role="presentation"
          >
            <span className="w-3.5 h-3.5 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden />
            正在联想…
          </li>
        )}
        {suggestItems.map((s, i) => (
          <li
            key={`suggest-${s.text}`}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === activeIndex}
            className={cn('flex items-center hover:bg-hover', i === activeIndex && 'bg-hover')}
          >
            <button
              type="button"
              className="flex-1 min-w-0 flex items-center gap-2.5 pl-4 pr-2 py-2 text-left text-sm text-content"
              onClick={() => onPick(s.text)}
            >
              {s.cover ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={s.cover} alt="" className="w-6 h-9 shrink-0 rounded object-cover bg-chip" loading="lazy" />
              ) : (
                <span className="w-6 h-9 shrink-0 rounded bg-chip" aria-hidden />
              )}
              <span className="min-w-0 truncate">{s.title}</span>
              {s.typeName === 'tv' && (
                <span className="shrink-0 text-[10px] px-1 py-0.5 rounded bg-chip text-faint">剧集</span>
              )}
            </button>
          </li>
        ))}
        {musicItems.length > 0 && (
          <li
            className={cn(
              'flex items-center gap-1.5 pl-4 pr-2 py-2 text-xs text-faint',
              // 上方没有影视联想时，这条自己撑起分隔线
              suggestItems.length === 0 ? 'border-b border-line' : 'border-t border-line'
            )}
            role="presentation"
          >
            <Icon name="bolt" className="w-3.5 h-3.5" />
            音乐
          </li>
        )}
        {musicItems.map((m, i) => {
          const idx = suggestItems.length + i;
          return (
            <li
              key={`music-${m.text}-${m.subtitle ?? ''}`}
              id={`${id}-${idx}`}
              role="option"
              aria-selected={idx === activeIndex}
              className={cn('flex items-center hover:bg-hover', idx === activeIndex && 'bg-hover')}
            >
              <button
                type="button"
                className="flex-1 min-w-0 flex items-center gap-2.5 pl-4 pr-2 py-2 text-left text-sm text-content"
                onClick={() => (onPickMusic ? onPickMusic(m) : onPick(m.text))}
              >
                <span className="w-6 h-9 shrink-0 rounded bg-chip grid place-items-center text-faint" aria-hidden>
                  <Icon name="bolt" className="w-3.5 h-3.5" />
                </span>
                <span className="min-w-0 flex flex-col">
                  <span className="truncate">{m.title}</span>
                  {m.subtitle && <span className="truncate text-xs text-faint">{m.subtitle}</span>}
                </span>
                <Icon name="chevronDown" className="w-3.5 h-3.5 shrink-0 -rotate-90 text-faint" />
              </button>
            </li>
          );
        })}
        {matches.length > 0 && (
          <li className="flex items-center justify-between pl-4 pr-2 py-1.5 border-t border-line text-xs text-faint" role="presentation">
            <span className="flex items-center gap-1.5">
              <Icon name="clock" className="w-3.5 h-3.5" />
              最近搜索
            </span>
            <button
              type="button"
              className="px-2 py-1 rounded-md text-xs text-faint hover:text-danger hover:bg-hover transition-colors"
              onClick={onClearAll}
            >
              清空
            </button>
          </li>
        )}
        {matches.map((h, i) => {
          const idx = suggestItems.length + musicItems.length + i;
          return (
            <li
              key={h.text}
              id={`${id}-${idx}`}
              role="option"
              aria-selected={idx === activeIndex}
              className={cn('flex items-center hover:bg-hover', idx === activeIndex && 'bg-hover')}
            >
              <button
                type="button"
                className="flex-1 min-w-0 pl-4 pr-2 py-2.5 text-left text-sm text-content truncate"
                onClick={() => onPick(h.text)}
              >
                {h.text}
              </button>
              <button
                type="button"
                className="shrink-0 p-1.5 mr-2 rounded-md text-faint hover:text-danger hover:bg-chip transition-colors"
                aria-label={`删除搜索记录 ${h.text}`}
                onClick={() => onRemove(h.text)}
              >
                <Icon name="close" className="w-3.5 h-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
