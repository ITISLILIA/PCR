import type { MusicSourceConfig, MusicSourceType, MusicSearchType } from '../types';

/**
 * 音源注册表：内置音源 + 配置归一化。
 *
 * 设计要点：
 * - 所有字段都做**容错解析**：环境变量 / 用户手输 / 导入的 JSON 都可能带脏数据，
 *   这里只负责「能不能安全地变成 MusicSourceConfig」，绝不抛错（返回 null 由调用方跳过）。
 * - 内置音源返回深拷贝：调用方可以随意改（比如切 enabled），不会污染模块级别的常量。
 * - 不联网、不读 process.env：本模块要能在浏览器与 Node 两端使用（isValidMusicSourceUrl 等被前端复用）。
 */

/** gdstudio 聚合接口根地址（实测可用：types=search|url|lyric|pic） */
export const GD_STUDIO_BASE = 'https://music-api.gdstudio.xyz/api.php';

/** 默认音源 key */
export const DEFAULT_MUSIC_SOURCE_KEY = 'gdstudio';

/** 内置的网易云直连适配器地址（demo 期同样指向 gdstudio 聚合，便于以后换源时不必改配置） */
const NETEASE_CLOUD_BASE = GD_STUDIO_BASE;

/** 酷我音乐 API 根地址（kuwoMusicApi 公共部署，http 而非 https） */
export const KUWO_BASE = 'http://kuwo.bfmzdx.cn';
/** 溯音 OIAPI 根地址（落雪生态聚合通道，见 sources.ts「上游实测结论」） */
export const LUOXUE_BASE = 'https://oiapi.net/api/Kuwo';

const BUILTIN_SOURCES: readonly MusicSourceConfig[] = [
  {
    key: 'gdstudio',
    name: 'GD 聚合（网易/QQ/酷狗/酷我咪咕）',
    url: GD_STUDIO_BASE,
    type: 'gdstudio',
    enabled: true,
    searchTypes: ['song', 'album', 'artist', 'playlist'],
  },
  {
    key: 'netease-cloud',
    name: '网易云音乐（直连）',
    url: NETEASE_CLOUD_BASE,
    type: 'netease-cloud',
    enabled: true,
    searchTypes: ['song', 'album', 'artist', 'playlist'],
  },
  {
    // 酷我音乐（kuwoMusicApi 公共部署，三条腿实测可用，详见 sources.ts 顶部「上游实测结论」）
    key: 'kuwo',
    name: '酷我',
    url: KUWO_BASE,
    type: 'kuwo',
    enabled: true,
    searchTypes: ['song'],
  },
  {
    // 落雪（溯音 OIAPI 酷我聚合通道，实测搜索+直链可用，无歌词）
    key: 'luoxue',
    name: '落雪',
    url: LUOXUE_BASE,
    type: 'luoxue',
    enabled: true,
    searchTypes: ['song'],
  },
];

const SOURCE_TYPES: readonly MusicSourceType[] = ['gdstudio', 'netease-cloud', 'kuwo', 'luoxue'];
const SEARCH_TYPES: readonly MusicSearchType[] = ['song', 'album', 'artist', 'playlist'];

/** 只接受 http(s)，且不能是 javascript:/data: 等危险协议 */
export function isValidMusicSourceUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 内置音源（深拷贝） */
export function builtinMusicSources(): MusicSourceConfig[] {
  return BUILTIN_SOURCES.map((s) => ({ ...s, searchTypes: s.searchTypes ? [...s.searchTypes] : undefined }));
}

