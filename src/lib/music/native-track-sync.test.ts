import { describe, expect, it } from 'vitest';
import { parseTrackSeq, resolveTrackChange } from './native-track-sync';

describe('parseTrackSeq', () => {
  it('原生字符串数字与 number 都接受', () => {
    expect(parseTrackSeq('3')).toBe(3);
    expect(parseTrackSeq(3)).toBe(3);
    expect(parseTrackSeq(' 12 ')).toBe(12);
  });
  it('空串/非数字/undefined 不接受', () => {
    expect(parseTrackSeq('')).toBeUndefined();
    expect(parseTrackSeq('abc')).toBeUndefined();
    expect(parseTrackSeq(undefined)).toBeUndefined();
  });
});

describe('resolveTrackChange — Bug1 自动切歌 UI 对不上歌', () => {
  it('trackSeq 变化时认作换歌，用段内下标还原', () => {
    const r = resolveTrackChange({ trackSeq: '4', queueIndex: 1 }, { seq: 3, index: 0 });
    expect(r?.globalIndexHint).toBe(1);
    expect(r?.next).toEqual({ seq: 4, index: 1 });
  });

  it('自动切歌后歌词补发把 queueIndex 打回 0：trackSeq 没变 → 不当换歌', () => {
    // 真实序列：seq=4 idx=1（换到21）→ seq=4 idx=0（歌词补发重建），UI 必须停在 21
    const r = resolveTrackChange({ trackSeq: '4', queueIndex: 0 }, { seq: 4, index: 1 });
    expect(r).toBeNull();
  });

  it('队列重建导致 queueIndex 重置时，trackSeq 仍是唯一判据', () => {
    const first = resolveTrackChange({ trackSeq: '5', queueIndex: 2 }, { seq: 4, index: 1 });
    expect(first?.globalIndexHint).toBe(2);
    const rebuild = resolveTrackChange({ trackSeq: '5', queueIndex: 0 }, first!.next);
    expect(rebuild).toBeNull();
  });

  it('trackSeq 完全缺失时退化为 queueIndex，只认向前变化', () => {
    expect(resolveTrackChange({ queueIndex: 2 }, { seq: null, index: 1 })?.globalIndexHint).toBe(2);
    // 回落/持平：更新基准但不给换歌信号（无 globalIndexHint）
    expect(resolveTrackChange({ queueIndex: 0 }, { seq: null, index: 2 })?.globalIndexHint).toBeUndefined();
    expect(resolveTrackChange({ queueIndex: 2 }, { seq: null, index: 2 })?.globalIndexHint).toBeUndefined();
  });

  it('首次收到状态(seq=null)按换歌处理', () => {
    expect(resolveTrackChange({ trackSeq: '1', queueIndex: 0 }, { seq: null, index: -1 })?.globalIndexHint).toBe(0);
  });
});
