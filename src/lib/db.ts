import Dexie, { type EntityTable } from 'dexie';
import type { MusicTrack, MusicSourceConfig, SourceConfig } from './types';
import { isBuiltinMusicSourceKey, validateCustomMusicSource } from './music/source-registry';
// 仅类型引入：store.ts 运行时会引用本模块，反向只取类型不会形成运行时循环
import type { LiveProbeEntry } from './store';
import { PERSIST_KEY, flushPendingPersist } from './persist-storage';
import { looksLikePinyin, pinyinScore } from './search-suggest';

/**
 * IndexedDB 持久化（替代旧版 localStorage 数据库）：
 * - 观看历史不再冗余存储全集 URL 列表（旧版长剧 × 50 条极易撑爆 5MB 配额），
 *   只存定位信息（sourceKey+vodId+index），进入播放页时按需重新拉详情，
 *   顺带免费获得「剧集更新同步」能力。
 * - v2：直播测活缓存从 localStorage（随 zustand persist 整体重写）迁入独立表，
 *   高频写入不再拖累设置快照的序列化。
 */

export interface HistoryEntry {
  /** 主键：`${sourceKey}_${vodId}` */
  id: string;
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  title: string;
  pic?: string;
  episodeIndex: number;
  totalEpisodes: number;
  playbackPosition: number;
  duration: number;
  timestamp: number;
}

export interface ProgressEntry {
  key: string; // `${sourceKey}_${vodId}_${episodeIndex}`
  position: number;
  duration: number;
  updatedAt: number;
}

export interface SearchHistoryEntry {
  text: string;
  timestamp: number;
}

/**
 * 搜索联想缓存：把服务端联想过的片名留在本地，断网/接口抽风时仍能给候选，
 * 也是首字母搜索在离线状态的唯一数据来源。
 */
export interface SuggestCacheEntry {
  /** 片名（主键） */
  q: string;
  cover?: string;
  typeName?: string;
  lastAccess: number;
}

export interface SegmentMetaEntry {
  /** Cache Storage 中的 key（归一化的分片绝对地址，或同源代理地址） */
  key: string;
  /** 所属剧集：`${source}:${vodId}:${episodeIndex}`，用于按集淘汰 */
  episodeKey: string;
  /** 片段序号（1 基，便于排查） */
  index: number;
  bytes: number;
  /** 预取时记录的真实耗时（毫秒），loader 命中缓存时合成进 hls.js stats 防 ABR 误判 */
  costMs: number;
  lastAccess: number;
}

export type DownloadStatus = 'waiting' | 'downloading' | 'paused' | 'completed' | 'error';

export interface DownloadTaskEntry {
  id: string;
  /** 播放页 m3u8 地址（直连或代理形式，入队时的原样） */
  url: string;
  title: string;
  /** 输出格式 */
  format: 'TS' | 'MP4';
  status: DownloadStatus;
  finished: number;
  total: number;
  errorNum: number;
  createdAt: number;
  updatedAt: number;
}

export const db = new Dexie('libretv') as Dexie & {
  history: EntityTable<HistoryEntry, 'id'>;
  progress: EntityTable<ProgressEntry, 'key'>;
  searchHistory: EntityTable<SearchHistoryEntry, 'text'>;
  liveProbe: EntityTable<LiveProbeEntry & { url: string }, 'url'>;
  segmentMeta: EntityTable<SegmentMetaEntry, 'key'>;
  downloads: EntityTable<DownloadTaskEntry, 'id'>;
  musicHistory: EntityTable<MusicHistoryEntry, 'id'>;
  musicPlaylist: EntityTable<MusicPlaylistEntry, 'id'>;
  musicFavorites: EntityTable<MusicFavoriteEntry, 'id'>;
  animeHistory: EntityTable<AnimeHistoryEntry, 'id'>;
  mediaFavorites: EntityTable<MediaFavoriteEntry, 'id'>;
  suggestCache: EntityTable<SuggestCacheEntry, 'q'>;
  musicIndexCache: EntityTable<MusicIndexEntry, 'id'>;
  /** 用户自定义音乐音源（内置源不入库，保持只读） */
  customMusicSources: EntityTable<MusicSourceConfig, 'key'>;
};

