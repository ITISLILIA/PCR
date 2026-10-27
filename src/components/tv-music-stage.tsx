'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { parseLyricPair, findActiveLine, type LrcLine } from '@/lib/music/lrc-parse';
import { musicApi, trackCoverUrl, coverProxyUrl } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useMusicPlayerActions } from '@/components/music-player-actions';
import type { MusicLyric } from '@/lib/types';
import { lyricScrollTopFor } from '@/lib/tv-focus';
import { cn } from '@/lib/utils';

/**
 * 听歌页的 TV 大屏舞台：**大封面 + 常显滚动歌词 + 遥控可点的大按钮**。
 * 只在电视视口下由 /music 页面渲染（普通浏览器/手机不加载本组件）。
 *
 * 布局：宽屏（>=1280px）左侧封面/信息、右侧歌词常显；窄屏上下堆叠。
 * 遥控：所有按钮带 data-tv-focusable，方向键可聚焦，OK 触发；歌词行可聚焦，OK 跳转到该句。
 */
/** 收听中/暂停时都展示的大屏舞台；没有曲目时缩成引导卡片，避免电视首屏被空封面占满 */
export function TvMusicStage() {
  const track = useMusicPlayer((s) => s.track);
  const position = useMusicPlayer((s) => s.currentTime);
  const duration = useMusicPlayer((s) => s.duration);
  const playing = useMusicPlayer((s) => s.playing);
  const buffering = useMusicPlayer((s) => s.buffering);
  const error = useMusicPlayer((s) => s.error);
  const toggle = useMusicPlayer((s) => s.toggle);
  const actions = useMusicPlayerActions();
  const seek = actions.seek;

  const [lyricLines, setLyricLines] = useState<LrcLine[]>([]);
  const [lyricNote, setLyricNote] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // 换歌即拉歌词（失败只提示，不阻断播放）
  useEffect(() => {
    if (!track) {
      setLyricLines([]);
      setLyricNote(null);
      return;
    }
    let cancelled = false;
    setLyricNote(null);
    musicApi
      .lyric(track)
      .then((data: { lyric: MusicLyric; error?: string }) => {
        if (cancelled) return;
        const parsed = parseLyricPair(data.lyric?.lrc, data.lyric?.tlyric);
        setLyricLines(parsed.lines ?? []);
        if (!(parsed.lines ?? []).length) setLyricNote(data.error || '该曲目暂无歌词');
      })
      .catch(() => {
        if (!cancelled) setLyricNote('歌词加载失败（不影响播放）');
      });
    return () => {
      cancelled = true;
    };
  }, [track]);

  const activeLine = useMemo(() => findActiveLine(lyricLines, position), [lyricLines, position]);

  // 当前行自动滚到容器上 1/3 处
  useEffect(() => {
    const box = boxRef.current;
    if (!box || activeLine < 0) return;
    const el = box.querySelector<HTMLElement>('[data-line="' + activeLine + '"]');
    if (!el) return;
    const target = lyricScrollTopFor({ scrollTop: box.scrollTop, clientHeight: box.clientHeight }, el.offsetTop, el.offsetHeight);
    box.scrollTo({ top: target, behavior: 'smooth' });
  }, [activeLine]);

  const coverUrl = trackCoverUrl(track) ?? useMusicPlayer.getState().cover ?? undefined;
  const cover = coverUrl ? coverProxyUrl(coverUrl) ?? coverUrl : undefined;
  const progress = duration > 0 ? Math.min(1, position / duration) : 0;

  return (
    <section
      aria-label="电视听歌舞台"
      className="rounded-2xl border border-line bg-card p-6 xl:p-8 grid grid-cols-1 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-8"
    >
      <div className="flex flex-col items-center text-center min-w-0">
        <div className="w-full max-w-[20rem] aspect-square rounded-2xl overflow-hidden bg-chip shadow-2xl">
          {cover ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={cover} alt="" className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-6xl text-faint">♪</div>
          )}
        </div>
        <h2 className="mt-5 text-2xl font-bold text-content truncate max-w-full">{track?.name ?? '还没有在播放的歌曲'}</h2>
        <p className="text-base text-muted truncate max-w-full">{track ? track.artist.join(' / ') : '在下方大屏歌单里选一首吧'}</p>
        {track?.album ? <p className="text-sm text-faint truncate max-w-full">{track.album}</p> : null}
        {error ? <p className="text-sm text-danger mt-1">{error}</p> : null}

        <div className="w-full mt-4">
          <div className="h-1.5 rounded-full bg-chip overflow-hidden">
            <div className="h-full bg-accent transition-[width] duration-300" style={{ width: (progress * 100).toFixed(2) + '%' }} />
          </div>
          <div className="flex justify-between text-xs text-faint mt-1 font-mono tabular-nums">
            <span>{fmt(position)}</span>
            <span>{fmt(duration)}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3 mt-5">
          <BigButton label="上一首" onClick={() => actions.prev()}>⏮</BigButton>
          <BigButton label={playing ? '暂停' : '播放'} primary onClick={toggle}>{buffering ? '…' : playing ? '⏸' : '▶'}</BigButton>
          <BigButton label="下一首" onClick={() => actions.next()}>⏭</BigButton>
          <BigButton label="快退 10 秒" onClick={() => seek(Math.max(0, position - 10))}>-10s</BigButton>
          <BigButton label="快进 10 秒" onClick={() => seek(Math.min(duration || 0, position + 10))}>+10s</BigButton>
        </div>
        <p className="text-xs text-faint mt-4">遥控：◀ ▶ 移动焦点 · OK 播放/暂停 · 歌词行 OK 跳句</p>
      </div>

      <div
        ref={boxRef}
        role="list"
        aria-label="歌词"
        className="relative h-[20rem] xl:h-[28rem] overflow-y-auto rounded-xl bg-surface px-4 py-10 scrollbar-thin"
      >
        {lyricLines.length === 0 ? (
          <p className="text-center text-muted mt-24">{lyricNote ?? '正在加载歌词…'}</p>
        ) : (
          <div className="space-y-3">
            {lyricLines.map((line, i) => (
              <button
                key={line.time + '-' + i}
                type="button"
                role="listitem"
                data-line={i}
                data-tv-focusable
                onClick={() => seek(line.time)}
                className={cn(
                  'block w-full text-center leading-relaxed transition-all duration-200 rounded-lg px-2 py-1',
                  i === activeLine ? 'text-accent text-2xl font-semibold' : 'text-muted text-lg opacity-70'
                )}
              >
                {line.text || '·'}
                {line.translation ? <span className="block text-sm text-faint mt-0.5">{line.translation}</span> : null}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function BigButton({ label, onClick, primary, children }: { label: string; onClick: () => void; primary?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      data-tv-focusable
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'inline-flex items-center justify-center rounded-full transition-colors font-medium',
        primary ? 'w-16 h-16 text-2xl bg-accent text-on-accent hover:bg-accent-hover' : 'min-w-[3.5rem] h-12 px-4 text-base bg-chip text-content border border-line hover:bg-hover'
      )}
    >
      {children}
    </button>
  );
}

function fmt(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  return String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

export default TvMusicStage;