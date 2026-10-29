/**
 * 小北源（flymusics）本地索引搜索
 *
 * 背景：上游 search_batch_* 协议含未破解的 proof 算法（见 ./flymusics-search.ts），
 * 聚合搜索此前对 flymusics 直接短路 —— 用户在真机上永远搜不到小北结果。
 *
 * 绕过方案：上游 detail action 支持逗号分隔 ids 批量拉取（实测 ≤20 个/批，522=整批无数据），
 * vod_id 为自增整数，故用 tools/fly-index-builder.mjs 分段爬全量，
 * 生成 data/fly-index.json（{builtAt, maxId, count, items:[{id,name,cls,remarks,year,pic,hits,time}]}），
 * 搜索在本模块内对该索引做匹配。
 *
 * 索引文件缺失或为空时返回 { available:false }，聚合搜索按「该源暂不可搜」降级，不影响其他源。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeTitle } from '@/lib/cms-parser';

export interface FlyIndexItem {
  id: number;
  name: string;
  sub: string;
  cls: string;
  remarks: string;
  year: string;
  pic: string;
  hits: number;
  time: string;
}

interface FlyIndex {
  builtAt: string;
  maxId: number;
  count: number;
  items: FlyIndexItem[];
}

/** 索引文件路径（相对 LibreTV 工作目录；standalone 打包时位于 .next/standalone/data） */
function indexPaths(): string[] {
  const cwd = process.cwd();
  return [
    path.join(cwd, 'data', 'fly-index.json'),
    // standalone 服务器 process.cwd() 是 .next/standalone
    path.join(cwd, '..', 'data', 'fly-index.json'),
  ];
}

let cache: { index: FlyIndex | null; loadedAt: number; mtimeMs: number } = {
  index: null,
  loadedAt: 0,
  mtimeMs: -1,
};

const CACHE_TTL = 5 * 60 * 1000;

/** 加载索引（带 5min 缓存 + mtime 变化检测；爬虫边写边读安全） */
export function loadFlyIndex(): FlyIndex | null {
  const now = Date.now();
  if (cache.index && now - cache.loadedAt < CACHE_TTL) {
    // TTL 内也探测首选路径是否被删除（爬虫重建/清理索引时及时失效；stat 极廉价）
    try {
      if (!fs.existsSync(path.join(process.cwd(), 'data', 'fly-index.json'))) cache = { index: null, loadedAt: 0, mtimeMs: -1 };
    } catch {
      cache = { index: null, loadedAt: 0, mtimeMs: -1 };
    }
    if (cache.index) return cache.index;
  }
  for (const p of indexPaths()) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size < 10) continue;
      if (st.mtimeMs === cache.mtimeMs && cache.index) {
        cache.loadedAt = now;
        return cache.index;
      }
      const data = JSON.parse(fs.readFileSync(p, 'utf8')) as FlyIndex;
      if (!Array.isArray(data.items)) continue;
      cache = { index: data, loadedAt: now, mtimeMs: st.mtimeMs };
      return cache.index;
    } catch {
      // 文件不存在/损坏 → 试下一个路径
    }
  }
  // 不缓存空结果：爬虫可能随时写入索引，下次调用重新探测（stat 代价极小）
  cache = { index: null, loadedAt: 0, mtimeMs: -1 };
  return null;
}

export interface FlySearchHit {
  vodId: string;
  name: string;
  pic?: string;
  typeName?: string;
  year?: string;
  remarks?: string;
  score: number;
}

/** 关键词分词：小北索引名是「中文名/英文/数字」混合，按空白与常见分隔符切 */
export function tokenize(q: string): string[] {
  return q
    .split(/[\s,，.。·:：!！?？/\\|（）()\[\]【】\-_]+/u)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * 索引搜索：全部词命中（名称或别名）才算结果；
 * 完整名相等 > 前缀 > 包含，其余按命中词数与热度排序。
 */
export function searchFlyIndex(wd: string, limit = 30): FlySearchHit[] {
  const index = loadFlyIndex();
  if (!index || !index.items.length) return [];
  const q = wd.trim().toLowerCase();
  if (!q) return [];
  const tokens = tokenize(q);
  const hits: FlySearchHit[] = [];
  for (const it of index.items) {
    const name = it.name.toLowerCase();
    const alias = (it.sub || '').toLowerCase();
    let all = true;
    let partial = 0;
    for (const t of tokens) {
      const inName = name.includes(t);
      const inAlias = alias.includes(t);
      if (!inName && !inAlias) {
        all = false;
        break;
      }
      if (inName) partial += 2;
      if (inAlias) partial += 1;
    }
    if (!all) continue;
    let score = partial * 10 + Math.min(it.hits || 0, 10000) / 1000;
    if (name === q) score += 1000;
    else if (name.startsWith(q)) score += 500;
    else if (name.includes(q)) score += 200;
    if (alias && alias.includes(q)) score += 100;
    hits.push({
      vodId: String(it.id),
      name: it.name,
      pic: it.pic || undefined,
      typeName: it.cls || undefined,
      year: it.year || undefined,
      remarks: it.remarks || undefined,
      score: Math.round(score),
    });
  }
  hits.sort((a, b) => b.score - a.score || Number(a.vodId) - Number(b.vodId));
  return hits.slice(0, limit);
}

/** 索引是否可用（聚合搜索据此决定小北源是否参与） */
export function flyIndexAvailable(): boolean {
  const idx = loadFlyIndex();
  return Boolean(idx && idx.items.length > 0);
}

/** 归一化标题（对外暴露给聚合层做同名聚合时保持与 CMS 源一致） */
export function flyNormalizeTitle(name: string): string {
  return normalizeTitle(name);
}
