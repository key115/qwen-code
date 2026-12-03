/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Disallows relative imports between specified monorepo packages.
 *
 * 日本語
 * モノレポ（monorepo）内のパッケージ同士を相対パスで import することを禁止する。
 */

// 【補足】このファイルの役割: パッケージ境界をまたぐ相対 import
// （例: packages/cli/src/foo.ts から '../../core/src/bar.js'）を検出し、
// パッケージ名による import（'@qwen-code/qwen-code-core'）へ置き換えさせる独自 ESLint ルール。
// 相対パスでまたぐと、ビルド成果物（dist）や package.json の exports を経由しなくなり、
// 公開されていない内部ファイルに直接依存してしまうため禁止している。
// 【補足】ESLint の --fix に対応しており（meta.fixable）、修正時は import 文字列を
// パッケージ名に丸ごと置き換える（サブパスは失われるので、修正後に手直しが必要な場合がある）。
// 【推測】現在のリポジトリ直下 eslint.config.js ではこのルールは登録されておらず、
// 同等の検査は eslint-plugin-import の `import/no-relative-packages` が担っている。
// docs/design/9152-architecture-invariant-classification.md では両方が「ガード」として挙げられている。
'use strict';

import path from 'node:path';
import fs from 'node:fs';

/**
 * Finds the package name by searching for the nearest `package.json` file
 * in the directory hierarchy, starting from the given file's directory
 * and moving upwards until the specified root directory is reached.
 * It reads the `package.json` and extracts the `name` property.
 *
 * @requires module:path Node.js path module
 * @requires module:fs Node.js fs module
 *
 * @param {string} filePath - The path (absolute or relative) to a file within the potential package structure.
 * The search starts from the directory containing this file.
 * @param {string} root - The absolute path to the root directory of the project/monorepo.
 * The upward search stops when this directory is reached.
 * @returns {string | undefined | null} The value of the `name` field from the first `package.json` found.
 * Returns `undefined` if the `name` field doesn't exist in the found `package.json`.
 * Returns `null` if no `package.json` is found before reaching the `root` directory.
 * @throws {Error} Can throw an error if `fs.readFileSync` fails (e.g., permissions) or if `JSON.parse` fails on invalid JSON content.
 *
 * 日本語
 * 指定ファイルのディレクトリから上位へ向かって最も近い `package.json` を探し、
 * その `name` プロパティ（パッケージ名）を返す。指定したルートディレクトリに着いたら探索をやめる。
 * - filePath: パッケージ内のファイルのパス（絶対・相対どちらでも可）。探索はこのファイルのあるディレクトリから始まる。
 * - root: プロジェクト（モノレポ）ルートの絶対パス。ここに到達したら上方向の探索を止める。
 * - 戻り値: 最初に見つかった `package.json` の `name`。`name` が無ければ `undefined`、
 *   ルートに着くまで `package.json` が見つからなければ `null`。
 * - 例外: `fs.readFileSync` の失敗（権限など）や、不正な JSON による `JSON.parse` の失敗で例外が投げられうる。
 * 【補足】ルート直下の package.json は while 条件（currentDir !== root）により読まれないため、
 * モノレポ全体のルート package.json を誤って「パッケージ」とみなすことはない。
 * 【補足】import 文 1 つごとに同期ファイル I/O が発生するが、キャッシュはしていない。
 */
