
import { describe, it, expect } from 'vitest';
import { runSearchBatch, computeSearchPartProof } from './flymusics-search';
import { generateKeyPairSync } from 'node:crypto';

/**
 * 真实上游测试：默认**跳过**。
 *
 * 原因：这组用例会打 videoapi.flymusics.cn 的真实接口，而上游对短时间重复请求有软限流
 * （实测 522），会让 `npm test` 随上游心情时红时绿——测试集不该依赖外部服务可用性。
 * 需要验证「协议是否仍与上游兼容」时手动开启：
 *
 *   LIVE_FLY_TEST=1 npx vitest run src/lib/source/flymusics-search.live.test.ts
 */
const LIVE = process.env.LIVE_FLY_TEST === '1';

describe.skipIf(!LIVE)('flymusics 搜索协议 · 真实上游', () => {
  it('open -> part(proof) -> poll：能拿到 main/backup/quark 的搜索结果', async () => {
    const hits: { source: string; names: string[] }[] = [];
    const { searchGrant, deliveredSources } = await runSearchBatch('罗小黑战记2', (hit) => {
      hits.push({
        source: hit.source,
        names: hit.list.map((v) => String(v.vod_name ?? '')).filter(Boolean).slice(0, 3),
      });
    });
    console.log('delivered:', deliveredSources.join(','));
    console.log('hits:', JSON.stringify(hits));
    expect(searchGrant).toBeTruthy();
    expect(deliveredSources.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.names.length > 0)).toBe(true);
  }, 290000);

  it('退一步：直接验证单条 part 请求被服务端接受（200 + receipt）', async () => {
    const { openSearchBatch, splitProofBundle } = await import('./flymusics-search');
    const { encryptApiPayload, decryptApiPayload } = await import('./flymusics-crypto');
    const open = await openSearchBatch('main', '罗小黑战记2', 1);
    const keys = splitProofBundle(open.proofBundle);
    const proof = computeSearchPartProof(open.parts[0], keys[0], open.ticket)!;
    const res = await fetch('https://videoapi.flymusics.cn/encode', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Referer: 'https://videox.bfmzdx.cn/',
        Origin: 'https://videox.bfmzdx.cn',
        'User-Agent': 'Mozilla/5.0 (iPhone) MicroMessenger/8.0.49',
      },
      body: encryptApiPayload({ action: 'search_batch_part', ticket: open.ticket, part: open.parts[0], proof }),
    });
    const dec = decryptApiPayload(await res.text()) as { ok?: boolean; receipt?: string };
    console.log('part status', res.status, JSON.stringify(dec).slice(0, 150));
    expect(res.status).toBe(200);
    expect(dec?.ok).toBe(true);
    expect(typeof dec?.receipt).toBe('string');
  }, 60000);
});

describe('computeSearchPartProof 纯函数', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  it('同一 part 两次调用 cipher 不同（每次随机 salt）', () => {
    const a = computeSearchPartProof('p1', pub, 'T')!;
    const b = computeSearchPartProof('p1', pub, 'T')!;
    expect(a.cipher).not.toBe(b.cipher);
    expect(a.mac).not.toBe(b.mac);
  });

  it('非法公钥返回 null 而不是抛错', () => {
    expect(computeSearchPartProof('p1', 'not-a-key', 'T')).toBeNull();
  });
});
