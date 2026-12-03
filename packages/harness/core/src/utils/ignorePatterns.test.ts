/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  FileExclusions,
  BINARY_EXTENSIONS,
  extractExtensionsFromPatterns,
} from './ignorePatterns.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: ignorePatterns.ts のテスト。
//   - FileExclusions: ファイル探索・読み込みで除外する glob パターン一覧を組み立てるクラス
//     （node_modules/.git などの「コア」、dist/build などのディレクトリ、バイナリ拡張子、
//     .env などのシステムファイル、コンテキストファイル名（AGENTS.md 等）の「動的」パターン）
//   - BINARY_EXTENSIONS: バイナリとみなす拡張子の一覧（utils/fileUtils.ts でファイル種別判定に使用）
//   - extractExtensionsFromPatterns: '**/*.{js,ts}' のような glob から拡張子を取り出す
// config/config.ts が FileExclusions を生成し、tools/read-file.ts などが除外判定に使う。

describe('FileExclusions', () => {
  // 【補足】どんな設定でも常に除外する最小限の 5 パターン（VCS と依存ディレクトリ）。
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

  // 【補足】オプションに応じて「コア＋既定＋動的＋カスタム＋実行時」パターンを結合して返す。
  describe('getDefaultExcludePatterns', () => {
    it('should return comprehensive patterns by default', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns();

      // Should include core patterns
      // コアパターンを含むこと
      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');

      // Should include directory excludes
      // 除外ディレクトリを含むこと
      expect(patterns).toContain('**/.vscode/**');
      expect(patterns).toContain('**/dist/**');
      expect(patterns).toContain('**/build/**');

      // Should include binary patterns
      // バイナリファイルのパターンを含むこと
      expect(patterns).toContain('**/*.exe');
      expect(patterns).toContain('**/*.jar');

      // Should include system files
      // システムファイルを含むこと
      // 【補足】.env は秘密情報（API キー等）を含みやすいので、既定でエージェントの読み取り対象外。
      expect(patterns).toContain('**/.DS_Store');
      expect(patterns).toContain('**/.env');

      // Should include dynamic patterns
      // 動的パターンを含むこと
      // 【補足】コンテキストファイル（AGENTS.md）は別経路でプロンプトに読み込まれるため、
      // 通常のファイル探索からは除外して二重に読み込まないようにしている【推測】。
      expect(patterns).toContain('**/AGENTS.md');
    });

    // 【補足】既定・動的の両方を切ると、追加パターンが無いので空配列になる。
    it('should respect includeDefaults option', () => {
      const excluder = new FileExclusions();
      const patterns = excluder.getDefaultExcludePatterns({
        includeDefaults: false,
        includeDynamicPatterns: false,
      });

      expect(patterns).not.toContain('**/node_modules/**');
      expect(patterns).not.toContain('**/.git/**');
      expect(patterns).not.toContain('**/AGENTS.md');
      expect(patterns).toHaveLength(0);
    });

    // 【補足】customPatterns（ユーザー設定由来）と runtimePatterns（実行時に呼び出し側が追加）が
    // 結果に含まれること。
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

      expect(patternsWithDynamic).toContain('**/AGENTS.md');
      expect(patternsWithoutDynamic).not.toContain('**/AGENTS.md');
    });
  });

  // 【補足】glob 操作用の除外は「コアのみ」と軽量。dist/ やバイナリは除外しないので、
  // Glob ツールでユーザーがそれらを明示的に探すことはできる。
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
      // 既定では包括的なパターンを含まないこと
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

  // 【補足】Config を渡した場合の挙動。Config は大きなクラスなので、必要なメソッドだけを持つ
  // オブジェクトを `as unknown as Config` で型を偽って渡している（Java の Mockito の部分モックに近い）。
  describe('with Config', () => {
    it('should use config custom excludes when available', () => {
      const mockConfig = {
        getCustomExcludes: vi.fn(() => ['**/config-exclude/**']),
        getCurrentContextFileName: vi.fn(() => 'AGENTS.md'),
      } as unknown as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getDefaultExcludePatterns();

      expect(patterns).toContain('**/config-exclude/**');
      expect(mockConfig.getCustomExcludes).toHaveBeenCalled();
    });

    it('should handle config without getCustomExcludes method', () => {
      const mockConfig = {
        getCurrentContextFileName: vi.fn(() => 'AGENTS.md'),
      } as unknown as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getDefaultExcludePatterns();

      // Should not throw and should include default patterns
      // 例外を投げず、既定のパターンを含むこと
      // 【補足】getCustomExcludes を持たない古い/簡易な Config でも動くための防御を確認している。
      expect(patterns).toContain('**/node_modules/**');
      expect(patterns.length).toBeGreaterThan(0);
    });

    it('should include config custom excludes in glob patterns', () => {
      const mockConfig = {
        getCustomExcludes: vi.fn(() => ['**/config-glob/**']),
        getCurrentContextFileName: vi.fn(() => 'AGENTS.md'),
      } as unknown as Config;

      const excluder = new FileExclusions(mockConfig);
      const patterns = excluder.getGlobExcludes();

      expect(patterns).toContain('**/node_modules/**');
      expect(patterns).toContain('**/.git/**');
      expect(patterns).toContain('**/config-glob/**');
    });

    // 【補足】コンテキストファイル名をセッション設定で 'CUSTOM.md' に変えた場合、除外対象も
    // 既定の AGENTS.md ではなく CUSTOM.md に追従すること。
    it('excludes the context filename this session configured, not the default', () => {
      const mockConfig = {
        getCurrentContextFileName: vi.fn(() => 'CUSTOM.md'),
      } as unknown as Config;

      const patterns = new FileExclusions(mockConfig).getDefaultExcludePatterns();

      expect(patterns).toContain('**/CUSTOM.md');
      expect(patterns).not.toContain('**/AGENTS.md');
    });
  });

  // 【補足】buildExcludePatterns は getDefaultExcludePatterns の別名（互換性のために残された API）。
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

