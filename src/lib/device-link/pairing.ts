/**
 * 设备互连 —— 扫码配对的「握手票据」数据结构与解析（可在浏览器端使用）。
 *
 * 注意：本文件会被手机端组件直接引入，**不能** import node:crypto，
 * 票据生成在 pairing-server.ts（仅服务端）。
 *
 * 为什么不用 6 位配对码：手机要**先连上电视那台机器**才能发请求，所以二维码里
 * 只能放「地址 + 票据」。票据的作用是让「谁有权把自己注册成这台电视的遥控器」
 * 有个可控的门槛：
 * - 一次有效、10 分钟过期、最多 5 次兑换（家里多人同时扫码）；
 * - 只绑一张票，不落盘，服务重启即失效（重开电视二维码即可）。
 *
 * 安全边界（写清楚，避免误解）：票据只防「同网段的陌生人随手遥控」。
 * 它**不是**鉴权 —— 电视端 /connect 页本身就是公开可访问的，能打开它的人
 * 本来就能看到二维码。真正的遥控/文件互传接口另有 guardRequest 登录守卫。
 */

/** 票据有效期：10 分钟。过期后电视上点「刷新二维码」即可续期 */
export const TICKET_TTL_MS = 10 * 60_000;
/** 一张票最多兑换几次（一个家庭常有两三部手机） */
export const TICKET_MAX_USES = 5;

export interface PairingTicket {
  /** 票据字样（二维码里的 tk 参数） */
  ticket: string;
  /** 接收端设备 id（电视注册时拿到） */
  receiverId: string;
  /** 接收端设备名（手机扫码后直接显示「正在连接 XXX」） */
  receiverName: string;
  createdAt: number;
  expiresAt: number;
  used: number;
}

/** 票据是否还能兑换 */
export function ticketUsable(t: PairingTicket | null | undefined, now: number = Date.now()): boolean {
  if (!t) return false;
  if (t.expiresAt <= now) return false;
  return t.used < TICKET_MAX_USES;
}

/** 二维码里承载的连接串：pcr://pair?host=<url>&tk=<ticket> */
export function buildPairUri(url: string, ticket: string): string {
  return 'pcr://pair?host=' + encodeURIComponent(url) + '&tk=' + encodeURIComponent(ticket);
}

/**
 * 解析扫码结果（手动输入也走这里）。
 *
 * 接受三种写法，降低「扫码失败只能手打」时的门槛：
 * 1. pcr://pair?host=...&tk=...   —— 二维码原文
 * 2. http://192.168.1.7:8081/connect?tk=...  —— 二维码对不上时，用户直接抄电视上的地址
 * 3. 裸地址 http://192.168.1.7:8081 —— 只要地址，不带票据（电视会走「无票据」宽松模式）
 */
export interface ParsedPairTarget {
  /** 规范化后的基地址，如 http://192.168.1.7:8081 */
  base: string;
  /** 票据；没有则为空串 */
  ticket: string;
}

export function parsePairTarget(raw: string): ParsedPairTarget | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  // 1) pcr://pair?...
  if (/^pcr:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      const host = u.searchParams.get('host') || '';
      const base = normalizeBase(host);
      if (!base) return null;
      return { base, ticket: (u.searchParams.get('tk') || '').trim() };
    } catch {
      return null;
    }
  }
  // 2) http(s)://host:port/connect?tk=...
  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      const ticket = (u.searchParams.get('tk') || '').trim();
      const base = normalizeBase(u.origin);
      if (!base) return null;
      return { base, ticket };
    } catch {
      return null;
    }
  }
  return null;
}

/** 规范化基地址：只接受 http(s) + 主机（可带端口），去掉路径与末尾斜杠 */
export function normalizeBase(raw: string): string | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    // 已经带协议的一律原样交给 URL 解析 —— 不能给 `ftp://x` 前面硬拼 http://，
    // 那会得到 "http://ftp" 这种合法但错误的主机名，把非法协议放进来。
    const u = new URL(text.includes('://') ? text : 'http://' + text);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.protocol + '//' + u.host;
  } catch {
    return null;
  }
}