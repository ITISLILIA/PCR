/**
 * 极简二维码编码器（零依赖，byte 模式）。
 *
 * 为什么要自己写：TV 壳里没有 jsQR/zxing，web 端也刻意不引第三方包（体积 + 许可）。
 * 这里只实现「扫码配对」真正用得到的子集：
 * - byte 模式（UTF-8 直接塞进去，连 pcr:// 前缀都能编）
 * - 版本 1..10（最多 213 字节，配对串约 120 字节，够用）
 * - 纠错等级 M（约 15% 容错，电视屏幕上小尺寸也扫得动）
 * - 8 种掩码全部生成并择优（按规范罚分，避免大片同色导致摄像头对不上焦）
 *
 * 不做：数字/字母数字模式的压缩编码、结构化拼接、微二维码。
 */

const ECC_M = 0; // 内部下标，只实现 M 一档

/** 各版本（1..10）M 级：每块纠错码字数、块数 */
const ECC_TABLE: Record<number, { eccPerBlock: number; blocks: number }> = {
  1: { eccPerBlock: 10, blocks: 1 },
  2: { eccPerBlock: 16, blocks: 1 },
  3: { eccPerBlock: 26, blocks: 1 },
  4: { eccPerBlock: 18, blocks: 2 },
  5: { eccPerBlock: 24, blocks: 2 },
  6: { eccPerBlock: 16, blocks: 4 },
  7: { eccPerBlock: 18, blocks: 4 },
  8: { eccPerBlock: 22, blocks: 4 },
  9: { eccPerBlock: 22, blocks: 5 },
  10: { eccPerBlock: 26, blocks: 5 },
};

/** 各版本数据码字总数（M 级，含纠错） */
const TOTAL_CODEWORDS: Record<number, number> = {
  1: 26, 2: 44, 3: 70, 4: 100, 5: 134, 6: 172, 7: 196, 8: 242, 9: 292, 10: 346,
};

const MAX_VERSION = 10;

/** 版本对齐图形中心坐标（与 M 级无关） */
const ALIGN_PATTERNS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

/** 版本信息（v7+ 才有）：18 位，BCH(18,6)，生成多项式 0x1F25 */
const VERSION_INFO: Record<number, number> = {
  7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3,
};

// —— GF(256) 运算（生成多项式 0x11D） ——
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(function initGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

/**
 * Reed-Solomon 纠错码字（扩展综合除法 / LFSR 形式）。
 *
 * 实现用「移位寄存器」而不是「多项式长除」，两者数学等价但这里更不容易写错：
 * 逐字节取 (当前字节 ^ 寄存器首字节) 作因子，整个寄存器左移，再用因子乘生成多项式回灌。
 */
function rsEncode(data: number[], eccCount: number): number[] {
  // 生成多项式 g(x) = Π_{i=0}^{eccCount-1} (x - a^i)。
  // ★ 曾经的写法把系数直接当成 a^n + a^(n-1)（即只适用于 g(x)=x+a^0 展开的假想），
  //   实测 v5 的 48 个 ECC 码字全错，数据区却全对 —— 正是这个坑。
  // 这里用多项式乘法逐项建表，任何 eccCount 都成立。
  let gen = [1];
  for (let i = 0; i < eccCount; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], EXP[i]);
    }
    gen = next;
  }
  // 多项式长除：res 为余式，最高次对齐到 data 之后
  const res = new Array<number>(eccCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.shift();
    res.push(0);
    if (factor === 0) continue;
    for (let i = 0; i < eccCount; i++) res[i] ^= gfMul(gen[i + 1], factor);
  }
  return res;
}

/** UTF-8 编码 */
function utf8Bytes(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
  }
  return out;
}

/** 数据区容量（字节）= 数据码字 - 模式指示(4bit) - 长度位(8或16bit) 折算 */
function dataCapacity(version: number): number {
  const total = TOTAL_CODEWORDS[version];
  const eccTotal = ECC_TABLE[version].eccPerBlock * ECC_TABLE[version].blocks;
  const dataCodewords = total - eccTotal;
  const lenBits = version < 10 ? 8 : 16;
  return Math.floor((dataCodewords * 8 - 4 - lenBits) / 8);
}

/** 选择能装下的最小版本 */
function pickVersion(byteLen: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    if (byteLen <= dataCapacity(v)) return v;
  }
  throw new Error('内容过长，超出二维码容量（' + byteLen + ' 字节）');
}

