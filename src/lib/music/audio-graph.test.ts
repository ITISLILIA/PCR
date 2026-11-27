import { describe, expect, it } from 'vitest';
import {
  acquireAudioGraph,
  pendingAudioGraphOf,
  sharedAudioGraphOf,
  setSharedAudioGraph,
  type AudioGraphCache,
  type AudioGraphStep,
} from './audio-graph';
import { audioOutputPlan } from './audio-output';

interface FakeParam { value: number }

class FakeNode {
  connections = 0;
  disconnects = 0;
  connect(_target: unknown) { void _target; this.connections += 1; return this; }
  disconnect() { this.disconnects += 1; }
}

class FakeGain extends FakeNode {
  gain: FakeParam = { value: 1 };
}

class FakeAnalyser extends FakeNode {
  fftSize = 0;
}

class FakeSource extends FakeNode {}

const CLAIMED = Symbol('claimed-by-createMediaElementSource');
interface ClaimedAudio { [CLAIMED]?: boolean }

/** 把 failAt 转成真实方法抛错：FakeCtx 方法与生产节点同名同参。 */
function boom(step: AudioGraphStep): never {
  throw new Error('failAt: ' + step);
}

class FakeCtx {
  state: AudioContextState = 'running';
  closed = false;
  closeCalls = 0;
  createContextCalls = 0;
  createMediaElementSourceCalls = 0;
  analyserNodes: FakeAnalyser[] = [];
  gainNodes: FakeGain[] = [];
  sourceNodes: FakeSource[] = [];
  destination = new FakeNode();
  /** 记录调用顺序，供审计断言。 */
  log: string[] = [];

  constructor(public failAt?: AudioGraphStep) { this.createContextCalls += 1; }

  createMediaElementSource(el: ClaimedAudio) {
    this.log.push('createMediaElementSource');
    this.createMediaElementSourceCalls += 1;
    if (this.failAt === 'createMediaElementSource') boom('createMediaElementSource');
    if ((el as ClaimedAudio)[CLAIMED]) {
      throw new Error('InvalidStateError: createMediaElementSource called twice');
    }
    Object.defineProperty(el, CLAIMED, { value: true, configurable: true });
    const source = new FakeSource();
    this.sourceNodes.push(source);
    return source;
  }

  createAnalyser() {
    this.log.push('createAnalyser');
    if (this.failAt === 'createAnalyser') boom('createAnalyser');
    const a = new FakeAnalyser();
    this.analyserNodes.push(a);
    return a;
  }

  createGain() {
    this.log.push('createGain');
    if (this.failAt === 'createGain') boom('createGain');
    const g = new FakeGain();
    this.gainNodes.push(g);
    return g;
  }

  close() {
    this.log.push('close');
    this.closeCalls += 1;
    this.closed = true;
    return Promise.resolve();
  }

  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
}

/** 节点的 connect 也真实抛错（gain.connect / analyser.connect / source.connect）。 */
class FailingGain extends FakeGain {
  constructor(public ctx: FakeCtx) { super(); }
  override connect(target: unknown) {
    this.ctx.log.push('gain.connect');
    if (this.ctx.failAt === 'gain.connect') boom('gain.connect');
    return super.connect(target);
  }
}
class FailingAnalyser extends FakeAnalyser {
  constructor(public ctx: FakeCtx) { super(); }
  override connect(target: unknown) {
    this.ctx.log.push('analyser.connect');
    if (this.ctx.failAt === 'analyser.connect') boom('analyser.connect');
    return super.connect(target);
  }
}
class FailingSource extends FakeSource {
  constructor(public ctx: FakeCtx) { super(); }
  override connect(target: unknown) {
    this.ctx.log.push('source.connect');
    if (this.ctx.failAt === 'source.connect') boom('source.connect');
    return super.connect(target);
  }
}

/** FakeCtx 注入版：用真实方法抛错代替 helper 的 failAt 参数。 */
function realFailCtx(ctx: FakeCtx): FakeCtx {
  const origAnalyser = ctx.createAnalyser.bind(ctx);
  const origGain = ctx.createGain.bind(ctx);
  const origSource = ctx.createMediaElementSource.bind(ctx);
  ctx.createAnalyser = () => {
    const a = origAnalyser() as unknown as FakeAnalyser;
    Object.setPrototypeOf(a, FailingAnalyser.prototype);
    (a as unknown as FailingAnalyser).ctx = ctx;
    ctx.analyserNodes[ctx.analyserNodes.length - 1] = a;
    return a;
  };
  ctx.createGain = () => {
    const g = origGain() as unknown as FakeGain;
    Object.setPrototypeOf(g, FailingGain.prototype);
    (g as unknown as FailingGain).ctx = ctx;
    ctx.gainNodes[ctx.gainNodes.length - 1] = g;
    return g;
  };
  ctx.createMediaElementSource = (el: ClaimedAudio) => {
    const s = origSource(el) as unknown as FakeSource;
    Object.setPrototypeOf(s, FailingSource.prototype);
    (s as unknown as FailingSource).ctx = ctx;
    ctx.sourceNodes[ctx.sourceNodes.length - 1] = s;
    return s;
  };
  return ctx;
}

