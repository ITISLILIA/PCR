/**
 * 播放器图标集（内联 SVG）。
 *
 * 为什么不复用 src/components/icon.tsx：那个文件是别人的模块（不在我的写权限内），
 * 且缺少播放/暂停/循环/随机/歌词等播放器专用图标。这里自建一套，笔画风格对齐
 * Heroicons outline（24x24、strokeWidth 1.8、圆角端点），视觉上与顶栏图标一致。
 */

type P = { className?: string };

const BASE = 'w-5 h-5';

function Svg({ children, className }: P & { children: React.ReactNode }) {
  return (
    <svg
      className={className || BASE}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

export function PlayIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PauseIcon({ className }: P) {
  return (
    <Svg className={className}>
      <rect x="7" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none" />
      <rect x="13.5" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PrevIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M18.5 5.5v13L9 12l9.5-6.5Z" fill="currentColor" stroke="none" />
      <rect x="5" y="5" width="2.4" height="14" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function NextIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M5.5 5.5v13L15 12 5.5 5.5Z" fill="currentColor" stroke="none" />
      <rect x="16.6" y="5" width="2.4" height="14" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function ListLoopIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 7h11l-2.5-2.5M20 17H9l2.5 2.5" />
      <path d="M17 7a3 3 0 0 1 3 3v1M7 17a3 3 0 0 1-3-3v-1" />
    </Svg>
  );
}

export function SingleLoopIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 7h11l-2.5-2.5M20 17H9l2.5 2.5" />
      <path d="M17 7a3 3 0 0 1 3 3v1M7 17a3 3 0 0 1-3-3v-1" />
      <text x="12" y="14.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">1</text>
    </Svg>
  );
}

export function ShuffleIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 7h3.5l3 10H14M20 7h-4l-3.2 10H8" />
      <path d="m17 4 3 3-3 3M17 14l3 3-3 3" />
    </Svg>
  );
}

export function VolumeIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z" />
      <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
    </Svg>
  );
}

export function MuteIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z" />
      <path d="m16 9.5 5 5M21 9.5l-5 5" />
    </Svg>
  );
}

export function LyricIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 6h10M4 11h7M4 16h9" />
      <path d="M16.5 19a3 3 0 0 0 3-3V7.5l2-1V15a3 3 0 0 1-3 3" />
      <circle cx="14.5" cy="19" r="2" />
    </Svg>
  );
}

export function MusicNoteIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M9 18V6l10-2v12" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="16.5" cy="16" r="2.5" />
    </Svg>
  );
}

export function PlusCircleIcon({ className }: P) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 8v8M8 12h8" />
    </Svg>
  );
}

export function HeartIcon({ className, filled }: P & { filled?: boolean }) {
  return (
    <Svg className={className}>
      <path
        d="M12 20s-7.5-4.6-7.5-9.6A4.4 4.4 0 0 1 12 7.4a4.4 4.4 0 0 1 7.5 3C19.5 15.4 12 20 12 20Z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Svg>
  );
}

export function DotsIcon({ className }: P) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="5.5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="18.5" r="1.5" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function ChevronUpIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="m6 14 6-6 6 6" />
    </Svg>
  );
}

export function ChevronDownIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="m6 10 6 6 6-6" />
    </Svg>
  );
}

export function SettingsIcon({ className }: P) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.94a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09A1.7 1.7 0 0 0 20.96 10H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.01Z" />
    </Svg>
  );
}

export function ExpandIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 9V4h5M20 15v5h-5M20 9V4h-5M4 15v5h5" />
    </Svg>
  );
}

export function QueueIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4 6h12M4 11h12M4 16h7" />
      <path d="M17.5 19a2 2 0 0 0 2-2v-7l1.5-.8" />
      <circle cx="15.5" cy="19" r="2" />
    </Svg>
  );
}

export function ClockSmallIcon({ className }: P) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Svg>
  );
}

export function SearchIcon({ className }: P) {
  return (
    <Svg className={className}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </Svg>
  );
}

export function RefreshIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M20 12a8 8 0 1 1-2.4-5.7" />
      <path d="M20 4v4h-4" />
    </Svg>
  );
}

export function TrashIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M4.5 7h15M9 7V5h6v2M6.5 7l.8 12.2a1 1 0 0 0 1 .8h7.4a1 1 0 0 0 1-.8L17.5 7" />
      <path d="M10 11v6M14 11v6" />
    </Svg>
  );
}

export function DownloadIcon({ className }: P) {
  return (
    <Svg className={className}>
      <path d="M12 4v10m0 0 3.5-3.5M12 14 8.5 10.5" />
      <path d="M5 17.5V19a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-1.5" />
    </Svg>
  );
}
