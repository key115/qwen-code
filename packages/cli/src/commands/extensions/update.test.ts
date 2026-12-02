/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { updateCommand, handleUpdate } from './update.js';
import yargs from 'yargs';
import { ExtensionUpdateState } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: update.ts（`qwen extensions update <name>` / `--all`）のテスト。
// 前半は yargs の引数検証（名前か --all のどちらか一方が必須で、両方は同時指定不可）。
// 後半は処理本体 handleUpdate() について、名前指定時の分岐（未発見・インストール情報なし・最新・更新あり・警告・エラー）と、
// --all 時の一括更新（バージョンが変わったものだけを表示）を確認する。
// ExtensionManager は getExtensionManager() のモック、更新確認関数は core のモックで差し替える。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockGetLoadedExtensions = vi.hoisted(() => vi.fn());
const mockUpdateExtension = vi.hoisted(() => vi.fn());
const mockCheckForAllExtensionUpdates = vi.hoisted(() => vi.fn());
const mockUpdateAllUpdatableExtensions = vi.hoisted(() => vi.fn());
const mockCheckForExtensionUpdate = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    getLoadedExtensions: mockGetLoadedExtensions,
    updateExtension: mockUpdateExtension,
    checkForAllExtensionUpdates: mockCheckForAllExtensionUpdates,
    updateAllUpdatableExtensions: mockUpdateAllUpdatableExtensions,
  }),
}));

// 【補足】core を丸ごと置き換え、checkForExtensionUpdate と ExtensionUpdateState（更新状態の列挙）だけを提供する。
// ファイル先頭の `import { ExtensionUpdateState } from '@qwen-code/qwen-code-core'` も、このモックの値を受け取る。
vi.mock('@qwen-code/qwen-code-core', () => ({
  checkForExtensionUpdate: mockCheckForExtensionUpdate,
  ExtensionUpdateState: {
    UPDATE_AVAILABLE: 'update available',
    UP_TO_DATE: 'up to date',
    ERROR: 'error',
  },
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions update command', () => {
  it('should fail if neither name nor --all is provided', () => {
    const validationParser = yargs([])
      .command(updateCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('update')).toThrow(
      'Either an extension name or --all must be provided',
    );
  });

  // 【補足】名前と --all は yargs の conflicts（相互排他）設定により同時に指定できない。
  it('should fail if both name and --all are provided', () => {
    const validationParser = yargs([])
      .command(updateCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('update test-extension --all')).toThrow(
      /Arguments .* are mutually exclusive/,
    );
  });

  it('should accept --all flag', () => {
    const parser = yargs([]).command(updateCommand).fail(false).locale('en');
    expect(() => parser.parse('update --all')).not.toThrow();
  });

  it('should accept an extension name', () => {
    const parser = yargs([]).command(updateCommand).fail(false).locale('en');
    expect(() => parser.parse('update test-extension')).not.toThrow();
  });
});

// 【補足】handleUpdate() は失敗時もメッセージを出すだけで process.exit しないため、ここでは process.exit をスパイしていない。
describe('handleUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('update by name', () => {
    it('should show message when extension is not found', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([]);

      await handleUpdate({ name: 'non-existent-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "non-existent-extension" not found.',
      );
    });

    // 【補足】installMetadata（どこからインストールしたかの情報）が無い拡張機能は、更新元が分からないので更新できない。
    it('should show message when extension has no install metadata', async () => {
      mockGetLoadedExtensions.mockReturnValueOnce([
        { name: 'test-extension', installMetadata: undefined },
      ]);

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Unable to install extension "test-extension" due to missing install metadata',
      );
    });

    it('should show message when extension is already up to date', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UP_TO_DATE,
      );

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" is already up to date.',
      );
    });

    // 【補足】更新ありと判定されたら updateExtension(拡張機能, 更新状態, 状態更新コールバック) を呼び、
    // 「旧バージョン → 新バージョン」を表示する。
    it('should update extension when update is available', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '2.0.0',
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockUpdateExtension).toHaveBeenCalledWith(
        mockExtension,
        ExtensionUpdateState.UPDATE_AVAILABLE,
        expect.any(Function),
      );
      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" successfully updated: 1.0.0 → 2.0.0.',
      );
    });

    // 【補足】更新は確定したが、旧形式の設定の同期（キーチェーン利用など）に失敗した場合の警告を stderr に出す。
    it('should surface committed update warnings', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '2.0.0',
        warnings: [
          {
            code: 'extension_settings_legacy_sync_failed',
            error: 'keychain unavailable',
          },
        ],
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Extension "test-extension" updated with warning extension_settings_legacy_sync_failed: keychain unavailable',
      );
    });

    // 【補足】更新処理後もバージョンが同じなら、更新したとは表示せず「最新です」と表示する。
    it('should show up to date message when versions are the same after update', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockResolvedValueOnce(
        ExtensionUpdateState.UPDATE_AVAILABLE,
      );
      mockUpdateExtension.mockResolvedValueOnce({
        name: 'test-extension',
        originalVersion: '1.0.0',
        updatedVersion: '1.0.0',
      });

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "test-extension" is already up to date.',
      );
    });

    it('should handle errors during update', async () => {
      const mockExtension = {
        name: 'test-extension',
        installMetadata: { source: 'test' },
      };
      mockGetLoadedExtensions.mockReturnValueOnce([mockExtension]);
      mockCheckForExtensionUpdate.mockRejectedValueOnce(
        new Error('Update check failed'),
      );

      await handleUpdate({ name: 'test-extension' });

      expect(mockWriteStderrLine).toHaveBeenCalledWith('Update check failed');
    });
  });

  // 【補足】--all の場合: checkForAllExtensionUpdates() で全拡張機能の更新有無を調べてから
  // updateAllUpdatableExtensions() で一括更新し、結果を改行区切りで 1 回出力する。
  describe('update all', () => {
    it('should show message when no extensions to update', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'No extensions to update.',
      );
    });

    it('should update all extensions with updates available', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([
        {
          name: 'extension-1',
          originalVersion: '1.0.0',
          updatedVersion: '2.0.0',
        },
        {
          name: 'extension-2',
          originalVersion: '1.0.0',
          updatedVersion: '1.5.0',
        },
      ]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "extension-1" successfully updated: 1.0.0 → 2.0.0.\n' +
          'Extension "extension-2" successfully updated: 1.0.0 → 1.5.0.',
      );
    });

    it('should filter out extensions with same version after update', async () => {
      mockCheckForAllExtensionUpdates.mockResolvedValueOnce(undefined);
      mockUpdateAllUpdatableExtensions.mockResolvedValueOnce([
        {
          name: 'extension-1',
          originalVersion: '1.0.0',
          updatedVersion: '2.0.0',
        },
        {
          name: 'extension-2',
          originalVersion: '1.0.0',
          updatedVersion: '1.0.0',
        },
      ]);

      await handleUpdate({ all: true });

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        'Extension "extension-1" successfully updated: 1.0.0 → 2.0.0.',
      );
    });

    it('should handle errors during update all', async () => {
      mockCheckForAllExtensionUpdates.mockRejectedValueOnce(
        new Error('Update all failed'),
      );

      await handleUpdate({ all: true });

      expect(mockWriteStderrLine).toHaveBeenCalledWith('Update all failed');
    });
  });
});
