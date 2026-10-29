import { describe, expect, it } from 'vitest';
import {
  channelSortKey,
  classifyChannel,
  classifyChannelFull,
  cleanChannelName,
  defnToQuality,
  inferQuality,
  parseCctvName,
} from './categories';

describe('parseCctvName', () => {
  it('解析 CCTV 各种写法', () => {
    expect(parseCctvName('CCTV1综合')).toEqual({ num: 1, plus: false, suffix: '' });
    expect(parseCctvName('CCTV-1')).toEqual({ num: 1, plus: false, suffix: '' });
    expect(parseCctvName('cctv1hd')).toEqual({ num: 1, plus: false, suffix: '' });
    expect(parseCctvName('CCTV-5+')).toEqual({ num: 5, plus: true, suffix: '' });
    expect(parseCctvName('CCTV5+体育赛事')).toEqual({ num: 5, plus: true, suffix: '' });
    expect(parseCctvName('央视一套')).toEqual({ num: 1, plus: false, suffix: '' });
    expect(parseCctvName('央视5套')).toEqual({ num: 5, plus: false, suffix: '' });
  });

  it('解析 4K/8K 特殊频道', () => {
    expect(parseCctvName('CCTV-4K')?.num).toBe(1004);
    expect(parseCctvName('CCTV-8K')?.num).toBe(1008);
    expect(parseCctvName('CCTV16 4K')?.num).toBe(1016);
  });

  it('非 CCTV 返回 null', () => {
    expect(parseCctvName('湖南卫视')).toBeNull();
    expect(parseCctvName('东方影视')).toBeNull();
  });
});

describe('cleanChannelName 命名归一化', () => {
  it('CCTV 系归一为官方写法', () => {
    expect(cleanChannelName('CCTV1综合')).toBe('CCTV-1 综合');
    expect(cleanChannelName('CCTV-1')).toBe('CCTV-1 综合');
    expect(cleanChannelName('cctv1hd')).toBe('CCTV-1 综合');
    expect(cleanChannelName('CCTV-13新闻')).toBe('CCTV-13 新闻');
    expect(cleanChannelName('CCTV-5+')).toBe('CCTV-5+ 体育赛事');
    expect(cleanChannelName('CCTV5+体育赛事')).toBe('CCTV-5+ 体育赛事');
    expect(cleanChannelName('央视一套')).toBe('CCTV-1 综合');
    expect(cleanChannelName('CCTV-4K')).toBe('CCTV-4K 超高清');
    expect(cleanChannelName('CCTV-8K')).toBe('CCTV-8K 超高清');
  });

  it('去清晰度/画质后缀', () => {
    expect(cleanChannelName('湖南卫视高清')).toBe('湖南卫视');
    expect(cleanChannelName('湖南卫视HD')).toBe('湖南卫视');
    expect(cleanChannelName('东方卫视超清')).toBe('东方卫视');
    expect(cleanChannelName('珠江频道720P')).toBe('珠江频道');
    expect(cleanChannelName('广东体育蓝光')).toBe('广东体育');
    expect(cleanChannelName('CCTV5体育频道HD')).toBe('CCTV-5 体育');
    expect(cleanChannelName('浙江卫视标清')).toBe('浙江卫视');
  });

  it('去线路/来源后缀与括号备注', () => {
    expect(cleanChannelName('湖南卫视(电信)')).toBe('湖南卫视');
    expect(cleanChannelName('CCTV-1（超清）')).toBe('CCTV-1 综合');
    expect(cleanChannelName('广东珠江IPV6')).toBe('广东珠江');
    expect(cleanChannelName('上海都市频道_电信')).toBe('上海都市频道');
  });

  it('多层后缀循环剥离', () => {
    expect(cleanChannelName('深圳卫视高清超清')).toBe('深圳卫视');
    expect(cleanChannelName('北京卫视-蓝光-HD')).toBe('北京卫视');
  });

  it('普通名保持不变', () => {
    expect(cleanChannelName('凤凰中文台')).toBe('凤凰中文台');
    expect(cleanChannelName('翡翠台')).toBe('翡翠台');
  });

  it('空名容错', () => {
    expect(cleanChannelName('')).toBe('');
  });
});

