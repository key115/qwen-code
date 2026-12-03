/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';

// 【補足】このファイルの役割:
// - ./workflow-save-overlay.tsx（`/workflows` 詳細ビュー内の「この実行をワークフローとして保存」入力 UI）のテスト。
// - 2 つの依存をモック化している:
//   1. useKeypress: 本物は stdin のキー入力を購読するフック。モックでは登録されたコールバックを
//      配列 handlers に溜め、テストから直接呼んでキー入力を擬似的に発生させる（実ターミナル不要）。
//   2. saveWorkflowScript（core）: 実際にファイルへ書き込まず、テストごとに戻り値（saved / exists）を指定する。
//      importOriginal で core の本物を読み込み、この関数だけ差し替える（部分モック）。
// - vi.mock は vitest によってファイル先頭へ巻き上げ（hoist）られるため、下の import は既にモック版を受け取る。

vi.mock('../../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return { ...actual, saveWorkflowScript: vi.fn() };
});

import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { saveWorkflowScript, type Config } from '@qwen-code/qwen-code-core';
import { WorkflowSaveOverlay } from './workflow-save-overlay.js';

const mockedUseKeypress = vi.mocked(useKeypress);
const mockedSave = vi.mocked(saveWorkflowScript);

// 【補足】Key オブジェクトを作るヘルパー。必要なプロパティだけ渡せば残りは既定値で埋める。
// Partial<Key> は「Key の全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
function key(partial: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...partial,
  };
}

// 【補足】オーバーレイを描画し、操作用の関数を返すテスト用セットアップ。
// - useKeypress のモック実装で、isActive が false でないコールバックだけを handlers に積む。
//   再描画のたびにフックが呼ばれ配列が伸びるので、press() は常に最後（最新のクロージャ）を使う。
// - press(): 1 キー分のイベントを act() 内で送る。act は React の状態更新を確定させてから戻るための関数。
// - type(): 文字列を 1 文字ずつ press する（名前入力の擬似タイピング）。
// - onClose: 保存成功時は名前付き、キャンセル時は引数なしで呼ばれるコールバックのモック。
function setup(props: Partial<Parameters<typeof WorkflowSaveOverlay>[0]> = {}) {
  const handlers: Array<(k: Key) => void> = [];
  mockedUseKeypress.mockImplementation((cb, opts) => {
    if (opts?.isActive !== false) handlers.push(cb as (k: Key) => void);
  });
  const onClose = vi.fn();
  const { lastFrame } = render(
    <WorkflowSaveOverlay
      script="return 1;"
      config={{} as Config}
      isActive
      onClose={onClose}
      {...props}
    />,
  );
  const press = async (k: Partial<Key>) => {
    await act(async () => {
      handlers[handlers.length - 1]?.(key(k));
    });
  };
  const type = async (text: string) => {
    for (const ch of text) await press({ name: ch, sequence: ch });
  };
  return { lastFrame, press, type, onClose };
}

describe('WorkflowSaveOverlay', () => {
  // 【補足】テスト間で saveWorkflowScript モックの呼び出し履歴と戻り値設定が残らないよう毎回リセットする。
  beforeEach(() => {
    mockedSave.mockReset();
  });

  // 【補足】初期表示（編集フェーズ）に、タイトル・スコープ切替（project / user）・操作ヒントが出ることを確認。
  it('renders the name field, scope toggle, and hints in edit phase', () => {
    const { lastFrame } = setup();
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Save workflow');
    expect(frame).toContain('project');
    expect(frame).toContain('user');
    expect(frame).toContain('Enter save');
  });

  // 【補足】入力した文字が名前欄に追記されて表示されることを確認（独自の簡易エディタの基本動作）。
  it('appends typed characters to the name', async () => {
    const { lastFrame, type } = setup();
    await type('flow');
    expect(lastFrame() ?? '').toContain('flow');
  });

  // 【補足】Enter で既定スコープ（project）に保存し、保存先パスを表示する。完了画面で次のキーを押すと
  // onClose('flow') で閉じる、という 2 段階の流れを確認する。初回保存は overwrite:false（上書きしない）。
  // expect.objectContaining は「少なくともこのプロパティを含む」部分一致の比較。
  it('saves to project scope on submit, then closes on the next key', async () => {
    mockedSave.mockResolvedValue({
      status: 'saved',
      name: 'flow',
      scope: 'project',
      path: '/proj/.qwen/workflows/flow.js',
    });
    const { lastFrame, type, press, onClose } = setup();
    await type('flow');
    await press({ name: 'return' });
    expect(mockedSave).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: 'flow',
        scope: 'project',
        script: 'return 1;',
        overwrite: false,
      }),
    );
    expect(lastFrame() ?? '').toContain(
      'Saved to /proj/.qwen/workflows/flow.js',
    );
    await press({ name: 'return' });
    expect(onClose).toHaveBeenCalledWith('flow');
  });

  // 【補足】Tab キーで保存先がユーザー全体（~/.qwen/workflows）の user スコープに切り替わることを確認。
  it('Tab toggles to user scope', async () => {
    mockedSave.mockResolvedValue({
      status: 'saved',
      name: 'flow',
      scope: 'user',
      path: '/home/.qwen/workflows/flow.js',
    });
    const { type, press } = setup();
    await type('flow');
    await press({ name: 'tab' });
    await press({ name: 'return' });
    expect(mockedSave).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'user' }),
    );
  });

  // 【補足】名前は小文字始まりの kebab-case のみ許可。不正な名前では保存処理を呼ばず、
  // エラーメッセージを表示することを確認する（不正なファイル名の書き込みを防ぐ）。
  it('rejects an invalid name without calling save', async () => {
    const { type, press, lastFrame } = setup();
    await type('Bad'); // leading uppercase → invalid （先頭が大文字なので不正な名前）
    await press({ name: 'return' });
    expect(mockedSave).not.toHaveBeenCalled();
    expect(lastFrame() ?? '').toMatch(/Invalid workflow name|lower-case/);
  });

  // 【補足】Esc は保存せずに閉じる。onClose が引数なし（＝保存しなかった）で呼ばれることを確認。
  it('Esc cancels without saving', async () => {
    const { press, onClose } = setup();
    await press({ name: 'escape' });
    expect(onClose).toHaveBeenCalledWith();
    expect(mockedSave).not.toHaveBeenCalled();
  });

  // 【補足】同名ファイルが既にある場合の流れ:
  //   1. 1 回目の保存は status:'exists' を返す（mockResolvedValueOnce で 1 回だけの戻り値を順に指定）。
  //   2. 画面に「already exists」の上書き確認が出る。
  //   3. y を押すと overwrite:true で再度保存が呼ばれる。
  it('prompts to overwrite on collision and retries with overwrite:true', async () => {
    mockedSave
      .mockResolvedValueOnce({
        status: 'exists',
        name: 'flow',
        scope: 'project',
        path: '/proj/.qwen/workflows/flow.js',
      })
      .mockResolvedValueOnce({
        status: 'saved',
        name: 'flow',
        scope: 'project',
        path: '/proj/.qwen/workflows/flow.js',
      });
    const { type, press, lastFrame } = setup();
    await type('flow');
    await press({ name: 'return' });
    expect(lastFrame() ?? '').toContain('already exists');
    await press({ name: 'y', sequence: 'y' });
    expect(mockedSave).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ overwrite: true }),
    );
  });
});
