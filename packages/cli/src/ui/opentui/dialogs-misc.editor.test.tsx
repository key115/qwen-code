/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Editor dialog geometry (ink EditorSettingsDialog parity): the shared list
 * primitive's number column, the absent chrome title row, and the bottom hint
 * clipped to the left column's own width the way ink's `wrap="truncate"` clips
 * it. The dialog used to hand-roll its rows, drop the numbers, print a title
 * ink does not have, and wrap the hint onto a second row.
 *
 * 日本語
 * エディター選択ダイアログの見た目（Ink の EditorSettingsDialog と同等であること）の検証:
 * 共通リスト部品による番号列、枠のタイトル行が無いこと、そして下部のヒント文が
 * Ink の `wrap="truncate"` と同じく左カラム自身の幅で切り詰められること。
 * 以前このダイアログは行を自前で組み立てていて、番号が抜け、Ink に無いタイトルを表示し、
 * ヒントが 2 行目へ折り返していた（それらの退行を防ぐためのテスト）。
 */

// 【補足】このファイルの役割: ./dialogs-misc.tsx の OpenTuiEditorDialog（/editor で開く、
// 外部エディターの好み設定ダイアログ）を jsdom 上で描画し、キー入力を送って
// 表示（番号・カーソル記号 ›・ヒントの切り詰め）と保存（settings.setValue）を検証する。
// エディターの検出やキー変換など環境依存の部分はすべてモックで固定している。
// 1 行目の @jsxImportSource は「この TSX の JSX を @opentui/react のランタイムで変換する」指定で、
// 下の vi.mock でそのランタイム自体を React DOM 用に差し替えている。

import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';

// 【補足】vi.mock のファクトリ群から共有する状態とヘルパーをまとめて巻き上げ（hoist）定義する。
// - keyboardHandlers: ダイアログが登録したキー入力ハンドラー（press() がここへキーを配る）
// - width: 端末幅（ヒントの切り詰め幅に影響）
// - editors: 表示するエディター一覧（2 件目は未インストールで無効＝選択時に飛ばされるべき行）
// - buildJsxRuntime: OpenTUI の box/text を div/span に変換する JSX ランタイムの代替
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
    editors: [
      { name: 'None', type: 'not_set', disabled: false },
      { name: 'Cursor (Not installed)', type: 'cursor', disabled: true },
      { name: 'Vim', type: 'vim', disabled: false },
    ],
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

// 【補足】useKeyboard の代替は、最初のレンダー時に 1 度だけ「安定した関数」を登録し、
// 呼ばれると ref に入っている最新のハンドラーへ転送する。再レンダーのたびに重複登録しないための工夫。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: unknown) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: unknown) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: unknown) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({
      width: mocks.state.width,
      height: 40,
    }),
    useRenderer: () => ({
      addInputHandler: () => undefined,
      removeInputHandler: () => undefined,
    }),
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
// The select handler re-checks the pick against the machine before persisting;
// nothing is detectable in the test runtime, so let every editor through.
//
// 日本語
// 選択時のハンドラーは保存前に、そのエディターがマシン上で使えるかを再確認する。
// テスト環境では何も検出できないので、すべてのエディターを通すようにする。
vi.mock('@qwen-code/qwen-code-core/utils/editor.js', () => ({
  allowEditorTypeInSandbox: () => true,
  checkHasEditorType: () => true,
  isEditorAvailable: () => true,
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: { name?: string; shift?: boolean }) => ({
    name: key.name ?? '',
    shift: key.shift ?? false,
  }),
}));
// The real manager probes the machine for installed editors at module scope,
// which would make the row set depend on the developer's own shell.
//
// 日本語
// 本物のマネージャーはモジュール読み込み時にマシン上のインストール済みエディターを調べるので、
// そのままだと表示される行が開発者自身の環境に左右されてしまう。
vi.mock('../editors/editorSettingsManager.js', () => ({
  EDITOR_DISPLAY_NAMES: { vim: 'Vim', cursor: 'Cursor' },
  editorSettingsManager: {
    getAvailableEditorDisplays: () => mocks.state.editors,
  },
}));

import { OpenTuiEditorDialog } from './dialogs-misc.js';

// 【補足】登録済みの全キーハンドラーへキーイベントを送る。act() で包むのは、
// ハンドラー内の state 更新と再レンダーを確定させてから検証するため（React Testing Library の作法）。
function press(name: string, shift = false) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler({ name, shift });
    }
  });
}

