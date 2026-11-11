/**
 * 设备互连 —— 服务器局域网端点（server-only）。
 *
 * 用途：手机扫码要扫到一个**电视自己发出来的局域网地址**，而各壳的内嵌服务默认只绑
 * 127.0.0.1（手机根本连不上）。这里的 resolveLanEndpoint() 回答两个问题：
 * 1. 本机有没有局域网 IPv4？有的话是哪个？
 * 2. 内嵌服务当前是不是绑在 0.0.0.0 / ::（也就是手机能不能连）？
 *
 * 只读 OS 网卡表，不依赖配置，桌面/安卓/TV 通用。
 */
import os from 'node:os';

export interface LanEndpoint {
  /** 局域网 IPv4 地址（拿不到为 null） */
  ip: string | null;
  /** 内嵌服务实际监听端口（从环境变量/请求头推断，拿不到为 null） */
  port: number | null;
  /** 是否绑定了局域网（0.0.0.0 或 ::），false 表示只绑了回环，手机连不上 */
  lanBound: boolean;
  /** 面板上给用户看的可访问地址；lanBound 为 false 时也给出，但附提示 */
  url: string | null;
}

/** 常见虚拟网卡前缀：这些地址扫给了手机也连不上，优先跳过 */
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|utun|tun|tap|lo|zt|tailscale|wg|ham)/i;

/** 私网 IPv4 判断（RFC1918 + 100.64/10 CGNAT） */
export function isPrivateIPv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * 挑一个最适合「同一 WiFi 下手机访问」的本机 IPv4。
 *
 * 排序权重（分越小越优先）：
 * - 物理网卡私网地址（192.168/10/172.16-31）→ 0
 * - CGNAT/运营商级私网（100.64/10）→ 1
 * - 非私网（公网地址，常见于云主机）→ 2
 * - 虚拟网卡（docker/veth/vmnet…）→ +10
 * - 链路本地 169.254/16 → 直接丢弃
 */
export function pickLanIPv4(interfaces: ReturnType<typeof os.networkInterfaces>): string | null {
  let best: { ip: string; score: number } | null = null;
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    const virtual = VIRTUAL_IFACE.test(name);
    for (const raw of addrs) {
      // Node 18 起 family 是字符串，旧版本是数字，两种都认；
      // 这里转成宽松类型再判断——@types/node 22 把两个分支都收窄成了 never。
      const a = raw as unknown as { address: string; family?: string | number; internal?: boolean };
      const isV4 = a.family === 'IPv4' || a.family === 4;
      if (!isV4 || a.internal) continue;
      const ip = a.address;
      if (ip.startsWith('169.254.')) continue;
      let score = isPrivateIPv4(ip) ? 0 : 2;
      if (ip.startsWith('100.')) score = 1;
      if (virtual) score += 10;
      if (!best || score < best.score) best = { ip, score };
    }
  }
  return best ? best.ip : null;
}

/** 当前进程监听的 host（Next standalone / 内嵌壳都读 HOSTNAME） */
function boundHostname(): string {
  return String(process.env.HOSTNAME || process.env.HOST || '0.0.0.0');
}

/** HOSTNAME 是否属于「所有网卡」（此时手机可连） */
export function isLanBoundHost(hostname: string): boolean {
  const h = hostname.trim();
  return h === '' || h === '0.0.0.0' || h === '::' || h === '[::]' || h === '*';
}

/**
 * 解析本机局域网端点。
 * @param reqPort 请求里带的端口（x-forwarded-port 或 host 头），外部反代场景下比 env.PORT 准
 */
export function resolveLanEndpoint(reqPort?: number | null): LanEndpoint {
  const ip = pickLanIPv4(os.networkInterfaces());
  const host = boundHostname();
  const lanBound = isLanBoundHost(host);
  const envPort = Number(process.env.PORT || '');
  const port = Number.isFinite(reqPort) && reqPort && reqPort > 0
    ? reqPort
    : Number.isFinite(envPort) && envPort > 0
      ? envPort
      : 8080;
  const url = ip ? 'http://' + ip + ':' + port : null;
  return { ip, port, lanBound, url };
}