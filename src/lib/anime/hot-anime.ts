/**
 * 番剧站点元信息：用于「热门/时间表」等首页栏目。
 *
 * 这些栏目不依赖任何第三方接口：内置一份人工整理的当季热门番剧清单，
 * 点击后走真实规则搜索（保证标题与站点上的条目能对上）。
 * 需要更多条目时可在 public/anime/assets/anime-hot.json 里追加。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AnimeHotItem {
  title: string;
  /** 备用检索词（中/日/英标题任一能搜到即可） */
  alias?: string[];
  cover?: string;
  year?: number;
  /** 归类：放在「本季热门」还是「经典补番」 */
  group?: 'season' | 'classic';
  note?: string;
}

const HOT_PATH = join(process.cwd(), 'public', 'anime', 'assets', 'anime-hot.json');

let cache: AnimeHotItem[] | null = null;

/** 内置兜底清单：文件缺失时也能让 /anime 首页有内容 */
const FALLBACK: AnimeHotItem[] = [
  { title: '孤独摇滚', alias: ['ぼっち・ざ・ろっく', 'Bocchi the Rock'], group: 'season' },
  { title: '葬送的芙莉莲', alias: ['葬送のフリーレン', 'Frieren'], group: 'season' },
  { title: '迷宫饭', alias: ['ダンジョン飯', 'Dungeon Meshi'], group: 'season' },
  { title: '间谍过家家', alias: ['SPY×FAMILY'], group: 'season' },
  { title: '咒术回战', alias: ['呪術廻戦'], group: 'season' },
  { title: '进击的巨人', alias: ['進撃の巨人', 'Attack on Titan'], group: 'classic' },
  { title: '钢之炼金术师', alias: ['鋼の錬金術師'], group: 'classic' },
  { title: '凉宫春日的忧郁', alias: ['涼宮ハルヒの憂鬱'], group: 'classic' },
];

export function listHotAnime(): AnimeHotItem[] {
  if (!cache) {
    try {
      const parsed = JSON.parse(readFileSync(HOT_PATH, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { items?: unknown[] })?.items)
          ? (parsed as { items: unknown[] }).items
          : [];
      const items: AnimeHotItem[] = [];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const record = raw as Record<string, unknown>;
        const title = typeof record.title === 'string' ? record.title.trim() : '';
        if (!title) continue;
        const alias = Array.isArray(record.alias)
          ? record.alias.filter((value): value is string => typeof value === 'string')
          : [];
        items.push({
          title,
          alias,
          cover: typeof record.cover === 'string' ? record.cover : undefined,
          year: typeof record.year === 'number' ? record.year : undefined,
          group: record.group === 'classic' ? 'classic' : 'season',
          note: typeof record.note === 'string' ? record.note : undefined,
        });
      }
      cache = items.length ? items : FALLBACK;
    } catch {
      cache = FALLBACK;
    }
  }
  return cache;
}

/** 测试用：清空缓存 */
export function resetHotAnimeCache(): void {
  cache = null;
}
