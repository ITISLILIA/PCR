import { describe, expect, it } from 'vitest';
import { pickHlsMode } from './hls-mode';

describe('pickHlsMode', () => {
  it('有 MSE 就用 hls.js（桌面 Chrome / 安卓 / 桌面 Safari）', () => {
    expect(pickHlsMode(true, '')).toBe('hlsjs');
    expect(pickHlsMode(true, 'maybe')).toBe('hlsjs');
  });

  it('没有 MSE 但原生能解 m3u8 -> 原生 HLS（iPhone Safari）', () => {
    expect(pickHlsMode(false, 'maybe')).toBe('native');
    expect(pickHlsMode(false, 'probably')).toBe('native');
    expect(pickHlsMode(false, '  Maybe  ')).toBe('native');
  });

  it('两样都没有 -> 不支持', () => {
    expect(pickHlsMode(false, '')).toBe('unsupported');
    expect(pickHlsMode(false, 'no')).toBe('unsupported');
  });
});
