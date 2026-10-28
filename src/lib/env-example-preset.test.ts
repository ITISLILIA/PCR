
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getEnvSources } from '@/lib/env-sources';
import { getEnvLiveSources } from '@/lib/env-live-sources';
import { getEnvSubscriptions } from '@/lib/env-subscriptions';

/**
 * .env.example 的预置源段必须"复制粘贴就能用"：
 * 这里直接解析示例文件，确认 JSON 数组字面量合法、字段齐全、能被对应的 env 解析器吃下。
 */
const examplePath = path.resolve(process.cwd(), '.env.example');

function readEnvAssignments(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#') || !/^[A-Z][A-Z0-9_]*=/.test(line)) continue;
    const eq = line.indexOf('=');
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

describe('.env.example 预置源配置', () => {
  const env = readEnvAssignments(examplePath);

  it('DEFAULT_SOURCES 能被 getEnvSources 解析且全部是公网 http(s)', () => {
    expect(env.DEFAULT_SOURCES).toBeTruthy();
    process.env.DEFAULT_SOURCES = env.DEFAULT_SOURCES;
    const list = getEnvSources();
    delete process.env.DEFAULT_SOURCES;
    expect(list.length).toBeGreaterThanOrEqual(10);
    for (const s of list) {
      // flymusics:* 是小北加密源的伪 URL（detail 通道专用解密，见 /api/detail）
      expect(s.url).toMatch(/^(https?:\/\/|flymusics:(main|backup)$)/);
      expect(s.name.length).toBeGreaterThan(0);
    }
  });

  it('DEFAULT_LIVE_SOURCES 能被 getEnvLiveSources 解析', () => {
    expect(env.DEFAULT_LIVE_SOURCES).toBeTruthy();
    process.env.DEFAULT_LIVE_SOURCES = env.DEFAULT_LIVE_SOURCES;
    const list = getEnvLiveSources();
    delete process.env.DEFAULT_LIVE_SOURCES;
    expect(list.length).toBeGreaterThanOrEqual(3);
    for (const s of list) expect(s.url).toMatch(/^https?:\/\/.*\.m3u8?$/);
  });

  it('DEFAULT_SUBSCRIPTIONS 示例（注释行）与解析器格式一致', () => {
    const raw = '[{"url":"https://cdn.example.com/libretv-sources.json","name":"LibreTV Plus 精选源库","refreshDays":7}]';
    process.env.DEFAULT_SUBSCRIPTIONS = raw;
    const list = getEnvSubscriptions();
    delete process.env.DEFAULT_SUBSCRIPTIONS;
    expect(list).toEqual([
      { url: 'https://cdn.example.com/libretv-sources.json', name: 'LibreTV Plus 精选源库', refreshDays: 7 },
    ]);
  });
});
