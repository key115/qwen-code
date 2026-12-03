/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  resolveProjectRelativePath,
  resolveSymlinkAwareRelativePaths,
} from './projectPath.js';

// 【補足】このファイルの役割: projectPath.ts の単体テスト。
//   - resolveProjectRelativePath(パス, プロジェクトルート): プロジェクトルートからの相対パスを
//     '/' 区切りで返す。ルートの外なら null。
//   - resolveSymlinkAwareRelativePaths: 上記に加え、symlink を解決した実体パスの相対パスも返す
//     （両者が異なる場合は 2 件）。本番では skills/skill-activation.ts が、ファイルのパスに応じて
//     スキルを自動有効化する判定で使う。symlink 経由でアクセスしたファイルでも、実体側のパスに
//     対するパターンにもマッチさせるため。
// realpath 関数は第 3 引数で差し替えられる（依存性の注入）ので、vi.fn() で解決結果を自由に決めている。

describe('resolveProjectRelativePath', () => {
  it('returns a forward-slash relative path for an absolute input', () => {
    const result = resolveProjectRelativePath(
      '/project/src/foo.ts',
      '/project',
    );
    expect(result).toBe('src/foo.ts');
  });

  it('returns null for paths outside the project root', () => {
    expect(resolveProjectRelativePath('/other/foo.ts', '/project')).toBeNull();
  });

  it('resolves relative paths against projectRoot', () => {
    const result = resolveProjectRelativePath('src/foo.ts', '/project');
    expect(result).toBe('src/foo.ts');
  });

  // 【補足】'/' から '/project' への相対パスはちょうど '..' になる。'../' で始まるかだけを見る実装だと
  // 見逃すので、'..' そのものも外側として拒否することを確認する。
  it('rejects the exact `..` relative path', () => {
    expect(resolveProjectRelativePath('/', '/project')).toBeNull();
  });
});

describe('resolveSymlinkAwareRelativePaths', () => {
  it('returns the original relative path when realpath is not provided', async () => {
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/src/foo.ts',
      '/project',
    );
    expect(result).toEqual(['src/foo.ts']);
  });

  it('returns both original and realpath-resolved paths when they differ', async () => {
    const mockRealpath = vi
      .fn()
      .mockResolvedValueOnce('/project/lib/foo.ts') // realpath(file) （1 回目: ファイルの realpath）
      .mockResolvedValueOnce('/project'); // realpath(projectRoot) （2 回目: プロジェクトルートの realpath）
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/src/foo.ts',
      '/project',
      mockRealpath,
    );
    expect(result).toEqual(['src/foo.ts', 'lib/foo.ts']);
  });

  it('returns only the original path when realpath equals the input', async () => {
    const mockRealpath = vi.fn().mockResolvedValue('/project/src/foo.ts');
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/src/foo.ts',
      '/project',
      mockRealpath,
    );
    expect(result).toEqual(['src/foo.ts']);
  });

  it('returns empty array when original path is outside project root', async () => {
    const result = await resolveSymlinkAwareRelativePaths(
      '/other/foo.ts',
      '/project',
    );
    expect(result).toEqual([]);
  });

  // 【補足】realpath が失敗（ファイルが存在しない等）しても例外にせず、元のパスだけを返す。
  it('falls back to original path when realpath fails', async () => {
    const mockRealpath = vi.fn().mockRejectedValue(new Error('ENOENT'));
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/src/foo.ts',
      '/project',
      mockRealpath,
    );
    expect(result).toEqual(['src/foo.ts']);
  });

  it('filters out realpath result when it is also outside project root', async () => {
    const mockRealpath = vi
      .fn()
      .mockResolvedValueOnce('/other/foo.ts') // realpath(file) （ファイルの realpath）
      .mockResolvedValueOnce('/project'); // realpath(projectRoot) （プロジェクトルートの realpath）
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/src/foo.ts',
      '/project',
      mockRealpath,
    );
    // realpath resolved to outside project root, so only original is returned
    // realpath がプロジェクトルートの外に解決されたので、元のパスだけが返される
    expect(result).toEqual(['src/foo.ts']);
  });

  it('handles symlinked directories correctly', async () => {
    // Simulate /project/symlink-to-src → /project/src
    // /project/symlink-to-src → /project/src という symlink を模擬する
    const mockRealpath = vi
      .fn()
      .mockResolvedValueOnce('/project/src/nested/foo.ts') // realpath(file) （ファイルの realpath）
      .mockResolvedValueOnce('/project'); // realpath(projectRoot) （プロジェクトルートの realpath）
    const result = await resolveSymlinkAwareRelativePaths(
      '/project/symlink-to-src/nested/foo.ts',
      '/project',
      mockRealpath,
    );
    expect(result).toEqual([
      'symlink-to-src/nested/foo.ts',
      'src/nested/foo.ts',
    ]);
  });

  it('works with relative input paths', async () => {
    const mockRealpath = vi
      .fn()
      .mockResolvedValueOnce('/project/lib/foo.ts') // realpath(file) （ファイルの realpath）
      .mockResolvedValueOnce('/project'); // realpath(projectRoot) （プロジェクトルートの realpath）
    const result = await resolveSymlinkAwareRelativePaths(
      'src/foo.ts',
      '/project',
      mockRealpath,
    );
    expect(result).toEqual(['src/foo.ts', 'lib/foo.ts']);
  });
});
