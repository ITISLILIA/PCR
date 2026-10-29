import { describe, expect, it } from 'vitest';
import {
  AGGREGATE_LIMIT,
  aggregateTracks,
  normalizeKey,
  sourceBadge,
  toAggregateSource,
  trackAggregateKey,
} from './aggregate';
import type { MusicTrack } from '@/lib/types';

function track(partial: Partial<MusicTrack> & { id: string; name: string }): MusicTrack {
  return {
    source: 'kuwo',
    artist: [],
    album: '',
    duration: 0,
    ...partial,
  } as MusicTrack;
}

describe('normalizeKey', () => {
  it('去空格/全角转半角/小写', () => {
    expect(normalizeKey('周 杰伦')).toBe(normalizeKey('周杰伦'));
    expect(normalizeKey('ＡＢＣ')).toBe('abc');
    expect(normalizeKey('Daftar Lagu')).toBe('daftarlagu');
  });

  it('空串安全', () => {
    expect(normalizeKey('')).toBe('');
  });
});

describe('trackAggregateKey', () => {
  it('同名同歌手同键（跨源）', () => {
    const a = trackAggregateKey('稻香', ['周杰伦']);
    const b = trackAggregateKey('稻 香', ['周 杰伦']);
    expect(a).toBe(b);
  });

  it('无歌手时只用歌名', () => {
    expect(trackAggregateKey('稻香', [])).toBe(trackAggregateKey('稻香', []));
  });
});

describe('aggregateTracks', () => {
  it('同名同歌手合并 sources，默认源按优先级选 kuwo', () => {
    const items = aggregateTracks([
      track({ source: 'netease', id: 'n1', name: '稻香', artist: ['周杰伦'], duration: 223 }),
      track({ source: 'kuwo', id: 'k1', name: '稻香', artist: ['周杰伦'], duration: 224 }),
      track({ source: 'luoxue', id: 'l1', name: '稻香', artist: ['周杰伦'], duration: 223 }),
    ]);
    expect(items).toHaveLength(1);
    const it0 = items[0];
    expect(it0.sources).toHaveLength(3);
    expect(it0.defaultSource.source).toBe('kuwo');
    expect(it0.complete).toBe(true);
  });

  it('同名不同歌手不合并', () => {
    const items = aggregateTracks([
      track({ id: 'a1', name: '稻香', artist: ['周杰伦'] }),
      track({ id: 'a2', name: '稻香', artist: ['其他人'] }),
    ]);
    expect(items).toHaveLength(2);
  });

  it('脏数据（无 id/无歌名）被丢弃', () => {
    const items = aggregateTracks([
      track({ id: '', name: 'x' }),
      track({ id: 'b1', name: '' }),
      track({ id: 'b2', name: '稻香' }),
    ]);
    expect(items).toHaveLength(1);
  });

  it('limit 截断且保持首次出现顺序', () => {
    const many = Array.from({ length: AGGREGATE_LIMIT + 10 }, (_, i) =>
      track({ id: 'x' + i, name: '歌' + i, artist: ['歌手' + i] })
    );
    const items = aggregateTracks(many);
    expect(items).toHaveLength(AGGREGATE_LIMIT);
    expect(items[0].title).toBe('歌0');
  });

  it('单源条目 complete 只看时长', () => {
    const items = aggregateTracks([track({ id: 'c1', name: '无时长', artist: ['x'], duration: 0 })]);
    expect(items[0].complete).toBe(false);
  });
});

describe('toAggregateSource / sourceBadge', () => {
  it('luoxue 展示 320k，徽标带中文名', () => {
    const src = toAggregateSource(track({ source: 'luoxue', id: 'l9', name: 'x', artist: [] }));
    expect(src.br).toBe(320);
    expect(sourceBadge(src)).toBe('落雪 320k');
  });
});
