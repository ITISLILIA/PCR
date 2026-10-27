import { describe, expect, it } from 'vitest';
import { extractEpisodesWithPlatform } from './flymusics-episodes';

describe('extractEpisodesWithPlatform', () => {
  it('main 源：每集带平台标签，按 vod_play_from 位置对应', () => {
    const from = 'qq$$$youku$$$mgtv$$$bilibili$$$qiyi';
    const url =
      '正片$https://v.qq.com/x/cover/a/b.html$$$高清$https://v.youku.com/v_show/id_X.html$$$正片$https://www.mgtv.com/b/1/2.html$$$正片$https://www.bilibili.com/bangumi/play/ep1$$$正片$https://www.iqiyi.com/v_1.html';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(5);
    expect(eps[0]).toEqual({ url: 'https://v.qq.com/x/cover/a/b.html', platform: 'qq' });
    expect(eps[1].platform).toBe('youku');
    expect(eps[2].platform).toBe('mgtv');
    expect(eps[3].platform).toBe('bilibili');
    expect(eps[4].platform).toBe('qiyi');
  });

  it('backup 源：优先取含 m3u8 的线路', () => {
    const from = 'dytt$$$dyttm3u8';
    const url =
      '正片$https://example.com/share/page.html$$$正片$https://vip.dytt-film.com/20250128/index.m3u8';
    const eps = extractEpisodesWithPlatform(from, url);
    expect(eps).toHaveLength(1);
    expect(eps[0].url).toContain('.m3u8');
    expect(eps[0].platform).toBe('dyttm3u8');
  });

  it('无平台标签时 platform 为 undefined', () => {
    const eps = extractEpisodesWithPlatform(undefined, '正片$https://v.qq.com/x.html');
    expect(eps).toEqual([{ url: 'https://v.qq.com/x.html', platform: undefined }]);
  });

  it('空入参返回空数组', () => {
    expect(extractEpisodesWithPlatform('qq', '')).toEqual([]);
    expect(extractEpisodesWithPlatform('', '')).toEqual([]);
  });

  it('非 http 地址被剔除', () => {
    const eps = extractEpisodesWithPlatform('qq', '正片$javascript:alert(1)#正片$https://v.qq.com/x.html');
    expect(eps).toHaveLength(1);
    expect(eps[0].url).toBe('https://v.qq.com/x.html');
  });
});
