'use client';

/**
 * 遥控器页（controller）：手机/电脑打开此页，遥控同一 WiFi 下的电视端。
 *
 * 结构：
 * - 设备列表：3s 轮询 /api/device/list，点 receiver 进入遥控界面（选中存 state，
 *   配对由服务端 send 自动完成，无额外确认步骤）。
 * - 遥控界面：方向十字盘 + OK/返回/菜单/Home + 音量/静音 + 播放控制；
 *   触控板（相对移动映射 pointer，tap=click）；文本输入发送；推送当前页面媒体
 *   （音乐读 player-store/本地镜像，视频读最近观看记录，见 push-media-panel.tsx）。
 *
 * 长按：pointerdown 500ms 后以 300ms 间隔重复发送（longPress:true），
 * pointerup / pointerleave / pointercancel 停止。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { cn } from '@/lib/utils';
import {
  ensureDevice,
  keepHeartbeat,
  listDevices,
  sendCommand,
  type LocalDevice,
} from '@/lib/device-link/client';
import {
  type DeviceInfo,
  type RemoteKeyName,
} from '@/lib/device-link/protocol';
import { DevicePairScanner } from '@/components/device-pair-scanner';
import { parsePairTarget } from '@/lib/device-link/pairing';
import { DeviceFilePanel } from './device-file-panel';
import { PushMediaPanel } from './push-media-panel';
// 图标：项目未依赖 lucide-react，用内联 SVG（与 music-icons 同思路），避免新增依赖
type IconProps = { className?: string };
const I = ({ d, className, extra }: { d: string; className?: string; extra?: React.ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className || 'w-5 h-5'} aria-hidden="true">
    <path d={d} />
    {extra}
  </svg>
);
const ChevronUp = (p: IconProps) => <I {...p} d="m18 15-6-6-6 6" />;
const ChevronDown = (p: IconProps) => <I {...p} d="m6 9 6 6 6-6" />;
const ChevronLeft = (p: IconProps) => <I {...p} d="m15 18-6-6 6-6" />;
const ChevronRight = (p: IconProps) => <I {...p} d="m9 18 6-6-6-6" />;
const Circle = (p: IconProps) => <I {...p} d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20" />;
const ArrowLeft = (p: IconProps) => <I {...p} d="M19 12H5" extra={<path d="m12 19-7-7 7-7" />} />;
const Home = (p: IconProps) => <I {...p} d="M3 9.5 12 3l9 6.5" extra={<path d="M5 8v12h14V8" />} />;
const Menu = (p: IconProps) => <I {...p} d="M4 6h16" extra={<path d="M4 12h16M4 18h16" />} />;
const Volume2 = (p: IconProps) => <I {...p} d="M11 5 6 9H2v6h4l5 4V5Z" extra={<path d="M15.5 8.5a5 5 0 0 1 0 7M18.4 5.6a9 9 0 0 1 0 12.8" />} />;
const Volume1 = (p: IconProps) => <I {...p} d="M11 5 6 9H2v6h4l5 4V5Z" extra={<path d="M15.5 8.5a5 5 0 0 1 0 7" />} />;
const VolumeX = (p: IconProps) => <I {...p} d="M11 5 6 9H2v6h4l5 4V5Z" extra={<path d="m16 9 6 6M22 9l-6 6" />} />;
const Play = (p: IconProps) => <I {...p} d="M6 4v16l14-8L6 4Z" />;
const Pause = (p: IconProps) => <I {...p} d="M8 4v16" extra={<path d="M16 4v16" />} />;
const FastForward = (p: IconProps) => <I {...p} d="m3 5 8 7-8 7V5Z" extra={<path d="m13 5 8 7-8 7V5Z" />} />;
const Rewind = (p: IconProps) => <I {...p} d="m21 5-8 7 8 7V5Z" extra={<path d="m11 5-8 7 8 7V5Z" />} />;
const Square = (p: IconProps) => <I {...p} d="M5 5h14v14H5V5Z" />;
const Send = (p: IconProps) => <I {...p} d="m22 2-11 11" extra={<path d="M22 2 15 22l-4-9-9-4 20-7Z" />} />;
const MonitorSmartphone = (p: IconProps) => <I {...p} d="M2 4h16v10H2z" extra={<path d="M8 18h4M12 14v4M18 8h4v12h-6" />} />;
const FolderIcon = (p: IconProps) => <I {...p} d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />;

/** 长按重复发送的参数 */
const LONG_PRESS_DELAY_MS = 500;
const LONG_PRESS_REPEAT_MS = 300;

