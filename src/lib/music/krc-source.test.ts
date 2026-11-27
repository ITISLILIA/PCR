import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/fetch-utils', () => ({ fetchUpstream: vi.fn() }));
import { fetchUpstream } from '@/lib/fetch-utils';
import { fetchKrc, lyricHashFromId } from './krc-source';
const fetch = vi.mocked(fetchUpstream);
const hash = 'B3A52A7A958BF0AED0EBFBA2E9A818B7';
const track = { id: '966846-' + hash, name: '晴天', artist: ['周杰伦'] };
const krc = '[49874,3332]<0,383,0>吹<383,441,0>着';
const response = (value: unknown) => new Response(JSON.stringify(value));
beforeEach(() => vi.resetAllMocks());
describe('KRC trusted candidate selection', () => {
  it('extracts hash without changing playback identity', () => {
    expect(lyricHashFromId(track.id)).toBe(hash);
    expect(lyricHashFromId('966846')).toBeUndefined();
  });
  it('uses decoded content only from a matching candidate', async () => {
    fetch.mockResolvedValueOnce(response({ candidates: [{ id: '274944371', song: '晴天', singer: '周杰伦', accesskey: 'test_key' }] }));
    fetch.mockResolvedValueOnce(response({ decodeContent: krc }));
    expect(await fetchKrc(track)).toBe(krc);
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get('decode')).toBe('true');
  });
  it('rejects another artist without downloading its lyrics', async () => {
    fetch.mockResolvedValueOnce(response({ candidates: [{ id: '1', song: '晴天', singer: '其他歌手', accesskey: 'test' }] }));
    expect(await fetchKrc(track)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects oversized payload and fails back cleanly', async () => {
    fetch.mockResolvedValueOnce(new Response('x'.repeat(524289)));
    expect(await fetchKrc(track)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not search without an exact hash', async () => {
    expect(await fetchKrc({ ...track, id: '966846' })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
