/**
 * 小北播放载荷加密（965d 模块还原版，2026-10-31 从 videox chunk 抓取还原）
 *
 * 与 /encode 网关的 cd0e 算法完全不同！此前误用 cd0e 移植导致 tyjxbox 解不开
 * 载荷（页面正常打开但零解析请求 + 播放失败）。
 *
 * 协议（自 videox pages-history~index~videoinfo chunk 中 "965d" 模块）：
 *   种子 = 'xb_cloud_video_2024'（XOR 混淆存储）
 *   keyAes  = SHA256(seed + "|aes")
 *   keyHmac = SHA256(seed + "|hmac")
 *   E   = [ver=2] + ts8(now) + iv(16) + [padLen] + padding + AES-256-CBC(JSON, keyAes, iv)
 *   MAC = HMAC-SHA256(E, keyHmac)
 *   掩码 = SHA256( utf8(seed+"|mix|") 拼接 r )   ← 只 hash 一次
 *   out = base32( r(16) + XOR(E + MAC, 掩码) )
 *
 * 最易踩的坑：掩码是「字节拼接后 hash 一次」，不是 SHA256(SHA256(seed|mix|) + r)。
 * 二次哈希会让 XOR 掩码全错，tyjxbox 解包失败——页面不报错，只是永远不发起解析请求。
 */
import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const SEED = 'xb_cloud_video_2024';
const VERSION = 2; // a=2
const ALPHA = 'abcdefghijklmnopqrstuvwxyz234567';

const keyAes = createHash('sha256').update(SEED + '|aes').digest();
const keyHmac = createHash('sha256').update(SEED + '|hmac').digest();

function xor(a: number[] | Buffer, b: number[] | Buffer) {
  return Buffer.from(Array.from(a, (x, i) => x ^ (b as number[])[i % b.length]));
}

/**
 * 官方 m(r)：var t = Utf8.parse(i+"|mix|"); t.concat(p(e)); return h(SHA256(t))
 * 即 SHA256( utf8(seed+"|mix|") 的字节 拼接 r 的字节 )，只 hash 一次。
 */
function mixHash(r: Buffer): Buffer {
  return createHash('sha256').update(Buffer.concat([Buffer.from(SEED + '|mix|', 'utf8'), r])).digest();
}

function ts8(t: number): Buffer {
  const big = BigInt(t);
  const hi = Number(big >> 32n);
  const lo = Number(big & 0xffffffffn);
  return Buffer.from([
    (hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255,
    (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255,
  ]);
}

function b32enc(buf: Buffer): string {
  let out = '';
  let r = 0;
  let n = 0;
  for (const byte of buf) {
    r = (r << 8) | byte;
    n += 8;
    while (n >= 5) {
      n -= 5;
      out += ALPHA[(r >>> n) & 31];
    }
    r &= n ? (1 << n) - 1 : 0;
  }
  if (n > 0) out += ALPHA[(r << (5 - n)) & 31];
  return out;
}

function b32dec(str: string): Buffer {
  const bytes: number[] = [];
  let r = 0;
  let n = 0;
  for (const ch of str) {
    const a = ALPHA.indexOf(ch);
    if (a < 0) throw new Error('bad char');
    r = (r << 5) | a;
    n += 5;
    if (n >= 8) {
      n -= 8;
      bytes.push((r >>> n) & 255);
      r &= n ? (1 << n) - 1 : 0;
    }
  }
  return Buffer.from(bytes);
}

/** 生成 tyjxbox 的 `v2.<payload>` 载荷（不含前缀，调用方自行拼 `v2.`） */
export function encryptPlayPayload(obj: unknown): string {
  const t = Date.now();
  const r = randomBytes(16); // h(y(16))
  const iv = randomBytes(16); // i = y(16)
  const o = randomBytes(32);
  const padLen = 8 + (o[0] % 24);
  const f = o.subarray(1, 1 + padLen);
  const g = Buffer.from(JSON.stringify(obj), 'utf8');
  const cipher = createCipheriv('aes-256-cbc', keyAes, iv);
  const ct = Buffer.concat([cipher.update(g), cipher.final()]);
  const E = Buffer.concat([Buffer.from([VERSION]), ts8(t), iv, Buffer.from([padLen]), f, ct]);
  const mac = createHmac('sha256', keyHmac).update(E).digest();
  const body = Buffer.from(xor(Buffer.concat([E, mac]), mixHash(r)));
  return b32enc(Buffer.concat([r, body]));
}

/**
 * 自测用：把载荷解回对象。
 *
 * 生产链路不需要它，但它让算法可以被单测钉住
 * （见 flymusics-playload.test.ts）——这层算法错过一次，症状是
 * 「播放器页面能打开、但零解析请求、播放失败」，从外部极难定位。
 */
export function decryptPlayPayload(str: string): unknown {
  const buf = b32dec(str);
  const r16 = buf.subarray(0, 16);
  const body = Buffer.from(xor(buf.subarray(16), mixHash(r16)));
  const iv = body.subarray(9, 25);
  const padLen = body[25];
  const ct = body.subarray(26 + padLen, body.length - 32);
  const decipher = createDecipheriv('aes-256-cbc', keyAes, iv);
  const g = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(g.toString('utf8'));
}
