import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  addFailedTransfer,
  addTransfer,
  deleteTransfer,
  fileExists,
  filePathOf,
  getTransfer,
  listTransfers,
  resetFileStore,
  saveBodyToDisk,
  storageDir,
  sweepFiles,
} from './file-store';
import { FILE_TRANSFER_TTL_MS, type FileTransferRecord } from './file-protocol';

/** 测试用落盘目录：固定到 tmp 下独立子目录，避免污染真实服务数据 */
const TEST_DIR = path.join(os.tmpdir(), 'libretv-device-files-test');

beforeEach(async () => {
  process.env.LIBRETV_FILE_TRANSFER_DIR = TEST_DIR;
  resetFileStore();
  await rm(TEST_DIR, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
  delete process.env.LIBRETV_FILE_TRANSFER_DIR;
});

/** 把 Buffer 包成 Web ReadableStream（模拟 request.body） */
function streamOf(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // 分块推送，模拟真实分片到达
      const CHUNK = 64 * 1024;
      for (let i = 0; i < buf.length; i += CHUNK) {
        controller.enqueue(new Uint8Array(buf.subarray(i, i + CHUNK)));
      }
      controller.close();
    },
  });
}

function recordOf(id: string, over: Partial<FileTransferRecord> = {}): FileTransferRecord {
  const now = Date.now();
  return {
    id,
    from: 'dev_a',
    to: 'dev_b',
    fromName: '手机',
    toName: '客厅电视',
    fileName: 'test.bin',
    size: 4,
    mime: 'application/octet-stream',
    sha256: 'x'.repeat(64),
    createdAt: now,
    expiresAt: now + FILE_TRANSFER_TTL_MS,
    status: 'ready',
    ...over,
  };
}

describe('storageDir', () => {
  it('默认在系统临时目录下的固定子目录', () => {
    delete process.env.LIBRETV_FILE_TRANSFER_DIR;
    expect(storageDir()).toBe(path.join(os.tmpdir(), 'libretv-device-files'));
  });

  it('环境变量可覆盖（解析成绝对路径）', () => {
    process.env.LIBRETV_FILE_TRANSFER_DIR = TEST_DIR;
    expect(storageDir()).toBe(path.resolve(TEST_DIR));
  });
});

describe('filePathOf：路径限定在受限目录内', () => {
  it('合法 id → 目录内的 .bin 文件', () => {
    const p = filePathOf('ft_abc_123');
    expect(path.dirname(p)).toBe(storageDir());
    expect(p.endsWith('ft_abc_123.bin')).toBe(true);
  });

  it('非法 id 抛错（穿越 / 空 / 大写 / 分隔符）', () => {
    for (const bad of ['../x', 'ft_../x', '', 'ft_A', 'ft_a/b', 'ft_a.b']) {
      expect(() => filePathOf(bad)).toThrow();
    }
  });

  it('路径最终一定落在根目录内', () => {
    const p = filePathOf('ft_zzz_999');
    expect(p.startsWith(storageDir() + path.sep)).toBe(true);
  });
});

describe('saveBodyToDisk：流式写盘 + sha256', () => {
  it('完整写入并返回正确 sha256 与大小', async () => {
    const data = Buffer.from('hello 文件互传 '.repeat(1000), 'utf8');
    const expected = createHash('sha256').update(data).digest('hex');
    const r = await saveBodyToDisk('ft_save_1', streamOf(data), 10 * 1024 * 1024);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.size).toBe(data.length);
    expect(r.sha256).toBe(expected);
    // 真的落盘了，且字节一致
    const onDisk = await readFile(filePathOf('ft_save_1'));
    expect(onDisk.equals(data)).toBe(true);
  });

  it('大文件跨多个 chunk 的 sha256 仍正确', async () => {
    const data = Buffer.alloc(1024 * 1024 + 12345);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const expected = createHash('sha256').update(data).digest('hex');
    const r = await saveBodyToDisk('ft_save_2', streamOf(data), 10 * 1024 * 1024);
    expect(r).toMatchObject({ kind: 'ok', size: data.length, sha256: expected });
  });

  it('超限立刻中止：返回 too-large 且不留半成品文件', async () => {
    const data = Buffer.alloc(200 * 1024);
    const r = await saveBodyToDisk('ft_save_3', streamOf(data), 50 * 1024);
    expect(r.kind).toBe('too-large');
    expect(await fileExists('ft_save_3')).toBe(false);
  });

  it('空 body → 0 字节文件，sha256 是空串摘要', async () => {
    const r = await saveBodyToDisk('ft_save_4', null, 1024);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.size).toBe(0);
    expect(r.sha256).toBe(createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  });
});

