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
 * - file-arrived：files 只走独立端点，这条命令只带元数据。收到后在电视上弹一个
 *   D-pad 可操作的卡片（「查看/稍后」），点是则跳到 /devices?files=1 的互传面板，
 *   由那边流式下载（电视端不自动下载，避免大文件在无人值守时吃掉存储）。
 * - pair-accept：忽略（服务端 send 已自动配对）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ensureDevice,
  useDevicePolling,
} from '@/lib/device-link/client';
import type {
  DeviceCommand,
  IncomingFileMeta,
  PushMediaPayload,
  RemoteKeyName,
} from '@/lib/device-link/protocol';
import { formatBytes } from '@/lib/device-link/file-protocol';
import { downloadTransfer } from '@/lib/device-link/file-client';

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

/** file-arrived 的可选回调（由组件注入，用于弹提示卡片） */
type FileArrivedHandler = (file: IncomingFileMeta) => void;

/** 执行一条命令 */
function executeCommand(
  router: ReturnType<typeof useRouter>,
  command: DeviceCommand,
  onFileArrived: FileArrivedHandler
) {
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
    case 'file-arrived': {
      // 文件本体不在命令里（见 protocol.ts 的 IncomingFileMeta 注释），这里只弹提示
      onFileArrived(command.file);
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

/**
 * 文件到达提示卡片（TV 端）：D-pad 可聚焦，OK 直接保存到本机，返回键/稍后关掉。
 *
 * 为什么不做「跳转到互传页面」：电视端没有「选文件」的需求（它只接收），
 * 多一跳反而让遥控器用户多点两次。直接下载并落盘最省事。
 *
 * 位置固定在右下角，不遮挡播放器中央控制区；所有按钮带 data-tv-focusable，
 * 由 tv-focus 的空间导航接管（方向键移到卡片、OK 触发）。
 */
function IncomingFileToast({
  file,
  receiverId,
  onDismiss,
}: {
  file: IncomingFileMeta;
  receiverId: string | null;
  onDismiss: () => void;
}) {
  const [state, setState] = useState<
    | { kind: 'idle' }
    | { kind: 'saving'; percent: number; loaded: number }
    | { kind: 'saved'; message: string }
    | { kind: 'error'; message: string }
  >({ kind: 'idle' });

  const save = useCallback(async () => {
    if (!receiverId) {
      setState({ kind: 'error', message: '接收端未就绪，请稍后重试' });
      return;
    }
    setState({ kind: 'saving', percent: 0, loaded: 0 });
    // 电视端没有 FS Access：聚合到内存再触发浏览器下载（与 download-saver 的 memory 分支一致）
    const chunks: Uint8Array[] = [];
    try {
      const result = await downloadTransfer({
        id: file.id,
        viewer: receiverId,
        sink: {
          async write(data) {
            chunks.push(data);
          },
          async close() {
            const blob = new Blob(chunks.map((c) => c.buffer as ArrayBuffer));
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = file.fileName;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);
          },
          async abort() {
            chunks.length = 0;
          },
        },
        onProgress: (p) => setState({ kind: 'saving', percent: p.percent, loaded: p.loaded }),
      });
      if (result.verified === false) {
        setState({ kind: 'saved', message: '已保存，但 sha256 校验不一致' });
      } else {
        setState({ kind: 'saved', message: '已保存 ' + formatBytes(result.bytes) });
      }
    } catch (err) {
      chunks.length = 0;
      setState({ kind: 'error', message: err instanceof Error ? err.message : '保存失败' });
    }
  }, [file.id, file.fileName, receiverId]);

  return (
    <div
      role="alertdialog"
      aria-label="收到文件"
      data-tv-scroll
      className="fixed bottom-6 right-6 z-[60] w-80 max-w-[90vw] rounded-2xl border border-line bg-surface p-4 shadow-lg animate-slide-up"
    >
      <p className="text-sm font-semibold text-content mb-1 truncate" title={file.fileName}>
        收到文件：{file.fileName}
      </p>
      <p className="text-xs text-muted mb-2">
        {file.fromName} · {formatBytes(file.size)}
      </p>

      {state.kind === 'saving' && (
        <div className="mb-2" role="status" aria-live="polite">
          <p className="text-xs text-muted mb-1">
            保存中 {formatBytes(state.loaded)} / {formatBytes(file.size)}（{state.percent}%）
          </p>
          <div className="h-1.5 rounded-full bg-chip overflow-hidden">
            <div className="h-full bg-accent transition-[width] duration-150" style={{ width: state.percent + '%' }} />
          </div>
        </div>
      )}
      {state.kind === 'saved' && (
        <p className="text-xs text-muted mb-2" role="status">
          {state.message}
        </p>
      )}
      {state.kind === 'error' && (
        <p className="text-xs text-accent mb-2 break-words" role="alert">
          {state.message}
        </p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          data-tv-focusable
          autoFocus
          disabled={state.kind === 'saving' || state.kind === 'saved'}
          onClick={() => void save()}
          className="flex-1 h-10 rounded-lg bg-accent text-on-accent text-sm font-medium disabled:opacity-50"
        >
          {state.kind === 'saving' ? '保存中…' : state.kind === 'error' ? '重试' : '保存到本机'}
        </button>
        <button
          type="button"
          data-tv-focusable
          onClick={onDismiss}
          className="px-4 h-10 rounded-lg bg-chip border border-line text-sm text-content"
        >
          关闭
        </button>
      </div>
    </div>
  );
}

export function TvDeviceLinkReceiver() {
  const router = useRouter();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<IncomingFileMeta | null>(null);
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

  const onFileArrived = useCallback((file: IncomingFileMeta) => {
    setIncoming(file);
  }, []);

  useDevicePolling(deviceId, (command) =>
    executeCommand(routerRef.current, command, onFileArrived)
  );

  // 卡片 15 秒自动收起，避免一直占着大屏右下角
  useEffect(() => {
    if (!incoming) return;
    const timer = setTimeout(() => setIncoming(null), 15_000);
    return () => clearTimeout(timer);
  }, [incoming]);

  if (!incoming) return null;
  return (
    <IncomingFileToast
      file={incoming}
      receiverId={deviceId}
      onDismiss={() => setIncoming(null)}
    />
  );
}
