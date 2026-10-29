/**
 * 直播频道分类 / 命名归一 / 清晰度推断。
 *
 * 用户痛点：IPTV4 等源 429 个频道一锅端，命名混乱（一会 720p 一会 500p），
 * 同一频道以「CCTV1综合」「CCTV-1」「cctv1hd」等多种写法重复出现。
 *
 * 这里提供三件事，前端只展示 cleanName + 质量徽标，不再显示原始杂乱名：
 * 1. cleanChannelName：去清晰度/线路/来源后缀与括号备注，CCTV 系归一为「CCTV-1 综合」；
 * 2. classifyChannel：按名称/分组归入 央视|卫视|地方|纪实/影视|体育|少儿|其他；
 * 3. inferQuality：从名称与 URL 推断 4K|1080P|720P|SD。
 */

export type ChannelGroup = '央视' | '卫视' | '地方' | '纪实/影视' | '体育' | '少儿' | '其他';

export type QualityLabel = '4K' | '1080P' | '720P' | 'SD';

export interface ChannelClassified {
  group: ChannelGroup;
  quality: QualityLabel;
  cleanName: string;
}

// —— 命名归一 ——

/**
 * 去掉一遍清晰度/画质后缀（大小写不敏感，$ 锚定末尾，循环剥到剥不动为止）。
 * 长词在前（HDR 先于 HD，否则「XXHDR」会剥成「XXR」）。
 */
const QUALITY_SUFFIX_RE =
  /(超高清|超清|高清|蓝光|标清|极清|全高清|2160[PI]?|1080[IiP]?|720[Pp]?|540[Pp]?|360[Pp]?|500[Pp]?|4K|8K|FHD|UHD|QHD|HDR|HD|SD|50FPS|60FPS|H265|H\.265|HEVC)$/i;

/** 线路/来源后缀（电信/联通线路名等） */
const LINE_SUFFIX_RE = /(电信|联通|移动|移动千兆|电信千兆|联通千兆|IPV6|IPV4|IPTV)$/i;

/** 常见分隔符尾巴（剥后缀后残留的 - _ · 等） */
const TRAILING_SEP_RE = /[\s_\-·・]+$/;

/** CCTV 号段归一：把 cctv1 / CCTV-1 / CCTV1 / 央视一套 等提取为规范号段 */
const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export interface CctvParsed {
  /** 频道号；4K/8K 特殊频道用 1004/1008 表示，CCTV16 4K 用 1016 */
  num: number;
  plus: boolean;
  /** K 系频道的后缀（'4K' | '8K'），普通频道为 '' */
  suffix: string;
}

/**
 * 识别 CCTV 频道号。匹配顺序关键：先 4K/8K 整词（否则「CCTV-4K」会被数字
 * 正则截成 CCTV-4），再「CCTV16 4K」组合写法，最后普通号段。
 */
export function parseCctvName(name: string): CctvParsed | null {
  const s = name.trim().replace(/[（(][^（）()]*[)）]/g, '');
  const up = s.toUpperCase();
  let m = up.match(/CCTV[-–—\s]?(4K|8K)/);
  if (m) return { num: m[1] === '4K' ? 1004 : 1008, plus: false, suffix: m[1] };
  m = up.match(/CCTV[-–—\s]?(\d{1,2})\s*(4K|8K)/);
  if (m) return { num: 1000 + Number(m[1]), plus: false, suffix: m[2] };
  m = up.match(/CCTV[-–—\s]?(\d{1,2})(\+)?/);
  if (m) return { num: Number(m[1]), plus: Boolean(m[2]), suffix: '' };
  m = s.match(/央视(\d{1,2})\+?套/);
  if (m) return { num: Number(m[1]), plus: false, suffix: '' };
  m = s.match(/央视(.)套/);
  if (m && CN_NUM[m[1]] !== undefined) return { num: CN_NUM[m[1]], plus: false, suffix: '' };
  return null;
}

