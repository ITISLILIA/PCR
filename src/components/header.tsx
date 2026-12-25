'use client';

import Link from 'next/link';
import { useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ThemeToggle } from './theme';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { requestShowDownloadManager } from './download-manager';
import { Icon } from './icon';
import { SearchHistoryDropdown, useSearchHistory } from './search-history';
import type { MusicSuggestItem } from '@/lib/search-suggest';
import { cn } from '@/lib/utils';

/** 顶部导航：Logo、搜索框（首页外）、历史、设置 */
export function Header({ showSearch = false }: { showSearch?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [query, setQuery] = useState('');
  // 与首页搜索框共用同一套「最近搜索」下拉逻辑
  const searchHistory = useSearchHistory(query);

  const submitSearch = (text: string) => {
    const q = text.trim().slice(0, 100);
    if (!q) return;
    searchHistory.close();
    router.push(`/?s=${encodeURIComponent(q)}`, { scroll: false });
    // 顶栏搜索一并写入最近搜索（此前只有首页会记录）
    searchHistory.record(q);
  };

  const pickHistory = (text: string) => {
    setQuery(text);
    submitSearch(text);
  };

  /** 点音乐候选：直接带去听歌页播放，不走影视搜索 */
  const pickMusic = (item: MusicSuggestItem) => {
    searchHistory.close();
    setQuery(item.title);
    router.push(`/music?q=${encodeURIComponent(item.title)}`, { scroll: false });
  };

  return (
    <>
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        {/* 高度不再写死 h-14：窄屏下导航会换到第二行，固定高度会把两行挤到框外
            （实测 390px 时第一行跑到 -8px、第二行溢出到 62px，等于被裁掉）。
            改成 min-h-14 让头部随内容长高。 */}
        <div className="max-w-6xl mx-auto px-4 min-h-14 flex items-center gap-3">
          <Link href="/" aria-label="PCR 首页" className="flex items-center shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-512.png" alt="PCR" className="w-7 h-7 rounded-lg" />
          </Link>

          {showSearch && (
            <form
              className="flex-1 max-w-xl hidden sm:block"
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch(query);
              }}
            >
              <div ref={searchHistory.containerRef} className="relative">
                <input
                  /*
                   * 电视遥控：输入框本身可被焦点环选中，按下 OK 键才真正弹软键盘。
                   * 默认的 Tab 序列里 input 就是可聚焦的，但 TV 焦点层按几何导航时
                   * 会被 form 的 flex 布局挤到导航之后；显式 tabIndex 让它稳定进列表。
                   */
                  tabIndex={0}
                  className={cn(
                    'input w-full h-9',
                    // 展开时：上圆角与外框沿用聚焦样式，底边改为内部分隔线，与下拉拼成同一面板
                    searchHistory.visible &&
                      'rounded-b-none border-accent border-b-line bg-surface-raised focus-visible:ring-0'
                  )}
                  aria-label="搜索影片"
                  placeholder="搜索影片..."
                  value={query}
                  maxLength={100}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory, pickMusic)}
                  role="combobox"
                  aria-expanded={searchHistory.visible}
                  aria-controls="header-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `header-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {searchHistory.visible && (
                  <SearchHistoryDropdown
                    id="header-search-history"
                    matches={searchHistory.matches}
                    suggestItems={searchHistory.suggestItems}
                    suggestLoading={searchHistory.suggestLoading}
                    activeIndex={searchHistory.activeIndex}
                    musicItems={searchHistory.musicItems}
                    onPickMusic={pickMusic}
                    onPick={pickHistory}
                    onRemove={searchHistory.remove}
                    onClearAll={searchHistory.clearAll}
                  />
                )}
              </div>
            </form>
          )}

          <div className="flex-1 sm:hidden" />

          {/* 窄屏防溢出：原本 6 个文字链接 + 主题 + 3 个图标按钮在 360px 下会顶到 452px，
              把整页撑出横向滚动条（/live、/devices 实测 clientWidth 360 / scrollWidth 452）。
              做法：允许换行（头部已改为 min-h-14 会跟着长高）+ 次要图标按需隐藏。
              注意「下载管理」不能隐藏：竖屏手机上没有别的入口能进下载列表，用户实测
              找不到（2026-12-25）。它常驻显示，只把「观看历史」在 <sm 时收起。 */}
          <nav className="flex flex-wrap items-center gap-1 ml-auto min-w-0">
            <HeaderLink href="/music" active={pathname.startsWith('/music')}>
              听歌
            </HeaderLink>
            <HeaderLink href="/" active={pathname === '/'}>
              影视
            </HeaderLink>
            <HeaderLink href="/devices" active={pathname.startsWith('/devices')}>
              遥控
            </HeaderLink>
            <HeaderLink href="/live" active={pathname.startsWith('/live')}>
              直播
            </HeaderLink>
            <HeaderLink href="/favorites" active={pathname.startsWith('/favorites')}>
              收藏
            </HeaderLink>
            <HeaderLink href="/about" active={pathname.startsWith('/about')}>
              关于
            </HeaderLink>
            <ThemeToggle />
            <IconButton label="观看历史" onClick={() => setHistoryOpen(true)} className="hidden sm:inline-flex">
              <Icon name="clock" />
            </IconButton>
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />
            </IconButton>
            <IconButton label="设置" onClick={() => setSettingsOpen(true)}>
              <Icon name="gear" />
            </IconButton>
          </nav>
        </div>
      </header>

      <SourceManagerDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
    </>
  );
}

function HeaderLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      data-tv-focusable
      className={cn(
        'px-2.5 py-1.5 rounded-md text-sm transition-colors',
        active ? 'text-content bg-hover' : 'text-muted hover:text-content'
      )}
    >
      {children}
    </Link>
  );
}

function IconButton({
  label,
  onClick,
  children,
  className,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  /** 允许调用方追加布局类（例如窄屏隐藏次要图标：hidden sm:inline-flex） */
  className?: string;
}) {
  return (
    <button
      data-tv-focusable
      className={cn('p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors', className)}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
