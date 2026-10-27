import { describe, expect, it } from 'vitest';
import {
  buildSearchUrl,
  isAttributeSelector,
  isTextSelector,
  normalizeAnimeRule,
  normalizeAnimeRules,
  validateAnimeRule,
} from './rule-types';
import type { AnimeRule } from '../types';

/** 一条合法的 XPath 规则（Kazumi 风格，5~8 行选择器） */
const goodRule = {
  name: '示例番剧站',
  baseUrl: 'https://anime.example.com/',
  searchUrl: 'https://anime.example.com/search?q={keyword}',
  version: '1.2.0',
  searchList: 'div.anime-list ul li',
  searchName: 'a.title',
  searchResult: 'a',
  searchCover: 'img',
  searchChapter: 'div.detail a',
  chapterRoads: 'div.plays div.play',
  chapterResult: 'ul li a',
};

describe('番剧规则校验', () => {
  it('合法规则通过校验且无错误', () => {
    const result = validateAnimeRule(goodRule);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('缺少必填字段时报中文错误', () => {
    const result = validateAnimeRule({ name: '', baseUrl: '', searchUrl: '' });
    expect(result.valid).toBe(false);
    expect(result.errors.join('|')).toContain('name');
    expect(result.errors.join('|')).toContain('baseUrl');
    expect(result.errors.join('|')).toContain('searchUrl');
  });

  it('非对象输入不抛错', () => {
    expect(validateAnimeRule(null).valid).toBe(false);
    expect(validateAnimeRule('字符串').valid).toBe(false);
    expect(validateAnimeRule([1, 2]).valid).toBe(false);
  });

  it('拒绝非 http(s) 地址与脚本片段', () => {
    expect(validateAnimeRule({ ...goodRule, baseUrl: 'javascript:alert(1)' }).valid).toBe(false);
    const injected = validateAnimeRule({ ...goodRule, searchName: '<script>alert(1)</script>' });
    expect(injected.valid).toBe(false);
    expect(injected.errors.join('')).toContain('脚本');
  });

  it('选择器层级过深报错，缺少 {keyword} 只提示警告', () => {
    const deep = validateAnimeRule({ ...goodRule, searchName: 'a b c d e f g h i' });
    expect(deep.valid).toBe(false);
    expect(deep.errors.join('')).toContain('层级过深');

    const noKeyword = validateAnimeRule({ ...goodRule, searchUrl: 'https://anime.example.com/search' });
    expect(noKeyword.valid).toBe(true);
    expect(noKeyword.warnings.join('')).toContain('{keyword}');
  });

  it('JSONPath 规则必须带 $ 开头', () => {
    // 集合路径（searchList/chapterRoads/chapterResult）必须从 $ 开始；
    // 取值路径（searchName/searchCover/…）允许省略 $，解析时会自动补上
    const jsonpath = validateAnimeRule({
      ...goodRule,
      sourceType: 'jsonpath',
      searchList: '$.data[*]',
      searchName: '$.title',
      searchCover: 'cover',
      chapterRoads: '$.roads[*]',
      chapterResult: '$.episodes[*]',
    });
    expect(jsonpath.errors).toEqual([]);
    expect(jsonpath.valid).toBe(true);

    const bad = validateAnimeRule({ ...goodRule, sourceType: 'jsonpath', searchList: 'data[*]' });
    expect(bad.valid).toBe(false);
    expect(bad.errors.join('')).toContain('$ 开头');
  });

  it('未知 sourceType 报错', () => {
    expect(validateAnimeRule({ ...goodRule, sourceType: 'css' }).valid).toBe(false);
  });

  it('没有任何选择器时报错', () => {
    const bare = { name: 'x', baseUrl: 'https://a.example.com', searchUrl: 'https://a.example.com/s?q={keyword}' };
    const result = validateAnimeRule(bare);
    expect(result.valid).toBe(false);
    expect(result.errors.join('')).toContain('至少需要一个选择器');
  });
});

describe('番剧规则归一化', () => {
  it('补齐默认版本/类型/enabled，并去掉 baseUrl 末尾斜杠', () => {
    const rule = normalizeAnimeRule(goodRule);
    expect(rule).not.toBeNull();
    expect(rule!.baseUrl).toBe('https://anime.example.com');
    expect(rule!.version).toBe('1.2.0');
    expect(rule!.sourceType).toBe('xpath');
    expect(rule!.enabled).toBe(true);
    expect(rule!.chapterResult).toBe('ul li a');
  });

  it('未给 key 时用 host 推导稳定 key', () => {
    const a = normalizeAnimeRule(goodRule)!;
    const b = normalizeAnimeRule({ ...goodRule })!;
    expect(a.key).toBe('anime-example-com');
    expect(b.key).toBe(a.key);
  });

  it('%s 占位符会被统一成 {keyword}；相对 searchUrl 会拼上 baseUrl', () => {
    const rule = normalizeAnimeRule({ ...goodRule, searchUrl: '/search?q=%s' })!;
    expect(rule.searchUrl).toBe('https://anime.example.com/search?q={keyword}');
  });

  it('非法规则返回 null 而不是抛错', () => {
    expect(normalizeAnimeRule(null)).toBeNull();
    expect(normalizeAnimeRule({ name: 'x' })).toBeNull();
    expect(normalizeAnimeRule({ ...goodRule, baseUrl: 'ftp://x' })).toBeNull();
  });

  it('白名单过滤未知字段（防止外部 JSON 注入任意属性）', () => {
    const rule = normalizeAnimeRule({ ...goodRule, evil: 'x', searchList: 'div.list' })!;
    expect((rule as unknown as Record<string, unknown>).evil).toBeUndefined();
  });

  it('normalizeAnimeRules 支持包裹对象、按 key 去重、丢弃坏规则', () => {
    const list = normalizeAnimeRules({
      rules: [
        goodRule,
        { ...goodRule, name: '重复站点' },
        { name: '坏规则' },
        { ...goodRule, baseUrl: 'https://other.example.com', name: '另一个站点', searchUrl: 'https://other.example.com/s?q={keyword}' },
      ],
    });
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('示例番剧站');
    expect(list[1].key).toBe('other-example-com');
  });
});

describe('buildSearchUrl', () => {
  it('替换并 URL 编码关键词', () => {
    const rule = normalizeAnimeRule(goodRule) as AnimeRule;
    expect(buildSearchUrl(rule, '孤独摇滚')).toBe(
      'https://anime.example.com/search?q=' + encodeURIComponent('孤独摇滚')
    );
    expect(buildSearchUrl(rule, 'a b')).toContain('a%20b');
  });

  it('空关键词或模板缺占位符返回 null', () => {
    const rule = normalizeAnimeRule(goodRule) as AnimeRule;
    expect(buildSearchUrl(rule, '   ')).toBeNull();
    expect(buildSearchUrl({ ...rule, searchUrl: 'https://anime.example.com/' }, 'x')).toBeNull();
  });

  it('关键词里的 & / ? 会被编码，不会破坏 URL 结构', () => {
    const rule = normalizeAnimeRule(goodRule) as AnimeRule;
    const url = buildSearchUrl(rule, 'a&b=c')!;
    expect(url).toBe('https://anime.example.com/search?q=a%26b%3Dc');
  });
});

describe('isAttributeSelector', () => {
  it('识别属性段（最后一段是属性名）', () => {
    expect(isAttributeSelector('div.list a href')).toBe(true);
    expect(isAttributeSelector('img src')).toBe(true);
    expect(isAttributeSelector('a data-original')).toBe(true);
    expect(isAttributeSelector('meta content')).toBe(true);
  });

  it('标签名与结构段不会被误判为属性', () => {
    expect(isAttributeSelector('div.list a')).toBe(false);
    expect(isAttributeSelector('img')).toBe(false);
    expect(isAttributeSelector('div.list ul li')).toBe(false);
    expect(isAttributeSelector('a.title')).toBe(false);
  });

  it('text / innerHTML 属于文本语义段，不算属性', () => {
    expect(isAttributeSelector('div.title text')).toBe(false);
    expect(isTextSelector('div.title text')).toBe(true);
    expect(isTextSelector('div.title innerHTML')).toBe(true);
    expect(isTextSelector('div.title a')).toBe(false);
  });
});
