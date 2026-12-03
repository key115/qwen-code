#!/usr/bin/env node
/**
 * Dependency-direction architecture check for the OpenTUI migration
 * (tracking QwenLM/qwen-code#8662).
 *
 * Rules:
 *   1. packages/core/src must stay framework-neutral — no imports of ink,
 *      react, solid, or @opentui/*, and nothing that reaches into
 *      packages/cli (relative paths or the cli package's own bare name).
 *   2. packages/cli/src/ui/model (framework-neutral streaming state) must
 *      not import react, solid, ink, or @opentui/* either, and must be
 *      self-contained — no relative import may resolve outside the
 *      directory, so no framework-dependent sibling can leak in through a
 *      relative path.
 *
 * Usage:  node scripts/check-tui-dep-direction.mjs
 * Exit 0 = all rules hold; exit 1 = violations found (or the scan itself
 * was incomplete — unlistable directories, skipped-directory names
 * (node_modules/dist/.git), and any symlink fail the gate instead of
 * silently shrinking it, whether the link sits inside a scanned tree or
 * in a rule root's own path, because a scan reached through a link can be
 * substituted by a commit while the path reads unchanged). Failures set
 * `process.exitCode` and let the process exit naturally so buffered
 * diagnostics are flushed to CI pipes.
 *
 * Detection parses each file with the TypeScript compiler (already a repo
 * devDependency) and walks ImportDeclaration / ExportDeclaration / dynamic
 * import() / require() / module.require() / require.main.require() / the
 * vi.mock family (mock/doMock/importActual/importMock) / import-type
 * (type X = import("...")) / import-equals (import x = require("...")) /
 * require.resolve() / import.meta.resolve() / ambient module declarations
 * (declare module "..."), accepting string literals and interpolation-free
 * template literals as specifiers, so comments, strings, regex literals
 * and interpolated templates cannot mask or fake an import.
 *
 * 日本語
 * OpenTUI 移行（QwenLM/qwen-code#8662 で追跡）のための、依存の向き（dependency direction）に関する
 * アーキテクチャ検査。
 *
 * ルール:
 *   1. packages/core/src はフレームワーク非依存を保つこと — ink, react, solid, @opentui/* を
 *      import せず、packages/cli に手を伸ばすもの（相対パスでも cli パッケージ自身の名前でも）も禁止。
 *   2. packages/cli/src/ui/model（フレームワーク非依存のストリーミング状態）も react, solid, ink,
 *      @opentui/* を import してはならず、さらに自己完結していること — どの相対 import も
 *      ディレクトリの外に解決されてはならない。これにより、フレームワーク依存の隣接ファイルが
 *      相対パス経由で紛れ込むのを防ぐ。
 *
 * 使い方:  node scripts/check-tui-dep-direction.mjs
 * 終了コード 0 = 全ルール成立。1 = 違反あり（または走査自体が不完全 — 一覧できないディレクトリ、
 * スキップ対象名のディレクトリ（node_modules/dist/.git）、そしてあらゆるシンボリックリンクは、
 * 黙って走査範囲を縮めるのではなくゲートを失敗させる。リンクが走査ツリーの中にあっても、
 * ルールのルート自体のパス上にあっても同じ。リンク経由の走査は、パスの見た目を変えないまま
 * コミットで中身を差し替えられるため）。失敗時は `process.exitCode` を設定してプロセスを自然終了させ、
 * バッファされた診断出力が CI のパイプへ確実に流れるようにする。
 *
 * 検出は各ファイルを TypeScript コンパイラ（既にリポジトリの devDependency）でパースし、
 * ImportDeclaration / ExportDeclaration / 動的 import() / require() / module.require() /
 * require.main.require() / vi.mock 系（mock/doMock/importActual/importMock）/ import 型
 * （type X = import("...")）/ import-equals（import x = require("...")）/ require.resolve() /
 * import.meta.resolve() / アンビエントモジュール宣言（declare module "..."）を辿る。指定子としては
 * 文字列リテラルと補間なしのテンプレートリテラルを受け付けるので、コメント・文字列・正規表現リテラル・
 * 補間付きテンプレートで import を隠したり偽装したりはできない。
 *
 * 【補足】`npm run check:tui-dep-direction`（package.json）で実行される。テストは
 * scripts/tests/check-tui-dep-direction.test.js で、末尾で export している関数を直接呼ぶ。
 * 正規表現ではなく AST（抽象構文木）で解析するのは、コメント内の `import 'react'` 等を誤検出しないため。
 */

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stdout } from 'node:process';
import ts from 'typescript';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_SRC = join(repoRoot, 'packages', 'core', 'src');
const UI_MODEL = join(repoRoot, 'packages', 'cli', 'src', 'ui', 'model');
const CLI_PACKAGE = join(repoRoot, 'packages', 'cli');
// The cli package's own bare name resolves through the workspace symlink,
// so `import ... from '@qwen-code/qwen-code'` in core is a core->cli reach
// even though it is neither a banned family nor a relative path. Read the
// real name instead of hardcoding it so a rename cannot decouple the two.
// 日本語: cli パッケージ自身のパッケージ名はワークスペースのシンボリックリンク経由で解決されるので、
// core 内の `import ... from '@qwen-code/qwen-code'` は、禁止フレームワークでも相対パスでもないのに
// core→cli への越境になる。名前をハードコードせず実際の package.json から読むことで、
// リネームされても両者がずれないようにしている。
const CLI_PACKAGE_NAME = JSON.parse(
  readFileSync(join(CLI_PACKAGE, 'package.json'), 'utf8'),
).name;

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
// vitest methods that load (or reconstruct) the named module for real —
// vi.mock registers a factory but still resolves the module path, and
// doMock/importActual/importMock load it outright.
// 日本語: 指定したモジュールを実際に読み込む（または再構築する）vitest のメソッド —
// vi.mock はファクトリを登録するだけだがモジュールパスの解決は行い、doMock/importActual/importMock は
// モジュールをそのまま読み込む。
const VI_MODULE_METHODS = new Set([
  'mock',
  'doMock',
  'importActual',
  'importMock',
]);

