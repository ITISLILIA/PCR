'use client';

import { useEffect, useState } from 'react';
import { DOWNLOAD_SITE, CLIENT_VERSION, compareVersion } from '@/lib/client-version';

/**
 * 全站常驻的新版本提示条。
 *
 * 为什么要有它：版本详情页只在用户主动点进「设置 → 关于 → 版本详情」时才会检查更新，
 * 绝大多数人根本看不到「有新版本」这件事。这里在应用启动后自动检查一次，
 * 有新版本就在顶部弹一条可关闭的提示，用户点一下直接去下载。
 *
 * 只做提示不做自动更新：安装包都在下载站，跨平台产物不同（APK / TV / Windows / macOS），
 * 由用户自己选对应包更稳妥。
 */

const STORAGE_KEY = 'pcr:dismissed-version';

export function UpdateNotifier() {
  const [latest, setLatest] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(true);
  /** 精简版与完整版是两条发布线，精简版用户不跟完整版版本号，不提示 */
  const [silent, setSilent] = useState(true);

  useEffect(() => {
    // 用户点过「以后再说」就把那个版本号记下来，不再重复骚扰；
    // 下次发的新版本号不同，仍会正常提示
    let skipped = '';
    try {
      skipped = localStorage.getItem(STORAGE_KEY) || '';
    } catch {
      skipped = '';
    }

    fetch(DOWNLOAD_SITE + 'LATEST_VERSION.txt', { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : null))
      .then((t) => {
        const v = (t || '').trim().split(/\s/)[0];
        if (!v || !/^\d+\.\d+\.\d+$/.test(v)) return;
        if (compareVersion(v, CLIENT_VERSION) <= 0) return;
        if (v === skipped) return;
        setLatest(v);
        setDismissed(false);
      })
      .catch(() => {});

    fetch('/api/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setSilent(d?.lite === true))
      .catch(() => {});
  }, []);

  if (!latest || dismissed || silent) return null;

  const close = () => {
    setDismissed(true);
    try {
      localStorage.setItem(STORAGE_KEY, latest);
    } catch {
      /* 隐私模式下写不了 localStorage，就只是本次会话内不再显示 */
    }
  };

  return (
    <div className="fixed inset-x-0 top-0 z-[80] flex justify-center px-3 pt-2 no-print">
      <div className="flex w-full max-w-2xl items-center gap-3 rounded-xl border border-accent/30 bg-surface/95 px-3 py-2 shadow-lg backdrop-blur">
        <span className="text-accent" aria-hidden>
          ⬆
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <span className="font-semibold text-content">发现新版本 {latest}</span>
          <span className="ml-2 text-xs text-muted">
            当前 {CLIENT_VERSION}
          </span>
        </div>
        <a
          href={DOWNLOAD_SITE}
          target="_blank"
          rel="noopener noreferrer"
          className="btn-primary shrink-0 rounded-lg px-3 py-1.5 text-xs no-underline"
          onClick={close}
        >
          去下载
        </a>
        <button
          type="button"
          onClick={close}
          aria-label="关闭更新提示"
          className="shrink-0 rounded-md px-2 py-1 text-muted hover:text-content"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
