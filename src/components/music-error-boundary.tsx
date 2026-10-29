'use client';

/**
 * 音乐播放链路错误边界：歌词解析异常、进度渲染 NaN、字体动画溢出等渲染期
 * 错误不再掀翻整个页面（真机反馈「进度条不动然后崩溃」的兜底）。
 * 捕获后展示一键恢复条；播放队列与音乐状态保存在 zustand（内存），
 * 不刷新页面即可继续选歌播放。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = { children: ReactNode; label?: string };

type State = { error: Error | null };

export class MusicErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 不上报（无 Sentry），console 留痕即可；信息里带组件栈方便定位
    console.error('[music-error-boundary]', error.message, info.componentStack);
  }

  private reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-line bg-surface/60 px-4 py-6 text-center">
        <p className="text-sm text-fg">音乐界面出了点问题</p>
        <p className="max-w-md truncate text-xs text-muted" title={this.state.error.message}>
          {this.state.error.message}
        </p>
        <button
          type="button"
          onClick={this.reset}
          className="rounded-full bg-accent/15 px-4 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/25"
        >
          恢复播放界面
        </button>
      </div>
    );
  }
}
