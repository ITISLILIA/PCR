import { describe, expect, it } from 'vitest';
import { isAdultTitle, filterResultsForContent } from './cms-parser';
import { looksLikePinyin, pinyinScore, rankByPinyin, toSuggestItems } from './search-suggest';
import { pinyinOf } from './pinyin-key';

describe('pinyinOf', () => {
  it('汉字转全拼与首字母，且不带声调', () => {
    expect(pinyinOf('罗小黑战记')).toEqual({ full: 'luoxiaoheizhanji', abbr: 'lxhzj' });
    expect(pinyinOf('三体')).toEqual({ full: 'santi', abbr: 'st' });
  });

  it('数字与英文原样参与匹配', () => {
    expect(pinyinOf('庆余年2').full).toBe('qingyunian2');
    expect(pinyinOf('庆余年2').abbr).toBe('qyn2');
  });
});

describe('looksLikePinyin', () => {
  it('纯字母数字视为拼音输入', () => {
    expect(looksLikePinyin('lxhzj')).toBe(true);
    expect(looksLikePinyin('Qing Yu Nian')).toBe(true);
  });

  it('含汉字不算拼音输入', () => {
    expect(looksLikePinyin('罗小黑')).toBe(false);
    expect(looksLikePinyin('')).toBe(false);
  });
});

describe('pinyinScore', () => {
  it('首字母完全命中得分最高', () => {
    expect(pinyinScore('lxhzj', '罗小黑战记')).toBe(100);
    expect(pinyinScore('lxh', '罗小黑战记')).toBe(90);
  });

  it('全拼前缀也能命中', () => {
    expect(pinyinScore('luoxiaohei', '罗小黑战记')).toBeGreaterThanOrEqual(70);
  });

  it('无关输入返回 0', () => {
    expect(pinyinScore('zzzz', '罗小黑战记')).toBe(0);
  });
});

describe('rankByPinyin', () => {
  it('首字母搜索把命中项排在最前', () => {
    const items = [{ title: '狂飙' }, { title: '罗小黑战记' }, { title: '三体' }];
    expect(rankByPinyin('lxh', items)[0].item.title).toBe('罗小黑战记');
  });

  it('中文输入按标题包含关系命中（防止联想把中文也过滤掉）', () => {
    const items = [{ title: '罗小黑战记2' }];
    expect(rankByPinyin('罗小黑', items)).toHaveLength(1);
  });
});

describe('toSuggestItems', () => {
  it('去掉豆瓣返回里的转义斜杠并去重', () => {
    const items = toSuggestItems([
      { title: '罗小黑战记', img: 'https://img9.doubanio.com\\/view\\/a.jpg', type: 'movie' },
      { title: '罗小黑战记', img: 'https://img9.doubanio.com\\/view\\/b.jpg', type: 'movie' },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].cover).toBe('https://img9.doubanio.com/view/a.jpg');
  });
});

describe('成人内容过滤', () => {
  it('分类命中', () => {
    expect(filterResultsForContent([{ typeName: '福利片', title: '正常片名' }], true)).toHaveLength(0);
  });

  it('片名命中（分类是普通电影也算）', () => {
    expect(filterResultsForContent([{ typeName: '电影', title: '无码高清合集' }], true)).toHaveLength(0);
    expect(isAdultTitle('日本 无-码 精选')).toBe(true);
  });

  it('正常片名不受影响', () => {
    const ok = [{ typeName: '电影', title: '罗小黑战记' }, { typeName: '剧集', title: '狂飙' }];
    expect(filterResultsForContent(ok, true)).toHaveLength(2);
  });
});
