// 采集站（Apple CMS 资源站）描述
export interface SourceConfig {
  /** 唯一标识，如 "custom_0"；内置源直接用短名 */
  key: string;
  name: string;
  /** API 根地址，如 https://example.com/api.php/provide/vod */
  url: string;
  /** 可选：详情页根地址（部分源需要爬详情页提取 m3u8） */
  detail?: string;
  isAdult?: boolean;
}

export interface SearchResultItem {
  sourceKey: string;
  sourceName: string;
  vodId: string;
  name: string;
  pic?: string;
  typeName?: string;
  year?: string;
  area?: string;
  remarks?: string;
  /** 自定义源的 API 地址，详情请求需要 */
  sourceUrl?: string;
  isAdult?: boolean;
}

export interface VideoInfo {
  title?: string;
  cover?: string;
  desc?: string;
  typeName?: string;
  year?: string;
  area?: string;
  director?: string;
  actor?: string;
  remarks?: string;
  sourceKey: string;
  sourceName: string;
  sourceUrl?: string;
}

export interface VideoDetail {
  episodes: string[];
  videoInfo: VideoInfo;
}

export interface DoubanItem {
  id: string;
  title: string;
  cover: string;
  rating?: string;
  isTv?: boolean;
}

export interface SourceSearchOutcome {
  sourceKey: string;
  ok: boolean;
  list: SearchResultItem[];
  error?: string;
  /** 因超时失败：源可能只是慢，前端以琥珀色区分于真正的失败 */
  timedOut?: boolean;
  /** 该源搜索总耗时（ms），用于健康徽章 */
  ms?: number;
}

// —— 画质（按「源 + 影片」记录） ——

/**
 * 画质记录条目。
 * `height` 为视频高度（像素），undefined 表示探测过但测不出（单码率 m3u8 / 直链）。
 * `from` 区分来源：play 是播放器实测的真实分辨率（权威），probe 是解析 m3u8 推断值。
 */
export interface QualityEntry {
  height?: number;
  from: 'play' | 'probe';
  /**
   * 探测失败原因（如 `HTTP 403`、`请求超时`）。
   * 有值 = 这次压根没探到；无值而 height 也缺失 = 探到了但源站没写画质信息。
   * 两者在 UI 上都显示「未知」，靠这个字段区分出「源站不给」和「我们没够着」。
   */
  error?: string;
  /** 记录时间（epoch ms），用于 LRU 淘汰与失败重试 */
  timestamp: number;
}

/** 画质探测请求条目：源配置 + 影片 ID */
export interface QualityProbeItem {
  source: SourceConfig;
  id: string;
}

/** 画质探测结果；height 缺失代表「测不出」而非失败失败（error 有值时才是失败） */
export interface QualityProbeResult {
  sourceKey: string;
  vodId: string;
  height?: number;
  error?: string;
}

// —— API 响应结构 ——

export interface SearchResponse {
  list: SearchResultItem[];
  failures: { sourceKey: string; error: string; timedOut?: boolean }[];
}

/** /api/search?stream=1 的 NDJSON 事件：逐源推送 + 最终聚合 */
export type SearchStreamEvent =
  | ({ type: 'source' } & SourceSearchOutcome)
  | { type: 'done'; list: SearchResultItem[]; failures: SearchResponse['failures'] };

export interface DoubanResponse {
  items: DoubanItem[];
}

export interface BangumiCalendarDay {
  /** 1=周一 … 7=周日 */
  weekday: number;
  items: DoubanItem[];
}

export interface BangumiCalendarResponse {
  days: BangumiCalendarDay[];
}

