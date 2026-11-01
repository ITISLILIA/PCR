import { describe, expect, it } from 'vitest';
import { extractEpisodesWithPlatform, normalizePlatformKey } from './flymusics-episodes';

describe('extractEpisodesWithPlatform', () => {
  it('main 源电影：多平台各 1 集 = 同一影片的多来源，合并为 1 集（qq 优先）', () => {
    const from = 'qq$$$youku$$$mgtv$$$bilibili$$$qiyi';
    const url =
      '正片$https://v.qq.com/x/cover/a/b.html$$$高清$https://v.youku.com/v_show/id_X.html$$$正片$https://www.mgtv.com/b/1/2.html$$$正片$https://www.bilibili.com/bangumi/play/ep1$$$正片$https://www.iqiyi.com/v_1.html';
    const eps = extractEpisodesWithPlatform(from, url);
    // 此前 flatMap 会摊成 5 集（用户实测"一部电影显示成 5 集"），现在按来源合并
    expect(eps).toHaveLength(1);
    expect(eps[0].platform).toBe('qq');
    expect(eps[0].url).toBe('https://v.qq.com/x/cover/a/b.html');
  });

  it('main 源剧集：各平台集数一致时按位置对齐，取主平台全部分集', () => {
    const from = 'qq$$$youku';
    const url =
      '第01集$https://v.qq.com/1.html#第02集$https://v.qq.com/2.html$$$第01集$https://v.youku.com/1.html#第02集$https://v.youku.com/2.html';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(2);
    expect(eps.every((e) => e.platform === 'qq')).toBe(true);
  });

  it('集数不一致时取分集最多的平台（防错位）', () => {
    const from = 'qq$$$youku';
    const url =
      '第01集$https://v.qq.com/1.html$$$第01集$https://v.youku.com/1.html#第02集$https://v.youku.com/2.html';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(2);
    expect(eps[0].platform).toBe('youku');
  });

  it('backup 源：仍优先含 m3u8 直链的线路', () => {
    const from = 'qq$$$jsyun';
    const url = '正片$https://v.qq.com/a.html$$$第01集$https://cdn.example.com/1.m3u8';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(1);
    expect(eps[0].url).toContain('.m3u8');
  });
});

describe('normalizePlatformKey', () => {
  it('干净的平台键原样归一', () => {
    expect(normalizePlatformKey('qq')).toBe('qq');
    expect(normalizePlatformKey('youku')).toBe('youku');
    expect(normalizePlatformKey('bilibili')).toBe('bilibili');
    expect(normalizePlatformKey('mgtv')).toBe('mgtv');
    expect(normalizePlatformKey('qiyi')).toBe('qiyi');
  });

  it('带后缀/大小写/别名都能归一（此前 === 精确比较会全部漏掉）', () => {
    expect(normalizePlatformKey('QQ')).toBe('qq');
    expect(normalizePlatformKey('qq_4k')).toBe('qq');
    expect(normalizePlatformKey('qq2')).toBe('qq');
    expect(normalizePlatformKey('youkuHD')).toBe('youku');
    expect(normalizePlatformKey('bilibili4K')).toBe('bilibili');
    expect(normalizePlatformKey('iqiyi')).toBe('qiyi');
    expect(normalizePlatformKey('mango')).toBe('mgtv');
    expect(normalizePlatformKey('tencent')).toBe('qq');
  });

  it('认不出的键返回 undefined，不会误判成某个平台', () => {
    expect(normalizePlatformKey('dyttm3u8')).toBeUndefined();
    expect(normalizePlatformKey('')).toBeUndefined();
    expect(normalizePlatformKey(undefined)).toBeUndefined();
  });

  it('带后缀的平台键仍能按平台过滤出分集', () => {
    const from = 'qq_4k$$$youkuHD';
    const url = '正片$https://v.qq.com/a.html$$$正片$https://v.youku.com/b.html';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(1);
    // 归一化后应识别为 qq 与 youku，能按位置对齐
    expect(['qq', 'youku']).toContain(eps[0].platform);
  });
});
