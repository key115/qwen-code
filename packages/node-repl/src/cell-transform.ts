/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type Parser from 'web-tree-sitter';
import { carriedReferenceEdits, carriedVarEdits } from './cell-bindings.js';
import type {
  NodeReplBindingDescriptor,
  NodeReplBindingKind,
} from './protocol.js';

// 【補足】このファイルの役割: node_repl の js ツールに渡された JavaScript（セル）を、永続 REPL として
// 実行できる ES モジュールのソースに変換する。kernel-manager.ts の exec() 内で prepareNodeReplCell() が呼ばれ、
// 結果（source / bindingExports / snapshotExportName）が子プロセスの runtime/kernel.mjs に送られて
// vm.SourceTextModule として評価される。
// 変換の要点:
// 1. tree-sitter（web-tree-sitter + JavaScript 文法 wasm）でセルを構文解析する。
// 2. 前のセルの束縛は特殊モジュール '@prev'（runtime/module-loader.mjs が提供）から参照オブジェクトとして受け取り、
//    cell-bindings.ts の編集で読み書きをその参照経由にする（セルをまたいで変数が共有される）。
// 3. トップレベルの各文の後に「スナップショット」代入を挿入し、途中でエラーになっても、そこまでに
//    確定した束縛の値を kernel.mjs が復元できるようにする。
// 4. await / for await を中断ガードで包み、キャンセル後に続きの処理が再開しないようにする。
// 5. 束縛の参照オブジェクトとスナップショットを export し、kernel.mjs が実行後に読み出す。

// 【補足】変換結果。source: 生成したモジュールのソース。bindingExports: 束縛名・種別と、
// その参照オブジェクトを公開する export 名の対応。snapshotExportName: スナップショット用 export 名。
export interface PreparedNodeReplCell {
  source: string;
  bindingExports: ReadonlyArray<{
    bindingName: string;
    bindingKind: NodeReplBindingKind;
    exportName: string;
  }>;
  snapshotExportName: string;
}

