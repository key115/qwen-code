/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 独自 ESLint ルール `architecture/no-utils-upward-import` の実装。
// packages/cli/src/utils/ から上位のドメインディレクトリへの import を禁止する。
// - 登録先: リポジトリ直下の eslint.config.js（packages/cli/src/utils/**/*.{ts,tsx} に適用）。
// - テスト: scripts/tests/no-utils-upward-import.test.js / no-utils-upward-import-config.test.js
// - core 側の同種ルールは eslint-rules/no-core-utils-upward-import.js。
//   こちらは cli 用で、インライン型指定子や計算された動的 import まで厳しく扱う点が異なる。

import path from 'node:path';

/**
 * `packages/cli/src/utils/` is the leaf layer that every other directory
 * imports. It must not import back up into a domain directory (`config/`,
 * `ui/`, `i18n/`, `nonInteractive/`, `commands/`, `serve/`,
 * `acp-integration/`, ...): that is the dependency-direction invariant
 * tracked in #9146.
 *
 * The only permitted "upward" references are the type-only constructs that
 * are genuinely erased at compile time: statement-level `import type`,
 * `export type ... from`, and TS `import('...').T` type queries. Inline type
 * specifiers (`import { type X } from` / `export { type X } from`) are
 * reported instead: under this repo's `verbatimModuleSyntax`, tsc keeps the
 * declaration and emits `import {} from` / `export {} from`, a runtime edge
 * that still evaluates the target module. Everything else (value imports,
 * value re-exports, dynamic `import()`) is reported too: a literal or
 * single-segment template source is checked against its resolved path. CLI
 * baseUrl specifiers rooted at `src/` are resolved from `packages/cli/` and
 * checked the same way. A
 * computed source (a multi-segment template or a `+` concatenation) whose
 * statically known prefix is local is reported fail-closed, because
 * interpolation can contribute a `../` step no static check can rule out. A
 * computed source with no statically known local prefix is dropped, the same
 * boundary applied to package and builtin specifiers. The two remaining
 * instances (`Settings` in `modelConfigUtils.ts`, `CommandContext` in
 * `sessionPaths.ts`) are this irreducible type-level coupling.
 *
 * 日本語
 * `packages/cli/src/utils/` は、他のすべてのディレクトリから import される葉（leaf）の層である。
 * ここからドメインディレクトリ（`config/`, `ui/`, `i18n/`, `nonInteractive/`, `commands/`,
 * `serve/`, `acp-integration/` など）へ逆向きに import してはならない。
 * これが #9146 で管理している「依存の向き」の不変条件（invariant）である。
 *
 * 唯一許される「上向き」参照は、コンパイル時に本当に消える型専用の構文だけ:
 * 文レベルの `import type`、`export type ... from`、TS の `import('...').T` 型クエリ。
 * インラインの型指定子（`import { type X } from` / `export { type X } from`）は報告対象になる。
 * このリポジトリは `verbatimModuleSyntax` を使っているため、tsc は宣言そのものを残し
 * `import {} from` / `export {} from` を出力する。これは import 先モジュールを評価する
 * 実行時の依存辺（edge）になってしまう。
 * それ以外（値の import、値の再エクスポート、動的 `import()`）も報告する:
 * 文字列リテラルまたは単一セグメントのテンプレートの指定子は、解決後のパスで判定する。
 * `src/` から始まる CLI の baseUrl 指定子は `packages/cli/` を基準に解決し、同様に判定する。
 * 計算された指定子（複数セグメントのテンプレートや `+` による連結）で、静的に分かる先頭部分が
 * ローカル（相対パス等）を指すものは、安全側に倒して（fail-closed）報告する。
 * 埋め込み部分が `../` を加える可能性を静的チェックでは否定できないからである。
 * 静的に分かるローカルな先頭部分がない計算された指定子は無視する。
 * これはパッケージ指定子や組み込みモジュール指定子に適用しているのと同じ境界線である。
 * 残っている 2 件（`modelConfigUtils.ts` の `Settings`、`sessionPaths.ts` の `CommandContext`）は、
 * これ以上減らせない型レベルの結合である。
 *
 * 【補足】verbatimModuleSyntax とは、import/export 文を書いたとおりに JavaScript へ出力させる
 * TypeScript の設定。`import type` は丸ごと消えるが、`import { type X }` は `import {}` として残り、
 * 実行時にモジュールが読み込まれる（副作用や循環 import の原因になる）。
 */

