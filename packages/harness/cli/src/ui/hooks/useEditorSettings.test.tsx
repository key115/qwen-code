/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockedFunction,
} from 'vitest';
import { act } from 'react';
import { render } from '../../test-utils/render.js';
import { useEditorSettings } from './useEditorSettings.js';
import type {
  LoadableSettingScope,
  LoadedSettings,
} from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { MessageType } from '../types.js';
import {
  type EditorType,
  hasValidEditorCommand,
} from '@qwen-code/core';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';

// 【補足】このファイルの役割: ./useEditorSettings.ts の単体テスト。
// useEditorSettings は /editor コマンドで開く「外部エディター選択ダイアログ」の開閉状態と、選択結果の保存を担うフック
// （ui/AppContainer.tsx から呼ばれる）。選んだエディター（vscode / vim など）は設定キー general.preferredEditor に
// 保存され、diff の確認やメッセージ編集で外部エディターを起動するときに使われる。
// handleEditorSelect の流れ:
//   1. hasValidEditorCommand() でそのエディターのコマンドが使えるか確認（使えなければ何もしない）
//   2. loadedSettings.setValue(スコープ, キー, 値) で User / Project どちらかの settings.json に保存
//   3. 保存に成功したら履歴に INFO メッセージを追加し、エラー表示を消してダイアログを閉じる

// 【補足】core の hasValidEditorCommand（PATH 上にエディターのコマンドがあるか調べる関数）だけをモックに差し替える。
// 実環境にエディターが入っているかどうかでテスト結果が変わらないようにするため。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual('@qwen-code/core');
  return {
    ...actual,
    hasValidEditorCommand: vi.fn(() => true),
  };
});

const mockHasValidEditorCommand = vi.mocked(hasValidEditorCommand);

