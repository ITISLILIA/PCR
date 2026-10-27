/**
 * flymusics 加密私有协议（videoapi.flymusics.cn/encode）加解密移植
 * —— 从 /root/dc-deploy/tools/fly.js（纯 Node crypto 复现脚本）移植为 TypeScript，
 *    供 LibreTV 服务端复用，避免跨目录 CommonJS 依赖。
 *
 * 协议要点（详见 docs/source-reverse-report.md）：
 * - 自定义 Base32（字母表 a-z2-7，无 padding）承载密文；
 * - 明文先走 HMAC-SHA256 流密码（T）+ AES-256-CBC，再经块反转/nibble 交换/循环移位（L）混淆；
 * - 38 字节头 = [版本 3 | 8 字节时间戳 | 16 字节随机 | 12 字节随机 | 1 字节变换标记]，
 *   头本身派生 4 个密钥（aes/mac/inner/outer），并带 HMAC-SHA256 MAC 校验（decrypt 拒绝坏版本/MAC）。
 * 仅使用 node:crypto，无第三方依赖。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto';

const O = Buffer.from([216,51,249,229,142,221,205,13,146,90,2,158,55,226,28,223,248,143,228,144,254,124,239,234,218,220,148,137,213,81,127,119]);
const Cc = Buffer.from([86,220,243,159,188,81,101,92,29,112,137,216,122,176,22,174,46,140,40,243,154,183,50,6,116,88,225,90,55,178,174,66]);
const ALPHA = 'abcdefghijklmnopqrstuvwxyz234567';

function cat(...parts: (Buffer | number[])[]): Buffer {
  return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
}
function rev(buf: Buffer): Buffer {
  return Buffer.from([...buf].reverse());
}
/** HMAC-SHA256(message, key) */
function h(message: Buffer | number[], key: Buffer): Buffer {
  return createHmac('sha256', Buffer.from(key)).update(Buffer.from(message)).digest();
}
function f(data: Buffer | number[]): Buffer {
  return createHash('sha256').update(Buffer.from(data)).digest();
}
function rotl(x: number, t: number): number {
  const r = t & 7;
  return r ? ((x << r) | (x >>> (8 - r))) & 255 : x & 255;
}
function m(e: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(e >>> 0, 0);
  return b;
}
function ts8(e: number): Buffer {
  const big = BigInt(e);
  const hi = Number(big >> 32n);
  const lo = Number(big & 0xffffffffn);
  return Buffer.from([(hi>>>24)&255,(hi>>>16)&255,(hi>>>8)&255,hi&255,(lo>>>24)&255,(lo>>>16)&255,(lo>>>8)&255,lo&255]);
}

/** 派生主密钥 d（模块级常量，只算一次） */
const D = ((): Buffer => {
  const eArr: number[] = [];
  for (let t = 0; t < 32; t++) {
    const r = (O[(5 * t + 3) & 31] ^ ((73 * t + 41) & 255)) & 255;
    const n = (Cc[(11 * t + 7) & 31] + ((29 * t + 113) & 255)) & 255;
    eArr.push(r);
    eArr.push(rotl(n, (t % 5) + 1));
  }
  const iD = f(eArr);
  return h(cat(rev(Buffer.from(eArr)), [113,57,211,4,166,92,31,233]), iD);
})();

/**
 * 从 38 字节头派生会话密钥组。
 * 每个密钥为 32 字节 HMAC-SHA256 输出。
 */
export function S(e: Buffer): { aes: Buffer; mac: Buffer; inner: Buffer; outer: Buffer } {
  const t = h(cat([147,23,196,81,42,239,6], e), D);
  const r = f(cat(t, rev(e), D.slice(5, 21), [61,170,9,244,125]));
  const n = h(cat(e.slice(9, 25), e.slice(1, 9), e.slice(25, 37), [167 ^ e[37]], t.slice(0, 16)), r);
  const i = h(cat(r, rev(t), e), n);
  const a = cat(e.slice(0, 9), e.slice(25, 38));
  return {
    aes:   h(cat([17,162,60,213], a), i),
    mac:   h(cat([77,9,238,49], a), i),
    inner: h(cat([139,94,21,199], a), i),
    outer: h(cat([226,51,128,109], a), i),
  };
}

