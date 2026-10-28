import { describe, it, expect } from 'vitest';
import {
  applyMemberTick,
  joinCode,
  markOffline,
  pruneMembers,
  roomCodeOf,
  snapshotOf,
  ONLINE_TIMEOUT_MS,
  DRIFT_TOLERANCE_S,
  type PartyMember,
  type PartyMedia,
} from './protocol';

const VIDEO: PartyMedia = { kind: 'video', title: '测试片', mediaId: 'v1', duration: 3600 };
const VIDEO2: PartyMedia = { kind: 'video', title: '另一部', mediaId: 'v2', duration: 3600 };

function member(p: Partial<PartyMember>): PartyMember {
  return {
    id: 'm1',
    name: '甲',
    isHost: false,
    position: 0,
    playing: false,
    updatedAt: 1000,
    mediaId: 'v1',
    online: true,
    ...p,
  };
}

describe('房间号', () => {
  it('六位、避开易混字符', () => {
    const code = roomCodeOf('seed');
    expect(code).toHaveLength(6);
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(code).not.toMatch(/[O0I1]/);
  });

  it('同 seed 稳定', () => {
    expect(roomCodeOf('abc')).toBe(roomCodeOf('abc'));
  });

  it('joinCode 归一化大小写与杂字符', () => {
    expect(joinCode(' ab1-c2 ')).toBe('AB1C2');
    expect(joinCode('张三abc')).toBe('ABC');
    expect(joinCode('')).toBe('');
  });
});

describe('心跳与同步仲裁', () => {
  const host = member({ id: 'host', isHost: true, position: 60, playing: true, mediaId: 'v1' });
  const base = { members: [host], media: VIDEO, hostPosition: 60, hostPlaying: true };

  it('房主自己上报不产生修正指令（不能自己 seek 自己）', () => {
    const r = applyMemberTick(base, {
      memberId: 'host', name: '房主', position: 60, playing: true, mediaId: 'v1', isHost: true,
    }, 2000);
    expect(r.directive.type).toBe('sync');
    expect((r.directive as { reason: string }).reason).toBe('none');
  });

  it('新成员加入先对齐一次（reason=join）', () => {
    const r = applyMemberTick(base, {
      memberId: 'm2', name: '乙', position: 0, playing: true, mediaId: 'v1', isHost: false,
    }, 2000);
    expect(r.directive).toMatchObject({ type: 'sync', playing: true, reason: 'join' });
    // 略回退避免正好卡在边界
    const pos = (r.directive as { position: number }).position;
    expect(pos).toBeGreaterThan(58);
    expect(pos).toBeLessThan(60);
  });

  it('漂移小于阈值不修正', () => {
    const members = [host, member({ id: 'm2', isHost: false, position: 60.4, playing: true })];
    const r = applyMemberTick({ ...base, members }, {
      memberId: 'm2', name: '乙', position: 60.4, playing: true, mediaId: 'v1', isHost: false,
    }, 2000);
    expect(r.directive).toEqual({ type: 'none', reason: 'in-sync' });
  });

  it('漂移超过阈值下发修正（reason=drift）', () => {
    const members = [host, member({ id: 'm2', isHost: false, position: 60, playing: true })];
    const r = applyMemberTick({ ...base, members }, {
      memberId: 'm2', name: '乙', position: 60 + DRIFT_TOLERANCE_S + 1, playing: true, mediaId: 'v1', isHost: false,
    }, 2000);
    expect(r.directive).toMatchObject({ type: 'sync', playing: true, reason: 'drift' });
  });

  it('播放态不一致也算漂移（即使位置接近）', () => {
    const members = [host, member({ id: 'm2', isHost: false, position: 60, playing: true })];
    const r = applyMemberTick({ ...base, members }, {
      memberId: 'm2', name: '乙', position: 60, playing: false, mediaId: 'v1', isHost: false,
    }, 2000);
    expect(r.directive).toMatchObject({ type: 'sync', playing: true, reason: 'drift' });
  });

  it('切歌无条件跟随（reason=media-change，不算漂移）', () => {
    const members = [host, member({ id: 'm2', isHost: false, position: 60, playing: true })];
    const r = applyMemberTick({ ...base, members, media: VIDEO2 }, {
      memberId: 'm2', name: '乙', position: 60, playing: true, mediaId: 'v1', isHost: false, media: VIDEO,
    }, 2000);
    expect(r.directive).toMatchObject({ type: 'sync', reason: 'media-change' });
    expect((r.directive as { media: PartyMedia | null }).media?.mediaId).toBe('v2');
  });

  it('没有在播房主时只广播不仲裁', () => {
    const members = [member({ id: 'm1', isHost: false, position: 10, playing: false })];
    const r = applyMemberTick({ ...base, members }, {
      memberId: 'm2', name: '乙', position: 30, playing: false, mediaId: 'v1', isHost: false,
    }, 2000);
    expect(r.directive).toEqual({ type: 'none', reason: 'no-host' });
  });

  it('离线房主不参与仲裁', () => {
    const hostOff = member({ id: 'host', isHost: true, position: 60, playing: true, updatedAt: 0, online: false });
    const r = applyMemberTick({ ...base, members: [hostOff] }, {
      memberId: 'm2', name: '乙', position: 99, playing: true, mediaId: 'v1', isHost: false,
    }, Date.now());
    expect(r.directive).toEqual({ type: 'none', reason: 'no-host' });
  });

  it('心跳幂等：同一位置重复上报不抖动', () => {
    const members = [host, member({ id: 'm2', isHost: false, position: 59.8, playing: true })];
    const tick = { memberId: 'm2', name: '乙', position: 59.8, playing: true, mediaId: 'v1', isHost: false };
    const r1 = applyMemberTick({ ...base, members }, tick, 2000);
    const r2 = applyMemberTick({ ...base, members: [...members, r1.member] }, tick, 2100);
    expect(r1.directive).toEqual({ type: 'none', reason: 'in-sync' });
    expect(r2.directive).toEqual({ type: 'none', reason: 'in-sync' });
  });
});

describe('离线判定与清理', () => {
  it('超过心跳阈值标为离线', () => {
    const now = Date.now();
    const m = member({ id: 'x', updatedAt: now - ONLINE_TIMEOUT_MS - 10 });
    expect(markOffline([m], now)[0].online).toBe(false);
  });

  it('阈值内保持在线', () => {
    const now = Date.now();
    const m = member({ id: 'x', updatedAt: now - 100 });
    expect(markOffline([m], now)[0].online).toBe(true);
  });

  it('超龄成员被清理（内存不涨）', () => {
    const now = Date.now();
    const old = member({ id: 'old', updatedAt: now - 2 * 60 * 60 * 1000 });
    const fresh = member({ id: 'new', updatedAt: now - 1000 });
    const kept = pruneMembers([old, fresh], now);
    expect(kept.map((m) => m.id)).toEqual(['new']);
  });

  it('快照只反映最新状态', () => {
    const now = Date.now();
    const snap = snapshotOf({
      code: 'ABCD23', kind: 'video', createdAt: now, media: VIDEO,
      hostPosition: 12, hostPlaying: true,
      members: [member({ id: 'a', updatedAt: now - 99999, online: false })],
    }, now);
    expect(snap.code).toBe('ABCD23');
    expect(snap.members[0].online).toBe(false);
    expect(snap.hostPosition).toBe(12);
  });
});
