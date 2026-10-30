import { NextRequest, NextResponse } from 'next/server';
import { sendCommand } from '@/lib/device-link/room-store';
import type { DeviceCommand, PushMediaPayload, RemoteKeyName } from '@/lib/device-link/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const REMOTE_KEYS: readonly RemoteKeyName[] = [
  'up', 'down', 'left', 'right', 'ok', 'back', 'menu', 'home',
  'play-pause', 'stop', 'seek-forward', 'seek-back', 'volume-up', 'volume-down', 'mute',
];

/** 把请求体收敛成合法命令；不合法返回 null */
function parseCommand(raw: unknown): DeviceCommand | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  switch (c.type) {
    case 'remote-key':
      if (typeof c.key === 'string' && (REMOTE_KEYS as readonly string[]).includes(c.key)) {
        return { type: 'remote-key', key: c.key as RemoteKeyName, longPress: c.longPress === true };
      }
      return null;
    case 'pointer': {
      const x = Number(c.x), y = Number(c.y), w = Number(c.width), h = Number(c.height);
      if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return null;
      return { type: 'pointer', x, y, click: c.click === true, width: w, height: h };
    }
    case 'scroll': {
      const dx = Number(c.dx), dy = Number(c.dy);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
      return { type: 'scroll', dx, dy };
    }
    case 'text':
      if (typeof c.text === 'string' && c.text.trim()) return { type: 'text', text: c.text.slice(0, 200) };
      return null;
    case 'push-media': {
      const m = c.media as Record<string, unknown> | undefined;
      if (!m || typeof m !== 'object') return null;
      if (m.kind !== 'video' && m.kind !== 'music') return null;
      if (typeof m.title !== 'string' || typeof m.url !== 'string' || !m.url) return null;
      const media: PushMediaPayload = {
        kind: m.kind,
        title: String(m.title).slice(0, 200),
        url: String(m.url),
        pic: typeof m.pic === 'string' ? m.pic : undefined,
        source: typeof m.source === 'string' ? m.source : undefined,
        artist: typeof m.artist === 'string' ? m.artist : undefined,
      };
      return { type: 'push-media', media };
    }
    case 'file-arrived': {
      const f = c.file as Record<string, unknown> | undefined;
      if (!f || typeof f !== 'object') return null;
      if (typeof f.id !== 'string' || !f.id) return null;
      if (typeof f.fileName !== 'string' || !f.fileName) return null;
      const size = Number(f.size);
      if (!Number.isFinite(size) || size < 0) return null;
      return {
        type: 'file-arrived',
        file: {
          id: f.id,
          fileName: String(f.fileName).slice(0, 200),
          size,
          mime: typeof f.mime === 'string' ? f.mime.slice(0, 120) : 'application/octet-stream',
          fromName: typeof f.fromName === 'string' ? f.fromName.slice(0, 40) : '设备',
          sha256: typeof f.sha256 === 'string' ? f.sha256.slice(0, 64) : undefined,
        },
      };
    }
    case 'pair-accept':
      if (typeof c.from === 'string' && c.from) return { type: 'pair-accept', from: c.from };
      return null;
    default:
      return null;
  }
}

/** controller → receiver 发命令 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const from = typeof body.from === 'string' ? body.from : '';
  const to = typeof body.to === 'string' ? body.to : '';
  if (!from || !to) return NextResponse.json({ error: '缺少 from/to 参数' }, { status: 400 });
  const command = parseCommand(body.command);
  if (!command) return NextResponse.json({ error: '不支持的命令' }, { status: 400 });
  const env = sendCommand(from, to, command);
  if (!env) return NextResponse.json({ error: '设备不存在或已离线' }, { status: 404 });
  return NextResponse.json({ id: env.id, expiresAt: env.expiresAt });
}