/** CCTV 官方频道名映射（号 → 官方尾缀名） */
const CCTV_NAMES: Record<number, string> = {
  1: '综合', 2: '财经', 3: '综艺', 4: '中文国际', 5: '体育', 6: '电影', 7: '国防军事',
  8: '电视剧', 9: '纪录', 10: '科教', 11: '戏曲', 12: '社会与法', 13: '新闻', 14: '少儿',
  15: '音乐', 16: '奥林匹克', 17: '农业农村',
};

/** K 系频道的官方写法 */
const CCTV_K_NAMES: Record<number, string> = { 1004: 'CCTV-4K 超高清', 1008: 'CCTV-8K 超高清' };

/**
 * 清理频道名：
 * - 去括号备注（含全角）；
 * - 循环剥清晰度/画质/线路/来源后缀（有的源叠两层「高清超清」）；
 * - CCTV 系归一为官方写法「CCTV-1 综合」「CCTV-5+ 体育赛事」「CCTV-4K 超高清」；
 * - 普通台名只剥修饰后缀，不做激进改名（「湖南卫视高清」→「湖南卫视」）。
 */
export function cleanChannelName(name: string): string {
  let s = name.trim();
  if (!s) return s;
  // 括号备注整体去掉（「CCTV-1(高清)」「湖南卫视(电信)」）
  s = s.replace(/[（(][^（）()]*[)）]/g, '').trim();

  // CCTV 系：提取号段后直接走官方名映射，天然统一
  const cctv = parseCctvName(s);
  if (cctv) {
    if (CCTV_K_NAMES[cctv.num]) return CCTV_K_NAMES[cctv.num];
    if (cctv.num > 1000) return `CCTV-${cctv.num - 1000} ${cctv.suffix}`;
    if (cctv.plus) return 'CCTV-5+ 体育赛事';
    const tail = CCTV_NAMES[cctv.num];
    return tail ? `CCTV-${cctv.num} ${tail}` : `CCTV-${cctv.num}`;
  }

  // 非 CCTV：循环剥后缀
  for (let i = 0; i < 4; i++) {
    const next = s.replace(QUALITY_SUFFIX_RE, '').replace(LINE_SUFFIX_RE, '').replace(TRAILING_SEP_RE, '').trim();
    if (next === s) break;
    s = next;
  }
  return s || name.trim();
}

// —— 分类 ——

const REPORTAGE_KEYWORDS = /纪实|纪录|大地|地理|探索|发现|科学|科教|剧场|影院|电影|电视剧|戏曲|音乐|美术|梨园|收藏|书画|围棋|棋牌/i;
const SPORTS_KEYWORDS = /体育|赛事|竞技|足球|篮球|台球|网球|高尔夫|格斗|冰雪|电竞|奥运|五环/i;
const KIDS_KEYWORDS = /少儿|卡通|动画|动漫|亲子|宝贝|幼儿|青少年|卡酷|金鹰|嘉佳|哈哈炫动|优漫/i;
const SATELLITE_RE = /卫视$/;
/** CCTV 非核心频道（影/剧/纪/戏/音/科/社）归入 纪实/影视，让「央视」tab 保持核心频道 */
const NON_CORE_CCTV = new Set([3, 6, 8, 9, 10, 11, 12, 15]);
/** 地方台地名前缀（省会/直辖市/计划单列市/常见区域名） */
const LOCAL_PLACE_RE =
  /^(北京|上海|天津|重庆|广东|广州|深圳|珠海|佛山|东莞|湖南|长沙|浙江|杭州|宁波|江苏|南京|苏州|无锡|湖北|武汉|四川|成都|河南|郑州|山东|青岛|济南|福建|福州|厦门|安徽|合肥|江西|南昌|辽宁|沈阳|大连|吉林|长春|黑龙江|哈尔滨|河北|石家庄|山西|太原|陕西|西安|甘肃|兰州|青海|宁夏|新疆|乌鲁木齐|西藏|云南|昆明|贵州|贵阳|广西|南宁|海南|海口|三沙|延边|珠江|大湾区|南方|齐鲁|半岛|蓝睛)/;
