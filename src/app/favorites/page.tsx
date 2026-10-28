'use client';

/**
 * 统一收藏夹：把收藏的「视频（电影/电视剧）/ 番剧 / 歌单」汇聚到一页，按分类浏览。
 * 数据全部走 IndexedDB（src/lib/db.ts 的 mediaFavorites），音乐歌单与歌曲收藏沿用各自表、在此聚合展示。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  listMediaFavorites,
  removeMediaFavorite,
  listMusicPlaylists,
  listMusicFavorites,
  type MediaFavoriteEntry,
  type MediaFavoriteKind,
  type MusicFavoriteEntry,
  type MusicPlaylistEntry,
} from '@/lib/db';
import { EmptyState, LoadingState } from '@/components/states';
import { useToast } from '@/components/toast';
import { cn, formatRelativeTime } from '@/lib/utils';

/* eslint-disable @next/next/no-img-element */

type FavTab = 'all' | 'video' | 'anime' | 'playlist';

const TABS: { key: FavTab; label: string; hint?: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '影视', hint: '电影 / 电视剧' },
  { key: 'anime', label: '番剧' },
  { key: 'playlist', label: '音乐', hint: '歌单 / 歌曲' },
];

const KIND_LABEL: Record<MediaFavoriteKind, string> = {
  video: '影视',
  anime: '番剧',
  playlist: '歌单',
};

function kindToTab(kind: MediaFavoriteKind): Exclude<FavTab, 'all'> {
  return kind === 'video' ? 'video' : kind === 'anime' ? 'anime' : 'playlist';
}

export default function FavoritesPage() {
  const [tab, setTab] = useState<FavTab>('all');
  const [loading, setLoading] = useState(true);
  const [media, setMedia] = useState<MediaFavoriteEntry[]>([]);
  const [playlists, setPlaylists] = useState<MusicPlaylistEntry[]>([]);
  const [songs, setSongs] = useState<MusicFavoriteEntry[]>([]);
  const router = useRouter();
  const { toast } = useToast();

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [m, pl, sg] = await Promise.all([
        listMediaFavorites(),
        listMusicPlaylists(),
        listMusicFavorites(),
      ]);
      setMedia(m);
      setPlaylists(pl);
      setSongs(sg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 各分类计数（用于标签角标）
  const counts = useMemo(() => {
    const c = { all: media.length + playlists.length + songs.length, video: 0, anime: 0, playlist: playlists.length + songs.length };
    for (const m of media) {
      if (m.kind === 'video') c.video += 1;
      else if (m.kind === 'anime') c.anime += 1;
    }
    return c;
  }, [media, playlists, songs]);

  const shownMedia = useMemo(() => (tab === 'all' ? media : media.filter((m) => kindToTab(m.kind) === tab)), [media, tab]);

  const openMedia = (m: MediaFavoriteEntry) => {
    if (m.kind === 'video') {
      const sp = new URLSearchParams({ source: m.sourceKey, id: m.targetId, title: m.title });
      if (m.url) sp.set('url', m.url);
      router.push('/watch?' + sp.toString());
    } else if (m.kind === 'anime') {
      const sp = new URLSearchParams({ source: m.sourceKey });
      if (m.url) sp.set('url', m.url);
      sp.set('title', m.title);
      router.push('/anime/play?' + sp.toString());
    }
  };

  const remove = async (m: MediaFavoriteEntry) => {
    await removeMediaFavorite(m.kind, m.sourceKey, m.targetId);
    await reload();
    toast('已取消收藏', 'success');
  };

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6">
      <header className="mb-5">
        <h1 className="text-2xl font-semibold tracking-tight">我的收藏</h1>
        <p className="text-sm text-faint mt-1">影视、番剧与音乐收藏都在这里，按分类快速找到想看的</p>
      </header>

      <div className="flex flex-wrap gap-2 mb-5">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            data-tv-focusable
            onClick={() => setTab(t.key)}
            className={cn(
              'px-3 h-9 rounded-full text-sm border transition-colors',
              tab === t.key
                ? 'bg-accent text-bg border-accent'
                : 'bg-surface text-muted border-line hover:text-content hover:border-accent/40'
            )}
          >
            {t.label}
            <span className={cn('ml-1.5 text-xs', tab === t.key ? 'opacity-80' : 'text-faint')}>
              {counts[t.key]}
            </span>
          </button>
        ))}
      </div>

      {loading ? (
        <LoadingState label="加载收藏…" />
      ) : (
        <div className="space-y-8">
          {(tab === 'all' || tab === 'video' || tab === 'anime') && (
            <section>
              {(tab === 'all' || tab === 'video') && (
                <MediaSection
                  title="影视"
                  hint="收藏的电影 / 电视剧"
                  items={shownMedia.filter((m) => m.kind === 'video')}
                  onOpen={openMedia}
                  onRemove={remove}
                />
              )}
              {(tab === 'all' || tab === 'anime') && (
                <MediaSection
                  title="番剧"
                  hint="收藏的番剧"
                  items={shownMedia.filter((m) => m.kind === 'anime')}
                  onOpen={openMedia}
                  onRemove={remove}
                  className={tab === 'all' ? 'mt-8' : ''}
                />
              )}
            </section>
          )}

          {(tab === 'all' || tab === 'playlist') && (
            <section className={tab === 'all' ? 'mt-8' : ''}>
              <MusicSection playlists={playlists} songs={songs} />
            </section>
          )}
        </div>
      )}
    </main>
  );
}

