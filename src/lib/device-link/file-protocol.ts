/**
 * 设备互传（device-link 文件传输）—— 协议与纯逻辑（无 IO、无 DOM）。
 *
 * 为什么单独一组文件而不是塞进 protocol.ts 的 DeviceCommand：
 * DeviceCommand 是 JSON 小载荷队列（remote-key / pointer / text…），base64 传文件
 * 会先把手机内存打爆、再让 TV 轮询的 JSON 膨胀几十倍。文件本体必须走独立 HTTP
 * 端点（POST 裸 body 流式上传 / GET 流式下载），队列里只放**元数据通知**。
 *
 * 本文件只放可单测的纯函数：文件名消毒、大小上限解析、字节格式化、记录判定。
 */

/** 默认单文件上限 200MB：内嵌服务端跑在手机/电视里，大文件会打爆内存与磁盘 */
export const DEFAULT_MAX_FILE_MB = 200;
/** 上限的硬天花板：环境变量写再大也不超过 4GB（避免误配置把设备写满） */
export const MAX_FILE_MB_CEILING = 4096;

/** 文件在服务器上保留 1 小时；过期由 sweep 惰性清理（取走不删，接收方可重复下载） */
export const FILE_TRANSFER_TTL_MS = 60 * 60 * 1000;

/** 记录上限：内存表不会无限膨胀（超出的按时间淘汰最早记录并删文件） */
export const MAX_TRANSFER_RECORDS = 200;

/** 文件名最大长度（保留扩展名的前提下截断） */
export const MAX_FILE_NAME_LENGTH = 180;

/** 非法字符：Windows 保留字符 + 控制字符 */
const ILLEGAL_NAME_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/g;

/** 一条传输记录：上传落盘成功后才有 status='ready'；被拒绝的尝试也记一条 failed，用于「列表可见成败」 */
export type TransferStatus = 'ready' | 'failed';

export interface FileTransferRecord {
  /** 服务器生成的 id（也是磁盘文件名，永不用客户端文件名做路径） */
  id: string;
  /** 发送方设备 id */
  from: string;
  /** 接收方设备 id */
  to: string;
  /** 发送方设备名（上传时快照，设备下线后列表仍能显示「谁传给谁」） */
  fromName: string;
  /** 接收方设备名 */
  toName: string;
  /** 消毒后的原始文件名（仅用于展示与下载时的 Content-Disposition） */
  fileName: string;
  /** 字节数（failed 记录为已收到的字节数） */
  size: number;
  /** MIME（上传方声明，未声明则 application/octet-stream） */
  mime: string;
  /** 落盘内容的 sha256（failed 为 null）；下载端点通过响应头回传，便于两端对拍 */
  sha256: string | null;
  createdAt: number;
  /** 过期时间（epoch ms），过期后 sweep 删除文件与记录 */
  expiresAt: number;
  status: TransferStatus;
  /** 失败原因（人类可读，直接展示给用户） */
  reason?: string;
}

export type SanitizeResult =
  | { ok: true; name: string }
  | { ok: false; reason: string };

/**
 * 文件名消毒：拦路径穿越 + 绝对路径 + 控制字符 + 非法字符。
 *
 * 策略：
 * - 含路径分隔符（/ 或 \）一律拒绝——正常的浏览器 File.name 只有 basename，
 *   出现分隔符说明是构造请求在试探目录；
 * - ../ 与 . 拒绝；
 * - 绝对路径（/ 开头、\ 开头、C: 盘符）拒绝；
 * - 控制字符拒绝（宁可报错也不静默改写，避免用户以为传的是原名）；
 * - 其余非法字符（<>:"|?*）剥掉，连续空白收敛，去掉 Windows 不允许的结尾点/空格；
 * - 超长保留扩展名截断。
 *
 * 注意：落盘路径**从不**使用返回的 name（见 file-store.ts，磁盘名是服务器生成的 id），
 * 这里的结果只用于展示与下载文件名。
 */
export function sanitizeFileName(raw: unknown): SanitizeResult {
  if (typeof raw !== 'string') return { ok: false, reason: '缺少文件名' };
  const input = raw.trim();
  if (!input) return { ok: false, reason: '文件名为空' };
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: '文件名包含控制字符' };
  if (input === '.' || input === '..') return { ok: false, reason: '非法文件名' };
  if (input.startsWith('/') || input.startsWith('\\')) return { ok: false, reason: '不允许绝对路径' };
  if (/^[A-Za-z]:/.test(input)) return { ok: false, reason: '不允许绝对路径' };
  if (input.includes('/') || input.includes('\\')) return { ok: false, reason: '不允许路径分隔符' };

  let name = input.replace(ILLEGAL_NAME_CHARS, '').replace(/\s+/g, ' ').trim();
  name = name.replace(/[. ]+$/g, '');
  if (!name) return { ok: false, reason: '文件名清理后为空' };

  if (name.length > MAX_FILE_NAME_LENGTH) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : '';
    name = name.slice(0, MAX_FILE_NAME_LENGTH - ext.length) + ext;
  }
  return { ok: true, name };
}

/** 解析上限（MB）：非法/缺失回落默认值，超过天花板截断 */
export function resolveMaxFileBytes(rawMb?: string | null): number {
  const mb = Number(rawMb);
  const safe = Number.isFinite(mb) && mb > 0 ? Math.min(mb, MAX_FILE_MB_CEILING) : DEFAULT_MAX_FILE_MB;
  return Math.floor(safe * 1024 * 1024);
}

/** 字节格式化：列表与错误提示共用（120MB / 1.5GB） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const text = i === 0 || value >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${units[i]}`;
}

/** 上传/下载进度百分比（0~100，总量未知时返回 0，避免 NaN 进度条） */
export function progressPercent(loaded: number, total: number): number {
  if (!Number.isFinite(loaded) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)));
}

/** 生成传输 id：同时作为磁盘文件名，格式受限（见 file-store 的 id 校验） */
export function newTransferId(): string {
  return 'ft_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

/** 传输 id 合法性：只允许 ft_ + [a-z0-9_]，杜绝把 ../ 之类的 id 拼进文件路径 */
export function isValidTransferId(id: unknown): boolean {
  return typeof id === 'string' && /^ft_[a-z0-9_]{1,40}$/.test(id);
}

/** 记录是否过期 */
export function isTransferExpired(rec: Pick<FileTransferRecord, 'expiresAt'>, now: number = Date.now()): boolean {
  return rec.expiresAt <= now;
}

/** 下载响应头的 Content-Disposition：ASCII 兜底 + RFC 5987 UTF-8 文件名 */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/** 列表时间显示：今天只显时分，更早显月日时分（纯函数，避免 SSR/CSR 时间不一致） */
export function formatTransferTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const nd = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.getFullYear() === nd.getFullYear() && d.getMonth() === nd.getMonth() && d.getDate() === nd.getDate()) {
    return '今天 ' + hm;
  }
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${md} ${hm}`;
}