/** 地方台频道类型词 */
const LOCAL_TYPE_RE = /都市|民生|新闻综合|公共频道|生活频道|经济频道|文体|新闻频率|交通广播|文艺广播|私家车广播|融媒/;

export function classifyChannel(name: string, group?: string): ChannelGroup {
  const hay = `${name} ${group ?? ''}`;
  if (SPORTS_KEYWORDS.test(hay)) return '体育';
  if (KIDS_KEYWORDS.test(hay)) return '少儿';
  // 卫视/分类判定一律基于 cleanName：原始名可能带「超清/HD」等尾巴导致 $ 锚点失效
  const cleaned = cleanChannelName(name);
  const cctv = parseCctvName(cleaned);
  if (cctv) {
    if (cctv.num > 1000) return '央视'; // 4K/8K 超高清
    if (cctv.plus) return '体育'; // CCTV-5+（一般已被 SPORTS 命中，兜底）
    if (NON_CORE_CCTV.has(cctv.num)) return '纪实/影视';
    return '央视';
  }
  if (SATELLITE_RE.test(cleaned)) return '卫视';
  if (/^CGTN|^CETV|中国教育/.test(cleaned)) return '央视';
  if (REPORTAGE_KEYWORDS.test(hay)) return '纪实/影视';
  if (LOCAL_PLACE_RE.test(cleaned) || LOCAL_TYPE_RE.test(cleaned)) return '地方';
  if (/电视台|融媒|广播电台$/.test(cleaned)) return '地方';
  return '其他';
}

// —— 质量推断 ——

/**
 * 从名称与 URL 推断清晰度：
 * - 名称明示（4K/超高清 → 4K；1080/蓝光/FHD → 1080P；720/超清/高清/HD → 720P；标清/SD/500P → SD）；
 * - URL 线索（uhd、2160、1080、720 等）；
 * - 默认 SD（直播源大多为标清插流，宁低勿高）。
 */
export function inferQuality(name: string, url?: string): QualityLabel {
  const s = name.toUpperCase();
  const u = (url || '').toUpperCase();
  if (/4K|8K|UHD|2160|4320|超高清/.test(s) || /4K|8K|UHD|2160|4320/.test(u)) return '4K';
  if (/1080|蓝光|FHD/.test(s) || /1080/.test(u)) return '1080P';
  if (/720|超清|高清|QHD/.test(s) || /720/.test(u)) return '720P';
  if (/标清|\bSD\b|540|480|360|500P/.test(s)) return 'SD';
  return 'SD';
}

/** 综合：一次得到分类 + 质量 + cleanName */
export function classifyChannelFull(name: string, group?: string, url?: string): ChannelClassified {
  const cleanName = cleanChannelName(name);
  return {
    group: classifyChannel(cleanName, group),
    quality: inferQuality(name, url),
    cleanName,
  };
}

/**
 * 央视官方源（cctv-official.ts 的 defn 档位）映射到质量徽标。
 * 与 inferQuality 分开：官方档位是接口事实，不需要从名字猜。
 */
export function defnToQuality(defn: string): QualityLabel {
  if (defn === 'uhd') return '4K';
  if (defn === 'fhd') return '1080P';
  if (defn === 'shd') return '720P';
  return 'SD';
}

/** 分类的固定顺序（前端 tab 按此排序） */
export const GROUP_ORDER: ChannelGroup[] = ['央视', '卫视', '地方', '体育', '纪实/影视', '少儿', '其他'];

/** cleanName 排序键：CCTV 按号段、其余按名称 */
export function channelSortKey(cleanName: string): string {
  const cctv = parseCctvName(cleanName);
  if (cctv) return `A${String(cctv.num).padStart(4, '0')}`;
  return `B${cleanName}`;
}
