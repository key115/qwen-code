/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { enableCommand, handleEnable } from './enable.js';
import yargs from 'yargs';
import { SettingScope } from '../../config/settings.js';

// 【補足】このファイルの役割: enable.ts（`qwen extensions enable [--scope] <name>`）のテスト。
// disable.test.ts とほぼ対になる構成で、yargs の引数検証と、処理本体 handleEnable() が
// ExtensionManager.enableExtension() を正しいスコープで呼ぶかを確認する。
// disable と違い、handleEnable() は失敗時に process.exit せず例外を投げる（呼び出し側の yargs/CLI が終了処理を行う）。

// 【補足】vi.mock() のファクトリから参照するモックは vi.hoisted() で先に作っておく必要がある。
const mockEnableExtension = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ warnings: [] }),
);
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】getExtensionManager だけを偽オブジェクトに差し替える部分モック（他の関数は本物）。
vi.mock('./utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils.js')>();
  return {
    ...actual,
    getExtensionManager: vi.fn().mockResolvedValue({
      enableExtension: mockEnableExtension,
    }),
  };
});

// 【補足】core パッケージの FatalConfigError（設定エラーで CLI を終了させる例外クラス）と getErrorMessage を
// 単純な実装に置き換える。class 式をその場で定義してモックできるのは JavaScript のクラスが値（関数）だから。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    FatalConfigError: class FatalConfigError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'FatalConfigError';
      }
    },
    getErrorMessage: (error: Error) => error.message,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions enable command', () => {
  const parseEnableCommand = (command: string) =>
    yargs([]).command(enableCommand).fail(false).locale('en').parse(command);

  it('should fail if no name is provided', () => {
    expect(() => parseEnableCommand('enable')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should fail if invalid scope is provided', () => {
    expect(() =>
      parseEnableCommand('enable test-extension --scope=invalid'),
    ).toThrow(/Invalid scope: invalid/);
  });

  // 【補足】system / systemdefaults スコープは拡張機能の有効化に使えないため、yargs の check で拒否される。
  it('should fail if unsupported system scopes are provided', () => {
    expect(() =>
      parseEnableCommand('enable test-extension --scope=system'),
    ).toThrow(/Invalid scope: system/);
    expect(() =>
      parseEnableCommand('enable test-extension --scope=systemdefaults'),
    ).toThrow(/Invalid scope: systemdefaults/);
  });

  it('should accept valid scope values', () => {
    // Just check that the scope option is recognized, actual execution needs name first
    // scope オプションが認識されることだけを調べる。
    // 実行にはその前に名前の指定が必要。
    expect(() =>
      parseEnableCommand('enable my-extension --scope=user'),
    ).not.toThrow();
    expect(() =>
      parseEnableCommand('enable my-extension --scope=workspace'),
    ).not.toThrow();
  });
});

// 【補足】処理本体のテスト。beforeEach で全モックの呼び出し履歴をクリアし、既定の戻り値を設定し直す。
describe('handleEnable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnableExtension.mockResolvedValue({ warnings: [] });
  });

  // 【補足】有効化は確定したがランタイムへの反映で問題が起きた場合、警告を「コード: 内容」の形で stderr に出す。
  it('prints committed activation warnings', async () => {
    mockEnableExtension.mockResolvedValueOnce({
      warnings: [
        { code: 'extension_runtime_refresh_failed', error: 'refresh failed' },
      ],
    });

    await handleEnable({ name: 'test-extension', scope: 'user' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'extension_runtime_refresh_failed: refresh failed',
    );
  });

  it('should enable an extension with user scope', async () => {
    await handleEnable({
      name: 'test-extension',
      scope: 'user',
    });

    expect(mockEnableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.User,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully enabled for scope "user".',
    );
  });

  it('should enable an extension with workspace scope', async () => {
    await handleEnable({
      name: 'test-extension',
      scope: 'workspace',
    });

    expect(mockEnableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.Workspace,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully enabled for scope "workspace".',
    );
  });

  // 【補足】--scope 省略時は内部的には user スコープで有効化し、表示は「全スコープで有効化」になる。
  it('should default to user scope when no scope is provided', async () => {
    await handleEnable({
      name: 'test-extension',
    });

    expect(mockEnableExtension).toHaveBeenCalledWith(
      'test-extension',
      SettingScope.User,
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully enabled in all scopes.',
    );
  });

  it('should reject unsupported system scopes without enabling at user scope', async () => {
    await expect(
      handleEnable({
        name: 'test-extension',
        scope: 'system',
      }),
    ).rejects.toThrow(/Invalid scope: system/);

    expect(mockEnableExtension).not.toHaveBeenCalled();
  });

  // 【補足】ExtensionManager の失敗は FatalConfigError に包まれて呼び出し元へ投げられる（enable.ts の handleEnable()）。
  // ここではメッセージだけを検証している。
  it('should throw FatalConfigError when enable fails', async () => {
    mockEnableExtension.mockRejectedValueOnce(new Error('Enable failed'));

    await expect(
      handleEnable({
        name: 'test-extension',
        scope: 'user',
      }),
    ).rejects.toThrow('Enable failed');
  });
});
