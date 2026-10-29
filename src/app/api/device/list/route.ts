import { NextRequest, NextResponse } from 'next/server';
import { listDevices } from '@/lib/device-link/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 列出对 viewer 可见的在线设备 */
export async function GET(req: NextRequest) {
  const viewer = (req.nextUrl.searchParams.get('viewer') || '').trim();
  if (!viewer) return NextResponse.json({ error: '缺少 viewer 参数' }, { status: 400 });
  return NextResponse.json(
    { devices: listDevices(viewer) },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
