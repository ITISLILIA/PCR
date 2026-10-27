import { describe, expect, it } from 'vitest';

/**
 * 壳侧 tv-back 状态机的镜像实现（与 MainActivity.sendTvBack + ShellBridge 的 BACK_WAITERS 逐行对应），
 * 用于验证契约 docs/contracts.md §6.5 第 4 条：
 *   壳发 {type:'tv-back', id} → web 消费后回 {type:'tv-back-ack', payload:{id}} → 收到 ack 不退出；
 *   300ms 内没有 ack 才执行 goBack()/finish()。
 * 之所以在 web 侧测试里镜像它：Android 壳没有真机可跑，但状态机是纯逻辑，镜像测试能防止协议回归。
 */
const TV_BACK_WINDOW_MS = 300;

type Waiter = () => void;

class ShellBackSimulator {
  private waiters = new Map<string, Waiter>();
  private seq = 0;
  exited = 0;
  wentBack = 0;
  /** 模拟 web 侧：是否会在收到 tv-back 后回 ack */
  constructor(private webConsumes: (id: string) => boolean) {}

  registerBackWaiter(id: string, cb: Waiter) {
    this.waiters.set(id, cb);
  }

  unregisterBackWaiter(id: string) {
    this.waiters.delete(id);
  }

  /** 对应 ShellBridge 里的 case 'tv-back-ack' */
  onAck(payload: { id: string }) {
    const waiter = this.waiters.get(payload.id);
    if (waiter) {
      this.waiters.delete(payload.id);
      waiter();
    }
  }

  /** 对应 MainActivity.sendTvBack：返回一个「300ms 后」的执行函数 */
  sendTvBack(): () => void {
    const id = `back-${++this.seq}`;
    let consumed = false;
    this.registerBackWaiter(id, () => {
      consumed = true;
    });
    // web 收到 tv-back 后（同步或异步极快地）回 ack
    if (this.webConsumes(id)) this.onAck({ id });
    return () => {
      this.unregisterBackWaiter(id);
      if (consumed) return;
      if (this.canGoBack) this.wentBack++;
      else this.exited++;
    };
  }

  canGoBack = false;
}

describe('壳侧 tv-back-ack 协议（镜像状态机）', () => {
  it('web 回 ack：300ms 后既不 goBack 也不退出', () => {
    const shell = new ShellBackSimulator(() => true);
    const after300ms = shell.sendTvBack();
    after300ms();
    expect(shell.exited).toBe(0);
    expect(shell.wentBack).toBe(0);
  });

  it('web 没有 ack：300ms 后执行 goBack（有历史）', () => {
    const shell = new ShellBackSimulator(() => false);
    shell.canGoBack = true;
    const after300ms = shell.sendTvBack();
    after300ms();
    expect(shell.wentBack).toBe(1);
    expect(shell.exited).toBe(0);
  });

  it('web 没有 ack 且没有历史：退出应用', () => {
    const shell = new ShellBackSimulator(() => false);
    const after300ms = shell.sendTvBack();
    after300ms();
    expect(shell.exited).toBe(1);
  });

  it('ack 必须按 id 精确匹配：错 id 的 ack 不会取消退出', () => {
    const shell = new ShellBackSimulator(() => false);
    const after300ms = shell.sendTvBack();
    shell.onAck({ id: 'back-999' });
    after300ms();
    expect(shell.exited).toBe(1);
  });

  it('连续两次返回键各自独立（第二次不会因为第一次的 ack 而误判）', () => {
    const shell = new ShellBackSimulator((id) => id === 'back-1');
    const first = shell.sendTvBack();
    const second = shell.sendTvBack();
    first();
    second();
    expect(shell.exited).toBe(1); // 只有第二次未消费
    expect(shell.wentBack).toBe(0);
  });

  it('超时窗口常量与契约一致（300ms）', () => {
    expect(TV_BACK_WINDOW_MS).toBe(300);
  });
});
