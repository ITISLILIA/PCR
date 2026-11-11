'use client';

/**
 * 电视端「扫码配对」页：显示二维码和可手抄的地址，等手机来配对。
 *
 * 为什么是电视展示二维码：设备互连的信令活在「同一台 PCR 服务器」的内存里，
 * 而各端内嵌服务都绑 127.0.0.1 —— 手机连不到电视的服务器，扫不到也发现不了。
 * 所以让电视把自己的**局域网地址**编进二维码，手机扫到后直接连电视的服务器，
 * 之后的配对、遥控全部在电视那边完成。
 *
 * 地址来源：POST /api/device/pair 返回 { ticket, uri, lan: { ip, port, lanBound, url } }。
 * 注意 lanBound=false 时说明电视的内嵌服务仍绑在 127.0.0.1，二维码里的地址手机打不开，
 * 这时页面要明确提示「需要重启/开启局域网访问」而不是让用户白扫。
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { Icon } from '@/components/icon';
import { ensureDevice } from '@/lib/device-link/client';
import { encodeQr, matrixToText } from '@/lib/device-link/qr';

interface PairInfo {
  ticket: string;
  expiresAt: number;
  maxUses: number;
  receiverId: string;
  receiverName: string;
  uri: string;
  lan: { ip: string | null; port: number | null; lanBound: boolean; url: string | null };
}

/** 二维码渲染：用 CSS grid 画格子，不依赖 canvas（TV WebView 上更稳） */
function QrCanvas({ text, size = 260 }: { text: string; size?: number }) {
  const matrix = useMemo(() => encodeQr(text), [text]);
  const cell = size / matrix.size;
  if (matrix.overflow) {
    return (
      <div className="text-sm text-amber-500 text-center px-6">
        配对信息过长，无法生成二维码。请用下方地址手动连接。
      </div>
    );
  }
  const rows = matrixToText(matrix);
  return (
    <div className="bg-white p-3 rounded-xl" style={{ width: size + 24 }}>
      <div
        className="relative"
        style={{ width: size, height: size }}
        role="img"
        aria-label="配对二维码"
      >
        {rows.map((row, r) => (
          <div key={r} className="flex" style={{ height: cell }}>
            {row.split('').map((ch, c) =>
              ch === '#' ? (
                <span key={c} style={{ width: cell, height: cell, background: '#000' }} />
              ) : (
                <span key={c} style={{ width: cell, height: cell }} />
              )
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function ConnectInner() {
  const params = useSearchParams();
  const ticketFromUrl = params?.get('tk') ?? '';
  const backTo = params?.get('back') ?? '';
  const [info, setInfo] = useState<PairInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [redeemed, setRedeemed] = useState(false);
  const startedRef = useRef(false);

  // 注册成 receiver 并申请配对票据
  const refresh = useCallback(async () => {
    try {
      const dev = await ensureDevice('receiver', '电视接收端');
      if (!dev) {
        setError('本机服务未就绪，无法生成配对码。');
        return;
      }
      const res = await fetch('/api/device/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiverId: dev.id, name: dev.name }),
        cache: 'no-store',
      });
      const data = (await res.json()) as PairInfo & { error?: string };
      if (!res.ok || data.error) {
        setError(data.error || '生成配对码失败');
        return;
      }
      setError(null);
      setInfo(data);
      setRemaining(Math.max(0, Math.round((data.expiresAt - Date.now()) / 1000)));
    } catch {
      setError('生成配对码失败，请检查网络后重试。');
    }
  }, []);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void refresh();
  }, [refresh]);

  // 倒计时 + 到期自动换新票
  useEffect(() => {
    if (!info) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.round((info.expiresAt - Date.now()) / 1000));
      setRemaining(left);
      if (left === 0) {
        window.clearInterval(timer);
        void refresh();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [info, refresh]);

  // 已有 ?tk= 时（手机扫码后跳过来），尝试兑换配对
  useEffect(() => {
    if (!ticketFromUrl) return;
    let cancelled = false;
    void (async () => {
      // 谁扫码谁是控制器：用 controller 身份兑换，配对成功后 /devices 里才有这台电视。
      const dev = await ensureDevice('controller', '手机遥控');
      if (!dev || cancelled) return;
      const res = await fetch('/api/device/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: ticketFromUrl, controllerId: dev.id }),
        cache: 'no-store',
      });
      if (cancelled) return;
      if (res.ok) {
        setRedeemed(true);
        // 扫码进来时手机本就停在这台电视的页面上，配对成功后送回自己的遥控面板。
        // 只接受同源地址，避免被外部链接当跳板。
        if (backTo && typeof window !== 'undefined') {
          try {
            const dest = new URL(backTo, window.location.href);
            if (dest.origin === window.location.origin) {
              window.setTimeout(() => window.location.replace(dest.toString()), 700);
            }
          } catch {
            /* 地址非法时留在本页，用户可从设备列表里点电视 */
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ticketFromUrl, backTo]);

  const manualAddress = info?.lan?.url ?? '';
  const lanOk = info?.lan?.lanBound === true && !!info?.lan?.ip;

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 w-full max-w-3xl mx-auto px-4 py-8">
        <h1 className="text-xl font-semibold text-content mb-1">扫码配对</h1>
        <p className="text-sm text-muted mb-6">
          用手机 PCR 或相机扫描下面的二维码，即可在这台电视上遥控播放。
        </p>

        {redeemed && (
          <div className="mb-4 rounded-2xl bg-green-500/10 border border-green-500/40 px-4 py-3 text-sm text-green-600 dark:text-green-400">
            已配对成功。回到手机上的遥控页即可开始操作。
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-2xl bg-amber-500/10 border border-amber-500/40 px-4 py-3 text-sm text-amber-600">
            {error}
          </div>
        )}

        <div className="flex flex-col md:flex-row gap-8 items-start">
          <div className="shrink-0">
            {info && info.uri ? (
              <QrCanvas text={info.uri} />
            ) : (
              <div
                className="bg-surface border border-line rounded-xl flex items-center justify-center text-sm text-muted"
                style={{ width: 284, height: 284 }}
              >
                {error ? '暂不可用' : '正在生成二维码…'}
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 space-y-4">
            <div className="rounded-2xl bg-surface border border-line p-4">
              <div className="text-xs text-muted mb-1">手动连接地址</div>
              <div className="font-mono text-sm text-content break-all select-all">
                {manualAddress || '—'}
              </div>
              {info && (
                <div className="text-xs text-faint mt-2">
                  配对码 {remaining > 0 ? `${remaining} 秒后失效自动刷新` : '已失效'} · 最多 {info.maxUses} 台设备
                </div>
              )}
            </div>

            {!lanOk && info && (
              <div className="rounded-2xl bg-amber-500/10 border border-amber-500/40 p-4 text-sm text-amber-600">
                当前服务只监听本机（127.0.0.1），手机无法连接。请更新到最新版客户端后重试；
                桌面版可直接用本机浏览器访问本页。
              </div>
            )}

            <div className="rounded-2xl bg-surface border border-line p-4 text-sm text-muted space-y-2">
              <div className="flex items-center gap-2 text-content">
                <Icon name="link" className="w-4 h-4" />
                <span className="font-medium">连接步骤</span>
              </div>
              <p>1. 手机打开 PCR，进入「设置 → 设备互连」。</p>
              <p>2. 点「扫码连接电视」，对准这块屏幕。</p>
              <p>3. 手机连上后，即可遥控播放、推送歌单。</p>
            </div>

            <button
              type="button"
              onClick={() => void refresh()}
              data-tv-focusable
              className="rounded-xl bg-hover text-content text-sm px-4 py-2 font-medium"
            >
              刷新配对码
            </button>
          </div>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}

/**
 * useSearchParams 必须包在 Suspense 里，否则 next build 静态预渲染阶段
 * 会报 missing-suspense-with-csr-bailout 直接失败。
 */
export default function ConnectPage() {
  return (
    <Suspense fallback={null}>
      <ConnectInner />
    </Suspense>
  );
}
