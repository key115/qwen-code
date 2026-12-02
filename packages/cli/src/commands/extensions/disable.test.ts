/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { disableCommand, handleDisable } from './disable.js';
import yargs from 'yargs';
import { SettingScope } from '../../config/settings.js';

// 【補足】このファイルの役割: disable.ts（`qwen extensions disable [--scope] <name>`）のテスト。
// 前半は yargs の引数検証（名前必須、--scope は user / workspace のみ）、後半は処理本体 handleDisable() が
// ExtensionManager.disableExtension() を正しいスコープ（SettingScope）で呼び、結果や警告を出力するかを確認する。
// ExtensionManager は ./utils.js の getExtensionManager() をモックして差し替え、実際の設定ファイルには触れない。

// 【補足】vi.hoisted() で作ったモックは vi.mock() のファクトリ内から参照できる（vi.mock はファイル先頭へ巻き上げられるため、
// 通常の const では初期化前参照になる）。disableExtension は既定で「警告なしで成功」を返す。
const mockDisableExtension = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ warnings: [] }),
);
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】utils.js は本物を読み込みつつ（resolveExtensionCommandScope などはそのまま使う）、
// getExtensionManager だけを disableExtension を持つ偽オブジェクトを返すモックに置き換える部分モック。
vi.mock('./utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils.js')>();
  return {
    ...actual,
    getExtensionManager: vi.fn().mockResolvedValue({
      disableExtension: mockDisableExtension,
    }),
  };
});

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

// 【補足】標準出力・標準エラーへの書き込みを記録用モックにし、出力内容を検証できるようにする。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions disable command', () => {
  const parseDisableCommand = (command: string) =>
    yargs([]).command(disableCommand).fail(false).locale('en').parse(command);

  it('should fail if no name is provided', () => {
    expect(() => parseDisableCommand('disable')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should fail if invalid scope is provided', () => {
    expect(() =>
      parseDisableCommand('disable test-extension --scope=invalid'),
    ).toThrow(/Invalid scope: invalid/);
  });

  // 【補足】設定スコープには system / systemdefaults もあるが、拡張機能の有効・無効は user と workspace でしか切り替えられない。
  it('should fail if unsupported system scopes are provided', () => {
    expect(() =>
      parseDisableCommand('disable test-extension --scope=system'),
    ).toThrow(/Invalid scope: system/);
    expect(() =>
      parseDisableCommand('disable test-extension --scope=systemdefaults'),
    ).toThrow(/Invalid scope: systemdefaults/);
  });

  it('should accept valid scope values', () => {
    // Just check that the scope option is recognized, actual execution needs name first
    // scope オプションが認識されることだけを調べる。
    // 実行にはその前に名前の指定が必要。
    expect(() =>
      parseDisableCommand('disable my-extension --scope=user'),
    ).not.toThrow();
    expect(() =>
      parseDisableCommand('disable my-extension --scope=workspace'),
    ).not.toThrow();
  });
});

// 【補足】handleDisable() は失敗時に process.exit(1) を呼ぶため、テストでは process.exit をスパイで無害化している
// （本当に終了するとテストランナーごと止まる）。`undefined as never` は戻り値型 never に合わせるための型アサーション。
describe('handleDisable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDisableExtension.mockResolvedValue({ warnings: [] });
  });

  // 【補足】無効化自体は確定したが、実行中ランタイムへの反映（ツール再読み込み）に失敗した場合の警告が stderr に出ることを確認。
  it('prints committed activation warnings', async () => {
    mockDisableExtension.mockResolvedValueOnce({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    });

    await handleDisable({ name: 'test-extension', scope: 'user' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'extension_runtime_refresh_failed: refresh failed',
    );
  });

  it('should disable an extension with user scope', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    await handleDisable({
      name: 'test-extension',
      scope: 'user',
    });

    expect(mockDisableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.User,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully disabled for scope "user".',
    );

    processExitSpy.mockRestore();
  });

  it('should disable an extension with workspace scope', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    await handleDisable({
      name: 'test-extension',
      scope: 'workspace',
    });

    expect(mockDisableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.Workspace,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully disabled for scope "workspace".',
    );

    processExitSpy.mockRestore();
  });

  it('should default to user scope when no scope is provided', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    await handleDisable({
      name: 'test-extension',
    });

    expect(mockDisableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.User,
    );

    processExitSpy.mockRestore();
  });

  // 【補足】不正なスコープを既定の user スコープとして扱って処理を続けてしまわないこと（誤操作防止）を確認。
  it('should reject unsupported system scopes without disabling at user scope', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    await handleDisable({
      name: 'test-extension',
      scope: 'system',
    });

    expect(mockDisableExtension).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringMatching(/Invalid scope: system/),
    );
    expect(processExitSpy).toHaveBeenCalledWith(1);

    processExitSpy.mockRestore();
  });

  it('should handle errors and exit with code 1', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockDisableExtension.mockRejectedValueOnce(new Error('Disable failed'));

    await handleDisable({
      name: 'test-extension',
      scope: 'user',
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith('Disable failed');
    expect(processExitSpy).toHaveBeenCalledWith(1);

    processExitSpy.mockRestore();
  });
});
