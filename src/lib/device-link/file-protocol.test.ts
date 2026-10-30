import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MAX_FILE_MB,
  MAX_FILE_MB_CEILING,
  MAX_FILE_NAME_LENGTH,
  contentDisposition,
  formatBytes,
  formatTransferTime,
  isTransferExpired,
  isValidTransferId,
  newTransferId,
  progressPercent,
  resolveMaxFileBytes,
  sanitizeFileName,
} from './file-protocol';

describe('sanitizeFileName：路径穿越与非法输入', () => {
  it('拒绝 ../ 与 ..', () => {
    expect(sanitizeFileName('../etc/passwd')).toMatchObject({ ok: false });
    expect(sanitizeFileName('..')).toMatchObject({ ok: false });
    expect(sanitizeFileName('.')).toMatchObject({ ok: false });
    expect(sanitizeFileName('a/../../b.txt')).toMatchObject({ ok: false });
  });

  it('拒绝任何路径分隔符（含 Windows 反斜杠）', () => {
    expect(sanitizeFileName('foo/bar.txt')).toMatchObject({ ok: false });
    expect(sanitizeFileName('foo\\bar.txt')).toMatchObject({ ok: false });
    expect(sanitizeFileName('..\\..\\windows\\system32')).toMatchObject({ ok: false });
  });

  it('拒绝绝对路径（POSIX / Windows 盘符 / UNC）', () => {
    expect(sanitizeFileName('/etc/shadow')).toMatchObject({ ok: false });
    expect(sanitizeFileName('\\\\server\\share\\x')).toMatchObject({ ok: false });
    expect(sanitizeFileName('C:\\Windows\\win.ini')).toMatchObject({ ok: false });
    expect(sanitizeFileName('c:evil.txt')).toMatchObject({ ok: false });
  });

  it('拒绝控制字符与空名', () => {
    expect(sanitizeFileName('a\u0000b.txt')).toMatchObject({ ok: false });
    expect(sanitizeFileName('a\nb.txt')).toMatchObject({ ok: false });
    expect(sanitizeFileName('')).toMatchObject({ ok: false });
    expect(sanitizeFileName('   ')).toMatchObject({ ok: false });
    expect(sanitizeFileName(null)).toMatchObject({ ok: false });
    expect(sanitizeFileName(123)).toMatchObject({ ok: false });
  });

  it('剥掉 Windows 保留字符但保留正常文件名', () => {
    const r = sanitizeFileName('报告<2024>|版?.pdf');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.name).toBe('报告2024版.pdf');
  });

  it('中文/空格/表情正常保留，连续空白收敛', () => {
    const r = sanitizeFileName('  我的   电影  🎬 2024.mkv  ');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.name).toBe('我的 电影 🎬 2024.mkv');
  });

  it('去掉 Windows 不允许的结尾点与空格', () => {
    const r = sanitizeFileName('report...');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.name).toBe('report');
  });

  it('超长名保留扩展名截断', () => {
    const long = 'x'.repeat(300) + '.mp4';
    const r = sanitizeFileName(long);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.name.length).toBe(MAX_FILE_NAME_LENGTH);
      expect(r.name.endsWith('.mp4')).toBe(true);
    }
  });
});

describe('resolveMaxFileBytes：上限配置', () => {
  it('默认 200MB', () => {
    expect(resolveMaxFileBytes(undefined)).toBe(DEFAULT_MAX_FILE_MB * 1024 * 1024);
    expect(resolveMaxFileBytes(null)).toBe(200 * 1024 * 1024);
    expect(resolveMaxFileBytes('')).toBe(200 * 1024 * 1024);
  });

  it('环境变量可配', () => {
    expect(resolveMaxFileBytes('1')).toBe(1024 * 1024);
    expect(resolveMaxFileBytes('512')).toBe(512 * 1024 * 1024);
  });

  it('非法值回落默认；超过天花板截断', () => {
    expect(resolveMaxFileBytes('abc')).toBe(200 * 1024 * 1024);
    expect(resolveMaxFileBytes('-5')).toBe(200 * 1024 * 1024);
    expect(resolveMaxFileBytes('0')).toBe(200 * 1024 * 1024);
    expect(resolveMaxFileBytes(String(MAX_FILE_MB_CEILING * 4))).toBe(MAX_FILE_MB_CEILING * 1024 * 1024);
  });
});

describe('formatBytes', () => {
  it('按量级选单位', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(200 * 1024 * 1024)).toBe('200 MB');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(NaN)).toBe('0 B');
  });
});

describe('progressPercent', () => {
  it('0~100 且不产生 NaN', () => {
    expect(progressPercent(0, 100)).toBe(0);
    expect(progressPercent(50, 100)).toBe(50);
    expect(progressPercent(100, 100)).toBe(100);
    expect(progressPercent(150, 100)).toBe(100);
    expect(progressPercent(10, 0)).toBe(0);
    expect(progressPercent(NaN, 100)).toBe(0);
    expect(progressPercent(10, NaN)).toBe(0);
  });
});

describe('transfer id', () => {
  it('生成的 id 通过校验且唯一', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newTransferId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(isValidTransferId(id)).toBe(true);
  });

  it('非法 id 一律拒绝（防路径拼接）', () => {
    for (const bad of ['', 'ft_', '../etc/passwd', 'ft_../x', 'FT_ABC', 'ft_ABC', 'ft_a/b', 'ft_a.b', null, 123, {}]) {
      expect(isValidTransferId(bad)).toBe(false);
    }
  });
});

describe('过期判定', () => {
  it('到点即过期', () => {
    expect(isTransferExpired({ expiresAt: 1000 }, 999)).toBe(false);
    expect(isTransferExpired({ expiresAt: 1000 }, 1000)).toBe(true);
    expect(isTransferExpired({ expiresAt: 1000 }, 1001)).toBe(true);
  });
});

describe('contentDisposition', () => {
  it('ASCII 兜底 + RFC5987 UTF-8', () => {
    const h = contentDisposition('报告.pdf');
    // 「报告」两个非 ASCII 字符各替换成一个下划线，".pdf" 原样保留
    expect(h).toContain('filename="__.pdf"');
    expect(h).toContain("filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf");
  });

  it('引号与反斜杠不会破坏头部', () => {
    const h = contentDisposition('a"b\\c.txt');
    expect(h.startsWith('attachment; filename="a_b_c.txt"')).toBe(true);
  });
});

describe('formatTransferTime', () => {
  const now = new Date(2026, 9, 30, 15, 30).getTime();

  it('今天只显时分', () => {
    const t = new Date(2026, 9, 30, 9, 5).getTime();
    expect(formatTransferTime(t, now)).toBe('今天 09:05');
  });

  it('更早显月日时分', () => {
    const t = new Date(2026, 9, 28, 20, 7).getTime();
    expect(formatTransferTime(t, now)).toBe('10-28 20:07');
  });
});
