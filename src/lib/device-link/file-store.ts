/**
 * 设备互传（device-link 文件传输）—— 磁盘与记录存储（server-only）。
 *
 * 与 room-store 相同的 globalThis 挂载模式：HMR 重载不丢、进程重启清空。
 * 记录是内存态，**文件本体落磁盘**（不占进程内存，大文件靠流式写盘扛住）。
 *
 * 落盘目录固定在受限目录内：
 * - 默认 os.tmpdir()/libretv-device-files（内嵌服务端跑在手机/电视里，临时目录可写）；
 * - 可用 LIBRETV_FILE_TRANSFER_DIR 覆盖。
 * 磁盘文件名**永远是服务器生成的 id**（`ft_...`），客户端文件名只用于展示与
 * Content-Disposition——这样即便消毒逻辑被绕过，路径拼接也拿不到任何可控输入。
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FILE_TRANSFER_TTL_MS,
  MAX_TRANSFER_RECORDS,
  isTransferExpired,
  isValidTransferId,
  type FileTransferRecord,
} from './file-protocol';

interface Store {
  records: Map<string, FileTransferRecord>;
}

const g = globalThis as typeof globalThis & { __libretvDeviceFileStore?: Store };

function store(): Store {
  if (!g.__libretvDeviceFileStore) g.__libretvDeviceFileStore = { records: new Map() };
  return g.__libretvDeviceFileStore;
}

/** 落盘根目录（绝对路径） */
export function storageDir(): string {
  const custom = (process.env.LIBRETV_FILE_TRANSFER_DIR || '').trim();
  return path.resolve(custom || path.join(os.tmpdir(), 'libretv-device-files'));
}

async function ensureDir(): Promise<string> {
  const dir = storageDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * id → 磁盘绝对路径。id 先过白名单正则，再校验解析后的路径确实在根目录内
 * （双保险：正则只放行 [a-z0-9_]，path.resolve 之后仍 prefix 检查一次）。
 */
export function filePathOf(id: string): string {
  if (!isValidTransferId(id)) throw new Error('非法传输 id');
  const dir = storageDir();
  const full = path.resolve(dir, `${id}.bin`);
  if (!full.startsWith(dir + path.sep)) throw new Error('路径越界');
  return full;
}

/** 该文件是否已落盘（下载端点用来区分「记录在但文件丢了」） */
export async function fileExists(id: string): Promise<boolean> {
  try {
    const s = await stat(filePathOf(id));
    return s.isFile();
  } catch {
    return false;
  }
}

/** 惰性清理：过期记录删文件 + 删记录 */
export function sweepFiles(now: number = Date.now()): void {
  const s = store();
  for (const [id, rec] of s.records) {
    if (!isTransferExpired(rec, now)) continue;
    s.records.delete(id);
    void unlink(filePathOf(id)).catch(() => {});
  }
  // 记录数上限：超了按创建时间淘汰最早的（同时删文件）
  if (s.records.size > MAX_TRANSFER_RECORDS) {
    const sorted = [...s.records.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const rec of sorted.slice(0, s.records.size - MAX_TRANSFER_RECORDS)) {
      s.records.delete(rec.id);
      void unlink(filePathOf(rec.id)).catch(() => {});
    }
  }
}

/** 新增记录（调用方负责先落盘成功） */
export function addTransfer(rec: FileTransferRecord): FileTransferRecord {
  sweepFiles();
  store().records.set(rec.id, rec);
  return rec;
}

/** 补一条失败记录（用于列表里能看到「传失败了」以及原因） */
export function addFailedTransfer(params: {
  id: string;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  fileName: string;
  size: number;
  mime: string;
  reason: string;
}): FileTransferRecord {
  return addTransfer({
    id: params.id,
    from: params.from,
    to: params.to,
    fromName: params.fromName,
    toName: params.toName,
    fileName: params.fileName,
    size: params.size,
    mime: params.mime,
    sha256: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + FILE_TRANSFER_TTL_MS,
    status: 'failed',
    reason: params.reason,
  });
}

export function getTransfer(id: string): FileTransferRecord | undefined {
  sweepFiles();
  return store().records.get(id);
}

/** 列出与 viewer 相关（发出或接收）的记录，新的在前 */
export function listTransfers(viewerId: string): FileTransferRecord[] {
  sweepFiles();
  const out: FileTransferRecord[] = [];
  for (const rec of store().records.values()) {
    if (rec.from === viewerId || rec.to === viewerId) out.push(rec);
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** 删除一条记录（连同磁盘文件） */
export async function deleteTransfer(id: string, viewerId: string): Promise<boolean> {
  const rec = getTransfer(id);
  if (!rec) return false;
  if (rec.from !== viewerId && rec.to !== viewerId) return false;
  store().records.delete(id);
  try {
    await unlink(filePathOf(id));
  } catch {
    // 文件已不存在也算删除成功
  }
  return true;
}

/** 供测试：清空记录（磁盘文件由测试自己清理） */
export function resetFileStore(): void {
  store().records.clear();
}

export type SaveResult =
  | { kind: 'ok'; size: number; sha256: string }
  | { kind: 'too-large'; size: number }
  | { kind: 'error'; message: string; size: number };

/**
 * 把请求体流式写到磁盘并同时算 sha256。
 *
 * 关键点：
 * - **边收边写**，进程内存里永远只有一个 chunk（不 buffer 整个文件）；
 * - 超过 maxBytes 立刻停：销毁流、删半成品、返回 too-large（端点据此回 413）；
 * - 客户端中途断开（for await 抛错）同样删半成品，不会留下孤儿文件。
 */
export async function saveBodyToDisk(
  id: string,
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<SaveResult> {
  await ensureDir();
  const dest = filePathOf(id);
  const hash = createHash('sha256');
  const ws = createWriteStream(dest, { flags: 'w', mode: 0o600 });
  let size = 0;
  /**
   * 中止清理：先 destroy 再等 'close' 落定再 unlink。
   * 顺序不能反——直接 unlink 会和还没刷盘的 write 流抢跑，
   * 结果是磁盘上留下一个孤儿半成品文件（超限刷量时正好被利用来塞满存储）。
   */
  const cleanup = async () => {
    await new Promise<void>((resolve) => {
      if (ws.destroyed) {
        resolve();
        return;
      }
      ws.once('close', () => resolve());
      ws.destroy();
    });
    await unlink(dest).catch(() => {});
  };

  const writeChunk = (buf: Buffer) =>
    new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      const ok = ws.write(buf, () => {
        ws.off('error', reject);
        resolve();
      });
      if (!ok) {
        // 背压：等 drain（write 的 callback 仍会触发，这里只需保证不爆内存）
        ws.once('drain', () => resolve());
      }
    });

  try {
    if (!body) {
      // 没有 body：写一个 0 字节文件（空文件也是合法传输）
      await new Promise<void>((resolve, reject) => ws.end((err?: Error | null) => (err ? reject(err) : resolve())));
      return { kind: 'ok', size: 0, sha256: hash.digest('hex') };
    }
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      const buf = Buffer.from(chunk);
      size += buf.byteLength;
      if (size > maxBytes) {
        await cleanup();
        return { kind: 'too-large', size };
      }
      hash.update(buf);
      await writeChunk(buf);
    }
    await new Promise<void>((resolve, reject) => ws.end((err?: Error | null) => (err ? reject(err) : resolve())));
    return { kind: 'ok', size, sha256: hash.digest('hex') };
  } catch (err) {
    await cleanup();
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
      size,
    };
  }
}
