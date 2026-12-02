/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import ts from 'typescript';
import { readModFile } from './discovery.js';
import { MOD_MAX_BYTES, type ModSource } from './types.js';

// 【補足】このファイルの役割: Mod のソース（エントリファイルと、そこから相対 import される全ファイル）を
// 読み込み、TypeScript/JSX を JavaScript に変換（transpile）して、モジュール名 → JS ソースの表と
// import の解決表を作る。QuickJS（mod-worker.ts の Realm.load()）はこの表だけを使ってモジュールを
// 読み込むため、Mod はプラグインディレクトリ外のファイルや npm パッケージを import できない。
// 呼び出し元: packages/core/src/mods/mod-worker.ts の Realm.load()（ワーカースレッド内で実行）。
// セキュリティ上の制約:
//   - import は相対パスの静的 import のみ。動的 import()・require()・import = require は禁止。
//   - ファイル読み取りは discovery.ts の readModFile()（ルート外・シンボリックリンクを拒否）経由。
//   - ファイル数 64、1 ファイル MOD_MAX_BYTES、合計 1 MiB（変換前後とも）の上限。

// Claude Code's order, which is also the order an extensionless import tries.
// Claude Code と同じ順序。拡張子なしの import を解決するときに試す順序でもある。
const suffixes = ['.ts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts'];
// JSX compiles against the `h` and `Fragment` globals, with the classic
// runtime, as Claude Code compiles it.
// JSX は、Claude Code と同様にクラシックランタイム（classic runtime）で、グローバルの `h` と
// `Fragment` を使う形にコンパイルする（例: <Box/> → h(Box, null)）。
const jsx = {
  jsx: ts.JsxEmit.React,
  jsxFactory: 'h',
  jsxFragmentFactory: 'Fragment',
};
const maxGraphBytes = 1024 * 1024;

