'use client';

/**
 * LRC 歌词视图（重构版）。
 *
 * 核心：三种同步能力由 parseSyncedLyric 的 mode 决定，UI 严格按实际能力渲染，绝不伪造：
 *  - 'word'  逐字：Enhanced LRC / YRC / KRC 带真实字级时间戳 → 字级高亮，严格按时间戳推进
 *  - 'line'  逐行：标准 LRC 只有行级时间戳 → 整行高亮，UI 明确标注「逐行」，绝不声称逐字
 *  - 'plain' 纯文本：无时间轴 → 静态展示，不伪造成同步歌词
 *
 * 播放头性能/精度：
 * - React 只按 4Hz 的真实 position 推进「当前行 / 当前字归属」；
 * - 行内字边界与字内渐变由 rAF 直接改 active 行内 <span> 的 CSS 变量与 data-*，
 *   不触发任何 React 全列表重渲染；React 渲染的 word span 属性保持稳定，绝不回写覆盖 rAF 的细粒度结果。
 * - Web：直接读 <audio>.currentTime（非 native 且音频有效时）；
 *   原生壳：用 useMusicPlayer 的 playing/currentTime，暂停冻结、seek 吸附、最多外推 550ms（见 lyric-clock.ts）。
 *
 * 其他：当前行居中、前后行透明度递减+极轻微模糊+纵向位移、手动滚动静默期、
 * 点击跳转（seek）、双语（原文主层+译文次层）、字号调节、偏移校准、来源显示。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { LyricClock } from '@/lib/music/lyric-clock';
import { useMusicPlayer } from '@/lib/music/player-store';
import { hasNativeMedia } from '@/lib/shell-bridge';
import { getPlayerHandle } from './music-player-actions';

export type LyricSize = 'normal' | 'large' | 'tv';

const SIZE_CLASS: Record<LyricSize, string> = {
  normal: 'text-sm',
  large: 'text-base',
  tv: 'text-2xl xl:text-3xl',
};

/** 手动滚动后的跟随静默期（ms） */
const FOLLOW_PAUSE_MS = 4000;

/**
 * 居中滚动的纯几何：把「目标行中心」对齐到「滚动容器可视区中心」所需的 scrollTop。
 *
 * 注意：不要在这里扣 padding。offsetTop 是相对 offsetParent 的 border 内边量的，
 * 已经包含 padding-top；clientHeight 也包含 padding。二者相减自洽。
 * 旧版本曾重复减去 padT（42vh），导致当前句落在屏幕下方；5a4fe2b 去掉了那次扣减，
 * 但长歌词仍会因为 ghost 高度错误导致 offsetTop 偏小，所以这里抽成纯函数便于单测。
 */
export function computeLyricScrollTop(
  lineOffsetTop: number,
  lineHeight: number,
  viewportHeight: number,
): number {
  return Math.max(0, lineOffsetTop - viewportHeight / 2 + lineHeight / 2);
}

/** 窗口化占位高度的语义类型：em 字符串才表示「每行 N 个 em」，裸数字会被 React 写成 px。 */
export type GhostHeight = string;

/**
 * 估算未渲染行的总高度（以 em 为单位，而不是无单位数字）。
 *
 * 历史 bug：返回 1.6 这类数字，React 写 style.height 时自动补 px —— 每行只有 1.6px，
 * 200 行占位仅 320px 而真实高度 ~8000px，active 行 offsetTop 被压小一个数量级，
 * scrollTo 目标始终太小，当前句永远停在 42vh padding 起始处（用户说的「跑到屏幕下面」）。
 * 这里返回 em 字符串，让高度随字号（normal/large/tv 与 cinema 的 clamp 字号）自动缩放。
 */
export function estimateGhostHeight(
  lines: readonly SyncedLine[],
  from: number,
  to: number,
): GhostHeight {
  let h = 0;
  for (let i = from; i < to; i++) {
    const line = lines[i];
    h += (line.text ? Math.max(1, Math.ceil(line.text.length / 24)) : 1) * 1.6;
    if (line.translation) h += 1.4;
  }
  return h + 'em';
}


/** SSR 安全的 useLayoutEffect：入场动画必须在首帧前重启，否则会闪一下终态 */
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * 长歌词窗口化阈值：行数超过它时只渲染 active 附近 ±LYRIC_WINDOW 行，
 * 其余用同高度占位行撑住滚动条（WebView 渲染进程 OOM 的主要防御）。
 */
