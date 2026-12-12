import { describe, expect, it } from 'vitest';
import { parseShareLink } from './share-link';

describe('parseShareLink', () => {
  it('从分享文案里提取网易云短链', () => {
    const r = parseShareLink('【推荐】来自网易云音乐的lixuand 听过1195首歌，拥有5位粉丝 https://163cn.tv/bjE5Wq47');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('netease');
    expect(r!.isShortLink).toBe(true);
    expect(r!.id).toBeNull();
    expect(r!.url).toContain('163cn.tv');
  });

  it('识别 QQ 音乐用户主页短码', () => {
    const r = parseShareLink('分享 欢乐马 的音乐主页 https://c6.y.qq.com/base/fcgi-bin/u?__=7wliCvRpqkgM');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('qq');
    expect(r!.isShortLink).toBe(true);
  });

  it('提取网易云歌单 id', () => {
    const r = parseShareLink('https://music.163.com/playlist?id=24381616');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('netease');
    expect(r!.kind).toBe('playlist');
    expect(r!.id).toBe('24381616');
    expect(r!.isShortLink).toBe(false);
  });

  it('识别网易云用户主页并标记 kind=user', () => {
    const r = parseShareLink('https://music.163.com/user?id=3227012289');
    expect(r).not.toBeNull();
    expect(r!.kind).toBe('user');
    expect(r!.id).toBe('3227012289');
  });

  it('QQ 歌单链接提取 id', () => {
    const r = parseShareLink('https://y.qq.com/n/ryqq/playlist/8659325236');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('qq');
    expect(r!.kind).toBe('playlist');
    expect(r!.id).toBe('8659325236');
  });

  it('识别带 hash 的网易云用户主页（App 复制出来的那种）', () => {
    // 这是用户从「我的主页」复制出来最常见的形态：id 和路径都在 # 后面，
    // 不拆 hash 就解析失败，界面只报「只支持网易云 / QQ 音乐的分享链接」。
    const r = parseShareLink('https://music.163.com/#/user/home?id=32953014');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('netease');
    expect(r!.kind).toBe('user');
    expect(r!.id).toBe('32953014');
  });

  it('识别带 hash 的网易云歌单', () => {
    const r = parseShareLink('https://music.163.com/#/playlist?id=24381616');
    expect(r).not.toBeNull();
    expect(r!.kind).toBe('playlist');
    expect(r!.id).toBe('24381616');
  });

  it('识别 QQ 个人主页（参数名是 uid 不是 id）', () => {
    const r = parseShareLink('https://y.qq.com/n/ryqq/profile?uid=120855094');
    expect(r).not.toBeNull();
    expect(r!.platform).toBe('qq');
    expect(r!.kind).toBe('user');
    expect(r!.id).toBe('120855094');
  });

  it('非音乐链接返回 null', () => {
    expect(parseShareLink('https://www.baidu.com/s?wd=abc')).toBeNull();
  });

  it('空输入返回 null', () => {
    expect(parseShareLink('')).toBeNull();
    expect(parseShareLink('   ')).toBeNull();
  });

  it('无链接文本返回 null', () => {
    expect(parseShareLink('这是一段没有链接的文字')).toBeNull();
  });

  it('剥离尾部标点', () => {
    const r = parseShareLink('看看这个 https://music.163.com/playlist?id=24381616。');
    expect(r).not.toBeNull();
    expect(r!.url).toBe('https://music.163.com/playlist?id=24381616');
  });
});