/** 码字序列：模式指示 + 长度 + 数据 + 终止符 + 填充 */
function buildCodewords(bytes: number[], version: number): number[] {
  const total = TOTAL_CODEWORDS[version];
  const eccTotal = ECC_TABLE[version].eccPerBlock * ECC_TABLE[version].blocks;
  const dataCodewords = total - eccTotal;

  // 全部用字符串拼位（高位先）。曾经用 number[] + push 逐位拼，v1 看着对、
  // v5 长数据把「模式+长度」头拼错 1 位，整码作废，只有逐码字比对才能发现。
  let bits = '0100'; // byte 模式（ISO/IEC 18004 表 2）
  bits += bytes.length.toString(2).padStart(version < 10 ? 8 : 16, '0'); // 字符计数
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');

  // 终止符：最多 4 个 0 位（容量不足时补剩余位）。
  bits += '0'.repeat(Math.min(4, Math.max(0, dataCodewords * 8 - bits.length)));
  // 补齐到整字节。注意这里**不能**用「仅当未对齐才补」：
  // 规范要求终止符之后统一 pad 到字节边界，segno 的 write_padding_bits 在已对齐时
  // 仍会写满一个字节。少这一个 0x00 会让后续全部码字（含 ECC）错位。
  const misalign = bits.length % 8;
  bits += '0'.repeat(misalign === 0 ? 8 : 8 - misalign);

  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));

  // 剩余容量交替填充 0xEC / 0x11
  let k = 0;
  while (out.length < dataCodewords) out.push(k++ % 2 === 0 ? 0xec : 0x11);
  return out;
}

/** 按块拆分、算纠错、交织 */
function interleave(codewords: number[], version: number): number[] {
  const { eccPerBlock, blocks } = ECC_TABLE[version];
  const total = TOTAL_CODEWORDS[version];
  const dataCodewords = total - eccPerBlock * blocks;
  const base = Math.floor(dataCodewords / blocks);
  const extra = dataCodewords % blocks;
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let pos = 0;
  for (let b = 0; b < blocks; b++) {
    const len = base + (b < extra ? 1 : 0);
    const chunk = codewords.slice(pos, pos + len);
    pos += len;
    dataBlocks.push(chunk);
    eccBlocks.push(rsEncode(chunk, eccPerBlock));
  }
  const out: number[] = [];
  const maxData = base + (extra > 0 ? 1 : 0);
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < eccPerBlock; i++) {
    for (const blk of eccBlocks) out.push(blk[i]);
  }
  return out;
}

/** 一个矩阵格子：null 表示未定（数据区），数字表示功能图形（保留不覆盖） */
type Cell = number | null;

function blankMatrix(size: number): Cell[][] {
  return Array.from({ length: size }, () => new Array<Cell>(size).fill(null));
}

/** 放三个定位图形 + 分隔符 */
function placeFinder(m: Cell[][], size: number, row: number, col: number) {
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6));
      const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      m[rr][cc] = inRing || inCore ? 1 : 0;
    }
  }
}

function placeAlign(m: Cell[][], version: number) {
  const centers = ALIGN_PATTERNS[version];
  for (const r of centers) {
    for (const c of centers) {
      // 与定位图形重叠的位置跳过
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= m.length - 9) || (r >= m.length - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          m[r + dr][c + dc] = on ? 1 : 0;
        }
      }
    }
  }
}

/** 放时序图形 */
function placeTiming(m: Cell[][], size: number) {
  for (let i = 8; i < size - 8; i++) {
    const on = i % 2 === 0 ? 1 : 0;
    if (m[6][i] === null) m[6][i] = on;
    if (m[i][6] === null) m[i][6] = on;
  }
}

