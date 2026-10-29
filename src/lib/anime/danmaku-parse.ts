/**
 * 弹幕解析与合并（纯函数，客户端/服务端/单测共用）。
 *
 * 对齐 Kazumi 的 lib/utils/danmaku.dart：
 *  - 去空白与标点、全角转半角后再比对；
 *  - 连续 3 个以上相同字符折叠成一个，减少「哈哈哈哈」「!!!!!!!!」刷屏；
 *  - 同一时间窗内文本相同的弹幕合并为「文本 xN」；
 *  - 空串、超长文本（> 120 字）直接丢弃。
 *
 * dandanplay 的 p 字段格式："时间,模式,颜色,用户ID,…"
 *   模式 1=滚动 4=底部 5=顶部；颜色是十进制 RGB。
 */

import type { DanmakuItem } from '../types';
import { stripPunctSymbolsOne } from '../punct-regex';

export type DanmakuMode = 'scroll' | 'top' | 'bottom';

/** 单条弹幕最长保留字符数 */
export const DANMAKU_MAX_LENGTH = 120;

const MODE_BY_CODE: Record<string, DanmakuMode> = {
  '1': 'scroll',
  '2': 'scroll',
  '3': 'scroll',
  '4': 'bottom',
  '5': 'top',
};

/** 全角转半角（ASCII 区） */
export function toHalfWidth(text: string): string {
  return text.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
}

/**
 * 合并用的归一化文本：全角转半角 + 去空白标点 + 大小写统一。
 * 同样避开 \p{P}\p{S}：无 ICU 的 libnode 会在解析期抛 SyntaxError。
 */
export function normalizeDanmakuText(text: string): string {
  return stripPunctSymbolsOne(toHalfWidth(text).toLowerCase());
}

/** 连续 3 个以上相同字符折叠（「哈哈哈哈哈哈」→「哈哈哈」） */
export function collapseRepeats(text: string): string {
  return text.replace(/(.)\1{2,}/gu, (match) => match[0] + match[0] + match[0]);
}

/** 十进制 / #rrggbb / #rgb 统一转 #rrggbb，非法值返回 undefined（交给主题默认色） */
export function toHexColor(input: string | number | undefined | null): string | undefined {
  if (input === undefined || input === null || input === '') return undefined;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return undefined;
    return '#' + Math.min(0xffffff, Math.trunc(input)).toString(16).padStart(6, '0');
  }
  const raw = input.trim();
  if (/^#?[0-9a-f]{6}$/i.test(raw)) return '#' + raw.replace('#', '').toLowerCase();
  if (/^#?[0-9a-f]{3}$/i.test(raw)) {
    const hex = raw.replace('#', '').toLowerCase();
    return '#' + hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  if (/^\d+$/.test(raw)) return toHexColor(Number(raw));
  return undefined;
}

export interface DanmakuMergeOptions {
  /** 时间窗（秒）：窗口内相同文本合并成「文本 xN」；<=0 关闭合并 */
  windowSeconds?: number;
}

/**
 * 解析 dandanplay 的 comment 列表（{ m, p } 结构）为统一弹幕条目。
 * 非法条目静默丢弃——弹幕是锦上添花，不能因为一条脏数据让整集没弹幕。
 */
export function parseDandanplayComments(raw: unknown): DanmakuItem[] {
  if (!Array.isArray(raw)) return [];
  const items: DanmakuItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const text = typeof record.m === 'string' ? record.m.trim() : '';
    const p = typeof record.p === 'string' ? record.p : '';
    if (!text) continue;
    const parts = p.split(',');
    const time = Number(parts[0]);
    if (!Number.isFinite(time) || time < 0) continue;
    const mode = MODE_BY_CODE[parts[1]?.trim() ?? ''] ?? 'scroll';
    const color = toHexColor(parts[2]?.trim());
    const userId = parts[3]?.trim();
    const item: DanmakuItem = {
      time: Math.round(time * 100) / 100,
      text: collapseRepeats(text).slice(0, DANMAKU_MAX_LENGTH),
      mode,
    };
    if (color && color !== '#ffffff') item.color = color;
    if (userId) item.userId = userId;
    items.push(item);
  }
  return items.sort((a, b) => a.time - b.time);
}

/**
 * 合并重复弹幕（对齐 Kazumi mergeDuplicateDanmakus）。
 * 不传 windowSeconds 时按「文本完全相同」全局合并。
 */
export function mergeDuplicateDanmakus(items: readonly DanmakuItem[], options: DanmakuMergeOptions = {}): DanmakuItem[] {
  const windowSeconds = options.windowSeconds ?? 10;
  const merged: DanmakuItem[] = [];
  const buckets = new Map<string, { index: number; count: number; time: number }>();

  for (const item of items) {
    const text = collapseRepeats(String(item.text ?? '')).trim().slice(0, DANMAKU_MAX_LENGTH);
    if (!text) continue;
    const key = normalizeDanmakuText(text) + '|' + (item.mode ?? 'scroll');
    const bucket = buckets.get(key);
    if (bucket && (windowSeconds <= 0 || Math.abs(item.time - bucket.time) <= windowSeconds)) {
      bucket.count += 1;
      const target = merged[bucket.index];
      merged[bucket.index] = { ...target, text: text + ' x' + bucket.count };
      continue;
    }
    buckets.set(key, { index: merged.length, count: 1, time: item.time });
    merged.push({ ...item, text });
  }

  return merged.sort((a, b) => a.time - b.time);
}

/** 屏蔽词过滤：命中任意一个（忽略大小写的子串）即丢弃 */
export function filterDanmaku(items: readonly DanmakuItem[], blockedWords: readonly string[]): DanmakuItem[] {
  const words = blockedWords.map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((item) => {
    const text = item.text.toLowerCase();
    return !words.some((word) => text.includes(word));
  });
}

/** 把弹幕按秒分桶，播放时按当前时间取桶，避免每帧全量扫描 */
export function indexDanmakuBySecond(items: readonly DanmakuItem[]): Map<number, DanmakuItem[]> {
  const map = new Map<number, DanmakuItem[]>();
  for (const item of items) {
    const second = Math.floor(item.time);
    const bucket = map.get(second);
    if (bucket) bucket.push(item);
    else map.set(second, [item]);
  }
  return map;
}