describe('useEditorSettings', () => {
  let mockLoadedSettings: LoadedSettings;
  let mockSetEditorError: MockedFunction<(error: string | null) => void>;
  let mockAddItem: MockedFunction<UseHistoryManagerReturn['addItem']>;
  let result: ReturnType<typeof useEditorSettings>;

  // 【補足】フックを呼んで戻り値を外側の result 変数に書き出すだけのテスト用コンポーネント。
  // LoadedSettings は setValue だけを持つダミー（as unknown as で型を強制）で、保存の成否を戻り値で切り替える。
  function TestComponent() {
    result = useEditorSettings(
      mockLoadedSettings,
      mockSetEditorError,
      mockAddItem,
    );
    return null;
  }

  beforeEach(() => {
    vi.resetAllMocks();

    mockLoadedSettings = {
      setValue: vi.fn().mockReturnValue(true),
    } as unknown as LoadedSettings;

    mockSetEditorError = vi.fn();
    mockAddItem = vi.fn();

    // Reset mock implementations to default
    // モックの実装を既定の状態に戻します。
    mockHasValidEditorCommand.mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】初期状態・open・exit によるダイアログの開閉状態の基本動作を確認する 3 テスト。
  it('should initialize with dialog closed', async () => {
    await render(<TestComponent />);

    expect(result.isEditorDialogOpen).toBe(false);
  });

  it('should open editor dialog when openEditorDialog is called', async () => {
    await render(<TestComponent />);

    act(() => {
      result.openEditorDialog();
    });

    expect(result.isEditorDialogOpen).toBe(true);
  });

  it('should close editor dialog when exitEditorDialog is called', async () => {
    await render(<TestComponent />);
    act(() => {
      result.openEditorDialog();
      result.exitEditorDialog();
    });
    expect(result.isEditorDialogOpen).toBe(false);
  });

  // 【補足】正常系: 設定保存、表示名（vscode → "VS Code"）入りの INFO メッセージ追加、エラーのクリア、
  // ダイアログを閉じる、の 4 点がそろって行われることを確認する。
  it('should handle editor selection successfully', async () => {
    await render(<TestComponent />);

    const editorType: EditorType = 'vscode';
    const scope = SettingScope.User;

    act(() => {
      result.openEditorDialog();
      result.handleEditorSelect(editorType, scope);
    });

    expect(mockLoadedSettings.setValue).toHaveBeenCalledWith(
      scope,
      'general.preferredEditor',
      editorType,
    );

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Editor preference set to "VS Code" in User settings.',
      },
      expect.any(Number),
    );

    expect(mockSetEditorError).toHaveBeenCalledWith(null);
    expect(result.isEditorDialogOpen).toBe(false);
  });

  // 【補足】editorType に undefined を渡すと「設定の解除」になり、undefined が保存されて cleared のメッセージになる。
  it('should handle clearing editor preference (undefined editor)', async () => {
    await render(<TestComponent />);

    const scope = SettingScope.Project;

    act(() => {
      result.openEditorDialog();
      result.handleEditorSelect(undefined, scope);
    });

    expect(mockLoadedSettings.setValue).toHaveBeenCalledWith(
      scope,
      'general.preferredEditor',
      undefined,
    );

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'Editor preference cleared in Project settings.',
      },
      expect.any(Number),
    );

    expect(mockSetEditorError).toHaveBeenCalledWith(null);
    expect(result.isEditorDialogOpen).toBe(false);
  });

  // 【補足】複数のエディター種別で、それぞれの表示名がメッセージに正しく入ることをまとめて確認する。
  it('should handle different editor types', async () => {
    await render(<TestComponent />);

    const editorTypes: EditorType[] = ['cursor', 'windsurf', 'vim'];
    const displayNames: Record<string, string> = {
      cursor: 'Cursor',
      windsurf: 'Windsurf',
      vim: 'Vim',
    };
    const scope = SettingScope.User;

    editorTypes.forEach((editorType) => {
      act(() => {
        result.handleEditorSelect(editorType, scope);
      });

      expect(mockLoadedSettings.setValue).toHaveBeenCalledWith(
        scope,
        'general.preferredEditor',
        editorType,
      );

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: `Editor preference set to "${displayNames[editorType]}" in User settings.`,
        },
        expect.any(Number),
      );
    });
  });

  // 【補足】保存先スコープ（User = ユーザー全体の設定、Project = ワークスペースの設定）がそのまま setValue と
  // メッセージに反映されることを確認する。
  it('should handle different setting scopes', async () => {
    await render(<TestComponent />);

    const editorType: EditorType = 'vscode';
    const scopes: LoadableSettingScope[] = [
      SettingScope.User,
      SettingScope.Project,
    ];

    scopes.forEach((scope) => {
      act(() => {
        result.handleEditorSelect(editorType, scope);
      });

      expect(mockLoadedSettings.setValue).toHaveBeenCalledWith(
        scope,
        'general.preferredEditor',
        editorType,
      );

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: `Editor preference set to "VS Code" in ${scope} settings.`,
        },
        expect.any(Number),
      );
    });
  });

  // 【補足】エディターのコマンドが見つからない場合は保存もメッセージ追加もせず、ダイアログも開いたままにする
  // （ユーザーが別のエディターを選び直せるように）。
  it('should not set preference for unavailable editors', async () => {
    await render(<TestComponent />);

    mockHasValidEditorCommand.mockReturnValue(false);

    const editorType: EditorType = 'vscode';
    const scope = SettingScope.User;

    act(() => {
      result.openEditorDialog();
      result.handleEditorSelect(editorType, scope);
    });

    expect(mockLoadedSettings.setValue).not.toHaveBeenCalled();
    expect(mockAddItem).not.toHaveBeenCalled();
    expect(result.isEditorDialogOpen).toBe(true);
  });

  // 【補足】setValue が false（読み取り専用の設定ファイルなどで保存失敗）を返したとき、成功メッセージを出さず、
  // エラー表示もクリアせず、ダイアログを開いたままにすることを確認する。保存できていないのに
  // 「設定しました」と表示してしまう誤報を防ぐための回帰テスト。
  it('does not report success when saving the editor preference fails', async () => {
    await render(<TestComponent />);

    (
      mockLoadedSettings.setValue as MockedFunction<
        typeof mockLoadedSettings.setValue
      >
    ).mockReturnValue(false);

    const editorType: EditorType = 'vscode';
    const scope = SettingScope.User;

    act(() => {
      result.openEditorDialog();
      result.handleEditorSelect(editorType, scope);
    });

    expect(mockSetEditorError).not.toHaveBeenCalled();
    expect(mockAddItem).not.toHaveBeenCalled();
    expect(result.isEditorDialogOpen).toBe(true);
  });
});
