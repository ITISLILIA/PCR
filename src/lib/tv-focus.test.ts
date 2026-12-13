import { describe, expect, it } from 'vitest';
import {
  accumulateSeekStep,
  activeLyricIndex,
  lyricScrollTopFor,
  classifyTvKey,
  createBackRouter,
  formatSeekHint,
  getBackRouter,
  isTvEnv,
  mapPlaybackKey,
  navigationScore,
  pickNextByGeometry,
  primaryDistance,
  planSeek,
  selfTest,
  shouldHandleInsideBlock,
  TV_LONG_PRESS_MS,
  TV_SCROLL_CONTAINER_SELECTOR,
  TV_SEEK_STEP,
  TV_SEEK_STEP_LONG,
  tvGridColumns,
  lyricScrollTop,
  type TvRect,
} from './tv-focus';

const rect = (left: number, top: number, w = 100, h = 100): TvRect => ({
  left,
  top,
  right: left + w,
  bottom: top + h,
});

describe('TV 遥控 · 几何导航', () => {
  const grid = [0, 1, 2].flatMap((row) => [0, 1, 2].map((col) => rect(col * 120, row * 120)));

  it('3x3 网格里右移命中同行的下一个', () => {
    expect(pickNextByGeometry(grid[4], grid, 'right', { fromIndex: 4 })).toBe(5);
    expect(pickNextByGeometry(grid[4], grid, 'left', { fromIndex: 4 })).toBe(3);
  });

  it('3x3 网格里下移命中同列的下一个', () => {
    expect(pickNextByGeometry(grid[4], grid, 'down', { fromIndex: 4 })).toBe(7);
    expect(pickNextByGeometry(grid[4], grid, 'up', { fromIndex: 4 })).toBe(1);
  });

  it('已在最左列时向左没有目标（返回 -1 由调用方兜底）', () => {
    expect(pickNextByGeometry(grid[0], grid, 'left', { fromIndex: 0 })).toBe(-1);
  });

  it('反向的候选永远不算「该方向」的目标', () => {
    // 右侧元素在左方向上的得分应为无穷大
    expect(navigationScore(rect(0, 0), rect(500, 0), 'left')).toBe(Number.POSITIVE_INFINITY);
    expect(navigationScore(rect(0, 0), rect(0, 500), 'up')).toBe(Number.POSITIVE_INFINITY);
  });

  it('错位时优先选横向对齐的行（重排惩罚生效）', () => {
    const current = rect(0, 0);
    const aligned = rect(20, 200);
    const offset = rect(600, 150);
    expect(pickNextByGeometry(current, [current, aligned, offset], 'down', { fromIndex: 0 })).toBe(1);
  });

  it('横向滚动的列表：从第一张向右依次前进', () => {
    const row = [rect(0, 0, 240, 135), rect(260, 0, 240, 135), rect(520, 0, 240, 135)];
    expect(pickNextByGeometry(row[0], row, 'right', { fromIndex: 0 })).toBe(1);
    expect(pickNextByGeometry(row[1], row, 'right', { fromIndex: 1 })).toBe(2);
  });
});

