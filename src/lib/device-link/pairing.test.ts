import { describe, expect, it } from 'vitest';
import {
  TICKET_MAX_USES,
  TICKET_TTL_MS,
  buildPairUri,
  normalizeBase,
  parsePairTarget,
  ticketUsable,
  type PairingTicket,
} from './pairing';
import { newTicket } from './pairing-server';

function ticket(patch: Partial<PairingTicket> = {}): PairingTicket {
  const now = Date.now();
  return {
    ticket: 'abc',
    receiverId: 'dv_1',
    receiverName: '客厅电视',
    createdAt: now,
    expiresAt: now + TICKET_TTL_MS,
    used: 0,
    ...patch,
  };
}

describe('扫码配对票据', () => {
  it('生成的票据是 URL 安全字符', () => {
    const t = newTicket();
    expect(t.length).toBeGreaterThan(20);
    expect(/^[A-Za-z0-9_-]+$/.test(t)).toBe(true);
    expect(newTicket()).not.toBe(t);
  });

  it('过期或超次数的票据不可用', () => {
    expect(ticketUsable(ticket())).toBe(true);
    expect(ticketUsable(ticket({ expiresAt: Date.now() - 1 }))).toBe(false);
    expect(ticketUsable(ticket({ used: TICKET_MAX_USES }))).toBe(false);
    expect(ticketUsable(null)).toBe(false);
  });

  it('二维码串可以原样解析回来', () => {
    const uri = buildPairUri('http://192.168.1.7:8081', 'tk_123');
    expect(uri.startsWith('pcr://pair?')).toBe(true);
    expect(parsePairTarget(uri)).toEqual({ base: 'http://192.168.1.7:8081', ticket: 'tk_123' });
  });

  it('手抄电视上的地址也能解析（带票据 / 不带票据）', () => {
    expect(parsePairTarget('http://192.168.1.7:8081/connect?tk=zzz')).toEqual({
      base: 'http://192.168.1.7:8081',
      ticket: 'zzz',
    });
    expect(parsePairTarget('http://192.168.1.7:8081')).toEqual({
      base: 'http://192.168.1.7:8081',
      ticket: '',
    });
  });

  it('拒绝非 http 协议与空串', () => {
    expect(parsePairTarget('')).toBeNull();
    expect(parsePairTarget('javascript:alert(1)')).toBeNull();
    expect(parsePairTarget('pcr://pair?host=ftp://x')).toBeNull();
    expect(normalizeBase('')).toBeNull();
  });

  it('规范化会去掉路径与末尾斜杠', () => {
    expect(normalizeBase('http://192.168.1.7:8081/connect/')).toBe('http://192.168.1.7:8081');
    expect(normalizeBase('192.168.1.7:8081')).toBe('http://192.168.1.7:8081');
  });
});
