/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { BRAND_CLI_SLUG } from '../config/brand.js';

// 【補足】このファイルの役割: テスト用に一時ディレクトリを作り、オブジェクトで書いた構造どおりに
// ファイルとディレクトリを並べる／後片付けするヘルパー。index.ts から再公開され、
// ファイル系ツールや設定読み込みのテストで「実ディスク上の小さなプロジェクト」を用意するのに使う。

/**
 * Defines the structure of a virtual file system to be created for testing.
 * Keys are file or directory names, and values can be:
 * - A string: The content of a file.
 * - A `FileSystemStructure` object: Represents a subdirectory with its own structure.
 * - An array of strings or `FileSystemStructure` objects: Represents a directory
 *   where strings are empty files and objects are subdirectories.
 *
 * 日本語
 * テスト用に作る仮想ファイルシステムの構造を表す型。キーはファイル名またはディレクトリ名で、値は次のいずれか:
 * - 文字列: ファイルの中身。
 * - `FileSystemStructure` オブジェクト: 独自の構造を持つサブディレクトリ。
 * - 文字列または `FileSystemStructure` の配列: ディレクトリを表し、文字列は空ファイル、オブジェクトはサブディレクトリ。
 * 【補足】型の中で自分自身を参照する再帰型。Java なら Map<String, Object> で表すところを、型安全に書いている。
 *
 * @example
 * // Example 1: Simple files and directories
 * const structure1 = {
 *   'file1.txt': 'Hello, world!',
 *   'empty-dir': [],
 *   'src': {
 *     'main.js': '// Main application file',
 *     'utils.ts': '// Utility functions',
 *   },
 * };
 *
 * @example
 * // Example 2: Nested directories and empty files within an array
 * const structure2 = {
 *   'config.json': '{ "port": 3000 }',
 *   'data': [
 *     'users.csv',
 *     'products.json',
 *     {
 *       'logs': [
 *         'error.log',
 *         'access.log',
 *       ],
 *     },
 *   ],
 * };
 */
export type FileSystemStructure = {
  [name: string]:
    | string
    | FileSystemStructure
    | Array<string | FileSystemStructure>;
};

/**
 * Recursively creates files and directories based on the provided `FileSystemStructure`.
 *
 * 日本語
 * 与えられた `FileSystemStructure` に従って、ファイルとディレクトリを再帰的に作る。
 * 【補足】値の型で分岐する: 文字列 → ファイル書き込み、配列 → ディレクトリ作成後に要素ごとに処理、
 * オブジェクト → ディレクトリ作成後に再帰呼び出し。
 * @param dir The base directory where the structure will be created.（構造を作る起点ディレクトリ）
 * @param structure The `FileSystemStructure` defining the files and directories.（作成するファイルとディレクトリの定義）
 */
async function create(dir: string, structure: FileSystemStructure) {
  for (const [name, content] of Object.entries(structure)) {
    const newPath = path.join(dir, name);
    if (typeof content === 'string') {
      await fs.writeFile(newPath, content);
    } else if (Array.isArray(content)) {
      await fs.mkdir(newPath, { recursive: true });
      for (const item of content) {
        if (typeof item === 'string') {
          await fs.writeFile(path.join(newPath, item), '');
        } else {
          await create(newPath, item);
        }
      }
    } else if (typeof content === 'object' && content !== null) {
      await fs.mkdir(newPath, { recursive: true });
      await create(newPath, content);
    }
  }
}

/**
 * Creates a temporary directory and populates it with a given file system structure.
 *
 * 日本語
 * 一時ディレクトリを作り、指定されたファイルシステム構造で中身を埋める。
 * 【補足】mkdtemp は接頭辞の後ろにランダム文字列を付けた一意なディレクトリを OS の一時領域に作る
 * （例: /tmp/qwen-test-AbC123）。テスト後は cleanupTmpDir() で削除すること。
 * @param structure The `FileSystemStructure` to create within the temporary directory.（一時ディレクトリ内に作る構造）
 * @returns A promise that resolves to the absolute path of the created temporary directory.（作成した一時ディレクトリの絶対パスで resolve する Promise）
 */
export async function createTmpDir(
  structure: FileSystemStructure,
): Promise<string> {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `${BRAND_CLI_SLUG}-test-`),
  );
  await create(tmpDir, structure);
  return tmpDir;
}

/**
 * Cleans up (deletes) a temporary directory and its contents.
 *
 * 日本語
 * 一時ディレクトリを中身ごと削除（後片付け）する。
 * 【補足】force: true なので、既に存在しなくてもエラーにならない。
 * @param dir The absolute path to the temporary directory to clean up.（削除する一時ディレクトリの絶対パス）
 */
export async function cleanupTmpDir(dir: string) {
  await fs.rm(dir, { recursive: true, force: true });
}
