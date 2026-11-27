import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MusicSourceConfig } from '@/lib/types';
const { search, official } = vi.hoisted(() => ({ search: vi.fn(), official: vi.fn() }));
vi.mock('./sources', async (load) => ({
  ...await load<typeof import('./sources')>(),
  getAdapter: () => ({ search }),
  neteaseOfficialSearch: official,
}));
import { searchMusicResponse, __resetMusicCaches } from './server';
const custom: MusicSourceConfig = { key: 'custom_test', name: 'Test', url: 'https://example.com/api', type: 'gdstudio', enabled: true };
beforeEach(() => { vi.clearAllMocks(); __resetMusicCaches(); });
describe('custom search source identity', () => {
  it.each(['empty', 'error'])('does not borrow official results after %s', async (kind) => {
    if (kind === 'empty') search.mockResolvedValueOnce([]);
    else search.mockRejectedValueOnce(new Error('upstream unavailable'));
    official.mockResolvedValueOnce([{ id: 'official-id', source: 'netease', name: 'Other', artist: [] }]);
    const result = await searchMusicResponse({ keyword: 'Test', source: custom.key, custom });
    expect(result.list).toEqual([]);
    expect(result.error).toMatch(/自定义音源/);
    expect(official).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ endpoint: custom.url }));
  });
});
