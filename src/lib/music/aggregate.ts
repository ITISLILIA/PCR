/**
 * 音乐聚合搜索（纯函数层，可单测；服务端 route 与客户端共用，**不加** 'use client'）。
 *
 * 目标：同一首歌（同名 + 同歌手）在多个音源里的结果合并成一条，
 * 汇总全部可用源（sources 数组），并按「音源优先级 → 码率」选出默认播放源。
 *
 * 设计要点：
 * - 去重键 = normalizeKey(title) + '|' + normalizeKey(artist)：忽略空格 / 全半角 / 大小写；
 * - 归一化把任意源条目收敛成 AggregateSource（字段缺失一律给空值，不抛错）；
 * - 排序是纯函数：默认源 = 音源优先级最高 -> br 最大 -> duration 更可信（>0）的那条；
 * - AggregateMeta 存内存（store 扩展），不进 Dexie：换源是会话行为，刷新后重新聚合即可。
 */

import type { MusicTrack } from '@/lib/types';

/** 单个音源里的一个可播候选 */
export interface AggregateSource {
  source: string;
  /** 音源内曲目 id（取直链用） */
  id: string;
  /** 码率 kbps（取不到为 0） */
  br: number;
  /** 封面（可为空） */
  cover?: string;
  /** 时长（秒，取不到为 0） */
  duration: number;
  /** 对应的完整 MusicTrack（播放 / 取链直接用） */
  track: MusicTrack;
}

/** 聚合后的一条搜索结果 */
export interface AggregateItem {
  /** 聚合去重键：normalizeKey(title)+'|'+normalizeKey(artist) */
  key: string;
  title: string;
  /** 歌手（合并时保留信息最全的一组） */
  artist: string[];
  album: string;
  duration: number;
  cover?: string;
  /** 全部可用源（已按优选排序，第一个即默认） */
  sources: AggregateSource[];
  /** 默认选中的源（与 sources[0] 一致） */
  defaultSource: AggregateSource;
  /** 默认源是否完整可用（有时长或有多源兜底） */
  complete: boolean;
}

/** store 里的聚合元数据：trackKey -> 该曲全部可用源 */
export type AggregateMeta = Record<string, AggregateSource[]>;

/** 音源展示优先级：kuwo（直链最稳）> luoxue（kuwo CDN 官方直链）> netease > joox */
const SOURCE_PRIORITY: Record<string, number> = {
  kuwo: 0,
  luoxue: 1,
  netease: 2,
  joox: 3,
};

/** 音源中文名（展示徽标用） */
export const AGGREGATE_SOURCE_NAME: Record<string, string> = {
  netease: '网易云',
  joox: 'Joox',
  kuwo: '酷我',
  luoxue: '落雪',
};

/** 与搜索结果上限保持一致（契约 §7：单源最多 50） */
export const AGGREGATE_LIMIT = 50;

/**
 * 聚合去重键归一化：去空格 / 全角转半角 / 转小写。
 * 「周 杰伦」「周杰伦 」混排的脏数据也能对上（只处理形态差异，不做繁简转换）。
 */
export function normalizeKey(input: string): string {
  return (input || '')
    .replace(/\s+/g, '')
    .replace(/[！-～]/g, (ch: string) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

/** 曲目的聚合键（title + 全部歌手）；无歌手时只用歌名 */
export function trackAggregateKey(title: string, artist: readonly string[]): string {
  const a = (artist || []).filter(Boolean);
  return normalizeKey(title) + '|' + normalizeKey(a.length > 0 ? a.join('/') : '');
}

/** 搜索结果条目（MusicTrack）-> 可播候选 */
export function toAggregateSource(track: MusicTrack): AggregateSource {
  return {
    source: track.source,
    id: track.id,
    br: trackBrOf(track),
    cover: trackCoverOf(track),
    duration: track.duration || 0,
    track,
  };
}

/** 从 track 提取展示码率：搜索结果多数拿不到真实 br，按音源给保守缺省（仅展示用） */
function trackBrOf(track: MusicTrack): number {
  if (track.source === 'luoxue') return 320;
  return 128;
}

/** 从 track 提取封面（网易云 picId 可在前端直算） */
function trackCoverOf(track: MusicTrack): string | undefined {
  if (track.source === 'netease' && track.picId && /^\d+$/.test(track.picId)) {
    try {
      const encoded = btoa(track.picId);
      return 'https://p2.music.126.net/' + encoded + '/' + track.picId + '.jpg?param=300y300';
    } catch {
      return undefined;
    }
  }
  // kuwo 的 picId 本身就是完整封面 URL
  if (track.source === 'kuwo' && track.picId && /^https?:\/\//.test(track.picId)) return track.picId;
  return undefined;
}

/** 同名同歌手合并：保留信息最全的字段 */
function mergeInto(items: AggregateItem[], src: AggregateSource): void {
  const key = trackAggregateKey(src.track.name, src.track.artist);
  const hit = items.find((it) => it.key === key);
  if (!hit) {
    items.push({
      key,
      title: src.track.name,
      artist: [...src.track.artist],
      album: src.track.album || '',
      duration: src.duration,
      cover: src.cover,
      sources: [src],
      defaultSource: src,
      complete: src.duration > 0,
    });
    return;
  }
  hit.sources.push(src);
  if (!hit.album && src.track.album) hit.album = src.track.album;
  if (!hit.cover && src.cover) hit.cover = src.cover;
  if (hit.duration === 0 && src.duration > 0) hit.duration = src.duration;
  // 歌手取信息更全的一组
  if (src.track.artist.length > hit.artist.length) hit.artist = [...src.track.artist];
  hit.complete = hit.duration > 0;
}

/** 音源优先级 -> 码率 -> 时长可信度 -> 稳定（相同则保持原序） */
function compareSource(a: AggregateSource, b: AggregateSource): number {
  const pa = SOURCE_PRIORITY[a.source] ?? 99;
  const pb = SOURCE_PRIORITY[b.source] ?? 99;
  if (pa !== pb) return pa - pb;
  if (a.br !== b.br) return b.br - a.br;
  const da = a.duration > 0 ? 1 : 0;
  const db = b.duration > 0 ? 1 : 0;
  if (da !== db) return db - da;
  return 0;
}

/**
 * 把多源搜索结果聚合成去重条目。
 * 输入顺序即优先级顺序（调用方按源并发后按序传入）；
 * 输出保持首次出现的顺序，每条按 compareSource 选出默认源。
 */
export function aggregateTracks(results: readonly MusicTrack[], limit = AGGREGATE_LIMIT): AggregateItem[] {
  const items: AggregateItem[] = [];
  for (const track of results) {
    if (!track || !track.id || !track.name) continue;
    mergeInto(items, toAggregateSource(track));
  }
  for (const it of items) {
    it.sources.sort(compareSource);
    it.defaultSource = it.sources[0];
    it.complete = it.defaultSource.duration > 0 || it.sources.length > 1;
  }
  return items.slice(0, limit);
}

/** store trackKey（与 player-core queueKeyOf 同形）：source + ':' + id */
export function aggregateTrackKey(source: string, id: string): string {
  return source + ':' + id;
}

/** 供 UI 徽标展示：酷我 320k / 落雪 128k */
export function sourceBadge(src: AggregateSource): string {
  return (AGGREGATE_SOURCE_NAME[src.source] || src.source) + ' ' + (src.br > 0 ? src.br + 'k' : '—');
}