export interface AuthStatusResponse {
  /** 服务器是否配置了 PASSWORD */
  passwordRequired: boolean;
  /** 当前会话是否已验证 */
  verified: boolean;
  /** 服务端以 AUTH_DISABLED=1 关闭了密码校验（此时 verified 恒为 true） */
  authDisabled?: boolean;
  version: string;
  /** 部署者通过 DEFAULT_SOURCES 环境变量预置的采集站（未配置时为空数组） */
  defaultSources: SourceConfig[];
  /** 部署者通过 DEFAULT_LIVE_SOURCES 环境变量预置的直播源（未配置时为空数组） */
  defaultLiveSources: LiveSourceConfig[];
  /** 部署者通过 DEFAULT_SUBSCRIPTIONS 环境变量预置的 SourceList 订阅链接（未配置时为空数组） */
  defaultSubscriptions: { url: string; name?: string; refreshDays?: number }[];
  /** 部署者通过 DEFAULT_RECOMMEND_SOURCE 环境变量指定的首页推荐数据源默认值（未配置时为 null） */
  defaultRecommendSource: 'douban' | 'bangumi' | 'hot-list' | null;
  /** 部署者通过 DEFAULT_IMAGE_MODE 环境变量指定的封面图加载方式默认值（未配置时为 null） */
  defaultImageMode: 'direct' | 'proxy' | null;
}

// —— 直播 / IPTV ——

/** 直播源（M3U 订阅）配置 */
export interface LiveSourceConfig {
  key: string;
  name: string;
  /** M3U 订阅地址 */
  url: string;
  /** 可选：XMLTV 节目单地址 */
  epg?: string;
}

/** 单个直播频道（由 M3U 解析得到） */
export interface LiveChannel {
  /** tvg-id 优先，缺失时由 URL 生成的稳定短 id */
  id: string;
  name: string;
  url: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  /** M3U 的 tvg-name 属性（原始台名） */
  rawName?: string;
}

export interface LivePlaylistResponse {
  /** 订阅名（M3U 无名时为空） */
  name?: string;
  channels: LiveChannel[];
  groups: string[];
}

/** 单条节目单条目（XMLTV programme） */
export interface EpgProgram {
  channelId: string;
  /** epoch ms */
  start: number;
  /** epoch ms */
  stop: number;
  title: string;
  desc?: string;
}

export interface LiveEpgResponse {
  channelId: string;
  current?: EpgProgram;
  next?: EpgProgram;
  programs: EpgProgram[];
}

// —— 数据源订阅 ——

/** 订阅条目未被导入（跳过）的原因分类 */
export type SubscriptionSkipReason =
  /** Spider 类站点（csp_* / jar / js / py），需 TVBOX 引擎才能运行 */
  | 'spider'
  /** 仅提供 XML 接口或不支持的类型 */
  | 'xml'
  /** 站点自身标记为不可搜索（本站只有搜索入口，导入后无法使用） */
  | 'unsearchable'
  /** 直播源不是 M3U 播放列表（如 txt 频道列表、单仓 JSON） */
  | 'nonM3uLive'
  /** 接口目录条目自身标记 enabled: false（发布者主动停用，不是异常） */
  | 'disabled'
  /** 地址非法、非 http(s) 或未通过服务端公网校验 */
  | 'invalidUrl';

/** 订阅解析统计：说明跳过与截断情况，用于导入结果提示 */
export interface SubscriptionParseStats {
  /** 识别出的订阅格式 */
  format: 'libretv' | 'tvbox' | 'source-catalog';
  /** 被跳过的条目总数 */
  skipped: number;
  /** 跳过原因分类计数 */
  skippedByReason: Partial<Record<SubscriptionSkipReason, number>>;
  /** 被跳过条目的名称示例（最多 3 个），便于用户定位 */
  skippedSamples?: string[];
  /** 因超出数量上限被截断的条目数 */
  truncated: number;
}

/**
 * 远程订阅解析结果。
 * `sources` 为点播源（Apple CMS 采集站），`liveSources` 为直播源（M3U + 可选 EPG）。
 * 兼容三种订阅格式：PCR-SourceList JSON、TVBOX 配置 JSON（`sites` / `lives`）、
 * 接口目录（裸数组 `{name, baseUrl, enabled}`，仅点播）。
 * 老格式订阅只有 `sources`，此时 `liveSources` 为空数组。
 */
