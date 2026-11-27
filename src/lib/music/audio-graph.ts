/**
 * 生产用共享音频图 helper。核心约束：同一 <audio> 只能 createMediaElementSource 一次。
 *
 * 顺序（Lead 审计要求）：先建可失败的“可听输出链”——createAnalyser / createGain /
 * gain.connect(destination) / analyser.connect(gain)——全部成功后才 createMediaElementSource
 * 接管元素，最后 source.connect(analyser)。
 *
 * 失败语义：
 * - 接管前（上述可听链、createContext、createMediaElementSource）任何一步失败：可 close(ctx)
 *   并清除缓存，下次从零重建。
 * - 接管成功（createMediaElementSource 返回）后任何失败：绝不 close/disconnect，缓存 PendingClaim，
 *   下次从 pending.step 继续（pending 表示“已接管但尚未连通”，不是完整图）。
 *
 * 音量/静音不属于本 helper，由调用方用 audioOutputPlan 同步。
 */

/** 对外三件套；source 不暴露（生命周期内部管理，永不对外 disconnect）。 */
export interface SharedAudioGraph {
  ctx: AudioContext;
  analyser: AnalyserNode;
  outGain: GainNode;
}

/** 建图步骤；failAt 与内部推进共用同一顺序。 */
export type AudioGraphStep =
  | 'createContext'
  | 'createAnalyser'
  | 'createGain'
  | 'gain.connect'
  | 'analyser.connect'
  | 'createMediaElementSource'
  | 'source.connect';

/** 已接管但尚未连通的状态：ctx/source/analyser 必须原样保留，下次从 step 继续。 */
interface PendingClaim {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  outGain: GainNode;
  step: 'createMediaElementSource' | 'source.connect';
}

/** WeakMap 的 value：完整图 / 接管前的待建链 / 已接管待重试。 */
export type AudioGraphCacheValue =
  | SharedAudioGraph
  | PreClaimPending
  | PendingClaim;

/** 未接管时的待建链：失败时允许 close(ctx) 并删除缓存。 */
interface PreClaimPending {
  ctx: AudioContext;
  analyser: AnalyserNode | null;
  outGain: GainNode | null;
  fftSize: number;
  step: PreClaimStep;
}

type PreClaimStep = 'createAnalyser' | 'createGain' | 'gain.connect' | 'analyser.connect' | 'createMediaElementSource';

export type AudioGraphCache = WeakMap<HTMLAudioElement, AudioGraphCacheValue>;

export interface AcquireAudioGraphOptions {
  /** 宿主共享缓存（与组件的 SHARED_AUDIO_GRAPH 同一个 WeakMap）；缺省用模块内建缓存。 */
  cache?: AudioGraphCache;
  /** AudioContext 构造器注入点；缺省取 globalThis.AudioContext / webkitAudioContext。 */
  AudioContextCtor?: typeof AudioContext;
  /** analyser.fftSize，默认 128。 */
  fftSize?: number;
  /** 仅供测试：在指定步骤抛错；生产不传。 */
  failAt?: AudioGraphStep;
}

export interface AudioGraphAcquireResult {
  /** 成功或复用时为完整图；失败时为 null。 */
  graph: SharedAudioGraph | null;
  /** 失败原因（被抛出的 Error），成功为 null。 */
  error: Error | null;
  /** 本次首次 createMediaElementSource 成功。 */
  claimedNow: boolean;
  /** 元素已被接管（createMediaElementSource 成功）：禁止 close/disconnect。 */
  claimed: boolean;
  /** 复用了已 claim 的缓存（完整图或 pending），绝不重新 createMediaElementSource。 */
  reused: boolean;
}

