/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { newCommand } from './new.js';
import yargs from 'yargs';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';

// 【補足】このファイルの役割: new.ts（`qwen extensions new <path> [template]`、拡張機能の雛形作成）のテスト。
// node:fs/promises を丸ごと自動モックし、実際のファイルシステムに触れずに次を検証する:
// - テンプレートなしならディレクトリを作るだけ、テンプレートありなら examples/<template> 配下をコピーする
// - 同梱の examples ディレクトリが無い（ENOENT）場合はテンプレートなしの作成だけ許し、警告は出さない
// - 読み取り権限エラー（EACCES）など想定外のエラーでは警告を 1 回だけ出す
// - 存在しないテンプレート名や既存パスは拒否し、何も作らない
// new の builder は async（テンプレート一覧を読む）なので、すべて parser.parseAsync() で実行している。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

// 【補足】ファクトリなしの vi.mock() は自動モック。モジュールの全関数が戻り値 undefined の vi.fn() になる。
vi.mock('node:fs/promises');

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

// 【補足】vi.mocked() は実行時には何もせず、型だけを「モック関数」として扱えるようにする（mockResolvedValue 等を型安全に呼べる）。
const mockedFs = vi.mocked(fsPromises);

describe('extensions new command', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    // 【補足】readdir の既定の戻り値。3 つのディレクトリ項目（Dirent 風のオブジェクト）を返す。
    // テンプレート一覧の取得と、選んだテンプレート配下の列挙の両方でこの値が使われる。
    // vi.resetAllMocks() で前のテストの戻り値設定まで消してから再設定している。
    const fakeFiles = [
      { name: 'context', isDirectory: () => true },
      { name: 'custom-commands', isDirectory: () => true },
      { name: 'mcp-server', isDirectory: () => true },
    ];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedFs.readdir.mockResolvedValue(fakeFiles as any);
  });

  it('should fail if no path is provided', async () => {
    const parser = yargs([]).command(newCommand).fail(false).locale('en');
    await expect(parser.parseAsync('new')).rejects.toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  it('should create directory when no template is provided', async () => {
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await parser.parseAsync('new /some/path');

    expect(mockedFs.mkdir).toHaveBeenCalledWith('/some/path', {
      recursive: true,
    });
    expect(mockedFs.cp).not.toHaveBeenCalled();
  });

  // 【補足】テンプレート context を指定した場合、examples/context 配下の各項目（readdir のモック値の 3 件）が
  // 出力先へ再帰コピー（fs.cp, recursive: true）されることを確認。path.normalize で OS ごとの区切り文字の違いを吸収している。
  it('should create directory and copy files when path does not exist', async () => {
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);
    mockedFs.cp.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await parser.parseAsync('new /some/path context');

    expect(mockedFs.mkdir).toHaveBeenCalledWith('/some/path', {
      recursive: true,
    });
    expect(mockedFs.cp).toHaveBeenCalledWith(
      expect.stringContaining(path.normalize('context/context')),
      path.normalize('/some/path/context'),
      { recursive: true },
    );
    expect(mockedFs.cp).toHaveBeenCalledWith(
      expect.stringContaining(path.normalize('context/custom-commands')),
      path.normalize('/some/path/custom-commands'),
      { recursive: true },
    );
    expect(mockedFs.cp).toHaveBeenCalledWith(
      expect.stringContaining(path.normalize('context/mcp-server')),
      path.normalize('/some/path/mcp-server'),
      { recursive: true },
    );
  });

  it('should still create an extension when the examples directory is missing', async () => {
    mockedFs.readdir.mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      }),
    );
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await parser.parseAsync('new /some/path');

    expect(mockedFs.mkdir).toHaveBeenCalledWith('/some/path', {
      recursive: true,
    });
    expect(mockedFs.cp).not.toHaveBeenCalled();
    // A plainly missing directory is the expected degraded state, not an
    // install problem worth warning about.
    // 単にディレクトリが存在しない場合は、テンプレートなしで動作する想定の範囲内なので、インストール異常の警告は不要。
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】examples が無いのにテンプレートを指定した場合は、分かりやすいエラーで拒否し、ディレクトリも作らない。
  it('should reject a template argument with a clear error when the examples directory is missing', async () => {
    mockedFs.readdir.mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      }),
    );
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await expect(parser.parseAsync('new /some/path context')).rejects.toThrow(
      'No boilerplate templates are available in this installation.',
    );

    expect(mockedFs.mkdir).not.toHaveBeenCalled();
    expect(mockedFs.cp).not.toHaveBeenCalled();
  });

  // 【補足】テンプレート名は yargs の choices（列挙制約）で検証されるため、一覧に無い名前は 'Invalid values' エラーになる。
  it('should reject a template that is not in the available list', async () => {
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false).locale('en');

    await expect(parser.parseAsync('new /some/path bogus')).rejects.toThrow(
      /Invalid values/,
    );

    expect(mockedFs.mkdir).not.toHaveBeenCalled();
    expect(mockedFs.cp).not.toHaveBeenCalled();
  });

  it('should still create an extension when reading templates fails with a non-ENOENT error', async () => {
    mockedFs.readdir.mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      }),
    );
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await parser.parseAsync('new /some/path');

    expect(mockedFs.mkdir).toHaveBeenCalledWith('/some/path', {
      recursive: true,
    });
    expect(mockedFs.cp).not.toHaveBeenCalled();
    // Unexpected errors must be surfaced, not silently treated as
    // "no templates installed".
    // 想定外のエラーは報告する。
    // 「テンプレートがインストールされていない」として黙って処理しない。
    expect(mockWriteStderrLine).toHaveBeenCalledTimes(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Warning: failed to read extension templates'),
    );
  });

  it('should warn and reject a template argument when reading templates fails with a non-ENOENT error', async () => {
    mockedFs.readdir.mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      }),
    );
    mockedFs.access.mockRejectedValue(new Error('ENOENT'));
    mockedFs.mkdir.mockResolvedValue(undefined);

    const parser = yargs([]).command(newCommand).fail(false);

    await expect(parser.parseAsync('new /some/path context')).rejects.toThrow(
      'Extension templates could not be read in this installation.',
    );

    expect(mockedFs.mkdir).not.toHaveBeenCalled();
    expect(mockedFs.cp).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledTimes(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Warning: failed to read extension templates'),
    );
  });

  // 【補足】fs.access が成功＝出力先が既に存在する場合は、既存ファイルを上書きしないよう例外にする。
  it('should throw an error if the path already exists', async () => {
    mockedFs.access.mockResolvedValue(undefined);
    const parser = yargs([]).command(newCommand).fail(false);

    await expect(parser.parseAsync('new /some/path context')).rejects.toThrow(
      'Path already exists: /some/path',
    );

    expect(mockedFs.mkdir).not.toHaveBeenCalled();
    expect(mockedFs.cp).not.toHaveBeenCalled();
  });
});
