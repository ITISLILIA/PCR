'use client';

/**
 * 自定义音乐音源管理（设置抽屉面板）。
 *
 * 参考 LX Music（洛雪音乐）的「导入自定义源」思路，但**不执行任意 JS 脚本**：
 * 这里只接受 http(s) 接口地址 + 已知协议类型（gdstudio / netease-cloud / kuwo / luoxue），
 * 由已有服务端适配器负责搜索 / 取链 / 歌词。脚本式源的安全取舍见任务报告。
 *
 * 功能：
 * - 列表：内置源（只读）与自定义源（可编辑）分组展示，标注来源与启用状态；
 * - 新增：粘贴 JSON 配置，或填写「名称 + URL + 类型」；保存前统一走严格校验；
 * - 编辑 / 删除 / 启用禁用：只作用于自定义源，内置源没有这些按钮；
 * - 选中自定义源：注册到 musicApi，使搜索 / 取链真正走自定义端点。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MusicSearchType, MusicSourceConfig, MusicSourceType } from '@/lib/types';
import {
  MUSIC_SEARCH_TYPES,
  MUSIC_SOURCE_TYPES,
  builtinMusicSources,
  mergeMusicSources,
  validateCustomMusicSource,
  type MergedMusicSource,
} from '@/lib/music/source-registry';
import {
  deleteCustomMusicSource,
  saveCustomMusicSource,
  toggleCustomMusicSource,
} from '@/lib/db';
import { DEFAULT_CLIENT_MUSIC_SOURCE, loadCustomSources, MUSIC_SOURCES_CHANGED_EVENT } from '@/lib/music/api-client';
import { useAppStore } from '@/lib/store';
import { SectionTitle, Switch } from './settings-shared';
import { Icon } from './icon';
import { ConfirmDialog } from './confirm-dialog';
import { useToast } from './toast';
import { cn } from '@/lib/utils';

type InputMode = 'form' | 'json';

const TYPE_LABELS: Record<MusicSourceType, string> = {
  gdstudio: 'GD 聚合协议',
  'netease-cloud': '网易云直连协议',
  kuwo: '酷我协议',
  luoxue: '落雪协议',
};

const SEARCH_TYPE_LABELS: Record<MusicSearchType, string> = {
  song: '歌曲',
  album: '专辑',
  artist: '歌手',
  playlist: '歌单',
};

/** 管理面板改动后通知听歌页刷新自定义源下拉；配置本身仍以 IndexedDB 为准 */
function notifySourcesChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MUSIC_SOURCES_CHANGED_EVENT));
  }
}

interface FormState {
  name: string;
  url: string;
  type: MusicSourceType;
  searchTypes: MusicSearchType[];
  enabled: boolean;
}

const DEFAULT_FORM: FormState = {
  name: '',
  url: '',
  type: 'gdstudio',
  searchTypes: ['song'],
  enabled: true,
};

