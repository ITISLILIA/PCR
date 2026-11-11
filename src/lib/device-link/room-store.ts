/**
 * 设备互连内存态（server-only）。
 * 与 party/room-store 相同的 globalThis 挂载模式：HMR 重载不丢、重启清空。
 */
import {
  COMMAND_TTL_MS,
  DEVICE_ONLINE_TIMEOUT_MS,
  newCommandId,
  newDeviceId,
  normalizeDeviceName,
  normalizePlatform,
  normalizeRole,
  type DeviceCommand,
  type DeviceEnvelope,
  type DeviceInfo,
} from './protocol';
import {
  TICKET_MAX_USES,
  TICKET_TTL_MS,
  ticketUsable,
  type PairingTicket,
} from './pairing';
import { newTicket } from './pairing-server';

interface DeviceRecord extends DeviceInfo {
  /** 该设备已配对（互见）的设备 id 集合 */
  paired: Set<string>;
}

interface Store {
  devices: Map<string, DeviceRecord>;
  /** 命令队列（FIFO，按 to 分组） */
  queue: DeviceEnvelope[];
  /**
   * 扫码配对票据（ticket → 票据）。只留最新一张：每台电视同时只该有一张有效二维码，
   * 否则旧票据会一直挂到过期，谁都能拿十几分钟前的码进来。
   */
  tickets: Map<string, PairingTicket>;
}

const g = globalThis as typeof globalThis & { __libretvDeviceLinkStore?: Store };

function store(): Store {
  if (!g.__libretvDeviceLinkStore) {
    g.__libretvDeviceLinkStore = { devices: new Map(), queue: [], tickets: new Map() };
  }
  return g.__libretvDeviceLinkStore;
}

/** 注册或刷新心跳；不存在则创建。返回设备完整信息 */
export function registerDevice(params: {
  id?: string | null;
  name?: string | null;
  platform?: string | null;
  role?: string | null;
}): DeviceInfo {
  const s = store();
  const platform = normalizePlatform(params.platform);
  const role = normalizeRole(params.role);
  const id = String(params.id || '').trim() || newDeviceId();
  const name = normalizeDeviceName(params.name, platform, role);
  const found = s.devices.get(id);
  if (found) {
    found.name = name !== found.name && params.name ? name : found.name;
    found.platform = platform;
    found.role = role;
    found.updatedAt = Date.now();
    found.online = true;
    return publicOf(found);
  }
  const rec: DeviceRecord = { id, name, platform, role, updatedAt: Date.now(), online: true, paired: new Set() };
  s.devices.set(id, rec);
  return publicOf(rec);
}

function publicOf(rec: DeviceRecord): DeviceInfo {
  return { id: rec.id, name: rec.name, platform: rec.platform, role: rec.role, updatedAt: rec.updatedAt, online: rec.online };
}

/** 心跳（不创建，只刷新；返回 null 表示设备已被清理，需要重新 register） */
export function heartbeat(id: string): DeviceInfo | null {
  const rec = store().devices.get(String(id || ''));
  if (!rec) return null;
  rec.updatedAt = Date.now();
  rec.online = true;
  return publicOf(rec);
}

/** 标记离线（心跳超时的设备在 list/poll 时惰性清理） */
function sweep(): void {
  const s = store();
  const now = Date.now();
  for (const [id, rec] of s.devices) {
    const idle = now - rec.updatedAt;
    if (idle > DEVICE_ONLINE_TIMEOUT_MS) rec.online = false;
    // 长时间不在线才彻底删除（表不会无限膨胀）
    if (idle > 10 * 60_000) s.devices.delete(id);
  }
  s.queue = s.queue.filter((e) => e.expiresAt > now);
  for (const [key, t] of s.tickets) {
    if (!ticketUsable(t, now)) s.tickets.delete(key);
  }
}

