/**
 * 同 WiFi 设备互连（device-link）—— 协议与纯逻辑（无 IO、无 DOM）。
 *
 * 场景：手机端（遥控器/触控板/推送）↔ 电视端（接收方）。两者都连着同一台
 * LibreTV 服务器（同 WiFi / 内嵌包本机），服务器作为信令中枢转发命令。
 *
 * 设计取舍（与 party 模块一致）：
 * - 设备表与命令队列只放服务器内存（globalThis），重启清空——这是会话态。
 * - 轮询而不是 WebSocket/SSE：标准 next start 与 Electron 内嵌 standalone
 *   都不用改 server，轮询简单可靠。TV 端 800ms 拉一次命令，手机端发完即走。
 * - 命令一次性消费：TV poll 到即从队列删除；带 ttl，过期命令丢弃不执行。
 * - 配对：设备注册后进入「待配对」，另一端确认（pair-accept）后互相可见。
 *   简化：同服务器即同 WiFi 可信网，第一次使用时手机侧点一下设备名即配对成功。
 */

export type DevicePlatform = 'android' | 'androidtv' | 'windows' | 'mac' | 'web' | 'unknown';

/** role=controller 发命令（手机/电脑），role=receiver 执行命令（电视/桌面） */
export type DeviceRole = 'controller' | 'receiver';

export interface DeviceInfo {
  id: string;
  name: string;
  platform: DevicePlatform;
  role: DeviceRole;
  /** 最近心跳（epoch ms） */
  updatedAt: number;
  /** 在线（最近心跳在阈值内） */
  online: boolean;
}

/** 遥控器按键（TV 端映射成真实按键事件 / 播放器动作） */
export type RemoteKeyName =
  | 'up' | 'down' | 'left' | 'right' | 'ok'
  | 'back' | 'menu' | 'home'
  | 'play-pause' | 'stop' | 'seek-forward' | 'seek-back'
  | 'volume-up' | 'volume-down' | 'mute';

/** 推送的媒体：video 直接跳 /watch，music 跳 /music 并入队 */
export interface PushMediaPayload {
  kind: 'video' | 'music';
  title: string;
  /** 播放地址（m3u8/mp3 等）或源内 id */
  url: string;
  /** 可选：封面 */
  pic?: string;
  /** 可选：音乐源标识（/music 入队用） */
  source?: string;
  artist?: string;
}

/**
 * 文件到达通知：**只带元数据**（文件名/大小/发件人），文件本体走独立的
 * /api/device/file/* 端点（裸 body 流式）。这样队列仍是小 JSON，
 * 电视端能立刻弹提示，也不会把 base64 塞进轮询响应。
 */
export interface IncomingFileMeta {
  /** 服务器生成的传输 id（下载时用它） */
  id: string;
  /** 消毒后的展示文件名 */
  fileName: string;
  /** 字节数 */
  size: number;
  mime: string;
  /** 发件人设备名（快照） */
  fromName: string;
  /** 服务器上的 sha256，电视端下载后可用于校验 */
  sha256?: string;
}

/** controller → receiver 的全部命令。type 判别 */
export type DeviceCommand =
  | { type: 'remote-key'; key: RemoteKeyName; longPress?: boolean }
  | { type: 'pointer'; x: number; y: number; click?: boolean; /** 屏幕逻辑尺寸（归一化基准） */ width: number; height: number }
  | { type: 'scroll'; dx: number; dy: number }
  | { type: 'text'; text: string }
  | { type: 'push-media'; media: PushMediaPayload }
  | { type: 'file-arrived'; file: IncomingFileMeta }
  | { type: 'pair-accept'; from: string };

/** 队列里的一条命令：带 id（幂等）与发件人 */
export interface DeviceEnvelope {
  id: string;
  /** 发命令的设备 id */
  from: string;
  /** 收命令的设备 id */
  to: string;
  command: DeviceCommand;
  createdAt: number;
  /** 过期时间（epoch ms），poll 时过期即丢弃 */
  expiresAt: number;
}

/** 命令默认存活 10 秒：TV 轮询间隔 800ms，10s 足够宽容网络抖动 */
export const COMMAND_TTL_MS = 10_000;
/** 设备心跳超时：超过即离线（允许丢 1~2 拍） */
export const DEVICE_ONLINE_TIMEOUT_MS = 8000;
/** TV 端建议轮询间隔 */
export const TV_POLL_INTERVAL_MS = 800;
/** 手机端心跳间隔（保住在线状态） */
export const CONTROLLER_HEARTBEAT_MS = 4000;

/** 校验/归一化平台名 */
export function normalizePlatform(v: unknown): DevicePlatform {
  const s = String(v || '').toLowerCase();
  if (s === 'android') return 'android';
  if (s === 'androidtv') return 'androidtv';
  if (s === 'windows') return 'windows';
  if (s === 'mac' || s === 'macos' || s === 'darwin') return 'mac';
  if (s === 'web' || s === 'browser') return 'web';
  return 'unknown';
}

export function normalizeRole(v: unknown): DeviceRole {
  return v === 'receiver' ? 'receiver' : 'controller';
}

/** 设备名兜底：空/超长都收敛成合法展示名 */
export function normalizeDeviceName(v: unknown, platform: DevicePlatform, role: DeviceRole): string {
  const s = String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30);
  if (s) return s;
  const p = platform === 'unknown' ? '设备' : platform;
  return (role === 'receiver' ? '接收端·' : '遥控·') + p;
}

/** 生成设备 id：稳定且不泄露信息 */
export function newDeviceId(): string {
  const rnd = Math.random().toString(36).slice(2, 10);
  return 'dv_' + Date.now().toString(36) + '_' + rnd;
}

export function newCommandId(): string {
  return 'cmd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}
