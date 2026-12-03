// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellThemeId } from '../../themeContext';
import { ThemeDialog } from './ThemeDialog';

// 【補足】このファイルの役割: テーマ選択ダイアログ ThemeDialog.tsx のアクセシビリティ（a11y）テスト。
// リスト（role="listbox"）の aria-activedescendant 属性が、実在する option 要素の id を指し、
// 矢印キー操作に追随することを検証する。aria-activedescendant はフォーカスをリストに置いたまま
// 「現在の選択肢」をスクリーンリーダーに伝える仕組みで、id がずれると読み上げが壊れる。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// jsdom has no layout — stub the scroll-into-view the list uses on selection.
// jsdom にはレイアウト機能がないため、選択時にリストが呼ぶ scrollIntoView をスタブ（空実装）にする。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】I18nProvider（多言語化コンテキスト）で包んでレンダリングするヘルパー。
function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

// 【補足】window に keydown を発火させる。ダイアログはグローバルのキーイベントを購読している。
function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, cancelable: true }),
    );
  });
}

function listbox(): HTMLElement {
  return container!.querySelector('[role="listbox"]')!;
}

/** The option the listbox currently points `aria-activedescendant` at. （listbox の aria-activedescendant が現在指している option 要素を返す。） */
function activeOption(): HTMLElement | null {
  const id = listbox().getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】初期表示時に現在のテーマ（Dark）が選択状態で参照されていること、
// ArrowDown 後も参照先が実在する別の option に移ることを検証する。
describe('ThemeDialog aria-activedescendant coupling', () => {
  it('points aria-activedescendant at an existing option, tracking arrow nav', () => {
    mount(
      <ThemeDialog
        currentTheme={WebShellThemeId.Dark}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Opens on the current theme; the referenced id must resolve to a real
    // option element (guards the hand-built `theme-opt-<i>` id scheme).
    // 現在のテーマを選んだ状態で開く。参照される id は実在する option 要素に
    // 解決できなければならない（手組みの `theme-opt-<i>` という id 体系のずれを防ぐ）。
    const initial = activeOption();
    expect(initial).not.toBeNull();
    expect(initial!.getAttribute('role')).toBe('option');
    expect(initial!.getAttribute('aria-selected')).toBe('true');

    // Arrowing moves the reference, and it still resolves to a real option.
    // 矢印キーで参照先が移動し、移動後も実在する option に解決できる。
    press('ArrowDown');
    const next = activeOption();
    expect(next).not.toBeNull();
    expect(next!.getAttribute('role')).toBe('option');
    expect(next).not.toBe(initial);
  });
});
