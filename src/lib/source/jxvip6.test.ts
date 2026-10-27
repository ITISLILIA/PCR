import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

vi.mock('@/lib/fetch-utils', () => ({
  fetchUpstream: (...args: unknown[]) => fetchMock(...args),
}));

import { JX_ENGINE_BY_PLATFORM, detectPlatformFromUrl, resolveOfficialPageToM3u8 } from './jxvip6';

function jsonRes(obj: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  } as unknown as Response;
}

afterEach(() => {
  fetchMock.mockReset();
});

describe('resolveOfficialPageToM3u8', () => {
  it('解析成功返回 m3u8 直链', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonRes({ code: 200, title: '罗小黑战记2', type: 'm3u8', url: 'https://omts.tc.qq.com/x/index.m3u8' })
    );
    const r = await resolveOfficialPageToM3u8('https://v.qq.com/x/cover/x/y.html');
    expect(r).not.toBeNull();
    expect(r!.m3u8Url).toBe('https://omts.tc.qq.com/x/index.m3u8');
    expect(r!.title).toBe('罗小黑战记2');
  });

  it('code 404（平台引擎不支持）降级返回 null', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 404, msg: 'not support' }));
    const r = await resolveOfficialPageToM3u8('https://v.youku.com/v_show/id_X.html');
    expect(r).toBeNull();
  });

  it('code 200 但无 url 返回 null', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 200, url: '' }));
    const r = await resolveOfficialPageToM3u8('https://v.qq.com/x/cover/x/y.html');
    expect(r).toBeNull();
  });

  it('非 http 入参直接 null 且不打网络', async () => {
    const r = await resolveOfficialPageToM3u8('javascript:alert(1)');
    expect(r).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('网络异常降级 null', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    const r = await resolveOfficialPageToM3u8('https://v.qq.com/x/cover/x/y.html');
    expect(r).toBeNull();
  });

  it('按平台选引擎：各平台打到对应 jxvip6 端点', async () => {
    const cases: [string, string][] = [
      ['qq', '/api.php'],
      ['qiyi', '/qiyi/api.php'],
      ['youku', '/huohua/api.php'],
      ['bilibili', '/huohua/api.php'],
      ['mgtv', '/kedou/api.php'],
    ];
    for (const [platform, engine] of cases) {
      fetchMock.mockResolvedValueOnce(jsonRes({ code: 200, url: 'https://cdn.example/x.m3u8' }));
      const r = await resolveOfficialPageToM3u8('https://example.com/page.html', platform);
      expect(r!.m3u8Url).toBe('https://cdn.example/x.m3u8');
      const calledUrl = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string;
      expect(calledUrl).toContain('https://jxvip6.bfmzdx.cn' + engine);
    }
  });

  it('无平台标签时从 URL 猜测平台并选引擎', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 200, url: 'https://cdn.example/x.m3u8' }));
    await resolveOfficialPageToM3u8('https://www.mgtv.com/b/1/2.html');
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/kedou/api.php');
  });

  it('未知平台回退默认引擎 /api.php', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 200, url: 'https://cdn.example/x.m3u8' }));
    await resolveOfficialPageToM3u8('https://example.com/page.html', 'unknown-plat');
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/api.php');
    expect(calledUrl).toContain('url=' + encodeURIComponent('https://example.com/page.html'));
  });
});

describe('detectPlatformFromUrl / 引擎映射', () => {
  it('识别各平台域名', () => {
    expect(detectPlatformFromUrl('https://v.qq.com/x.html')).toBe('qq');
    expect(detectPlatformFromUrl('https://www.iqiyi.com/v_1.html')).toBe('qiyi');
    expect(detectPlatformFromUrl('https://v.youku.com/v_show/id_X.html')).toBe('youku');
    expect(detectPlatformFromUrl('https://www.bilibili.com/bangumi/play/ep1')).toBe('bilibili');
    expect(detectPlatformFromUrl('https://www.mgtv.com/b/1.html')).toBe('mgtv');
    expect(detectPlatformFromUrl('https://example.com/x.html')).toBeUndefined();
  });

  it('引擎映射表覆盖 5 平台', () => {
    expect(JX_ENGINE_BY_PLATFORM.qq).toBe('/api.php');
    expect(JX_ENGINE_BY_PLATFORM.qiyi).toBe('/qiyi/api.php');
    expect(JX_ENGINE_BY_PLATFORM.youku).toBe('/huohua/api.php');
    expect(JX_ENGINE_BY_PLATFORM.bilibili).toBe('/huohua/api.php');
    expect(JX_ENGINE_BY_PLATFORM.mgtv).toBe('/kedou/api.php');
  });
});
