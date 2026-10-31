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
 *   E = [ver=2] + ts8(now) + iv(16) + [padLen] + padding + AES-256-CBC(JSON, keyAes, iv)
 *   MAC = HMAC-SHA256(E, keyHmac)
 *   out = base32( r(16) + XOR(E + MAC, SHA256(SHA256(seed+"|mix|") + r)) )
 */
import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const SEED = 'xb_cloud_video_2024';
const VERSION = 2; // a=2
const ALPHA = 'abcdefghijklmnopqrstuvwxyz234567';

const keyAes = createHash('sha256').update(SEED + '|aes').digest();
const keyHmac = createHash('sha256').update(SEED + '|hmac').digest();
const keyRandom = createHash('sha256').update(SEED + '|random').digest();

function b64wordsToBytes(wordArray: { words: number[]; sigBytes: number }) {
  // CryptoJS WordArray: { words: [int32...], sigBytes }
  const out = [];
  const words = wordArray.words, sig = wordArray.sigBytes;
  for (let n = 0; n < sig; n++) out.push((words[n >>> 2] >>> (24 - (n % 4) * 8)) & 255);
  return Buffer.from(out);
}
function bytesToWords(buf: Buffer): { words: number[]; sigBytes: number } {
  const words: number[] = [];
  for (let i = 0; i < buf.length; i++) {
    words[i >>> 2] = (words[i >>> 2] || 0) | (buf[i] << (24 - (i % 4) * 8));
  }
  return { words, sigBytes: buf.length };
}
// 简化：直接用原生 crypto 实现 HMAC-SHA256(base64words(E), u) —— CryptoJS 的 HmacSHA256(msg, key)
// msg 是 bytes（wordarray 转换后），key 是 u。等价于 HMAC-SHA256(E_bytes, u)。

function xor(a: number[] | Buffer, b: number[] | Buffer) { return Buffer.from(a.map((x, i) => x ^ b[i % b.length])); }

/**
 * m(r) —— 官方：var t = Utf8.parse(i+"|mix|"); t.concat(p(e)); return h(SHA256(t))
 * 即 SHA256( utf8(seed+"|mix|") 的字节 拼接 r 的字节 )，只 hash 一次。
 * 此前误实现成 SHA256(SHA256(seed+"|mix|") + r)（hash 两次），导致 XOR 掩码错误、
 * tyjxbox 解不开载荷（页面正常但零解析请求 + 播放失败）。
 */
function mixHash(r: Buffer): Buffer {
  return createHash('sha256').update(Buffer.concat([Buffer.from(SEED + '|mix|', 'utf8'), r])).digest();
}

function ts8(t: number): Buffer {
  const big = BigInt(t);
  const hi = Number(big >> 32n), lo = Number(big & 0xffffffffn);
  return Buffer.from([(hi>>>24)&255,(hi>>>16)&255,(hi>>>8)&255,hi&255,(lo>>>24)&255,(lo>>>16)&255,(lo>>>8)&255,lo&255]);
}

function b32enc(buf: Buffer): string {
  let out = '', r = 0, n = 0;
  for (const byte of buf) { r = (r << 8) | byte; n += 8; while (n >= 5) { n -= 5; out += ALPHA[(r >>> n) & 31]; } r &= n ? ((1 << n) - 1) : 0; }
  if (n > 0) out += ALPHA[(r << (5 - n)) & 31];
  return out;
}

export function encryptPlayPayload(obj: unknown): string {
  const t = Date.now();
  const r = randomBytes(16);       // h(y(16)) — y 是随机源，h 是 words→bytes；结果 16 字节随机
  const iv = randomBytes(16);      // i = y(16)
  const o = randomBytes(32);
  const padLen = 8 + o[0] % 24;
  const f = o.slice(1, 1 + padLen);
  const g = Buffer.from(JSON.stringify(obj), 'utf8');
  const cipher = createCipheriv('aes-256-cbc', keyAes, iv);
  const ct = Buffer.concat([cipher.update(g), cipher.final()]);
  // h(C.ciphertext) —— CryptoJS ciphertext WordArray → bytes，即 ct 本身
  const E = Buffer.concat([Buffer.from([VERSION]), ts8(t), iv, Buffer.from([padLen]), f, ct]);
  // S = h(n.HmacSHA256(p(E), u)) —— p(E) 是 bytes→WordArray，HmacSHA256(msg=E, key=u)，h() 转换无变化
  const mac = (() => {
    // CryptoJS.HmacSHA256(p(E), u) — node 等价
    const c = createHmac('sha256', keyHmac).update(E).digest();
    return c;
  })();
  const T = Buffer.concat([E, mac]);
  const b = Buffer.from(xor(Array.from(T), Array.from(mixHash(r))));
  return b32enc(Buffer.concat([r, b]));
}

// 自测：解密回环
export function decryptPlayPayload(str: string) {
  const ALPHA_DEC = ALPHA;
  const bytes: number[] = []; let r = 0, n = 0;
  for (const ch of str) {
    const a = ALPHA_DEC.indexOf(ch);
    if (a < 0) throw new Error('bad char');
    r = (r << 5) | a; n += 5;
    if (n >= 8) { n -= 8; bytes.push((r >>> n) & 255); r &= n ? ((1 << n) - 1) : 0; }
  }
  const buf = Buffer.from(bytes);
  const r16 = buf.slice(0, 16);
  const body = Buffer.from(xor(Array.from(buf.slice(16)), Array.from(mixHash(r16))));
  const iv = body.slice(1, 17);       // E = [ver(1)] + ts8(8) + s(16=iv) + padLen(1) + f + ct
  // 等等 E 结构：[a]=1, ts8=8, s=16, [l]=1, f=padLen, ct
  const ver = body[0];
  const ts = body.slice(1, 9);
  const ivb = body.slice(9, 25);
  const padLen = body[25];
  const f = body.slice(26, 26 + padLen);
  const ct = body.slice(26 + padLen, body.length - 32);
  const mac = body.slice(body.length - 32);
  const decipher = createDecipheriv('aes-256-cbc', keyAes, ivb);
  const g = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(g.toString('utf8'));
}
