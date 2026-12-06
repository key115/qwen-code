/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  resolveExcludePatterns,
  isAgentsMdExcluded,
  filterExcludedMemoryPaths,
  type TypedMemoryPaths,
} from './memoryDiscovery.js';

// 【補足】このファイルの役割: memoryDiscovery.ts の「AGENTS.md 除外」機能のテスト。
// memoryDiscovery.ts は、LLM のシステムプロンプトに読み込む「メモリ（コンテキスト）ファイル」
// （AGENTS.md など）をグローバル・プラグイン・プロジェクト・ローカルの各階層から探す。
// 設定 agentsMdExcludes で指定したパターンに一致するファイルは読み込み対象から外せる。
//   - resolveExcludePatterns: パターンを正規化し、シンボリックリンクを解決した版も追加する
//   - isAgentsMdExcluded: パスがいずれかのパターン（picomatch の glob）に一致するか
//   - filterExcludedMemoryPaths: project/local 階層のパスだけを除外する（global/plugin は対象外）
// 除外結果は context/memoryContextManager.ts などを経てプロンプトの内容に影響する。

// 【補足】resolveExcludePatterns: '\' を '/' に統一し、空パターンを除去し、絶対パスの
// ディレクトリ部分が symlink なら実体パス版のパターンも追加する（どちらのパスで来ても一致させるため）。
describe('resolveExcludePatterns', () => {
  it('should normalize backslashes to forward slashes', () => {
    const result = resolveExcludePatterns(['C:\\Users\\test\\AGENTS.md']);
    expect(result).toContain('C:/Users/test/AGENTS.md');
  });

  it('should filter out empty patterns', () => {
    const result = resolveExcludePatterns(['', '**/AGENTS.md']);
    expect(result).not.toContain('');
    expect(result).toContain('**/AGENTS.md');
  });

  it('should pass through relative glob patterns unchanged', () => {
    const result = resolveExcludePatterns(['**/AGENTS.md', '**/*.md']);
    expect(result).toEqual(['**/AGENTS.md', '**/*.md']);
  });

  // 【補足】存在しないディレクトリでは realpathSync が失敗するが、例外を握りつぶして元のパターンを残す。
  it('should handle patterns with nonexistent absolute directories gracefully', () => {
    const result = resolveExcludePatterns([
      '/nonexistent-dir-zzz/path/AGENTS.md',
    ]);
    expect(result).toContain('/nonexistent-dir-zzz/path/AGENTS.md');
  });

  it('should not duplicate patterns when realpath matches original', () => {
    // Use a known real path that won't have a symlink
    // シンボリックリンクを含まないと分かっている実在パスを使う
    // 【補足】【推測】/usr/bin が /bin などへの symlink である環境（一部の Linux ディストリビューション）
    // では実体パス版が追加されるが、それは別文字列なので「同一文字列が 1 つだけ」という検証は成り立つ。
    const result = resolveExcludePatterns(['/usr/bin/AGENTS.md']);
    // Should contain the original (no duplicate since realpath of /usr matches)
    // 元のパターンを含むこと（/usr の realpath が一致するので重複しない）
    expect(result.filter((p) => p === '/usr/bin/AGENTS.md').length).toBe(1);
  });

  // 【補足】glob 文字（*）を含むパターンは、その手前の静的な部分だけを realpath 解決の対象にする。
  it('should handle glob characters in path correctly', () => {
    const result = resolveExcludePatterns(['/some/path/**/AGENTS.md']);
    expect(result).toContain('/some/path/**/AGENTS.md');
  });
});

// 【補足】isAgentsMdExcluded: picomatch で glob 照合する。dot: true なので '.hidden' のような
// ドットで始まるディレクトリも '**' に一致する。'*' は 1 階層分だけ、'**' は任意の深さに一致する。
// macOS/Windows では大文字小文字を区別しない（nocase）。
describe('isAgentsMdExcluded', () => {
  it('should return false for empty patterns', () => {
    expect(isAgentsMdExcluded('/app/AGENTS.md', [])).toBe(false);
  });

  it('should match exact absolute paths', () => {
    expect(isAgentsMdExcluded('/app/AGENTS.md', ['/app/AGENTS.md'])).toBe(true);
  });

  it('should match double-star glob patterns', () => {
    expect(isAgentsMdExcluded('/app/src/AGENTS.md', ['**/AGENTS.md'])).toBe(
      true,
    );
  });

  it('should not match non-matching paths', () => {
    expect(isAgentsMdExcluded('/app/README.md', ['**/AGENTS.md'])).toBe(false);
  });

  it('should match dot-prefixed directories with dot: true', () => {
    expect(
      isAgentsMdExcluded('/app/.hidden/AGENTS.md', ['**/.hidden/AGENTS.md']),
    ).toBe(true);
  });

  it('should match dot-prefixed directories with double-star', () => {
    expect(isAgentsMdExcluded('/app/.hidden/AGENTS.md', ['**/AGENTS.md'])).toBe(
      true,
    );
  });

  it('should match single-star directory wildcards', () => {
    expect(
      isAgentsMdExcluded('/app/packages/sub/AGENTS.md', [
        '/app/packages/*/AGENTS.md',
      ]),
    ).toBe(true);
  });

  it('should not match deeper nesting with single-star', () => {
    expect(
      isAgentsMdExcluded('/app/packages/deep/sub/AGENTS.md', [
        '/app/packages/*/AGENTS.md',
      ]),
    ).toBe(false);
  });

  it('should normalize backslashes before matching', () => {
    expect(isAgentsMdExcluded('C:\\app\\AGENTS.md', ['C:/app/AGENTS.md'])).toBe(
      true,
    );
  });

  it('should match local memory files', () => {
    expect(
      isAgentsMdExcluded('/app/AGENTS.local.md', ['**/AGENTS.local.md']),
    ).toBe(true);
  });
});

