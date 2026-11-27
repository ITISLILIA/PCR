import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('@/lib/fetch-utils', () => ({ fetchUpstream: vi.fn() }));
import { fetchUpstream } from '@/lib/fetch-utils';
import { getAdapter } from './sources';
beforeEach(() => vi.resetAllMocks());
it('custom luoxue has no built-in lyric fallback', async () => {
  const result = await getAdapter('luoxue').lyric({ id: '1', name: 'Song', artist: ['Artist'], source: 'luoxue' }, 'https://custom.example/api');
  expect(result).toEqual({});
  expect(fetchUpstream).not.toHaveBeenCalled();
});
