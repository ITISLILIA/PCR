import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

vi.mock('@/lib/fetch-utils', () => ({
  fetchUpstream: (...args: unknown[]) => fetchMock(...args),
}));

import { resolveOfficialPageToM3u8 } from './jxvip6';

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

  it('code 404（平台不支持）降级返回 null', async () => {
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

  it('请求打到 jxvip6 且对 url 做编码', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ code: 200, url: 'https://omts.tc.qq.com/a.m3u8' }));
    await resolveOfficialPageToM3u8('https://v.qq.com/x/cover/a b.html');
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl.startsWith('https://jxvip6.bfmzdx.cn/api.php?url=')).toBe(true);
    expect(calledUrl).toContain(encodeURIComponent('https://v.qq.com/x/cover/a b.html'));
  });
});
