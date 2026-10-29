import { describe, expect, it } from 'vitest';
import { stripPunctSymbols, stripPunctSymbolsOne } from './punct-regex';
import { normalizeTitle } from './cms-parser';
import { normalizeDanmakuText } from './anime/danmaku-parse';

/**
 * 这组用例的存在意义：Android/TV 内嵌服务端用的是无 ICU 的 libnode，
 * 任何 \p{...} 属性转义都会在解析期抛 SyntaxError 把路由打成 500。
 * 所以「去标点」的行为必须由字面量字符类锁定住，不能靠 ICU。
 */
describe('stripPunctSymbols（ICU-free 标点过滤）', () => {
  it('去 ASCII 标点与空白', () => {
    expect(stripPunctSymbols('Hello, World!')).toBe('HelloWorld');
    expect(stripPunctSymbols('a b\tc\nd')).toBe('abcd');
    expect(stripPunctSymbols('foo_bar-baz.qux')).toBe('foobarbazqux');
  });

  it('去中文标点与全角符号', () => {
    expect(stripPunctSymbols('摔跤吧！爸爸')).toBe('摔跤吧爸爸');
    expect(stripPunctSymbols('【番剧】进击的巨人—最终季（上）')).toBe('番剧进击的巨人最终季上');
    expect(stripPunctSymbols('「你好」《世界》')).toBe('你好世界');
    expect(stripPunctSymbols('顿号、句号。问号？')).toBe('顿号句号问号');
  });

  it('去 emoji 与常见符号', () => {
    expect(stripPunctSymbols('🌟星河🌟·')).toBe('星河');
    expect(stripPunctSymbols('价格￥100×2÷3')).toBe('价格10023');
  });

  it('保留中日韩文字与字母数字', () => {
    expect(stripPunctSymbols('ABC-123_x')).toBe('ABC123x');
    expect(stripPunctSymbols('罗小黑战记I：魔童降世')).toBe('罗小黑战记I魔童降世');
    expect(stripPunctSymbols('あいうカタカナ한글')).toBe('あいうカタカナ한글');
  });

  it('stripPunctSymbolsOne 与带 + 版本结果一致', () => {
    const samples = ['摔跤吧！爸爸', 'Hello, World!', '🌟星河🌟·', 'a  b   c', '】】】【【【'];
    for (const s of samples) {
      expect(stripPunctSymbolsOne(s)).toBe(stripPunctSymbols(s));
    }
  });

  it('源码里不再有 Unicode 属性转义（无 ICU 下会解析期崩溃）', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          // 注释里可以提 \p{...}（解释根因用），只查真正的代码
          const code = readFileSync(p, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .split('\n')
            .map((line) => line.replace(/\/\/.*$/, ''))
            .join('\n');
          if (/\\p\{/.test(code)) offenders.push(p);
        }
      }
    };
    walk(join(process.cwd(), 'src'));
    expect(offenders).toEqual([]);
  });
});

describe('normalizeTitle / normalizeDanmakuText 行为不回退', () => {
  it('normalizeTitle 既有契约', () => {
    expect(normalizeTitle('摔跤吧！爸爸')).toBe('摔跤吧爸爸');
    expect(normalizeTitle('摔跤吧!爸爸 【影视解说】')).toBe('摔跤吧爸爸影视解说');
    expect(normalizeTitle('Hello, World!')).toBe('helloworld');
    expect(normalizeTitle('庆余年 第二季')).toBe('庆余年第二季');
  });

  it('normalizeDanmakuText 全角半角 + 去标点', () => {
    expect(normalizeDanmakuText('Ｈｅｌｌｏ，Ｗｏｒｌｄ！')).toBe('helloworld');
    expect(normalizeDanmakuText('这 也 太 好 看 了 吧！')).toBe('这也太好看了吧');
    expect(normalizeDanmakuText('前方高能★')).toBe('前方高能');
  });
});
