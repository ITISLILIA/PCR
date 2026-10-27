'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { ThemeSkin } from '@/lib/types';
import { SKIN_STORAGE_KEY } from '@/lib/theme-skin';
import { cn } from '@/lib/utils';

/**
 * 主题上下文：五档可切换并持久化 —— 自动（跟随系统）/ 亮色 / 暗色 / 番剧 / 听歌。
 *
 * - 前三档是「亮暗」维度（沿用旧 localStorage 键 `libretv-theme`，老用户的设置不丢）；
 * - 后两档是「皮肤」维度（写入 `libretv-skin`，CSS 变量见 globals.css 的 [data-skin='...']）；
 *     · 番剧 / 听歌 皮肤同时把底色定为深色（这是这两套配色的设计前提），
 *       所以选中它们时 <html> 同时带 .dark 与 data-skin，避免浅底 + 霓虹色的低对比度。
 * - 首屏防闪烁：src/app/layout.tsx 的内联脚本先读取同样的两个键并落到 <html>，
 *   此处只负责后续切换与状态同步，两边规则必须保持一致（见 resolveThemeChoice / applyThemeToDocument）。
 */

export type ThemeChoice = 'light' | 'dark' | 'system' | 'anime' | 'music';

/** 兼容旧命名：亮暗三档是 ThemeChoice 的子集 */
export type ThemeModeChoice = Extract<ThemeChoice, 'light' | 'dark' | 'system'>;

export const THEME_STORAGE_KEY = 'libretv-theme';

interface ThemeContextValue {
  theme: ThemeChoice;
  /** 实际生效的亮暗（系统/皮肤解析后） */
  resolved: 'light' | 'dark';
  /** 实际生效的皮肤 */
  skin: ThemeSkin;
  setTheme: (t: ThemeChoice) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'dark',
  resolved: 'dark',
  skin: 'default',
  setTheme: () => {},
});

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

/** 五档主题的中文名与说明（顶栏菜单、设置面板共用同一份文案） */
export const THEME_OPTIONS: { value: ThemeChoice; label: string; hint: string }[] = [
  { value: 'system', label: '自动', hint: '跟随系统深色 / 浅色' },
  { value: 'light', label: '亮色', hint: '白底浅色界面' },
  { value: 'dark', label: '暗色', hint: '深蓝黑赛博风' },
  { value: 'anime', label: '番剧', hint: '樱粉色皮肤（深色底）' },
  { value: 'music', label: '听歌', hint: '靛蓝夜色皮肤（深色底）' },
];

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === 'string' && THEME_OPTIONS.some((o) => o.value === value);
}

export function themeLabel(choice: ThemeChoice): string {
  return THEME_OPTIONS.find((o) => o.value === choice)?.label ?? '自动';
}

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 把主题档位解析成「亮暗 + 皮肤」；非法值回落到 system */
export function resolveThemeChoice(choice: ThemeChoice | string | null | undefined): {
  mode: 'light' | 'dark' | 'system';
  skin: ThemeSkin;
} {
  switch (choice) {
    case 'light':
      return { mode: 'light', skin: 'default' };
    case 'dark':
      return { mode: 'dark', skin: 'default' };
    case 'anime':
      return { mode: 'dark', skin: 'anime' };
    case 'music':
      return { mode: 'dark', skin: 'music' };
    case 'system':
    default:
      return { mode: 'system', skin: 'default' };
  }
}

/** 把主题档位应用到 document（.dark 类 + data-skin 属性），返回实际生效的亮暗 */
export function applyThemeToDocument(choice: ThemeChoice): { resolved: 'light' | 'dark'; skin: ThemeSkin } {
  if (typeof document === 'undefined') return { resolved: 'dark', skin: 'default' };
  const { mode, skin } = resolveThemeChoice(choice);
  const resolved: 'light' | 'dark' = mode === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : mode;
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  if (skin === 'default') root.removeAttribute('data-skin');
  else root.setAttribute('data-skin', skin);
  return { resolved, skin };
}

function readStoredChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeChoice(stored)) return stored;
  } catch {
    // 隐私模式下 localStorage 可能抛异常：按默认处理
  }
  return 'dark';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeChoice>('dark');
  const [resolved, setResolved] = useState<'light' | 'dark'>('dark');
  const [skin, setSkinState] = useState<ThemeSkin>('default');

  useEffect(() => {
    const stored = readStoredChoice();
    setThemeState(stored);
    const applied = applyThemeToDocument(stored);
    setResolved(applied.resolved);
    setSkinState(applied.skin);

    // 自动档：系统深浅色变化时实时跟随（其它档位不受影响）
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      const current = readStoredChoice();
      if (current === 'system') {
        const next = applyThemeToDocument('system');
        setResolved(next.resolved);
        setSkinState(next.skin);
      }
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const setTheme = useCallback((t: ThemeChoice) => {
    const next = isThemeChoice(t) ? t : 'dark';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
      // 皮肤档位时同时把皮肤键写一致，供只读皮肤的其他模块（theme-skin.ts）取到相同值；
      // 亮暗三档则把皮肤复位为 default
      const { skin: nextSkin } = resolveThemeChoice(next);
      localStorage.setItem(SKIN_STORAGE_KEY, nextSkin);
    } catch {
      // 写不进去就只在本次会话生效
    }
    const applied = applyThemeToDocument(next);
    setThemeState(next);
    setResolved(applied.resolved);
    setSkinState(applied.skin);
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, resolved, skin, setTheme }}>{children}</ThemeContext.Provider>
  );
}

// —— 顶栏切换按钮 ——

function IconSun() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
      />
    </svg>
  );
}

function IconMoon() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
      />
    </svg>
  );
}

function IconSystem() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
      />
    </svg>
  );
}

/** 番剧：樱花 */
function IconSakura() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 3c1.2 1.4 1.8 2.9 1.8 4.4 0 1.5-.6 3-1.8 4.4-1.2-1.4-1.8-2.9-1.8-4.4C10.2 5.9 10.8 4.4 12 3z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M5.2 7.6c1.8.3 3.3 1 4.5 2.1 1.2 1.1 1.9 2.6 2.1 4.4-1.8-.3-3.3-1-4.5-2.1-1.2-1.1-1.9-2.6-2.1-4.4z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M18.8 7.6c-.2 1.8-.9 3.3-2.1 4.4-1.2 1.1-2.7 1.8-4.5 2.1.2-1.8.9-3.3 2.1-4.4 1.2-1.1 2.7-1.8 4.5-2.1z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M6.6 18.6c.8-1.6 1.9-2.8 3.3-3.5 1.4-.7 3-.9 4.8-.6-.8 1.6-1.9 2.8-3.3 3.5-1.4.7-3 .9-4.8.6z"
      />
    </svg>
  );
}

/** 听歌：音符 */
function IconMusic({ filled }: { filled?: boolean }) {
  return (
    <svg
      className="w-5 h-5"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={filled ? 0 : 2}
      viewBox="0 0 24 24"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9 18V6l10-2v12M9 18a3 3 0 11-6 0 3 3 0 016 0zm10-2a3 3 0 11-6 0 3 3 0 016 0z"
      />
    </svg>
  );
}

function ThemeIcon({ choice }: { choice: ThemeChoice }) {
  if (choice === 'anime') return <IconSakura />;
  if (choice === 'music') return <IconMusic filled />;
  if (choice === 'system') return <IconSystem />;
  if (choice === 'light') return <IconSun />;
  return <IconMoon />;
}

/**
 * 顶栏主题按钮：点开五档菜单（自动 / 亮色 / 暗色 / 番剧 / 听歌），选中即持久化。
 * 键盘：Enter/空格/↓ 展开，↑↓ 选择，Enter 确认，Esc 收起；鼠标点击外部收起。
 */
export function ThemeToggle() {
  const { theme, resolved, setTheme } = useTheme();
  const [open, setOpen] = useState(false);

  const pick = (value: ThemeChoice) => {
    setTheme(value);
    setOpen(false);
  };

  return (
    <div
      className="relative"
      onBlur={(e) => {
        // 焦点移出整个菜单（含选项）才收起，避免键盘操作时被误关
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
        title={`主题：${themeLabel(theme)}（${theme === 'anime' || theme === 'music' ? '深色底' : resolved === 'dark' ? '深色' : '浅色'}）`}
        aria-label={`切换主题，当前 ${themeLabel(theme)}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
          if (!open && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <ThemeIcon choice={theme} />
      </button>

      {open && (
        <ul
          role="menu"
          aria-label="选择主题"
          className="absolute right-0 top-full z-50 mt-1.5 w-44 py-1 rounded-xl border border-line bg-surface-raised shadow-xl animate-fade-in"
        >
          {THEME_OPTIONS.map((o) => {
            const selected = o.value === theme;
            return (
              <li key={o.value} role="none">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => pick(o.value)}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-hover',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40'
                  )}
                >
                  <span className={cn('shrink-0', selected ? 'text-accent' : 'text-muted')}>
                    <ThemeIcon choice={o.value} />
                  </span>
                  <span className="min-w-0">
                    <span className={cn('block text-xs', selected ? 'text-accent font-medium' : 'text-content')}>
                      {o.label}
                    </span>
                    <span className="block whitespace-nowrap text-[11px] text-faint">{o.hint}</span>
                  </span>
                  {selected && (
                    <svg className="ml-auto w-3.5 h-3.5 shrink-0 text-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
