/**
 * 设备互连（device-link）浏览器侧客户端。
 *
 * 只做三件事：
 * 1. ensureDevice —— 注册本机（localStorage 记住 id，之后同一 id 重复注册即心跳刷新）；
 * 2. 轮询 —— receiver 用 useDevicePolling 拉 /api/device/poll；
 * 3. 发送/列举 —— controller 用 sendCommand / listDevices。
 *
 * 心跳：controller 定期 ensureDevice 即可（register 端点带 id 就刷新心跳）。
 */
'use client';

import { useEffect, useRef } from 'react';
import {
  CONTROLLER_HEARTBEAT_MS,
  TV_POLL_INTERVAL_MS,
  normalizePlatform,
  type DeviceCommand,
  type DeviceInfo,
  type DevicePlatform,
  type DeviceRole,
  type DeviceEnvelope,
  type PushMediaPayload,
} from './protocol';

/** localStorage key：device id 按 role 分开存，避免遥控和接收端互相覆盖 */
function deviceIdKey(role: DeviceRole) {
  return role === 'receiver' ? 'libretv-device-id-receiver' : 'libretv-device-id-controller';
}

/** 读取壳注入的平台标记；拿不到就用 userAgent 粗略推断 */
function detectPlatform(): DevicePlatform {
  if (typeof window === 'undefined') return 'unknown';
  const shell = (window as unknown as { __SHELL_PLATFORM__?: string }).__SHELL_PLATFORM__;
  if (shell) return normalizePlatform(shell);
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('android tv') || ua.includes('google tv')) return 'androidtv';
  if (ua.includes('android')) return 'android';
  if (ua.includes('windows')) return 'windows';
  if (ua.includes('mac os')) return 'mac';
  return 'web';
}

/** 本设备信息（不含 role，role 不需要上报展示） */
export interface LocalDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
}

/**
 * 注册（或心跳刷新）本设备。id 存在 localStorage，刷新/重开页面不丢。
 * 首次调用返回 null（还没拿到 id，或网络失败），调用方需容忍重试。
 */
export async function ensureDevice(role: DeviceRole, name?: string): Promise<LocalDevice | null> {
  if (typeof window === 'undefined') return null;
  try {
    const key = deviceIdKey(role);
    const id = localStorage.getItem(key) || '';
    const platform = detectPlatform();
    const res = await fetch('/api/device/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id || undefined, name, platform, role }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { device: DeviceInfo };
    localStorage.setItem(key, data.device.id);
    return { id: data.device.id, name: data.device.name, platform: data.device.platform };
  } catch {
    return null;
  }
}

/** controller 心跳：按固定间隔重复 register（带 id），保住在线状态 */
export function keepHeartbeat(deviceId: string, intervalMs: number = CONTROLLER_HEARTBEAT_MS): () => void {
  const tick = () => {
    fetch('/api/device/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: deviceId }),
    }).catch(() => {});
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}

/** 发送一条命令到指定设备 */
export async function sendCommand(from: string, to: string, command: DeviceCommand): Promise<boolean> {
  try {
    const res = await fetch('/api/device/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, command }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 列出同服务器上的在线设备（含未配对 receiver，供点选配对） */
export async function listDevices(viewerId: string): Promise<DeviceInfo[]> {
  try {
    const res = await fetch(`/api/device/list?viewer=${encodeURIComponent(viewerId)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { devices: DeviceInfo[] };
    return data.devices;
  } catch {
    return [];
  }
}

/**
 * receiver 轮询：按 TV_POLL_INTERVAL_MS 拉命令，每条交给 onCommand。
 * 页面隐藏时暂停轮询（省电、避免后台标签堆积命令）。
 */
export function useDevicePolling(receiverId: string | null, onCommand: (command: DeviceCommand) => void) {
  // 用 ref 存回调，避免 onCommand 变化导致轮询重启
  const cbRef = useRef(onCommand);
  cbRef.current = onCommand;

  useEffect(() => {
    if (!receiverId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      if (stopped) return;
      // 页面隐藏时跳过本轮，稍后再试
      if (document.visibilityState !== 'hidden') {
        try {
          const res = await fetch(`/api/device/poll?id=${encodeURIComponent(receiverId)}`, {
            cache: 'no-store',
          });
          if (res.ok) {
            const data = (await res.json()) as { commands: DeviceEnvelope[] };
            for (const env of data.commands) {
              try {
                cbRef.current(env.command);
              } catch {
                // 单条命令执行失败不影响后续
              }
            }
          }
        } catch {
          // 网络抖动：忽略，下一轮重试
        }
      }
      if (!stopped) timer = setTimeout(poll, TV_POLL_INTERVAL_MS);
    };

    poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [receiverId]);
}

/** 推送媒体到接收端（video→/watch，music→/music 自动搜索播放） */
export async function pushMedia(from: string, to: string, media: PushMediaPayload): Promise<boolean> {
  return sendCommand(from, to, { type: 'push-media', media } as DeviceCommand);
}