/** 格式信息（纠错等级 + 掩码），BCH(15,5)，固定掩码 0x5412 */
function drawFormat(m: Cell[][], size: number, mask: number) {
  // 格式信息 = 纠错等级(2 位) << 3 | 掩码(3 位)，高位在前；M 级 = 0b00。
  const data = (ECC_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => (bits >> i) & 1;

  // ★ 坐标映射（逐格与 segno 校准过，别再"顺手"改）：
  //   竖列 m[i][8]        = bit(i)，     i=0..7 跳过第 6 行（时序图形）
  //   横排 m[8][i]        = bit(14-i)，  i=0..7 跳过第 6 列（时序图形）
  //   第一份在左上角（绕定位图形），第二份在右上 + 左下。
  let vOff = 0;
  let hOff = 0;
  for (let i = 0; i < 8; i++) {
    if (i === 6) {
      vOff++;
      hOff = 1;
    }
    const vBit = bit(i);
    const hBit = bit(14 - i);
    m[i + vOff][8] = vBit; // 左上竖列
    m[8][i + hOff] = hBit; // 左上横排
    m[8][size - 1 - i] = vBit; // 右上横排
    m[size - 1 - i][8] = hBit; // 左下竖列
  }
  m[size - 8][8] = 1; // 固定暗模块
}

/** 版本信息（v7+） */
function drawVersion(m: Cell[][], size: number, version: number) {
  const info = VERSION_INFO[version];
  if (info === undefined) return;
  for (let i = 0; i < 18; i++) {
    const on = ((info >> i) & 1) as number;
    const r = Math.floor(i / 3);
    const c = i % 3;
    m[size - 11 + c][r] = on;
    m[r][size - 11 + c] = on;
  }
}

/** 把码字铺进数据区（之字形上升/下降） */
function placeData(m: Cell[][], size: number, data: number[]) {
  // ISO/IEC 18004 7.7.3：从右下角开始，两列一组、蛇形向上/向下。
  // 跳过第 6 列（竖直时序图形）的正确做法是「遇到 6 就把整组左移一列」，
  // 旧代码 if (right === 6) right = 5 会让第 5 列被遍历两次、第 4 列被跳过。
  let bitIndex = 0;
  const totalBits = data.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    const colRight = right > 6 ? right : right - 1;
    const colLeft = colRight - 1;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      const cols = [colRight, colLeft];
      for (let ci = 0; ci < 2; ci++) {
        const col = cols[ci];
        if (m[row][col] !== null) continue;
        let bit = 0;
        if (bitIndex < totalBits) bit = (data[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
        m[row][col] = bit;
        bitIndex++;
      }
    }
    upward = !upward;
  }
}

/** 掩码函数 */
const MASK_FN: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/**
 * 生成模块矩阵。返回值按掩码择优：保留 padding 后的矩阵与掩码，避免 caller 再算一遍。
 */
function buildMatrix(text: string): { size: number; modules: boolean[][]; mask: number; version: number } {
  const bytes = utf8Bytes(text);
  const version = pickVersion(bytes.length);
  const size = 17 + version * 4;
  const data = interleave(buildCodewords(bytes, version), version);

  // 关键顺序（错一步就整张码作废）：
  //   1. 铺定位/分隔/时序/对齐图形
  //   2. 先把「格式区 + 版本区」占位成 null 排除外的固定值 → 其实直接铺数据再画格式更稳
  //   3. 铺数据（placeData 只写 null 格）
  //   4. 最后画格式信息 & 版本信息（覆盖掉占位值）
  // 所以这里 base 的功能图形用 0/1 表示，格式区暂不画，数据铺完再画。
  // 关键顺序（错一步整张码作废）：
  //   1. 定位/分隔/时序/对齐图形 → 2. 铺数据 → 3. 最后画格式/版本信息
  const base: Cell[][] = blankMatrix(size);
  placeFinder(base, size, 0, 0);
  placeFinder(base, size, 0, size - 7);
  placeFinder(base, size, size - 7, 0);
  placeTiming(base, size); // 必须先于对齐图形
  placeAlign(base, version);
  // 格式区/版本区先占位（用 0 标记为占用，稍后重画成真值）
  drawFormat(base, size, 0);
  drawVersion(base, size, version);
  // 记录哪些格子是「数据格」：掩码只对数据格生效，功能图形必须原样保留。
  // 早期版本用「base[r][c] === null」判断，可 placeData 之后 null 全被填成 0/1，
  // 于是功能图形也被掩码翻转，整张码的定位图形都花了。
  const isData: boolean[][] = base.map((row) => row.map((v) => v === null));
  placeData(base, size, data);

  const forced = process.env.QR_FORCE_MASK;
  const maskList = forced !== undefined && forced !== '' ? [Number(forced) & 7] : [0, 1, 2, 3, 4, 5, 6, 7];
  let best: { modules: boolean[][]; mask: number; penalty: number } | null = null;

  for (const mask of maskList) {
    const mods: boolean[][] = [];
    for (let r = 0; r < size; r++) {
      const row: boolean[] = [];
      for (let c = 0; c < size; c++) {
        const v = base[r][c] === 1;
        // 数据格才按掩码翻转；功能图形/格式区原样保留。
        row.push(isData[r][c] ? v !== MASK_FN[mask](r, c) : v);
      }
      mods.push(row);
    }
    // 格式信息必须与掩码一致 —— 用一张空白图算出格式/版本区的坐标，再逐格覆盖。
    // （旧写法拿 base 的副本当掩码，可 base 里数据格也已非 null，会把整片数据一起写坏。）
    const withFmt = mods.map((row) => row.slice());
    const overlay: Cell[][] = blankMatrix(size);
    drawFormat(overlay, size, mask);
    drawVersion(overlay, size, version);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const v = overlay[r][c];
        if (v !== null) withFmt[r][c] = v === 1;
      }
    }
    const penalty = penaltyScore(withFmt);
    if (!best || penalty < best.penalty) best = { modules: withFmt, mask, penalty };
  }

  return { size, modules: best!.modules, mask: best!.mask, version };
}

