/**
 * 自定义音源的服务端配置解析。
 *
 * 背景：用户自定义音源保存在浏览器 IndexedDB（见 db.ts），而实际搜索/取链发生在服务端
 * （/api/music/*）。这里把客户端传来的自定义源配置（查询参数 `custom`，URL 编码的 JSON）
 * 用与保存时**同一套严格校验**解析成 MusicSourceConfig，再交给适配器做 URL 覆盖。
 *
 * 安全边界：
 * - 绝不接受任意 JS / 脚本式源，只接受已知 type + http(s) URL；
 * - 未知 type / 非法 URL / 空名称一律拒绝（不静默降级），调用方据此返回明确 error；
 * - 实际出网仍走 fetchUpstream → checkUpstreamAllowed（逐跳 SSRF 校验），
 *   用户填的内网地址会在真正发请求前被拦下。
 */

import type { MusicSourceConfig, MusicSourceType } from '@/lib/types';
import { validateCustomMusicSource, isBuiltinMusicSourceKey } from './source-registry';

/**
 * 从查询参数解析自定义源配置。
 * - 没有传 custom 时返回 { ok: true, source: null }
 * - 传了但非法时返回 { ok: false, error }（调用方必须把 error 透出给用户，不得静默回退）
 */
export function parseCustomSourceParam(
  raw: string | null | undefined
): { ok: true; source: MusicSourceConfig | null } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true, source: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: '自定义音源配置不是合法 JSON' };
  }
  const result = validateCustomMusicSource(parsed);
  if (!result.ok) return { ok: false, error: '自定义音源配置无效：' + result.error };
  return { ok: true, source: result.value };
}

/**
 * 把自定义源配置拼到查询参数里（客户端 api-client / 页面调用）。
 * 仅当用户选中的 source 是自定义源时才需要传。
 */
export function encodeCustomSourceParam(source: MusicSourceConfig | null | undefined): string | null {
  if (!source || isBuiltinMusicSourceKey(source.key)) return null;
  return JSON.stringify({
    key: source.key,
    name: source.name,
    url: source.url,
    type: source.type,
    enabled: source.enabled,
    ...(source.searchTypes ? { searchTypes: source.searchTypes } : {}),
  });
}

/**
 * 返回自定义源对应的「内部源 key」。自定义源复用已有协议适配器，
 * 因此按 type 映射到 netease / joox / kuwo / luoxue 四个内部适配器之一。
 * 未知 type 明确拒绝（返回 null），绝不静默落到默认适配器。
 */
export function customSourceAdapterKey(type: MusicSourceType): 'netease' | 'joox' | 'kuwo' | 'luoxue' | null {
  switch (type) {
    case 'gdstudio':
      return 'netease';
    case 'netease-cloud':
      return 'joox';
    case 'kuwo':
      return 'kuwo';
    case 'luoxue':
      return 'luoxue';
    default:
      return null;
  }
}
