/**
 * JSONPath 子集（与 Kazumi 的受限实现对齐）。
 *
 * 支持：$.a.b、$.a[*]、$.a[0]、$['a-b']、$[*]
 * 不支持：过滤表达式（?(@.x)）、递归下降（..）、脚本表达式 —— 规则来自网络，
 * 限定语法可以避免「规则即代码」带来的注入面。
 */
export class JsonPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonPathError';
  }
}

type Segment = { kind: 'key'; name: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

function parseJsonPath(expression: string): Segment[] {
  const text = (expression ?? '').trim();
  if (!text) throw new JsonPathError('JSONPath 为空');
  if (!text.startsWith('$')) throw new JsonPathError('JSONPath 必须以 $ 开头：' + text);
  const segments: Segment[] = [];
  let i = 1;
  while (i < text.length) {
    const char = text[i];
    if (char === '.') {
      i += 1;
      const start = i;
      while (i < text.length && /[A-Za-z0-9_$-]/.test(text[i])) i += 1;
      if (i === start) throw new JsonPathError('JSONPath 片段无效：' + text);
      segments.push({ kind: 'key', name: text.slice(start, i) });
      continue;
    }
    if (char === '[') {
      const end = text.indexOf(']', i);
      if (end < 0) throw new JsonPathError('JSONPath 缺少 ]：' + text);
      const inner = text.slice(i + 1, end).trim();
      if (inner === '*') {
        segments.push({ kind: 'wildcard' });
      } else if (/^\d+$/.test(inner)) {
        segments.push({ kind: 'index', index: Number(inner) });
      } else if (
        (inner.startsWith("'") && inner.endsWith("'")) ||
        (inner.startsWith('"') && inner.endsWith('"'))
      ) {
        segments.push({ kind: 'key', name: inner.slice(1, -1) });
      } else {
        throw new JsonPathError('不支持的 JSONPath 片段：[' + inner + ']');
      }
      i = end + 1;
      continue;
    }
    throw new JsonPathError('不支持的 JSONPath 写法：' + text);
  }
  return segments;
}

/** 求值 JSONPath，返回全部命中值 */
export function readJsonPath(document: unknown, expression: string): unknown[] {
  const segments = parseJsonPath(expression);
  let current: unknown[] = [document];
  for (const segment of segments) {
    const next: unknown[] = [];
    for (const value of current) {
      if (segment.kind === 'key') {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const record = value as Record<string, unknown>;
          if (segment.name in record) next.push(record[segment.name]);
        }
      } else if (segment.kind === 'index') {
        if (Array.isArray(value) && segment.index < value.length) next.push(value[segment.index]);
      } else if (Array.isArray(value)) {
        next.push(...value);
      } else if (value && typeof value === 'object') {
        next.push(...Object.values(value as Record<string, unknown>));
      }
    }
    current = next;
    if (!current.length) break;
  }
  return current;
}

/** 求值 JSONPath，返回首个命中值 */
export function readJsonPathFirst(document: unknown, expression: string): unknown {
  return readJsonPath(document, expression)[0];
}

/** 选择器是否是 JSONPath（以 $ 开头）——章节规则里 $ 与 XPath 混用，靠这个区分 */
export function isJsonPathSelector(selector: string | undefined | null): boolean {
  return Boolean(selector && selector.trim().startsWith('$'));
}

/** 把任意 JSON 值转成展示用文本（数字/布尔转字符串，对象返回空） */
export function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}