/**
 * Walk a directory tree collecting source files. A gate whose only product
 * is trust must not shrink silently: unlistable directories and
 * skipped-directory names (node_modules/dist/.git — none belong inside a
 * protected source root, and content hidden there would escape the scan)
 * are collected as diagnostics for the caller to fail on.
 *
 * Symlinks fail closed. `checkRule` resolves a file's relative imports from
 * the path the file was reached at, but a symlink's bytes live wherever the
 * link points — so resolution from the link's lexical path can report an
 * escape that physically stays in the root, or (worse) pass an import that
 * physically escapes. Neither direction is auditable link-by-link, and the
 * tree commits no symlinks, so any symlink is reported and fails the gate.
 * Because symlinks are never followed, traversal cannot cycle or leave the
 * root.
 *
 * 日本語
 * ディレクトリツリーを辿ってソースファイルを集める。「信頼」だけが成果物であるゲートは、
 * 黙って範囲を縮めてはならない: 一覧できないディレクトリや、スキップ対象名のディレクトリ
 * （node_modules/dist/.git — どれも保護対象のソースルート内にあるべきではなく、そこに隠れた
 * 内容は走査を逃れてしまう）は、呼び出し側が失敗にできるよう診断情報として集める。
 *
 * シンボリックリンクは「安全側に倒して失敗」（fail closed）させる。`checkRule` はファイルの
 * 相対 import を「そのファイルに到達したパス」から解決するが、リンクの中身はリンク先にある。
 * そのためリンクの字面上のパスから解決すると、物理的にはルート内に留まる import を「外に出た」と
 * 報告したり、（もっと悪いことに）物理的に外へ出る import を通してしまったりする。どちらの向きも
 * リンクごとに監査するのは現実的でなく、ツリーにはシンボリックリンクがコミットされていないので、
 * リンクはすべて報告してゲートを失敗させる。リンクを決して辿らないので、走査が循環したり
 * ルートの外に出たりすることもない。
 * 【補足】戻り値は { files, unreadableDirs, symlinks, skippedDirs }。files 以外は失敗理由の一覧。
 */