// 【補足】previousBindings: これまでのセルで定義された束縛の一覧。cellId: 生成する識別子の接尾辞に使う実行 ID。
export interface PrepareNodeReplCellOptions {
  previousBindings: readonly NodeReplBindingDescriptor[];
  cellId: string;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

// 【補足】異常に大きな入力・変換結果で CPU やメモリを使い果たさないための上限値（sanity limit）。
const MAX_CELL_SOURCE_CHARS = 4 * 1024 * 1024;
const MAX_CELL_BINDINGS = 10_000;
const MAX_BINDING_NAME_CHARS = 4 * 1024 * 1024;
const MAX_SNAPSHOT_ASSIGNMENTS = 200_000;
const MAX_TRANSFORMED_SOURCE_CHARS = 32 * 1024 * 1024;

/**
 * The runtime surface this tool itself provides to the model. A persisted
 * top-level binding with one of these names would shadow it for every later cell
 * in the session — and because the tool description instructs the model to call
 * `nodeRepl.write`, losing it silently breaks the model↔tool contract with no
 * way to recover except a reset. Such cells are rejected up front.
 *
 * Keep in sync with the `intrinsicObjectDefineProperties` call in
 * runtime/kernel.mjs.
 *
 * DELIBERATELY NOT LISTED: the standard JS/Web globals the context also exposes
 * (Buffer, URL, fetch, crypto, TextEncoder, structuredClone, performance, ...).
 * Shadowing those is ordinary JavaScript — `const Buffer = 42` makes `Buffer` a
 * number in plain Node too — and a persistent REPL sharing one scope across
 * cells is the documented model. Rejecting them would diverge from JS semantics
 * and remove legitimate capability, so they are allowed to be shadowed.
 *
 * 日本語
 * このツール自身がモデルに提供している実行時の API 群。これらと同じ名前のトップレベル束縛を
 * 永続化すると、そのセッションの以降のすべてのセルでそれが隠されてしまう。さらにツール説明は
 * モデルに `nodeRepl.write` を呼ぶよう指示しているので、それを失うとモデルとツール間の約束事が
 * 黙って壊れ、リセット以外に回復手段がなくなる。そのため、そうしたセルは最初に拒否する。
 *
 * runtime/kernel.mjs の `intrinsicObjectDefineProperties` 呼び出しと同期させること。
 *
 * 意図的に列挙していないもの: コンテキストが公開している標準の JS/Web グローバル
 * （Buffer、URL、fetch、crypto、TextEncoder、structuredClone、performance など）。
 * これらを隠すのは普通の JavaScript の挙動であり（`const Buffer = 42` とすれば素の Node でも
 * `Buffer` は数値になる）、セル間で 1 つのスコープを共有する永続 REPL はドキュメント化された動作である。
 * 拒否すると JS の意味論から外れ、正当な機能を奪うことになるので、隠すことを許可している。
 */
const RESERVED_GLOBAL_NAMES = new Set([
  'nodeRepl',
  'console',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
]);

// 【補足】パーサーはプロセス内で 1 つだけ遅延初期化して使い回す（wasm の読み込みが重いため）。
// 初期化失敗は parserInitError に記録し、以降の呼び出しは同じエラーで即失敗させる。
let parserInstance: Parser | null = null;
let parserInitPromise: Promise<void> | null = null;
let parserInitError: Error | null = null;

// 【補足】wasm バイナリを次の順で探して読み込む:
// 1. dynamicImport（バンドラーが `?binary` 指定のアセットとして埋め込んだ場合。【推測】esbuild でバンドルされた CLI 等）
// 2. packagedAssetUrls（npm 配布物の dist/runtime/ にコピーされたもの。build.mjs 参照）
// 3. node_modules から require.resolve で解決（開発時）
async function loadWasmBinary(
  dynamicImport: () => Promise<unknown>,
  fallbackSpecifier: string,
  packagedAssetUrls: readonly URL[] = [],
): Promise<Uint8Array> {
  try {
    const mod = await dynamicImport();
    const wasmBinary = (mod as { default?: unknown }).default;
    if (wasmBinary instanceof Uint8Array && wasmBinary.byteLength > 0) {
      return wasmBinary;
    }
  } catch {
    // Plain Node execution uses packaged assets or node_modules below.
    // バンドルされていない素の Node 実行では、下の同梱アセットか node_modules を使う。
  }

  for (const assetUrl of packagedAssetUrls) {
    try {
      const bytes = fs.readFileSync(fileURLToPath(assetUrl));
      if (bytes.byteLength > 0) return new Uint8Array(bytes);
    } catch {
      // Try the next package layout or development fallback.
      // 次のパッケージ配置、または開発用のフォールバックを試す。
    }
  }

  const require = createRequire(import.meta.url);
  const filePath = require.resolve(fallbackSpecifier);
  return new Uint8Array(fs.readFileSync(filePath));
}

// 【補足】初期化中の Promise（parserInitPromise）を共有し、並行して呼ばれても初期化は 1 回だけ行う。
// まず tree-sitter 本体の wasm で ParserClass.init() し、次に JavaScript 文法の wasm を読み込んで設定する。
async function getParser(): Promise<Parser> {
  if (parserInstance) return parserInstance;
  if (parserInitError) throw parserInitError;

  if (!parserInitPromise) {
    parserInitPromise = (async () => {
      const { default: ParserClass } = (await import(
        'web-tree-sitter'
      )) as unknown as { default: typeof Parser };
      const runtimeWasm = await loadWasmBinary(
        () => import('web-tree-sitter/tree-sitter.wasm?binary' as string),
        'web-tree-sitter/tree-sitter.wasm',
      );
      await ParserClass.init({ wasmBinary: runtimeWasm });
      const languageWasm = await loadWasmBinary(
        () =>
          import(
            'tree-sitter-wasms/out/tree-sitter-javascript.wasm?binary' as string
          ),
        'tree-sitter-wasms/out/tree-sitter-javascript.wasm',
        [new URL('./runtime/tree-sitter-javascript.wasm', import.meta.url)],
      );
      const language = await ParserClass.Language.load(languageWasm);
      const parser = new ParserClass();
      parser.setLanguage(language);
      parserInstance = parser;
    })().catch((error: unknown) => {
      parserInitPromise = null;
      parserInitError =
        error instanceof Error ? error : new Error(String(error));
      throw parserInitError;
    });
  }

  await parserInitPromise;
  return parserInstance!;
}

function decodeIdentifierName(source: string): string {
  return source.replace(
    /\\u(?:\{([0-9A-Fa-f]+)\}|([0-9A-Fa-f]{4}))/g,
    (_match, braced: string | undefined, fixed: string | undefined) =>
      String.fromCodePoint(Number.parseInt(braced ?? fixed!, 16)),
  );
}

// 【補足】分割代入パターンから束縛される名前をすべて集める（cell-bindings.ts の pattern() と同様の走査）。
function collectPatternNames(
  node: Parser.SyntaxNode,
  names: Set<string>,
): void {
  switch (node.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      names.add(decodeIdentifierName(node.text));
      return;
    case 'assignment_pattern':
    case 'object_assignment_pattern': {
      const left = node.childForFieldName('left');
      if (left) collectPatternNames(left, names);
      return;
    }
    case 'pair_pattern': {
      const value = node.childForFieldName('value');
      if (value) collectPatternNames(value, names);
      return;
    }
    case 'array_pattern':
    case 'object_pattern':
    case 'rest_pattern':
      for (const child of node.namedChildren) {
        collectPatternNames(child, names);
      }
      return;
    default:
      return;
  }
}

function addPatternBindings(
  pattern: Parser.SyntaxNode,
  kind: NodeReplBindingKind,
  bindings: Map<string, NodeReplBindingKind>,
): void {
  const names = new Set<string>();
  collectPatternNames(pattern, names);
  for (const name of names) bindings.set(name, kind);
}

// 【補足】トップレベルの 1 文が宣言する名前と種別（const/let/var）を集める。
// 関数宣言・クラス宣言は 'let' 扱いで永続化する。
function collectDeclarationNames(
  node: Parser.SyntaxNode,
  bindings: Map<string, NodeReplBindingKind>,
): void {
  switch (node.type) {
    case 'lexical_declaration': {
      const kind = node.text.trimStart().startsWith('const') ? 'const' : 'let';
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const name = declarator.childForFieldName('name');
        if (name) addPatternBindings(name, kind, bindings);
      }
      return;
    }
    case 'variable_declaration':
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const name = declarator.childForFieldName('name');
        if (name) addPatternBindings(name, 'var', bindings);
      }
      return;
    case 'function_declaration':
    case 'generator_function_declaration': {
      const name = node.childForFieldName('name');
      if (name) bindings.set(decodeIdentifierName(name.text), 'let');
      return;
    }
    case 'class_declaration': {
      const name = node.childForFieldName('name');
      if (name) bindings.set(decodeIdentifierName(name.text), 'let');
      return;
    }
    default:
      return;
  }
}

