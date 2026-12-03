/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { WorkspaceContext } from '../utils/workspaceContext.js';

// 【補足】このファイルの役割: ワークスペース（作業対象ディレクトリ群）を表す WorkspaceContext の
// 軽量モックを作る。ファイル系ツール（read-file, edit, glob, ripGrep など）のテストで、
// 「このパスはワークスペース内か？」の判定を実ディスクに触れずに制御するために使う。

/**
 * Creates a mock WorkspaceContext for testing
 *
 * 日本語
 * テスト用の WorkspaceContext モックを作る。
 * 【補足】isPathWithinWorkspace は単純な前方一致（startsWith）で判定する。本物の実装のような
 * パス正規化やシンボリックリンク解決はしないので、テストでは絶対パスをそのまま渡すこと。
 * 【補足】`as unknown as WorkspaceContext` は、必要なメソッドだけ持つオブジェクトを型上は本物として扱うための
 * 二段キャスト（Java のダウンキャストと違い実行時チェックは無い）。
 * @param rootDir The root directory to use for the mock（モックで使うルートディレクトリ）
 * @param additionalDirs Optional additional directories to include in the workspace（ワークスペースに追加で含める任意のディレクトリ）
 * @returns A mock WorkspaceContext instance（WorkspaceContext のモックインスタンス）
 */
export function createMockWorkspaceContext(
  rootDir: string,
  additionalDirs: string[] = [],
): WorkspaceContext {
  const allDirs = [rootDir, ...additionalDirs];

  const mockWorkspaceContext = {
    addDirectory: vi.fn(),
    getDirectories: vi.fn().mockReturnValue(allDirs),
    isPathWithinWorkspace: vi
      .fn()
      .mockImplementation((path: string) =>
        allDirs.some((dir) => path.startsWith(dir)),
      ),
  } as unknown as WorkspaceContext;

  return mockWorkspaceContext;
}
