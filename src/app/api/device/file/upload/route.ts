import { NextRequest, NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getDevice, sendCommand } from '@/lib/device-link/room-store';
import {
  FILE_TRANSFER_TTL_MS,
  formatBytes,
  newTransferId,
  resolveMaxFileBytes,
  sanitizeFileName,
} from '@/lib/device-link/file-protocol';
import { addFailedTransfer, addTransfer, saveBodyToDisk } from '@/lib/device-link/file-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 单文件上限（MB）：环境变量 LIBRETV_FILE_MAX_MB 可配，默认 200MB */
function maxBytes(): number {
  return resolveMaxFileBytes(process.env.LIBRETV_FILE_MAX_MB);
}

/**
 * 文件上传（controller → receiver，也可反向）。
 *
 * 为什么是**裸 body 流式**而不是 multipart：
 * Next.js 的 request.formData() 会把整个 multipart 解析进内存，200MB 文件直接
 * 打爆内嵌服务端；裸 body 用 request.body（ReadableStream）边收边写盘，
 * 进程内存占用恒定在一两个 chunk。文件名等元信息走 query 参数（都是小字符串）。
 *
 * 请求：POST /api/device/file/upload?from=<id>&to=<id>&name=<filename>&mime=<mime>
 *   body = 文件原始字节（application/octet-stream）
 * 响应：200 { transfer } / 400 参数非法或文件名不安全 / 404 对方设备不存在
 *       / 409 对方离线或发给自己 / 413 超限
 */
export async function POST(req: NextRequest) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const from = (req.nextUrl.searchParams.get('from') || '').trim();
  const to = (req.nextUrl.searchParams.get('to') || '').trim();
  const rawName = req.nextUrl.searchParams.get('name') || '';
  const mime = (req.nextUrl.searchParams.get('mime') || 'application/octet-stream').slice(0, 120);
  if (!from || !to) return NextResponse.json({ error: '缺少 from/to 参数' }, { status: 400 });
  if (from === to) return NextResponse.json({ error: '不能传给自己' }, { status: 409 });

  // 文件名安全：不合法直接拒绝（不静默改写，避免用户以为传的是原名）
  const sane = sanitizeFileName(rawName);
  if (!sane.ok) return NextResponse.json({ error: sane.reason }, { status: 400 });

  // 双方设备必须存在；接收方必须在线
  const sender = getDevice(from);
  const receiver = getDevice(to);
  if (!sender || !receiver) return NextResponse.json({ error: '设备不存在' }, { status: 404 });
  if (!receiver.online) return NextResponse.json({ error: '接收方设备已离线' }, { status: 409 });

  const limit = maxBytes();
  const transferId = newTransferId();

  // 提前用 Content-Length 拦一次：省得白传 200MB 再给 413
  const declared = Number(req.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > limit) {
    addFailedTransfer({
      id: transferId,
      from,
      to,
      fromName: sender.name,
      toName: receiver.name,
      fileName: sane.name,
      size: declared,
      mime,
      reason: '超过单文件上限 ' + formatBytes(limit),
    });
    return NextResponse.json(
      {
        error: '文件过大：' + formatBytes(declared) + '，上限 ' + formatBytes(limit),
        maxBytes: limit,
        size: declared,
      },
      { status: 413 }
    );
  }

  const saved = await saveBodyToDisk(transferId, req.body, limit);
  if (saved.kind === 'too-large') {
    // 没有 Content-Length（chunked）的情况：边收边数，超了才回 413
    addFailedTransfer({
      id: transferId,
      from,
      to,
      fromName: sender.name,
      toName: receiver.name,
      fileName: sane.name,
      size: saved.size,
      mime,
      reason: '超过单文件上限 ' + formatBytes(limit),
    });
    return NextResponse.json(
      {
        error: '文件过大：超过上限 ' + formatBytes(limit),
        maxBytes: limit,
        size: saved.size,
      },
      { status: 413 }
    );
  }
  if (saved.kind === 'error') {
    addFailedTransfer({
      id: transferId,
      from,
      to,
      fromName: sender.name,
      toName: receiver.name,
      fileName: sane.name,
      size: saved.size,
      mime,
      reason: '传输中断：' + saved.message,
    });
    return NextResponse.json({ error: '传输中断：' + saved.message }, { status: 500 });
  }

  const now = Date.now();
  const transfer = addTransfer({
    id: transferId,
    from,
    to,
    fromName: sender.name,
    toName: receiver.name,
    fileName: sane.name,
    size: saved.size,
    mime,
    sha256: saved.sha256,
    createdAt: now,
    expiresAt: now + FILE_TRANSFER_TTL_MS,
    status: 'ready',
  });

  // 队列里只放元数据通知（不是文件本体）：电视端立刻弹提示，点开才去下载。
  // 通知失败不影响传输本身（文件已经完整落盘，接收方在列表里也能看到）。
  sendCommand(from, to, {
    type: 'file-arrived',
    file: {
      id: transfer.id,
      fileName: transfer.fileName,
      size: transfer.size,
      mime: transfer.mime,
      fromName: sender.name,
      sha256: transfer.sha256 ?? undefined,
    },
  });

  return NextResponse.json(
    { transfer, maxBytes: limit },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

/** 前端用来展示「上限多少 MB」：GET /api/device/file/upload */
export async function GET(req: NextRequest) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json(
    { maxBytes: maxBytes() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
