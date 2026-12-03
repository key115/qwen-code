// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { TodoPanel } from './TodoPanel';

// 【補足】このファイルの役割: TodoPanel.tsx（入力欄付近の下部ステータス行に出る ToDo 進捗表示）の
// 振る舞いを検証する。呼び出し元は App.tsx。主な検証点:
// - onOpen 指定時は進捗表示がボタンになり、クリックで onOpen が呼ばれる
// - ホスト（埋め込み側）が追加するステータス項目（statusItems）が進捗の横に区切り「·」付きで並び、
//   クリックで各項目の onClick が呼ばれる
// - ToDo が 0 件でも statusItems だけを表示でき、その場合は進捗・ツールチップを出さない

// 【補足】React に「act() を使うテスト環境」であることを伝えるフラグ（未設定だと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】描画したルートとコンテナを記録しておき、afterEach でまとめてアンマウントする。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】英語 UI（I18nProvider language="en"）で任意の要素を描画し、コンテナ要素を返すヘルパー。
function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】テスト用の ToDo 項目を作るファクトリ。content は "Step <id>" になる。
// TodoItem['status'] は TodoItem 型の status プロパティの型（インデックスアクセス型）を取り出す書き方。
const todo = (id: string, status: TodoItem['status']): TodoItem => ({
  id,
  status,
  content: `Step ${id}`,
});

describe('TodoPanel bottom status items', () => {
  // 【補足】onOpen を渡すと進捗表示（aria-label="Step 1 / 1"）がボタンになり、
  // クリックで計画の実行画面などを開くコールバックが 1 回呼ばれることを確認する。
  it('opens plan execution from the progress control', () => {
    const onOpen = vi.fn();
    const container = render(
      <TodoPanel todos={[todo('1', 'in_progress')]} onOpen={onOpen} />,
    );

    const button = container.querySelector('button[aria-label="Step 1 / 1"]');
    act(() => (button as HTMLButtonElement).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  // 【補足】ToDo 進捗（"Step 1 / 2"＝2 件中 1 件目が進行中）とステータス項目が区切り「·」を挟んで
  // 並び、項目は title 属性付きのボタンとして描画され、クリックで onClick が呼ばれることを確認する。
  it('renders status items beside todo progress with a separator', () => {
    const onClick = vi.fn();
    const container = render(
      <TodoPanel
        todos={[todo('1', 'in_progress'), todo('2', 'pending')]}
        statusItems={[
          {
            id: 'changed-files',
            label: '1 file changed',
            title: 'Open changed files',
            onClick,
          },
        ]}
      />,
    );

    expect(container.textContent).toContain('Step 1 / 2');
    expect(container.textContent).toContain('·');
    const button = container.querySelector(
      'button[title="Open changed files"]',
    );
    expect(button?.textContent).toBe('1 file changed');
    act(() => {
      (button as HTMLButtonElement).click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  // 【補足】ToDo が空でステータス項目だけのとき、テキストは項目のラベルのみとなり、
  // ToDo 詳細ツールチップ（role="tooltip"）や "Step 0 / 0" の進捗表示が出ないことを確認する。
  // また ToDo が無いときは、項目の ariaLabel がセクション要素のアクセシブル名（aria-label）に使われる。
  it('can render status-only content without todo progress or detail tooltip', () => {
    const container = render(
      <TodoPanel
        todos={[]}
        statusItems={[
          {
            id: 'changed-files',
            label: '2 files changed',
            ariaLabel: 'Open changed files',
          },
        ]}
      />,
    );

    expect(container.textContent).toBe('2 files changed');
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
      'Open changed files',
    );
    expect(container.querySelector('div[aria-label="Step 0 / 0"]')).toBeNull();
  });
});
