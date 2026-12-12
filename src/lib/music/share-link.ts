/**
 * 音乐分享链接解析
 *
 * 支持从分享文本/链接中提取出可用于 musicApi.detail 的资源 id。
 * 典型输入（用户从 App 复制的分享文案，含链接与说明文字）：
 *   【推荐】来自网易云音乐的lixuand 听过1195首歌 https://163cn.tv/bjE5Wq47
 *   分享 欢乐马 的音乐主页 https://c6.y.qq.com/base/fcgi-bin/u?__=7wliCvRpqkgM
 *
 * 设计原则：
 * - 只识别「能落到 musicApi.detail 可用 id」的链接，识别不出就返回 null，绝不猜。
 * - 短链（163cn.tv / xhslink 等）这里只做「识别为网易云」，真正取 id 由服务端解析短链跳转。
 * - 网易云用户主页 id 可直接当 playlist id 取「喜欢的音乐」（上游行为，已在 docs 记录）。
 */

export type SharePlatform = 'netease' | 'qq';

export interface ParsedShareLink {
  platform: SharePlatform;
  /** 资源类型：歌单 / 用户主页（用户主页取其「喜欢的音乐」歌单） */
  kind: 'playlist' | 'user';
  /** 提取到的 id；短链无法在纯前端解析时为 null，需服务端跟进 */
  id: string | null;
  /** 原始链接（保留用于服务端二次解析短链） */
  url: string;
  /** 是否为短链，需服务端解析跳转后再取 id */
  isShortLink: boolean;
}

const NETEASE_SHORT_HOSTS = ['163cn.tv', '163cn.com'];
const QQ_SHORT_HOSTS = ['c6.y.qq.com', 'c.y.qq.com', 'u.y.qq.com'];

/** 从任意文本里找出第一个 http(s) 链接 */
function firstUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s\u4e00-\u9fff]+/i);
  return m ? m[0].replace(/[),.;\]】」』。！？、]+$/u, '') : null;
}

/**
 * 解析分享文本/链接。识别不出返回 null。
 * 只做「平台 + id + 是否短链」的纯前端判定；短链跳转解析留给服务端。
 */
export function parseShareLink(input: string): ParsedShareLink | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const url = firstUrl(raw);
  if (!url) return null;

  let host = '';
  let pathname = '';
  let search = '';
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    pathname = u.pathname;
    search = u.search;
    /**
     * 网易云的用户主页/歌单有**两套**地址形态，用户复制到的大多带 hash：
     *   https://music.163.com/#/user/home?id=32953014     ← App / 网页「我的主页」复制出来的
     *   https://music.163.com/user/home?id=32953014
     * 前者 id 与路径全在 hash 里，不拆 hash 就会被当成「根路径、无 id」而解析失败
     * （用户看到的是「只支持网易云 / QQ 音乐的分享链接」）。这里把 hash 摊平到同一套
     * pathname / search 变量上，后面的正则一个字都不用改。
     */
    const hash = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
    if (hash) {
      const q = hash.indexOf('?');
      const hashPath = q >= 0 ? hash.slice(0, q) : hash;
      // 保留 hashQuery 的 '?' 前缀：下面所有取 id 的正则都写成 /[?&]id=/
      // （要求分隔符），去掉它会让 "?id=123" 变成 "id=123" 而永远匹配不上。
      const hashQuery = q >= 0 ? hash.slice(q) : '';
      if (hashPath) pathname = pathname + '/' + hashPath.replace(/^\/+/, '');
      if (hashQuery) search = search ? search + '&' + hashQuery.slice(1) : hashQuery;
    }
  } catch {
    return null;
  }

  // 网易云
  if (host.endsWith('163.com') || NETEASE_SHORT_HOSTS.some((h) => host.endsWith(h))) {
    const isShort = NETEASE_SHORT_HOSTS.some((h) => host.endsWith(h));
    const idFromQuery = /[?&]id=(\d+)/.exec(search)?.[1] ?? null;
    const idFromPath = /\/(?:playlist|user|song)\/(\d+)/.exec(pathname)?.[1] ?? null;
    const id = idFromQuery ?? idFromPath;
    const isUser = /\/user/.test(pathname) || (!id && isShort);
    return {
      platform: 'netease',
      kind: isUser ? 'user' : 'playlist',
      id: isShort ? null : id,
      url,
      isShortLink: isShort,
    };
  }

  // QQ 音乐
  if (host.endsWith('y.qq.com') || host.endsWith('qq.com')) {
    const isShort = QQ_SHORT_HOSTS.some((h) => host.endsWith(h));
    const idFromQuery = /[?&](?:playlist|id)=(\d+)/.exec(search)?.[1] ?? null;
    const idFromPath = /\/(?:playlist|album|song)\/(\d+)/.exec(pathname)?.[1] ?? null;
    const id = idFromQuery ?? idFromPath;
    /**
     * 个人主页 https://y.qq.com/n/ryqq/profile?uid=120855094 —— 参数名是 uid 不是 id，
     * 单独认一次，否则会被当成「无 id 的歌单」而解析失败。
     * 注意：QQ 的用户歌单要登录才拿得到（GetPlaylistByUin 回 code:10006），
     * 这里只负责把 id 认出来，能不能列歌单由服务端接口决定。
     */
    const uidFromQuery = /[?&]uid=(\d+)/.exec(search)?.[1] ?? null;
    const isUser = /\/profile/.test(pathname) || uidFromQuery != null;
    return {
      platform: 'qq',
      kind: isUser ? 'user' : 'playlist',
      id: isShort ? null : (isUser ? uidFromQuery : id),
      url,
      isShortLink: isShort,
    };
  }

  return null;
}
