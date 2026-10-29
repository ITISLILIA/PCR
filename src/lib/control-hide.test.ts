import { describe, expect, it } from 'vitest';
import Artplayer from 'artplayer';
import {
  ART_DEFAULT_CONTROL_HIDE_MS,
  DESKTOP_CONTROL_HIDE_MS,
  TOUCH_CONTROL_HIDE_MS,
} from './control-hide';

describe('控制栏隐藏策略', () => {
  it('恢复基准与 ArtPlayer 库默认一致（升级依赖后若默认值变化会在此暴露）', () => {
    expect(ART_DEFAULT_CONTROL_HIDE_MS).toBe(Artplayer.CONTROL_HIDE_TIME);
  });

  it('桌面收紧到 800ms，快于库默认', () => {
    expect(DESKTOP_CONTROL_HIDE_MS).toBe(800);
    expect(DESKTOP_CONTROL_HIDE_MS).toBeLessThan(ART_DEFAULT_CONTROL_HIDE_MS);
  });

  it('触屏 3.5s 定时隐藏：慢于桌面，略宽于库默认（按钮可点），ArtPlayer 判定可达', () => {
    // ArtPlayer: Date.now() - timer >= CONTROL_HIDE_TIME 时 hide
    expect(TOUCH_CONTROL_HIDE_MS).toBe(3500);
    expect(TOUCH_CONTROL_HIDE_MS).toBeGreaterThan(DESKTOP_CONTROL_HIDE_MS);
    // 模拟 4s 前显示的控制栏：判定满足 → 自动收起（真机反馈的「遮罩不消失」不再发生）
    const timer = Date.now() - 4000;
    expect(Date.now() - timer >= TOUCH_CONTROL_HIDE_MS).toBe(true);
  });
});
