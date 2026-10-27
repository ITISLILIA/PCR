/**
 * 极简 HTML 解析器（零依赖）。
 *
 * 为什么不用 cheerio：LibreTV 的运行环境要保持精简，避免为番剧模块新增
 * 体积可观的依赖；而 Kazumi 规则里用到的 HTML 都是服务端渲染的静态页面，
 * 只要求「标签树正确 + 保留原始 attribute 名 + text 原样」，不需要浏览器级的
 * 容错能力。这里实现主流 HTML 解析器的三条关键行为：
 *  1. 隐式闭合：<li><li>、<p><p>、<tr><tr>、<td><td> 等；
 *  2. 自闭合标签（img/br/meta/...）不入栈；
 *  3. <script>/<style> 内容按原文吞到闭合标签，避免其中的 "<" 破坏树结构。
 */

export interface DomNodeBase {
  parent: DomNode | null;
}

export interface DomText extends DomNodeBase {
  type: 'text';
  raw: string;
}

export interface DomElement extends DomNodeBase {
  type: 'element';
  /** 原始标签名（保留大小写，XPath 的标签名匹配按 HTML 语义忽略大小写） */
  name: string;
  /** attribute 名按原文保留，比对时统一转小写 */
  attributes: Record<string, string>;
  children: DomNode[];
}

export type DomNode = DomText | DomElement;

export interface DomDocument {
  type: 'document';
  children: DomNode[];
}

/** 不会产生子节点的标签 */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** 这些标签的内容按原始文本处理（内部不再解析子标签） */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

/** 遇到同名标签开启时，必须先隐式闭合的「可选闭合标签」 */
const AUTO_CLOSE_ON_SAME: Record<string, string[]> = {
  li: ['li'],
  p: ['p'],
  tr: ['tr', 'th', 'td'],
  td: ['td', 'th'],
  th: ['td', 'th'],
  option: ['option'],
  dd: ['dd', 'dt'],
  dt: ['dd', 'dt'],
  tbody: ['tbody', 'thead', 'tfoot'],
  thead: ['tbody', 'thead'],
  tfoot: ['tbody', 'thead'],
};

/** 块级元素开启时会把未闭合的 <p> 关掉 */
const CLOSES_P = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'ul', 'ol', 'table',
  'blockquote', 'pre', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', middot: '·',
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  times: '×', divide: '÷', deg: '°', plusmn: '±', yen: '¥', euro: '€',
};

/** 解码 HTML 实体：命名实体 + 十进制/十六进制数字实体。未知实体原样返回。 */
export function decodeEntities(input: string): string {
  if (!input || input.indexOf('&') < 0) return input;
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named ?? whole;
  });
}

function makeElement(name: string, attributes: Record<string, string>): DomElement {
  return { type: 'element', name, attributes, children: [], parent: null };
}

function appendChild(parent: DomElement | DomDocument, node: DomNode) {
  // 解析阶段先不挂 parent：元素会先入栈、后填子节点，若此处按栈顶写 parent
  // 就会把「空数组引用」记成父节点，之后 push 进去的孩子全都找不到父级。
  // parent 统一由 parseHtml 结束时的 fixParents 一次性补齐。
  node.parent = null;
  parent.children.push(node);
}

