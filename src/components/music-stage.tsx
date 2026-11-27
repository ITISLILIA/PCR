'use client';

/**
 * 标准模式舞台：中央大型专辑封面 + 右侧队列/歌词预览。
 *
 * 封面切换：背景主色平滑过渡，旧封面向左淡出、新封面从右进入（500–900ms）；
 * 封面尺寸 / 视觉中心 / 文字布局锁定，切换时不许布局跳动。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import { trackCoverUrl } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { MusicLyricView, syncModeLabel } from '@/components/music-lyric';
import { SmartImage } from '@/components/smart-image';
import { MusicNoteIcon } from '@/components/music-icons';

/** 封面切换动画时长（ms）：500–900ms 区间 */
const SWAP_MS = 700;

export function MusicStage() {
  const track = useMusicPlayer((s) => s.track);
  const currentTime = useMusicPlayer((s) => s.currentTime);
  const lyricOn = useMusicPlayer((s) => s.lyricOn);
  const lyricSize = useMusicPlayer((s) => s.lyricSize);
  const lyricOffset = useMusicPlayer((s) => s.lyricOffset);
  const lyricBilingual = useMusicPlayer((s) => s.lyricBilingual);
  const queue = useMusicPlayer((s) => s.queue);
  const index = useMusicPlayer((s) => s.index);
  const jumpTo = useMusicPlayer((s) => s.jumpTo);
  const setFullscreen = useMusicPlayer((s) => s.setFullscreen);
  const stageMode = useMusicPlayer((s) => s.stageMode);
  const setStageMode = useMusicPlayer((s) => s.setStageMode);
  const cover = trackCoverUrl(track ?? undefined);

  // 双缓冲封面：切换时旧图淡出、新图进入，容器尺寸恒定所以布局不跳
  const [prevCover, setPrevCover] = useState<string | null>(null);
  const [swapping, setSwapping] = useState(false);
  const prevTrackId = useRef<string>('');
  const prevCoverRef = useRef<string | null>(null);
  const swapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trackId = track ? track.source + '::' + track.id : '';

  useEffect(() => {
    if (trackId === prevTrackId.current) return;
    const before = prevCoverRef.current;
    if (before && cover && before !== cover) {
      setPrevCover(before);
      setSwapping(true);
      if (swapTimer.current) clearTimeout(swapTimer.current);
      swapTimer.current = setTimeout(() => {
        setSwapping(false);
        setPrevCover(null);
      }, SWAP_MS);
    }
    prevTrackId.current = trackId;
    prevCoverRef.current = cover ?? null;
  }, [trackId, cover]);

  useEffect(() => () => { if (swapTimer.current) clearTimeout(swapTimer.current); }, []);

  // 歌词预览（标准模式右侧）：与沉浸模式共用一份解析与设置
  const [lrcText, setLrcText] = useState<string | null>(null);
  const [tlyricText, setTlyricText] = useState<string | null>(null);
  const [yrcText, setYrcText] = useState<string | null>(null);
  const [krcText, setKrcText] = useState<string | null>(null);
  const [lyricMode, setLyricMode] = useState<'word' | 'line' | 'plain'>('plain');

  useEffect(() => {
    if (!track || !lyricOn) return;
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
  }, [track, lyricOn]);

  const upcoming = useMemo(() => {
    if (index < 0) return [];
    return queue.slice(index + 1, index + 6).map((q, i) => ({ key: q.key, track: q.track, at: index + 1 + i }));
  }, [queue, index]);

  if (!track) return null;

  return (
    <section className="ms-stage music-stage mb-5" aria-label="正在播放">
      {/* 左：中央大型封面 */}
      <div className="ms-cover-wrap">
        <div className="ms-cover-swap">
          {swapping && prevCover && (
            <div className="ms-cover-layer ms-cover-layer--out" aria-hidden="true">
              <SmartImage url={prevCover} mode="proxy" alt="" className="ms-cover-img" loading="eager" />
            </div>
          )}
          <div className={cn(swapping && 'ms-cover-layer ms-cover-layer--in')}>
            {cover ? (
              <SmartImage url={cover} mode="proxy" alt={track.name} className="ms-cover-img" loading="eager" />
            ) : (
              <div className="flex h-full w-full items-center justify-center">
                <MusicNoteIcon className="h-16 w-16 opacity-25" />
              </div>
            )}
          </div>
        </div>
        {/* 材质反射倒影 */}
        {cover && (
          <div className="ms-cover-reflect" aria-hidden="true">
            <SmartImage url={cover} mode="proxy" alt="" loading="lazy" />
          </div>
        )}
        <div className="px-2 text-center">
          <h2 className="truncate text-lg font-semibold">{track.name}</h2>
          <p className="truncate text-sm opacity-60">{track.artist.join(' / ')}</p>
          {track.album && <p className="truncate text-xs opacity-40">{track.album}</p>}
        </div>
      </div>

      {/* 右：歌词预览 + 队列 */}
      <div className="flex min-h-0 flex-col gap-3">
        {lyricOn && (
          <div className="ms-panel flex min-h-[200px] flex-1 flex-col">
            <div className="flex items-center justify-between px-3 py-1.5">
              <span className="text-xs opacity-60">歌词预览</span>
              <span className="ms-badge" data-tone={lyricMode === 'word' ? 'word' : undefined}>
                {syncModeLabel(lyricMode)}
              </span>
            </div>
            <div className="min-h-0 flex-1 px-2 pb-2">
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
          </div>
        )}

        <div className="ms-panel">
          <div className="flex items-center justify-between px-3 py-1.5">
            <span className="text-xs opacity-60">接下来播放（{upcoming.length}）</span>
            <div className="flex items-center gap-1.5">
              {stageMode !== 'lyric' && (
                <button type="button" data-tv-focusable className="ms-btn !px-2 !py-0.5" onClick={() => setStageMode('lyric')}>
                  歌词模式
                </button>
              )}
              <button type="button" data-tv-focusable className="ms-btn !px-2 !py-0.5" onClick={() => setFullscreen(true)}>
                沉浸模式
              </button>
            </div>
          </div>
          <ul className="max-h-40 overflow-y-auto scrollbar-thin px-1 pb-1">
            {upcoming.length === 0 && <li className="px-2 py-3 text-center text-xs opacity-50">队列已播完</li>}
            {upcoming.map((u) => (
              <li key={u.key}>
                <button
                  type="button"
                  data-tv-focusable
                  onClick={() => jumpTo(u.at)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-white/5"
                >
                  <span className="truncate">{u.track.name}</span>
                  <span className="ml-auto shrink-0 tabular-nums opacity-50">{formatTime(u.track.duration)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}


export default MusicStage;
