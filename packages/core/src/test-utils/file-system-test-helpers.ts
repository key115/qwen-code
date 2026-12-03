/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用に一時ディレクトリを作り、オブジェクトで宣言したファイル構造を
// 実ディスク上に展開するヘルパー（createTmpDir / cleanupTmpDir）。
// ファイル検索・読み込み系のテスト（例: packages/core/src/tools/ 配下や packages/cli の @ 補完テスト）で、
// 「このファイル構成のワークスペース」を手早く用意するために使う。test-utils/index.ts から再エクスポートされる。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * Defines the structure of a virtual file system to be created for testing.
 * Keys are file or directory names, and values can be:
 * - A string: The content of a file.
 * - A `FileSystemStructure` object: Represents a subdirectory with its own structure.
 * - An array of strings or `FileSystemStructure` objects: Represents a directory
 *   where strings are empty files and objects are subdirectories.
 *
 * 日本語
 * テスト用に作成する仮想ファイルシステムの構造を定義する型。
 * キーはファイル名またはディレクトリ名で、値は次のいずれか:
 * - 文字列: ファイルの中身。
 * - `FileSystemStructure` オブジェクト: 独自の構造を持つサブディレクトリ。
 * - 文字列または `FileSystemStructure` の配列: ディレクトリ。文字列は空ファイル、オブジェクトはサブディレクトリを表す。
 * 【補足】`[name: string]: ...` はインデックスシグネチャ（Java の Map<String, ...> に近い）。
 * `|` はユニオン型で「いずれかの型」を意味する。型が自分自身を参照する再帰型になっている。
 * 下の例 1 は単純なファイルとディレクトリ、例 2 は配列内の空ファイルと入れ子ディレクトリ。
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
 * @param dir The base directory where the structure will be created.
 * @param structure The `FileSystemStructure` defining the files and directories.
 *
 * 日本語
 * 渡された `FileSystemStructure` に従って、ファイルとディレクトリを再帰的に作成する。
 * dir は構造を作る基準ディレクトリ、structure は作成するファイル／ディレクトリの定義。
 * 【補足】値の型で分岐する: 文字列→ファイル書き込み、配列→ディレクトリ作成後に要素ごとに空ファイル or 再帰、
 * オブジェクト→ディレクトリ作成後に再帰。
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
          await create(newPath, item as FileSystemStructure);
        }
      }
    } else if (typeof content === 'object' && content !== null) {
      await fs.mkdir(newPath, { recursive: true });
      await create(newPath, content as FileSystemStructure);
    }
  }
}

/**
 * Creates a temporary directory and populates it with a given file system structure.
 * @param structure The `FileSystemStructure` to create within the temporary directory.
 * @returns A promise that resolves to the absolute path of the created temporary directory.
 *
 * 日本語
 * 一時ディレクトリを作成し、指定したファイル構造で中身を埋める。
 * 戻り値は作成した一時ディレクトリの絶対パスで resolve される Promise。
 * 【補足】fs.mkdtemp は OS の一時ディレクトリ配下に、接頭辞＋ランダム文字列の一意な名前でディレクトリを作る。
 * 接頭辞 'gemini-cli-test-' は元になった Gemini CLI の名残。テスト後は cleanupTmpDir() で削除すること。
 */
export async function createTmpDir(
  structure: FileSystemStructure,
): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-cli-test-'));
  await create(tmpDir, structure);
  return tmpDir;
}

/**
 * Cleans up (deletes) a temporary directory and its contents.
 * @param dir The absolute path to the temporary directory to clean up.
 *
 * 日本語
 * 一時ディレクトリとその中身を削除（クリーンアップ）する。dir は削除対象の絶対パス。
 * 【補足】force: true なので、ディレクトリが既に無くてもエラーにならない（afterEach で安全に呼べる）。
 */
export async function cleanupTmpDir(dir: string) {
  await fs.rm(dir, { recursive: true, force: true });
}