/** 按键 hook：单击发一次；长按 500ms 后开始 300ms 重复 */
function useKeyButton(myId: string | null, targetId: string | null, key: RemoteKeyName) {
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const delayRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fire = useCallback(
    (longPress: boolean) => {
      if (myId && targetId) {
        void sendCommand(myId, targetId, { type: 'remote-key', key, longPress });
      }
    },
    [myId, targetId, key]
  );

  const stop = useCallback(() => {
    if (delayRef.current) {
      clearTimeout(delayRef.current);
      delayRef.current = null;
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => stop, [stop]);

  const handlers = useMemo(
    () => ({
      onPointerDown: (e: React.PointerEvent) => {
        e.preventDefault();
        fire(false);
        delayRef.current = setTimeout(() => {
          timerRef.current = setInterval(() => fire(true), LONG_PRESS_REPEAT_MS);
        }, LONG_PRESS_DELAY_MS);
      },
      onPointerUp: stop,
      onPointerLeave: stop,
      onPointerCancel: stop,
    }),
    [fire, stop]
  );

  return handlers;
}

/** 键位按钮外观 */
function KeyButton({
  handlers,
  children,
  ariaLabel,
  className,
}: {
  handlers: Record<string, unknown>;
  children: React.ReactNode;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      className={cn(
        'select-none touch-none flex items-center justify-center rounded-xl',
        'bg-surface-raised border border-line text-content active:bg-hover active:scale-95',
        'transition-transform h-12 w-12',
        className
      )}
      {...handlers}
    >
      {children}
    </button>
  );
}

export default function DevicesPage() {
  const [my, setMy] = useState<LocalDevice | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [target, setTarget] = useState<DeviceInfo | null>(null);
  const [text, setText] = useState('');
  const [filesOpen, setFilesOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const startedRef = useRef(false);
  const autoPairedRef = useRef(false);

  // 进入页面：注册 controller + 心跳
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    let stopHb: (() => void) | null = null;
    ensureDevice('controller', '手机遥控').then((dev) => {
      if (dev) {
        setMy(dev);
        stopHb = keepHeartbeat(dev.id);
      }
    });
    return () => stopHb?.();
  }, []);

  // 设备列表轮询：3s 一次，只显示 receiver
  useEffect(() => {
    if (!my) return;
    let stopped = false;
    const tick = async () => {
      const list = await listDevices(my.id);
      if (!stopped) {
        // 只列接收端；电视上的调试页（?receiver=1）与手机同机运行时也会把自己列出来，
        // 那会让人误以为「设备还能控制自己」，所以连自己也一并排除。
        // 只列接收端，且排除自己：电视上的调试页（?receiver=1，用于在同一台机器上
        // 自我验证）会把自己注册成接收端，列出来会让人以为「设备能控制自己」。
        setDevices(list.filter((d) => d.id !== my.id && d.role === 'receiver'));
      }
    };
    tick();
    const timer = setInterval(tick, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [my]);

  /**
   * 扫码后在本机完成配对：交给服务端去联系电视兑换票据，成功后直接展开那台电视的遥控面板。
   * 全程不离开本 App —— 手机壳 WebView 不允许主框架跨站跳转。
   */
  const pairWithTv = async (t: { base: string; ticket: string }) => {
    if (!my) return;
    setPairing(true);
    try {
      const res = await fetch('/api/device/remote-redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: t.base, ticket: t.ticket, controllerId: my.id }),
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        device?: DeviceInfo | null;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.device) {
        setPairError(data.error || '配对失败，请确认手机和电视在同一 WiFi 后重试');
        return;
      }
      setPairError(null);
      const device = data.device;
      // 立刻进遥控面板，不用等下一轮 3s 轮询
      setDevices((prev) => (prev.some((d) => d.id === device.id) ? prev : [...prev, device]));
      setTarget(device);
    } catch {
      setPairError('配对失败，请检查网络后重试');
    } finally {
      setPairing(false);
    }
  };

  // 手动输入电视地址时（设备互连页的「连接」按钮）会带 ?host=&tk= 回来，进入页面自动配对一次。
  // 用 searchParams 而不是 useSearchParams，避免整页需要 Suspense 边界。
  useEffect(() => {
    if (!my || autoPairedRef.current) return;
    autoPairedRef.current = true;
    const sp = new URLSearchParams(window.location.search);
    const host = sp.get('host') || '';
    const tk = sp.get('tk') || '';
    if (!host) return;
    const parsed = parsePairTarget(host);
    if (!parsed) {
      setPairError('电视地址格式不正确');
      return;
    }
    void pairWithTv({ base: parsed.base, ticket: tk });
    // pairWithTv 依赖 my，只应在 my 就绪后跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [my]);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 max-w-2xl w-full mx-auto px-4 py-6">
        {!target ? (
          <section>
            <h1 className="text-xl font-semibold text-content mb-1">设备互连</h1>
            <p className="text-sm text-muted mb-4">
              选择同一 WiFi 下的接收端（电视/桌面）开始遥控。
            </p>
            <div className="mb-4">
              <DevicePairScanner
                onResolved={(t) => {
                  // 扫码拿到的是电视的地址，但**不能跳过去**：手机壳的 WebView 只允许主框架
                  // 留在同源地址，跨站会被丢给系统浏览器（那里没有壳注入、没有登录态）。
                  // 正确做法是让本机服务去联系电视，把票据换成配对关系，配好后直接展开遥控面板。
                  void pairWithTv(t);
                }}
              />
              {pairing && (
                <p className="mt-2 text-sm text-muted" role="status">
                  正在连接电视…
                </p>
              )}
              {pairError && (
                <p className="mt-2 text-sm text-red-500" role="alert">
                  {pairError}
                </p>
              )}
            </div>
            <div className="space-y-2">
              {devices.length === 0 && (
                <div className="rounded-2xl bg-surface border border-line p-6 text-center text-sm text-muted">
                  暂无可用接收端。请在电视端打开 PCR（或桌面端访问时加 ?receiver=1）。
                </div>
              )}
              {devices.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setTarget(d)}
                  className="w-full flex items-center gap-3 rounded-2xl bg-surface border border-line px-4 py-3 text-left hover:bg-hover transition-colors"
                >
                  <span className="text-content">
                    <MonitorSmartphone className="w-4 h-4" />
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm text-content truncate">{d.name}</span>
                    <span className="block text-xs text-muted">
                      {d.platform === 'unknown' ? '设备' : d.platform}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'w-2 h-2 rounded-full shrink-0',
                      d.online ? 'bg-green-500' : 'bg-muted'
                    )}
                    aria-label={d.online ? '在线' : '离线'}
                  />
                </button>
              ))}
            </div>
          </section>
        ) : (
          <RemotePanel
            my={my}
            target={target}
            onBack={() => setTarget(null)}
            text={text}
            setText={setText}
            onOpenFiles={() => setFilesOpen(true)}
          />
        )}
        {target && (
          <DeviceFilePanel
            open={filesOpen}
            my={my}
            target={target}
            onClose={() => setFilesOpen(false)}
          />
        )}
      </main>
      <SiteFooter />
    </div>
  );
}

