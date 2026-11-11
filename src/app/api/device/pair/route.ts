import { NextRequest, NextResponse } from 'next/server';
import { issueTicket, peekTicket, registerDevice } from '@/lib/device-link/room-store';
import { buildPairUri } from '@/lib/device-link/pairing';
import { resolveLanEndpoint } from '@/lib/device-link/lan-endpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 签发 / 查询扫码配对票据。
 *
 * POST { receiverId }  → 签发（同一接收端重签会顶掉旧票据）
 * GET  ?id=<ticket>    → 查询（电视页面轮询「已连接几台 / 是否过期」）
 *
 * 响应里额外带局域网端点信息：电视页要把「http://192.168.x.x:8081」明确印在
 * 二维码下方，扫码失败时用户能直接手抄。
 */
function lanOf(req: NextRequest) {
  const forwarded = Number(req.headers.get('x-forwarded-port') || '');
  const hostPort = Number((req.headers.get('host') || '').split(':')[1] || '');
  const ep = resolveLanEndpoint(Number.isFinite(forwarded) && forwarded ? forwarded : Number.isFinite(hostPort) && hostPort ? hostPort : null);
  return { ip: ep.ip, port: ep.port, lanBound: ep.lanBound, url: ep.url };
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const receiverId = typeof body.receiverId === 'string' ? body.receiverId.trim() : '';
  // 电视页面可能还没注册（用户先开了 /connect 再进主页），这里顺手补注册，避免「票据签发失败」
  const name = typeof body.name === 'string' ? body.name : null;
  if (!receiverId) return NextResponse.json({ error: '缺少 receiverId' }, { status: 400 });
  if (body.name) registerDevice({ id: receiverId, name, platform: 'androidtv', role: 'receiver' });
  const t = issueTicket(receiverId);
  if (!t) return NextResponse.json({ error: '接收端未注册，请刷新页面重试' }, { status: 409 });
  const lan = lanOf(req);
  const base = lan.url || '';
  return NextResponse.json(
    {
      ticket: t.ticket,
      expiresAt: t.expiresAt,
      maxUses: 5,
      receiverId: t.receiverId,
      receiverName: t.receiverName,
      lan,
      /** 二维码原文；拿不到局域网地址时为空串（页面改印「请检查网络」提示） */
      uri: base ? buildPairUri(base, t.ticket) : '',
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function GET(req: NextRequest) {
  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) return NextResponse.json({ error: '缺少 id 参数' }, { status: 400 });
  const t = peekTicket(id);
  return NextResponse.json(
    {
      valid: Boolean(t),
      used: t?.used ?? 0,
      maxUses: 5,
      expiresAt: t?.expiresAt ?? 0,
      receiverName: t?.receiverName ?? '',
      lan: lanOf(req),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
