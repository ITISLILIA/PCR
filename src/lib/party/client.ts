/**
 * 一起听 / 一起看 —— 浏览器侧客户端（poker loop + 指令执行）。
 *
 * 只做三件事：1) 建房/进房；2) 定期上报心跳；3) 把服务端下发的 sync 指令
 * 转成对播放器的真实动作（seek / play / pause / 换歌）。
 * 不持有任何业务状态：房间状态以服务端快照为准。
 */
import {
  HEARTBEAT_INTERVAL_MS,
  type PartyDirective,
  type PartyKind,
  type PartyMedia,
  type PartySnapshot,
} from './protocol';

export interface PartyControllerCallbacks {
  /** 需要跳到 position（秒）；playing=真则应播，假则应停 */
  onSync: (position: number, playing: boolean, media: PartyMedia | null) => void;
  /** 房间被解散 / 不存在 */
  onEnded: (reason: string) => void;
  /** 成员变化（用于刷新列表） */
  onSnapshot?: (snapshot: PartySnapshot) => void;
}

export interface PartySession {
  code: string;
  memberId: string;
  /** 手动断开（不清房间） */
  leave: () => Promise<void>;
  /** 断开并解散（房主用） */
  disband: () => Promise<void>;
  /** 主动刷新一次（切歌后立刻对齐别人） */
  ping: () => Promise<void>;
  snapshot: () => PartySnapshot | null;
}

const apiHeaders = { 'Content-Type': 'application/json' };

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: apiHeaders,
    body: JSON.stringify(body),
    credentials: 'include',
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('请求失败 HTTP ' + res.status + (text ? '：' + text.slice(0, 120) : ''));
  }
  return (await res.json()) as T;
}

function newMemberId(): string {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'm_' + crypto.randomUUID();
  } catch {
    /* 环境不支持就退回随机串 */
  }
  return 'm_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** 房间状态查询（房间不存在返回 null，不抛错） */
export async function fetchPartySnapshot(code: string): Promise<PartySnapshot | null> {
  try {
    const res = await fetch('/api/party/snapshot?code=' + encodeURIComponent(code), {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { snapshot?: PartySnapshot };
    return data.snapshot ?? null;
  } catch {
    return null;
  }
}

/** 建房 */
export async function createParty(kind: PartyKind): Promise<string> {
  const data = await postJson<{ code: string }>('/api/party/create', { kind });
  return data.code;
}

export interface JoinPartyInput {
  code: string;
  name: string;
  isHost: boolean;
  kind: PartyKind;
  /** 当前播放媒体（房主的成为房间真值） */
  media: () => PartyMedia | null;
  /** 当前播放头（秒） */
  position: () => number;
  playing: () => boolean;
  callbacks: PartyControllerCallbacks;
}

/** 进房并启动心跳循环。返回 session（调用方在组件卸载时调用 leave/disband） */
export async function joinParty(input: JoinPartyInput): Promise<PartySession> {
  const memberId = newMemberId();
  let latest: PartySnapshot | null = null;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = async () => {
    if (disposed) return;
    let directive: PartyDirective | null = null;
    try {
      const res = await postJson<{ directive: PartyDirective; snapshot: PartySnapshot }>('/api/party/heartbeat', {
        code: input.code,
        memberId,
        name: input.name,
        position: input.position(),
        playing: input.playing(),
        mediaId: input.media()?.mediaId ?? '',
        isHost: input.isHost,
        media: input.media(),
      });
      latest = res.snapshot;
      directive = res.directive;
      input.callbacks.onSnapshot?.(res.snapshot);
    } catch (err) {
      // 404 = 房间没了；其他错误按网络抖动处理（继续下一轮）
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('404') || message.includes('房间不存在')) {
        if (!disposed) {
          disposed = true;
          input.callbacks.onEnded('房间不存在或已结束');
        }
        return;
      }
    }
    if (disposed) return;
    if (directive && directive.type === 'sync' && directive.reason !== 'none') {
      // 自己是房主时不执行 sync（服务端返回的 reason='none'，这里再兜一层）
      if (!input.isHost) {
        try {
          input.callbacks.onSync(directive.position, directive.playing, directive.media);
        } catch {
          /* 播放器控制失败不影响心跳循环 */
        }
      }
    }
    timer = setTimeout(() => void tick(), HEARTBEAT_INTERVAL_MS);
  };

  void tick();

  const stop = () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  return {
    code: input.code,
    memberId,
    snapshot: () => latest,
    ping: async () => {
      if (disposed) return;
      await tick();
    },
    leave: async () => {
      stop();
      await postJson('/api/party/leave', { code: input.code, memberId, disband: false }).catch(() => undefined);
    },
    disband: async () => {
      stop();
      await postJson('/api/party/leave', { code: input.code, memberId, disband: true }).catch(() => undefined);
    },
  };
}
