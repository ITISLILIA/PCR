import { describe, it, expect } from 'vitest';
import {
  parseLrc,
  parseLyricPair,
  mergeTranslation,
  findActiveLine,
  plainLyricLines,
} from './lrc-parse';

describe('parseLrc 基础解析', () => {
  it('解析标准 LRC 行并换算成秒', () => {
    const { lines } = parseLrc(
      ['[00:00.000] 作词 : 黄家驹', '[00:18.466] 今天我 寒夜里看雪飘过', '[01:28.276] 哪会怕有一天只你共我'].join('\n')
    );
    expect(lines).toHaveLength(3);
    expect(lines[1].time).toBeCloseTo(18.466, 3);
    expect(lines[1].text).toBe('今天我 寒夜里看雪飘过');
    expect(lines[2].time).toBeCloseTo(88.276, 3);
  });

  it('一行多个时间标签会展开成多行', () => {
    const { lines } = parseLrc('[00:10.00][01:20.00]副歌重复');
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.text)).toEqual(['副歌重复', '副歌重复']);
    expect(lines[1].time).toBe(80);
  });

  it('毫秒位 1~3 位都能正确补零', () => {
    const { lines } = parseLrc('[00:01.5]a\n[00:02.25]b\n[00:03.125]c');
    expect(lines[0].time).toBeCloseTo(1.5, 3);
    expect(lines[1].time).toBeCloseTo(2.25, 3);
    expect(lines[2].time).toBeCloseTo(3.125, 3);
  });

  it('识别元信息标签且不把它们当成歌词行', () => {
    const { meta, lines } = parseLrc(['[ti:海阔天空]', '[ar:Beyond]', '[al:乐与怒]', '[by:网易云]', '[00:01.00]歌词'].join('\n'));
    expect(meta.title).toBe('海阔天空');
    expect(meta.artist).toBe('Beyond');
    expect(meta.album).toBe('乐与怒');
    expect(meta.by).toBe('网易云');
    expect(lines).toHaveLength(1);
  });

  it('offset 正数让歌词整体提前（time - offset/1000）', () => {
    const { lines, meta } = parseLrc('[offset:+500]\n[00:10.000]一句');
    expect(meta.offset).toBe(500);
    expect(lines[0].time).toBeCloseTo(9.5, 3);
  });

  it('offset 扣到负数时钳制为 0', () => {
    const { lines } = parseLrc('[offset:+5000]\n[00:01.000]一句');
    expect(lines[0].time).toBe(0);
  });

  it('剥离增强型逐字时间戳，只保留文本', () => {
    const { lines } = parseLrc('[00:10.00]<00:10.00>逐<00:10.50>字<00:11.00>歌词');
    expect(lines[0].text).toBe('逐字歌词');
  });

  it('按时间排序（乱序输入也能正确排序）', () => {
    const { lines } = parseLrc('[00:20.00]后\n[00:05.00]前');
    expect(lines.map((l) => l.text)).toEqual(['前', '后']);
  });

  it('空歌词输入返回空数组且不抛错', () => {
    expect(parseLrc('').lines).toHaveLength(0);
    expect(parseLrc(undefined).lines).toHaveLength(0);
    expect(parseLrc(null).lines).toHaveLength(0);
  });

  it('只有时间没有文本的行保留为间奏占位', () => {
    const { lines } = parseLrc('[00:10.00]\n[00:20.00]有词');
    expect(lines).toHaveLength(2);
    expect(lines[0].text).toBe('');
    expect(lines[1].text).toBe('有词');
  });

  it('脏数据（杂乱文本）不抛错', () => {
    expect(() => parseLrc('这不是歌词\n<a href=>xx</a>\n[99:99]')).not.toThrow();
  });

  it('timed 标记：有 [mm:ss] 时间标签才为 true', () => {
    expect(parseLrc('[00:01.00]a').timed).toBe(true);
    expect(parseLrc('纯文本歌词').timed).toBe(false);
  });
});

