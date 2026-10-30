'use client';

/**
 * 文件互传 UI（手机端面板 + 电视端独立页共用）。
 *
 * 三块可复用：
 * - useTransferList —— 轮询传输记录（打开时立即拉一次，之后 3s）；
 * - TransferRow —— 单条记录渲染（谁传给谁/文件名/大小/时间/成败 + 下载/删除）；
 * - DeviceFilePanel —— 手机端弹层：选文件发给指定设备。
 *
 * 电视端独立页见 src/app/devices/files/page.tsx，复用前两块 + 更醒目的 D-pad 布局。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  deleteTransfer,
  downloadTransfer,
  fetchMaxBytes,
  listTransfers,
  progressLabel,
  uploadFile,
  type TransferError,
  type TransferProgress,
} from '@/lib/device-link/file-client';
import {
  formatBytes,
  formatTransferTime,
  type FileTransferRecord,
} from '@/lib/device-link/file-protocol';
import { pickSaveTarget, UserCancelledError } from '@/lib/download-saver';
import type { DeviceInfo } from '@/lib/device-link/protocol';
import type { LocalDevice } from '@/lib/device-link/client';

/** 传输记录轮询：active=false 时停（面板关闭/页面不可见时省电） */
export function useTransferList(viewerId: string | null, active: boolean) {
  const [transfers, setTransfers] = useState<FileTransferRecord[]>([]);
  const [maxBytes, setMaxBytes] = useState<number>(200 * 1024 * 1024);
  const [error, setError] = useState<string>('');

  const refresh = useCallback(async () => {
    if (!viewerId) return;
    try {
      const data = await listTransfers(viewerId);
      setTransfers(data.transfers);
      if (data.maxBytes) setMaxBytes(data.maxBytes);
      setError('');
    } catch (err) {
      setError((err as TransferError)?.message || '获取传输记录失败');
    }
  }, [viewerId]);

  useEffect(() => {
    if (!active || !viewerId) return;
    let stopped = false;
    void fetchMaxBytes().then((n) => {
      if (!stopped) setMaxBytes(n);
    });
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh();
    }, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, viewerId, refresh]);

  return { transfers, setTransfers, maxBytes, error, refresh };
}

export type DownloadPhase =
  | { kind: 'idle' }
  | { kind: 'downloading'; id: string; progress: TransferProgress }
  | { kind: 'error'; id: string; message: string; retry: (() => void) | null }
  | { kind: 'saved'; id: string; message: string };

/**
 * 下载一条记录到用户选定的位置（支持磁盘直写；不支持时退回 Blob）。
 * 返回 phase + 触发器，供列表行与外部调用共用。
 */
export function useRecordDownload(viewerId: string | null) {
  const [phase, setPhase] = useState<DownloadPhase>({ kind: 'idle' });

  const start = useCallback(
    async (rec: FileTransferRecord) => {
      if (!viewerId) return;
      const retry = () => void start(rec);
      setPhase({
        kind: 'downloading',
        id: rec.id,
        progress: { loaded: 0, total: rec.size, percent: 0 },
      });
      try {
        const sink = await pickSaveTarget(rec.fileName, rec.size);
        const result = await downloadTransfer({
          id: rec.id,
          viewer: viewerId,
          sink,
          onProgress: (progress) => setPhase({ kind: 'downloading', id: rec.id, progress }),
        });
        if (result.verified === true) {
          setPhase({
            kind: 'saved',
            id: rec.id,
            message: '已保存「' + rec.fileName + '」（' + formatBytes(result.bytes) + '），sha256 校验通过',
          });
        } else if (result.verified === false) {
          setPhase({
            kind: 'saved',
            id: rec.id,
            message: '已保存「' + rec.fileName + '」，但 sha256 与服务器不一致，文件可能损坏',
          });
        } else {
          setPhase({ kind: 'saved', id: rec.id, message: '已保存「' + rec.fileName + '」（' + formatBytes(result.bytes) + '）' });
        }
      } catch (err) {
        if (err instanceof UserCancelledError) {
          setPhase({ kind: 'idle' });
          return;
        }
        setPhase({
          kind: 'error',
          id: rec.id,
          message: (err as TransferError)?.message || '下载失败',
          retry,
        });
      }
    },
    [viewerId]
  );

  const reset = useCallback(() => setPhase({ kind: 'idle' }), []);
  return { phase, start, reset };
}

/** 进度条（上传/下载共用） */
export function ProgressBar({ label, progress }: { label: string; progress: TransferProgress }) {
  return (
    <div role="status" aria-live="polite">
      <div className="flex justify-between text-xs text-muted mb-1">
        <span className="truncate mr-2">{label}</span>
        <span className="shrink-0">{progressLabel(progress)}</span>
      </div>
      <div className="h-1.5 rounded-full bg-chip overflow-hidden">
        <div
          className="h-full bg-accent transition-[width] duration-150"
          style={{ width: progress.percent + '%' }}
        />
      </div>
    </div>
  );
}