/**
 * Node types that introduce a new function scope. `var` declarations inside
 * these belong to that inner scope, not to the module, so the hoisting walk
 * stops here.
 *
 * 日本語
 * 新しい関数スコープを作るノード種別。これらの内側の `var` 宣言はモジュールではなく内側のスコープに
 * 属するので、巻き上げ（hoisting）を探す走査はここで止める。
 */
const FUNCTION_SCOPE_NODE_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'generator_function',
  'generator_function_declaration',
  'arrow_function',
  'method_definition',
  'class_static_block',
]);

/**
 * Collects every `var` binding that hoists to module scope from a top-level
 * statement, including ones nested in blocks, `if`/`try`/loop bodies and
 * labelled statements. Recursion stops at function boundaries.
 *
 * `const`/`let` (`lexical_declaration`) are intentionally NOT collected here:
 * they are block-scoped and only persist when declared at the top level, which
 * `collectDeclarationNames` already handles.
 *
 * 日本語
 * トップレベルの文から、モジュールスコープに巻き上げられるすべての `var` 束縛を集める。
 * ブロック、`if`/`try`/ループの本体、ラベル付き文の中に入れ子になったものも含む。
 * 関数の境界で再帰を止める。
 *
 * `const`/`let`（`lexical_declaration`）は意図的にここでは集めない。これらはブロックスコープで、
 * トップレベルで宣言された場合にだけ永続化され、それは `collectDeclarationNames` がすでに扱っている。
 */
function collectTopLevelLoopVarBindings(
  node: Parser.SyntaxNode,
  bindings: Map<string, NodeReplBindingKind>,
): void {
  if (FUNCTION_SCOPE_NODE_TYPES.has(node.type)) return;

  if (node.type === 'variable_declaration') {
    collectDeclarationNames(node, bindings);
    return;
  }

  if (node.type === 'for_statement') {
    const initializer = node.childForFieldName('initializer');
    if (initializer?.type === 'variable_declaration') {
      collectDeclarationNames(initializer, bindings);
    }
    // Fall through: the loop body may contain further hoisting `var`s.
    // ここで return しない。ループ本体にも巻き上げられる `var` がさらにあり得るため。
  }

  if (node.type === 'for_in_statement') {
    const kind = node.childForFieldName('kind');
    const left = node.childForFieldName('left');
    if (kind?.text === 'var' && left) {
      addPatternBindings(left, 'var', bindings);
    }
  }

  for (const child of node.namedChildren) {
    collectTopLevelLoopVarBindings(child, bindings);
  }
}