db.version(1).stores({
  history: 'id, timestamp',
  progress: 'key, updatedAt',
  searchHistory: 'text, timestamp',
});

// v2 仅新增表；Dexie 会自动继承低版本的表结构
db.version(2).stores({
  liveProbe: 'url',
});

// v3：视频片段缓存元数据（Cache Storage 存字节、这里存 LRU 索引）与离线下载任务
db.version(3).stores({
  segmentMeta: 'key, episodeKey, lastAccess',
  downloads: 'id, createdAt',
});

// v4：听歌模块（历史 / 自建歌单 / 收藏）与番剧观看历史。
// 注意：v4 只【新增】四张表，其余表结构沿用 v1~v3，升级时 Dexie 不动既有数据。
db.version(4).stores({
  musicHistory: 'id, timestamp',
  musicPlaylist: 'id, createdAt',
  musicFavorites: 'id, timestamp',
  animeHistory: 'id, timestamp',
});

// v5：统一收藏夹（视频 / 番剧 / 歌单 同表，按 kind 区分）。
// 只【新增】一张表，其余沿用；升级不动既有数据。
db.version(5).stores({
  mediaFavorites: 'id, kind, timestamp',
});

// v6：搜索联想缓存（曾联想过的片名）。只要【新增】一张表，升级不动既有数据。
db.version(6).stores({
  suggestCache: 'q, lastAccess',
});

// v7：音乐索引缓存（榜单歌名 + 歌手，供搜索框做歌名/歌手联想）。
// 只【新增】一张表，升级不动既有数据。
db.version(7).stores({
  musicIndexCache: 'id, syncAt',
});

// v8：自定义音乐音源（只新增一张表，升级不动既有数据）
db.version(8).stores({
  customMusicSources: 'key, type, enabled',
});

export const MAX_HISTORY = 100;
export const MAX_SEARCH_HISTORY = 10;