describe('TV 遥控 · 播放器按键映射', () => {
  it('短按左右是 10 秒，Shift / 长按是 60 秒', () => {
    expect(mapPlaybackKey('ArrowLeft')).toEqual({ kind: 'seek', step: -10 });
    expect(mapPlaybackKey('ArrowRight')).toEqual({ kind: 'seek', step: 10 });
    expect(mapPlaybackKey('ArrowRight', { longPress: true })).toEqual({ kind: 'seek', step: 60 });
    expect(mapPlaybackKey('ArrowLeft', { shift: true })).toEqual({ kind: 'seek', step: -60 });
  });

  it('OK/空格 是播放暂停，返回是退出', () => {
    expect(mapPlaybackKey('Enter')).toEqual({ kind: 'toggle' });
    expect(mapPlaybackKey(' ')).toEqual({ kind: 'toggle' });
    expect(mapPlaybackKey('Escape')).toEqual({ kind: 'exit' });
    expect(mapPlaybackKey('GoBack')).toEqual({ kind: 'exit' });
    expect(mapPlaybackKey('a')).toBeNull();
  });

  it('快进夹紧到片尾、快退夹紧到 0', () => {
    expect(planSeek(595, 600, 1, TV_SEEK_STEP).target).toBe(600);
    expect(planSeek(3, 600, -1, TV_SEEK_STEP).target).toBe(0);
    // 无 duration（直播/未加载）时不做上界限制
    expect(planSeek(100, Number.NaN, 1, TV_SEEK_STEP).target).toBe(110);
  });

  it('长按阈值 600ms、单步 10s、长按步 60s 是刻意常量', () => {
    expect(TV_LONG_PRESS_MS).toBe(600);
    expect(TV_SEEK_STEP).toBe(10);
    expect(TV_SEEK_STEP_LONG).toBe(60);
  });

  it('seek 提示文案带小时位', () => {
    expect(formatSeekHint(65)).toBe('1:05');
    expect(formatSeekHint(3605)).toBe('1:00:05');
  });

  it('连按累加：10 → 20 → 30，封顶 60', () => {
    const first = accumulateSeekStep(null, 1, 1000);
    expect(first.step).toBe(10);
    const second = accumulateSeekStep({ direction: 1, step: 10, at: 1000 }, 1, 1200);
    expect(second.step).toBe(20);
    const third = accumulateSeekStep({ direction: 1, step: 60, at: 1200 }, 1, 1300);
    expect(third.step).toBe(60);
    // 反向按键不会累加
    const reversed = accumulateSeekStep({ direction: 1, step: 30, at: 1000 }, -1, 1100);
    expect(reversed.step).toBe(10);
    // 超过连按窗口重新从 10 开始
    const late = accumulateSeekStep({ direction: 1, step: 30, at: 1000 }, 1, 4000);
    expect(late.step).toBe(10);
  });
});

describe('TV 遥控 · 按键归类与返回栈', () => {
  it('方向 / 确认 / 返回 / 菜单 归类正确', () => {
    expect(classifyTvKey({ key: 'ArrowLeft' })).toBe('left');
    expect(classifyTvKey({ key: 'ArrowUp' })).toBe('up');
    expect(classifyTvKey({ key: 'Enter' })).toBe('ok');
    expect(classifyTvKey({ key: ' ' })).toBe('ok');
    expect(classifyTvKey({ key: 'Escape' })).toBe('back');
    expect(classifyTvKey({ key: 'GoBack' })).toBe('back');
    expect(classifyTvKey({ key: 'ContextMenu' })).toBe('menu');
    expect(classifyTvKey({ key: 'x' })).toBe('other');
  });

  it('返回键按优先级消费：弹层先于页面，已消费则不再往下传', () => {
    const router = createBackRouter();
    const calls: string[] = [];
    router.register({ priority: 10, handler: () => { calls.push('page'); return true; } });
    router.register({ priority: 100, handler: () => { calls.push('modal'); return false; } });
    router.register({ priority: 90, handler: () => { calls.push('drawer'); return true; } });
    expect(router.run()).toBe(true);
    expect(calls).toEqual(['modal', 'drawer']);
  });

  it('全部返回 false 时视为未消费（交给壳退出）', () => {
    const router = createBackRouter();
    router.register({ priority: 10, handler: () => false });
    expect(router.run()).toBe(false);
  });

  it('注销后的处理器不再参与', () => {
    const router = createBackRouter();
    const h = router.register({ priority: 100, handler: () => true });
    expect(router.size()).toBe(1);
    h.dispose();
    expect(router.size()).toBe(0);
    expect(router.run()).toBe(false);
  });

  it('处理器抛异常不会吞掉返回键', () => {
    const router = createBackRouter();
    router.register({ priority: 100, handler: () => { throw new Error('boom'); } });
    router.register({ priority: 10, handler: () => true });
    expect(router.run()).toBe(true);
  });

  it('全站共享同一个返回栈实例', () => {
    expect(getBackRouter()).toBe(getBackRouter());
  });
});

