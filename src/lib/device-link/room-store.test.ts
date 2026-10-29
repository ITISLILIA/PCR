import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  registerDevice,
  heartbeat,
  listDevices,
  pairDevices,
  sendCommand,
  pollCommands,
  resetDeviceStore,
} from './room-store';
import {
  normalizePlatform,
  normalizeRole,
  normalizeDeviceName,
  newDeviceId,
  COMMAND_TTL_MS,
} from './protocol';

beforeEach(() => {
  resetDeviceStore();
  vi.useFakeTimers();
});

describe('protocol 纯函数', () => {
  it('normalizePlatform 收敛未知平台', () => {
    expect(normalizePlatform('Android')).toBe('android');
    expect(normalizePlatform('androidtv')).toBe('androidtv');
    expect(normalizePlatform('MAC')).toBe('mac');
    expect(normalizePlatform('whatever')).toBe('unknown');
    expect(normalizePlatform(null)).toBe('unknown');
  });

  it('normalizeRole 默认 controller', () => {
    expect(normalizeRole('receiver')).toBe('receiver');
    expect(normalizeRole('xxx')).toBe('controller');
    expect(normalizeRole(undefined)).toBe('controller');
  });

  it('normalizeDeviceName 去控制符并截断', () => {
    expect(normalizeDeviceName('  客厅电视\n ', 'androidtv', 'receiver')).toBe('客厅电视');
    expect(normalizeDeviceName('', 'android', 'controller').length).toBeGreaterThan(0);
    expect(normalizeDeviceName('x'.repeat(50), 'web', 'controller')).toHaveLength(30);
  });

  it('newDeviceId 唯一', () => {
    const set = new Set(Array.from({ length: 200 }, () => newDeviceId()));
    expect(set.size).toBe(200);
  });
});

describe('room-store', () => {
  it('注册→心跳→离线→超时删除', () => {
    const tv = registerDevice({ name: '客厅电视', platform: 'androidtv', role: 'receiver' });
    expect(tv.online).toBe(true);
    expect(tv.name).toBe('客厅电视');

    const hb = heartbeat(tv.id);
    expect(hb?.id).toBe(tv.id);

    // 心跳超时 → 离线设备不再出现在列表里
    vi.advanceTimersByTime(10_000);
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });
    expect(listDevices(phone.id).find((d) => d.id === tv.id)).toBeUndefined();

    // 恢复心跳 → 重新可见
    heartbeat(tv.id);
    expect(listDevices(phone.id).find((d) => d.id === tv.id)?.online).toBe(true);

    // 长时间不在线 → 彻底删除
    vi.advanceTimersByTime(11 * 60_000);
    expect(listDevices(phone.id).find((d) => d.id === tv.id)).toBeUndefined();
  });

  it('heartbeat 不存在的设备返回 null', () => {
    expect(heartbeat('nope')).toBeNull();
  });

  it('同 id 重复注册即心跳刷新，且名字可更新', () => {
    const a = registerDevice({ name: 'A', platform: 'android', role: 'controller' });
    vi.advanceTimersByTime(3_000);
    const b = registerDevice({ id: a.id, name: 'A 改名', platform: 'android', role: 'controller' });
    expect(b.id).toBe(a.id);
    expect(b.name).toBe('A 改名');
  });

  it('未配对时只能看到 receiver；配对后互见', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    const pc = registerDevice({ name: 'PC', platform: 'windows', role: 'receiver' });
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });

    let list = listDevices(phone.id);
    expect(list.map((d) => d.id).sort()).toEqual([tv.id, pc.id].sort());

    expect(pairDevices(phone.id, tv.id)).toBe(true);
    list = listDevices(phone.id);
    expect(list.map((d) => d.id).sort()).toEqual([tv.id, pc.id].sort()); // 都可见

    // TV 侧：配对后能看到手机
    expect(listDevices(tv.id).map((d) => d.id)).toContain(phone.id);
    // 自己不在列表里
    expect(listDevices(phone.id)).not.toContainEqual(expect.objectContaining({ id: phone.id }));
    // 自配对失败
    expect(pairDevices(phone.id, phone.id)).toBe(false);
  });

  it('sendCommand 自动配对 + poll 取走即删 + 幂等', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });

    const env = sendCommand(phone.id, tv.id, { type: 'remote-key', key: 'ok' });
    expect(env).not.toBeNull();

    const got = pollCommands(tv.id);
    expect(got).toHaveLength(1);
    expect(got[0].command).toEqual({ type: 'remote-key', key: 'ok' });
    expect(got[0].from).toBe(phone.id);
    // 取走即删
    expect(pollCommands(tv.id)).toHaveLength(0);
    // 配对已建立
    expect(listDevices(phone.id).map((d) => d.id)).toContain(tv.id);
  });

  it('命令 TTL 过期被丢弃', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });
    sendCommand(phone.id, tv.id, { type: 'remote-key', key: 'up' });
    vi.advanceTimersByTime(COMMAND_TTL_MS + 1);
    expect(pollCommands(tv.id)).toHaveLength(0);
  });

  it('不存在的设备返回 null；自己发自己失败', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    expect(sendCommand('ghost', tv.id, { type: 'remote-key', key: 'ok' })).toBeNull();
    expect(sendCommand(tv.id, tv.id, { type: 'remote-key', key: 'ok' })).toBeNull();
  });

  it('单端积压上限 50', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });
    for (let i = 0; i < 60; i++) {
      sendCommand(phone.id, tv.id, { type: 'remote-key', key: 'up' });
    }
    expect(pollCommands(tv.id)).toHaveLength(50);
  });

  it('push-media / pointer / text 命令原样入队', () => {
    const tv = registerDevice({ name: 'TV', platform: 'androidtv', role: 'receiver' });
    const phone = registerDevice({ name: '手机', platform: 'android', role: 'controller' });
    sendCommand(phone.id, tv.id, {
      type: 'push-media',
      media: { kind: 'video', title: '罗小黑', url: 'https://x/v.m3u8' },
    });
    sendCommand(phone.id, tv.id, { type: 'pointer', x: 0.5, y: 0.5, click: true, width: 1920, height: 1080 });
    sendCommand(phone.id, tv.id, { type: 'text', text: '庆余年' });
    const got = pollCommands(tv.id);
    expect(got.map((e) => e.command.type)).toEqual(['push-media', 'pointer', 'text']);
  });
});
