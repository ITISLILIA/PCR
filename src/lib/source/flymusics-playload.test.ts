import { describe, expect, it } from 'vitest';
import { encryptPlayPayload, decryptPlayPayload } from './flymusics-playload';

/**
 * 965d 播放载荷的回环测试。
 *
 * 为什么必须测：这层算法写错时**外部症状极其误导**——tyjxbox 页面照常打开、
 * 控制台不报错，只是永远不发起解析请求，最后显示「播放失败」。
 * 曾经把掩码写成 SHA256(SHA256(seed|mix|) + r)（二次哈希），
 * 就是靠这个回环才确认「载荷自身可解」，从而把问题定位到别处。
 */
describe('flymusics-playload', () => {
  it('往返：对象 → v2 载荷 → 对象', () => {
    const input = { url: 'https://tyjxbox.bfmzdx.cn/?url=https%3A%2F%2Fv.qq.com%2Fx%2Fcover%2F1.html' };
    const payload = encryptPlayPayload(input);
    expect(decryptPlayPayload(payload)).toEqual(input);
  });

  it('载荷只含 base32 小写字符（可直接拼进 URL query）', () => {
    const payload = encryptPlayPayload({ url: 'https://www.youku.com/v_show/id_X1.html' });
    expect(payload).toMatch(/^[a-z2-7]+$/);
  });

  it('每次加密都用新随机量，同一输入两次结果不同', () => {
    const input = { url: 'https://www.mgtv.com/b/1/2.html' };
    expect(encryptPlayPayload(input)).not.toBe(encryptPlayPayload(input));
  });

  it('中文与长 URL 不破坏编码（UTF-8 多字节）', () => {
    const input = { url: 'https://v.qq.com/x/cover/abc.html?title=庆余年&ep=1' };
    expect(decryptPlayPayload(encryptPlayPayload(input))).toEqual(input);
  });
});
