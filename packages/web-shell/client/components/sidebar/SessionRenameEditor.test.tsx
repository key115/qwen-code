// @vitest-environment jsdom

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionRenameEditor } from './SessionRenameEditor';

// 【補足】このファイルの役割: SessionRenameEditor.tsx（サイドバーでセッション名をその場で編集する入力欄）のテスト。
// 入力のたびに下書き（draft）を親へ通知すること、送信で確定（onCommit）、Escape やフォーカス喪失で
// 取り消し（onCancel）すること、再マウント後に下書きを復元できることを確認する。
// 実際の利用箇所は WebShellSidebar.tsx のセッション行。

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ（未設定だと警告が出る）。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】エディタを実 DOM（jsdom）に描画するヘルパー。コールバックは未指定なら vi.fn()（呼び出しを記録するモック関数）。
// 戻り値の unmount で後片付けする。初期表示名は initialName（下書き）があればそれ、なければ label。
function renderEditor(
  overrides: {
    label?: string;
    initialName?: string;
    onDraftChange?: (name: string) => void;
    onCommit?: (name: string) => void;
    onCancel?: () => void;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onCommit = overrides.onCommit ?? vi.fn();
  const onCancel = overrides.onCancel ?? vi.fn();
  const onDraftChange = overrides.onDraftChange ?? vi.fn();
  act(() => {
    root.render(
      <I18nProvider language="en">
        <SessionRenameEditor
          label={overrides.label ?? 'Original name'}
          initialName={overrides.initialName}
          onDraftChange={onDraftChange}
          onCommit={onCommit}
          onCancel={onCancel}
        />
      </I18nProvider>,
    );
  });
  const input = container.querySelector('input');
  expect(input).not.toBeNull();
  return {
    container,
    input: input!,
    onDraftChange,
    onCommit,
    onCancel,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

// 【補足】入力欄への文字入力を模擬するヘルパー。React は input.value への直接代入を検知できないため、
// HTMLInputElement.prototype の value セッター（setter）を直接呼んでから 'input' イベントを発火させる。
// こうすると React の onChange が本物のユーザー入力と同じように呼ばれる（React Testing Library の定番手法）。
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionRenameEditor', () => {
  // 【補足】入力のたびに onDraftChange が呼ばれるが、確定（onCommit）はフォーム送信まで行われないこと。
  it('records the draft on every edit and commits it on submit', () => {
    const { container, input, onDraftChange, onCommit, unmount } =
      renderEditor();

    expect(input.value).toBe('Original name');
    act(() => type(input, 'Renamed session'));
    expect(input.value).toBe('Renamed session');
    // The draft is recorded outside the editor so a remount can restore it;
    // the rename itself is not committed until submit.
    // 下書きはエディタの外側に記録され、再マウントされても復元できる。
    // 名前変更そのものは送信（submit）されるまで確定しない。
    expect(onDraftChange).toHaveBeenCalledWith('Renamed session');
    expect(onCommit).not.toHaveBeenCalled();

    act(() =>
      container
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    expect(onCommit).toHaveBeenCalledWith('Renamed session');
    unmount();
  });

  // 【補足】一度アンマウントしても、親が保持していた下書きを initialName で渡せば入力途中の値が復元されること。
  // （例: サイドバーの再描画やリスト並べ替えでエディタが作り直されても、入力内容を失わないため）
  it('restores an in-progress draft after a remount', () => {
    const first = renderEditor({ initialName: 'My unsaved draft' });
    expect(first.input.value).toBe('My unsaved draft');
    first.unmount();

    const second = renderEditor({ initialName: 'My unsaved draft' });
    expect(second.input.value).toBe('My unsaved draft');
    second.unmount();
  });

  // 【補足】Escape キーで取り消し（onCancel）され、確定（onCommit）は呼ばれないこと。
  it('cancels on Escape without committing', () => {
    const { input, onCancel, onCommit, unmount } = renderEditor();

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】入力欄からフォーカスが外れた（focusout）ときも取り消し扱いになること（他所クリックで編集終了）。
  it('cancels when the input loses focus', () => {
    const { input, onCancel, unmount } = renderEditor();

    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    unmount();
  });
});
