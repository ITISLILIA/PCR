import type { AnimeRule } from '../types';

/**
 * 番剧规则的规范化与校验（纯函数，不联网、不碰 DOM）。
 *
 * 兼容 Kazumi（Predidit/Kazumi）的规则格式：一条规则由「搜索 URL 模板 + 若干 XPath 选择器」
 * 组成，选择器最多 8 段，最后一段若不是标签名则视为取属性（href/src/data-original 等）。
 * 同时接受 JSONPath 规则（sourceType: 'jsonpath'，searchList 形如 `$.data[*]`）。
 *
 * 这里只做「能不能安全使用」的判定；真正的解析在 rule-engine.ts（task-4）。
 */

/** 规则里所有可选的 XPath / JSONPath 字段名 */
export const ANIME_RULE_FIELDS = [
  'searchList',
  'searchName',
  'searchResult',
  'searchCover',
  'searchChapter',
  'chapterRoads',
  'chapterResult',
  // 详情地址模板（扩展字段，Kazumi 原生规则里没有）：
  // girigirilove / sorani 这类「搜索给 JSON、详情页却是 SPA」的站必须靠它取 JSON
  'detailUrl',
] as const;

/** 必填字段 */
export const ANIME_RULE_REQUIRED = ['name', 'baseUrl', 'searchUrl'] as const;

/** 选择器里合法的「属性段」（最后一段命中即当属性取，否则当标签名） */
const KNOWN_ATTRS = new Set([
  'href',
  'src',
  'data-src',
  'data-original',
  'data-url',
  'data-href',
  'title',
  'alt',
  'value',
  'content',
]);

/** 取文本 / 取 HTML 的「特殊段」（不是属性，但同样不属于标签名） */
// 注意统一小写：isTextSelector / isAttributeSelector 都会把最后一段转小写后再比对
const KNOWN_TEXT_SEGMENTS = new Set(['text', 'innerhtml', 'html', 'innertext']);

/** JSONPath 规则里表示「集合」的字段：必须从 $ 开始的完整路径 */
const JSONPATH_COLLECTION_FIELDS = new Set(['searchList', 'chapterRoads', 'chapterResult']);

/** 一个选择器段最少/最多长度 */
const MIN_SELECTOR_LEN = 1;
const MAX_SELECTOR_LEN = 300;

export interface AnimeRuleValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

function isValidHttpUrl(url: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 校验单条选择器（以空格/换行分隔的 XPath 链，或 JSONPath）。
 * 返回错误描述数组（空数组 = 合法）。
 */
function checkSelector(field: string, selector: string, isJsonPath: boolean): string[] {
  const errors: string[] = [];
  if (selector.length < MIN_SELECTOR_LEN) {
    errors.push(`${field} 不能为空`);
    return errors;
  }
  if (selector.length > MAX_SELECTOR_LEN) {
    errors.push(`${field} 过长（>${MAX_SELECTOR_LEN} 字符）`);
  }
  if (isJsonPath) {
    // JSONPath 规则中 searchList / chapterRoads / chapterResult 是「集合」路径，必须从 $ 开始；
    // 其余字段是「单个节点内的取值路径」（如 $.title、$.href），允许省略 $，解析时自动补上。
    if (JSONPATH_COLLECTION_FIELDS.has(field) && !selector.startsWith('$')) {
      errors.push(`${field} 作为 JSONPath 集合路径必须以 $ 开头`);
    }
    return errors;
  }
  // XPath 链：按空白切段（Kazumi 用空格分隔多级）
  const parts = selector.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    errors.push(`${field} 不能为空`);
  } else if (parts.length > 8) {
    errors.push(`${field} 层级过深（${parts.length} 段 > 8 段）`);
  }
  // 明显的注入/脚本片段：规则来自网络，禁止把 <script> 之类塞进选择器
  if (/<\s*script|javascript:|onerror\s*=|onload\s*=/i.test(selector)) {
    errors.push(`${field} 含可执行脚本片段，已拒绝`);
  }
  return errors;
}

/** 判断选择器最后一段是否是属性名（用于给出提示，不算错误） */
export function isAttributeSelector(selector: string): boolean {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  const last = parts[parts.length - 1]?.toLowerCase() ?? '';
  return KNOWN_ATTRS.has(last);
}

