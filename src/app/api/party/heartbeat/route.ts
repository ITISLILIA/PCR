import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { heartbeat } from '@/lib/party/room-store';
import type { PartyMedia } from '@/lib/party/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 成员心跳（每秒一次）。返回该成员应执行的同步指令与房间快照。
 * POST {
 *   code, memberId, name, position, playing, mediaId, isHost,
 *   media?: { kind, title, mediaId, duration }
 * }
 */
export async function POST(req: Request) {
  const guard = guardRequest(req);
  if (guard) return guard;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const code = String(body.code ?? '');
  const memberId = String(body.memberId ?? '');
  const name = String(body.name ?? '成员').slice(0, 24) || '成员';
  if (!code || !memberId) {
    return NextResponse.json({ error: '缺少 code 或 memberId' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  const position = Number(body.position ?? 0);
  const playing = body.playing === true;
  const isHost = body.isHost === true;
  const mediaId = String(body.mediaId ?? '');
  let media: PartyMedia | null = null;
  const rawMedia = body.media as PartyMedia | undefined;
  if (rawMedia && typeof rawMedia === 'object' && rawMedia.mediaId) {
    media = {
      kind: rawMedia.kind === 'music' ? 'music' : 'video',
      title: String(rawMedia.title ?? '').slice(0, 120),
      mediaId: String(rawMedia.mediaId).slice(0, 200),
      duration: Number(rawMedia.duration ?? 0) || 0,
    };
  }

  const result = heartbeat(code, {
    memberId: memberId.slice(0, 64),
    name,
    position: Number.isFinite(position) && position >= 0 ? position : 0,
    playing,
    mediaId: mediaId.slice(0, 200),
    isHost,
    media,
  });
  if (!result) {
    return NextResponse.json({ error: '房间不存在或已结束' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json(
    {
      directive: result.directive,
      snapshot: {
        code: result.room.code,
        kind: result.room.kind,
        createdAt: result.room.createdAt,
        media: result.room.media,
        hostPosition: result.room.hostPosition,
        hostPlaying: result.room.hostPlaying,
        members: result.room.members,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
