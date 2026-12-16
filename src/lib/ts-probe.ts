/**
 * MPEG-TS 编码探测：从 PAT/PMT 读出音视频 stream_type。
 *
 * 为什么要它：下载默认走 mux.js 转封装成 MP4，而 **mux.js 只支持 H.264 + AAC**。
 * 采集站里 H.265（HEVC）和 AC-3/E-AC-3 音轨很常见，遇到时 mux.js 在 flush 阶段
 * 直接抛错，用户看到的就是「分片都下完了，合并时报错」——而且前面几百 MB 白下了。
 *
 * 所以这里在写第一片之前先把编码读出来：不兼容就改存原始 .ts（播放器能放），
 * 而不是等合并失败。探测不到 PAT/PMT（片段从流中间开始）时返回 null，调用方按默认走。
 */

export type TsVideoCodec = 'h264' | 'hevc' | 'mpeg2' | 'other';
export type TsAudioCodec = 'aac' | 'ac3' | 'eac3' | 'mp3' | 'other';

export interface TsCodecProbe {
  video?: TsVideoCodec;
  audio?: TsAudioCodec;
}

const TS_PACKET = 188;
const SYNC = 0x47;

/** stream_type 映射（ISO 13818-1 / ATSC / Dolby 注册值） */
function videoOf(t: number): TsVideoCodec | undefined {
  if (t === 0x1b) return 'h264';
  if (t === 0x24) return 'hevc';
  if (t === 0x01 || t === 0x02) return 'mpeg2';
  if (t === 0x10) return 'other'; // MPEG-4 Part 2
  return undefined;
}

function audioOf(t: number): TsAudioCodec | undefined {
  if (t === 0x0f) return 'aac';
  if (t === 0x81) return 'ac3';
  if (t === 0x87) return 'eac3';
  if (t === 0x03 || t === 0x04) return 'mp3';
  return undefined;
}

/** 找一个同步字节对齐的包长（188/192 M2TS），对不上就按 188 处理 */
function packetSizeOf(data: Uint8Array): number {
  if (data.length >= 376 && data[188] === SYNC && data[0] === SYNC) return 188;
  // M2TS：每包前 4 字节时间戳，同步字在第 4 字节
  if (data.length >= 392 && data[4] === SYNC && data[192] === SYNC) return 192;
  return TS_PACKET;
}

function payloadOf(pkt: Uint8Array, base: number, size: number): Uint8Array | null {
  const pusi = (pkt[base + 1] & 0x40) !== 0;
  const afc = (pkt[base + 3] >> 4) & 0x03;
  if ((afc & 0x01) === 0) return null; // 无负载
  let off = base + 4;
  if (afc & 0x02) off += 1 + pkt[base + 4]; // 跳过 adaptation field
  if (off >= base + size) return null;
  if (!pusi) return pkt.subarray(off, base + size);
  const ptr = pkt[off]; // pointer_field：跳过前一片残留
  off += 1 + ptr;
  if (off >= base + size) return null;
  return pkt.subarray(off, base + size);
}

/** 从 PAT 找 PMT 的 PID */
function pmtPidFromPat(section: Uint8Array): number | null {
  if (section.length < 12 || section[0] !== 0x00) return null;
  const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
  const end = Math.min(section.length, 3 + sectionLength - 4); // 去掉 CRC
  // 3=表头, 4 字节后开始 program 列表
  for (let i = 8; i + 4 <= end; i += 4) {
    const programNumber = (section[i] << 8) | section[i + 1];
    const pid = ((section[i + 2] & 0x1f) << 8) | section[i + 3];
    if (programNumber !== 0) return pid; // 跳过 NIT（program_number=0）
  }
  return null;
}

/** 解析 PMT，收集音视频编码 */
function codecsFromPmt(section: Uint8Array): TsCodecProbe {
  const out: TsCodecProbe = {};
  if (section.length < 16 || section[0] !== 0x02) return out;
  const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
  const end = Math.min(section.length, 3 + sectionLength - 4);
  // 3=表头 + 9 字节固定字段 = 12，其后是 ES 循环
  let i = 12;
  while (i + 5 <= end) {
    const streamType = section[i];
    const esInfoLength = ((section[i + 3] & 0x0f) << 8) | section[i + 4];
    const v = videoOf(streamType);
    if (v && !out.video) out.video = v;
    const a = audioOf(streamType);
    if (a && !out.audio) out.audio = a;
    i += 5 + esInfoLength;
  }
  return out;
}

/**
 * 探测一段 TS 的编码。返回 null 表示这段里没有 PAT/PMT（无法判断）。
 */
export function probeTsCodecs(data: Uint8Array): TsCodecProbe | null {
  const size = packetSizeOf(data);
  const base = size === 192 ? 4 : 0;
  let pmtPid: number | null = null;
  for (let off = 0; off + size <= data.length; off += size) {
    if (data[off + base] !== SYNC) continue;
    const pid = ((data[off + base + 1] & 0x1f) << 8) | data[off + base + 2];
    if (pid !== 0) continue;
    const sec = payloadOf(data, off, size);
    if (!sec) continue;
    pmtPid = pmtPidFromPat(sec);
    if (pmtPid !== null) break;
  }
  if (pmtPid === null) return null;

  for (let off = 0; off + size <= data.length; off += size) {
    if (data[off + base] !== SYNC) continue;
    const pid = ((data[off + base + 1] & 0x1f) << 8) | data[off + base + 2];
    if (pid !== pmtPid) continue;
    const sec = payloadOf(data, off, size);
    if (!sec) continue;
    const codecs = codecsFromPmt(sec);
    if (codecs.video || codecs.audio) return codecs;
  }
  return null;
}

/** mux.js 转封装只认 H.264 + AAC；其余一律建议存原始 TS */
export function isMuxJsCompatible(probe: TsCodecProbe | null): boolean {
  if (!probe) return true; // 探测不到就别拦，交给后续异常兜底
  if (probe.video && probe.video !== 'h264') return false;
  if (probe.audio && probe.audio !== 'aac') return false;
  return true;
}
