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
 * 状态：
 *   - open / poll 信封已完全还原并可调用。
 *   - createSearchBatchProofs 的确切算法（proofs 究竟是 RSA 加密、签名还是某种
 *     proof-of-work）尚未逆向到——前端 uni-app 包被 WAF 全域封禁无法提取。
 *     下方 computeSearchProofs() 是唯一待补缺口，返回 null 表示协议无法完成搜索。
 */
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

async function flySend(payload: Record<string, unknown>): Promise<unknown> {
  const body = encryptApiPayload(payload);
  const res = await fetchUpstream(FLY_ENDPOINT, {
    method: 'POST',
    headers: flyHeaders(),
    body,
    timeoutMs: 15000,
  });
  if (!res.ok) throw new Error(`上游请求失败: HTTP ${res.status}`);
  const raw = await res.text();
  try {
    return decryptApiPayload(raw);
  } catch {
    throw new Error('响应解密失败');
  }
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
 * TODO(待逆向)：createSearchBatchProofs 的确切算法。已知约束：
 *   - keys 为 RSA-2048 公钥（encrypt/verify 方向待定）；
 *   - proofs 结构正确但载荷不符时服务端返回 522（而非 403），
 *     说明 proofs 数组形状已被接受，仅逐项内容不匹配；
 *   - 候选：RSA_PKCS1/OAEP 加密 parts[i]、对 parts[i] 做签名、或某种 POW。
 * 返回 null 表示当前无法完成 proof，搜索降级不可用。
 */
export function computeSearchProofs(
  parts: string[],
  publicKeys: string[],
  proofVersion: number
): string[] | null {
  // 待逆向：由 parts[i] + publicKeys[i] 计算 proofs[i]。
  // 保持签名引用以明确这是有意暂缺的实现缺口。
  void parts;
  void publicKeys;
  void proofVersion;
  return null;
}
