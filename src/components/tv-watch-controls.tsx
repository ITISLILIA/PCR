'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { getBackRouter, requestNativeToast } from '@/lib/tv-focus';

/**
 * 播放页的 TV 遥控增强（只在 TV 环境挂载，普通浏览器/手机返回 null、零副作用）。
 *
 * 核心取舍：**只接管左/右/OK，不接管上/下**——
 * 电视遥控器本身有音量键，若把上/下吞进播放器，遥控器就"困"在播放器里，无法移到选集/换源/返回；
 * 上/下键因此始终用于在页面控件之间移动焦点（见 src/lib/tv-focus.ts 的几何导航）。
 *
 * 提供的快捷操作：
 * - 返回键：优先关闭打开中的弹层（切换资源/详情），其次离开播放页；
 * - 按 `m` / 菜单键：打开「切换资源」弹层（无需用遥控器一路按到按钮）；
 * - 按 `n` / `p`：下一集 / 上一集（音量键或上/下键之外的第二选择）；
 * - 播放中通过壳桥接 keep-awake-on 保持屏幕常亮（退出时关掉）。
 */
export function TvWatchControls({
  onOpenSwitchSource,
  onPrevEpisode,
  onNextEpisode,
  switchOpen,
  onCloseSwitch,
  canPrev,
  canNext,
}: {
  onOpenSwitchSource: () => void;
  onPrevEpisode: () => void;
  onNextEpisode: () => void;
  switchOpen: boolean;
  onCloseSwitch: () => void;
  canPrev: boolean;
  canNext: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const stateRef = useRef({ onOpenSwitchSource, onPrevEpisode, onNextEpisode, switchOpen, onCloseSwitch, canPrev, canNext });
  stateRef.current = { onOpenSwitchSource, onPrevEpisode, onNextEpisode, switchOpen, onCloseSwitch, canPrev, canNext };

  // 返回键：弹层优先，其次离开播放页
  useEffect(() => {
    const handle = getBackRouter().register({
      priority: 80,
      handler: () => {
        const s = stateRef.current;
        if (s.switchOpen) {
          s.onCloseSwitch();
          return true;
        }
        // 全屏播放中先退出全屏
        if (typeof document !== 'undefined' && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
          return true;
        }
        // 播放页没有可视的返回按钮：返回键直接返回上一页/首页
        router.push('/');
        return true;
      },
    });
    return () => handle.dispose();
  }, [router, pathname]);

  // 快捷键：m 换源 / n 下一集 / p 上一集（键盘或带键盘的遥控器）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const s = stateRef.current;
      if (e.key === 'm' || e.key === 'M' || e.key === 'ContextMenu') {
        e.preventDefault();
        s.onOpenSwitchSource();
      } else if ((e.key === 'n' || e.key === 'N') && s.canNext) {
        e.preventDefault();
        s.onNextEpisode();
      } else if ((e.key === 'p' || e.key === 'P') && s.canPrev) {
        e.preventDefault();
        s.onPrevEpisode();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  // 播放页常亮（电视上看片不能被屏保打断）
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void import('@/lib/shell-bridge')
      .then((bridge) => {
        if (cancelled) return;
        bridge.shellKeepAwake(true);
        dispose = () => bridge.shellKeepAwake(false);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  return null;
}

/** TV 播放页顶部的遥控提示（让用户知道 m / n / p 与上下的用途） */
export function TvWatchHints() {
  return (
    <p className="hidden md:flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-faint mt-2">
      <span>遥控：◀ ▶ 快退/快进 10 秒 · 长按 60 秒</span>
      <span>OK 播放/暂停</span>
      <span>▲ ▼ 移动焦点（选集 / 换源）</span>
      <span>M 换源 · N 下一集 · P 上一集</span>
      <span>返回 回首页</span>
    </p>
  );
}

/** 供壳测试/调试使用：电视上按菜单键会派发 tv-menu 事件 */
export function notifyTv(message: string) {
  if (typeof window !== 'undefined') requestNativeToast(window, message);
}
