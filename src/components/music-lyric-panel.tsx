'use client';

/**
 * 歌词浮层：贴在播放条上方的抽屉式面板。
 * 桌面/手机：宽度受限的浮卡；TV（大屏）：加宽并使用 tv 字号档。
 */

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { musicApi, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import type { MusicLyric } from '@/lib/types';
import { MusicLyricView, type LyricSize } from './music-lyric';

export function MusicLyricPanel({ onClose, size }: { onClose: () => void; size?: LyricSize }) {
  const track = useMusicPlayer((s) => s.track);
  const position = useMusicPlayer((s) => s.currentTime);
  const setTime = useMusicPlayer((s) => s.setTime);
  const [lyric, setLyric] = useState<MusicLyric>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState<LyricSize>(size || 'large');

  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    musicApi.lyric(track)
      .then((data) => {
        if (cancelled) return;
        setLyric(data.lyric || {});
        setError(data.error || null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof MusicApiError ? err.message : '歌词加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [track]);

  return (
    <div className="max-w-6xl mx-auto mt-2 mb-1 rounded-lg border border-line bg-card shadow-lg animate-slide-up">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-line">
        <p className="text-xs text-muted truncate">{track ? track.name + ' - ' + track.artist.join(' / ') : '歌词'}</p>
        <div className="flex items-center gap-1">
          <select
            value={fontSize}
            aria-label="歌词字号"
            data-tv-focusable
            className="bg-chip border border-line rounded-md text-xs px-1.5 py-1 text-muted"
            onChange={(e) => setFontSize(e.target.value as LyricSize)}
          >
            <option value="normal">标准</option>
            <option value="large">大字</option>
            <option value="tv">超大（电视）</option>
          </select>
          <button
            type="button"
            data-tv-focusable
            className="text-xs text-muted hover:text-content px-2 py-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={onClose}
          >
            收起
          </button>
        </div>
      </div>
      <div className="h-[38vh] min-h-[180px] py-3">
        <MusicLyricView
          lrc={lyric.lrc}
          tlyric={lyric.tlyric}
          position={position}
          loading={loading}
          error={error}
          size={fontSize}
          onSeek={(sec) => {
            const audio = document.querySelector<HTMLAudioElement>('audio[src]');
            if (audio) {
              audio.currentTime = sec;
              setTime(sec, audio.duration || 0);
            }
          }}
          className={cn('h-full')}
        />
      </div>
    </div>
  );
}