export function MusicSourceManager() {
  const { toast } = useToast();
  const [custom, setCustom] = useState<MusicSourceConfig[]>([]);
  const [merged, setMerged] = useState<MergedMusicSource[]>(() => mergeMusicSources([]));
  const [loading, setLoading] = useState(true);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [mode, setMode] = useState<InputMode>('form');
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [jsonText, setJsonText] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // 选中状态唯一来源：store.musicSourceKey。不再有 localStorage ACTIVE_KEY 副本，
  // 也不在首屏 custom=[] 时把 api-client 的「当前自定义源」清空（那会和 DB 加载竞态）。
  const activeKey = useAppStore((s) => s.musicSourceKey);

  const refresh = useCallback(async () => {
    try {
      // 直接走会抛错的加载器：IndexedDB 打不开时必须明确报错，
      // 不能伪装成「没有自定义源」让用户以为配置丢了。
      const list = await loadCustomSources();
      setCustom(list);
      setMerged(mergeMusicSources(list));
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '自定义音源配置读取失败');
      // 读取失败时保留上一帧列表，不用空数组覆盖（避免「初始清空竞态」误删视觉状态）
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const builtins = useMemo(() => builtinMusicSources(), []);
  const customRows = merged.filter((s) => s.origin === 'custom');

  const openAdd = () => {
    setEditingKey(null);
    setForm(DEFAULT_FORM);
    setJsonText('');
    setError('');
    setMode('form');
    setShowForm(true);
  };

  const openEdit = (row: MergedMusicSource) => {
    if (row.origin !== 'custom') return;
    setEditingKey(row.key);
    setForm({
      name: row.name,
      url: row.url,
      type: row.type,
      searchTypes: row.searchTypes?.length ? row.searchTypes : ['song'],
      enabled: row.enabled !== false,
    });
    setJsonText(JSON.stringify(row, null, 2));
    setError('');
    setMode('form');
    setShowForm(true);
  };

  /** 构造待校验对象：JSON 模式直接解析文本，表单模式从字段拼装 */
  const buildCandidate = (): unknown => {
    if (mode === 'json') {
      try {
        return JSON.parse(jsonText);
      } catch {
        setError('JSON 格式不正确，请检查括号、引号与逗号');
        return undefined;
      }
    }
    return {
      name: form.name,
      url: form.url,
      type: form.type,
      searchTypes: form.searchTypes,
      enabled: form.enabled,
      ...(editingKey ? { key: editingKey } : {}),
    };
  };

  const save = async () => {
    setError('');
    const candidate = buildCandidate();
    if (candidate === undefined) return;

    const others = custom.filter((s) => s.key !== editingKey).map((s) => s.key);
    const result = validateCustomMusicSource(candidate, { reservedKeys: others });
    if (!result.ok) {
      setError(result.error);
      return;
    }

    setSaving(true);
    try {
      await saveCustomMusicSource(result.value, { originalKey: editingKey ?? undefined });
      await refresh();
      notifySourcesChanged();
      setShowForm(false);
      setEditingKey(null);
      toast(editingKey ? '音源已更新' : '音源已添加', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (key: string) => {
    await deleteCustomMusicSource(key);
    // 删掉当前选中的源：选中态退回默认内置源，绝不悄悄改用别的自定义/官方源顶替
    if (activeKey === key) {
      useAppStore.getState().updateSettings({ musicSourceKey: DEFAULT_CLIENT_MUSIC_SOURCE });
    }
    await refresh();
    notifySourcesChanged();
    setConfirmDelete(null);
    toast('音源已删除（内置源不受影响）', 'success');
  };

  const toggle = async (row: MergedMusicSource) => {
    if (row.origin !== 'custom') return;
    const enabled = row.enabled === false;
    await toggleCustomMusicSource(row.key, enabled);
    await refresh();
    notifySourcesChanged();
    // 禁用当前选中的源：清空选择，后续搜索立即报「已停用」而不是静默换源
    if (activeKey === row.key && !enabled) {
      useAppStore.getState().updateSettings({ musicSourceKey: DEFAULT_CLIENT_MUSIC_SOURCE });
    }
    toast(enabled ? '音源已启用' : '音源已禁用', 'info');
  };

  const renderRow = (row: MergedMusicSource) => {
    const isCustom = row.origin === 'custom';
    const isActive = isCustom && activeKey === row.key;
    return (
      <div
        key={row.key}
        className={cn(
          'flex items-start gap-2 px-3 py-2 rounded-lg border',
          isActive ? 'border-accent/60 bg-accent/5' : 'border-line bg-panel'
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium truncate">{row.name}</span>
            <span
              className={cn(
                'text-[10px] px-1.5 py-0.5 rounded',
                isCustom ? 'bg-accent/15 text-accent' : 'bg-chip text-muted'
              )}
            >
              {isCustom ? '自定义' : '内置'}
            </span>
            {row.enabled === false && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-chip text-faint">已停用</span>
            )}
            {isActive && <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent text-on-accent">使用中</span>}
          </div>
          <p className="text-xs text-faint truncate mt-0.5" title={row.url}>{row.url}</p>
          <p className="text-[11px] text-muted mt-0.5">
            {TYPE_LABELS[row.type] ?? row.type}
            {row.searchTypes?.length ? ` · ${row.searchTypes.map((t) => SEARCH_TYPE_LABELS[t]).join('、')}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isCustom ? (
            <>
              <button
                type="button"
                className="btn-ghost btn-sm px-2"
                title={isActive ? '取消使用' : '设为当前音源'}
                onClick={() =>
                  useAppStore.getState().updateSettings({
                    musicSourceKey: isActive ? DEFAULT_CLIENT_MUSIC_SOURCE : row.key,
                  })
                }
              >
                {isActive ? '取消' : '使用'}
              </button>
              <button type="button" className="btn-ghost btn-sm px-2" title="编辑" onClick={() => openEdit(row)}>
                <Icon name="edit" className="w-3.5 h-3.5" />
              </button>
              <button type="button" className="btn-ghost btn-sm px-2" title="删除" onClick={() => setConfirmDelete(row.key)}>
                <Icon name="trash" className="w-3.5 h-3.5" />
              </button>
              <Switch
                checked={row.enabled !== false}
                onChange={() => void toggle(row)}
                label={row.enabled !== false ? '停用音源' : '启用音源'}
              />
            </>
          ) : (
            <span className="text-[11px] text-faint px-2">只读</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <section className="space-y-4">
      <SectionTitle
        title="音乐音源"
        hint={`内置 ${builtins.length} 个 · 自定义 ${customRows.length} 个（内置源只读）`}
        extra={
          <button className="btn-primary btn-sm" onClick={openAdd}>
            <Icon name="plus" className="w-3.5 h-3.5" />
            添加音源
          </button>
        }
      />

      <p className="text-xs text-muted leading-relaxed bg-chip/40 rounded-lg px-3 py-2">
        自定义音源复用已有协议适配器（GD 聚合 / 网易云直连 / 酷我 / 落雪），仅接受 http(s) 接口地址，
        不支持执行任意 JS 脚本。不支持的类型会被明确拒绝，不会静默降级。
      </p>

      {loadError && (
        <p className="text-xs text-red-400 bg-red-500/10 rounded px-3 py-2" role="alert">
          自定义音源配置读取失败：{loadError}
        </p>
      )}

      {loading ? (
        <p className="text-sm text-faint">正在读取音源…</p>
      ) : (
        <>
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted px-1">内置音源</p>
            {merged.filter((s) => s.origin === 'builtin').map(renderRow)}
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted px-1">自定义音源</p>
            {customRows.length === 0 ? (
              <p className="text-xs text-faint px-3 py-2 border border-dashed border-line rounded-lg">
                还没有自定义音源。点击「添加音源」粘贴 JSON 或填写接口地址。
              </p>
            ) : (
              customRows.map(renderRow)
            )}
          </div>
        </>
      )}

      {showForm && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={() => setShowForm(false)}>
          <div
            className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-xl border border-line bg-panel p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">{editingKey ? '编辑音源' : '添加自定义音源'}</h3>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setShowForm(false)} aria-label="关闭">
                <Icon name="close" className="w-4 h-4" />
              </button>
            </div>

            <div className="flex gap-1 border-b border-line">
              {(['form', 'json'] as InputMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => { setMode(m); setError(''); }}
                  className={cn(
                    'px-3 py-1.5 text-sm',
                    mode === m ? 'text-accent border-b-2 border-accent' : 'text-muted'
                  )}
                >
                  {m === 'form' ? '表单填写' : '粘贴 JSON'}
                </button>
              ))}
            </div>

            {mode === 'form' ? (
              <div className="space-y-3">
                <label className="block">
                  <span className="text-xs text-muted">名称（必填）</span>
                  <input
                    className="input w-full mt-1"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="例如：我的聚合音源"
                    maxLength={60}
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-muted">接口地址（http(s)，必填）</span>
                  <input
                    className="input w-full mt-1"
                    value={form.url}
                    onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
                    placeholder="https://example.com/api.php"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-muted">类型（必填，决定用哪个适配器）</span>
                  <select
                    className="input w-full mt-1"
                    value={form.type}
                    onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as MusicSourceType }))}
                  >
                    {MUSIC_SOURCE_TYPES.map((t) => (
                      <option key={t} value={t}>{TYPE_LABELS[t]}</option>
                    ))}
                  </select>
                </label>
                <div>
                  <span className="text-xs text-muted">搜索类型（默认仅歌曲）</span>
                  <div className="flex flex-wrap gap-2 mt-1">
                    {MUSIC_SEARCH_TYPES.map((t) => (
                      <label key={t} className="flex items-center gap-1 text-xs">
                        <input
                          type="checkbox"
                          checked={form.searchTypes.includes(t)}
                          onChange={(e) => setForm((f) => ({
                            ...f,
                            searchTypes: e.target.checked
                              ? [...f.searchTypes, t]
                              : f.searchTypes.filter((x) => x !== t),
                          }))}
                        />
                        {SEARCH_TYPE_LABELS[t]}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Switch checked={form.enabled} onChange={(v) => setForm((f) => ({ ...f, enabled: v }))} label="启用音源" />
                  <span className="text-xs text-muted">保存后立即启用</span>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <textarea
                  className="input w-full font-mono text-xs h-48"
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  placeholder={'{\n  "name": "我的音源",\n  "url": "https://example.com/api.php",\n  "type": "gdstudio",\n  "searchTypes": ["song"]\n}'}
                />
                <p className="text-[11px] text-faint leading-relaxed">
                  支持单条对象或对象数组（与 LX Music 源格式兼容的字段：name / url|api / type / searchTypes / enabled）。
                  未知 type、非法 URL、空名称会明确报错，不会静默忽略。
                </p>
              </div>
            )}

            {error && (
              <p className="text-xs text-red-400 bg-red-500/10 rounded px-2 py-1.5" role="alert">{error}</p>
            )}

            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost btn-sm" onClick={() => setShowForm(false)}>取消</button>
              <button type="button" className="btn-primary btn-sm" disabled={saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <ConfirmDialog
          open
          title="删除自定义音源"
          message="确定删除这条自定义音源吗？内置音源不会受影响。"
          onConfirm={() => void remove(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </section>
  );
}
