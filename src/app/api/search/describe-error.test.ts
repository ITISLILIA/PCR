import { describe, expect, it } from 'vitest';
import { describeSourceError } from './describe-error';

/**
 * 这些文案就是用户唯一能看到的线索：403 到底是源站坏了还是出口被拦，
 * DNS 到底是没网还是被污染，必须一眼可辨（否则只能看到一句 fetch failed）。
 */
describe('describeSourceError', () => {
  it('undici 的 fetch failed 按 cause.code 翻译', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    expect(describeSourceError(err)).toContain('域名解析失败');
  });

  it('连接超时与连接重置分别成句', () => {
    expect(describeSourceError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }))).toContain('超时');
    expect(describeSourceError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))).toContain('重置');
  });

  it('业务错误信息原样保留（例如 Cloudflare 拦截文案）', () => {
    const err = new Error('被 Cloudflare 人机验证拦截（该出口 IP 被拦，换网络或代理后可用）');
    expect(describeSourceError(err)).toContain('Cloudflare');
  });

  it('未知 cause 也给出可读文案而不是空串', () => {
    expect(describeSourceError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'EUNKNOWN' } }))).toBe('网络错误（EUNKNOWN）');
    expect(describeSourceError(null)).toBe('请求失败');
  });
});
