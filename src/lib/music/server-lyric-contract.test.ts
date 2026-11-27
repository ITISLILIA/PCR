import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { MusicSourceConfig, MusicTrack } from '@/lib/types';
import { fetchUpstream } from '@/lib/fetch-utils';

// 歌词服务契约测试：全部上游调用 mock，禁用源绝不允许出网。
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchUpstream: vi.fn() };
});

// 保留 sources.ts 的真实导出（normalizeMusicSourceKey 等），只替换歌词适配入口。
// vi.mock 会被提升到文件顶部，mock 函数必须通过 vi.hoisted 创建。
const { lyricMock, officialMock } = vi.hoisted(() => ({ lyricMock: vi.fn(), officialMock: vi.fn() }));
vi.mock('@/lib/music/sources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/music/sources')>();
  return {
    ...actual,
    getAdapter: vi.fn(() => ({ lyric: lyricMock })),
    neteaseOfficialLyric: officialMock,
  };
});

import { fetchMusicLyric, fetchMusicLyricResponse, __resetMusicCaches } from './server';

const mockedFetch = vi.mocked(fetchUpstream);

function track(over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    sourceKey: 'netease', id: '186016', source: 'netease', name: '晴天', artist: ['周杰伦'],
    album: '叶惠美', lyricId: '186016', duration: 269, ...over,
  };
}

function custom(over: Partial<MusicSourceConfig> = {}): MusicSourceConfig {
  return {
    key: 'custom_test', name: '测试源', url: 'https://example.com/api', type: 'gdstudio', enabled: true,
    ...over,
  };
}

/** Playload with optional yrc — 与 source-engineer 的 task-13 契约一致 */
type LyricPayload = { lrc?: string; tlyric?: string; rlyric?: string; yrc?: string };

beforeEach(() => {
  __resetMusicCaches();
  mockedFetch.mockReset();
  lyricMock.mockReset();
  officialMock.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('fetchMusicLyric 禁用自定义源', () => {
  it('enabled:false 时明确拒绝，不调用适配器、不出网', async () => {
    const disabled = custom({ enabled: false });
    await expect(fetchMusicLyric(track(), disabled)).rejects.toThrow('已禁用');
    expect(lyricMock).not.toHaveBeenCalled();
    expect(officialMock).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('响应层把禁用错误转成中文 error，且不返回歌词', async () => {
    const res = await fetchMusicLyricResponse(track(), custom({ enabled: false }));
    expect(res.lyric).toEqual({});
    expect(res.error).toMatch(/已禁用/);
    expect(lyricMock).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('禁用源不会命中缓存后静默返回歌词', async () => {
    lyricMock.mockResolvedValueOnce({ lrc: '[00:01.00]旧缓存' } as LyricPayload);
    await fetchMusicLyric(track(), custom({ enabled: true }));
    lyricMock.mockClear();
    const res = await fetchMusicLyricResponse(track(), custom({ enabled: false }));
    expect(res.error).toMatch(/已禁用/);
    expect(res.lyric).toEqual({});
    expect(lyricMock).not.toHaveBeenCalled();
  });
});

describe('fetchMusicLyric yrc-only 与空判定', () => {
  it('krc-only 被识别并整体缓存，不被官方覆盖', async () => {
    const krc = '[49874,3332]<0,383,0>吹<383,441,0>着';
    lyricMock.mockResolvedValueOnce({ krc });
    const first = await fetchMusicLyricResponse(track());
    const second = await fetchMusicLyricResponse(track());
    expect(first).toEqual({ lyric: { krc } });
    expect(second).toEqual(first);
    expect(lyricMock).toHaveBeenCalledTimes(1);
    expect(officialMock).not.toHaveBeenCalled();
  });
  it('yrc-only 响应原样保留，不被官方兜底覆盖', async () => {
    const yrc = '[1000,1000](1000,300,0)晴(1300,700,0)天';
    lyricMock.mockResolvedValueOnce({ yrc } as LyricPayload);
    const out = await fetchMusicLyric(track());
    expect(out).toMatchObject({ yrc });
    expect(out.lrc).toBeUndefined();
    expect(officialMock).not.toHaveBeenCalled();
  });

  it('yrc-only 响应不报「暂无歌词」', async () => {
    const yrc = '[1000,1000](1000,1000,0)晴天';
    lyricMock.mockResolvedValueOnce({ yrc } as LyricPayload);
    const res = await fetchMusicLyricResponse(track());
    expect(res.error).toBeUndefined();
    expect((res.lyric as LyricPayload).yrc).toBe(yrc);
  });

  it('空白 / 损坏 yrc 不视为有词，不缓存空壳', async () => {
    lyricMock.mockResolvedValueOnce({ yrc: '   \n\t ' } as LyricPayload);
    officialMock.mockResolvedValueOnce({} as LyricPayload);
    const res = await fetchMusicLyricResponse(track());
    expect(res.error).toBe('该曲目暂无歌词');
    // 空结果未缓存：上游恢复后下一次请求能拿到新词
    lyricMock.mockResolvedValueOnce({ lrc: '[00:01.00]上游恢复' } as LyricPayload);
    officialMock.mockReset();
    const out = await fetchMusicLyric(track());
    expect(out.lrc).toBe('[00:01.00]上游恢复');
  });

  it('有词结果整体缓存（含 yrc-only），repeat 调用不再出网', async () => {
    const yrc = '[2000,3000](2000,600,0)故事的(2600,600,0)小黄花';
    lyricMock.mockResolvedValueOnce({ yrc } as LyricPayload);
    const first = await fetchMusicLyric(track());
    expect((first as LyricPayload).yrc).toBe(yrc);
    const second = await fetchMusicLyric(track());
    expect((second as LyricPayload).yrc).toBe(yrc);
    expect(lyricMock).toHaveBeenCalledTimes(1);
  });

  it('空歌词仍能正常降级到官方接口并缓存', async () => {
    lyricMock.mockResolvedValueOnce({} as LyricPayload);
    officialMock.mockResolvedValueOnce({ lrc: '[00:01.00]官方兜底' } as LyricPayload);
    const out = await fetchMusicLyric(track());
    expect(out.lrc).toBe('[00:01.00]官方兜底');
    expect(officialMock).toHaveBeenCalledTimes(1);
  });

  it('完全无歌词时响应层报「暂无歌词」，且不缓存空结果', async () => {
    lyricMock.mockResolvedValueOnce({} as LyricPayload);
    officialMock.mockResolvedValueOnce({} as LyricPayload);
    const res = await fetchMusicLyricResponse(track());
    expect(res.error).toBe('该曲目暂无歌词');
    lyricMock.mockResolvedValueOnce({ lrc: '[00:02.00]上游恢复' } as LyricPayload);
    officialMock.mockReset();
    const out = await fetchMusicLyric(track());
    expect(out.lrc).toBe('[00:02.00]上游恢复');
  });

  it('自定义源空歌词不触发官方兜底（避免静默换源）', async () => {
    lyricMock.mockResolvedValueOnce({} as LyricPayload);
    const res = await fetchMusicLyricResponse(track(), custom());
    expect(res.error).toBe('该曲目暂无歌词');
    expect(officialMock).not.toHaveBeenCalled();
  });
});
