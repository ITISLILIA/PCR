import { NextRequest, NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { listTransfers, storageDir } from '@/lib/device-link/file-store';
import { resolveMaxFileBytes } from '@/lib/device-link/file-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 传输记录列表：返回与 viewer 相关（我发出的 + 我收到的）的记录，新的在前。
 *
 * 请求：GET /api/device/file/list?viewer=<deviceId>
 * 响应：{ transfers, maxBytes }
 */
export async function GET(req: NextRequest) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const viewer = (req.nextUrl.searchParams.get('viewer') || '').trim();
  if (!viewer) return NextResponse.json({ error: '缺少 viewer 参数' }, { status: 400 });
  return NextResponse.json(
    {
      transfers: listTransfers(viewer),
      maxBytes: resolveMaxFileBytes(process.env.LIBRETV_FILE_MAX_MB),
      // 只回目录名（不回全路径）：方便排查「文件落在哪」，不泄漏服务器绝对路径细节之外更多东西
      storageDir: storageDir(),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
