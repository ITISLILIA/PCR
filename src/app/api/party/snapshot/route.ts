import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { snapshot } from '@/lib/party/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 房间快照（查看成员列表用，不参与仲裁） */
export async function GET(req: Request) {
  const guard = guardRequest(req);
  if (guard) return guard;
  const url = new URL(req.url);
  const code = url.searchParams.get('code') ?? '';
  const snap = snapshot(code);
  if (!snap) {
    return NextResponse.json({ error: '房间不存在' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json({ snapshot: snap }, { headers: { 'Cache-Control': 'no-store' } });
}
