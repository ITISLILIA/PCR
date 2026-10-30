import { NextRequest, NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { deleteTransfer } from '@/lib/device-link/file-store';
import { isValidTransferId } from '@/lib/device-link/file-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 删除一条传输记录（连同服务器上的文件）。
 *
 * 请求：DELETE /api/device/file/delete?id=<transferId>&viewer=<deviceId>
 * 响应：200 { ok: true } / 400 参数非法 / 404 不存在或无权
 */
export async function DELETE(req: NextRequest) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  const viewer = (req.nextUrl.searchParams.get('viewer') || '').trim();
  if (!id || !viewer) return NextResponse.json({ error: '缺少 id/viewer 参数' }, { status: 400 });
  if (!isValidTransferId(id)) return NextResponse.json({ error: '非法文件 id' }, { status: 400 });
  const ok = await deleteTransfer(id, viewer);
  if (!ok) return NextResponse.json({ error: '记录不存在或无权删除' }, { status: 404 });
  return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