/** 判断选择器最后一段是否是取文本的语义段（text / innerHTML…） */
export function isTextSelector(selector: string): boolean {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  const last = parts[parts.length - 1]?.toLowerCase() ?? '';
  return KNOWN_TEXT_SEGMENTS.has(last);
}

/** 校验规则；valid 为 true 只代表「结构上可用」，不保证对目标站点实际有效 */
export function validateAnimeRule(rule: unknown): AnimeRuleValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isPlainObject(rule)) {
    return { valid: false, errors: ['规则必须是对象'], warnings };
  }

  const name = str(rule.name);
  if (!name) errors.push('缺少 name（番剧站名称）');

  const baseUrl = str(rule.baseUrl);
  if (!baseUrl) errors.push('缺少 baseUrl（站点根地址）');
  else if (!isValidHttpUrl(baseUrl)) errors.push(`baseUrl 不是合法的 http(s) 地址：${baseUrl}`);

  const searchUrl = str(rule.searchUrl);
  if (!searchUrl) errors.push('缺少 searchUrl（搜索地址模板）');
  else if (!/^https?:\/\//i.test(searchUrl) && !searchUrl.startsWith('/')) {
    errors.push('searchUrl 必须是绝对地址或以 / 开头的相对地址');
  } else if (!/{keyword}|%s|@keyword/.test(searchUrl)) {
    warnings.push('searchUrl 中未包含 {keyword} 占位符，搜索关键词可能无法传入');
  }

  const sourceType = str(rule.sourceType).toLowerCase();
  const isJsonPath = sourceType === 'jsonpath';
  if (sourceType && sourceType !== 'xpath' && sourceType !== 'jsonpath') {
    errors.push(`sourceType 只能是 xpath 或 jsonpath，实际为 ${sourceType}`);
  }

  let anySelector = false;
  for (const field of ANIME_RULE_FIELDS) {
    const raw = rule[field];
    if (raw === undefined || raw === null || str(raw) === '') continue;
    if (typeof raw !== 'string') {
      errors.push(`${field} 必须是字符串`);
      continue;
    }
    anySelector = true;
    errors.push(...checkSelector(field, raw.trim(), isJsonPath));
  }

  if (!anySelector) {
    errors.push('至少需要一个选择器字段（searchList/searchName/searchResult/…）');
  }
  // 能出播放地址的至少要有一条：搜索结果入口 + 详情页线路/剧集
  if (str(rule.searchList) && !str(rule.searchResult) && !str(rule.searchChapter) && !str(rule.chapterResult)) {
    warnings.push('只有 searchList，没有详情页/剧集选择器，可能拿不到可播放地址');
  }
  if (!str(rule.searchName)) warnings.push('未配置 searchName，标题将回退为链接文本');
  if (!str(rule.searchCover)) warnings.push('未配置 searchCover，列表将不显示封面');

  if (rule.headers !== undefined) {
    if (!isPlainObject(rule.headers)) {
      errors.push('headers 必须是对象');
    } else {
      for (const [k, v] of Object.entries(rule.headers)) {
        if (typeof v !== 'string') errors.push(`headers.${k} 必须是字符串`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/** 从规则对象里挑要保留的字段（白名单，防止外部 JSON 塞入未知字段） */
function pickRuleFields(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const scalarFields = ['key', 'name', 'version', 'baseUrl', 'searchUrl', ...ANIME_RULE_FIELDS] as const;
  for (const f of scalarFields) {
    const v = str(obj[f]);
    if (v) out[f] = v;
  }
  const sourceType = str(obj.sourceType).toLowerCase();
  if (sourceType === 'xpath' || sourceType === 'jsonpath') out.sourceType = sourceType;
  if (obj.useNativePlayer !== undefined) out.useNativePlayer = obj.useNativePlayer === true;
  if (obj.enabled !== undefined) out.enabled = obj.enabled !== false && obj.enabled !== 'false';
  if (typeof obj.raw === 'string') out.raw = obj.raw;
  if (isPlainObject(obj.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.headers)) {
      if (typeof v === 'string' && k.trim()) headers[k.trim()] = v;
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  }
  return out;
}

/** 从名称/地址推导一个稳定的规则 key（中文名转不了 slug 时用 baseUrl 的 host） */
function deriveRuleKey(name: string, baseUrl: string): string {
  try {
    const host = new URL(baseUrl).hostname.replace(/^www\./, '');
    const slug = host.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
    if (slug) return slug;
  } catch {
    /* baseUrl 非法时走下面的兜底 */
  }
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return ascii || `rule_${Math.abs(hashString(name + baseUrl))}`;
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return h;
}

/**
 * 归一化单条规则：补默认值、去空白、生成 key。
 * 结构不可用（校验 baseline 不通过）返回 null。
 */
export function normalizeAnimeRule(rule: unknown): AnimeRule | null {
  if (!isPlainObject(rule)) return null;
  const picked = pickRuleFields(rule);
  const name = String(picked.name ?? '');
  const baseUrl = String(picked.baseUrl ?? '').replace(/\/+$/, '');
  if (!name || !baseUrl || !isValidHttpUrl(baseUrl)) return null;

  let searchUrl = String(picked.searchUrl ?? '').replace(/%s/g, '{keyword}');
  if (!searchUrl) return null;
  if (searchUrl.startsWith('/')) searchUrl = baseUrl + searchUrl;
  if (!isValidHttpUrl(searchUrl) && !searchUrl.startsWith(baseUrl)) {
    // 允许非 http 开头的模板但必须能被解析
    if (!/^https?:\/\//i.test(searchUrl)) return null;
  }

  const key = String(picked.key ?? '') || deriveRuleKey(name, baseUrl);
  const normalized: AnimeRule = {
    key,
    name,
    version: String(picked.version ?? '1.0.0'),
    baseUrl,
    searchUrl,
    sourceType: (picked.sourceType as 'xpath' | 'jsonpath' | undefined) ?? 'xpath',
    enabled: picked.enabled === undefined ? true : picked.enabled === true,
  };
  for (const field of ANIME_RULE_FIELDS) {
    const v = picked[field];
    if (typeof v === 'string' && v) (normalized as unknown as Record<string, unknown>)[field] = v;
  }
  if (picked.useNativePlayer !== undefined) normalized.useNativePlayer = picked.useNativePlayer === true;
  if (picked.headers) normalized.headers = picked.headers as Record<string, string>;
  if (typeof picked.raw === 'string') normalized.raw = picked.raw;

  // 统一走一遍校验：错误规则宁可丢弃也不要拖垮整个规则列表
  return validateAnimeRule(normalized).valid ? normalized : null;
}

/**
 * 归一化规则列表。接受数组、单个对象、或 `{ rules: [...] }` 包裹。
 * 按 key 去重（先出现优先），非法项静默丢弃。
 */
export function normalizeAnimeRules(input: unknown): AnimeRule[] {
  let list: unknown[] = [];
  if (Array.isArray(input)) list = input;
  else if (isPlainObject(input) && Array.isArray(input.rules)) list = input.rules;
  else if (isPlainObject(input)) list = [input];

  const out: AnimeRule[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const rule = normalizeAnimeRule(item);
    if (!rule || seen.has(rule.key)) continue;
    seen.add(rule.key);
    out.push(rule);
  }
  return out;
}

/**
 * 生成搜索地址：把 {keyword} 替换为 URL 编码后的关键词。
 * 模板里没有 {keyword} 时返回 null（调用方提示用户规则不完整）。
 */
export function buildSearchUrl(rule: AnimeRule, keyword: string): string | null {
  const kw = (keyword || '').trim();
  if (!kw) return null;
  if (!rule?.searchUrl) return null;
  const encoded = encodeURIComponent(kw);
  // 兼容 Kazumi 原生占位符 @keyword：直接沿用原规则的写法，不必改写规则文本
  let template = rule.searchUrl;
  if (template.includes('@keyword')) template = template.split('@keyword').join('{keyword}');
  if (!template.includes('{keyword}')) return null;
  const url = template.split('{keyword}').join(encoded);
  return isValidHttpUrl(url) ? url : null;
}
