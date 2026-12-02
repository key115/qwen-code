/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイル探索・読み込み系ツール（glob、grep、read_many_files など）が
// 共通で使う「除外する glob パターン」の定義と、それらを組み立てる FileExclusions クラス。
// - FileExclusions は packages/core/src/config/config.ts の Config コンストラクタで生成され、
//   Config.getFileExclusions() 経由で packages/core/src/tools/grep.ts などから使われる。
// - BINARY_EXTENSIONS は ./fileUtils.ts でバイナリファイル判定に使われる。
// - ここでの除外は .gitignore／.qwenignore による除外（./gitIgnoreParser.ts 等）とは別の、固定の既定値。
import path from 'node:path';
import type { Config } from '../config/config.js';
import { getAllMemoryFilenames } from './memory-constants.js';

/**
 * Common ignore patterns used across multiple tools for basic exclusions.
 * These are the most commonly ignored directories in development projects.
 *
 * 日本語
 * 複数のツールで基本的な除外に使う共通の無視パターン。
 * 開発プロジェクトで最もよく無視されるディレクトリ群。
 * 【補足】`**` は任意の深さのディレクトリにマッチする glob の記法。
 */
export const COMMON_IGNORE_PATTERNS: string[] = [
  '**/node_modules/**',
  '**/.git/**',
  '**/bower_components/**',
  '**/.svn/**',
  '**/.hg/**',
];

/**
 * Binary file extension patterns that are typically excluded from text processing.
 * （テキスト処理から通常除外されるバイナリファイルの拡張子パターン）
 */
export const BINARY_FILE_PATTERNS: string[] = [
  '**/*.bin',
  '**/*.exe',
  '**/*.dll',
  '**/*.so',
  '**/*.dylib',
  '**/*.class',
  '**/*.jar',
  '**/*.war',
  '**/*.zip',
  '**/*.tar',
  '**/*.gz',
  '**/*.bz2',
  '**/*.rar',
  '**/*.7z',
  '**/*.doc',
  '**/*.docx',
  '**/*.xls',
  '**/*.xlsx',
  '**/*.ppt',
  '**/*.pptx',
  '**/*.odt',
  '**/*.ods',
  '**/*.odp',
];

/**
 * Media file patterns that require special handling in tools like read-many-files.
 * These files can be processed as inlineData when explicitly requested.
 *
 * 日本語
 * read-many-files のようなツールで特別な扱いが必要なメディアファイルのパターン。
 * 明示的に要求された場合、これらのファイルは inlineData（Base64 で LLM に渡すデータ）として処理できる。
 */
export const MEDIA_FILE_PATTERNS: string[] = [
  '**/*.pdf',
  '**/*.png',
  '**/*.jpg',
  '**/*.jpeg',
  '**/*.gif',
  '**/*.webp',
  '**/*.bmp',
  '**/*.svg',
];

/**
 * Common directory patterns that are typically ignored in development projects.
 * （開発プロジェクトで通常無視される、共通のディレクトリパターン。IDE 設定やビルド成果物など）
 */
export const COMMON_DIRECTORY_EXCLUDES: string[] = [
  '**/.vscode/**',
  '**/.idea/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/__pycache__/**',
];

/**
 * Python-specific patterns.
 * （Python 固有のパターン。コンパイル済みバイトコード）
 */
export const PYTHON_EXCLUDES: string[] = ['**/*.pyc', '**/*.pyo'];

/**
 * System and environment file patterns.
 * （システムファイルと環境ファイルのパターン）
 * 【補足】.env は API キーなどの秘密情報を含みがちなので、既定で読み込み対象から外している。
 */
export const SYSTEM_FILE_EXCLUDES: string[] = ['**/.DS_Store', '**/.env'];

/**
 * Comprehensive file exclusion patterns combining all common ignore patterns.
 * These patterns are compatible with glob ignore patterns.
 * Note: Media files (PDF, images) are not excluded here as they need special handling in read-many-files.
 *
 * 日本語
 * すべての共通無視パターンを組み合わせた、包括的なファイル除外パターン。
 * glob の ignore パターンと互換性がある。
 * 注意: メディアファイル（PDF、画像）は read-many-files で特別な扱いが必要なので、ここでは除外しない。
 * 【補足】`...配列` はスプレッド構文で、複数の配列を 1 つに連結している。
 */
export const DEFAULT_FILE_EXCLUDES: string[] = [
  ...COMMON_IGNORE_PATTERNS,
  ...COMMON_DIRECTORY_EXCLUDES,
  ...BINARY_FILE_PATTERNS,
  ...PYTHON_EXCLUDES,
  ...SYSTEM_FILE_EXCLUDES,
];

/**
 * Options for configuring file exclusion patterns.
 * （ファイル除外パターンを構成するためのオプション）
 */