export interface SourceListPayload {
  /** 订阅列表自带名称 */
  name?: string;
  sources: Omit<SourceConfig, 'key'>[];
  liveSources: Omit<LiveSourceConfig, 'key'>[];
  /** 解析统计（格式、跳过与截断），老数据可能缺失 */
  stats?: SubscriptionParseStats;
}

// —— 听歌（音乐模块） ——

/**
 * 音源协议类型：
 * - `gdstudio`：聚合代理（types=search|url|lyric|pic，source 参数指定原生平台）
 * - `netease-cloud`：预留的网易云直连适配器（当前同样以 gdstudio 协议实现，便于以后换源）
 * - `kuwo`：酷我音乐（kuwoMusicApi 公共部署，/kuwo/search、/kuwo/url、/kuwo/lrc 三条腿）
 */
export type MusicSourceType = 'gdstudio' | 'netease-cloud' | 'kuwo' | 'luoxue';

/** 音乐搜索的子类型 */
export type MusicSearchType = 'song' | 'album' | 'artist' | 'playlist';

/** 音乐音源配置（内置 + 用户自定义 + 环境变量预置共用） */
export interface MusicSourceConfig {
  /** 唯一标识，如 'gdstudio' */
  key: string;
  /** 展示名（中文） */
  name: string;
  /** 音源 API 根地址 */
  url: string;
  type: MusicSourceType;
  /** 是否启用（缺省视为启用） */
  enabled?: boolean;
  /** 该音源支持的搜索子类型，缺省 ['song'] */
  searchTypes?: MusicSearchType[];
}

/** 一首歌（搜索结果、歌单条目、播放队列共用） */
export interface MusicTrack {
  /** 归属音源 key（请求时优先用它选择适配器） */
  sourceKey: string;
  /** 音源内 id（网易云为纯数字字符串） */
  id: string;
  /** 原生平台标识：netease / tencent / kugou / kuwo / migu / joox ... */
  source: string;
  name: string;
  /** 演唱者列表（已拆分，不是 "a,b" 字符串） */
  artist: string[];
  album: string;
  albumId?: string;
  /** 封面 id（gdstudio types=pic 用） */
  picId?: string;
  /** 取直链用的 id，缺省回退到 id */
  urlId?: string;
  /** 取歌词用的 id，缺省回退到 id */
  lyricId?: string;
  /** 酷狗歌词内容 hash；与播放 id 独立 */
  lyricHash?: string;
  /** 时长（秒），取不到时为 0 */
  duration: number;
}

export interface MusicAlbum {
  id: string;
  name: string;
  artist: string[];
  picId?: string;
  picUrl?: string;
  publishTime?: string;
  trackCount?: number;
  source: string;
}

export interface MusicPlaylist {
  id: string;
  name: string;
  cover?: string;
  creator?: string;
  trackCount?: number;
  description?: string;
  source: string;
}

export interface MusicArtist {
  id: string;
  name: string;
  picUrl?: string;
  albumSize?: number;
  source: string;
  /** 别名（网易云 artist.alias，如 周杰伦 → ['Jay Chou','周董']） */
  alias?: string[];
  /** 歌手简介（artist.briefDesc，歌手页展示用） */
  briefDesc?: string;
  /** 单曲数（artist.musicSize） */
  musicSize?: number;
  /** 粉丝数（artist.fansCount，可能缺失） */
  fansCount?: number;
}

/** 歌词：原文 + 翻译 + 罗马音（后两者可能缺失） */
export interface MusicLyric {
  lrc?: string;
  tlyric?: string;
  rlyric?: string;
  /**
   * 逐字歌词（网易云 YRC 原始文本：`[startMs,durMs]字(relMs,durMs,0)...`，公开格式规范见
   * https://docs.lyricify.app/lyrics/guide/ ，非本项目的实测上游样本）。
   * 与 lrc 同级：上游有就透传，没有就留空。yrc-only（lrc/tlyric 为空）是合法的。
   * 解析与降级见 lrc-parse.ts 的 parseSyncedLyric(lrc, tlyric, yrc, krc)。
   */
  yrc?: string;
  /** 已解码 KRC：行绝对时间，字标签为行内相对毫秒与持续时长 */
  krc?: string;
}

