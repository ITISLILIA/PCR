/**
 * TV 遥控焦点层（Android TV / Leanback 大屏）。
 *
 * 设计目标：**不改动任何既有页面组件**就能让整站被遥控器操作。
 * 做法是在 document 捕获阶段接管方向键 / 确认键 / 返回键：
 *   - 方向键 → 在当前可见的可聚焦元素集合里做「空间导航」（按几何位置选最近的邻居），
 *     而不是依赖浏览器默认的 Tab 顺序（默认顺序在网格/横向列表里完全不直观）；
 *   - 选中项自动 scrollIntoView（block/inline 都取 nearest），保证焦点永远不会跑出屏幕；
 *   - 首次进入页面 / 弹层出现时自动聚焦到第一个可聚焦元素；
 *   - 播放页把遥控键翻译成对 <video> 的操作（←/→ ±10s、长按 ±60s、OK 播放/暂停、↑/↓ 音量、返回退出全屏）。
 *
 * 键盘约定（与 Android 壳注入的 KeyEvent 一致）：
 *   ArrowLeft/ArrowRight/ArrowUp/ArrowDown、Enter/Space/NumpadEnter、Escape/Backspace/GoBack、ContextMenu。
 *
 * 本文件是纯逻辑（不依赖 React），组件层见 src/components/tv-focus-root.tsx。
 */

/** 可聚焦元素的统一查询串：与 Lead 约定的约定一致 */
export const TV_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[tabindex]',
  '[data-tv-focusable]',
].join(',');

/**
 * 「模态作用域」容器：打开真实弹窗（抽屉 / 确认框 / 播放器全屏层）时，
 * 方向键只在弹窗内部移动，避免光标跑到弹窗背后的页面上。
 *
 * 绝不能把「横行滚动条」也算进来：顶栏 nav.tv-topbar 与各列表都带 data-tv-scroll /
 * .scrollbar-thin，一旦当成作用域，焦点进了顶栏就再也下不去（2.0.39 实测事故：
 * 电视上只能在导航栏里上下切，下面的卡片、按钮全部选不中）。
 * 只有显式声明的 data-tv-scope 与 role=dialog 才收敛候选集。
 */
export const TV_SCROLL_CONTAINER_SELECTOR = '[data-tv-scope], [role="dialog"]';

export type TvDirection = 'left' | 'right' | 'up' | 'down';

export interface TvRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 元素几何中心（与 DOMRect 解耦，便于单测） */
export function centerOf(rect: TvRect): { x: number; y: number } {
  return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
}