function findPackageName(filePath, root) {
  let currentDir = path.dirname(path.resolve(filePath));
  while (currentDir !== root) {
    const parentDir = path.dirname(currentDir);
    const packageJsonPath = path.join(currentDir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
      return pkg.name;
    }

    // Move up one level
    // 1 階層上へ移動する
    currentDir = parentDir;
    // Safety break if we somehow reached the root directly in the loop condition (less likely with path.resolve)
    // 念のための脱出条件: ファイルシステムの最上位（'/' など、dirname しても変わらない場所）に
    // 達したら抜ける（path.resolve を使っているので通常は起きにくい）。
    // 【補足】root が未指定（undefined）でも無限ループしないのはこの条件のおかげ。
    if (path.dirname(currentDir) === currentDir) break;
  }

  return null; // Not found within the expected structure （想定した構造の中で見つからなかった）
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow relative imports between packages.',
      category: 'Best Practices',
      recommended: 'error',
    },
    fixable: 'code',
    schema: [
      {
        type: 'object',
        properties: {
          root: {
            type: 'string',
            description:
              'Absolute path to the root of all relevant packages to consider.',
          },
        },
        required: ['root'],
        additionalProperties: false,
      },
    ],
    messages: {
      noRelativePathsForCrossPackageImport:
        "Relative import '{{importedPath}}' crosses package boundary from '{{importingPackage}}' to '{{importedPackage}}'. Use a direct package import ('{{importedPackage}}') instead.",
      relativeImportIsInvalidPackage:
        "Relative import '{{importedPath}}' does not reference a valid package. All source must be in a package directory.",
    },
  },

  // 【補足】ルールのオプション（eslint 設定で `['error', { root: '...' }]` のように渡す）から
  // モノレポのルートを受け取る。lint 対象ファイルの所属パッケージを最初に一度だけ求め、
  // 各 import 文ごとに import 先の所属パッケージと比較する。
  create(context) {
    const options = context.options[0] || {};
    const allPackagesRoot = options.root;

    const currentFilePath = context.filename;
    if (
      !currentFilePath ||
      currentFilePath === '<input>' ||
      currentFilePath === '<text>'
    ) {
      // Skip if filename is not available (e.g., linting raw text)
      // ファイル名がない場合（生のテキストを lint しているときなど）はスキップする
      return {};
    }

    const currentPackage = findPackageName(currentFilePath, allPackagesRoot);

    // If the current file isn't inside a package structure, don't apply the rule
    // 現在のファイルがパッケージ構造の中にないなら、このルールは適用しない
    if (!currentPackage) {
      return {};
    }

    return {
      ImportDeclaration(node) {
        const importingPackage = currentPackage;
        const importedPath = node.source.value;

        // Only interested in relative paths
        // 対象は相対パスだけ（パッケージ名や Node 組み込みモジュールの import は無視）
        if (
          !importedPath ||
          typeof importedPath !== 'string' ||
          !importedPath.startsWith('.')
        ) {
          return;
        }

        // Resolve the absolute path of the imported module
        // import 先モジュールの絶対パスを求める
        const absoluteImportPath = path.resolve(
          path.dirname(currentFilePath),
          importedPath,
        );

        // Find the package information for the imported file
        // import 先ファイルが属するパッケージを調べる
        const importedPackage = findPackageName(
          absoluteImportPath,
          allPackagesRoot,
        );

        // If the imported file isn't in a recognized package, report issue
        // import 先がどのパッケージにも属していなければ問題として報告する
        if (!importedPackage) {
          context.report({
            node: node.source,
            messageId: 'relativeImportIsInvalidPackage',
            data: { importedPath: importedPath },
          });
          return;
        }

        // The core check: Are the source and target packages different?
        // 本題のチェック: import 元と import 先のパッケージが異なるか？
        if (currentPackage !== importedPackage) {
          // We found a relative import crossing package boundaries
          // パッケージ境界をまたぐ相対 import を見つけた
          context.report({
            node: node.source, // Report the error on the source string literal （エラー位置は import 元の文字列リテラル）
            messageId: 'noRelativePathsForCrossPackageImport',
            data: {
              importedPath,
              importedPackage,
              importingPackage,
            },
            // 【補足】自動修正（--fix）: import 文字列をパッケージ名に置き換える。
            fix(fixer) {
              return fixer.replaceText(node.source, `'${importedPackage}'`);
            },
          });
        }
      },
    };
  },
};
