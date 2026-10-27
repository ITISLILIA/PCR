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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import {
  effectivePosition,
  findActiveWord,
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

  const active = useMemo(() => {
    if (lines.length === 0) return -1;
    if (mode === 'plain') return -1;
    let idx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].time <= effPosition) idx = i;
      else break;
    }
    return idx;
  }, [lines, effPosition, mode]);

  const activeLine = active >= 0 ? lines[active] : undefined;
  const activeWordIndex = mode === 'word' ? findActiveWord(activeLine, effPosition) : -1;
  const segment = activeLine?.segment ?? 'verse';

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
    const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [active, followPaused]);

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
        {lines.map((line, i) => {
          const isActive = i === active;
          const distance = i === active ? 0 : Math.abs(i - active);
          const distAttr = distance === 0 ? undefined : distance === 1 ? '1' : distance === 2 ? '2' : 'far';
          const canSeek = mode !== 'plain' && line.time > 0;
          return (
            <p
              key={i + '-' + line.time}
              ref={isActive ? activeRef : undefined}
              className={cn('ms-lyric-line leading-relaxed select-none', sizeClass)}
              data-active={isActive ? 'true' : undefined}
              data-distance={distAttr}
              data-mode={mode}
              data-clickable={canSeek ? 'true' : undefined}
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
      </div>
      {source && <p className="shrink-0 pt-1 text-center text-[11px] opacity-50">歌词来源：{source}</p>}
    </div>
  );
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
