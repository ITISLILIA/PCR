import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { MusicPlaylist } from '@/lib/types';
import {
  fetchRecommendedPlaylists,
  normalizeRecommendPlaylist,
  parsePersonalizedPayload,
  parseToplistPayload,
  personalizedUrl,
  toplistUrl,
  describeRecommendError,
  __resetRecommendCache,
  __seedRecommendCache,
  RECOMMEND_PLAYLIST_LIMIT,
  RECOMMEND_TIMEOUT_MS,
} from './recommend';
import { fetchUpstream } from '@/lib/fetch-utils';

// 单测绝不打真实网络：上游一律 mock
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchUpstream: vi.fn() };
});

const mockedFetch = vi.mocked(fetchUpstream);

/**
 * 构造一次性 Response。
 *
 * 注意 mockResolvedValue(jsonResponse(...)) 的陷阱：它会把**同一个 Response 对象**
 * 反复返回给多次调用，而 Response body 只能读一次——第二次 res.json() 会抛
 * 「Body is unusable: Body has already been read」，主通道因此被判失败并静默降级到
 * 备用通道，表现为「多打了一次上游」。要复用就必须用 mockImplementation(() => jsonResponse(...))
 * 每次产出新对象；本文件的用例已按这个约定写。
 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  __resetRecommendCache();
  mockedFetch.mockReset();
});

afterEach(() => {
  // 注意：不要在这里 vi.restoreAllMocks()。
  // fetchUpstream 是 vi.mock 出来的 vi.fn()，restoreAllMocks 会把它换回「无实现」的空 spy，
  // 下一次调用返回 undefined → 在读 res.ok 时抛 TypeError → 主通道被判失败 → 静默降级到备用通道，
  // 表现为「多打了一次上游」而难以定位。清理由 beforeEach 的 mockReset 负责。
  vi.clearAllMocks();
});

/** 主通道（personalized）的典型结构：数据在顶层 result */
const PERSONALIZED_BODY = {
  hasTaste: false,
  code: 200,
  category: 0,
  result: [
    {
      id: 2075587022,
      name: '助眠辑 | 自然音，伴灵动乐符萦绕耳畔',
      picUrl: 'https://p1.music.126.net/sixunTcvD_IXeVqxZnpHkA==/109951163452086313.jpg',
      trackCount: 104,
      copywriter: '',
    },
    { id: 454158611, name: '一曲戏腔极尽风流', picUrl: 'https://p1.music.126.net/x.jpg', trackCount: 81 },
  ],
};

/** 备用通道（歌单广场）的典型结构：数据在顶层 playlists，字段名也不同 */
const TOPLIST_BODY = {
  playlists: [
    {
      id: 18428485896,
      name: '扩次元日语潮流神曲 点开就停不下来',
      coverImgUrl: 'http://p1.music.126.net/gm6aKwErRpe3Bdr806vy_Q==/109951174111254293.jpg',
      trackCount: 68,
      creator: { nickname: '网易云音乐' },
    },
  ],
  total: 698,
  code: 200,
  more: true,
};

describe('推荐歌单：两条通道路径必须分开解包', () => {
  it('主通道数据在 result，备用通道数据在 playlists —— 不能混用', () => {
    const fromPersonalized = parsePersonalizedPayload(PERSONALIZED_BODY);
    expect(fromPersonalized).toHaveLength(2);
    expect(fromPersonalized[0].name).toContain('助眠辑');

    const fromToplist = parseToplistPayload(TOPLIST_BODY);
    expect(fromToplist).toHaveLength(1);
    expect(fromToplist[0].name).toContain('扩次元');

    // 交换喂进去必须报结构不符，而不是静默返回空数组（后者会让「哪条通道挂了」不可见）
    expect(() => parsePersonalizedPayload(TOPLIST_BODY)).toThrow(/result/);
    expect(() => parseToplistPayload(PERSONALIZED_BODY)).toThrow(/playlists/);
  });

  it('结构不符时抛中文原因，便于 error 里定位通道', () => {
    expect(() => parsePersonalizedPayload({ code: 200 })).toThrow('个人推荐接口结构不符');
    expect(() => parseToplistPayload({ result: [] })).toThrow('歌单广场接口结构不符');
  });

  it('URL 构造带各自必需参数', () => {
    expect(personalizedUrl(12)).toContain('limit=12');
    const top = toplistUrl(12);
    expect(top).toContain('order=hot');
    expect(top).toContain('limit=12');
    expect(top).toContain('cat=');
  });
});

