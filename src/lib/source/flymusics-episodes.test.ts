import { describe, expect, it } from 'vitest';
import { extractEpisodesWithPlatform } from './flymusics-episodes';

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
