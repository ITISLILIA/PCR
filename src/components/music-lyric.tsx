'use client';

/**
 * LRC 歌词视图（重构版）。
 *
 * 核心：三种同步能力由 parseSyncedLyric 的 mode 决定，UI 严格按实际能力渲染，绝不伪造：
 *  - 'word'  逐字：Enhanced LRC 带 <mm:ss.xx> 字级时间戳 → 字级高亮，严格按时间戳推进
 *  - 'line'  逐行：标准 LRC 只有行级时间戳 → 整行高亮，UI 明确标注「逐行」，绝不声称逐字
 *  - 'plain' 纯文本：无时间轴 → 静态展示，不伪造成同步歌词
 *
 * 其他：当前行居中、前后行透明度递减+极轻微模糊+纵向位移、手动滚动静默期、
 * 点击跳转（seek）、双语（原文主层+译文次层）、字号调节、偏移校准、来源显示。
 */

import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import {
  effectivePosition,
  findActiveLine,
  findActiveWord,
  isCreditLine,
  lineProgress,
  parseSyncedLyric,
  type LyricSyncMode,
  type SyncedLine,
 } from '@/lib/music/lrc-parse';

export type LyricSize = 'normal' | 'large' | 'tv';

const SIZE_CLASS: Record<LyricSize, string> = {
  normal: 'text-sm',
  large: 'text-base',
  tv: 'text-2xl xl:text-3xl',
};

/** 手动滚动后的跟随静默期（ms） */
const FOLLOW_PAUSE_MS = 4000;

/** SSR 安全的 useLayoutEffect：入场动画必须在首帧前重启，否则会闪一下终态 */
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * 长歌词窗口化阈值：行数超过它时只渲染 active 附近 ±LYRIC_WINDOW 行，
 * 其余用同高度占位行撑住滚动条（WebView 渲染进程 OOM 的主要防御）。
 */
const LYRIC_WINDOW_LIMIT = 200;
const LYRIC_WINDOW = 40;

export interface MusicLyricViewProps {
  lrc?: string | null;
  tlyric?: string | null;
  /** 当前播放位置（秒，取自真实音频时间） */
  position: number;
  loading?: boolean;
  error?: string | null;
  size?: LyricSize;
  /** 字号倍率（0.85–1.4）*/
  scale?: number;
  /** 歌词偏移校准（毫秒，正值=歌词提前）*/
  offsetMs?: number;
  /** 是否显示译文层 */
  bilingual?: boolean;
  /** 影院排版（沉浸模式）：当前句中央偏上、字号自适应、按段落微调构图 */
  cinema?: boolean;
  /** 歌词来源（用于「来源显示」） */
  source?: string | null;
  onSeek?: (seconds: number) => void;
  /** 当前段落（供沉浸模式外部同步构图） */
  onSegment?: (segment: SyncedLine['segment']) => void;
  /** 实际同步能力回调（供外部诚实标注：逐字 / 逐行 / 纯文本） */
  onMode?: (mode: LyricSyncMode) => void;
  className?: string;
}

/** 同步能力 → 用户可读文案（诚实，不含糊） */
export function syncModeLabel(mode: LyricSyncMode): string {
  if (mode === 'word') return '逐字';
  if (mode === 'line') return '逐行';
  return '纯文本';
}

