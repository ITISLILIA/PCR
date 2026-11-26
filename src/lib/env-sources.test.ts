import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getEnvSources } from '@/lib/env-sources';

/**
 * 回归：2.0.42 事故——DEFAULT_SOURCES 里只要有一条 url 不在白名单
 * （当时是新增的 qhcys:default 伪协议），解析器就整体抛错、返回空数组，
 * 结果 21 个点播源**全部消失**。这里用仓库真实的 .env.local 锁住：
 * 1) 一条坏条目只能被跳过，不能拖垮整张列表；
 * 2) 内置伪协议白名单必须覆盖全部在用的伪协议。
 */

function readLocalEnvRaw(): string | null {
  // 直接按仓库根读取 .env.local（存在才测，CI 上没有则跳过）
  try {
    const p = path.resolve(process.cwd(), '.env.local');
    const txt = fs.readFileSync(p, 'utf8');
    const m = txt.match(/^DEFAULT_SOURCES=(.*)$/m);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

describe('getEnvSources 容错', () => {
  it('一条非法 url 只被跳过，其余源照常返回', () => {
    const raw = JSON.stringify([
      { name: '正常源A', url: 'https://a.example.com/api.php/provide/vod' },
      { name: '坏源', url: 'not-a-protocol:xyz' },
      { name: '正常源B', url: 'https://b.example.com/api.php/provide/vod' },
    ]);
    const prev = process.env.DEFAULT_SOURCES;
    process.env.DEFAULT_SOURCES = raw;
    try {
      const list = getEnvSources();
      expect(list.map((s) => s.name)).toEqual(['正常源A', '正常源B']);
      // key 必须保留原始下标：坏源占着 env_1，后续不能被压缩成 env_1
      expect(list.map((s) => s.key)).toEqual(['env_0', 'env_2']);
    } finally {
      process.env.DEFAULT_SOURCES = prev;
    }
  });

  it('内置伪协议白名单覆盖在用的伪协议（flymusics:* / qhcys:default）', () => {
    const raw = JSON.stringify([
      { name: '小北主源', url: 'flymusics:main' },
      { name: '腾讯4K', url: 'flymusics:qq' },
      { name: '青禾影视', url: 'qhcys:default' },
    ]);
    const prev = process.env.DEFAULT_SOURCES;
    process.env.DEFAULT_SOURCES = raw;
    try {
      expect(getEnvSources()).toHaveLength(3);
    } finally {
      process.env.DEFAULT_SOURCES = prev;
    }
  });

  it('真实 .env.local 的 DEFAULT_SOURCES 能全部解析（不丢源）', () => {
    const raw = readLocalEnvRaw();
    if (!raw) return;
    let expected = 0;
    try {
      expected = (JSON.parse(raw) as unknown[]).length;
    } catch {
      return;
    }
    const prev = process.env.DEFAULT_SOURCES;
    process.env.DEFAULT_SOURCES = raw;
    try {
      const list = getEnvSources();
      expect(list).toHaveLength(expected);
    } finally {
      process.env.DEFAULT_SOURCES = prev;
    }
  });
});