// 【補足】importer（import しているファイル）からの相対指定 specifier を、実在するファイルに解決する。
// 手順:
//   1. "./" "../" で始まる（または "." ".." そのもの）指定以外、およびバックスラッシュを含む指定は拒否。
//   2. "." や "./" のようなディレクトリ指定は index を補う。
//   3. 拡張子付きなら許可リスト（suffixes）にあるか確認。".js" → ".ts"/".tsx" のような
//      TypeScript 慣習の置き換え候補も追加（TS では import に .js と書いて .ts を指すのが一般的）。
//   4. 拡張子を順に付けた候補、ディレクトリ配下の index.* 候補を追加し、先頭から読み取りを試す。
//      「存在しない / ディレクトリ」系のエラー（ENOENT/ENOTDIR/EISDIR）なら次の候補へ、それ以外は即失敗。
async function resolveImport(
  root: string,
  importer: string,
  specifier: string,
) {
  if (!/^(?:\.{1,2}\/|\.{1,2}$)/.test(specifier) || specifier.includes('\\')) {
    throw new Error(
      'Mod imports must be relative static JavaScript or TypeScript imports.',
    );
  }
  const target = path.resolve(
    path.dirname(importer),
    specifier,
    /^\.{1,2}\/?$/.test(specifier) ? 'index' : '',
  );
  const extension = path.extname(target);
  if (extension && !suffixes.includes(extension)) {
    throw new Error('Unsupported Mod import extension.');
  }
  const replacements: Record<string, string[]> = {
    '.js': ['.ts', '.tsx'],
    '.jsx': ['.tsx'],
    '.mjs': ['.mts'],
    '.cjs': ['.cts'],
  };
  const candidates = [target];
  for (const replacement of replacements[extension] ?? [])
    candidates.push(target.slice(0, -extension.length) + replacement);
  for (const suffix of suffixes)
    candidates.push(target + suffix, path.join(target, 'index' + suffix));
  for (const candidate of candidates) {
    try {
      const file = await readModFile(root, candidate);
      if (!suffixes.includes(path.extname(candidate)))
        throw new Error('Unsupported Mod import extension.');
      return file;
    } catch (error) {
      if (
        !['ENOENT', 'ENOTDIR', 'EISDIR'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error;
    }
  }
  throw new Error(`Mod import not found: ${specifier}.`);
}

// 【補足】エントリから深さ優先で import グラフをたどってコンパイルする。戻り値:
//   modules: ファイルの実パス → 変換後の JS ソース
//   imports: ファイルの実パス → (import 指定文字列 → 解決先の実パス)
// 各ファイルについて visit() が次を行う:
//   1. サイズ・ファイル数の上限チェック
//   2. 拡張子から TS/TSX/JSX かを判定し、構文木を作って check() で禁止構文を検査
//   3. TS/TSX/JSX なら ts.transpileModule() で ES2022 の ESM に変換（型チェックはせず構文エラーのみ報告）
//   4. 変換後の JS も再度 check()（変換で require などが生成されていないことの確認）
//   5. import/export 文の from 指定を resolveImport() で解決し、再帰的に visit()
export async function compileModModules(input: ModSource) {
  const modules = new Map<string, string>();
  const imports = new Map<string, Map<string, string>>();
  let inputBytes = 0;
  let outputBytes = 0;
  async function visit(entry: string, source: string): Promise<void> {
    if (modules.has(entry)) return;
    const bytes = Buffer.byteLength(source);
    inputBytes += bytes;
    if (
      bytes > MOD_MAX_BYTES ||
      inputBytes > maxGraphBytes ||
      modules.size >= 64
    ) {
      throw new Error('Mod source graph exceeds its file or byte limit.');
    }
    const kind = /\.[cm]?ts$/.test(entry)
      ? { file: 'mod.ts', script: ts.ScriptKind.TS, label: 'TypeScript' }
      : entry.endsWith('.tsx')
        ? { file: 'mod.tsx', script: ts.ScriptKind.TSX, label: 'TypeScript' }
        : entry.endsWith('.jsx')
          ? { file: 'mod.jsx', script: ts.ScriptKind.JSX, label: 'JSX' }
          : undefined;
    const syntax = ts.createSourceFile(
      kind?.file ?? 'mod.js',
      source,
      ts.ScriptTarget.ES2022,
      true,
      kind?.script ?? ts.ScriptKind.JS,
    );
    // 【補足】構文木を再帰的に走査し、禁止構文を見つけたら例外を投げる:
    //   - `import x = require(...)`（型専用を除く）、`import(...)`（動的 import）、`require(...)`
    //   - エントリ以外のモジュールでのトップレベル await（関数本体・引数の外にある await / for await）
    // inFunction は「関数の本体または引数の中にいるか」を子へ伝えるフラグ。
    function check(node: ts.Node, inFunction = false): void {
      if (
        (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) ||
        (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === 'require')))
      ) {
        throw new Error(
          'Dynamic import and require are not supported in Mods.',
        );
      }
      if (
        entry !== input.entry &&
        !inFunction &&
        (ts.isAwaitExpression(node) ||
          (ts.isForOfStatement(node) && node.awaitModifier))
      ) {
        throw new Error(
          'Top-level await in imported Mod modules is not supported.',
        );
      }
      ts.forEachChild(node, (child) => {
        const functionBody =
          ts.isFunctionLike(node) &&
          (ts.isParameter(child) || ('body' in node && node.body === child));
        check(child, inFunction || functionBody);
      });
    }
    check(syntax);
    // 【補足】.js/.mjs/.cjs（kind が undefined）は変換せずそのまま使う。
    let output = source;
    if (kind) {
      const compiled = ts.transpileModule(source, {
        fileName: kind.file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          isolatedModules: true,
          ...(kind.script === ts.ScriptKind.TS ? {} : jsx),
        },
        reportDiagnostics: true,
      });
      const error = compiled.diagnostics?.find(
        (item) => item.category === ts.DiagnosticCategory.Error,
      );
      if (error) {
        const at =
          error.file && error.start !== undefined
            ? error.file.getLineAndCharacterOfPosition(error.start)
            : undefined;
        throw new Error(
          `Invalid Mod ${kind.label}: ${path.basename(entry)}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}${at ? ` (line ${at.line + 1}, column ${at.character + 1})` : ''}.`,
        );
      }
      output = compiled.outputText;
    }
    outputBytes += Buffer.byteLength(output);
    if (outputBytes > maxGraphBytes)
      throw new Error('Compiled Mod graph exceeds the 1 MiB limit.');
    modules.set(entry, output);
    const edges = new Map<string, string>();
    imports.set(entry, edges);
    const emitted = ts.createSourceFile(
      'mod.js',
      output,
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.JS,
    );
    check(emitted);
    // 【補足】`import ... from 'x'` と `export ... from 'x'` の両方が依存先になる。
    // 型専用 import は transpile 時に除去されているので、ここでは実行時の依存だけをたどる。
    for (const statement of emitted.statements) {
      if (
        !ts.isImportDeclaration(statement) &&
        !ts.isExportDeclaration(statement)
      )
        continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier) continue;
      if (!ts.isStringLiteral(specifier))
        throw new Error('Invalid Mod static import.');
      const resolved = await resolveImport(input.root, entry, specifier.text);
      edges.set(specifier.text, resolved.entry);
      await visit(resolved.entry, resolved.source);
    }
  }
  await visit(input.entry, input.source);
  return { modules, imports };
}
