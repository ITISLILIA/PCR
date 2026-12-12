import { describe, expect, it } from 'vitest';
import { qqCoverUrl, upgradeQqCover } from './qq-cover';

describe('qqCoverUrl', () => {
  it('用 albumMid 直拼 300 与 800 两种尺寸', () => {
    // 真实 mid（范特西 000MkMni19ClKG）实测两端都返回 200 image/jpeg
    expect(qqCoverUrl('000MkMni19ClKG')).toBe(
      'https://y.qq.com/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg'
    );
    expect(qqCoverUrl('000MkMni19ClKG', 800)).toBe(
      'https://y.qq.com/music/photo_new/T002R800x800M000000MkMni19ClKG.jpg'
    );
  });

  it('albumMid 前后空白会被裁掉', () => {
    expect(qqCoverUrl('  000MkMni19ClKG  ')).toContain('M000000MkMni19ClKG.jpg');
  });

  it('空 / 非法 mid 返回 null，不生成必然 404 的地址', () => {
    // 实测：全 0 的 mid、空串都返回 404 —— 与其发一个坏请求不如保持占位图
    expect(qqCoverUrl('')).toBeNull();
    expect(qqCoverUrl(null)).toBeNull();
    expect(qqCoverUrl(undefined)).toBeNull();
    expect(qqCoverUrl('000000')).toBeNull(); // 太短
    expect(qqCoverUrl('000MkMni-19ClKG')).toBeNull(); // 含非法字符
    expect(qqCoverUrl('   ')).toBeNull();
  });

  it('14 位真实 mid 通过校验', () => {
    expect(qqCoverUrl('001uXh0h1UvWlZ')).toContain('M000001uXh0h1UvWlZ.jpg');
  });
});

describe('upgradeQqCover', () => {
  it('列表小图换播放页大图，不用重新查接口', () => {
    const small = qqCoverUrl('000MkMni19ClKG', 300)!;
    expect(upgradeQqCover(small, 800)).toBe(qqCoverUrl('000MkMni19ClKG', 800));
  });

  it('非 QQ photo_new 地址原样返回', () => {
    const netease = 'https://p1.music.126.net/xxx==/109951163038292176.jpg';
    expect(upgradeQqCover(netease, 800)).toBe(netease);
  });

  it('空值返回 null', () => {
    expect(upgradeQqCover(null, 800)).toBeNull();
    expect(upgradeQqCover('', 800)).toBeNull();
  });
});
