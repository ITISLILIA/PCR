import { describe, expect, it } from 'vitest';
import { neteaseCoverPath, neteaseCoverUrl } from './netease-cover';

describe('neteaseCoverPath', () => {
  it('算出的路径段与上游 coverImgUrl 逐字一致（实测 200 image/jpg）', () => {
    // 这两组来自真实上游数据，不是编的：
    //   · 109951170048519512 ← 歌单 3778678 的 coverImgId_str
    //     coverImgUrl = https://p1.music.126.net/0SUEG8yDACfx0Bw2MYFv4Q==/109951170048519512.jpg
    //   · 109951163038292176 ← gdstudio 搜索返回的 pic_id
    //     （服务端注释里记下的那段 yD9vbpuILH-tqNRIaP640g== 正是它）
    expect(neteaseCoverPath('109951170048519512')).toBe('0SUEG8yDACfx0Bw2MYFv4Q==');
    expect(neteaseCoverPath('109951163038292176')).toBe('yD9vbpuILH-tqNRIaP640g==');
  });

  it('非法 picId 返回 null', () => {
    expect(neteaseCoverPath('')).toBeNull();
    expect(neteaseCoverPath('abc')).toBeNull();
    expect(neteaseCoverPath('12-34')).toBeNull();
  });
});

describe('neteaseCoverUrl', () => {
  it('拼出可直接访问的封面地址', () => {
    expect(neteaseCoverUrl('109951170048519512', 300)).toBe(
      'https://p2.music.126.net/0SUEG8yDACfx0Bw2MYFv4Q==/109951170048519512.jpg?param=300y300'
    );
  });

  it('尺寸只改 ?param，不换路径', () => {
    expect(neteaseCoverUrl('109951170048519512', 800)).toContain('?param=800y800');
  });

  it('空值返回 null', () => {
    expect(neteaseCoverUrl(undefined)).toBeNull();
    expect(neteaseCoverUrl(null)).toBeNull();
  });
});
