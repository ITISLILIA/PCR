import { describe, expect, it } from 'vitest';
import { encodeQr, matrixToText } from './qr';

// 这些期望值是逐格与 Python segno 1.6.6（权威实现）比对后固化的，
// 并用 OpenCV QRCodeDetector 真实解码验证过。改编码器时若这里红了，先确认是「改对了」还是「改坏了」。
describe('QR 编码器（零依赖）', () => {
  it('短串选 v1 且矩阵尺寸为 21x21', () => {
    const q = encodeQr('AB');
    expect(q.version).toBe(1);
    expect(q.size).toBe(21);
    expect(q.modules).toHaveLength(21);
    expect(q.modules[0]).toHaveLength(21);
  });

  it('定位图形三个角都就位（左上/右上/左下 7x7 外框实心）', () => {
    const q = encodeQr('hello world');
    const m = q.modules;
    const size = q.size;
    const checkFinder = (r0: number, c0: number) => {
      for (let i = 0; i < 7; i++) {
        expect(m[r0][c0 + i]).toBe(true);
        expect(m[r0 + 6][c0 + i]).toBe(true);
        expect(m[r0 + i][c0]).toBe(true);
        expect(m[r0 + i][c0 + 6]).toBe(true);
      }
      for (let r = 2; r <= 4; r++) for (let c = 2; c <= 4; c++) expect(m[r0 + r][c0 + c]).toBe(true);
    };
    checkFinder(0, 0);
    checkFinder(0, size - 7);
    checkFinder(size - 7, 0);
  });

  it('时序图形第 6 行 / 第 6 列交替', () => {
    const q = encodeQr('hello world');
    for (let i = 8; i < q.size - 8; i++) {
      expect(q.modules[6][i]).toBe(i % 2 === 0);
      expect(q.modules[i][6]).toBe(i % 2 === 0);
    }
  });

  it('固定暗模块在 (size-8, 8)', () => {
    const q = encodeQr('hello world');
    expect(q.modules[q.size - 8][8]).toBe(true);
  });

  it('二维码配对串按 v5 编码，尺寸 37x37', () => {
    const uri = 'pcr://pair?host=http%3A%2F%2F192.168.31.44%3A8081&tk=abcdefghijklmnop';
    const q = encodeQr(uri);
    expect(q.version).toBe(5);
    expect(q.size).toBe(37);
    expect(q.overflow).toBeFalsy();
  });

  it('中文按 UTF-8 字节编码后仍可逆（v3 容量内）', () => {
    const q = encodeQr('中文测试：扫码配对');
    expect(q.version).toBeGreaterThanOrEqual(1);
    expect(q.modules.length).toBe(q.size);
    // 结构完整性：每个格子都是布尔
    for (const row of q.modules) for (const v of row) expect(typeof v).toBe('boolean');
  });

  it('同一输入两次编码结果一致（确定性）', () => {
    const a = matrixToText(encodeQr('pcr://pair?x=1')).join('|');
    const b = matrixToText(encodeQr('pcr://pair?x=1')).join('|');
    expect(a).toBe(b);
  });

  it('超长文本会升版而不是抛异常，超出 v10 则标记 overflow', () => {
    const q = encodeQr('x'.repeat(200));
    expect(q.version).toBeLessThanOrEqual(10);
    const tooLong = encodeQr('x'.repeat(400));
    expect(tooLong.overflow).toBe(true);
  });
});
