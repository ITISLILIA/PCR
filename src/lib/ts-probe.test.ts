import { describe, expect, it } from 'vitest';
import { isMuxJsCompatible, probeTsCodecs } from './ts-probe';

/** 构造一个 188 字节 TS 包（payload only，pointer_field=0） */
function pkt(pid: number, payload: Uint8Array): Uint8Array {
  const p = new Uint8Array(188);
  p[0] = 0x47;
  p[1] = 0x40 | ((pid >> 8) & 0x1f); // PUSI=1
  p[2] = pid & 0xff;
  p[3] = 0x10; // 仅负载
  p[4] = 0x00; // pointer_field
  p.set(payload, 5);
  return p;
}

/** PAT：一个 program（program_number=1，PMT PID=pmtPid） */
function pat(pmtPid: number): Uint8Array {
  const s = new Uint8Array(16);
  s[0] = 0x00; // table_id = PAT
  const sectionLength = 13;
  s[1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
  s[2] = sectionLength & 0xff;
  s[3] = 0x00; s[4] = 0x01; // transport_stream_id
  s[5] = 0xc1; s[6] = 0x00; s[7] = 0x00; // version / section_number / last
  s[8] = 0x00; s[9] = 0x01; // program_number = 1
  s[10] = 0xe0 | ((pmtPid >> 8) & 0x1f);
  s[11] = pmtPid & 0xff;
  // s[12..15] = CRC32（解析器不校验）
  return s;
}

/** PMT：给定 stream_type 列表 */
function pmt(pmtPid: number, streamTypes: number[]): Uint8Array {
  const esLen = streamTypes.length * 5;
  const sectionLength = 9 + esLen + 4;
  const s = new Uint8Array(3 + sectionLength);
  s[0] = 0x02;
  s[1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
  s[2] = sectionLength & 0xff;
  s[3] = 0x00; s[4] = 0x01; // program_number
  s[5] = 0xc1; s[6] = 0x00; s[7] = 0x00;
  s[8] = 0xe0; s[9] = 0x00; // PCR_PID（不影响解析）
  s[10] = 0xf0; s[11] = 0x00; // program_info_length = 0
  let i = 12;
  streamTypes.forEach((t, n) => {
    s[i] = t;
    s[i + 1] = 0xe0 | ((0x100 + n) >> 8);
    s[i + 2] = (0x100 + n) & 0xff;
    s[i + 3] = 0xf0; s[i + 4] = 0x00; // ES_info_length = 0
    i += 5;
  });
  void pmtPid;
  return s;
}

function stream(streamTypes: number[], pmtPid = 0x1000): Uint8Array {
  const a = pkt(0, pat(pmtPid));
  const b = pkt(pmtPid, pmt(pmtPid, streamTypes));
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

describe('probeTsCodecs', () => {
  it('读出 H.264 + AAC（mux.js 支持）', () => {
    const p = probeTsCodecs(stream([0x1b, 0x0f]));
    expect(p).toEqual({ video: 'h264', audio: 'aac' });
    expect(isMuxJsCompatible(p)).toBe(true);
  });

  it('读出 HEVC：mux.js 不支持，必须判为不兼容', () => {
    const p = probeTsCodecs(stream([0x24, 0x0f]));
    expect(p?.video).toBe('hevc');
    expect(isMuxJsCompatible(p)).toBe(false);
  });

  it('读出 AC-3 音轨：mux.js 不支持', () => {
    const p = probeTsCodecs(stream([0x1b, 0x81]));
    expect(p?.audio).toBe('ac3');
    expect(isMuxJsCompatible(p)).toBe(false);
  });

  it('E-AC-3 同样不兼容', () => {
    const p = probeTsCodecs(stream([0x1b, 0x87]));
    expect(p?.audio).toBe('eac3');
    expect(isMuxJsCompatible(p)).toBe(false);
  });

  it('没有 PAT/PMT（片段从流中间开始）返回 null，且不拦截', () => {
    const junk = new Uint8Array(188 * 2);
    junk[0] = 0x47; junk[1] = 0x41; junk[2] = 0x00; junk[3] = 0x10;
    expect(probeTsCodecs(junk)).toBeNull();
    expect(isMuxJsCompatible(null)).toBe(true);
  });

  it('跳过 NIT（program_number=0）取真正的 PMT PID', () => {
    // 第一个 program 是 NIT（number=0），解析器应跳过它
    const s = new Uint8Array(20);
    s[0] = 0x00;
    const sectionLength = 17;
    s[1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
    s[2] = sectionLength & 0xff;
    s[5] = 0xc1;
    s[8] = 0x00; s[9] = 0x00; s[10] = 0xe0; s[11] = 0x00; // NIT: PID 0
    s[12] = 0x00; s[13] = 0x01; s[14] = 0xe1; s[15] = 0x00; // program 1 -> PID 0x100
    const a = pkt(0, s);
    const b = pkt(0x100, pmt(0x100, [0x1b, 0x0f]));
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    expect(probeTsCodecs(out)?.video).toBe('h264');
  });
});
