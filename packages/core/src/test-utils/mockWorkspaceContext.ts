/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WorkspaceContext（packages/core/src/utils/workspaceContext.ts。
// 「ツールがアクセスしてよいディレクトリ群」を管理し、パスがワークスペース内かを判定するクラス）のモックを作る。
// ファイル操作ツールのテスト（packages/core/src/tools/write-file.test.ts、shell.test.ts など）で、
// 本物の Config を組み立てずに「このディレクトリがワークスペース」という状況を作るために使う。

import { vi } from 'vitest';
import { isNodeError } from '../utils/errors.js';
import {
  isPathWithinRoot,
  resolveWorkspacePath,
} from '../utils/workspaceContext.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';

/**
 * Creates a mock WorkspaceContext for testing
 * @param rootDir The root directory to use for the mock
 * @param additionalDirs Optional additional directories to include in the workspace
 * @returns A mock WorkspaceContext instance
 *
 * 日本語
 * テスト用の WorkspaceContext モックを作成する。
 * rootDir はモックのルートディレクトリ、additionalDirs はワークスペースに含める追加ディレクトリ（省略可）。
 * 戻り値は WorkspaceContext のモックインスタンス。
 * 【補足】isPathWithinWorkspace は単純な文字列比較ではなく、本物と同じ resolveWorkspacePath（realpath による
 * シンボリックリンク解決）と isPathWithinRoot を使って判定する。これにより、macOS の /var → /private/var のような
 * リンク経由のパスでも本物に近い結果になる。判定中の例外は「ワークスペース外（false）」として扱う（安全側）。
 * `as unknown as WorkspaceContext` は、必要なメソッドだけ持つオブジェクトを型チェックを迂回して
 * WorkspaceContext とみなすための二段キャスト（テストのモックでよく使う TypeScript の書き方）。
 */
export function createMockWorkspaceContext(
  rootDir: string,
  additionalDirs: string[] = [],
): WorkspaceContext {
  const allDirs = [rootDir, ...additionalDirs];

  const mockWorkspaceContext = {
    addDirectory: vi.fn(),
    getDirectories: vi.fn().mockReturnValue(allDirs),
    isPathWithinWorkspace: vi.fn().mockImplementation((path: string) => {
      try {
        const canonicalPath = canonicalizeForContainment(path);
        return allDirs.some((dir) => {
          try {
            return isPathWithinRoot(
              canonicalPath,
              canonicalizeForContainment(dir),
            );
          } catch {
            return false;
          }
        });
      } catch {
        return false;
      }
    }),
  } as unknown as WorkspaceContext;

  return mockWorkspaceContext;
}

// 【補足】包含判定用にパスを正規化する。resolveWorkspacePath が失敗した場合の扱い:
// - Node.js のエラーで、ENOENT（存在しない）かつ error.path が無い → 入力パスをそのまま返す。
// - それ以外の Node.js エラー → 投げ直す（呼び出し側の catch で false になる）。
// - Node.js のエラーでない（テストが fs をスタブして変な値を投げた等）→ 入力パスをそのまま返す。
function canonicalizeForContainment(inputPath: string): string {
  try {
    return resolveWorkspacePath(inputPath);
  } catch (error: unknown) {
    if (isNodeError(error)) {
      if (error.code === 'ENOENT' && !error.path) {
        return inputPath;
      }
      throw error;
    }

    // Some tests stub filesystem calls; retain lexical behavior for those
    // mocked environments.
    // fs 呼び出しをスタブしているテストもあるので、そうしたモック環境では
    // 字面どおり（lexical）のパスで判定する挙動を保つ。
    return inputPath;
  }
}
