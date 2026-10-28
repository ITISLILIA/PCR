/**
 * 一起听 / 一起看 —— 房间协议与同步内核（纯逻辑，无 IO、无 DOM）。
 *
 * 设计取舍：
 * - 房间状态只在服务器内存里（globalThis 挂载，开发/生产都成立；Next 的 route handler
 *   在同一 Node 进程内共享 module scope，重启即清空——这是「和朋友一起看」的会话态，
 *   不是需要落盘的账号数据，故意不做持久化）。
 * - 客户端每 1s POST 一次自己的播放头，服务器按规则仲裁出「房间真值」下发。
 *   不用 WebSocket/SSE：现有部署是标准 next start / Electron 内嵌 standalone，
 *   自定义 server 会破坏这两条链路，轮询简单可靠、跨端一致。
 * - 主讲（host）控制是显式的：谁被推成 host 谁说了算，其他人只跟随。
 *   没有 host 时（房主掉线、退出）房间只做广播不做仲裁，避免两个人互抢控制权抖动。
 *
 * 漂移仲裁规则（applyMemberTick 的核心，单测覆盖）：
 * - host 的播放头是真值：follower 与 host 状态不一致即判定「漂移」。
 * - 漂移小于阈值不下发修正（太小的修正反而让画面更抖）。
 * - 漂移大于阈值时下发 host 的位置与播放态；follower 必须 seek 过去。
 * - 切歌（media 变了）无条件跟随，不算漂移修正。
 */

export type PartyKind = 'video' | 'music';

export interface PartyMedia {
  kind: PartyKind;
  /** 媒体标题（显示在成员列表和分享文案里） */
  title: string;
  /** 源标识（music 为 trackId，video 为 vodId/URL） */
  mediaId: string;
  /** 时长（秒），音乐侧可能为 0（未知） */
  duration: number;
}

export interface PartyMember {
  id: string;
  name: string;
  /** 该成员当前是否为房主（可空：全员都在跟随，房间只广播不仲裁） */
  isHost: boolean;
  /** 该成员的播放头（秒）；离线成员不更新 */
  position: number;
  playing: boolean;
  /** 最近一次心跳（epoch ms） */
  updatedAt: number;
  /** 当前播放的媒体：切歌判断用；空表示尚未就绪 */
  mediaId: string;
  /** 在线（最近心跳在阈值内） */
  online: boolean;
}

export interface PartySnapshot {
  code: string;
  kind: PartyKind;
  createdAt: number;
  /** 当前播放媒体（房间级真值，由 host 的 media 决定） */
  media: PartyMedia | null;
  /** 房主当前播放头（房间级真值） */
  hostPosition: number;
  hostPlaying: boolean;
  members: PartyMember[];
}

/** 派发给某个成员的执行指令。type='sync' 表示「请跳到 position 并保持 playing」 */
export type PartyDirective =
  | { type: 'sync'; position: number; playing: boolean; media: PartyMedia | null; reason: 'media-change' | 'drift' | 'join' | 'none' }
  | { type: 'none'; reason: 'no-host' | 'in-sync' | 'self-host' };

/** 成员心跳间隔（毫秒）。客户端侧同样按这个节奏上报，两端一致避免无谓漂移 */
export const HEARTBEAT_INTERVAL_MS = 1000;
/** 超过这个时间没有心跳即视为离线（允许网络抖动丢 1~2 拍） */
export const ONLINE_TIMEOUT_MS = 5000;
/** 同步阈值（秒）：漂移小于它不修正，避免画面被小修正抖坏 */
export const DRIFT_TOLERANCE_S = 1.2;
/** 修正位置时略回退一点，给对方一点缓冲（与音乐直链续播的处理一致） */
export const SYNC_REWIND_S = 0.4;

export function roomCodeOf(seed: string): string {
  // 六位、去掉易混字符（0/O、1/I）；seed 为空时退化为随机
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let h = 0;
  const s = seed || String(Math.random());
  for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) >>> 0;
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[h % alphabet.length];
    h = Math.floor(h / alphabet.length) + 7919;
  }
  return out;
}

