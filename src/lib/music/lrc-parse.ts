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

/**
 * 行级时间标签。
 *
 * 除了标准 `[mm:ss.xx]`，真实歌词里还有两类必须吃掉，否则标签会原样显示在
 * 沉浸歌词页上（用户实测：某首歌整屏都是「[00:00.00-1] 编曲：Boysick」）：
 *   - `[mm:ss.xx-N]`：末尾带一个时长/序号后缀，来自某些导出工具；
 *   - `[mm:ss:xx]`：最后一段也用冒号分隔（部分 KRC 转 LRC 的工具如此）。
 * 后缀与分隔符都只做「容忍匹配」，不参与时间计算。
 */
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?(?:\s*[-–—]\s*\d+)?\]/g;
const META_TAG = /^\[([a-zA-Z#]+):(.*)\]$/;
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

/**
 * 制作人名单行：网易云/QQ 音乐常把「作词 : 江辰」这类署名当成带时间标签的歌词行
 * 塞进 LRC 开头（[00:00.00]作词 : 江辰）。它们不是歌词，混进歌词流会让
 * 沉浸模式第一屏显示一串署名。只认「署名关键词 + 冒号」这一种明确形态，
 * 避免误杀真正的歌词（「作曲」出现在句子里但没有冒号分隔时不命中）。
 */
/**
 * 判断一行歌词文本是不是「作词 : xxx」这类制作署名。
 * 解析器本身保持忠实（不丢数据，避免破坏时间轴与既有解析约定），
 * 由展示层决定要不要渲染——沉浸模式里署名会占掉第一屏，应当隐藏。
 */
export function isCreditLine(text: string): boolean {
  return CREDIT_LINE.test(text);
}

const CREDIT_LINE = new RegExp(
  '^(作词|作曲|编曲|制作人|监制|出品|发行人|发行|混音|母带|录音|配唱|和声|吉他|贝斯|鼓|键盘|弦乐|词|曲|OP|SP|文案|统筹|企划|策划)\\s*[:：]',
  'i'
);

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

/* ------------------------------------------------------------------
 * 逐字（Enhanced LRC）扩展层
 *
 * 与上面的基础解析严格分层：基础解析只负责「按行拆出时间 + 文本」，
 * 这一层负责「判断这份歌词到底具备哪种同步能力」，并给出字级时间轴。
 * UI 只能按 mode 描述自己，绝不允许把逐行歌词说成逐字。
 * ------------------------------------------------------------------ */

/** 一个「字」的时间轴单元（可能是汉字、假名或拉丁词，含其尾随空格） */
export interface LrcWord {
  /** 该字开始时间（秒，已应用 offset） */
  time: number;
  text: string;
  /**
   * 该字结束时间（秒，已应用 offset）。**仅在有真实字级终点时存在**：
   * - YRC 的 word.t（毫秒持续）→ time + t/1000；
   * - Enhanced LRC → 同一行内下一个真实字时间戳；
   * - 尾块没有下一个真实时间戳时不设，UI 必须按瞬时高亮处理，不得伪造到行尾。
   */
  endTime?: number;
}

/** 歌词实际具备的同步能力 */
export type LyricSyncMode =
  /** 逐字：Enhanced LRC，带 <mm:ss.xx> 字级时间戳 */
  | 'word'
  /** 逐行：标准 LRC，只有 [mm:ss.xx] 行级时间戳 */
  | 'line'
  /** 纯文本：没有任何时间轴，按行静态展示 */
  | 'plain';

/** 段落类型：供沉浸模式做「主歌克制 / 副歌加大 / 间奏退场」的构图微调 */
export type LyricSegment = 'verse' | 'chorus' | 'interlude';

export interface SyncedLine extends LrcLine {
  /** 逐字数组；仅当 length > 1 时该行可做字级高亮 */
  words: LrcWord[];
  /** 本行结束时间（下一行起始，缺失时按估算值） */
  endTime: number;
  segment: LyricSegment;
}

export interface SyncedLyric {
  lines: SyncedLine[];
  meta: LrcMeta;
  /** 同步能力（决定 UI 能否声称逐字） */
  mode: LyricSyncMode;
  /** 逐字覆盖率 0~1：带字级时间戳的唱词行 / 全部唱词行 */
  wordCoverage: number;
  hasTranslation: boolean;
}

const WORD_SPLIT_TAG = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

/** 行最小持续时长（秒）：时间戳缺失时用于估算 endTime */
const MIN_LINE_DURATION = 2.4;
/** 单行最长持续（秒）：避免长间奏让整行进度长期停滞 */
const MAX_LINE_DURATION = 12;
/** 判定为「逐字」所需的最低覆盖率 */
const WORD_MODE_THRESHOLD = 0.6;

/**
 * 解析单行的逐字时间戳，返回 null 表示该行没有可用的字级信息（降级整行高亮）。
 *
 * 兼容两种真实写法：
 * 1. 字在时间戳之后：[00:12.34]<00:12.34>我<00:12.60>爱<00:13.00>你
 * 2. 字在时间戳之前（部分音源无行首标签）：我<00:12.34>爱<00:12.60>你<00:13.00>
 */
function parseWordTimings(textPart: string): { words: LrcWord[]; plainText: string } | null {
  WORD_SPLIT_TAG.lastIndex = 0;
  const stamps: { time: number; index: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = WORD_SPLIT_TAG.exec(textPart)) !== null) {
    stamps.push({ time: toSeconds(m[1], m[2], m[3]), index: m.index, end: m.index + m[0].length });
  }
  if (stamps.length < 2) return null;

  // 切成「时间戳 + 其后直到下一个时间戳之间的文本」块
  const chunks: { text: string; time: number }[] = [];
  let cursor = 0;
  for (let i = 0; i < stamps.length; i += 1) {
    const st = stamps[i];
    if (st.index > cursor) chunks.push({ text: textPart.slice(cursor, st.index), time: -1 });
    const stop = i + 1 < stamps.length ? stamps[i + 1].index : textPart.length;
    chunks.push({ text: textPart.slice(st.end, stop), time: st.time });
    cursor = stop;
  }

  // 形式 2：把无时间戳的前缀块并入紧随其后的块
  const normalized: { text: string; time: number }[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const c = chunks[i];
    if (c.time >= 0) {
      normalized.push(c);
      continue;
    }
    const prev = normalized[normalized.length - 1];
    const following = chunks[i + 1];
    if (prev) normalized[normalized.length - 1] = { text: prev.text + c.text, time: prev.time };
    else if (following && following.time >= 0) normalized.push({ text: c.text, time: following.time });
    else normalized.push({ text: c.text, time: -1 });
  }

  const words: LrcWord[] = [];
  let plainText = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized[i];
    if (!c.text) continue;
    plainText += c.text;
    if (c.time < 0) continue;
    // 严格保留原始 timed chunk：一个时间戳块就是一个 word，绝不按字数均分伪造字级时间。
    // 尾块的 endTime 用同一行内下一个真实字时间戳；没有下一戳时留 undefined（瞬时高亮）。
    const next = normalized.slice(i + 1).find((n) => n.time >= 0);
    const word: LrcWord = { time: c.time, text: c.text };
    if (next && next.time > c.time) word.endTime = next.time;
    words.push(word);
  }
  plainText = plainText.trim();
  if (!plainText || words.length < 2) return null;
  // 时间戳必须单调不减，否则判为脏数据，整行降级
  for (let i = 1; i < words.length; i += 1) {
    if (words[i].time < words[i - 1].time) return null;
  }
  return { words, plainText };
}

/**
 * 解析网易云 YRC（逐字）文本。
 *
 * **格式依据（公开规范，非实测上游样本）**：
 * - Lyricify 歌词格式指南 https://docs.lyricify.app/lyrics/guide/ ：
 *   YRC 标准格式 `[start,duration](start,duration,0)Word (start,duration,0)word`，
 *   start / duration 单位均为毫秒。
 * - home-lb 歌词系统文档 https://github.com/sxlb/home-lb/blob/master/docs/09-lyrics.md ：
 *   示例 `[1234,5678]这是(100,200,0)一(300,400,0)行...`，
 *   行标签 `[start,duration]` + 字标签 `(start,duration[,volume])`，文字与标签可交替出现。
 * 本轮没有拿到任何真实 YRC 上游样本；以下实现严格按上述公开格式，不臆造字段。
 *
 * 容错：跳过元信息行（[ti:]/[ar:]/[offset:]/JSON 元数据等）、格式异常行、时间非有限值。
 * 无有效逐字行返回 null，调用方回退到 LRC 行级。
 */
export function parseYrc(raw: string | undefined | null): SyncedLyric | null {
  if (!raw || typeof raw !== 'string') return null;

  // 行标签：[startMs,durationMs]，后跟本行逐字内容（可能只有标签、无字 → 间奏）
  const LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
  // 字标签：(startMs,durationMs[,volume])，start 是本行内的相对毫秒
  const WORD_RE = /\((\d+),(\d+)(?:,\d+)?\)/g;
  let offsetMs = 0;
  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const off = /^\[offset:([+-]?\d+)\]$/i.exec(line);
    if (off) { offsetMs = parseInt(off[1], 10) || 0; break; }
  }

  const lines: SyncedLine[] = [];
  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.replace(/\u00a0/g, ' ').trim();
    if (!line) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue; // 元信息 / JSON 行 / 脏数据一律跳过
    const lineStartMs = parseInt(m[1], 10);
    const lineDurationMs = parseInt(m[2], 10);
    if (!Number.isFinite(lineStartMs) || !Number.isFinite(lineDurationMs)) continue;
    const content = m[3] || '';
    WORD_RE.lastIndex = 0;
    const stamps: { time: number; duration: number; index: number; end: number }[] = [];
    let wm: RegExpExecArray | null;
    while ((wm = WORD_RE.exec(content)) !== null) {
      const start = parseInt(wm[1], 10);
      const duration = parseInt(wm[2], 10);
      if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
      stamps.push({ time: start, duration, index: wm.index, end: wm.index + wm[0].length });
    }
    if (!stamps.length) continue; // 无字级时间戳的行不当成逐字（不伪造）

    // 标准 YRC：字标签 (绝对startMs,durationMs,volume) 在前，文字紧随其后。
    // 注意：与 KRC 不同，YRC 的字 start 是绝对毫秒，不能再加行 start。
    const words: LrcWord[] = [];
    let text = '';
    for (let i = 0; i < stamps.length; i += 1) {
      const st = stamps[i];
      // 只取标签「之后、下一标签之前」的文字，严格按公开格式。不兼容无依据的文字在前写法。
      const rawChunk = content.slice(st.end, i + 1 < stamps.length ? stamps[i + 1].index : content.length);
      if (!rawChunk.trim()) continue; // 纯空白块跳过，但有效块保留原始空格（helloworld 会变 helloworld → 错）
      const chunk = rawChunk;
      const absStartSec = st.time / 1000;
      const word: LrcWord = { time: Math.max(0, absStartSec - offsetMs / 1000), text: chunk };
      // 真实 duration：字标签自带的 duration，不按字数均分、不猜尾块
      word.endTime = Math.max(0, (st.time + st.duration) / 1000 - offsetMs / 1000);
      words.push(word);
      text += chunk;
    }
    if (!words.length) continue;
    const last = words[words.length - 1];
    // 行 endTime 取最后一个字的真实终点；YRC 每字都带 duration，故必然存在。
    // 不拿 lineStart+duration 猜（那是 KRC 的相对语义，别混用）。
    const lineEndSec = last.endTime ?? Math.max(0, lineStartMs / 1000 - offsetMs / 1000);
    lines.push({
      time: Math.max(0, lineStartMs / 1000 - offsetMs / 1000),
      text: text.trim(),
      words,
      endTime: lineEndSec,
      segment: 'verse',
    });
  }
  if (!lines.length) return null;
  lines.sort((a, b) => a.time - b.time);
  const sung = lines.filter((l) => l.text.trim());
  const withWords = sung.filter((l) => l.words.length > 1);
  const coverage = sung.length > 0 ? withWords.length / sung.length : 0;
  return {
    lines,
    meta: { offset: offsetMs },
    mode: coverage >= WORD_MODE_THRESHOLD ? 'word' : 'line',
    wordCoverage: coverage,
    hasTranslation: false,
  };
}