// 【補足】BINARY_EXTENSIONS は除外パターンから自動生成される拡張子一覧。代表的な拡張子を含むこと、
// ソート済みであること、'{jpg,png}' のような未展開のブレース表記が混入していないことを検証する。
describe('BINARY_EXTENSIONS', () => {
  it.each([
    ['common binary file extensions', ['.exe', '.dll', '.jar', '.zip']],
    ['additional binary extensions', ['.dat', '.obj', '.wasm']],
    ['media file extensions', ['.pdf', '.png', '.jpg']],
  ])('should include %s', (_, extensions) => {
    extensions.forEach((ext) => {
      expect(BINARY_EXTENSIONS).toContain(ext);
    });
  });

  it('should be sorted', () => {
    const sortedExtensions = [...BINARY_EXTENSIONS].sort();
    expect(BINARY_EXTENSIONS).toEqual(sortedExtensions);
  });

  it('should not contain invalid extensions from brace patterns', () => {
    // If brace expansion was not handled correctly, we would see invalid extensions like '.{jpg,png}'
    // ブレース展開が正しく処理されていなければ、'.{jpg,png}' のような不正な拡張子が現れるはず
    const invalidExtensions = BINARY_EXTENSIONS.filter(
      (ext) => ext.includes('{') || ext.includes('}'),
    );
    expect(invalidExtensions).toHaveLength(0);
  });
});

// 【補足】extractExtensionsFromPatterns: '**/*.ext' 形式の glob から拡張子を抽出し、重複を除いて
// ソートして返す。複合拡張子（.tar.gz）は path.extname と同じく最後の部分（.gz）だけを取る。
// '**/*.gitignore' のようなドットファイルは '.gitignore' 全体が拡張子として扱われる。
describe('extractExtensionsFromPatterns', () => {
  it.each([
    [
      'simple extensions',
      ['**/*.exe', '**/*.jar', '**/*.zip'],
      ['.exe', '.jar', '.zip'],
    ],
    [
      'compound extensions',
      ['**/*.tar.gz', '**/*.min.js', '**/*.d.ts'],
      ['.gz', '.js', '.ts'],
    ],
    [
      'dotfiles',
      ['**/*.gitignore', '**/*.profile', '**/*.bashrc'],
      ['.bashrc', '.gitignore', '.profile'],
    ],
  ])('should extract %s', (_, patterns, expected) => {
    const result = extractExtensionsFromPatterns(patterns);
    expect(result).toEqual(expected);
  });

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
    // 空の拡張子は除外されるべき
    expect(result).toHaveLength(0);
  });

  // 【補足】'**/*.' 形式でないもの（アスタリスク無し・ドット無し・閉じていないブレース）は無視する。
  it('should ignore invalid patterns', () => {
    const patterns = ['no-asterisk.exe', '**/*no-dot', '**/*.{unclosed'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toHaveLength(0);
  });

  it('should remove duplicates and sort results', () => {
    const patterns = ['**/*.js', '**/*.{js,ts}', '**/*.ts'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toEqual(['.js', '.ts']);
  });

  it('should handle complex brace patterns with multiple extensions', () => {
    const patterns = ['**/*.{html,css,js,jsx,ts,tsx}'];
    const result = extractExtensionsFromPatterns(patterns);

    expect(result).toEqual(['.css', '.html', '.js', '.jsx', '.ts', '.tsx']);
  });

  it('should handle edge cases with path.extname', () => {
    const patterns = ['**/*.hidden.', '**/*.config.json'];
    const result = extractExtensionsFromPatterns(patterns);

    // Should handle edge cases properly (trailing dots are filtered out)
    // 境界ケースを正しく処理すること（末尾のドットだけのものは除外される）
    expect(result).toEqual(['.json']);
  });
});
