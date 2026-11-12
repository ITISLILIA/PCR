import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Providers } from '@/components/providers';
import { TvFocusRoot } from '@/components/tv-focus-root';
import { TvDeviceLinkReceiver } from '@/components/tv-device-link-receiver';
import { UpdateNotifier } from '@/components/update-notifier';

export const metadata: Metadata = {
  title: {
    default: 'PCR · Play / Cast / Rhythm — 影视 · 直播 · 音乐',
    template: '%s - PCR',
  },
  description:
    'PCR（Play / Cast / Rhythm）是一个免费的影视聚合平台：电影、电视剧、电视直播与音乐，无广告、安全，提供来自多个视频源的内容搜索与观看服务，无需注册即可使用。',
  manifest: '/manifest.webmanifest',
  // 图标与门户站（PCR-portal）同一套：同一张 artwork 导出的多尺寸 + 根目录 favicon.ico 兜底。
  // 只声明单张 512 时，抓取端只能拿大图缩放，小尺寸下易糊、看起来「没填满」。
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '48x48' },
      { url: '/icons/icon-96.png', sizes: '96x96', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  themeColor: '#0b101a',
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {/* 首屏前同步主题，避免亮暗闪烁 */}
        <script
          dangerouslySetInnerHTML={{
            // 与 src/components/theme.tsx 的 resolveThemeChoice / applyThemeToDocument 规则完全一致：
            // 五档主题（自动/亮色/暗色/番剧/听歌）→ .dark 类 + data-skin 属性，避免首屏闪色
            __html:
              "(function(){try{var t=localStorage.getItem('libretv-theme')||'dark';var r=document.documentElement;" +
              "var m=t==='light'?'light':(t==='anime'||t==='music')?'dark':t==='system'?(window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):'dark';" +
              "r.classList.toggle('dark',m==='dark');" +
              "var s=t==='anime'?'anime':t==='music'?'music':null;if(s){r.setAttribute('data-skin',s);}else{r.removeAttribute('data-skin');}" +
              "}catch(e){}})()",
          }}
        />
        {/* 电视端专用界面标记：首屏前同步，避免从手机版布局跳到电视版时闪一下。
            TV 壳设置里打开「电视端专用界面」后地址带 ?tv=1，这里把它固化下来；
            installTvFocus 与各处 isTvEnv 都认它。 */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var q=location.search;var on=/[?&]tv=1(&|$)/.test(q);" +
              "if(on){try{sessionStorage.setItem('pcr-tv-ui','1');}catch(e){}}" +
              "else{try{if(sessionStorage.getItem('pcr-tv-ui')==='1')on=true;}catch(e){}}" +
              "if(on){window.__PCR_TV_UI__=true;document.documentElement.classList.add('tv-mode');}" +
              "}catch(e){}})()",
          }}
        />
      </head>
      <body>
        <Providers>
          {/* Android TV 焦点层：只在电视环境激活（壳注入 __SHELL_PLATFORM__='androidtv'），浏览器/手机端渲染为 null */}
          <TvFocusRoot />
          {/* 设备互连接收端：只在电视环境（或 ?receiver=1）激活，其余渲染 null */}
          <TvDeviceLinkReceiver />
          {/* 全站新版本提示：启动后自动查一次下载站，有新版本在顶部弹提示条 */}
          <UpdateNotifier />
          {children}
        </Providers>
      </body>
    </html>
  );
}
