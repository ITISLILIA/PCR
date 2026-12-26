/**
 * DASH（.mpd）下载器。
 *
 * 为什么需要：B站 4K 等小北平台源给的是 DASH —— 一个 .mpd 清单 + 分开的
 * video / audio 两条 fMP4 流（实测 罗小黑战记第1集：3840x2160 视频 61 片、AAC 音频 61 片，
 * 走 blbl.flymusics.cn / bili-to5-daili.tehii.top 代理）。
 * 原来的下载器只吃 HLS（m3u8），对这种源只能失败，于是「下载本集」点了没反应。
 *
 * 做法：清单自己解析（SegmentList / SegmentTemplate 两种都认），
 * 音视频分别下成两个 fMP4（复用壳内 /api/download/chunk 落盘），
 * 最后交给原生 MediaMuxer 合并（见 ShellProtocol 的 media-mux）。
 *
 * 关键：B站 MPD 的 61 个分片共用同一个上游 m4s 文件（不同代理域名轮换），
 * 靠 Initialization@range / SegmentURL@mediaRange 按字节区间切片 —— 必须把
 * 区间转成 HTTP Range 请求，否则每一片都会拉回整个 ~99MB 文件。
 */

export interface DashSegment {
  url: string;
  /** 字节区间（start-end，含端点），对应 SegmentURL@mediaRange */
  range?: string;
}

export interface DashTrack {
  kind: 'video' | 'audio';
  initUrl: string;
  /** 初始化段的字节区间，对应 Initialization@range */
  initRange?: string;
  segments: DashSegment[];
}

function absUrl(base: string, u: string): string {
  try {
    return new URL(u, base).href;
  } catch {
    return u;
  }
}

function first(el: Element | null, tag: string): Element | null {
  return el ? el.getElementsByTagNameNS('*', tag)[0] ?? el.querySelector(tag) : null;
}

function all(el: Element | null, tag: string): Element[] {
  if (!el) return [];
  const byNs = Array.from(el.getElementsByTagNameNS('*', tag));
  if (byNs.length) return byNs;
  return Array.from(el.getElementsByTagName(tag));
}

function attr(el: Element | null, name: string): string {
  const v = el?.getAttribute(name);
  return v ? v.trim() : '';
}

/**
 * 解析 MPD。只取「第一条视频轨 + 第一条音频轨」——下载本来也只下一档，
 * 分辨率最高的那条通常在第一个 AdaptationSet（B站源如此）。
 */
export function parseDashMpd(xml: string, mpdUrl: string): { video: DashTrack; audio?: DashTrack } {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const sets = Array.from(doc.getElementsByTagNameNS('*', 'AdaptationSet')).concat(
    Array.from(doc.getElementsByTagName('AdaptationSet'))
  );
  const seen = new Set<Element>();
  let video: DashTrack | null = null;
  let audio: DashTrack | null = null;
  for (const set of sets) {
    if (seen.has(set)) continue;
    seen.add(set);
    const mime = (set.getAttribute('mimeType') || '').toLowerCase();
    const isVideo = mime.startsWith('video') || set.querySelector('Representation')?.getAttribute('width') != null;
    const isAudio = mime.startsWith('audio');
    if (!isVideo && !isAudio) continue;
    const track = buildTrack(set, mpdUrl);
    if (!track) continue;
    if (isVideo && !video) video = track;
    if (isAudio && !audio) audio = track;
  }
  if (!video) throw new Error('MPD 里没有找到视频轨');
  return { video, audio: audio ?? undefined };
}

function buildTrack(set: Element, mpdUrl: string): DashTrack | null {
  const mime = (set.getAttribute('mimeType') || '').toLowerCase();
  const kind: 'video' | 'audio' = mime.startsWith('audio') ? 'audio' : 'video';
  const rep = set.querySelector('Representation') || first(set, 'Representation');
  const baseUrlEl = first(rep ?? set, 'BaseURL');
  const base = baseUrlEl?.textContent?.trim() ? absUrl(mpdUrl, baseUrlEl.textContent.trim()) : mpdUrl;

  const list = first(set, 'SegmentList');
  if (list) {
    const initEl = first(list, 'Initialization') || first(rep, 'Initialization');
    const init = attr(initEl, 'sourceURL');
    const initRange = attr(initEl, 'range') || undefined;
    const segments: DashSegment[] = [];
    for (const s of all(list, 'SegmentURL')) {
      const media = attr(s, 'media');
      if (!media) continue;
      const range = attr(s, 'mediaRange') || attr(s, 'range') || undefined;
      segments.push({ url: absUrl(base, media), range });
    }
    if (!init || segments.length === 0) return null;
    return { kind, initUrl: absUrl(base, init), initRange, segments };
  }

  const tpl = first(set, 'SegmentTemplate');
  if (tpl) {
    const init = attr(tpl, 'initialization');
    const media = attr(tpl, 'media');
    const start = Number(attr(tpl, 'startNumber') || '1');
    const timescale = Number(attr(tpl, 'timescale') || '1');
    const dur = Number(attr(tpl, 'duration') || '0');
    const periodDur = first(set.parentElement, 'Period')?.getAttribute('duration') || '';
    const totalSec = /PT([\d.]+)S/.exec(periodDur)?.[1] ? Number(/PT([\d.]+)S/.exec(periodDur)![1]) : 0;
    const count = dur > 0 && totalSec > 0 ? Math.ceil((totalSec * timescale) / dur) : 0;
    if (!init || !media || count <= 0) return null;
    const segments: DashSegment[] = [];
    for (let i = 0; i < count; i++) {
      segments.push({ url: absUrl(base, media.replace('$Number$', String(start + i))) });
    }
    return { kind, initUrl: absUrl(base, init), segments };
  }
  return null;
}

