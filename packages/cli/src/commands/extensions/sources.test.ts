/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  sourcesCommand,
  handleSourcesAdd,
  handleSourcesRemove,
  handleSourcesList,
  handleSourcesUpdate,
} from './sources.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: sources.ts（`qwen extensions sources add|remove|list|update`）のテスト。
// マーケットプレイス（複数の拡張機能を列挙したカタログ）の登録元を管理するコマンドで、
// 各ハンドラーが ExtensionManager の addSource / removeSource / getSources / loadSource / markSourceUpdated を
// 正しく呼び、結果を標準出力・標準エラーに出すかを確認する。ExtensionManager は getExtensionManager() のモックで差し替える。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockAddSource = vi.hoisted(() => vi.fn());
const mockRemoveSource = vi.hoisted(() => vi.fn());
const mockGetSources = vi.hoisted(() => vi.fn());
const mockLoadSource = vi.hoisted(() => vi.fn());
const mockMarkSourceUpdated = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】getExtensionManager() がマーケットプレイス管理用メソッドだけを持つ偽オブジェクトを返すようにする。
vi.mock('./utils.js', () => ({
  getExtensionManager: vi.fn().mockResolvedValue({
    addSource: mockAddSource,
    removeSource: mockRemoveSource,
    getSources: mockGetSources,
    loadSource: mockLoadSource,
    markSourceUpdated: mockMarkSourceUpdated,
  }),
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions sources command', () => {
  it('should parse the sources subcommands', () => {
    // Benign mock returns: parse() invokes the handlers asynchronously.
    // parse() はハンドラーを非同期に呼ぶため、テストの代替実装はその後の動作を妨げない値を返す。
    mockAddSource.mockResolvedValue({ name: 'my-marketplace' });
    mockRemoveSource.mockReturnValue(true);
    mockGetSources.mockReturnValue([
      { name: 'my-marketplace', source: 'owner/repo', type: 'github' },
    ]);
    mockLoadSource.mockResolvedValue({ name: 'my-marketplace', plugins: [] });
    // A fresh parser per parse: yargs carries validation state across calls.
    // yargs は呼び出しの間で検証状態を保持するため、解析するたびに新しいパーサーを作る。
    const parse = (command: string) =>
      yargs([]).command(sourcesCommand).fail(false).locale('en').parse(command);
    expect(() => parse('sources add owner/repo')).not.toThrow();
    expect(() => parse('sources remove my-marketplace')).not.toThrow();
    expect(() => parse('sources list')).not.toThrow();
    expect(() => parse('sources update my-marketplace')).not.toThrow();
  });

  // 【補足】sources はサブコマンド必須（demandCommand）なので、単独では yargs の検証エラーになる。
  it('should fail without a subcommand', () => {
    const parser = yargs([]).command(sourcesCommand).fail(false).locale('en');
    expect(() => parser.parse('sources')).toThrow();
  });
});

// 【補足】以下は各ハンドラーの直接テスト。失敗時は process.exit(1) を呼ぶので、そのケースでは process.exit をスパイで無害化する。
describe('handleSourcesAdd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds a marketplace and reports its name', async () => {
    mockAddSource.mockResolvedValue({
      name: 'my-marketplace',
      source: 'owner/repo',
      type: 'github',
    });

    await handleSourcesAdd({ source: 'owner/repo' });

    expect(mockAddSource).toHaveBeenCalledWith('owner/repo');
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Added marketplace "my-marketplace".',
    );
  });

  it('reports errors and exits with code 1', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockAddSource.mockRejectedValue(new Error('No marketplace found'));

    await handleSourcesAdd({ source: 'owner/repo' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith('No marketplace found');
    expect(processSpy).toHaveBeenCalledWith(1);
    processSpy.mockRestore();
  });
});

describe('handleSourcesRemove', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('removes a marketplace by name', async () => {
    mockRemoveSource.mockReturnValue(true);

    await handleSourcesRemove({ name: 'my-marketplace' });

    expect(mockRemoveSource).toHaveBeenCalledWith('my-marketplace');
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Removed marketplace "my-marketplace".',
    );
  });

  // 【補足】removeSource() が false（該当なし）を返した場合は「見つからない」エラーで終了コード 1。
  it('errors when the marketplace is unknown', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockRemoveSource.mockReturnValue(false);

    await handleSourcesRemove({ name: 'missing' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Marketplace "missing" not found.',
    );
    expect(processSpy).toHaveBeenCalledWith(1);
    processSpy.mockRestore();
  });
});

describe('handleSourcesList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prints a message when no sources are configured', async () => {
    mockGetSources.mockReturnValue([]);

    await handleSourcesList();

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'No marketplace sources added yet.',
    );
  });

  // 【補足】一覧は 1 回の writeStdoutLine 呼び出しにまとめて出力されるので、最初の呼び出しの第 1 引数を取り出して内容を確認する。
  it('lists configured sources with source and type', async () => {
    mockGetSources.mockReturnValue([
      {
        name: 'market-a',
        source: 'owner/repo',
        type: 'github',
        lastUpdatedAt: '2026-06-10T00:00:00.000Z',
      },
      {
        name: 'market-b',
        source: 'https://example.com/marketplace.json',
        type: 'http',
      },
    ]);

    await handleSourcesList();

    const output = mockWriteStdoutLine.mock.calls[0][0] as string;
    expect(output).toContain('market-a');
    expect(output).toContain('owner/repo');
    expect(output).toContain('market-b');
    expect(output).toContain('https://example.com/marketplace.json');
  });
});

describe('handleSourcesUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】update は登録済みソースを名前で探し、その取得元（owner/repo 等）から再取得（loadSource）して、
  // 更新日時を記録（markSourceUpdated）し、含まれるプラグイン数を表示する。
  it('re-fetches the marketplace and reports the plugin count', async () => {
    mockGetSources.mockReturnValue([
      { name: 'market-a', source: 'owner/repo', type: 'github' },
    ]);
    mockLoadSource.mockResolvedValue({
      name: 'market-a',
      plugins: [{ name: 'p1' }, { name: 'p2' }],
    });

    await handleSourcesUpdate({ name: 'market-a' });

    expect(mockLoadSource).toHaveBeenCalledWith('owner/repo');
    expect(mockMarkSourceUpdated).toHaveBeenCalledWith('market-a');
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Updated marketplace "market-a".',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith('2 available extensions');
  });

  it('errors when the marketplace is unknown', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockGetSources.mockReturnValue([]);

    await handleSourcesUpdate({ name: 'missing' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Marketplace "missing" not found.',
    );
    expect(processSpy).toHaveBeenCalledWith(1);
    processSpy.mockRestore();
  });

  // 【補足】取得結果が null（ネットワーク障害や不正な形式など）の場合はエラー終了し、更新日時は記録しない（sources.ts の handleSourcesUpdate() は markSourceUpdated より前に return する。この点自体はテストで検証していない）。
  it('errors when the marketplace cannot be loaded', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockGetSources.mockReturnValue([
      { name: 'market-a', source: 'owner/repo', type: 'github' },
    ]);
    mockLoadSource.mockResolvedValue(null);

    await handleSourcesUpdate({ name: 'market-a' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Could not load this marketplace.',
    );
    expect(processSpy).toHaveBeenCalledWith(1);
    processSpy.mockRestore();
  });
});
