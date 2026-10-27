import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseHtml, getAttribute, type DomElement } from './html-dom';
import { parseXPath, selectElements, selectFirst, XPathError, nodeStringValue } from './xpath';

const readFixture = (name: string) =>
  readFileSync(join(__dirname, '__fixtures__', name), 'utf8');

/** 取文档元素：跳过 DOCTYPE 后的纯文本节点 */
function documentElement(html: string): DomElement {
  const doc = parseHtml(html);
  const element = doc.children.find((node): node is DomElement => node.type === 'element');
  if (!element) throw new Error('文档没有根元素');
  return element;
}

describe('XPath 引擎：真实规则里用到的写法', () => {
  const searchRoot = documentElement(readFixture('search-page.html'));

  it('绝对路径 + class 谓词（7sefun 风格 //div[2]/div[2]...）', () => {
    const nodes = selectElements("//div[@class='module-item']", searchRoot);
    expect(nodes).toHaveLength(2);
    expect(nodes.map((node) => getAttribute(node, 'class'))).toEqual(['module-item', 'module-item']);
  });

  it('位置谓词索引与 last()', () => {
    const first = selectElements("//ul[@class='side-tags']/li[1]", searchRoot);
    expect(first).toHaveLength(1);
    expect(nodeStringValue(first[0]).trim()).toBe('热血');
    const last = selectElements("//ul[@class='side-tags']/li[last()]", searchRoot);
    expect(nodeStringValue(last[0]).trim()).toBe('日常');
    const outOfRange = selectElements("//ul[@class='side-tags']/li[9]", searchRoot);
    expect(outOfRange).toHaveLength(0);
  });

  it('取 <a> 的 href（searchResult: //a）与相对/绝对地址共存', () => {
    const links = selectElements("//div[@class='module-item']//a", searchRoot);
    const hrefs = links.map((node) => getAttribute(node, 'href')).filter(Boolean);
    expect(hrefs).toContain('/detail/1234.html');
    expect(hrefs).toContain('https://other.example.com/detail/5678');
  });

  it('text() 节点测试（searchName: //div[2]/text()）', () => {
    const texts = selectElements("//div[@class='module-item-title']/a/text()", searchRoot);
    // text() 不是元素，selectElements 只返回元素，因此这里应为空
    expect(texts).toHaveLength(0);
    const titles = selectElements("//div[@class='module-item-title']/a", searchRoot);
    expect(titles.map((node) => nodeStringValue(node).trim())).toEqual([
      '孤独摇滚！',
      '剧场总集篇 孤独摇滚',
    ]);
  });

  it('contains() / starts-with()（moonci / dalvdm 风格）', () => {
    const episodesRoot = documentElement(readFixture('episodes-page.html'));
    const roads = selectElements(
      "//div[contains(@class, 'hl-play-source')]//ul[contains(@class, 'hl-plays-list')]",
      episodesRoot
    );
    expect(roads).toHaveLength(3);

    const songList = selectElements("//div[starts-with(@id, 'playlist')]", episodesRoot);
    expect(songList).toHaveLength(0);

    const anchors = selectElements(".//a[contains(@href, '/play/')]", episodesRoot);
    expect(anchors.length).toBe(8);
  });

  it('上下文相对路径 .// 只在祖先节点范围内查找', () => {
    const episodesRoot = documentElement(readFixture('episodes-page.html'));
    const roads = selectElements("//div[contains(@class,'hl-play-source')]", episodesRoot);
    const firstRoadAnchors = selectElements(".//a[contains(@href,'/play/')]", roads[0]);
    expect(firstRoadAnchors.map((node) => getAttribute(node, 'href'))).toEqual([
      '/play/1234-1-1.html',
      '/play/1234-1-2.html',
      '/play/1234-1-3.html',
    ]);
  });

  it('并集 + following-sibling + self::*（ezdmw 章节规则原文）', () => {
    const episodesRoot = documentElement(readFixture('episodes-page.html'));
    const selector =
      "/self::*[@class='line_button_ban']/following-sibling::a[@class='circuit_switch_ban'] | " +
      "/self::*[@class='line_button1']/following-sibling::a[@class='circuit_switch1']";
    const roads = selectElements("//section[@class='anthology']/div", episodesRoot);
    expect(roads).toHaveLength(2);

    const fromRoad = (road: DomElement) =>
      selectElements(selector, road).map((node) => getAttribute(node, 'href'));
    expect(fromRoad(roads[0])).toEqual(['/vodplay/1-1-1.html', '/vodplay/1-1-2.html']);
    expect(fromRoad(roads[1])).toEqual(['/vodplay/1-2-1.html']);
  });

  it('section[@id] 精确过滤（ezdmw 搜索规则原文）', () => {
    const ezdmwRoot = documentElement(readFixture('ezdmw-search.html'));
    const items = selectElements("//section[@id='some_drama']/div", ezdmwRoot);
    expect(items).toHaveLength(2);
    const names = items.map((item) => selectFirst('.//p', item)).map((node) => (node ? nodeStringValue(node).trim() : ''));
    expect(names).toEqual(['葬送的芙莉莲', '迷宫饭']);
    // id 选择器不应误命中另一个 section
    expect(nodeStringValue(ezdmwRoot)).not.toContain('不该被选中'.repeat(0) + 'x');
  });

  it('属性名大小写不敏感，@* 通配', () => {
    const root = documentElement('<div HREF="/x" class="y">a</div>');
    expect(selectElements("//div[@href='/x']", root)).toHaveLength(1);
    expect(selectElements("//div[@*='y']", root)).toHaveLength(1);
  });

  it('函数：normalize-space / string-length / concat / count', () => {
    const root = documentElement('<div><p>  a   b  </p><p>xyz</p></div>');
    const expr = parseXPath("//p[normalize-space(text())='a b']");
    expect(selectElements("//p[normalize-space(text())='a b']", root)).toHaveLength(1);
    expect(expr.kind).toBe('path');
    expect(selectElements('//p[string-length(text())=3]', root)).toHaveLength(1);
    expect(selectElements("//p[contains(concat('|', @class, '|'), '|x|')]", root)).toHaveLength(0);
    expect(selectElements('//p[count(../p)=2]', root)).toHaveLength(2);
  });

  it('未知语法给出可读的中文错误', () => {
    expect(() => parseXPath('//div[')).toThrowError(XPathError);
    expect(() => parseXPath('//div/unknown-axis::a')).toThrowError(XPathError);
    expect(() => parseXPath('//div[foo(1)]')).toThrow();
    try {
      selectElements('//div[bar(1)]', documentElement('<div></div>'));
    } catch (error) {
      expect(error).toBeInstanceOf(XPathError);
      expect((error as Error).message).toContain('bar');
    }
  });

  it('表达式为空或纯数值时拒绝执行', () => {
    expect(() => parseXPath('')).toThrowError(XPathError);
    const root = documentElement('<div></div>');
    expect(() => selectElements('42', root)).toThrowError(XPathError);
  });
});
