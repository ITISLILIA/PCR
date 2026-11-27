import { describe, it, expect } from 'vitest';
import {
  parseLrc,
  parseLyricPair,
  mergeTranslation,
  findActiveLine,
  plainLyricLines,
  parseSyncedLyric,
  parseYrc,
  parseKrc,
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

describe('YRC 标准文本解析（公开格式规范，无真实上游样本）', () => {
  // 格式依据：Lyricify 歌词指南 https://docs.lyricify.app/lyrics/guide/
  // 与 home-lb 文档 https://github.com/sxlb/home-lb/blob/master/docs/09-lyrics.md
  // `[startMs,durMs]字(relMs,durMs,0)...`
  // 标准 YRC 字标签的 start 是绝对毫秒，不是行内相对偏移
  const YRC = [
    '[ti:测试]',
    '[1234,3000](1234,600,0)故(1834,600,0)事(2434,600,0)的(3034,600,0)小(3634,600,0)黄(4234,600,0)花',
    '[5000,2000](5000,900,0)从(5900,1100,0)出(7000,900,0)生',
  ].join('\n');

  it('解析字级 time/endTime（毫秒→秒，endTime 来自真实 duration）', () => {
    const r = parseYrc(YRC);
    expect(r).not.toBeNull();
    expect(r!.mode).toBe('word');
    expect(r!.lines).toHaveLength(2);
    const first = r!.lines[0];
    expect(first.time).toBeCloseTo(1.234, 3);
    expect(first.text).toBe('故事的小黄花');
    expect(first.words).toHaveLength(6);
    expect(first.words[0].time).toBeCloseTo(1.234, 3);
    expect(first.words[0].endTime).toBeCloseTo(1.834, 3);
    expect(first.words[1].time).toBeCloseTo(1.834, 3);
    expect(first.words[5].endTime).toBeCloseTo(4.834, 3);
    expect(first.endTime).toBeCloseTo(4.834, 3);
  });

  it('字块中间的空格按原样保留（不把 hello world 拼成 helloworld）', () => {
    const synced = parseSyncedLyric(
      undefined,
      undefined,
      '[10000,1000](10000,400,0)hello (10400,600,0)world'
    );
    expect(synced.mode).toBe('word');
    expect(synced.lines[0].words[0].text).toBe('hello ');
    expect(synced.lines[0].words[1].text).toBe('world');
    expect(synced.lines[0].words[0].time).toBeCloseTo(10, 3);
    expect(synced.lines[0].words[1].time).toBeCloseTo(10.4, 3);
  });

  it('parseSyncedLyric 第三参 yrc-only（lrc 为空）也能出逐字', () => {
    const synced = parseSyncedLyric(undefined, undefined, YRC);
    expect(synced.mode).toBe('word');
    expect(synced.lines[0].words.length).toBeGreaterThan(1);
    expect(synced.lines[0].words[0].endTime).toBeDefined();
  });

  it('单块 yrc-only（mode=line）保留有效行，不让合法 YRC 被丢空', () => {
    // 单行仅一个字级标签：parseYrc 返回 mode='line'（未达逐字阈值），但行本身有效。
    const yrc = '[1000,1500](1000,500,0)我';
    expect(parseYrc(yrc)?.mode).toBe('line');
    const synced = parseSyncedLyric(undefined, undefined, yrc);
    expect(synced.mode).toBe('line');
    expect(synced.lines).toHaveLength(1);
    expect(synced.lines[0].time).toBeCloseTo(1, 3);
    expect(synced.lines[0].text).toBe('我');
    expect(synced.lines[0].words[0].time).toBeCloseTo(1, 3);
    expect(synced.lines[0].words[0].endTime).toBeCloseTo(1.5, 3);
  });

  it('yrc 同时带 tlyric 时保留译文语义', () => {
    const synced = parseSyncedLyric(undefined, '[00:01.234]故事的小黄花', YRC);
    expect(synced.hasTranslation).toBe(true);
    expect(synced.lines[0].translation).toBe('故事的小黄花');
  });

  it('offset 行参与字级时间校准', () => {
    const synced = parseSyncedLyric(undefined, undefined, '[offset:234]\n' + YRC);
    expect(synced.lines[0].time).toBeCloseTo(1.0, 3);
    expect(synced.lines[0].words[0].time).toBeCloseTo(1.0, 3);
  });

  it('非法 / 混合 / 无字标签的 YRC 回退到 LRC 行级，不伪造字级', () => {
    expect(parseYrc('not yrc')).toBeNull();
    expect(parseYrc('{"lyrics":[{"time":1234}]}')).toBeNull();
    const bad = '[1234,3000]故事的小黄花';
    expect(parseYrc(bad)).toBeNull();
    const fallback = parseSyncedLyric('[00:05.00]只有行级', null, bad);
    expect(fallback.mode).toBe('line');
    expect(fallback.lines[0].words).toEqual([]);
  });

  it('Enhanced LRC 同块多字不再均分：一个时间戳块一个 word', () => {
    const synced = parseSyncedLyric('[00:10.00]<00:10.00>Hello world<00:11.00>again');
    expect(synced.mode).toBe('word');
    // 原实现会把 'Hello world' 按字数均分伪造时间；现在保留原始 chunk
    expect(synced.lines[0].words[0].text).toBe('Hello world');
    expect(synced.lines[0].words[0].time).toBeCloseTo(10, 3);
    expect(synced.lines[0].words[0].endTime).toBeCloseTo(11, 3);
    expect(synced.lines[0].words[1].text).toBe('again');
    expect(synced.lines[0].words[1].endTime).toBeUndefined(); // 尾块无真实终点
  });
});

describe('KRC 已解码逐字文本解析（真实 decodeContent 样本）', () => {
  // 真实上游样本（酷狗开放接口 decodeContent，fmt=krc&decode=true）：
  // 行标签 [lineStartMs,lineDurationMs] 为绝对时间；字标签 <relMs,durationMs,volume>
  // 中 rel 是行内相对毫秒、duration 是真实持续，行 start + rel 才是字绝对时间。
  const KRC = [
    '[ti:泡沫]',
    '[49874,3332]<0,383,0>吹<383,441,0>着<824,365,0>泡<1189,498,0>沫',
    '[55210,2880]<0,420,0>阳<420,500,0>光<920,460,0>下'
  ].join('\n');

  it('解析真实 KRC：行绝对起点 + 字相对起点 → 绝对字时间，duration 作真实 endTime', () => {
    const r = parseKrc(KRC);
    expect(r).not.toBeNull();
    expect(r!.mode).toBe('word');
    expect(r!.lines).toHaveLength(2);
    const first = r!.lines[0];
    expect(first.time).toBeCloseTo(49.874, 3);
    expect(first.text).toBe('吹着泡沫');
    expect(first.words).toHaveLength(4);
    expect(first.words[0].time).toBeCloseTo(49.874, 3);
    expect(first.words[0].endTime).toBeCloseTo(50.257, 3);
    expect(first.words[1].time).toBeCloseTo(50.257, 3);
    expect(first.words[1].endTime).toBeCloseTo(50.698, 3);
    expect(first.words[3].endTime).toBeCloseTo(51.561, 3);
    expect(first.endTime).toBeCloseTo(51.561, 3);
    const second = r!.lines[1];
    expect(second.time).toBeCloseTo(55.21, 3);
    expect(second.words[0].time).toBeCloseTo(55.21, 3);
  });

  it('第四参数 volume 可为空/非数字，按真实 KRC 容忍解析', () => {
    const r = parseKrc('[1000,1000]<0,400,>ok<400,600,85>go');
    expect(r).not.toBeNull();
    expect(r!.lines[0].words).toHaveLength(2);
    expect(r!.lines[0].words[0].text).toBe('ok');
    expect(r!.lines[0].words[0].endTime).toBeCloseTo(1.4, 3);
  });

  it('字块内真实空格原样保留，不把 hello world 拼成 helloworld', () => {
    const synced = parseSyncedLyric(undefined, undefined, undefined,
      '[10000,1000]<0,400,0>hello <400,600,0>world');
    expect(synced.mode).toBe('word');
    expect(synced.lines[0].words[0].text).toBe('hello ');
    expect(synced.lines[0].words[1].text).toBe('world');
    expect(synced.lines[0].words[0].time).toBeCloseTo(10, 3);
    expect(synced.lines[0].words[1].time).toBeCloseTo(10.4, 3);
    expect(synced.lines[0].text).toBe('hello world');
  });

  it('多字一块保留原始块，绝不按字数均分或拆分', () => {
    const synced = parseSyncedLyric(undefined, undefined, undefined,
      '[20000,2000]<0,900,0>因为爱<900,1100,0>所以');
    expect(synced.mode).toBe('word'); // 两块都有真实字级戳，覆盖达标；块本身仍原样保留
    expect(synced.lines[0].words).toHaveLength(2);
    expect(synced.lines[0].words[0].text).toBe('因为爱');
    expect(synced.lines[0].words[0].endTime).toBeCloseTo(20.9, 3);
    expect(synced.lines[0].words[1].text).toBe('所以');
  });

  it('单块 KRC 保留为有效行（mode=line，不丢空）', () => {
    const krc = '[1000,1500]<0,500,0>我';
    expect(parseKrc(krc)?.mode).toBe('line');
    const synced = parseSyncedLyric(undefined, undefined, undefined, krc);
    expect(synced.mode).toBe('line');
    expect(synced.lines).toHaveLength(1);
    expect(synced.lines[0].time).toBeCloseTo(1, 3);
    expect(synced.lines[0].text).toBe('我');
    expect(synced.lines[0].words).toHaveLength(1);
    expect(synced.lines[0].words[0].time).toBeCloseTo(1, 3);
    expect(synced.lines[0].words[0].endTime).toBeCloseTo(1.5, 3);
  });

  it('真实 KRC 优先于 YRC 与 LRC', () => {
    const lrc = '[00:50.00]行级歌词';
    const yrc = '[50000,2000](50000,1000,0)行(51000,1000,0)级';
    const synced = parseSyncedLyric(lrc, null, yrc, KRC);
    expect(synced.mode).toBe('word');
    expect(synced.lines[0].text).toBe('吹着泡沫');
    expect(synced.lines[0].words[0].text).toBe('吹');
  });

  it('坏 KRC 降级：先 YRC，YRC 也坏则 LRC，不伪造字级', () => {
    expect(parseKrc('not krc')).toBeNull();
    expect(parseKrc('{"lyrics":[]}')).toBeNull();
    expect(parseKrc('[1234,3000]没有字标签')).toBeNull();
    const yrc = '[50000,2000](50000,1000,0)行(51000,1000,0)级';
    const withYrc = parseSyncedLyric('[00:50.00]行级', null, yrc, 'bad krc');
    expect(withYrc.lines[0].text).toBe('行级');
    expect(withYrc.lines[0].words.length).toBeGreaterThan(1);
    const fallback = parseSyncedLyric('[00:50.00]只有行级', null, null, 'bad krc');
    expect(fallback.mode).toBe('line');
    expect(fallback.lines[0].words).toEqual([]);
  });

  it('KRC 带 tlyric 时按时间合并译文语义', () => {
    const synced = parseSyncedLyric(undefined, '[00:49.874]吹着泡沫', undefined, KRC);
    expect(synced.hasTranslation).toBe(true);
    expect(synced.lines[0].translation).toBe('吹着泡沫');
  });

  it('脏 KRC 行混入有效行时跳过脏行、不抛错', () => {
    const mixed = 'garbage line\n[1000,1000]<0,500,0>我<500,500,0>好\n[bad,data]x\n[3000,1000]<0,500,0>你<500,500,0>好';
    expect(() => parseKrc(mixed)).not.toThrow();
    const r = parseKrc(mixed);
    expect(r).not.toBeNull();
    expect(r!.lines).toHaveLength(2);
    expect(r!.lines.map((l) => l.time)).toEqual([1, 3]);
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
