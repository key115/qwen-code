/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell クライアントの「モジュール境界（import の依存方向）」を
// 機械的に守らせるアーキテクチャテスト。Java でいえば ArchUnit のような「パッケージ依存ルール検査」に相当する。
// 守らせているルールは次の 2 系統:
//   1. chat-core/** は daemon（qwen daemon と HTTP/SSE で話す層、@qwen-code/sdk 等）に一切依存しない。
//      chat-core は daemon 版と managed-agent 版の両方から使われる共通 UI 部品なので、
//      片方の実装（daemon）に依存すると managed 版でも daemon コードが引きずり込まれてしまう。
//      また chat-core は controller.kind（'daemon' | 'managed'）で分岐してはならず、
//      差異は capabilities（capabilities.ts）で表現する、という設計ルールも検査する。
//   2. managed-host.tsx（managed 版を任意ページへ埋め込むバンドルの入口）から辿れる全ファイルが、
//      daemon 系モジュールを「値として」import していないこと（型のみの import は実行時に消えるので許容）。
// 実装方針: TypeScript Compiler API（`typescript` パッケージ）でソースを構文木（AST）に変換し、
// import / export / import() / require / import type を漏れなく拾って判定する。正規表現で
// ソース文字列を grep するより、コメント内の文字列を誤検出しない・複雑な書き方も拾える点が強い。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// 【補足】パスの基準点。PACKAGE_ROOT = packages/web-shell、CLIENT_ROOT = packages/web-shell/client、
// CHAT_CORE_DIR = client/chat-core（このテストファイル自身のあるディレクトリ）。
// MANAGED_HOST_ENTRY は依存グラフ探索の出発点となる client/managed-host.tsx。
const PACKAGE_ROOT = path.resolve(__dirname, '../..');
const CLIENT_ROOT = path.resolve(__dirname, '..');
const CHAT_CORE_DIR = __dirname;
const MANAGED_HOST_ENTRY = path.join(CLIENT_ROOT, 'managed-host.tsx');

// 【補足】CSS・画像・フォントなど「コードではないアセット」の import を判定する正規表現。
// これらは Vite（バンドラー）が処理するもので TypeScript のモジュール解決では解決できないため、
// 未解決エラー扱いせず単にスキップするために使う。
const NON_CODE_ASSET_RE =
  /\.(?:css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot)$/i;

