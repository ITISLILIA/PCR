import { describe, expect, it } from 'vitest';
import { kuwoAdapter, luoxueAdapter, neteaseAdapter } from './sources';

/**
 * 封面契约：resolveTrackCover 只认两种 PicSpec —— {url} 现成地址、{picId, source} 待现取。
 * 搜索结果「全是灰块没封面」的事故就是落雪把完整 URL 当 picId 交出去，
 * 结果被送去网易云 song detail 现取，id 对不上必然为空。
 */
describe('封面 PicSpec', () => {
  it('落雪：picture 是完整 URL 时直接当现成封面', () => {
    const spec = luoxueAdapter.pic('https://kwimg3.kuwo.cn/star/albumcover/800/s3s94/93/211513640.jpg');
    expect(spec).toEqual({ url: 'https://kwimg3.kuwo.cn/star/albumcover/800/s3s94/93/211513640.jpg' });
  });

  it('落雪：只有 id 时走酷我现取，绝不冒充网易云 id', () => {
    const spec = luoxueAdapter.pic('211513640');
    expect(spec).toEqual({ picId: '211513640', source: 'kuwo' });
  });

  it('落雪：没有 picture 时返回 null', () => {
    expect(luoxueAdapter.pic('')).toBeNull();
  });

  it('酷我：pic 是完整 URL，原样返回', () => {
    expect(kuwoAdapter.pic('https://img.example.com/a.jpg')).toEqual({ url: 'https://img.example.com/a.jpg' });
  });

  it('网易云：仍是待现取（旧 base64 公式已失效）', () => {
    expect(neteaseAdapter.pic('109951170413587092')).toEqual({
      picId: '109951170413587092',
      source: 'netease',
    });
  });
});
