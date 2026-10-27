/**
 * LRC 歌词解析（纯函数，无 DOM 依赖，可在 Node 单测中直接跑）。
 *
 * 支持的真实格式（均来自网易云 / QQ 音乐导出的 .lrc）：
 * - 行首多个时间标签：`[00:12.34][01:20.00]副歌`（同一行重复段落）
 * - 毫秒位 1~3 位：`[00:12.3]` / `[00:12.34]` / `[00:12.345]`
 * - 元信息标签：`[ti:歌名]` `[ar:歌手]` `[al:专辑]` `[by:xxx]` `[offset:+250]`
 * - 增强型 LRC 的行尾 `<00:12.34>` 逐字时间戳：只保留文本，用于卡拉 OK 高亮时再切分
 * - 翻译歌词（tlyric）与主歌词按时间戳对齐合并成 `translation` 字段
 * - 空行（只有时间标签没有文本）：保留为「间奏」占位行，逐行高亮时用来清空当前行
 */

export interface LrcLine {
  /** 该行开始时间（秒，含小数） */
  time: number;
  /** 原文；为空字符串表示间奏占位 */
  text: string;
  /** 翻译文本（无翻译时缺省） */
  translation?: string;
}

export interface LrcMeta {
  title?: string;
  artist?: string;
  album?: string;
  by?: string;
  /** 全局偏移（毫秒，正数表示歌词整体提前） */
  offset: number;
}

export interface ParsedLrc {
  lines: LrcLine[];
  meta: LrcMeta;
  /** 是否含任何带时间戳的歌词行（纯文本歌词返回 false，调用方据此降级为整段展示） */
  timed: boolean;
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_TAG = /^\[([a-zA-Z#]+):(.*)\]$/;
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

/** 把 `mm:ss.xxx` 转成秒；毫秒位按位数补零（`12.3` = 300ms） */
function toSeconds(min: string, sec: string, frac?: string): number {
  const m = parseInt(min, 10);
  const s = parseInt(sec, 10);
  let ms = 0;
  if (frac) ms = parseInt(frac.padEnd(3, '0').slice(0, 3), 10);
  return m * 60 + s + ms / 1000;
}

/**
 * 解析 LRC 文本。非法/无法解析的行被跳过，永不抛错——
 * 歌词只是增强信息，上游给脏数据时不能让整个播放页白屏。
 */
export function parseLrc(raw: string | undefined | null): ParsedLrc {
  const meta: LrcMeta = { offset: 0 };
  const out: LrcLine[] = [];
  if (!raw || typeof raw !== 'string') return { lines: out, meta, timed: false };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 元信息：整行就是一个 [key:value]（如 [ti:晴天]），不能当成时间标签解析
    const metaMatch = META_TAG.exec(line);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const value = metaMatch[2].trim();
      if (key === 'offset') {
        const v = parseInt(value, 10);
        if (Number.isFinite(v)) meta.offset = v;
      } else if (key === 'ti') meta.title = value;
      else if (key === 'ar') meta.artist = value;
      else if (key === 'al') meta.album = value;
      else if (key === 'by') meta.by = value;
      continue;
    }

    // 收集本行所有时间标签
    const times: number[] = [];
    TIME_TAG.lastIndex = 0;
    let m: RegExpExecArray | null;
    let lastTagEnd = -1;
    while ((m = TIME_TAG.exec(line)) !== null) {
      times.push(toSeconds(m[1], m[2], m[3]));
      lastTagEnd = m.index + m[0].length;
    }
    if (times.length === 0) {
      // 没有时间标签的纯文本行（部分音源给的是整段歌词）：保留首段，供调用方降级展示
      out.push({ time: 0, text: line });
      continue;
    }
    // 文本 = 最后一个时间标签之后的内容（去掉增强型逐字时间戳）
    const text = line.slice(lastTagEnd).replace(WORD_TAG, '').trim();
    for (const time of times) out.push({ time, text });
  }

  // offset：正数表示歌词整体提前（约定同主流播放器：显示时间 = 标签时间 - offset/1000）
  const offsetSec = meta.offset / 1000;
  if (offsetSec) {
    for (const line of out) line.time = Math.max(0, line.time - offsetSec);
  }

  // 稳定排序：同一时间戳保持出现顺序（多行同秒的副歌需要原顺序）
  out.sort((a, b) => a.time - b.time);
  const timed = out.some((l) => l.time > 0 || TIME_TAG.test(raw));
  return { lines: out, meta, timed };
}

/**
 * 把翻译歌词按时间戳合并进主歌词。
 * 对齐容差 80ms：网易云主歌词与翻译歌词的时间戳通常逐字一致，但由于不同轨导出
 * 偶尔差 1~2 个毫秒位，用容差合并避免「翻译整段丢失」。
 */
export function mergeTranslation(main: LrcLine[], translation: readonly LrcLine[]): LrcLine[] {
  if (!translation.length) return main;
  const byTime = new Map<number, string>();
  for (const t of translation) {
    if (!t.text) continue;
    const key = Math.round(t.time * 1000);
    if (!byTime.has(key)) byTime.set(key, t.text);
  }
  return main.map((line) => {
    if (line.translation) return line;
    const key = Math.round(line.time * 1000);
    let hit = byTime.get(key);
    if (!hit) {
      for (const [k, v] of byTime) {
        if (Math.abs(k - key) <= 80) {
          hit = v;
          break;
        }
      }
    }
    return hit ? { ...line, translation: hit } : line;
  });
}

/** 便捷入口：主歌词 + 翻译歌词 → 合并结果 */
export function parseLyricPair(lrc?: string | null, tlyric?: string | null): ParsedLrc {
  const main = parseLrc(lrc);
  if (!tlyric) return main;
  const trans = parseLrc(tlyric);
  return { ...main, lines: mergeTranslation(main.lines, trans.lines) };
}

/**
 * 二分查找当前播放位置对应的歌词行下标。
 * 返回 -1 表示「还没到第一句」（前奏），调用方应清空高亮。
 * 纯函数，供播放器每帧调用（O(log n)，不分配数组）。
 */
export function findActiveLine(lines: readonly LrcLine[], position: number): number {
  if (!lines.length || !Number.isFinite(position)) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= position + 0.05) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 纯文本歌词降级：上游没有时间轴时（曲库里不少冷门歌如此），
 * 按行拆分后整段展示，至少让用户能看词。
 */
export function plainLyricLines(raw: string | undefined | null): LrcLine[] {
  if (!raw) return [];
  const { lines, timed } = parseLrc(raw);
  if (timed) return lines;
  return raw
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => ({ time: 0, text }));
}
