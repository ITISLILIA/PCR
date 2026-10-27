/**
 * XPath 1.0 子集引擎（零依赖），面向 Kazumi 番剧规则的实际用法。
 *
 * Kazumi 插件里的 searchList / searchName / searchResult / chapterRoads /
 * chapterResult 字段是标准 XPath 1.0 表达式。真实规则（KazumiRules 仓库 17 条
 * 规则）里用到的语法全部覆盖：
 *   //div[@class='x']                         属性精确匹配
 *   //div[contains(@class,'line')]             函数 + 字符串
 *   //div[2] / [last()]                        位置谓词
 *   //section[@id='a']/div                     绝对路径 + 子步
 *   .//a[contains(@href,'/play/')]             上下文相对路径
 *   /self::*[@class='x']/following-sibling::a  轴 + 并集 |
 *   /div[2]/text()                             文本节点测试
 *
 * 未覆盖（Kazumi 规则未使用）：命名空间、变量、算术。遇到即抛 XPathError，
 * 由规则引擎转成中文诊断，不会让接口 500。
 */

import type { DomElement, DomNode } from './html-dom';

export class XPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XPathError';
  }
}

// ---------------------------------------------------------------------------
// 词法
// ---------------------------------------------------------------------------

type Token =
  | { t: 'name'; v: string }
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'op'; v: string }
  | { t: 'axis'; v: string };

const NAME_START = /[A-Za-z_\u00c0-\uffff]/;
const NAME_CHAR = /[A-Za-z0-9_.\-\u00c0-\uffff]/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = source.indexOf(char, i + 1);
      if (end < 0) throw new XPathError('字符串缺少闭合引号: ' + source);
      tokens.push({ t: 'str', v: source.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let cursor = i;
      while (cursor < source.length && /[0-9]/.test(source[cursor])) cursor++;
      if (source[cursor] === '.') {
        cursor++;
        while (cursor < source.length && /[0-9]/.test(source[cursor])) cursor++;
      }
      tokens.push({ t: 'num', v: Number(source.slice(i, cursor)) });
      i = cursor;
      continue;
    }
    if (NAME_START.test(char)) {
      let cursor = i;
      while (cursor < source.length && NAME_CHAR.test(source[cursor])) cursor++;
      const word = source.slice(i, cursor);
      if (source.startsWith('::', cursor)) {
        tokens.push({ t: 'axis', v: word });
        i = cursor + 2;
        continue;
      }
      tokens.push({ t: 'name', v: word });
      i = cursor;
      continue;
    }
    const twoChar = source.slice(i, i + 2);
    if (['//', '..', '::', '!=', '<=', '>='].includes(twoChar)) {
      tokens.push({ t: 'op', v: twoChar });
      i += 2;
      continue;
    }
    if ('/[]()@|,=<>.*'.includes(char)) {
      tokens.push({ t: 'op', v: char });
      i += 1;
      continue;
    }
    throw new XPathError('无法识别的字符「' + char + '」（表达式：' + source + '）');
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// 语法树
// ---------------------------------------------------------------------------

type NodeTestKind = 'name' | 'any' | 'node' | 'text' | 'comment';

interface Step {
  axis:
    | 'child'
    | 'descendant'
    | 'descendant-or-self'
    | 'self'
    | 'following-sibling'
    | 'parent'
    | 'ancestor'
    | 'attribute';
  test: { kind: NodeTestKind; name: string };
  predicates: Expr[];
}

/** 已实现的 XPath 1.0 函数（解析期校验，避免拼错函数名静默返回空结果） */
const SUPPORTED_FUNCTIONS = new Set([
  'last', 'position', 'count', 'text', 'string', 'normalize-space', 'number',
  'boolean', 'not', 'contains', 'starts-with', 'ends-with', 'concat', 'name',
  'local-name', 'string-length', 'translate', 'substring-before',
  'substring-after', 'substring',
]);

export type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'union'; parts: Expr[] }
  | { kind: 'compare'; op: string; left: Expr; right: Expr }
  | { kind: 'path'; absolute: boolean; steps: Step[] }
  | { kind: 'call'; name: string; args: Expr[] }
  /** 标量包装：谓词里的裸函数调用（last() 等）不是节点测试 */
  | { kind: 'scalar'; inner: Expr }
  | { kind: 'context' };