/** 两个矩形在某个轴上的重叠长度（用于判断「同一行 / 同一列」） */
export function overlapLength(a: TvRect, b: TvRect, axis: 'x' | 'y'): number {
  if (axis === 'x') return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  return Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

/**
 * 空间导航打分：给出的候选里挑「沿方向最近、且方向偏离最小」的那个。
 *
 * 打分规则（数值越小越优先）：
 * 1) 候选必须整体位于当前元素沿该方向的半平面内（欧氏距离为负的剔除）；
 * 2) 主轴距离作为主权重；垂直于方向轴的偏离按 8 倍惩罚，保证同列/同行的元素优先；
 * 3) 与当前元素在该方向轴上「有横截面重叠」的候选额外打折，符合遥控器用户的直觉。
 */
export function navigationScore(from: TvRect, to: TvRect, direction: TvDirection): number {
  const a = centerOf(from);
  const b = centerOf(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let primary: number;
  let secondary: number;
  let overlaps: boolean;
  switch (direction) {
    case 'left':
      if (dx >= -1) return Number.POSITIVE_INFINITY;
      primary = -dx;
      secondary = Math.abs(dy);
      overlaps = overlapLength(from, to, 'y') > 0;
      break;
    case 'right':
      if (dx <= 1) return Number.POSITIVE_INFINITY;
      primary = dx;
      secondary = Math.abs(dy);
      overlaps = overlapLength(from, to, 'y') > 0;
      break;
    case 'up':
      if (dy >= -1) return Number.POSITIVE_INFINITY;
      primary = -dy;
      secondary = Math.abs(dx);
      overlaps = overlapLength(from, to, 'x') > 0;
      break;
    case 'down':
    default:
      if (dy <= 1) return Number.POSITIVE_INFINITY;
      primary = dy;
      secondary = Math.abs(dx);
      overlaps = overlapLength(from, to, 'x') > 0;
      break;
  }
  /**
   * 评分：主轴距离权重 1，横向偏离权重 8（四个方向一致）。
   *
   * 历史：权重曾是 4 倍，电视上表现为「光标选到别的行里去」——
   * 搜索框、横幅这类**很宽的长条**，中心点离得远，但和任意一行都有横向重叠，
   * 于是「隔一行」的候选反而比「紧挨着的下一行」得分低。加大横向权重后，
   * 同列/同行的元素稳赢，这也是遥控器用户的实际预期。
   *
   * 2.0.42 曾把左右方向的横向权重单独降到 2.5，想照顾「同一排右侧按钮有 20~80px
   * 垂直偏移」的场景，但方向键的空间直觉是旋转对称的：同一个几何关系旋转 90°
   * 后打分应当一致。2.5 让横向导航对偏离过于宽容——右边一个偏 70px 的按钮
   * 得分 268，却能盖过垂直方向同布局的 576，用户看到的就是「按右跳到别的行」。
   * 现在四个方向统一用 8；同排元素靠 overlap 打折 + aligned 硬条件保证，
   * 不再靠不对称权重作弊。
   *
   * 重叠（同一行/列）再打八折，但不能打折到让偏移大的候选反超。
   */
  const lateral = 8;
  const score = primary + secondary * lateral;
  return overlaps ? score * 0.8 : score;
}

/**
 * 「按上」时不让固定顶栏抢走焦点。
 *
 * 电视顶栏是 position:fixed 的，它的屏幕坐标恒为 y=0，
 * 于是从内容区往上时它总是「主距离最小」的候选，
 * 用户看到的就是「光标忽然飞到最上面」。
 * 判定方式放在这里（而不是在 moveFocus 里过滤候选），
 * 是因为「候选集」还需要用于左右移动，只能按方向评分排除。
 */
export function isInFixedTopBar(el: Element | null, view: Window = window): boolean {
  if (!el) return false;
  const bar = el.closest('.tv-topbar');
  if (!bar) return false;
  try {
    const style = view.getComputedStyle(bar as Element);
    return style.position === 'fixed';
  } catch {
    return true;
  }
}

/** 沿方向轴的距离（用于「最近的那个块」判断；不在半平面内返回 Infinity） */
export function primaryDistance(from: TvRect, to: TvRect, direction: TvDirection): number {
  const a = centerOf(from);
  const b = centerOf(to);
  switch (direction) {
    case 'left':
      return b.x < a.x - 1 ? a.x - b.x : Number.POSITIVE_INFINITY;
    case 'right':
      return b.x > a.x + 1 ? b.x - a.x : Number.POSITIVE_INFINITY;
    case 'up':
      return b.y < a.y - 1 ? a.y - b.y : Number.POSITIVE_INFINITY;
    case 'down':
    default:
      return b.y > a.y + 1 ? b.y - a.y : Number.POSITIVE_INFINITY;
  }
}

/** 垂直于方向轴的偏移量（同一「最近块」里挑最正对的那个） */
export function secondaryOffset(from: TvRect, to: TvRect, direction: TvDirection): number {
  const a = centerOf(from);
  const b = centerOf(to);
  return direction === 'left' || direction === 'right' ? Math.abs(b.y - a.y) : Math.abs(b.x - a.x);
}

/** 在候选集合里挑出该方向上最佳目标；全部不可达时返回 -1 */
export function pickNextByGeometry(
  from: TvRect,
  candidates: readonly TvRect[],
  direction: TvDirection,
  opts: { fromIndex?: number; maxDistance?: number } = {}
): number {
  const maxDistance = opts.maxDistance ?? Number.POSITIVE_INFINITY;
  const vertical = direction === 'up' || direction === 'down';
  /**
   * 两遍挑选：先只认同排/同列的候选，没有才放宽到全部。
   *
   * 电视遥控的直觉是「按右就在这一行里往右走、按下就往下一行走」。
   * 早先只靠打分，垂直偏离只是加分项，于是当前元素右侧没有同排元素时，
   * 光标会被拉去屏幕另一端某个恰好偏右一点的按钮（实测：从卡片行按右，
   * 光标跳到页面顶部「剧集」筛选按钮，页面还顺手滚回顶部）。
   * 这里把「同一行/列」升级成硬条件，只有整行都没有候选时才退化为全局打分。
   */
  const aligned = (a: TvRect, b: TvRect): boolean => {
    const overlap = overlapLength(a, b, vertical ? 'x' : 'y');
    if (overlap > 0) return true;
    const ca = centerOf(a);
    const cb = centerOf(b);
    const delta = vertical ? Math.abs(cb.x - ca.x) : Math.abs(cb.y - ca.y);
    const sizeA = vertical ? a.right - a.left : a.bottom - a.top;
    const sizeB = vertical ? b.right - b.left : b.bottom - b.top;
    const tolerance = Math.max(24, Math.min(sizeA, sizeB) / 2);
    return delta <= tolerance;
  };
  for (const sameLineOnly of [true, false]) {
    let best = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < candidates.length; i++) {
      if (i === opts.fromIndex) continue;
      // 几何上被起点完全盖住的候选（宽长条里嵌着一个按钮）不参与方向导航，
      // 否则站在搜索框上按「下」会被同一条横幅里的兄弟按钮吸走。
      if (isCoveredBy(candidates[i], from)) continue;
      if (sameLineOnly && !aligned(from, candidates[i])) continue;
      const score = navigationScore(from, candidates[i], direction);
      if (!Number.isFinite(score)) continue;
      /**
       * maxDistance 约束的是「沿按键方向的主轴距离」，不是带横向偏离惩罚的打分。
       * 2.0.42 曾写成 score <= maxDistance：一个主距只有 120px 的候选，
       * 会因偏离 120px 被算成 420 分而超过 200 的上限被排除；反倒是主距 600px、
       * 偏离 60px 的候选得 750 分同样超限——结果是两遍都返回 -1，按键被吞；
       * 或者更糟：只留下远端那个对齐稍好的候选，光标「飞」到屏幕另一头。
       * 用 primaryDistance 判定上限、用 score 在同限内择优，让「远近」和「正对」各司其职。
       */
      const primary = primaryDistance(from, candidates[i], direction);
      if (primary > maxDistance) continue;
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

/**
 * a 是否被 b 基本包住（面积重叠超过 a 的 80%）。
 * 用于排除「同一个视觉块里的兄弟元素」：搜索框外框 vs 输入框、横幅 vs 横幅里的按钮。
 */
export function isCoveredBy(a: TvRect, b: TvRect): boolean {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  const area = (a.right - a.left) * (a.bottom - a.top);
  if (area <= 0) return false;
  return (w * h) / area >= 0.8;
}

/**
 * 兜底：几何上找不到邻居时的「线性顺序」跳转。
 * 例：最后一列按右 → 若无同行元素，退回到下一个元素本身（避免遥控器「按了没反应」）。
 */
export function fallbackLinearIndex(
  current: number,
  total: number,
  direction: TvDirection
): number {
  if (total <= 0) return -1;
  if (direction === 'right' || direction === 'down') return current + 1 < total ? current + 1 : -1;
  return current - 1 >= 0 ? current - 1 : -1;
}

// ———————————————————— 环境与元素发现 ————————————————————

declare global {
  interface Window {
    /** 壳（WebView preload / addJavascriptInterface）注入的标记，见 docs/contracts.md §6 */
    __SHELL_IN_WEBVIEW__?: boolean;
    __SHELL_PLATFORM__?: string;
    /** 页面栈深度：判断「返回键是否还有上一页」 */
    __TV_PAGE_STACK__?: number;
  }
}

/** 是否 TV 运行环境：壳 platform=androidtv，或 UA 含电视标记（浏览器里手动加 ?tv=1 也可预览） */
export function isTvEnv(win: Window = window): boolean {
  try {
    if (win.__SHELL_PLATFORM__ === 'androidtv') return true;
    /**
     * 「电视端专用界面」开关的持久化标记（layout.tsx 在首屏脚本里写入，
     * 同时还会落 sessionStorage，所以 URL 丢掉 ?tv=1 之后它依然是 true）。
     *
     * 必须认它：TvFocusRoot 用 isTvEnv() 决定要不要装焦点层，而 layout.tsx 只凭
     * __PCR_TV_UI__ 就给 html 加 tv-mode。两边判据不一致时会出现「半个电视模式」——
     * 实测 2026-12-13：手机端开过电视界面后刷新到 /music（没有 ?tv=1），
     * tv-mode 在、字号已放大到 18px，但 #libretv-tv-focus-style 没注入，
     * 于是既没有焦点环、方向键也不导航，整页看起来像电视版却完全没法遥控操作。
     */
    if ((win as unknown as { __PCR_TV_UI__?: boolean }).__PCR_TV_UI__ === true) return true;
    const search = win.location?.search ?? '';
    if (/[?&]tv=1(&|$)/.test(search)) return true;
    const ua = (win.navigator?.userAgent ?? '').toLowerCase();
    return /android tv|dtv|bravia|googletv|libretvplustv|aft[a-z]{2}/.test(ua);
  } catch {
    return false;
  }
}

/** 元素是否真的可以被遥控器选中：排除隐藏 / 禁用 / 不可见 / 离屏的各种情况 */
export function isFocusable(el: Element | null | undefined): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('disabled')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.getAttribute('tabindex') === '-1') return false;
  const inert = (el as HTMLElement & { inert?: boolean }).inert;
  if (inert) return false;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
  const rect = el.getBoundingClientRect();
  // 尺寸为 0 的元素（sr-only 之外大多不可见）不参与导航
  if (rect.width < 2 || rect.height < 2) return false;
  return true;
}

/**
 * 元素是否「当前可见」：祖先链里不能被 display:none / visibility:hidden 挡住，
 * 也不能被完全滚出可视区（弹层关闭后仍留在 DOM 里的节点必须排除）。
 */
export function isVisibleInViewport(el: HTMLElement, view: Window): boolean {
  if (!el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.bottom <= 0 || rect.right <= 0) return false;
  if (rect.top >= view.innerHeight || rect.left >= view.innerWidth) return false;
  // 被 display:none 的祖先隐藏时 rect 全为 0
  if (rect.width === 0 && rect.height === 0) return false;
  return true;
}

/** 元素是否「已经排布在页面里」——不检查是否被滚动位置挡在视口外 */
export function isRenderedInDocument(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  // 祖先 display:none 时 rect 全为 0（尺寸判断 isFocusable 已做过，这里再兜一层）
  if (rect.width === 0 && rect.height === 0) return false;
  return true;
}

/**
 * 收集当前页面上所有可参与遥控导航的元素（文档顺序，天然对应「阅读顺序」）。
 *
 * opts.includeOffscreen=true 时把「滚一下就能看到」的元素也算进来。
 * 默认只收当前可视区内的元素，这是「列表底部/首屏底部按下再也没反应」的病根：
 * 首屏外的下一行卡片根本不在候选集里，几何导航只能返回 -1，按键被吞。
 */
export function collectFocusables(
  root: ParentNode,
  view: Window = window,
  opts: { includeOffscreen?: boolean } = {}
): HTMLElement[] {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>(TV_FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (!isFocusable(el)) return false;
    return opts.includeOffscreen ? isRenderedInDocument(el) : isVisibleInViewport(el, view);
  });
}

/** 读取单个元素的几何矩形 */
export function rectOf(el: HTMLElement): TvRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/** 读取元素的几何矩形（供几何导航使用） */
export function rectsOf(elements: readonly HTMLElement[]): TvRect[] {
  return elements.map((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  });
}

// ———————————————————— 焦点环样式 ————————————————————

/** TV 焦点环：注入一段 CSS，用 outline 而非 ring，避免改变布局引起列表抖动 */
export const TV_FOCUS_CSS = `
/* ———— PCR · TV 焦点环 ———— */
html.tv-mode {
  /* 电视观看距离 3m：正文整体放大一档，避免看不清 */
  font-size: 18px;
  scroll-behavior: smooth;
}
html.tv-mode ::-webkit-scrollbar { width: 8px; height: 8px; }
html.tv-mode body { overflow-x: hidden; }

/* 所有可聚焦元素：去掉浏览器默认虚线，统一用发光描边 */
html.tv-mode :is(a, button, input, select, textarea, [tabindex], [data-tv-focusable]):focus {
  outline: none;
  /* 焦点环：冷白描边 + 香槟金辉光，与播放器/音乐页同一套强调体系 */
  box-shadow: 0 0 0 3px rgba(232, 238, 248, 0.92), 0 0 24px 4px rgba(200, 169, 106, 0.42);
  border-radius: 8px;
  position: relative;
  z-index: 2;
  /* 电视上没有 hover，焦点态即「悬停态」：微微放大以强化位置感 */
  transform: scale(1.035);
  transition: transform 160ms cubic-bezier(0.22, 0.61, 0.36, 1), box-shadow 160ms ease-out;
}
html.tv-mode :is(a, button, [data-tv-focusable]) { transition: transform 160ms cubic-bezier(0.22, 0.61, 0.36, 1), box-shadow 160ms ease-out; }
html.tv-mode :is(a, button, [data-tv-focusable]):focus-visible {
  box-shadow: 0 0 0 3px rgba(200, 169, 106, 0.95), 0 0 26px 6px rgba(200, 169, 106, 0.35);
}
/* 播放器内的控制按钮不放大，避免遮住画面 */
html.tv-mode .art-video-player :focus { transform: none; }

/* 大屏排版：限制内容宽度、放大间距，4K 电视上也不会显得稀碎 */
html.tv-mode .max-w-6xl { max-width: 88rem; }
html.tv-mode .tv-page { padding-left: 2.5rem; padding-right: 2.5rem; }
html.tv-mode .tv-card-grid {
  display: grid;
  /* 电视宽屏下卡片更多列、更大封面 */
  grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
  gap: 1rem;
}
@media (min-width: 1600px) {
  html.tv-mode .tv-card-grid { grid-template-columns: repeat(auto-fill, minmax(16.5rem, 1fr)); gap: 1.25rem; }
}
/* 三端卡片统一质感：圆角 + 极低强度渐变底 + 克制阴影（与番剧/首页卡片同一语言） */
html.tv-mode .tv-card-grid > *,
html.tv-mode .episode-grid button {
  border-radius: 0.75rem;
  border-color: rgba(232, 238, 248, 0.14);
}
html.tv-mode .tv-scroll-row {
  display: flex;
  gap: 1rem;
  overflow-x: auto;
  scroll-padding-inline: 2.5rem;
  padding-bottom: 0.5rem;
  scroll-snap-type: x proximity;
}
html.tv-mode .tv-scroll-row > * { scroll-snap-align: start; flex: 0 0 auto; }

/* 听歌页：左侧歌单 + 右侧常显歌词，电视上人人可见 */
html.tv-mode .tv-music-stage { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: 2rem; }

/* 遥控提示条：首次进入时显示 6 秒 */
.tv-remote-hint {
  position: fixed; left: 50%; bottom: 2rem; transform: translateX(-50%);
  z-index: 90; display: flex; gap: 1.25rem; align-items: center;
  padding: 0.75rem 1.5rem; border-radius: 9999px;
  background: rgba(11, 16, 26, 0.92); color: #e6f2ff; font-size: 1rem;
  border: 1px solid rgba(200, 169, 106, 0.28); box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5);
  animation: tv-hint-in 240ms ease-out;
}
.tv-remote-hint kbd {
  display: inline-block; min-width: 1.75rem; padding: 0.1rem 0.45rem; margin-right: 0.35rem;
  border-radius: 0.375rem; background: #16202e; border: 1px solid #223045;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; text-align: center;
}
@keyframes tv-hint-in { from { opacity: 0; transform: translate(-50%, 12px); } to { opacity: 1; transform: translate(-50%, 0); } }

/* 播放页 TV 模式：返回键提示浮层 */
.tv-player-osd {
  position: fixed; left: 50%; top: 12%; transform: translateX(-50%);
  padding: 0.6rem 1.4rem; border-radius: 9999px; background: rgba(0, 0, 0, 0.72);
  color: #fff; font-size: 1.15rem; z-index: 60; pointer-events: none;
}


/* ———— TV 顶部导航条（由 tv-focus-root 渲染） ———— */
html.tv-mode body { padding-top: var(--tv-topbar-h, 0px); }
html.tv-mode:has(.tv-topbar) body { padding-top: 4.75rem; }
.tv-topbar {
  position: fixed; inset: 0 0 auto 0; z-index: 70; display: flex; align-items: center; gap: 0.5rem;
  height: 4.25rem; padding: 0 2.5rem;
  background: linear-gradient(180deg, rgba(11, 16, 26, 0.96), rgba(11, 16, 26, 0.72));
  backdrop-filter: blur(12px); border-bottom: 1px solid rgba(232, 238, 248, 0.12);
}
.tv-topbar-logo { width: 2rem; height: 2rem; border-radius: 0.5rem; margin-right: 0.75rem; }
.tv-topbar-item {
  padding: 0.6rem 1.4rem; border-radius: 9999px; font-size: 1.15rem; color: #98a4b8;
  background: transparent; border: 1px solid transparent; transition: color 120ms ease, background-color 120ms ease;
}
.tv-topbar-item-active { color: #f4f7fb; background: rgba(200, 169, 106, 0.16); border-color: rgba(200, 169, 106, 0.42); }
.tv-topbar-item-ghost { margin-left: auto; }
/* 已经用 TV 导航条替代页面顶栏的页面：隐藏原 header，避免双导航。
   tv-shell 由 tv-focus-root 在挂载 TV 顶栏时加到 <html> 上（此前只有 CSS 没人加，导致电视上
   出现「顶部导航条 + 页面 header」两条导航）。 */
html.tv-mode.tv-shell header, html.tv-mode .tv-hide-on-tv { display: none !important; }
/* 播放页/设备页等自带头部的场合允许覆盖：给需要保留自身 header 的容器加 .tv-keep-header */
html.tv-mode.tv-shell .tv-keep-header header { display: flex !important; }

/* 片库卡片 / 详情弹层在 TV 上放大 */
html.tv-mode .detail-modal-panel { max-width: 64rem; }
html.tv-mode .episode-grid button { min-width: 3.25rem; min-height: 3rem; font-size: 1.05rem; }



`;

/** 注入 TV 样式与根节点类名（幂等） */
export function installTvStyles(doc: Document): () => void {
  const id = 'libretv-tv-focus-style';
  if (!doc.getElementById(id)) {
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = TV_FOCUS_CSS;
    doc.head.appendChild(style);
  }
  doc.documentElement.classList.add('tv-mode', 'dark');
  return () => {
    doc.getElementById(id)?.remove();
    doc.documentElement.classList.remove('tv-mode');
  };
}

// ———————————————————— 播放器遥控映射 ————————————————————

/** 方向键默认步进（秒）：短按 10s、长按 60s */
export const TV_SEEK_STEP = 10;
export const TV_SEEK_STEP_LONG = 60;
/** 长按判定阈值（ms）：超过即视为长按（遥控器按住不放） */
export const TV_LONG_PRESS_MS = 600;
/** 连按加速窗口：同一方向在此窗口内继续按，步进累加（10s→20s→30s…） */
export const TV_SEEK_COMBO_MS = 900;

export interface TvSeekPlan {
  /** 目标时间（秒），已按 [0, duration] 夹紧 */
  target: number;
  /** 实际前进/后退的秒数（带符号） */
  delta: number;
}

/** 计算快进/快退目标位置：夹紧到 [0, duration]，无 duration 时不做上界限制 */
export function planSeek(
  current: number,
  duration: number,
  direction: -1 | 1,
  step: number = TV_SEEK_STEP
): TvSeekPlan {
  const base = Number.isFinite(current) && current > 0 ? current : 0;
  const raw = base + direction * Math.max(1, step);
  const upper = Number.isFinite(duration) && duration > 0 ? duration : Number.POSITIVE_INFINITY;
  const target = Math.min(upper, Math.max(0, raw));
  return { target, delta: target - base };
}

export type TvPlaybackAction =
  | { kind: 'seek'; step: number }
  | { kind: 'toggle' }
  | { kind: 'volume'; delta: number }
  | { kind: 'seekPercent'; percent: number }
  | { kind: 'exit' };

/** 播放页按键 → 动作的纯映射（便于单测，DOM 事件处理只负责查表） */
export function mapPlaybackKey(
  key: string,
  opts: { longPress?: boolean; shift?: boolean } = {}
): TvPlaybackAction | null {
  const step = opts.longPress ? TV_SEEK_STEP_LONG : TV_SEEK_STEP;
  switch (key) {
    case 'ArrowLeft':
      // Shift+←/→：一次 60s（与长按等价，方便某些遥控器不支持长按）
      return { kind: 'seek', step: -(opts.shift ? TV_SEEK_STEP_LONG : step) };
    case 'ArrowRight':
      return { kind: 'seek', step: opts.shift ? TV_SEEK_STEP_LONG : step };
    case 'ArrowUp':
      return { kind: 'volume', delta: 0.05 };
    case 'ArrowDown':
      return { kind: 'volume', delta: -0.05 };
    case 'Enter':
    case 'NumpadEnter':
    case ' ':
      return { kind: 'toggle' };
    case 'Escape':
    case 'Backspace':
    case 'GoBack':
    case 'BrowserBack':
      return { kind: 'exit' };
    // 媒体键（部分遥控器有独立的播放/暂停键）
    case 'MediaPlayPause':
    case 'MediaPlay':
    case 'MediaPause':
      return { kind: 'toggle' };
    default: {
      // 数字键：输入 0-9 跳到片长的十分位（1=10%、5=50%、9=90%）+ 0=开头。
      // 电视遥控器没有进度条可拖动，这是最自然的"跳转"方式；
      // 配合 OSD 提示（「跳到 50%」）用户能确认落点。
      const digit = /^(?:Digit|Numpad)([0-9])$/.exec(key);
      if (digit) return { kind: 'seekPercent', percent: Number(digit[1]) / 10 };
      return null;
    }
  }
}

/** 秒数 → 遥控 OSD 文案（>1 小时带小时位） */
export function formatSeekHint(seconds: number): string {
  const s = Math.abs(Math.round(seconds));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** 连按累加：同一个方向在窗口内继续按时翻倍步进（10 → 20 → 30 …，上限 60s） */
export function accumulateSeekStep(
  previous: { direction: -1 | 1; step: number; at: number } | null,
  direction: -1 | 1,
  now: number
): { step: number; repeat: number } {
  if (previous && previous.direction === direction && now - previous.at <= TV_SEEK_COMBO_MS) {
    const repeat = Math.round(previous.step / TV_SEEK_STEP) + 1;
    return { step: Math.min(TV_SEEK_STEP_LONG, TV_SEEK_STEP * repeat), repeat };
  }
  return { step: TV_SEEK_STEP, repeat: 1 };
}

// ———————————————————— 滚动与首屏聚焦 ————————————————————

/** 把元素滚进可视区：优先滚动最近的横向/纵向滚动容器，避免整页跳动 */
export function scrollIntoViewComfortably(el: HTMLElement, view: Window = window): void {
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'auto' });
    // 顶部吸顶导航会盖住滚到最上方的元素：再补一次带偏移的滚动
    const rect = el.getBoundingClientRect();
    const headerOffset = 72;
    if (rect.top < headerOffset && view.scrollY > 0) {
      view.scrollBy({ top: rect.top - headerOffset, behavior: 'auto' });
    }
  } catch {
    el.scrollIntoView();
  }
}

