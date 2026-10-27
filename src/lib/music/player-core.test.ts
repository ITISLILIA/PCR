import { describe, it, expect } from 'vitest';
import type { MusicTrack } from '@/lib/types';
import {
  buildQueue,
  nextIndex,
  prevIndex,
  resolvePrevAction,
  shouldRefreshUrl,
  beginRefresh,
  endRefresh,
  resetRefresh,
  resumePosition,
  refreshLabel,
  normalizeDuration,
  nextPlayMode,
  playModeLabel,
  shouldSaveProgress,
  makeQueueItem,
  queueKeyOf,
  IDLE_REFRESH,
  MAX_REFRESH_RETRY,
} from './player-core';

function track(id: string, name = '歌' + id): MusicTrack {
  return {
    sourceKey: 'netease',
    id,
    source: 'netease',
    name,
    artist: ['某人'],
    album: '',
    duration: 200,
  };
}

describe('队列构建', () => {
  it('按 key 去重并保留顺序', () => {
    const { queue } = buildQueue([track('1'), track('2'), track('1')]);
    expect(queue.map((q) => q.key)).toEqual(['netease:1', 'netease:2']);
  });

  it('起始下标指向被点击的那首', () => {
    const { queue, index } = buildQueue([track('1'), track('2'), track('3')], 2);
    expect(index).toBe(2);
    expect(queue[index].track.id).toBe('3');
  });

  it('去重后仍能定位到起始曲目（前序有重复项时）', () => {
    const { index } = buildQueue([track('1'), track('1'), track('2')], 2);
    expect(index).toBe(1);
  });

  it('空列表返回空队列（下标 0，调用方据 queue.length 判断空）', () => {
    const r = buildQueue([]);
    expect(r.queue).toEqual([]);
    expect(r.index).toBe(0);
  });

  it('queueKeyOf/makeQueueItem 使用 source:id', () => {
    expect(queueKeyOf({ source: 'joox', id: 'abc' })).toBe('joox:abc');
    expect(makeQueueItem(track('9')).key).toBe('netease:9');
  });
});

describe('下一首/上一首', () => {
  it('列表循环到尾回绕', () => {
    expect(nextIndex(2, 3, 'list')).toBe(0);
    expect(nextIndex(0, 3, 'list')).toBe(1);
  });

  it('上一首到头回绕', () => {
    expect(prevIndex(0, 3, 'list')).toBe(2);
  });

  it('随机模式不会选到自己', () => {
    for (let i = 0; i < 20; i++) {
      expect(nextIndex(1, 4, 'shuffle')).not.toBe(1);
    }
  });

  it('随机模式覆盖所有其它曲目', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) seen.add(nextIndex(0, 3, 'shuffle'));
    expect([...seen].sort()).toEqual([1, 2]);
  });

  it('只有一首时不越界', () => {
    expect(nextIndex(0, 1, 'shuffle')).toBe(0);
    expect(prevIndex(0, 1, 'list')).toBe(0);
  });

  it('空队列返回 -1', () => {
    expect(nextIndex(0, 0, 'list')).toBe(-1);
    expect(prevIndex(0, 0, 'list')).toBe(-1);
  });

  it('播放超过 3 秒时上一首先回到开头（主流播放器约定）', () => {
    expect(resolvePrevAction(10, 1, 5, 'list')).toEqual({ kind: 'restart' });
    expect(resolvePrevAction(2, 1, 5, 'list')).toEqual({ kind: 'index', index: 0 });
  });
});

describe('播放模式', () => {
  it('循环切换 列表 → 单曲 → 随机 → 列表', () => {
    expect(nextPlayMode('list')).toBe('single');
    expect(nextPlayMode('single')).toBe('shuffle');
    expect(nextPlayMode('shuffle')).toBe('list');
  });

  it('模式有中文标签', () => {
    expect(playModeLabel('list')).toBe('列表循环');
    expect(playModeLabel('single')).toBe('单曲循环');
    expect(playModeLabel('shuffle')).toBe('随机播放');
  });
});

describe('直链失效自动续播（Lead 硬性要求）', () => {
  it('currentTime > 0 的播放错误判定为需要重新取链', () => {
    expect(shouldRefreshUrl({ code: 4, currentTime: 42.3, duration: 200 })).toBe(true);
  });

  it('currentTime === 0（还没播起来）不重连，走普通错误提示', () => {
    expect(shouldRefreshUrl({ code: 4, currentTime: 0, duration: 0 })).toBe(false);
  });

  it('位置非有限值时不重连', () => {
    expect(shouldRefreshUrl({ code: 2, currentTime: NaN, duration: 100 })).toBe(false);
  });

  it('最多重试 3 次后置为失败态', () => {
    let state = resetRefresh();
    for (let i = 0; i < MAX_REFRESH_RETRY; i++) {
      const r = beginRefresh(state);
      expect(r.canRetry).toBe(true);
      expect(r.state.attempts).toBe(i + 1);
      state = endRefresh(r.state);
    }
    const last = beginRefresh(state);
    expect(last.canRetry).toBe(false);
    expect(last.state.failed).toBe(true);
    expect(MAX_REFRESH_RETRY).toBe(3);
  });

  it('重连中原文案带次数，失败态有明确提示', () => {
    expect(refreshLabel({ ...IDLE_REFRESH, retrying: true, attempts: 1 })).toBe('正在重连音源');
    expect(refreshLabel({ ...IDLE_REFRESH, retrying: true, attempts: 2 })).toContain('2/3');
    expect(refreshLabel({ attempts: 3, retrying: false, failed: true })).toContain('重连失败');
    expect(refreshLabel(IDLE_REFRESH)).toBeNull();
  });

  it('续播位置略回退 0.25 秒，且不越界到时长末尾', () => {
    expect(resumePosition(42, 200, 0)).toBeCloseTo(41.75, 2);
    // 已知时长 200，误差位置 199.9 → 不应超过 199（否则立刻触发 ended）
    expect(resumePosition(199.9, 200, 0)).toBeLessThanOrEqual(199);
    // 有真实 audio.duration 时优先用它
    expect(resumePosition(50, 0, 60)).toBeCloseTo(49.75, 2);
  });

  it('位置为 0 时续播位置也是 0（不会变成负数）', () => {
    expect(resumePosition(0, 100, 0)).toBe(0);
  });

  it('endRefresh 只清 retrying，不清计数', () => {
    const s = endRefresh({ attempts: 2, retrying: true, failed: false });
    expect(s.retrying).toBe(false);
    expect(s.attempts).toBe(2);
  });
});

describe('杂项', () => {
  it('normalizeDuration 把毫秒归一成秒', () => {
    expect(normalizeDuration(238698)).toBe(239);
    expect(normalizeDuration(238.6)).toBe(239);
    expect(normalizeDuration(0)).toBe(0);
    expect(normalizeDuration(undefined)).toBe(0);
    expect(normalizeDuration(NaN)).toBe(0);
  });

  it('进度写库节流：5 秒或位置跳变 30 秒才写', () => {
    const now = Date.now();
    expect(shouldSaveProgress(now - 1000, now, 0)).toBe(false);
    expect(shouldSaveProgress(now - 6000, now, 0)).toBe(true);
    expect(shouldSaveProgress(now - 100, now, 45)).toBe(true);
  });
});
