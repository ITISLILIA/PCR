/**
 * DASH（.mpd）下载器。
 *
 * 为什么需要：B站 4K 等小北平台源给的是 DASH —— 一个 .mpd 清单 + 分开的
 * video / audio 两条 fMP4 流（实测 罗小黑战记 第1集：3840x2160 视频 61 片、
 * AAC 音频 61 片，走 blbl.flymusics.cn / bili-to5-daili.tehii.top 代理）。
 * 原来的下载器只吃 HLS（m3u8），对这种源只能失败，于是「下载本集」点了没反应。
 *
 * 做法：清单自己解析（SegmentList / SegmentTemplate 两种都认），
 * 音视频分别下成两个 fMP4（复用壳内 /api/download/chunk 落盘），
 * 最后交给原生 MediaMuxer 合并（见 ShellProtocol 的 media-mux）。
 */

export interface DashTrack {
  kind: 'video' | 'audio';
  initUrl: string;
  segmentUrls: string[];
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
    const initEl = first(list, 'Initialization');
    const init = initEl?.getAttribute('sourceURL') || first(rep, 'Initialization')?.getAttribute('sourceURL') || '';
    const segs = all(list, 'SegmentURL')
      .map((s) => s.getAttribute('media') || '')
      .filter(Boolean)
      .map((u) => absUrl(base, u));
    if (!init || segs.length === 0) return null;
    return { kind, initUrl: absUrl(base, init), segmentUrls: segs };
  }

  const tpl = first(set, 'SegmentTemplate');
  if (tpl) {
    const init = tpl.getAttribute('initialization') || '';
    const media = tpl.getAttribute('media') || '';
    const start = Number(tpl.getAttribute('startNumber') || '1');
    const timescale = Number(tpl.getAttribute('timescale') || '1');
    const dur = Number(tpl.getAttribute('duration') || '0');
    const periodDur = first(set.parentElement, 'Period')?.getAttribute('duration') || '';
    const totalSec = /PT([\d.]+)S/.exec(periodDur)?.[1] ? Number(/PT([\d.]+)S/.exec(periodDur)![1]) : 0;
    const count = dur > 0 && totalSec > 0 ? Math.ceil((totalSec * timescale) / dur) : 0;
    if (!init || !media || count <= 0) return null;
    const segs: string[] = [];
    for (let i = 0; i < count; i++) {
      segs.push(absUrl(base, media.replace('$Number$', String(start + i))));
    }
    return { kind, initUrl: absUrl(base, init), segmentUrls: segs };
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

async function fetchWithRetry(url: string, signal: AbortSignal, proxy: boolean): Promise<ArrayBuffer> {
  const target = proxy ? '/api/proxy?url=' + encodeURIComponent(url) : url;
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(target, { signal, headers: { Accept: '*/*' } });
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

async function writePart(id: string, name: string, chunks: Uint8Array[], signal: AbortSignal): Promise<string> {
  const ep = (action: string, extra = '') =>
    '/api/download/chunk?id=' + encodeURIComponent(id) + '&action=' + action + extra;
  for (const c of chunks) {
    if (signal.aborted) throw new Error('已取消');
    const res = await fetch(ep('write'), { method: 'POST', body: c as unknown as BodyInit });
    if (!res.ok) throw new Error('写入失败 HTTP ' + res.status);
  }
  const fin = await fetch(ep('finish', '&name=' + encodeURIComponent(name)), { method: 'POST' });
  const j = (await fin.json().catch(() => null)) as { path?: string } | null;
  if (!j?.path) throw new Error('保存失败');
  return j.path;
}

/**
 * 执行一次 DASH 下载：清单 → 音视频两路落盘 → 返回两个临时文件路径。
 * 合并由调用方交给壳（media-mux），这样 web 侧不需要 ffmpeg。
 */
export async function runDashJob(opts: DashJobOptions): Promise<{ videoPath: string; audioPath?: string; total: number }> {
  const { taskId, mpdUrl, signal, pause, proxy = false, onProgress } = opts;
  const xml = new TextDecoder().decode(await fetchWithRetry(mpdUrl, signal, proxy));
  const { video, audio } = parseDashMpd(xml, mpdUrl);
  const total = video.segmentUrls.length + (audio?.segmentUrls.length ?? 0);
  let current = 0;
  const emit = (status: 'downloading' | 'done') =>
    onProgress({ current, total, percentage: total > 0 ? Math.round((current / total) * 100) : 0, status });
  emit('downloading');

  const downloadTrack = async (track: DashTrack, id: string, name: string): Promise<string> => {
    const chunks: Uint8Array[] = [];
    chunks.push(new Uint8Array(await fetchWithRetry(track.initUrl, signal, proxy)));
    current += 1;
    emit('downloading');
    for (const u of track.segmentUrls) {
      await pause.waitIfPaused();
      if (signal.aborted) throw new Error('已取消');
      chunks.push(new Uint8Array(await fetchWithRetry(u, signal, proxy)));
      current += 1;
      emit('downloading');
    }
    return writePart(id, name, chunks, signal);
  };

  const videoPath = await downloadTrack(video, taskId + '-v', 'video.mp4');
  const audioPath = audio ? await downloadTrack(audio, taskId + '-a', 'audio.mp4') : undefined;
  emit('done');
  return { videoPath, audioPath, total };
}