/** 首屏 / 弹层出现后聚焦第一个可聚焦元素；已有焦点时不动（避免打断用户） */
export function focusFirstAvailable(
  doc: Document = document,
  opts: { force?: boolean; sinceFocusMovedAt?: number; now?: number } = {}
): HTMLElement | null {
  const active = doc.activeElement as HTMLElement | null;
  if (!opts.force && active && active !== doc.body && isFocusable(active)) {
    // 焦点还在页面上：如果用户刚刚（800ms 内）自己移过焦点，不要抢回去
    if (opts.sinceFocusMovedAt != null && (opts.now ?? Date.now()) - opts.sinceFocusMovedAt < 800) return active;
    return active;
  }
  const list = collectFocusables(doc, doc.defaultView ?? window);
  if (list.length === 0) return null;
  // 优先首页主搜索框 / 明确标记为首选焦点的元素
  const preferred =
    list.find((el) => el.hasAttribute('data-tv-autofocus')) ?? list.find((el) => el.tagName === 'INPUT' || el.tagName === 'BUTTON') ?? list[0];
  try {
    preferred.focus({ preventScroll: true });
    scrollIntoViewComfortably(preferred, doc.defaultView ?? window);
  } catch {
    // 极少数元素 focus() 会抛（被 inert 祖先包裹等），忽略即可
  }
  return preferred;
}

