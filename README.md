# PCR · Play / Cast / Rhythm

影视 / 直播 / 音乐聚合客户端。手机、电视、电脑全平台覆盖，服务端内置，**打开即用，无需任何配置**。

- **Play** 🎬 — 电影、电视剧、综艺、动漫聚合搜索，多路来源自动选优
- **Cast** 📺 — 央视 / 卫视 / 地方台直播，央视频官方源内置
- **Rhythm** 🎵 — 曲库搜索、排行榜、歌单导入，逐字歌词与沉浸歌词舞台

## 关于本仓库（开源版）

本仓库是 **PCR 的开源版本**，采用**精简源配置**：

| 模块 | 开源版配置 |
|---|---|
| 点播源 | 3 路公开 CMS 采集站（见 `.env.slim`） |
| 音乐源 | 网易云 |
| 直播源 | 央视频官方源（代码内置，无需配置） |
| 小北源 | ❌ **不包含** |

小北源（`flymusics:` 伪协议，含第三方私有加密协议与本地索引）**不在本仓库内**——该协议属第三方私有实现，不宜在公开仓库分发。仓库里保留了协议相关的接口代码结构，但默认源配置不启用它。

需要更多点播源或 IPTV 直播订阅，可自行在 `.env.local` 中配置 `DEFAULT_SOURCES` / `DEFAULT_LIVE_SOURCES`（格式见 `.env.example`）；也可从 [下载站](https://www.lili123.eu.org/download/libretv/) 获取预置了更多来源的预编译安装包。

## 下载

预编译安装包（安卓 / TV / Windows / macOS）见仓库 **Releases**，或 [下载站](https://www.lili123.eu.org/download/libretv/)。
国内网络建议用下载站的直连链接（不经过 CDN 中转，速度更快）。

## 快速开始

### 开发

```bash
cp .env.example .env.local   # 设置 PASSWORD
npm install
npm run dev                  # http://localhost:8080（默认端口）
```

### 生产（内嵌服务端，用于桌面壳 / 安卓内嵌）

```bash
DOCKER_BUILD=1 npm run build       # 生成 .next/standalone
node desktop-mobile/windows/scripts/build-web.cjs   # 整理为壳内 web/
```

### 构建客户端

```bash
# 安卓 APK
cd desktop-mobile/android && ../_tools/gradle-8.9/bin/gradle :app:assembleRelease
# 安卓 TV APK
cd desktop-mobile/androidtv && ../_tools/gradle-8.9/bin/gradle :app:assembleRelease
# Windows / macOS
cd desktop-mobile/windows
node scripts/build-win.cjs
node scripts/build-mac.cjs --arch both
```

产物统一命名为 `PCR-<系统>-<版本>[-lite][-架构].<ext>`。

## 技术栈

Next.js 15（App Router）· TypeScript · Tailwind CSS · ArtPlayer + hls.js · zustand · Dexie

## 协议与来源

本项目遵循 **AGPL-3.0** 开源，详见 [LICENSE](./LICENSE)。

本项目衍生自 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV)（同为 AGPL-3.0），
在其 Next.js 版本基础上独立开发：新增听歌模块、设备互联（遥控 / 互传 / 推屏）、
影视播放器影院化改版与多端客户端封装。依据 AGPL 要求，保留上游来源声明。

上游原项目的文档与发布流程不再适用于本分支，相关运营链接已移除。

## 免责声明

本项目仅供学习与技术交流。所有内容均来自公开网络，本项目不存储任何视频文件，
亦不对第三方来源的可用性与内容负责。
