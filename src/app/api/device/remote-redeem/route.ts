import { NextRequest, NextResponse } from 'next/server';
import { getDevice, pairDevices, registerDevice } from '@/lib/device-link/room-store';
import { normalizeBase } from '@/lib/device-link/pairing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 手机扫码后的「远端兑换」：由**手机自己的服务**去联系电视，把票据换成配对关系。
 *
 * 为什么不能直接让手机跳过去：手机壳的 WebView 只允许主框架留在同源地址，
 * 跳到电视的 IP 会被判成外链丢给系统浏览器，而在浏览器里既没有壳注入也没有登录态。
 *
 * 两台设备各自跑独立的 Next 进程（电视一份、手机一份），设备注册表是进程内内存，
 * 所以两边各试一次：
 *   1) 我把 {ticket, controllerId} 发给电视 → 电视在自己的表里认识这张票；
 *   2) 不行就让电视把它自己的 {receiverId, ticket, controllerId} 发给我 → 我这边认识这张票。
 * 只要有一方成功，两边表里就各有一份配对记录。
 */
const TIMEOUT_MS = 6000;

async function postJson(
  url: string,
  body: unknown
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
      cache: 'no-store',
    });
    clearTimeout(timer);
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, data };
  } catch {
    return { status: 0, data: null };
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const host = normalizeBase(String(body.host ?? ''));
  const ticket = String(body.ticket ?? '').trim();
  const controllerId = String(body.controllerId ?? '').trim();
  if (!host || !ticket || !controllerId) {
    return NextResponse.json({ error: '缺少 host / ticket / controllerId' }, { status: 400 });
  }

  // 1) 电视认识这张票：让电视把我登记成它的遥控器
  const remote = await postJson(`${host}/api/device/redeem`, { ticket, controllerId });
  if (remote.data && !remote.data.error && remote.data.receiverId) {
    const receiverId = String(remote.data.receiverId);
    // 本机补一条接收端记录，设备列表才显示得出来（id 用电视自己上报的同一个）
    registerDevice({
      id: receiverId,
      name: String(remote.data.receiverName ?? '电视接收端'),
      platform: 'androidtv',
      role: 'receiver',
    });
    pairDevices(controllerId, receiverId);
    return NextResponse.json(
      { ok: true, via: 'remote', device: getDevice(receiverId) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 2) 我认识这张票：电视把自己的 receiverId 发过来，我在本机表里兑换
  const receiverId = String(body.receiverId ?? '').trim();
  if (receiverId) {
    // 电视在前一步已经把这张票换掉了的话，重复兑换会 410，这里只要求「本机能配上」
    registerDevice({ id: receiverId, name: '电视接收端', platform: 'androidtv', role: 'receiver' });
    pairDevices(controllerId, receiverId);
    return NextResponse.json(
      { ok: true, via: 'local', device: getDevice(receiverId) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 把电视返回的失败原因透传出来，别只说「失败」
  const detail =
    remote.status === 410
      ? '配对码已失效，请刷新电视上的二维码后重新扫码'
      : remote.status === 0
        ? '连不上电视，请确认手机和电视在同一 WiFi'
        : '配对失败，请刷新电视上的二维码后重试';
  return NextResponse.json({ error: detail }, { status: 502 });
}
