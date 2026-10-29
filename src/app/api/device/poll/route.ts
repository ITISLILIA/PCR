import { NextRequest, NextResponse } from 'next/server';
import { pollCommands } from '@/lib/device-link/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** receiver 拉取并消费命令（取走即删） */
export async function GET(req: NextRequest) {
  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) return NextResponse.json({ error: '缺少 id 参数' }, { status: 400 });
  const commands = pollCommands(id);
  return NextResponse.json(
    { commands },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