export function MusicLyricView({
  lrc,
  tlyric,
  position,
  loading,
  error,
  size = 'normal',
  scale = 1,
  offsetMs = 0,
  bilingual = true,
  cinema = false,
  source,
  onSeek,
  onSegment,
  onMode,
  className,
}: MusicLyricViewProps) {
  // 一份解析结果同时给出 mode / 字级时间轴 / 段落判定
  const synced = useMemo(() => parseSyncedLyric(lrc, tlyric), [lrc, tlyric]);
  const lines = synced.lines;
  const mode = synced.mode;

  // 校准后的有效播放位置：切歌/暂停/继续/拖动进度都会立刻反映到这里
  const effPosition = effectivePosition(position, offsetMs);

  const active = useMemo(() => findActiveLine(synced.lines, effPosition), [synced, effPosition]);

  const activeLine = active >= 0 ? lines[active] : undefined;
  const activeWordIndex = mode === 'word' ? findActiveWord(activeLine, effPosition) : -1;
  const segment = activeLine?.segment ?? 'verse';

  // 曝光式逐行推进（仅逐行模式使用）：严格按真实播放位置推进，绝不按固定时长跑马灯
  const progress = mode === 'line' ? lineProgress(activeLine, effPosition) : 0;
  const pulseKey = activeLine ? activeLine.time + ':' + active : 'none';

  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLParagraphElement>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pauseFollow = useCallback(() => {
    setFollowPaused(true);
    if (resumeTimer.current) clearTimeout(resumeTimer.current);
    resumeTimer.current = setTimeout(() => setFollowPaused(false), FOLLOW_PAUSE_MS);
  }, []);

  useEffect(() => () => { if (resumeTimer.current) clearTimeout(resumeTimer.current); }, []);

  // 切歌时立刻恢复跟随，避免停在上一次的位置
  useEffect(() => {
    setFollowPaused(false);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [lrc, tlyric]);

  useEffect(() => {
    onSegment?.(segment);
  }, [segment, onSegment]);

  useEffect(() => {
    onMode?.(mode);
  }, [mode, onMode]);

  // 当前句定位：手动滚动静默期内不抢滚动
  useEffect(() => {
    if (followPaused) return;
    const el = activeRef.current;
    const box = listRef.current;
    if (!el || !box) return;
    /*
     * 居中公式：不要减 padding-top。
     *
     * 实测（padding-top:100px 的滚动容器，首个子元素 offsetTop === 100）：
     * offsetTop 是相对 offsetParent 的「border 内边」量的，**已经包含** padding-top。
     * 旧实现又减了一次 padT，而沉浸歌词的 padding-block 是 42vh —— 等于滚动目标少了
     * 42vh，当前句就落在屏幕下方（用户反复反馈的「歌词跑到下面」就是这么来的）。
     * clientHeight 同样包含 padding，所以两者相减自洽，不加不减才对。
     */
    const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [active, followPaused]);

  /**
   * 「换句就重放入场动画」：手动重启 CSS 动画。
   * 直接改 DOM class，不进 React 状态树 —— position 每帧更新不应触发整列表重渲染。
   * 做法：拿掉 class → 强制 reflow → 放回 class；同时把上一句残留的 class 清掉，
   * 否则旧行会永久停在动画终态（覆盖掉它本该有的 distance 弱化样式）。
   */
  const enteredRef = useRef<HTMLElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    const el = activeRef.current;
    const prev = enteredRef.current;
    if (prev && prev !== el && prev.classList.contains('ms-lyric-line--enter')) {
      prev.classList.remove('ms-lyric-line--enter');
    }
    if (!el) {
      enteredRef.current = null;
      return;
    }
    enteredRef.current = el;
    el.classList.remove('ms-lyric-line--enter');
    void el.offsetWidth; // 强制 reflow，否则同一帧内移除+添加不会重启动画
    el.classList.add('ms-lyric-line--enter');
  }, [pulseKey]);

  if (loading) {
    return (
      <div className={cn('ms-empty', className)}>
        <p className="text-sm">歌词加载中…</p>
      </div>
    );
  }

  // 诚实空状态：绝不生成虚构歌词
  if (lines.length === 0) {
    return (
      <div className={cn('ms-empty', className)}>
        <p className="text-sm">{error || '这首歌暂无歌词'}</p>
        <p className="text-xs opacity-70">换一个音源、或导入本地 LRC 后再试</p>
      </div>
    );
  }

  const sizeClass = SIZE_CLASS[size];

  // 长歌词窗口化：>LYRIC_WINDOW_LIMIT 行时只渲染 active±LYRIC_WINDOW 行，其余占位。
  // 占位行保留同布局高度，使 offsetTop 定位与滚动条长度保持稳定。
  const windowed = synced.lines.length > LYRIC_WINDOW_LIMIT;
  const winFrom = windowed ? Math.max(0, active - LYRIC_WINDOW) : 0;
  const winTo = windowed ? Math.min(synced.lines.length, active + LYRIC_WINDOW + 1) : synced.lines.length;
  const winLines = windowed ? synced.lines.slice(winFrom, winTo) : synced.lines;

  return (
    <div className={cn('flex flex-col', className)}>
      <div
        ref={listRef}
        className={cn('ms-lyric flex-1 min-h-0', cinema && 'ms-lyric--cinema')}
        data-segment={cinema ? segment : undefined}
        onWheel={pauseFollow}
        onTouchMove={pauseFollow}
        aria-label="歌词"
        style={{ fontSize: scale === 1 ? undefined : `${scale}rem` }}
      >
        {windowed && winFrom > 0 && (
          <div aria-hidden className="ms-lyric-ghost" style={{ height: ghostHeight(synced.lines, 0, winFrom) }} />
        )}
        {winLines.map((line, i) => {
          const idx = winFrom + i;
          const isActive = idx === active;
          const distance = isActive ? 0 : Math.abs(idx - active);
          const distAttr = distance === 0 ? undefined : distance === 1 ? '1' : distance === 2 ? '2' : 'far';
          const canSeek = mode !== 'plain' && line.time > 0;
          return (
            <p
              key={idx + '-' + line.time}
              ref={isActive ? activeRef : undefined}
              className={cn('ms-lyric-line leading-relaxed select-none', sizeClass)}
              data-active={isActive ? 'true' : undefined}
              data-distance={distAttr}
              data-mode={mode}
              data-segment={isActive ? line.segment : undefined}
              data-credit={cinema && isCreditLine(line.text) ? 'true' : undefined}
              data-clickable={canSeek ? 'true' : undefined}
              style={isActive && mode === 'line' ? ({ ['--ms-progress' as string]: String(progress) } as CSSProperties) : undefined}
              onClick={() => {
                if (onSeek && canSeek) onSeek(line.time);
              }}
              title={canSeek ? '点击从这里播放' : undefined}
            >
              {renderLineText(line, mode, isActive, activeWordIndex)}
              {bilingual && line.translation && (
                <span className="ms-lyric-trans">{line.translation}</span>
              )}
            </p>
          );
        })}
        {windowed && winTo < synced.lines.length && (
          <div aria-hidden className="ms-lyric-ghost" style={{ height: ghostHeight(synced.lines, winTo, synced.lines.length) }} />
        )}
      </div>
      {source && <p className="shrink-0 pt-1 text-center text-[11px] opacity-50">歌词来源：{source}</p>}
    </div>
  );
}

