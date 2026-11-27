import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  clearLiveProbeResultsDb: vi.fn(async () => {}),
  loadLiveProbeResults: vi.fn(async () => ({})),
  saveLiveProbeResults: vi.fn(async () => {}),
}));

import { useAppStore } from '../store';

describe('音乐音源选中状态唯一性', () => {
  beforeEach(() => {
    useAppStore.setState({ musicSourceKey: 'kuwo' });
  });

  it('store.musicSourceKey 既接受内置 key 也接受自定义源 key', () => {
    expect(useAppStore.getState().musicSourceKey).toBe('kuwo');
    useAppStore.getState().updateSettings({ musicSourceKey: 'custom_my_source' });
    expect(useAppStore.getState().musicSourceKey).toBe('custom_my_source');
    useAppStore.getState().updateSettings({ musicSourceKey: 'netease' });
    expect(useAppStore.getState().musicSourceKey).toBe('netease');
  });
});