export async function upsertHistory(entry: Omit<HistoryEntry, 'id'>): Promise<void> {
  const id = `${entry.sourceKey}_${entry.vodId}`;
  const existing = await db.history.get(id);
  const merged: HistoryEntry = {
    ...existing,
    ...entry,
    id,
    playbackPosition: entry.playbackPosition > 10 ? entry.playbackPosition : existing?.playbackPosition ?? 0,
    duration: entry.duration || existing?.duration || 0,
    timestamp: Date.now(),
  };
  await db.history.put(merged);
  // 淘汰最旧记录
  const count = await db.history.count();
  if (count > MAX_HISTORY) {
    const oldest = await db.history.orderBy('timestamp').limit(count - MAX_HISTORY).toArray();
    await db.history.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function updateHistoryProgress(
  sourceKey: string,
  vodId: string,
  position: number,
  duration: number
): Promise<void> {
  const id = `${sourceKey}_${vodId}`;
  const existing = await db.history.get(id);
  if (!existing) return;
  if (Math.abs(existing.playbackPosition - position) < 2 && Math.abs(existing.duration - duration) < 2) return;
  await db.history.update(id, {
    playbackPosition: position,
    duration,
    timestamp: Date.now(),
  });
}

export async function removeHistory(sourceKey: string, vodId: string): Promise<void> {
  await db.history.delete(`${sourceKey}_${vodId}`);
}

export async function clearAllHistory(): Promise<void> {
  // 一并清进度表：否则从历史重新打开时可能取到已清空的旧进度
  await Promise.all([db.history.clear(), db.progress.clear()]);
}

export function progressKeyOf(sourceKey: string, vodId: string, episodeIndex: number): string {
  return `${sourceKey}_${vodId}_${episodeIndex}`;
}

export async function saveProgress(sourceKey: string, vodId: string, episodeIndex: number, position: number, duration: number): Promise<void> {
  if (!duration || position < 1) return;
  await db.progress.put({
    key: progressKeyOf(sourceKey, vodId, episodeIndex),
    position,
    duration,
    updatedAt: Date.now(),
  });
}

export async function clearProgress(sourceKey: string, vodId: string, episodeIndex: number): Promise<void> {
  await db.progress.delete(progressKeyOf(sourceKey, vodId, episodeIndex));
}

export async function addSearchHistory(text: string): Promise<void> {
  const t = text.trim().slice(0, 50);
  if (!t) return;
  await db.searchHistory.put({ text: t, timestamp: Date.now() });
  const count = await db.searchHistory.count();
  if (count > MAX_SEARCH_HISTORY) {
    const oldest = await db.searchHistory.orderBy('timestamp').limit(count - MAX_SEARCH_HISTORY).toArray();
    await db.searchHistory.bulkDelete(oldest.map((o) => o.text));
  }
}

/** 联想缓存上限：只用来兜底，不需要太大 */
export interface MusicIndexEntry {
  /** 名称#歌手 —— 同一首歌在同一榜单里只会出现一次 */
  id: string;
  name: string;
  artist: string;
  syncAt: number;
}

/** 整份索引当一条记录存（id 固定），避免上千行小记录拖慢低端电视上的 IndexedDB */
const MUSIC_INDEX_KEY = 'charts';
export const MAX_MUSIC_INDEX = 600;

export async function rememberMusic(songs: { name: string; artist?: string }[]): Promise<void> {
  const now = Date.now();
  const seen = new Set<string>();
  const rows: MusicIndexEntry[] = [];
  for (const s of songs) {
    const name = (s.name || '').trim().slice(0, 60);
    if (!name) continue;
    const artist = (s.artist || '').trim().slice(0, 60);
    const id = name + '#' + artist;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name, artist, syncAt: now });
    if (rows.length >= MAX_MUSIC_INDEX) break;
  }
  if (rows.length === 0) return;
  try {
    // 形状为「承载记录 + songs 数组」，读取端按 songs 还原
    await db.musicIndexCache.put({
      id: MUSIC_INDEX_KEY,
      name: '',
      artist: '',
      syncAt: now,
      songs: rows,
    } as unknown as MusicIndexEntry);
  } catch {
    // 缓存失败不影响播放
  }
}

export async function readMusicCache(): Promise<{ songs: MusicIndexEntry[]; syncAt: number }> {
  try {
    const rec = (await db.musicIndexCache.get(MUSIC_INDEX_KEY)) as unknown as
      | (MusicIndexEntry & { songs?: MusicIndexEntry[] })
      | undefined;
    if (!rec) return { songs: [], syncAt: 0 };
    const songs = Array.isArray(rec.songs) ? rec.songs : [];
    return { songs, syncAt: rec.syncAt || 0 };
  } catch {
    return { songs: [], syncAt: 0 };
  }
}

// —— 用户自定义音乐音源（内置源只读，不入库） ——

/** 读取全部自定义音源（含停用项，供管理 UI 列表展示） */
export async function listCustomMusicSources(): Promise<MusicSourceConfig[]> {
  try {
    return await db.customMusicSources.toArray();
  } catch {
    return [];
  }
}

/**
 * 新增 / 编辑自定义音源。
 * 入库前强制走严格校验：非法 URL / 空名称 / 未知 type / 占用内置 key 一律拒绝，
 * 避免旧版本或损坏的 IndexedDB 数据把非法源带入搜索链路。
 */
export async function saveCustomMusicSource(
  input: MusicSourceConfig,
  opts: { originalKey?: string } = {}
): Promise<MusicSourceConfig> {
  if (isBuiltinMusicSourceKey(input.key)) throw new Error('内置音源只读，不能修改');
  const original = opts.originalKey ? await db.customMusicSources.get(opts.originalKey) : undefined;
  if (opts.originalKey && !original) throw new Error('要编辑的音源不存在');
  const others = (await listCustomMusicSources()).filter((s) => s.key !== (opts.originalKey ?? input.key));
  const result = validateCustomMusicSource(input, { reservedKeys: others.map((s) => s.key) });
  if (!result.ok) throw new Error(result.error);
  const value = result.value;
  if (opts.originalKey && opts.originalKey !== value.key) {
    await db.customMusicSources.delete(opts.originalKey);
  }
  await db.customMusicSources.put(value);
  return value;
}