export interface DashJobOptions {
  taskId: string;
  mpdUrl: string;
  signal: AbortSignal;
  pause: { waitIfPaused: () => Promise<void> };
  /** 走 /api/proxy 中转（直连被 CORS 拦时） */
  proxy?: boolean;
  onProgress: (p: {
    current: number;
    total: number;
    percentage: number;
    status: 'downloading' | 'done' | 'error';
    message?: string;
  }) => void;
}

async function fetchWithRetry(
  url: string,
  range: string | undefined,
  signal: AbortSignal,
  proxy: boolean
): Promise<ArrayBuffer> {
  const target = proxy ? '/api/proxy?url=' + encodeURIComponent(url) : url;
  const headers: Record<string, string> = { Accept: '*/*' };
  if (range) headers.Range = 'bytes=' + range;
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(target, { signal, headers });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.arrayBuffer();
    } catch (e) {
      lastErr = e;
      if (signal.aborted) break;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('分片下载失败');
}

function chunkEndpoint(id: string, action: string, extra = ''): string {
  return '/api/download/chunk?id=' + encodeURIComponent(id) + '&action=' + action + extra;
}

async function appendChunk(id: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('已取消');
  const res = await fetch(chunkEndpoint(id, 'write'), {
    method: 'POST',
    body: bytes as unknown as BodyInit,
  });
  if (!res.ok) throw new Error('写入失败 HTTP ' + res.status);
}

async function finishPart(id: string, name: string): Promise<string> {
  const res = await fetch(chunkEndpoint(id, 'finish', '&name=' + encodeURIComponent(name)), {
    method: 'POST',
  });
  const j = (await res.json().catch(() => null)) as { path?: string } | null;
  if (!j?.path) throw new Error('保存失败');
  return j.path;
}

/** 边下边写盘，避免把整条 4K 视频（~100MB）全留在 WebView 内存里 */
async function downloadTrack(
  track: DashTrack,
  id: string,
  name: string,
  opts: {
    signal: AbortSignal;
    pause: { waitIfPaused: () => Promise<void> };
    proxy: boolean;
    onSegmentDone: () => void;
  }
): Promise<string> {
  const { signal, pause, proxy, onSegmentDone } = opts;
  try {
    const initBuf = await fetchWithRetry(track.initUrl, track.initRange, signal, proxy);
    await appendChunk(id, new Uint8Array(initBuf), signal);
    for (const seg of track.segments) {
      await pause.waitIfPaused();
      if (signal.aborted) throw new Error('已取消');
      const buf = await fetchWithRetry(seg.url, seg.range, signal, proxy);
      await appendChunk(id, new Uint8Array(buf), signal);
      onSegmentDone();
    }
    return await finishPart(id, name);
  } catch (e) {
    // 失败/取消时丢掉半成品，别在手机上留一堆 .part
    await fetch(chunkEndpoint(id, 'abort'), { method: 'POST' }).catch(() => {});
    throw e;
  }
}

/**
 * 执行一次 DASH 下载：清单 → 音视频两路落盘 → 返回两个临时文件路径。
 * 合并由调用方交给壳（media-mux），这样 web 侧不需要 ffmpeg。
 */
export async function runDashJob(opts: DashJobOptions): Promise<{ videoPath: string; audioPath?: string; total: number }> {
  const { taskId, mpdUrl, signal, pause, proxy = false, onProgress } = opts;
  const xml = new TextDecoder().decode(await fetchWithRetry(mpdUrl, undefined, signal, proxy));
  const { video, audio } = parseDashMpd(xml, mpdUrl);
  const total = video.segments.length + (audio?.segments.length ?? 0);
  let current = 0;
  const emit = (status: 'downloading' | 'done') =>
    onProgress({ current, total, percentage: total > 0 ? Math.round((current / total) * 100) : 0, status });
  emit('downloading');
  const onSegmentDone = () => {
    current += 1;
    emit('downloading');
  };

  const videoPath = await downloadTrack(video, taskId + '-v', 'video.mp4', { signal, pause, proxy, onSegmentDone });
  const audioPath = audio
    ? await downloadTrack(audio, taskId + '-a', 'audio.mp4', { signal, pause, proxy, onSegmentDone })
    : undefined;
  emit('done');
  return { videoPath, audioPath, total };
}