/** 单条传输记录：谁传给谁 · 大小 · 时间 · 成败，右侧下载/删除 */
export function TransferRow({
  rec,
  viewerId,
  onDelete,
  onDownload,
  downloading,
  big,
}: {
  rec: FileTransferRecord;
  viewerId: string | null;
  onDelete: (rec: FileTransferRecord) => void;
  onDownload: (rec: FileTransferRecord) => void;
  downloading: boolean;
  big?: boolean;
}) {
  const mine = rec.from === viewerId;
  const ready = rec.status === 'ready';
  return (
    <li className="rounded-xl bg-surface-raised border border-line px-3 py-2">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <p className={'text-content truncate ' + (big ? 'text-base' : 'text-sm')} title={rec.fileName}>
            {rec.fileName}
          </p>
          <p className={'text-muted mt-0.5 ' + (big ? 'text-sm' : 'text-xs')}>
            {mine ? '我 → ' + rec.toName : rec.fromName + ' → 我'} · {formatBytes(rec.size)} ·{' '}
            {formatTransferTime(rec.createdAt)}
            {ready ? '' : ' · 失败'}
          </p>
          {rec.status === 'failed' && rec.reason && (
            <p className="text-xs text-accent mt-0.5 break-words">{rec.reason}</p>
          )}
        </div>
        {ready && (
          <button
            type="button"
            data-tv-focusable
            disabled={downloading}
            onClick={() => onDownload(rec)}
            className={
              'shrink-0 rounded-lg bg-chip border border-line text-content disabled:opacity-50 ' +
              (big ? 'px-4 h-10 text-sm' : 'px-2.5 h-8 text-xs')
            }
          >
            {downloading ? '下载中' : '下载'}
          </button>
        )}
        <button
          type="button"
          data-tv-focusable
          onClick={() => onDelete(rec)}
          aria-label={'删除 ' + rec.fileName}
          className={
            'shrink-0 rounded-lg bg-chip border border-line text-muted ' +
            (big ? 'w-10 h-10 text-sm' : 'w-8 h-8 text-xs')
          }
        >
          ✕
        </button>
      </div>
    </li>
  );
}

type UploadPhase =
  | { kind: 'idle' }
  | { kind: 'uploading'; fileName: string; progress: TransferProgress }
  | { kind: 'error'; message: string; retry: (() => void) | null };

/**
 * 手机端弹层：选文件 → 上传给 target → 进度 → 记录列表。
 *
 * 交互取舍：
 * - 选完即传（手机上少一次点击）；
 * - 失败就地显示原因 + 「重试」按钮（复用同一个 File 对象，不用重新选）；
 * - 所有可点元素带 data-tv-focusable，电视端 D-pad 也能用。
 */
