import { describe, it, expect, vi } from 'vitest';

// player-store 依赖 Dexie（IndexedDB）：node 环境下 mock 掉写库动作
vi.mock('@/lib/db', () => ({
  upsertMusicHistory: vi.fn(async () => undefined),
}));

async function freshStore() {
  vi.resetModules();
  const mod = await import('./player-store');
  return mod.useMusicPlayer;
}

const track = {
  sourceKey: 'n:1',
  id: '1',
  source: 'netease',
  name: 't',
  artist: ['a'],
  album: '',
  duration: 200,
} as never;

describe('toggle 按用户意图（wanting）切换', () => {
  it('缓冲中（wanting=true / playing=false）点暂停应当真的暂停', async () => {
    const store = await freshStore();
    store.setState({ track, wanting: true, playing: false, buffering: true });
    store.getState().toggle();
    const s = store.getState();
    expect(s.wanting).toBe(false);
    expect(s.playing).toBe(false);
    expect(s.buffering).toBe(false);
  });

  it('播放中点暂停 → wanting=false', async () => {
    const store = await freshStore();
    store.setState({ track, wanting: true, playing: true, buffering: false });
    store.getState().toggle();
    expect(store.getState().wanting).toBe(false);
    expect(store.getState().playing).toBe(false);
  });

  it('暂停后点播放 → wanting=true', async () => {
    const store = await freshStore();
    store.setState({ track, wanting: false, playing: false, buffering: false });
    store.getState().toggle();
    expect(store.getState().wanting).toBe(true);
  });

  it('没有曲目时 toggle 不改变状态', async () => {
    const store = await freshStore();
    store.setState({ track: null, wanting: false, playing: false });
    store.getState().toggle();
    expect(store.getState().wanting).toBe(false);
  });
});
