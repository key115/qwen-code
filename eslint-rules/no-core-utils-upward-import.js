/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Disallows runtime (value) imports from `packages/core/src/utils/`
 * production modules into modules outside the utils/ directory. Type-only
 * imports are permitted because they are erased at compile time and therefore
 * introduce no runtime upward dependency.
 *
 * The goal is a leaf utils/ layer: every runtime dependency of a utils module
 * must be a sibling utils module (or an external/npm package). A small
 * allowlist carries the deferred inversions that cannot be leafed without a
 * larger refactor (`Storage` and `getTraceContext` are stateful and live
 * behind `debugLogger`).
 *
 * 日本語
 * `packages/core/src/utils/` 配下の本番モジュールが、utils/ の外にあるモジュールから
 * 実行時の値（value）を import することを禁止する。型だけの import（type-only import）は
 * コンパイル時に消える（erase される）ため、実行時の「上向き」依存を生まないので許可する。
 *
 * 目的は utils/ を「葉（leaf）」の層に保つこと。utils モジュールの実行時依存は、
 * 同じ utils 内のモジュールか外部（npm）パッケージだけでなければならない。
 * ただし大きなリファクタリングなしには解消できない依存の逆転がいくつか残っており、
 * それらは小さな許可リスト（allowlist）で例外扱いにしている
 * （`Storage` と `getTraceContext` は状態を持ち、`debugLogger` の背後にあるため）。
 */

// 【補足】このファイルの役割: 独自 ESLint ルール `architecture/no-core-utils-upward-import` の実装。
// - 登録先: リポジトリ直下の eslint.config.js（packages/core/src/**/*.{ts,tsx} のブロックに
//   no-core-root-barrel-import と同居。ルール自身が utils/ の本番ファイルだけに絞り込む）。
// - テスト: scripts/tests/no-core-utils-upward-import.test.js（resolveExportTarget も直接テストされる）。
// 【補足】「上向き（upward）import」とは、下位層（utils）から上位層（config, tools, telemetry 等）への依存。
// これを許すと循環 import や、utils を使うだけで重いモジュールまで読み込まれる問題が起きる。
// 相対パス import だけでなく、`@qwen-code/qwen-code-core/...` という自己参照 import も
// package.json の exports を解決して実ファイル位置を求め、同じ基準で判定する。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';

const CORE_SRC_MARKER = 'packages/core/src/';
const UTILS_SRC_MARKER = 'packages/core/src/utils/';
const CORE_PACKAGE_SPECIFIER = '@qwen-code/qwen-code-core';
const CORE_PACKAGE_SRC_PREFIX = `${CORE_PACKAGE_SPECIFIER}/src/`;
const CORE_PACKAGE_DIST_PREFIX = `${CORE_PACKAGE_SPECIFIER}/dist/`;
const CORE_PACKAGE_SUBPATH_PREFIX = `${CORE_PACKAGE_SPECIFIER}/`;

// Resolve named self-reference subpaths from the package contract so this
// boundary cannot drift from packages/core/package.json.
// （訳）名前付きの自己参照サブパスは package.json の契約（exports）から解決する。
// こうすることで、この境界チェックが packages/core/package.json の内容とずれない。
// 【補足】ルールの読み込み時（モジュール評価時）に一度だけ同期的に読み込む。
// import.meta.url はこのファイル自身の URL（ESM で __dirname の代わりに使う）。
const CORE_PACKAGE_EXPORTS = JSON.parse(
  readFileSync(
    new URL('../packages/core/package.json', import.meta.url),
    'utf8',
  ),
).exports;

// Deferred inversions, keyed by the utils-relative importer. Targets are
// relative to packages/core/src and omit their extension. See the file header
// for why these are tolerated rather than moved.
// （訳）先送りにしている依存逆転の一覧。キーは utils/ からの相対パスで表した import 元ファイル。
// 値（import 先）は packages/core/src からの相対パスで、拡張子は付けない。
// 移動せずに許容している理由はファイル冒頭のコメントを参照。
// 【補足】例: utils/debugLogger.ts が config/storage と telemetry/trace-context を import するのは許可。
const ALLOWED_UPWARD_IMPORTS = new Map([
  ['debugLogger.ts', new Set(['config/storage', 'telemetry/trace-context'])],
]);

