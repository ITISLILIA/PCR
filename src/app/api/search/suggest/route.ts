import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream } from '@/lib/fetch-utils';
import { fetchDoubanRecommend } from '@/lib/douban';
import { looksLikePinyin, rankByPinyin, type SuggestItem } from '@/lib/search-suggest';

export const runtime = 'nodejs';

/**
 * 搜索联想。
 *
 * 上游现状（2026-11 实测，别再按老方案改回去）：
 * - 豆瓣 /j/subject_suggest 已全面失效：带不带 UA、中文还是拼音，一律返回空数组 []。
 * - 豆瓣 /j/new_search_subjects 直接回「检测到有异常请求从您的IP发出，请登录再试」，不可用。
 * - 爱奇艺 /portal/lw/search/homePageV3 可用，返回真实片名 + 海报 + channel，
 *   是本路由的主数据源；但会混进大量「片花 / 影视解说」短视频，必须按 channel 过滤。
 * - 豆瓣 /j/search_subjects 榜单仍可用，作为拼音索引的候选池补充。
 *
 * 中文输入 → 爱奇艺搜索（按片名相关性排序）
 * 拼音/首字母 → 本地拼音索引（爱奇艺结果 + 豆瓣榜单池）
 *
 * 任何一步失败都降级成空列表，绝不把错误抛给输入框。
 */

const IQIYI_SEARCH = 'https://mesh.if.iqiyi.com/portal/lw/search/homePageV3';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const CACHE_TTL = 30 * 60 * 1000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; items: SuggestItem[] }>();

/**
 * 爱奇艺 channel 白名单：只保留真正的「作品」。
 * 实测 channel 形如 '电视剧,2' / '电影,1' / '动漫,4' / '综艺,6' / '纪录片,3'；
 * '片花,10' 是影视解说与短视频，必须在联想里去掉，否则第一名永远是「XX也太帅了吧」。
 */
const CHANNEL_LABEL: Record<string, { typeName: string; keep: boolean }> = {
  '1': { typeName: 'movie', keep: true },
  '2': { typeName: 'tv', keep: true },
  '3': { typeName: 'tv', keep: true },
  '4': { typeName: 'tv', keep: true },
  '6': { typeName: 'tv', keep: true },
  '10': { typeName: 'clip', keep: false },
  '12': { typeName: 'clip', keep: false },
  '21': { typeName: 'clip', keep: false },
  '7': { typeName: 'clip', keep: false },
  '27': { typeName: 'clip', keep: false },
};

function channelOf(raw: unknown): { typeName?: string; keep: boolean } {
  const text = typeof raw === 'string' ? raw : '';
  const code = text.split(',')[1] || '';
  const hit = CHANNEL_LABEL[code];
  if (hit) return hit;
  // 未知 channel：片名字段存在就当作品留着（宁多勿漏，相关性排序会兜住）
  return { keep: true };
}

interface IqiyiAlbum {
  title?: string;
  img?: string;
  channel?: string;
  /** 正片才有：一段剧情简介 */
  introduction?: string;
  /** 正片才有：分集列表 */
  videos?: unknown[];
  /** 短视频才有：播放模式 */
  playMode?: number;
  /** 短视频才有：时长（毫秒）；正片这里是空 */
  duration?: number;
  /** 正片才有：'更新至 30 集' / '全 40 集' */
  subscriptContent?: string;
}

/**
 * 一条爱奇艺结果是不是「正片」（电影/剧集/动漫/综艺），而不是解说、片花、混剪。
 *
 * 光看 channel 不够：实测搜「庆余年」19 条里 14 条是 channel='片花,10'，但仍有
 * '娱乐,7' / '原创,27' 等其它代码混进来，而「未知代码一律保留」会把短视频全放行。
 * 可靠的判据是**字段形态**：
 *  - 正片有 introduction（剧情简介）与 videos（分集数组）；
 *  - 短视频有 playMode 与 duration（毫秒），且没有 introduction。
 * 因此先看字段，字段给不出结论时才回落到 channel 白名单。
 */
/**
 * 话题标签是短视频/解说的强特征（'#罗小黑战记学前篇'、'#庆余年 #范闲'）。
 * 爱奇艺偶尔把这类条目挂在正常 channel 下且不带 playMode，光靠字段判断会漏，
 * 所以再按标题形态兜一刀：标题里出现话题标签的一律不当联想候选。
 */
function looksLikeClipTitle(title: string): boolean {
  return /#[^#\s]{2,}/.test(title);
}
function isFullWork(album: IqiyiAlbum | undefined): boolean {
  if (!album) return false;
  if (Array.isArray(album.videos) && album.videos.length > 0) return true;
  if ((album.introduction || '').trim().length >= 10) return true;
  if (typeof album.playMode === 'number' || typeof album.duration === 'number') return false;
  return channelOf(album.channel).keep;
}

