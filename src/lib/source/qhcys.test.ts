import { describe, expect, it } from 'vitest';
import { qhcysSign } from './qhcys';

describe('qhcysSign', () => {
  // 站点真实抓包：params 空、t=1794927436757 的 sign（已与线上逐字节比对一致）
  it('matches the site sign for empty params', () => {
    expect(qhcysSign({}, 1794927436757)).toBe('eed852fc38dc4673fb9b2176324df24bfc1af75e');
  });

  it('sorts params by key and ignores empty values', () => {
    // 与签名函数 R(e) 一致：先按 key 字典序，空值不参与
    const a = qhcysSign({ keyword: '太阳', pageNum: 1, pageSize: 5 }, 1794927436757);
    const b = qhcysSign({ pageSize: 5, pageNum: 1, keyword: '太阳' }, 1794927436757);
    expect(a).toBe(b);
    const c = qhcysSign({ keyword: '太阳', pageNum: 1, pageSize: 5, sourceCode: '', type: 0 }, 1794927436757);
    // type=0 参与（值是 '0' 非空），sourceCode='' 被忽略
    expect(c).not.toBe(a);
  });

  it('is stable for the same input', () => {
    const p = { keyword: 'test', pageNum: 1 };
    expect(qhcysSign(p, 123456)).toBe(qhcysSign(p, 123456));
  });

  it('changes when timestamp changes', () => {
    const p = { id: '60724' };
    expect(qhcysSign(p, 1000)).not.toBe(qhcysSign(p, 2000));
  });

  it('produces a 40-char hex sha1', () => {
    expect(qhcysSign({ a: '1' }, 123)).toMatch(/^[0-9a-f]{40}$/);
  });
});
