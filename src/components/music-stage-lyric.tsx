'use client';

/**
 * 歌词模式舞台（三模式之二）：页面内大歌词为主视觉（非全屏，与沉浸模式区分）。
 * 顶部紧凑封面条 + 中央大歌词 + 底部快捷切回标准/进入沉浸。
 */

import { useEffect, useState } from 'react';
import { trackCoverUrl } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { MusicLyricView, syncModeLabel } from '@/components/music-lyric';
import { SmartImage } from '@/components/smart-image';

export function MusicStageLyric() {
  const track = useMusicPlayer((s) => s.track);
  const currentTime = useMusicPlayer((s) => s.currentTime);
  const lyricSize = useMusicPlayer((s) => s.lyricSize);
  const lyricOffset = useMusicPlayer((s) => s.lyricOffset);
  const lyricBilingual = useMusicPlayer((s) => s.lyricBilingual);
  const setStageMode = useMusicPlayer((s) => s.setStageMode);
  const setFullscreen = useMusicPlayer((s) => s.setFullscreen);

  const [lrcText, setLrcText] = useState<string | null>(null);
  const [tlyricText, setTlyricText] = useState<string | null>(null);
  const [yrcText, setYrcText] = useState<string | null>(null);
  const [krcText, setKrcText] = useState<string | null>(null);
  const [lyricMode, setLyricMode] = useState<'word' | 'line' | 'plain'>('plain');

  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    import('@/lib/music/api-client')
      .then((m) => m.musicApi.lyric(track))
      .then((d) => {
        if (cancelled) return;
        setLrcText(d.lyric?.lrc ?? null);
        setTlyricText(d.lyric?.tlyric ?? null);
        setYrcText(d.lyric?.yrc ?? null);
        setKrcText(d.lyric?.krc ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setLrcText(null);
        setTlyricText(null);
        setYrcText(null);
        setKrcText(null);
      });
    return () => {
      cancelled = true;
    };
  }, [track]);

  if (!track) return null;
  const cover = trackCoverUrl(track);

  return (
    <section className="ms-stage-lyric music-stage mb-5 flex min-h-[60vh] flex-col rounded-2xl border border-line/60 bg-surface/30" aria-label="歌词模式">
      <div className="flex items-center gap-3 border-b border-line/60 px-4 py-2.5">
        <div className="h-10 w-10 shrink-0 overflow-hidden rounded-md bg-chip">
          {cover && <SmartImage url={cover} mode="proxy" alt={track.name} className="h-full w-full object-cover" />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{track.name}</p>
          <p className="truncate text-xs opacity-50">{track.artist.join(' / ')}</p>
        </div>
        <span className="ms-badge" data-tone={lyricMode === 'word' ? 'word' : undefined}>{syncModeLabel(lyricMode)}</span>
        <button type="button" data-tv-focusable className="ms-btn !px-2 !py-0.5" onClick={() => setStageMode('standard')} title="返回标准模式">
          标准
        </button>
        <button type="button" data-tv-focusable className="ms-btn !px-2 !py-0.5" onClick={() => setFullscreen(true)} title="进入沉浸模式">
          沉浸
        </button>
      </div>
      <div className="min-h-0 flex-1 px-4 py-3">
        <MusicLyricView
          lrc={lrcText}
          tlyric={tlyricText}
          yrc={yrcText}
          krc={krcText}
          position={currentTime}
          size={lyricSize}
          offsetMs={lyricOffset}
          bilingual={lyricBilingual}
          onMode={setLyricMode}
          className="h-full"
        />
      </div>
    </section>
  );
}