describe('TV 遥控 · 布局与大屏', () => {
  it('网格列数按宽度自适应且有上下限', () => {
    expect(tvGridColumns(1920)).toBe(7);
    expect(tvGridColumns(1280)).toBe(5);
    expect(tvGridColumns(320)).toBeGreaterThanOrEqual(2);
    expect(tvGridColumns(100000)).toBeLessThanOrEqual(8);
  });

  it('歌词滚动把当前行放在容器上三分之一处', () => {
    expect(lyricScrollTop(500, 40, 400)).toBe(400);
    expect(lyricScrollTop(0, 40, 400)).toBe(0);
  });

  it('横向容器的左右键视为「块内移动」，上下键交给空间导航', () => {
    expect(shouldHandleInsideBlock({ axis: 'x' }, 'left')).toBe(true);
    expect(shouldHandleInsideBlock({ axis: 'x' }, 'up')).toBe(false);
    expect(shouldHandleInsideBlock({ axis: 'y' }, 'down')).toBe(true);
    expect(shouldHandleInsideBlock(null, 'right')).toBe(false);
  });
});

describe('听歌页歌词同步', () => {
  const lines = [
    { time: 0, text: '第一句' },
    { time: 1200, text: '第二句' },
    { time: 2400, text: '第三句' },
  ];

  it('按播放时间定位高亮行', () => {
    expect(activeLyricIndex(lines, 0)).toBe(0);
    expect(activeLyricIndex(lines, 1500)).toBe(1);
    expect(activeLyricIndex(lines, 2400)).toBe(2);
    expect(activeLyricIndex(lines, 99999)).toBe(2);
  });

  it('空歌词 / 非法时间返回 -1', () => {
    expect(activeLyricIndex([], 1000)).toBe(-1);
    expect(activeLyricIndex(lines, Number.NaN)).toBe(-1);
  });

  it('滚动目标让当前行停在上三分之一', () => {
    // 500 - 400*0.3 + 40/2 = 400
    expect(lyricScrollTopFor({ scrollTop: 0, clientHeight: 400 }, 500, 40)).toBe(400);
    // 顶部行不产生负滚动
    expect(lyricScrollTopFor({ scrollTop: 0, clientHeight: 400 }, 10, 40)).toBe(0);
  });
});

describe('TV 内置自检 selfTest', () => {
  it('全部自检项通过（可在电视上从控制台调用自检输出）', () => {
    const results = selfTest();
    const failed = results.filter((r) => !r.ok);
    expect(failed).toEqual([]);
    expect(results.length).toBeGreaterThan(8);
  });
});

describe('TV 遥控 · 数字键与媒体键', () => {
  it('数字键映射为百分比跳转（电视上没有进度条可拖）', () => {
    expect(mapPlaybackKey('Digit0')).toEqual({ kind: 'seekPercent', percent: 0 });
    expect(mapPlaybackKey('Digit5')).toEqual({ kind: 'seekPercent', percent: 0.5 });
    expect(mapPlaybackKey('Digit9')).toEqual({ kind: 'seekPercent', percent: 0.9 });
  });

  it('小键盘数字同样生效', () => {
    expect(mapPlaybackKey('Numpad3')).toEqual({ kind: 'seekPercent', percent: 0.3 });
  });

  it('媒体键等同于播放/暂停', () => {
    expect(mapPlaybackKey('MediaPlayPause')).toEqual({ kind: 'toggle' });
    expect(mapPlaybackKey('MediaPlay')).toEqual({ kind: 'toggle' });
    expect(mapPlaybackKey('MediaPause')).toEqual({ kind: 'toggle' });
  });

  it('认不出的按键返回 null，不会吞掉其它按键', () => {
    expect(mapPlaybackKey('KeyA')).toBeNull();
    expect(mapPlaybackKey('F5')).toBeNull();
  });
});

describe('作用域选择器不能被横向滚动容器污染', () => {
  it('data-tv-scroll 与 .scrollbar-thin 不得算模态作用域', () => {
    // 事故背景：顶栏 nav.tv-topbar 带 data-tv-scroll（为了 CSS 横向滚动），
    // 一旦把它当「导航作用域」，焦点进了顶栏就只剩顶栏候选，下面的内容全部选不中。
    expect(TV_SCROLL_CONTAINER_SELECTOR).not.toContain('data-tv-scroll');
    expect(TV_SCROLL_CONTAINER_SELECTOR).not.toContain('scrollbar-thin');
  });

  it('模态容器（data-tv-scope / role=dialog）仍要收敛', () => {
    expect(TV_SCROLL_CONTAINER_SELECTOR).toContain('data-tv-scope');
    expect(TV_SCROLL_CONTAINER_SELECTOR).toContain('role="dialog"');
  });
});

