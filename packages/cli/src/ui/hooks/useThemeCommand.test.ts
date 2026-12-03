/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { renderHook } from '@testing-library/react';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { useThemeCommand } from './useThemeCommand.js';
import { themeManager } from '../themes/theme-manager.js';
import { MessageType } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import process from 'node:process';

// 【補足】このファイルの役割: useThemeCommand.ts（/theme コマンドのテーマ選択ダイアログを管理する
// フック）の挙動を検証する。themeManager は実物（シングルトン）を使い、設定（LoadedSettings）や
// Config はテストに必要なメソッドだけ持つ最小オブジェクトを `as unknown as` で型変換して渡している
// （TypeScript では構造的型付けのため、Java のようにモッククラスを継承せず形だけ合わせればよい）。

describe('useThemeCommand', () => {
  const previousNoColor = process.env['NO_COLOR'];

  // 【補足】各テスト前にモックを戻し、テーマを既定の 'Qwen Dark' にそろえ、NO_COLOR を消す。
  // afterEach では元の NO_COLOR を復元する。
  beforeEach(() => {
    vi.restoreAllMocks();
    themeManager.setActiveTheme('Qwen Dark');
    delete process.env['NO_COLOR'];
  });

  afterEach(() => {
    if (previousNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = previousNoColor;
  });

  // 【補足】NO_COLOR（色出力を無効にする慣習的な環境変数）が設定されているとテーマダイアログは
  // 開かず、代わりに案内メッセージを履歴へ追加する。そのメッセージが会話記録サービス
  // （ChatRecordingService）にも '/theme' の結果として記録されることを確認する。
  // 記録されないとセッション再開時に画面履歴（transcript）を再構成できない。
  it('records the NO_COLOR feedback for transcript reconstruction', () => {
    process.env['NO_COLOR'] = '1';
    const recordSlashCommand = vi.fn();
    const addItem = vi.fn();
    const config = {
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const settings = {
      merged: {},
      user: { settings: {} },
      workspace: { settings: {} },
    } as unknown as LoadedSettings;

    const { result } = renderHook(() =>
      useThemeCommand(settings, vi.fn(), addItem, null, config),
    );

    act(() => result.current.openThemeDialog());

    const feedbackItem = {
      type: MessageType.INFO,
      text: 'Theme configuration unavailable due to NO_COLOR env variable.',
    };
    expect(addItem).toHaveBeenCalledWith(feedbackItem, expect.any(Number));
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/theme',
      outputHistoryItems: [feedbackItem],
    });
    expect(result.current.isThemeDialogOpen).toBe(false);
  });

  // 【補足】ダイアログでテーマにカーソルを合わせる（highlight）とプレビューとして即時適用されるが、
  // Esc でキャンセル（handleThemeSelect に undefined）したら開く前のテーマ（Dracula）に戻り、
  // 設定ファイルへの保存（setValue）も行われないことを確認する。
  it('restores previous theme on cancel (Esc)', () => {
    const setValue =
      vi.fn<(scope: SettingScope, key: string, value: unknown) => void>();
    const settings = {
      merged: { ui: { theme: 'Qwen Dark' } },
      user: { settings: { ui: {} } },
      workspace: { settings: { ui: {} } },
      setValue,
    } as unknown as LoadedSettings;

    const setThemeError = vi.fn<(error: string | null) => void>();
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useThemeCommand(settings, setThemeError, addItem, null),
    );

    act(() => {
      themeManager.setActiveTheme('Dracula');
      result.current.openThemeDialog();
      result.current.handleThemeHighlight('Default');
    });
    expect(themeManager.getActiveTheme().name).toBe('Default');

    act(() => {
      result.current.handleThemeSelect(undefined, SettingScope.User);
    });

    expect(themeManager.getActiveTheme().name).toBe('Dracula');
    expect(setValue).not.toHaveBeenCalled();
    expect(result.current.isThemeDialogOpen).toBe(false);
  });
});
