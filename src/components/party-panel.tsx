/**
 * 一起听 / 一起看 —— 通用控制面板（视频页与音乐页共用）。
 *
 * 只做状态编排，不碰播放器内部：把「创建/加入/离开」动作
 * 与一个 PartySession 的生命周期绑在一起，通过 props 把
 * 媒体状态与控制权交给宿主页面（watch / music）。
 */
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createParty, fetchPartySnapshot, joinParty, type PartySession } from '@/lib/party/client';
import type { PartyKind, PartyMedia, PartySnapshot } from '@/lib/party/protocol';
import { cn } from '@/lib/utils';

export interface PartyPanelProps {
  kind: PartyKind;
  /** 当前播放媒体（快照与心跳都用它） */
  currentMedia: () => PartyMedia | null;
  /** 当前播放头（秒） */
  getPosition: () => number;
  isPlaying: () => boolean;
  /** 收到同步指令时执行（seek + 播放态切换） */
  applySync: (position: number, playing: boolean, media: PartyMedia | null) => void;
  /** 移动端收起时的收起态 */
  compact?: boolean;
  className?: string;
}

type PanelMode = 'idle' | 'creating' | 'joining' | 'active';

/** 生成一个适合分享的展示名（真名不存在，避免假身份） */
function displayName(kind: PartyKind): string {
  return kind === 'music' ? '听众' : '观众';
}

export function PartyPanel({
  kind,
  currentMedia,
  getPosition,
  isPlaying,
  applySync,
  compact = false,
  className,
}: PartyPanelProps) {
  const [mode, setMode] = useState<PanelMode>('idle');
  const [code, setCode] = useState('');
  const [joinInput, setJoinInput] = useState('');
  const [isHost, setIsHost] = useState(false);
  const [snapshot, setSnapshot] = useState<PartySnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef<PartySession | null>(null);
  const [copied, setCopied] = useState(false);

  const teardown = useCallback(async () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) await session.leave().catch(() => undefined);
  }, []);

  useEffect(() => {
    return () => {
      void sessionRef.current?.leave();
      sessionRef.current = null;
    };
  }, []);

  const start = useCallback(
    async (roomCode: string, asHost: boolean) => {
      setError(null);
      setBusy(true);
      try {
        // 先确认房间存在（快照不存在时给出明确提示，不进死循环）
        const snap = await fetchPartySnapshot(roomCode);
        if (!snap) {
          setError('房间不存在或已结束，请确认房间号');
          return;
        }
        await teardown();
        const session = await joinParty({
          code: roomCode,
          name: displayName(kind),
          isHost: asHost,
          kind,
          media: currentMedia,
          position: getPosition,
          playing: isPlaying,
          callbacks: {
            onSync: (position, playing, media) => {
              applySync(position, playing, media);
            },
            onSnapshot: (next) => setSnapshot(next),
            onEnded: (reason) => {
              sessionRef.current = null;
              setMode('idle');
              setSnapshot(null);
              setError(reason);
            },
          },
        });
        sessionRef.current = session;
        setCode(roomCode);
        setIsHost(asHost);
        setMode('active');
      } catch (err) {
        setError(err instanceof Error ? err.message : '连接失败');
      } finally {
        setBusy(false);
      }
    },
    [applySync, currentMedia, getPosition, isPlaying, kind, teardown],
  );

  const onCreate = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const newCode = await createParty(kind);
      await start(newCode, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败');
    } finally {
      setBusy(false);
    }
  }, [kind, start]);

  const onJoin = useCallback(async () => {
    const target = joinInput.trim().toUpperCase();
    if (!target) {
      setError('请输入 6 位房间号');
      return;
    }
    await start(target, false);
  }, [joinInput, start]);

  const onLeave = useCallback(async () => {
    if (isHost && sessionRef.current) await sessionRef.current.disband().catch(() => undefined);
    await teardown();
    setMode('idle');
    setSnapshot(null);
    setCode('');
    setIsHost(false);
  }, [isHost, teardown]);

  const onCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* 剪贴板不可用（非 https / 权限被拒）就不提示复制成功 */
    }
  }, [code]);

  const members = snapshot?.members ?? [];

  return (
    <div
      data-party-panel
      className={cn(
        'rounded-xl border border-line bg-surface/70 p-3 text-sm',
        compact ? 'w-full' : 'min-w-[220px]',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="inline-flex size-5 items-center justify-center rounded-md bg-accent/15 text-[10px] text-accent">
            {kind === 'music' ? '听' : '看'}
          </span>
          <h3 className="text-sm font-medium text-content">{kind === 'music' ? '一起听' : '一起看'}</h3>
        </div>
        {mode === 'active' ? (
          <button
            type="button"
            data-tv-focusable
            onClick={() => void onLeave()}
            disabled={busy}
            className="rounded-md px-2 py-1 text-xs text-muted hover:text-content disabled:opacity-50"
          >
            {isHost ? '解散' : '退出'}
          </button>
        ) : null}
      </div>

      {mode === 'idle' ? (
        <div className="mt-2 space-y-2">
          <button
            type="button"
            data-tv-focusable
            onClick={() => void onCreate()}
            disabled={busy}
            className="w-full rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
          >
            创建房间
          </button>
          <div className="flex gap-1.5">
            <input
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value.toUpperCase().slice(0, 6))}
              placeholder="输入 6 位房间号"
              data-tv-focusable
              className="min-w-0 flex-1 rounded-lg border border-line bg-card px-2 py-1.5 text-xs text-content outline-none placeholder:text-faint focus:border-accent"
            />
            <button
              type="button"
              data-tv-focusable
              onClick={() => void onJoin()}
              disabled={busy}
              className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs text-muted hover:text-content disabled:opacity-50"
            >
              加入
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-faint">
            和朋友打开同一个内容，用同一个房间号加入，即可同步播放进度。
          </p>
        </div>
      ) : null}

      {mode === 'active' ? (
        <div className="mt-2 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs text-muted">
              房间号 <span className="font-mono text-sm tracking-widest text-content">{code}</span>
            </div>
            <button
              type="button"
              data-tv-focusable
              onClick={() => void onCopy()}
              disabled={busy}
              className="rounded-md border border-line px-2 py-1 text-xs text-muted hover:text-content"
            >
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          <div className="text-[11px] text-faint">
            {isHost ? '你是房主，进度以你为准' : '跟随房主进度'}
            {members.length ? ' · ' + members.filter((m) => m.online).length + ' 人在房' : ''}
          </div>
          {members.length ? (
            <ul className="max-h-32 space-y-1 overflow-y-auto text-xs">
              {members.map((m) => (
                <li key={m.id} className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 hover:bg-surface">
                  <span className="truncate text-content">{m.name}</span>
                  <span className="flex shrink-0 items-center gap-1 text-[10px] text-faint">
                    {m.isHost ? <span className="rounded bg-accent/15 px-1 py-0.5 text-accent">房主</span> : null}
                    <span>{m.online ? (m.playing ? '播放中' : '已暂停') : '离线'}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p className="mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{error}</p>
      ) : null}
    </div>
  );
}
