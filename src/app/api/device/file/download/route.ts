import { NextRequest, NextResponse } from 'next/server';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { guardRequest } from '@/lib/api-guard';
import { contentDisposition, isValidTransferId } from '@/lib/device-link/file-protocol';
import { filePathOf, getTransfer } from '@/lib/device-link/file-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 文件下载（receiver 拉取别人发给它的文件，也允许发送方回读校验）。
 *
 * 流式返回：fs.createReadStream → Node Readable → Web ReadableStream，
 * 进程内存占用与文件大小无关。响应头带 X-File-Sha256 与 Content-Length，
 * 前端据此算进度、两端对拍校验。
 *
 * 支持 Range（断点续传）：手机/电视上大文件传到一半断了，重试时能接着传，
 * 不必从 0 开始。
 *
 * 请求：GET /api/device/file/download?id=<transferId>&viewer=<deviceId>
 * 响应：200 流 / 206 部分内容 / 400 id 非法 / 403 无权 / 404 记录或文件不存在 / 409 已过期
 */
export async function GET(req: NextRequest) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  const viewer = (req.nextUrl.searchParams.get('viewer') || '').trim();
  if (!id || !viewer) return NextResponse.json({ error: '缺少 id/viewer 参数' }, { status: 400 });
  if (!isValidTransferId(id)) return NextResponse.json({ error: '非法文件 id' }, { status: 400 });

  const rec = getTransfer(id);
  if (!rec) return NextResponse.json({ error: '文件不存在或已过期' }, { status: 404 });
  // 只有传输双方能下载
  if (rec.from !== viewer && rec.to !== viewer) {
    return NextResponse.json({ error: '无权下载该文件' }, { status: 403 });
  }
  if (rec.status !== 'ready') {
    return NextResponse.json({ error: '该传输未成功完成' }, { status: 409 });
  }

  let full: string;
  let size: number;
  try {
    full = filePathOf(id);
    const st = await stat(full);
    size = st.size;
  } catch {
    return NextResponse.json({ error: '文件已不在服务器上' }, { status: 404 });
  }

  const hash = rec.sha256 || '';
  const baseHeaders: Record<string, string> = {
    'Content-Type': rec.mime || 'application/octet-stream',
    'Content-Disposition': contentDisposition(rec.fileName),
    'Cache-Control': 'no-store',
    'X-File-Sha256': hash,
    'X-File-Name': encodeURIComponent(rec.fileName),
    'Accept-Ranges': 'bytes',
  };

  // Range 支持：只实现单区间（浏览器下载器与 fetch 续传都只用单区间）
  const range = req.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      const startRaw = m[1];
      const endRaw = m[2];
      let start = startRaw ? Number(startRaw) : 0;
      let end = endRaw ? Number(endRaw) : size - 1;
      if (!startRaw && endRaw) {
        // bytes=-N：最后 N 字节
        start = Math.max(0, size - Number(endRaw));
        end = size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        return new NextResponse(null, {
          status: 416,
          headers: { 'Content-Range': 'bytes */' + size },
        });
      }
      end = Math.min(end, size - 1);
      const stream = createReadStream(full, { start, end });
      return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
          'Content-Length': String(end - start + 1),
        },
      });
    }
  }

  const stream = createReadStream(full);
  return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(size) },
  });
}