/** 爱奇艺搜索：拿片名 + 海报，过滤掉片花类短视频 */
async function iqiyiSuggest(q: string): Promise<SuggestItem[]> {
  const res = await fetchUpstream(IQIYI_SEARCH + '?key=' + encodeURIComponent(q), {
    timeoutMs: 6000,
    headers: { 'User-Agent': UA, Referer: 'https://www.iqiyi.com/', Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    data?: { templates?: { albumInfo?: IqiyiAlbum; itemList?: { albumInfo?: IqiyiAlbum }[] }[] };
  };
  const out: SuggestItem[] = [];
  const seen = new Set<string>();
  const push = (album: IqiyiAlbum | undefined) => {
    const title = (album?.title || '').trim();
    if (!title || seen.has(title)) return;
    const ch = channelOf(album?.channel);
    if (!ch.keep) return;
    if (!isFullWork(album)) return;
    if (looksLikeClipTitle(title)) return;
    seen.add(title);
    out.push({ text: title, title, cover: album?.img, typeName: ch.typeName, via: 'douban' });
  };
  for (const tpl of data?.data?.templates || []) {
    push(tpl?.albumInfo);
    for (const item of tpl?.itemList || []) push(item?.albumInfo);
  }
  return out;
}

/**
 * 相关性排序：正面命中排前面。
 * 完整命中 / 前缀命中 / 包含命中 / 其余，避免「简介里提到关键词」的条目抢到第一位。
 */
function rankByKeyword(q: string, items: SuggestItem[]): SuggestItem[] {
  const lower = q.toLowerCase();
  const score = (title: string): number => {
    const t = title.toLowerCase();
    if (t === lower) return 100;
    if (t.startsWith(lower)) return 90;
    if (t.includes(lower)) return 70;
    return 10;
  };
  return items
    .map((item) => ({ item, s: score(item.title) }))
    .sort((a, b) => b.s - a.s)
    .map(({ item }) => item);
}

/**
 * 拼音索引覆盖的豆瓣榜单。
 *
 * 实测（2026-11）：type=tv 只对「热门」以及具体剧种标签有数据，
 * `tag=最新 / 豆瓣高分` 一律返回空数组；而 `tag=国产剧 / 美剧 / 日剧 / 韩剧 / 综艺` 各 50 条。
 * 所以中文剧集侧用剧种标签补齐候选池，否则首字母（qyn、qbjsr）只能靠爱奇艺那几条命中。
 */
const PINDEX_TAGS: { type: 'movie' | 'tv'; tag: string }[] = [
  { type: 'movie', tag: '热门' },
  { type: 'movie', tag: '最新' },
  { type: 'movie', tag: '豆瓣高分' },
  { type: 'tv', tag: '热门' },
  { type: 'tv', tag: '国产剧' },
  { type: 'tv', tag: '美剧' },
  { type: 'tv', tag: '日剧' },
  { type: 'tv', tag: '韩剧' },
];

async function pinyinSuggest(q: string, limit: number): Promise<SuggestItem[]> {
  const [boards, iqiyi] = await Promise.all([
    Promise.all(PINDEX_TAGS.map((t) => fetchDoubanRecommend(t.type, t.tag, 0, 50).catch(() => []))),
    iqiyiSuggest(q).catch(() => [] as SuggestItem[]),
  ]);
  const pool: { title: string; cover?: string; typeName?: string }[] = [];
  const seen = new Set<string>();
  // 爱奇艺能按拼音串搜到东西时优先用它（相当于全站搜索，不受榜单限制）
  for (const item of iqiyi) {
    if (seen.has(item.title)) continue;
    seen.add(item.title);
    pool.push({ title: item.title, cover: item.cover, typeName: item.typeName });
  }
  for (const list of boards) {
    for (const item of list) {
      if (!item.title || seen.has(item.title)) continue;
      seen.add(item.title);
      pool.push({ title: item.title, cover: item.cover, typeName: item.isTv ? 'tv' : 'movie' });
    }
  }
  // 只用「整串缩写 / 前缀 / 全拼前缀 / 缩写包含」这几档（>=55）。
  // 子序列兜底（15 分）会把「zhidaojun」之类的词条也算命中，实测搜 zdj 全是「战斗机」，必须丢弃。
  return rankByPinyin(q, pool)
    .filter(({ score }) => score >= 55)
    .slice(0, limit)
    .map(({ item }) => ({ text: item.title, title: item.title, cover: item.cover, typeName: item.typeName, via: 'pinyin' as const }));
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
  if (!q) return NextResponse.json({ items: [] });

  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return NextResponse.json({ items: hit.items });

  let items: SuggestItem[] = [];
  try {
    if (looksLikePinyin(q)) {
      items = await pinyinSuggest(q, 8);
      // 拼音没命中时，再让爱奇艺按原串搜一次（用户可能直接打了英文片名）
      if (items.length === 0) items = rankByKeyword(q, await iqiyiSuggest(q)).slice(0, 8);
    } else {
      items = rankByKeyword(q, await iqiyiSuggest(q)).slice(0, 8);
    }
  } catch {
    items = [];
  }

  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { at: Date.now(), items });
  return NextResponse.json({ items });
}
