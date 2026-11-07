import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { MusicTrack } from '@/lib/types';
import {
  resolveMusicUrl,
  probeAudioUrl,
  needsUrlRefresh,
  describeMusicError,
  normalizeSearchType,
  listMusicCharts,
  __resetMusicCaches,
  URL_CACHE_TTL_MS,
} from './server';
import { dedupeTracks, normalizeMusicSourceKey, normalizeGdTrack, normalizeGdPlaylistTrack } from './sources';
import { fetchUpstream } from '@/lib/fetch-utils';

// 全部单测都 mock 掉上游请求：公开 API 不稳定，测试绝不能依赖网络
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchUpstream: vi.fn() };
});

const mockedFetch = vi.mocked(fetchUpstream);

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

/** 构造一个 fetchUpstream 返回值 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function audioResponse(status = 206, contentType = 'audio/mpeg'): Response {
  return new Response('', { status, headers: { 'content-type': contentType } });
}

beforeEach(() => {
  __resetMusicCaches();
  mockedFetch.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('probeAudioUrl 探测式校验', () => {
  it('206 + audio/mpeg 视为可用', async () => {
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const r = await probeAudioUrl('https://m701.music.126.net/a.mp3');
    expect(r.ok).toBe(true);
    expect(r.contentType).toBe('audio/mpeg');
  });

  it('200 + audio/mp4 也可用', async () => {
    mockedFetch.mockResolvedValueOnce(audioResponse(200, 'audio/mp4'));
    expect((await probeAudioUrl('https://x/a.m4a')).ok).toBe(true);
  });

  it('403 判定为不可用并给出中文原因', async () => {
    mockedFetch.mockResolvedValueOnce(audioResponse(403, 'text/plain'));
    const r = await probeAudioUrl('https://x/dead.mp3');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('403');
  });

  it('返回一整个 HTML 错误页时按类型异常拒绝', async () => {
    mockedFetch.mockResolvedValueOnce(audioResponse(200, 'text/html'));
    const r = await probeAudioUrl('https://x/page');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('类型异常');
  });

  it('没有 content-type 时不因缺少类型而拒绝（部分 CDN 如此）', async () => {
    const res = new Response('', { status: 206 });
    // 显式删掉 content-type：Node 的 Response 默认会补 text/plain;charset=UTF-8
    res.headers.delete('content-type');
    mockedFetch.mockResolvedValueOnce(res);
    const r = await probeAudioUrl('https://x/a.mp3');
    expect(r.ok).toBe(true);
  });

  it('探测抛错（超时/网络）时返回失败而不是抛出', async () => {
    mockedFetch.mockRejectedValueOnce(new Error('请求超时'));
    const r = await probeAudioUrl('https://x/a.mp3');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('超时');
  });

  it('空地址直接失败', async () => {
    expect((await probeAudioUrl('')).ok).toBe(false);
  });
});

describe('resolveMusicUrl 缓存与降级', () => {
  it('探测通过的直链会返回并带上过期时间与来源', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/a.mp3', br: 320, size: 1234 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const r = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(r.url).toBe('https://cdn/a.mp3');
    expect(r.br).toBe(320);
    expect(r.size).toBe(1234);
    expect(r.resolvedSource).toBe('netease');
    expect(r.expiresAt).toBeGreaterThan(Date.now());
    expect(r.error).toBeUndefined();
  });

  it('命中缓存时不重复请求上游业务接口（但每次都会探测直链）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/a.mp3', br: 320 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    await resolveMusicUrl({ track: track(), crossSource: false });

    mockedFetch.mockClear();
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const second = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(second.url).toBe('https://cdn/a.mp3');
    // 只发生了一次探测，没有再次请求 types=url
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('缓存里的直链已失效（探测失败）时重新取链', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/old.mp3', br: 320 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    await resolveMusicUrl({ track: track(), crossSource: false });

    // 第二次：缓存直链探测 403 → 重新取链拿到新地址
    mockedFetch.mockResolvedValueOnce(audioResponse(403, 'text/plain'));
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/new.mp3', br: 320 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const fresh = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(fresh.url).toBe('https://cdn/new.mp3');
  });

  it('高码率无货时自动降级到下一个候选码率', async () => {
    // 第一次 320 失败（无 url）
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: '', detail: 'no url' }));
    // 第二次 192 成功
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/192.mp3', br: 192 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const r = await resolveMusicUrl({ track: track(), br: 320, crossSource: false });
    expect(r.url).toBe('https://cdn/192.mp3');
    expect(r.br).toBe(192);
  });

  it('候选直链探测失败后换下一个候选（不把死链返回给前端）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/dead.mp3', br: 320 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(403, 'text/plain'));
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/alive.mp3', br: 192 }));
    mockedFetch.mockResolvedValueOnce(audioResponse(206, 'audio/mpeg'));
    const r = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(r.url).toBe('https://cdn/alive.mp3');
  });

  it('全部候选失败时返回中文 error 且不抛错（HTTP 层仍是 200 的依据）', async () => {
    // 必须每次新建 Response：body 只能读一次，复用同一个对象会让第二次 res.json() 抛
    // 「Body is unusable」，把「解析失败」误当成「候选全部失败」，掩盖真实分支。
    mockedFetch.mockImplementation(async () => jsonResponse({ url: '', detail: '版权受限' }));
    const r = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(r.url).toBeUndefined();
    expect(r.error).toContain('拿不到播放地址');
    expect(r.error).toContain('落雪');
  });

  it('上游抛异常（限流 HTML）时也返回 error 而非抛出', async () => {
    mockedFetch.mockRejectedValue(new Error('上游返回了非 JSON 内容（音源可能限流，请稍后重试）'));
    const r = await resolveMusicUrl({ track: track(), crossSource: false });
    expect(r.error).toBeTruthy();
  });

  it('并发请求同一首歌只打一次上游（inflight 合并）', async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ url: 'https://cdn/a.mp3', br: 320 }));
    mockedFetch.mockResolvedValue(audioResponse(206, 'audio/mpeg'));
    const [a, b] = await Promise.all([
      resolveMusicUrl({ track: track(), crossSource: false }),
      resolveMusicUrl({ track: track(), crossSource: false }),
    ]);
    expect(a.url).toBe('https://cdn/a.mp3');
    expect(b.url).toBe('https://cdn/a.mp3');
  });
});

describe('needsUrlRefresh 直链续期判定', () => {
  it('未到期不刷新', () => {
    expect(needsUrlRefresh({ expiresAt: Date.now() + 60_000 })).toBe(false);
  });

  it('临近到期（20 秒内）要求刷新，避免播到一半断流', () => {
    expect(needsUrlRefresh({ expiresAt: Date.now() + 10_000 })).toBe(true);
  });

  it('已过期要求刷新', () => {
    expect(needsUrlRefresh({ expiresAt: Date.now() - 1 })).toBe(true);
  });

  it('没有过期时间时不做刷新（老接口/无签名直链）', () => {
    expect(needsUrlRefresh({})).toBe(false);
  });

  it('缓存 TTL 在 5~10 分钟区间（Lead 的硬性要求）', () => {
    expect(URL_CACHE_TTL_MS).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(URL_CACHE_TTL_MS).toBeLessThanOrEqual(10 * 60 * 1000);
  });
});

describe('去重与归一化', () => {
  it('同一 source:id 只保留一条', () => {
    const list = dedupeTracks([track(), track({ name: '另一首' })]);
    expect(list).toHaveLength(1);
  });

  it('同名同歌手（跨源）只保留一条', () => {
    const list = dedupeTracks([track(), track({ id: 'x', source: 'joox', sourceKey: 'joox' })]);
    expect(list).toHaveLength(1);
    expect(list[0].source).toBe('netease');
  });

  it('上限 50 条', () => {
    const many = Array.from({ length: 80 }, (_, i) => track({ id: String(i), name: '歌' + i }));
    expect(dedupeTracks(many).length).toBe(50);
  });

  it('normalizeGdTrack 归一化 gdstudio 搜索结果', () => {
    const t = normalizeGdTrack({
      id: '509781655',
      name: '想你就写信 (Live)',
      artist: ['周杰伦', '李硕'],
      album: '中国新歌声',
      pic_id: '109951163038292176',
      url_id: '509781655',
      lyric_id: '509781655',
      source: 'netease',
    });
    expect(t?.artist).toEqual(['周杰伦', '李硕']);
    expect(t?.picId).toBe('109951163038292176');
    expect(t?.source).toBe('netease');
  });

  it('normalizeGdTrack 缺 id 或歌名时返回 null', () => {
    expect(normalizeGdTrack({ id: '', name: 'x' })).toBeNull();
    expect(normalizeGdTrack({ id: '1', name: '' })).toBeNull();
  });

  it('normalizeGdPlaylistTrack 处理网易云原生结构（ar/al/dt）', () => {
    const t = normalizeGdPlaylistTrack({
      id: 287398,
      name: '我不难过',
      ar: [{ name: '孙燕姿' }],
      al: { name: '未完成', pic_str: '109951169724216323' },
      dt: 320400,
    });
    expect(t?.artist).toEqual(['孙燕姿']);
    expect(t?.duration).toBe(320);
    expect(t?.picId).toBe('109951169724216323');
  });

  it('normalizeMusicSourceKey 把各种别名归一到内部枚举', () => {
    expect(normalizeMusicSourceKey('gdstudio')).toBe('netease');
    expect(normalizeMusicSourceKey('netease-cloud')).toBe('netease');
    expect(normalizeMusicSourceKey('JOOX')).toBe('joox');
    expect(normalizeMusicSourceKey(null)).toBe('netease');
  });

  it('normalizeSearchType 只认四个合法值', () => {
    expect(normalizeSearchType('album')).toBe('album');
    expect(normalizeSearchType('SPOTIFY')).toBe('song');
  });
});

describe('榜单与错误文案', () => {
  it('网易云榜单列表含热歌榜/新歌榜且字段是 key', () => {
    const charts = listMusicCharts('netease');
    expect(charts.length).toBeGreaterThanOrEqual(2);
    expect(charts.map((c) => c.name)).toContain('热歌榜');
    expect(charts.map((c) => c.name)).toContain('新歌榜');
    expect(charts.every((c) => typeof c.key === 'string' && c.key.length > 0)).toBe(true);
  });

  it('Joox 无榜单时不伪造数据', () => {
    expect(listMusicCharts('joox')).toEqual([]);
  });

  it('describeMusicError 把限流/超时翻译成中文提示', () => {
    expect(describeMusicError(new Error('上游返回 HTTP 503'))).toContain('限流');
    expect(describeMusicError(new Error('timeout'))).toContain('超时');
    expect(describeMusicError(new Error(''))).toContain('未知');
    expect(describeMusicError(new Error('版权受限'))).toBe('版权受限');
  });
});