/** 规范罚分：连续同色 / 2x2 同色 / 类定位图形 / 亮度失衡 */
function penaltyScore(m: boolean[][]): number {
  // ISO/IEC 18004 表 11：N1=3（同行/同列连续 ≥5 个同色）、N2=3（2x2 同色块）、
  // N3=40（1:1:3:1:1 且前后各 4 个浅色）、N4=10（深浅比例偏离 50% 每 5% 计 10 分）。
  // 这套分数只影响「选哪个掩码」，选错不影响可扫性，但保持与主流实现一致便于比对。
  const size = m.length;
  let score = 0;
  // N1
  for (const horizontal of [true, false]) {
    for (let a = 0; a < size; a++) {
      let run = 1;
      let prev = horizontal ? m[a][0] : m[0][a];
      for (let b = 1; b < size; b++) {
        const cur = horizontal ? m[a][b] : m[b][a];
        if (cur === prev) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
          prev = cur;
        }
      }
      if (run >= 5) score += run - 2;
    }
  }
  // N2
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  // N3：1:1:3:1:1 且前后（或贴边）是 4 个浅色
  const pat = [true, false, true, true, true, false, true];
  const checkLine = (get: (i: number) => boolean) => {
    for (let i = 0; i + 7 <= size; i++) {
      let hit = true;
      for (let k = 0; k < 7; k++) {
        if (get(i + k) !== pat[k]) {
          hit = false;
          break;
        }
      }
      if (!hit) continue;
      const before = i === 0 || ![0, 1, 2, 3].every((d) => i - 1 - d < 0 || !get(i - 1 - d));
      const after = i + 7 === size || ![0, 1, 2, 3].every((d) => i + 7 + d >= size || !get(i + 7 + d));
      if (i === 0 || i + 7 === size || !before || !after) score += 40;
    }
  };
  for (let r = 0; r < size; r++) checkLine((i) => m[r][i]);
  for (let c = 0; c < size; c++) checkLine((i) => m[i][c]);
  // N4
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/** 仅测试/校验用：导出最终码字序列，便于与权威实现逐字节比对 */
export function __codewordsForTest(text: string): { version: number; codewords: number[] } {
  const bytes = utf8Bytes(text);
  const version = pickVersion(bytes.length);
  return { version, codewords: interleave(buildCodewords(bytes, version), version) };
}

/** 仅测试/校验用：导出数据码字（未加纠错） */
/** 仅测试用：返回交织后的最终码字（数据+纠错） */
export function __finalCodewordsForTest(text: string): { version: number; codewords: number[] } {
  const bytes = utf8Bytes(text);
  const version = pickVersion(bytes.length);
  return { version, codewords: interleave(buildCodewords(bytes, version), version) };
}

/** 仅测试用：返回铺完数据但未加掩码的 base 矩阵（功能图形 + 数据 0/1） */
export function __debugBase(text: string): { size: number; version: number; base: (number | null)[][] } {
  const bytes = utf8Bytes(text);
  const version = pickVersion(bytes.length);
  const size = 17 + version * 4;
  const base: Cell[][] = blankMatrix(size);
  placeFinder(base, size, 0, 0);
  placeFinder(base, size, 0, size - 7);
  placeFinder(base, size, size - 7, 0);
  placeTiming(base, size);
  placeAlign(base, version);
  drawFormat(base, size, 0);
  drawVersion(base, size, version);
  placeData(base, size, interleave(buildCodewords(bytes, version), version));
  return { size, version, base };
}

export function __dataCodewordsForTest(text: string): { version: number; codewords: number[] } {
  const bytes = utf8Bytes(text);
  const version = pickVersion(bytes.length);
  return { version, codewords: buildCodewords(bytes, version) };
}

export interface QrMatrix {
  size: number;
  version: number;
  mask: number;
  /** modules[row][col] === true 表示深色模块 */
  modules: boolean[][];
  /** 是否超出容量（调用方据此提示「内容过长」） */
  overflow?: boolean;
}

/**
 * 生成二维码矩阵。
 *
 * 内容超出 v10（约 200 字节）时**不抛异常**，而是返回 overflow: true 的占位矩阵，
 * 让调用方（比如电视端配对页）能优雅降级成「手抄地址」而不是白屏。
 */
export function encodeQr(text: string): QrMatrix {
  try {
    const r = buildMatrix(String(text || ''));
    return { size: r.size, version: r.version, mask: r.mask, modules: r.modules };
  } catch {
    // 返回一张最小可用尺寸的空白矩阵（结构合法，渲染出来是空白方块）
    const size = 21;
    const modules = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
    return { size, version: 0, mask: 0, modules, overflow: true };
  }
}

/** 便于单测：把矩阵渲染成 '#' / '.' 的文本行 */
export function matrixToText(m: QrMatrix): string[] {
  return m.modules.map((row) => row.map((v) => (v ? '#' : '.')).join(''));
}