function listSourceFiles(root) {
  const files = [];
  const unreadableDirs = [];
  const symlinks = [];
  const skippedDirs = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      unreadableDirs.push(`${dir} (${error.message})`);
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(full);
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          skippedDirs.push(full);
        } else {
          walk(full);
        }
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
        files.push(full);
      }
    }
  };
  walk(root);
  return { files: files.sort(), unreadableDirs, symlinks, skippedDirs };
}

/**
 * Reject a symlinked rule root before walking it. `readdirSync` follows a
 * symlink transparently, so if the root — or any ancestor component between
 * `anchor` and it — is a link, a commit could substitute the protected scan
 * with a clean tree elsewhere while the configured path reads unchanged and
 * no in-tree symlink diagnostic fires. Every path component below the anchor
 * is lstat-checked and any symlink is returned as a gate failure. A missing
 * component stops the walk; `requirePopulatedRoot` reports the absent root.
 *
 * 日本語
 * シンボリックリンクになっているルールのルートを、走査前に拒否する。`readdirSync` はリンクを
 * 透過的に辿るので、ルート自体、または `anchor` からルートまでの途中のパス要素のどれかがリンクだと、
 * 設定上のパスは変わらず、ツリー内リンクの診断も出ないまま、コミットによって保護対象の走査を
 * 別の場所のきれいなツリーに差し替えられてしまう。anchor 以下の各パス要素を lstat で検査し
 * （lstat はリンクを辿らずリンク自体の情報を返す）、リンクがあればゲート失敗として返す。
 * 存在しない要素に当たったら走査を止める。ルートの欠落は `requirePopulatedRoot` が報告する。
 */
function symlinkedPathComponents(root, anchor = repoRoot) {
  const links = [];
  let current = anchor;
  for (const part of root.slice(anchor.length + 1).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break;
    }
    if (stats.isSymbolicLink()) {
      links.push(current);
    }
  }
  return links;
}

/**
 * Extract import specifiers via the TypeScript AST. Only statically
 * knowable specifiers are reportable: string literals and
 * interpolation-free template literals (which the runtime treats
 * identically as module names); computed or interpolated ones (e.g.
 * `import(variable)`) are skipped because no static specifier exists to
 * classify. Classified forms: import / export-from declarations, dynamic
 * `import()`, `require()` / `module.require()` / `require.main.require()`,
 * the `vi` module-loading family (`vi.mock` / `vi.doMock` /
 * `vi.importActual` / `vi.importMock`), import-type queries
 * (`type X = import("...").Y`), import-equals (`import x = require("...")`,
 * still a static framework reference), module-resolution probes
 * (`require.resolve("...")` / `import.meta.resolve("...")`, which name a
 * framework package even without loading it), and ambient module
 * declarations (`declare module "..."` couples a file's types to the named
 * module). Known limitation: aliasing the dynamic-import operator
 * (`const i = import; i("...")`) defeats detection — that is data-flow
 * obfuscation, visible in review.
 *
 * 日本語
 * TypeScript の AST から import 指定子を抽出する。報告できるのは静的に分かる指定子だけ:
 * 文字列リテラルと補間なしのテンプレートリテラル（実行時にはモジュール名として同一に扱われる）。
 * 計算値や補間付きのもの（例: `import(variable)`）は、分類すべき静的な指定子が存在しないのでスキップする。
 * 分類する形式: import / export-from 宣言、動的 `import()`、`require()` / `module.require()` /
 * `require.main.require()`、`vi` のモジュール読み込み系（`vi.mock` / `vi.doMock` /
 * `vi.importActual` / `vi.importMock`）、import 型クエリ（`type X = import("...").Y`）、
 * import-equals（`import x = require("...")`、これも静的なフレームワーク参照）、
 * モジュール解決の探り（`require.resolve("...")` / `import.meta.resolve("...")`、読み込まなくても
 * フレームワークのパッケージ名を名指ししている）、アンビエントモジュール宣言
 * （`declare module "..."` はファイルの型を指定モジュールに結び付ける）。
 * 既知の制限: 動的 import 演算子を別名にする（`const i = import; i("...")`）と検出できない —
 * これはデータフローによる難読化であり、レビューで見える。
 * 【補足】戻り値は { kind（形式名）, spec（指定子）, line（1 始まりの行番号）} の配列で、行番号順に並ぶ。
 * visit() は AST を再帰的に辿る訪問関数（Visitor パターン）で、ts.forEachChild で子ノードへ進む。
 */