// 【補足】`export const x = ...` のように export 付きで宣言された名前を集める。これらは REPL の束縛として
// 永続化せず（currentBindings から除外）、既存の束縛名と衝突したらエラーにする。
function collectExportDeclarationBindings(
  node: Parser.SyntaxNode,
  bindings: Map<string, NodeReplBindingKind>,
): void {
  if (node.type !== 'export_statement') return;
  for (const child of node.namedChildren) {
    collectDeclarationNames(child, bindings);
  }
}

// 【補足】変換で挿入する補助変数名の接頭辞（例: "__qwen_repl_<cellId末尾>_0_"）を決める。
// ユーザーのコードや既存の束縛名に同じ形の名前があれば、その識別子部分（36 進数）を避け、
// 衝突しない最小の値を選ぶ。ユーザーコードの識別子と生成コードの識別子が重ならないことを保証するため。
function generatedPrefix(
  root: Parser.SyntaxNode,
  cellId: string,
  previousBindings: readonly NodeReplBindingDescriptor[],
): string {
  const suffix = cellId.replace(/[^A-Za-z0-9_$]/g, '').slice(-24) || 'cell';
  const stem = `__qwen_repl_${suffix}_`;
  const forbidden = new Set<string>();
  const maxDiscriminatorLength = (
    root.endIndex + previousBindings.length
  ).toString(36).length;

  const inspectName = (name: string) => {
    if (!name.startsWith(stem)) return;
    const end = name.indexOf('_', stem.length);
    if (end <= stem.length || end - stem.length > maxDiscriminatorLength) {
      return;
    }
    const discriminator = name.slice(stem.length, end);
    if (/^[0-9a-z]+$/.test(discriminator)) forbidden.add(discriminator);
  };
  for (const { name } of previousBindings) inspectName(name);

  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (
      node.type === 'identifier' ||
      node.type === 'shorthand_property_identifier' ||
      node.type === 'shorthand_property_identifier_pattern'
    ) {
      inspectName(decodeIdentifierName(node.text));
    }
    for (const child of node.namedChildren) pending.push(child);
  }
  for (let index = 0; index <= forbidden.size; index++) {
    const discriminator = index.toString(36);
    if (!forbidden.has(discriminator)) {
      return `${stem}${discriminator}_`;
    }
  }
  throw new Error('Unable to allocate collision-free REPL identifiers');
}

// 【補足】文の境界に挿入するスナップショット代入（各束縛の参照オブジェクトと現在値を snapshot に記録する文）を作る。
// maxChars は変換後ソース全体の上限から逆算した残りの文字数。
function snapshotAssignments(
  snapshotName: string,
  references: string,
  bindings: Iterable<NodeReplBindingDescriptor>,
  maxChars: number,
): string {
  const assignments: string[] = [];
  let length = 0;
  for (const { name } of bindings) {
    const key = JSON.stringify(name);
    const assignment = `${snapshotName}[${key}] = {binding:${references}[${key}],value:${references}[${key}].value};`;
    length += assignment.length + 1;
    if (length > maxChars) {
      throw new Error('Transformed JavaScript cell exceeds the sanity limit');
    }
    assignments.push(assignment);
  }
  // Joined without newlines: this text is injected between the user's
  // statements, so any newline here would shift every subsequent line number in
  // reported stack traces (and the shift would grow with the binding count).
  // Each assignment already ends in ';'.
  //
  // 日本語
  // 改行なしで連結する。このテキストはユーザーの文と文の間に挿入されるため、ここに改行があると
  // 報告されるスタックトレースの以降すべての行番号がずれてしまう（ずれは束縛の数に比例して大きくなる）。
  // 各代入はすでに ';' で終わっている。
  return assignments.length > 0 ? assignments.join('') : '';
}

// 【補足】トップレベルの変数宣言の各宣言子の直後（例: `const a = 1, b = 2;` の `a = 1` と `b = 2` の後）に、カンマ区切りの追加宣言子
// `, <helper> = (snapshot 代入..., undefined)` として挿入するスナップショット。文の途中（宣言子の間）でも
// 例外時に確定済みの値を残せるよう、文ではなく式の形にしている。
function snapshotDeclarator(
  helperName: string,
  snapshotName: string,
  references: string,
  bindings: Iterable<NodeReplBindingDescriptor>,
  maxChars: number,
): string {
  const assignments = [...bindings].map(({ name }) => {
    const key = JSON.stringify(name);
    return `${snapshotName}[${key}] = {binding:${references}[${key}],value:${references}[${key}].value}`;
  });
  const expression =
    assignments.length > 0
      ? `${assignments.join(', ')}, undefined`
      : 'undefined';
  const text = `, ${helperName} = (${expression})`;
  if (text.length > maxChars) {
    throw new Error('Transformed JavaScript cell exceeds the sanity limit');
  }
  return text;
}

