import { pinyin } from 'pinyin';

/**
 * 汉字 → 无声调拼音（全拼 + 首字母），用于「首字母搜索」。
 *
 * 为什么不用库自带的无调样式：pinyin@4 的 style 选项对 array 输出不生效，
 * 取到的仍是带声调的 luó / xiǎo / hēi。这里统一走 NFD 去掉组合声调符，
 * 结果与有没有 ICU 无关——内嵌 libnode 跑的是无 ICU 构建。
 */

const CACHE_LIMIT = 4000;
const cache = new Map<string, { full: string; abbr: string }>();

const TONE_MARKS = /[\u0300-\u036f]/g;

function stripTones(word: string): string {
  return word.normalize('NFD').replace(TONE_MARKS, '').toLowerCase();
}

/** 取单个词的拼音形态；非汉字（数字、英文）原样保留 */
export function pinyinOf(text: string): { full: string; abbr: string } {
  const key = text;
  const hit = cache.get(key);
  if (hit) return hit;

  let full = '';
  let abbr = '';
  try {
    // 不用 compact:true：它会把每个词收成单元素数组，多音词（西安 → xian）反而丢掉
    // 音节边界，首字母就错了。逐音节输出才能给「lxhzj」这种任意长度缩写。
    const syllables = pinyin(text) as string[][];
    for (const group of syllables) {
      const whole = stripTones((group[0] ?? '').trim());
      if (!whole) continue;
      full += whole;
      abbr += whole[0];
    }
  } catch {
    // 字典缺失等异常：退回原文，保证搜索不至于因此不可用
    full = stripTones(text);
    abbr = full;
  }

  const value = { full, abbr };
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}

/**
 * 把标题拆成「全拼串 + 首字母串」，两串都不含分隔符，
 * 这样用户输入 lxh / luoxiaohei / 罗小黑 都能命中。
 */
export function titlePinyin(title: string): { full: string; abbr: string } {
  return pinyinOf(title);
}

/** 昵称/歌手名等短文本的拼音，语义同 pinyinOf，单独导出便于调用方区分用途 */
export function shortPinyin(text: string): { full: string; abbr: string } {
  return pinyinOf(text);
}
