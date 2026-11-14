'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Icon } from '@/components/icon';
import { SourceManagerDrawer } from '@/components/source-manager';
import { getShellPlatform, isShell, shellOpenSettings } from '@/lib/shell-bridge';
import {
  bindShellTvBack,
  getBackRouter,
  installTvFocus,
  isTvEnv,
  openShellSettings,
  showPageOsd,
  type TvRuntimeHandle,
} from '@/lib/tv-focus';

/** 是否跑在原生壳（Android TV / Android / Windows）里：壳会自己在原生层处理菜单键 */
function isShellActive(): boolean {
  if (typeof window === 'undefined') return false;
  return (window as Window & { __SHELL_IN_WEBVIEW__?: boolean }).__SHELL_IN_WEBVIEW__ === true;
}

/**
 * TV 焦点层挂载点：挂在根布局里，**只在 TV 环境**激活（壳 __SHELL_PLATFORM__==='androidtv'、
 * 电视 UA、或手动 ?tv=1 调试）。
 *
 * 职责：
 * 1) 注入焦点环与大字号的 TV 样式；
 * 2) 方向键空间导航 + 首屏聚焦 + scrollIntoView；
 * 3) 返回键按「弹层 → 页面 → 壳」顺序消费（与壳的 300ms 退出规则配合）；
 * 4) 顶部 TV 导航条（电影/直播/番剧/听歌）与遥控提示；
 * 5) 壳设置入口（修改服务器地址 / 密码 / 分辨率），避免电视上无法操作。
 */
export function TvFocusRoot() {
  const pathname = usePathname();
  const router = useRouter();
  const [active, setActive] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const runtimeRef = useRef<TvRuntimeHandle | null>(null);

  useEffect(() => {
    // 只在客户端判断环境：SSR 时 window 不存在
    if (!isTvEnv()) return;
    setActive(true);
    const runtime = installTvFocus();
    runtimeRef.current = runtime;
    // 返回键：壳的 tv-back 先落到全站共享返回栈（弹层/抽屉/播放页各自注册），
    // 全都没消费时才交给壳（壳在 300ms 后执行页面后退/退出应用）
    const unbind = bindShellTvBack(getBackRouter(), () => {
      // 返回栈和后退历史都没了：由壳在 300ms 后退出到电视桌面（这里不做额外动作）
    });
    return () => {
      unbind();
      runtime.dispose();
      runtimeRef.current = null;
    };
  }, []);

  // 路由切换：等新页面渲染完再聚焦首个可点元素（否则焦点留在已卸载的节点上）。
  // 注意 pathname 不变、只有查询参数变化时（/anime -> /anime?source=…&url=… 这类 SPA 视图切换）
  // 焦点会停在已经失去意义的旧节点上，所以这里再监听一次 location.search。
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setSearch(window.location.search);
    sync();
    window.addEventListener('popstate', sync);
    const timer = setInterval(sync, 400);
    return () => {
      window.removeEventListener('popstate', sync);
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => runtimeRef.current?.refocus(), 350);
    return () => clearTimeout(timer);
  }, [pathname, search, active]);

  // 菜单键 / 长按菜单：打开壳设置
  useEffect(() => {
    if (!active) return;
    const openSettings = () => {
      if (!openShellSettings(window)) {
        showPageOsd('当前环境不支持原生设置（仅 TV 客户端可用）');
      }
    };
    document.addEventListener('tv-menu', openSettings);
    const onKey = (e: KeyboardEvent) => {
      // 兼容壳菜单键与部分遥控器的 media 键。
      // TV 壳自身在 onKeyDown 里对 KEYCODE_MENU 已经直接弹出原生设置，
      // 这里再弹一次会出现「一次按键两个对话框」，所以壳内只处理非菜单来源的事件。
      if (e.key === 'ContextMenu' || e.key === 'Menu') {
        e.preventDefault();
        if (isShellActive()) return;
        openSettings();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('tv-menu', openSettings);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [active]);

  const go = useCallback(
    (href: string) => {
      router.push(href);
    },
    [router]
  );

  // TV 模式下页面自带的 header 与电视导航条会重复：挂载时给 <html> 打上 tv-shell
  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    root.classList.add('tv-shell');
    return () => {
      root.classList.remove('tv-shell');
    };
  }, [active]);

  if (!active) return null;

  const nav: { href: string; label: string }[] = [
    { href: '/', label: '影视' },
    { href: '/live', label: '直播' },
    { href: '/anime', label: '番剧' },
    { href: '/music', label: '听歌' },
  ];
  const isActive = (href: string) => (href === '/' ? pathname === '/' : pathname.startsWith(href));
  const searchHref = '/';

  return (
    <>
      <nav
        aria-label="电视导航"
        className="tv-topbar"
        data-tv-scroll
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icons/icon-96.png" alt="" className="tv-topbar-logo" />
        {nav.map((item) => (
          <button
            key={item.href}
            type="button"
            data-tv-focusable
            aria-current={isActive(item.href) ? 'page' : undefined}
            className={isActive(item.href) ? 'tv-topbar-item tv-topbar-item-active' : 'tv-topbar-item'}
            onClick={() => go(item.href)}
          >
            {item.label}
          </button>
        ))}
        <button
          type="button"
          data-tv-focusable
          className="tv-topbar-item tv-topbar-item-ghost"
          onClick={() => go(searchHref)}
        >
          搜索
        </button>
        {/* 设置入口：电视上页面原生 header 被隐藏，没有这里的按钮就再也进不去设置；
            TV 壳再额外给一个进原生壳设置的快捷入口（服务器地址/分辨率/扫码配对）。 */}
        <button
          type="button"
          data-tv-focusable
          className="tv-topbar-item"
          aria-label="设置"
          onClick={() => setSettingsOpen(true)}
        >
          <Icon name="gear" className="w-6 h-6" />
        </button>
        {isShell() && getShellPlatform() === 'androidtv' && (
          <button
            type="button"
            data-tv-focusable
            className="tv-topbar-item"
            aria-label="客户端设置"
            onClick={() => shellOpenSettings()}
          >
            客户端设置
          </button>
        )}
      </nav>
      <SourceManagerDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <TvRemoteHint />
    </>
  );
}

/** 首次进入显示 6 秒的遥控操作提示（记住一次后不再打扰） */
function TvRemoteHint() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem('libretv-tv-hint-seen') === '1') return;
    } catch {
      return;
    }
    setVisible(true);
    const timer = setTimeout(() => {
      setVisible(false);
      try {
        localStorage.setItem('libretv-tv-hint-seen', '1');
      } catch {
        // 隐私模式写入失败可忽略
      }
    }, 6000);
    // 用户按任意键立刻收起
    const hide = () => setVisible(false);
    document.addEventListener('keydown', hide, { once: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', hide);
    };
  }, []);

  if (!visible) return null;
  return (
    <div className="tv-remote-hint" role="status" onClick={() => setVisible(false)}>
      <span>
        <kbd>◀</kbd>
        <kbd>▲</kbd>
        <kbd>▶</kbd>
        <kbd>▼</kbd> 移动
      </span>
      <span>
        <kbd>OK</kbd> 确认
      </span>
      <span>
        <kbd>返回</kbd> 上一级
      </span>
      <span>
        <kbd>长按 OK</kbd> 客户端设置
      </span>
    </div>
  );
}

export default TvFocusRoot;