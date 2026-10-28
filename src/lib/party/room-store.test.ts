import { describe, it, expect, beforeEach } from 'vitest';
import { createRoom, getRoom, deleteRoom, heartbeat, snapshot } from './room-store';

function tick(memberId: string, over: Record<string, unknown> = {}) {
  return {
    memberId,
    name: '甲',
    position: 0,
    playing: true,
    mediaId: 'v1',
    isHost: false,
    media: { kind: 'video' as const, title: '测试片', mediaId: 'v1', duration: 100 },
    ...over,
  };
}

describe('房间存储', () => {
  beforeEach(() => {
    deleteRoom('ZZZZ99');
  });

  it('创建房间可取回', () => {
    const room = createRoom('video');
    expect(getRoom(room.code)?.code).toBe(room.code);
  });

  it('joinCode 大小写不敏感', () => {
    const room = createRoom('music');
    expect(getRoom(room.code.toLowerCase())?.code).toBe(room.code);
  });

  it('成员心跳写回状态', () => {
    const room = createRoom('video');
    const r = heartbeat(room.code, tick('m1', { isHost: true, position: 12, playing: true }));
    expect(r).not.toBeNull();
    expect(r!.room.hostPosition).toBe(12);
    expect(r!.room.media?.mediaId).toBe('v1');
  });

  it('第二个 host 被降级为 follower（房主唯一）', () => {
    const room = createRoom('video');
    heartbeat(room.code, tick('m1', { isHost: true, position: 12 }));
    const r = heartbeat(room.code, tick('m2', { isHost: true, position: 20 }));
    expect(r!.room.members.find((m) => m.id === 'm2')?.isHost).toBe(false);
  });

  it('无 host 时不仲裁（directive=no-host）', () => {
    const room = createRoom('video');
    const r = heartbeat(room.code, tick('m1', { position: 5 }));
    expect(r!.directive).toEqual({ type: 'none', reason: 'no-host' });
  });

  it('新成员首次心跳先对齐（reason=join）', () => {
    const room = createRoom('video');
    heartbeat(room.code, tick('host', { isHost: true, position: 30 }));
    const r = heartbeat(room.code, tick('m2', { position: 40 }));
    expect(r!.directive).toMatchObject({ type: 'sync', reason: 'join' });
  });

  it('第二次心跳漂移超阈值才按 drift 修正', () => {
    const room = createRoom('video');
    heartbeat(room.code, tick('host', { isHost: true, position: 30 }));
    heartbeat(room.code, tick('m2', { position: 30.5 }));
    const r = heartbeat(room.code, tick('m2', { position: 40 }));
    expect(r!.directive).toMatchObject({ type: 'sync', reason: 'drift' });
  });

  it('快照反映成员与真值', () => {
    const room = createRoom('video');
    heartbeat(room.code, tick('host', { isHost: true, position: 30 }));
    const snap = snapshot(room.code);
    expect(snap?.hostPosition).toBe(30);
    expect(snap?.members.length).toBe(1);
  });

  it('房间不存在返回 null（不抛错）', () => {
    expect(getRoom('QQQQQQ')).toBeUndefined();
    expect(heartbeat('QQQQQQ', tick('m1'))).toBeNull();
    expect(snapshot('QQQQQQ')).toBeNull();
  });

  it('解散房间后再访问返回 null', () => {
    const room = createRoom('video');
    expect(deleteRoom(room.code)).toBe(true);
    expect(snapshot(room.code)).toBeNull();
    expect(deleteRoom(room.code)).toBe(false);
  });
});
