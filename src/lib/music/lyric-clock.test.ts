import { describe, expect, it } from 'vitest';
import { LyricClock, extrapolatePosition } from './lyric-clock';

describe('lyric clock (real-time playback head)', () => {
  it('extrapolates between 4Hz samples but never beyond 550ms', () => {
    const clock = new LyricClock();
    clock.sample(10, true, 1000);
    expect(clock.read(1150)).toBeCloseTo(10.15, 3);
    expect(clock.read(1400)).toBeCloseTo(10.4, 3);
    // 5 秒没有新样本：仍然只外推 0.55s，绝不无界跑飞
    expect(clock.read(6000)).toBeCloseTo(10.55, 3);
  });

  it('freezes immediately on pause and stays frozen', () => {
    const clock = new LyricClock();
    clock.sample(10, true, 1000);
    expect(clock.read(1300)).toBeCloseTo(10.3, 3);
    // 暂停样本带精确位置：立刻停在那里
    expect(clock.pause(10.3, 1300)).toBe(10.3);
    expect(clock.read(5000)).toBe(10.3);
    // 后续重复的暂停样本不会让位置继续走
    expect(clock.sample(10.3, false, 6000)).toBe(10.3);
    expect(clock.read(9000)).toBe(10.3);
  });

  it('snaps immediately on seek (forward and backward)', () => {
    const clock = new LyricClock();
    clock.sample(10, true, 1000);
    expect(clock.read(1300)).toBeCloseTo(10.3, 3);
    // 向前 seek：新真值与外推预期差很大，立即吸附
    expect(clock.sample(50, true, 1300)).toBe(50);
    expect(clock.read(1600)).toBeCloseTo(50.3, 3);
    // 向后 seek：同样立即吸附
    expect(clock.sample(12, true, 1600)).toBe(12);
    expect(clock.read(1900)).toBeCloseTo(12.3, 3);
  });

  it('clamps extrapolation at known duration', () => {
    const clock = new LyricClock();
    clock.sample(10, true, 1000, 10.2);
    expect(clock.read(1400)).toBeCloseTo(10.2, 3);
    expect(clock.read(6000)).toBeCloseTo(10.2, 3);
  });

  it('does not fabricate progress before playback starts (position 0)', () => {
    const clock = new LyricClock();
    clock.sample(0, true, 1000);
    expect(clock.read(5000)).toBe(0);
  });

  it('pure extrapolatePosition honors pause / zero / NaN / cap', () => {
    expect(extrapolatePosition(5, 1000, 2000, false)).toBe(5);
    expect(extrapolatePosition(0, 1000, 2000, true)).toBe(0);
    expect(extrapolatePosition(Number.NaN, 1000, 2000, true)).toBe(0);
    expect(extrapolatePosition(5, 1000, 9999, true, 550)).toBeCloseTo(5.55, 3);
    expect(extrapolatePosition(5, 1000, 1400, true, 550, 5.2)).toBeCloseTo(5.2, 3);
  });
});
