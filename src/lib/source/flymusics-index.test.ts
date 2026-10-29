import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { searchFlyIndex, tokenize, flyIndexAvailable } from './flymusics-index';

// 直接测纯函数逻辑 + 用临时目录注入索引文件
// （loadFlyIndex 的路径解析基于 process.cwd()，测试里 chdir 到临时目录）
const fixture = {
  builtAt: '2026-10-29T00:00:00.000Z',
  maxId: 4,
  count: 4,
  items: [
    { id: 1, name: '罗小黑战记', sub: 'The Legend of Luo Xiaohei', cls: '动画,奇幻', remarks: 'HD', year: '2019', pic: 'p1.jpg', hits: 500, time: '2025-01-01' },
    { id: 2, name: '罗小黑战记2', sub: '', cls: '动画', remarks: 'HD国语', year: '2025', pic: 'p2.jpg', hits: 900, time: '2025-02-01' },
    { id: 3, name: '庆余年', sub: 'Joy of Life', cls: '剧情,古装', remarks: '全集', year: '2019', pic: 'p3.jpg', hits: 800, time: '2025-03-01' },
    { id: 4, name: '庆余年第二季', sub: '', cls: '剧情', remarks: '更新至36集', year: '2024', pic: 'p4.jpg', hits: 700, time: '2025-04-01' },
  ],
};

let tmpDir: string;
let origCwd: string;

beforeEach(() => {
  origCwd = process.cwd();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flyidx-'));
  fs.mkdirSync(path.join(tmpDir, 'data'));
  fs.writeFileSync(path.join(tmpDir, 'data', 'fly-index.json'), JSON.stringify(fixture));
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(origCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('flymusics-index', () => {
  it('索引可用时 flyIndexAvailable 为 true', () => {
    expect(flyIndexAvailable()).toBe(true);
  });

  it('索引缺失时返回不可用且搜索为空', () => {
    fs.rmSync(path.join(tmpDir, 'data', 'fly-index.json'));
    expect(flyIndexAvailable()).toBe(false);
    expect(searchFlyIndex('罗小黑')).toEqual([]);
  });

  it('完整名优先于部分命中', () => {
    const hits = searchFlyIndex('罗小黑战记');
    expect(hits[0]?.name).toBe('罗小黑战记');
    expect(hits.length).toBe(2);
  });

  it('搜索命中别名（英文名）', () => {
    const hits = searchFlyIndex('Joy of Life');
    expect(hits.some((h) => h.name === '庆余年')).toBe(true);
  });

  it('全部词必须命中（AND 语义）', () => {
    expect(searchFlyIndex('罗小黑 庆余年')).toEqual([]);
    const hits = searchFlyIndex('罗小黑 2');
    expect(hits.map((h) => h.name)).toContain('罗小黑战记2');
  });

  it('空关键词返回空', () => {
    expect(searchFlyIndex('  ')).toEqual([]);
  });

  it('tokenize 切分空白与常见分隔符', () => {
    expect(tokenize('罗小黑，战记 The-Movie')).toEqual(['罗小黑', '战记', 'the', 'movie']);
  });

  it('结果携带 vodId 与 remarks 供详情通道使用', () => {
    const hits = searchFlyIndex('庆余年第二季');
    expect(hits[0]?.vodId).toBe('4');
    expect(hits[0]?.remarks).toBe('更新至36集');
  });
});