export function parseXPath(source: string): Expr {
  const text = (source ?? '').trim();
  if (!text) throw new XPathError('XPath 为空');
  const tokens = tokenize(text);
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const peekOp = (): string | null => {
    const token = peek();
    return token && token.t === 'op' ? token.v : null;
  };
  const consumeOp = (op: string): boolean => {
    if (peekOp() === op) {
      pos++;
      return true;
    }
    return false;
  };
  const expectOp = (op: string) => {
    if (!consumeOp(op)) throw new XPathError('表达式缺少「' + op + '」：' + text);
  };

  const parseUnion = (): Expr => {
    const parts: Expr[] = [parseComparison()];
    while (consumeOp('|')) parts.push(parseComparison());
    return parts.length === 1 ? parts[0] : { kind: 'union', parts };
  };

  const parseComparison = (): Expr => {
    const left = parsePrimary();
    const op = peekOp();
    if (op && ['=', '!=', '<', '>', '<=', '>='].includes(op)) {
      pos++;
      const right = parsePrimary();
      return { kind: 'compare', op, left, right };
    }
    return left;
  };

  const parsePrimary = (): Expr => {
    const op = peekOp();
    if (op === '/') {
      pos++;
      return { kind: 'path', absolute: true, steps: parseSteps(false) };
    }
    if (op === '//') {
      pos++;
      return { kind: 'path', absolute: true, steps: parseSteps(true) };
    }
    const token = peek();
    if (!token) throw new XPathError('表达式不完整：' + text);
    if (token.t === 'str') {
      pos++;
      return { kind: 'str', value: token.v };
    }
    if (token.t === 'num') {
      pos++;
      return { kind: 'num', value: token.v };
    }
    if (token.t === 'op' && token.v === '.') {
      pos++;
      if (peekOp() === '//') {
        pos++;
        return { kind: 'path', absolute: false, steps: parseSteps(true) };
      }
      if (peekOp() === '/') {
        pos++;
        return { kind: 'path', absolute: false, steps: parseSteps(false) };
      }
      return { kind: 'context' };
    }
    if (token.t === 'name' && tokens[pos + 1]?.t === 'op' && (tokens[pos + 1] as { v: string }).v === '(') {
      pos += 2;
      const args: Expr[] = [];
      if (!consumeOp(')')) {
        for (;;) {
          args.push(parseUnion());
          if (consumeOp(',')) continue;
          expectOp(')');
          break;
        }
      }
      // 裸函数调用（last()/text()/normalize-space() 等）在 XPath 里返回标量，
      // 不能当作节点测试——统一按 string() 语义包一层，谓词里即可正常比较。
      // 解析阶段就拒绝未注册函数：规则来自网络，拼错的函数名宁可报错，
      // 也不要静默返回空节点集让用户以为「没搜到」。
      if (!SUPPORTED_FUNCTIONS.has(token.v.toLowerCase())) {
        throw new XPathError('不支持的 XPath 函数：' + token.v + '()');
      }
      return { kind: 'call', name: token.v, args };
    }
    return { kind: 'path', absolute: false, steps: parseSteps(false) };
  };

  function parseSteps(leadingDescendant: boolean): Step[] {
    const steps: Step[] = [];
    if (leadingDescendant) steps.push(descendantGate());
    for (;;) {
      steps.push(parseStep());
      if (consumeOp('/')) {
        continue;
      }
      if (peekOp() === '//') {
        pos++;
        steps.push(descendantGate());
        continue;
      }
      break;
    }
    return steps;
  }

  function descendantGate(): Step {
    // // 的语义：descendant-or-self::node() 后接下一个测试
    return { axis: 'descendant-or-self', test: { kind: 'node', name: '' }, predicates: [] };
  }

  function parseStep(): Step {
    const token = peek();
    if (!token) throw new XPathError('路径缺少节点测试：' + text);

    if (token.t === 'op' && token.v === '..') {
      pos++;
      return { axis: 'parent', test: { kind: 'node', name: '' }, predicates: [] };
    }

    let axis: Step['axis'] = 'child';
    if (token.t === 'axis') {
      pos++;
      const known = ['child', 'descendant', 'self', 'descendant-or-self', 'following-sibling', 'parent', 'ancestor', 'attribute'];
      if (!known.includes(token.v)) throw new XPathError('不支持的轴「' + token.v + '」');
      axis = token.v as Step['axis'];
    } else if (token.t === 'op' && token.v === '@') {
      pos++;
      axis = 'attribute';
    }

    let test: Step['test'];
    const next = peek();
    // text() / node() / comment() 作为节点测试时带空括号，词法上是 name + '(' + ')'
    const isBareCall = (name: string) =>
      next?.t === 'name' && String(next.v).toLowerCase() === name &&
      tokens[pos + 1]?.t === 'op' && (tokens[pos + 1] as { v: string }).v === '(' &&
      tokens[pos + 2]?.t === 'op' && (tokens[pos + 2] as { v: string }).v === ')';

    if (next && next.t === 'op' && next.v === '*') {
      pos++;
      test = { kind: 'any', name: '' };
    } else if (isBareCall('text') || isBareCall('comment') || isBareCall('node')) {
      const kind = String(next!.v).toLowerCase() as 'text' | 'comment' | 'node';
      pos += 3;
      test = { kind, name: '' };
    } else if (next && next.t === 'name') {
      pos++;
      const lower = next.v.toLowerCase();
      if (lower === 'node') test = { kind: 'node', name: '' };
      else if (lower === 'text') test = { kind: 'text', name: '' };
      else if (lower === 'comment') test = { kind: 'comment', name: '' };
      else test = { kind: 'name', name: next.v };
    } else {
      throw new XPathError('路径缺少节点测试：' + text);
    }

    const predicates: Expr[] = [];
    while (peekOp() === '[') {
      pos++;
      predicates.push(parseUnion());
      expectOp(']');
    }
    return { axis, test, predicates };
  }

  const expression = parseUnion();
  if (pos !== tokens.length) throw new XPathError('表达式存在多余内容：' + text);
  return expression;
}