/** 删除一条自定义音源（内置源不在此表，天然不受影响） */
export async function deleteCustomMusicSource(key: string): Promise<void> {
  if (isBuiltinMusicSourceKey(key)) throw new Error('内置音源只读，不能删除');
  await db.customMusicSources.delete(key);
}

/** 切换自定义音源启用状态（search 链路会按 enabled 过滤） */
export async function toggleCustomMusicSource(key: string, enabled: boolean): Promise<void> {
  if (isBuiltinMusicSourceKey(key)) throw new Error('内置音源只读，不能修改');
  await db.customMusicSources.update(key, { enabled });
}

/**
 * 在音乐索引里按「歌名 / 歌手」找候选。
 * 拼音匹配必须在这里做：整份索引不读进组件内存，只把命中的几条返回。
 * 索引不存在时直接返回空数组（首屏打开听歌页之前不会有索引）。
 */
export async function findMusicIndex(
  keyword: string,
  limit = 3
): Promise<{ text: string; title: string; subtitle?: string; kind: 'music' }[]> {
  const q = keyword.trim();
  if (!q) return [];
  try {
    const cache = await readMusicCache();
    if (cache.songs.length === 0) return [];
    const lower = q.toLowerCase();
    const wantPinyin = looksLikePinyin(q);
    const scored: { row: MusicIndexEntry; score: number }[] = [];
    for (const row of cache.songs) {
      if (!row.name) continue;
      let score = 0;
      if (wantPinyin) {
        score = Math.max(pinyinScore(q, row.name), pinyinScore(q, row.artist || ''));
      } else if (row.name.toLowerCase().includes(lower)) {
        score = 110;
      } else if ((row.artist || '').toLowerCase().includes(lower)) {
        score = 100;
      }
      if (score > 0) scored.push({ row, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const seen = new Set<string>();
    const out: { text: string; title: string; subtitle?: string; kind: 'music' }[] = [];
    for (const { row } of scored) {
      const key = row.name + '|' + (row.artist || '');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: row.name, title: row.name, subtitle: row.artist || undefined, kind: 'music' });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export const MAX_SUGGEST_CACHE = 400;

export async function rememberSuggestions(
  items: { text: string; cover?: string; typeName?: string }[]
): Promise<void> {
  if (items.length === 0) return;
  const now = Date.now();
  try {
    await db.suggestCache.bulkPut(
      items
        .filter((i) => i.text)
        .map((i) => ({ q: i.text.slice(0, 60), cover: i.cover, typeName: i.typeName, lastAccess: now }))
    );
    const count = await db.suggestCache.count();
    if (count > MAX_SUGGEST_CACHE) {
      const stale = await db.suggestCache.orderBy('lastAccess').limit(count - MAX_SUGGEST_CACHE).toArray();
      await db.suggestCache.bulkDelete(stale.map((e) => e.q));
    }
  } catch {
    // 缓存失败不影响搜索
  }
}

export async function readSuggestions(limit = 500): Promise<SuggestCacheEntry[]> {
  try {
    return await db.suggestCache.orderBy('lastAccess').reverse().limit(limit).toArray();
  } catch {
    return [];
  }
}

export async function removeSearchHistory(text: string): Promise<void> {
  await db.searchHistory.delete(text);
}

export async function clearSearchHistory(): Promise<void> {
  await db.searchHistory.clear();
}

/** 撤销「清空搜索记录」：按原时间戳回填，保持原有顺序 */
export async function restoreSearchHistory(entries: SearchHistoryEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await db.searchHistory.bulkPut(entries);
}

// —— 直播测活缓存（TTL 过滤由调用方负责，本层只管存取） ——

export async function loadLiveProbeResults(): Promise<Record<string, LiveProbeEntry>> {
  const rows = await db.liveProbe.toArray();
  const out: Record<string, LiveProbeEntry> = {};
  for (const r of rows) out[r.url] = r;
  return out;
}

export async function saveLiveProbeResults(entries: Record<string, LiveProbeEntry>): Promise<void> {
  const rows = Object.entries(entries).map(([url, e]) => ({ ...e, url }));
  if (rows.length > 0) await db.liveProbe.bulkPut(rows);
}

export async function clearLiveProbeResultsDb(): Promise<void> {
  await db.liveProbe.clear();
}

// —— v4：听歌（历史/歌单/收藏）与番剧观看历史 ——
// 只增表不改既有表结构：Dexie 会自动继承低版本定义，老用户升级不丢数据。

/** 听歌历史（主键 id = `${sourceKey}:${trackId}`） */
export interface MusicHistoryEntry {
  id: string;
  sourceKey: string;
  trackId: string;
  /** 原生平台标识（netease/tencent/...），收藏与直链回退时用 */
  source: string;
  name: string;
  artist: string[];
  album?: string;
  picId?: string;
  /** 时长（秒） */
  duration: number;
  /** 已播放秒数 */
  position: number;
  /** 最后播放时间（epoch ms） */
  timestamp: number;
}

/** 用户自建歌单（曲目内联存储：歌单规模小，省一次 join 与额外的曲目表） */
export interface MusicPlaylistEntry {
  id: string;
  name: string;
  description?: string;
  cover?: string;
  tracks: MusicTrack[];
  createdAt: number;
  updatedAt: number;
}

/** 我喜欢的音乐（主键 id = `${sourceKey}:${trackId}`） */
export interface MusicFavoriteEntry {
  id: string;
  sourceKey: string;
  trackId: string;
  source: string;
  name: string;
  artist: string[];
  album?: string;
  picId?: string;
  duration: number;
  timestamp: number;
}

/** 番剧观看历史（主键 id = `${sourceKey}_${animeId}`） */
export interface AnimeHistoryEntry {
  id: string;
  sourceKey: string;
  sourceName: string;
  animeId: string;
  title: string;
  cover?: string;
  detailUrl?: string;
  episodeIndex: number;
  episodeName?: string;
  roadIndex?: number;
  /** 秒 */
  position: number;
  duration: number;
  totalEpisodes: number;
  timestamp: number;
}

/**
 * 统一收藏夹条目：视频 / 番剧 / 歌单 同表，用 kind 区分。
 * 主键 id = `${kind}_${sourceKey}_${targetId}`，重复收藏只刷新时间。
 */
export interface MediaFavoriteEntry {
  id: string;
  kind: MediaFavoriteKind;
  sourceKey: string;
  /** 目标 id：视频 vodId / 番剧 animeId / 歌单 id */
  targetId: string;
  title: string;
  cover?: string;
  /** 副标题（演员 / 集数 / 创建者等） */
  subtitle?: string;
  /** 跳转线索（详情页 URL 或播放页参数） */
  url?: string;
  /** 额外元信息（年份 / 类型 / 时长…） */
  meta?: string;
  timestamp: number;
}

export type MediaFavoriteKind = 'video' | 'anime' | 'playlist';

export const MAX_MEDIA_FAVORITES = 1000;
export const MAX_MUSIC_HISTORY = 200;
export const MAX_MUSIC_FAVORITES = 2000;
export const MAX_ANIME_HISTORY = 200;

export function musicTrackKeyOf(sourceKey: string, trackId: string): string {
  return `${sourceKey}:${trackId}`;
}

function musicEntryFromTrack(track: MusicTrack): Omit<MusicFavoriteEntry, 'timestamp'> {
  return {
    id: musicTrackKeyOf(track.sourceKey, track.id),
    sourceKey: track.sourceKey,
    trackId: track.id,
    source: track.source,
    name: track.name,
    artist: Array.isArray(track.artist) ? track.artist : [],
    album: track.album,
    picId: track.picId,
    duration: track.duration || 0,
  };
}

/** 听歌历史：同一首歌反复播放只刷新一条（上限 MAX_MUSIC_HISTORY，超出淘汰最旧） */
export async function upsertMusicHistory(input: Omit<MusicHistoryEntry, 'id' | 'timestamp'>): Promise<void> {
  const id = musicTrackKeyOf(input.sourceKey, input.trackId);
  const existing = await db.musicHistory.get(id);
  await db.musicHistory.put({
    ...existing,
    ...input,
    id,
    artist: Array.isArray(input.artist) ? input.artist : [],
    // 上次播放进度在本次带不过来时保留（切歌瞬间常传 0）
    position: input.position > 0 ? input.position : existing?.position ?? 0,
    timestamp: Date.now(),
  });
  const count = await db.musicHistory.count();
  if (count > MAX_MUSIC_HISTORY) {
    const oldest = await db.musicHistory.orderBy('timestamp').limit(count - MAX_MUSIC_HISTORY).toArray();
    await db.musicHistory.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function listMusicHistory(limit = MAX_MUSIC_HISTORY): Promise<MusicHistoryEntry[]> {
  return db.musicHistory.orderBy('timestamp').reverse().limit(limit).toArray();
}

export async function removeMusicHistory(sourceKey: string, trackId: string): Promise<void> {
  await db.musicHistory.delete(musicTrackKeyOf(sourceKey, trackId));
}

export async function clearMusicHistory(): Promise<void> {
  await db.musicHistory.clear();
}

/** 收藏（重复收藏只刷新时间，不重复插入） */
export async function addMusicFavorite(track: MusicTrack): Promise<void> {
  await db.musicFavorites.put({ ...musicEntryFromTrack(track), timestamp: Date.now() });
  const count = await db.musicFavorites.count();
  if (count > MAX_MUSIC_FAVORITES) {
    const oldest = await db.musicFavorites.orderBy('timestamp').limit(count - MAX_MUSIC_FAVORITES).toArray();
    await db.musicFavorites.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function removeMusicFavorite(sourceKey: string, trackId: string): Promise<void> {
  await db.musicFavorites.delete(musicTrackKeyOf(sourceKey, trackId));
}

/** 切换收藏，返回切换后的状态（true = 已收藏） */
export async function toggleMusicFavorite(track: MusicTrack): Promise<boolean> {
  const liked = await isMusicFavorite(track.sourceKey, track.id);
  if (liked) {
    await removeMusicFavorite(track.sourceKey, track.id);
    return false;
  }
  await addMusicFavorite(track);
  return true;
}

export async function listMusicFavorites(limit = MAX_MUSIC_FAVORITES): Promise<MusicFavoriteEntry[]> {
  return db.musicFavorites.orderBy('timestamp').reverse().limit(limit).toArray();
}

export async function isMusicFavorite(sourceKey: string, trackId: string): Promise<boolean> {
  return (await db.musicFavorites.get(musicTrackKeyOf(sourceKey, trackId))) !== undefined;
}

export async function clearMusicFavorites(): Promise<void> {
  await db.musicFavorites.clear();
}

/** 生成用户自建歌单 id（避免与音源自带歌单 id 冲突） */
function newLocalPlaylistId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `local_${rand}`;
}

export async function createMusicPlaylist(
  name: string,
  opts: { description?: string; cover?: string; tracks?: MusicTrack[] } = {}
): Promise<MusicPlaylistEntry> {
  const now = Date.now();
  const entry: MusicPlaylistEntry = {
    id: newLocalPlaylistId(),
    name: name.trim().slice(0, 60) || '新建歌单',
    description: opts.description,
    cover: opts.cover,
    tracks: opts.tracks ? [...opts.tracks] : [],
    createdAt: now,
    updatedAt: now,
  };
  await db.musicPlaylist.put(entry);
  return entry;
}

export async function updateMusicPlaylist(
  id: string,
  patch: Partial<Pick<MusicPlaylistEntry, 'name' | 'description' | 'cover'>>
): Promise<void> {
  const existing = await db.musicPlaylist.get(id);
  if (!existing) return;
  await db.musicPlaylist.put({
    ...existing,
    ...patch,
    name: patch.name !== undefined ? patch.name.trim().slice(0, 60) || existing.name : existing.name,
    updatedAt: Date.now(),
  });
}

export async function deleteMusicPlaylist(id: string): Promise<void> {
  await db.musicPlaylist.delete(id);
}

export async function listMusicPlaylists(): Promise<MusicPlaylistEntry[]> {
  return db.musicPlaylist.orderBy('createdAt').reverse().toArray();
}

/** 加入歌单；曲目已存在返回 false（调用方据此提示「已在歌单中」） */
export async function addTrackToMusicPlaylist(playlistId: string, track: MusicTrack): Promise<boolean> {
  const existing = await db.musicPlaylist.get(playlistId);
  if (!existing) return false;
  if (existing.tracks.some((t) => t.id === track.id && t.sourceKey === track.sourceKey)) return false;
  await db.musicPlaylist.put({ ...existing, tracks: [...existing.tracks, track], updatedAt: Date.now() });
  return true;
}

export async function removeTrackFromMusicPlaylist(playlistId: string, trackId: string): Promise<void> {
  const existing = await db.musicPlaylist.get(playlistId);
  if (!existing) return;
  await db.musicPlaylist.put({
    ...existing,
    tracks: existing.tracks.filter((t) => t.id !== trackId),
    updatedAt: Date.now(),
  });
}

/** 番剧观看历史：同一部番只保留一条（记最近看的集与进度） */
export async function upsertAnimeHistory(input: Omit<AnimeHistoryEntry, 'id' | 'timestamp'>): Promise<void> {
  const id = `${input.sourceKey}_${input.animeId}`;
  const existing = await db.animeHistory.get(id);
  await db.animeHistory.put({
    ...existing,
    ...input,
    id,
    position: input.position > 0 ? input.position : existing?.position ?? 0,
    duration: input.duration || existing?.duration || 0,
    timestamp: Date.now(),
  });
  const count = await db.animeHistory.count();
  if (count > MAX_ANIME_HISTORY) {
    const oldest = await db.animeHistory.orderBy('timestamp').limit(count - MAX_ANIME_HISTORY).toArray();
    await db.animeHistory.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function listAnimeHistory(limit = MAX_ANIME_HISTORY): Promise<AnimeHistoryEntry[]> {
  return db.animeHistory.orderBy('timestamp').reverse().limit(limit).toArray();
}

export async function removeAnimeHistory(sourceKey: string, animeId: string): Promise<void> {
  await db.animeHistory.delete(`${sourceKey}_${animeId}`);
}

export async function clearAnimeHistory(): Promise<void> {
  await db.animeHistory.clear();
}

// —— 配置导入导出（兼容旧版 PCR-Settings JSON 结构的导出格式） ——

export async function exportConfig(): Promise<string> {
  // 导出前 flush：把节流缓冲中的最新设置落盘，避免导出的是 800ms 前的旧快照
  flushPendingPersist();
  const history = await db.history.toArray();
  const settings = localStorage.getItem(PERSIST_KEY);

  const data: Record<string, unknown> = {
    viewingHistory: JSON.stringify(history),
  };
  if (settings) data[PERSIST_KEY] = settings;

  return JSON.stringify({
    name: 'PCR-Settings',
    time: Date.now().toString(),
    cfgVer: '2.0.0',
    data,
  });
}

export async function importConfig(content: string): Promise<void> {
  const config = JSON.parse(content) as {
    name?: string;
    data?: Record<string, string>;
  };
  if (config.name !== 'PCR-Settings') throw new Error('配置文件格式不正确');
  const data = config.data || {};

  if (typeof data[PERSIST_KEY] === 'string') {
    // 关键：先 flush 节流缓冲中的旧状态再写导入配置，否则缓冲会在
    // 之后 flush 时用导入前的旧状态覆盖刚写入的配置（导入静默丢失）
    flushPendingPersist();
    localStorage.setItem(PERSIST_KEY, data[PERSIST_KEY]);
  }

  if (typeof data['viewingHistory'] === 'string') {
    // 兼容旧版历史结构（含全集 URL 列表），只迁移定位信息
    const legacy = JSON.parse(data['viewingHistory']) as Record<string, unknown>[];
    for (const item of legacy.slice(0, MAX_HISTORY)) {
      const sourceKey = String(item.sourceCode || item.sourceName || '');
      const vodId = String(item.vod_id || '');
      const title = String(item.title || '未知视频');
      if (!sourceKey || !vodId) continue;
      const totalEpisodes = Array.isArray(item.episodes) ? item.episodes.length : 0;
      await upsertHistory({
        sourceKey,
        vodId,
        title,
        episodeIndex: typeof item.episodeIndex === 'number' ? item.episodeIndex : 0,
        totalEpisodes,
        playbackPosition: typeof item.playbackPosition === 'number' ? item.playbackPosition : 0,
        duration: typeof item.duration === 'number' ? item.duration : 0,
        timestamp: typeof item.timestamp === 'number' ? item.timestamp : Date.now(),
      });
    }
  }
}

/** 统一收藏夹主键 */
export function mediaFavoriteKeyOf(kind: MediaFavoriteKind, sourceKey: string, targetId: string): string {
  return `${kind}_${sourceKey}_${targetId}`;
}

/** 收藏（重复收藏只刷新时间，不重复插入；超出上限淘汰最旧） */
export async function addMediaFavorite(
  input: Omit<MediaFavoriteEntry, 'id' | 'timestamp'> & { id?: string }
): Promise<MediaFavoriteEntry> {
  const id = input.id ?? mediaFavoriteKeyOf(input.kind, input.sourceKey, input.targetId);
  const entry: MediaFavoriteEntry = {
    id,
    kind: input.kind,
    sourceKey: input.sourceKey,
    targetId: input.targetId,
    title: input.title,
    cover: input.cover,
    subtitle: input.subtitle,
    url: input.url,
    meta: input.meta,
    timestamp: Date.now(),
  };
  await db.mediaFavorites.put(entry);
  const count = await db.mediaFavorites.count();
  if (count > MAX_MEDIA_FAVORITES) {
    const oldest = await db.mediaFavorites.orderBy('timestamp').limit(count - MAX_MEDIA_FAVORITES).toArray();
    await db.mediaFavorites.bulkDelete(oldest.map((o) => o.id));
  }
  return entry;
}

export async function removeMediaFavorite(kind: MediaFavoriteKind, sourceKey: string, targetId: string): Promise<void> {
  await db.mediaFavorites.delete(mediaFavoriteKeyOf(kind, sourceKey, targetId));
}

/** 切换收藏，返回切换后的状态（true = 已收藏） */
export async function toggleMediaFavorite(input: Omit<MediaFavoriteEntry, 'id' | 'timestamp'>): Promise<boolean> {
  const id = mediaFavoriteKeyOf(input.kind, input.sourceKey, input.targetId);
  const liked = await isMediaFavorite(input.kind, input.sourceKey, input.targetId);
  if (liked) {
    await db.mediaFavorites.delete(id);
    return false;
  }
  await addMediaFavorite({ ...input, id });
  return true;
}

export async function isMediaFavorite(kind: MediaFavoriteKind, sourceKey: string, targetId: string): Promise<boolean> {
  return (await db.mediaFavorites.get(mediaFavoriteKeyOf(kind, sourceKey, targetId))) !== undefined;
}

/** 列出收藏；kind 省略返回全部，按收藏时间倒序 */
export async function listMediaFavorites(kind?: MediaFavoriteKind, limit = MAX_MEDIA_FAVORITES): Promise<MediaFavoriteEntry[]> {
  const table = kind ? db.mediaFavorites.where('kind').equals(kind) : db.mediaFavorites.orderBy('timestamp');
  const rows = await (kind ? table.reverse().limit(limit).toArray() : table.reverse().limit(limit).toArray());
  return rows;
}

export async function clearMediaFavorites(kind?: MediaFavoriteKind): Promise<void> {
  if (!kind) {
    await db.mediaFavorites.clear();
    return;
  }
  const rows = await db.mediaFavorites.where('kind').equals(kind).toArray();
  await db.mediaFavorites.bulkDelete(rows.map((r) => r.id));
}

export type { SourceConfig };
