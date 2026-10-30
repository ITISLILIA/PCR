/**
 * flymusics 搜索协议（search_batch_open / _part / _poll + proof）
 *
 * 实测已还原的协议（videoapi.flymusics.cn/encode，加密信封见 ./flymusics-crypto）：
 *
 *   1. open：{ action:'search_batch_open', source, wd, pg }
 *      -> { ok:true, ticket, parts:[3 个 base64url 挑战串], proof_bundle,
 *           proof_version:1, expires_in:600 }
 *      proof_bundle = 3 个 RSA-2048 公钥（base64 SPKI），以零宽字符
 *      (\u200b\u200c\u200d\u2060\ufeff) 连接，与 parts 一一对应。
 *
 *   2. part：{ action:'search_batch_part', source, wd, ticket, proofs:[…] }
 *      proofs[i] = 对 parts[i] 用 keys[i] 公钥做的 RSA 变换（createSearchBatchProofs）。
 *      格式正确但载荷不符 -> 522；票据/proofs 结构不对 -> 403 "Invalid search batch"。
 *
 *   3. poll：{ action:'search_batch_poll', source, ticket, search_grant }
 *      未完成 part -> 403 "Incomplete search batch"；完成后返回搜索结果 + search_grant。
 *
 * 状态（2026-10-30 更新，协议已全部打通）：
 *   - open / part / poll 信封均已还原并可调用。
 *   - createSearchBatchProofs 已从无头浏览器取到的前端 bundle（a436 模块）完整还原，
 *     见下方 computeSearchProofs()；此前"公网批量封禁无法提取"的结论已被推翻
 *     （改用未被 WAF 拦截的出口 + 无头浏览器抓取动态 chunk 即可）。
 *   - 因此不再需要 data/fly-index.json 全量索引这套降级方案，搜索可直连上游。
 */
import { createHash, createHmac, createPublicKey, publicEncrypt, constants, randomBytes } from 'node:crypto';
import { fetchUpstream } from '@/lib/fetch-utils';
import { decryptApiPayload, encryptApiPayload } from './flymusics-crypto';
import type { FlySource } from './flymusics';

const FLY_ENDPOINT = 'https://videoapi.flymusics.cn/encode';

function flyHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/plain;charset=UTF-8',
    Origin: 'https://videox.bfmzdx.cn',
    Referer: 'https://videox.bfmzdx.cn/',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
    Accept: '*/*',
  };
}

export interface SearchBatchOpen {
  ticket: string;
  parts: string[];
  /** 3 个 RSA-2048 公钥（base64 SPKI），零宽字符连接 */
  proofBundle: string;
  proofVersion: number;
  expiresIn: number;
}