const CLI_PACKAGE_MARKER = 'packages/cli/';
const CLI_UTILS_MARKER = `${CLI_PACKAGE_MARKER}src/utils/`;
const TEST_OR_FIXTURE_SEGMENTS = new Set(['__tests__', 'fixtures']);

// 【補足】lint 対象が packages/cli/src/utils/ 配下の本番ファイルかを判定する。
// *.test.* / *.spec.* と、__tests__・fixtures ディレクトリ内は除外する。
function isCliUtilsProductionFile(filename) {
  if (!filename || filename === '<input>' || filename === '<text>') {
    return false;
  }
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const start = normalized.lastIndexOf(CLI_UTILS_MARKER);
  if (start < 0) {
    return false;
  }
  const relativePath = normalized.slice(start + CLI_UTILS_MARKER.length);
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(relativePath)) {
    return false;
  }
  return !relativePath.split('/').some((s) => TEST_OR_FIXTURE_SEGMENTS.has(s));
}

// 【補足】import 先が utils/ の外に出るか（escape するか）を判定する。
// - 'src/' で始まる指定子は tsconfig の baseUrl 指定とみなし、packages/cli/ を基準に解決する。
// - それ以外（相対パス）は lint 対象ファイルのディレクトリを基準に解決する。
// utils/ からの相対パスが '..' で始まれば utils の外。
// 例: utils/foo.ts から '../config/settings.js' → '../config/settings.js' なので true。
function escapesUtils(filename, importedPath) {
  const normalized = path.normalize(filename).replaceAll('\\', '/');
  const markerStart = normalized.lastIndexOf(CLI_UTILS_MARKER);
  const utilsRoot = normalized.slice(0, markerStart + CLI_UTILS_MARKER.length);
  const cliRoot = normalized.slice(0, markerStart + CLI_PACKAGE_MARKER.length);
  const resolved = path.resolve(
    importedPath.startsWith('src/') ? cliRoot : path.dirname(filename),
    importedPath,
  );
  return path
    .relative(utilsRoot, resolved)
    .replaceAll('\\', '/')
    .startsWith('..');
}

/**
 * The statically known leading characters of a computed dynamic-import
 * source: the first quasi of a template literal, the string literal itself,
 * or the leftmost operand of a `+` concatenation. Anything else (a bare
 * identifier, a call, an empty first quasi) has no statically known prefix.
 *
 * 日本語
 * 計算された動的 import の指定子のうち、静的に分かる先頭部分を返す:
 * テンプレートリテラルの最初の固定文字列部分（quasi）、文字列リテラルそのもの、
 * または `+` 連結の最も左のオペランド。それ以外（単独の識別子、関数呼び出し、
 * 最初の quasi が空のもの）は静的に分かる先頭部分を持たない。
 * 【補足】例: `./plugins/${name}.js` → './plugins/'、'../' + x → '../'、getPath() → null。
 * 空の quasi の場合は '' が返り、呼び出し側の判定で「ローカルではない」と扱われる。
 */
function knownDynamicPrefix(node) {
  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? node.value : null;
  }
  if (node.type === 'TemplateLiteral') {
    return node.quasis[0].value.cooked;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return knownDynamicPrefix(node.left);
  }
  return null;
}

/** Whether a known prefix spells a relative specifier (`./`, `../`, `.`, `..`). （既知の先頭部分が相対指定子を表しているか） */
function isRelativePrefix(prefix) {
  return (
    prefix === '.' ||
    prefix === '..' ||
    prefix.startsWith('./') ||
    prefix.startsWith('../')
  );
}

