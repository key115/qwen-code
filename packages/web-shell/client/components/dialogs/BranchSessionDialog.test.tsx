// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { BranchSessionDialog } from './BranchSessionDialog';

// 【補足】このファイルの役割: BranchSessionDialog（セッションを分岐（branch）する
// 確認ダイアログ）のテスト。分岐先を「現在のワークスペース（current）」か
// 「隔離された git worktree（worktree）」かラジオで選び、"Branch" ボタンで
// onConfirm(isolation) を呼ぶ。既定値が current であることと、worktree を
// 明示選択した場合にその値が渡ることを検証する。
// 先頭の @vitest-environment jsdom は、このファイルだけブラウザ風 DOM 環境で実行する指定。

// 【補足】React に「act() で包んだテスト環境である」と知らせるフラグ。未設定だと act 警告が出る。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

// 【補足】テスト用の描画ヘルパー。I18nProvider（英語）で包んで実 DOM に描画する。
// afterEach で unmount と DOM 除去を行い、テスト間で状態が漏れないようにしている。
function mount(onConfirm: (isolation: 'current' | 'worktree') => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BranchSessionDialog
          busy={false}
          onCancel={vi.fn()}
          onConfirm={onConfirm}
        />
      </I18nProvider>,
    );
  });
}

describe('BranchSessionDialog', () => {
  // 【補足】何も選ばずに確定すると 'current' になること（安全側の既定値）を確認する。
  // Radix のラジオは role="radio" の button で、選択状態は data-state="checked" で表される。
  it('defaults to the current workspace', () => {
    const onConfirm = vi.fn();
    mount(onConfirm);

    const radios =
      container.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect(radios[0]?.getAttribute('data-state')).toBe('checked');
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Branch')
        ?.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('current');
  });

  // 【補足】worktree のラジオをクリックしてから確定すると 'worktree' が渡ることを確認する。
  it('confirms an isolated worktree explicitly', () => {
    const onConfirm = vi.fn();
    mount(onConfirm);
    const worktree = container.querySelector<HTMLButtonElement>(
      '[role="radio"][value="worktree"]',
    );
    act(() => worktree?.click());
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Branch')
        ?.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('worktree');
  });
});