export function DeviceFilePanel({
  open,
  my,
  target,
  onClose,
}: {
  open: boolean;
  my: LocalDevice | null;
  target: DeviceInfo;
  onClose: () => void;
}) {
  const from = my?.id ?? null;
  const { transfers, setTransfers, maxBytes, refresh } = useTransferList(from, open);
  const [phase, setPhase] = useState<UploadPhase>({ kind: 'idle' });
  const [notice, setNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { phase: downPhase, start: startDownload } = useRecordDownload(from);

  const doUpload = useCallback(
    async (file: File) => {
      if (!from) return;
      setNotice('');
      setPhase({
        kind: 'uploading',
        fileName: file.name,
        progress: { loaded: 0, total: file.size, percent: 0 },
      });
      try {
        const res = await uploadFile({
          from,
          to: target.id,
          file,
          onProgress: (progress) => setPhase({ kind: 'uploading', fileName: file.name, progress }),
        });
        setPhase({ kind: 'idle' });
        setNotice(
          '已发送「' + res.transfer.fileName + '」给 ' + target.name + '（' + formatBytes(res.transfer.size) + '）'
        );
        void refresh();
      } catch (err) {
        setPhase({
          kind: 'error',
          message: (err as TransferError)?.message || '上传失败',
          retry: () => void doUpload(file),
        });
      }
    },
    [from, target.id, target.name, refresh]
  );

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 清空 value：同一个文件再选一次也能触发 change（重试/重传场景）
    e.target.value = '';
    if (!file) return;
    if (file.size > maxBytes) {
      setPhase({
        kind: 'error',
        message:
          '「' + file.name + '」有 ' + formatBytes(file.size) + '，超过单文件上限 ' +
          formatBytes(maxBytes) + '。请换个更小的文件，或让管理员调大 LIBRETV_FILE_MAX_MB。',
        retry: null,
      });
      return;
    }
    void doUpload(file);
  };

  const onDelete = async (rec: FileTransferRecord) => {
    if (!from) return;
    if (await deleteTransfer(rec.id, from)) {
      setTransfers((prev) => prev.filter((t) => t.id !== rec.id));
    }
  };

  const busy = phase.kind === 'uploading' || downPhase.kind === 'downloading';

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="文件互传"
      data-tv-scroll
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full sm:max-w-lg max-h-[92vh] overflow-y-auto scrollbar-thin rounded-t-2xl sm:rounded-2xl bg-surface border border-line p-4">
        <div className="flex items-center gap-3 mb-3">
          <h2 className="flex-1 text-base font-semibold text-content truncate">文件互传</h2>
          <button
            type="button"
            data-tv-focusable
            onClick={onClose}
            disabled={busy}
            aria-label="关闭"
            className="w-8 h-8 rounded-lg bg-surface-raised border border-line text-content disabled:opacity-40"
          >
            ✕
          </button>
        </div>
        <p className="text-xs text-muted mb-3">
          {(my?.name ?? '本机') + ' → ' + target.name} · 单文件上限 {formatBytes(maxBytes)}
        </p>

        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={onPickFile}
          aria-hidden="true"
          tabIndex={-1}
        />
        <button
          type="button"
          data-tv-focusable
          disabled={busy || !from}
          onClick={() => fileInputRef.current?.click()}
          className="w-full h-11 rounded-xl bg-accent text-on-accent text-sm font-medium disabled:opacity-50 mb-2"
        >
          {busy ? '传输中…' : '选择文件发送给 ' + target.name}
        </button>

        {phase.kind === 'uploading' && (
          <div className="mb-2">
            <ProgressBar label={'上传中 ' + phase.fileName} progress={phase.progress} />
          </div>
        )}
        {downPhase.kind === 'downloading' && (
          <div className="mb-2">
            <ProgressBar
              label={'下载中 ' + (transfers.find((t) => t.id === downPhase.id)?.fileName ?? '')}
              progress={downPhase.progress}
            />
          </div>
        )}

        {phase.kind === 'error' && (
          <div className="mb-2 rounded-lg bg-chip border border-line p-3" role="alert">
            <p className="text-xs text-content mb-2 break-words">{phase.message}</p>
            <div className="flex gap-2">
              {phase.retry && (
                <button
                  type="button"
                  data-tv-focusable
                  onClick={() => phase.retry?.()}
                  className="px-3 h-8 rounded-lg bg-accent text-on-accent text-xs"
                >
                  重试
                </button>
              )}
              <button
                type="button"
                data-tv-focusable
                onClick={() => setPhase({ kind: 'idle' })}
                className="px-3 h-8 rounded-lg bg-surface-raised border border-line text-xs text-content"
              >
                知道了
              </button>
            </div>
          </div>
        )}
        {downPhase.kind === 'error' && (
          <div className="mb-2 rounded-lg bg-chip border border-line p-3" role="alert">
            <p className="text-xs text-content mb-2 break-words">{downPhase.message}</p>
            <div className="flex gap-2">
              {downPhase.retry && (
                <button
                  type="button"
                  data-tv-focusable
                  onClick={() => downPhase.retry?.()}
                  className="px-3 h-8 rounded-lg bg-accent text-on-accent text-xs"
                >
                  重试
                </button>
              )}
              <button
                type="button"
                data-tv-focusable
                onClick={() => setPhase({ kind: 'idle' })}
                className="px-3 h-8 rounded-lg bg-surface-raised border border-line text-xs text-content"
              >
                知道了
              </button>
            </div>
          </div>
        )}

        {(notice || downPhase.kind === 'saved') && phase.kind === 'idle' && (
          <p className="mb-2 text-xs text-muted break-words" role="status">
            {downPhase.kind === 'saved' ? downPhase.message : notice}
          </p>
        )}

        <h3 className="text-sm font-medium text-content mt-4 mb-2">传输记录（{transfers.length}）</h3>
        {transfers.length === 0 ? (
          <p className="text-xs text-muted py-4 text-center">还没有传输记录</p>
        ) : (
          <ul className="space-y-1.5">
            {transfers.map((rec) => (
              <TransferRow
                key={rec.id}
                rec={rec}
                viewerId={from}
                onDelete={(r) => void onDelete(r)}
                onDownload={(r) => void startDownload(r)}
                downloading={downPhase.kind === 'downloading' && downPhase.id === rec.id}
              />
            ))}
          </ul>
        )}
        <p className="text-[11px] text-muted mt-3">
          文件只暂存在服务器（1 小时后自动清理）。下载时若浏览器支持会直接写入你选择的文件夹。
        </p>
      </div>
    </div>
  );
}
