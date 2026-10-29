/**
 * ICU-free 标点/符号正则。
 *
 * 背景：Android/TV 内嵌服务端跑在仓库自带的 libnode.so（Node 18，`--with-intl=none`，
 * 无 ICU）。这种构建下正则的 Unicode 属性转义（`\p{P}` / `\p{S}` / `\p{ID_Start}`…）
 * 会在**解析期**直接抛：
 *   SyntaxError: Invalid regular expression: /[\s\p{P}\p{S}]+/: Invalid property name in character class
 * 表现是整个 /api/search、/api/anime/danmaku 路由 500（Next 再叠加 ERR_NO_ICU 二次崩）。
 *
 * 因此凡是「去标点/去符号」的地方统一走本模块的字面量字符类，
 * 语义与 `[\s\p{P}\p{S}]` 在本项目用到的字符范围内等价（ASCII 标点、CJK 标点、
 * 常见符号区 + 常见 emoji 区），且不依赖 ICU。
 *
 * 修改规则时务必跑 punct-regex.test.ts —— 那里逐条锁定 normalizeTitle / 弹幕文本归一化的行为。
 */

/**
 * 单字符类（不含量词）：
 * - \s                      空白
 * - !-/  :-@  [-`  {-~       ASCII 标点（POSIX punct 四段）
 * - \u00A0-\u00BF            Latin-1 补充标点/符号（含 × ÷）
 * - \u037E \u0387           希腊问号/分号
 * - \u2000-\u206F           常用标点（广义）
 * - \u20A0-\u20CF           货币符号
 * - \u2100-\u214F           类字母符号（℃ № 等）
 * - \u2190-\u2BFF           箭头 + 数学符号
 * - \u2E00-\u2E7F           补充标点（CJK 引号等）
 * - \u3000-\u303F           CJK 符号和标点（、。「」『』 etc.）
 * - \uFE10-\uFE1F \uFE30-\uFE6F  竖排/兼容标点
 * - \uFEFF                   零宽不换行空格（BOM）
 * - \uFF01-\uFF65          全角 ASCII 标点
 * - \uFFE0-\uFFEE          全角符号（￥ 等）
 * - \u{1F000}-\u{1FAFF}     emoji / 图形符号主区
 */
const PUNCT_SYMBOL_BODY =
  '\\s!-\\/:-@\\[-\\x60{-~\\u00A0-\\u00BF\\u00D7\\u00F7\\u037E\\u0387' +
  '\\u2000-\\u206F\\u20A0-\\u20CF\\u2100-\\u214F\\u2190-\\u2BFF\\u2E00-\\u2E7F' +
  '\\u3000-\\u303F\\uFE10-\\uFE1F\\uFE30-\\uFE6F\\uFEFF' +
  '\\uFF01-\\uFF0F\\uFF1A-\\uFF20\\uFF3B-\\uFF40\\uFF5B-\\uFF65\\uFFE0-\\uFFEE' +
  '\\u{1F000}-\\u{1FAFF}';

/** 连续标点/符号（等价于 `/[\s\p{P}\p{S}]+/gu`） */
const RE_PUNCT_SYMBOL_RUN = new RegExp('[' + PUNCT_SYMBOL_BODY + ']+', 'gu');

/** 单个标点/符号（等价于 `/[\s\p{P}\p{S}]/gu`） */
const RE_PUNCT_SYMBOL_ONE = new RegExp('[' + PUNCT_SYMBOL_BODY + ']', 'gu');

/** 去掉所有空白、标点与符号（连续的一并去掉） */
export function stripPunctSymbols(text: string): string {
  return text.replace(RE_PUNCT_SYMBOL_RUN, '');
}

/** 去掉所有空白、标点与符号（逐字符，语义与带 `+` 版本等价） */
export function stripPunctSymbolsOne(text: string): string {
  return text.replace(RE_PUNCT_SYMBOL_ONE, '');
}
