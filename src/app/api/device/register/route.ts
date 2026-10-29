import { NextRequest, NextResponse } from 'next/server';
import { registerDevice } from '@/lib/device-link/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 设备注册 + 心跳（同一端点：带 id 即刷新心跳） */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const info = registerDevice({
      id: typeof body.id === 'string' ? body.id : null,
      name: typeof body.name === 'string' ? body.name : null,
      platform: typeof body.platform === 'string' ? body.platform : null,
      role: typeof body.role === 'string' ? body.role : null,
    });
    return NextResponse.json({ device: info });
  } catch {
    return NextResponse.json({ error: '注册失败' }, { status: 500 });
  }
}
