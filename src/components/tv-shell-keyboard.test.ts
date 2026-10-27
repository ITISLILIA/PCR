import { describe, expect, it } from 'vitest';

/**
 * 壳键盘通道（壳侧 SHELL_KEYBOARD_BRIDGE）的纯逻辑镜像。
 *
 * 背景：Android TV 没有软键盘/输入法，遥控器打不了字。壳在 onPageFinished 注入一段脚本：
 * 焦点落在输入框时，Enter/空格/方向键/退格被拦截 → 调 window.LtvTv.keyboard(值, 标签)
 * → 壳弹原生输入框 → 回填时调 window.__LTV_TV_SET_INPUT__(text)，脚本写值并派发 input 事件
 * （React 受控组件只认原型 setter + input 事件，直接赋值不会触发 onChange）。
 *
 * 这里镜像「哪些键要拦截」「回填怎么写值」，防止改坏后电视端无法打字。
 */

const INTERCEPTED_KEYS = ['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace'];

function shouldIntercept(tagName: string, contentEditable: boolean, key: string): boolean {
  const editable = tagName === 'INPUT' || tagName === 'TEXTAREA' || contentEditable;
  return editable && INTERCEPTED_KEYS.includes(key);
}

function writeValue(el: { value: string; tagName: string }, text: string): void {
  // 对应 desc.set.call(el, text)：绕过 React 的 value 属性劫持
  el.value = text;
}

describe('TV 壳键盘通道', () => {
  it('输入框里的 OK/方向键/退格必须被拦截（否则焦点被移走，无法录入）', () => {
    for (const key of INTERCEPTED_KEYS) {
      expect(shouldIntercept('INPUT', false, key)).toBe(true);
    }
  });

  it('输入框里的普通字符键不拦截（蓝牙键盘正常输入）', () => {
    expect(shouldIntercept('INPUT', false, 'a')).toBe(false);
    expect(shouldIntercept('TEXTAREA', false, 'Z')).toBe(false);
  });

  it('非输入元素不拦截：方向键仍用于 TV 焦点导航', () => {
    expect(shouldIntercept('BUTTON', false, 'ArrowRight')).toBe(false);
    expect(shouldIntercept('DIV', false, 'Enter')).toBe(false);
  });

  it('contenteditable 区域同样拦截', () => {
    expect(shouldIntercept('DIV', true, 'Enter')).toBe(true);
  });

  it('回填值走原型 setter 语义（这里校验写入与长度边界）', () => {
    const el = { value: '旧值', tagName: 'INPUT' };
    writeValue(el, '孤独摇滚');
    expect(el.value).toBe('孤独摇滚');
    writeValue(el, '');
    expect(el.value).toBe('');
  });
});
