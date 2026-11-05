import { describe, expect, it } from 'vitest';
import { nativeDurationSeconds, nativePositionSeconds } from './media-units';

/**
 * 这些用例锁定的是「原生回传单位 = 秒」这一契约。
 * 如果哪天有人又把 /1000 加回来（把秒当毫秒处理），这里会立刻红。
 */
describe('原生 media-state 单位契约', () => {
  it('位置按秒原样采纳，绝不再除 1000', () => {
    expect(nativePositionSeconds(111.4)).toBe(111.4);
    expect(nativePositionSeconds(320)).toBe(320);
    expect(nativePositionSeconds(0)).toBe(0);
  });

  it('曲长按秒原样采纳，320 秒不能变成 0.32', () => {
    expect(nativeDurationSeconds(320)).toBe(320);
    expect(nativeDurationSeconds(217)).toBe(217);
    // 曾经的真实症状：320 秒被压成 0.32，UI 显示曲长 0.2
    expect(nativeDurationSeconds(320)).not.toBeCloseTo(0.32, 5);
  });

  it('非法值不覆盖已有进度', () => {
    expect(nativePositionSeconds(undefined)).toBeUndefined();
    expect(nativePositionSeconds(null)).toBeUndefined();
    expect(nativePositionSeconds(-1)).toBeUndefined();
    expect(nativePositionSeconds(Number.NaN)).toBeUndefined();
    expect(nativeDurationSeconds(0)).toBeUndefined();
    expect(nativeDurationSeconds(-1)).toBeUndefined();
    expect(nativeDurationSeconds(undefined)).toBeUndefined();
  });
});