/** 列出对 viewer 可见的设备：在线 + 已配对（或待配对的 receiver，供首次配对） */
export function listDevices(viewerId: string): DeviceInfo[] {
  sweep();
  const s = store();
  const viewer = s.devices.get(String(viewerId || ''));
  const out: DeviceInfo[] = [];
  for (const rec of s.devices.values()) {
    if (rec.id === viewerId) continue;
    if (!rec.online) continue;
    // 配对过 → 互见；未配对 → 只在对方是 receiver 时展示（手机选它发起配对）
    if (viewer && viewer.paired.has(rec.id) && rec.paired.has(viewer.id)) out.push(publicOf(rec));
    else if (rec.role === 'receiver') out.push(publicOf(rec));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/**
 * 读取单个设备（先惰性 sweep，online 才是最新状态）。
 * 文件互传端点用它校验「接收方存在且在线」，不存在返回 null。
 */
export function getDevice(id: string): DeviceInfo | null {
  sweep();
  const rec = store().devices.get(String(id || ''));
  return rec ? publicOf(rec) : null;
}

/** 手机点击设备名 → 配对（双向写入 paired） */
export function pairDevices(aId: string, bId: string): boolean {
  const s = store();
  const a = s.devices.get(String(aId || ''));
  const b = s.devices.get(String(bId || ''));
  if (!a || !b || a.id === b.id) return false;
  a.paired.add(b.id);
  b.paired.add(a.id);
  return true;
}

/** controller 发命令给 receiver；未配对则自动配对（同服务器即同 WiFi 可信网） */
export function sendCommand(from: string, to: string, command: DeviceCommand): DeviceEnvelope | null {
  const s = store();
  const f = s.devices.get(String(from || ''));
  const t = s.devices.get(String(to || ''));
  if (!f || !t || f.id === t.id) return null;
  if (f.paired.has(t.id) && t.paired.has(f.id) === false) t.paired.add(f.id);
  f.paired.add(t.id);
  t.paired.add(f.id);
  const env: DeviceEnvelope = {
    id: newCommandId(),
    from: f.id,
    to: t.id,
    command,
    createdAt: Date.now(),
    expiresAt: Date.now() + COMMAND_TTL_MS,
  };
  s.queue.push(env);
  // 队列上限：单接收端最多积压 50 条（正常 TV 800ms 内就消费了）
  const backlog = s.queue.filter((e) => e.to === t.id);
  if (backlog.length > 50) {
    const drop = backlog.slice(0, backlog.length - 50).map((e) => e.id);
    s.queue = s.queue.filter((e) => !drop.includes(e.id));
  }
  return env;
}

/** receiver 拉取并消费自己的命令（取走即删） */
export function pollCommands(receiverId: string): DeviceEnvelope[] {
  sweep();
  const s = store();
  const mine = s.queue.filter((e) => e.to === String(receiverId || ''));
  s.queue = s.queue.filter((e) => e.to !== String(receiverId || ''));
  return mine;
}

/**
 * 为一台接收端签发配对票据（电视页面加载/点刷新时调用）。
 * 同一接收端重签会顶掉上一张 —— 电视屏幕上只显示一个二维码，旧码立刻作废。
 */
export function issueTicket(receiverId: string): PairingTicket | null {
  const s = store();
  const rec = s.devices.get(String(receiverId || ''));
  if (!rec) return null;
  for (const [key, t] of s.tickets) {
    if (t.receiverId === rec.id) s.tickets.delete(key);
  }
  const now = Date.now();
  const t: PairingTicket = {
    ticket: newTicket(),
    receiverId: rec.id,
    receiverName: rec.name,
    createdAt: now,
    expiresAt: now + TICKET_TTL_MS,
    used: 0,
  };
  s.tickets.set(t.ticket, t);
  return t;
}

/** 查询票据（不消耗次数，供电视页面轮询「已连接几台」） */
export function peekTicket(ticket: string): PairingTicket | null {
  sweep();
  return store().tickets.get(String(ticket || '')) ?? null;
}

/**
 * 手机兑换票据：校验有效期/次数，把 controller 与接收端配对，次数 +1。
 * 返回 { receiverId, receiverName }；票据不可用时返回 null。
 */
export function redeemTicket(
  ticket: string,
  controllerId: string
): { receiverId: string; receiverName: string; remaining: number } | null {
  sweep();
  const s = store();
  const t = s.tickets.get(String(ticket || ''));
  if (!t || !ticketUsable(t)) return null;
  const receiver = s.devices.get(t.receiverId);
  const controller = s.devices.get(String(controllerId || ''));
  // 任一方不在（电视重启 / 手机 id 失效）就作废，让用户重新扫码
  if (!receiver || !controller) return null;
  // 只有接收端能用票据拉配对；控制器之间互配没有意义
  if (receiver.role !== 'receiver') return null;
  receiver.paired.add(controller.id);
  controller.paired.add(receiver.id);
  t.used += 1;
  if (t.used >= TICKET_MAX_USES) s.tickets.delete(t.ticket);
  return {
    receiverId: receiver.id,
    receiverName: receiver.name,
    remaining: Math.max(0, TICKET_MAX_USES - t.used),
  };
}

/** 供测试：清空全部状态 */
export function resetDeviceStore(): void {
  const s = store();
  s.devices.clear();
  s.queue = [];
  s.tickets.clear();
}