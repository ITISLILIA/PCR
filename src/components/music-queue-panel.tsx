'use client';

/**
 * 播放队列浮层：当前队列、跳到任意一首、移除、清空。
 * 所有可点项带 data-tv-focusable，TV 上可用方向键 + OK 操作。
 */

import { cn } from '@/lib/utils';
import { useMusicPlayer } from '@/lib/music/player-store';
import { MusicNoteIcon, DotsIcon } from './music-icons';

export function MusicQueuePanel({ onClose }: { onClose: () => void }) {
  const queue = useMusicPlayer((s) => s.queue);
  const index = useMusicPlayer((s) => s.index);
  const jumpTo = useMusicPlayer((s) => s.jumpTo);
  const removeFromQueue = useMusicPlayer((s) => s.removeFromQueue);

  return (
    <div className="max-w-6xl mx-auto mt-2 mb-1 rounded-lg border border-line bg-card shadow-lg animate-slide-up">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-line">
        <p className="text-xs text-muted">播放队列（{queue.length} 首）</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-tv-focusable
            className="text-xs text-muted hover:text-content px-2 py-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={() => queue.forEach((q) => removeFromQueue(q.key))}
          >
            清空
          </button>
          <button
            type="button"
            data-tv-focusable
            className="text-xs text-muted hover:text-content px-2 py-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={onClose}
          >
            收起
          </button>
        </div>
      </div>
      <ul className="max-h-[38vh] overflow-y-auto scrollbar-thin py-1">
        {queue.map((item, i) => (
          <li key={item.key}>
            <div
              className={cn(
                'flex items-center gap-2 px-3 py-1.5 text-sm',
                i === index ? 'text-accent bg-hover' : 'text-content hover:bg-hover'
              )}
            >
              <button
                type="button"
                data-tv-focusable
                className="flex-1 min-w-0 flex items-center gap-2 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onClick={() => jumpTo(i)}
                title="播放这首"
              >
                {i === index ? <MusicNoteIcon className="w-4 h-4 shrink-0" /> : <span className="w-4 text-[11px] text-faint shrink-0 text-right">{i + 1}</span>}
                <span className="truncate">{item.track.name}</span>
                <span className="text-xs text-faint truncate hidden sm:inline">{item.track.artist.join(' / ')}</span>
              </button>
              <button
                type="button"
                data-tv-focusable
                aria-label="从队列移除"
                title="从队列移除"
                className="p-1 rounded text-faint hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                onClick={() => removeFromQueue(item.key)}
              >
                <DotsIcon className="w-4 h-4" />
              </button>
            </div>
          </li>
        ))}
        {queue.length === 0 && <li className="px-3 py-6 text-center text-xs text-faint">播放队列为空</li>}
      </ul>
    </div>
  );
}
