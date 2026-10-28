import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { deleteRoom, getRoom } from '@/lib/party/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 离开房间。房主离开 = 解散（其余成员的客户端收到「房间已结束」自动退出）。
 * POST { code, memberId, disband?: boolean }
 */
export async function POST(req: Request) {
  const guard = guardRequest(req);
  if (guard) return guard;
  const body = (await req.json().catch(() => ({}))) as { code?: string; memberId?: string; disband?: boolean };
  const code = body.code ?? '';
  const room = getRoom(code);
  if (!room) {
    return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (body.disband === true) {
    deleteRoom(code);
    return NextResponse.json({ ok: true, disbanded: true }, { headers: { 'Cache-Control': 'no-store' } });
  }
  room.members = room.members.filter((m) => m.id !== body.memberId);
  return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