describe('横向导航权重（右侧按钮与当前行有垂直偏移）', () => {
  it('按右时应选中同排右侧按钮，而不是正下方的候选', () => {
    const from = { left: 0, top: 0, right: 200, bottom: 100 };
    // 右侧同排：有 60px 垂直偏移
    const rightBtn = { left: 240, top: 60, right: 340, bottom: 120 };
    // 正下方：偏移 0，但主距稍远
    const below = { left: 0, top: 220, right: 200, bottom: 320 };
    const idx = pickNextByGeometry(from, [from, rightBtn, below], 'right');
    expect(idx).toBe(1);
  });
});

// ———————————————————— 乱飘回归：两遍挑选 / 容差 / 兜底 ————————————————————

describe('TV 焦点乱飘回归', () => {
  it('左右导航的横向偏离惩罚不能比上下松（几何对称）', () => {
    // 同样的「偏 70px、主距 160」几何关系，旋转 90° 后打分关系必须一致。
    // 当前实现左右 lateral=2.5、上下 lateral=8：右移会被偏离候选吸走，
    // 下移则不会——这正是「按右乱飘到别行，按下正常」的不对称根源。
    const from = rect(0, 0, 100, 100);
    const side = rect(160, 70, 100, 100); // 右边，纵向偏离 70
    const below = rect(0, 240, 100, 100); // 正下方，主距 240（不在右侧半平面）
    // 打分上：偏离 70 的主距-160 候选应该与旋转后对称候选同分（overlap 打折前）
    const rightScore = navigationScore(from, side, 'right');
    const downScore = navigationScore(from, rect(70, 160, 100, 100), 'down');
    expect(rightScore).toBe(downScore);
    // 且两个方向都不应被「主距更大但完全对齐」的反向候选干扰（这里是 Infinity）
    expect(navigationScore(from, below, 'right')).toBe(Number.POSITIVE_INFINITY);
  });

  it('同排有紧邻候选时，主距更小的错位候选不能抢走焦点（align 优先于全局）', () => {
    // 起点右侧同排有一个按钮；再往右更近处有一个「属于别的功能区」的错位按钮：
    // aligned pass 必须锁定同排候选，不能退化到全局遍历。
    const from = rect(0, 0, 100, 40); // UI 行高只有 40px（搜索框/筛选条常见）
    const inRow = rect(140, 0, 100, 40); // 同排，主距 140
    const stray = rect(120, 80, 100, 40); // 错位 80px，主距 120（更小）
    // 容差按 size/2=20 时应判为不同排；stray 只能进全局兜底，不能压过 inRow。
    expect(pickNextByGeometry(from, [from, inRow, stray], 'right', { fromIndex: 0 })).toBe(1);
  });

  it('全局兜底 maxDistance 必须按主距判定，不能拿带偏移惩罚的分数（票1）', () => {
    const from = rect(0, 0, 100, 40);
    const nearStray = rect(120, 120, 100, 40); // 主距 120，偏离 120 → score=420
    const farStray = rect(600, 60, 100, 40); // 主距 600，偏离 60 → score=750
    // 没有同排候选时全局兜底：两者都超容差，nearStray 主距 120 在 maxDistance=200 内。
    // 当前实现用 score 比较：420 > 200 → nearStray 被排除，选 -1；
    // 正确实现应该用 primaryDistance 比较：120 ≤ 200 → 选中 nearStray（索引1）。
    expect(
      pickNextByGeometry(from, [from, nearStray, farStray], 'right', {
        fromIndex: 0,
        maxDistance: 200,
      })
    ).toBe(1);
  });

  it('全局兜底 maxDistance 在主距相同时按分数择优', () => {
    const from = rect(0, 0, 100, 40);
    // 两个候选都不在 aligned 容差内（中心偏离 100/180，容差 24），主距都是 140。
    const near = rect(140, 100, 100, 40); // 偏离 100
    const far = rect(140, 180, 100, 40); // 偏离 180
    // maxDistance=200 按主距允许两者；选偏离更小的 near。
    expect(
      pickNextByGeometry(from, [from, near, far], 'right', { fromIndex: 0, maxDistance: 200 })
    ).toBe(1);
  });

  it('同列存在紧邻候选时，主距更小的错位候选不能抢走焦点（上下方向）', () => {
    const from = rect(0, 0, 200, 40); // 宽 200，高 40
    const inCol = rect(20, 200, 200, 40); // 正下方，主距 200，横向偏 20
    const stray = rect(700, 150, 200, 40); // 横向远离，主距 150（更小）
    expect(pickNextByGeometry(from, [from, inCol, stray], 'down', { fromIndex: 0 })).toBe(1);
  });

  it('反向候选永远不应被线性兜底选中', () => {
    const from = rect(0, 0, 100, 40);
    const wrongWay = rect(-200, 0, 100, 40); // 在左侧，不是 right 方向
    expect(primaryDistance(from, wrongWay, 'right')).toBe(Number.POSITIVE_INFINITY);
    expect(pickNextByGeometry(from, [from, wrongWay], 'right', { fromIndex: 0 })).toBe(-1);
  });

  it('大卡片有 60px 垂直偏移时，aligned pass 仍能选中同排邻居（向后兼容）', () => {
    // 2.0.42 把 lateral 降到 2.5 的初衷是照顾「卡片标题高低不一」的场景。
    // 修回 8 后靠 aligned 硬条件兜底：卡片高 200px，容差 = 100px，
    // 60px 偏移仍在同排内，aligned pass 直接锁定它，不受打分影响。
    const from = rect(0, 0, 200, 200);
    const sameRow = rect(240, 60, 200, 200); // 中心偏 60 < 100
    const below = rect(0, 320, 200, 200); // 正下方（right 方向被排除）
    expect(pickNextByGeometry(from, [from, sameRow, below], 'right', { fromIndex: 0 })).toBe(1);
  });
});

