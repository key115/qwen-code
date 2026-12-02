/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { linkCommand, handleLink } from './link.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: link.ts（`qwen extensions link <path>`）のテスト。
// link はローカルディレクトリをコピーせず参照（リンク）としてインストールする開発者向けコマンドで、
// 実処理は ExtensionManager.installExtension() に type: 'link' を渡して委ねる。
// ここでは yargs の引数検証と、handleLink() の成功・失敗・「確定済みだが再読み込みで警告」の 3 パターンを確認する。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockInstallExtension = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】getExtensionManager() が installExtension だけを持つ偽オブジェクトを返すようにする。
vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    installExtension: mockInstallExtension,
  }),
}));

// 【補足】同意確認は常に承諾（true）を返すモックにし、端末入力を待たないようにする。
vi.mock('./consent.js', () => ({
  requestConsentNonInteractive: vi.fn().mockResolvedValue(true),
  requestConsentOrFail: vi.fn(),
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions link command', () => {
  it('should fail if no path is provided', () => {
    const validationParser = yargs([])
      .command(linkCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('link')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should accept a path argument', () => {
    const parser = yargs([]).command(linkCommand).fail(false).locale('en');
    expect(() => parser.parse('link /some/path')).not.toThrow();
  });
});

// 【補足】handleLink() は失敗時に process.exit(1) を呼ぶため、process.exit をスパイで無害化して検証する。
describe('handleLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】installExtension() に { source: パス, type: 'link' } と同意関数の 2 引数だけが渡されることを確認。
  it('should link an extension from a local path', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockInstallExtension.mockResolvedValueOnce({ name: 'linked-extension' });

    await handleLink({
      path: '/some/local/path',
    });

    expect(mockInstallExtension).toHaveBeenCalledWith(
      {
        source: '/some/local/path',
        type: 'link',
      },
      expect.any(Function),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "linked-extension" linked successfully and enabled.',
    );

    processExitSpy.mockRestore();
  });

  it('should handle errors and exit with code 1', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockInstallExtension.mockRejectedValueOnce(new Error('Link failed'));

    await handleLink({
      path: '/some/local/path',
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith('Link failed');
    expect(processExitSpy).toHaveBeenCalledWith(1);

    processExitSpy.mockRestore();
  });

  // 【補足】リンク自体は確定したが実行中ランタイムへの再読み込みに失敗した場合は、警告を出すだけで異常終了しない。
  // core はモックしていないので、このエラー判定には core の本物の isExtensionCommittedWithWarningsError が使われる。
  it('does not fail after a link was committed with reload warnings', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockInstallExtension.mockRejectedValueOnce(
      Object.assign(new Error('Link committed but could not be reloaded.'), {
        code: 'extension_committed_with_warnings',
        committed: true,
        identity: { id: 'linked-extension', name: 'linked-extension' },
        warnings: [],
      }),
    );

    await handleLink({ path: '/some/local/path' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Warning: Link committed but could not be reloaded.',
    );
    expect(processExitSpy).not.toHaveBeenCalled();

    processExitSpy.mockRestore();
  });
});
