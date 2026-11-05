import type { MusicTrack } from '@/lib/types';

/**
 * 系统级「正在播放」元数据规范化（MediaSession / 通知栏 / 锁屏 / 车机 / 智能音箱）。
 *
 * 各家系统读的是 W3C Media Session 规定的几个字段，规范里有明确限制：
 * - title / artist / album 都是**单行纯文本**，不接受换行、制表符、连续空白，
 *   也不能是空串——空串会让部分系统（含安卓「原子随身听」）回退显示成 URL 文件名；
 * - artist 多个歌手用「, 」分隔（英文逗号 + 空格是 ID3 / iTunes 的实际惯例），
 *   不是「/」，也不是「、」；
 * - artwork 必须是可解码的图片地址，且尺寸要真实（sizes 写错会让系统放弃解码）。
 */

/** 单行化：把换行/制表符/连续空白压成一个空格，并去掉首尾空白 */
export function oneLine(text: string | undefined | null): string {
  if (!text) return '';
  return text.replace(/[\r\n\t\u00a0]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** 歌手规范化：去空、去重、用「, 」连接 */
export function normalizeArtists(artists: string[] | undefined): string {
  const list = (artists ?? [])
    .map((a) => oneLine(a))
    .filter((a) => a && a !== '未知歌手' && a.toLowerCase() !== 'unknown');
  return [...new Set(list)].join(', ');
}

/** 专辑规范化：未知专辑一律留空（系统会显示「未知专辑」，比塞一个假名字干净） */
export function normalizeAlbum(album: string | undefined): string {
  const a = oneLine(album);
  if (!a || a === '未知专辑' || a.toLowerCase() === 'unknown') return '';
  return a;
}

export interface NowPlayingMeta {
  title: string;
  artist: string;
  album: string;
}

/**
 * 生成符合规范的元数据。
 * title 兜底成「未知曲目」而不是空串：空标题在通知栏上会显示成应用名，更难看。
 */
export function nowPlayingMeta(track: MusicTrack | null | undefined): NowPlayingMeta {
  if (!track) return { title: '', artist: '', album: '' };
  const title = oneLine(track.name) || '未知曲目';
  return {
    title,
    artist: normalizeArtists(track.artist),
    album: normalizeAlbum(track.album),
  };
}

/** MediaSession 的 artwork 列表：同一张图声明多种尺寸，系统按需挑 */
export function artworkEntries(url: string | undefined | null): { src: string; sizes: string; type: string }[] {
  const src = (url ?? '').trim();
  if (!/^(https?:|data:image)/i.test(src)) return [];
  const isPng = src.toLowerCase().indexOf('.png') >= 0;
  const type = isPng ? 'image/png' : 'image/jpeg';
  // 网易云封面 URL 支持 param= 控尺寸；注意该参数对非网易云 CDN 无效，写错尺寸会让
  // 部分系统放弃解码，所以只声明一个系统通用的 512，不做假尺寸。
  return [{ src, sizes: '512x512', type }];
}
