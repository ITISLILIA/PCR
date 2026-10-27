'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  filterDanmaku,
  indexDanmakuBySecond,
  mergeDuplicateDanmakus,
  type DanmakuMode,
} from '@/lib/anime/danmaku-parse';
import { fetchDanmaku } from '@/lib/anime/api-client';
import { isLowPerformanceDevice } from '@/lib/anime/enhance';
import type { DanmakuItem } from '@/lib/types';
import { cn } from '@/lib/utils';

export interface DanmakuSettings {
  enabled: boolean;
  opacity: number;
  /** 滚动速度倍率：1 为标准，>1 更快 */
  speed: number;
  fontSize: number;
  /** 屏蔽词（逗号/换行分隔） */
  blockedText: string;
  /** 是否显示顶部/底部固定弹幕 */
  showFixed: boolean;
}

export const DEFAULT_DANMAKU_SETTINGS: DanmakuSettings = {
  enabled: false,
  opacity: 0.9,
  speed: 1,
  fontSize: 22,
  blockedText: '剧透,透剧,spoil',
  showFixed: true,
};

const STORAGE_KEY = 'libretv.anime.danmaku';

export function loadDanmakuSettings(): DanmakuSettings {
  if (typeof window === 'undefined') return DEFAULT_DANMAKU_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_DANMAKU_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<DanmakuSettings>;
    return { ...DEFAULT_DANMAKU_SETTINGS, ...parsed, enabled: Boolean(parsed.enabled) };
  } catch {
    return DEFAULT_DANMAKU_SETTINGS;
  }
}

export function saveDanmakuSettings(settings: DanmakuSettings): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* 隐私模式下写不进去，忽略 */
  }
}

interface ActiveItem {
  id: number;
  text: string;
  color: string;
  mode: DanmakuMode;
  /** 进入时间（毫秒） */
  startedAt: number;
  /** 行号（避免重叠） */
  lane: number;
  /** 像素宽度（用于滚动定位） */
  width: number;
}

export interface AnimeDanmakuLayerProps {
  title: string;
  episode: string;
  /** 当前播放位置（秒） */
  currentTime: number;
  /** 播放器是否在播放；暂停时弹幕不推进 */
  playing: boolean;
  /** 播放器可视区域，用来限制弹幕范围 */
  className?: string;
  settings: DanmakuSettings;
  onSettingsChange: (patch: Partial<DanmakuSettings>) => void;
  /** 弹幕源提示（例如未配置弹幕库），展示在面板里 */
  onStatus?: (message: string | null) => void;
}

/**
 * 弹幕层：绝对定位覆盖在 <video> 之上，pointer-events-none。
 *
 * 用 DOM 而不是 canvas 渲染：弹幕量级（数千条）下 DOM 足够，
 * 且能直接复用 CSS 字体与描边，TV 端遥控器也不用关心命中测试。
 */
