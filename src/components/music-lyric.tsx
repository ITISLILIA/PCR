'use client';

/**
 * LRC 歌词视图组件。
 *
 * - 逐行高亮 + 点击跳转（seek）；
 * - 自动跟随滚动，用户手动滚动后 4 秒内暂停跟随（否则读词时会被强行拽回）；
 * - 三档字号：normal / large / tv（TV 大屏「常显大字号」档位）；
 * - 翻译行以小字显示在主行下方；
 * - 无时间轴时降级为整段纯文本。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { findActiveLine, parseLyricPair, plainLyricLines } from '@/lib/music/lrc-parse';

export type LyricSize = 'normal' | 'large' | 'tv';

const SIZE_CLASS: Record<LyricSize, { line: string; active: string; gap: string }> = {
  normal: { line: 'text-sm', active: 'text-base', gap: 'space-y-2.5' },
  large: { line: 'text-base', active: 'text-xl', gap: 'space-y-3.5' },
  tv: { line: 'text-2xl xl:text-3xl', active: 'text-3xl xl:text-4xl', gap: 'space-y-5' },
};

export function MusicLyricView({
  lrc,
  tlyric,
  position,
  loading,
  error,
  size = 'normal',
  onSeek,
  className,
}: {
  lrc?: string | null;
  tlyric?: string | null;
  /** 当前播放位置（秒） */
  position: number;
  loading?: boolean;
  error?: string | null;
  size?: LyricSize;
  onSeek?: (seconds: number) => void;
  className?: string;
}) {
  const parsed = useMemo(() => parseLyricPair(lrc, tlyric), [lrc, tlyric]);
  const lines = useMemo(() => (parsed.lines.length > 0 ? parsed.lines : plainLyricLines(lrc)), [parsed.lines, lrc]);
  const active = findActiveLine(lines, position);
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLParagraphElement>(null);
  // 用户手动滚动后的静默期：期间不自动跟随
  const [followPaused, setFollowPaused] = useState(false);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pauseFollow = () => {
    setFollowPaused(true);
    if (resumeTimer.current) clearTimeout(resumeTimer.current);
    resumeTimer.current = setTimeout(() => setFollowPaused(false), 4000);
  };

  useEffect(() => () => { if (resumeTimer.current) clearTimeout(resumeTimer.current); }, []);

  useEffect(() => {
    if (followPaused) return;
    const el = activeRef.current;
    const box = listRef.current;
    if (!el || !box) return;
    // 用 scrollTop 手动居中，避免 scrollIntoView 把整个页面一起滚走
    const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [active, followPaused]);

  if (loading) {
    return (
      <div className={cn('flex items-center justify-center py-10 text-sm text-muted', className)}>歌词加载中…</div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className={cn('flex flex-col items-center justify-center gap-2 py-10 text-center', className)}>
        <p className="text-sm text-muted">{error || '暂无歌词'}</p>
        <p className="text-xs text-faint">试试换一个音源，或听听纯音乐</p>
      </div>
    );
  }

  const sizeClass = SIZE_CLASS[size];

  return (
    <div
      ref={listRef}
      className={cn('h-full overflow-y-auto scrollbar-thin px-2', sizeClass.gap, className)}
      onWheel={pauseFollow}
      onTouchMove={pauseFollow}
      aria-label="歌词"
    >
      {lines.map((line, i) => {
        const isActive = i === active;
        return (
          <p
            key={i + '-' + line.time}
            ref={isActive ? activeRef : undefined}
            className={cn(
              'cursor-pointer transition-colors duration-200 leading-relaxed text-center select-none',
              line.text ? '' : 'h-2',
              isActive ? cn('font-semibold text-accent', sizeClass.active) : cn('text-muted hover:text-content', sizeClass.line)
            )}
            onClick={() => {
              if (onSeek && line.time > 0) onSeek(line.time);
            }}
            title={line.time > 0 ? '点击从这里播放' : undefined}
          >
            {line.text || '\u00a0'}
            {line.translation && (
              <span className={cn('block mt-0.5', isActive ? 'text-accent/80' : 'text-faint', size === 'tv' ? 'text-xl xl:text-2xl' : 'text-xs')}>
                {line.translation}
              </span>
            )}
          </p>
        );
      })}
    </div>
  );
}