const LYRIC_WINDOW_LIMIT = 200;
const LYRIC_WINDOW = 40;

/**
 * 逐字连续进度的前向兼容读取器。
 *
 * source-engineer 的契约：LrcWord { time, text, endTime? }（秒）；endTime 只在有真实
 * 字级终止时间时存在，未知则瞬时高亮。这里用结构类型读取，兼容 endTime 尚未落地的
 * 中间态。无 endTime 时用「下一个真实字时间戳」作为终点——那也是真实数据，不是均分；
 * 行内最后一个字没有后续戳时返回 null → 只做瞬时高亮，绝不伪造持续。
 */
interface WordTiming { time: number; text: string; endTime?: number }
function wordSpan(words: readonly WordTiming[], i: number): number | null {
  const w = words[i];
  if (!w) return null;
  if (typeof w.endTime === 'number' && Number.isFinite(w.endTime) && w.endTime > w.time) {
    return w.endTime - w.time;
  }
  const next = words[i + 1];
  if (next && Number.isFinite(next.time) && next.time > w.time) return next.time - w.time;
  return null;
}

/** 该字在当前时刻的连续进度 0~1；null 表示无真实持续（只能瞬时高亮） */
function wordProgress(words: readonly WordTiming[], i: number, position: number): number | null {
  const span = wordSpan(words, i);
  if (span === null) return null;
  return Math.max(0, Math.min(1, (position - words[i].time) / span));
}

/** 只在值真的变化时写 DOM，避免 rAF 每帧触发样式重算。 */
function setDataAttr(el: HTMLElement, name: string, value: string | null): void {
  if (el.getAttribute(name) === value) return;
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
}

function setCssVar(el: HTMLElement, name: string, value: string): void {
  if (el.style.getPropertyValue(name) === value) return;
  el.style.setProperty(name, value);
}

export interface MusicLyricViewProps {
  lrc?: string | null;
  tlyric?: string | null;
  /** 逐字歌词（YRC，可选）：有真实逐字时间轴时才能进入逐字模式 */
  yrc?: string | null;
  /** 已解码酷狗 KRC（可选）：行绝对时间 + 字相对时间/真实 duration，优先级高于 YRC/LRC */
  krc?: string | null;
  /** 当前播放位置（秒，取自真实音频时间；可能为预览/offset，仅作无真值时的冻结回退） */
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
  yrc,
  krc,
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
  // 一份解析结果同时给出 mode / 字级时间轴 / 段落判定（krc 优先级在 parseSyncedLyric 内）
  const synced = useMemo(() => parseSyncedLyric(lrc, tlyric, yrc, krc), [lrc, tlyric, yrc, krc]);
  const lines = synced.lines;
  const mode = synced.mode;

  // 校准后的有效播放位置：切歌/暂停/继续/拖动进度都会立刻反映到这里
  // 仅用于 React 的「当前行」判定；行内字边界由 rAF 按真实 word time 精确推进。
  const effPosition = effectivePosition(position, offsetMs);
  const active = useMemo(() => findActiveLine(synced.lines, effPosition), [synced, effPosition]);
  const activeLine = active >= 0 ? lines[active] : undefined;
  const segment = activeLine?.segment ?? 'verse';

  const pulseKey = activeLine ? activeLine.time + ':' + active : 'none';

  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLParagraphElement>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- 真实播放头：rAF 专用 ref（不进 state，不触发 React 渲染）----
  const nativeRef = useRef(false);
  const positionRef = useRef(position);
  const clockRef = useRef(new LyricClock());
  // 只在 store 真值变化时才 sample；同一真值内每帧 read() 做有界外推。
  const lastStoreRef = useRef({ currentTime: Number.NaN, playing: false, duration: Number.NaN });
  const activeWordsRef = useRef<readonly WordTiming[]>([]);
  const activeLineRef = useRef<SyncedLine | undefined>(undefined);
  const reducedMotionRef = useRef(false);

  useIsomorphicLayoutEffect(() => { nativeRef.current = hasNativeMedia(); }, []);
  useIsomorphicLayoutEffect(() => { positionRef.current = position; }, [position]);
  useIsomorphicLayoutEffect(() => {
    activeWordsRef.current = activeLine?.words ?? [];
    activeLineRef.current = activeLine;
  }, [activeLine]);

