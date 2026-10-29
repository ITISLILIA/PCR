'use client';

/**
 * 电视/桌面端「接收器」：挂 layout 后渲染 null（无 UI），后台默默干活。
 *
 * 激活条件（满足其一）：
 * - 壳注入 window.__SHELL_PLATFORM__ === 'androidtv'（电视环境）；
 * - URL 带 ?receiver=1（桌面浏览器手动开启调试/接收）。
 *
 * 收到命令后的执行策略：
 * - remote-key：映射成 document 派发 KeyboardEvent，页面里已有键盘监听的
 *   播放器/焦点系统自然响应（复用 TvFocusRoot 的按键语义）。back 特殊：
 *   直接 history.back()，语义最贴近遥控器返回键。
 * - pointer：把 controller 的逻辑坐标（1920x1080 基准）换算成 client 坐标，
 *   click 时在目标点补一串 mousedown/mouseup/click。
 * - scroll：window.scrollBy。
 * - text：写到当前 focus 的输入框（没有就忽略）。
 * - push-media：video 跳 /watch，music 跳 /music 并把待播项存 sessionStorage
 *   （key 'libretv-music-push'，/music 页后续接队）。
 * - pair-accept：忽略（服务端 send 已自动配对）。
 */

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ensureDevice,
  useDevicePolling,
} from '@/lib/device-link/client';
import type {
  DeviceCommand,
  PushMediaPayload,
  RemoteKeyName,
} from '@/lib/device-link/protocol';

/** remote-key → 键盘 key 映射（KeyboardEvent.key 值） */
const KEY_MAP: Record<RemoteKeyName, string | null> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  ok: 'Enter',
  back: null, // 特殊：history.back()
  menu: 'm',
  home: 'Home',
  'play-pause': ' ',
  stop: 's',
  'seek-forward': 'ArrowRight',
  'seek-back': 'ArrowLeft',
  // 音量简化处理：Shift+方向键（播放器若有自定义监听会接住）
  'volume-up': 'ArrowUp',
  'volume-down': 'ArrowDown',
  mute: 'M',
};

/** 派发一组完整键盘事件（keydown + keyup），播放器侧一般监听 keydown */
function dispatchKey(key: string, shift = false) {
  const init: KeyboardEventInit = { key, shiftKey: shift, bubbles: true, cancelable: true };
  const target = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement
    : document;
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
}

/** 在目标点派发点击（mousedown/mouseup/click），elementFromPoint 找真实元素 */
function dispatchClickAt(clientX: number, clientY: number) {
  const el = document.elementFromPoint(clientX, clientY);
  if (!el) return;
  const init: MouseEventInit = {
    clientX,
    clientY,
    bubbles: true,
    cancelable: true,
    view: window,
  };
  el.dispatchEvent(new MouseEvent('mousedown', init));
  el.dispatchEvent(new MouseEvent('mouseup', init));
  el.dispatchEvent(new MouseEvent('click', init));
}

/** text 命令：优先写当前 focus 的输入框 */
function handleText(text: string) {
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    // 用原生 setter 触发 React 受控组件的 onChange
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, el.value + text);
    } else {
      el.value += text;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/** push-media：跳转对应页面 */
function handlePushMedia(router: ReturnType<typeof useRouter>, media: PushMediaPayload) {
  const title = media.title || '';
  if (media.kind === 'music') {
    try {
      sessionStorage.setItem('libretv-music-push', JSON.stringify(media));
    } catch {
      // 存储不可用也照跳
    }
    router.push('/music');
    return;
  }
  const params = new URLSearchParams({ url: media.url });
  if (title) params.set('title', title);
  router.push('/watch?' + params.toString());
}

/** 执行一条命令 */
function executeCommand(router: ReturnType<typeof useRouter>, command: DeviceCommand) {
  switch (command.type) {
    case 'remote-key': {
      if (command.key === 'back') {
        history.back();
        return;
      }
      const key = KEY_MAP[command.key];
      if (key) {
        // 音量键简化为 Shift+方向键
        const shift = command.key === 'volume-up' || command.key === 'volume-down';
        dispatchKey(key, shift);
      }
      return;
    }
    case 'pointer': {
      const baseW = command.width || 1920;
      const baseH = command.height || 1080;
      const x = (command.x / baseW) * window.innerWidth;
      const y = (command.y / baseH) * window.innerHeight;
      if (command.click) {
        dispatchClickAt(x, y);
      } else {
        // 移动：只做 hover 语义的 mousemove，页面里有需要可监听
        const el = document.elementFromPoint(x, y);
        el?.dispatchEvent(
          new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true })
        );
      }
      return;
    }
    case 'scroll': {
      window.scrollBy(command.dx, command.dy);
      return;
    }
    case 'text': {
      handleText(command.text);
      return;
    }
    case 'push-media': {
      handlePushMedia(router, command.media);
      return;
    }
    case 'pair-accept': {
      // 服务端已自动配对，无需处理
      return;
    }
  }
}

/** 是否激活接收器：TV 壳环境或 URL ?receiver=1 */
function shouldActivate(): boolean {
  if (typeof window === 'undefined') return false;
  const shell = (window as unknown as { __SHELL_PLATFORM__?: string }).__SHELL_PLATFORM__;
  if (shell === 'androidtv') return true;
  try {
    return new URLSearchParams(window.location.search).get('receiver') === '1';
  } catch {
    return false;
  }
}

export function TvDeviceLinkReceiver() {
  const router = useRouter();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const routerRef = useRef(router);
  routerRef.current = router;

  useEffect(() => {
    if (!shouldActivate()) return;
    let alive = true;
    // 注册接收端（失败下一轮心跳会重试）
    const register = () => {
      ensureDevice('receiver', '电视接收端').then((dev) => {
        if (alive && dev) setDeviceId(dev.id);
      });
    };
    register();
    // 接收端也要保心跳（8s 超时，5s 一拍足够）
    const hb = setInterval(register, 5000);
    return () => {
      alive = false;
      clearInterval(hb);
    };
  }, []);

  useDevicePolling(deviceId, (command) => executeCommand(routerRef.current, command));

  return null;
}
