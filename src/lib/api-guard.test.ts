import { afterEach, describe, expect, it } from 'vitest';
import { guardRequest } from './api-guard';

/**
 * 守卫单测：默认必须登录；AUTH_DISABLED=1 时放行一切（iOS 网页版免密部署）。
 */

const savedPassword = process.env.PASSWORD;
const savedDisabled = process.env.AUTH_DISABLED;

afterEach(() => {
  if (savedPassword === undefined) delete process.env.PASSWORD;
  else process.env.PASSWORD = savedPassword;
  if (savedDisabled === undefined) delete process.env.AUTH_DISABLED;
  else process.env.AUTH_DISABLED = savedDisabled;
});

function req(cookie?: string): Request {
  return new Request('http://localhost/api/status', {
    headers: cookie ? { cookie } : {},
  });
}

describe('guardRequest', () => {
  it('未配置 PASSWORD 时返回 503', () => {
    delete process.env.PASSWORD;
    delete process.env.AUTH_DISABLED;
    expect(guardRequest(req())?.status).toBe(503);
  });

  it('已配置 PASSWORD 但没会话时返回 401', () => {
    process.env.PASSWORD = 'pw';
    delete process.env.AUTH_DISABLED;
    expect(guardRequest(req())?.status).toBe(401);
  });

  it('AUTH_DISABLED=1 时即使没有 PASSWORD、没有 Cookie 也放行', () => {
    delete process.env.PASSWORD;
    process.env.AUTH_DISABLED = '1';
    expect(guardRequest(req())).toBeNull();
  });
});
