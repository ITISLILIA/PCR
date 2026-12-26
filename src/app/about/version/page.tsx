'use client';

import { useEffect, useState } from 'react';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';

import { CLIENT_VERSION, DOWNLOAD_SITE, GITHUB_URL, compareVersion } from '@/lib/client-version';
import { isShell, requestShell } from '@/lib/shell-bridge';

/** 更新公告：有新版本时这里加一条。checkedAt 是该版本发布日期。 */
const RELEASES: { version: string; date: string; notes: string[]; downloadUrl?: string }[] = [
  {
    version: '2.0.42',
    date: '2026-11-18',
    notes: [
      '新增「青禾影视」点播源，破解其私有签名接口并接入搜索 / 详情 / 取链全链路',
      '修复电视端点了歌没声音：首次安装音量默认被读成 0，现默认 80% 且从 0 拖回可自动解除静音',
      '电视遥控方向键不再乱跳：焦点按同排优先 + 主轴重叠选取，去掉「最近块」启发式',
      '搜索结果影片卡片点击可直接打开播放，选源改为独立按钮',
      'Windows / macOS 桌面包内残留的旧品牌统一为 PCR',
    ],
    downloadUrl: DOWNLOAD_SITE,
  },
  {
    version: '2.0.6',
    date: '2026-10-31',
    notes: [
      '小北影视源更名「极速（无广告）」，测活与搜索全面修复',
      '解析失败的集数改走小北官方播放器（tyjxbox），五平台实测全部可出流',
      '包名与应用名全面更改为 PCR',
      '内嵌服务端预置源改为打包时内联，修复打包版源列表丢失',
      '听歌页移除常显歌词面板，避免挤占页面内容',
    ],
    downloadUrl: DOWNLOAD_SITE,
  },
];

interface HotCheckResult {
  hasUpdate: boolean;
  webVersion: string;
  localVersion: string;
  size?: number;
  notes?: string;
  manifest: Record<string, unknown>;
}

/**
 * web 热更新卡片（只在原生壳内出现）。
 *
 * 原理：Java 壳几乎不动，业务全在 assets/node-server.tar 里；壳启动时优先跑
 * filesDir/node-server-hot（热更新目录），没有就回退内嵌基线。所以这里做的是
 * 「下载新的 web 包 → 校验 sha256 → 解压替换」，装好的 App 不用重装。
 */