function findImports(source, fileName = 'module.ts') {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes （各ノードに親参照を設定。getStart() 等で必要） */ true,
  );
  const found = [];

  const lineOf = (node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
    1;
  const record = (kind, node, specifier) => {
    found.push({ kind, spec: specifier, line: lineOf(node) });
  };

  // Specifiers a call/import can statically name: quoted literals plus
  // template literals without `${}` interpolation (isStringLiteral rejects
  // those, but they resolve to the same module name).
  // 日本語: 呼び出しや import が静的に名指しできる指定子: 引用符付きリテラルと、`${}` 補間のない
  // テンプレートリテラル（isStringLiteral はこれを弾くが、同じモジュール名に解決される）。
  const staticSpecifier = (node) =>
    node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : undefined;

  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record('import', node, node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record('export-from', node, node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      // `import x = require("...")` (also with an export modifier) still
      // names a module statically via its external module reference.
      // 日本語: `import x = require("...")`（export 修飾子付きも含む）も、外部モジュール参照を通じて
      // 静的にモジュールを名指ししている。
      const reference = node.moduleReference;
      const spec = ts.isExternalModuleReference(reference)
        ? staticSpecifier(reference.expression)
        : undefined;
      if (spec !== undefined) {
        record('import-equals', node, spec);
      }
    } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
      // `declare module "react" { ... }` — an ambient augmentation names a
      // module with no import node, so classify the literal name.
      // 日本語: `declare module "react" { ... }` — アンビエントな拡張（augmentation）は import ノードなしで
      // モジュールを名指しするので、リテラルの名前を分類対象にする。
      record('ambient-module', node, node.name.text);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      const spec = ts.isLiteralTypeNode(argument)
        ? staticSpecifier(argument.literal)
        : undefined;
      if (spec !== undefined) {
        record('import-type', node, spec);
      }
      // 【補足】関数呼び出し形式の分類: import(...) / require(...) / X.method(...) の形を見分け、
      // 呼び出し先（callee）とメソッド名の組み合わせで種類を決める。
    } else if (ts.isCallExpression(node)) {
      const spec = staticSpecifier(node.arguments[0]);
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        spec !== undefined
      ) {
        record('dynamic-import', node, spec);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        spec !== undefined
      ) {
        record('require', node, spec);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        spec !== undefined
      ) {
        const callee = node.expression.expression;
        const method = node.expression.name.text;
        if (ts.isIdentifier(callee)) {
          if (callee.text === 'require' && method === 'resolve') {
            record('require.resolve', node, spec);
          } else if (callee.text === 'module' && method === 'require') {
            record('module.require', node, spec);
          } else if (callee.text === 'vi' && VI_MODULE_METHODS.has(method)) {
            record(`vi.${method}`, node, spec);
          }
        } else if (
          ts.isMetaProperty(callee) &&
          callee.keywordToken === ts.SyntaxKind.ImportKeyword &&
          method === 'resolve'
        ) {
          record('import.meta.resolve', node, spec);
        } else if (
          method === 'require' &&
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === 'main' &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'require'
        ) {
          record('require.main.require', node, spec);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found.sort((a, b) => a.line - b.line);
}

/**
 * Classify a specifier into a banned framework family, treating each
 * framework as its whole ecosystem (ink/react/solid prefixes and scoped
 * ecosystem packages), matching how the migration isolates renderers.
 *
 * 日本語
 * 指定子を禁止フレームワークの系統に分類する。各フレームワークはエコシステム全体として扱う
 * （ink/react/solid の接頭辞と、スコープ付きのエコシステムパッケージ）。これは移行作業が
 * レンダラーを隔離する方法に合わせている。該当しなければ null を返す。
 * 【補足】例: 'react-dom' → 'react'、'ink-spinner' → 'ink'、'@opentui/core' → '@opentui'。
 */
function bannedFamily(spec) {
  if (
    spec === 'ink' ||
    spec.startsWith('ink/') ||
    spec.startsWith('ink-') ||
    spec.startsWith('@inkjs/')
  ) {
    return 'ink';
  }
  if (
    spec === 'react' ||
    spec.startsWith('react/') ||
    spec.startsWith('react-') ||
    spec.startsWith('@react-')
  ) {
    return 'react';
  }
  if (
    spec === 'solid-js' ||
    spec.startsWith('solid-js/') ||
    spec.startsWith('solid-') ||
    spec.startsWith('@solidjs/') ||
    spec.startsWith('@solid-') ||
    spec.startsWith('@solid/')
  ) {
    return 'solid';
  }
  if (spec.startsWith('@opentui/') || spec === '@opentui') {
    return '@opentui';
  }
  return null;
}

// 【補足】1 つのルール（対象ルートと有効な規則の組）を検査する。
// rules のフラグ: noFramework = 禁止フレームワークの import 禁止、noRelativeIntoCli = packages/cli への
// 越境禁止（パッケージ名・相対パスの両方）、selfContained = 相対 import がルート外に出ることを禁止。
// enumeration を渡せば事前に列挙済みのファイル一覧を使い、無ければここで列挙する。
function checkRule({ label, root, rules, enumeration }) {
  const { files, unreadableDirs, symlinks, skippedDirs } =
    enumeration ?? listSourceFiles(root);
  let specifiers = 0;
  const violations = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const imp of findImports(source, file)) {
      specifiers++;
      // Paths are reported relative to the rule root, not the repo root:
      // slicing by repoRoot corrupts any root outside the checkout, which
      // is how the unit tests exercise this function.
      // 日本語: パスはリポジトリルートではなくルールのルートからの相対で報告する。repoRoot で切り出すと
      // チェックアウト外にあるルート（単体テストはこの関数をそうやって検査する）のパスが壊れるため。
      const rel = `${file.slice(root.length + 1)}:${imp.line}`;
      if (rules.noFramework) {
        const family = bannedFamily(imp.spec);
        if (family) {
          violations.push(
            `  ${rel}  ${imp.kind} '${imp.spec}'` +
              `  (${family} import in framework-neutral code)`,
          );
        }
      }
      if (
        rules.noRelativeIntoCli &&
        (imp.spec === CLI_PACKAGE_NAME ||
          imp.spec.startsWith(CLI_PACKAGE_NAME + '/'))
      ) {
        // The cli package's own bare name resolves through the workspace
        // symlink, so naming it is a reach into packages/cli even though
        // the specifier is neither relative nor a banned framework family.
        // 日本語: cli パッケージ自身の名前はワークスペースのシンボリックリンク経由で解決されるので、
        // 指定子が相対パスでも禁止フレームワークでもなくても、その名前を書くことは packages/cli への越境になる。
        violations.push(
          `  ${rel}  ${imp.kind} '${imp.spec}'` +
            `  (bare import reaches into packages/cli)`,
        );
      }
      if (imp.spec.startsWith('.')) {
        const resolved = resolve(dirname(file), imp.spec);
        if (
          rules.noRelativeIntoCli &&
          (resolved === CLI_PACKAGE || resolved.startsWith(CLI_PACKAGE + sep))
        ) {
          violations.push(
            `  ${rel}  ${imp.kind} '${imp.spec}'` +
              `  (relative import reaches into packages/cli)`,
          );
        }
        if (
          rules.selfContained &&
          resolved !== root &&
          !resolved.startsWith(root + sep)
        ) {
          violations.push(
            `  ${rel}  ${imp.kind} '${imp.spec}'` +
              `  (relative import escapes the framework-neutral directory)`,
          );
        }
      }
    }
  }

  return {
    label,
    scanned: files.length,
    specifiers,
    violations,
    unreadableDirs,
    symlinks,
    skippedDirs,
  };
}

