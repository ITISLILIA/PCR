/**
 * 内置番剧规则仓库（服务端）。
 *
 * 规则在构建期内置在 public/anime/assets/anime-rules.json，运行时不访问远端：
 *  - 远端规则仓库随时可能改版，内置才能保证「开箱可用」；
 *  - 规则文件是公开内容，随镜像一起分发没有泄密风险。
 * 部署者可用 ANIME_RULES_JSON 指向自己的规则文件覆盖内置规则。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AnimeRule } from '../types';
import { normalizeAnimeRules } from './rule-types';

const BUILTIN_PATH = join(process.cwd(), 'public', 'anime', 'assets', 'anime-rules.json');

let cache: AnimeRule[] | null = null;

function readRulesFile(): unknown {
  const override = process.env.ANIME_RULES_JSON?.trim();
  const candidates = override ? [override, BUILTIN_PATH] : [BUILTIN_PATH];
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return parsed;
    } catch {
      // 继续尝试下一个候选；全部失败时返回空数组由调用方降级
    }
  }
  return [];
}

/** 全部内置规则（首次读取后缓存；返回副本防止调用方改到缓存） */
export function listAnimeRules(): AnimeRule[] {
  if (!cache) cache = normalizeAnimeRules(readRulesFile());
  return cache.map((rule) => ({ ...rule }));
}

/** 按 key 取规则；找不到返回 null */
export function getAnimeRule(key: string): AnimeRule | null {
  const target = (key ?? '').trim();
  if (!target) return null;
  return listAnimeRules().find((rule) => rule.key === target) ?? null;
}

/** 测试用：清空缓存（避免用例之间互相影响） */
export function resetAnimeRuleCache(): void {
  cache = null;
}
