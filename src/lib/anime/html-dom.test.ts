import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getAttribute, outerHtml, parseHtml, textContent, type DomElement } from './html-dom';

const readFixture = (name: string) =>
  readFileSync(join(__dirname, '__fixtures__', name), 'utf8');

/** 取文档元素（跳过 <!DOCTYPE> 前的换行等纯文本节点） */
function documentElement(html: string): DomElement {
  const doc = parseHtml(html);
  const element = doc.children.find((node): node is DomElement => node.type === 'element');
  if (!element) throw new Error('文档没有根元素');
  return element;
}

function firstElementByClass(html: string, className: string): DomElement {
  const doc = parseHtml(html);
  const walk = (node: (typeof doc.children)[number]): DomElement | null => {
    if (node.type === 'element') {
      const cls = getAttribute(node, 'class') ?? '';
      if (cls.split(/\s+/).includes(className)) return node;
    }
    for (const child of 'children' in node ? node.children : []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  for (const child of doc.children) {
    const found = walk(child);
    if (found) return found;
  }
  throw new Error('未找到 .' + className);
}

describe('html-dom 解析器', () => {
  it('解析嵌套结构与属性', () => {
    const doc = parseHtml('<div class="a"><p id=x>你好</p><img src="1.jpg"></div>');
    const div = doc.children[0] as DomElement;
    expect(div.name).toBe('div');
    expect(getAttribute(div, 'class')).toBe('a');
    expect(div.children).toHaveLength(2);
    const p = div.children[0] as DomElement;
    expect(p.children[0]).toMatchObject({ type: 'text', raw: '你好' });
    // img 是 void 标签，不得吞掉后续内容
    expect(textContent(div)).toBe('你好');
  });

  it('script/style 里的小于号与闭标签不会破坏树', () => {
    const text = textContent(documentElement(readFixture('search-page.html')));
    // title 与 script 内容都在，且后续 body 结构完整
    expect(text).toContain('搜索');
    expect(text).toContain('共找到 2 个结果');
    expect(text).toContain('孤独摇滚！');
  });

  it('隐式闭合 li/p/td 与注释跳过', () => {
    const doc = parseHtml('<ul><li>a<li>b</ul><!-- 注释 --><table><tr><td>1<td>2</table>');
    const ul = doc.children[0] as DomElement;
    expect(ul.children.filter((node) => node.type === 'element')).toHaveLength(2);
    const table = doc.children[1] as DomElement;
    const row = table.children[0] as DomElement;
    expect(row.children.filter((node) => node.type === 'element')).toHaveLength(2);
  });

  it('解码 HTML 实体（命名 + 数字）', () => {
    const doc = parseHtml('<p title="a&amp;b">1 &lt; 2 &#38; &#x4F60;&#22909;</p>');
    const p = doc.children[0] as DomElement;
    expect(getAttribute(p, 'title')).toBe('a&b');
    expect(textContent(p)).toBe('1 < 2 & 你好');
  });

  it('属性名大小写不敏感、重复属性取第一个', () => {
    const doc = parseHtml('<a HREF="/x" class=y class=z>链接</a>');
    const a = doc.children[0] as DomElement;
    expect(getAttribute(a, 'href')).toBe('/x');
    expect(getAttribute(a, 'HREF')).toBe('/x');
    expect(getAttribute(a, 'class')).toBe('y');
  });

  it('outerHtml 可还原节点用于诊断片段', () => {
    const doc = parseHtml('<div class="m"><a href="/d/1">标题</a></div>');
    expect(outerHtml(doc.children[0])).toBe('<div class="m"><a href="/d/1">标题</a></div>');
  });

  it('首尾文本与未闭合标签也能被收集', () => {
    const html = readFixture('episodes-page.html');
    const all = textContent(documentElement(html));
    expect(all).toContain('第01集');
    expect(all).toContain('线路甲');
    expect(all).not.toContain('<div');
    const playSource = firstElementByClass(html, 'hl-play-source');
    expect(getAttribute(playSource, 'class')).toBe('hl-play-source');
  });
});