/**
 * 解析已解码的酷狗 KRC 逐字文本。
 *
 * 真实上游样本（decodeContent，非推测）形如：
 *   [49874,3332]<0,383,0>吹<383,441,0>着
 * 行标签 [lineStartMs,lineDurationMs]：lineStartMs 是本行**绝对**起始毫秒。
 * 字标签 <relMs,durationMs,volume>：relMs 是本行内**相对**毫秒，durationMs 是该字真实持续。
 * 行 start + rel = 字的绝对起始时间；duration 直接作为该字 endTime 的来源。
 * 文本紧跟字标签，可含真实空格（如 <0,400,0>hello <400,300,0>world），
 * 一个标签一个块，块内文字原样保留、绝不按字数均分、不拆分多字块。
 *
 * 容错：跳过元信息 / 格式异常行 / 非有限时间；无有效逐字行返回 null（调用方降级）。
 */
export function parseKrc(raw: string | undefined | null): SyncedLyric | null {
  if (!raw || typeof raw !== 'string') return null;

  // 行标签：[绝对startMs,行durationMs]，后跟本行逐字内容（可能只有标签、无字 → 间奏）
  const LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
  // 字标签：<行内相对startMs,durationMs[,volume]>；第四参数 volume 可能是 0/空
  const WORD_RE = /<(\d+),(\d+)(?:,([^<>]*))?>/g;
  const lines: SyncedLine[] = [];
  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    // 不在行级 trim 掉尾部空格：若最后一块本身是尾随空格，需要保留。
    const line = rawLine.replace(/\u00a0/g, ' ').replace(/^[\t ]+/, '');
    if (!line || !/^\[/.test(line)) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue; // 元信息 / JSON / 脏数据跳过
    const lineStartMs = parseInt(m[1], 10);
    const lineDurationMs = parseInt(m[2], 10);
    if (!Number.isFinite(lineStartMs) || !Number.isFinite(lineDurationMs)) continue;
    const content = m[3] || '';
    WORD_RE.lastIndex = 0;
    const stamps: { rel: number; duration: number; index: number; end: number }[] = [];
    let wm: RegExpExecArray | null;
    while ((wm = WORD_RE.exec(content)) !== null) {
      const rel = parseInt(wm[1], 10);
      const duration = parseInt(wm[2], 10);
      if (!Number.isFinite(rel) || !Number.isFinite(duration)) continue;
      stamps.push({ rel, duration, index: wm.index, end: wm.index + wm[0].length });
    }
    if (!stamps.length) continue; // 无字级时间戳的行不伪造逐字

    const words: LrcWord[] = [];
    let text = '';
    let monotonic = true;
    for (let i = 0; i < stamps.length; i += 1) {
      const st = stamps[i];
      // 标签之后、下一标签之前的原始文本块，整体作为一个 word，不拆、不改空格。
      const rawChunk = content.slice(st.end, i + 1 < stamps.length ? stamps[i + 1].index : content.length);
      if (!rawChunk.trim()) continue; // 纯空白块跳过（无唱词）
      const absStartSec = (lineStartMs + st.rel) / 1000;
      const endSec = (lineStartMs + st.rel + st.duration) / 1000;
      if (i > 0 && st.rel < stamps[i - 1].rel) monotonic = false;
      words.push({ time: absStartSec, endTime: endSec, text: rawChunk });
      text += rawChunk;
    }
    if (!words.length || !monotonic) continue;
    const last = words[words.length - 1];
    // 行 endTime 用最后一个字的真实终点；KRC 每字都带 duration，必然存在。
    const lineEndSec = last.endTime ?? lineStartMs / 1000;
    lines.push({
      time: lineStartMs / 1000,
      text: text.trim(),
      words,
      endTime: lineEndSec,
      segment: 'verse',
    });
  }
  if (!lines.length) return null;
  lines.sort((a, b) => a.time - b.time);
  const sung = lines.filter((l) => l.text.trim());
  const withWords = sung.filter((l) => l.words.length > 1);
  const coverage = sung.length > 0 ? withWords.length / sung.length : 0;
  return {
    lines,
    meta: { offset: 0 },
    mode: coverage >= WORD_MODE_THRESHOLD ? 'word' : 'line',
    wordCoverage: coverage,
    hasTranslation: false,
  };
}
/**
 * 把 LRC 原文解析成带逐字能力的时间轴。
 *
 * 三种同步能力由返回值 mode 明确区分，UI 必须据此描述自己：
 * - 'word'  逐字：真实字级时间戳覆盖率 >= 60%，可字级高亮
 * - 'line'  逐行：只有行级时间戳，UI 不得声称逐字
 * - 'plain' 纯文本：无时间轴，按行静态展示，绝不伪造成同步歌词
 *
 * krc（可选）：已解码酷狗 KRC 原始文本（行绝对时间 + 字标签相对时间/真实 duration），
 * 优先级高于 yrc / lrc：真实 KRC 有逐字能力时必须用它；坏 KRC 或空才降级到 YRC / LRC。
 * yrc（可选）：网易云 YRC 原始文本（见 parseYrc 注释中的公开格式依据）。
 * 即使字级覆盖率不足（mode='line'），有效行也会保留；YRC 解析失败（坏数据 / 字段缺失）才回退到 LRC 行级。
 */
