import { NextRequest, NextResponse } from 'next/server';
import { redeemTicket } from '@/lib/device-link/room-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 手机扫码后兑换票据：把 controller 与电视端配成一对。
 * 成功后手机立刻能在 /api/device/list 里看到这台电视（listDevices 只展示已配对或待配对的 receiver）。
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
  const controllerId = typeof body.controllerId === 'string' ? body.controllerId.trim() : '';
  if (!ticket || !controllerId) {
    return NextResponse.json({ error: '缺少 ticket / controllerId' }, { status: 400 });
  }
  const r = redeemTicket(ticket, controllerId);
  if (!r) {
    return NextResponse.json(
      { error: '配对码已失效，请刷新电视上的二维码后重新扫码' },
      { status: 410 }
    );
  }
  return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } });
}
