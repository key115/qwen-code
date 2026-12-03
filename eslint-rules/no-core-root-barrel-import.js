/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Prevents core production modules from importing the core root barrel.
 *
 * 日本語
 * core の本番コード（テスト以外）が、core のルート「バレル（barrel）」を import することを禁止する。
 *
 * 【補足】バレルとは、パッケージの index.ts のように多数のモジュールをまとめて再エクスポートする
 * 入口ファイルのこと。core 内部のファイルがこれを import すると、
 *   - core 全体が評価され、循環参照（circular import）や初期化順の問題を起こしやすい
 *   - テストで 1 ファイルを読み込むだけで core 全体がロードされ遅くなる
 * といった問題があるため、シンボルは「それを定義しているモジュール」から直接 import させる。
 */

// 【補足】このファイルの役割: 独自 ESLint ルール `architecture/no-core-root-barrel-import` の実装。
// - 登録先: リポジトリ直下の eslint.config.js（packages/core/src/**/*.{ts,tsx} に適用）。
// - CORE_BARREL_SPECIFIERS は eslint.config.js からも import され、cli 側で
//   core のパッケージルート import を制限する no-restricted-imports の設定にも流用される。
// - テスト: scripts/tests/no-core-root-barrel-import.test.js / no-core-root-barrel-config.test.js

import path from 'node:path';

const TEST_OR_FIXTURE_SEGMENTS = new Set(['__tests__', 'fixtures']);
const CORE_SRC_MARKER = 'packages/core/src/';

// 【補足】lint 対象ファイルが「packages/core/src/ 配下の本番コード」かを判定する。
// __tests__ や fixtures ディレクトリ内、*.test.ts / *.spec.tsx 等のテストファイルは false。
// '<input>' / '<text>' はファイル名なしで文字列を lint した場合に ESLint が使う仮の名前。
// Windows のパス区切り '\\' は '/' に揃えてから判定する。
function isCoreProductionFile(filename) {
  if (!filename || filename === '<input>' || filename === '<text>')
    return false;
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const start = normalized.lastIndexOf(CORE_SRC_MARKER);
  if (start < 0) return false;
  const relativePath = normalized.slice(start + CORE_SRC_MARKER.length);
  const segments = relativePath.split('/');
  return (
    !segments.some((segment) => TEST_OR_FIXTURE_SEGMENTS.has(segment)) &&
    !/\.(test|spec)\.[cm]?[jt]sx?$/.test(relativePath)
  );
}

const CORE_PACKAGE_SPECIFIER = '@qwen-code/qwen-code-core';
// The package exports map ("./*", "./src/*", "./dist/*") also exposes the root
// barrel through these self-reference subpaths.
// （訳）package.json の exports マップ（"./*", "./src/*", "./dist/*"）により、
// 以下の自己参照サブパスからもルートバレルに到達できてしまうため、まとめて禁止対象にする。
// 【補足】自己参照（self-reference）とは、パッケージ内のファイルが自分自身のパッケージ名
// （@qwen-code/qwen-code-core）で import すること。Node.js の ESM 解決で許可されている。
export const CORE_BARREL_SPECIFIERS = new Set([
  CORE_PACKAGE_SPECIFIER,
  `${CORE_PACKAGE_SPECIFIER}/index.js`,
  `${CORE_PACKAGE_SPECIFIER}/src/index.js`,
  `${CORE_PACKAGE_SPECIFIER}/src/index.ts`,
  `${CORE_PACKAGE_SPECIFIER}/dist/index.js`,
]);

// 【補足】import 先の文字列（importedPath）がルートバレルを指すかを判定する。
//   1. パッケージ名による指定（CORE_BARREL_SPECIFIERS）なら即 true。
//   2. './' や '../' で始まらない（他パッケージや Node 組み込み）なら false。
//   3. 相対パスなら、packages/core/src を基準にした相対位置に変換し、
//      src/index.(js|ts)、core 直下の index.(js|ts)、dist/index.js のいずれかなら true。
// 例: packages/core/src/tools/foo.ts から '../index.js' → 'index.js' となり報告対象。
function resolvesToCoreRootBarrel(filename, importedPath) {
  if (CORE_BARREL_SPECIFIERS.has(importedPath)) return true;
  if (!importedPath.startsWith('.')) return false;
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const sourceRoot = path.resolve(
    normalized.slice(
      0,
      normalized.lastIndexOf(CORE_SRC_MARKER) + CORE_SRC_MARKER.length,
    ),
  );
  const resolvedImport = path.resolve(path.dirname(filename), importedPath);
  const relativeToSource = path
    .relative(sourceRoot, resolvedImport)
    .replaceAll('\\', '/');
  return (
    relativeToSource === 'index.js' ||
    relativeToSource === 'index.ts' ||
    relativeToSource === '../index.js' ||
    relativeToSource === '../index.ts' ||
    relativeToSource === '../dist/index.js'
  );
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow core production modules from importing the core root barrel.',
    },
    schema: [],
    messages: {
      noCoreRootBarrelImport:
        'Core production modules must import symbols from their direct owner modules, not the core root barrel.',
    },
  },

  // 【補足】対象外のファイルでは空オブジェクトを返し、どの AST ノードも監視しない
  // （ESLint ルールで「このファイルには適用しない」を表す定番の書き方）。
  create(context) {
    const filename = context.filename;
    if (!isCoreProductionFile(filename)) {
      return {};
    }

    function reportIfBarrel(sourceNode, importedPath) {
      if (
        typeof importedPath === 'string' &&
        resolvesToCoreRootBarrel(filename, importedPath)
      ) {
        context.report({
          node: sourceNode,
          messageId: 'noCoreRootBarrelImport',
        });
      }
    }

    // 【補足】静的な import / export ... from / export * from の source 文字列を検査する。
    // `export const x = 1;` のように source を持たない export 宣言は node.source が null なので無視される。
    function checkSource(node) {
      if (node.source && typeof node.source.value === 'string') {
        reportIfBarrel(node.source, node.source.value);
      }
    }

    // 【補足】動的 import（`await import('...')`）を検査する。
    // 文字列リテラル、または埋め込み式（${...}）を含まないテンプレートリテラルのみ判定でき、
    // 変数を含む計算された指定子は静的に解決できないため見逃す（このルールでは報告しない）。
    function checkDynamicImport(node) {
      const source = node.source;
      if (source.type === 'Literal') {
        reportIfBarrel(source, source.value);
      } else if (
        source.type === 'TemplateLiteral' &&
        source.quasis.length === 1
      ) {
        reportIfBarrel(source, source.quasis[0].value.cooked);
      }
    }

    // Inline type imports (`type X = import('../index.js').X;`) parse as
    // TSImportType under typescript-eslint, not as ImportDeclaration.
    // （訳）インラインの型 import（`type X = import('../index.js').X;`）は、
    // typescript-eslint のパーサーでは ImportDeclaration ではなく TSImportType として解析される。
    // 【補足】そのため別のビジターを用意しないと、この書き方でバレルを参照しても検出できない。
    function checkTSImportType(node) {
      const argument = node.argument;
      if (
        argument &&
        argument.type === 'TSLiteralType' &&
        argument.literal &&
        typeof argument.literal.value === 'string'
      ) {
        reportIfBarrel(argument.literal, argument.literal.value);
      }
    }

    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ImportExpression: checkDynamicImport,
      TSImportType: checkTSImportType,
    };
  },
};