function printRule(result) {
  stdout.write(`[rule] ${result.label}\n`);
  stdout.write(
    `  scanned ${result.scanned} files, ${result.specifiers} import specifiers\n`,
  );
  if (result.violations.length === 0) {
    stdout.write('  OK: no violations\n');
  } else {
    for (const violation of result.violations) {
      stdout.write(`${violation}\n`);
    }
  }
  stdout.write('\n');
}

// 【補足】ルートを列挙し、ソースファイルが 1 つも無ければ（パス誤り・移動など）エラーにして null を返す。
// 空のルートで「違反なし」と合格してしまうのを防ぐ。
function requirePopulatedRoot(root, label) {
  const enumeration = listSourceFiles(root);
  if (enumeration.files.length === 0) {
    stdout.write(`error: ${label} (${root}) not found or has no source files`);
    stdout.write('\n');
    // Set the exit code and unwind instead of process.exit: exit() does not
    // flush stdout buffered on a pipe, which would drop this very message —
    // the one a failing gate most needs to show.
    // 日本語: process.exit ではなく終了コードを設定して呼び出し元へ戻る。exit() はパイプにバッファされた
    // stdout を flush しないので、失敗したゲートが最も表示すべきこのメッセージ自体が失われてしまうため。
    process.exitCode = 1;
    return null;
  }
  return enumeration;
}