// ———————————————————— 返回键路由 ————————————————————

export interface TvBackStep {
  /** 层级越大越先被返回键消费：弹层 100 > 抽屉 90 > 播放器全屏 80 > 页面 10 */
  priority: number;
  /** 返回 true 表示已经消费了这次返回，不再往下一层传递 */
  handler: () => boolean | void;
}

export interface TvBackHandle { dispose(): void }

/** 返回键处理器栈：按 priority 由大到小依次尝试，全部返回 false 时交给壳（退出页面/应用） */
export function createBackRouter() {
  const steps: Array<{ step: TvBackStep; seq: number }> = [];
  let seq = 0;
  const register = (step: TvBackStep): TvBackHandle => {
    const entry = { step, seq: seq++ };
    steps.push(entry);
    return {
      dispose() {
        const i = steps.indexOf(entry);
        if (i >= 0) steps.splice(i, 1);
      },
    };
  };
  const run = (): boolean => {
    const ordered = [...steps].sort((a, b) => b.step.priority - a.step.priority || b.seq - a.seq);
    for (const entry of ordered) {
      try {
        if (entry.step.handler()) return true;
      } catch {
        // 单个处理器异常不能吞掉返回键
      }
    }
    return false;
  };
  const size = () => steps.length;
  return { register, run, size };
}

// ———————————————————— 按键归类 ————————————————————

export type TvKeyEventLike = { key: string; shiftKey?: boolean; repeat?: boolean };

/** 遥控器按键分类：区分方向 / 确认 / 返回 / 菜单 / 其余 */
export function classifyTvKey(e: TvKeyEventLike): 'left' | 'right' | 'up' | 'down' | 'ok' | 'back' | 'menu' | 'other' {
  switch (e.key) {
    case 'ArrowLeft': return 'left';
    case 'ArrowRight': return 'right';
    case 'ArrowUp': return 'up';
    case 'ArrowDown': return 'down';
    case 'Enter':
    case 'NumpadEnter':
    case ' ': return 'ok';
    case 'Escape':
    case 'Backspace':
    case 'GoBack':
    case 'BrowserBack': return 'back';
    case 'ContextMenu':
    case 'Menu': return 'menu';
    default: return 'other';
  }
}

/** 方向键在「块级容器」内的处理结果：内部移动 / 无需处理（交给空间导航） */
export function shouldHandleInsideBlock(
  block: { axis: 'x' | 'y' } | null,
  kind: 'left' | 'right' | 'up' | 'down'
): boolean {
  if (!block) return false;
  if (block.axis === 'x') return kind === 'left' || kind === 'right';
  return kind === 'up' || kind === 'down';
}

// ———————————————————— DOM 运行时（浏览器 / WebView 内执行，SSR 安全） ————————————————————

export interface TvRuntimeOptions {
  /** 壳私有能力：window.LtvTv 提供原生 Toast / 壳设置入口（不存在时静默降级） */
  doc?: Document;
  win?: Window;
}

export interface TvRuntimeHandle {
  dispose(): void;
  /** 主动把焦点恢复到第一个可聚焦元素 */
  refocus(): void;
  /** 手动触发一次方向导航（供测试 / 调试） */
  navigate(direction: TvDirection): boolean;
}

type LtvTvBridge = { showToast?: (text: string) => void; openSettings?: () => void };