export function AnimeDanmakuLayer({
  title,
  episode,
  currentTime,
  playing,
  className,
  settings,
  onSettingsChange,
  onStatus,
}: AnimeDanmakuLayerProps) {
  const [items, setItems] = useState<DanmakuItem[]>([]);
  const [active, setActive] = useState<ActiveItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const activeRef = useRef<ActiveItem[]>([]);
  const lastTimeRef = useRef(0);
  const idRef = useRef(0);
  const lowPerf = useRef(false);

  useEffect(() => {
    lowPerf.current = isLowPerformanceDevice();
  }, []);

  // 拉取弹幕（换番/换集重新请求）
  useEffect(() => {
    if (!settings.enabled || !title) {
      setItems([]);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchDanmaku(title, episode, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setItems(result.items);
        setError(result.error ?? null);
        onStatus?.(result.error ?? null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : '弹幕加载失败';
        setError(message);
        onStatus?.(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // onStatus 是稳定回调，不参与依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.enabled, title, episode]);

  const prepared = useMemo(() => {
    const blocked = settings.blockedText.split(/[,，\n]/).map((word) => word.trim()).filter(Boolean);
    const merged = mergeDuplicateDanmakus(filterDanmaku(items, blocked), { windowSeconds: 10 });
    return settings.showFixed ? merged : merged.filter((item) => (item.mode ?? 'scroll') === 'scroll');
  }, [items, settings.blockedText, settings.showFixed]);

  const buckets = useMemo(() => indexDanmakuBySecond(prepared), [prepared]);

  // 播放推进：把当前秒的弹幕推入活动列表
  useEffect(() => {
    if (!settings.enabled) {
      activeRef.current = [];
      setActive([]);
      return;
    }
    const prev = lastTimeRef.current;
    lastTimeRef.current = currentTime;
    // 拖动进度条（跳变超过 3 秒）时清空，避免一次性倾泻
    if (Math.abs(currentTime - prev) > 3) {
      activeRef.current = [];
      setActive([]);
      return;
    }
    if (!playing) return;
    const second = Math.floor(currentTime);
    const bucket = buckets.get(second);
    if (!bucket?.length) return;
    const lanes = lowPerf.current ? 6 : 12;
    let laneIndex = activeRef.current.length;
    const next = [...activeRef.current];
    for (const item of bucket) {
      // 同一秒内已经出现过的不重复推
      if (next.some((entry) => entry.text === item.text && Math.abs(item.time - (entry.startedAt / 1000 - item.time)) < 0.01)) continue;
      next.push({
        id: ++idRef.current,
        text: item.text,
        color: item.color ?? '#ffffff',
        mode: item.mode ?? 'scroll',
        startedAt: performance.now(),
        lane: laneIndex++ % lanes,
        width: item.text.length * settings.fontSize * 0.95,
      });
    }
    activeRef.current = next;
    setActive(next);
  }, [currentTime, playing, buckets, settings.enabled, settings.fontSize]);

  // 清理过期弹幕（滚动 9 秒，固定 5 秒）
  useEffect(() => {
    if (!settings.enabled || !active.length) return;
    const timer = window.setInterval(() => {
      const now = performance.now();
      const next = activeRef.current.filter((item) => now - item.startedAt < (item.mode === 'scroll' ? 9000 : 5000));
      if (next.length !== activeRef.current.length) {
        activeRef.current = next;
        setActive(next);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [settings.enabled, active.length]);

  const toggle = useCallback(() => {
    onSettingsChange({ enabled: !settings.enabled });
  }, [onSettingsChange, settings.enabled]);

  return (
    <>
      <div
        className={cn('pointer-events-none absolute inset-0 z-10 overflow-hidden select-none', className)}
        aria-hidden={!settings.enabled}
        data-danmaku-layer
      >
        {active.map((item) => {
          const top = item.mode === 'top' ? 8 + item.lane * 30 : item.mode === 'bottom' ? undefined : 8 + item.lane * 8;
          const duration = (item.mode === 'scroll' ? 9 : 5) / Math.max(0.3, settings.speed);
          const style: React.CSSProperties =
            item.mode === 'bottom'
              ? { bottom: 8 + item.lane * 30 }
              : item.mode === 'top'
                ? { top }
                : { top: top ?? 8 };
          return (
            <span
              key={item.id}
              className={cn(
                'absolute whitespace-nowrap font-medium',
                item.mode === 'scroll' ? '' : 'left-1/2 -translate-x-1/2',
              )}
              style={{
                ...style,
                color: item.color,
                fontSize: settings.fontSize,
                opacity: settings.opacity,
                textShadow: '0 0 3px rgba(0,0,0,.9), 0 0 1px rgba(0,0,0,.9)',
                animation:
                  item.mode === 'scroll'
                    ? 'anime-danmaku-scroll ' + duration + 's linear forwards'
                    : undefined,
                ['--danmaku-width' as string]: item.width + 'px',
                ['--danmaku-duration' as string]: duration + 's',
                animationDelay: '0s',
              }}
            >
              {item.text}
            </span>
          );
        })}
      </div>

      {/* 控制区：一键关闭 + 详细设置 */}
      <div className="pointer-events-auto absolute right-3 top-3 z-20 flex flex-col items-end gap-1 text-xs">
        <div className="flex gap-1">
          <button
            type="button"
            data-tv-focusable
            onClick={toggle}
            className={cn(
              'rounded-full border px-3 py-1 backdrop-blur transition-colors',
              settings.enabled ? 'border-accent/60 bg-accent/20 text-accent' : 'border-line/60 bg-black/45 text-white/80',
            )}
            title="弹幕开关"
          >
            弹幕 {settings.enabled ? '开' : '关'}
          </button>
          <button
            type="button"
            data-tv-focusable
            onClick={() => setPanelOpen((open) => !open)}
            className="rounded-full border border-line/60 bg-black/45 px-2 py-1 text-white/75 backdrop-blur"
            title="弹幕设置"
          >
            设置
          </button>
        </div>
        {loading ? <span className="rounded bg-black/45 px-2 py-0.5 text-[10px] text-white/60">弹幕加载中…</span> : null}
      </div>

      {panelOpen ? (
        <div className="pointer-events-auto absolute right-3 top-24 z-30 w-[min(92vw,300px)] space-y-3 rounded-xl border border-line bg-surface/95 p-3 text-xs text-content shadow-xl backdrop-blur">
          <div className="flex items-center justify-between">
            <span className="font-medium">弹幕设置</span>
            <button type="button" data-tv-focusable className="text-faint" onClick={() => setPanelOpen(false)}>
              关闭
            </button>
          </div>
          <label className="block space-y-1">
            <span className="text-muted">透明度 {Math.round(settings.opacity * 100)}%</span>
            <input
              type="range"
              min={0.2}
              max={1}
              step={0.05}
              value={settings.opacity}
              onChange={(event) => onSettingsChange({ opacity: Number(event.target.value) })}
              className="w-full accent-[rgb(var(--c-accent))]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-muted">速度 {settings.speed.toFixed(1)}×</span>
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.1}
              value={settings.speed}
              onChange={(event) => onSettingsChange({ speed: Number(event.target.value) })}
              className="w-full accent-[rgb(var(--c-accent))]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-muted">字号 {settings.fontSize}px</span>
            <input
              type="range"
              min={14}
              max={40}
              step={1}
              value={settings.fontSize}
              onChange={(event) => onSettingsChange({ fontSize: Number(event.target.value) })}
              className="w-full accent-[rgb(var(--c-accent))]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-muted">屏蔽词（逗号分隔）</span>
            <input
              type="text"
              value={settings.blockedText}
              onChange={(event) => onSettingsChange({ blockedText: event.target.value })}
              className="w-full rounded border border-line bg-card px-2 py-1"
              placeholder="例如：剧透,广告"
            />
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={settings.showFixed}
              onChange={(event) => onSettingsChange({ showFixed: event.target.checked })}
            />
            <span className="text-muted">显示顶部/底部固定弹幕</span>
          </label>
          <p className="text-[11px] leading-relaxed text-faint">
            {error ? error : '弹幕来自 dandanplay 弹幕库（需服务端配置 APP ID）'}
            {' · '}共 {prepared.length} 条
          </p>
        </div>
      ) : null}
    </>
  );
}
