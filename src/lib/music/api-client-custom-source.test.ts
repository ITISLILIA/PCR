import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MusicSourceConfig, MusicTrack } from '@/lib/types';

// api-client 现在按曲目 sourceKey 从 IndexedDB 现查配置；这里用可变数组模拟表，
// 以便测试「刷新后配置更新 / 切源 / 删除 / 禁用 / 读取失败」而不依赖真实浏览器。
const toArray = vi.fn(() => Promise.resolve<MusicSourceConfig[]>([]));
vi.mock('@/lib/db', () => ({
  db: { customMusicSources: { toArray: () => toArray() } },
}));

import { MusicApiError, musicApi, setActiveCustomSource } from './api-client';

const customA: MusicSourceConfig = {
  key: 'custom_a', name: '自定义A', url: 'https://a.example.com/api', type: 'gdstudio', enabled: true,
};
const customB: MusicSourceConfig = {
  key: 'custom_b', name: '自定义B', url: 'https://b.example.com/api', type: 'kuwo', enabled: true,
};

function track(key: string): MusicTrack {
  return {
    sourceKey: key,
    id: 'song-1',
    source: key, // 自定义源曲目由服务端把 source 也改写成自定义 key
    name: '歌名',
    artist: ['歌手甲', '歌手乙'],
    album: '专辑',
    duration: 123,
    lyricId: 'lyric-1',
    lyricHash: 'kugou-hash-123',
    picId: '456',
  };
}

function okFetch(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    )
  );
}

function lastParams(): URLSearchParams {
  const calls = vi.mocked(fetch).mock.calls;
  return new URL(String(calls[calls.length - 1][0]), 'http://localhost').searchParams;
}

function lastCustom(): MusicSourceConfig | undefined {
  const raw = lastParams().get('custom');
  return raw ? (JSON.parse(raw) as MusicSourceConfig) : undefined;
}

beforeEach(() => {
  vi.restoreAllMocks();
  toArray.mockReset();
  toArray.mockResolvedValue([customA, customB]);
  // 单例兼容值故意设成「错误的源」，证明新逻辑完全不依赖它
  setActiveCustomSource(customA);
});

describe('自定义音源：按曲目 key 现查 IndexedDB', () => {
  it('刷新后配置更新立即生效，不缓存旧配置（无 singleton 依赖）', async () => {
    okFetch();
    await musicApi.url(track('custom_a'));
    expect(lastCustom()).toMatchObject({ key: 'custom_a', url: customA.url });

    // 模拟管理面板改了 URL 后再次点歌：必须拿到最新配置而不是第一次的快照
    const refreshed = { ...customA, url: 'https://a-new.example.com/api', name: '自定义A2' };
    toArray.mockResolvedValue([refreshed, customB]);
    await musicApi.url(track('custom_a'));
    expect(lastCustom()).toMatchObject({ key: 'custom_a', url: refreshed.url, name: refreshed.name });

    // 即使把一个毫不相干的源注册为「当前选中源」，旧歌仍按自己的 sourceKey 走
    setActiveCustomSource(customB);
    await musicApi.lyric(track('custom_a'));
    expect(lastCustom()?.key).toBe('custom_a');
  });

  it('跨源队列：不同 sourceKey 的曲目分别命中各自配置，内置曲目不查库', async () => {
    okFetch();
    toArray.mockResolvedValue([customA, customB]);

    await musicApi.url(track('custom_a'));
    expect(lastCustom()?.key).toBe('custom_a');
    await musicApi.lyric(track('custom_b'));
    expect(lastCustom()?.key).toBe('custom_b');

    toArray.mockClear();
    await musicApi.url({ ...track('netease'), source: 'netease' });
    expect(lastCustom()).toBeUndefined();
    expect(toArray).not.toHaveBeenCalled(); // 内置曲目零 DB 访问

    // lyric 的 hash / name / artist 透传必须保留（Lead 要求）
    await musicApi.lyric(track('custom_a'));
    const q = lastParams();
    expect(q.get('hash')).toBe('kugou-hash-123');
    expect(q.get('name')).toBe('歌名');
    expect(q.get('artist')).toBe('歌手甲/歌手乙');
  });

  it('搜索自定义源时按 ?source= 查库附加 custom，内置源不附加', async () => {
    okFetch();
    await musicApi.search({ q: 'hello', source: 'custom_b' });
    expect(lastCustom()?.key).toBe('custom_b');
    toArray.mockClear();
    await musicApi.search({ q: 'hello', source: 'kuwo' });
    expect(lastCustom()).toBeUndefined();
    expect(toArray).not.toHaveBeenCalled();
  });
});

describe('自定义音源：失败必须明确报错，绝不 fallback 到官方', () => {
  it('源已删除：抛出明确错误且不发请求', async () => {
    okFetch();
    toArray.mockResolvedValue([customB]); // custom_a 已被删
    await expect(musicApi.url(track('custom_a'))).rejects.toThrow(/已不存在|已删除/);
    await expect(musicApi.lyric(track('custom_a'))).rejects.toThrow(/已不存在|已删除/);
    await expect(musicApi.search({ q: 'x', source: 'custom_a' })).rejects.toThrow(/已不存在|已删除/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('源已停用：抛出明确错误且不发请求', async () => {
    okFetch();
    toArray.mockResolvedValue([{ ...customA, enabled: false }, customB]);
    await expect(musicApi.url(track('custom_a'))).rejects.toThrow(/已停用/);
    await expect(musicApi.lyric(track('custom_a'))).rejects.toThrow(/已停用/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('配置读取失败：明确报错；内置曲目仍可正常请求且不查库', async () => {
    okFetch();
    toArray.mockRejectedValue(new Error('IndexedDB unavailable'));
    await expect(musicApi.url(track('custom_a'))).rejects.toThrow(/配置读取失败/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    toArray.mockClear();
    await expect(musicApi.url({ ...track('netease'), source: 'netease' })).resolves.toBeDefined();
    expect(toArray).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('错误类型是 MusicApiError，便于 UI 分类展示', async () => {
    okFetch();
    toArray.mockResolvedValue([]);
    await expect(musicApi.url(track('custom_a'))).rejects.toBeInstanceOf(MusicApiError);
  });
});
