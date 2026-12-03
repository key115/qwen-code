/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveWorkspacePath,
  shouldResolveAgainstWorkspace,
} from './file-path.js';

// 【補足】このファイルの役割:
// - file-path.ts の 2 関数を検証する。
//   - shouldResolveAgainstWorkspace(): パスが相対パス（＝ワークスペース基準で解決すべき）かを判定する
//   - resolveWorkspacePath(): 相対パスを先頭のワークスペースフォルダー基準の絶対パスに変換する
// - エージェントが返すファイルパスを VS Code で開く・差分表示するときに使われるため、
//   POSIX / Windows（ドライブレター・UNC）の各形式や、フォルダー未オープン時の挙動を確認する。

// 【補足】vi.hoisted() で vi.mock() より先にモック用の値を作る（vi.mock は import より前に巻き上げられるため）。
// - workspaceMock.workspaceFolders: 開いているワークスペースフォルダー一覧（テストごとに差し替える）
// - joinPath: vscode.Uri.joinPath の簡易版。単純に "/" で連結し、呼ばれたかどうかも検証できるよう vi.fn にしている
const { workspaceMock, joinPath } = vi.hoisted(() => ({
  workspaceMock: {
    workspaceFolders: [] as Array<{ uri: { fsPath: string } }>,
  },
  joinPath: vi.fn((base: { fsPath: string }, filePath: string) => ({
    fsPath: `${base.fsPath}/${filePath}`,
  })),
}));

// 【補足】実装が import する 'vscode' モジュールを、上記の最小限の偽物に置き換える。
vi.mock('vscode', () => ({
  workspace: workspaceMock,
  Uri: { joinPath },
}));

// 【補足】相対パスかどうかの判定。実行 OS に関係なく POSIX・Windows 両方の絶対パス表記を「絶対」と判定できるかを見る。
describe('shouldResolveAgainstWorkspace', () => {
  // 【補足】相対パスはワークスペース基準で解決すべきなので true。
  it('returns true for relative paths', () => {
    expect(shouldResolveAgainstWorkspace('src/app.ts')).toBe(true);
    expect(shouldResolveAgainstWorkspace('nested/folder/file.ts')).toBe(true);
  });

  it('returns false for POSIX absolute paths', () => {
    expect(shouldResolveAgainstWorkspace('/workspace/src/app.ts')).toBe(false);
  });

  // 【補足】C:\ と C:/ のどちらの区切り文字でも Windows の絶対パスとして扱う（Linux 上でテストしても false になる）。
  it('returns false for Windows drive-letter paths', () => {
    expect(shouldResolveAgainstWorkspace('C:\\workspace\\src\\app.ts')).toBe(
      false,
    );
    expect(shouldResolveAgainstWorkspace('C:/workspace/src/app.ts')).toBe(
      false,
    );
  });

  // 【補足】UNC パス（\\server\share\... 形式のネットワーク共有パス）も絶対パス扱い。
  it('returns false for Windows UNC paths', () => {
    expect(shouldResolveAgainstWorkspace('\\\\server\\share\\app.ts')).toBe(
      false,
    );
  });
});

// 【補足】相対パスをワークスペースのフォルダー基準で絶対パスに変換する関数のテスト。
describe('resolveWorkspacePath', () => {
  // 【補足】既定では /test/workspace1 が 1 つ開いている状態にし、joinPath の呼び出し記録を消す。
  beforeEach(() => {
    workspaceMock.workspaceFolders = [{ uri: { fsPath: '/test/workspace1' } }];
    joinPath.mockClear();
  });

  it('joins a relative path onto the first workspace folder', () => {
    expect(resolveWorkspacePath('src/foo.ts')).toBe(
      '/test/workspace1/src/foo.ts',
    );
  });

  // 【補足】マルチルートワークスペース（複数フォルダーを同時に開いた状態）でも、先頭のフォルダーだけを基準にする仕様の確認。
  it('resolves against the first folder when several are open', () => {
    workspaceMock.workspaceFolders = [
      { uri: { fsPath: '/test/workspace1' } },
      { uri: { fsPath: '/test/workspace2' } },
    ];

    expect(resolveWorkspacePath('src/foo.ts')).toBe(
      '/test/workspace1/src/foo.ts',
    );
  });

  // 【補足】絶対パスは変換せずそのまま返し、joinPath も呼ばないこと（余計な連結で壊さないこと）を確認する。
  it('leaves absolute paths untouched', () => {
    expect(resolveWorkspacePath('/absolute/path/file.ts')).toBe(
      '/absolute/path/file.ts',
    );
    expect(joinPath).not.toHaveBeenCalled();
  });

  // 【補足】フォルダーを開いていないウィンドウでは基準が無いので、相対パスをそのまま返す。
  it('returns the raw path when no folder is open', () => {
    workspaceMock.workspaceFolders = [];

    expect(resolveWorkspacePath('src/foo.ts')).toBe('src/foo.ts');
    expect(joinPath).not.toHaveBeenCalled();
  });

  // 【補足】VS Code の workspaceFolders はフォルダー未オープン時に undefined になり得る。その場合も例外にしない。
  // 型上は配列なので、`as { workspaceFolders?: unknown }` で型を緩めて undefined を代入している。
  it('returns the raw path when workspaceFolders is undefined', () => {
    (workspaceMock as { workspaceFolders?: unknown }).workspaceFolders =
      undefined;

    expect(resolveWorkspacePath('src/foo.ts')).toBe('src/foo.ts');
    expect(joinPath).not.toHaveBeenCalled();
  });
});
