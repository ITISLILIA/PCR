import { describe, expect, it } from 'vitest';
import { hostnameOf, isIosUserAgent, isLoopbackHost, isWebAccessAllowed } from './ios-gate';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; V2505A) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

describe('hostnameOf', () => {
  it('去掉端口并小写', () => {
    expect(hostnameOf('127.0.0.1:8080')).toBe('127.0.0.1');
    expect(hostnameOf('PCR.Example.com:443')).toBe('pcr.example.com');
    expect(hostnameOf('localhost')).toBe('localhost');
  });

  it('IPv6 字面量只剥端口', () => {
    expect(hostnameOf('[::1]:8080')).toBe('[::1]');
    expect(hostnameOf('[::1]')).toBe('[::1]');
  });

  it('空值返回空串', () => {
    expect(hostnameOf(null)).toBe('');
    expect(hostnameOf(undefined)).toBe('');
    expect(hostnameOf('  ')).toBe('');
  });
});

describe('isLoopbackHost', () => {
  it('回环地址放行（壳内 web 服务）', () => {
    expect(isLoopbackHost('127.0.0.1:8080')).toBe(true);
    expect(isLoopbackHost('127.0.0.1:8081')).toBe(true);
    expect(isLoopbackHost('localhost:3000')).toBe(true);
    expect(isLoopbackHost('[::1]:8080')).toBe(true);
  });

  it('公网域名不放行', () => {
    expect(isLoopbackHost('dl.lili123.eu.org')).toBe(false);
    expect(isLoopbackHost('127.0.0.1.example.com')).toBe(false);
  });
});

describe('isIosUserAgent', () => {
  it('识别 iPhone / iPad / iPod', () => {
    expect(isIosUserAgent(IPHONE)).toBe(true);
    expect(isIosUserAgent('Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X)')).toBe(true);
    expect(isIosUserAgent('Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0)')).toBe(true);
  });

  it('安卓 / 桌面不认', () => {
    expect(isIosUserAgent(ANDROID)).toBe(false);
    expect(isIosUserAgent(DESKTOP)).toBe(false);
    expect(isIosUserAgent('')).toBe(false);
    expect(isIosUserAgent(null)).toBe(false);
  });
});

describe('isWebAccessAllowed', () => {
  it('iOS 放行，其他平台拒绝', () => {
    expect(isWebAccessAllowed('pcr.example.com', IPHONE)).toBe(true);
    expect(isWebAccessAllowed('pcr.example.com', ANDROID)).toBe(false);
    expect(isWebAccessAllowed('pcr.example.com', DESKTOP)).toBe(false);
  });

  it('壳内（回环）无论 UA 都放行 —— 否则 APK 自己打不开自己', () => {
    expect(isWebAccessAllowed('127.0.0.1:8080', ANDROID)).toBe(true);
    expect(isWebAccessAllowed('127.0.0.1:8081', DESKTOP)).toBe(true);
    expect(isWebAccessAllowed('localhost:3000', '')).toBe(true);
  });
});
