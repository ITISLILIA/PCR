import { normalizeTitle } from './cms-parser';
import { pinyinOf } from './pinyin-key';

/**
 * 搜索联想与首字母匹配（纯函数，服务端与客户端共用）。
 *
 * 两种输入可能：
 * 1. 中文输入法打了一半（TV 端遥控器逐字选字很慢，手机端也常打错字）——
 *    用豆瓣 suggest 接口给出的片名做候选；
 * 2. 拼音/首字母（电视遥控器上打不出中文时的唯一出路）——
 *    suggest 接口对 lxh 这类缩写返回空，所以必须由本地拼音索引兜底。
 */

export interface SuggestItem {
  /** 提交搜索时用的关键词 */
  text: string;
  /** 展示用片名（通常等于 text） */
  title: string;
  /** 海报，可能为空 */
  cover?: string;
  /** 作品类型：movie / tv 等 */
  typeName?: string;
  /** 命中方式：pinyin=本地拼音索引，douban=豆瓣联想 */
  via: 'pinyin' | 'douban';
}

/** 音乐联想候选：歌名 + 歌手，点开进听歌页而不是影视搜索 */
export interface MusicSuggestItem {
  /** 播放/搜索用的歌名 */
  text: string;
  title: string;
  /** 歌手，展示在第二行，也参与匹配 */
  subtitle?: string;
  kind: 'music';
}

/** 拼音匹配结果：用于把「wxh」这类输入反解成候选关键词 */
export interface PinyinMatch {
  text: string;
  title: string;
  score: number;
}

const LETTER = /^[a-z0-9]+$/;

/** 输入是否「像拼音」：纯字母数字，或字母数字 + 空格 */
export function looksLikePinyin(input: string): boolean {
  const t = input.trim().toLowerCase();
  if (!t || t.length > 24) return false;
  return LETTER.test(t.replace(/\s+/g, ''));
}

/** 用户输入与某标题的拼音匹配得分；0 表示不匹配 */
export function pinyinScore(query: string, title: string): number {
  const q = query.trim().toLowerCase().replace(/\s+/g, '');
  if (!q || !title) return 0;
  const { full, abbr } = pinyinOf(title);
  if (abbr === q) return 100;
  if (abbr.startsWith(q)) return 90;
  if (full === q) return 85;
  if (full.startsWith(q)) return 70;
  if (abbr.includes(q)) return 55;
  if (full.includes(q)) return 40;
  // 每个字取首字母的「逐词缩写」不够用时，再试「全拼每个音节的首字母连写」
  // 已包含在 abbr 里；这里兜底「跳过若干字」的松散匹配（如「zdj」→「最后的D迹」）
  const initials = abbr;
  let i = 0;
  for (const ch of q) {
    const pos = initials.indexOf(ch, i);
    if (pos < 0) return 0;
    i = pos + 1;
  }
  return 15;
}

/**
 * 在候选片名里按拼音匹配，返回重排后的候选。
 * 标题完全相同（中文输入）的候选优先保留在最前。
 */
export function rankByPinyin<T extends { title: string }>(query: string, items: T[]): { item: T; score: number }[] {
  const trimmed = query.trim();
  const plain = normalizeTitle(trimmed);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const normalized = normalizeTitle(item.title);
    if (plain && normalized && (normalized.includes(plain) || plain.includes(normalized))) {
      scored.push({ item, score: 120 });
      continue;
    }
    const score = pinyinScore(trimmed, item.title);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/** 从豆瓣 suggest 的原始条目转换成候选（去重、限长） */
export function toSuggestItems(
  raw: { title?: string; img?: string; type?: string; sub_title?: string }[],
  limit = 10
): SuggestItem[] {
  const seen = new Set<string>();
  const out: SuggestItem[] = [];
  for (const r of raw) {
    const title = (r.title || r.sub_title || '').trim();
    if (!title) continue;
    const key = normalizeTitle(title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      text: title,
      title,
      cover: (r.img ?? '').split(String.fromCharCode(92)).join('') || undefined,
      typeName: r.type,
      via: 'douban',
    });
    if (out.length >= limit) break;
  }
  return out;
}