const DEFAULT_CACHE: AudioGraphCache = new WeakMap();

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function resolveCtor(opts: AcquireAudioGraphOptions): typeof AudioContext | undefined {
  if (opts.AudioContextCtor) return opts.AudioContextCtor;
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

function isPending(entry: AudioGraphCacheValue): entry is PendingClaim {
  return 'step' in entry && (entry.step === 'createMediaElementSource' || entry.step === 'source.connect');
}

function isComplete(entry: AudioGraphCacheValue): entry is SharedAudioGraph {
  return !('step' in entry);
}

/**
 * 取得（或修复）该 audio 元素的共享图。返回非 null graph 时，图一定全连通。
 */
export function acquireAudioGraph(
  audio: HTMLAudioElement,
  opts: AcquireAudioGraphOptions = {},
): AudioGraphAcquireResult {
  const cache = opts.cache ?? DEFAULT_CACHE;
  const cached = cache.get(audio);

  if (cached) {
    if (isPending(cached)) return advanceClaim(audio, cached, cache, opts);
    if (isComplete(cached)) {
      return { graph: cached, error: null, claimedNow: false, claimed: true, reused: true };
    }
    return advancePreClaim(audio, cached, cache, opts);
  }

  let ctx: AudioContext | null = null;
  try {
    const AC = resolveCtor(opts);
    if (!AC) throw new Error('no AudioContext');
    if (opts.failAt === 'createContext') throw new Error('failAt: createContext');
    ctx = new AC();
    const pre: PreClaimPending = {
      ctx,
      analyser: null,
      outGain: null,
      fftSize: opts.fftSize ?? 128,
      step: 'createAnalyser',
    };
    cache.set(audio, pre);
    return advancePreClaim(audio, pre, cache, opts);
  } catch (e) {
    if (ctx) void ctx.close().catch(() => {});
    cache.delete(audio);
    return { graph: null, error: toError(e), claimedNow: false, claimed: false, reused: false };
  }
}

/** 接管前：建齐 analyser/gain 与 destination 连接；每步成功就地更新缓存。 */
function advancePreClaim(
  audio: HTMLAudioElement,
  pre: PreClaimPending,
  cache: AudioGraphCache,
  opts: AcquireAudioGraphOptions,
): AudioGraphAcquireResult {
  const failAt = opts.failAt;
  try {
    const { ctx } = pre;
    if (pre.step === 'createAnalyser') {
      if (failAt === 'createAnalyser') throw new Error('failAt: createAnalyser');
      pre.analyser = ctx.createAnalyser();
      pre.analyser.fftSize = pre.fftSize;
      pre.step = 'createGain';
    }
    if (pre.step === 'createGain') {
      if (failAt === 'createGain') throw new Error('failAt: createGain');
      pre.outGain = ctx.createGain();
      pre.step = 'gain.connect';
    }
    if (pre.step === 'gain.connect') {
      if (failAt === 'gain.connect') throw new Error('failAt: gain.connect');
      pre.outGain!.connect(ctx.destination);
      pre.step = 'analyser.connect';
    }
    if (pre.step === 'analyser.connect') {
      if (failAt === 'analyser.connect') throw new Error('failAt: analyser.connect');
      pre.analyser!.connect(pre.outGain!);
      pre.step = 'createMediaElementSource';
    }
    if (pre.step === 'createMediaElementSource') {
      if (failAt === 'createMediaElementSource') throw new Error('failAt: createMediaElementSource');
      const source = ctx.createMediaElementSource(audio);
      const pending: PendingClaim = {
        ctx,
        source,
        analyser: pre.analyser!,
        outGain: pre.outGain!,
        step: 'source.connect',
      };
      cache.set(audio, pending);
      return advanceClaim(audio, pending, cache, opts, true);
    }
    throw new Error('unreachable: pre-claim step');
  } catch (e) {
    // 尚未接管：可安全 close 并删除缓存，下次从零重建。
    void ctxSafeClose(pre.ctx);
    cache.delete(audio);
    return { graph: null, error: toError(e), claimedNow: false, claimed: false, reused: false };
  }
}

/** 接管后：只从 pending.step 继续；绝不 close/disconnect，绝不重新 createMediaElementSource。 */
function advanceClaim(
  audio: HTMLAudioElement,
  pending: PendingClaim,
  cache: AudioGraphCache,
  opts: AcquireAudioGraphOptions,
  claimedNow = false,
): AudioGraphAcquireResult {
  try {
    if (pending.step === 'source.connect') {
      if (opts.failAt === 'source.connect') throw new Error('failAt: source.connect');
      pending.source.connect(pending.analyser);
    }
    const graph: SharedAudioGraph = {
      ctx: pending.ctx,
      analyser: pending.analyser,
      outGain: pending.outGain,
    };
    cache.set(audio, graph);
    return { graph, error: null, claimedNow, claimed: true, reused: !claimedNow };
  } catch (e) {
    return { graph: null, error: toError(e), claimedNow: false, claimed: true, reused: !claimedNow };
  }
}

function ctxSafeClose(ctx: AudioContext): Promise<void> {
  return ctx.close().catch(() => {});
}

/** 读取宿主共享缓存中已完成的图；pending/不存在返回 undefined。 */
export function sharedAudioGraphOf(
  audio: HTMLAudioElement | null | undefined,
  cache: AudioGraphCache = DEFAULT_CACHE,
): SharedAudioGraph | undefined {
  if (!audio) return undefined;
  const entry = cache.get(audio);
  return entry && isComplete(entry) ? entry : undefined;
}

/** 由宿主登记外部已建图（用于旧代码迁移）；不碰音量/静音。 */
export function setSharedAudioGraph(
  audio: HTMLAudioElement,
  graph: SharedAudioGraph,
  cache: AudioGraphCache = DEFAULT_CACHE,
): void {
  cache.set(audio, graph);
}

/** 供测试/审计断言：元素是否处于“已接管但尚未连通”的 pending 态。 */
export function pendingAudioGraphOf(
  audio: HTMLAudioElement | null | undefined,
  cache: AudioGraphCache = DEFAULT_CACHE,
): PendingClaim | undefined {
  if (!audio) return undefined;
  const entry = cache.get(audio);
  return entry && isPending(entry) ? entry : undefined;
}