describe('TV 环境判定 isTvEnv', () => {
  /** 只造 isTvEnv 会读到的三个字段，避免在 node 环境里真去碰 window */
  const fakeWin = (patch: Record<string, unknown> = {}) =>
    ({
      __SHELL_PLATFORM__: undefined,
      location: { search: '' },
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15; PGBM10) AppleWebKit/537.36' },
      ...patch,
    }) as unknown as Window;

  it('壳上报 androidtv 时判为电视环境', () => {
    expect(isTvEnv(fakeWin({ __SHELL_PLATFORM__: 'androidtv' }))).toBe(true);
  });

  it('URL 带 ?tv=1 时判为电视环境', () => {
    expect(isTvEnv(fakeWin({ location: { search: '?tv=1' } }))).toBe(true);
  });

  it('电视 UA 也能识别', () => {
    expect(
      isTvEnv(fakeWin({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 9; BRAVIA 4K GB)' } }))
    ).toBe(true);
  });

  it('__PCR_TV_UI__ 持久化标记也算电视环境（URL 丢了 ?tv=1 之后仍要装焦点层）', () => {
    // 实测 2026-12-13：手机端开过「电视端专用界面」，刷新到 /music（没有 ?tv=1）后
    // tv-mode 在、字号已放大到 18px，但 #libretv-tv-focus-style 没注入，
    // 于是既没有焦点环、方向键也不导航 —— 看起来像电视版却完全没法遥控操作。
    // 根因是 layout.tsx 只凭 __PCR_TV_UI__ 加样式，而这里只认 platform/?tv=1/UA。
    expect(isTvEnv(fakeWin({ __PCR_TV_UI__: true }))).toBe(true);
  });

  it('普通手机 UA、无 ?tv=1、无标记时不是电视环境', () => {
    expect(isTvEnv(fakeWin({ location: { search: '?foo=1' }, __PCR_TV_UI__: false }))).toBe(false);
  });
});
