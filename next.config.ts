import type { NextConfig } from 'next';
import fs from 'node:fs';
import path from 'node:path';

/** 版本号以 package.json 为单一来源，构建时注入 process.env.APP_VERSION（/api/status 使用） */
function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 发版防漏改：客户端更新提示读的是 src/lib/client-version.ts 的 CLIENT_VERSION，
 * 而 /api/status 与壳的 package.json 各有自己的版本号。2.0.42～2.0.54 发版时都漏了它，
 * 导致 APK 里烙着旧版本号、更新检查失真。这里在构建期把几处对齐检查一遍，不一致直接让构建失败。
 * 想跳过（如本地调试）设 SKIP_VERSION_CHECK=1。
 */
function assertVersionConsistency(): void {
  if (process.env.SKIP_VERSION_CHECK === '1') return;
  const root = process.cwd();
  const clientTs = fs.readFileSync(path.join(root, 'src/lib/client-version.ts'), 'utf8');
  const client = (clientTs.match(/export const CLIENT_VERSION = '([^']+)'/) || [])[1];
  if (!client) throw new Error('[version] 读不到 src/lib/client-version.ts 的 CLIENT_VERSION');
  // 允许单平台小补丁的 sp 后缀：2.0.75-sp1（主版本不动，只递增 sp）
  if (!/^\d+\.\d+\.\d+(-sp\d+)?$/.test(client)) {
    throw new Error('[version] CLIENT_VERSION 必须是 X.Y.Z 或 X.Y.Z-spN，当前：' + client);
  }

  /**
   * 逐个平台对账。
   *
   * 历史上版本号散在五处，改漏一处的后果很实在：客户端更新提示一直弹
   * （CLIENT_VERSION 落后于 LATEST_VERSION.txt），或者热更新的 minAppVersion
   * 判定错位（web 包比 APK 新，装上就缺接口）。所以这里不一致直接让构建失败。
   *
   * 找不到的文件跳过 —— Docker 构建只拷 LibreTV，没有 desktop-mobile。
   */
  const checks: { label: string; file: string; pattern: RegExp }[] = [
    { label: 'package.json', file: path.join(root, 'package.json'), pattern: /^\s*"version"\s*:\s*"([^"]+)"/m },
    {
      label: 'android',
      file: path.join(root, '..', 'desktop-mobile', 'android', 'app', 'build.gradle'),
      pattern: /^[ \t]*versionName[ \t]+"([^"]+)"/m,
    },
    {
      label: 'androidtv',
      file: path.join(root, '..', 'desktop-mobile', 'androidtv', 'app', 'build.gradle.kts'),
      pattern: /^[ \t]*versionName[ \t]*=[ \t]*"([^"]+)"/m,
    },
    {
      label: 'windows',
      file: path.join(root, '..', 'desktop-mobile', 'windows', 'package.json'),
      pattern: /^\s*"version"\s*:\s*"([^"]+)"/m,
    },
  ];

  const drift: string[] = [];
  for (const c of checks) {
    if (!fs.existsSync(c.file)) continue;
    const hit = fs.readFileSync(c.file, 'utf8').match(c.pattern);
    if (!hit) continue;
    if (hit[1] !== client) drift.push(c.label + '=' + hit[1]);
  }
  if (drift.length > 0) {
    throw new Error(
      '[version] 版本号不一致：CLIENT_VERSION=' + client + '，但 ' + drift.join('、') +
        '。PCR 只有一个版本号，发版前请把这几个文件一起改。',
    );
  }
  if (process.env.APP_VERSION && process.env.APP_VERSION !== client) {
    throw new Error('[version] APP_VERSION(' + process.env.APP_VERSION + ') 与 CLIENT_VERSION(' + client + ') 不一致');
  }
}
assertVersionConsistency();

const nextConfig: NextConfig = {
  // standalone 输出仅供 Docker 镜像构建使用（DOCKER_BUILD=1）；
  // 本地 next start 在 standalone 模式下不受支持，故按环境切换
  output: process.env.DOCKER_BUILD === '1' ? 'standalone' : undefined,
  reactStrictMode: true,
  env: { APP_VERSION: readAppVersion() },
  // 采集站/豆瓣等上游地址在运行时由用户配置，构建期无法枚举，关闭图片优化改用 <img>
  images: { unoptimized: true },
  /**
   * 部署在子路径时用（如 https://dl.lili123.eu.org/pcr/）。
   * 必须由环境变量控制 —— APK / Windows 壳里的 web 跑在**根路径**，
   * 写死 basePath 会让它们所有资源路径 404。
   * 只有 pcr-web.service 那个部署实例会设这个变量。
   */
  basePath: process.env.PCR_BASE_PATH || '',
};

export default nextConfig;