class FakeAudio implements ClaimedAudio {
  muted = false;
  volume = 1;
  [CLAIMED]?: boolean;
}

function newEnv(failAt?: AudioGraphStep) {
  const ctxs: FakeCtx[] = [];
  const Ctor = class {
    constructor() {
      const ctx = realFailCtx(new FakeCtx(failAt));
      ctxs.push(ctx);
      return ctx as unknown as AudioContext;
    }
  } as unknown as typeof AudioContext;
  const cache: AudioGraphCache = new WeakMap();
  const audio = new FakeAudio() as unknown as HTMLAudioElement;
  // failAt 放到 FakeCtx 里真实抛错；acquire 不再传 failAt。
  const acquire = () => acquireAudioGraph(audio, { cache, AudioContextCtor: Ctor });
  return { ctxs, cache, audio, acquire };
}

/** 调用方（Lead）的职责：按 audioOutputPlan 把元素与 outGain 同步。 */
function applyPlan(
  audio: FakeAudio,
  graphExists: boolean,
  inShell: boolean,
  muted: boolean,
  volume: number,
  outGain: FakeGain | null,
) {
  const plan = audioOutputPlan(graphExists, inShell, muted, volume);
  audio.muted = plan.elementMuted;
  audio.volume = plan.elementVolume;
  if (outGain) outGain.gain.value = plan.gain;
  return plan;
}

const PRE_CLAIM_STEPS: AudioGraphStep[] = [
  'createAnalyser',
  'createGain',
  'gain.connect',
  'analyser.connect',
  'createMediaElementSource',
];
const POST_CLAIM_STEPS: AudioGraphStep[] = ['source.connect'];

describe('acquireAudioGraph：正常建图与复用', () => {
  it('首次建图顺序：analyser→gain→gain.connect→analyser.connect→source→source.connect', () => {
    const env = newEnv();
    const r = env.acquire();
    expect(r.error).toBeNull();
    expect(r.claimedNow).toBe(true);
    expect(r.claimed).toBe(true);
    expect(r.reused).toBe(false);
    expect(r.graph).not.toBeNull();
    const ctx = env.ctxs[0];
    expect(ctx.log).toEqual([
      'createAnalyser', 'createGain', 'gain.connect', 'analyser.connect',
      'createMediaElementSource', 'source.connect',
    ]);
    expect(ctx.createMediaElementSourceCalls).toBe(1);
    expect(ctx.analyserNodes[0].fftSize).toBe(128);
    expect(ctx.sourceNodes[0].connections).toBe(1);
    expect(ctx.analyserNodes[0].connections).toBe(1);
    expect(ctx.gainNodes[0].connections).toBe(1);
    expect(ctx.gainNodes[0]).toBe(r.graph!.outGain);
    expect(ctx.closeCalls).toBe(0);
  });

  it('重复调用复用同一 ctx/analyser/outGain：createMediaElementSource 至多一次、0 close', () => {
    const env = newEnv();
    const first = env.acquire();
    for (let i = 0; i < 3; i += 1) {
      const again = env.acquire();
      expect(again.graph).toBe(first.graph);
      expect(again.claimedNow).toBe(false);
      expect(again.reused).toBe(true);
    }
    expect(env.ctxs).toHaveLength(1);
    expect(env.ctxs[0].createMediaElementSourceCalls).toBe(1);
    expect(env.ctxs[0].closeCalls).toBe(0);
  });

  it('宿主共享 cache 注入：sharedAudioGraphOf / setSharedAudioGraph 走同一 cache', () => {
    const env = newEnv();
    const r = env.acquire();
    expect(sharedAudioGraphOf(env.audio, env.cache)).toBe(r.graph);
    expect(pendingAudioGraphOf(env.audio, env.cache)).toBeUndefined();
    const other = new FakeAudio() as unknown as HTMLAudioElement;
    setSharedAudioGraph(other, r.graph!, env.cache);
    expect(sharedAudioGraphOf(other, env.cache)).toBe(r.graph);
  });
});

