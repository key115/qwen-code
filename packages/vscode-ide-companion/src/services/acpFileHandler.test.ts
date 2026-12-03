/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: AcpFileHandler（acpFileHandler.ts）のユニットテスト。
// ACP（Agent Client Protocol）では、CLI 側のエージェントがファイルを読み書きしたいとき、
// クライアント（ここでは VS Code 拡張）へ fs/read_text_file・fs/write_text_file を要求する。
// acpConnection.ts がその要求を受け取り、AcpFileHandler の handleReadTextFile() /
// handleWriteTextFile() に処理を委ねる。VS Code の API を通すことで、エディタで開いている
// 未保存の内容を読んだり、Undo 可能な編集として書き込んだりできる。
// ここでは vscode API をモック化し、行範囲の切り出し・エラー変換・書き込み方法の分岐を検証する。

// Use vi.hoisted so the mocks are accessible inside the vi.mock factory
// (vi.mock calls are hoisted to the top of the file by Vitest).
//
// 日本語
// vi.mock の呼び出しは Vitest によってファイル先頭へ巻き上げ（hoist）られるため、
// そのファクトリ内からモックを参照できるよう vi.hoisted を使って定義する。
const {
  mockGetText,
  mockPositionAt,
  mockSave,
  mockApplyEdit,
  mockOpenTextDocument,
  mockCreateDirectory,
  mockStatFile,
  mockWriteFile,
} = vi.hoisted(() => {
  const mockGetText = vi.fn();
  const mockPositionAt = vi.fn((offset: number) => ({ offset }));
  const mockSave = vi.fn().mockResolvedValue(true);
  const mockApplyEdit = vi.fn().mockResolvedValue(true);
  const mockOpenTextDocument = vi.fn().mockResolvedValue({
    getText: mockGetText,
    positionAt: mockPositionAt,
    isDirty: false,
    save: mockSave,
  });
  const mockCreateDirectory = vi.fn().mockResolvedValue(undefined);
  const mockStatFile = vi.fn();
  const mockWriteFile = vi.fn().mockResolvedValue(undefined);
  return {
    mockGetText,
    mockPositionAt,
    mockSave,
    mockApplyEdit,
    mockOpenTextDocument,
    mockCreateDirectory,
    mockStatFile,
    mockWriteFile,
  };
});

// 【補足】'vscode' モジュールのモック。AcpFileHandler が使う API だけを用意する:
//   - workspace.openTextDocument: ファイルを TextDocument として開く（読み込み・既存ファイル編集用）
//   - workspace.applyEdit + WorkspaceEdit/Range: 既存ファイルの内容を置き換える
//   - workspace.fs.createDirectory / stat / writeFile: ディレクトリ作成・存在確認・新規書き込み
vi.mock('vscode', () => ({
  Uri: {
    file: (p: string) => ({ fsPath: p, toString: () => p }),
  },
  workspace: {
    openTextDocument: mockOpenTextDocument,
    applyEdit: mockApplyEdit,
    fs: {
      createDirectory: mockCreateDirectory,
      stat: mockStatFile,
      writeFile: mockWriteFile,
    },
  },
  WorkspaceEdit: class {
    replace = vi.fn();
  },
  Range: class {
    constructor(
      public start: unknown,
      public end: unknown,
    ) {}
  },
}));

import { AcpFileHandler } from './acpFileHandler.js';

