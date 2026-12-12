/**
 * 网易云封面直连：`https://p{1,2,3}.music.126.net/<encrypted>/<picId>.jpg`
 *
 * 历史坑（2026-11 记错、2026-12-12 纠正）：
 *   旧实现把中间那段写成 `btoa(picId)`（对数字字符串做 base64），当然 404 ——
 *   于是当时的结论是「官方公式已全面失效，封面只能现调 song detail」。
 *   实际上真实路径段形如 `yD9vbpuILH-tqNRIaP640g==`，是 picId 与固定 magic 串
 *   XOR 之后取 MD5 再 base64 的结果，**算法一直有效**。
 *
 * 实测（2026-12-12，服务端直连）：
 *   picId=109951170048519512 → 0SUEG8yDACfx0Bw2MYFv4Q== → 200 image/jpg 154286B
 *   picId=109951163038292176 → yD9vbpuILH-tqNRIaP640g== → 200 image/jpg  48809B
 * 两个都来自真实 coverImgUrl / 上游 pic_id，可与接口返回值逐字对上。
 *
 * 价值：列表页几百张封面**纯构造**，一次上游请求都不用打（这正是拆包学到的做法）。
 */

const MAGIC = '3go8&$8*3*3h0k(2)2';

/** RFC 1321 MD5，输入是字节数组，输出 16 字节 */
function md5Bytes(input: number[]): number[] {
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Array<number>(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);

  // 补位：0x80 + 若干 0 + 8 字节小端长度（比特）
  const bitLen = input.length * 8;
  const msg = input.slice();
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  // 长度超过 2^32 位的情况这里用不到（picId 只有十几字节），高位补 0
  msg.push(bitLen & 0xff, (bitLen >>> 8) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 24) & 0xff, 0, 0, 0, 0);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const rol = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;

  for (let off = 0; off < msg.length; off += 64) {
    const M = new Array<number>(16);
    for (let j = 0; j < 16; j++) {
      const p = off + j * 4;
      M[j] = (msg[p] | (msg[p + 1] << 8) | (msg[p + 2] << 16) | (msg[p + 3] << 24)) >>> 0;
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rol(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out: number[] = [];
  for (const w of [a0, b0, c0, d0]) {
    out.push(w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, (w >>> 24) & 0xff);
  }
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 标准 base64（保留 '=' 填充，真实 URL 里就带 ==） */
function base64(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2];
    out += B64[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : B64[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : B64[b2 & 0x3f];
  }
  return out;
}

/**
 * picId → 封面路径段。
 *
 * 注意只把 '+' '/' 换成 '-' '_'，**保留 '=' 填充**：
 * 真实 URL 是 `.../0SUEG8yDACfx0Bw2MYFv4Q==/109951170048519512.jpg`，
 * 早先版本把 '=' 去掉了，这才是「公式看起来失效」的直接原因之一。
 */
export function neteaseCoverPath(picId: string): string | null {
  const id = (picId ?? '').trim();
  if (!/^\d{1,25}$/.test(id)) return null;
  const bytes: number[] = [];
  for (let i = 0; i < id.length; i++) {
    bytes.push(id.charCodeAt(i) ^ MAGIC.charCodeAt(i % MAGIC.length));
  }
  return base64(md5Bytes(bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * 完整封面 URL。
 *
 * @param picId 上游 pic_id / pic_str
 * @param size 期望边长（用 ?param=NyN 让 CDN 缩放，不必另存多套）
 */
export function neteaseCoverUrl(picId: string | null | undefined, size = 300): string | null {
  if (!picId) return null;
  const path = neteaseCoverPath(picId);
  if (!path) return null;
  return 'https://p2.music.126.net/' + path + '/' + picId + '.jpg?param=' + size + 'y' + size;
}