export interface ExcludeOptions {
  /**
   * Whether to include default exclusion patterns. Defaults to true.
   * （既定の除外パターンを含めるか。既定値は true）
   */
  includeDefaults?: boolean;

  /**
   * Additional custom patterns from configuration.
   * （設定から与えられる追加のカスタムパターン）
   */
  customPatterns?: string[];

  /**
   * Additional patterns provided at runtime (e.g., from CLI arguments).
   * （実行時に与えられる追加パターン（例: CLI の引数から））
   */
  runtimePatterns?: string[];

  /**
   * Whether to include dynamic patterns like configured context filenames. Defaults to true.
   * （設定されたコンテキストファイル名（QWEN.md 等のメモリファイル）のような動的パターンを含めるか。既定値は true）
   */
  includeDynamicPatterns?: boolean;
}

/**
 * Centralized file exclusion utility that provides configurable and extensible
 * file exclusion patterns for different tools and use cases.
 *
 * 日本語
 * ツールや用途ごとに、設定可能で拡張可能なファイル除外パターンを提供する、一元化されたユーティリティ。
 * 【補足】`constructor(private config?: Config)` は「パラメータプロパティ」という TypeScript の構文で、
 * 引数の宣言と同時に private フィールド config を定義・代入する（Java でフィールド宣言 + this.config = config を書くのと同じ）。
 */
export class FileExclusions {
  constructor(private config?: Config) {}

  /**
   * Gets core ignore patterns for basic file operations like glob.
   * These are the minimal essential patterns that should almost always be excluded.
   *
   * 日本語
   * glob のような基本的なファイル操作向けのコアな無視パターンを取得する。
   * ほぼ常に除外すべき、最小限の必須パターン。
   * 【補足】呼び出し側が配列を変更しても元の定数に影響しないよう、コピーを返す。
   */
  getCoreIgnorePatterns(): string[] {
    return [...COMMON_IGNORE_PATTERNS];
  }

  /**
   * Gets comprehensive default exclusion patterns for operations like read-many-files.
   * Includes all standard exclusions: directories, binary files, system files, etc.
   *
   * 日本語
   * read-many-files のような操作向けの、包括的な既定の除外パターンを取得する。
   * 標準的な除外（ディレクトリ、バイナリファイル、システムファイルなど）をすべて含む。
   * 【補足】組み立て順: 既定パターン → 動的パターン（メモリファイル名）→ Config のカスタム除外 →
   * 引数の customPatterns → runtimePatterns。分割代入（destructuring）で既定値を与えている。
   */
  getDefaultExcludePatterns(options: ExcludeOptions = {}): string[] {
    const {
      includeDefaults = true,
      customPatterns = [],
      runtimePatterns = [],
      includeDynamicPatterns = true,
    } = options;

    const patterns: string[] = [];

    // Add base defaults if requested
    // 要求されていれば基本の既定パターンを加える
    if (includeDefaults) {
      patterns.push(...DEFAULT_FILE_EXCLUDES);
    }

    // Add dynamic patterns (like context filenames)
    // 動的パターン（コンテキストファイル名など）を加える
    if (includeDynamicPatterns) {
      for (const filename of getAllMemoryFilenames()) {
        patterns.push(`**/${filename}`);
      }
    }

    // Add custom patterns from configuration
    // TODO: getCustomExcludes method needs to be implemented in Config interface
    //
    // 日本語
    // 設定からのカスタムパターンを加える
    // TODO: Config インターフェースに getCustomExcludes メソッドを実装する必要がある
    // 【注意: 実装との差異】Config.getCustomExcludes() は packages/core/src/config/config.ts に既に存在する
    // （ただし中身は空配列を返す仮実装）。`?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し。
    if (this.config) {
      const configCustomExcludes = this.config.getCustomExcludes?.() ?? [];
      patterns.push(...configCustomExcludes);
    }

    // Add user-provided custom patterns
    // 呼び出し側が与えたカスタムパターンを加える
    patterns.push(...customPatterns);

    // Add runtime patterns (e.g., from CLI)
    // 実行時パターン（例: CLI から）を加える
    patterns.push(...runtimePatterns);

    return patterns;
  }

  /**
   * Gets exclude patterns for read-many-files tool with legacy compatibility.
   * This maintains the same behavior as the previous getDefaultExcludes() function.
   *
   * 日本語
   * 旧来の互換性を保った、read-many-files ツール用の除外パターンを取得する。
   * 以前の getDefaultExcludes() 関数と同じ挙動を維持する。
   */
  getReadManyFilesExcludes(additionalExcludes: string[] = []): string[] {
    return this.getDefaultExcludePatterns({
      includeDefaults: true,
      runtimePatterns: additionalExcludes,
      includeDynamicPatterns: true,
    });
  }

