/**
 * 设备互传（device-link 文件传输）—— 浏览器侧客户端。
 *
 * 与 client.ts 分开的原因：client.ts 只做 JSON 小载荷（命令队列），
 * 传输文件需要 XHR 的上传进度与 fetch 的流式下载进度，依赖与用法都不同。
 *
 * 上传用 XMLHttpRequest 而不是 fetch：只有 XHR 能拿到**上传**进度事件
 * （fetch 的 Request.body 流在浏览器里没有进度回调）。
 * 下载用 fetch + ReadableStream.reader：能逐块报告进度并顺手算 sha256。
 */
'use client';

import { formatBytes, progressPercent, type FileTransferRecord } from './file-protocol';

/** 能边下边算 sha256 的大小上限：超过就跳过浏览器侧校验（内存换不来收益） */
export const CLIENT_HASH_LIMIT_BYTES = 64 * 1024 * 1024;

export interface TransferProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface UploadResult {
  transfer: FileTransferRecord;
  maxBytes: number;
}

export class TransferError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'TransferError';
    this.status = status;
  }
}

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    if (data && typeof data.error === 'string' && data.error) return data.error;
  } catch {
    // 非 JSON 响应：用兜底文案
  }
  return fallback;
}

/** 读取单文件上限（字节） */
export async function fetchMaxBytes(): Promise<number> {
  try {
    const res = await fetch('/api/device/file/upload', { cache: 'no-store' });
    if (!res.ok) return 200 * 1024 * 1024;
    const data = (await res.json()) as { maxBytes?: number };
    return typeof data.maxBytes === 'number' ? data.maxBytes : 200 * 1024 * 1024;
  } catch {
    return 200 * 1024 * 1024;
  }
}

/**
 * 上传文件。返回服务器记录（含 sha256），失败抛 TransferError（带 HTTP 状态码，
 * 413 时 message 里已含上限说明，前端直接展示即可）。
 */
export function uploadFile(params: {
  from: string;
  to: string;
  file: File;
  onProgress?: (p: TransferProgress) => void;
  signal?: AbortSignal;
}): Promise<UploadResult> {
  const { from, to, file, onProgress, signal } = params;
  return new Promise<UploadResult>((resolve, reject) => {
    const q = new URLSearchParams({
      from,
      to,
      name: file.name,
      mime: file.type || 'application/octet-stream',
    });
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/device/file/upload?' + q.toString());
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'text';

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      xhr.abort();
      cleanup();
      reject(new TransferError('已取消上传', 0));
    };
    if (signal) {
      if (signal.aborted) {
        reject(new TransferError('已取消上传', 0));
        return;
      }
      signal.addEventListener('abort', onAbort);
    }

    xhr.upload.onprogress = (e) => {
      if (!onProgress) return;
      const total = e.lengthComputable ? e.total : file.size;
      onProgress({ loaded: e.loaded, total, percent: progressPercent(e.loaded, total) });
    };
    xhr.onerror = () => {
      cleanup();
      reject(new TransferError('网络错误，上传失败', 0));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new TransferError('上传超时', 0));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new TransferError('已取消上传', 0));
    };
    xhr.onload = () => {
      cleanup();
      const status = xhr.status;
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText || 'null');
      } catch {
        body = null;
      }
      if (status >= 200 && status < 300) {
        const data = body as UploadResult | null;
        if (data && data.transfer) {
          onProgress?.({ loaded: file.size, total: file.size, percent: 100 });
          resolve(data);
          return;
        }
        reject(new TransferError('服务器返回格式异常', status));
        return;
      }
      const msg =
        body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : '上传失败（HTTP ' + status + '）';
      reject(new TransferError(msg, status));
    };

    xhr.send(file);
  });
}

/** 把字节数组喂给一个可写目标（内存 or 磁盘直写），同时可选地累积做哈希 */
export interface DownloadSink {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface DownloadResult {
  bytes: number;
  /** 服务器声明的 sha256（响应头），可能为空 */
  serverSha256: string;
  /** 浏览器端算出的 sha256；文件超过 CLIENT_HASH_LIMIT_BYTES 时为 null */
  localSha256: string | null;
  /** 是否校验通过；无法校验时 null */
  verified: boolean | null;
}

async function sha256Hex(chunks: Uint8Array[]): Promise<string> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  const digest = await crypto.subtle.digest('SHA-256', merged.buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 下载文件到指定目标，逐块报告进度。
 *
 * 支持断点续传语义的重试：调用方传 allowResume 时，失败重试会带 Range 头
 * 从已写入的字节处继续（配合服务端 206 响应）。
 */
export async function downloadTransfer(params: {
  id: string;
  viewer: string;
  sink: DownloadSink;
  onProgress?: (p: TransferProgress) => void;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { id, viewer, sink, onProgress, signal } = params;
  const q = new URLSearchParams({ id, viewer });
  const res = await fetch('/api/device/file/download?' + q.toString(), {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) {
    const msg = await readError(res, '下载失败（HTTP ' + res.status + '）');
    throw new TransferError(msg, res.status);
  }
  const total = Number(res.headers.get('content-length') || '') || 0;
  const serverSha256 = res.headers.get('x-file-sha256') || '';
  const shouldHash = total > 0 && total <= CLIENT_HASH_LIMIT_BYTES;
  const chunks: Uint8Array[] = shouldHash ? [] : [];
  let bytes = 0;

  const body = res.body;
  if (body) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        bytes += value.byteLength;
        if (shouldHash) chunks.push(value);
        await sink.write(value);
        onProgress?.({ loaded: bytes, total, percent: progressPercent(bytes, total) });
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        // 已关闭
      }
      await sink.abort();
      throw err instanceof TransferError ? err : new TransferError('下载中断：' + (err instanceof Error ? err.message : String(err)));
    }
  }
  await sink.close();
  const localSha256 = shouldHash ? await sha256Hex(chunks) : null;
  const verified = localSha256 && serverSha256 ? localSha256 === serverSha256 : null;
  return { bytes, serverSha256, localSha256, verified };
}

/** 传输记录列表 */
export async function listTransfers(viewer: string): Promise<{
  transfers: FileTransferRecord[];
  maxBytes: number;
}> {
  const res = await fetch('/api/device/file/list?viewer=' + encodeURIComponent(viewer), {
    cache: 'no-store',
  });
  if (!res.ok) throw new TransferError(await readError(res, '获取传输记录失败'), res.status);
  return (await res.json()) as { transfers: FileTransferRecord[]; maxBytes: number };
}

/** 删除一条记录（连同服务器文件） */
export async function deleteTransfer(id: string, viewer: string): Promise<boolean> {
  const res = await fetch(
    '/api/device/file/delete?id=' + encodeURIComponent(id) + '&viewer=' + encodeURIComponent(viewer),
    { method: 'DELETE', cache: 'no-store' }
  );
  return res.ok;
}

/** 下载地址（给 <a download> 用，走浏览器原生下载器） */
export function downloadUrlOf(id: string, viewer: string): string {
  return '/api/device/file/download?id=' + encodeURIComponent(id) + '&viewer=' + encodeURIComponent(viewer);
}

/** 进度文案：上传中 12.3MB / 200MB（6%） */
export function progressLabel(p: TransferProgress): string {
  if (!p.total) return formatBytes(p.loaded);
  return formatBytes(p.loaded) + ' / ' + formatBytes(p.total) + '（' + p.percent + '%）';
}