describe('推荐歌单：坏条目整条丢弃，绝不渲染半张破卡', () => {
  it('缺 id 或缺 name 的条目被丢弃', () => {
    const list = parsePersonalizedPayload({
      result: [
        { id: 1, name: '正常歌单', trackCount: 10 },
        { name: '没有 id' },
        { id: 2 },
        { id: 3, name: '   ' },
        null,
        'not-an-object',
      ],
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: '1', name: '正常歌单', trackCount: 10 });
  });

  it('缺 cover / trackCount 仍保留卡片（展示降级，不影响点进去听）', () => {
    const pl = normalizeRecommendPlaylist({ id: 9, name: '没封面没曲目数' });
    expect(pl).not.toBeNull();
    expect(pl!.id).toBe('9');
    expect(pl!.cover).toBeUndefined();
    expect(pl!.trackCount).toBeUndefined();
  });

  it('同 id 去重，且不超过 limit', () => {
    const result = Array.from({ length: 30 }, (_, i) => ({ id: i, name: '歌单' + i }));
    result.push({ id: 0, name: '重复 id 0' });
    const list = parsePersonalizedPayload({ result });
    expect(list).toHaveLength(RECOMMEND_PLAYLIST_LIMIT);
    expect(new Set(list.map((p) => p.id)).size).toBe(list.length);
  });

  it('cover 三个字段名（coverImgUrl / picUrl / cover）都能取到', () => {
    expect(normalizeRecommendPlaylist({ id: 1, name: 'a', coverImgUrl: 'u1' })!.cover).toBe('u1');
    expect(normalizeRecommendPlaylist({ id: 2, name: 'b', picUrl: 'u2' })!.cover).toBe('u2');
    expect(normalizeRecommendPlaylist({ id: 3, name: 'c', cover: 'u3' })!.cover).toBe('u3');
  });
});

describe('推荐歌单：主备通道回退与兜底', () => {
  it('主通道成功时不打备用通道', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse(PERSONALIZED_BODY));
    const r = await fetchRecommendedPlaylists();
    expect(r.playlists).toHaveLength(2);
    expect(r.fallback).toBeFalsy();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][0]).toContain('personalized/playlist');
  });

  it('主通道 HTTP 500 → 自动降级到备用通道并标 fallback', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({}, 500)).mockResolvedValueOnce(jsonResponse(TOPLIST_BODY));
    const r = await fetchRecommendedPlaylists();
    expect(r.playlists).toHaveLength(1);
    expect(r.fallback).toBe(true);
    expect(mockedFetch.mock.calls[1][0]).toContain('playlist/list');
  });

  it('主通道结构不符 → 降级备用通道', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ code: 200 })).mockResolvedValueOnce(jsonResponse(TOPLIST_BODY));
    const r = await fetchRecommendedPlaylists();
    expect(r.playlists).toHaveLength(1);
    expect(r.fallback).toBe(true);
  });

  it('两条通道都挂 → 空数组 + 中文 error，且不抛错', async () => {
    mockedFetch.mockRejectedValue(new Error('timeout'));
    const r = await fetchRecommendedPlaylists();
    expect(r.playlists).toEqual([]);
    expect(r.error).toBeTruthy();
    expect(r.error).toContain('稍后重试');
  });

  it('两条通道都返回空列表 → 空数组 + error（绝不编造歌单）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ result: [] })).mockResolvedValueOnce(jsonResponse({ playlists: [] }));
    const r = await fetchRecommendedPlaylists();
    expect(r.playlists).toEqual([]);
    expect(r.error).toContain('暂时取不到推荐歌单');
  });

  it('缓存命中不发请求；force 强制重取', async () => {
    // mockResolvedValue 只设默认实现，**不会清掉** mockResolvedValueOnce 排队的一次性返回值。
    // 上一条用例（两条通道都返回空列表）排了两个 once 却没被全部消费时，残留值会被本用例的
    // 第一次调用吃掉 → 主通道拿到空列表 → 静默降级去打备用通道 → 计数多 1。
    // 这里显式清空队列，让用例之间互不影响。
    mockedFetch.mockReset();
    // 必须每次都产出新的 Response：body 只能读一次（见 jsonResponse 的注释）
    mockedFetch.mockImplementation(async () => jsonResponse(PERSONALIZED_BODY));
    await fetchRecommendedPlaylists();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    await fetchRecommendedPlaylists();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    await fetchRecommendedPlaylists({ force: true });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it('慢网兜底：有过期缓存时返回旧数据并标 stale + 说明', async () => {
    const seeded: MusicPlaylist[] = [{ id: '1', name: '上次的推荐', source: 'netease' }];
    __seedRecommendCache(seeded);
    mockedFetch.mockRejectedValue(new Error('timeout'));
    const r = await fetchRecommendedPlaylists({ force: true });
    expect(r.playlists).toHaveLength(1);
    expect(r.stale).toBe(true);
    expect(r.error).toContain('先展示上次取到的');
  });
});

describe('推荐歌单：超时不得重蹈 6s 早退覆辙', () => {
  it('服务端超时给到 25s（远宽于曾导致慢网空屏的 6s / 15s）', () => {
    expect(RECOMMEND_TIMEOUT_MS).toBeGreaterThanOrEqual(25000);
  });

  it('实际请求确实带上这个大超时（而不是默认 8s）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse(PERSONALIZED_BODY));
    await fetchRecommendedPlaylists();
    const init = mockedFetch.mock.calls[0][1] as { timeoutMs?: number; retries?: number };
    expect(init.timeoutMs).toBe(RECOMMEND_TIMEOUT_MS);
    expect(init.retries).toBe(1);
  });
});

describe('describeRecommendError 收敛成中文', () => {
  it('限流 / 超时 / 未知都有可读文案', () => {
    expect(describeRecommendError(new Error('HTTP 503'))).toContain('限流');
    expect(describeRecommendError(new Error('timeout'))).toContain('超时');
    expect(describeRecommendError(new Error('boom'))).toContain('boom');
    expect(describeRecommendError(null)).toContain('稍后重试');
  });
});