function nativeToast(win: Window, text: string): void {
  const bridge = (win as Window & { LtvTv?: LtvTvBridge }).LtvTv;
  try {
    if (bridge && typeof bridge.showToast === 'function') {
      bridge.showToast(text);
      return;
    }
  } catch {
    // 壳通道异常时退回页面内提示
  }
  showPageOsd(text);
}

let osdTimer: ReturnType<typeof setTimeout> | null = null;
/** 页面内 OSD（播放页 seek 提示 / 通用提示） */
export function showPageOsd(text: string, doc: Document = document): void {
  if (!text) return;
  let el = doc.getElementById('tv-osd');
  if (!el) {
    el = doc.createElement('div');
    el.id = 'tv-osd';
    el.className = 'tv-player-osd';
    doc.body.appendChild(el);
  }
  el.textContent = text;
  if (osdTimer) clearTimeout(osdTimer);
  osdTimer = setTimeout(() => {
    el?.remove();
    el = null;
  }, 1400);
}

/** 播放页：找到当前播放中的 <video>（Artplayer / 普通 video 元素通用） */
export function findActiveVideo(doc: Document = document): HTMLVideoElement | null {
  const videos = Array.from(doc.querySelectorAll('video'));
  if (videos.length === 0) return null;
  // 优先正在播放的，其次有 src 的（未播放时 currentTime=0 也算）
  const playing = videos.find((v) => !v.paused && v.readyState > 0);
  if (playing) return playing;
  return videos.find((v) => v.currentSrc || v.src) ?? videos[0];
}

export interface TvVideoControlResult {
  /** 是否消费了这次按键（消费后调用方必须 preventDefault） */
  handled: boolean;
  /** 给用户的提示文案（可选） */
  hint?: string;
}

/**
 * 播放器按键处理：把遥控器按键翻译成对 <video> 的操作。
 * 不依赖 Artplayer 内部 API，因此对普通 video / hls.js / mpegts.js 都有效。
 */
export function controlVideoByKey(
  video: HTMLVideoElement | null,
  key: string,
  opts: { longPress?: boolean; shift?: boolean; now?: number } = {}
): TvVideoControlResult {
  const action = mapPlaybackKey(key, opts);
  if (!action) return { handled: false };
  if (!video) return { handled: key === 'Escape' ? false : true };
  switch (action.kind) {
    case 'seek': {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const plan = planSeek(video.currentTime, duration, action.step < 0 ? -1 : 1, Math.abs(action.step));
      try {
        video.currentTime = plan.target;
      } catch {
        return { handled: true, hint: '当前视频暂不支持拖动' };
      }
      const sign = plan.delta < 0 ? '◀' : '▶';
      return {
        handled: true,
        hint: `${sign} ${Math.abs(Math.round(action.step))} 秒 · ${formatSeekHint(plan.target)}`,
      };
    }
    case 'toggle':
      if (video.paused) {
        void video.play().catch(() => {});
        return { handled: true, hint: '播放' };
      }
      video.pause();
      return { handled: true, hint: '暂停' };
    case 'volume': {
      const next = Math.min(1, Math.max(0, video.volume + action.delta));
      video.volume = next;
      video.muted = next === 0;
      return { handled: true, hint: `音量 ${Math.round(next * 100)}%` };
    }
    case 'seekPercent': {
      // 数字键跳转：按片长百分比定位（电视上没有进度条可拖，这是最直观的跳法）
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (duration <= 0) return { handled: true, hint: '视频还未就绪' };
      const target = Math.min(duration - 1, Math.max(0, duration * action.percent));
      try {
        video.currentTime = target;
      } catch {
        return { handled: true, hint: '当前视频暂不支持拖动' };
      }
      const pct = Math.round(action.percent * 100);
      return { handled: true, hint: pct === 0 ? '回到开头' : `跳到 ${pct}% · ${formatSeekHint(target)}` };
    }
    case 'exit': {
      // 播放器全屏 → 先退出全屏（交给页面/浏览器处理），浏览器全屏 API 失败时静默
      const doc = video.ownerDocument;
      if (doc.fullscreenElement) {
        void doc.exitFullscreen().catch(() => {});
        return { handled: true, hint: '退出全屏' };
      }
      return { handled: false };
    }
    default:
      return { handled: false };
  }
}

/**
 * 挂载 TV 焦点层（只在 TV 环境调用）。返回句柄用于卸载。
 * 关键行为：
 * 1) 方向键在可见可聚焦元素间做几何导航，找不到邻居时沿文档顺序兜底；
 * 2) 每次移动焦点后自动 scrollIntoView；
 * 3) 播放页（存在 <video> 且页面无其它可聚焦控件或按了方向键时）优先走播放器语义；
 * 4) 返回键：先走注册的返回栈（弹层 → 抽屉 → 页面），再交给壳（onTvBack 返回 false 时壳退出）。
 */