// 【補足】packages/web-shell/tsconfig.json を読み込み、TypeScript のコンパイラ設定を得る。
// paths（`@qwen-code/web-shell/transcript` のようなパスエイリアス）や moduleResolution を
// 実際のビルドと同じ設定で ts.resolveModuleName() に渡すことで、import 先を本物と同じ規則で解決できる。
// allowJs: true を足しているのは .js ファイルも解決対象に含めるため。
function loadWebShellCompilerOptions(): ts.CompilerOptions {
  const tsconfigPath = path.join(PACKAGE_ROOT, 'tsconfig.json');
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    throw new Error(
      `Failed to read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    PACKAGE_ROOT,
  );
  return { ...parsed.options, allowJs: true };
}

const COMPILER_OPTIONS = loadWebShellCompilerOptions();

// 【補足】Vite 特有の `./foo.css?inline` や `./bar.svg#icon` のようなクエリ・ハッシュ付き指定子から、
// `?` / `#` 以降を取り除いて素のモジュールパスにする。
// 末尾の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション（実行時の効果はない）。
function stripQueryAndHash(specifier: string): string {
  return specifier.split(/[?#]/, 1)[0]!;
}

// 【補足】import 文に書かれた文字列（モジュール指定子）だけを見て、daemon 系への依存かどうかを判定する。
// 対象: @qwen-code/sdk（とそのサブパス）、@qwen-code/web-shell のルート、daemon-react-sdk、
// およびパスの一部に `daemon` ディレクトリ／`daemon.ts` 等を含む相対パス（例: `../daemon/client.js`）。
// 解決前の文字列で判定する「一次チェック」で、すり抜けたものは isDaemonResolvedPath() が解決後に再判定する。
function isDaemonSpecifier(specifier: string): boolean {
  const clean = stripQueryAndHash(specifier);
  return (
    clean === '@qwen-code/sdk' ||
    clean.startsWith('@qwen-code/sdk/') ||
    clean === '@qwen-code/web-shell' ||
    clean === '@qwen-code/web-shell/daemon-react-sdk' ||
    clean.startsWith('@qwen-code/web-shell/daemon-react-sdk/') ||
    /(?:^|\/)daemon(?:\/|$|\.(?:[cm]?[jt]sx?)$)/.test(clean) ||
    /(?:^|\/)daemon-react-sdk(?:\.(?:[cm]?[jt]sx?))?$/.test(clean)
  );
}

// 【補足】モジュール解決後の実ファイルパスで daemon 系かどうかを判定する「二次チェック」。
// パスエイリアスやシンボリックリンク（pnpm の node_modules はシンボリックリンクが多い）経由で
// daemon のファイルに到達するケースを捕まえるため、realpath（リンク解決後の実パス）も候補に加える。
// 判定対象: client/daemon.ts(.js)、client/daemon/ 配下、client/daemon-react-sdk.*、
// および SDK 本体（packages/sdk-typescript/ または node_modules/@qwen-code/sdk/）。
function isDaemonResolvedPath(resolvedPath: string): boolean {
  const candidates = [resolvedPath];
  try {
    const real = fs.realpathSync(resolvedPath);
    if (real !== resolvedPath) candidates.push(real);
  } catch {
    // Non-existent path; inspect resolvedPath directly.
    // 存在しないパスの場合（realpath が失敗する）は、resolvedPath をそのまま検査する。
  }
  for (const candidate of candidates) {
    const relToClient = path
      .relative(CLIENT_ROOT, candidate)
      .replace(/\\/g, '/');
    if (
      relToClient === 'daemon.ts' ||
      relToClient === 'daemon.js' ||
      relToClient.startsWith('daemon/') ||
      /^daemon-react-sdk(?:\.(?:[cm]?[jt]sx?|d\.ts))?$/.test(relToClient)
    ) {
      return true;
    }
    const normalized = candidate.replace(/\\/g, '/');
    if (
      normalized.includes('/packages/sdk-typescript/') ||
      normalized.includes('/node_modules/@qwen-code/sdk/')
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】1 つの import 系構文から抽出した情報。
// - specifier: モジュール指定子（例: '@qwen-code/sdk'）。動的で文字列が確定しない場合は
//   '<unresolved-dynamic>' / '<unresolved-require>' という目印の文字列が入る。
// - isTypeOnly: 型だけを import しているか（`import type` 等）。型のみの import は
//   TypeScript のコンパイル時に消えて実行時の依存にならない。
// - isUnresolvedDynamic: `import(p)` のように引数が変数で、静的にはどこを読むか分からないか。
interface ExtractedImport {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly isUnresolvedDynamic: boolean;
}

// 【補足】式（AST ノード）が静的に確定する文字列リテラル（'x' または置換のないテンプレート `x`）なら
// その文字列を返し、それ以外（変数・${} を含むテンプレート等）は null を返す。
function getStaticStringLiteral(
  node: ts.Expression | undefined,
): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

// 【補足】1 ファイルのソースを AST に変換し、依存を表すあらゆる構文からモジュール指定子を集める。
// 検出する構文:
//   1. `import ... from 'x'`（すべての名前付き import が `type` 付きなら型のみ扱い）
//   2. `export ... from 'x'`（再エクスポートも依存になる）
//   3. `import('x')`（動的 import。引数が文字列でなければ <unresolved-dynamic>）
//   4. `require('x')`（CommonJS。引数が文字列でなければ <unresolved-require>）
//   5. `import x = require('x')`（TypeScript 独自の import-equals 構文）
//   6. `import('x').Foo` を型位置で使う「インライン import 型」（常に型のみ扱い）
// ts.forEachChild で子ノードを再帰的に辿り（ビジターパターン）、全ノードを検査する。
function extractModuleSpecifiers(
  fileName: string,
  sourceText: string,
): ExtractedImport[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') || fileName.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const found: ExtractedImport[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      found.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly,
        isUnresolvedDynamic: false,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      found.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly,
        isUnresolvedDynamic: false,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const literal = getStaticStringLiteral(node.arguments[0]);
      if (literal !== null) {
        found.push({
          specifier: literal,
          isTypeOnly: false,
          isUnresolvedDynamic: false,
        });
      } else {
        found.push({
          specifier: '<unresolved-dynamic>',
          isTypeOnly: false,
          isUnresolvedDynamic: true,
        });
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require'
    ) {
      const literal = getStaticStringLiteral(node.arguments[0]);
      if (literal !== null) {
        found.push({
          specifier: literal,
          isTypeOnly: false,
          isUnresolvedDynamic: false,
        });
      } else {
        found.push({
          specifier: '<unresolved-require>',
          isTypeOnly: false,
          isUnresolvedDynamic: true,
        });
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const literal = getStaticStringLiteral(node.moduleReference.expression);
      found.push({
        specifier: literal ?? '<unresolved-require>',
        isTypeOnly: node.isTypeOnly,
        isUnresolvedDynamic: literal === null,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      (ts.isStringLiteral(node.argument.literal) ||
        ts.isNoSubstitutionTemplateLiteral(node.argument.literal))
    ) {
      found.push({
        specifier: node.argument.literal.text,
        isTypeOnly: true,
        isUnresolvedDynamic: false,
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

// 【補足】dir 配下を再帰的に走査し、.ts/.tsx/.js/.mjs 等のソースファイルを相対パスで返す。
// `*.test.*` はテストコード（vitest 等を import してよい）なので検査対象から除外する。
// 結果をソートしているのは、違反一覧の順序を安定させて期待値と比較しやすくするため。
function listSourceFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        /\.(?:[cm]?[jt]sx?)$/.test(entry.name) &&
        !/\.test\.(?:[cm]?[jt]sx?)$/.test(entry.name)
      ) {
        results.push(path.relative(dir, fullPath).replace(/\\/g, '/'));
      }
    }
  };
  walk(dir);
  return results.sort();
}

// 【補足】`(x)`・`x as T`・`x satisfies T`・`<T>x`・`x!` といった「値を変えない包み」を剥がして中身の式を返す。
// 例: `(props.controller as Foo)!.kind` も props.controller として扱えるようにし、検出漏れを防ぐ。
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

// 【補足】プロパティ名ノードから名前文字列を取り出す。`kind`・`'kind'`・`['kind']`（計算プロパティ名）を
// 同じ 'kind' として扱えるようにするためのヘルパー。
function getPropertyNameText(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    return getStaticStringLiteral(name.expression);
  }
  return null;
}

// 【補足】型注釈の中に SessionChatController 型、または `Xxx['controller']`（インデックスアクセス型）が
// 現れるかを調べる。例: `(c: SessionChatController)` や `(c: ChatSurfaceProps['controller'])` の
// 引数 c は「コントローラーを指す変数」とみなす、という判定に使う。
function typeNodeReferencesControllerType(
  typeNode: ts.TypeNode | undefined,
): boolean {
  if (!typeNode) return false;
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isTypeReferenceNode(node)) {
      const name = node.typeName;
      if (
        (ts.isIdentifier(name) && name.text === 'SessionChatController') ||
        (ts.isQualifiedName(name) &&
          name.right.text === 'SessionChatController')
      ) {
        found = true;
        return;
      }
    } else if (
      ts.isIndexedAccessTypeNode(node) &&
      ts.isLiteralTypeNode(node.indexType) &&
      ts.isStringLiteral(node.indexType.literal) &&
      node.indexType.literal.text === 'controller'
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(typeNode);
  return found;
}

// 【補足】式が「コントローラー（SessionChatController）を指していそうか」を判定する。
// - 識別子 `controller` そのもの、または別名（aliases）として登録済みの変数名
// - `xxx.controller` / `xxx['controller']`
// - `a ?? b` / `a || b` / `a && b` / `cond ? a : b` のどちらかの枝がコントローラー
// - `{ ...controller }` のようなスプレッドを含むオブジェクトリテラル
// 型情報（型チェッカー）を使わず構文だけで判定する簡易版なので、
// 名前ベースのヒューリスティック（経験則）である点に注意。
function isControllerExpression(
  expr: ts.Expression,
  aliases: ReadonlySet<string>,
): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner)) {
    return inner.text === 'controller' || aliases.has(inner.text);
  }
  if (ts.isPropertyAccessExpression(inner)) {
    return inner.name.text === 'controller';
  }
  if (ts.isElementAccessExpression(inner)) {
    return getStaticStringLiteral(inner.argumentExpression) === 'controller';
  }
  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    return (
      isControllerExpression(inner.left, aliases) ||
      isControllerExpression(inner.right, aliases)
    );
  }
  if (ts.isConditionalExpression(inner)) {
    return (
      isControllerExpression(inner.whenTrue, aliases) ||
      isControllerExpression(inner.whenFalse, aliases)
    );
  }
  if (ts.isObjectLiteralExpression(inner)) {
    return inner.properties.some(
      (prop) =>
        ts.isSpreadAssignment(prop) &&
        isControllerExpression(prop.expression, aliases),
    );
  }
  return false;
}

// 【補足】ソース中で controller.kind を「読んでいる」箇所の行番号（1 始まり）を全て返す。
// chat-core は「daemon 版か managed 版か」で分岐してはならない（差異は capabilities で表す）という
// 設計ルールがあり、その違反を検出するための関数。抜け道になりうる書き方を網羅的に拾う:
//   - `controller.kind` / `controller['kind']` / `Reflect.get(controller, 'kind')`
//   - 分割代入 `const { kind } = controller` や、引数での `({ controller: { kind } })`
//   - 分割代入の代入式 `({ kind: k } = controller)`
//   - 別名経由 `const alias = controller; alias.kind`
// 処理の流れ:
//   1. 別名（aliases）収集を「新しい別名が増えなくなるまで」繰り返す（不動点反復）。
//      `const a = controller; const b = a;` のような連鎖を、宣言順に依存せず拾うため。
//   2. 集めた別名を使って AST を再走査し、kind の読み取りがある行を記録する。
// interface 宣言内の `kind` やコメント、`operation.kind` のような無関係なものは対象外。
function findControllerKindAccesses(
  fileName: string,
  sourceText: string,
): number[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') || fileName.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const aliases = new Set<string>();
  const lines = new Set<number>();

  // 【補足】ノードの開始位置を行番号（0 始まり → +1 で 1 始まり）に変換して記録する。
  const recordLine = (node: ts.Node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    lines.add(line + 1);
  };

  // 【補足】分割代入パターン `{ kind }` / `{ kind: k }` の中に kind の取り出しがあれば記録する。
  // `...rest`（残余要素）は kind を名指ししていないので対象外。
  const inspectObjectBindingForKind = (pattern: ts.ObjectBindingPattern) => {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) continue;
      const propName = element.propertyName
        ? getPropertyNameText(element.propertyName)
        : ts.isIdentifier(element.name)
          ? element.name.text
          : null;
      if (propName === 'kind') {
        recordLine(element);
      }
    }
  };

  // 【補足】代入式の左辺として使われたオブジェクトリテラル（`({ kind: k } = controller)` の左側）
  // の中に kind があれば記録する。
  const inspectObjectLiteralForKind = (literal: ts.ObjectLiteralExpression) => {
    for (const prop of literal.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === 'kind') recordLine(prop);
      } else if (ts.isPropertyAssignment(prop)) {
        if (getPropertyNameText(prop.name) === 'kind') recordLine(prop);
      }
    }
  };

  // 【補足】ネストした分割代入パターンを再帰的に辿り、`controller` プロパティを見つけたら:
  //   - `{ controller: renamed }` のように別名で受けていれば aliases に登録
  //   - `{ controller: { kind } }` のようにさらに分割していれば onKindPattern で kind を検査
  // 配列パターン `[a, { controller }]` の中も辿る。
  const walkNestedControllerBinding = (
    pattern: ts.BindingName,
    onKindPattern: (p: ts.ObjectBindingPattern) => void,
  ) => {
    if (ts.isObjectBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (element.dotDotDotToken) continue;
        const propName = element.propertyName
          ? getPropertyNameText(element.propertyName)
          : ts.isIdentifier(element.name)
            ? element.name.text
            : null;
        if (propName === 'controller') {
          if (ts.isIdentifier(element.name)) {
            aliases.add(element.name.text);
          } else if (ts.isObjectBindingPattern(element.name)) {
            onKindPattern(element.name);
          }
        }
        walkNestedControllerBinding(element.name, onKindPattern);
      }
    } else if (ts.isArrayBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (ts.isBindingElement(element)) {
          walkNestedControllerBinding(element.name, onKindPattern);
        }
      }
    }
  };

  // 【補足】分割代入のデフォルト値付き要素 `{ controller: x = fallback }` の `x = fallback` から
  // 代入先 x だけを取り出す。
  const unwrapAssignmentTarget = (expr: ts.Expression): ts.Expression => {
    const inner = unwrapExpression(expr);
    if (
      ts.isBinaryExpression(inner) &&
      inner.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      return unwrapExpression(inner.left);
    }
    return inner;
  };

  // 【補足】walkNestedControllerBinding の「代入式版」。`({ controller: { kind: k } } = props)` のような
  // 宣言を伴わない分割代入（左辺がオブジェクトリテラルになる）を再帰的に辿る。
  const walkNestedControllerAssignment = (
    target: ts.ObjectLiteralExpression,
    onKindLiteral: (literal: ts.ObjectLiteralExpression) => void,
  ) => {
    for (const prop of target.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const propName = getPropertyNameText(prop.name);
        const nestedTarget = unwrapAssignmentTarget(prop.initializer);
        if (propName === 'controller') {
          if (ts.isIdentifier(nestedTarget)) {
            aliases.add(nestedTarget.text);
          } else if (ts.isObjectLiteralExpression(nestedTarget)) {
            onKindLiteral(nestedTarget);
          }
        } else if (ts.isObjectLiteralExpression(nestedTarget)) {
          walkNestedControllerAssignment(nestedTarget, onKindLiteral);
        }
      }
    }
  };

  // 【補足】手順 1: 別名収集の不動点反復。1 周で aliases の件数が変わらなければ打ち切る。
  // 変数宣言・引数・単純代入 `x = controller` を対象に、コントローラーを指す変数名を集める。
  let prevAliasCount = -1;
  while (aliases.size !== prevAliasCount) {
    prevAliasCount = aliases.size;
    const collectAliases = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node)) {
        const isTypedController = typeNodeReferencesControllerType(node.type);
        const isInitController =
          node.initializer !== undefined &&
          isControllerExpression(node.initializer, aliases);
        if (isTypedController || isInitController) {
          if (ts.isIdentifier(node.name)) {
            aliases.add(node.name.text);
          }
        }
        // 【補足】この段階では kind の検査はせず（空コールバック）、ネスト内の別名登録だけを行う。
        walkNestedControllerBinding(node.name, () => {});
      } else if (ts.isParameter(node)) {
        const isControllerParam =
          typeNodeReferencesControllerType(node.type) ||
          (node.initializer !== undefined &&
            isControllerExpression(node.initializer, aliases));
        if (isControllerParam && ts.isIdentifier(node.name)) {
          aliases.add(node.name.text);
        }
        walkNestedControllerBinding(node.name, () => {});
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const left = unwrapExpression(node.left);
        if (
          ts.isIdentifier(left) &&
          isControllerExpression(node.right, aliases)
        ) {
          aliases.add(left.text);
        } else if (ts.isObjectLiteralExpression(left)) {
          walkNestedControllerAssignment(left, () => {});
        }
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(sf);
  }

  // 【補足】手順 2: 収集済みの別名を使い、kind 読み取りのすべての書き方を検出して行番号を記録する。
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'kind' &&
      isControllerExpression(node.expression, aliases)
    ) {
      recordLine(node);
    } else if (
      ts.isElementAccessExpression(node) &&
      getStaticStringLiteral(node.argumentExpression) === 'kind' &&
      isControllerExpression(node.expression, aliases)
    ) {
      recordLine(node);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Reflect' &&
      node.expression.name.text === 'get' &&
      node.arguments.length >= 2 &&
      isControllerExpression(node.arguments[0]!, aliases) &&
      getStaticStringLiteral(node.arguments[1]) === 'kind'
    ) {
      recordLine(node);
    } else if (ts.isVariableDeclaration(node)) {
      const isControllerBinding =
        typeNodeReferencesControllerType(node.type) ||
        (node.initializer !== undefined &&
          isControllerExpression(node.initializer, aliases));
      if (isControllerBinding && ts.isObjectBindingPattern(node.name)) {
        inspectObjectBindingForKind(node.name);
      }
      walkNestedControllerBinding(node.name, inspectObjectBindingForKind);
    } else if (ts.isParameter(node)) {
      const isControllerParam =
        typeNodeReferencesControllerType(node.type) ||
        (node.initializer !== undefined &&
          isControllerExpression(node.initializer, aliases));
      if (isControllerParam && ts.isObjectBindingPattern(node.name)) {
        inspectObjectBindingForKind(node.name);
      }
      walkNestedControllerBinding(node.name, inspectObjectBindingForKind);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = unwrapExpression(node.left);
      if (ts.isObjectLiteralExpression(left)) {
        if (isControllerExpression(node.right, aliases)) {
          inspectObjectLiteralForKind(left);
        }
        walkNestedControllerAssignment(left, inspectObjectLiteralForKind);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return [...lines].sort((a, b) => a - b);
}

// 【補足】rootDir（通常は chat-core/）配下の全ソースについて daemon 依存を検査し、
// 違反を `ファイル => 指定子` 形式で返す。型のみの import も違反とする（chat-core は型ですら依存しない方針）。
// 判定順:
//   1. 静的に解決できない動的 import / require → 違反（安全側に倒す＝fail closed）
//   2. 指定子の文字列が daemon 系 → 違反
//   3. CSS 等のアセット → スキップ
//   4. tsconfig 設定でモジュール解決し、解決できなければ `<unresolved:...>` として違反
//      （未知のエイリアス経由で daemon を読まれても見逃さないため）
//   5. 解決後の実パスが daemon 系 → 違反
function findChatCoreDaemonViolations(rootDir: string): {
  files: string[];
  violations: string[];
} {
  const files = listSourceFilesRecursively(rootDir);
  const violations: string[] = [];
  for (const file of files) {
    const fullPath = path.join(rootDir, file);
    const sourceText = fs.readFileSync(fullPath, 'utf8');
    for (const { specifier, isUnresolvedDynamic } of extractModuleSpecifiers(
      fullPath,
      sourceText,
    )) {
      if (isUnresolvedDynamic || isDaemonSpecifier(specifier)) {
        violations.push(`${file} => ${specifier}`);
        continue;
      }
      const clean = stripQueryAndHash(specifier);
      if (NON_CODE_ASSET_RE.test(clean)) continue;
      const resolution = ts.resolveModuleName(
        clean,
        fullPath,
        COMPILER_OPTIONS,
        ts.sys,
      ).resolvedModule;
      if (!resolution) {
        violations.push(`${file} => <unresolved:${specifier}>`);
        continue;
      }
      if (isDaemonResolvedPath(path.resolve(resolution.resolvedFileName))) {
        violations.push(`${file} => ${specifier}`);
      }
    }
  }
  return { files, violations };
}

// 【補足】rootDir 配下の全ソースで controller.kind 読み取りを探し、`ファイル:行` 形式で返す。
function findChatCoreControllerKindViolations(rootDir: string): string[] {
  const files = listSourceFilesRecursively(rootDir);
  const violations: string[] = [];
  for (const file of files) {
    const fullPath = path.join(rootDir, file);
    const sourceText = fs.readFileSync(fullPath, 'utf8');
    const lines = findControllerKindAccesses(fullPath, sourceText);
    for (const line of lines) {
      violations.push(`${file}:${line}`);
    }
  }
  return violations;
}

// 【補足】collectManagedHostGraph() の結果。
// - daemonEdges: daemon 系へ「値として」依存している辺（`依存元 => 指定子`）
// - unresolvedSpecifiers: 解決できなかった import（動的 import や未知のエイリアス）
// - visitedFiles: 入口から辿り着いたローカルソースファイル一覧（探索が十分に深いかの確認用）
interface ManagedHostGraphResult {
  readonly daemonEdges: string[];
  readonly unresolvedSpecifiers: string[];
  readonly visitedFiles: string[];
}

// 【補足】entryFile（managed-host.tsx）から import を幅優先探索（BFS、queue を使う）で辿り、
// 実行時に読み込まれうる依存グラフ全体を調べる。chat-core 検査との違い:
//   - 型のみの import は無視する（コンパイル後に消え、managed 版バンドルに入らないため）。
//   - 外部ライブラリ（node_modules）や .d.ts の中までは辿らず、パッケージ内のローカルソースだけを辿る。
//   - 相対パス・`@/`・`@qwen-code/web-shell/` で始まるのにローカルソースへ解決できないものは
//     「解決失敗」として報告する（エイリアス設定ミスで探索が途切れるのを見逃さないため）。
// baseDir は結果の相対パス表示の基準。テストでは一時ディレクトリを渡して入口を差し替える。
function collectManagedHostGraph(
  entryFile: string,
  baseDir: string = CLIENT_ROOT,
): ManagedHostGraphResult {
  const resolvedEntry = path.resolve(entryFile);
  const visited = new Set<string>([resolvedEntry]);
  const queue = [resolvedEntry];
  const daemonEdges = new Set<string>();
  const unresolvedSpecifiers = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const relCurrent = path.relative(baseDir, current).replace(/\\/g, '/');
    const sourceText = fs.readFileSync(current, 'utf8');

    for (const {
      specifier,
      isTypeOnly,
      isUnresolvedDynamic,
    } of extractModuleSpecifiers(current, sourceText)) {
      if (isTypeOnly) continue;
      if (isUnresolvedDynamic) {
        unresolvedSpecifiers.add(`${relCurrent} => ${specifier}`);
        continue;
      }
      if (isDaemonSpecifier(specifier)) {
        daemonEdges.add(`${relCurrent} => ${specifier}`);
        continue;
      }

      const clean = stripQueryAndHash(specifier);
      if (NON_CODE_ASSET_RE.test(clean)) {
        continue;
      }

      const resolution = ts.resolveModuleName(
        clean,
        current,
        COMPILER_OPTIONS,
        ts.sys,
      ).resolvedModule;

      if (!resolution) {
        unresolvedSpecifiers.add(`${relCurrent} => ${specifier}`);
        continue;
      }

      const resolvedPath = path.resolve(resolution.resolvedFileName);
      if (isDaemonResolvedPath(resolvedPath)) {
        daemonEdges.add(`${relCurrent} => ${specifier}`);
        continue;
      }

      const isLocalSource =
        !resolution.isExternalLibraryImport &&
        !resolvedPath.endsWith('.d.ts') &&
        !resolvedPath.includes(`${path.sep}node_modules${path.sep}`) &&
        (resolvedPath.startsWith(`${PACKAGE_ROOT}${path.sep}`) ||
          resolvedPath.startsWith(`${path.resolve(baseDir)}${path.sep}`));

      if (isLocalSource) {
        if (!visited.has(resolvedPath)) {
          visited.add(resolvedPath);
          queue.push(resolvedPath);
        }
        continue;
      }

      if (
        clean.startsWith('.') ||
        clean.startsWith('@/') ||
        clean.startsWith('@qwen-code/web-shell/')
      ) {
        unresolvedSpecifiers.add(`${relCurrent} => ${specifier}`);
      }
    }
  }

  return {
    daemonEdges: [...daemonEdges].sort(),
    unresolvedSpecifiers: [...unresolvedSpecifiers].sort(),
    visitedFiles: [...visited]
      .map((f) => path.relative(baseDir, f).replace(/\\/g, '/'))
      .sort(),
  };
}

