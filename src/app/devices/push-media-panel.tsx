'use client';

/**
 * 遥控页的「推送当前页面媒体」面板。
 *
 * 交互约定（与占位按钮时期的承诺对齐）：
 * - 只有真的拿到可推送媒体时按钮才可点；拿不到就禁用，并把**具体原因**写在按钮下面，
 *   绝不硬编一个 url 推过去（那会让电视端打开一个假地址）。
 * - 推送成功/失败都给明确反馈：面板内一行状态 + toast；失败带服务端中文原因。
 * - 视频地址解析（/api/detail 拉当前集直链）可能要几秒，期间按钮显示「解析中」，不假可点。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client-api';
import { db, type HistoryEntry } from '@/lib/db';
import { resolveSource, useAppStore } from '@/lib/store';
import { pushMedia, type LocalDevice } from '@/lib/device-link/client';
import type { DeviceInfo, PushMediaPayload } from '@/lib/device-link/protocol';
import { useToast } from '@/components/toast';
import { cn } from '@/lib/utils';
import {
  describeDetection,
  detectMusicCandidate,
  videoCandidateFromHistory,
  DETAIL_RESOLVE_TIMEOUT_MS,
  type PushCandidate,
  type PushDetection,
} from './push-media';

/** 拉最近一条观看历史（没有就 null） */
async function latestHistory(): Promise<HistoryEntry | null> {
  try {
    const rows = await db.history.orderBy('timestamp').reverse().limit(1).toArray();
    return rows[0] ?? null;
  } catch {
    // 隐私模式 / IndexedDB 被禁用：当作没有观看记录
    return null;
  }
}

/** 带死线的 Promise 包装（详情接口慢网下可能几秒） */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('解析超时')), ms);
    p.then((v) => {
      clearTimeout(timer);
      resolve(v);
    }).catch((e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * 解析历史条目当前集的真实播放地址。
 * - vodId 本身就是直链 → 直接返回（watch 页对直连链接就是这么记的，无需再查详情）；
 * - 否则按 sourceKey + 详情接口取 episodes[episodeIndex]；源配置缺失或接口失败 → null。
 */
async function resolveEpisodeUrl(entry: HistoryEntry): Promise<string | null> {
  const cfg = resolveSource(useAppStore.getState(), entry.sourceKey, { url: entry.sourceUrl });
  if (!cfg) return null;
  const detail = await withDeadline(api.detail(entry.vodId, cfg), DETAIL_RESOLVE_TIMEOUT_MS);
  const episodes = detail?.episodes ?? [];
  if (episodes.length === 0) return null;
  const idx = Math.min(Math.max(entry.episodeIndex || 0, 0), episodes.length - 1);
  return episodes[idx] || null;
}

interface PanelState {
  loading: boolean;
  det: PushDetection;
}

export function PushMediaPanel({ my, target }: { my: LocalDevice | null; target: DeviceInfo }) {
  const { toast } = useToast();
  const [{ loading, det }, setState] = useState<PanelState>({ loading: true, det: { music: null, video: null } });
  const [pushing, setPushing] = useState<'music' | 'video' | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const aliveRef = useRef(true);

  const detect = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }));
    const music = detectMusicCandidate();
    let video: PushCandidate | null = null;
    let videoReason: string | undefined;
    const entry = await latestHistory();
    if (!entry) {
      videoReason = '最近 24 小时没有观看记录（先去播放页看一集）';
    } else {
      try {
        const episodeUrl = await resolveEpisodeUrl(entry);
        video = videoCandidateFromHistory(entry, episodeUrl);
        if (!video) {
          videoReason = episodeUrl
            ? '观看记录里的地址不是可播放的直链，无法推送'
            : '解析不到「' + entry.title + '」的播放地址（源可能已失效），可重新打开播放页再试';
        }
      } catch (err) {
        videoReason = '解析「' + entry.title + '」失败：' + (err instanceof Error ? err.message : '未知原因');
      }
    }
    if (!aliveRef.current) return;
    setState({ loading: false, det: { music, video, videoReason } });
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void detect();
    return () => {
      aliveRef.current = false;
    };
  }, [detect]);

  const doPush = async (kind: 'music' | 'video') => {
    const candidate = kind === 'music' ? det.music : det.video;
    if (!candidate || !my) return;
    setPushing(kind);
    setFeedback(null);
    const media: PushMediaPayload = candidate.media;
    const ok = await pushMedia(my.id, target.id, media);
    setPushing(null);
    if (ok) {
      const text = '已推送到「' + target.name + '」：' + media.title;
      setFeedback({ kind: 'ok', text });
      toast(text, 'success');
    } else {
      const text = '推送失败：接收端可能已离线，请确认「' + target.name + '」仍开着并重试';
      setFeedback({ kind: 'err', text });
      toast(text, 'error');
    }
  };

  const reasons = describeDetection(det);
  const anyAvailable = Boolean(det.music || det.video);

  const row = (kind: 'music' | 'video', candidate: PushCandidate | null, reason: string) => {
    const available = Boolean(candidate) && Boolean(my);
    const busy = pushing === kind;
    const label = kind === 'music' ? '推送正在听的歌' : '推送最近在看的影片';
    return (
      <div className="flex flex-col gap-1">
        <button
          type="button"
          disabled={!available || busy} 
          onClick={() => void doPush(kind)}
          title={available && candidate ? label + '：' + candidate.title : reason}
          aria-label={available && candidate ? label + '：' + candidate.title : label + '（不可用：' + reason + '）'}
          className={cn(
            'w-full h-10 rounded-lg text-sm flex items-center justify-center gap-2 transition-colors',
            available
              ? 'bg-accent text-on-accent hover:opacity-90'
              : 'bg-surface border border-dashed border-line text-muted cursor-not-allowed'
          )}
        >
          <span aria-hidden="true">{kind === 'music' ? '♪' : '▶'}</span>
          {busy ? '推送中…' : available && candidate ? label + '：' + candidate.title : label}
        </button>
        <p className={cn('text-[11px] leading-snug px-1', available ? 'text-faint' : 'text-muted')}>
          {available && candidate ? candidate.subtitle : '不可用 · ' + reason}
        </p>
      </div>
    );
  };

  return (
    <div className="max-w-md mx-auto space-y-2" data-testid="push-media-panel">
      <p className="text-xs text-faint px-1">推送当前页面媒体（推到「{target.name}」直接开播）</p>
      {loading ? (
        <div className="h-10 rounded-lg bg-chip animate-pulse" aria-label="正在识别当前媒体" />
      ) : (
        <>
          {row('music', det.music, reasons.music)}
          {row('video', det.video, reasons.video)}
        </>
      )}
      {!loading && !anyAvailable && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface/60 px-3 py-2">
          <p className="text-[11px] text-muted">还没有可推送的媒体：先听一首歌或看一集，再回来。</p>
          <button
            type="button"
            onClick={() => void detect()}
            className="shrink-0 text-xs text-accent hover:underline rounded px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            重新检测
          </button>
        </div>
      )}
      {feedback && (
        <p
          role="status"
          className={cn(
            'text-[11px] px-1 break-words',
            feedback.kind === 'ok' ? 'text-success' : 'text-danger'
          )}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}
