/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  FileExclusions,
  BINARY_EXTENSIONS,
  extractExtensionsFromPatterns,
} from './ignorePatterns.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: ignorePatterns.ts のユニットテスト。
// FileExclusions はファイル探索系ツール（glob / grep / read-many-files 等）が
// 「読まない・検索しないファイル」を決めるための除外パターン（glob 形式）を組み立てるクラスで、
// config/config.ts で生成され tools/grep.ts などから使われる。
// ここでは次を検証する:
//   1. コア除外（node_modules や .git などの VCS ディレクトリ）が常に含まれること
//   2. オプション（includeDefaults / includeDynamicPatterns / customPatterns / runtimePatterns）の効き方
//   3. Config の getCustomExcludes() から利用者設定の除外が取り込まれること
//   4. BINARY_EXTENSIONS（バイナリ扱いの拡張子一覧）と extractExtensionsFromPatterns の正しさ
// 除外が漏れると node_modules 等の巨大ディレクトリまで LLM のコンテキストに読み込まれ、
// トークンを浪費するため、この挙動は重要。

// Mock the memoryTool module
// memoryTool モジュール（memory-constants.js）をモックする
// 【補足】「動的パターン」はメモリファイル名（GEMINI.md / AGENTS.md など）から作られる。
// 実際の設定に依存しないよう、返すファイル名を 2 つに固定している。
vi.mock('./memory-constants.js', () => ({
  getAllMemoryFilenames: vi.fn(() => ['GEMINI.md', 'AGENTS.md']),
}));

