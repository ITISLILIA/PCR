import { describe, expect, it } from 'vitest';
import {
  b32dec,
  b32enc,
  decryptApiPayload,
  encryptApiPayload,
  S,
} from './flymusics-crypto';

describe('b32enc / b32dec', () => {
  it('编码解码往返一致（含非整字节长度）', () => {
    for (const len of [1, 2, 5, 7, 16, 31, 38, 64, 100]) {
      const buf = Buffer.from(Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255));
      expect(b32dec(b32enc(buf)).equals(buf)).toBe(true);
    }
  });

  it('只用 a-z2-7 字母表，无 padding', () => {
    const enc = b32enc(Buffer.from('hello flymusics'));
    expect(enc).toMatch(/^[a-z2-7]+$/);
    expect(enc).not.toContain('=');
    expect(b32dec(enc).toString('utf8')).toBe('hello flymusics');
  });

  it('解码拒绝非法字符', () => {
    expect(() => b32dec('abc0def')).toThrow();
    expect(() => b32dec('ABC')).toThrow();
    expect(() => b32dec('a=b')).toThrow();
  });
});

describe('S 派生密钥', () => {
  // 38 字节头：版本 3 | 8 字节时间戳 | 16 随机 | 12 随机 | 1 标记
  const header = Buffer.concat([
    Buffer.from([3]),
    Buffer.alloc(8, 1),
    Buffer.alloc(16, 2),
    Buffer.alloc(12, 3),
    Buffer.from([0]),
  ]);

  it('四个密钥均为 32 字节', () => {
    const keys = S(header);
    expect(keys.aes).toHaveLength(32);
    expect(keys.mac).toHaveLength(32);
    expect(keys.inner).toHaveLength(32);
    expect(keys.outer).toHaveLength(32);
  });

  it('同输入派生结果确定；头不同则密钥不同', () => {
    const a = S(header);
    const b = S(header);
    expect(a.aes.equals(b.aes)).toBe(true);
    expect(a.mac.equals(b.mac)).toBe(true);
    const other = Buffer.from(header);
    other[5] = 9;
    const c = S(other);
    expect(c.aes.equals(a.aes)).toBe(false);
  });
});

describe('encryptApiPayload / decryptApiPayload', () => {
  it('加解密回环一致（detail 请求 payload）', () => {
    const obj = { action: 'detail', source: 'backup', ids: '5353' };
    const enc = encryptApiPayload(obj);
    expect(typeof enc).toBe('string');
    expect(enc).toMatch(/^[a-z2-7]+$/);
    expect(decryptApiPayload(enc)).toEqual(obj);
  });

  it('回环覆盖嵌套结构与中文', () => {
    const obj = { action: 'detail', source: 'main', ids: '1', extra: { 票: [1, 2, { x: '兰戈' }] } };
    expect(decryptApiPayload(encryptApiPayload(obj))).toEqual(obj);
  });

  it('每次加密结果不同（随机 IV / 随机填充）', () => {
    const obj = { action: 'detail', source: 'backup', ids: '5353' };
    expect(encryptApiPayload(obj)).not.toBe(encryptApiPayload(obj));
  });

  it('拒绝坏版本号', () => {
    const enc = encryptApiPayload({ action: 'detail' });
    const buf = b32dec(enc);
    buf[0] = 99; // 破坏版本字节
    expect(() => decryptApiPayload(b32enc(buf))).toThrow(/bad version/);
  });

  it('拒绝被篡改的密文（MAC 校验失败）', () => {
    const enc = encryptApiPayload({ action: 'detail', source: 'backup', ids: '5353' });
    const buf = b32dec(enc);
    buf[buf.length - 1] ^= 0xff; // 翻转末字节，破坏混淆后的 MAC
    expect(() => decryptApiPayload(b32enc(buf))).toThrow(/MAC mismatch|bad decrypt|bad version|too short/);
  });

  it('拒绝被截断的密文', () => {
    const enc = encryptApiPayload({ action: 'detail' });
    expect(() => decryptApiPayload(enc.slice(0, 40))).toThrow();
    expect(() => decryptApiPayload('')).toThrow();
  });

  it('拒绝非法 base32 输入', () => {
    expect(() => decryptApiPayload('!!!!!')).toThrow();
  });
});