describe('AcpFileHandler', () => {
  let handler: AcpFileHandler;

  beforeEach(() => {
    handler = new AcpFileHandler();
    vi.clearAllMocks();
    // Restore default implementations after clearAllMocks
    // （clearAllMocks の後で既定の実装を設定し直す）
    // 【補足】テストによっては mockRejectedValue などで振る舞いを変えるため、
    // 前のテストの設定が次のテストへ漏れないよう、毎回ここで正常系の既定値に戻している。
    mockOpenTextDocument.mockResolvedValue({
      getText: mockGetText,
      positionAt: mockPositionAt,
      isDirty: false,
      save: mockSave,
    });
    mockApplyEdit.mockResolvedValue(true);
    mockCreateDirectory.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
  });

  // 【補足】fs/read_text_file 要求の処理。line（開始行）と limit（行数）で部分読み込みでき、
  // どちらも null なら全文を返す。行番号は ACP 仕様どおり 1 始まり。
  describe('handleReadTextFile', () => {
    it('returns full content when no line/limit specified', async () => {
      mockGetText.mockReturnValue('line1\nline2\nline3\n');

      const result = await handler.handleReadTextFile({
        path: '/test/file.txt',
        sessionId: 'sid',
        line: null,
        limit: null,
      });

      expect(result.content).toBe('line1\nline2\nline3\n');
    });

    // 【補足】line=2, limit=2 なら 2 行目と 3 行目を返す。配列の 0 始まりと混同して
    // 1 行ずれる（off-by-one）バグを防ぐためのテスト。
    it('uses 1-based line indexing (ACP spec)', async () => {
      mockGetText.mockReturnValue('line1\nline2\nline3\nline4\nline5');

      const result = await handler.handleReadTextFile({
        path: '/test/file.txt',
        sessionId: 'sid',
        line: 2,
        limit: 2,
      });

      expect(result.content).toBe('line2\nline3');
    });

    it('treats line=1 as first line', async () => {
      mockGetText.mockReturnValue('first\nsecond\nthird');

      const result = await handler.handleReadTextFile({
        path: '/test/file.txt',
        sessionId: 'sid',
        line: 1,
        limit: 1,
      });

      expect(result.content).toBe('first');
    });

    // 【補足】limit だけ指定された場合は先頭行から数える（実装は `params.line ?? 1`）。
    it('defaults to line=1 when line is null but limit is set', async () => {
      mockGetText.mockReturnValue('a\nb\nc\nd');

      const result = await handler.handleReadTextFile({
        path: '/test/file.txt',
        sessionId: 'sid',
        line: null,
        limit: 2,
      });

      expect(result.content).toBe('a\nb');
    });

    // 【補足】負の行番号が来ても例外にせず、開始位置を 0（先頭）に丸める（Math.max(0, ...)）。
    it('clamps negative line values to 0', async () => {
      mockGetText.mockReturnValue('a\nb\nc');

      const result = await handler.handleReadTextFile({
        path: '/test/file.txt',
        sessionId: 'sid',
        line: -5,
        limit: null,
      });

      expect(result.content).toBe('a\nb\nc');
    });

    // 【補足】ファイルが存在しない Node.js 形式のエラー（code='ENOENT'）は、握りつぶさず
    // そのまま呼び出し元（ACP 層）へ伝える。エージェント側は「ファイルなし」と判断できる。
    it('propagates ENOENT errors', async () => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      mockOpenTextDocument.mockRejectedValue(err);

      await expect(
        handler.handleReadTextFile({
          path: '/missing/file.txt',
          sessionId: 'sid',
          line: null,
          limit: null,
        }),
      ).rejects.toThrow('ENOENT');
    });

    it('normalises VS Code FileNotFound to ENOENT', async () => {
      // vscode.FileSystemError.FileNotFound sets code = 'FileNotFound'
      // （VS Code の FileSystemError.FileNotFound は code に 'FileNotFound' を設定する）
      // 【補足】VS Code 独自のコードのままだと、後段の ACP 層が「ファイルなし」と認識できない。
      // そのため Node.js 形式の ENOENT に変換して投げ直すことを、メッセージと code の両方で確認する。
      const err = new Error('file not found') as NodeJS.ErrnoException;
      (err as unknown as Record<string, unknown>).code = 'FileNotFound';
      mockOpenTextDocument.mockRejectedValue(err);

      const rejection = handler.handleReadTextFile({
        path: '/missing/file.txt',
        sessionId: 'sid',
        line: null,
        limit: null,
      });

      await expect(rejection).rejects.toThrow('ENOENT');
      await expect(rejection).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  // 【補足】fs/write_text_file 要求の処理。親ディレクトリを作った上で、
  //   - 既存ファイル → WorkspaceEdit で全文置換（エディタ上の編集として扱われ Undo できる）
  //   - 新規ファイル → workspace.fs.writeFile でバイト列を直接書き込む
  // と書き込み方法を切り替える。成功時の戻り値は null（ACP の応答本体なし）。
  describe('handleWriteTextFile', () => {
    it('creates directory and uses WorkspaceEdit for existing file', async () => {
      // stat resolves → file exists
      // （stat が成功する → ファイルは存在する）
      mockStatFile.mockResolvedValue({});
      mockGetText.mockReturnValue('old content');

      const result = await handler.handleWriteTextFile({
        path: '/test/dir/file.txt',
        content: 'hello',
        sessionId: 'sid',
      });

      expect(result).toBeNull();
      expect(mockCreateDirectory).toHaveBeenCalled();
      expect(mockApplyEdit).toHaveBeenCalled();
    });

    it('writes bytes directly for new (non-existing) file', async () => {
      // stat rejects → file does not exist
      // （stat が失敗する → ファイルは存在しない）
      mockStatFile.mockRejectedValue(new Error('FileNotFound'));

      const result = await handler.handleWriteTextFile({
        path: '/test/dir/newfile.txt',
        content: 'hello',
        sessionId: 'sid',
      });

      expect(result).toBeNull();
      expect(mockCreateDirectory).toHaveBeenCalled();
      expect(mockWriteFile).toHaveBeenCalledWith(
        expect.objectContaining({ fsPath: '/test/dir/newfile.txt' }),
        expect.any(Uint8Array),
      );
    });
  });
});
