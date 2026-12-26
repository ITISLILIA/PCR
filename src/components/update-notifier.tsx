'use client';

import { useEffect, useState } from 'react';
import { DOWNLOAD_SITE, CLIENT_VERSION, compareVersion } from '@/lib/client-version';
import { isShell } from '@/lib/shell-bridge';

/**
 * 兜底源：GitHub 上的 package.json（走 jsDelivr 的 gh 通道，比 raw.githubusercontent 稳）。
 * 仓库根目录的 CLIENT_VERSION.txt 与 CLIENT_VERSION 同源（都是 PCR 发版号），
 * 由发版脚本一并更新；package.json 的 version 也已统一成同一个号。
 * 仓库私有/被封时这里也取不到，那就只剩下载站一条路，不会误报。
 */
const GITHUB_VERSION_FILE = 'https://cdn.jsdelivr.net/gh/ITISLILIA/PCR@main/CLIENT_VERSION.txt';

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
  /**
   * 精简版与完整版是两条发布线，精简版用户不跟完整版版本号，不提示。
   * 初值必须是 false 而不是 true：/api/status 请求失败（离线、内嵌服务未就绪、
   * 代理拦截）时永远不会置 false，提示条就被永久静默掉了 —— 这正是
   * 「加了检查更新但从来没看见过」的原因之一。
   */
  const [silent, setSilent] = useState(false);

  /**
   * 冷启动只查一次并不可靠：应用刚起来时内嵌服务可能还没就绪，
   * 手机切回前台、壳里恢复页面时也不会重新挂载。所以
   * ①挂载后 2.5s 补查一次；②页面重新可见时再查；
   * ③整页在线事件（壳从后台回前台）时再查。
   */
  const [retryTick, setRetryTick] = useState(0);

  /**
   * 只有原生壳需要「有新版本」提示。
   *
   * 网页版（pcr.lili123.eu.org）本身就是服务器上最新那份，而 LATEST_VERSION.txt
   * 记的是**安装包**版本号，两者没有可比性 —— 不加这个判断，线上网页版会一直
   * 误报「发现新版本 2.0.68（当前 2.0.57）」。
   */
  const inShell = typeof window !== 'undefined' && isShell();

  useEffect(() => {
    if (!inShell) return;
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
        if (!v || !/^\d+\.\d+\.\d+(?:-sp\d+)?$/i.test(v)) return;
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
  }, [retryTick]);

  /**
   * 交叉验证：下载站文件取不到时（大陆访问 www 常被 Cloudflare 拖到境外节点、
   * 或者壳里内嵌服务还没起来），补查一次 GitHub 仓库的 package.json。
   * 两者都不通就什么都不做 —— 宁可不提示，也不报假版本。
   */
  useEffect(() => {
    if (!inShell) return;
    if (latest) return;
    const timer = window.setTimeout(() => {
      fetch(GITHUB_VERSION_FILE, { cache: 'no-store' })
        .then((r) => (r.ok ? r.text() : null))
        .then((t) => {
          const v = (t || '').trim().split(/\s/)[0];
          if (!/^\d+\.\d+\.\d+(?:-sp\d+)?$/i.test(v)) return;
          if (compareVersion(v, CLIENT_VERSION) <= 0) return;
          let skipped = '';
          try {
            skipped = localStorage.getItem(STORAGE_KEY) || '';
          } catch {
            skipped = '';
          }
          if (v === skipped) return;
          setLatest(v);
          setDismissed(false);
        })
        .catch(() => {});
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [latest]);

  // 补查：挂载后 2.5 秒再来一次（内嵌服务首帧常常还没就绪），
  // 以及页面重新可见 / 恢复在线时再查一次。只补两次，不做轮询。
  useEffect(() => {
    if (!inShell) return;
    let done = false;
    const kick = () => {
      if (done) return;
      done = true;
      setRetryTick((n) => n + 1);
    };
    const timer = window.setTimeout(kick, 2500);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && latest === null) setRetryTick((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [latest]);

  if (!inShell || !latest || dismissed || silent) return null;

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