export function installTvFocus(opts: TvRuntimeOptions = {}): TvRuntimeHandle {
  const win = opts.win ?? (typeof window !== 'undefined' ? window : (null as unknown as Window));
  const doc = opts.doc ?? win?.document;
  if (!win || !doc || !doc.body) {
    return { dispose() {}, refocus() {}, navigate: () => false };
  }
  const restoreStyles = installTvStyles(doc);
  // 电视端专用界面：壳（或 ?tv=1）显式要求时再加 tv-mode 粗粒度样式，
  // 之前只加 tv-focus-ready，导致 isTvEnv 为真但整套大屏样式从没生效过。
  const tvFlag = (win as unknown as { __PCR_TV_UI__?: boolean }).__PCR_TV_UI__ === true;
  if (win.__SHELL_PLATFORM__ === 'androidtv' || tvFlag) {
    doc.documentElement.classList.add('tv-mode');
  }
  doc.documentElement.classList.add('tv-focus-ready');
  const backRouter = createBackRouter();
  let lastSeek = { direction: -1 as -1 | 1, step: TV_SEEK_STEP, at: 0 };
  const keyDownAt: Record<string, number> = {};
  let disposed = false;

  const focusablesNow = () => collectFocusables(doc, win);
  /** 完整候选集（含滚出可视区的元素），仅在可见候选里找不到目标时作为第二遍使用 */
  const focusablesExpanded = () => collectFocusables(doc, win, { includeOffscreen: true });

  /**
   * 统一的「把焦点移过去」：除了 focus()，还要保证元素真的滚进可视区。
   *
   * 列表类页面在电视上最容易踩的坑就是「选得到但看不见」：
   * 焦点确实移到了下面第 20 行，页面却纹丝不动，用户以为选不上。
   * 这里分三步兜底：scrollIntoView（带顶栏偏移）→ 祖先滚动容器检查 →
   * 滚动后仍不可见则再补一次平滑滚动。
   */
  const focusTo = (el: HTMLElement, reason: 'key' | 'auto') => {
    try {
      el.focus({ preventScroll: true });
    } catch {
      return;
    }
    scrollIntoViewComfortably(el, win);
    // 有些滚动容器（直播频道列表、搜索下拉）自带 overflow，scrollIntoView 只动它们不动页面；
    // 再逐层检查一次，把每一层里不可见的祖先滚到位。
    let node: HTMLElement | null = el.parentElement;
    while (node) {
      const style = win.getComputedStyle(node);
      const scrollable = /(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflow);
      if (scrollable && node.scrollHeight > node.clientHeight + 2) {
        const nr = node.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (er.top < nr.top || er.bottom > nr.bottom) {
          node.scrollTop += er.top - nr.top - (nr.height - er.height) / 2;
        }
      }
      node = node.parentElement;
    }
    // 最后再确认一次：元素若仍在可视区外（被固定层挤下去等），补一次滚动
    if (reason === 'key' && !isVisibleInViewport(el, win)) {
      try {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
      } catch {
        /* 忽略 */
      }
    }
  };

  /** 以指定元素为起点移动焦点（输入框 blur 之后起点会变，需显式传入） */
  const moveFocusFrom = (from: HTMLElement, kind: 'left' | 'right' | 'up' | 'down'): boolean => {
    const list = focusablesNow().filter((el) => el !== from);
    const rect = rectOf(from);
    const next = pickNextByGeometry(rect, rectsOf(list), kind, {});
    if (next >= 0) {
      focusTo(list[next], 'key');
      return true;
    }
    // 可见候选里没有目标（输入框贴着首屏底部时很常见）→ 第二遍带上首屏外的元素
    const expanded = focusablesExpanded().filter((el) => el !== from);
    const picked = pickNextByGeometry(rect, rectsOf(expanded), kind, {});
    if (picked >= 0) {
      focusTo(expanded[picked], 'key');
      return true;
    }
    const idx = fallbackLinearIndex(0, list.length, kind);
    if (idx < 0 || idx >= list.length) return true;
    focusTo(list[idx], 'key');
    return true;
  };

  /**
   * 焦点作用域收敛：弹层（设置抽屉、搜索下拉、确认框）打开时，
   * 候选只取该弹层里的元素。
   */
  const scopeOf = (el: HTMLElement | null): HTMLElement | null => {
    let node: HTMLElement | null = el;
    while (node && node !== doc.body) {
      if (node.matches && node.matches(TV_SCROLL_CONTAINER_SELECTOR)) return node;
      node = node.parentElement;
    }
    return null;
  };

  const moveFocus = (kind: 'left' | 'right' | 'up' | 'down'): boolean => {
    /**
     * 候选集只取「已排布的全部元素」，不分可见/不可见两套。
     *
     * 以前只用可视区内的元素，于是首屏底部的下一行卡片根本不在候选里，
     * 按下方向键时几何导航返回 -1、按键被吞、页面也不滚。
     * 现在把滚出视口的元素也算进来，选中后由 focusTo 负责它滚进可视区。
     *
     * 关键：全程只用这一套集合。中途在「可见集」和「完整集」之间切换，
     * 会让同一个按键算出不同结果，表现为光标忽上忽下乱跳。
     */
    const all = focusablesExpanded();
    if (all.length === 0) return false;
    /**
     * 只有「焦点确实在弹层里」时才收敛候选集。
     * 不能拿 focusablesScoped() 与全量比大小——那个条件恒真，会把首屏外的元素悄悄剔除。
     */
    const activeEl = doc.activeElement as HTMLElement | null;
    const scopeEl = activeEl ? scopeOf(activeEl) : null;
    let list = all;
    if (scopeEl) {
      const inner = all.filter((el) => scopeEl.contains(el));
      if (inner.length > 0) list = inner;
    }
    // 「按上」时不让固定顶栏抢走焦点：用户从内容区往上是要回上一行内容。
    if (kind === 'up') {
      const onBar = activeEl ? isInFixedTopBar(activeEl, win) : false;
      if (!onBar) {
        const noBar = list.filter((el) => !isInFixedTopBar(el, win));
        if (noBar.length > 0) list = noBar;
      }
    }
    const active = doc.activeElement as HTMLElement | null;
    let index = active ? list.indexOf(active) : -1;
    if (index < 0 && list !== all) {
      list = all;
      index = list.indexOf(active as HTMLElement);
    }
    if (index < 0 || !active) {
      focusFirstAvailable(doc, { force: true });
      return true;
    }
    const rects = rectsOf(list);
    /**
     * 直接取几何上「同排/同列最近」的那个。
     *
     * 这里原来还有一段「最近块」启发式：先算全局最近距离 nearestD，
     * 若最优解的主距超过它的 2.2 倍就只在 1.8 倍范围内按垂直偏移重选。
     * 但 nearestD 会被同一张卡片里的兄弟节点（焦点环、角标、绝对定位层）拉到几像素，
     * 于是 limit 塜缩成个位数，最后选中的是「刚好偏右 2px、却在屏幕另一头」的元素
     * —— 用户看到的正是「按右跳到顶栏/别的行」。
     * 同排优先已经在 pickNextByGeometry 里用两遍挑解决了，这段只会帮倒忙。
     */
    const next = pickNextByGeometry(rects[index], rects, kind, { fromIndex: index });
    if (next >= 0) {
      focusTo(list[next], 'key');
      return true;
    }
    // 几何上没有邻居时沿文档顺序兜底，但兜底目标也必须真的朝这个方向移动。
    const fallback = fallbackLinearIndex(index, list.length, kind);
    if (fallback >= 0 && Number.isFinite(primaryDistance(rects[index], rects[fallback], kind))) {
      focusTo(list[fallback], 'key');
      return true;
    }
    /**
     * 真的没有下一个了：吃掉这个按键，焦点原地不动。
     * 绝不能 return false —— 那样浏览器会接着执行默认的 Tab 焦点移动，
     * 方向完全不可控，用户看到的就是「按右却选到上面去了」。
     */
    return true;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (disposed) return;
    const kind = classifyTvKey({ key: event.key, shiftKey: event.shiftKey, repeat: event.repeat });
    const target = event.target as HTMLElement | null;
    /**
     * 输入框内：OK 交给系统输入法（Android TV / 各电视自带输入法都要靠原生焦点），
     * 方向键则「先脱离输入框、再按方向正常移动」。
     *
     * 以前这里是「输入框内一律 return」，结果电视上光标一旦落到搜索框就再也出不来，
     * 只能按返回键先退出搜索框——这正是用户反馈的「搜索框选中以后无法移动」。
     */
    const typing =
      target != null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

    if (kind === 'back') {
      if (typing) {
        (target as HTMLInputElement).blur();
        event.preventDefault();
        return;
      }
      const consumed = backRouter.run();
      // 交给页面逻辑（脚本自己的返回处理）不受影响；防止浏览器默认后退
      event.preventDefault();
      if (!consumed) {
        // 页面栈还有上一页 → 浏览器后退；否则交给壳（TV 壳在 onTvBack=false 时退出应用）
        emitTvBackFallback();
      }
      return;
    }

    if (kind === 'ok') {
      // 播放页且焦点不在控件上时，OK 由下面播放器分支处理；其余情况统一“激活当前焦点元素”
      if (!typing) {
        const res = activateFocused(doc);
        if (res.handled && res.via === 'click') {
          if (res.label) showPageOsd(res.label, doc);
          event.preventDefault();
          return;
        }
        if (res.handled) {
          event.preventDefault();
          return;
        }
      } else {
        // 输入框里按 OK：不拦，让系统输入法弹出（编辑态由原生焦点管理）
        return;
      }
    }

    if (kind === 'menu') {
      if (target) {
        target.dispatchEvent(new CustomEvent('tv-menu', { bubbles: true }));
      }
      event.preventDefault();
      return;
    }

    // 播放页：存在播放中的 video 时方向键/OK 走播放器语义（用户在全屏看片时最需要的就是这种手感）
    const video = findActiveVideo(doc);
    const playerActive = isPlayerFocused(video, doc, target);
    // 注意：只有左/右/OK 走播放器语义；上/下键永远用于在页面控件之间移动（选集、切源、返回首页），
  // 否则遥控器上下只能在播放器里"音量"，无法离开播放页——这是电视上最容易踩的坑。
  if (video && playerActive && (kind === 'left' || kind === 'right' || kind === 'ok')) {
      if (typing) return;
      const now = Date.now();
      let longPress = false;
      if (kind === 'left' || kind === 'right') {
        const dir: -1 | 1 = kind === 'left' ? -1 : 1;
        const pressedAt = keyDownAt[event.key];
        longPress = pressedAt != null && now - pressedAt >= TV_LONG_PRESS_MS;
        if (!longPress && event.repeat) longPress = true;
        const acc = accumulateSeekStep(
          lastSeek.direction === dir ? lastSeek : null,
          dir,
          now
        );
        lastSeek = { direction: dir, step: acc.step, at: now };
        const result = controlVideoByKey(video, event.key, {
          longPress: longPress || acc.repeat > 1,
          shift: event.shiftKey,
        });
        if (result.handled) {
          if (result.hint) showPageOsd(result.hint, doc);
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      } else if (kind === 'ok') {
        // 焦点在真实控件上时，OK 交给控件（按钮点击/链接跳转）；否则才是播放暂停
        const onControl =
          target &&
          target !== doc.body &&
          (target.tagName === 'BUTTON' || target.tagName === 'A' || target.tagName === 'INPUT' || target.closest('[data-tv-focusable]'));
        if (!onControl) {
          const result = controlVideoByKey(video, 'Enter', {});
          if (result.handled) {
            if (result.hint) showPageOsd(result.hint, doc);
            event.preventDefault();
            return;
          }
        }
      }
    }

    if (kind === 'left' || kind === 'right' || kind === 'up' || kind === 'down') {
      if (typing) {
        // 离开输入框后再继续走方向移动：优先从输入框附近（上下）或相邻（左右）找目标
        if (event.defaultPrevented) return;
        const from = target;
        if (from) {
          try {
            from.blur();
          } catch {
            /* 忽略 */
          }
          const movedFromInput = moveFocusFrom(from, kind);
          event.preventDefault();
          if (movedFromInput) return;
        }
        return;
      }
      // 页面脚本若显式处理了（例如 artplayer 自带控制），不要抢键：检查 defaultPrevented
      if (event.defaultPrevented) return;
      const moved = moveFocus(kind);
      // 无论是否移动都要阻止默认滚动，否则整页跟着滚与焦点不同步
      event.preventDefault();
      if (!moved) return;
      return;
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    delete keyDownAt[event.key];
  };
  const onKeyPressStart = (event: KeyboardEvent) => {
    if (!(event.key in keyDownAt)) keyDownAt[event.key] = Date.now();
  };

  const emitTvBackFallback = () => {
    // 浏览器/壳：优先 history.back；没有历史时由壳的 300ms 超时退出应用
    try {
      if ((win as Window & { __TV_PAGE_STACK__?: number }).__TV_PAGE_STACK__ !== 0 && win.history.length > 1) {
        win.history.back();
      }
    } catch {
      // 忽略
    }
  };

  doc.addEventListener('keydown', onKeyPressStart, true);
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('keyup', onKeyUp, true);

  // 首屏聚焦：等页面渲染出内容后再聚焦，避免聚焦到空节点
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  timers.push(setTimeout(() => {
    if (!disposed) focusFirstAvailable(doc);
  }, 300));

  // 路由/弹层内容出现（DOM 变化）时，如果焦点掉到 body 上就自动拉回
  const observer = new MutationObserver(() => {
    if (disposed) return;
    const active = doc.activeElement;
    if (!active || active === doc.body || !isFocusable(active as HTMLElement)) {
      setTimeout(() => {
        if (disposed) return;
        const a = doc.activeElement;
        if (!a || a === doc.body) focusFirstAvailable(doc);
      }, 120);
    }
  });
  observer.observe(doc.body, { childList: true, subtree: true });

  return {
    dispose() {
      disposed = true;
      timers.forEach(clearTimeout);
      observer.disconnect();
      doc.removeEventListener('keydown', onKeyPressStart, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('keyup', onKeyUp, true);
      restoreStyles();
    },
    refocus() {
      focusFirstAvailable(doc, { force: true });
    },
    navigate(direction) {
      return moveFocus(direction);
    },
  };
}

/** 播放页判定：视频正在播放/可见，且用户没有把焦点移到别的可交互控件上（如集数栏） */
export function isPlayerFocused(
  video: HTMLVideoElement | null,
  doc: Document,
  active: HTMLElement | null
): boolean {
  if (!video) return false;
  // 全屏播放时无条件走播放器语义
  if (doc.fullscreenElement) return true;
  const rect = video.getBoundingClientRect();
  // 视频必须占据主要画面（播放页主区域），否则视为“页面里的小窗”不接管按键
  const area = rect.width * rect.height;
  const viewArea = (doc.defaultView?.innerWidth ?? 0) * (doc.defaultView?.innerHeight ?? 0);
  if (viewArea > 0 && area / viewArea < 0.25) return false;
  // 焦点在按钮/链接上时让位给正常导航
  if (active && active !== doc.body && active.tagName !== 'VIDEO') {
    if (active.tagName === 'BUTTON' || active.tagName === 'A' || active.tagName === 'INPUT') return false;
  }
  return !video.paused || rect.top < (doc.defaultView?.innerHeight ?? 0) * 0.5;
}

/**
 * 全站共享的返回键处理栈（单例）。
 * 弹层/抽屉在挂载时注册（priority ≥ 90），页面自带的返回逻辑注册 10；
 * 壳的 tv-back 与键盘 Escape 都由 TvFocusRoot 落到这里。
 */
let sharedBackRouter: TvBackRouter | null = null;
export function getBackRouter(): TvBackRouter {
  if (!sharedBackRouter) sharedBackRouter = createBackRouter();
  return sharedBackRouter;
}

/** 导出返回路由器工厂类型（组件层用） */
export type TvBackRouter = ReturnType<typeof createBackRouter>;
// ———————————————————— 壳桥接对接（按需 import，测试环境不会加载） ————————————————————

/**
 * 把返回键接到壳桥接：web 消费了（返回栈命中）就回 true，壳不再退出。
 * 由于 shell-bridge 依赖 window，测试环境不引入；运行时按需动态导入。
 */
export function bindShellTvBack(
  router: TvBackRouter,
  onUnconsumed?: () => void,
  opts: { win?: Window; onExitRequest?: () => void } = {}
): () => void {
  const win = opts.win ?? (typeof window !== 'undefined' ? window : null);
  let dispose: (() => void) | null = null;
  let cancelled = false;
  void import('./shell-bridge')
    .then((bridge) => {
      if (cancelled) return;
      dispose = bridge.onTvBack((msg?: { id?: string }) => {
        // 第一层：页面/弹层注册的返回栈（优先级高者先消费）
        if (router.run()) return true;
        // 第二层：本页还有浏览器后退历史 → 后退一页。这一层成功也算「已消费」，
        // 必须显式 ack 给壳：否则 300ms 后壳会再执行一次 goBack/退出，变成「一按退两级」。
        if (goBackIfPossible(win)) {
          confirmTvBackConsumed(win, msg);
          return true;
        }
        // 第三层：既没有返回栈也没有历史 → 交回壳（壳退出到电视桌面）
        onUnconsumed?.();
        opts.onExitRequest?.();
        return false;
      });
    })
    .catch(() => {
      // 非壳环境（纯浏览器调试）下没有桥接，忽略
    });
  return () => {
    cancelled = true;
    dispose?.();
  };
}

/** 本页是否还有浏览器后退历史（壳首启直接落地某个路由时 history 可能只有 1 条） */
function goBackIfPossible(win: Window | null): boolean {
  if (!win) return false;
  try {
    if ((win as Window & { __TV_PAGE_STACK__?: number }).__TV_PAGE_STACK__ === 0) return false;
    if (win.history.length <= 1) return false;
    win.history.back();
    return true;
  } catch {
    return false;
  }
}

/** 主动回 tv-back-ack（壳侧 300ms 内收到同 id 就不再执行默认返回） */
function confirmTvBackConsumed(win: Window | null, msg: { id?: string } | undefined): void {
  const w = win as (Window & { __SHELL_EMIT__?: (m: unknown) => void }) | null;
  if (!w || typeof w.__SHELL_EMIT__ !== 'function') return;
  try {
    const id = msg?.id;
    w.__SHELL_EMIT__({ type: 'tv-back-ack', id, payload: { id } });
  } catch {
    // 忽略：壳侧还有 300ms 兜底
  }
}

/** 请求壳显示原生提示（电视上 Toast 在 WebView 之上，全屏播放也看得见） */
export function requestNativeToast(win: Window, text: string): void {
  nativeToast(win, text);
}

/** 打开壳设置（修改服务器地址 / 密码 / 分辨率） */
export function openShellSettings(win: Window): boolean {
  const bridge = (win as Window & { LtvTv?: LtvTvBridge }).LtvTv;
  try {
    if (bridge && typeof bridge.openSettings === 'function') {
      bridge.openSettings();
      return true;
    }
  } catch {
    // fallthrough
  }
  return false;
}

// ———————————————————— 大屏布局辅助 ————————————————————

/** 电视横屏常用的网格列数（1080p/4K 都按宽度算，避免写死） */
export function tvGridColumns(viewWidth: number, minCardWidth = 240): number {
  const usable = Math.max(320, viewWidth - 80);
  return Math.max(2, Math.min(8, Math.floor(usable / minCardWidth)));
}

/** 听歌页歌词自动滚动的目标索引：当前行尽量保持在容器靠上 1/3 处 */
export function lyricScrollTop(lineTop: number, lineHeight: number, containerHeight: number): number {
  const anchor = containerHeight * 0.3;
  return Math.max(0, lineTop - anchor + lineHeight / 2);
}

// ———————————————————— 听歌页歌词同步（TV 大屏常显歌词） ————————————————————

/** 歌词行（与音乐模块的 LRC 解析结果结构对齐，不直接依赖其类型） */
export interface LyricLineLike {
  time: number;
  text: string;
}

/**
 * 根据当前播放时间找到要高亮的歌词行索引。
 * 歌词时间可能未排序（部分 LRC 的 [offset] 会打乱），这里做一次稳定查找。
 * 返回 -1 表示还没到第一句（前奏阶段）。
 */
export function activeLyricIndex(lines: readonly LyricLineLike[], positionMs: number): number {
  if (!lines.length || !Number.isFinite(positionMs)) return -1;
  let index = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= positionMs) index = i;
    else break;
  }
  return index;
}

/** 歌词自动滚动的目标 scrollTop（在容器内让当前行停在上 1/3 处） */
export function lyricScrollTopFor(
  container: { scrollTop: number; clientHeight: number },
  lineTop: number,
  lineHeight: number
): number {
  const anchor = container.clientHeight * 0.3;
  return Math.max(0, lineTop - anchor + lineHeight / 2);
}

// ———————————————————— 自测（node 环境，不依赖 DOM） ————————————————————

export function selfTest(): { name: string; ok: boolean; detail?: string }[] {
  const out: { name: string; ok: boolean; detail?: string }[] = [];
  const r = (left: number, top: number, w: number, h: number): TvRect => ({
    left,
    top,
    right: left + w,
    bottom: top + h,
  });
  // 3x3 网格：从中心按右应到 (2,1)，按下应到 (1,2)
  const grid = [r(0, 0, 100, 100), r(120, 0, 100, 100), r(240, 0, 100, 100), r(0, 120, 100, 100), r(120, 120, 100, 100), r(240, 120, 100, 100), r(0, 240, 100, 100), r(120, 240, 100, 100), r(240, 240, 100, 100)];
  const center = 4;
  const right = pickNextByGeometry(grid[center], grid, 'right', { fromIndex: center });
  out.push({ name: '网格·右移', ok: right === 5, detail: String(right) });
  const down = pickNextByGeometry(grid[center], grid, 'down', { fromIndex: center });
  out.push({ name: '网格·下移', ok: down === 7, detail: String(down) });
  const leftEdge = pickNextByGeometry(grid[0], grid, 'left', { fromIndex: 0 });
  out.push({ name: '网格·左边界无目标', ok: leftEdge === -1, detail: String(leftEdge) });

  // 横向列表：同一行，右移应取最近的一个
  const row = [r(0, 0, 100, 100), r(140, 0, 100, 100), r(280, 0, 100, 100)];
  out.push({ name: '横排·右移最近', ok: pickNextByGeometry(row[0], row, 'right', { fromIndex: 0 }) === 1 });

  // 跨行偏移：下移应选横向偏移更小的那个
  const offset = [r(0, 0, 100, 100), r(400, 120, 100, 100), r(80, 120, 100, 100)];
  out.push({ name: '错行·下移选对齐项', ok: pickNextByGeometry(offset[0], offset, 'down', { fromIndex: 0 }) === 2 });

  // planSeek 边界夹紧
  const seekEnd = planSeek(595, 600, 1, 10);
  out.push({ name: '快进夹紧到片长', ok: seekEnd.target === 600, detail: String(seekEnd.target) });
  const seekStart = planSeek(3, 600, -1, 10);
  out.push({ name: '快退夹紧到 0', ok: seekStart.target === 0, detail: String(seekStart.target) });

  // 按键映射
  out.push({ name: '长按→60s', ok: (mapPlaybackKey('ArrowRight', { longPress: true }) as { step: number }).step === 60 });
  out.push({ name: '短按→10s', ok: (mapPlaybackKey('ArrowLeft') as { step: number }).step === -10 });

  // 连按累加
  const a1 = accumulateSeekStep(null, 1, 1000);
  const a2 = accumulateSeekStep({ direction: 1, step: 10, at: 1000 }, 1, 1300);
  out.push({ name: '连按累加 10→20', ok: a1.step === 10 && a2.step === 20, detail: `${a1.step}->${a2.step}` });

  // 返回键栈优先级
  const router = createBackRouter();
  const order: string[] = [];
  router.register({ priority: 10, handler: () => { order.push('page'); return false; } });
  router.register({ priority: 100, handler: () => { order.push('modal'); return false; } });
  router.register({ priority: 90, handler: () => { order.push('drawer'); return true; } });
  const consumed = router.run();
  out.push({ name: '返回栈按优先级消费', ok: consumed && order[0] === 'modal' && order[1] === 'drawer', detail: order.join(',') });

  // 时间格式化
  out.push({ name: 'seek 提示格式', ok: formatSeekHint(3605) === '1:00:05' && formatSeekHint(65) === '1:05' });

  // 歌词高亮
  const lines = [{ time: 0, text: 'a' }, { time: 1000, text: 'b' }, { time: 2000, text: 'c' }];
  out.push({ name: '歌词高亮定位', ok: activeLyricIndex(lines, 1500) === 1 && activeLyricIndex(lines, 0) === 0 && activeLyricIndex(lines, 5000) === 2 });

  // 网格列数与歌词滚动
  out.push({ name: '大屏网格列数', ok: tvGridColumns(1920) === 7 && tvGridColumns(1280) === 5, detail: `${tvGridColumns(1920)},${tvGridColumns(1280)}` });
  out.push({ name: '歌词滚动位置', ok: lyricScrollTop(500, 40, 400) === 400, detail: String(lyricScrollTop(500, 40, 400)) });

  return out;
}


// ———————————————————— 遥控方向键接管真实输入控件 ————��————————————————

/** 输入类控件：遥控焦点落在它们上面时，方向键要交给输入控件（光标/软键盘） */
export function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(type);
  }
  return el.isContentEditable;
}

