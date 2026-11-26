import type { SourceConfig } from './types';

/**
 * 部署者通过 DEFAULT_SOURCES 环境变量预置的采集站。
 * 格式为 JSON 数组：[{"name":"源名","url":"https://.../api.php/provide/vod","detail":"https://...","isAdult":false}]
 *
 * 两条铁律（2.0.43 修复，均来自真实事故）：
 * 1. 单条非法只跳过该条，绝不整体丢弃。旧实现 throw 后被外层 catch 吞掉，
 *    2.0.42 因为新增的 qhcys:default 不在 URL 白名单里，导致 21 个源**全部消失**。
 * 2. 伪协议白名单和 /api/search、/api/detail 里的分支保持同步，
 *    否则「源存在但搜不到」或「整份列表被吞」。
 */
const PSEUDO_URL = /^(flymusics:(main|backup|qq|youku|mgtv|bilibili|qiyi)|qhcys:default)$/;

function isAcceptableUrl(url: string): boolean {
  return /^https?:\/\//.test(url) || PSEUDO_URL.test(url);
}

export function getEnvSources(): SourceConfig[] {
  const raw = process.env.DEFAULT_SOURCES;
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn('[PCR] DEFAULT_SOURCES 不是合法 JSON，已忽略：', err instanceof Error ? err.message : err);
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn('[PCR] DEFAULT_SOURCES 必须是 JSON 数组，已忽略');
    return [];
  }
  const list: SourceConfig[] = [];
  parsed.forEach((item, i) => {
    // 下标即 key 的来源：key 必须用原始下标，跳过的条目不能压缩后续编号，
    // 否则用户已勾选的 env_* 会指向另一条源（见 store.setEnvSources 的指纹逻辑）。
    if (typeof item !== 'object' || item === null) {
      console.warn(`[PCR] DEFAULT_SOURCES 第 ${i + 1} 项不是对象，已跳过`);
      return;
    }
    const { name, url, detail, isAdult } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name.trim()) {
      console.warn(`[PCR] DEFAULT_SOURCES 第 ${i + 1} 项缺少 name，已跳过`);
      return;
    }
    if (typeof url !== 'string' || !isAcceptableUrl(url.trim())) {
      console.warn(`[PCR] DEFAULT_SOURCES 第 ${i + 1} 项（${name.trim()}）的 url 既不是 http(s) 也不在内置伪协议白名单，已跳过`);
      return;
    }
    list.push({
      key: `env_${i}`,
      name: name.trim(),
      url: url.trim().replace(/\/+$/, ''),
      detail: typeof detail === 'string' && detail.trim() ? detail.trim() : undefined,
      isAdult: isAdult === true,
    });
  });
  return list;
}