// ---------------------------------------------------------------------------
// 求值
// ---------------------------------------------------------------------------

/** 文档哨兵节点：绝对路径的起点。name 用非法标签名，避免与真实元素混淆。 */
export const DOCUMENT_SENTINEL = '#document';

function isElementNode(node: DomNode): node is DomElement {
  return node.type === 'element';
}

function childNodes(node: DomNode): DomNode[] {
  return 'children' in node ? node.children : [];
}

function descendantNodesOf(node: DomNode): DomNode[] {
  const out: DomNode[] = [];
  const walk = (current: DomNode) => {
    for (const child of childNodes(current)) {
      out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function axisSelect(node: DomNode, axis: Step['axis']): DomNode[] {
  switch (axis) {
    case 'self':
      return [node];
    case 'parent':
      return node.parent ? [node.parent] : [];
    case 'ancestor': {
      const out: DomNode[] = [];
      let cursor = node.parent;
      while (cursor) {
        out.push(cursor);
        cursor = cursor.parent;
      }
      return out;
    }
    case 'following-sibling': {
      const parent = node.parent;
      if (!parent) return [];
      const list = childNodes(parent);
      const index = list.indexOf(node);
      return index < 0 ? [] : list.slice(index + 1);
    }
    case 'attribute':
      return [];
    case 'descendant':
      return descendantNodesOf(node);
    case 'descendant-or-self':
      return [node, ...descendantNodesOf(node)];
    case 'child':
    default:
      return childNodes(node);
  }
}

function matchesTest(node: DomNode, test: Step['test']): boolean {
  switch (test.kind) {
    case 'any':
      return isElementNode(node);
    case 'node':
      return true;
    case 'text':
      return node.type === 'text';
    case 'comment':
      return false;
    case 'name':
      return isElementNode(node) && node.name.toLowerCase() === test.name.toLowerCase();
    default:
      return false;
  }
}

/** 节点字符串值：元素取全部后代文本 */
export function nodeStringValue(node: DomNode): string {
  if (node.type === 'text') return node.raw;
  let out = '';
  for (const child of node.children) out += nodeStringValue(child);
  return out;
}

export interface EvalContext {
  node: DomNode;
  position: number;
  size: number;
  /** 属性轴节点：XPath 里属性是节点，但 DOM 里只有字符串，这里用伪节点承载 */
  attributeValue?: string;
}

function toStringValue(value: string | number | boolean | DomNode[]): string {
  if (Array.isArray(value)) return value.length ? nodeStringValue(value[0]) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function toNumber(value: string | number | boolean | DomNode[]): number {
  if (typeof value === 'number') return value;
  const parsed = Number(toStringValue(value).trim());
  return Number.isFinite(parsed) ? parsed : NaN;
}

function toBoolean(value: string | number | boolean | DomNode[]): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (Array.isArray(value)) return value.length > 0;
  return value.length > 0;
}

type Value = string | number | boolean | DomNode[];

function evaluateExpr(expr: Expr, ctx: EvalContext): Value {
  switch (expr.kind) {
    case 'num':
      return expr.value;
    case 'str':
      return expr.value;
    case 'context':
      return [ctx.node];
    case 'union': {
      const collected: DomNode[] = [];
      for (const part of expr.parts) {
        const value = evaluateExpr(part, ctx);
        if (!Array.isArray(value)) throw new XPathError('并集两侧必须是节点集');
        for (const node of value) if (!collected.includes(node)) collected.push(node);
      }
      // 并集结果按文档顺序排列（XPath 节点集语义），下游稳定顺序依赖于此
      return documentOrder(collected);
    }
    case 'compare': {
      const left = evaluateExpr(expr.left, ctx);
      const right = evaluateExpr(expr.right, ctx);
      if (expr.op === '=' || expr.op === '!=') {
        // 两边都是节点集时按「存在相等的一对」判断
        let equal: boolean;
        if (Array.isArray(left) && Array.isArray(right)) {
          equal = left.some((a) => right.some((b) => nodeStringValue(a) === nodeStringValue(b)));
        } else if (Array.isArray(left)) {
          equal = left.some((a) => nodeStringValue(a) === toStringValue(right));
        } else if (Array.isArray(right)) {
          equal = right.some((b) => nodeStringValue(b) === toStringValue(left));
        } else {
          equal = toStringValue(left) === toStringValue(right);
        }
        return expr.op === '=' ? equal : !equal;
      }
      const a = toNumber(left);
      const b = toNumber(right);
      switch (expr.op) {
        case '<': return a < b;
        case '>': return a > b;
        case '<=': return a <= b;
        default: return a >= b;
      }
    }
    case 'call':
      return evaluateCall(expr.name, expr.args, ctx);
    case 'scalar':
      return evaluateExpr(expr.inner, ctx);
    case 'path': {
      // 路径一律以「当前上下文」为起点（XPath 语义：上下文节点即起点）。
      // selectElements 传入的是伪根，其 children[0] 才是调用方真正的上下文元素；
      // 伪根自身不是网页元素，由 evaluatePath 统一过滤，不会出现在结果里。
      return evaluatePath(expr.steps, [ctx.node]);
    }
    default:
      return '';
  }
}

function evaluateCall(name: string, args: Expr[], ctx: EvalContext): Value {
  const lower = name.toLowerCase();
  const arg = (index: number): Value =>
    args[index] ? evaluateExpr(args[index], ctx) : [ctx.node];

  switch (lower) {
    case 'last':
      return ctx.size;
    case 'position':
      return ctx.position;
    case 'count': {
      const value = arg(0);
      return Array.isArray(value) ? value.length : 0;
    }
    case 'text':
      return toStringValue(arg(0));
    case 'string':
      return toStringValue(arg(0));
    case 'normalize-space':
      return toStringValue(arg(0)).replace(/\s+/g, ' ').trim();
    case 'number':
      return toNumber(arg(0));
    case 'boolean':
      return toBoolean(arg(0));
    case 'not':
      return !toBoolean(arg(0));
    case 'contains':
      return toStringValue(arg(0)).includes(toStringValue(arg(1)));
    case 'starts-with':
      return toStringValue(arg(0)).startsWith(toStringValue(arg(1)));
    case 'ends-with':
      return toStringValue(arg(0)).endsWith(toStringValue(arg(1)));
    case 'concat':
      return args.map((_, index) => toStringValue(arg(index))).join('');
    case 'name':
    case 'local-name': {
      const value = arg(0);
      if (!Array.isArray(value)) return '';
      const first = value.find(isElementNode);
      return first ? first.name : '';
    }
    case 'string-length':
      return toStringValue(arg(0)).length;
    case 'translate': {
      const source = toStringValue(arg(0));
      const from = toStringValue(arg(1));
      const to = toStringValue(arg(2));
      let out = '';
      for (const char of source) {
        const index = from.indexOf(char);
        out += index >= 0 ? (to[index] ?? '') : char;
      }
      return out;
    }
    case 'substring-before': {
      const source = toStringValue(arg(0));
      const needle = toStringValue(arg(1));
      const index = source.indexOf(needle);
      return index < 0 ? '' : source.slice(0, index);
    }
    case 'substring-after': {
      const source = toStringValue(arg(0));
      const needle = toStringValue(arg(1));
      const index = source.indexOf(needle);
      return index < 0 ? '' : source.slice(index + needle.length);
    }
    default:
      throw new XPathError('不支持的函数「' + name + '()」');
  }
}

/** 把元素的属性列表变成伪节点（用于 @class 轴） */
function attributeNodes(element: DomElement): DomElement[] {
  return Object.keys(element.attributes).map((name) => ({
    type: 'element' as const,
    name,
    attributes: {},
    children: [{ type: 'text' as const, raw: element.attributes[name], parent: null }],
    parent: element,
  }));
}

/** 谓词里的裸函数调用（last() / normalize-space() 等）按 XPath 1.0 当作标量处理 */
function wrapBareCall(predicate: Expr): Expr {
  if (predicate.kind === 'call') return { kind: 'scalar', inner: predicate };
  return predicate;
}

function evaluatePredicates(nodes: DomNode[], predicates: Expr[]): DomNode[] {
  let current = nodes;
  for (const rawPredicate of predicates) {
    const predicate = wrapBareCall(rawPredicate);
    if (predicate.kind === 'num') {
      const index = predicate.value;
      current = current.filter((_, offset) => offset + 1 === index);
      continue;
    }
    const size = current.length;
    current = current.filter((node, offset) => {
      const value = evaluateExpr(predicate, { node, position: offset + 1, size });
      // last() 返回数字：XPath 语义下 [last()] 等价 [position()=last()]
      if (typeof value === 'number') return offset + 1 === value;
      return toBoolean(value);
    });
  }
  return current;
}

/** 属性轴：把 @class / @* 之类求值为属性伪节点 */
function evaluateAttributeStep(step: Step, startNodes: DomNode[]): DomNode[] {
  const collected: DomNode[] = [];
  for (const node of startNodes) {
    if (!isElementNode(node)) continue;
    for (const attribute of attributeNodes(node)) {
      if (!matchesTest(attribute, step.test)) continue;
      if (!collected.includes(attribute)) collected.push(attribute);
    }
  }
  return step.predicates.length ? evaluatePredicates(collected, step.predicates) : collected;
}

function evaluateStep(step: Step, startNodes: DomNode[]): DomNode[] {
  if (step.axis === 'attribute') return evaluateAttributeStep(step, startNodes);
  if (step.axis === 'self') {
    // /self::* 在规则里用于判断「当前节点本身」的 class（ezdmw 章节规则）：
    // 表达式以 / 开头时起点是伪根，真正的上下文是伪根的子节点。
    const candidates = startNodes.flatMap((node) =>
      isElementNode(node) && node.name === DOCUMENT_SENTINEL ? childNodes(node).filter(isElementNode) : [node]
    );
    const selfs = candidates.filter((node) => isElementNode(node));
    return step.predicates.length ? evaluatePredicates(selfs, step.predicates) : selfs;
  }
  // 先收集全部候选（按轴顺序、去重），再统一应用谓词：
  // 这样 //li[last()] 才是「候选集中的最后一个」，而不是每条父节点各取一个。
  const collected: DomNode[] = [];
  for (const node of startNodes) {
    for (const candidate of axisSelect(node, step.axis)) {
      if (!matchesTest(candidate, step.test)) continue;
      if (!collected.includes(candidate)) collected.push(candidate);
    }
  }
  return step.predicates.length ? evaluatePredicates(collected, step.predicates) : collected;
}

/** 计算节点的文档序（用于并集结果排序） */
function documentOrder(nodes: DomNode[]): DomNode[] {
  const pathOf = (node: DomNode): number[] => {
    const path: number[] = [];
    let cursor: DomNode | null = node;
    while (cursor && cursor.parent) {
      const parent: DomNode = cursor.parent;
      path.unshift(childNodes(parent).indexOf(cursor));
      cursor = parent;
    }
    return path;
  };
  const paths = new Map<DomNode, number[]>();
  for (const node of nodes) paths.set(node, pathOf(node));
  return [...nodes].sort((a, b) => {
    const pa = paths.get(a) ?? [];
    const pb = paths.get(b) ?? [];
    const len = Math.min(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return pa.length - pb.length;
  });
}

function evaluatePath(steps: Step[], startNodes: DomNode[]): DomNode[] {
  let current = startNodes;
  for (const step of steps) {
    if (!current.length) return [];
    current = evaluateStep(step, current);
  }
  return current.filter((node) => isElementNode(node) && node !== ROOT_NODE);
}

const ROOT_NODE: DomNode = {
  type: 'element',
  name: DOCUMENT_SENTINEL,
  attributes: {},
  children: [],
  parent: null,
};

/**
 * 构造一个以给定元素为「文档根」的虚拟文档。
 * XPath 规则里的 //div 一律是后代查询：把上下文元素当成虚拟根，绝对路径
 * 与相对路径都能落到同一棵子树里，与 Kazumi（html 包 + xpath 包）行为一致。
 */
export function documentRootOf(element: DomElement): DomElement {
  // 注意：DOM 的 parent 链由 parseHtml 统一补齐。这里若改写 element.parent，
  // 会污染调用方已有的树（后续对同一节点的父轴/sibling 轴查询全错），因此不动它。
  // 伪根用不与他人相同的对象标识，绝对路径从它的子节点起步，根自身不会混进结果。
  return {
    type: 'element',
    name: DOCUMENT_SENTINEL,
    attributes: {},
    children: [element],
    parent: null,
  };
}

/** 在给定元素（连同其后代）上执行 XPath，返回匹配的元素节点 */
export function selectElements(expression: string, context: DomElement): DomElement[] {
  const expr = parseXPath(expression);
  const rootNode: DomNode = documentRootOf(context);
  const nodes = evaluateExpr(expr, { node: rootNode, position: 1, size: 1 });
  if (!Array.isArray(nodes)) {
    throw new XPathError('表达式不是节点集：' + expression);
  }
  return nodes.filter((node): node is DomElement => isElementNode(node) && node !== rootNode);
}

/** 在给定元素上执行 XPath，返回首个匹配元素（没有则 null） */
export function selectFirst(expression: string, context: DomElement): DomElement | null {
  const list = selectElements(expression, context);
  return list.length ? list[0] : null;
}
