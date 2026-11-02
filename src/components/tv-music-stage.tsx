'use client';

import { trackCoverUrl, coverProxyUrl } from '@/lib/music/api-client';
import { useMusicPlayer } from '@/lib/music/player-store';
import { useMusicPlayerActions } from '@/components/music-player-actions';
import { cn } from '@/lib/utils';

/**
 * 听歌页的 TV 大屏舞台：**大封面 + 常显滚动歌词 + 遥控可点的大按钮**。
 * 只在电视视口下由 /music 页面渲染（普通浏览器/手机不加载本组件）。
 *
 * 布局：宽屏（>=1280px）左侧封面/信息、右侧歌词常显；窄屏上下堆叠。
 * 遥控：所有按钮带 data-tv-focusable，方向键可聚焦，OK 触发；歌词行可聚焦，OK 跳转到该句。
 */
/** 收听中/暂停时都展示的大屏舞台；没有曲目时缩成引导卡片，避免电视首屏被空封面占满 */
export function TvMusicStage() {
  const track = useMusicPlayer((s) => s.track);
  const position = useMusicPlayer((s) => s.currentTime);
  const duration = useMusicPlayer((s) => s.duration);
  const playing = useMusicPlayer((s) => s.playing);
  const buffering = useMusicPlayer((s) => s.buffering);
  const error = useMusicPlayer((s) => s.error);
  const toggle = useMusicPlayer((s) => s.toggle);
  const actions = useMusicPlayerActions();
  const seek = actions.seek;

  // 歌词常显面板已按需求移除：歌词会挤占听歌页内容。全屏模式里仍可看歌词。

  // 服务端取链返回的 cover 优先：本地 base64(picId) 公式已失效。
  // 必须用订阅（useMusicPlayer((s)=>s.cover)）而不是 getState()，否则封面异步到达时不会重渲染。
  const fetchedCover = useMusicPlayer((s) => s.cover);
  const coverUrl = fetchedCover ?? trackCoverUrl(track) ?? undefined;
  const cover = coverUrl ? coverProxyUrl(coverUrl) ?? coverUrl : undefined;
  const progress = duration > 0 ? Math.min(1, position / duration) : 0;

  return (
    <section
      aria-label="电视听歌舞台"
      className="rounded-2xl border border-line bg-card p-6 xl:p-8 grid grid-cols-1 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-8"
    >
      <div className="flex flex-col items-center text-center min-w-0">
        <div className="w-full max-w-[20rem] aspect-square rounded-2xl overflow-hidden bg-chip shadow-2xl">
          {cover ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={cover} alt="" className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-6xl text-faint">♪</div>
          )}
        </div>
        <h2 className="mt-5 text-2xl font-bold text-content truncate max-w-full">{track?.name ?? '还没有在播放的歌曲'}</h2>
        <p className="text-base text-muted truncate max-w-full">{track ? track.artist.join(' / ') : '在下方大屏歌单里选一首吧'}</p>
        {track?.album ? <p className="text-sm text-faint truncate max-w-full">{track.album}</p> : null}
        {error ? <p className="text-sm text-danger mt-1">{error}</p> : null}

        <div className="w-full mt-4">
          <div className="h-1.5 rounded-full bg-chip overflow-hidden">
            <div className="h-full bg-accent transition-[width] duration-300" style={{ width: (progress * 100).toFixed(2) + '%' }} />
          </div>
          <div className="flex justify-between text-xs text-faint mt-1 font-mono tabular-nums">
            <span>{fmt(position)}</span>
            <span>{fmt(duration)}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3 mt-5">
          <BigButton label="上一首" onClick={() => actions.prev()}>⏮</BigButton>
          <BigButton label={playing ? '暂停' : '播放'} primary onClick={toggle}>{buffering ? '…' : playing ? '⏸' : '▶'}</BigButton>
          <BigButton label="下一首" onClick={() => actions.next()}>⏭</BigButton>
          <BigButton label="快退 10 秒" onClick={() => seek(Math.max(0, position - 10))}>-10s</BigButton>
          <BigButton label="快进 10 秒" onClick={() => seek(Math.min(duration || 0, position + 10))}>+10s</BigButton>
        </div>
        <p className="text-xs text-faint mt-4">遥控：◀ ▶ 移动焦点 · OK 播放/暂停 · 歌词行 OK 跳句</p>
      </div>
    </section>
  );
}

function BigButton({ label, onClick, primary, children }: { label: string; onClick: () => void; primary?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      data-tv-focusable
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'inline-flex items-center justify-center rounded-full transition-colors font-medium',
        primary ? 'w-16 h-16 text-2xl bg-accent text-on-accent hover:bg-accent-hover' : 'min-w-[3.5rem] h-12 px-4 text-base bg-chip text-content border border-line hover:bg-hover'
      )}
    >
      {children}
    </button>
  );
}

function fmt(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  return String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

export default TvMusicStage;