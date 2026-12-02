/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { listCommand, handleList } from './list.js';
import { t } from '../../i18n/index.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: list.ts（`qwen extensions list`）のテスト。
// handleList() が ExtensionManager から読み込み済み拡張機能を取得し、0 件なら案内文、
// 1 件以上なら extensionToOutputString() で整形した文字列を空行（\n\n）区切りで 1 回だけ出力するかを確認する。
// 失敗時は stderr にメッセージを出して終了コード 1 で終わる。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockGetLoadedExtensions = vi.hoisted(() => vi.fn());
const mockToOutputString = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】utils.js 全体を置き換え、getExtensionManager() と整形関数 extensionToOutputString() をモックにする。
vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    getLoadedExtensions: mockGetLoadedExtensions,
    toOutputString: mockToOutputString,
  }),
  extensionToOutputString: mockToOutputString,
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions list command', () => {
  it('should parse the list command', () => {
    const parser = yargs([]).command(listCommand).fail(false).locale('en');
    expect(() => parser.parse('list')).not.toThrow();
  });
});

// 【補足】process.exit をスパイで無害化し、テストランナーが終了しないようにしている。
describe('handleList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should display message when no extensions are installed', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockGetLoadedExtensions.mockReturnValueOnce([]);

    await handleList();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      t('No extensions installed.'),
    );

    processExitSpy.mockRestore();
  });

  // 【補足】整形関数を「名前 (バージョン)」を返すモックにし、拡張機能ごとに 1 回ずつ呼ばれ、
  // 結果が空行区切りでまとめて出力されることを確認。
  it('should list installed extensions', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    const mockExtensions = [
      { name: 'extension-1', version: '1.0.0' },
      { name: 'extension-2', version: '2.0.0' },
    ];
    mockGetLoadedExtensions.mockReturnValueOnce(mockExtensions);
    mockToOutputString.mockImplementation(
      (ext) => `${ext.name} (${ext.version})`,
    );

    await handleList();

    expect(mockGetLoadedExtensions).toHaveBeenCalled();
    expect(mockToOutputString).toHaveBeenCalledTimes(2);
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'extension-1 (1.0.0)\n\nextension-2 (2.0.0)',
    );

    processExitSpy.mockRestore();
  });

  it('should handle errors and exit with code 1', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockGetLoadedExtensions.mockImplementationOnce(() => {
      throw new Error('List failed');
    });

    await handleList();

    expect(mockWriteStderrLine).toHaveBeenCalledWith('List failed');
    expect(processExitSpy).toHaveBeenCalledWith(1);

    processExitSpy.mockRestore();
  });
});
