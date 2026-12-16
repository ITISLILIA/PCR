import { NextResponse } from 'next/server';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { guardRequest } from '@/lib/api-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 壳内下载的落盘端点（App 内嵌 Node 专用）。
 *
 * 为什么需要它：Android WebView 里 `showSaveFilePicker` 不存在，`<a download>` + blob
 * 又不会被 DownloadListener 接收，于是下载在壳内**静默失败**（用户点「下载本集」毫无反应）。
 * 这里让 web 把分片流式 POST 过来，由本机 Node 写盘，完成后原生把文件搬到系统下载目录。
 *
 * POST /api/download/chunk?id=<id>&action=write             body = 原始字节（追加）
 * POST /api/download/chunk?id=<id>&action=finish&name=xxx   收尾并返回绝对路径
 * POST /api/download/chunk?id=<id>&action=abort             丢弃半成品
 *
 * 目录：<LIBRETV_DATA_DIR>/downloads（原生可读，见 NodeRunner 的 dataDir）。
 */

const DATA_DIR = process.env.LIBRETV_DATA_DIR || process.cwd();
const DIR = path.join(DATA_DIR, 'downloads');

/** 每个任务串行写：分片请求虽然是前端 await 串行的，但网络层仍可能乱序到达 */
const chains = new Map<string, Promise<unknown>>();

function serialize<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(
    id,
    next.catch(() => {})
  );
  void next.finally(() => {
    if (chains.get(id) === next) chains.delete(id);
  }).catch(() => {});
  return next;
}

function partPath(id: string) {
  return path.join(DIR, id + '.part');
}

/** 清理 24 小时前的 .part（暂停/放弃的任务留下的半成品） */
async function sweepStaleParts(): Promise<void> {
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const names = await fs.readdir(DIR);
    await Promise.all(
      names
        .filter((n) => n.endsWith('.part'))
        .map(async (n) => {
          const p = path.join(DIR, n);
          const st = await fs.stat(p).catch(() => null);
          if (st && st.mtimeMs < cutoff) await fs.rm(p, { force: true });
        })
    );
  } catch {
    /* 清理失败不影响主流程 */
  }
}

function bad(msg: string, status = 400) {
  return NextResponse.json({ error: msg }, { status });
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const id = (sp.get('id') || '').trim();
  const action = (sp.get('action') || 'write').trim();
  // id 直接进文件名：只允许字母数字下划线，杜绝 ../ 之类的路径穿越
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return bad('id 不合法');

  await fs.mkdir(DIR, { recursive: true });

  if (action === 'write') {
    const buf = Buffer.from(await req.arrayBuffer());
    if (buf.length === 0) return bad('空分片');
    await serialize(id, () => fs.appendFile(partPath(id), buf));
    return NextResponse.json({ ok: true, bytes: buf.length });
  }

  if (action === 'abort') {
    await fs.rm(partPath(id), { force: true });
    return NextResponse.json({ ok: true });
  }

  if (action === 'finish') {
    const rawName = (sp.get('name') || 'video.mp4').trim();
    // 文件名同样只取 basename，禁止目录成分
    const safeName = path.basename(rawName).replace(/[\\/:*?"<>|]/g, '_') || 'video.mp4';
    const finalPath = path.join(DIR, id + path.extname(safeName));
    const part = partPath(id);
    const stat = await fs.stat(part).catch(() => null);
    if (!stat || stat.size === 0) return bad('没有收到任何数据', 409);
    await serialize(id, async () => {
      await fs.rename(part, finalPath);
    });
    // 顺手清掉过期的半成品：暂停后继续会换新 id，旧的 .part 没人再认领，
    // 不清就会在 filesDir 里越堆越多（磁盘是用户手机的）
    void sweepStaleParts();
    return NextResponse.json({ ok: true, path: finalPath, name: safeName, size: stat.size });
  }

  return bad('未知 action');
}