/** 取播放直链的结果：失败时不抛错，用 error 说明（中文） */
export interface MusicUrlResult {
  /** 直链（mp3/m4a/flac），失败时无此字段 */
  url?: string;
  /** 码率 kbps */
  br: number;
  /** 字节数 */
  size?: number;
  /** 直链过期时间（epoch ms） */
  expiresAt?: number;
  /** 是否为试听片段 */
  trial?: boolean;
  /** 失败原因（中文） */
  error?: string;
}

/** 榜单条目（热歌榜/新歌榜等） */
export interface MusicChart {
  key: string;
  name: string;
  source: string;
  cover?: string;
  trackIds?: string[];
}

/** /api/music/search 响应 */
export interface MusicSearchResponse {
  sourceKey: string;
  type: MusicSearchType;
  list: MusicTrack[];
  /** type=album 时的专辑结果 */
  albums?: MusicAlbum[];
  /** type=artist 时的歌手结果 */
  artists?: MusicArtist[];
  /** type=playlist 时的歌单结果 */
  playlists?: MusicPlaylist[];
  total?: number;
  error?: string;
}

/** /api/music/charts 响应 */
export interface MusicChartsResponse {
  charts: MusicChart[];
  error?: string;
}

/** /api/music/detail 响应（专辑/歌单/歌手三选一） */
export interface MusicDetailResponse {
  track?: MusicTrack;
  album?: MusicAlbum;
  playlist?: MusicPlaylist;
  playlistTracks?: MusicTrack[];
  artist?: MusicArtist;
  /**
   * 歌手页的专辑列表（只有 type='artist' 会带）。
   * 以前点歌手只能拿到 50 首热歌，看不到 TA 发过哪些专辑。
   */
  albums?: MusicAlbum[];
  error?: string;
}

/** /api/music/lyric 响应 */
export interface MusicLyricResponse {
  lyric: MusicLyric;
  error?: string;
}

/**
 * /api/music/url 响应（**全项目唯一正式定义**）。
 *
 * 同时用作服务端 `resolveMusicUrl()` 的返回类型：`src/lib/music/server.ts` 与
 * `src/lib/music/api-client.ts` 都从这里 import，禁止再各自声明同名接口（曾出现三份定义漂移）。
 */
export interface MusicUrlResponse extends MusicUrlResult {
  sourceKey: string;
  id: string;
  /** 实际提供直链的音源：可能因版权差异换到另一个音源（如网易云没货、Joox 有） */
  resolvedSource?: string;
  /**
   * 封面图 URL（服务端现取，前端无法自算）。
   * 网易云旧公式 base64(picId) 已失效（实测 404），必须由 song detail 的
   * album.picUrl 提供，这里随取链一并下发，省掉一次单独请求。
   */
  cover?: string;
  /** 曲目元信息（换源时是实际播放的那一条），壳取链后可直接交给原生播放器 */
  track?: MusicTrack;
}

/** 客户端取词直链的返回（历史命名，等价于 MusicUrlResponse，保留兼容） */
export type MusicUrlPayload = MusicUrlResponse;

/** 兼用别名：早期文档里写作 MusicLyricResult */
export type MusicLyricResult = MusicLyric;

// —— 番剧（Kazumi 规则体系） ——

/**
 * 一条 XPath 选择器，最多 8 段：例如 ["div.anime-title", "ul li", "a", "href"]。
 * 最后一段若不是标签名，则视为取属性（href/src/innerHTML...）。
 */
export type AnimeRuleSelectors = [string, string?, string?, string?, string?, string?, string?, string?];

