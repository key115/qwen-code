// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: 利用可能なツール一覧を表示する ToolsDialog.tsx のアクセシビリティ配線テスト。
// daemon の useTools() フックをモックして 2 つのツールを返し、listbox/option の id、
// aria-activedescendant（現在の選択肢）、aria-expanded（説明の展開状態）がキー操作に追随することを検証する。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には scrollIntoView が無いため空実装を入れる（選択移動時にリストが呼ぶ）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】tool-a は説明（description）付きで展開可能、tool-b は説明なしで aria-expanded 自体を持たない想定。
const tools = [
  { name: 'tool-a', displayName: 'Tool A', enabled: true, description: 'A' },
  { name: 'tool-b', displayName: 'Tool B', enabled: false },
];

// 【補足】daemon からツール一覧を取得する useTools() を固定値を返すモックに差し替える。
// vi.mock は巻き上げられるが、ファクトリが参照する `tools` は呼び出し時（コンポーネント描画時）に評価されるので問題ない。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useTools: () => ({
    status: { errors: [] },
    tools,
    loading: false,
    error: undefined,
  }),
}));

const { ToolsDialog } = await import('./ToolsDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ToolsDialog />
      </I18nProvider>,
    );
  });
}

function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, cancelable: true }),
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】初期状態で先頭 option が active、ArrowDown で 2 番目へ、ArrowUp + Enter で先頭の説明が展開されることを検証。
describe('ToolsDialog a11y wiring', () => {
  it('exposes a listbox with option ids, aria-activedescendant and aria-expanded', () => {
    mount();

    const list = container!.querySelector<HTMLElement>('[role="listbox"]');
    expect(list).not.toBeNull();
    expect(list!.getAttribute('aria-activedescendant')).toBe(
      'tools-list-opt-0',
    );

    const options = Array.from(
      container!.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(options).toHaveLength(2);
    expect(options[0]!.id).toBe('tools-list-opt-0');
    expect(options[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(options[1]!.getAttribute('aria-expanded')).toBeNull();

    press('ArrowDown');
    expect(list!.getAttribute('aria-activedescendant')).toBe(
      'tools-list-opt-1',
    );

    // Move back and expand the first tool via Enter.
    // 先頭に戻り、Enter で最初のツールを展開する。
    press('ArrowUp');
    press('Enter');
    expect(options[0]!.getAttribute('aria-expanded')).toBe('true');
  });
});