export function parseSyncedLyric(lrc?: string | null, tlyric?: string | null, yrc?: string | null, krc?: string | null): SyncedLyric {
  // 真实 KRC 优先：有效逐行结果（含 mode='line' 的单块歌词）也保留，不因未达阈值丢空；
  // 坏 KRC / 空才降到 YRC，YRC 也坏才降到 LRC。
  if (krc) {
    const fromKrc = parseKrc(krc);
    if (fromKrc) {
      if (tlyric) {
        const trans = parseLrc(tlyric).lines;
        if (trans.length) {
          const merged = mergeTranslation(fromKrc.lines as LrcLine[], trans);
          return {
            ...fromKrc,
            lines: fromKrc.lines.map((line, i) => ({ ...line, translation: merged[i]?.translation })),
            hasTranslation: true,
          };
        }
      }
      return fromKrc;
    }
  }
  // 真实 YRC 优先：有效逐行结果（含 mode='line' 的单块 / 低覆盖率歌词）也保留，
  // 不因未达到字级阈值而丢空；只有坏数据才回退到 LRC。
  if (yrc) {
    const fromYrc = parseYrc(yrc);
    if (fromYrc) {
      // 若同时给了 LRC 翻译，按时间合并进 YRC 行，保留译文语义（不丢 SyncedLine 字段）
      if (tlyric) {
        const trans = parseLrc(tlyric).lines;
        if (trans.length) {
          const merged = mergeTranslation(fromYrc.lines as LrcLine[], trans);
          return {
            ...fromYrc,
            lines: fromYrc.lines.map((line, i) => ({ ...line, translation: merged[i]?.translation })),
            hasTranslation: true,
          };
        }
      }
      return fromYrc;
    }
  }

  const parsed = parseLyricPair(lrc, tlyric);
  const meta = parsed.meta;
  const raw = lrc ?? '';

  TIME_TAG.lastIndex = 0;
  const hasTimeTag = TIME_TAG.test(raw);
  TIME_TAG.lastIndex = 0;

  if (!hasTimeTag || parsed.lines.length === 0) {
    const plain = parsed.lines.length > 0 ? parsed.lines : plainLyricLines(raw);
    return {
      lines: plain.map((l) => ({ ...l, words: [], endTime: 0, segment: 'verse' as LyricSegment })),
      meta,
      mode: 'plain',
      wordCoverage: 0,
      hasTranslation: plain.some((l) => Boolean(l.translation)),
    };
  }

  // 逐字：parseLrc 已剥离 <...>，这里按原文再扫一次拿字级时间戳
  const wordByTime = new Map<string, LrcWord[]>();
  const offsetSec = meta.offset / 1000;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || META_TAG.test(line)) continue;
    TIME_TAG.lastIndex = 0;
    const times: number[] = [];
    let m: RegExpExecArray | null;
    let lastTagEnd = -1;
    while ((m = TIME_TAG.exec(line)) !== null) {
      times.push(toSeconds(m[1], m[2], m[3]));
      lastTagEnd = m.index + m[0].length;
    }
    if (times.length === 0 || lastTagEnd < 0) continue;
    const textPart = line.slice(lastTagEnd);
    WORD_SPLIT_TAG.lastIndex = 0;
    if (!WORD_SPLIT_TAG.test(textPart)) continue;
    WORD_SPLIT_TAG.lastIndex = 0;
    const res = parseWordTimings(textPart);
    if (!res) continue;
    const words = res.words.map((w) => ({
      time: Math.max(0, w.time - offsetSec),
      text: w.text,
      ...(w.endTime !== undefined ? { endTime: Math.max(0, w.endTime - offsetSec) } : {}),
    }));
    for (const t of times) {
      const key = String(Math.round(Math.max(0, t - offsetSec) * 1000));
      if (!wordByTime.has(key)) wordByTime.set(key, words);
    }
  }

  // 重复出现的唱词判为副歌（供沉浸模式做构图微调）
  const repeat = new Map<string, number>();
  for (const l of parsed.lines) {
    const key = l.text.trim();
    if (!key) continue;
    repeat.set(key, (repeat.get(key) ?? 0) + 1);
  }

  const lines: SyncedLine[] = parsed.lines.map((line, i) => {
    const key = String(Math.round(line.time * 1000));
    let words = wordByTime.get(key);
    if (!words) {
      // 行标签与逐字首字可能有毫秒级差：120ms 容差内匹配
      for (const [k, v] of wordByTime) {
        if (Math.abs(Number(k) - Number(key)) <= 120) {
          words = v;
          break;
        }
      }
    }
    const next = parsed.lines[i + 1];
    const rawDuration = next ? next.time - line.time : MIN_LINE_DURATION;
    const duration = Math.min(MAX_LINE_DURATION, Math.max(MIN_LINE_DURATION, rawDuration));
    let segment: LyricSegment = 'verse';
    if (!line.text.trim()) segment = 'interlude';
    else if ((repeat.get(line.text.trim()) ?? 0) >= 2 && duration <= 5) segment = 'chorus';
    return {
      ...line,
      words: words ?? [],
      endTime: line.time + duration,
      segment,
    };
  });

  const sung = lines.filter((l) => l.text.trim());
  const withWords = sung.filter((l) => l.words.length > 1);
  const coverage = sung.length > 0 ? withWords.length / sung.length : 0;

  return {
    lines,
    meta,
    mode: coverage >= WORD_MODE_THRESHOLD ? 'word' : 'line',
    wordCoverage: coverage,
    hasTranslation: lines.some((l) => Boolean(l.translation)),
  };
}

/**
 * 定位某行内已唱到的字下标（严格按时间戳推进，不是随机闪烁）。
 * -1 = 该行尚未开始；-2 = 整行已唱完。
 */
export function findActiveWord(line: SyncedLine | undefined, position: number): number {
  if (!line || line.words.length === 0 || !Number.isFinite(position)) return -1;
  const words = line.words;
  let lo = 0;
  let hi = words.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].time <= position) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (ans === words.length - 1 && position >= line.endTime) return -2;
  return ans;
}

/** 当前行内的推进比例 0~1（逐行模式用于整行渐变，逐字模式由 findActiveWord 主导） */
export function lineProgress(line: SyncedLine | undefined, position: number): number {
  if (!line) return 0;
  const start = line.time;
  const end = line.endTime > start ? line.endTime : start + MIN_LINE_DURATION;
  if (position <= start) return 0;
  if (position >= end) return 1;
  return (position - start) / (end - start);
}

/** 校准偏移后的有效播放位置（offsetMs 为正表示歌词整体提前） */
export function effectivePosition(position: number, offsetMs: number): number {
  if (!Number.isFinite(position)) return 0;
  return position + (Number.isFinite(offsetMs) ? offsetMs : 0) / 1000;
}