// 【補足】lint 対象が packages/core/src/utils/ 配下の本番ファイル（テスト以外）かを判定する。
function isUtilsProductionFile(filename) {
  if (!filename || filename === '<input>' || filename === '<text>') {
    return false;
  }
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const start = normalized.lastIndexOf(UTILS_SRC_MARKER);
  if (start < 0) return false;
  const relativePath = normalized.slice(start + UTILS_SRC_MARKER.length);
  return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(relativePath);
}

// 【補足】lint 対象ファイルのパスから packages/core/src ディレクトリの絶対パスを求める。
function coreSrcAbs(filename) {
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const start = normalized.lastIndexOf(CORE_SRC_MARKER);
  if (start < 0) return null;
  return path.resolve(normalized.slice(0, start + CORE_SRC_MARKER.length));
}

function stripExtension(rel) {
  return rel.replace(/\.(js|ts|tsx|mjs|cjs)$/, '');
}

// 【補足】exports の値は文字列（"./dist/src/foo.js"）か、条件付きオブジェクト
// （{ "import": "...", "types": "..." } など）のどちらか。後者なら ESM 用の import 条件を使う。
function exportTargetOf(entry) {
  return typeof entry === 'string' ? entry : entry?.import;
}

// Node resolves a subpath against `exports` by exact key first, then by
// pattern: among keys containing a single `*`, the one with the longest
// literal prefix wins; ties prefer the longer full key. What `*` captured is
// substituted into the target.
// The rule has to follow the same order, because `packages/core/package.json`
// carries a `./*` catch-all — without pattern matching every deep specifier
// misses the exact lookup, resolves fine at runtime, and is reported by
// nothing.
//
// 日本語
// Node.js はサブパスを exports に対してまず完全一致のキーで解決し、次にパターンで解決する。
// `*` を 1 つだけ含むキーのうち、`*` より前の固定部分（prefix）が最も長いものが勝ち、
// 同じ長さならキー全体が長いほうを優先する。`*` に一致した部分は解決先（target）の `*` に代入される。
// このルールも同じ順序に従う必要がある。`packages/core/package.json` には `./*` という
// 全受け（catch-all）エントリがあるため、パターン一致を実装しないと、深いパスの指定子は
// すべて完全一致に失敗し、実行時には問題なく解決されるのにどのルールにも報告されない、という抜け穴になる。
// 【補足】具体例: exportKey が './utils/foo.js' で exports に { "./*": "./dist/src/*" } があれば、
// `*` = 'utils/foo.js' となり './dist/src/utils/foo.js' を返す。一致しなければ null。
export function resolveExportTarget(
  exportKey,
  packageExports = CORE_PACKAGE_EXPORTS,
) {
  const exact = exportTargetOf(packageExports[exportKey]);
  if (typeof exact === 'string') return exact;

  let best = null;
  for (const [pattern, entry] of Object.entries(packageExports)) {
    const star = pattern.indexOf('*');
    if (star < 0 || pattern.indexOf('*', star + 1) >= 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!exportKey.startsWith(prefix)) continue;
    if (!exportKey.endsWith(suffix)) continue;
    if (exportKey.length < prefix.length + suffix.length) continue;
    if (
      best &&
      (best.prefix.length > prefix.length ||
        (best.prefix.length === prefix.length &&
          best.pattern.length >= pattern.length))
    ) {
      continue;
    }
    best = { pattern, prefix, suffix, entry };
  }
  if (!best) return null;

  const target = exportTargetOf(best.entry);
  if (typeof target !== 'string' || !target.includes('*')) return null;
  const captured = exportKey.slice(
    best.prefix.length,
    exportKey.length - best.suffix.length,
  );
  return target.replace('*', captured);
}