/** A list row's text: marker, then the number column, then the label. （一覧の 1 行のテキスト: カーソル記号、番号列、ラベルの順） */
function rowText(labelPrefix: string): string {
  // The right pane also renders the resolved editor name, so only accept the
  // span that sits in a marker + number + label row.
  // 右ペインにも解決済みのエディター名が描かれるので、「記号 + 番号 + ラベル」の行にある
  // span だけを採用する（正規表現 /^›?\d+\./ で番号付きの行に絞る）。
  const rows = screen
    .getAllByText((content) => content.startsWith(labelPrefix))
    .map((el) => (el.parentElement?.parentElement?.textContent ?? '').trim())
    .filter((row) => /^›?\d+\./.test(row));
  if (rows.length !== 1) {
    throw new Error(
      `expected one row for "${labelPrefix}", got ${rows.length}`,
    );
  }
  return rows[0];
}

// 【補足】最小限の偽 LoadedSettings（信頼済みワークスペース・設定は空）でダイアログを描画し、
// 検証用のモック関数（保存 setValue、閉じる onClose、通知 notify）を返す。
function renderDialog(options: { setValue?: ReturnType<typeof vi.fn> } = {}) {
  const setValue = options.setValue ?? vi.fn();
  const onClose = vi.fn();
  const notify = vi.fn();
  const settings = {
    isTrusted: true,
    merged: { general: {} },
    forScope: () => ({ settings: { general: {} } }),
    setValue,
  } as unknown as LoadedSettings;
  render(
    <OpenTuiEditorDialog
      settings={settings}
      onClose={onClose}
      notify={notify}
    />,
  );
  return { setValue, onClose, notify };
}

beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.width = 100;
});

describe('OpenTuiEditorDialog', () => {
  it('numbers the editor rows and marks the cursor, as ink radio rows do', () => {
    renderDialog();
    expect(rowText('None')).toBe('›1.None');
    expect(rowText('Cursor (Not installed)')).toBe('2.Cursor (Not installed)');
    expect(rowText('Vim')).toBe('3.Vim');
  });

  it('draws no chrome title row of its own', () => {
    renderDialog();
    expect(screen.queryByText('Editor')).toBeNull();
  });

  it('clips the hint to the left column with a single ellipsis', () => {
    renderDialog();
    // 100 columns -> a 92-column content box -> a 41-column left column, two
    // of which are its own padding: the same 39 ink measured on a real frame.
    // 100 桁 → 内容幅 92 桁 → 左カラム 41 桁、そのうち 2 桁は左カラム自身のパディング。
    // 残る 39 桁は ink が実際の画面で測った値と同じ。
    const hint = screen.getByText(/^\(Use Enter to select/)
      .textContent as string;
    expect(hint).toBe('(Use Enter to select, Tab to configure…');
    expect(hint).toHaveLength(39);
  });

  it('numbers the scope rows too, under the Apply To heading', () => {
    renderDialog();
    press('tab');
    expect(screen.getByText('> Apply To')).toBeTruthy();
    expect(rowText('User Settings')).toBe('›1.User Settings');
    expect(rowText('Workspace Settings')).toBe('2.Workspace Settings');
    const hint = screen.getByText(/^\(Use Enter to apply scope/)
      .textContent as string;
    expect(hint).not.toContain('back)');
    expect(hint.endsWith('…')).toBe(true);
    expect(hint).toHaveLength(39);
  });

  // 【補足】↓ で無効な Cursor 行を飛ばして Vim に移り、Enter で User スコープの
  // general.preferredEditor に 'vim' が保存され、ダイアログが閉じることを確認する。
  it('persists the highlighted editor into the chosen scope', () => {
    const { setValue, onClose } = renderDialog();
    press('down');
    press('return');
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.preferredEditor',
      'vim',
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('steps over the disabled row instead of landing on it', () => {
    renderDialog();
    press('down');
    expect(rowText('Vim')).toBe('›3.Vim');
    expect(rowText('Cursor (Not installed)')).toBe('2.Cursor (Not installed)');
  });

  // 【補足】設定ファイルの書き込み失敗（読み取り専用 FS など）では、エラーをダイアログ内に表示して
  // 開いたままにする。閉じてしまうとユーザーは失敗に気づけない。
  it('reports a failed write and keeps the dialog open', () => {
    const setValue = vi.fn(() => {
      throw new Error('read-only file system');
    });
    const { onClose, notify } = renderDialog({ setValue });
    press('down');
    press('return');
    expect(
      screen.getByText(/Failed to set editor preference/).textContent,
    ).toBe('Failed to set editor preference: Error: read-only file system');
    expect(notify).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
