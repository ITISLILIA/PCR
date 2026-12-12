/**
 * QQ 音乐封面：只凭 albumMid 直接拼 URL，**不需要任何接口调用**。
 *
 * 规则来自拆包学习「我的歌词」(com.mylrc.mymusic) —— 它把封面做成纯字符串拼接，
 * 所以列表页一次能铺几百张图而不会被上游限流：
 *   https://y.qq.com/music/photo_new/T002R{size}x{size}M000{albumMid}.jpg
 *
 * 实测（2026-12-12，服务端直连）：
 *   · 真实 albumMid（范特西 000MkMni19ClKG）→ 200 image/jpeg，300x300 约 33KB、800x800 约 184KB；
 *   · 无效 / 空 albumMid → 404，可据此判断 mid 是否真实存在（不要拿它当"必然有图"）。
 *
 * 与网易云的差别：网易云封面必须调 song detail 拿 picUrl（旧 base64(picId) 公式已全面 404），
 * QQ 这条是纯构造，零延迟零限流 —— 拿到 albumMid 就等于拿到封面。
 */

export const QQ_COVER_SIZES = [300, 800] as const;
export type QqCoverSize = (typeof QQ_COVER_SIZES)[number];

/** QQ albumMid 形如 000MkMni19ClKG：14 位大小写字母+数字，不含 '-'。 */
const ALBUM_MID_RE = /^[A-Za-z0-9]{10,24}$/;

/**
 * 由 albumMid 拼 QQ 专辑封面地址。
 *
 * @param albumMid QQ 专辑 mid（song.album.mid）
 * @param size 300（列表用）或 800（播放页大图用）
 * @returns 封面 URL；albumMid 不合法时返回 null（调用方应保持占位图，而不是请求一个 404）
 */
export function qqCoverUrl(albumMid: string | null | undefined, size: QqCoverSize = 300): string | null {
  const mid = (albumMid ?? '').trim();
  if (!ALBUM_MID_RE.test(mid)) return null;
  return 'https://y.qq.com/music/photo_new/T002R' + size + 'x' + size + 'M000' + mid + '.jpg';
}

/**
 * 封面尺寸升级：列表用小图、播放页要大图时，把 300 换成 800，不用重新查接口。
 * 非 QQ photo_new 地址原样返回。
 */
export function upgradeQqCover(url: string | null | undefined, size: QqCoverSize): string | null {
  if (!url) return null;
  if (!url.includes('photo_new/T002R')) return url;
  return url.replace(/T002R\d+x\d+M000/, 'T002R' + size + 'x' + size + 'M000');
}
