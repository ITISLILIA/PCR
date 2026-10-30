import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MusicTrack } from '@/lib/types';
import {
  buildMusicPushMedia,
  buildVideoPushMedia,
  isDirectMediaUrl,
  isPushableTrack,
  musicSnapshotOf,
  readNowPlayingSnapshot,
  saveNowPlayingSnapshot,
  MUSIC_NOW_PLAYING_KEY,
  NOW_PLAYING_TTL_MS,
} from './now-playing';

function track(over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    sourceKey: 'netease',
    id: '347230',
    source: 'netease',
    name: '海阔天空',
    artist: ['Beyond'],
    album: '乐与怒',
    picId: '109951163038292176',
    urlId: '347230',
    lyricId: '347230',
    duration: 326,
    ...over,
  };
}

/** 最小 localStorage 垫片（vitest 环境是 node，没有 window） */
class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  clear(): void {
    this.m.clear();
  }
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  (globalThis as unknown as { window: unknown }).window = { localStorage: storage };
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.restoreAllMocks();
});

describe('音乐快照：推送只认真实播放过的曲目', () => {
  it('无曲目 = 不可推送（不得凭空造 url）', () => {
    expect(isPushableTrack(null)).toBe(false);
    expect(isPushableTrack(undefined)).toBe(false);
    expect(buildMusicPushMedia(null as unknown as MusicTrack)).toBeNull();
  });

  it('缺 id 或缺歌名的曲目不可推送', () => {
    expect(isPushableTrack(track({ id: '' }))).toBe(false);
    expect(isPushableTrack(track({ name: '' }))).toBe(false);
    expect(musicSnapshotOf(track({ id: '' }))).toBeNull();
  });

  it('推送载荷带 kind/title/source/artist，url 用音源内 id', () => {
    const media = buildMusicPushMedia(track());
    expect(media).toMatchObject({
      kind: 'music',
      title: '海阔天空',
      url: '347230',
      source: 'netease',
      artist: 'Beyond',
    });
  });

  it('多个歌手用 / 连接', () => {
    expect(buildMusicPushMedia(track({ artist: ['A', 'B'] }))!.artist).toBe('A/B');
  });
});

describe('音乐快照镜像：整页刷新后仍能推送，但会过期', () => {
  it('写入后能读回', () => {
    const snap = musicSnapshotOf(track(), 1000);
    saveNowPlayingSnapshot(snap);
    const back = readNowPlayingSnapshot(2000);
    expect(back?.track.name).toBe('海阔天空');
    expect(back?.at).toBe(1000);
  });

  it('超过 TTL 视为没有（昨天听的歌不会被当成正在播放）', () => {
    saveNowPlayingSnapshot(musicSnapshotOf(track(), 1000));
    expect(readNowPlayingSnapshot(1000 + NOW_PLAYING_TTL_MS - 1)).not.toBeNull();
    expect(readNowPlayingSnapshot(1000 + NOW_PLAYING_TTL_MS + 1)).toBeNull();
  });

  it('坏 JSON / 结构不符一律当没有，不抛错', () => {
    storage.setItem(MUSIC_NOW_PLAYING_KEY, 'not json{{');
    expect(readNowPlayingSnapshot()).toBeNull();
    storage.setItem(MUSIC_NOW_PLAYING_KEY, JSON.stringify({ track: { id: 1 }, at: Date.now() }));
    expect(readNowPlayingSnapshot()).toBeNull();
    storage.setItem(MUSIC_NOW_PLAYING_KEY, JSON.stringify({ track: track(), at: 0 }));
    expect(readNowPlayingSnapshot()).toBeNull();
  });

  it('localStorage 不可用（隐私模式）时写入静默失败、读取返回 null', () => {
    const thrower = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };
    (globalThis as unknown as { window: unknown }).window = { localStorage: thrower };
    expect(() => saveNowPlayingSnapshot(musicSnapshotOf(track()))).not.toThrow();
    expect(readNowPlayingSnapshot()).toBeNull();
  });
});

describe('视频直链判定：只有真媒体地址才允许推送', () => {
  it('常见媒体后缀放行', () => {
    expect(isDirectMediaUrl('https://a.com/x.m3u8')).toBe(true);
    expect(isDirectMediaUrl('https://a.com/x.mp4?token=1')).toBe(true);
    expect(isDirectMediaUrl('https://a.com/x.flv')).toBe(true);
    expect(isDirectMediaUrl('https://a.com/hls/m3u8/index')).toBe(true);
  });

  it('网页地址 / 空串 / 非 http 一律拒绝（绝不拿网页冒充视频）', () => {
    expect(isDirectMediaUrl('')).toBe(false);
    expect(isDirectMediaUrl('https://example.com/detail/123')).toBe(false);
    expect(isDirectMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isDirectMediaUrl('ftp://a.com/x.mp4')).toBe(false);
    expect(isDirectMediaUrl('not-a-url')).toBe(false);
  });
});

describe('视频推送载荷', () => {
  it('多集影片标题带集号（1 基）', () => {
    const media = buildVideoPushMedia({
      title: '某剧',
      url: 'https://a.com/1.m3u8',
      episodeIndex: 2,
      totalEpisodes: 12,
      sourceKey: 'src1',
    });
    expect(media).toMatchObject({ kind: 'video', title: '某剧（第 3 集）', url: 'https://a.com/1.m3u8', source: 'src1' });
  });

  it('单集影片不加集号', () => {
    const media = buildVideoPushMedia({ title: '某电影', url: 'https://a.com/m.mp4', totalEpisodes: 1, episodeIndex: 0 });
    expect(media!.title).toBe('某电影');
  });

  it('无直链 / 网页地址 / 无标题 → null（不伪造）', () => {
    expect(buildVideoPushMedia({ title: 'x', url: '' })).toBeNull();
    expect(buildVideoPushMedia({ title: 'x', url: 'https://a.com/detail/1' })).toBeNull();
    expect(buildVideoPushMedia({ title: '', url: 'https://a.com/x.m3u8' })).toBeNull();
  });

  it('集号越界被夹到合法范围', () => {
    const m = buildVideoPushMedia({ title: 'x', url: 'https://a.com/x.m3u8', episodeIndex: 99, totalEpisodes: 3 });
    expect(m!.title).toBe('x（第 3 集）');
  });
});