export function getBuiltinMusicSource(key: string): MusicSourceConfig | undefined {
  const found = BUILTIN_SOURCES.find((s) => s.key === key);
  return found ? { ...found, searchTypes: found.searchTypes ? [...found.searchTypes] : undefined } : undefined;
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function readSearchTypes(value: unknown): MusicSearchType[] | undefined {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,，|]/)
      : [];
  const out: MusicSearchType[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim().toLowerCase();
    if ((SEARCH_TYPES as readonly string[]).includes(t) && !out.includes(t as MusicSearchType)) {
      out.push(t as MusicSearchType);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 归一化单条音源配置。
 * 支持：对象（key|id、name|title、url|api、type|protocol、enabled、searchTypes|types）
 * 与字符串（`key=名称|url` 或直接 url：此时 key 由 host 推导）。
 * 非法输入返回 null，不抛错。
 */
export function normalizeMusicSource(input: unknown): MusicSourceConfig | null {
  if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw) return null;
    // 纯 URL
    if (isValidMusicSourceUrl(raw)) {
      let key = 'custom';
      try {
        key = `custom_${new URL(raw).hostname.replace(/[^a-z0-9]+/gi, '_')}`;
      } catch {
        /* 上面已经校验过协议，这里不会走到 */
      }
      return { key, name: raw, url: raw, type: 'gdstudio', enabled: true, searchTypes: ['song'] };
    }
    // key=url 或 key|name|url
    const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
    let key = '';
    let rest = parts;
    const eq = parts[0]?.indexOf('=') ?? -1;
    if (parts.length === 1 && eq > 0) {
      key = parts[0].slice(0, eq).trim();
      rest = [parts[0].slice(eq + 1).trim()];
    }
    const url = rest[rest.length - 1];
    if (!url || !isValidMusicSourceUrl(url)) return null;
    const name = rest.length > 1 ? rest[0] : key || url;
    return normalizeMusicSource({ key, name, url, type: 'gdstudio' });
  }

  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;

  const url = readString(obj, 'url', 'api', 'baseUrl', 'endpoint');
  if (!url || !isValidMusicSourceUrl(url)) return null;

  const fallbackKey = (() => {
    try {
      return `custom_${new URL(url).hostname.replace(/[^a-z0-9]+/gi, '_')}`;
    } catch {
      return 'custom';
    }
  })();
  const key = (readString(obj, 'key', 'id') || fallbackKey).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const name = readString(obj, 'name', 'title') || key;
  const typeRaw = readString(obj, 'type', 'protocol');
  const type: MusicSourceType =
    typeRaw && (SOURCE_TYPES as readonly string[]).includes(typeRaw) ? (typeRaw as MusicSourceType) : 'gdstudio';
  const enabled = obj.enabled === undefined ? true : obj.enabled !== false && obj.enabled !== 'false';
  const searchTypes = readSearchTypes(obj.searchTypes ?? obj.types);

  return { key, name, url, type, enabled, ...(searchTypes ? { searchTypes } : {}) };
}

/**
 * 归一化音源列表：接受 JSON 字符串、逗号/换行分隔字符串或数组。
 * 结果按 key 去重（先出现的优先），非法项静默丢弃。
 */
export function normalizeMusicSources(input: unknown): MusicSourceConfig[] {
  let list: unknown[] = [];
  if (Array.isArray(input)) {
    list = input;
  } else if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return [];
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text) as unknown;
        list = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        return [];
      }
    } else {
      list = text.split(/[\n,，;；]/);
    }
  } else if (input && typeof input === 'object') {
    list = [input];
  }

  const out: MusicSourceConfig[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const normalized = normalizeMusicSource(item);
    if (!normalized || seen.has(normalized.key)) continue;
    seen.add(normalized.key);
    out.push(normalized);
  }
  return out;
}

/**
 * 解析最终使用的音源：优先自定义列表 → 内置 → 默认音源。
 * key 为空时返回默认音源；全部落空返回 undefined。
 */
export function resolveMusicSource(
  key: string | undefined,
  custom?: MusicSourceConfig[]
): MusicSourceConfig | undefined {
  const wanted = (key || '').trim();
  if (wanted && custom) {
    const hit = custom.find((s) => s.key === wanted);
    if (hit) return hit;
  }
  if (wanted) {
    const builtin = getBuiltinMusicSource(wanted);
    if (builtin) return builtin;
  }
  if (!wanted) {
    // 未指定 key：优先可用的自定义源，其次默认内置源
    const firstCustom = custom?.find((s) => s.enabled !== false);
    if (firstCustom) return firstCustom;
    return getBuiltinMusicSource(DEFAULT_MUSIC_SOURCE_KEY);
  }
  return undefined;
}

/** 按当前启用的音源挑一个（给 UI 的音源下拉用） */
export function enabledMusicSources(custom?: MusicSourceConfig[]): MusicSourceConfig[] {
  const merged = [...(custom ?? []), ...builtinMusicSources()];
  const seen = new Set<string>();
  const out: MusicSourceConfig[] = [];
  for (const s of merged) {
    if (s.enabled === false || seen.has(s.key)) continue;
    seen.add(s.key);
    out.push(s);
  }
  return out;
}
