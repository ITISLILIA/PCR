import { NextResponse } from 'next/server';

import { listAnimeRules } from '@/lib/anime/rule-store';
import type { AnimeRuleListResponse } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/anime/rule —— 返回内置番剧规则列表。
 * 规则文件随镜像分发，不访问外网，因此不需要登录也不怕上游挂掉。
 */
export async function GET() {
  try {
    const rules = listAnimeRules();
    const body: AnimeRuleListResponse = { rules };
    return NextResponse.json(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : '读取内置规则失败';
    return NextResponse.json({ rules: [], error: '读取内置规则失败：' + message }, { status: 200 });
  }
}