export function joinCode(raw: string): string {
  return (raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

/** 创建成员心跳包 */
export interface PartyTick {
  memberId: string;
  name: string;
  position: number;
  playing: boolean;
  mediaId: string;
  /** 是否为房主（由客户端告知，服务端校验：一个房间只能有一个 host） */
  isHost: boolean;
  /** 客户端上报的媒体（含标题/时长），host 的会成为房间真值 */
  media?: PartyMedia | null;
}

export interface TickResult {
  /** 该成员应执行的指令 */
  directive: PartyDirective;
  /** 更新后的成员快照（用于下一轮） */
  member: PartyMember;
}

/**
 * 处理一次心跳并计算该成员应执行的同步指令。
 *
 * 心跳是幂等的：同一位置重复上报不会让房间状态抖动；
 * 唯一会产生 directive 的情形是「media 变了」或「偏离真值超过阈值」。
 */
export function applyMemberTick(
  state: {
    members: PartyMember[];
    media: PartyMedia | null;
    hostPosition: number;
    hostPlaying: boolean;
  },
  tick: PartyTick,
  now: number = Date.now(),
  opts: { driftToleranceS?: number } = {},
): TickResult {
  const tol = opts.driftToleranceS ?? DRIFT_TOLERANCE_S;
  const isMediaChange = !!state.media && !!tick.media && state.media.mediaId !== tick.media.mediaId;
  const member: PartyMember = {
    id: tick.memberId,
    name: tick.name,
    isHost: tick.isHost,
    position: tick.position,
    playing: tick.playing,
    updatedAt: now,
    mediaId: tick.mediaId,
    online: true,
  };

  // 自己就是房主：不做修正（否则自己会 seek 自己）
  if (tick.isHost) {
    return {
      member,
      directive: {
        type: 'sync',
        position: tick.position,
        playing: tick.playing,
        media: tick.media ?? null,
        reason: isMediaChange ? 'media-change' : 'none',
      },
    };
  }

  // 房间没有房主：只广播，不仲裁（防止两人都以为自己在跟对方走）
  const host = state.members.find((m) => m.isHost && m.online && m.id !== tick.memberId);
  if (!host) {
    return { member, directive: { type: 'none', reason: 'no-host' } };
  }

  // 切歌：无条件跟随（不算漂移）
  if (isMediaChange) {
    return {
      member,
      directive: {
        type: 'sync',
        position: state.hostPosition,
        playing: state.hostPlaying,
        media: state.media,
        reason: 'media-change',
      },
    };
  }

  // 新成员加入（之前没有心跳记录）：先对齐一次
  const known = state.members.find((m) => m.id === tick.memberId);
  if (!known) {
    return {
      member,
      directive: {
        type: 'sync',
        position: Math.max(0, state.hostPosition - SYNC_REWIND_S),
        playing: state.hostPlaying,
        media: state.media,
        reason: 'join',
      },
    };
  }

  // 漂移仲裁：只在超过阈值时修正
  const drift = Math.abs(tick.position - state.hostPosition);
  const playingMismatch = tick.playing !== state.hostPlaying;
  if (drift > tol || playingMismatch) {
    return {
      member,
      directive: {
        type: 'sync',
        position: Math.max(0, state.hostPosition - SYNC_REWIND_S),
        playing: state.hostPlaying,
        media: state.media,
        reason: 'drift',
      },
    };
  }

  return { member, directive: { type: 'none', reason: 'in-sync' } };
}

/** 标记离线成员并返回修正后的成员列表（不 mutate 传入值） */
export function markOffline(members: PartyMember[], now: number = Date.now()): PartyMember[] {
  return members.map((m) => (now - m.updatedAt > ONLINE_TIMEOUT_MS && m.online ? { ...m, online: false } : m));
}

/** 由成员列表推出房间快照（供前端渲染） */
export function snapshotOf(room: {
  code: string;
  kind: PartyKind;
  createdAt: number;
  media: PartyMedia | null;
  hostPosition: number;
  hostPlaying: boolean;
  members: PartyMember[];
}, now: number = Date.now()): PartySnapshot {
  return {
    code: room.code,
    kind: room.kind,
    createdAt: room.createdAt,
    media: room.media,
    hostPosition: room.hostPosition,
    hostPlaying: room.hostPlaying,
    members: markOffline(room.members, now),
  };
}

/** 去掉离线太久的成员（防止内存涨） */
export function pruneMembers(members: PartyMember[], now: number = Date.now(), ttlMs = 60 * 60 * 1000): PartyMember[] {
  return members.filter((m) => now - m.updatedAt < ttlMs);
}