// 【補足】ESM の import 文はファイルの途中に書いても、モジュール読み込み時に先頭へ巻き上げられて評価される。
import { CONFIG_DIR } from './paths.js';

// 【補足】filterExcludedMemoryPaths: 4 階層のうち project と local だけを除外対象にする。
// global（ユーザーのホーム設定）と plugin（拡張機能が提供）は、プロジェクト側の設定で
// 勝手に外されないよう常に保持される。
describe('filterExcludedMemoryPaths', () => {
  // 【補足】各階層に代表的なパスを持つテスト用データ。CONFIG_DIR は設定ディレクトリ名（例: .qwen）。
  const basePaths: TypedMemoryPaths = {
    global: [`/home/user/${CONFIG_DIR}/AGENTS.md`],
    plugin: ['/ext/myext/AGENTS.md'],
    project: [
      '/app/AGENTS.md',
      '/app/packages/sub1/AGENTS.md',
      '/app/packages/sub2/AGENTS.md',
    ],
    local: ['/app/AGENTS.local.md'],
  };

  // 【補足】パターンが無ければ新しいオブジェクトを作らず、同じ参照（toBe）をそのまま返す。
  // なお次のテストと入力が同一（どちらも []）で、実質的に重複している。
  it('should return paths unchanged when no exclude patterns', () => {
    const result = filterExcludedMemoryPaths(basePaths, []);
    expect(result).toBe(basePaths);
  });

  it('should return paths unchanged when exclude patterns is empty array', () => {
    const result = filterExcludedMemoryPaths(basePaths, []);
    expect(result).toBe(basePaths);
  });

  it('should never filter global paths even with broad patterns', () => {
    const result = filterExcludedMemoryPaths(basePaths, ['**/*.md']);
    expect(result.global).toEqual(basePaths.global);
  });

  it('should never filter plugin paths even with broad patterns', () => {
    const result = filterExcludedMemoryPaths(basePaths, ['**/*.md']);
    expect(result.plugin).toEqual(basePaths.plugin);
  });

  it('should filter matching project paths by exact path', () => {
    const result = filterExcludedMemoryPaths(basePaths, [
      '/app/packages/sub1/AGENTS.md',
    ]);
    expect(result.project).toEqual([
      '/app/AGENTS.md',
      '/app/packages/sub2/AGENTS.md',
    ]);
  });

  it('should filter matching local paths', () => {
    const result = filterExcludedMemoryPaths(basePaths, ['**/AGENTS.local.md']);
    expect(result.local).toEqual([]);
  });

  it('should filter project paths with glob patterns', () => {
    const result = filterExcludedMemoryPaths(basePaths, [
      '/app/packages/*/AGENTS.md',
    ]);
    expect(result.project).toEqual(['/app/AGENTS.md']);
  });

  it('should handle multiple exclude patterns', () => {
    const result = filterExcludedMemoryPaths(basePaths, [
      '/app/AGENTS.md',
      '/app/packages/sub1/AGENTS.md',
    ]);
    expect(result.project).toEqual(['/app/packages/sub2/AGENTS.md']);
  });

  // 【補足】'**/*.md' のような広すぎるパターンでも、global/plugin は守られ、project/local だけが空になる。
  it('should filter all project/local with broad wildcard but preserve global/plugin', () => {
    const result = filterExcludedMemoryPaths(basePaths, ['**/*.md']);
    expect(result.global).toEqual(basePaths.global);
    expect(result.plugin).toEqual(basePaths.plugin);
    expect(result.project).toEqual([]);
    expect(result.local).toEqual([]);
  });
});
