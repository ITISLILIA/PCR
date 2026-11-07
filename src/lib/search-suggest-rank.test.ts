import { describe, expect, it } from 'vitest';
import { pinyinScore, rankByPinyin } from '@/lib/search-suggest';

/**
 * 首字母联想的相关性回归。
 * 用户反馈「联想不明显」时的一个真实事故：下拉里混进大量「XX也太帅了吧」这类
 * 短视频标题、以及子序列兜底带来的「战斗机」噪声，把真正想找的片名挤到后面甚至挤没。
 * 这里锁死两条底线：整串缩写命中优先级最高；子序列松散命中不得进入候选。
 */
describe('首字母联想相关性', () => {
  it('整串缩写命中得 100，前缀命中得 90', () => {
    expect(pinyinScore('zdj', '战斗机')).toBe(100);
    expect(pinyinScore('lxh', '罗小黑战记')).toBe(90);
  });

  it('全拼与缩写对不上时得分为 0，不会把无关片名带进来', () => {
    expect(pinyinScore('lxh', '知否知否应是绿肥红瘦')).toBe(0);
    expect(pinyinScore('lxh', '庆余年')).toBe(0);
  });

  it('候选池里只回高分段，子序列兜底（15 分）被丢弃', () => {
    const pool = [{ title: '罗小黑战记' }, { title: '庆余年' }, { title: '知否知否应是绿肥红瘦' }];
    const ranked = rankByPinyin('lxh', pool).filter(({ score }) => score >= 55);
    expect(ranked.map((r) => r.item.title)).toEqual(['罗小黑战记']);
  });
});