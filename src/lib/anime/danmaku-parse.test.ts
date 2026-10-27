import { describe, expect, it } from 'vitest';

import {
  collapseRepeats,
  filterDanmaku,
  indexDanmakuBySecond,
  mergeDuplicateDanmakus,
  normalizeDanmakuText,
  parseDandanplayComments,
  toHexColor,
  toHalfWidth,
} from './danmaku-parse';
import type { DanmakuItem } from '../types';

describe('danmaku-parse：文本归一化', () => {
  it('全角转半角并去空白标点', () => {
    expect(toHalfWidth('ＡＢＣ１２３　！')).toBe('ABC123 !');
    expect(normalizeDanmakuText(' 哈 哈！！Ha ')).toBe('哈哈ha');
  });

  it('连续 3 个以上相同字符折叠为 3 个', () => {
    expect(collapseRepeats('哈哈哈哈哈哈')).toBe('哈哈哈');
    expect(collapseRepeats('哈哈')).toBe('哈哈');
    expect(collapseRepeats('好!!!')).toBe('好!!!');
    expect(collapseRepeats('好!!!!')).toBe('好!!!');
  });

  it('颜色支持十进制与 #rrggbb/#rgb', () => {
    expect(toHexColor(16711680)).toBe('#ff0000');
    expect(toHexColor('16777215')).toBe('#ffffff');
    expect(toHexColor('#ABC')).toBe('#aabbcc');
    expect(toHexColor('nope')).toBeUndefined();
    expect(toHexColor(undefined)).toBeUndefined();
  });
});

describe('danmaku-parse：dandanplay 解析', () => {
  it('解析 m/p 结构并按时间排序，映射模式', () => {
    const raw = [
      { m: '第一条', p: '12.5,1,16777215,[u1]' },
      { m: '底部', p: '5,4,0000ff' },
      { m: '顶部', p: '3,5,16711680,[u2]' },
      { m: '', p: '1,1,16777215' },
      { m: '坏时间', p: 'abc,1,16777215' },
    ];
    const items = parseDandanplayComments(raw);
    expect(items.map((i) => i.text)).toEqual(['顶部', '底部', '第一条']);
    expect(items.map((i) => i.mode)).toEqual(['top', 'bottom', 'scroll']);
    expect(items[0].color).toBe('#ff0000');
    expect(items[1].color).toBe('#0000ff');
    // 白色是默认色，不写入 color 字段
    expect(items[2].color).toBeUndefined();
    expect(items[2].userId).toBe('[u1]');
  });

  it('非数组输入返回空数组', () => {
    expect(parseDandanplayComments(null)).toEqual([]);
    expect(parseDandanplayComments({})).toEqual([]);
  });
});

describe('danmaku-parse：合并与过滤', () => {
  const base: DanmakuItem[] = [
    { time: 1, text: '前方高能', mode: 'scroll' },
    { time: 2, text: '前方高能', mode: 'scroll' },
    { time: 3, text: '前方高能', mode: 'scroll' },
    { time: 40, text: '前方高能', mode: 'scroll' },
  ];

  it('时间窗内相同文本合并为 xN', () => {
    const merged = mergeDuplicateDanmakus(base, { windowSeconds: 10 });
    expect(merged).toHaveLength(2);
    expect(merged[0].text).toBe('前方高能 x3');
    expect(merged[1].text).toBe('前方高能');
  });

  it('归一化后相同（全角/标点差异）也算重复', () => {
    const merged = mergeDuplicateDanmakus(
      [
        { time: 0, text: '好耶！' },
        { time: 1, text: '好耶!' },
      ],
      { windowSeconds: 10 },
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].text).toBe('好耶! x2');
  });

  it('不同模式不互相合并', () => {
    const merged = mergeDuplicateDanmakus(
      [
        { time: 0, text: '同一句', mode: 'top' },
        { time: 0, text: '同一句', mode: 'bottom' },
      ],
      { windowSeconds: 10 },
    );
    expect(merged).toHaveLength(2);
  });

  it('屏蔽词过滤命中即丢弃（忽略大小写）', () => {
    const items: DanmakuItem[] = [
      { time: 0, text: '剧透警告' },
      { time: 1, text: '正常弹幕' },
      { time: 2, text: 'SPOILER' },
    ];
    expect(filterDanmaku(items, ['剧透', 'spoiler']).map((i) => i.text)).toEqual(['正常弹幕']);
    expect(filterDanmaku(items, [])).toHaveLength(3);
  });

  it('按秒分桶便于播放时取样', () => {
    const map = indexDanmakuBySecond([
      { time: 0.2, text: 'a' },
      { time: 1.9, text: 'b' },
      { time: 1.1, text: 'c' },
    ]);
    expect(map.get(0)?.map((i) => i.text)).toEqual(['a']);
    expect(map.get(1)?.map((i) => i.text)).toEqual(['b', 'c']);
  });
});