describe('classifyChannel 分类', () => {
  it('央视', () => {
    expect(classifyChannel('CCTV-1 综合')).toBe('央视');
    expect(classifyChannel('CCTV-13 新闻')).toBe('央视');
    expect(classifyChannel('CGTN')).toBe('央视');
    expect(classifyChannel('CCTV-4K 超高清')).toBe('央视');
  });

  it('卫视', () => {
    expect(classifyChannel('湖南卫视')).toBe('卫视');
    expect(classifyChannel('浙江卫视', '卫星频道')).toBe('卫视');
    expect(classifyChannel('东方卫视超清', '央视频道')).toBe('卫视');
  });

  it('体育', () => {
    expect(classifyChannel('CCTV-5 体育')).toBe('体育');
    expect(classifyChannel('五星体育')).toBe('体育');
    expect(classifyChannel('广东体育', '体育')).toBe('体育');
  });

  it('少儿', () => {
    expect(classifyChannel('CCTV-14 少儿')).toBe('少儿');
    expect(classifyChannel('金鹰卡通')).toBe('少儿');
    expect(classifyChannel('卡酷少儿')).toBe('少儿');
  });

  it('纪实/影视', () => {
    expect(classifyChannel('CCTV-9 纪录')).toBe('纪实/影视');
    expect(classifyChannel('第一剧场')).toBe('纪实/影视');
    expect(classifyChannel('风云剧场')).toBe('纪实/影视');
  });

  it('地方', () => {
    expect(classifyChannel('广东珠江')).toBe('地方');
    expect(classifyChannel('上海新闻综合')).toBe('地方');
    expect(classifyChannel('湖南都市')).toBe('地方');
  });

  it('其他', () => {
    expect(classifyChannel('某神秘频道')).toBe('其他');
  });
});

describe('inferQuality 质量推断', () => {
  it('从名称推断', () => {
    expect(inferQuality('CCTV-4K 超高清')).toBe('4K');
    expect(inferQuality('湖南卫视蓝光')).toBe('1080P');
    expect(inferQuality('湖南卫视1080P')).toBe('1080P');
    expect(inferQuality('CCTV-1 高清')).toBe('720P');
    expect(inferQuality('CCTV-1 720P')).toBe('720P');
    expect(inferQuality('某频道标清')).toBe('SD');
    expect(inferQuality('某频道500P')).toBe('SD');
  });

  it('从 URL 推断', () => {
    expect(inferQuality('某频道', 'http://x/cctv4k/index.m3u8')).toBe('4K');
    expect(inferQuality('某频道', 'http://x/live2160.m3u8')).toBe('4K');
    expect(inferQuality('某频道', 'http://x/hd720/live.m3u8')).toBe('720P');
    expect(inferQuality('某频道', 'http://x/fhd1080/live.m3u8')).toBe('1080P');
  });

  it('默认 SD（宁低勿高）', () => {
    expect(inferQuality('普通频道')).toBe('SD');
    expect(inferQuality('普通频道', 'http://x/live.m3u8')).toBe('SD');
  });
});

describe('classifyChannelFull 综合输出', () => {
  it('CCTV1综合 → 央视/SD/CCTV-1 综合', () => {
    expect(classifyChannelFull('CCTV1综合')).toEqual({
      group: '央视',
      quality: 'SD',
      cleanName: 'CCTV-1 综合',
    });
  });

  it('湖南卫视高清 → 卫视/720P/湖南卫视', () => {
    expect(classifyChannelFull('湖南卫视高清')).toEqual({
      group: '卫视',
      quality: '720P',
      cleanName: '湖南卫视',
    });
  });

  it('CCTV-4K 超高清 → 央视/4K', () => {
    expect(classifyChannelFull('CCTV4K超高清')).toEqual({
      group: '央视',
      quality: '4K',
      cleanName: 'CCTV-4K 超高清',
    });
  });

  it('分组参与分类', () => {
    expect(classifyChannelFull('某比赛直播', '体育').group).toBe('体育');
  });
});

describe('defnToQuality 官方档位映射', () => {
  it('档位 → 徽标', () => {
    expect(defnToQuality('uhd')).toBe('4K');
    expect(defnToQuality('fhd')).toBe('1080P');
    expect(defnToQuality('shd')).toBe('720P');
    expect(defnToQuality('hd')).toBe('SD');
    expect(defnToQuality('sd')).toBe('SD');
    expect(defnToQuality('unknown')).toBe('SD');
  });
});

describe('channelSortKey 排序键', () => {
  it('CCTV 按号段排序', () => {
    const list = ['CCTV-13 新闻', 'CCTV-1 综合', 'CCTV-2 财经'].map(channelSortKey);
    expect([...list].sort()).toEqual(['A0001', 'A0002', 'A0013']);
  });

  it('4K 频道排在最后（号段 1004）', () => {
    expect(channelSortKey('CCTV-4K 超高清')).toBe('A1004');
  });

  it('非 CCTV 用名称排序', () => {
    expect(channelSortKey('湖南卫视').startsWith('B')).toBe(true);
  });
});
