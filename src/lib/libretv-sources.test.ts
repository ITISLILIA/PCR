
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parseSubscriptionJson, parseSubscriptionPayload } from '@/lib/tvbox-parser';

describe('sources/libretv-sources.json 预置清单', () => {
  const file = path.resolve(process.cwd(), '..', 'sources', 'libretv-sources.json');
  const parsed = parseSubscriptionPayload(parseSubscriptionJson(fs.readFileSync(file, 'utf8')));
  it('能被订阅解析器识别并达到数量要求', () => {
    expect(parsed.sources.length).toBeGreaterThanOrEqual(10);
    expect(parsed.liveSources.length).toBeGreaterThanOrEqual(3);
  });
  it('没有重复地址、都是公网 http(s)', () => {
    const all = [...parsed.sources.map(s=>s.url), ...parsed.liveSources.map(s=>s.url)];
    expect(new Set(all).size).toBe(all.length);
    for (const u of all) expect(u.startsWith('http')).toBe(true);
  });
});
