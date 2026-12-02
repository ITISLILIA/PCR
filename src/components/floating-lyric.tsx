'use client';

/**
 * 桌面悬浮歌词（可置顶 / 可拖动 / 半透明独立小窗）。
 *
 * 显示当前歌名 + 歌手 + 与沉浸页一致的逐字/逐行歌词（复用 MusicLyricView，
 * 保证高亮语义完全相同）。仅在「有歌播放」且全局开关 floatingLyric 打开时显示。
 *
 * 歌词获取走 musicApi.lyric(track)，与 music-fullscreen.tsx 的 effect 同构：
 * 切歌重新拉取、卸载/切歌取消、错误不抛出只展示。播放状态直接订阅 useMusicPlayer。
 * 位置拖动写入 AppSettings.floatingLyricPosition（持久化，下次打开原样恢复）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { musicApi, MusicApiError } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useAppStore } from '@/lib/store';
import type { MusicLyric } from '@/lib/types';
import { MusicLyricView } from './music-lyric';
import './floating-lyric.css';

/** 默认窗口尺寸：桌面 320×260；手机上缩小，避免遮挡过多 */
const DESKTOP_W = 320;
const DESKTOP_H = 260;
const MOBILE_W = 232;
const MOBILE_H = 190;
const MARGIN = 12;

/** 默认右下角；手机上再抬高一点，给底部播放条让位 */
function defaultPosition(): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: 0, y: 0 };
  const w = window.innerWidth < 640 ? MOBILE_W : DESKTOP_W;
  const h = window.innerWidth < 640 ? MOBILE_H : DESKTOP_H;
  return {
    x: Math.max(MARGIN, window.innerWidth - w - MARGIN),
    y: Math.max(MARGIN, window.innerHeight - h - 88),
  };
}

function clampPosition(x: number, y: number, w: number, h: number) {
  const maxX = Math.max(MARGIN, window.innerWidth - w - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - h - MARGIN);
  return { x: Math.min(maxX, Math.max(MARGIN, x)), y: Math.min(maxY, Math.max(MARGIN, y)) };
}

export function FloatingLyric() {
  const enabled = useAppStore((s) => s.floatingLyric);
  const size = useAppStore((s) => s.floatingLyricSize);
  const opacity = useAppStore((s) => s.floatingLyricOpacity);
  const savedPosition = useAppStore((s) => s.floatingLyricPosition);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const track = useMusicPlayer((s) => s.track);
  const currentTime = useMusicPlayer((s) => s.currentTime);
  const playing = useMusicPlayer((s) => s.playing);

  const [lyric, setLyric] = useState<MusicLyric>({});
  const [lyricError, setLyricError] = useState<string | null>(null);
  const [lyricLoading, setLyricLoading] = useState(false);
  const [position, setPosition] = useState(() => savedPosition ?? defaultPosition());
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // 歌词：切歌时重新拉（逻辑对齐 music-fullscreen.tsx）
  useEffect(() => {
    if (!enabled || !track) return;
    let cancelled = false;
    setLyricLoading(true);
    setLyricError(null);
    musicApi
      .lyric(track)
      .then((d) => {
        if (cancelled) return;
        setLyric(d.lyric || {});
        setLyricError(d.error || null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLyricError(err instanceof MusicApiError ? err.message : '歌词加载失败');
      })
      .finally(() => {
        if (!cancelled) setLyricLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, track]);

  // 首次打开时恢复持久化位置；未拖动过则用默认右下角
  useEffect(() => {
    if (savedPosition) setPosition(savedPosition);
    else setPosition(defaultPosition());
  }, [savedPosition]);

  // 窗口尺寸变化 / 旋转屏幕时把窗口拉回可视区
  useEffect(() => {
    if (!enabled) return;
    const onResize = () => {
      const box = boxRef.current;
      const w = box?.offsetWidth ?? (window.innerWidth < 640 ? MOBILE_W : DESKTOP_W);
      const h = box?.offsetHeight ?? (window.innerWidth < 640 ? MOBILE_H : DESKTOP_H);
      setPosition((p) => clampPosition(p.x, p.y, w, h));
    };
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, [enabled]);

  // 拖动只由标题栏接管；歌词区仍能滚动/点击查看
  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || e.button !== 0) return;
      const box = boxRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      setDragging(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [enabled]
  );

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const box = boxRef.current;
    const w = box?.offsetWidth ?? DESKTOP_W;
    const h = box?.offsetHeight ?? DESKTOP_H;
    const next = clampPosition(e.clientX - drag.dx, e.clientY - drag.dy, w, h);
    setPosition(next);
  }, []);

  const endDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    // 松手即持久化，避免每次 pointermove 都写 localStorage
    updateSettings({ floatingLyricPosition: position });
  }, [position, updateSettings]);

  if (!enabled || !track) return null;

  const scale = Math.min(1.4, Math.max(0.8, size));
  const alpha = Math.min(0.95, Math.max(0.2, opacity));

  return (
    <div
      ref={boxRef}
      className="fl-lyric"
      data-dragging={dragging ? 'true' : undefined}
      style={{
        left: position.x,
        top: position.y,
        opacity: alpha,
        // 字号设置同时作用于歌词与标题区（--fl-scale 供 CSS 使用）
        ['--fl-scale' as string]: String(scale),
      }}
      role="dialog"
      aria-label="桌面悬浮歌词"
    >
      <div
        className="fl-lyric__head"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        title="拖动移动窗口"
      >
        <div className="fl-lyric__meta">
          <p className="fl-lyric__name">{track.name}</p>
          <p className="fl-lyric__artist">{track.artist.join(' / ') || '未知歌手'}</p>
        </div>
        <button
          type="button"
          className="fl-lyric__close"
          aria-label="关闭悬浮歌词"
          title="关闭悬浮歌词"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => updateSettings({ floatingLyric: false })}
        >
          ×
        </button>
      </div>
      <div className="fl-lyric__body">
        <MusicLyricView
          className="fl-lyric__view"
          lrc={lyric.lrc}
          tlyric={lyric.tlyric}
          yrc={lyric.yrc}
          krc={lyric.krc}
          position={currentTime}
          loading={lyricLoading}
          error={lyricError}
          scale={scale}
          // 与沉浸页一样跟随播放器真实播放头；native/webaudio 均由 MusicLyricView 内部处理
        />
        {!playing && !lyricLoading && <span className="fl-lyric__paused" title="已暂停">⏸</span>}
      </div>
    </div>
  );
}
