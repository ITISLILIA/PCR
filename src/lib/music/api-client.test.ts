import { describe, expect, it } from 'vitest';
import {
  CLIENT_MUSIC_SOURCES,
  DEFAULT_CLIENT_MUSIC_SOURCE,
  clientSourceHasCharts,
  normalizeClientSourceKey,
} from './api-client';

/**
 * 默认音源是「打开就能听」的第一决定因素，锁死它：
 * 曾经的默认值是 netease，而网易云在境外家宽下要么 30s 超时要么回反爬验证页，
 * 结果就是用户进 /music 看到空列表。默认值改成 kuwo 后必须有人守住。
 */
describe('音乐默认音源', () => {
  it('默认音源是酷我（跨洋链路实测唯一可播放的音源）', () => {
    expect(DEFAULT_CLIENT_MUSIC_SOURCE).toBe('kuwo');
    expect(normalizeClientSourceKey(null)).toBe('kuwo');
    expect(normalizeClientSourceKey(undefined)).toBe('kuwo');
    expect(normalizeClientSourceKey('')).toBe('kuwo');
    expect(normalizeClientSourceKey('unknown-source')).toBe('kuwo');
  });

  it('显式音源不被默认值覆盖', () => {
    expect(normalizeClientSourceKey('netease')).toBe('netease');
    expect(normalizeClientSourceKey('网易云')).toBe('netease');
    expect(normalizeClientSourceKey('joox')).toBe('joox');
    expect(normalizeClientSourceKey('JOOX')).toBe('joox');
    expect(normalizeClientSourceKey('kuwo')).toBe('kuwo');
    expect(normalizeClientSourceKey('酷我')).toBe('kuwo');
  });

  it('有榜单的音源只有网易云（与服务端 listMusicCharts 一致）', () => {
    expect(clientSourceHasCharts('netease')).toBe(true);
    expect(clientSourceHasCharts('kuwo')).toBe(false);
    expect(clientSourceHasCharts('joox')).toBe(false);
    // 未知音源归一成默认音源（kuwo）后无榜单
    expect(clientSourceHasCharts(null)).toBe(false);
  });

  it('音源目录三端文案与 key 齐全', () => {
    expect(CLIENT_MUSIC_SOURCES.map((s) => s.key)).toEqual(['netease', 'joox', 'kuwo', 'luoxue']);
    expect(CLIENT_MUSIC_SOURCES.every((s) => s.name.length > 0)).toBe(true);
    expect(CLIENT_MUSIC_SOURCES.filter((s) => s.charts).map((s) => s.key)).toEqual(['netease']);
  });
});