/** 估算未渲染行的总高度（行高 ~1.6em + 译文占位），让滚动条长度保持真实感 */
function ghostHeight(lines: readonly SyncedLine[], from: number, to: number): number {
  let h = 0;
  for (let i = from; i < to; i++) {
    const line = lines[i];
    h += (line.text ? Math.max(1, Math.ceil(line.text.length / 24)) : 1) * 1.6;
    if (line.translation) h += 1.4;
  }
  return h;
}

/**
 * 渲染一行歌词。
 * - 逐字模式：按 findActiveWord 把已唱/正在唱/未唱三段着色（严格按时间戳，非随机闪烁）；
 * - 逐行模式：整行高亮，绝不做字级渐变（否则等于谎称逐字）；
 * - 纯文本模式：静态文本。
 */
function renderLineText(
  line: SyncedLine,
  mode: LyricSyncMode,
  isActive: boolean,
  activeWordIndex: number
) {
  if (mode !== 'word' || line.words.length === 0 || !isActive || activeWordIndex < -1) {
    return line.text || '\u00a0';
  }
  // -2 表示整行已唱完：全部保留高亮
  const sungUpTo = activeWordIndex === -2 ? line.words.length : activeWordIndex + 1;
  return (
    <>
      {line.words.map((w, i) => {
        const sung = i < sungUpTo;
        const current = i === activeWordIndex;
        return (
          <span key={i} className="ms-word" data-sung={sung ? 'true' : undefined} data-current={current ? 'true' : undefined}>
            {w.text}
          </span>
        );
      })}
    </>
  );
}

export default MusicLyricView;
