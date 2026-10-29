import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  kuwoAdapter,
  normalizeKuwoTrack,
  kuwoLrclistToLrc,
  MUSIC_SOURCE_KEYS,
  isMusicSourceKey,
  normalizeMusicSourceKey,
  musicSourceEndpoint,
  KUWO_API,
  getAdapter,
} from './sources';
import { fetchUpstream } from '@/lib/fetch-utils';

// 全部单测都 mock 掉上游请求：公开 API 不稳定，测试绝不能依赖网络
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchUpstream: vi.fn() };
});

const mockedFetch = vi.mocked(fetchUpstream);

/** 构造一个 fetchUpstream 返回值 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  mockedFetch.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('kuwo 适配器注册', () => {
  it('MUSIC_SOURCE_KEYS / isMusicSourceKey / normalizeMusicSourceKey 支持 kuwo', () => {
    expect(MUSIC_SOURCE_KEYS).toContain('kuwo');
    expect(isMusicSourceKey('kuwo')).toBe(true);
    expect(normalizeMusicSourceKey('kuwo')).toBe('kuwo');
    expect(normalizeMusicSourceKey('KUWO')).toBe('kuwo');
    expect(normalizeMusicSourceKey('酷我')).toBe('kuwo');
    // 既有行为不回归
    expect(normalizeMusicSourceKey('joox')).toBe('joox');
    expect(normalizeMusicSourceKey('netease')).toBe('netease');
  });

  it('getAdapter(kuwo) 返回 kuwo 适配器且端点指向 kuwoMusicApi', () => {
    expect(getAdapter('kuwo').key).toBe('kuwo');
    expect(kuwoAdapter.key).toBe('kuwo');
    expect(musicSourceEndpoint('kuwo')).toBe(KUWO_API);
  });
});

describe('kuwo 搜索解析', () => {
  it('解析 {data:{list:[...]}} 并把 rid 原样存为 id/urlId/lyricId', async () => {
    mockedFetch.mockResolvedValueOnce(
      jsonResponse({
        data: {
          list: [
            {
              rid: '973001-C41E80A18D1448FA47086372999C7F43',
              name: '海阔天空',
              artist: 'Beyond',
              pic: 'https://img.kuwo.cn/cover.jpg',
              album: '乐与怒',
            },
            { rid: 12345, name: '纯数字 rid', artist: '某歌手' },
          ],
        },
      })
    );
    const list = await kuwoAdapter.search({ keyword: '海阔天空', page: 1, limit: 50 });
    expect(list).toHaveLength(2);
    // rid 形如 973001-C41E80A18D1448FA47086372999C7F43，必须原样传递（含连字符）
    expect(list[0].id).toBe('973001-C41E80A18D1448FA47086372999C7F43');
    expect(list[0].urlId).toBe('973001-C41E80A18D1448FA47086372999C7F43');
    expect(list[0].lyricId).toBe('973001-C41E80A18D1448FA47086372999C7F43');
    expect(list[0].sourceKey).toBe('kuwo');
    expect(list[0].source).toBe('kuwo');
    expect(list[0].name).toBe('海阔天空');
    expect(list[0].artist).toEqual(['Beyond']);
    expect(list[0].picId).toBe('https://img.kuwo.cn/cover.jpg');
    expect(list[1].id).toBe('12345');
  });

  it('search 请求打到 /kuwo/search/searchMusicBykeyWord 且 key 参数是中文关键词', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ data: { list: [] } }));
    await kuwoAdapter.search({ keyword: '晴天', page: 1, limit: 30 });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const url = String(mockedFetch.mock.calls[0][0]);
    expect(url).toContain('/kuwo/search/searchMusicBykeyWord');
    expect(url).toContain('key=' + encodeURIComponent('晴天'));
  });

  it('limit 做本地截断（该接口不支持分页）', async () => {
    const list = Array.from({ length: 30 }, (_, i) => ({
      rid: 'r' + i,
      name: '歌' + i,
      artist: '歌手',
    }));
    mockedFetch.mockResolvedValueOnce(jsonResponse({ data: { list } }));
    const out = await kuwoAdapter.search({ keyword: 'x', page: 1, limit: 5 });
    expect(out).toHaveLength(5);
  });

  it('缺 rid 或歌名的条目被跳过，不产出脏曲目', () => {
    expect(normalizeKuwoTrack({ rid: '', name: 'x' })).toBeNull();
    expect(normalizeKuwoTrack({ rid: 'r1', name: '' })).toBeNull();
    expect(normalizeKuwoTrack({})).toBeNull();
  });
});

describe('kuwo 取直链与 data.code 降级', () => {
  it('data.code === 200 时返回真实 mp3 直链（来自酷狗 CDN）', async () => {
    mockedFetch.mockResolvedValueOnce(
      jsonResponse({ data: { code: 200, url: 'http://fsmobile.kugou.com/song/abc.mp3' } })
    );
    const r = await kuwoAdapter.resolveUrl({ id: 'r-1', urlId: 'r-1', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] }, 320);
    expect(r.url).toBe('http://fsmobile.kugou.com/song/abc.mp3');
    expect(r.error).toBeUndefined();
    const url = String(mockedFetch.mock.calls[0][0]);
    expect(url).toContain('/kuwo/url');
    expect(url).toContain('mid=r-1');
  });

  it('data.code !== 200 时降级：返回 error 而非抛错（走 server 候选回退）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ data: { code: 201, url: '', msg: '版权受限' } }));
    const r = await kuwoAdapter.resolveUrl({ id: 'r-2', urlId: 'r-2', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] }, 320);
    expect(r.url).toBeUndefined();
    expect(r.error).toBe('版权受限');
  });

  it('data.code === 200 但缺 url 也降级', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ data: { code: 200, url: '' } }));
    const r = await kuwoAdapter.resolveUrl({ id: 'r-3', urlId: 'r-3', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] }, 320);
    expect(r.url).toBeUndefined();
    expect(r.error).toBeTruthy();
  });

  it('返回结构缺 data 时降级为格式异常', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({}));
    const r = await kuwoAdapter.resolveUrl({ id: 'r-4', urlId: 'r-4', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] }, 320);
    expect(r.url).toBeUndefined();
    expect(r.error).toContain('格式异常');
  });
});

describe('kuwo 歌词：lrclist → MusicLyric', () => {
  it('把 lrclist（time 为秒字符串）转成标准 LRC 文本', async () => {
    mockedFetch.mockResolvedValueOnce(
      jsonResponse({
        data: {
          lrclist: [
            { time: '0', lineLyric: '作词 : 黄家驹' },
            { time: '18.466', lineLyric: '今天我 寒夜里看雪飘过' },
            { time: '88.276', lineLyric: '哪会怕有一天只你共我' },
          ],
        },
      })
    );
    const r = await kuwoAdapter.lyric({ id: 'r-1', lyricId: 'r-1', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] });
    expect(typeof r.lrc).toBe('string');
    const lrc = r.lrc || '';
    expect(lrc).toContain('[00:00.00]作词 : 黄家驹');
    expect(lrc).toContain('[00:18.47]今天我 寒夜里看雪飘过');
    expect(lrc).toContain('[01:28.28]哪会怕有一天只你共我');
    const url = String(mockedFetch.mock.calls[0][0]);
    expect(url).toContain('/kuwo/lrc');
    expect(url).toContain('musicId=r-1');
  });

  it('kuwoLrclistToLrc 覆盖 time 为数字与缺省的情况', () => {
    expect(kuwoLrclistToLrc([{ time: 5, lineLyric: 'a' }])).toBe('[00:05.00]a');
    expect(kuwoLrclistToLrc([{ lineLyric: 'b' }])).toBe('[00:00.00]b');
    expect(kuwoLrclistToLrc([])).toBe('');
    expect(kuwoLrclistToLrc([{ time: 'abc', lineLyric: 'c' }])).toBe('[00:00.00]c');
  });

  it('lrclist 为空时返回空 MusicLyric', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ data: { lrclist: [] } }));
    const r = await kuwoAdapter.lyric({ id: 'r-2', lyricId: 'r-2', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] });
    expect(r.lrc).toBeUndefined();
  });

  it('返回结构缺 lrclist 时返回空 MusicLyric 而非抛错', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({}));
    const r = await kuwoAdapter.lyric({ id: 'r-3', lyricId: 'r-3', source: 'kuwo', name: '测试歌', artist: ['测试歌手'] });
    expect(r.lrc).toBeUndefined();
    expect(r.tlyric).toBeUndefined();
  });
});

describe('kuwo 封面', () => {
  it('pic 直接返回完整 URL（搜索结果的 pic 即封面地址）', () => {
    expect(kuwoAdapter.pic('https://img.kuwo.cn/cover.jpg')).toEqual({ url: 'https://img.kuwo.cn/cover.jpg' });
  });

  it('picId 为空时返回 null', () => {
    expect(kuwoAdapter.pic('')).toBeNull();
  });
});