describe('FileExclusions', () => {
  // 【補足】getCoreIgnorePatterns: どの用途でも必ず除外する最小限のパターン（5 個）を返すことを確認。
  describe('getCoreIgnorePatterns', () => {
    it('should return basic ignore patterns', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getCoreIgnorePatterns();

      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/bower_components/**');
      expect(patterns).toContain('**/.svn/**');
      expect(patterns).toContain('**/.hg/**');
      expect(patterns).toHaveLength(5);
    });
  });

  describe('getDefaultExcludePatterns', () => {
    it('should return comprehensive patterns by default', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns();

      // Should include core patterns
      // コアパターンが含まれること
      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');

      // Should include directory excludes
      // IDE 設定やビルド成果物のディレクトリ除外が含まれること
      expect(patterns).toContain('**/.vscode/**');
      expect(patterns).toContain('**/dist/**');
      expect(patterns).toContain('**/build/**');

      // Should include binary patterns
      // バイナリファイルのパターンが含まれること
      expect(patterns).toContain('**/*.exe');
      expect(patterns).toContain('**/*.jar');

      // Should include system files
      // OS が作るファイルや秘密情報を含みうる .env などのシステムファイルが含まれること
      expect(patterns).toContain('**/.DS_Store');
      expect(patterns).toContain('**/.env');

      // Should include dynamic patterns
      // 動的パターン（モックしたメモリファイル名由来）が含まれること
      expect(patterns).toContain('**/GEMINI.md');
      expect(patterns).toContain('**/AGENTS.md');
    });

    // 【補足】既定パターンも動的パターンも無効にすると、空配列になる（何も足されない）ことを確認。
    it('should respect includeDefaults option', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns({
        includeDefaults: false,
        includeDynamicPatterns: false,
      });

      expect(patterns).not.toContain('**/node_modules/**');
      expect(patterns).not.toContain('**/.git/**');
      expect(patterns).not.toContain('**/GEMINI.md');
      expect(patterns).not.toContain('**/AGENTS.md');
      expect(patterns).toHaveLength(0);
    });

    it('should include custom patterns', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns({
        customPatterns: ['**/custom/**', '**/*.custom'],
      });

      expect(patterns).toContain('**/custom/**');
      expect(patterns).toContain('**/*.custom');
    });

    it('should include runtime patterns', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns({
        runtimePatterns: ['**/temp/**', '**/*.tmp'],
      });

      expect(patterns).toContain('**/temp/**');
      expect(patterns).toContain('**/*.tmp');
    });

    it('should respect includeDynamicPatterns option', () => {
      const excluder = new FileExclusions();
      const patternsWithDynamic = excluder.getDefaultExcludePatterns({
        includeDynamicPatterns: true,
      });
      const patternsWithoutDynamic = excluder.getDefaultExcludePatterns({
        includeDynamicPatterns: false,
      });

      expect(patternsWithDynamic).toContain('**/GEMINI.md');
      expect(patternsWithDynamic).toContain('**/AGENTS.md');
      expect(patternsWithoutDynamic).not.toContain('**/GEMINI.md');
      expect(patternsWithoutDynamic).not.toContain('**/AGENTS.md');
    });
  });

  // 【補足】getReadManyFilesExcludes: 複数ファイル読み込みツール向けの旧 API 互換メソッド。
  // 既定パターン一式に、呼び出し側が渡した追加除外を足して返すことを確認する。
  describe('getReadManyFilesExcludes', () => {
    it('should provide legacy compatibility', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getReadManyFilesExcludes(['**/*.log']);

      // Should include all default patterns
      // 既定パターンがすべて含まれること
      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/GEMINI.md');
      expect(patterns).toContain('**/AGENTS.md');

      // Should include additional excludes
      // 引数で渡した追加の除外パターンも含まれること
      expect(patterns).toContain('**/*.log');
    });
  });

  // 【補足】getGlobExcludes: glob ツール向け。こちらはコアパターンのみ（バイナリ等は含めない）で、
  // 利用者が明示的にファイルを探すときに過剰に除外しないための設計。
  describe('getGlobExcludes', () => {
    it('should return core patterns for glob operations', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getGlobExcludes();

      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/bower_components/**');
      expect(patterns).toContain('**/.svn/**');
      expect(patterns).toContain('**/.hg/**');

      // Should not include comprehensive patterns by default
      // 既定では網羅的なパターン（バイナリ・システムファイル等）は含めない
      expect(patterns).toHaveLength(5);
    });

    it('should include additional excludes', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getGlobExcludes(['**/temp/**']);

      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/temp/**');
    });
  });

  // 【補足】Config と組み合わせたときの挙動。Config は巨大なクラスなので、必要なメソッドだけを持つ
  // オブジェクトを `as unknown as Config` で型だけ合わせて渡している（TypeScript の構造的型付けを
  // 一時的に回避する書き方。Java のモックライブラリでインターフェースを差し替えるのに近い）。
  describe('with Config', () => {
    it('should use config custom excludes when available', () => {
      const mockConfig = {
        getCustomExcludes: vi.fn(() => ['**/config-exclude/**']),
      } as unknown as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getDefaultExcludePatterns();

      expect(patterns).toContain('**/config-exclude/**');
      expect(mockConfig.getCustomExcludes).toHaveBeenCalled();
    });

    it('should handle config without getCustomExcludes method', () => {
      const mockConfig = {} as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getDefaultExcludePatterns();

      // Should not throw and should include default patterns
      // 【補足】getCustomExcludes を持たない Config でも例外を投げず、既定パターンを返すこと
      // （実装側でメソッドの存在をチェックしている）。
      expect(patterns).toContain('**/node_modules/**');
      expect(patterns.length).toBeGreaterThan(0);
    });

    it('should include config custom excludes in glob patterns', () => {
      const mockConfig = {
        getCustomExcludes: vi.fn(() => ['**/config-glob/**']),
      } as unknown as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getGlobExcludes();

      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/config-glob/**');
    });
  });

  describe('buildExcludePatterns', () => {
    it('should be an alias for getDefaultExcludePatterns', () => {
      const excluder = new FileExclusions();
      const options = {
        includeDefaults: true,
        customPatterns: ['**/test/**'],
        runtimePatterns: ['**/runtime/**'],
      };

      const defaultPatterns = excluder.getDefaultExcludePatterns(options);
      const buildPatterns = excluder.buildExcludePatterns(options);

      expect(buildPatterns).toEqual(defaultPatterns);
    });
  });
});

// 【補足】BINARY_EXTENSIONS: テキストとして読まない（バイナリ扱いする）拡張子の一覧。
// 汎用データ拡張子 .dat は中身がテキストのこともあるため強制的にバイナリ扱いしない、
// ソート済みであること、ブレース展開の取りこぼし（'.{jpg,png}' のような不正値）がないことも確認する。
describe('BINARY_EXTENSIONS', () => {
  it('should include common binary file extensions', () => {
    expect(BINARY_EXTENSIONS).toContain('.exe');
    expect(BINARY_EXTENSIONS).toContain('.dll');
    expect(BINARY_EXTENSIONS).toContain('.jar');
    expect(BINARY_EXTENSIONS).toContain('.zip');
  });

  it('should include additional binary extensions', () => {
    expect(BINARY_EXTENSIONS).toContain('.obj');
    expect(BINARY_EXTENSIONS).toContain('.wasm');
  });

  it('should not force generic data extensions to binary', () => {
    expect(BINARY_EXTENSIONS).not.toContain('.dat');
  });

  it('should include media file extensions', () => {
    expect(BINARY_EXTENSIONS).toContain('.pdf');
    expect(BINARY_EXTENSIONS).toContain('.png');
    expect(BINARY_EXTENSIONS).toContain('.jpg');
  });

  it('should be sorted', () => {
    const sortedExtensions = [...BINARY_EXTENSIONS].sort();
    expect(BINARY_EXTENSIONS).toEqual(sortedExtensions);
  });

  it('should not contain invalid extensions from brace patterns', () => {
    // If brace expansion was not handled correctly, we would see invalid extensions like '.{jpg,png}'
    // ブレース展開が正しく処理されていなければ、'.{jpg,png}' のような不正な拡張子が混ざってしまう
    const invalidExtensions = BINARY_EXTENSIONS.filter(
      (ext) => ext.includes('{') || ext.includes('}'),
    );
    expect(invalidExtensions).toHaveLength(0);
  });
});

// 【補足】extractExtensionsFromPatterns: '**/*.{js,ts}' のような glob パターン配列から
// 拡張子（'.js', '.ts'）を取り出し、重複除去・ソートして返す関数のテスト。
// BINARY_EXTENSIONS はこの関数でバイナリ用 glob から生成されている。
describe('extractExtensionsFromPatterns', () => {
  it('should handle brace expansion patterns', () => {
    const patterns = ['**/*.{js,ts}', '**/*.{jpg,png}'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toContain('.js');
    expect(result).toContain('.ts');
    expect(result).toContain('.jpg');
    expect(result).toContain('.png');
    expect(result).not.toContain('.{js,ts}');
    expect(result).not.toContain('.{jpg,png}');
  });

  it('should combine simple and brace expansion patterns', () => {
    const patterns = ['**/*.exe', '**/*.{js,ts}', '**/*.pdf'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toContain('.exe');
    expect(result).toContain('.js');
    expect(result).toContain('.ts');
    expect(result).toContain('.pdf');
  });

  it('should handle empty brace expansion', () => {
    const patterns = ['**/*.{}', '**/*.{,}'];
    const result = extractExtensionsFromPatterns(patterns);

    // Empty extensions should be filtered out
    // 空の拡張子は除外されること
    expect(result).toHaveLength(0);
  });

  it('should ignore invalid patterns', () => {
    const patterns = ['no-asterisk.exe', '**/*no-dot', '**/*.{unclosed'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toHaveLength(0);
  });

  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。
  // 各行は [テスト名, 入力パターン, 期待する拡張子配列]。テスト名の '%s' に 1 列目が入る。
  it.each([
    [
      'should extract simple extensions',
      ['**/*.exe', '**/*.jar', '**/*.zip'],
      ['.exe', '.jar', '.zip'],
    ],
    [
      'should remove duplicates and sort results',
      ['**/*.js', '**/*.{js,ts}', '**/*.ts'],
      ['.js', '.ts'],
    ],
    [
      'should handle complex brace patterns with multiple extensions',
      ['**/*.{html,css,js,jsx,ts,tsx}'],
      ['.css', '.html', '.js', '.jsx', '.ts', '.tsx'],
    ],
    // Should extract the final extension part only
    // 最後の拡張子部分だけを取り出すこと（例: '.tar.gz' → '.gz'）
    [
      'should handle compound extensions correctly using path.extname',
      ['**/*.tar.gz', '**/*.min.js', '**/*.d.ts'],
      ['.gz', '.js', '.ts'],
    ],
    [
      'should handle dotfiles correctly',
      ['**/*.gitignore', '**/*.profile', '**/*.bashrc'],
      ['.bashrc', '.gitignore', '.profile'],
    ],
    // Should handle edge cases properly (trailing dots are filtered out)
    // 端のケースを正しく扱うこと（末尾がドットのものは除外される）
    [
      'should handle edge cases with path.extname',
      ['**/*.hidden.', '**/*.config.json'],
      ['.json'],
    ],
  ])('%s', (_title, patterns, expected) => {
    expect(extractExtensionsFromPatterns(patterns)).toEqual(expected);
  });
});