// 【補足】前半 3 つの it は「実際のリポジトリ」に対する境界チェック本体、
// 後半 3 つの it は一時ファイルや合成ソースを使い、検出ロジック自体が抜け道を拾えることを確かめる
// 「テストのためのテスト」。検査ロジックが壊れて常に空配列を返すと、本体テストが無条件に通ってしまうため。
describe('chat-core and managed-host boundary guards', () => {
  // 【補足】chat-core/ 配下の全ソースに daemon 依存が 1 つもないことを確認する。
  // files.length > 0 は「走査対象が空で素通りしていない」ことの確認、
  // テストファイルが含まれないことは listSourceFilesRecursively の除外が効いていることの確認。
  it('enforces zero daemon imports (value or type, static or dynamic) recursively across chat-core/**', () => {
    const { files, violations } = findChatCoreDaemonViolations(CHAT_CORE_DIR);
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => /\.test\.(?:[cm]?[jt]sx?)$/.test(f))).toBe(false);
    expect(violations).toEqual([]);
  });

  // 【補足】chat-core/ 配下で controller.kind による daemon/managed 分岐が行われていないことを確認する。
  it('enforces zero controller.kind reads across chat-core/**', () => {
    expect(findChatCoreControllerKindViolations(CHAT_CORE_DIR)).toEqual([]);
  });

  // 【補足】managed-host.tsx から推移的に辿れる全ファイルに daemon への値 import がなく、
  // 解決できない import もないことを確認する。visitedFiles に主要コンポーネントが含まれることを
  // 確かめているのは、探索が途中で途切れて「何も見ていないから違反ゼロ」になっていないことの保証。
  it('enforces zero transitive daemon value-import edges and zero unresolved imports from managed-host.tsx', () => {
    const { daemonEdges, unresolvedSpecifiers, visitedFiles } =
      collectManagedHostGraph(MANAGED_HOST_ENTRY);
    expect(visitedFiles).toEqual(
      expect.arrayContaining([
        'ManagedAgentWebShell.tsx',
        'components/managed/ManagedSessionsPage.tsx',
        'chat-core/ChatSurface.tsx',
        'components/ChatEditor.tsx',
        'components/TranscriptViewport.tsx',
        'components/messages/SystemMessage.tsx',
        'components/artifacts/TurnOutputs.tsx',
      ]),
    );
    expect(unresolvedSpecifiers).toEqual([]);
    expect(daemonEdges).toEqual([]);
  });

  // 【補足】一時ディレクトリにわざと違反だらけのファイルを作り、検出漏れがないことを確認する。
  // 型のみ import・SDK ルート・インライン import 型・変数引数の import()/テンプレート import()/require()・
  // 未知のエイリアスがすべて違反として列挙され、一方で *.test.tsx は走査対象外になることを検証する。
  // try/finally で一時ディレクトリを必ず削除し、他のテストやディスクに影響を残さない。
  it('catches nested chat-core daemon imports, @qwen-code/sdk root, inline import() types, and computed dynamic imports', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-core-guard-'));
    try {
      const nestedDir = path.join(tempDir, 'messages');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'StatusRegion.tsx'),
        [
          `import type { DaemonHttpError } from '@qwen-code/sdk/daemon';`,
          `import { DaemonClient } from '@qwen-code/sdk';`,
          `type Inline = import('@qwen-code/sdk/daemon').DaemonEvent;`,
          `const dynamicLoad = (p: string) => import(p);`,
          `const templatedLoad = (name: string) => import(\`../../daemon/\${name}.js\`);`,
          `const cjsLoad = (p: string) => require(p);`,
          `import type { Hidden } from '@unmodeled/alias';`,
          `export { dynamicLoad, templatedLoad, cjsLoad, type DaemonHttpError, type Inline, type Hidden, DaemonClient };`,
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(nestedDir, 'StatusRegion.test.tsx'),
        `import { DaemonHttpError } from '@qwen-code/sdk/daemon';\nexport { DaemonHttpError };\n`,
      );

      const { files, violations } = findChatCoreDaemonViolations(tempDir);
      expect(files).toEqual(['messages/StatusRegion.tsx']);
      expect(violations).toEqual([
        'messages/StatusRegion.tsx => @qwen-code/sdk/daemon',
        'messages/StatusRegion.tsx => @qwen-code/sdk',
        'messages/StatusRegion.tsx => @qwen-code/sdk/daemon',
        'messages/StatusRegion.tsx => <unresolved-dynamic>',
        'messages/StatusRegion.tsx => <unresolved-dynamic>',
        'messages/StatusRegion.tsx => <unresolved-require>',
        'messages/StatusRegion.tsx => <unresolved:@unmodeled/alias>',
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】合成ソースの各行に controller.kind の様々な書き方を並べ、期待する行番号だけが検出されることを確認する。
  // 1〜3 行目（コメント内の文字列・interface 宣言の kind・無関係な operation.kind）は検出されてはならず、
  // 4〜19 行目の各書き方（別名・分割代入・Reflect.get 等）はすべて検出されなければならない。
  it('catches all controller.kind spellings while ignoring comments, type declarations, and operation.kind', () => {
    const source = [
      `// controller.kind in comment is ignored`,
      `interface SessionChatController { readonly kind: 'daemon' | 'managed'; }`,
      `const opKind = operation.kind === 'cancel';`,
      `const a = controller.kind;`,
      `const b = props.controller?.kind;`,
      `const c = controller['kind'];`,
      `const { kind } = controller;`,
      `const { kind: k2 } = props.controller;`,
      `function Surface({ controller: { kind: k3 } }: { controller: SessionChatController }) { return k3; }`,
      `function readTyped({ kind: k4 }: SessionChatController) { return k4; }`,
      `function readTypedParam(c: SessionChatController) { return c.kind; }`,
      `function readIndexedParam(c: ChatSurfaceProps['controller']) { return c.kind; }`,
      `function readDefaultParam({ kind: k8 } = controller) { return k8; }`,
      `const alias = controller; const d = alias.kind;`,
      `const { controller: renamed } = props; const { kind: k5 } = renamed;`,
      `const fallback = (props.controller ?? other).kind;`,
      `let k6; ({ kind: k6 } = controller);`,
      `let k7; ({ controller: { kind: k7 } = fallbackCtrl } = props);`,
      `const e = Reflect.get(controller, 'kind');`,
    ].join('\n');

    expect(findControllerKindAccesses('synthetic.tsx', source)).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);
  });

  // 【補足】依存グラフ探索について次を確認する:
  //   - 型のみの `import type { DaemonClient }` は無視されるが、値の import は daemonEdges に入る。
  //   - tsconfig のパスエイリアス `@qwen-code/web-shell/transcript` が実ファイル（transcript.ts）に解決され、
  //     その先（McpStatusMessage.tsx → daemon-react-sdk）まで辿られる。
  //   - 未知のエイリアスや変数引数の import() は unresolvedSpecifiers に入る（見逃さず失敗側に倒す）。
  it('resolves tsconfig path aliases such as @qwen-code/web-shell/transcript into its subtree and fails closed on unmodeled aliases or computed imports', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'managed-host-graph-'),
    );
    try {
      const entryPath = path.join(tempDir, 'entry.ts');
      fs.writeFileSync(
        entryPath,
        [
          `import { WebShellTranscript } from '@qwen-code/web-shell/transcript';`,
          `import { something } from '@unmodeled/alias';`,
          `import { DaemonHttpError } from '@qwen-code/sdk';`,
          `import type { DaemonClient } from '@qwen-code/sdk';`,
          `const dynamicLoad = (p: string) => import(p);`,
          `export { WebShellTranscript, something, DaemonHttpError, dynamicLoad, type DaemonClient };`,
        ].join('\n'),
      );

      const result = collectManagedHostGraph(entryPath, tempDir);
      expect(result.daemonEdges).toContain('entry.ts => @qwen-code/sdk');
      expect(
        result.visitedFiles.some((file) => file.endsWith('transcript.ts')),
      ).toBe(true);
      expect(
        result.daemonEdges.some((edge) =>
          edge.endsWith(
            'McpStatusMessage.tsx => @qwen-code/web-shell/daemon-react-sdk',
          ),
        ),
      ).toBe(true);
      expect(result.unresolvedSpecifiers).toEqual([
        'entry.ts => <unresolved-dynamic>',
        'entry.ts => @unmodeled/alias',
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
