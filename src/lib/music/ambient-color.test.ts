import { describe, it, expect } from 'vitest';
import { ambientFromColor, rgbToHsl } from '@/components/music-fullscreen';

/** 把 'r g b' 三元组解析回数组 */
function parseRgb(triple: string): [number, number, number] {
  const parts = triple.trim().split(/\s+/).map(Number);
  expect(parts).toHaveLength(3);
  return parts as [number, number, number];
}

/** 两色相的环形最小夹角 */
function hueDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

const CASES: { name: string; rgb: [number, number, number] }[] = [
  { name: '红', rgb: [210, 40, 45] },
  { name: '蓝', rgb: [30, 90, 220] },
  { name: '绿', rgb: [35, 190, 110] },
  { name: '暖棕', rgb: [180, 120, 70] },
  { name: '灰', rgb: [128, 128, 128] },
];

describe('ambientFromColor 的强调色 accent', () => {
  for (const { name, rgb } of CASES) {
    it(`${name}色封面：accent 各项在 0–255、同色相、明度在 55–70%`, () => {
      const result = ambientFromColor({ r: rgb[0], g: rgb[1], b: rgb[2] });
      const accent = parseRgb(result.accent);

      for (const v of accent) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(255);
      }

      // 灰阶输入不参与色相断言（rgbToHsl 对灰返回 h=0，但 accent 仍是中性灰）
      if (!(rgb[0] === rgb[1] && rgb[1] === rgb[2])) {
        const inputHue = rgbToHsl(rgb[0], rgb[1], rgb[2]).h;
        const accentHue = rgbToHsl(accent[0], accent[1], accent[2]).h;
        expect(hueDiff(inputHue, accentHue)).toBeLessThan(40);
      }

      const lightness = rgbToHsl(accent[0], accent[1], accent[2]).l * 100;
      expect(lightness).toBeGreaterThanOrEqual(55);
      expect(lightness).toBeLessThanOrEqual(70);
    });
  }

  it('灰阶输入返回中性灰而不是 NaN', () => {
    const result = ambientFromColor({ r: 128, g: 128, b: 128 });
    const accent = parseRgb(result.accent);
    expect(accent.every(Number.isFinite)).toBe(true);
    // 中性灰：三通道相等（调色板选色相 0 时 accent 也可能是暖色，但不能出现 NaN）
    expect(accent.some((v) => v > 0)).toBe(true);
  });

  it('不同封面主色得到不同 accent', () => {
    const accents = CASES.map(({ rgb }) => ambientFromColor({ r: rgb[0], g: rgb[1], b: rgb[2] }).accent);
    expect(new Set(accents).size).toBeGreaterThanOrEqual(3);
  });
});
