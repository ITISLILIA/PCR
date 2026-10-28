import { describe, expect, it } from 'vitest';
import { aggregateLiveChannels, normalizeChannelName } from './live-aggregate';
import type { LiveChannel } from './types';

describe('normalizeChannelName', () => {
  it('CCTV 各类写法归一', () => {
    expect(normalizeChannelName('CCTV-1')).toBe('cctv1');
    expect(normalizeChannelName('CCTV1 综合')).toBe('cctv1');
    expect(normalizeChannelName('CCTV-5+')).toBe('cctv5+');
    expect(normalizeChannelName('央视一套')).toBe('cctv1');
    expect(normalizeChannelName('央视4套')).toBe('cctv4');
  });

  it('去清晰度与运营商后缀', () => {
    expect(normalizeChannelName('浙江卫视(高清)')).toBe('浙江卫视');
    expect(normalizeChannelName('浙江卫视_蓝光')).toBe('浙江卫视');
    expect(normalizeChannelName('湖南卫视-电信')).toBe('湖南卫视');
    expect(normalizeChannelName('东方卫视 HD')).toBe('东方卫视');
  });

  it('空白与分隔符归一', () => {
    expect(normalizeChannelName('  翡翠 台 ')).toBe('翡翠台');
  });
});

describe('aggregateLiveChannels', () => {
  const ch = (name: string, url: string, extra?: Partial<LiveChannel>): LiveChannel => ({
    id: url,
    name,
    url,
    ...extra,
  });

  it('同名频道跨源合并为一条多候选', () => {
    const out = aggregateLiveChannels([
      { url: 's1', channels: [ch('CCTV-1 综合', 'http://a/1'), ch('浙江卫视(高清)', 'http://a/2')] },
      { url: 's2', channels: [ch('CCTV1', 'http://b/1'), ch('浙江卫视_蓝光', 'http://b/2')] },
    ]);
    expect(out).toHaveLength(2);
    const cctv1 = out.find((c) => c.name.includes('CCTV'))!;
    expect(cctv1.candidates).toHaveLength(2);
    expect(cctv1.url).toBe('http://a/1');
    const zhj = out.find((c) => c.name.includes('浙江'))!;
    expect(zhj.candidates.map((c) => c.url)).toEqual(['http://a/2', 'http://b/2']);
  });

  it('同 URL 去重不重复入候选', () => {
    const out = aggregateLiveChannels([
      { url: 's1', channels: [ch('翡翠台', 'http://x/1')] },
      { url: 's2', channels: [ch('翡翠台', 'http://x/1')] },
    ]);
    expect(out[0].candidates).toHaveLength(1);
  });

  it('台标/tvgId 首个非空胜出', () => {
    const out = aggregateLiveChannels([
      { url: 's1', channels: [ch('CCTV-6', 'http://a/6')] },
      { url: 's2', channels: [ch('CCTV6', 'http://b/6', { logo: 'http://logo/6.png', tvgId: 'cctv6' })] },
    ]);
    expect(out[0].logo).toBe('http://logo/6.png');
    expect(out[0].tvgId).toBe('cctv6');
  });

  it('单源透传', () => {
    const out = aggregateLiveChannels([{ url: 's1', channels: [ch('广东卫视', 'http://a/g')] }]);
    expect(out).toHaveLength(1);
    expect(out[0].url).toBe('http://a/g');
    expect(out[0].candidates).toHaveLength(1);
  });
});