/** 拆分 proof_bundle：零宽字符分隔的多个 base64 SPKI 公钥 */
export function splitProofBundle(bundle: string): string[] {
  return bundle
    .split(/[\u200b\u200c\u200d\u2060\ufeff]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** base64 SPKI -> PEM */
export function spkiToPem(b64: string): string {
  const body = b64.replace(/(.{64})/g, '$1\n').replace(/\n+$/, '');
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
}

/** 可重试的失败：上游软限流（522/429）与网络层瞬断（fetch failed / 超时） */
export function isFlyRetryable(err: unknown): boolean {
  const st = (err as { status?: number } | null)?.status;
  if (st === 522 || st === 429) return true;
  // 网络层异常没有 status：undici 抛 TypeError('fetch failed')，超时抛 AbortError/TimeoutError。
  // 实测（国内出口连跑 5 次）会出现偶发 fetch failed，属瞬时抖动，重试即可。
  const name = (err as { name?: string } | null)?.name;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const msg = err instanceof Error ? err.message : '';
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|other side closed/i.test(msg);
}

export async function flySend(payload: Record<string, unknown>): Promise<unknown> {
  const body = encryptApiPayload(payload);
  const delays = [400, 1200];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fetchUpstream(FLY_ENDPOINT, {
        method: 'POST',
        headers: flyHeaders(),
        body,
        timeoutMs: 15000,
      });
      // 522/429 是上游的软限流（短时间多次搜索会触发），属于"稍后重试即可"，
      // 与真正的业务错误（403 Invalid search batch / Incomplete）区分开。
      if (!res.ok) {
        const err = new Error(`上游请求失败: HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const raw = await res.text();
      try {
        return decryptApiPayload(raw);
      } catch {
        throw new Error('响应解密失败');
      }
    } catch (e) {
      lastErr = e;
      // 业务错误（403 / 解密失败）立即抛出，绝不重试
      if (!isFlyRetryable(e)) throw e;
      if (attempt < delays.length) await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  throw lastErr;
}

/** 第 1 步：开启搜索批次，取 ticket / 挑战 / 公钥 */
export async function openSearchBatch(
  source: FlySource,
  wd: string,
  pg = 1
): Promise<SearchBatchOpen> {
  const d = (await flySend({ action: 'search_batch_open', source, wd, pg })) as {
    ok?: unknown;
    ticket?: unknown;
    parts?: unknown;
    proof_bundle?: unknown;
    proof_version?: unknown;
    expires_in?: unknown;
  };
  if (d?.ok !== true || typeof d.ticket !== 'string') {
    throw new Error('搜索批次开启失败');
  }
  return {
    ticket: d.ticket,
    parts: Array.isArray(d.parts) ? d.parts.filter((p): p is string => typeof p === 'string') : [],
    proofBundle: typeof d.proof_bundle === 'string' ? d.proof_bundle : '',
    proofVersion: typeof d.proof_version === 'number' ? d.proof_version : 1,
    expiresIn: typeof d.expires_in === 'number' ? d.expires_in : 600,
  };
}

/**
 * 第 2 步的核心：由挑战串 + 对应公钥算出 proofs[i]。
 *
 * 算法已于 2026-10-30 从前端 bundle 完整还原（a436 模块 createSearchPartProof）：
 *   1. random = 32 字节随机数
 *   2. ts     = 毫秒时间戳
 *   3. hash16 = SHA256(parts[i]) 的前 16 字节
 *   4. plain  = 0x01 || ts(8B BE) || hash16 || random      // 共 57 字节
 *   5. cipher = RSA-OAEP(SHA-256, MGF1-SHA-256)(publicKeys[i], plain)
 *   6. cipherText = base64url(cipher)                       // 去掉 '=' 填充
 *   7. mac    = base64url(HMAC-SHA256(key=random, msg=以下拼接))
 *               msg = 'search-part-proof-v1|' + ticket + '|' + part + '|' + ts + '|' + cipherText
 *   8. proofs[i] = { timestamp: ts, cipher: cipherText, mac }
 *
 * 注意：mac 的 HMAC 密钥是每一条 proof 自己的 random，而不是公钥或全局密钥
 * —— 这正是此前用"结构对但内容不对 -> 522"试探一直没命中的原因。
 * 服务端持私钥，解出 plain 后即可用 random 校验 mac，并核对 hash16 与 parts[i] 绑定。
 */

/** 单条 proof：与前端 createSearchPartProof(part, key, ticket) 一一对应 */
export function computeSearchPartProof(
  part: string,
  publicKey: string,
  ticket: string
): SearchProof | null {
  try {
    const raw = String(publicKey ?? '').trim();
    const pem = raw.includes('BEGIN PUBLIC KEY') ? raw : spkiToPem(raw);
    const key = createPublicKey(pem);

    const random = randomBytes(32);
    const ts = Date.now();
    const hash16 = createHash('sha256').update(part, 'utf8').digest().subarray(0, 16);

    const plain = Buffer.alloc(1 + 8 + 16 + 32);
    let off = 0;
    plain[off++] = 1;
    plain.writeBigUInt64BE(BigInt(ts), off);
    off += 8;
    hash16.copy(plain, off);
    off += 16;
    random.copy(plain, off);

    const cipher = toBase64Url(
      publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, plain)
    );
    const macMsg = ['search-part-proof-v1', ticket, part, String(ts), cipher].join('|');
    const mac = toBase64Url(createHmac('sha256', random).update(macMsg, 'utf8').digest());
    return { timestamp: ts, cipher, mac };
  } catch {
    return null;
  }
}

/** 上游对短时间内的重复 open 会直接回 522（软限流），做两轮退避重试 */
async function openWithRetry(wd: string): Promise<SearchBatchOpen> {
  const delays = [800, 2000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await openSearchBatch('main' as FlySource, wd, 1);
    } catch (e) {
      lastErr = e;
      const st = (e as { status?: number }).status;
      if (st !== 522 && st !== 429) throw e;
      if (attempt < delays.length) await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  throw lastErr;
}

export interface SearchHit {
  source: string;
  list: Record<string, unknown>[];
}

/**
 * 完整搜索流程（与前端 runSearchBatch 一致）：
 *   open -> 对每个 part 单独提交 { part, proof } -> 收齐 receipts -> poll 直到 complete
 *
 * 注意三点（抓包核对）：
 *   - part 请求体只有 { action, ticket, part, proof }，**不含** source / wd；
 *   - 每个 part 是独立请求，一次只提交一个 proof（不是数组）；
 *   - poll 必须带齐全部 receipts，缺一个都会 403 "Incomplete search batch"。
 */
export async function runSearchBatch(
  wd: string,
  onSource?: (hit: SearchHit) => void
): Promise<{ searchGrant: string; deliveredSources: string[] }> {
  const open = await openWithRetry(wd);
  if (!open.ticket || open.parts.length === 0) throw new Error('搜索批次开启失败');

  const keys = splitProofBundle(open.proofBundle);
  if (keys.length !== open.parts.length) throw new Error('proof 公钥数量不匹配');

  // 三个 part 必须并发提交（抓包：前端用 Promise.all 在 ~50ms 内发完）。
  // 串行提交会因票据时效被判 522 —— 这是最初一直卡住的隐藏原因之一。
  //
  // 每个 part 单独带 522/429 退避重试：实测 522 主要出在 part 阶段（此前退避只加在 open 上），
  // 一个 part 失败会让整个 Promise.all 抛错、main 整源消失。注意重试仍要**并发**发起，
  // 不能因为重试退化成串行——所以退避只在同一个 part 内部等待，不阻塞其它 part。
  const settled = await Promise.all(
    open.parts.map(async (part, i) => {
      const proof = computeSearchPartProof(part, keys[i], open.ticket);
      if (!proof) throw new Error('proof 计算失败');
      const delays = [600, 1500];
      let lastErr: unknown;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          const d = (await flySend({
            action: 'search_batch_part',
            ticket: open.ticket,
            part: String(part),
            proof,
          })) as { ok?: unknown; receipt?: unknown };
          if (d?.ok !== true || typeof d.receipt !== 'string' || !d.receipt) {
            throw new Error('search_batch_part 被拒绝');
          }
          return d.receipt;
        } catch (e) {
          lastErr = e;
          const st = (e as { status?: number }).status;
          if (st !== 522 && st !== 429) throw e;
          if (attempt < delays.length) await new Promise((r) => setTimeout(r, delays[attempt]));
        }
      }
      throw lastErr;
    })
  );
  const receipts: string[] = settled;

  const delivered = new Set<string>();
  let grant = '';
  const startedAt = Date.now();
  for (;;) {
    const d = (await flySend({ action: 'search_batch_poll', ticket: open.ticket, receipts })) as {
      ok?: unknown;
      search_grant?: unknown;
      results?: unknown;
      complete?: unknown;
      error?: unknown;
    };
    if (d?.error) throw new Error(String(d.error));
    if (typeof d.search_grant === 'string' && d.search_grant) grant = d.search_grant;

    if (Array.isArray(d?.results)) {
      for (const r of d.results as { source?: unknown; result?: unknown }[]) {
        const src = String(r?.source ?? '');
        if (!src || delivered.has(src) || !r?.result || typeof r.result !== 'object') continue;
        delivered.add(src);
        const list = Array.isArray((r.result as { list?: unknown }).list)
          ? ((r.result as { list: Record<string, unknown>[] }).list)
          : [];
        onSource?.({ source: src, list });
      }
    }

    if (d?.complete === true) break;
    if (Date.now() - startedAt >= 240_000) break; // 与前端 4 分钟上限一致
    await new Promise((r) => setTimeout(r, 1100));
  }

  return { searchGrant: grant, deliveredSources: [...delivered] };
}

export interface SearchProof {
  timestamp: number;
  cipher: string;
  mac: string;
}

/** base64url：+ -> -, / -> _, 去掉尾部 '=' 填充 */
function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