function SectionHead({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex items-baseline gap-2 mb-3">
      <h2 className="text-lg font-medium">{title}</h2>
      {hint && <span className="text-xs text-faint">{hint}</span>}
    </div>
  );
}

function MediaSection({
  title,
  hint,
  items,
  onOpen,
  onRemove,
  className,
}: {
  title: string;
  hint?: string;
  items: MediaFavoriteEntry[];
  onOpen: (m: MediaFavoriteEntry) => void;
  onRemove: (m: MediaFavoriteEntry) => void;
  className?: string;
}) {
  return (
    <div className={className}>
      <SectionHead title={title} hint={hint} />
      {items.length === 0 ? (
        <EmptyState
          icon="link"
          title={`还没有收藏的${title}`}
          description="在详情页点击收藏，之后就能在这里快速找到"
        />
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {items.map((m) => (
            <div
              key={m.id}
              className="group card overflow-hidden hover:shadow-lg transition-shadow"
            >
              <button
                type="button"
                data-tv-focusable
                className="block w-full text-left"
                onClick={() => onOpen(m)}
              >
                <div className="aspect-[2/3] bg-surface-2 overflow-hidden">
                  {m.cover ? (
                    <img src={m.cover} alt={m.title} className="w-full h-full object-cover" loading="lazy" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-faint text-xs">暂无封面</div>
                  )}
                </div>
                <div className="p-2">
                  <p className="text-sm text-content truncate" title={m.title}>
                    {m.title}
                  </p>
                  <p className="text-xs text-faint truncate mt-0.5">
                    {m.subtitle || KIND_LABEL[m.kind]}
                  </p>
                </div>
              </button>
              <div className="flex items-center justify-between px-2 pb-2">
                <span className="text-xs text-faint">{formatRelativeTime(m.timestamp)}</span>
                <button
                  type="button"
                  data-tv-focusable
                  aria-label="取消收藏"
                  className="p-1 rounded text-faint hover:text-danger opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                  onClick={() => onRemove(m)}
                >
                  <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MusicSection({ playlists, songs }: { playlists: MusicPlaylistEntry[]; songs: MusicFavoriteEntry[] }) {
  return (
    <div>
      <SectionHead title="音乐" hint="收藏的歌单与歌曲" />
      {playlists.length === 0 && songs.length === 0 ? (
        <EmptyState
          icon="link"
          title="还没有音乐收藏"
          description="在听歌页收藏歌曲或创建歌单，之后就能在这里找到"
        />
      ) : (
        <div className="space-y-6">
          {playlists.length > 0 && (
            <div>
              <h3 className="text-sm text-muted mb-2">我的歌单</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {playlists.map((pl) => (
                  <Link
                    key={pl.id}
                    href="/music"
                    data-tv-focusable
                    className="card p-3 hover:shadow-lg transition-shadow"
                  >
                    <div className="aspect-square rounded bg-surface-2 mb-2 overflow-hidden">
                      {pl.cover ? (
                        <img src={pl.cover} alt={pl.name} className="w-full h-full object-cover" loading="lazy" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-faint text-xs">歌单</div>
                      )}
                    </div>
                    <p className="text-sm text-content truncate" title={pl.name}>
                      {pl.name}
                    </p>
                    <p className="text-xs text-faint mt-0.5">{pl.tracks.length} 首</p>
                  </Link>
                ))}
              </div>
            </div>
          )}
          {songs.length > 0 && (
            <div>
              <h3 className="text-sm text-muted mb-2">收藏的歌曲</h3>
              <ul className="divide-y divide-line">
                {songs.slice(0, 30).map((s) => (
                  <li key={s.id} className="flex items-center gap-3 py-2">
                    <div className="w-10 h-10 rounded bg-surface-2 overflow-hidden shrink-0">
                      {s.picId ? (
                        <img src={s.picId} alt={s.name} className="w-full h-full object-cover" loading="lazy" />
                      ) : null}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-content truncate">{s.name}</p>
                      <p className="text-xs text-faint truncate">{s.artist.join(' / ')}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