/** 遥控面板：触控板 + 按键 + 文本 + 推送 */
function RemotePanel({
  my,
  target,
  onBack,
  text,
  setText,
  onOpenFiles,
}: {
  my: LocalDevice | null;
  target: DeviceInfo;
  onBack: () => void;
  text: string;
  setText: (v: string) => void;
  onOpenFiles: () => void;
}) {
  const from = my?.id ?? null;
  const to = target.id;

  const up = useKeyButton(from, to, 'up');
  const down = useKeyButton(from, to, 'down');
  const left = useKeyButton(from, to, 'left');
  const right = useKeyButton(from, to, 'right');
  const ok = useKeyButton(from, to, 'ok');
  const back = useKeyButton(from, to, 'back');
  const menu = useKeyButton(from, to, 'menu');
  const home = useKeyButton(from, to, 'home');
  const volUp = useKeyButton(from, to, 'volume-up');
  const volDown = useKeyButton(from, to, 'volume-down');
  const mute = useKeyButton(from, to, 'mute');
  const playPause = useKeyButton(from, to, 'play-pause');
  const stopKey = useKeyButton(from, to, 'stop');
  const seekFwd = useKeyButton(from, to, 'seek-forward');
  const seekBack = useKeyButton(from, to, 'seek-back');

  // ---- 触控板：相对移动映射 pointer 命令（1920x1080 逻辑坐标基准）----
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const movedRef = useRef(false);
  const [touchActive, setTouchActive] = useState(false);

  const onPadDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    lastPointRef.current = { x: e.clientX, y: e.clientY };
    movedRef.current = false;
    setTouchActive(true);
  };
  const onPadMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const last = lastPointRef.current;
    if (!last || !from) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    lastPointRef.current = { x: e.clientX, y: e.clientY };
    if (dx === 0 && dy === 0) return;
    movedRef.current = true;
    // 把本机位移换算成 1920x1080 逻辑坐标位移；x/y 用屏幕中心做基准点
    void sendCommand(from, to, {
      type: 'pointer',
      x: 960 + dx * (1920 / window.innerWidth),
      y: 540 + dy * (1080 / window.innerHeight),
      width: 1920,
      height: 1080,
    });
  };
  const onPadUp = (e: React.PointerEvent<HTMLDivElement>) => {
    lastPointRef.current = null;
    setTouchActive(false);
    // 几乎没移动 → 视为 tap，发送 click
    if (!movedRef.current && from) {
      void sendCommand(from, to, {
        type: 'pointer',
        x: 960,
        y: 540,
        click: true,
        width: 1920,
        height: 1080,
      });
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // 指针已被释放，忽略
    }
  };

  // ---- 文本发送 ----
  const sendText = () => {
    const t = text.trim();
    if (!t || !from) return;
    void sendCommand(from, to, { type: 'text', text: t });
    setText('');
  };

  return (
    <section>
      <div className="flex items-center gap-3 mb-4">
        <button
          type="button"
          onClick={onBack}
          className="px-3 py-1.5 rounded-lg bg-surface border border-line text-sm text-content hover:bg-hover"
        >
          ← 换设备
        </button>
        <h1 className="flex-1 text-lg font-semibold text-content truncate">遥控：{target.name}</h1>
        <button
          type="button"
          data-tv-focusable
          onClick={onOpenFiles}
          aria-label="打开文件互传"
          className="shrink-0 px-3 py-1.5 rounded-lg bg-accent text-white text-sm flex items-center gap-1"
        >
          <FolderIcon className="w-4 h-4" />
          文件互传
        </button>
      </div>

      {/* 触控板 */}
      <div
        role="application"
        aria-label="触控板"
        className={cn(
          'h-40 rounded-2xl bg-surface border border-line mb-4 select-none touch-none',
          'flex items-center justify-center text-xs text-muted',
          touchActive && 'border-accent'
        )}
        onPointerDown={onPadDown}
        onPointerMove={onPadMove}
        onPointerUp={onPadUp}
        onPointerCancel={onPadUp}
      >
        滑动移动指针 · 轻点确认
      </div>

      {/* 方向十字盘 + OK */}
      <div className="grid grid-cols-3 gap-2 w-fit mx-auto mb-4">
        <span />
        <KeyButton ariaLabel="上" handlers={up}><ChevronUp className="w-5 h-5" /></KeyButton>
        <span />
        <KeyButton ariaLabel="左" handlers={left}><ChevronLeft className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="确认" handlers={ok} className="rounded-full"><Circle className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="右" handlers={right}><ChevronRight className="w-5 h-5" /></KeyButton>
        <span />
        <KeyButton ariaLabel="下" handlers={down}><ChevronDown className="w-5 h-5" /></KeyButton>
        <span />
      </div>

      {/* 返回/菜单/Home/静音 + 音量加减 */}
      <div className="grid grid-cols-4 gap-2 max-w-xs mx-auto mb-4">
        <KeyButton ariaLabel="返回" handlers={back}><ArrowLeft className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="菜单" handlers={menu}><Menu className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="主页" handlers={home}><Home className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="静音" handlers={mute}><VolumeX className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="音量减" handlers={volDown}><Volume1 className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="音量加" handlers={volUp}><Volume2 className="w-5 h-5" /></KeyButton>
        <span />
        <span />
      </div>

      {/* 播放控制 */}
      <div className="grid grid-cols-4 gap-2 max-w-md mx-auto mb-4">
        <KeyButton ariaLabel="快退" handlers={seekBack}><Rewind className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="播放暂停" handlers={playPause}><Play className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="暂停" handlers={playPause}><Pause className="w-5 h-5" /></KeyButton>
        <KeyButton ariaLabel="停止" handlers={stopKey}><Square className="w-5 h-5" /></KeyButton>
        <span />
        <KeyButton ariaLabel="快进" handlers={seekFwd} className="col-span-2 w-auto"><FastForward className="w-5 h-5" /></KeyButton>
      </div>

      {/* 文本输入 */}
      <div className="flex gap-2 max-w-md mx-auto mb-4">
        <input
          className="input flex-1 h-10"
          placeholder="输入文字发送到电视"
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') sendText();
          }}
        />
        <button
          type="button"
          onClick={sendText}
          disabled={!text.trim()}
          className="px-4 h-10 rounded-lg bg-accent text-white text-sm disabled:opacity-50 flex items-center gap-1"
        >
          <Send className="w-4 h-4" />
          发送
        </button>
      </div>

      {/* 推送当前页面媒体：真实读取「正在听的歌 / 最近在看的影片」，拿不到就禁用并写明原因 */}
      <PushMediaPanel my={my} target={target} />
    </section>
  );
}