describe('记录表：增删查 + 过期清理', () => {
  it('add / get / list 按 viewer 过滤', () => {
    addTransfer(recordOf('ft_r1', { from: 'a', to: 'b', createdAt: 1 }));
    addTransfer(recordOf('ft_r2', { from: 'c', to: 'd', createdAt: 2 }));
    expect(getTransfer('ft_r1')?.id).toBe('ft_r1');
    expect(listTransfers('a').map((t) => t.id)).toEqual(['ft_r1']);
    expect(listTransfers('b').map((t) => t.id)).toEqual(['ft_r1']);
    expect(listTransfers('c').map((t) => t.id)).toEqual(['ft_r2']);
    expect(listTransfers('nobody')).toEqual([]);
  });

  it('列表按时间倒序', () => {
    addTransfer(recordOf('ft_old', { createdAt: 100 }));
    addTransfer(recordOf('ft_new', { createdAt: 200 }));
    expect(listTransfers('dev_a').map((t) => t.id)).toEqual(['ft_new', 'ft_old']);
  });

  it('过期记录被 sweep 清掉并删文件', async () => {
    await saveBodyToDisk('ft_exp_1', streamOf(Buffer.from('abc')), 1024);
    addTransfer(recordOf('ft_exp_1', { expiresAt: Date.now() - 1 }));
    expect(await fileExists('ft_exp_1')).toBe(true);
    sweepFiles();
    expect(getTransfer('ft_exp_1')).toBeUndefined();
    // unlink 是异步的，给一拍
    await new Promise((r) => setTimeout(r, 50));
    expect(await fileExists('ft_exp_1')).toBe(false);
  });

  it('deleteTransfer 只允许当事双方', async () => {
    await saveBodyToDisk('ft_del_1', streamOf(Buffer.from('x')), 1024);
    addTransfer(recordOf('ft_del_1', { from: 'a', to: 'b' }));
    expect(await deleteTransfer('ft_del_1', 'stranger')).toBe(false);
    expect(getTransfer('ft_del_1')).toBeDefined();
    expect(await deleteTransfer('ft_del_1', 'a')).toBe(true);
    expect(getTransfer('ft_del_1')).toBeUndefined();
  });

  it('addFailedTransfer 记录失败原因（列表里能看到成败）', () => {
    const rec = addFailedTransfer({
      id: 'ft_fail_1',
      from: 'a',
      to: 'b',
      fromName: '手机',
      toName: '电视',
      fileName: 'big.mkv',
      size: 300 * 1024 * 1024,
      mime: 'video/x-matroska',
      reason: '超过单文件上限 200 MB',
    });
    expect(rec.status).toBe('failed');
    expect(rec.sha256).toBeNull();
    expect(listTransfers('a')[0]).toMatchObject({ status: 'failed', reason: '超过单文件上限 200 MB' });
  });

  it('记录数超上限时淘汰最早的（并删文件）', async () => {
    // 上限 200：写 201 条，最早那条应被淘汰
    for (let i = 0; i < 201; i++) {
      addTransfer(recordOf('ft_bulk_' + i, { createdAt: 1000 + i, expiresAt: Date.now() + 60_000 }));
    }
    expect(getTransfer('ft_bulk_0')).toBeUndefined();
    expect(getTransfer('ft_bulk_200')).toBeDefined();
  });
});

describe('fileExists', () => {
  it('文件不存在返回 false，存在返回 true', async () => {
    expect(await fileExists('ft_nope_1')).toBe(false);
    await saveBodyToDisk('ft_here_1', streamOf(Buffer.from('a')), 1024);
    expect(await fileExists('ft_here_1')).toBe(true);
    const st = await stat(filePathOf('ft_here_1'));
    expect(st.isFile()).toBe(true);
  });

  it('手工放一个文件也能被识别（供下载端点）', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(TEST_DIR, { recursive: true });
    await writeFile(filePathOf('ft_manual_1'), 'raw');
    expect(await fileExists('ft_manual_1')).toBe(true);
  });
});