/** HMAC 驱动的流密码（xor keystream） */
function T(data: Buffer, key: Buffer, nonce: Buffer): Buffer {
  let block: Buffer = Buffer.alloc(0);
  const ks: number[] = [];
  let counter = 1;
  while (ks.length < data.length) {
    block = h(cat(block, nonce, m(counter)), key);
    ks.push(...block);
    counter++;
  }
  const out = Buffer.alloc(data.length);
  for (let a = 0; a < data.length; a++) out[a] = data[a] ^ ks[a];
  return out;
}
/** 分块反转 */
function b(data: Buffer, size: number): Buffer {
  const out: number[] = [];
  for (let n = 0; n < data.length; n += size) {
    out.push(...[...data.slice(n, n + size)].reverse());
  }
  return Buffer.from(out);
}
/** nibble 交换 */
function I(data: Buffer): Buffer {
  return Buffer.from([...data].map((x) => ((x << 4) | (x >>> 4)) & 255));
}
/** 循环左移 */
function A(data: Buffer, shift: number): Buffer {
  if (!data.length) return Buffer.from(data);
  const r = shift % data.length;
  return cat(data.slice(r), data.slice(0, r));
}

function L(data: Buffer, key: Buffer, header: Buffer, flags: number): Buffer {
  let i = T(data, key, cat(header, [79,169,49]));
  if (flags & 1) i = b(i, 5 + (key[2] % 12));
  if (flags & 2) i = I(i);
  const a = ((key[0] << 8) | key[1]) % i.length;
  return A(i, a);
}
function B(data: Buffer, key: Buffer, header: Buffer, flags: number): Buffer {
  const i = ((key[0] << 8) | key[1]) % data.length;
  let a = A(data, i ? data.length - i : 0);
  if (flags & 2) a = I(a);
  if (flags & 1) a = b(a, 5 + (key[2] % 12));
  return T(a, key, cat(header, [79,169,49]));
}

function aesEnc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const c = createCipheriv('aes-256-cbc', key, iv);
  return cat(c.update(data), c.final());
}
function aesDec(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const d = createDecipheriv('aes-256-cbc', key, iv);
  return cat(d.update(data), d.final());
}

/** 自定义 Base32（字母表 a-z2-7，无 padding）编码 */
export function b32enc(buf: Buffer): string {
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
    r &= n ? ((1 << n) - 1) : 0;
  }
  if (n > 0) out += ALPHA[(r << (5 - n)) & 31];
  return out;
}
/** 自定义 Base32 解码；非法字符抛错 */
export function b32dec(str: string): Buffer {
  const out: number[] = [];
  let r = 0;
  let n = 0;
  for (const ch of str) {
    const idx = ALPHA.indexOf(ch);
    if (idx < 0) throw new Error('bad base32 char: ' + ch);
    r = (r << 5) | idx;
    n += 5;
    if (n >= 8) {
      n -= 8;
      out.push((r >>> n) & 255);
      r &= n ? ((1 << n) - 1) : 0;
    }
  }
  return Buffer.from(out);
}

/** 加密 API 请求/响应 payload：obj → base32 密文串 */
export function encryptApiPayload(obj: unknown): string {
  const t = Date.now();
  const r = randomBytes(16);
  const a = randomBytes(12);
  const s = a[11] & 3;
  const header = cat([3], ts8(t), r, a, [s]);
  const keys = S(header);
  const fbuf = Buffer.from(JSON.stringify(obj), 'utf8');
  const p = randomBytes(32);
  const d = 8 + (p[0] % 24);
  const y = cat(m(fbuf.length), fbuf, p.slice(1, 1 + d));
  const g = T(y, keys.inner, cat(header, [105, 55]));
  const iv = randomBytes(16);
  const ct = aesEnc(keys.aes, iv, g);
  const w = randomBytes(32);
  const padLen = 8 + (w[0] % 24);
  const k = cat(iv, [padLen], w.slice(1, 1 + padLen), ct);
  const mac = h(cat(header, k), keys.mac);
  const body = cat(k, mac);
  const obf = L(body, keys.outer, header, s);
  return b32enc(cat(header, obf));
}

/** 解密 base32 密文串 → obj；版本号或 MAC 校验失败时抛错 */
export function decryptApiPayload(str: string): unknown {
  const t = b32dec(str.trim());
  if (t.length < 111) throw new Error('too short: ' + t.length);
  const header = t.slice(0, 38);
  if (header[0] !== 3) throw new Error('bad version');
  const flags = header[37];
  const keys = S(header);
  const f2 = B(t.slice(38), keys.outer, header, flags);
  const p = f2.slice(0, f2.length - 32);
  const dmac = f2.slice(f2.length - 32);
  const y = h(cat(header, p), keys.mac);
  if (!dmac.equals(y)) throw new Error('MAC mismatch');
  const iv = p.slice(0, 16);
  const padLen = p[16];
  const mm = p.slice(17 + padLen);
  const bpt = aesDec(keys.aes, iv, mm);
  const inner = T(bpt, keys.inner, cat(header, [105, 55]));
  const len = inner.readUInt32BE(0);
  const plain = inner.slice(4, 4 + len).toString('utf8');
  return JSON.parse(plain);
}