/** 番剧采集规则（兼容 Kazumi 规则格式 + JSONPath 规则） */
export interface AnimeRule {
  /** 本地注册表内的唯一 key */
  key: string;
  /** 番剧站名称 */
  name: string;
  version: string;
  /** 站点根地址 */
  baseUrl: string;
  /** 搜索地址模板，{keyword} 会被 URL 编码后的关键词替换 */
  searchUrl: string;
  /** 搜索结果条目容器（XPath；JSONPath 规则用 $.data[*] 形式） */
  searchList?: string;
  searchName?: string;
  searchResult?: string;
  searchCover?: string;
  /** 通常为跳转详情页的链接 */
  searchChapter?: string;
  /** 详情页「线路」容器 */
  chapterRoads?: string;
  /** 线路内剧集列表 */
  chapterResult?: string;
  /** 规则类型；缺省视为 'xpath' */
  sourceType?: 'xpath' | 'jsonpath';
  /** 是否用 Kazumi 原生播放器（网页端仅作提示，不影响解析） */
  useNativePlayer?: boolean;
  headers?: Record<string, string>;
  /** 原始文本，便于导出/分享 */
  raw?: string;
  enabled?: boolean;
}

/** 番剧搜索结果条目 */
export interface AnimeResultItem {
  id: string;
  title: string;
  cover?: string;
  altTitle?: string;
  detailUrl: string;
  sourceKey: string;
  sourceName: string;
}

/** 番剧剧集 */
export interface AnimeEpisode {
  id: string;
  name: string;
  /** 播放地址（m3u8 或跳转地址） */
  url: string;
  /** 0 基序号 */
  index: number;
  roadIndex?: number;
  roadName?: string;
}

/** 番剧详情（含线路/剧集） */
export interface AnimeDetail {
  sourceKey: string;
  sourceName: string;
  url: string;
  title: string;
  cover?: string;
  altTitle?: string;
  description?: string;
  episodes: AnimeEpisode[];
  roads?: { name: string; episodes: AnimeEpisode[] }[];
}

/** /api/anime/search 响应 */
export interface AnimeSearchResponse {
  sourceKey: string;
  list: AnimeResultItem[];
  error?: string;
}

/** /api/anime/rule 响应 */
export interface AnimeRuleListResponse {
  rules: AnimeRule[];
  error?: string;
}

/** 弹幕条目（时间单位：秒） */
export interface DanmakuItem {
  time: number;
  text: string;
  /** #rrggbb */
  color?: string;
  mode?: 'scroll' | 'top' | 'bottom';
  size?: number;
  userId?: string;
}

/** 弹幕库匹配到的剧集 */
export interface DanmakuEpisodeRef {
  animeId: number;
  animeTitle: string;
  episodeId: number;
  episodeTitle: string;
}

// —— 主题（亮暗 × 皮肤） ——

/** 亮暗底色（原 ThemeChoice 语义，保持兼容） */
export type ThemeMode = 'light' | 'dark' | 'system';

/** 视觉皮肤（与亮暗正交）：default=原赛博风，anime=番剧樱粉，music=听歌紫蓝 */
export type ThemeSkin = 'default' | 'anime' | 'music';

export interface ThemeSettings {
  mode: ThemeMode;
  skin: ThemeSkin;
}

// —— 壳桥接（WebView / Electron 壳注入的三端统一协议） ——

/** 壳平台标识 */
export type ShellPlatform = 'android' | 'androidtv' | 'windows' | 'web';

/** 壳媒体元数据（锁屏/通知栏/桌面歌词展示用） */
export interface MediaMeta {
  title: string;
  artist?: string;
  album?: string;
  /** 封面绝对 URL */
  artwork?: string;
  /** 时长（秒） */
  duration?: number;
  /** 曲目 id，便于去重 */
  id?: string;
  isLive?: boolean;
}

/** 壳能力与设备信息（device-info 的应答） */
export interface ShellDeviceInfo {
  platform: ShellPlatform;
  osVersion?: string;
  appVersion?: string;
  screen: { width: number; height: number };
  gpuEnhance: boolean;
  hasTouch: boolean;
  isTv: boolean;
}
