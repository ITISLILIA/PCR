import { describe, expect, it } from 'vitest';
import { artworkEntries, normalizeAlbum, normalizeArtists, nowPlayingMeta, oneLine } from './now-playing-meta';
import type { MusicTrack } from '@/lib/types';

const base: MusicTrack = {
  sourceKey: 'netease',
  id: '1',
  source: 'netease',
  name: '慢冷',
  artist: ['梁静茹'],
  album: '',
  duration: 200,
};

describe('正在播放元数据规范化', () => {
  it('单行化：换行/制表符/连续空白压成一个空格', () => {
    expect(oneLine('  a\r\nb\tc   d  ')).toBe('a b c d');
    expect(oneLine('\u00a0x\u00a0')).toBe('x');
    expect(oneLine(undefined)).toBe('');
  });

  it('歌手用「, 」连接并去重，剔除未知歌手', () => {
    expect(normalizeArtists(['周杰伦', '费玉清'])).toBe('周杰伦, 费玉清');
    expect(normalizeArtists(['A', 'A', '', '未知歌手'])).toBe('A');
    expect(normalizeArtists(undefined)).toBe('');
  });

  it('专辑未知时留空，不回退成占位串', () => {
    expect(normalizeAlbum('未知专辑')).toBe('');
    expect(normalizeAlbum('  告白气球 ')).toBe('告白气球');
  });

  it('标题为空时兜底「未知曲目」，不把空串交给系统', () => {
    expect(nowPlayingMeta(null).title).toBe('');
    expect(nowPlayingMeta({ ...base, name: '  ' }).title).toBe('未知曲目');
    const meta = nowPlayingMeta({ ...base, artist: ['A', 'B'], album: '专辑名' });
    expect(meta).toEqual({ title: '慢冷', artist: 'A, B', album: '专辑名' });
  });

  it('artwork 只接受可解码地址，尺寸声明不造假', () => {
    expect(artworkEntries('')).toEqual([]);
    expect(artworkEntries('blob:http://x/1')).toEqual([]);
    expect(artworkEntries('https://p2.music.126.net/a==/1.jpg')[0]).toEqual({
      src: 'https://p2.music.126.net/a==/1.jpg',
      sizes: '512x512',
      type: 'image/jpeg',
    });
    expect(artworkEntries('https://x/y.png')[0].type).toBe('image/png');
  });
});
