import { fetchUpstream } from '@/lib/fetch-utils';
import type { MusicTrack } from '@/lib/types';

const ROOT = 'http://openmusic.bfmzdx.cn';
const MAX_BYTES = 512 * 1024;
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s·・,，/&、]+/g, '');
export function lyricHashFromId(id: string): string | undefined {
  return /(?:^|-)([a-f0-9]{32})$/i.exec(id)?.[1].toUpperCase();
}
async function boundedJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchUpstream(url, { timeoutMs: 6000, signal });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) throw new Error('歌词响应不可用');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) throw new Error('歌词响应过大');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}
/** Only an exact hash and matching title/artist may select a candidate. Never expose its access key. */
export async function fetchKrc(track: Pick<MusicTrack, 'id' | 'lyricHash' | 'name' | 'artist'>): Promise<string | undefined> {
  const hash = track.lyricHash || lyricHashFromId(track.id);
  if (!hash || !/^[a-f0-9]{32}$/i.test(hash) || !track.name || !track.artist.length) return undefined;
  const signal = AbortSignal.timeout(10000);
  try {
    const result = await boundedJson(ROOT + '/search/lyric?' + new URLSearchParams({ hash }), signal);
    if (!Array.isArray(result.candidates)) return undefined;
    const candidate = result.candidates.slice(0, 10).find((item: unknown) => {
      if (!item || typeof item !== 'object') return false;
      const c = item as Record<string, unknown>;
      return typeof c.song === 'string' && normalize(c.song) === normalize(track.name)
        && typeof c.singer === 'string' && track.artist.some(a => normalize(a) === normalize(c.singer as string))
        && typeof c.id === 'string' && /^\d{1,20}$/.test(c.id)
        && typeof c.accesskey === 'string' && /^[a-z0-9_-]{1,256}$/i.test(c.accesskey);
    }) as { id: string; accesskey: string } | undefined;
    if (!candidate) return undefined;
    const data = await boundedJson(ROOT + '/lyric?' + new URLSearchParams({ id: candidate.id, accesskey: candidate.accesskey, fmt: 'krc', decode: 'true' }), signal);
    const text = data.decodeContent;
    return typeof text === 'string' && /^\[\d+,\d+\]<\d+,\d+,\d+>/m.test(text) ? text : undefined;
  } catch { return undefined; }
}
