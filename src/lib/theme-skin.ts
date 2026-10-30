import type { ThemeMode, ThemeSkin } from './types';

/**
 * 视觉皮肤（skin）：与亮暗（theme）正交。
 * - default：原赛博风（LibreTV 遗留）（不写 data-skin，globals.css 里的默认变量生效）
 * - anime：番剧樱粉
 * - music：听歌紫蓝
 *
 * 皮肤只改 CSS 变量（globals.css 的 [data-skin='...'] 段），不改任何组件样式，
 * 因此对既有页面零侵入；持久化键与亮暗主题分开，互不覆盖。
 */

export const SKIN_STORAGE_KEY = 'libretv-skin';
export const SKINS: readonly ThemeSkin[] = ['default', 'anime', 'music'];

const SKIN_LABELS: Record<ThemeSkin, string> = {
  default: '默认',
  anime: '番剧',
  music: '听歌',
};

export function isThemeSkin(value: unknown): value is ThemeSkin {
  return typeof value === 'string' && (SKINS as readonly string[]).includes(value);
}

export function skinLabel(skin: ThemeSkin): string {
  return SKIN_LABELS[skin] ?? SKIN_LABELS.default;
}

/** 按路由推断皮肤：/anime 用番剧色，/music 用听歌色，其它回落默认 */
export function skinForPath(pathname: string): ThemeSkin {
  if (!pathname) return 'default';
  if (pathname === '/anime' || pathname.startsWith('/anime/')) return 'anime';
  if (pathname === '/music' || pathname.startsWith('/music/')) return 'music';
  return 'default';
}

/** 当前持久化的皮肤（SSR / 隐私模式下返回 default） */
export function getSkin(): ThemeSkin {
  if (typeof window === 'undefined') return 'default';
  try {
    const stored = window.localStorage.getItem(SKIN_STORAGE_KEY);
    return isThemeSkin(stored) ? stored : 'default';
  } catch {
    return 'default';
  }
}

/** 把皮肤写到 <html data-skin>；default 时删除属性，避免多一层选择器 */
export function applySkin(skin: ThemeSkin): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (skin === 'default') root.removeAttribute('data-skin');
  else root.setAttribute('data-skin', skin);
}

/** 设置并持久化皮肤 */
export function setSkin(skin: ThemeSkin): void {
  if (!isThemeSkin(skin)) return;
  applySkin(skin);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SKIN_STORAGE_KEY, skin);
  } catch {
    // 隐私模式写不进去就只在本次生效，不影响使用
  }
  subscribers.forEach((fn) => {
    try {
      fn(skin);
    } catch {
      // 单个订阅者异常不影响其它人
    }
  });
}

const subscribers = new Set<(skin: ThemeSkin) => void>();

/** 订阅皮肤变化（同一标签页内 setSkin 触发）；返回取消函数 */
export function subscribeSkin(handler: (skin: ThemeSkin) => void): () => void {
  subscribers.add(handler);
  return () => {
    subscribers.delete(handler);
  };
}

/** 亮暗主题与皮肤的联合设置（供设置面板导出/导入使用） */
export interface ThemePreference {
  mode: ThemeMode;
  skin: ThemeSkin;
}