function HotUpdateCard() {
  const [shell, setShell] = useState(false);
  const [info, setInfo] = useState<{ localVersion: string; appVersion: string } | null>(null);
  const [result, setResult] = useState<HotCheckResult | null>(null);
  const [busy, setBusy] = useState<'check' | 'apply' | null>(null);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    const inShell = isShell();
    setShell(inShell);
    if (!inShell) return;
    void requestShell<{ localVersion: string; appVersion: string }>('hot-update-info', {}, 6000)
      .then(setInfo)
      .catch(() => {});
  }, []);

  if (!shell) return null;

  const doCheck = async () => {
    setBusy('check');
    setMsg('');
    try {
      const r = await requestShell<HotCheckResult>('hot-update-check', {}, 20000);
      setResult(r);
      setInfo((v) => (v ? { ...v, localVersion: r.localVersion } : v));
      if (!r.hasUpdate) setMsg('已是最新版本');
    } catch (e) {
      setMsg('检查失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };

  const doApply = async () => {
    if (!result?.manifest) return;
    setBusy('apply');
    setMsg('正在下载并校验，约 28MB，请保持网络…');
    try {
      const r = await requestShell<{ version?: string; message?: string }>(
        'hot-update-apply',
        { manifest: result.manifest },
        300000
      );
      setMsg(r?.message || '更新完成');
      setInfo((v) => (v ? { ...v, localVersion: r?.version || v.localVersion } : v));
      setResult(null);
    } catch (e) {
      setMsg('更新失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="rounded-xl border border-line bg-chip/30 p-4">
      <h2 className="text-base font-semibold text-content mb-2">热更新</h2>
      <p className="text-xs text-muted mb-3">
        前端可以单独更新，不需要重新安装安装包。当前 web 版本
        <span className="mx-1 font-mono text-content">{info?.localVersion || '内置版本'}</span>
        {info?.appVersion && <span className="text-faint">（安装包 {info.appVersion}）</span>}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-tv-focusable
          className="btn-ghost btn-sm"
          onClick={() => void doCheck()}
          disabled={busy !== null}
        >
          {busy === 'check' ? '检查中…' : '检查更新'}
        </button>
        {result?.hasUpdate && (
          <button
            type="button"
            data-tv-focusable
            className="btn-primary btn-sm"
            onClick={() => void doApply()}
            disabled={busy !== null}
          >
            {busy === 'apply' ? '更新中…' : '更新到 ' + result.webVersion}
          </button>
        )}
      </div>
      {msg && <p className="mt-2 text-xs text-accent">{msg}</p>}
      {result?.hasUpdate && result.size ? (
        <p className="mt-1 text-xs text-faint">需要下载 {(result.size / 1048576).toFixed(1)} MB，完成后重启 App 生效。</p>
      ) : null}
    </section>
  );
}

export default function VersionPage() {
  const [updateAvailable, setUpdateAvailable] = useState<null | { version: string; downloadUrl: string }>(null);
  /**
   * 精简版（lite）与完整版是两条发布线：精简版一般落后一个版本、也不含小北源。
   * 不区分的话，精简版用户会一直被提示更新，点过去下的却是完整版。
   */
  const [lite, setLite] = useState(false);

  useEffect(() => {
    // 从下载站拉最新版本号（纯静态文本，无 CORS 问题则直接用；失败静默）
    fetch(DOWNLOAD_SITE + 'LATEST_VERSION.txt', { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : null))
      .then((t) => {
        const v = (t || '').trim().split(/\s/)[0];
        if (v && /^\d+\.\d+\.\d+(?:-sp\d+)?$/i.test(v) && compareVersion(v, CLIENT_VERSION) > 0) {
          setUpdateAvailable({ version: v, downloadUrl: DOWNLOAD_SITE });
        }
      })
      .catch(() => {});
    fetch('/api/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setLite(d?.lite === true))
      .catch(() => {});
  }, []);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 max-w-2xl w-full mx-auto px-4 py-10 space-y-8">
        <section>
          <h1 className="text-xl font-bold text-content mb-1">版本详情</h1>
          <p className="text-sm text-muted">
            当前版本 <span className="text-accent font-mono font-semibold">v{CLIENT_VERSION}</span>
            <span className="text-faint text-xs ml-2">（全平台统一版本号）</span>
          </p>
          <p className="text-xs text-faint mt-1">
            页脚、安装包、内嵌服务端、热更新清单都用同一个版本号，构建时自动校验，不一致会直接构建失败。
          </p>
        </section>

        {updateAvailable && (
          <section className="rounded-xl border border-accent/30 bg-accent/5 p-4">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="text-accent text-lg">⬆</span>
              <span className="text-sm font-semibold text-content">发现新版本 {updateAvailable.version}</span>
            </div>
            <p className="text-xs text-muted mb-3">
              当前 {CLIENT_VERSION}，新版本包含修复与改进，建议更新。
              {lite && '（精简版单独发版，不跟随完整版版本号，可忽略本提示。）'}
            </p>
            <a
              data-tv-focusable
              href={updateAvailable.downloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-primary inline-flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg no-underline"
            >
              前往下载站 <span aria-hidden>→</span>
            </a>
          </section>
        )}

        <HotUpdateCard />

        <section>
          <h2 className="text-base font-semibold text-content mb-3">更新日志</h2>
          <div className="space-y-6">
            {RELEASES.map((rel) => (
              <div key={rel.version} className="border-l-2 border-line pl-4">
                <div className="flex items-baseline gap-2 mb-1.5">
                  <span className="text-sm font-mono font-semibold text-accent">v{rel.version}</span>
                  <span className="text-xs text-faint">{rel.date}</span>
                  {rel.version === CLIENT_VERSION && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/15 text-accent">当前版本</span>
                  )}
                </div>
                <ul className="text-sm text-muted space-y-1 list-disc list-inside">
                  {rel.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2 className="text-base font-semibold text-content mb-2.5">获取 PCR</h2>
          <p className="text-sm text-muted mb-3">
            PCR 是完全开源的。源代码与后续版本发布都在 GitHub 仓库；
            预打包的安卓 / TV / Windows / macOS 安装包也托管在仓库 Releases。
          </p>
          <a
            data-tv-focusable
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 text-sm text-accent hover:underline"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
            GitHub · ITISLILIA/PCR
          </a>
          <p className="text-xs text-faint mt-2">
            唯一下载渠道是 GitHub 开源仓库；站内不再单独分发安装包。
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
