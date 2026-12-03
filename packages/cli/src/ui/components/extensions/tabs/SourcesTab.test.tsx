/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { Key } from '../../../hooks/useKeypress.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';
import { SourcesTab } from './SourcesTab.js';

// 【補足】このファイルの役割:
// 拡張機能管理ダイアログの Sources（Marketplaces）タブ（SourcesTab.tsx）の単体テスト。
// 「Install a new extension」からインストール元を入力して実行したとき、
// installExtension() が「コミット済みだが警告あり」（extension_committed_with_warnings）の
// エラーで reject されても失敗扱いせず、警告表示・onChanged 通知・一覧再読み込みを行うことを検証する。
// このエラーは「拡張のインストール自体は確定（committed）したが、後処理で問題があった」ことを表す。

// 【補足】vi.mock のファクトリーから参照できるよう vi.hoisted でモックを作る。
// mockTextInput は描画せず null を返し、渡された onChange/onSubmit を取り出すために使う。
const mockUseKeypress = vi.hoisted(() => vi.fn());
const mockTextInput = vi.hoisted(() => vi.fn((_props: unknown) => null));
const mockParseInstallSource = vi.hoisted(() =>
  vi.fn(async (source: string) => ({ type: 'git' as const, source })),
);

vi.mock('../../../hooks/useKeypress.js', () => ({
  useKeypress: mockUseKeypress,
}));

vi.mock('../../shared/TextInput.js', () => ({ TextInput: mockTextInput }));

vi.mock('../../shared/RadioButtonSelect.js', () => ({
  RadioButtonSelect: vi.fn((_props: unknown) => null),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return { ...actual, parseInstallSource: mockParseInstallSource };
});

interface TextInputProps {
  onChange: (value: string) => void;
  onSubmit: () => void;
}

// 【補足】isActive: true で登録された最新のキーハンドラー（今入力を受け付けているもの）を返す。
function activeKeypress(): (key: Key) => void {
  const call = mockUseKeypress.mock.calls.findLast(
    (args) => (args[1] as { isActive: boolean }).isActive,
  );
  return call?.[0] as (key: Key) => void;
}

// 【補足】core の「コミット済みだが警告あり」エラーを模した Error。Object.assign で
// code / committed / identity / warnings プロパティを足し、本物の判定関数
// （isExtensionCommittedWithWarningsError）がこのエラーとして認識できる形にしている。
function committedWarning(): Error {
  return Object.assign(new Error('committed with warnings'), {
    code: 'extension_committed_with_warnings',
    committed: true,
    identity: { id: 'demo-id', name: 'demo' },
    warnings: [
      { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
    ],
  });
}

describe('SourcesTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】手順:
  // 1. 初回読み込み（refreshCache）を待つ
  // 2. 先頭行（Install a new extension）で Enter → 入力画面へ
  // 3. TextInput の onChange で 'owner/demo' を入力し、再描画後の最新 props の onSubmit で確定
  //    （onChange 後は state が変わり新しい props で再描画されるため、mock.calls.at(-1) を取り直す）
  // 4. 警告ステータスが出ること、installExtension に解析済みメタデータが渡ること、
  //    onChanged が 1 回呼ばれ一覧が再読み込みされる（refreshCache 2 回目）ことを確認
  it('reports a committed install warning without treating it as failure', async () => {
    const manager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      getLoadedExtensions: vi.fn(() => []),
      getSources: vi.fn(() => []),
      installExtension: vi.fn().mockRejectedValue(committedWarning()),
    };
    const config = {
      getExtensionManager: () => manager,
    } as unknown as Config;
    const statuses: Array<StatusMessage | null> = [];
    const onChanged = vi.fn();

    render(
      <SourcesTab
        config={config}
        isActive
        onLockChange={vi.fn()}
        onStatus={(status) => statuses.push(status)}
        onChanged={onChanged}
        onBrowse={vi.fn()}
        onFooter={vi.fn()}
        reloadSignal={0}
      />,
    );
    await waitFor(() => expect(manager.refreshCache).toHaveBeenCalled());

    await act(async () => {
      activeKeypress()({ name: 'return' } as Key);
    });
    let input = mockTextInput.mock.calls.at(-1)?.[0] as
      | TextInputProps
      | undefined;
    await act(async () => {
      input?.onChange('owner/demo');
    });
    input = mockTextInput.mock.calls.at(-1)?.[0] as TextInputProps | undefined;
    await act(async () => {
      input?.onSubmit();
    });

    await waitFor(() =>
      expect(statuses).toContainEqual({
        type: 'warning',
        text: 'committed with warnings',
      }),
    );
    expect(manager.installExtension).toHaveBeenCalledWith({
      type: 'git',
      source: 'owner/demo',
    });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(manager.refreshCache).toHaveBeenCalledTimes(2);
  });
});
