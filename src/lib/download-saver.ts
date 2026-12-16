import { getShellPlatform, isShell, requestShell } from './shell-bridge';

/**
 * 只有 Android 壳（手机/TV）需要原生落盘。
 *
 * Windows 壳是 Electron，a.download 由 BrowserWindow 的 will-download 正常接管，
 * 走内存聚合即可；错误地切到原生路径反而会因为壳里没有 download-adopt 而失败。
 */
export function needsNativeDownload(): boolean {
  if (typeof window === 'undefined' || !isShell()) return false;
  const p = getShellPlatform();
  return p === 'android' || p === 'androidtv';
}

/**
 * 下载文件的保存目标：
 * - Chromium（Edge/Chrome）：showSaveFilePicker 边下边写盘（FS Access API），
 *   必须在**用户手势内**调用（点击处理器的同步栈中）；
 * - 其余环境：内存聚合为 Blob 后触发浏览器下载（>500MB 时让用户确认）。
 *
 * 有意不做 StreamSaver（mitm.html + SW 中转）：云平台域名下 SW 注册受限，
 * 复杂度高、收益边际——大文件场景建议直接使用 FS Access 浏览器。
 */

export interface SaveTarget {
  /** 'fs' = 浏览器磁盘直写；'native' = 壳内原生落盘；'memory' = 内存聚合 */
  kind: 'fs' | 'native' | 'memory';
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  /**
   * 在写出第一片之前改扩展名。
   *
   * 转封装回退到原始 TS 时用：mp4-transmuxer 只认 H.264+AAC，遇到 HEVC/AC-3
   * 必须改存 .ts，否则文件内容和扩展名对不上，播放器按 mp4 解析会报错。
   * 实现了目标的类型才提供（fs 目标的文件名由用户在选择器里定死，忽略）。
   */
  setExtension?(ext: string): void;
}

export function supportsFileSystemAccess(): boolean {
  return typeof window !== 'undefined' && 'showSaveFilePicker' in window;
}

export function detectSavingCapability(): 'fs-access' | 'native' | 'memory' {
  // 壳内 WebView 既没有 showSaveFilePicker，也不会把 <a download> 交给 DownloadListener，
  // 所以这里必须报 native，否则下载会在壳内静默失败
  if (needsNativeDownload()) return 'native';
  return supportsFileSystemAccess() ? 'fs-access' : 'memory';
}

/**
 * 壳内原生落盘：分片流式 POST 给本机 Node 写盘，收尾后由原生搬到系统下载目录。
 *
 * 为什么不用 DownloadManager 直接下 URL：m3u8 是先拉几百上千个分片再拼起来的，
 * 成品在内存里、没有可下载的 URL。所以只能「边下边写」，最后再把文件交给原生。
 */
function nativeTarget(filename: string): SaveTarget {
  const id = 'dl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  let closed = false;
  let name = filename;
  const endpoint = (action: string, extra = '') =>
    '/api/download/chunk?id=' + encodeURIComponent(id) + '&action=' + action + extra;

  return {
    kind: 'native',
    async write(data) {
      if (closed) return;
      // Uint8Array 是合法的 BodyInit，但 TS 的 lib.dom 定义比运行时窄，这里显式收窄
      const res = await fetch(endpoint('write'), { method: 'POST', body: data as unknown as BodyInit });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || '写入失败 HTTP ' + res.status);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      const res = await fetch(endpoint('finish', '&name=' + encodeURIComponent(name)), { method: 'POST' });
      const j = (await res.json().catch(() => null)) as { path?: string; error?: string; size?: number } | null;
      if (!res.ok || !j?.path) throw new Error(j?.error || '保存失败');
      // 交给原生：把 filesDir 里的成品复制进系统「下载」目录并登记到媒体库
      await requestShell('download-adopt', { path: j.path, name }, 120000);
    },
    async abort() {
      closed = true;
      await fetch(endpoint('abort'), { method: 'POST' }).catch(() => {});
    },
    setExtension(ext) {
      name = name.replace(/\.[^./\\]+$/, '') + '.' + ext;
    },
  };
}

export class UserCancelledError extends Error {
  constructor() {
    super('用户取消了保存');
  }
}

function memoryTarget(filename: string, confirmOverBytes = 500 * 1024 * 1024): SaveTarget {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let done = false;
  let name = filename;
  const flush = () => {
    if (done) return;
    done = true;
    const blob = new Blob(chunks.map((c) => c.buffer as ArrayBuffer));
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  return {
    kind: 'memory',
    async write(data) {
      if (done) return;
      bytes += data.byteLength;
      if (bytes > confirmOverBytes && bytes - data.byteLength <= confirmOverBytes) {
        if (!window.confirm(`下载体积已超过 ${Math.round(confirmOverBytes / 1024 / 1024)}MB，继续将暂存在内存中，可能导致页面卡顿。是否继续？`)) {
          throw new Error('用户取消了下载（内存超限）');
        }
      }
      chunks.push(data);
    },
    async close() {
      flush();
    },
    async abort() {
      done = true;
      chunks.length = 0;
    },
    setExtension(ext) {
      // a.download 在 flush 时才读，改 name 即可
      name = name.replace(/\.[^./\\]+$/, '') + '.' + ext;
    },
  };
}

/**
 * 选择保存目标并打开写入流。showSaveFilePicker 必须在用户手势内调用，
 * 因此本函数应在点击处理器里被 await（调用方负责）。
 * 用户取消文件选择器时抛出 UserCancelledError。
 */
export async function pickSaveTarget(filename: string, estimatedBytes?: number): Promise<SaveTarget> {
  // Android 壳：原生落盘（不需要文件选择器，也没有可用的 FS Access）
  if (needsNativeDownload()) {
    return nativeTarget(filename);
  }
  if (supportsFileSystemAccess()) {
    try {
      // Safari 会暴露 showSaveFilePicker 之外的旧实现；直接 try/catch 兜底
      const picker = (
        window as unknown as {
          showSaveFilePicker: (opts: {
            suggestedName: string;
          }) => Promise<{ createWritable: () => Promise<WritableStream> }>;
        }
      ).showSaveFilePicker;
      const handle = await picker({ suggestedName: filename });
      const writable = await handle.createWritable();
      const writer = writable.getWriter();
      return {
        kind: 'fs',
        async write(data) {
          await writer.write(data);
        },
        async close() {
          await writer.close();
        },
        async abort() {
          try {
            await writer.abort();
          } catch { /* 已关闭则忽略 */ }
        },
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new UserCancelledError();
      }
      // 文件选择失败（权限/环境）→ 落到内存聚合
    }
  }
  if (estimatedBytes && estimatedBytes > 500 * 1024 * 1024) {
    if (!window.confirm('该视频体积较大（未提供磁盘直写能力的环境），将暂存在内存中，可能导致页面卡顿。是否继续？')) {
      throw new UserCancelledError();
    }
  }
  return memoryTarget(filename);
}
