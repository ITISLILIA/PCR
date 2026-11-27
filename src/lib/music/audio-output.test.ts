import { describe, it, expect } from 'vitest';
import { audioOutputPlan, clampVolume } from './audio-output';

describe('audioOutputPlan', () => {
  it('图已建立且网页端：元素 volume=1/unmuted，outGain 独自承担 0.3 音量（不双重衰减）', () => {
    const p = audioOutputPlan(true, false, false, 0.3);
    expect(p.elementMuted).toBe(false);
    expect(p.elementVolume).toBe(1);
    expect(p.gain).toBeCloseTo(0.3, 5);
  });

  it('图已建立且网页端静音：outGain=0，元素仍保持 unmuted/volume=1', () => {
    const p = audioOutputPlan(true, false, true, 0.8);
    expect(p.elementMuted).toBe(false);
    expect(p.elementVolume).toBe(1);
    expect(p.gain).toBe(0);
  });

  it('图已建立且壳内：outGain=0（无双声），元素 unmuted/volume=1（analyser 有信号）', () => {
    const p = audioOutputPlan(true, true, false, 0.6);
    expect(p.elementMuted).toBe(false);
    expect(p.elementVolume).toBe(1);
    expect(p.gain).toBe(0);
  });

  it('图未建立：维持旧逻辑，元素承担音量/静音，gain 不生效', () => {
    const web = audioOutputPlan(false, false, false, 0.3);
    expect(web.elementVolume).toBeCloseTo(0.3, 5);
    expect(web.elementMuted).toBe(false);
    expect(web.gain).toBe(1);

    const shell = audioOutputPlan(false, true, false, 0.6);
    expect(shell.elementVolume).toBe(0);
    expect(shell.elementMuted).toBe(true);
  });

  it('非法音量被夹到 0..1', () => {
    expect(clampVolume(Number.NaN)).toBe(0);
    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume(2)).toBe(1);
    expect(audioOutputPlan(true, false, false, Number.NaN).gain).toBe(0);
  });
});