function main() {
  // Validate the rule-root paths before enumerating: a symlinked root or
  // ancestor redirects everything the walk reads, so reject the path before
  // trusting the scan — otherwise files outside the rule root are parsed
  // before the link is diagnosed, and an empty external target reports "no
  // source files" instead of the redirected root.
  // 日本語: 列挙の前にルールのルートのパスを検証する。ルートやその祖先がリンクだと走査で読むもの
  // すべてが別の場所に向くので、走査を信頼する前にそのパスを拒否する。そうしないと、リンクを
  // 診断する前にルール外のファイルをパースしてしまい、リンク先が空なら「リンクされたルート」ではなく
  // 「ソースファイルがない」と報告してしまう。
  for (const root of [CORE_SRC, UI_MODEL]) {
    for (const link of symlinkedPathComponents(root)) {
      stdout.write(`error: symlink in rule root path: ${link}\n`);
      process.exitCode = 1;
      return;
    }
  }

  // Enumerate once per rule root so diagnostics (unlistable directories,
  // symlinks) are attributed to the same rule block as the scan.
  // 日本語: ルールのルートごとに 1 回だけ列挙し、診断情報（一覧できないディレクトリ、シンボリックリンク）が
  // 走査結果と同じルールのブロックに表示されるようにする。
  const coreEnumeration = requirePopulatedRoot(CORE_SRC, 'packages/core/src');
  if (!coreEnumeration) return;
  const uiModelEnumeration = requirePopulatedRoot(
    UI_MODEL,
    'packages/cli/src/ui/model',
  );
  if (!uiModelEnumeration) return;

  stdout.write(
    'TUI dependency-direction check (OpenTUI migration Phase 0)\n\n',
  );

  // 【補足】2 つのルールを実行: core は「フレームワーク禁止＋cli への越境禁止」、
  // ui/model は「フレームワーク禁止＋ディレクトリ内で自己完結」。
  // `failed ||= x` は `failed = failed || x` の短縮形（論理 OR 代入）。
  let failed = false;
  const results = [
    checkRule({
      label: 'packages/core/src — framework-neutral business core',
      root: CORE_SRC,
      rules: { noFramework: true, noRelativeIntoCli: true },
      enumeration: coreEnumeration,
    }),
    checkRule({
      label: 'packages/cli/src/ui/model — framework-neutral streaming state',
      root: UI_MODEL,
      rules: { noFramework: true, selfContained: true },
      enumeration: uiModelEnumeration,
    }),
  ];
  for (const result of results) {
    printRule(result);
    failed ||= result.violations.length > 0;
    for (const dir of result.unreadableDirs) {
      stdout.write(`error: could not list directory: ${dir}\n`);
      failed = true;
    }
    for (const link of result.symlinks) {
      stdout.write(`error: symlink in scanned tree (not followed): ${link}\n`);
      failed = true;
    }
    for (const dir of result.skippedDirs) {
      stdout.write(`error: skippable directory inside scanned tree: ${dir}\n`);
      failed = true;
    }
  }

  if (failed) {
    stdout.write('FAIL — dependency-direction violations found.\n');
    process.exitCode = 1;
    return;
  }
  stdout.write('PASS — dependency direction holds.\n');
}

// 【補足】テスト（scripts/tests/check-tui-dep-direction.test.js）から使うための export。
export {
  bannedFamily,
  checkRule,
  findImports,
  listSourceFiles,
  symlinkedPathComponents,
};

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
