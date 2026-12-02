import { describe, expect, it } from 'vitest';
import { computeLyricScrollTop, estimateGhostHeight } from './music-lyric';
import type { SyncedLine } from '@/lib/music/lrc-parse';

/**
 * 歌词滚出屏幕的两类回归（真机日志 2026-12-01）：
 * 1) ghost 占位原来返回裸数字 1.6，React 写 style.height 会自动补 px：
 *    200 行只有 320px 而真实约 8000px，active 行 offsetTop 被压小一个数量级。
 * 2) 居中公式曾重复减 padding-top（42vh），把当前句推到屏幕下方。
 */
describe('computeLyricScrollTop', () => {
  it('把目标行中心对齐到可视区中心（不扣 padding）', () => {
    // offsetTop 已含 padding-top，clientHeight 也含 padding，二者相减自洽
    expect(computeLyricScrollTop(1000, 50, 600)).toBe(725);
    expect(computeLyricScrollTop(200, 40, 600)).toBe(0); // 顶部不足半屏时不负滚
  });
});

describe('estimateGhostHeight', () => {
  const line = (text: string, translation?: string): SyncedLine => ({
    time: 0,
    text,
    words: [],
    translation,
    endTime: 0,
    segment: 'verse',
  });

  it('返回 em 字符串而不是裸数字（关键：React 会给数字补 px）', () => {
    const h = estimateGhostHeight([line('短句')], 0, 1);
    expect(typeof h).toBe('string');
    expect(h).toMatch(/em$/);
  });

  it('200 行的占位高度是 em 量级（约 320em），而不是 320px', () => {
    const lines = Array.from({ length: 200 }, () => line('歌词'));
    const h = estimateGhostHeight(lines, 0, 200);
    const em = parseFloat(h);
    expect(em).toBeGreaterThan(250);
    expect(em).toBeLessThan(400);
  });

  it('译文行额外占位', () => {
    const plain = parseFloat(estimateGhostHeight([line('abc')], 0, 1));
    const withTrans = parseFloat(estimateGhostHeight([line('abc', '翻译')], 0, 1));
    expect(withTrans).toBeGreaterThan(plain);
  });
});