// 【補足】`@qwen-code/qwen-code-core/...` 形式の自己参照 import を、
// packages/core/src からの相対パスに変換する。core 以外の指定子なら null。
//   1. '.../src/xxx' → 'xxx'
//   2. '.../dist/xxx'（'dist/src/xxx' なら 'xxx'）→ src 相当のパス
//   3. それ以外のサブパス → package.json の exports で解決し、'./dist/src/' または './src/' を剥がす
function corePackageSourcePath(importedPath) {
  if (importedPath.startsWith(CORE_PACKAGE_SRC_PREFIX)) {
    return importedPath.slice(CORE_PACKAGE_SRC_PREFIX.length);
  }

  if (importedPath.startsWith(CORE_PACKAGE_DIST_PREFIX)) {
    const distRelative = importedPath.slice(CORE_PACKAGE_DIST_PREFIX.length);
    return distRelative.startsWith('src/')
      ? distRelative.slice('src/'.length)
      : distRelative;
  }

  if (!importedPath.startsWith(CORE_PACKAGE_SUBPATH_PREFIX)) {
    return null;
  }

  const exportKey = `./${importedPath.slice(CORE_PACKAGE_SUBPATH_PREFIX.length)}`;
  const exportTarget = resolveExportTarget(exportKey);
  if (typeof exportTarget !== 'string') {
    return null;
  }
  if (exportTarget.startsWith('./dist/src/')) {
    return exportTarget.slice('./dist/src/'.length);
  }
  if (exportTarget.startsWith('./src/')) {
    return exportTarget.slice('./src/'.length);
  }
  return null;
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow runtime upward imports from core utils modules.',
    },
    schema: [],
    messages: {
      noCoreUtilsUpwardImport:
        "Core utils module '{{file}}' imports runtime value '{{importedPath}}' from outside utils/. Move the value into utils/ (or re-export it from its owner module) so utils/ stays a leaf layer. Type-only imports are allowed.",
    },
  },

  create(context) {
    const filename = context.filename;
    if (!isUtilsProductionFile(filename)) {
      return {};
    }

    const srcRoot = coreSrcAbs(filename);
    if (!srcRoot) {
      return {};
    }
    const utilsRoot = path.join(srcRoot, 'utils');
    // 【補足】importer は utils/ から見た lint 対象ファイルの相対パス（例: 'debugLogger.ts'）。
    // ALLOWED_UPWARD_IMPORTS のキーと突き合わせるために使う。
    const importer = path
      .relative(utilsRoot, path.resolve(filename))
      .replaceAll('\\', '/');

    // 【補足】import 先を絶対パスに解決し、utils/ の外を指していれば報告する。
    // 処理の流れ:
    //   1. 相対パスならファイルの位置から、自己参照ならパッケージの src から絶対パスを求める
    //      （それ以外の外部パッケージや Node 組み込みは対象外として return）。
    //   2. packages/core/src の外を指すなら、別ルール（no-relative-cross-package-imports）に任せて無視。
    //   3. 許可リストに載っている組み合わせなら無視。
    //   4. utils/ の外なら報告する。
    function reportIfUpward(sourceNode, importedPath) {
      if (typeof importedPath !== 'string') {
        return;
      }
      let resolved;
      if (importedPath.startsWith('.')) {
        resolved = path.resolve(path.dirname(filename), importedPath);
      } else {
        const sourcePath = corePackageSourcePath(importedPath);
        if (!sourcePath) {
          return;
        }
        resolved = path.resolve(srcRoot, sourcePath);
      }

      // Leave cross-package relative imports to no-relative-cross-package-imports.
      // （訳）パッケージをまたぐ相対 import は no-relative-cross-package-imports ルールに任せる。
      const relToCore = path.relative(srcRoot, resolved).replaceAll('\\', '/');
      if (relToCore.startsWith('..') || path.isAbsolute(relToCore)) {
        return;
      }

      if (
        ALLOWED_UPWARD_IMPORTS.get(importer)?.has(stripExtension(relToCore))
      ) {
        return;
      }

      const relToUtils = path.relative(utilsRoot, resolved);
      if (relToUtils.startsWith('..') || path.isAbsolute(relToUtils)) {
        context.report({
          node: sourceNode,
          messageId: 'noCoreUtilsUpwardImport',
          data: {
            file: path.relative(utilsRoot, filename),
            importedPath,
          },
        });
      }
    }

    function checkSource(node) {
      if (node.source && typeof node.source.value === 'string') {
        reportIfUpward(node.source, node.source.value);
      }
    }

    // 【補足】動的 import（`import('...')`）は、文字列リテラルか埋め込み式なしの
    // テンプレートリテラルだけを判定する。計算された指定子は静的に解決できないので見逃す。
    function checkDynamicImport(node) {
      const source = node.source;
      if (source.type === 'Literal') {
        reportIfUpward(source, source.value);
      } else if (
        source.type === 'TemplateLiteral' &&
        source.quasis.length === 1
      ) {
        reportIfUpward(source, source.quasis[0].value.cooked);
      }
    }

    // 【補足】`import type ...` / `export type ... from` は importKind / exportKind が 'type' になり、
    // コンパイル後に消えるため検査を飛ばす。インライン型 import（TSImportType）も型専用なので
    // ビジターを登録していない。
    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        checkSource(node);
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === 'type') return;
        checkSource(node);
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === 'type') return;
        checkSource(node);
      },
      ImportExpression: checkDynamicImport,
    };
  },
};
