'use client';

/**
 * 歌词浮层（重构版）：歌词开关、字号调节、双语、偏移校准、来源显示。
 *
 * 全部状态存 player-store（持久化到 localStorage），与沉浸模式共享同一份设置。
 */

import { useEffect, useMemo, useState } from 'react';
import { musicApi, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { parseSyncedLyric, type LyricSyncMode } from '@/lib/music/lrc-parse';
import type { MusicLyric } from '@/lib/types';
import { MusicLyricView, syncModeLabel, type LyricSize } from './music-lyric';
import { getPlayerHandle } from './music-player-actions';
import { ChevronUpIcon, ChevronDownIcon } from './music-icons';

export function MusicLyricPanel({ onClose, size }: { onClose: () => void; size?: LyricSize }) {
  const track = useMusicPlayer((s) => s.track);
  const position = useMusicPlayer((s) => s.currentTime);
  const lyricOn = useMusicPlayer((s) => s.lyricOn);
  const lyricSize = useMusicPlayer((s) => s.lyricSize);
  const lyricOffset = useMusicPlayer((s) => s.lyricOffset);
  const lyricBilingual = useMusicPlayer((s) => s.lyricBilingual);
  const setLyricOn = useMusicPlayer((s) => s.setLyricOn);
  const setLyricSize = useMusicPlayer((s) => s.setLyricSize);
  const setLyricOffset = useMusicPlayer((s) => s.setLyricOffset);
  const setLyricBilingual = useMusicPlayer((s) => s.setLyricBilingual);
  const [lyric, setLyric] = useState<MusicLyric>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<LyricSyncMode>('plain');

  const activeSize = size || lyricSize;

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

  // 实际同步能力：由解析器判定，UI 只做诚实展示
  const capability = useMemo(() => parseSyncedLyric(lyric.lrc, lyric.tlyric, lyric.yrc, lyric.krc), [lyric.lrc, lyric.tlyric, lyric.yrc, lyric.krc]);
  const source = track?.source ? String(track.source) : null;

  const nudgeOffset = (delta: number) => {
    setLyricOffset(Math.max(-5000, Math.min(5000, lyricOffset + delta)));
  };

  if (!lyricOn) {
    return (
      <div className="ms-panel music-stage max-w-6xl mx-auto mt-2 mb-1 px-3 py-2 flex items-center justify-between">
        <p className="text-xs opacity-60">歌词已关闭</p>
        <div className="flex items-center gap-2">
          <button type="button" className="ms-btn" data-tv-focusable onClick={() => setLyricOn(true)}>
            开启歌词
          </button>
          <button type="button" className="ms-btn" data-tv-focusable onClick={onClose}>
            收起
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ms-panel music-stage max-w-6xl mx-auto mt-2 mb-1">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-xs opacity-70">
            {track ? track.name + ' - ' + track.artist.join(' / ') : '歌词'}
          </p>
          <span className="ms-badge" data-tone={mode === 'word' ? 'word' : undefined}>
            {syncModeLabel(mode)}
          </span>
          {source && <span className="ms-badge">来源 {source}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {/* 字号调节 */}
          <select
            value={activeSize}
            aria-label="歌词字号"
            data-tv-focusable
            className="ms-btn !px-1.5 !py-0.5"
            onChange={(e) => setLyricSize(e.target.value as LyricSize)}
          >
            <option value="normal">标准</option>
            <option value="large">大字</option>
            <option value="tv">超大（电视）</option>
          </select>
          {/* 双语 */}
          <button
            type="button"
            data-tv-focusable
            className="ms-btn"
            data-active={lyricBilingual ? 'true' : undefined}
            onClick={() => setLyricBilingual(!lyricBilingual)}
            disabled={!capability.hasTranslation}
            title={capability.hasTranslation ? '显示/隐藏译文层' : '这首歌没有译文'}
          >
            双语
          </button>
          {/* 偏移校准 */}
          <div className="flex items-center gap-0.5">
            <button type="button" className="ms-btn ms-btn--icon" data-tv-focusable aria-label="歌词提前 200 毫秒" onClick={() => nudgeOffset(200)}>
              <ChevronUpIcon className="h-3.5 w-3.5" />
            </button>
            <span className="w-14 text-center text-[11px] tabular-nums opacity-70">{lyricOffset > 0 ? '+' : ''}{lyricOffset}ms</span>
            <button type="button" className="ms-btn ms-btn--icon" data-tv-focusable aria-label="歌词延后 200 毫秒" onClick={() => nudgeOffset(-200)}>
              <ChevronDownIcon className="h-3.5 w-3.5" />
            </button>
          </div>
          <button type="button" className="ms-btn" data-tv-focusable onClick={() => setLyricOn(false)}>
            关闭歌词
          </button>
          <button type="button" className="ms-btn" data-tv-focusable onClick={onClose}>
            收起
          </button>
        </div>
      </div>
      <div className="h-[38vh] min-h-[180px] px-2 py-2">
        <MusicLyricView
          lrc={lyric.lrc}
          tlyric={lyric.tlyric}
          yrc={lyric.yrc}
          krc={lyric.krc}
          position={position}
          loading={loading}
          error={error}
          size={activeSize}
          offsetMs={lyricOffset}
          bilingual={lyricBilingual}
          source={source}
          onMode={setMode}
          onSeek={(sec) => {
            // 走播放器句柄，保证与唯一 <audio> 同步
            getPlayerHandle()?.seek(sec);
          }}
          className="h-full"
        />
      </div>
    </div>
  );
}

export default MusicLyricPanel;
