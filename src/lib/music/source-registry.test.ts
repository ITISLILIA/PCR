import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MUSIC_SOURCE_KEY,
  GD_STUDIO_BASE,
  builtinMusicSources,
  enabledMusicSources,
  getBuiltinMusicSource,
  isValidMusicSourceUrl,
  normalizeMusicSource,
  normalizeMusicSources,
  resolveMusicSource,
} from './source-registry';

describe('音源注册表', () => {
  it('内置四个音源且默认 key 指向 gdstudio', () => {
    const list = builtinMusicSources();
    expect(list.map((s) => s.key)).toEqual(['gdstudio', 'netease-cloud', 'kuwo', 'luoxue']);
    // 落雪音源：OIAPI 端点 + 独立 type
    const lx = list.find((s) => s.key === 'luoxue');
    expect(lx?.url).toBe('https://oiapi.net/api/Kuwo');
    expect(lx?.type).toBe('luoxue');
    expect(lx?.enabled).toBe(true);
    expect(DEFAULT_MUSIC_SOURCE_KEY).toBe('gdstudio');
    expect(list[0].url).toBe(GD_STUDIO_BASE);
    expect(list[0].type).toBe('gdstudio');
  });

  it('内置音源返回深拷贝，修改不污染常量', () => {
    const a = builtinMusicSources();
    a[0].name = '被改了';
    a[0].searchTypes?.push('song');
    expect(builtinMusicSources()[0].name).not.toBe('被改了');
  });

  it('只接受 http(s) 地址', () => {
    expect(isValidMusicSourceUrl('https://music-api.gdstudio.xyz/api.php')).toBe(true);
    expect(isValidMusicSourceUrl('http://127.0.0.1:9000/api.php')).toBe(true);
    expect(isValidMusicSourceUrl('javascript:alert(1)')).toBe(false);
    expect(isValidMusicSourceUrl('file:///etc/passwd')).toBe(false);
    expect(isValidMusicSourceUrl('')).toBe(false);
  });

  it('normalizeMusicSource 解析对象并补默认值', () => {
    const s = normalizeMusicSource({ name: '我的音源', api: 'https://a.example.com/api.php' });
    expect(s).not.toBeNull();
    expect(s!.name).toBe('我的音源');
    expect(s!.type).toBe('gdstudio');
    expect(s!.enabled).toBe(true);
    // key 未给时由 host 推导
    expect(s!.key).toContain('custom_');
    expect(s!.key).toContain('a_example_com');
  });

  it('normalizeMusicSource 拒绝非法输入且不抛错', () => {
    expect(normalizeMusicSource(null)).toBeNull();
    expect(normalizeMusicSource(123)).toBeNull();
    expect(normalizeMusicSource({ name: '没有地址' })).toBeNull();
    expect(normalizeMusicSource({ url: 'ftp://x/y' })).toBeNull();
    expect(normalizeMusicSource('')).toBeNull();
  });

  it('normalizeMusicSource 处理字符串形式 key=url / 名称|url / 纯 url', () => {
    expect(normalizeMusicSource('mine=https://x.example.com/api.php')).toMatchObject({
      key: 'mine',
      url: 'https://x.example.com/api.php',
    });
    expect(normalizeMusicSource('自建音源|https://y.example.com/api.php')).toMatchObject({
      name: '自建音源',
      url: 'https://y.example.com/api.php',
    });
    expect(normalizeMusicSource('https://z.example.com/api.php')?.url).toBe('https://z.example.com/api.php');
    expect(normalizeMusicSource('不是地址')).toBeNull();
  });

  it('normalizeMusicSource 收敛 type 与 enabled 的脏值', () => {
    const s = normalizeMusicSource({ key: 'k', url: 'https://x.example.com/a', type: '乱写', enabled: 'false' });
    expect(s!.type).toBe('gdstudio');
    expect(s!.enabled).toBe(false);
  });

  it('normalizeMusicSources 支持 JSON 数组 / 逗号分隔 / 包裹对象，并按 key 去重', () => {
    const json = normalizeMusicSources(
      JSON.stringify([
        { key: 'a', name: 'A', url: 'https://a.example.com/api' },
        { key: 'a', name: 'A重复', url: 'https://a2.example.com/api' },
        { key: 'b', name: 'B', url: 'https://b.example.com/api' },
        { key: 'bad' },
      ])
    );
    expect(json.map((s) => s.key)).toEqual(['a', 'b']);
    expect(json[0].name).toBe('A');

    const csv = normalizeMusicSources('https://a.example.com/api, https://b.example.com/api');
    expect(csv).toHaveLength(2);

    expect(normalizeMusicSources('坏掉的 json[')).toHaveLength(0);
    expect(normalizeMusicSources(undefined)).toHaveLength(0);
  });

  it('resolveMusicSource 自定义优先于内置，未知 key 返回 undefined', () => {
    const custom = normalizeMusicSources([{ key: 'gdstudio', name: '覆盖版', url: 'https://c.example.com/a' }]);
    expect(resolveMusicSource('gdstudio', custom)!.name).toBe('覆盖版');
    expect(resolveMusicSource('gdstudio')!.name).toContain('GD');
    expect(resolveMusicSource(undefined)!.key).toBe('gdstudio');
    expect(resolveMusicSource('不存在')).toBeUndefined();
  });

  it('enabledMusicSources 过滤停用项并去重', () => {
    const custom = normalizeMusicSources([
      { key: 'off', name: '停用', url: 'https://off.example.com/a', enabled: false },
      { key: 'on', name: '启用', url: 'https://on.example.com/a' },
      { key: 'gdstudio', name: '覆盖', url: 'https://c.example.com/a' },
    ]);
    const list = enabledMusicSources(custom);
    const keys = list.map((s) => s.key);
    expect(keys).not.toContain('off');
    expect(keys).toContain('on');
    expect(keys).toContain('gdstudio');
    expect(keys).toContain('netease-cloud');
    expect(keys.filter((k) => k === 'gdstudio')).toHaveLength(1);
    expect(list.find((s) => s.key === 'gdstudio')!.name).toBe('覆盖');
  });

  it('getBuiltinMusicSource 对未知 key 返回 undefined', () => {
    expect(getBuiltinMusicSource('gdstudio')).toBeDefined();
    expect(getBuiltinMusicSource('nope')).toBeUndefined();
  });
});
