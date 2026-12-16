import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/**
 * 壳内下载的保存目标选择。
 *
 * 背景（2026-12-16）：用户反馈「视频下载功能用不了了」。根因是壳内 WebView 既没有
 * showSaveFilePicker，也不会把 a.download + blob 交给 DownloadListener，
 * 于是下载**静默失败**。修法是壳内改用原生落盘（分片 POST 给内嵌 Node）。
 * 这里锁住「壳内必须选 native」这一条，防止以后又被改回 memory。
 */

const shellState = { inShell: false, platform: 'web' };

vi.mock('./shell-bridge', () => ({
  isShell: () => shellState.inShell,
  getShellPlatform: () => shellState.platform,
  requestShell: vi.fn(async () => ({})),
}));

async function load() {
  vi.resetModules();
  return import('./download-saver');
}

describe('download-saver · 保存目标选择', () => {
  const g = globalThis as unknown as { window?: unknown; showSaveFilePicker?: unknown };

  beforeEach(() => {
    shellState.inShell = false;
    shellState.platform = 'web';
    // pickSaveTarget 只在浏览器环境跑，这里给一个最小 window
    g.window = {};
  });

  afterEach(() => {
    delete g.window;
  });

  it('Android 壳必须选 native（WebView 没有 FS Access，a.download 也不被接收）', async () => {
    shellState.inShell = true;
    shellState.platform = 'android';
    const m = await load();
    expect(m.detectSavingCapability()).toBe('native');
    const t = await m.pickSaveTarget('测试.mp4');
    expect(t.kind).toBe('native');
  });

  it('Android TV 壳同样选 native', async () => {
    shellState.inShell = true;
    shellState.platform = 'androidtv';
    const m = await load();
    expect(m.detectSavingCapability()).toBe('native');
  });

  it('Windows 壳（Electron）不能走 native：它靠 will-download 接管 a.download', async () => {
    shellState.inShell = true;
    shellState.platform = 'windows';
    const m = await load();
    expect(m.needsNativeDownload()).toBe(false);
    expect(m.detectSavingCapability()).toBe('memory');
  });

  it('有 showSaveFilePicker 的浏览器仍走 fs-access', async () => {
    shellState.inShell = false;
    // supportsFileSystemAccess 判的是 'showSaveFilePicker' in window，必须挂在 window 上
    (g.window as Record<string, unknown>).showSaveFilePicker = async () => ({}) ;
    const m = await load();
    expect(m.detectSavingCapability()).toBe('fs-access');
  });

  it('两者都没有时回落 memory', async () => {
    shellState.inShell = false;
    const m = await load();
    expect(m.detectSavingCapability()).toBe('memory');
  });
});
