'use client';

import { useEffect, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { getBackRouter, requestNativeToast, showPageOsd } from '@/lib/tv-focus';

/**
 * TV 页面通用件：
 * - TvBackButton：遥控返回键的目标，也做了可聚焦按钮（焦点回到顶部导航时可用）；
 * - useTvPageBack：给页面注册「页面级返回」（priority 10），弹层/抽屉优先级更高会先消费；
 * - TvKeyHints：页面底部的遥控快捷键提示条；
 * - TvPageShell：统一的大屏内容容器（最大宽度 + 左右安全边距）。
 */

export function TvPageShell({
  children,
  title,
  subtitle,
  actions,
}: {
  children: ReactNode;
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <main className="flex-1 w-full max-w-[110rem] mx-auto px-4 md:px-10 py-6">
      {(title || actions) && (
        <div className="flex flex-wrap items-end gap-3 mb-6">
          <div className="min-w-0">
            {title && <h1 className="text-2xl md:text-3xl font-bold text-content truncate">{title}</h1>}
            {subtitle && <p className="text-sm md:text-base text-muted mt-1">{subtitle}</p>}
          </div>
          {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </main>
  );
}

/** 遥控返回：默认行为是 router.back()，没有上一页时回首页 */
export function useTvPageBack(fallbackHref = '/') {
  const router = useRouter();
  useEffect(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const handle = getBackRouter().register({
      priority: 10,
      handler: () => {
        if (typeof window !== 'undefined' && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
          return true;
        }
        if (typeof window !== 'undefined' && window.history.length > 1 && (document.referrer || '').startsWith(origin)) {
          router.back();
        } else {
          router.push(fallbackHref);
        }
        return true;
      },
    });
    return () => handle.dispose();
  }, [router, fallbackHref]);
}

export function TvBackButton({ label = '返回' }: { label?: string }) {
  const router = useRouter();
  return (
    <button
      type="button"
      data-tv-focusable
      className="inline-flex items-center gap-1.5 rounded-full bg-chip px-4 py-2 text-base text-content border border-line"
      onClick={() => {
        // 电视上直接回首页更符合直觉（历史栈在壳里不总可靠）
        router.push('/');
      }}
    >
      ← {label}
    </button>
  );
}

export function TvKeyHints({ items }: { items: string[] }) {
  return (
    <p className="mt-8 text-sm text-faint flex flex-wrap gap-x-4 gap-y-1 pb-8">
      {items.map((t) => (
        <span key={t}>{t}</span>
      ))}
    </p>
  );
}

/** 电视上的轻提示：优先走壳的原生 Toast（全屏播放时也可见） */
export function tvNotify(message: string, level: 'info' | 'success' | 'error' = 'info') {
  const text = level === 'error' ? `✕ ${message}` : level === 'success' ? `✓ ${message}` : message;
  if (typeof window !== 'undefined') {
    requestNativeToast(window, text);
  } else {
    showPageOsd(text);
  }
}