describe('翻译歌词合并', () => {
  it('按时间戳对齐合并翻译', () => {
    const main = parseLrc('[00:10.00]hello\n[00:20.00]world').lines;
    const trans = parseLrc('[00:10.00]你好\n[00:20.00]世界').lines;
    const merged = mergeTranslation(main, trans);
    expect(merged[0].translation).toBe('你好');
    expect(merged[1].translation).toBe('世界');
  });

  it('80ms 容差内也能对齐', () => {
    const main = parseLrc('[00:10.00]hello').lines;
    const trans = parseLrc('[00:10.05]你好').lines;
    expect(mergeTranslation(main, trans)[0].translation).toBe('你好');
  });

  it('没有对应翻译时保留 undefined', () => {
    const main = parseLrc('[00:10.00]a\n[00:30.00]b').lines;
    const trans = parseLrc('[00:10.00]甲').lines;
    const merged = mergeTranslation(main, trans);
    expect(merged[0].translation).toBe('甲');
    expect(merged[1].translation).toBeUndefined();
  });

  it('parseLyricPair 无翻译时原样返回', () => {
    const r = parseLyricPair('[00:01.00]x', null);
    expect(r.lines[0].text).toBe('x');
    expect(r.lines[0].translation).toBeUndefined();
  });
});

describe('findActiveLine 当前行定位', () => {
  const lines = parseLrc('[00:10.00]a\n[00:20.00]b\n[00:30.00]c').lines;

  it('前奏返回 -1', () => {
    expect(findActiveLine(lines, 0)).toBe(-1);
    expect(findActiveLine(lines, 9.5)).toBe(-1);
  });

  it('正好落在时间点上命中该行', () => {
    expect(findActiveLine(lines, 10)).toBe(0);
    expect(findActiveLine(lines, 20)).toBe(1);
  });

  it('两行之间命中前一行', () => {
    expect(findActiveLine(lines, 25)).toBe(1);
  });

  it('超过最后一行命中最后一行', () => {
    expect(findActiveLine(lines, 999)).toBe(2);
  });

  it('空数组与非有限值返回 -1', () => {
    expect(findActiveLine([], 10)).toBe(-1);
    expect(findActiveLine(lines, NaN)).toBe(-1);
  });
});

describe('非标准时间标签（真实上游数据）', () => {
  it('末尾带时长后缀的 [mm:ss.xx-N] 要被吃掉而不是留在文本里', () => {
    // 真实事故：某首歌的 LRC 是 [00:00.00-1] 编曲：Boysick，正则只认 [..] 直接结束，
    // 于是整个标签原样渲染进了沉浸歌词页。
    const { lines, timed } = parseLrc('[00:00.00-1] 编曲：Boysick\n[00:12.30-2] 第一句歌词');
    expect(timed).toBe(true);
    expect(lines.map((l) => l.text)).toEqual(['编曲：Boysick', '第一句歌词']);
    expect(lines.every((l) => !l.text.includes('[00:'))).toBe(true);
    expect(lines[1].time).toBeCloseTo(12.3, 3);
  });

  it('毫秒段也用冒号分隔的 [mm:ss:xx] 同样可解析', () => {
    const { lines } = parseLrc('[01:02:50] 一句');
    expect(lines[0].time).toBeCloseTo(62.5, 3);
    expect(lines[0].text).toBe('一句');
  });

  it('多标签行里带后缀的每个标签都要计入时间轴', () => {
    const { lines } = parseLrc('[00:10.00-1][00:20.00-3] 副歌');
    expect(lines.map((l) => Math.round(l.time))).toEqual([10, 20]);
    expect(lines.map((l) => l.text)).toEqual(['副歌', '副歌']);
  });
});

describe('plainLyricLines 无时间轴降级', () => {
  it('纯文本按行拆分', () => {
    expect(plainLyricLines('第一句\n第二句')).toEqual([
      { time: 0, text: '第一句' },
      { time: 0, text: '第二句' },
    ]);
  });

  it('有时间轴时直接返回解析结果', () => {
    const lines = plainLyricLines('[00:05.00]一句');
    expect(lines[0].time).toBe(5);
  });

  it('空输入返回空数组', () => {
    expect(plainLyricLines('')).toEqual([]);
    expect(plainLyricLines(undefined)).toEqual([]);
  });
});