/** 属性解析：支持裸属性、双/单引号与无引号值，attribute 名按原文保留 */
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>`]+)))?/g;

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(source))) {
    const name = match[1];
    if (!name || name === '/') continue;
    const raw = match[2] ?? match[3] ?? match[4] ?? '';
    // 重复属性以第一个为准（与浏览器一致）
    if (!(name in attributes)) attributes[name] = decodeEntities(raw);
  }
  return attributes;
}

/**
 * 解析 HTML 片段为文档树。
 * 不构建隐式的 html/body：XPath 规则里的 //div 都是后代查询，
 * 有没有 html/body 包裹不影响结果，而少两层可以让相对路径更直观。
 */
export function parseHtml(html: string): DomDocument {
  const doc: DomDocument = { type: 'document', children: [] };
  const stack: DomElement[] = [];
  const input = html || '';
  const len = input.length;
  let i = 0;

  const current = (): DomElement | DomDocument => (stack.length ? stack[stack.length - 1] : doc);

  /** 解析结束后统一补 parent 链（见 appendChild 注释） */
  const fixParents = () => {
    const walk = (parent: DomElement | DomDocument) => {
      for (const child of parent.children) {
        child.parent = parent.type === 'element' ? parent : null;
        if (child.type === 'element') walk(child);
      }
    };
    walk(doc);
  };

  const closeUntil = (tag: string): boolean => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].name.toLowerCase() === tag) {
        stack.length = k;
        return true;
      }
    }
    return false;
  };

  const pushText = (text: string) => {
    if (!text) return;
    appendChild(current(), { type: 'text', raw: decodeEntities(text), parent: null });
  };

  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      pushText(input.slice(i));
      break;
    }
    if (lt > i) pushText(input.slice(i, lt));

    // 注释
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    // doctype / 处理指令
    if (input[lt + 1] === '!' || input[lt + 1] === '?') {
      const end = input.indexOf('>', lt);
      i = end < 0 ? len : end + 1;
      continue;
    }

    const closing = input[lt + 1] === '/';
    const nameStart = lt + (closing ? 2 : 1);
    if (!/[a-zA-Z]/.test(input[nameStart] ?? '')) {
      // 不是标签（例如 "1 < 2"）：当作文本
      pushText('<');
      i = lt + 1;
      continue;
    }

    let cursor = nameStart;
    // 注意：字符类里 '-' 必须放在末尾或转义，否则 [a-z0-9:_-] 会被当成范围，
    // 把 '>' 一起吞掉，导致所有标签都解析失败。
    while (cursor < len && /[a-zA-Z0-9:_-]/.test(input[cursor])) cursor++;
    const rawName = input.slice(nameStart, cursor);
    const nameLower = rawName.toLowerCase();

    // 找到标签结束的 '>'（跳过引号内的 '>'）
    let quote: string | null = null;
    let end = cursor;
    for (; end < len; end++) {
      const char = input[end];
      if (quote) {
        if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '>') break;
    }
    const tagSource = input.slice(cursor, end);
    const selfClosing = /\/\s*$/.test(tagSource) || VOID_TAGS.has(nameLower);
    i = Math.min(end + 1, len);

    if (closing) {
      if (!VOID_TAGS.has(nameLower)) closeUntil(nameLower);
      continue;
    }

    // 隐式闭合规则
    const sameTagRules = AUTO_CLOSE_ON_SAME[nameLower];
    if (sameTagRules) {
      for (let k = stack.length - 1; k >= 0; k--) {
        const openName = stack[k].name.toLowerCase();
        if (sameTagRules.includes(openName)) {
          stack.length = k;
          break;
        }
        // 遇到容器边界就停：<ul><li> 不会被外层 <div> 之前的 li 影响
        if (openName === 'ul' || openName === 'ol' || openName === 'table' || openName === 'div') break;
      }
    }
    if (CLOSES_P.has(nameLower)) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name.toLowerCase() === 'p') {
          stack.length = k;
          break;
        }
      }
    }

    const element = makeElement(rawName, parseAttributes(tagSource));
    appendChild(current(), element);
    if (selfClosing) continue;

    // script/style 等按原文吞到闭合标签
    if (RAW_TEXT_TAGS.has(nameLower)) {
      const closeRe = new RegExp('</' + nameLower + '\s*>', 'i');
      const rest = input.slice(i);
      const match = closeRe.exec(rest);
      const rawText = match ? rest.slice(0, match.index) : rest;
      // script/style 不解码实体；title/textarea 需要解码
      appendChild(element, {
        type: 'text',
        raw: nameLower === 'script' || nameLower === 'style' ? rawText : decodeEntities(rawText),
        parent: null,
      });
      i = match ? i + match.index + match[0].length : len;
      continue;
    }

    stack.push(element);
  }

  fixParents();
  return doc;
}

/** 取节点的子节点（文本节点没有子节点，统一返回空数组） */
export function nodeChildren(node: DomNode | DomDocument): DomNode[] {
  if (node.type === 'text') return [];
  return node.children;
}

/** 取元素下的全部文本（含后代），与浏览器 textContent 一致（含空白） */
export function textContent(node: DomNode): string {
  if (node.type === 'text') return node.raw;
  let out = '';
  for (const child of nodeChildren(node)) out += textContent(child);
  return out;
}

/** 取属性值：HTML 属性名大小写不敏感 */
export function getAttribute(node: DomNode, name: string): string | null {
  if (node.type !== 'element') return null;
  if (name in node.attributes) return node.attributes[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(node.attributes)) {
    if (key.toLowerCase() === lower) return node.attributes[key];
  }
  return null;
}

/** 序列化单个元素（outerHTML 的近似实现，属性顺序按解析顺序） */
export function outerHtml(node: DomNode): string {
  if (node.type === 'text') return node.raw;
  const attrs = Object.keys(node.attributes)
    .map((key) => ' ' + key + '="' + node.attributes[key].replace(/"/g, '&quot;') + '"')
    .join('');
  return '<' + node.name + attrs + '>' + node.children.map(outerHtml).join('') + '</' + node.name + '>';
}

/** 前序遍历取全部后代元素（不含自身） */
export function descendantElements(node: DomNode): DomElement[] {
  const out: DomElement[] = [];
  const walk = (current: DomNode) => {
    if (current.type !== 'element') return;
    out.push(current);
    for (const child of current.children) walk(child);
  };
  // 文本节点没有 children，取子节点前必须按节点种类区分
  if (node.type === 'text') return out;
  for (const child of node.children) walk(child);
  return out;
}