export interface ConfirmKeyResult {
  handled: boolean;
  /** 'click' 表示触发了目标元素的点击；'submit' 表示提交了所在表单 */
  via?: 'click' | 'submit';
  label?: string;
}

/** 元素对用户呈现的文案（优先 aria-label / title / 文本），用于 OSD 回显 */
export function accessibleLabel(el: HTMLElement | null): string {
  if (!el) return '';
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const title = el.getAttribute('title');
  if (title && title.trim()) return title.trim();
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 24);
  const ph = (el as HTMLInputElement).placeholder;
  if (ph) return ph;
  return el.tagName === 'INPUT' ? '输入框' : '';
}

/**
 * OK / 确认键的统一处理：
 * 1) 焦点在输入控件上 → 交给控件本身（软键盘 / 原生回车行为）；
 * 2) 焦点在按钮/链接/可聚焦元素上 → 直接触发 click（WebView 里合成的 KeyboardEvent 不会产生默认点击，必须显式触发）；
 * 3) 否则交给调用方（播放页播放暂停等）。
 */
export function activateFocused(
  doc: Document = document
): ConfirmKeyResult {
  const active = doc.activeElement as HTMLElement | null;
  if (!active || active === doc.body) return { handled: false };
  if (isEditableElement(active)) {
    // 表单内回车提交：与桌面浏览器行为一致
    const form = (active as HTMLInputElement).form ?? active.closest('form');
    if (active.tagName === 'INPUT' && (active as HTMLInputElement).type !== 'checkbox' && form) {
      form.requestSubmit?.();
      return { handled: true, via: 'submit' };
    }
    if (active.tagName === 'INPUT' && (active as HTMLInputElement).type === 'checkbox') {
      (active as HTMLInputElement).click();
      return { handled: true, via: 'click', label: accessibleLabel(active) };
    }
    return { handled: true };
  }
  if (isFocusable(active)) {
    active.click();
    return { handled: true, via: 'click', label: accessibleLabel(active) };
  }
  return { handled: false };
}

/** 组件挂载后把焦点放到指定元素（电视上常用：搜索框、列表首项） */
export function focusElement(el: HTMLElement | null | undefined, view: Window = window): boolean {
  if (!el) return false;
  try {
    el.focus({ preventScroll: true });
    scrollIntoViewComfortably(el, view);
    return true;
  } catch {
    return false;
  }
}