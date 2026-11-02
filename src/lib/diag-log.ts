/**
 * 运行时诊断日志（用于用户反馈「某个源打不开」这类无法远程复现的问题）。
 *
 * 设计取舍：
 *   - 只在「关键决策点」写一行（源过滤结果、上游状态码、解析出多少集），
 *     不记录片名全文/账号/直链，避免泄漏也避免日志爆炸；
 *   - 默认开启，环形缓冲最多 300 条（内存 + sessionStorage），刷新不丢；
 *   - 用户可在「设置 → 数据 → 诊断日志」一键复制发回，无需开发者工具。
 *
 * 为什么需要：小北源的可用性依赖中国大陆出口 + 上游限流，远程无法复现；
 * 有了这份日志就能判断到底是「搜索没回来」「平台没资源」还是「解析失败」。
 */

export type DiagLevel = 'info' | 'warn' | 'error';

export interface DiagEntry {
  t: number;
  level: DiagLevel;
  /** 归类：search / detail / live / music / shell */
  scope: string;
  msg: string;
  /** 附加键值（已截断，避免长文本） */
  data?: Record<string, string | number | boolean | null>;
}

const MAX_ENTRIES = 300;
const STORAGE_KEY = 'pcr:diag-log:v1';

let buffer: DiagEntry[] = [];
let loaded = false;
const listeners = new Set<(entries: DiagEntry[]) => void>();

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DiagEntry[];
      if (Array.isArray(parsed)) buffer = parsed.slice(-MAX_ENTRIES);
    }
  } catch {
    /* 隐私模式/配额满：只保留内存日志 */
  }
}

function persist(): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(buffer.slice(-MAX_ENTRIES)));
  } catch {
    /* 忽略：日志持久化失败不影响功能 */
  }
}

function trimValue(v: unknown): string | number | boolean | null {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = String(v);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

/** 写一条日志。data 里的值会被截断，避免把整段 JSON 塞进日志。 */
export function diag(level: DiagLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
  load();
  const entry: DiagEntry = {
    t: Date.now(),
    level,
    scope,
    msg,
    data: data
      ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, trimValue(v)]))
      : undefined,
  };
  buffer.push(entry);
  if (buffer.length > MAX_ENTRIES) buffer = buffer.slice(-MAX_ENTRIES);
  persist();
  for (const fn of listeners) {
    try {
      fn(buffer);
    } catch {
      /* 订阅者异常不影响写日志 */
    }
  }
}

export const diagInfo = (scope: string, msg: string, data?: Record<string, unknown>) => diag('info', scope, msg, data);
export const diagWarn = (scope: string, msg: string, data?: Record<string, unknown>) => diag('warn', scope, msg, data);
export const diagError = (scope: string, msg: string, data?: Record<string, unknown>) => diag('error', scope, msg, data);

export function getDiagEntries(): DiagEntry[] {
  load();
  return [...buffer];
}

export function clearDiagEntries(): void {
  buffer = [];
  persist();
  for (const fn of listeners) {
    try { fn(buffer); } catch { /* 忽略 */ }
  }
}

export function subscribeDiag(fn: (entries: DiagEntry[]) => void): () => void {
  load();
  listeners.add(fn);
  fn(buffer);
  return () => { listeners.delete(fn); };
}

/** 导出为可直接粘贴的纯文本（用户反馈时用） */
export function formatDiagReport(): string {
  const entries = getDiagEntries();
  if (entries.length === 0) return '（暂无诊断日志）';
  const head = [
    'PCR 诊断日志',
    '导出时间: ' + new Date().toISOString(),
    '条目数: ' + entries.length,
    'UA: ' + (typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'),
    '---',
  ].join('\n');
  const body = entries
    .map((e) => {
      const ts = new Date(e.t).toISOString().slice(11, 23);
      const kv = e.data
        ? ' ' + Object.entries(e.data).map(([k, v]) => k + '=' + String(v)).join(' ')
        : '';
      return `[${ts}] ${e.level.toUpperCase()} ${e.scope}: ${e.msg}${kv}`;
    })
    .join('\n');
  return head + '\n' + body;
}