// 【補足】トップレベルの項目が変数宣言（または for 文の var 初期化子）ならその宣言ノードを返す。
function topLevelVariableDeclaration(
  item: Parser.SyntaxNode,
): Parser.SyntaxNode | null {
  if (
    item.type === 'lexical_declaration' ||
    item.type === 'variable_declaration'
  ) {
    return item;
  }
  if (item.type === 'for_statement') {
    const initializer = item.childForFieldName('initializer');
    return initializer?.type === 'variable_declaration' ? initializer : null;
  }
  return null;
}

function declarationKind(declaration: Parser.SyntaxNode): NodeReplBindingKind {
  if (declaration.type === 'variable_declaration') return 'var';
  return declaration.text.trimStart().startsWith('const') ? 'const' : 'let';
}

// 【補足】編集を開始位置順に並べて一括適用する。範囲が重なる編集は変換の不具合なので例外にする。
// 位置は元のソースのオフセットなので、後ろから順に適用しなくてもずれない（元のソースを切り貼りして組み立てる）。
function applyEdits(source: string, edits: readonly Edit[]): string {
  const ordered = [...edits].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });
  const rewritten: string[] = [];
  let cursor = 0;
  for (const edit of ordered) {
    if (edit.start < cursor || edit.end < edit.start) {
      throw new Error('JavaScript cell transform produced overlapping edits');
    }
    rewritten.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  rewritten.push(source.slice(cursor));
  return rewritten.join('');
}

function isSourceItem(node: Parser.SyntaxNode): boolean {
  return node.type !== 'comment' && node.type !== 'hash_bang_line';
}

// 【補足】`await x` を `await nodeRepl.signal.guardAwait(x)` に、`for await (... of it)` の it を
// `nodeRepl.signal.guardAsyncIterable(it)` に書き換える編集を作る。セルがキャンセルされたら、
// 待機中の処理自体を止められなくても、その続き（await の後）が実行されないようにするため。
function cancellationGuardEdits(root: Parser.SyntaxNode): Edit[] {
  const edits: Edit[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === 'await_expression') {
      const awaited = node.namedChildren[0];
      if (awaited) {
        edits.push({
          start: awaited.startIndex,
          end: awaited.startIndex,
          text: ' nodeRepl.signal.guardAwait(',
        });
        edits.push({
          start: awaited.endIndex,
          end: awaited.endIndex,
          text: ')',
        });
      }
    } else if (
      node.type === 'for_in_statement' &&
      /^for\s+await\b/.test(node.text)
    ) {
      const iterable = node.childForFieldName('right');
      if (iterable) {
        edits.push({
          start: iterable.startIndex,
          end: iterable.startIndex,
          text: 'nodeRepl.signal.guardAsyncIterable(',
        });
        edits.push({
          start: iterable.endIndex,
          end: iterable.endIndex,
          text: ')',
        });
      }
    }
    for (const child of node.namedChildren) pending.push(child);
  }
  return edits;
}

