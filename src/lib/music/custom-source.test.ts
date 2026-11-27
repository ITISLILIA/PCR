import { describe, expect, it } from 'vitest';
import {
  builtinMusicSources,
  isBuiltinMusicSourceKey,
  mergeMusicSources,
  validateCustomMusicSource,
} from './source-registry';
import {
  customSourceAdapterKey,
  encodeCustomSourceParam,
  parseCustomSourceParam,
} from './custom-source-config';

describe('自定义音源：严格校验', () => {
  it('接受合法配置并补默认值', () => {
    const r = validateCustomMusicSource({
      name: '我的源',
      url: 'https://example.com/api.php',
      type: 'gdstudio',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.name).toBe('我的源');
    expect(r.value.url).toBe('https://example.com/api.php');
    expect(r.value.type).toBe('gdstudio');
    expect(r.value.enabled).toBe(true);
    expect(r.value.key).toContain('custom_');
  });

  it('非法 URL 被拒绝并给出明确原因', () => {
    for (const url of ['javascript:alert(1)', 'ftp://x/y', 'file:///etc/passwd', 'not a url', '']) {
      const r = validateCustomMusicSource({ name: 'X', url, type: 'gdstudio' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/地址/);
    }
  });

  it('空名称被拒绝', () => {
    const r = validateCustomMusicSource({ name: '   ', url: 'https://x.example.com/api', type: 'gdstudio' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('名称');
  });

  it('未知 type 被明确拒绝，不静默降级为 gdstudio', () => {
    const r = validateCustomMusicSource({ name: 'X', url: 'https://x.example.com/api', type: 'javascript-provider' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('不支持的音源类型');
      expect(r.error).toContain('javascript-provider');
    }
  });

  it('占用内置 key 或已有 key 被拒绝（内置源只读）', () => {
    expect(validateCustomMusicSource({ key: 'gdstudio', name: 'X', url: 'https://x.example.com/api', type: 'gdstudio' }).ok).toBe(false);
    expect(validateCustomMusicSource({ key: 'mine', name: 'X', url: 'https://x.example.com/api', type: 'gdstudio' }, { reservedKeys: ['mine'] }).ok).toBe(false);
  });

  it('非法 searchTypes 被拒绝', () => {
    const r = validateCustomMusicSource({ name: 'X', url: 'https://x.example.com/api', type: 'kuwo', searchTypes: ['song', 'movie'] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('搜索类型');
  });
});

describe('自定义音源：合并与内置隔离', () => {
  it('合并后内置源始终存在且不受自定义数据影响', () => {
    const before = builtinMusicSources();
    const custom = [
      { key: 'mine', name: '我的源', url: 'https://mine.example.com/api', type: 'gdstudio' as const },
    ];
    const merged = mergeMusicSources(custom);
    expect(merged.map((s) => s.key)).toEqual(['gdstudio', 'netease-cloud', 'kuwo', 'luoxue', 'mine']);
    expect(merged.find((s) => s.key === 'mine')?.origin).toBe('custom');
    expect(merged.find((s) => s.key === 'gdstudio')?.origin).toBe('builtin');
    // 内置源内容没有被自定义项改写
    expect(merged.find((s) => s.key === 'gdstudio')?.name).toBe(before[0].name);
    expect(merged.find((s) => s.key === 'gdstudio')?.url).toBe(before[0].url);
  });

  it('删除自定义源不影响内置源（合并结果还原为纯内置）', () => {
    const withCustom = mergeMusicSources([
      { key: 'mine', name: '我的源', url: 'https://mine.example.com/api', type: 'gdstudio' },
    ]);
    expect(withCustom).toHaveLength(5);
    const afterDelete = mergeMusicSources([]);
    expect(afterDelete).toHaveLength(4);
    expect(afterDelete.map((s) => s.key)).toEqual(builtinMusicSources().map((s) => s.key));
    expect(afterDelete.every((s) => s.origin === 'builtin')).toBe(true);
  });

  it('占用内置 key 或未知 type 的自定义项被合并层丢弃', () => {
    const merged = mergeMusicSources([
      { key: 'gdstudio', name: '覆盖内置', url: 'https://evil.example.com/api', type: 'gdstudio' },
      { key: 'bad', name: '未知类型', url: 'https://bad.example.com/api', type: 'unknown' as never },
      { key: 'badurl', name: '非法地址', url: 'javascript:alert(1)', type: 'gdstudio' },
    ]);
    expect(merged.map((s) => s.key)).toEqual(['gdstudio', 'netease-cloud', 'kuwo', 'luoxue']);
    expect(merged.find((s) => s.key === 'gdstudio')?.url).not.toBe('https://evil.example.com/api');
  });

  it('isBuiltinMusicSourceKey 正确区分内置与自定义', () => {
    expect(isBuiltinMusicSourceKey('gdstudio')).toBe(true);
    expect(isBuiltinMusicSourceKey('luoxue')).toBe(true);
    expect(isBuiltinMusicSourceKey('mine')).toBe(false);
  });
});

describe('自定义音源：服务端参数解析与协议映射', () => {
  it('parseCustomSourceParam 解析合法配置并拒绝非法配置', () => {
    const ok = parseCustomSourceParam(JSON.stringify({ name: 'X', url: 'https://x.example.com/api', type: 'kuwo' }));
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.source?.type).toBe('kuwo');
    expect(parseCustomSourceParam(null).ok).toBe(true);
    expect(parseCustomSourceParam('bad json').ok).toBe(false);
    expect(parseCustomSourceParam(JSON.stringify({ name: 'X', url: 'javascript:alert(1)', type: 'gdstudio' })).ok).toBe(false);
  });

  it('encodeCustomSourceParam 不编码内置源，自定义源编码完整字段', () => {
    expect(encodeCustomSourceParam(builtinMusicSources()[0])).toBeNull();
    const encoded = encodeCustomSourceParam({ key: 'mine', name: 'X', url: 'https://x.example.com/api', type: 'kuwo' });
    expect(encoded).toContain('"type":"kuwo"');
    expect(encoded).toContain('"key":"mine"');
  });

  it('customSourceAdapterKey 映射四种已知协议', () => {
    expect(customSourceAdapterKey('gdstudio')).toBe('netease');
    expect(customSourceAdapterKey('netease-cloud')).toBe('joox');
    expect(customSourceAdapterKey('kuwo')).toBe('kuwo');
    expect(customSourceAdapterKey('luoxue')).toBe('luoxue');
    expect(customSourceAdapterKey('unknown' as never)).toBeNull();
  });
});
