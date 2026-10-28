import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { createRoom } from '@/lib/party/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 创建房间：POST { kind: 'video' | 'music' } */
export async function POST(req: Request) {
  const guard = guardRequest(req);
  if (guard) return guard;
  const body = (await req.json().catch(() => ({}))) as { kind?: string };
  const kind = body.kind === 'music' ? 'music' : 'video';
  const room = createRoom(kind);
  return NextResponse.json(
    { code: room.code, kind: room.kind, createdAt: room.createdAt },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