// 【補足】'src/' から始まる指定子は packages/cli の tsconfig baseUrl によるローカル import とみなす。
function isCliBaseUrlPrefix(prefix) {
  return prefix.startsWith('src/');
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'packages/cli/src/utils must not import outside utils/ (leaf-layer dependency direction).',
    },
    messages: {
      noUtilsUpwardImport:
        'packages/cli/src/utils must not import outside utils/. ' +
        'Invert the dependency (pass the value in) or move the module to the ' +
        'domain directory that owns it (#9146).',
      noUtilsUnprovableDynamicImport:
        'packages/cli/src/utils cannot statically prove this computed ' +
        'dynamic import() stays inside utils/ — interpolation can ' +
        'contribute a `../` step. Resolve the target through a literal or ' +
        'single-segment template source, or pass the module in (#9146).',
    },
  },
  create(context) {
    const { filename } = context;
    if (!isCliUtilsProductionFile(filename)) {
      return {};
    }

    // 【補足】ローカル指定子（相対パスか 'src/' 始まり）で、かつ utils/ の外を指すときだけ報告する。
    // パッケージ名（'@qwen-code/...'）や Node 組み込み（'node:fs'）はここで素通りする。
    const reportIfEscaping = (sourceNode, importedPath) => {
      if (
        typeof importedPath === 'string' &&
        (importedPath.startsWith('.') || isCliBaseUrlPrefix(importedPath)) &&
        escapesUtils(filename, importedPath)
      ) {
        context.report({ node: sourceNode, messageId: 'noUtilsUpwardImport' });
      }
    };

    const checkStatic = (node) => {
      // Statement-level type-only imports (`import type`, `export type ...
      // from`) are erased at compile time and cannot create a runtime cycle.
      // Inline type specifiers (`import { type X } from ...`) are NOT exempt:
      // under this repo's `verbatimModuleSyntax`, tsc keeps the declaration
      // and emits `import {} from ...` / `export {} from ...`, a runtime edge
      // that evaluates the target module — so they are reported like value
      // imports.
      //
      // 日本語
      // 文レベルの型専用 import（`import type`, `export type ... from`）はコンパイル時に消えるので
      // 実行時の循環を生まない。インライン型指定子（`import { type X } from ...`）は例外にしない。
      // このリポジトリの `verbatimModuleSyntax` の下では tsc が宣言を残して
      // `import {} from ...` / `export {} from ...` を出力し、import 先モジュールを評価する
      // 実行時の依存辺になるため、値の import と同様に報告する。
      // 【補足】source を持たない `export const x = ...` は source?.value が undefined となり、
      // reportIfEscaping の typeof チェックで無視される。
      if (node.importKind === 'type' || node.exportKind === 'type') {
        return;
      }
      reportIfEscaping(node.source, node.source?.value);
    };

    const checkDynamic = (node) => {
      const { source } = node;
      if (source.type === 'Literal') {
        reportIfEscaping(source, source.value);
        return;
      }
      if (source.type === 'TemplateLiteral' && source.quasis.length === 1) {
        reportIfEscaping(source, source.quasis[0].value.cooked);
        return;
      }
      // Computed sources — multi-segment templates and `+` concatenations —
      // fail closed when their statically known prefix is relative:
      // interpolation can contribute a `../` step, so no static check can
      // prove the import stays inside utils/ (a leading `../` cannot be
      // undone by interpolation at all). A computed source with no known
      // local prefix — a bare identifier or a package-like prefix — is
      // dropped, the same boundary applied to package and builtin static
      // specifiers. CLI baseUrl sources rooted at `src/` are local too.
      //
      // 日本語
      // 計算された指定子（複数セグメントのテンプレートや `+` 連結）は、静的に分かる先頭部分が
      // 相対パスなら安全側に倒して報告する。埋め込み部分が `../` を加えうるので、
      // utils/ 内に留まることを静的には証明できない（先頭の `../` は埋め込みで打ち消せない）。
      // ローカルな先頭部分が分からないもの（単独の識別子やパッケージ風の先頭部分）は無視する。
      // これは静的なパッケージ指定子・組み込みモジュール指定子に適用しているのと同じ境界線。
      // `src/` から始まる CLI の baseUrl 指定子もローカルとして扱う。
      const prefix = knownDynamicPrefix(source);
      if (
        typeof prefix === 'string' &&
        (isRelativePrefix(prefix) || isCliBaseUrlPrefix(prefix))
      ) {
        context.report({
          node: source,
          messageId: 'noUtilsUnprovableDynamicImport',
        });
      }
    };

    return {
      ImportDeclaration: checkStatic,
      ExportNamedDeclaration: checkStatic,
      ExportAllDeclaration: checkStatic,
      ImportExpression: checkDynamic,
      // TSImportType (`import('../config/x').T`) is type-only by definition, so
      // it is intentionally not reported.
      // （訳）TSImportType（`import('../config/x').T`）は定義上型専用なので、意図的に報告しない。
    };
  },
};