  /**
   * Gets exclude patterns for glob tool operations.
   * Uses core patterns by default but can be extended with additional patterns.
   *
   * 日本語
   * glob ツールの操作用の除外パターンを取得する。
   * 既定ではコアパターンを使うが、追加パターンで拡張できる。
   * 【補足】packages/core/src/tools/grep.ts から呼ばれる。
   */
  getGlobExcludes(additionalExcludes: string[] = []): string[] {
    const corePatterns = this.getCoreIgnorePatterns();

    // Add any custom patterns from config if available
    // TODO: getCustomExcludes method needs to be implemented in Config interface
    //
    // 日本語
    // 設定にカスタムパターンがあれば加える
    // TODO: Config インターフェースに getCustomExcludes メソッドを実装する必要がある
    // 【注意: 実装との差異】上と同じく、Config.getCustomExcludes() は既に（仮実装として）存在する。
    const configPatterns = this.config?.getCustomExcludes?.() ?? [];

    return [...corePatterns, ...configPatterns, ...additionalExcludes];
  }

  /**
   * Builds exclude patterns with full customization options.
   * This is the most flexible method for advanced use cases.
   *
   * 日本語
   * あらゆるカスタマイズオプションで除外パターンを構築する。
   * 高度な用途向けの、最も柔軟なメソッド。
   */
  buildExcludePatterns(options: ExcludeOptions): string[] {
    return this.getDefaultExcludePatterns(options);
  }
}

/**
 * Extracts file extensions from glob patterns.
 * Converts patterns like glob/*.exe to .exe
 * Handles brace expansion like glob/*.{js,ts} to .js and .ts
 *
 * 日本語
 * glob パターンからファイル拡張子を取り出す。
 * glob/*.exe のようなパターンを .exe に変換する。
 * glob/*.{js,ts} のようなブレース展開を .js と .ts に展開して扱う。
 * 【補足】結果は Set で重複を除き、ソートした配列で返す。
 */
export function extractExtensionsFromPatterns(patterns: string[]): string[] {
  const extensions = new Set(
    patterns
      .filter((pattern) => pattern.includes('*.'))
      .flatMap((pattern) => {
        const extPart = pattern.substring(pattern.lastIndexOf('*.') + 1);
        // Handle brace expansion e.g. `**/*.{jpg,png}`
        // ブレース展開を扱う（例: `**/*.{jpg,png}`）
        if (extPart.startsWith('.{') && extPart.endsWith('}')) {
          const inner = extPart.slice(2, -1); // get 'jpg,png' （'jpg,png' の部分を取り出す）
          return inner
            .split(',')
            .map((ext) => `.${ext.trim()}`)
            .filter((ext) => ext !== '.');
        }
        // Handle simple/compound/dotfile extensions
        // 単純な拡張子／複合拡張子／ドットファイルの拡張子を扱う
        if (
          extPart.startsWith('.') &&
          !extPart.includes('/') &&
          !extPart.includes('{') &&
          !extPart.includes('}')
        ) {
          // Using path.extname on a dummy file handles various cases like
          // '.tar.gz' -> '.gz' and '.profile' -> '.profile' correctly.
          // ダミーのファイル名に path.extname を使うと、'.tar.gz' -> '.gz' や
          // '.profile' -> '.profile' のような様々なケースを正しく扱える。
          const extracted = path.extname(`dummy${extPart}`);
          // If extname returns empty (e.g. for '.'), use the original part.
          // Then filter out empty or '.' results and invalid double dot patterns.
          // extname が空を返したら（例: '.' の場合）元の部分を使う。
          // その後、空や '.' の結果、不正な二重ドットのパターンを除外する。
          const result = extracted || extPart;
          return result && result !== '.' && !result.substring(1).includes('.')
            ? [result]
            : [];
        }
        return [];
      }),
  );
  return Array.from(extensions).sort();
}

/**
 * Binary file extensions extracted from BINARY_FILE_PATTERNS for quick lookup.
 * Additional extensions not covered by the patterns are included for completeness.
 *
 * 日本語
 * 素早く参照するために BINARY_FILE_PATTERNS から取り出したバイナリファイルの拡張子。
 * 網羅性のため、パターンに含まれない拡張子も追加している。
 * 【補足】メディアや Python のバイトコードの拡張子も含む。./fileUtils.ts のバイナリ判定で使われる。
 */
export const BINARY_EXTENSIONS: string[] = [
  ...extractExtensionsFromPatterns([
    ...BINARY_FILE_PATTERNS,
    ...MEDIA_FILE_PATTERNS,
    ...PYTHON_EXCLUDES,
  ]),
  // Additional binary extensions not in the main patterns
  // 主パターンに含まれない追加のバイナリ拡張子
  '.obj',
  '.o',
  '.a',
  '.lib',
  '.wasm',
].sort();
