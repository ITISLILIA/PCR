/**
 * 房间内存态（server-only）。
 *
 * 为什么用 globalThis 而不是 module 单例：Next 的 route handler 在开发模式下
 * 会被 HMR 重新求值模块，module 单例会「房间静默消失」；挂 globalThis 才稳定。
 * 这是会话态，重启清空符合预期，故不做落盘。
 */
import {
  applyMemberTick,
  markOffline,
  pruneMembers,
  roomCodeOf,
  joinCode,
  snapshotOf,
  type PartyKind,
  type PartyMedia,
  type PartyMember,
  type PartySnapshot,
  type PartyTick,
  type PartyDirective,
} from './protocol';

export interface PartyRoom {
  code: string;
  kind: PartyKind;
  createdAt: number;
  media: PartyMedia | null;
  hostPosition: number;
  hostPlaying: boolean;
  members: PartyMember[];
}

type Store = { rooms: Map<string, PartyRoom> };

const g = globalThis as typeof globalThis & { __libretvPartyStore?: Store };

function store(): Store {
  if (!g.__libretvPartyStore) g.__libretvPartyStore = { rooms: new Map() };
  return g.__libretvPartyStore;
}

/** 生成不重复的房间号 */
function newCode(): string {
  const rooms = store().rooms;
  for (let i = 0; i < 20; i++) {
    const code = roomCodeOf(String(Date.now()) + ':' + i + ':' + Math.random());
    if (!rooms.has(code)) return code;
  }
  // 极小概率撞车：退化为时间戳后六位，几乎不可能重复
  return roomCodeOf(String(Date.now()));
}

export function createRoom(kind: PartyKind): PartyRoom {
  const code = newCode();
  const room: PartyRoom = {
    code,
    kind,
    createdAt: Date.now(),
    media: null,
    hostPosition: 0,
    hostPlaying: false,
    members: [],
  };
  store().rooms.set(code, room);
  return room;
}

export function getRoom(raw: string): PartyRoom | undefined {
  return store().rooms.get(joinCode(raw));
}

export function deleteRoom(raw: string): boolean {
  return store().rooms.delete(joinCode(raw));
}

/** 房间不存在时返回 null（调用方决定 404 还是自动重建） */
export function heartbeat(
  code: string,
  tick: PartyTick,
): { room: PartyRoom; directive: PartyDirective } | null {
  const room = getRoom(code);
  if (!room) return null;

  // 房主唯一性：同一时刻只能有一个在线 host，后到的自动降级为 follower
  // （客户端把自己标成 host 不代表真拿得到房主，防止两台设备互抢控制权）
  const now = Date.now();
  const hostExists = room.members.some((m) => m.isHost && m.id !== tick.memberId && now - m.updatedAt < 5000);
  const isHost = tick.isHost && !hostExists;

  const result = applyMemberTick(
    {
      members: room.members,
      media: room.media,
      hostPosition: room.hostPosition,
      hostPlaying: room.hostPlaying,
    },
    { ...tick, isHost },
    now,
  );

  // 写回成员与房主真值
  room.members = pruneMembers(
    markOffline(
      room.members.some((m) => m.id === result.member.id)
        ? room.members.map((m) => (m.id === result.member.id ? result.member : m))
        : [...room.members, result.member],
      now,
    ),
    now,
  );
  if (isHost) {
    room.hostPosition = tick.position;
    room.hostPlaying = tick.playing;
    if (tick.media) room.media = tick.media;
  }
  return { room, directive: result.directive };
}

export function snapshot(code: string): PartySnapshot | null {
  const room = getRoom(code);
  return room ? snapshotOf(room) : null;
}