describe('acquireAudioGraph：接管前失败可 close/删除并重建', () => {
  it('createContext 抛错（无 ctx）、无 claim、下次从零重建', () => {
    const env = newEnv();
    const CtorFail = class { constructor() { throw new Error('failAt: createContext'); } } as unknown as typeof AudioContext;
    const r = acquireAudioGraph(env.audio, { cache: env.cache, AudioContextCtor: CtorFail });
    expect(r.graph).toBeNull();
    expect(r.claimed).toBe(false);
    expect(r.error?.message).toContain('createContext');
    expect(env.ctxs).toHaveLength(0);
    expect(pendingAudioGraphOf(env.audio, env.cache)).toBeUndefined();
    const ok = env.acquire();
    expect(ok.claimedNow).toBe(true);
  });

  for (const step of PRE_CLAIM_STEPS) {
    it('接管前 ' + step + ' 抛错：close(ctx)、清缓存、不标记 claimed，下次重建', () => {
      const env = newEnv(step);
      const failed = env.acquire();
      expect(failed.graph).toBeNull();
      expect(failed.claimed).toBe(false);
      expect(failed.error?.message).toContain(step);
      const ctx = env.ctxs[0];
      expect(ctx.closeCalls).toBe(1);
      expect(ctx.log[ctx.log.length - 1]).toBe('close');
      expect(env.cache.has(env.audio) === false || pendingAudioGraphOf(env.audio, env.cache) === undefined).toBe(true);
      expect(sharedAudioGraphOf(env.audio, env.cache)).toBeUndefined();
      if (step === 'createMediaElementSource') {
        expect(ctx.createMediaElementSourceCalls).toBe(1);
        // 失败发生在接管前：FakeCtx 因 failAt 先抛，元素未被标记 CLAIMED。
        expect((env.audio as unknown as ClaimedAudio)[CLAIMED]).toBeUndefined();
      }
    });
  }
});

describe('acquireAudioGraph：接管后失败绝不 close/disconnect，pending 可重试', () => {
  for (const step of POST_CLAIM_STEPS) {
    it('source.connect 抛错：pending 非已claim完整图，不 close/disconnect，不重新 createMediaElementSource', () => {
      const env = newEnv(step);
      const failed = env.acquire();
      expect(failed.graph).toBeNull();
      expect(failed.claimed).toBe(true);
      expect(failed.error?.message).toContain(step);
      const ctx = env.ctxs[0];
      expect(ctx.createMediaElementSourceCalls).toBe(1);
      expect(ctx.closeCalls).toBe(0);
      expect(ctx.sourceNodes[0].disconnects).toBe(0);
      for (const a of ctx.analyserNodes) expect(a.disconnects).toBe(0);
      for (const g of ctx.gainNodes) expect(g.disconnects).toBe(0);
      expect(sharedAudioGraphOf(env.audio, env.cache)).toBeUndefined();
      const pending = pendingAudioGraphOf(env.audio, env.cache);
      expect(pending).toBeDefined();
      expect(pending!.ctx).toBe(ctx);
      expect(pending!.source).toBe(ctx.sourceNodes[0]);
      expect(pending!.step).toBe('source.connect');
    });
  }

  it('source.connect 多次失败后恢复：始终 1 次 createMediaElementSource、0 close', () => {
    const env = newEnv('source.connect');
    for (let i = 0; i < 3; i += 1) {
      const r = env.acquire();
      expect(r.claimed).toBe(true);
      expect(r.graph).toBeNull();
    }
    expect(env.ctxs[0].createMediaElementSourceCalls).toBe(1);
    expect(env.ctxs[0].closeCalls).toBe(0);
    expect(env.ctxs[0].sourceNodes).toHaveLength(1);
    // 清除注入故障后用同一 ctx/pending 重试（不得新建 ctx 或重新 claim）。
    env.ctxs[0].failAt = undefined;
    const ok = env.acquire();
    expect(ok.error).toBeNull();
    expect(ok.graph).not.toBeNull();
    expect(env.ctxs).toHaveLength(1);
    expect(env.ctxs[0].createMediaElementSourceCalls).toBe(1);
    expect(env.ctxs[0].closeCalls).toBe(0);
  });
});

describe('音量/静音交 Lead 的 audioOutputPlan', () => {
  it('首次 30%：元素 volume=1，outGain=0.3，无双重衰减', () => {
    const env = newEnv();
    const el = env.audio as unknown as FakeAudio;
    applyPlan(el, false, false, false, 0.3, null);
    expect(el.volume).toBeCloseTo(0.3, 5);
    const r = env.acquire();
    applyPlan(el, true, false, false, 0.3, r.graph!.outGain as unknown as FakeGain);
    expect(el.muted).toBe(false);
    expect(el.volume).toBe(1);
    expect((r.graph!.outGain as unknown as FakeGain).gain.value).toBeCloseTo(0.3, 5);
  });

  it('静音首次进入：analyser 非 0，outGain=0', () => {
    const env = newEnv();
    const el = env.audio as unknown as FakeAudio;
    applyPlan(el, false, false, true, 0.8, null);
    expect(el.muted).toBe(true);
    const r = env.acquire();
    applyPlan(el, true, false, true, 0.8, r.graph!.outGain as unknown as FakeGain);
    expect(el.muted).toBe(false);
    expect(el.volume).toBe(1);
    expect((r.graph!.outGain as unknown as FakeGain).gain.value).toBe(0);
  });

  it('helper 自身不改动元素 muted/volume', () => {
    const env = newEnv();
    const el = env.audio as unknown as FakeAudio;
    el.muted = true;
    el.volume = 0.2;
    env.acquire();
    expect(el.muted).toBe(true);
    expect(el.volume).toBeCloseTo(0.2, 5);
  });
});