  /**
   * prefers-reduced-motion：只通过 data 属性暴露给 CSS（既有样式会去掉 lift/glow），
   * 绝不停止 rAF 的真实高亮——减弱动效不等于关掉逐字同步。
   */
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      reducedMotionRef.current = mq.matches;
      const el = listRef.current;
      if (!el) return;
      if (mq.matches) el.dataset.reducedMotion = 'true';
      else delete el.dataset.reducedMotion;
    };
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  /**
   * 读真实播放位置（秒）。
   * - 非 native：优先直接读常驻 <audio>.currentTime；只有音频有效（已有 metadata）才信它。
   *   音频无效时退回传入 position 并冻结——绝不凭空外推一个假进度。
   * - native：只读 useMusicPlayer 的 playing/currentTime，不信任外部传进来的
   *   position（它可能是预览值或已含 offset）；暂停/seek/有界外推都交给 LyricClock。
   */
  const readRealPosition = useCallback((): number => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!nativeRef.current) {
      const audio = getPlayerHandle()?.audio() ?? null;
      if (audio && audio.currentSrc && audio.readyState >= 1 && Number.isFinite(audio.currentTime)) {
        return audio.currentTime;
      }
      return positionRef.current;
    }
    const st = useMusicPlayer.getState();
    const last = lastStoreRef.current;
    if (st.currentTime !== last.currentTime || st.playing !== last.playing || st.duration !== last.duration) {
      lastStoreRef.current = { currentTime: st.currentTime, playing: st.playing, duration: st.duration };
      // 新真值：seek/暂停/继续都会在这里立即吸附或冻结；同一真值的后续帧走 read()。
      return clockRef.current.sample(st.currentTime, st.playing, now, st.duration);
    }
    return clockRef.current.read(now);
  }, []);

  /**
   * 只改 active 行内 DOM：字边界用真实 word.time/endTime，字内渐变用 --ms-word-progress。
   * 这里从不调用 setState，React 也不在每帧重渲染列表。
   */
  const applyPosition = useCallback((rawPosition: number) => {
    const el = activeRef.current;
    if (!el) return;
    const t = effectivePosition(rawPosition, offsetMs);

    if (mode === 'line') {
      setCssVar(el, '--ms-progress', String(lineProgress(activeLineRef.current, t)));
      return;
    }
    if (mode !== 'word') return;

    const words = activeWordsRef.current;
    if (!words.length) return;
    const spans = el.querySelectorAll<HTMLElement>('.ms-word[data-index]');
    if (!spans.length) return;

    const activeWord = findActiveWord(activeLineRef.current, t);
    const sungUpTo = activeWord === -2 ? words.length : activeWord + 1;
    for (const span of spans) {
      const i = Number(span.dataset.index);
      if (!Number.isInteger(i) || i < 0 || i >= words.length) continue;
      const continuous = wordSpan(words, i) !== null;
      const current = i === activeWord;
      setDataAttr(span, 'data-sung', i < sungUpTo ? 'true' : null);
      setDataAttr(span, 'data-current', current ? 'true' : null);
      setDataAttr(span, 'data-continuous', continuous ? 'true' : null);
      const progress = current && continuous ? wordProgress(words, i, t) : null;
      if (progress === null) {
        if (span.style.getPropertyValue('--ms-word-progress')) span.style.removeProperty('--ms-word-progress');
      } else {
        setCssVar(span, '--ms-word-progress', progress.toFixed(4));
      }
    }
  }, [mode, offsetMs]);

  // rAF：只在播放显示周期内更新 DOM，不产生 React 提交。
  useEffect(() => {
    if (mode === 'plain') return;
    let raf = 0;
    const tick = () => {
      applyPosition(readRealPosition());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mode, applyPosition, readRealPosition]);

  // 切行/切歌/切 offset 后首帧前同步一次，避免等下一帧才出现高亮。
  useIsomorphicLayoutEffect(() => {
    applyPosition(readRealPosition());
  }, [active, mode, synced, offsetMs, applyPosition, readRealPosition]);

  // 暂停时立刻冻结：native 的 position/playing 变化会由 readRealPosition 看到并同步。
  // Web 的 audio.paused 直接反映在 audio.currentTime 上，天然不会继续前进。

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
  }, [lrc, tlyric, yrc, krc]);

  useEffect(() => {
    onSegment?.(segment);
  }, [segment, onSegment]);

  useEffect(() => {
    onMode?.(mode);
  }, [mode, onMode]);

  // 当前句定位：手动滚动静默期内不抢滚动
  //
  // 关键点：用 rAF 在「下一帧布局稳定后」再读几何并写 scrollTop。
  // 1) 换句当帧 active 行刚挂载，字号/font-size 的跳档（cinema 模式 active 行更大）
  //    要到下一帧才反映到 clientHeight；当帧读到的还是基础字号高度，目标偏小。
  // 2) CSS 的 scroll-behavior:smooth 会在多次 scrollTo 之间互相打断（4Hz 换句时
  //    上一次动画还没结束就被新目标覆盖），反而永远到不了中心。这里直接写 scrollTop，
  //    由 CSS 的 scroll-behavior 或 JS 自行接管；CSS 已移除 smooth，保持即时吸附。
  const centerActive = useCallback(() => {
    if (followPaused) return;
    const el = activeRef.current;
    const box = listRef.current;
    if (!el || !box) return;
    const target = computeLyricScrollTop(el.offsetTop, el.clientHeight, box.clientHeight);
    // 只在偏差明显时写，避免 scroll 事件/ResizeObserver 造成无限回环。
    if (Math.abs(box.scrollTop - target) < 1) return;
    box.scrollTop = target;
  }, [followPaused]);

  useEffect(() => {
    const raf = requestAnimationFrame(centerActive);
    return () => cancelAnimationFrame(raf);
  }, [active, followPaused, centerActive]);

  // 容器尺寸变化（旋转屏幕、沉浸面板展开、字体加载完成）后重新对齐。
  // 只在 followPaused=false 时响应，用户手动滚动的 4 秒静默期不被打扰。
  useEffect(() => {
    const box = listRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => centerActive());
    ro.observe(box);
    return () => ro.disconnect();
  }, [centerActive]);

  // 字体异步加载会改变行高，加载完成后再对齐一次（Web 端 document.fonts.ready）。
  useEffect(() => {
    if (typeof document === 'undefined' || !document.fonts?.ready) return;
    let cancelled = false;
    document.fonts.ready.then(() => { if (!cancelled) centerActive(); });
    return () => { cancelled = true; };
  }, [centerActive]);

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
          <div aria-hidden className="ms-lyric-ghost" style={{ height: estimateGhostHeight(synced.lines, 0, winFrom) }} />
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
              onClick={() => {
                if (onSeek && canSeek) onSeek(line.time);
              }}
              title={canSeek ? '点击从这里播放' : undefined}
            >
              {renderLineText(line, mode, isActive)}
              {bilingual && line.translation && (
                <span className="ms-lyric-trans">{line.translation}</span>
              )}
            </p>
          );
        })}
        {windowed && winTo < synced.lines.length && (
          <div aria-hidden className="ms-lyric-ghost" style={{ height: estimateGhostHeight(synced.lines, winTo, synced.lines.length) }} />
        )}
      </div>
      {source && <p className="shrink-0 pt-1 text-center text-[11px] opacity-50">歌词来源：{source}</p>}
    </div>
  );
}

/**
 * 渲染一行歌词。
 * - 逐字模式：每个真实 word 渲染一个稳定 <span data-index>（属性交给 rAF 按真实时间写）；
 * - 逐行模式：整行高亮，绝不做字级渐变（否则等于谎称逐字）；
 * - 纯文本模式：静态文本。
 *
 * 注意：这里刻意不输出 data-sung/data-current/--ms-word-progress —— 若 React 每 250ms
 * 重算这些值，就会把 rAF 在两帧之间写好的细粒度进度覆盖回 4Hz 台阶（渐变跳帧的根因）。
 */
function renderLineText(line: SyncedLine, mode: LyricSyncMode, isActive: boolean) {
  if (mode !== 'word' || line.words.length === 0 || !isActive) {
    return line.text || '\u00a0';
  }
  const words = line.words as readonly WordTiming[];
  return (
    <>
      {words.map((w, i) => (
        <span
          key={i}
          className="ms-word"
          data-index={i}
          data-continuous={wordSpan(words, i) !== null ? 'true' : undefined}
        >
          {w.text}
        </span>
      ))}
    </>
  );
}

export default MusicLyricView;
