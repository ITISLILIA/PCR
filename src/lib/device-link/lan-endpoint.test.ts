import { describe, expect, it } from 'vitest';
import { isLanBoundHost, isPrivateIPv4, pickLanIPv4 } from './lan-endpoint';

type Nets = ReturnType<typeof import('node:os').networkInterfaces>;

function nets(spec: Record<string, { address: string; internal?: boolean }[]>): Nets {
  const out: Record<string, unknown[]> = {};
  for (const [name, addrs] of Object.entries(spec)) {
    out[name] = addrs.map((a) => ({
      address: a.address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: a.internal === true,
      cidr: a.address + '/24',
    }));
  }
  return out as Nets;
}

describe('局域网端点', () => {
  it('识别私网地址', () => {
    expect(isPrivateIPv4('192.168.1.5')).toBe(true);
    expect(isPrivateIPv4('10.0.0.9')).toBe(true);
    expect(isPrivateIPv4('172.20.1.1')).toBe(true);
    expect(isPrivateIPv4('172.32.1.1')).toBe(false);
    expect(isPrivateIPv4('8.8.8.8')).toBe(false);
    expect(isPrivateIPv4('not-an-ip')).toBe(false);
  });

  it('优先物理网卡私网地址，跳过 docker 网桥与回环', () => {
    const ip = pickLanIPv4(
      nets({
        lo: [{ address: '127.0.0.1', internal: true }],
        docker0: [{ address: '172.17.0.1' }],
        wlan0: [{ address: '192.168.31.44' }],
      })
    );
    expect(ip).toBe('192.168.31.44');
  });

  it('没有物理网卡时退回虚拟网卡，也不返回回环', () => {
    const ip = pickLanIPv4(
      nets({
        lo: [{ address: '127.0.0.1', internal: true }],
        docker0: [{ address: '172.17.0.1' }],
      })
    );
    expect(ip).toBe('172.17.0.1');
  });

  it('链路本地 169.254 地址被丢弃', () => {
    const ip = pickLanIPv4(nets({ eth0: [{ address: '169.254.3.4' }] }));
    expect(ip).toBeNull();
  });

  it('HOSTNAME 判定：只有 0.0.0.0/:: 才算绑了局域网', () => {
    expect(isLanBoundHost('0.0.0.0')).toBe(true);
    expect(isLanBoundHost('::')).toBe(true);
    expect(isLanBoundHost('')).toBe(true);
    expect(isLanBoundHost('127.0.0.1')).toBe(false);
    expect(isLanBoundHost('192.168.1.9')).toBe(false);
  });
});
