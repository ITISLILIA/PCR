import { describe, it, expect } from 'vitest';
import { DEFAULT_VOLUME, parseVolumePreference, clampVolume } from './volume';

describe('parseVolumePreference', () => {
  it('键不存在时返回默认音量而不是 0（Number(null)===0 的历史 bug）', () => {
    expect(parseVolumePreference(null)).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference(undefined)).toBe(DEFAULT_VOLUME);
    expect(DEFAULT_VOLUME).toBeGreaterThan(0);
  });

  it('空串 / 空白回落到默认音量', () => {
    expect(parseVolumePreference('')).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference('   ')).toBe(DEFAULT_VOLUME);
  });

  it('用户显式拖到 0 必须尊重', () => {
    expect(parseVolumePreference('0')).toBe(0);
    expect(parseVolumePreference('0.0')).toBe(0);
  });

  it('正常区间原样返回', () => {
    expect(parseVolumePreference('0.35')).toBeCloseTo(0.35, 5);
    expect(parseVolumePreference('1')).toBe(1);
  });

  it('越界 / 非数字回落到默认音量', () => {
    expect(parseVolumePreference('1.5')).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference('-0.2')).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference('abc')).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference('NaN')).toBe(DEFAULT_VOLUME);
    expect(parseVolumePreference('Infinity')).toBe(DEFAULT_VOLUME);
  });
});

describe('clampVolume', () => {
  it('夹到 0..1', () => {
    expect(clampVolume(0.4)).toBeCloseTo(0.4, 5);
    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume(3)).toBe(1);
  });

  it('NaN / Infinity 回落默认音量', () => {
    expect(clampVolume(Number.NaN)).toBe(DEFAULT_VOLUME);
    expect(clampVolume(Number.POSITIVE_INFINITY)).toBe(DEFAULT_VOLUME);
  });
});