// 【補足】セル変換の本体。主な手順:
// 1. 入力サイズ・hashbang（#!）の検査、構文解析、構文エラーの拒否。
// 2. carriedVarEdits を適用して再解析（引き継いだ名前の var 再宣言を代入へ変換）。
// 3. トップレベルの静的 import / export from を拒否（動的 import を使うよう案内）。
// 4. このセルで宣言される束縛を収集し、予約済みグローバル名の上書き、export との衝突、各種上限を検査。
// 5. 1 行に連結したプレリュード（@prev の import、参照オブジェクト表、以前の束縛の宣言）を生成。
// 6. 中断ガード・参照書き換え・文境界ごとのスナップショット挿入の編集を集めて適用。
// 7. 各束縛の参照オブジェクトとスナップショットを export する末尾を付けて、完成したソースを返す。
export async function prepareNodeReplCell(
  code: string,
  options: PrepareNodeReplCellOptions,
): Promise<PreparedNodeReplCell> {
  if (code.length > MAX_CELL_SOURCE_CHARS) {
    throw new Error(
      `JavaScript cell exceeds the source sanity limit (${MAX_CELL_SOURCE_CHARS} characters)`,
    );
  }
  if (code.startsWith('#!')) {
    throw new Error('node_repl cells do not support hashbang lines');
  }

  const parser = await getParser();
  let tree = parser.parse(code);
  if (!tree) throw new Error('JavaScript parser returned no syntax tree');

  // 【補足】tree-sitter の構文木は wasm 側のメモリを使うため、finally で必ず delete() して解放する。
  try {
    if (tree.rootNode.hasError) {
      throw new Error('JavaScript syntax could not be parsed safely');
    }
    const carriedNames = new Set(
      options.previousBindings.map(({ name }) => name),
    );
    const carriedVars = carriedVarEdits(
      tree.rootNode,
      carriedNames,
      generatedPrefix(tree.rootNode, options.cellId, options.previousBindings),
    );
    if (carriedVars.edits.length > 0) {
      code = applyEdits(code, carriedVars.edits);
      tree.delete();
      tree = parser.parse(code);
      if (!tree) throw new Error('JavaScript parser returned no syntax tree');
    }
    const root = tree.rootNode;
    if (root.hasError) {
      throw new Error('JavaScript syntax could not be parsed safely');
    }

    const sourceItems = root.namedChildren.filter(isSourceItem);
    const staticImport = sourceItems.find(
      (item) =>
        item.type === 'import_statement' ||
        (item.type === 'export_statement' &&
          item.childForFieldName('source') !== null),
    );
    if (staticImport) {
      const source = staticImport.childForFieldName('source')?.text;
      throw new Error(
        `Top-level static import${source ? ` ${source}` : ''} is not supported in node_repl. Use await import(${source ?? '...'}) instead.`,
      );
    }
    const currentBindings = new Map<string, NodeReplBindingKind>();
    for (const item of sourceItems) {
      collectDeclarationNames(item, currentBindings);
      collectTopLevelLoopVarBindings(item, currentBindings);
    }
    for (const name of carriedVars.privateNames) currentBindings.delete(name);
    // A persisted top-level binding that shadows a host-injected global would
    // permanently break it for the rest of the session (e.g. declaring
    // `nodeRepl` silently disables nodeRepl.write with no way back except a
    // reset). Reject the cell with an actionable message instead.
    //
    // 日本語
    // ホストが注入したグローバルを隠すトップレベル束縛を永続化すると、そのセッションの残りの間ずっと
    // それが壊れたままになる（例: `nodeRepl` を宣言すると nodeRepl.write が黙って使えなくなり、
    // リセット以外に戻す方法がない）。代わりに、対処方法が分かるメッセージでセルを拒否する。
    const shadowedGlobal = [...currentBindings.keys()].find((name) =>
      RESERVED_GLOBAL_NAMES.has(name),
    );
    if (shadowedGlobal) {
      throw new Error(
        `Cannot declare a top-level binding named '${shadowedGlobal}': it would shadow the node_repl runtime global for the rest of this session. Use a different name.`,
      );
    }

    // 【補足】以前の束縛を名前で一意化し、同名で種別が食い違う不整合を検出する。
    const previousBindingsByName = new Map<string, NodeReplBindingKind>();
    for (const binding of options.previousBindings) {
      const existing = previousBindingsByName.get(binding.name);
      if (existing && existing !== binding.kind) {
        throw new Error(
          `Previous JavaScript binding '${binding.name}' has conflicting declaration kinds`,
        );
      }
      previousBindingsByName.set(binding.name, binding.kind);
    }
    const previousBindings = [...previousBindingsByName]
      .map(([name, kind]) => ({ name, kind }))
      .sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
    const exportedBindings = new Map<string, NodeReplBindingKind>();
    for (const item of sourceItems) {
      collectExportDeclarationBindings(item, exportedBindings);
    }
    const exportedCollision = [...exportedBindings.keys()].find((name) =>
      previousBindingsByName.has(name),
    );
    if (exportedCollision) {
      throw new Error(
        `Identifier '${exportedCollision}' has already been declared`,
      );
    }
    for (const name of exportedBindings.keys()) currentBindings.delete(name);
    const allBindingsByName = new Map(previousBindingsByName);
    for (const [name, kind] of currentBindings) {
      if (!allBindingsByName.has(name)) allBindingsByName.set(name, kind);
    }
    const allBindings = [...allBindingsByName]
      .map(([name, kind]) => ({ name, kind }))
      .sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
    if (allBindings.length > MAX_CELL_BINDINGS) {
      throw new Error(
        `JavaScript cell exceeds the ${MAX_CELL_BINDINGS}-binding sanity limit`,
      );
    }
    if (
      allBindings.reduce((total, binding) => total + binding.name.length, 0) >
      MAX_BINDING_NAME_CHARS
    ) {
      throw new Error(
        'JavaScript cell exceeds the cumulative binding-name sanity limit',
      );
    }
    if (
      sourceItems.length * Math.max(1, allBindings.length) >
      MAX_SNAPSHOT_ASSIGNMENTS
    ) {
      throw new Error(
        'JavaScript cell has too many statement-boundary binding snapshots',
      );
    }
    const prefix = generatedPrefix(root, options.cellId, previousBindings);
    const previousNamespace = `${prefix}_previous`;
    const snapshotName = `${prefix}_snapshot`;
    const snapshotExportName = `${prefix}_snapshot_export`;
    const references = `${prefix}_references`;

    // Joined into a SINGLE line so the user's first line is always physical
    // line 2. The kernel compensates with lineOffset: -1 (see LINE_OFFSET) so
    // reported stack traces match the source the model actually wrote.
    //
    // 日本語
    // ユーザーの 1 行目が常に物理的な 2 行目になるよう、1 行に連結する。カーネル側は lineOffset: -1
    // （LINE_OFFSET を参照）で補正するので、報告されるスタックトレースはモデルが実際に書いたソースと一致する。
    // 【注意: 実装との差異】LINE_OFFSET という定数はパッケージ内に存在しない。実際の補正は
    // runtime/module-loader.mjs の createCell() で vm.SourceTextModule に lineOffset: -1 を直接指定している。
    // 【補足】プレリュードの内容:
    // - `import * as <prev> from '@prev'`: 以前の束縛の参照オブジェクト（{ value } を持つ）を受け取る。
    // - `<references>`: 全束縛名 → 参照オブジェクトの表。以前の束縛は @prev のもの、新しい束縛は
    //   ローカル変数を読み書きする getter/setter を持つオブジェクトを新規に作る。
    // - 以前の束縛のスナップショット初期値と、同名ローカル変数の宣言（`<kind> name = <prev>[name].value`）。
    const prelude = [
      `import * as ${previousNamespace} from '@prev';`,
      `const ${snapshotName} = { __proto__: null };`,
      `const ${references} = {__proto__:null,${allBindings
        .map(({ name }) => {
          const key = JSON.stringify(name);
          return `[${key}]:${
            previousBindingsByName.has(name)
              ? `${previousNamespace}[${key}]`
              : `{get value(){return ${name};},set value(${prefix}value){${name}=${prefix}value;}}`
          }`;
        })
        .join(',')}};`,
      ...previousBindings.map(
        ({ name }) =>
          `${snapshotName}[${JSON.stringify(name)}] = {binding:${previousNamespace}[${JSON.stringify(name)}],value:${previousNamespace}[${JSON.stringify(name)}].value};`,
      ),
      ...previousBindings.map(
        ({ name, kind }) =>
          `${kind} ${name} = ${previousNamespace}[${JSON.stringify(name)}].value;`,
      ),
    ].join('');

    // Guard every user-authored async suspension point. Cancelling a cell must
    // prevent its continuation from resuming later even when the awaited value
    // itself cannot be cancelled. Explicit terminal barriers registered by an
    // API through signal.waitUntil are still drained by the kernel.
    //
    // 日本語
    // ユーザーが書いたすべての非同期の中断点（await 等）をガードする。セルをキャンセルしたら、
    // 待っている値そのものをキャンセルできない場合でも、その続きが後から再開しないようにしなければならない。
    // API が signal.waitUntil で登録した明示的な終端バリアは、引き続きカーネルが完了まで待つ。
    const edits = [
      ...cancellationGuardEdits(root),
      ...carriedReferenceEdits(root, carriedNames, previousNamespace),
    ];
    const activeBindings = new Map(previousBindingsByName);
    // `var` declarations hoist to the top of module scope and exist (as
    // undefined) before their declaring statement runs. Seed them up front so a
    // statement-boundary snapshot taken BEFORE the declaration still carries any
    // value already assigned to them — otherwise `y = 42; throw; var y;` loses
    // the 42 that plain Node keeps. `const`/`let` are deliberately NOT seeded:
    // they are in TDZ until their declaration executes.
    //
    // 日本語
    // `var` 宣言はモジュールスコープの先頭へ巻き上げられ、宣言文の実行前から（undefined として）存在する。
    // そこで最初から登録しておき、宣言より「前」に取られた文境界のスナップショットにも、すでに代入された値が
    // 含まれるようにする。そうしないと `y = 42; throw; var y;` で、素の Node なら保持される 42 が失われる。
    // `const`/`let` は意図的に登録しない。宣言が実行されるまで TDZ（一時的デッドゾーン: 宣言前アクセスで
    // ReferenceError になる区間）にあるため。
    for (const [name, kind] of currentBindings) {
      if (kind === 'var' && !activeBindings.has(name)) {
        activeBindings.set(name, kind);
      }
    }
    let generatedCommitChars = 0;
    let commitCounter = 0;

    // 【補足】トップレベルの各項目について、(a) 変数宣言なら各宣言子の直後に、(b) 項目の末尾に、
    // その時点で確定している束縛のスナップショットを挿入する。activeBindings は「ここまでに宣言済みの束縛」。
    for (const item of sourceItems) {
      const declaration = topLevelVariableDeclaration(item);
      if (declaration) {
        const completedBindings = new Map(activeBindings);
        const kind = declarationKind(declaration);
        for (const declarator of declaration.namedChildren) {
          if (declarator.type !== 'variable_declarator') continue;
          const name = declarator.childForFieldName('name');
          if (name) addPatternBindings(name, kind, completedBindings);
          for (const name of carriedVars.privateNames)
            completedBindings.delete(name);
          for (const name of exportedBindings.keys())
            completedBindings.delete(name);
          const marker = snapshotDeclarator(
            `${prefix}commit_${commitCounter++}`,
            snapshotName,
            references,
            [...completedBindings]
              .map(([bindingName, bindingKind]) => ({
                name: bindingName,
                kind: bindingKind,
              }))
              .sort((left, right) =>
                left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
              ),
            MAX_TRANSFORMED_SOURCE_CHARS -
              code.length -
              prelude.length -
              generatedCommitChars,
          );
          generatedCommitChars += marker.length;
          edits.push({
            start: declarator.endIndex,
            end: declarator.endIndex,
            text: marker,
          });
        }
      }
      const declaredHere = new Map<string, NodeReplBindingKind>();
      collectDeclarationNames(item, declaredHere);
      collectTopLevelLoopVarBindings(item, declaredHere);
      for (const name of carriedVars.privateNames) declaredHere.delete(name);
      for (const [name, kind] of declaredHere) {
        if (!exportedBindings.has(name) && !activeBindings.has(name)) {
          activeBindings.set(name, kind);
        }
      }
      const commit = snapshotAssignments(
        snapshotName,
        references,
        [...activeBindings]
          .map(([name, kind]) => ({ name, kind }))
          .sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
          ),
        MAX_TRANSFORMED_SOURCE_CHARS -
          code.length -
          prelude.length -
          generatedCommitChars,
      );
      generatedCommitChars += commit.length;

      if (commit) {
        edits.push({
          start: item.endIndex,
          end: item.endIndex,
          text: `;${commit}`,
        });
      }
    }

    // 【補足】編集を適用し、末尾に「各束縛の参照オブジェクト」と「スナップショット」を export する宣言を付ける。
    // kernel.mjs はこの export を読み、成功時は束縛を更新し、エラー時はスナップショットから部分的に復元する。
    const rewritten = applyEdits(code, edits);
    const bindingExports = allBindings.map(({ name, kind }, index) => ({
      bindingName: name,
      bindingKind: kind,
      exportName: `${prefix}_binding_${index}`,
    }));
    const exportDeclarations = bindingExports.map(
      ({ bindingName, exportName }) =>
        `const ${exportName} = ${references}[${JSON.stringify(bindingName)}];`,
    );
    const exports = [
      ...bindingExports.map(({ exportName }) => exportName),
      `${snapshotName} as ${snapshotExportName}`,
    ];
    const suffix = `\n${exportDeclarations.join('')}export {\n  ${exports.join(',\n  ')}\n};`;

    const source = `${prelude}\n${rewritten}${suffix}`;
    if (source.length > MAX_TRANSFORMED_SOURCE_CHARS) {
      throw new Error('Transformed JavaScript cell exceeds the sanity limit');
    }

    return {
      source,
      bindingExports,
      snapshotExportName,
    };
  } finally {
    tree?.delete();
  }
}

// 【補足】テスト専用: キャッシュしたパーサーと初期化状態を破棄し、初期化処理を再実行できるようにする。
export function resetNodeReplCellParserForTesting(): void {
  try {
    parserInstance?.delete();
  } catch {
    // Test cleanup is best-effort.
    // テストの後片付けはベストエフォート（失敗しても無視する）。
  }
  parserInstance = null;
  parserInitPromise = null;
  parserInitError = null;
}
