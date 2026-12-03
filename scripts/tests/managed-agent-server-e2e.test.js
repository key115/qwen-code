/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// managed-agent-server（Java 製のホスト型エージェントサーバー）向け E2E ランナー
// scripts/run-managed-agent-server-e2e.ts（`npm run test:e2e:managed-agent-server` 等で実行）と、
// 関連する Dockerfile・CI ワークフロー・ドキュメントの「契約」を静的に検査するメタテスト。
// 本物の E2E は MySQL や Java サーバーを起動するため重く CI でしか回らない。そこで
// このファイルではランナーのソースを文字列や TypeScript AST として読み、
// 「SQL が実在するテーブル/カラムだけを参照しているか」「必要な配線が残っているか」等を
// 軽量に検証し、E2E が黙って壊れる（偽の green になる）のを防ぐ。
// 一部のテストはランナー内の関数を抜き出して（extracted 系ヘルパー）実際に実行する。
// 実行方法: リポジトリルートで `npx vitest run scripts/tests/managed-agent-server-e2e.test.js`（推測）。

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import {
  createSourceFile,
  forEachChild,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConstructorDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isMethodDeclaration,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isSatisfiesExpression,
  isSetAccessorDeclaration,
  isStringLiteral,
  isTypeAssertionExpression,
  isVariableDeclaration,
  isVariableStatement,
  ScriptTarget,
  SyntaxKind,
  transpileModule,
} from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { fakeToolCall } from '../../integration-tests/fake-openai-server.js';
import { ApprovalMode } from '../../packages/core/src/config/approval-mode.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  wrapSystemReminder,
} from '../../packages/core/src/core/environmentContext.js';
import { getPermissionContextSnapshot } from '../../packages/core/src/core/permission-context.js';
import { QWEN_SERVER_TOKEN_ENV } from '../../packages/cli/src/serve/channel-worker-env.js';
import { HOSTED_HARNESS_CAPABILITY_DIGEST_ENV } from '../../packages/cli/src/serve/hosted-harness-contract.js';
import { validateHostedHarnessProfile } from '../../packages/cli/src/serve/hosted-harness-profile.js';

// 【補足】リポジトリルートからの相対パスでファイルを UTF-8 文字列として読む小さなヘルパー。
// import.meta.url（ESM でこのファイル自身の URL。Java の getClass().getResource() に近い）を基準にする。
const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

// The contract COPY lines must sit in the jar-building stage (the first FROM)
// AND before the RUN that builds the jar: a COPY placed after the build reaches
// the image too late to land on the classpath, so the packaged jar silently
// lacks the asset. Returns the includes whose COPY is missing from that
// pre-build slice. Dockerfile instructions are case-insensitive and may span
// backslash continuations, so logical lines are joined before scanning; if the
// jar build cannot be located the ordering is unverifiable and every include is
// reported missing (fail closed) rather than blessing the whole stage.
//
// 日本語
// 契約（contract）ファイルの COPY 行は、jar をビルドするステージ（最初の FROM）にあり、
// かつ jar をビルドする RUN より前に置かれていなければならない。ビルド後に COPY しても
// イメージへの到着が遅すぎてクラスパスに載らず、パッケージされた jar から資産が黙って欠落する。
// この関数は「ビルド前の範囲に COPY が無い include」の一覧を返す。Dockerfile の命令は
// 大文字小文字を区別せず、行末バックスラッシュで継続できるため、走査前に論理行へ結合する。
// jar ビルドの RUN が見つからない場合は順序を検証できないので、ステージ全体を合格扱いにせず
// すべての include を欠落として報告する（fail closed: 判断できないときは失敗側に倒す）。
// 【補足】手順: (1) 最初の FROM 以降〜次の FROM までを取り出す (2) `\` 継続行を結合
// (3) 空行・# コメントを除外 (4) `RUN ... mvn ...` の位置を探す (5) それより前に
// 該当 include の COPY があるかを判定する。
const contractCopiesMissingBeforeBuild = (dockerfile, includes) => {
  const buildStage = dockerfile.split(/^FROM\s/im)[1] ?? '';
  const logical = [];
  for (const raw of buildStage.split('\n')) {
    const line = raw.trim();
    const prev = logical[logical.length - 1];
    if (prev !== undefined && prev.endsWith('\\')) {
      logical[logical.length - 1] = `${prev.slice(0, -1).trimEnd()} ${line}`;
    } else {
      logical.push(line);
    }
  }
  const lines = logical.filter((line) => line && !line.startsWith('#'));
  const buildRun = lines.findIndex(
    (line) => /^RUN\b/i.test(line) && /\bmvn\b/i.test(line),
  );
  if (buildRun < 0) {
    return [...includes];
  }
  const beforeBuild = lines.slice(0, buildRun);
  return includes.filter(
    (include) =>
      !beforeBuild.some(
        (line) =>
          /^COPY\b/i.test(line) &&
          line.includes(
            `packages/core/src/managed-runtime/contracts/${include} packages/core/src/managed-runtime/contracts/`,
          ),
      ),
  );
};

// Repo-root script mentions, bare or ./-prefixed. A package-relative tail such
// as packages/foo/scripts/bar.js is not a root mention, so the lookbehind
// still rejects a `scripts/` preceded by a path character.
// リポジトリルート直下の scripts/ への言及（素のまま、または ./ 付き）を抽出する。
// packages/foo/scripts/bar.js のようなパッケージ相対の末尾はルートへの言及ではないので、
// 否定の後読み（lookbehind `(?<!...)`）でパス文字が直前にある `scripts/` を除外する。
// 【補足】結果は Set で重複排除し、先頭の ./ を外して正規化した配列になる。
const namedScripts = (text) => [
  ...new Set(
    [...text.matchAll(/(?<![\w./-])(?:\.\/)?scripts\/[\w./-]*[\w-]/g)].map(
      (match) => match[0].replace(/^\.\//, ''),
    ),
  ),
];

// Fenced shell blocks of a markdown text, bodies only; language-less fences
// are invisible to this scan.
// Markdown テキスト中のシェル用フェンスコードブロック（```bash 等）の本文だけを返す。
// 言語指定のないフェンスはこの走査では見えない（対象外）。
const fencedShellBlocks = (text) =>
  [
    ...text.matchAll(/```[ \t]*(?:bash|sh|shell|console|zsh)\n([\s\S]*?)```/g),
  ].map((match) => match[1]);

// A type assertion, a non-null assertion and parentheses do not change the
// expression, so the readers that resolve an expression strip them here.
// 型アサーション（`x as T` / `<T>x`）、非 null アサーション（`x!`）、括弧、`satisfies` は
// 式の意味を変えないので、式を解決する読み取り処理はここでそれらを剥がす。
// 【補足】TypeScript の AST ノードを対象にした処理。Java のキャストと違い TS の `as` は
// 実行時に何もしないため、静的解析では透過的に扱ってよい。
const unwrap = (node) => {
  let current = node;
  while (
    current !== undefined &&
    (isParenthesizedExpression(current) ||
      isAsExpression(current) ||
      isTypeAssertionExpression(current) ||
      isNonNullExpression(current) ||
      isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
};

// The literal text of a string or untagged template node, or undefined. One
// extractor shared by the AST helpers below: a call id and a minted-id key mean
// the same thing whether they are spelled as a string or a template, and two
// copies of this predicate drifted apart once already.
// 文字列リテラル、または置換を含まない（タグなし）テンプレートリテラルのノードの文字列値を返し、
// それ以外なら undefined を返す。下の AST ヘルパー群で共有する唯一の抽出器。
// call id や minted-id のキーは文字列でもテンプレートでも同じ意味なので、両方を同様に扱う。
// この判定のコピーが 2 つあったときに一度食い違ったことがあるため、1 か所にまとめている。
const literalText = (node) => {
  if (node === undefined) return undefined;
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  // A concatenation of literals is still a literal: `'loop-' + 'classifier'`
  // names the same call id as `'loop-classifier'`, so it is equally
  // attributable.
  // リテラル同士の連結もリテラルとみなす: `'loop-' + 'classifier'` は
  // `'loop-classifier'` と同じ call id を指すので、同様に出所を特定できる。
  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.PlusToken
  ) {
    const left = literalText(unwrap(node.left));
    const right = literalText(unwrap(node.right));
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  return undefined;
};

// The classifier delegation, as a bounded property: exactly two calls, each
// passing its own literal call id, each inside a callback handed to
// startFakeOpenAIServer. Nothing here enumerates what may surround a call.
// Eleven review rounds measured that every inventory layered on top of this —
// answer sites, write attribution, member keys, arm spellings — grew a fresh
// false green and a fresh false red for each one closed, until the pin was
// larger than the scanner this change retired (518 vs 309 non-comment lines)
// while still failing in both directions. Those inventories are retired by
// decision; the executed decision test and the packaged /loop arms own the
// behaviour, and the design record lists what this pin does not judge.
//
// 日本語
// classifier（/loop の分類器応答）への委譲を「範囲を限定した性質」として検査する:
// 呼び出しはちょうど 2 回、それぞれ固有のリテラル call id を渡し、それぞれが
// startFakeOpenAIServer に渡されたコールバックの内側にあること。呼び出しの周囲に
// 何があってよいかは列挙しない。11 回のレビューで、この上に積んだ棚卸し（応答箇所、
// 書き込みの帰属、メンバーキー、分岐の綴り）は 1 つ塞ぐたびに新たな偽 green と偽 red を
// 生み、ピン（固定検査）が退役させたスキャナより大きくなった（非コメント行 518 対 309）のに
// なお双方向で誤判定した。そのため棚卸しは方針として廃止した。実際の振る舞いは
// 実行される判定テストとパッケージ化された /loop の分岐が保証し、このピンが判定しない
// 範囲は設計記録に列挙されている。
// 【補足】処理の流れ: (1) ランナーのソースを TS の AST に変換 (2) 全宣言を収集
// (3) startFakeOpenAIServer に渡された関数（フェイク）を収集 (4) loopClassifierResponse の
// 呼び出しごとに call id・所属フェイク・行番号を記録して { calls } を返す。
// 判定自体は下の delegationViolations() が行う。
const classifierDelegation = (text) => {
  const file = createSourceFile('runner.ts', text, ScriptTarget.Latest, true);
  const isFn = (node) =>
    isFunctionDeclaration(node) ||
    isFunctionExpression(node) ||
    isArrowFunction(node) ||
    isMethodDeclaration(node) ||
    isGetAccessorDeclaration(node) ||
    isSetAccessorDeclaration(node) ||
    isConstructorDeclaration(node);
  const enclosingFn = (node) => {
    for (let current = node.parent; current; current = current.parent) {
      if (isFn(current)) return current;
    }
    return undefined;
  };
  // Every declaration of a name counts, with an initializer or not: a bare
  // `let x;` elsewhere still makes the name ambiguous, and an acceptance must
  // not guess which binding a lookup happened to find.
  // 名前の宣言は初期化子の有無にかかわらずすべて数える: 別の場所に素の `let x;` が
  // あるだけでも名前は曖昧になり、検査を通す側が「たまたま見つかった束縛」を推測で選んではならない。
  // 【補足】Map<名前, { count, initializer }>。count が 1 のときだけ resolve() で辿れる。
  const declarations = new Map();
  const collectDeclarations = (node) => {
    const record = (name, value) => {
      const seen = declarations.get(name);
      declarations.set(name, {
        count: (seen?.count ?? 0) + 1,
        // Keep the first initializer: the count is what makes a second
        // declaration ambiguous, so it must be the clause that rejects.
        // 最初の初期化子を保持する: 2 つ目の宣言を曖昧にするのは count なので、
        // 拒否を担うのは count の条件でなければならない。
        initializer: seen === undefined ? value : seen.initializer,
      });
    };
    if (isVariableDeclaration(node)) {
      if (isIdentifier(node.name)) {
        record(node.name.text, node.initializer);
      } else {
        // A binding pattern declares names too. `const { skillFake } = f()`
        // competes with a `const skillFake = …` just as a second const does,
        // and its source is not enumerable, so every name it binds counts.
        // 分割代入のパターンも名前を宣言する。`const { skillFake } = f()` は 2 つ目の const と
        // 同様に `const skillFake = …` と競合し、その値の出所は列挙できないので、
        // パターンが束縛するすべての名前を（初期化子なしとして）数える。
        const walk = (child) => {
          if (isBindingElement(child) && isIdentifier(child.name)) {
            record(child.name.text, undefined);
          }
          forEachChild(child, walk);
        };
        walk(node.name);
      }
    } else if (isFunctionDeclaration(node) && node.name !== undefined) {
      // A named function declaration binds its name just as a const does, so a
      // fake passed by reference resolves whether it was written as an arrow
      // or as `function skillFake(...) {}`.
      // 名前付き関数宣言も const と同様に名前を束縛する。これにより参照で渡された
      // フェイクが、アロー関数で書かれていても `function skillFake(...) {}` でも解決できる。
      record(node.name.text, node);
    }
    forEachChild(node, collectDeclarations);
  };
  // 【補足】識別子を宣言の初期化子へ辿って実体のノードを返す。同名宣言が複数ある、
  // 未宣言、または循環参照（a = b, b = a）の場合は undefined（判定不能）を返す。
  const resolve = (node) => {
    const seen = new Set();
    let current = unwrap(node);
    while (current !== undefined && isIdentifier(current)) {
      if (seen.has(current.text)) return undefined;
      seen.add(current.text);
      const entry = declarations.get(current.text);
      if (entry === undefined || entry.count !== 1) return undefined;
      current = unwrap(entry.initializer);
    }
    return current;
  };
  // The callbacks handed to startFakeOpenAIServer, by resolution rather than by
  // spelling: an inline arrow, a hoisted const or a named declaration alike.
  // startFakeOpenAIServer に渡されたコールバックを、綴りではなく解決結果で集める:
  // インラインのアロー関数、巻き上げた const、名前付き関数宣言のいずれでも同じに扱う。
  const fakes = new Set();
  const collectFakes = (node) => {
    if (
      isCallExpression(node) &&
      isIdentifier(unwrap(node.expression)) &&
      unwrap(node.expression).text === 'startFakeOpenAIServer'
    ) {
      const fn = resolve(node.arguments[0]);
      if (fn !== undefined && isFn(fn)) fakes.add(fn);
    }
    forEachChild(node, collectFakes);
  };
  // The nearest enclosing function must itself be a registered callback. An
  // earlier rule walked outwards and stopped at four class-member kinds, which
  // judged a class method but credited the same closure written as an object
  // property, a parenthesized field, or a plain nested arrow — measured. One
  // containment question has no such spellings to enumerate.
  // 最も内側の囲み関数そのものが、登録済みコールバックでなければならない。以前の規則は
  // 外側へ辿って 4 種類のクラスメンバーで止まっていたため、クラスメソッドは判定できても、
  // 同じクロージャをオブジェクトのプロパティ、括弧付きフィールド、ただの入れ子アロー関数で
  // 書くと合格扱いになってしまった（実測済み）。「包含されているか」という 1 つの問いなら、
  // 列挙すべき綴りのバリエーションが存在しない。
  const fakeOf = (node) => {
    const fn = enclosingFn(node);
    return fn !== undefined && fakes.has(fn) ? fn : undefined;
  };
  const calls = [];
  const visit = (node) => {
    if (
      isCallExpression(node) &&
      isIdentifier(unwrap(node.expression)) &&
      unwrap(node.expression).text === 'loopClassifierResponse'
    ) {
      const fake = fakeOf(node);
      calls.push({
        // Resolved, not matched: a hoisted or const-bound id names the same
        // literal as an inline one, and the sibling clauses resolve too.
        // 一致ではなく解決で求める: 巻き上げや const に束縛した id もインラインの id と
        // 同じリテラルを指し、兄弟の判定条件も同じく解決を使う。
        callId: literalText(resolve(node.arguments[1])),
        fake: fake !== undefined,
        fn: fake === undefined ? -1 : fake.pos,
        line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        text: node.getText(file).slice(0, 80),
      });
    }
    forEachChild(node, visit);
  };
  collectDeclarations(file);
  collectFakes(file);
  visit(file);
  return { calls };
};

// The pin's judgement, named clause by clause so one predicate serves both the
// real-source pin and the hostile-source control — two copies of this logic
// would drift, and the control is what proves each clause load-bearing.
// ピンの判定を条件ごとに名前を付けて表したもの。1 つの判定関数を、実ソースへのピンと
// 悪意あるソースを使った対照実験（control）の両方で使う。ロジックを 2 つ書くと食い違い、
// 各条件が実際に効いている（load-bearing）ことを証明するのが対照実験の役目だからである。
// 【補足】戻り値は違反名の配列（'call-count' / 'literal-call-ids' / 'in-fake-callback' /
// 'distinct-callbacks'）。空配列なら合格。
const delegationViolations = (delegation) => {
  const violations = [];
  if (delegation.calls.length !== 2) violations.push('call-count');
  const ids = delegation.calls.map((call) => call.callId);
  // A literal id is attributable; two arms sharing one id are not told apart.
  // リテラルの id なら出所を特定できる。2 つの分岐が同じ id を共有すると区別できない。
  if (
    ids.some((id) => typeof id !== 'string') ||
    new Set(ids).size !== ids.length
  ) {
    violations.push('literal-call-ids');
  }
  if (delegation.calls.some((call) => !call.fake)) {
    violations.push('in-fake-callback');
  }
  if (
    new Set(delegation.calls.map((call) => call.fn)).size !==
    delegation.calls.length
  ) {
    violations.push('distinct-callbacks');
  }
  return [...new Set(violations)];
};

// The minted-id call sites and their loud-failure fallbacks, as structure: a
// raw-text match over the whole runner is satisfied by a commented-out copy or
// a duplicate in another arm, neither of which wires anything. The parser
// cannot see comments, and each site carries the binding it initializes and
// the create-call id it filters by.
// 採番された（minted）スケジュール id の呼び出し箇所と、その「大きな音で失敗する」フォールバックを
// 構造として取り出す。ランナー全体への生テキスト一致だと、コメントアウトされたコピーや
// 別分岐の重複でも満たされてしまうが、それらは何も配線していない。パーサーはコメントを
// 見ないので、各呼び出し箇所が初期化する束縛名と、絞り込みに使う create 呼び出しの id を持てる。
// 【補足】calls: mintedScheduleId(...) の呼び出し（代入先の変数名と第 2 引数の id）、
// fallbacks: `createdId ?? 'missing-schedule-id'` という式のテキスト一覧。
const mintedIdWiring = (text) => {
  const file = createSourceFile('runner.ts', text, ScriptTarget.Latest, true);
  const calls = [];
  const fallbacks = [];
  const visit = (node) => {
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === 'mintedScheduleId'
    ) {
      const parent = node.parent;
      calls.push({
        boundTo:
          isVariableDeclaration(parent) && isIdentifier(parent.name)
            ? parent.name.text
            : undefined,
        createCallId: literalText(node.arguments[1]),
      });
    }
    if (
      isBinaryExpression(node) &&
      node.operatorToken.kind === SyntaxKind.QuestionQuestionToken &&
      isIdentifier(node.left) &&
      node.left.text === 'createdId' &&
      literalText(node.right) === 'missing-schedule-id'
    ) {
      fallbacks.push(node.getText(file));
    }
    forEachChild(node, visit);
  };
  visit(file);
  return { calls, fallbacks };
};

// 【補足】ランナー scripts/run-managed-agent-server-e2e.ts 本体に対する検査をまとめた describe。
// 大きく分けて (a) ソース文字列/AST に対する静的な「ピン」検査と、(b) load() でランナー内の
// 関数を抜き出し、フェイクの依存を注入して実際に動かす単体検査の 2 種類がある。
describe('managed-agent-server e2e runner', () => {
  // 【補足】ランナーの SQL が参照する qwen_managed_agent.<テーブル> がすべて、Flyway の
  // 基準スキーマ V1__managed_schema.sql に CREATE TABLE で存在することを確認する。
  // スキーマ側でテーブルが改名・削除されたのに E2E が古い名前を参照し続ける事故を防ぐ。
  it('queries tables from the shared fresh-database baseline', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    const baseline = read(
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql',
    );
    const tables = new Set(
      [...baseline.matchAll(/CREATE TABLE (\w+)/g)].map((match) => match[1]),
    );
    const queried = new Set(
      [...source.matchAll(/qwen_managed_agent\.(\w+)/g)].map(
        (match) => match[1],
      ),
    );
    expect(queried.size).toBeGreaterThan(0);
    for (const table of queried) {
      expect(
        tables.has(table),
        `E2E table ${table} is absent from canonical V1`,
      ).toBe(true);
    }
  });

  // Column identifiers named by the runner's single-table ma_public_event
  // queries. Interpolated SQL fragments are expanded so a typo inside
  // ${sessionFilter} stays visible, and quoted literals are stripped so a value
  // like LIKE 'agent.%' cannot pose as a column (R5-1, both directions).
  // ランナーの「ma_public_event だけを対象とする単一テーブル SQL」が名指しするカラム識別子を集める。
  // 補間された SQL 断片（${sessionFilter} など）は展開するので、断片内のタイプミスも見える。
  // 引用符付きリテラルは取り除くので、LIKE 'agent.%' のような値がカラムに見えることはない
  // （レビュー指摘 R5-1 の双方向: 見逃しと誤検知の両方を防ぐ）。
  // 【補足】手順: (1) `const 名前 = \`...\`` 形式の断片を Map に登録 (2) SQL らしきテンプレート
  // リテラルを列挙 (3) 他テーブルを含むものは除外 (4) ${...} を最大深さ 4 まで再帰展開
  // （未知の式は ' ? ' に置換）(5) '...' リテラルを空にする (6) 英小文字トークンから SQL
  // キーワードを除いた残りをカラム名候補として返す。
  const maPublicEventColumns = (source) => {
    const fragments = new Map();
    for (const m of source.matchAll(/const (\w+) = `([^`]*)`/g)) {
      fragments.set(m[1], m[2]);
    }
    const expand = (sql, depth) =>
      depth > 4
        ? sql
        : sql.replace(/\$\{([^}]*)\}/g, (_whole, expr) => {
            const name = expr.trim();
            return fragments.has(name)
              ? expand(fragments.get(name), depth + 1)
              : ' ? ';
          });
    const keywords = new Set([
      'select',
      'from',
      'where',
      'and',
      'or',
      'not',
      'order',
      'group',
      'by',
      'count',
      'sum',
      'distinct',
      'hex',
      'sha2',
      'limit',
      'desc',
      'asc',
      'true',
      'false',
      'null',
      'as',
      'on',
      'in',
      'is',
      'like',
      'case',
      'when',
      'then',
      'else',
      'end',
      'qwen_managed_agent',
      'ma_public_event',
    ]);
    const named = new Set();
    for (const match of source.matchAll(/`([^`]*ma_public_event[^`]*)`/g)) {
      let sql = match[1];
      const tables = [...sql.matchAll(/qwen_managed_agent\.(\w+)/g)].map(
        (m) => m[1],
      );
      // Multi-table dumps name other tables' columns too; only reconcile the
      // single-table ma_public_event queries.
      // 複数テーブルをダンプするクエリは他テーブルのカラムも含むので、照合するのは
      // ma_public_event 単独のクエリだけにする。
      if (tables.some((table) => table !== 'ma_public_event')) continue;
      sql = expand(sql, 0);
      sql = sql.replace(/'[^']*'/g, " '' ");
      for (const token of sql.matchAll(/[a-z][a-z_]+/g)) {
        if (!keywords.has(token[0])) named.add(token[0]);
      }
    }
    return named;
  };

  // 【補足】V1 スキーマの CREATE TABLE ma_public_event (...) の本文からカラム一覧を作り、
  // ランナーの SQL が名指しするカラムがすべて実在することを確認する（レビュー指摘 R4-1）。
  // is_terminal の存在確認は、スキーマ解析そのものが空振りしていないことの番兵。
  it('names only real ma_public_event columns in its single-table SQL (R4-1)', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    const baseline = read(
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql',
    );
    const tableBody =
      baseline
        .split('CREATE TABLE ma_public_event (')[1]
        ?.split(') ENGINE=')[0] ?? '';
    const columns = new Set(
      [...tableBody.matchAll(/^\s+([a-z_]+)\s/gm)].map((match) => match[1]),
    );
    expect(columns.has('is_terminal')).toBe(true);
    const named = maPublicEventColumns(source);
    expect(named.size).toBeGreaterThan(0);
    for (const column of named) {
      expect(
        columns.has(column),
        `ma_public_event column ${column} is absent from canonical V1`,
      ).toBe(true);
    }
  });

  it('the ma_public_event column guard ignores literal values and sees interpolated typos (R5-1)', () => {
    // (a) A quoted value must not be mistaken for a column: LIKE 'agent.%'
    // contributes no `agent` token, so valid SQL does not red the guard.
    // (a) 引用符付きの値をカラムと誤認してはならない: LIKE 'agent.%' から `agent` トークンは
    // 生じないので、正しい SQL でガードが失敗（red）しないこと。
    const literal = maPublicEventColumns(
      'const q = `SELECT event_type FROM qwen_managed_agent.ma_public_event ' +
        "WHERE event_type LIKE 'agent.%'`;",
    );
    expect(literal.has('event_type')).toBe(true);
    expect(literal.has('agent')).toBe(false);
    // (b) A column misspelled inside an interpolated fragment must surface
    // rather than being blanked away with the interpolation.
    // (b) 補間された断片の中でカラム名を綴り間違えた場合（sessoin_id）、補間ごと消されずに
    // 検出されること。
    const typo = maPublicEventColumns(
      'const sessionFilter = `sessoin_id=${sqlString(session.id)}`;\n' +
        'const q = `SELECT sequence_id FROM qwen_managed_agent.ma_public_event ' +
        'WHERE ${sessionFilter}`;',
    );
    expect(typo.has('sequence_id')).toBe(true);
    expect(typo.has('sessoin_id')).toBe(true);
  });

  // 【補足】ランナーのソースから、指定した名前のトップレベル関数宣言/変数宣言だけを抜き出し、
  // transpileModule で型注釈を落とした JavaScript 文字列にして返す。
  // 下の load() と組み合わせ、ランナーを丸ごと起動せずに個々の関数を単体テストするための仕組み。
  const extracted = (names) => {
    const source = createSourceFile(
      'runner.ts',
      read('scripts/run-managed-agent-server-e2e.ts'),
      ScriptTarget.Latest,
      true,
    );
    const text = source.statements
      .filter(
        (node) =>
          (isFunctionDeclaration(node) && names.includes(node.name?.text)) ||
          (isVariableStatement(node) &&
            node.declarationList.declarations.some((declaration) =>
              names.includes(declaration.name.getText(source)),
            )),
      )
      .map((node) => node.getText(source))
      .join('\n');
    return transpileModule(text, {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
  };

  // waitUntil calls childExited, so its extraction list must name the
  // predicate: a free identifier in generated code resolves against the
  // global scope, and the early-exit branch would die with a ReferenceError
  // that points at the runner instead of at this harness's extraction list.
  // One inventory with one loader — pasted copies drift, and the drift reds
  // a test whose author did not touch it while the other copies stay
  // silently stale.
  // waitUntil は childExited を呼ぶので、抽出リストにはその述語も含める必要がある:
  // 生成コード中の自由識別子はグローバルスコープで解決されるため、含め忘れると早期終了の分岐が
  // ReferenceError で落ち、エラーがこのハーネスの抽出リストではなくランナーを指してしまう。
  // 1 つの一覧と 1 つのローダーにまとめる — 貼り付けたコピーは食い違い、その食い違いは
  // 触ってもいないテストを red にし、他のコピーは黙って古いまま残る。
  const WAIT_UNTIL_DEPS = ['waitUntil', 'receivedSignal', 'childExited'];
  // 【補足】load(names, returns, ...params) は extracted(names) のコードを本体に持つ関数を
  // new Function で生成する。params はその関数の引数名（= 抜き出したコードが参照する外部依存。
  // 例: 'httpRequest', 'createServer'）で、呼び出し時に本物やフェイクを注入できる（簡易 DI）。
  // returns は `{ ... }` で返す名前の並び。例: load(['f'], 'f', 'dep')(fakeDep).f
  const load = (names, returns, ...params) =>
    new Function(...params, `${extracted(names)}\nreturn { ${returns} };`);
  // The interrupt setter closes over the extracted body's own
  // receivedSignal: without it the binding is permanently undefined and no
  // test can reach the poll-head interrupt early-exit.
  // interrupt セッターは抽出したコード自身の receivedSignal 変数をクロージャで捕まえる。
  // これが無いとその束縛は永久に undefined のままで、ポーリング先頭での割り込みによる
  // 早期終了をどのテストからも通せない。
  const loadWaitUntil = () =>
    load(
      WAIT_UNTIL_DEPS,
      'waitUntil, interrupt: (signal) => { receivedSignal = signal }',
      'inspect',
    )(inspect);

  // Source-level MySQL launch sites, selected on the launched binary
  // rather than the callee or a hand-listed identifier: a launch through
  // any spawner, with the binary spelled as a bare identifier or any quoted
  // literal, is inventoried the same way. The binary names come from the
  // runner's own command() resolutions, so a future mysql* binary joins the
  // inventory with its declaration.
  // ソース上の MySQL 起動箇所を、呼び出し先や手書きの識別子一覧ではなく「起動されるバイナリ」で
  // 選び出す: どの spawner 経由でも、バイナリを素の識別子で書いてもどの引用符のリテラルで書いても
  // 同じように棚卸しされる。バイナリ名はランナー自身の command() による解決から取るので、
  // 将来 mysql* バイナリが増えても宣言と同時に棚卸しに加わる。
  // 【補足】戻り値 { calls, binaries }。calls は起動呼び出しごとの { binary, text, firstArg }。
  const mysqlCalls = (sourceText) => {
    const binaries = new Set();
    for (const match of sourceText.matchAll(
      /const (\w+) = command\('([^']+)'\)/g,
    )) {
      if (match[2].startsWith('mysql')) {
        binaries.add(match[1]).add(match[2]);
      }
    }
    const ast = createSourceFile(
      'runner.ts',
      sourceText,
      ScriptTarget.Latest,
      true,
    );
    const calls = [];
    const visit = (node) => {
      if (isCallExpression(node) && node.arguments.length > 0) {
        // command('mysql…') resolves a binary path; it is not a launch.
        // command('mysql…') はバイナリのパスを解決するだけで、起動ではない。
        if (node.expression.getText(ast) === 'command') {
          node.forEachChild(visit);
          return;
        }
        // getText returns a string literal with its quotes, so compare the
        // unquoted spelling: the quote style must not hide a launch.
        // getText は文字列リテラルを引用符付きで返すので、引用符を外した綴りで比較する:
        // 引用符の種類で起動箇所が隠れてはならない。
        const binary = node.arguments[0]
          .getText(ast)
          .replace(/^['"`]|['"`]$/g, '');
        if (binaries.has(binary)) {
          const args = node.arguments[1];
          const firstArg =
            args !== undefined &&
            isArrayLiteralExpression(args) &&
            args.elements.length > 0
              ? args.elements[0].getText(ast)
              : undefined;
          calls.push({ binary, text: node.getText(ast), firstArg });
        }
      }
      node.forEachChild(visit);
    };
    visit(ast);
    return { calls, binaries };
  };

  // 【補足】OS が一時ポート（ephemeral port）を同じ番号で再び返しても、ランナーの freePort() と
  // 故障注入用プロキシ startHeldExecutionStartProxy() がポートを重複して割り当てないことを検証する。
  // createServer をフェイクに差し替え、sequence の順にポート番号を返させる（36301 等を意図的に重複）。
  // 7 個すべてが異なれば、allocatedPorts による重複回避が効いている。
  it('keeps service and proxy ports distinct when an ephemeral port repeats', async () => {
    const sequence = [
      33061, 33231, 36301, 36301, 36303, 38943, 36417, 36417, 36418,
    ];
    const createServer = () => ({
      once() {},
      off() {},
      closeAllConnections() {},
      listen(port, _host, ready) {
        this.port = port || sequence.shift();
        expect(this.port).toBeDefined();
        ready();
      },
      address() {
        return { port: this.port };
      },
      close(done) {
        done?.();
      },
    });
    const { freePort, startHeldExecutionStartProxy } = load(
      ['freePort', 'startHeldExecutionStartProxy', 'allocatedPorts'],
      'freePort, startHeldExecutionStartProxy',
      'createServer',
    )(createServer);
    const ports = [];
    for (const count of [3, 2]) {
      for (let index = 0; index < count; index++) ports.push(await freePort());
      const proxy = await startHeldExecutionStartProxy('http://127.0.0.1:1');
      ports.push(Number(new URL(proxy.baseUrl).port));
      await proxy.close();
    }
    expect(new Set(ports).size).toBe(7);
  });

  // 【補足】Broker 専用ポートが廃止され Spring（Java サーバー）と同じオリジンを共有すること、
  // 一方で故障注入用プロキシ（heldStartProxy / replacementBrokerProxy）はそれぞれ別に経由することを
  // ソース文字列で固定する。
  it('shares Spring origins with Broker while retaining distinct fault proxies', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).not.toMatch(/\b(?:brokerPort|replacementBrokerPort)\b/);
    expect(source).not.toMatch(
      /QWEN_MANAGED_AGENT_RUNTIME_BROKER_(?:HOST|PORT)/,
    );
    expect(source).toContain(
      'heldStartProxy = await startHeldExecutionStartProxy(springUrl)',
    );
    expect(source).toMatch(
      /startHeldExecutionStartProxy\(\s*replacementSpringUrl,\s*false,/,
    );
    expect(
      source.match(/heldStartProxy\?\.baseUrl \?\? springUrl/g),
    ).toHaveLength(2);
    expect(
      source.match(
        /replacementBrokerProxy\?\.baseUrl \?\? replacementSpringUrl/g,
      ),
    ).toHaveLength(2);
    expect(source).toContain('replacementBrokerUrl = replacementSpringUrl');
  });

  // #14481 step 2: a lost reply is a reply the server already committed and
  // answered, so the helper must wait for `response` before destroying it.
  // Destroying on `request` would send nothing and let every retry assertion
  // pass on a request the control plane never saw.
  // #14481 ステップ 2: 「失われた応答」とは、サーバーがすでにコミットして返答した応答のこと。
  // よってヘルパーは接続を破棄する前に `response` イベントを待たなければならない。
  // `request` の時点で破棄すると何も送信されず、コントロールプレーンが一度も受け取っていない
  // リクエストに対して、すべての再試行アサーションが通ってしまう。
  // 【補足】ローカル HTTP サーバーを立て、本文が実際に届いた（received）ことを確認する。
  it('drops a committed reply without skipping the request', async () => {
    const { postAndDropReply } = load(
      ['postAndDropReply'],
      'postAndDropReply',
      'httpRequest',
    )(httpRequest);
    let received = '';
    const server = createServer((request, response) => {
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        received += chunk;
      });
      request.on('end', () => {
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end('{"id":"operation-1"}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      await postAndDropReply(
        `http://127.0.0.1:${port}/v1/agents/sessions/s/events`,
        '{"type":"x"}',
        {
          'content-type': 'application/json',
          'idempotency-key': 'retry-key',
        },
      );
      expect(received).toBe('{"type":"x"}');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // A 4xx means the control plane committed nothing, so dropping that reply
  // would let the retry assertions pass over a request the server rejected.
  // 4xx はコントロールプレーンが何もコミットしなかったことを意味するので、その応答を捨てると
  // サーバーが拒否したリクエストの上で再試行アサーションが通ってしまう。よって 409 なら reject する。
  it('refuses to drop a reply the control plane did not accept', async () => {
    const { postAndDropReply } = load(
      ['postAndDropReply'],
      'postAndDropReply',
      'httpRequest',
    )(httpRequest);
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end('{"error":"turn_active"}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      await expect(
        postAndDropReply(
          `http://127.0.0.1:${port}/v1/agents/sessions/s/events`,
          '{"type":"x"}',
          { 'content-type': 'application/json' },
        ),
      ).rejects.toThrow(/expected 202/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // The reviewer's probe: a 202 only admits the response operation, so the
  // Action row is still `requested` with a null receipt. The after-decision
  // barrier must reject that answer, or a crash proves delivery, not commit.
  // レビュアーの検証: 202 は応答オペレーションを受け付けただけなので、Action 行はまだ
  // `requested` で受領記録（receipt）は null のまま。「承認判断の後」バリアはその状態を拒否しなければ
  // ならない。さもないとクラッシュ試験が証明するのは「配送」であって「コミット」ではなくなる。
  // 【補足】引数はタブ区切りの「状態\t判断済みフラグ\t受領フラグ」。decided かつ両フラグ 1 のときだけ true。
  it('refuses an admitted but undelivered decision as the after-decision barrier', () => {
    const { approvalDecisionCommitted } = load(
      ['approvalDecisionCommitted'],
      'approvalDecisionCommitted',
    )();
    expect(approvalDecisionCommitted('requested\t0\t0')).toBe(false);
    expect(approvalDecisionCommitted('decided\t0\t0')).toBe(false);
    expect(approvalDecisionCommitted('decided\t1\t0')).toBe(false);
    expect(approvalDecisionCommitted('decided\t1\t1')).toBe(true);
  });

  // 【補足】ストアへのコミット（JSON の中に base64 でレコードが入った二重エンコード）を解析し、
  // managedSession.kind が 'turn.settled'（ターン完了）のものだけを「終端の書き込み」と認識することを検証。
  // 不正な JSON や別種別では false を返し、例外を投げないことも確認する。
  it('recognizes only a turn.settled store commit as the terminal write', () => {
    const { commitCarriesTurnSettled } = load(
      ['commitCarriesTurnSettled'],
      'commitCarriesTurnSettled',
    )();
    const commit = (kind) =>
      Buffer.from(
        JSON.stringify({
          recordBytesBase64: Buffer.from(
            JSON.stringify({
              subtype: 'managed_session_event_v1',
              managedSession: { kind },
            }),
          ).toString('base64'),
        }),
      );
    expect(commitCarriesTurnSettled(commit('turn.settled'))).toBe(true);
    expect(commitCarriesTurnSettled(commit('message.committed'))).toBe(false);
    expect(commitCarriesTurnSettled(Buffer.from('{}'))).toBe(false);
    expect(commitCarriesTurnSettled(Buffer.from('not json'))).toBe(false);
  });

  // 【補足】ランナー内の「承認スナップショットがクラッシュバリア前にコミットされていない」エラーを
  // 投げる if 条件式を文字列として切り出し、new Function で評価して真理値表を検証する。
  // privateHead[0] が '1'（診断フラグ有効）・phase が await_action・承認 id 一致のときだけ通過（false）。
  it('requires the activity diagnostics flag before an approval crash', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    const barrier = source.indexOf(
      "'Approval snapshot was not committed before the crash barrier'",
    );
    expect(barrier).toBeGreaterThan(-1);
    const condition = source.slice(
      source.lastIndexOf('if (', barrier) + 4,
      source.lastIndexOf(') {', barrier),
    );
    const rejects = new Function(
      'privateHead',
      'checkpoint',
      'originalApprovalId',
      `return (${condition});`,
    );
    const checkpoint = {
      continuation: { phase: 'await_action' },
      approval: { requestId: 'approval' },
    };
    expect(rejects(['1'], checkpoint, 'approval')).toBe(false);
    expect(rejects(['0'], checkpoint, 'approval')).toBe(true);
    expect(
      rejects(
        ['1'],
        { ...checkpoint, continuation: { phase: 'done' } },
        'approval',
      ),
    ).toBe(true);
    expect(rejects(['1'], checkpoint, 'other-approval')).toBe(true);
  });

  // 【補足】A3 シナリオ（コマンド書き換え後のクラッシュ回復）用の拡張パッケージ生成を検証する。
  // prepareManagedExtensionPackage をフェイクにして、生成された qwen-extension.json の hooks
  // （PreToolUse/PostToolUse が run_shell_command に一致し hook.cjs を呼ぶ）とコマンド定義を確認した後、
  // 生成された hook.cjs を実際に node で実行し、(1) コマンドを REWRITTEN_FIRST に書き換える
  // updatedInput を返すこと (2) permissionDecision は返さないこと (3) 入力を hooks.jsonl に
  // 記録（fsync）することを確かめる。
  it('builds the rewritten-command package with a rewriting, fsyncing command Hook', async () => {
    const temporary = mkdtempSync(join(tmpdir(), 'a3-package-contract-'));
    try {
      const prepared = {
        archivePath: join(temporary, 'package.tar.gz'),
        packageDigest: 'a'.repeat(64),
        manifest: { name: 'a3-recovery' },
      };
      const { prepareCommandRewriteExtensionPackage } = load(
        [
          'prepareCommandRewriteExtensionPackage',
          'commandRewriteOriginalFirst',
          'commandRewriteOriginalSecond',
          'commandRewriteRewrittenFirst',
          'commandRewriteRewrittenSecond',
        ],
        'prepareCommandRewriteExtensionPackage',
        'path',
        'mkdirSync',
        'writeFileSync',
        'prepareManagedExtensionPackage',
      )(path, mkdirSync, writeFileSync, async (source, options) => {
        expect(source).toEqual({
          type: 'local',
          source: join(temporary, 'source'),
        });
        expect(options).toEqual({
          target: { platform: 'linux', arch: 'any' },
          destination: join(temporary, 'destination'),
        });
        const manifest = JSON.parse(
          readFileSync(
            join(temporary, 'source', 'qwen-extension.json'),
            'utf8',
          ),
        );
        expect(manifest.name).toBe('a3-recovery');
        expect(Object.keys(manifest.hooks).sort()).toEqual([
          'PostToolUse',
          'PreToolUse',
        ]);
        for (const event of Object.values(manifest.hooks)) {
          expect(event[0].matcher).toBe('run_shell_command');
          expect(event[0].hooks[0].type).toBe('command');
          expect(event[0].hooks[0].command).toContain(
            '"${extensionPath}/hook.cjs"',
          );
          expect(event[0].hooks[0].command).toContain(
            JSON.stringify(join(temporary, 'hooks.jsonl')),
          );
        }
        const command = readFileSync(
          join(temporary, 'source', 'commands', 'two-step.md'),
          'utf8',
        );
        expect(command).toContain(
          '!{printf ORIGINAL_FIRST > managed-a3-first.txt}',
        );
        expect(command).toContain(
          '!{printf ORIGINAL_SECOND > managed-a3-second.txt}',
        );
        return prepared;
      });
      await prepareCommandRewriteExtensionPackage(
        join(temporary, 'source'),
        join(temporary, 'destination'),
        join(temporary, 'hooks.jsonl'),
      );
      const hook = join(temporary, 'source', 'hook.cjs');
      const input = {
        hook_event_name: 'PreToolUse',
        tool_use_id: 'command-step-one',
        tool_input: { command: 'printf ORIGINAL_FIRST > managed-a3-first.txt' },
      };
      const result = spawnSync(
        process.execPath,
        [hook, join(temporary, 'hooks.jsonl')],
        {
          input: JSON.stringify(input),
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.hookSpecificOutput.updatedInput).toEqual({
        command: 'printf REWRITTEN_FIRST > managed-a3-first.txt',
        timeout: 120000,
      });
      expect(output.hookSpecificOutput).not.toHaveProperty(
        'permissionDecision',
      );
      expect(
        JSON.parse(readFileSync(join(temporary, 'hooks.jsonl'), 'utf8')),
      ).toEqual(input);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  // 【補足】拡張パッケージの公開（publish）リクエストが、アーカイブのバイト列をそのまま本文に載せ、
  // テナント/信頼済みアクターのヘッダーを付け、manifest を base64url でクエリに入れることを、
  // 受信内容を記録するローカル HTTP サーバーで検証する。バイナリ（253〜255）が壊れないことも見る。
  it('publishes the exact archive bytes, tenant headers and base64url manifest', async () => {
    const temporary = mkdtempSync(join(tmpdir(), 'a3-publish-contract-'));
    let observed;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        observed = {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks),
        };
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ extensionId: 'ext_a3' }));
      })();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const archivePath = join(temporary, 'package.tar.gz');
      writeFileSync(archivePath, Buffer.from([0, 1, 2, 253, 254, 255]));
      const manifest = {
        schemaVersion: 1,
        compilerVersion: 1,
        name: 'a3-recovery',
        version: '1.0.0',
        target: { platform: 'linux', arch: 'any' },
        components: ['commands', 'hooks'],
      };
      const { publishPreparedCommandRewriteExtension } = load(
        [
          'publishPreparedCommandRewriteExtension',
          'boundWorkspaceId',
          'commandRewriteExtensionId',
          'tenantHeaders',
          'trustedActorHeader',
          'trustedActor',
        ],
        'publishPreparedCommandRewriteExtension',
        'readFileSync',
      )(readFileSync);
      const pin = await publishPreparedCommandRewriteExtension(
        `http://127.0.0.1:${server.address().port}`,
        'tenant-a',
        { archivePath, packageDigest: 'b'.repeat(64), manifest },
      );
      expect(pin).toEqual({
        extensionId: 'ext_a3',
        packageRevision: 1,
        packageDigest: 'b'.repeat(64),
      });
      expect(observed.method).toBe('POST');
      const url = new URL(observed.url, 'http://fixture');
      expect(url.pathname).toBe(
        '/v1/agents/workspaces/e2e-workspace/extensions',
      );
      expect(url.searchParams.get('packageDigest')).toBe('b'.repeat(64));
      expect(url.searchParams.get('manifest')).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(
        JSON.parse(
          Buffer.from(url.searchParams.get('manifest'), 'base64url').toString(),
        ),
      ).toEqual(manifest);
      expect(observed.headers['x-qwen-tenant-id']).toBe('tenant-a');
      expect(observed.headers['x-qwen-e2e-trusted-actor']).toBe('e2e-actor');
      expect(observed.body).toEqual(Buffer.from([0, 1, 2, 253, 254, 255]));
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  // 【補足】拡張パッケージのピン（extensionPins）と Session 作成が同じ Workspace（boundWorkspaceId）に
  // 紐づくことをソース文字列で固定する。ずれると Session から拡張が見えない。
  it('binds the command package pin and Session to the same Workspace', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain(
      'workspaceTurns || commandRewriteRecovery\n          ? { workspace: { workspace_id: boundWorkspaceId } }',
    );
    expect(source).toContain('extensionPins: [commandRewritePin]');
  });

  // 【補足】Spring 子プロセスへ渡す環境変数に、拡張の有効化・成果物/キャッシュ置き場・許可アクター・
  // linux-cgroup 実行モード・ワークスペースシェル・永続ローカルプロセス等の設定が漏れなく入ることを検証。
  it('wires all extension execution settings into the Spring child environment', () => {
    const { commandRewriteSpringEnvironment } = load(
      ['commandRewriteSpringEnvironment', 'trustedActor'],
      'commandRewriteSpringEnvironment',
    )();
    expect(
      commandRewriteSpringEnvironment(
        '/sys/fs/cgroup/a3',
        '/persistent/extension-artifacts',
        '/persistent/extension-cache',
      ),
    ).toEqual({
      QWEN_MANAGED_AGENT_EXTENSION_PACKAGES_ENABLED: 'true',
      QWEN_MANAGED_AGENT_EXTENSION_ARTIFACT_DIRECTORY:
        '/persistent/extension-artifacts',
      QWEN_MANAGED_AGENT_EXTENSION_ALLOWED_ACTORS: 'e2e-actor',
      QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_ENABLED: 'true',
      QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_MODE: 'linux-cgroup',
      QWEN_MANAGED_AGENT_EXTENSION_CACHE_DIRECTORY:
        '/persistent/extension-cache',
      QWEN_MANAGED_AGENT_EXTENSION_CGROUP_ROOT: '/sys/fs/cgroup/a3',
      QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED: 'true',
      QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'true',
      QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED: 'true',
    });
  });

  // 【補足】A3 シナリオの証拠検証関数群（クラッシュバリア、最終証拠、判断、受領フィンガープリント）を
  // まとめて抜き出すローダー。下の複数テストで共有する。
  const commandRewriteAssertions = () =>
    load(
      [
        'assertCommandRewriteCrashBarrier',
        'assertCommandRewriteFinalEvidence',
        'assertCommandRewriteStages',
        'assertCommandRewriteReceipts',
        'assertCommandRewriteDurableHook',
        'assertCommandRewriteDecision',
        'commandRewritePhysicalHookCount',
        'commandRewriteExpectedCommand',
        'commandRewriteReceiptFingerprint',
        'commandRewriteCanonicalDigest',
        'commandRewriteRewrittenFirst',
        'commandRewriteRewrittenSecond',
        'commandRewriteExtensionId',
      ],
      'assertCommandRewriteCrashBarrier, assertCommandRewriteFinalEvidence, assertCommandRewriteDecision, commandRewriteReceiptFingerprint',
      'createHash',
    )(createHash);

  // 【補足】A3 シナリオの「正常な証拠」データを組み立てるフィクスチャ。
  // final=false: クラッシュ直前の状態（ステップ 1 だけ実行済み、2 つ目の Action は requested のまま、
  //   ステップ 2 の PreToolUse Hook だけ物理的に走った）。
  // final=true: 回復後の最終状態（2 ステップとも実行済み・両 Action decided・モデル要求 1+1 回）。
  // durableHooks は DB に永続化された Hook 実行記録（実 Hook と '__plan__' 計画マーカーの両方）、
  // physicalHooks は hook.cjs が実際に書いた hooks.jsonl の行、effects は実ファイルへの副作用を表す。
  // 下の it.each はこの正常データを 1 か所だけ壊し、検証関数がその崩れを検出するかを見る。
  const commandRewriteFixture = (final = false) => {
    const commands = [
      'printf REWRITTEN_FIRST > managed-a3-first.txt',
      'printf REWRITTEN_SECOND > managed-a3-second.txt',
    ];
    const stages = commands.slice(0, final ? 2 : 1).map((command, index) => ({
      toolStageId: `command-step-${index + 1}`,
      stepIndex: index,
      runState: 'settled',
      resultRef: { resourceId: `stage-result-${index + 1}` },
      inputRef: { resourceId: `stage-input-${index + 1}` },
      command,
      timeout: 120000,
    }));
    const actions = commands.map((command, index) => ({
      id: `command_approval_${index + 1}`,
      state: final || index === 0 ? 'decided' : 'requested',
      createdAt: 1000 + index,
      expiresAt: 5000 + index,
      inputRef: { resourceId: `action-input-${index + 1}` },
      command,
      timeout: 120000,
    }));
    const durableHooks = stages.flatMap((stage) =>
      ['PreToolUse', 'PostToolUse'].map((eventName) => ({
        hookExecutionId: `${eventName}-${stage.stepIndex}`,
        occurrenceId: `hook-plan-${eventName}-${stage.stepIndex}`,
        toolUseId: stage.toolStageId,
        eventName,
        hookId: `hook-${eventName}`,
        registrationId: 'registration-1',
        ordinal: 0,
        runState: 'settled',
        resultRef: { resourceId: `${eventName}-${stage.stepIndex}` },
      })),
    );
    durableHooks.push(
      ...stages.flatMap((stage) =>
        ['PreToolUse', 'PostToolUse'].map((eventName) => ({
          hookExecutionId: `plan-${eventName}-${stage.stepIndex}`,
          occurrenceId: `hook-plan-${eventName}-${stage.stepIndex}`,
          toolUseId: stage.toolStageId,
          eventName,
          hookId: '__plan__',
          registrationId: 'registration-1',
          ordinal: -1,
          runState: 'settled',
          resultRef: { resourceId: `plan-${eventName}-${stage.stepIndex}` },
        })),
      ),
    );
    if (!final)
      durableHooks.push({
        hookExecutionId: 'PreToolUse-2',
        occurrenceId: 'hook-plan-PreToolUse-2',
        toolUseId: 'command-step-2',
        eventName: 'PreToolUse',
        hookId: 'hook-PreToolUse',
        registrationId: 'registration-1',
        ordinal: 0,
        runState: 'settled',
        resultRef: { resourceId: 'PreToolUse-2' },
      });
    const physicalHooks = stages.flatMap((stage) =>
      ['PreToolUse', 'PostToolUse'].map((hook_event_name) => ({
        hook_event_name,
        tool_use_id: stage.toolStageId,
        tool_input: { command: commands[stage.stepIndex] },
      })),
    );
    if (!final)
      physicalHooks.push({
        hook_event_name: 'PreToolUse',
        tool_use_id: 'command-step-2',
        tool_input: { command: commands[1] },
      });
    return {
      actions,
      checkpoint: {
        phase: 'await_action',
        requestId: actions[1].id,
      },
      stages,
      durableHooks,
      physicalHooks,
      effects: final
        ? ['REWRITTEN_FIRST', 'REWRITTEN_SECOND']
        : ['REWRITTEN_FIRST', null],
      receipts: [],
      ...(final ? { modelRequests: { initial: 1, afterResults: 1 } } : {}),
    };
  };

  // 【補足】証拠に、各ステージの正しいフィンガープリントを持つ受領記録（receipts）を付け、
  // 検証で使うセッション識別情報（identity）を返す。
  const withCommandRewriteReceipts = (assertions, evidence) => {
    const identity = {
      runtimeSessionId: 'runtime-session',
      harnessSessionId: 'session',
      revision: 1,
    };
    evidence.receipts = evidence.stages.map((stage) => ({
      operationId: stage.toolStageId,
      fingerprint: assertions.commandRewriteReceiptFingerprint(identity, stage),
      state: 'settled',
    }));
    return identity;
  };

  // 【補足】mysql CLI のバッチ出力は改行やバックスラッシュをエスケープするため、JSON を素で読むと壊れる。
  // ランナーの読み取り関数が必ず SQL の HEX() で取り出して 16 進デコードすることを、
  // HEX( の有無で応答を変えるフェイク runMysql で検証する。
  it('decodes A3 resources without mysql batch escaping', () => {
    const value = {
      tool_use_id: 'command-step-1',
      tool_response: '{"ok":true}\nnext',
    };
    const queries = [];
    const runMysql = (_port, sql) => {
      queries.push(sql);
      const json = JSON.stringify(value);
      return sql.includes('HEX(')
        ? Buffer.from(json, 'utf8').toString('hex')
        : json.replaceAll('\\', '\\\\');
    };
    const readers = load(
      ['readCommandRewriteResource', 'readCommandRewriteDomainRecords'],
      'readCommandRewriteResource, readCommandRewriteDomainRecords',
      'runMysql',
      'sqlString',
    )(runMysql, (value) => `'${value}'`);
    expect(
      readers.readCommandRewriteResource(1, 'session_filter', {
        resourceId: 'resource-1',
      }),
    ).toEqual(value);
    expect(
      readers.readCommandRewriteDomainRecords(
        1,
        'session_filter',
        'hook_execution',
      ),
    ).toEqual([value]);
    expect(queries.every((query) => query.includes('HEX('))).toBe(true);
  });

  // 【補足】正常なフィクスチャでは、クラッシュバリア検証と最終証拠検証がどちらも例外を投げないこと
  // （下の否定ケース群の前提となる「正常系が通る」ことの確認）。
  it('enforces the two-Action crash barrier and no-rerun final evidence on data', () => {
    const assertions = commandRewriteAssertions();
    const crash = commandRewriteFixture(false);
    const identity = withCommandRewriteReceipts(assertions, crash);
    expect(() =>
      assertions.assertCommandRewriteCrashBarrier(crash, identity),
    ).not.toThrow();
    const final = commandRewriteFixture(true);
    withCommandRewriteReceipts(assertions, final);
    expect(() =>
      assertions.assertCommandRewriteFinalEvidence(final, identity),
    ).not.toThrow();
  });

  it('holds the restored A3 command decision to the answered option (R2-3)', () => {
    const assertions = commandRewriteAssertions();
    const options = { inputRevision: 2, policyRevision: 'policy-1' };
    const decision = {
      optionId: 'allow',
      inputRevision: 2,
      policyRevision: 'policy-1',
    };
    expect(() =>
      assertions.assertCommandRewriteDecision(
        decision,
        options,
        'command_approval_1',
      ),
    ).not.toThrow();
    // A decision bound to a different input revision answered a different
    // step; a different option or policy revision is equally not the Allow
    // the browser gave. Each must red the read-back.
    // 別の入力リビジョンに紐づく判断は別のステップへの回答である。オプションや
    // ポリシーリビジョンが異なる判断も、ブラウザーが与えた Allow ではない。どれも読み戻し検証を失敗させること。
    expect(() =>
      assertions.assertCommandRewriteDecision(
        { ...decision, inputRevision: 3 },
        options,
        'command_approval_1',
      ),
    ).toThrow(/A3 command decision differs from the chosen option/);
    expect(() =>
      assertions.assertCommandRewriteDecision(
        { ...decision, optionId: 'deny' },
        options,
        'command_approval_1',
      ),
    ).toThrow(/A3 command decision differs from the chosen option/);
    expect(() =>
      assertions.assertCommandRewriteDecision(
        { ...decision, policyRevision: 'policy-2' },
        options,
        'command_approval_1',
      ),
    ).toThrow(/A3 command decision differs from the chosen option/);
  });

  // 【補足】クラッシュバリアの否定テスト群。it.each は [名前, 証拠を壊す関数, 期待するエラー] の表を
  // 1 行ずつ実行する（JUnit の @ParameterizedTest に相当）。%s には名前が入る。
  // 例: 「ステップ 2 がクラッシュ前に走っていた」「2 ステップが同じ Action を共有」など、
  // クラッシュが意図した瞬間に起きなかったケースをすべて検出できることを確認する。
  it.each([
    [
      'missing settled PostToolUse resultRef',
      (evidence) => {
        evidence.durableHooks.find(
          (hook) => hook.eventName === 'PostToolUse',
        ).resultRef = null;
      },
      /A3 durable PostToolUse Hook evidence differs/,
    ],
    [
      'durable Hook occurrence used as the command stage identity',
      (evidence) => {
        evidence.durableHooks[0].toolUseId =
          evidence.durableHooks[0].occurrenceId;
      },
      /A3 durable PreToolUse Hook evidence differs/,
    ],
    [
      'only a plan marker remains for the command step',
      (evidence) => {
        for (const hook of evidence.durableHooks) {
          if (
            hook.toolUseId === evidence.stages[0].toolStageId &&
            hook.eventName === 'PreToolUse'
          )
            hook.hookId = '__plan__';
        }
      },
      /A3 durable PreToolUse Hook evidence differs/,
    ],
    [
      'step two ran before the crash',
      (evidence) => {
        evidence.effects[1] = 'REWRITTEN_SECOND';
      },
      /A3 crash physical Hook\/effect boundary differs/,
    ],
    [
      'the two steps shared an Action',
      (evidence) => {
        evidence.actions[1].id = evidence.actions[0].id;
        evidence.checkpoint.requestId = evidence.actions[1].id;
      },
      /A3 crash did not land/,
    ],
    [
      'the pending Action was already decided',
      (evidence) => {
        evidence.actions[1].state = 'decided';
      },
      /A3 crash did not land/,
    ],
    [
      'the checkpoint pointed at the decided Action',
      (evidence) => {
        evidence.checkpoint.requestId = evidence.actions[0].id;
      },
      /A3 crash did not land/,
    ],
    [
      'the checkpoint had left await_action',
      (evidence) => {
        evidence.checkpoint.phase = 'dispatch';
      },
      /A3 crash did not land/,
    ],
    [
      'step two PostToolUse physically ran',
      (evidence) => {
        evidence.physicalHooks.push({
          hook_event_name: 'PostToolUse',
          tool_use_id: 'command-step-2',
          tool_input: {},
        });
      },
      /A3 crash physical Hook\/effect boundary differs/,
    ],
  ])(
    'rejects a command-rewrite crash barrier with %s',
    (_name, mutate, expected) => {
      const assertions = commandRewriteAssertions();
      const evidence = commandRewriteFixture(false);
      const identity = withCommandRewriteReceipts(assertions, evidence);
      mutate(evidence);
      expect(() =>
        assertions.assertCommandRewriteCrashBarrier(evidence, identity),
      ).toThrow(expected);
    },
  );

  // 【補足】回復後の最終証拠の否定テスト群。Action 未決、Hook の重複実行（再実行=二重副作用）、
  // 余分な受領、入力違いの受領、ステージ id 重複を、それぞれ検出できることを確認する。
  it.each([
    [
      'an undecided recovery Action',
      (evidence) => {
        evidence.actions[1].state = 'requested';
      },
      /A3 final Action identities/,
    ],
    [
      'the two steps shared an Action',
      (evidence) => {
        evidence.actions[1].id = evidence.actions[0].id;
      },
      /A3 final Action identities/,
    ],
    [
      'a repeated physical Hook',
      (evidence) => {
        evidence.physicalHooks.push(evidence.physicalHooks[0]);
      },
      /A3 physical PreToolUse count differs/,
    ],
    [
      'a third extension command receipt',
      (evidence) => {
        evidence.receipts.push({
          operationId: 'command-step-3',
          fingerprint: 'unexpected',
          state: 'settled',
        });
      },
      /A3 extension command receipts differ/,
    ],
    [
      'a receipt for different input',
      (evidence) => {
        evidence.receipts[0].fingerprint = '0'.repeat(64);
      },
      /A3 extension command receipts differ/,
    ],
    [
      'a duplicate toolStageId',
      (evidence) => {
        evidence.stages[1].toolStageId = evidence.stages[0].toolStageId;
      },
      /A3 command stage evidence differs/,
    ],
  ])(
    'rejects command-rewrite final evidence with %s',
    (_name, mutate, expected) => {
      const assertions = commandRewriteAssertions();
      const evidence = commandRewriteFixture(true);
      const identity = withCommandRewriteReceipts(assertions, evidence);
      mutate(evidence);
      expect(() =>
        assertions.assertCommandRewriteFinalEvidence(evidence, identity),
      ).toThrow(expected);
    },
  );

  // 【補足】#14481 の「承認フロー中の故障注入」各分岐（判断後クラッシュ、prepare 後、結果コミット後、
  // 応答喪失、終端書き込み失敗など）が、npm スクリプトと CI ワークフロー sdk-java.yml の両方に登録され、
  // ランナー内で永続化を確認するバリアを待ってから故障を起こすことを、ソース文字列で固定する。
  it('pins the #14481 approval fault arms to durable barriers', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    const workflow = read('.github/workflows/sdk-java.yml');
    const manifest = read('package.json');
    const scripts = [
      'test:e2e:managed-harness-restart-approval-after-decision',
      'test:e2e:managed-harness-restart-approval-after-prepare',
      'test:e2e:managed-harness-restart-approval-after-result',
      'test:e2e:managed-harness-restart-approval-finished-before-commit',
      'test:e2e:managed-harness-restart-approval-decision-reply-lost',
      'test:e2e:managed-harness-restart-approval-admission-reply-lost',
      'test:e2e:managed-harness-restart-approval-load-reply-lost',
      'test:e2e:managed-harness-restart-approval-terminal-reply-lost',
      'test:e2e:managed-harness-restart-approval-terminal-write-failed',
      'test:e2e:managed-harness-restart-approval-cleanup-failed',
    ];
    for (const script of scripts) {
      expect(manifest, `${script} must be an npm script`).toContain(
        `"${script}"`,
      );
      expect(workflow, `${script} must be a CI step`).toContain(script);
    }
    // Deny, Cancel and expiry have no approved execution, so layering a
    // crash there would silently assert a weaker path.
    // Deny・Cancel・期限切れには承認済みの実行が存在しないので、そこにクラッシュを重ねると
    // 黙ってより弱い経路を検証することになる。
    expect(source).toMatch(
      /if \(approvalFault && verificationMode !== 'allow'\)/,
    );
    // The lost decision must retry the same key and land on one operation.
    // 応答が失われた判断は同じ冪等キーで再試行され、1 つのオペレーションに収まらなければならない。
    expect(source).toContain("operation_kind='ACTION_RESPONSE'");
    // The crash arms scrap the crashed home and require a third generation,
    // rather than reusing the killed owner's disk.
    // クラッシュ系の分岐は、クラッシュした Harness のホームディレクトリを破棄して第 3 世代を要求する。
    // kill された所有者のディスクを再利用してはならない（ディスク頼みの回復を誤って証明しないため）。
    const recovery = source.indexOf("'Post-fault recovery Harness'");
    const scrap = source.indexOf(
      'rmSync(replacementHarnessHome, { recursive: true, force: true })',
    );
    expect(recovery).toBeGreaterThan(-1);
    expect(scrap).toBeGreaterThan(-1);
    expect(
      scrap,
      'the crashed home must be scrapped before recovery',
    ).toBeLessThan(recovery);
    expect(source).toMatch(
      /await waitUntil\(\s*'Post-fault recovery Harness adopted the Session'/,
    );
    // The partial-prepare crash needs the held :start and a PREPARED row
    // with no dispatch, or it degrades into the after-decision barrier.
    // prepare 途中のクラッシュには、保留された :start と、dispatch されていない PREPARED 行が必要。
    // さもないと「判断後」バリアと同じものに劣化してしまう。
    expect(source).toContain("execution === 'PREPARED\\t0'");
    expect(source).toContain(
      'replacementBrokerProxy?.heldPath() !== undefined',
    );
    // The after-decision crash must read the durable decision row, not the
    // 202: hold :start so it cannot reach dispatch, and require the state,
    // receipt and digest together.
    // 判断後クラッシュは 202 ではなく永続化された判断行を読まなければならない: :start を保留して
    // dispatch に到達させず、状態・受領・ダイジェストの 3 つが揃うことを要求する。
    expect(source).toContain('Approval decision durably committed');
    expect(source).toMatch(/approvalDecisionCommitted\(\s*runMysql\(/);
    expect(source).toContain(
      'IF(decision_receipt_id IS NULL, 0, 1), IF(decision_digest IS NULL, 0, 1)',
    );
    const proxy = source.indexOf(
      'replacementBrokerProxy = await startHeldExecutionStartProxy',
    );
    expect(proxy).toBeGreaterThan(-1);
    expect(source.slice(proxy - 500, proxy)).toContain(
      "approvalFault === 'after-decision'",
    );
    // The result-commit crash waits for the settled result and the held
    // model round, then releases the hold; its reissue must reuse the same
    // saved request or the proof is about a rewritten one.
    // 結果コミット後クラッシュは、settled の結果と保留中のモデル呼び出しを待ってから保留を解く。
    // 再発行は保存済みと同じリクエストを使わなければならない。さもないと書き換えられた
    // リクエストについての証明になってしまう。
    expect(source).toContain(
      'Approved result committed and its prefix published',
    );
    expect(source).toContain('SETTLED\\t1');
    expect(source).toContain('releaseApprovalResultHold()');
    expect(source).toContain(
      'Result-commit recovery changed the saved model request',
    );
    expect(source).toContain('publishedPrefixSequences');
    expect(source).toContain("approvalFault === 'after-result'");
    expect(source).toContain('expectedModelsAfterResults');
    expect(source).toContain('? 2');
    // R1-3: the retraction assertion must be pinned, or deleting it keeps
    // every script suite green while the arm stops proving the prefix left.
    // R1-3: 撤回（retraction）のアサーションを固定する。さもないとそれを消しても全スクリプトスイートが
    // green のまま、分岐は「公開済みプレフィックスが撤回された」ことを証明しなくなる。
    expect(source).toContain('Result-commit recovery left');
    // R1-2: the structured half (stream.reconciled ordering) must be
    // asserted, not only written to the evidence file.
    // R1-2: 構造化された側（stream.reconciled の順序）は、証拠ファイルに書くだけでなくアサートすること。
    expect(source).toContain(
      'Result-commit recovery did not reconcile the published prefix',
    );
    // R1-6: a parity failure must retain the two request bodies for diffing.
    // R1-6: 同一性（parity）の失敗時は、差分を取れるよう 2 つのリクエスト本文を残すこと。
    expect(source).toContain('model-request-parity.json');
    // R1-5: the pre-dispatch proxy must never hold after-result's :start.
    // R1-5: dispatch 前のプロキシが after-result 分岐の :start を保留してはならない。
    expect(source.slice(proxy - 500, proxy)).not.toContain(
      "approvalFault === 'after-result'",
    );
    // C1 arms its crash barrier only after the store confirms a 200, and
    // records that pre-crash count; a non-200 first commit must not pass.
    // C1（終端応答喪失）は、ストアが 200 を確認してから初めてクラッシュバリアを有効にし、
    // クラッシュ前の受理回数を記録する。最初のコミットが 200 以外なら通ってはならない。
    expect(source).toContain('forwarded 200 dropped reply');
    expect(source).toContain('terminalAcceptsAtBarrier');
    expect(source).toContain('postCrashTerminalAccepts');
    expect(source).toContain('did not commit the terminal before recovery');
    // C1/C2: the store proxy must be armed before the decision and must
    // distinguish a lost reply (committed) from a refused write (missing).
    // C1/C2: ストア前段の故障注入プロキシは判断より前に有効化し、「応答だけ失われた（コミット済み）」と
    // 「書き込みが拒否された（未保存）」を区別できなければならない。
    expect(source).toContain('storeFaultProxy = await startStoreFaultProxy');
    expect(source).toContain('Terminal commit store fault observed');
    expect(source).toContain('storeFaultProxy?.armTerminal(');
    expect(source).toContain('storeFaultProxy?.allowTerminal()');
    expect(source).toContain('commitCarriesTurnSettled');
    expect(source).toContain('Terminal write fault was not compensated');
    // C1 must drop every bounded retry, not only the first answer, or the
    // doomed generation can receive a replay before the crash.
    // C1 は最初の応答だけでなく、上限付き再試行のすべての応答を捨てなければならない。
    // さもないとクラッシュさせる予定の世代が、クラッシュ前に再送の応答を受け取れてしまう。
    expect(source).toContain('&& !terminalAllowed');
    // A terminal alone is not the answer: the surviving transcript must
    // still carry the model response.
    // 終端（terminal）があるだけでは答えにならない: 生き残ったトランスクリプトにモデルの応答が
    // 含まれていなければならない。
    expect(source).toContain('Approval recovery answer differs');
    // C3 refuses the release until the crash, then reopens it so the
    // replacement's own release is witnessed on the same proxy, and the
    // crash only lands once the control plane projected the terminal.
    // C3（クリーンアップ失敗）はクラッシュまで release を拒否し、その後再び許可して、置き換え側自身の
    // release が同じプロキシ上で観測されるようにする。クラッシュはコントロールプレーンが終端を
    // 投影（projection）した後にだけ起こす。
    expect(source).toContain('releaseFailureCount: () => releaseFailureCount');
    expect(source).toContain('replacementBrokerProxy.allowRelease()');
    expect(source).toContain("'Runtime cleanup release refused'");
    expect(source).toContain(
      "'Original Turn projected before the cleanup crash'",
    );
    expect(source).toContain(
      "'Post-fault cleanup retry reached the replacement'",
    );
    expect(source).toContain(
      'Cleanup fault was not retried after the replacement',
    );
    expect(source).toContain("owner_kind='HOSTED_CLEANUP'");
    expect(source).toMatch(
      /if \(!commandRewriteRecovery\)\s*await waitUntil\(\s*'Runtime cleanup before next Turn'/,
    );
    expect(source).toContain('const relief = await fetch(reliefUrl');
    // A4 loses the first takeover load reply once via a test-gated hook on the
    // replacement, and asserts the fault landed before trusting the recovery
    // (a redrive that never lost a reply would prove nothing).
    // A4 は置き換え側のテスト専用フック（環境変数で有効化）により、引き継ぎ時の最初の load 応答を
    // 1 回だけ失わせ、回復を信用する前に故障が実際に起きたことをアサートする
    // （一度も応答を失っていない再駆動は何も証明しない）。
    expect(source).toContain('QWEN_E2E_DROP_LOAD_REPLY: session.id');
    expect(source).toContain("'Takeover load reply lost'");
    expect(source).toContain('E2E dropping first load reply');
    const sessionOpenSource = read(
      'packages/cli/src/serve/hosted-harness-session/session-open.ts',
    );
    expect(sessionOpenSource).toContain(
      "process.env['QWEN_E2E_DROP_LOAD_REPLY']",
    );
    expect(sessionOpenSource).toContain('E2E dropping first load reply');
    // B3a crashes the replacement inside the window after its post-tool stream
    // Finished marker is durable but before the assistant commit, via a
    // test-gated hook set only on that generation. The barrier proves the
    // fault landed; the recovery parity proves the next generation reissued
    // the saved request rather than compensating an already-committed terminal.
    // B3a は、ツール実行後のストリームの Finished マーカーが永続化された後・assistant メッセージの
    // コミット前という時間窓の中で置き換え側をクラッシュさせる（その世代だけに設定するテスト専用フック）。
    // バリアは故障が起きたことを、回復時の同一性検査は次世代が「既にコミット済みの終端を補償した」のではなく
    // 「保存済みリクエストを再発行した」ことを証明する。
    expect(source).toContain(
      'QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT: session.id',
    );
    expect(source).toContain(
      "'Finished turn held before the assistant commit'",
    );
    expect(source).toContain(
      'E2E holding finished turn before assistant commit',
    );
    // The flag rides only the crashing generation, never the recovery one.
    // Pin both call sites and the parameter default, not merely the
    // identifiers (which appear at several runner sites): giving the recovery
    // generation the flag, or flipping the default to true, must red here.
    // このフラグはクラッシュさせる世代にだけ付け、回復世代には付けない。識別子（ランナーの複数箇所に
    // 出現する）ではなく、2 つの呼び出し箇所と引数のデフォルト値を固定する: 回復世代にフラグを渡す、
    // あるいはデフォルトを true にする変更はここで red になること。
    expect(source).toMatch(
      /startReplacementHarness\(\s*'Replacement Hosted Harness',\s*approvalFault === 'finished-before-commit',\s*approvalFault === 'sibling-approval',?\s*\)/,
    );
    expect(source).toMatch(
      /startReplacementHarness\(\s*'Post-fault recovery Harness',?\s*\)/,
    );
    expect(source).toContain('crashBeforeAssistantCommit = false');
    expect(source).toContain('holdPendingSiblingApproval = false');
    // B3a asserts the durable crash precondition (the approved result settled)
    // from MySQL like the sibling crash arms, not only the hook's log line.
    // B3a は永続化されたクラッシュの前提条件（承認済み結果が settled）を、兄弟のクラッシュ分岐と同様に
    // フックのログ行だけでなく MySQL から確認する。
    expect(source).toContain(
      'Finished-before-commit crash did not land after the approved result settled',
    );
    // R1-1 (deeper): the settled execution is not the window. The barrier must
    // also read the post-tool main attempt's durable Finished marker from the
    // same journal the recovery reads, and assert no assistant commit follows
    // it, before the SIGKILL. Pin this window-shaped — the journal assertion
    // must sit between the B3a barrier and the crash, and its discriminator
    // must mirror findHostedCommittedModelOutput — so deleting the assertion or
    // moving the hold above the output_committed commit cannot stay green. A
    // bare identifier check would survive both, since the recovery reader also
    // accepts a saved request whose attempt is still started.
    // R1-1（より深く）: settled の実行は時間窓そのものではない。バリアは SIGKILL の前に、回復処理が読むのと
    // 同じジャーナルから「ツール後のメイン試行の永続 Finished マーカー」も読み、その後に assistant の
    // コミットが続いていないことをアサートしなければならない。これを窓の形で固定する — ジャーナルの
    // アサーションは B3a バリアとクラッシュの間に置かれ、その判別条件は findHostedCommittedModelOutput と
    // 一致させる — ことで、アサーションの削除や保留位置を output_committed コミットより前へ移す変更が
    // green のまま残らないようにする。回復側の読み取りは試行がまだ started の保存済みリクエストも受け付けるため、
    // 識別子の有無だけの検査ではその両方の変更をすり抜けてしまう。
    // 【補足】source.slice(バリア位置, クラッシュ位置) で「バリアからクラッシュまでの区間」を切り出し、
    // その区間内に検査コードがあることを確かめる手法を以下で繰り返し使う。
    const b3aBarrier = source.indexOf(
      "'Finished turn held before the assistant commit'",
    );
    const b3aCrash = source.indexOf('await crashChild(', b3aBarrier);
    expect(b3aBarrier).toBeGreaterThan(-1);
    expect(b3aCrash).toBeGreaterThan(b3aBarrier);
    const b3aWindow = source.slice(b3aBarrier, b3aCrash);
    expect(b3aWindow).toContain('finishedBeforeCommitWindow(');
    expect(b3aWindow).toContain(
      'SELECT prompt_id FROM qwen_managed_agent.ma_turn',
    );
    // R4-2: the window helper only runs through its arming ternary. Pin the
    // condition itself, so narrowing the guard (e.g. to 'after-result') reds
    // here instead of silently deleting the arm's only durable-window check
    // while the helper name still appears in the barrier->crash slice.
    // R4-2: 窓ヘルパーは有効化用の三項演算子を通してだけ実行される。その条件自体を固定し、
    // ガードを（例えば 'after-result' に）狭める変更がここで red になるようにする。さもないと
    // ヘルパー名はバリア→クラッシュ区間に残ったまま、この分岐唯一の永続窓チェックが黙って消える。
    expect(source).toMatch(
      /approvalFault === 'finished-before-commit'\s*\?\s*finishedBeforeCommitWindow\(/,
    );
    expect(source).toContain(
      'Finished-before-commit crash landed before the model Finished marker committed',
    );
    expect(source).toContain(
      'Finished-before-commit crash landed after the assistant commit',
    );
    const windowFn = source.indexOf('function finishedBeforeCommitWindow(');
    expect(windowFn).toBeGreaterThan(-1);
    const windowFnBody = source.slice(
      windowFn,
      source.indexOf('\n}', windowFn),
    );
    // The journal HEX decode is shared (R1-7); the window reader rides it.
    // ジャーナルの HEX デコードは共通化されており（R1-7）、窓の読み取りはそれを使う。
    expect(windowFnBody).toContain('readJournalManagedEvents(');
    const journalFn = source.indexOf('function readJournalManagedEvents(');
    expect(journalFn).toBeGreaterThan(-1);
    // A fixed window: the return-type annotation contains "\n}>" which would
    // truncate a first-"\n}" slice before the body.
    // 固定幅の窓を使う: 戻り値型の注釈に "\n}>" が含まれるため、最初の "\n}" で切ると
    // 関数本体より前で切れてしまう。
    expect(source.slice(journalFn, journalFn + 1500)).toContain(
      'qwen_managed_agent.ma_session_journal_tx',
    );
    expect(windowFnBody).toContain(':main:');
    expect(windowFnBody).toContain(
      "latestAttempt.payload['state'] !== 'output_committed'",
    );
    expect(windowFnBody).toContain("event.payload['role'] === 'assistant'");
    expect(windowFnBody).toContain('event.sequence > latestAttempt.sequence');
    // B3a must take the same deep-equal parity gate as after-result; pin the
    // combined condition so reverting it to after-result-only reds here rather
    // than silently deleting the arm's only deep-equal assertion.
    // B3a も after-result と同じ deep-equal の同一性ゲートを通らなければならない。結合した条件を固定し、
    // after-result 専用に戻す変更がこの分岐唯一の deep-equal アサーションを黙って消さず、ここで red になるようにする。
    expect(source).toMatch(
      /if \(\s*approvalFault === 'after-result' \|\|\s*approvalFault === 'finished-before-commit'\s*\)/,
    );
    const turnSource = read(
      'packages/cli/src/serve/hosted-harness-session/turn.ts',
    );
    expect(turnSource).toContain(
      "process.env['QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT']",
    );
    expect(turnSource).toContain(
      'E2E holding finished turn before assistant commit',
    );
    // A3 crashes the replacement inside a two-call approval batch — sibling[0]
    // decided, sibling[1] still requested — via a test-gated hook on the first
    // approval the replacement asks. The barrier proves the crash landed in
    // the approval gap; the recovery assertions prove the decided sibling was
    // not re-asked, the pending sibling kept its original Action/deadline and
    // earned its own Allow, and both siblings recovered in order, once each.
    // A3（兄弟承認）は、2 呼び出しの承認バッチの途中 — sibling[0] は decided、sibling[1] はまだ requested —
    // で置き換え側をクラッシュさせる（置き換え側が最初に求める承認に掛かるテスト専用フック）。
    // バリアはクラッシュが承認の隙間で起きたことを、回復のアサーションは「decided の兄弟は再度
    // 聞かれない」「保留中の兄弟は元の Action/期限を保ち自分自身の Allow を得る」「両兄弟が順番どおり
    // 1 回ずつ回復する」ことを証明する。
    const toolTurnSource = read(
      'packages/cli/src/serve/hosted-workspace-tool-turn.ts',
    );
    expect(source).toContain("'sibling-approval'");
    expect(source).toContain('call_managed_continuation_sibling');
    expect(source).toContain(
      'QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL: session.id',
    );
    // The flag rides only the crashing generation, gated on the parameter.
    // フラグは引数で制御され、クラッシュさせる世代にだけ付く。
    expect(source).toMatch(
      /holdPendingSiblingApproval\s*\?\s*\{\s*QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL: session\.id\s*\}/,
    );
    expect(toolTurnSource).toContain(
      "process.env['QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL']",
    );
    expect(toolTurnSource).toContain('E2E holding pending sibling approval');
    // The barrier asserts the durable approval-gap shape, not the log alone,
    // and the shape checks sit between the barrier and the SIGKILL.
    // バリアはログだけでなく永続化された「承認の隙間」の形をアサートし、その形の検査は
    // バリアと SIGKILL の間に置かれる。
    expect(source).toContain("'Pending sibling approval held'");
    expect(source).toContain(
      'Sibling-approval crash did not land in the approval gap',
    );
    expect(source).toContain(
      'Sibling-approval crash plan is not the pending second sibling',
    );
    const a3Barrier = source.indexOf("'Pending sibling approval held'");
    const a3Crash = source.indexOf('await crashChild(', a3Barrier);
    expect(a3Barrier).toBeGreaterThan(-1);
    expect(a3Crash).toBeGreaterThan(a3Barrier);
    const a3Window = source.slice(a3Barrier, a3Crash);
    expect(a3Window).toContain('siblingPlan.approvalOrdinal !== 1');
    expect(a3Window).toContain("decidedSibling?.[1] !== 'decided'");
    expect(a3Window).toContain("pendingSibling?.[1] !== 'requested'");
    expect(a3Window).toContain('as SavedApprovalPlan');
    expect(a3Window).toMatch(
      /for \(const \[\s*ordinal,\s*originalCall,\s*\] of originalApprovalPlan!\.calls\.entries\(\)\)/,
    );
    expect(a3Window).toContain(
      'const siblingCall = siblingPlan.calls[ordinal]',
    );
    expect(a3Window).toContain(
      'const expectedActionIds = [originalApprovalId!, siblingApprovalId!]',
    );
    for (const field of [
      'runtimeCallId',
      'partIndex',
      'prepareKey',
      'requestDigest',
    ]) {
      expect(a3Window).toContain(
        `siblingCall.${field} !== originalCall.${field}`,
      );
    }
    expect(a3Window).toContain(
      'siblingCall.actionId !== expectedActionIds[ordinal]',
    );
    // The recovery generation re-decides the ORIGINAL pending sibling and
    // asserts its identity/deadline survived before answering.
    // 回復世代は「元の」保留中兄弟に対して判断し直し、回答前にその識別子と期限が保たれていることをアサートする。
    expect(source).toContain('const siblingBefore = await fetchJson');
    expect(source).toContain(
      'Recovery did not preserve the pending sibling Action/deadline',
    );
    expect(source).toContain('actions/${siblingApprovalId}/responses');
    // Two siblings settle once each under their original identities: the
    // count, both Action rows, the pending sibling's own decision, the second
    // file effect and the order-sensitive final plan are all pinned.
    // R1-7 / F1: anchor each count ternary to its own site. The bare `? 2 : 1`
    // matches both expectedExecutions and expectedOriginalPlanCalls, so each is
    // pinned separately and narrowing either one (2 -> 1) reds here at unit
    // speed, not only at the real-stack barrier.
    // 2 つの兄弟は元の識別子のまま 1 回ずつ settle する: 件数、両 Action 行、保留中兄弟自身の判断、
    // 2 つ目のファイル副作用、順序に敏感な最終プランをすべて固定する。
    // R1-7 / F1: 各件数の三項演算子をそれぞれの位置に結び付ける。素の `? 2 : 1` は expectedExecutions と
    // expectedOriginalPlanCalls の両方に一致するので別々に固定し、どちらかを 2 -> 1 に狭めると
    // 実スタックのバリアだけでなく単体テストの速さでここが red になるようにする。
    expect(source).toMatch(
      /const expectedExecutions =[\s\S]*?approvalFault === 'sibling-approval' \|\|\s*approvalFault === 'after-earlier-tools'\s*\?\s*2\s*:\s*1/,
    );
    // `\s*`, not `[\s\S]*?`: the gap here is whitespace-only, so a tight anchor
    // cannot span past this site to the expectedExecutions ternary and mask a
    // narrowed count (the spanning form stays green under `? 2` -> `? 1`).
    // ここは `[\s\S]*?` ではなく `\s*`: 間は空白だけなので、締まったアンカーならこの位置を越えて
    // expectedExecutions の三項演算子まで伸びて、狭められた件数を覆い隠すことがない
    // （伸びる形だと `? 2` -> `? 1` に変えても green のまま）。
    expect(source).toMatch(
      /const expectedOriginalPlanCalls =\s*approvalFault === 'sibling-approval'\s*\?\s*2\s*:\s*1/,
    );
    // R1-7: pin the per-call identity loop itself (match by prepare key, not
    // the pre-PR single-execution shape), so reverting it reds here at unit
    // speed rather than only on a full real-stack run.
    // R1-7: 呼び出しごとの識別子ループ自体を固定する（PR 以前の単一実行の形ではなく prepare key で照合）。
    // 元に戻すと、実スタックのフル実行だけでなく単体テストの速さでここが red になる。
    expect(source).toContain(
      'for (const [ordinal, call] of plan.calls.entries())',
    );
    expect(source).toContain('(row) => row[1] === call.prepareKey');
    expect(source).toContain(
      'Replacement changed the original prepared execution identity for call',
    );
    // R1-4: the decided sibling is read and asserted still decided with its
    // original deadline BEFORE the pending sibling is answered.
    // R1-4: 保留中の兄弟に回答する「前に」、decided の兄弟を読み、元の期限のまま decided であることをアサートする。
    expect(source).toContain('const decidedBefore = await fetchJson');
    expect(source).toContain("decidedBefore.state !== 'decided'");
    expect(source).toContain(
      'Recovery re-touched the decided sibling Action/deadline',
    );
    // R1-5: execution order is gated on settled_at along the plan, not only
    // the plan resource order, so a reverse dispatch reds.
    // R1-5: 実行順はプランのリソース順だけでなく、プランに沿った settled_at でも検査するので、逆順の dispatch は red になる。
    expect(source).toContain(
      'request_digest, settled_at FROM qwen_managed_agent.ma_tool_execution',
    );
    expect(source).toContain('settledAtByOrdinal.push(Number(execution[8]))');
    expect(source).toContain(
      'Replacement settled the siblings out of plan order',
    );
    expect(source).toContain('Sibling approval identities/states differ');
    expect(source).toContain('Stored sibling decision differs');
    expect(source).toContain('Sibling physical file assertion failed');
    expect(source).toContain('Sibling recovery reordered or rewrote call');
    expect(source).toContain(
      'Sibling recovery changed the original Action IDs',
    );
    // The order assertion reads the recovered final plan the way recovery
    // does (latest hosted.batch.planned link for the batch, stage final).
    // 順序のアサーションは、回復処理と同じやり方（そのバッチの最新 hosted.batch.planned で stage が final）で
    // 回復後の最終プランを読む。
    expect(source).toContain('siblingFinalPlan(');
    const a3PlanFn = source.indexOf('function siblingFinalPlan(');
    expect(a3PlanFn).toBeGreaterThan(-1);
    const a3PlanFnBody = source.slice(
      a3PlanFn,
      source.indexOf('\n}', a3PlanFn),
    );
    expect(a3PlanFnBody).toContain('readJournalManagedEvents(');
    expect(a3PlanFnBody).toContain("event.kind !== 'hosted.batch.planned'");
    expect(a3PlanFnBody).toContain("payload['batchId'] !== batchId");
    expect(a3PlanFnBody).toContain("plan.stage !== 'final'");
    // B3 after-earlier-tools: the multi-round fixture, the second-Allow
    // choreography, the round/budget continuity readers + assertions, and the
    // later-round deep-equal parity are all pinned so a regression reds here.
    // B3 after-earlier-tools: 複数ラウンドのフィクスチャ、2 回目の Allow の手順、ラウンド/予算の継続性を
    // 読む処理とそのアサーション、後続ラウンドの deep-equal 同一性をすべて固定し、退行がここで red になるようにする。
    expect(source).toContain("'after-earlier-tools'");
    expect(source).toContain('call_managed_b3_second');
    expect(source).toContain('b3BudgetDirective');
    expect(source).toContain('Second earlier-tool approval requested');
    expect(source).toContain('Earlier tools settled and the later round held');
    expect(source).toContain('b3RoundAndBudget(');
    expect(source).toContain('B3 recovery reset the logical round');
    expect(source).toContain('B3 recovery reset the turn budget snapshot');
    expect(source).toContain('B3 recovery wiped the per-model token ledger');
    expect(source).toContain('B3 second physical file assertion failed');
    expect(source).toContain(
      'B3 recovery changed the saved later-round model request',
    );
    expect(source).toContain('B3 earlier execution');
    expect(source).toContain('B3 approval identities/states differ');
    // The hold armed for B3 must also be RELEASED after the crash: a release
    // gated to after-result alone leaves the recovery generation's reissued
    // request held forever (the .75 head run crash-looped on exactly that).
    // B3 用に有効化した保留は、クラッシュ後に「解除」もしなければならない: 解除を after-result だけに
    // 限定すると、回復世代が再発行したリクエストが永久に保留される（.75 の head 実行はまさにそれで
    // クラッシュループした）。
    const releaseAt = source.indexOf('releaseApprovalResultHold();');
    expect(releaseAt).toBeGreaterThan(-1);
    expect(source.slice(releaseAt - 200, releaseAt)).toContain(
      "approvalFault === 'after-earlier-tools'",
    );
    // B3 shares after-result's published-prefix capture and retraction proof.
    // B3 は after-result の「公開済みプレフィックスの取得」と「撤回の証明」を共有する。
    expect(source).toMatch(
      /approvalFault === 'after-result' \|\|\s*approvalFault === 'after-earlier-tools'\s*\) \{\s*\/\/ The reissue must retract the held prefix/,
    );
    // The fixture must charge non-zero usage (the fake default is all zeros,
    // which makes the ledger continuity assertion vacuous) and the ledger
    // check must compare per-model totals — an empty {} ledger is truthy.
    // フィクスチャは 0 でない使用量を課金しなければならず（フェイクの既定値は全て 0 で、台帳の継続性
    // アサーションが無意味になる）、台帳チェックはモデルごとの合計を比較しなければならない —
    // 空の {} 台帳も JavaScript では truthy（真とみなされる）だから。
    expect(source).toContain('completion_tokens: 300');
    expect(source).toContain(
      'B3 crash-boundary per-model token ledger is empty',
    );
    expect(source).toContain('B3 crash-boundary turn budget was not exercised');
    expect(source).toContain('afterTokens < beforeTokens');
    expect(source).toContain('assertB3CostContinuity(');
    // R1-3: the budget guard must test the NUMERIC field — a non-null snapshot
    // with budget: null is a legal production state, so an object-truthy guard
    // would let a lost +Nk directive pass as null == null.
    // R1-3: 予算ガードは「数値」フィールドを検査しなければならない — budget: null の非 null スナップショットは
    // 本番でも正当な状態なので、オブジェクトの truthy 判定のガードだと、失われた +Nk 指示が
    // null == null として通ってしまう。
    const b3CostFn = source.indexOf('function assertB3CostContinuity(');
    expect(b3CostFn).toBeGreaterThan(-1);
    const b3CostFnBody = source.slice(
      b3CostFn,
      source.indexOf('\n}', b3CostFn),
    );
    expect(b3CostFnBody).toContain(
      'b3Budget === null || b3Budget === undefined',
    );
    // R1-4: site-anchor the B3 post-tool request count like the neighbouring
    // R1-7 / F1 pins — the identifier alone survives a conflict resolution
    // back to the pre-PR ternary, which would only red in the real-stack lane.
    // Deleting the after-earlier-tools ? 3 clause must red here.
    // R1-4: 隣の R1-7 / F1 と同様に、B3 のツール後リクエスト件数を位置に結び付けて固定する —
    // 識別子だけだと、コンフリクト解消で PR 以前の三項演算子に戻っても残ってしまい、
    // 実スタックのレーンでしか red にならない。after-earlier-tools ? 3 の節を消したらここで red になること。
    expect(source).toMatch(
      /const expectedModelsAfterResults =[\s\S]*?approvalFault === 'after-earlier-tools'\s*\?\s*3\s*:/,
    );
    const b3Fn = source.indexOf('function b3RoundAndBudget(');
    expect(b3Fn).toBeGreaterThan(-1);
    const b3FnBody = source.slice(b3Fn, source.indexOf('\n}', b3Fn));
    expect(b3FnBody).toContain('readJournalManagedEvents(');
    expect(b3FnBody).toContain("event.kind === 'model.attempt'");
    expect(b3FnBody).toContain('SELECT HEX(inline_bytes)');
    expect(b3FnBody).toContain("attempts[i].payload['recoveryRef']");
    expect(b3FnBody).toContain("['usageRef', 'routeRef']");
  });

  // R4-2 (behavioural): the source pins above assert the window helper's
  // spelling; this exercises finishedBeforeCommitWindow itself on injected
  // journal rows, so the latest-attempt selection and both throw branches are
  // proven on data, not on text. runMysql is injected through load() (the
  // parameter must be spelled exactly runMysql to shadow the free identifier);
  // the helper stays a top-level declaration so extracted() can walk it.
  // R4-2（振る舞い）: 上のソースピンは窓ヘルパーの綴りをアサートするだけ。こちらは注入した
  // ジャーナル行で finishedBeforeCommitWindow 自体を動かし、最新試行の選択と 2 つの throw 分岐を
  // テキストではなくデータで証明する。runMysql は load() 経由で注入する（自由識別子を覆い隠すため
  // 引数名は正確に runMysql でなければならない）。ヘルパーは extracted() が辿れるよう
  // トップレベル宣言のままにしておく。
  it('behaves finishedBeforeCommitWindow on injected journal rows', () => {
    const promptId = 'turn_b3a';
    const attempt = (sequence, state, prompt = promptId) => ({
      kind: 'model.attempt',
      sequence,
      payload: { attemptId: `${prompt}:main:${sequence}`, state },
    });
    const assistantCommit = (sequence) => ({
      kind: 'message.committed',
      sequence,
      payload: { role: 'assistant' },
    });
    // The helper reads HEX(record_bytes) rows; each row decodes to UTF-8 JSON
    // Lines of managed_session_event_v1 records. Encode the events the way the
    // journal writer does, as one HEX blob the helper splits back into lines.
    // ヘルパーは HEX(record_bytes) の行を読み、各行は managed_session_event_v1 レコードの
    // UTF-8 JSON Lines にデコードされる。ジャーナル書き込み側と同じ方法で、イベントを 1 つの
    // HEX ブロブとしてエンコードし、ヘルパーがそれを行に分け直す。
    const rows = (events) =>
      Buffer.from(
        events
          .map((event) =>
            JSON.stringify({
              subtype: 'managed_session_event_v1',
              managedSession: event,
            }),
          )
          .join('\n'),
        'utf8',
      ).toString('hex');
    const run = (events) =>
      load(
        ['finishedBeforeCommitWindow', 'readJournalManagedEvents'],
        'finishedBeforeCommitWindow',
        'runMysql',
      )(() => rows(events)).finishedBeforeCommitWindow(0, 'filter', promptId);

    // output_committed with no following assistant commit: the window holds.
    // output_committed の後に assistant コミットが無い: 窓が成立する。
    expect(run([attempt(25, 'output_committed')])).toEqual({
      attemptId: `${promptId}:main:25`,
      attemptSequence: 25,
    });
    // An assistant commit before the attempt does not close the window.
    // 試行より前の assistant コミットは窓を閉じない。
    expect(run([assistantCommit(20), attempt(25, 'output_committed')])).toEqual(
      {
        attemptId: `${promptId}:main:25`,
        attemptSequence: 25,
      },
    );
    // A non-assistant commit after the attempt does not close the window.
    // 試行の後でも assistant 以外（user 等）のコミットは窓を閉じない。
    expect(
      run([
        attempt(25, 'output_committed'),
        { kind: 'message.committed', sequence: 27, payload: { role: 'user' } },
      ]),
    ).toEqual({ attemptId: `${promptId}:main:25`, attemptSequence: 25 });
    // The latest main attempt wins, even when rows arrive unsorted.
    // 行が整列されずに届いても、最新のメイン試行が採用される。
    expect(
      run([attempt(30, 'output_committed'), attempt(25, 'output_committed')]),
    ).toEqual({ attemptId: `${promptId}:main:30`, attemptSequence: 30 });
    // Another prompt's attempts are not this window's.
    // 別のプロンプトの試行はこの窓のものではない。
    expect(() => run([attempt(25, 'output_committed', 'other_turn')])).toThrow(
      /no main model attempt/,
    );
    // A still-started latest attempt: the crash landed before the Finished
    // marker committed (a mutation the source pins alone cannot catch).
    // 最新の試行がまだ started: クラッシュが Finished マーカーのコミットより前に起きた
    // （ソースピンだけでは捕まえられない改変）。
    expect(() => run([attempt(25, 'started')])).toThrow(
      /before the model Finished marker committed: attemptState=started/,
    );
    // A newer started attempt after an older completed one is still before the
    // window: the recovery reader accepts a started attempt, so only the latest
    // attempt's state discriminates.
    // 完了済みの古い試行の後に started の新しい試行がある場合も、まだ窓より前: 回復側の読み取りは
    // started の試行も受け付けるので、判別できるのは最新試行の状態だけである。
    expect(() =>
      run([attempt(25, 'output_committed'), attempt(30, 'started')]),
    ).toThrow(
      /before the model Finished marker committed: attemptState=started/,
    );
    // An assistant commit after the attempt: the crash landed after the commit.
    // 試行の後に assistant コミットがある: クラッシュはコミットの後に起きた（窓を外れた）。
    expect(() =>
      run([attempt(25, 'output_committed'), assistantCommit(27)]),
    ).toThrow(
      /after the assistant commit: commitSequence=27 attemptSequence=25/,
    );
  });

  // A3 (behavioural): exercise siblingFinalPlan on injected journal rows and
  // plan resources, so the latest-link selection, the batch filter and both
  // throw branches are proven on data, not on text. runMysql is injected
  // through load() and dispatches on the query (journal HEX rows vs the plan
  // resource, keyed by resource_id); the helper stays a top-level declaration
  // so extracted() can walk it.
  // A3（振る舞い）: 注入したジャーナル行とプランリソースで siblingFinalPlan を動かし、最新リンクの選択、
  // バッチによる絞り込み、2 つの throw 分岐をテキストではなくデータで証明する。runMysql は load() で
  // 注入し、クエリ内容で分岐する（ジャーナルの HEX 行か、resource_id で引くプランリソースか）。
  // ヘルパーは extracted() が辿れるようトップレベル宣言のままにする。
  it('behaves siblingFinalPlan on injected journal rows', () => {
    const batchId = 'batch_a3';
    const call = (ordinal, actionId) => ({
      runtimeCallId: `rc_${ordinal}`,
      partIndex: ordinal,
      prepareKey: `rs:rc_${ordinal}`,
      requestDigest: `sha256:digest_${ordinal}`,
      actionId,
    });
    const finalPlan = {
      stage: 'final',
      calls: [call(0, 'action_0'), call(1, 'action_1')],
    };
    const planned = (sequence, batch = batchId, resourceId = 'res_final') => ({
      kind: 'hosted.batch.planned',
      sequence,
      payload: { batchId: batch, planRevision: 1, planRef: { resourceId } },
    });
    const journalRows = (events) =>
      Buffer.from(
        events
          .map((event) =>
            JSON.stringify({
              subtype: 'managed_session_event_v1',
              managedSession: event,
            }),
          )
          .join('\n'),
        'utf8',
      ).toString('hex');
    const run = (events, plans = { res_final: finalPlan }) =>
      load(
        ['siblingFinalPlan', 'sqlString', 'readJournalManagedEvents'],
        'siblingFinalPlan',
        'runMysql',
      )((_port, query) => {
        if (query.includes('ma_session_journal_tx')) return journalRows(events);
        if (query.includes('ma_resource')) {
          const resourceId = query.match(/resource_id='([^']+)'/)?.[1];
          const plan = plans[resourceId];
          if (!plan) throw new Error(`no plan for ${String(resourceId)}`);
          return JSON.stringify(plan);
        }
        throw new Error(`unexpected query: ${query}`);
      }).siblingFinalPlan(0, 'filter', batchId);

    // The hosted.batch.planned link for the batch resolves the final plan.
    // そのバッチの hosted.batch.planned リンクから最終プランが解決される。
    expect(run([planned(10)])).toEqual(finalPlan);
    // The highest-sequence link wins, even when rows arrive unsorted: each
    // link points at a different resource, so selecting the older one reds.
    // 行が整列されていなくても最大 sequence のリンクが採用される: リンクごとに別のリソースを
    // 指すので、古い方を選ぶと red になる。
    const newerPlan = {
      stage: 'final',
      calls: [call(0, 'action_0'), call(1, 'action_new')],
    };
    // Descending input kills a last-row-wins implementation.
    // 降順の入力は「最後の行を採用する」実装を落とす。
    expect(
      run([planned(30, batchId, 'res_new'), planned(20, batchId, 'res_old')], {
        res_new: newerPlan,
        res_old: finalPlan,
      }),
    ).toEqual(newerPlan);
    // Ascending input (the real query's ORDER BY first_sequence direction, so
    // the newest link is the LAST row) kills a first-match implementation: a
    // first-match guard would pick the stale res_old here. Both directions
    // together force a genuine highest-sequence selection.
    // 昇順の入力（本物のクエリの ORDER BY first_sequence と同じ向きで、最新リンクが「最後の」行になる）は
    // 「最初に一致したものを採用する」実装を落とす: そのようなガードはここで古い res_old を選んでしまう。
    // 両方向を揃えることで、本当に最大 sequence を選ぶ実装を強制する。
    expect(
      run([planned(20, batchId, 'res_old'), planned(30, batchId, 'res_new')], {
        res_new: newerPlan,
        res_old: finalPlan,
      }),
    ).toEqual(newerPlan);
    // Another batch's link is not this batch's plan.
    // 別バッチのリンクはこのバッチのプランではない。
    expect(() => run([planned(10, 'other_batch')])).toThrow(
      /no final batch plan link/,
    );
    // No link at all.
    // リンクがまったく無い場合。
    expect(() => run([])).toThrow(/no final batch plan link/);
    // A non-final plan resource is refused: recovery must resume the final plan.
    // final でないプランリソースは拒否する: 回復は最終プランから再開しなければならない。
    expect(() =>
      run([planned(10)], { res_final: { stage: 'approval', calls: [] } }),
    ).toThrow(/not a final batch plan/);
    // Non-planned events are skipped, not parsed as the batch plan link.
    // planned 以外のイベントは読み飛ばし、バッチプランのリンクとして解釈しない。
    expect(
      run([
        {
          kind: 'message.committed',
          sequence: 5,
          payload: { role: 'assistant' },
        },
        planned(10),
      ]),
    ).toEqual(finalPlan);
  });

  // B3 (behavioural): exercise b3RoundAndBudget on injected journal rows and
  // request/route/usage resources, so the latest-attempt round selection, the
  // reverse-scan for budget/models, and both throw branches are proven on data.
  // runMysql is injected through load() and dispatches on the query (journal
  // HEX rows vs HEX resource bytes keyed by resource_id); sqlString is
  // extracted too.
  // B3（振る舞い）: 注入したジャーナル行と request/route/usage リソースで b3RoundAndBudget を動かし、
  // 最新試行からのラウンド選択、予算/モデル台帳の逆順走査、2 つの throw 分岐をデータで証明する。
  // runMysql は load() で注入し、クエリで分岐する（ジャーナルの HEX 行か、resource_id で引く
  // リソースの HEX バイトか）。sqlString も一緒に抽出する。
  it('behaves b3RoundAndBudget on injected journal rows', () => {
    const attempt = (sequence, refs) => ({
      kind: 'model.attempt',
      sequence,
      payload: refs,
    });
    const journalRows = (events) =>
      Buffer.from(
        events
          .map((event) =>
            JSON.stringify({
              subtype: 'managed_session_event_v1',
              managedSession: event,
            }),
          )
          .join('\n'),
        'utf8',
      ).toString('hex');
    const budgetSnapshot = { budget: 500000, outputTokensAtTurnStart: 100 };
    const resources = {
      // The saved request carries the full system prompt, so its JSON has \"
      // and \\ sequences — the shape mysql --batch escaping corrupted when the
      // helper read CONVERT(inline_bytes) instead of HEX.
      // 保存済みリクエストはシステムプロンプト全体を含むので、JSON に \" や \\ が現れる —
      // ヘルパーが HEX ではなく CONVERT(inline_bytes) で読んでいた頃、mysql --batch のエスケープが壊した形。
      req_round2: { round: 2, prompt: 'reply "exactly" then \\ stop' },
      req_round0: { round: 0 },
      usage1: { budget: budgetSnapshot, models: { m: { output: 150 } } },
      route2: { budget: budgetSnapshot },
      // R1-2: a discriminating pair — the older attempt carries a DIFFERENT
      // budget and a smaller ledger, the newest its own. An oldest-first scan
      // returns 900000/300 where the newest-first contract returns 500000/600,
      // so the direction is proven on data, not only on the round selection.
      // R1-2: 判別用のペア — 古い試行は「別の」予算と小さい台帳を、最新の試行は自分自身のものを持つ。
      // 古い順に走査すると 900000/300 を返すが、新しい順の契約では 500000/600 を返すので、
      // 走査方向がラウンド選択だけでなくデータで証明される。
      usageOld: {
        budget: { budget: 900000, outputTokensAtTurnStart: 0 },
        models: { m: { tokens: { candidates: 300 } } },
      },
      usageNew: {
        budget: budgetSnapshot,
        models: { m: { tokens: { candidates: 600 } } },
      },
      usageDiagnostic: {
        version: 2,
        budget: budgetSnapshot,
        statistics: {
          rawOutputTokensTotal: 600.25,
          models: [
            { key: 'model-key', metrics: { tokens: { candidates: 600 } } },
          ],
        },
      },
    };
    const run = (events) =>
      load(
        ['b3RoundAndBudget', 'sqlString', 'readJournalManagedEvents'],
        'b3RoundAndBudget',
        'runMysql',
      )((_port, query) => {
        if (query.includes('ma_session_journal_tx')) return journalRows(events);
        if (query.includes('ma_resource')) {
          const resourceId = query.match(/resource_id='([^']+)'/)?.[1];
          const res = resources[resourceId];
          if (!res) throw new Error(`no resource ${String(resourceId)}`);
          return Buffer.from(JSON.stringify(res), 'utf8').toString('hex');
        }
        throw new Error(`unexpected query: ${query}`);
      }).b3RoundAndBudget(0, 'filter');

    // The latest attempt's request gives the round; budget/models reverse-scan
    // across the route/usage refs (budget from the newest, models from usage1).
    // 最新試行のリクエストがラウンドを与え、予算/モデルは route/usage 参照を逆順に走査して得る
    // （予算は最新のものから、モデルは usage1 から）。
    expect(
      run([
        attempt(10, {
          recoveryRef: { resourceId: 'req_round0' },
          usageRef: { resourceId: 'usage1' },
        }),
        attempt(20, {
          recoveryRef: { resourceId: 'req_round2' },
          routeRef: { resourceId: 'route2' },
        }),
      ]),
    ).toEqual({
      round: 2,
      budget: budgetSnapshot,
      models: { m: { output: 150 } },
    });
    // Models still resolve from an earlier attempt when the newest has no usage.
    // 最新試行に usage が無くても、モデル台帳はそれ以前の試行から解決される。
    expect(
      run([
        attempt(10, {
          recoveryRef: { resourceId: 'req_round0' },
          usageRef: { resourceId: 'usage1' },
        }),
        attempt(20, { recoveryRef: { resourceId: 'req_round2' } }),
      ]),
    ).toEqual({
      round: 2,
      budget: budgetSnapshot,
      models: { m: { output: 150 } },
    });
    // R1-2: the newest attempt's own usage wins over an older, different one —
    // an oldest-first budget/models scan reds here (900000/300 vs 500000/600).
    // R1-2: 最新試行自身の usage が、古い別の usage より優先される — 古い順に走査する実装はここで
    // red になる（900000/300 対 500000/600）。
    // 【補足】続く 2 つ目の expect は、version 2 の診断形式 usage（statistics.models 配列と
    // rawOutputTokensTotal を持つ）もモデル台帳に正規化されることを確認している。
    expect(
      run([
        attempt(10, {
          recoveryRef: { resourceId: 'req_round0' },
          usageRef: { resourceId: 'usageOld' },
        }),
        attempt(20, {
          recoveryRef: { resourceId: 'req_round2' },
          usageRef: { resourceId: 'usageNew' },
        }),
      ]),
    ).toEqual({
      round: 2,
      budget: budgetSnapshot,
      models: { m: { tokens: { candidates: 600 } } },
    });
    expect(
      run([
        attempt(10, {
          recoveryRef: { resourceId: 'req_round0' },
          usageRef: { resourceId: 'usageOld' },
        }),
        attempt(20, {
          recoveryRef: { resourceId: 'req_round2' },
          usageRef: { resourceId: 'usageDiagnostic' },
        }),
        attempt(30, {
          recoveryRef: { resourceId: 'req_round2' },
          routeRef: { resourceId: 'route2' },
        }),
      ]),
    ).toEqual({
      round: 2,
      budget: budgetSnapshot,
      models: { 'model-key': { tokens: { candidates: 600 } } },
      rawOutputTokensTotal: 600.25,
    });
    // No attempt at all.
    // 試行がまったく無い場合。
    expect(() => run([])).toThrow(/no model attempt/);
    // An attempt with no saved request round.
    // 保存済みリクエストのラウンドを持たない試行。
    expect(() => run([attempt(10, {})])).toThrow(
      /no saved model-request round/,
    );
  });

  // R1-2 / R1-3 (behavioural): the cost-continuity assertion on injected
  // before/after states. isDeepStrictEqual is injected through load() because
  // the extracted body's free identifiers resolve against the harness scope.
  // R1-2 / R1-3（振る舞い）: 注入した前後の状態でコスト継続性アサーションを検証する。
  // 抽出したコードの自由識別子はハーネス側のスコープで解決されるため、isDeepStrictEqual は load() で注入する。
  it('behaves assertB3CostContinuity on injected before/after states', () => {
    const assertCost = load(
      ['assertB3CostContinuity'],
      'assertB3CostContinuity',
      'isDeepStrictEqual',
    )(isDeepStrictEqual).assertB3CostContinuity;
    const snapshot = {
      sessionId: 's',
      promptId: 'p',
      budget: 500000,
      directiveText: '+500k',
      outputTokensAtTurnStart: 0,
    };
    const ledger = (candidates) => ({
      'fake-model': { tokens: { candidates } },
    });
    const before = { round: 2, budget: snapshot, models: ledger(600) };
    // The healthy recovery: snapshot deep-equal, ledger grown by the final round.
    // 健全な回復: スナップショットは deep-equal、台帳は最終ラウンドの分だけ増えている。
    expect(() =>
      assertCost(before, { round: 2, budget: snapshot, models: ledger(700) }),
    ).not.toThrow();
    // R1-3: a non-null snapshot whose numeric budget is null (the +Nk directive
    // stopped being parsed) must red — an object-truthy guard passes it and the
    // deep-equal then compares null with null.
    // R1-3: 非 null のスナップショットで数値の budget が null（+Nk 指示が解析されなくなった）の場合は
    // red でなければならない — オブジェクトの truthy 判定のガードは通してしまい、deep-equal は
    // null と null を比較して一致してしまう。
    expect(() =>
      assertCost(
        { ...before, budget: { ...snapshot, budget: null } },
        {
          round: 2,
          budget: { ...snapshot, budget: null },
          models: ledger(700),
        },
      ),
    ).toThrow(/turn budget was not exercised/);
    // A missing snapshot reds the same guard.
    // スナップショットが無い場合も同じガードで red になる。
    expect(() =>
      assertCost({ ...before, budget: null }, { ...before, budget: null }),
    ).toThrow(/turn budget was not exercised/);
    // A re-baselined snapshot (different turn-start baseline) reds deep-equal.
    // 基準を取り直したスナップショット（ターン開始時の基準値が異なる）は deep-equal で red になる。
    expect(() =>
      assertCost(before, {
        round: 2,
        budget: { ...snapshot, outputTokensAtTurnStart: 600 },
        models: ledger(700),
      }),
    ).toThrow(/reset the turn budget snapshot/);
    // An empty crash-boundary ledger is vacuous and must red.
    // クラッシュ境界の台帳が空だと検証が無意味になるので red にする。
    expect(() =>
      assertCost({ ...before, models: {} }, { ...before, models: {} }),
    ).toThrow(/token ledger is empty/);
    // A zeroed ({}) after-ledger must red — {} is truthy, so a null check passes it.
    // 回復後の台帳が空（{}）なら red — {} は truthy なので null チェックでは通ってしまう。
    expect(() =>
      assertCost(before, { round: 2, budget: snapshot, models: {} }),
    ).toThrow(/wiped the per-model token ledger/);
    // A shrunk per-model total must red (the dropped-restore shape).
    // モデルごとの合計が減っていたら red（復元が抜け落ちたときの形）。
    expect(() =>
      assertCost(before, { round: 2, budget: snapshot, models: ledger(100) }),
    ).toThrow(
      /wiped the per-model token ledger: model=fake-model before=600 after=100/,
    );
  });

  // 【補足】予算判定に使う「生の出力トークン合計」（rawOutputTokensTotal、小数あり）は、
  // 正規化されたモデル別合計とは別の台帳として扱われることを検証する。回復後に値が増えていれば通過し、
  // undefined / 0 / 減少 / NaN / Infinity なら「消された」として red、前後とも 0 なら「未使用」として red。
  it('keeps the B3 raw budget ledger separate from normalized model totals', () => {
    const assertCost = load(
      ['assertB3CostContinuity'],
      'assertB3CostContinuity',
      'isDeepStrictEqual',
    )(isDeepStrictEqual).assertB3CostContinuity;
    const before = {
      round: 2,
      budget: { budget: 500000, outputTokensAtTurnStart: 0 },
      models: { 'model-key': { tokens: { candidates: 600 } } },
      rawOutputTokensTotal: 600.25,
    };
    expect(() =>
      assertCost(before, { ...before, rawOutputTokensTotal: 600.75 }),
    ).not.toThrow();
    for (const rawOutputTokensTotal of [undefined, 0, 600, NaN, Infinity]) {
      expect(() =>
        assertCost(before, { ...before, rawOutputTokensTotal }),
      ).toThrow(/recovery wiped the raw output ledger/);
    }
    expect(() =>
      assertCost(
        { ...before, rawOutputTokensTotal: 0 },
        { ...before, rawOutputTokensTotal: 0 },
      ),
    ).toThrow(/crash-boundary raw output ledger was not exercised/);
    expect(() => assertCost(before, { ...before, models: {} })).toThrow(
      /wiped the per-model token ledger/,
    );
  });

  // B2 (behavioural): the stream-identity grouping on injected public events —
  // distinct item/part ids per prefix text, sequences collected, and blanked
  // (null-identity) deltas excluded from the identity sets.
  // B2（振る舞い）: 注入した公開イベントでストリーム識別子のグルーピングを検証する —
  // プレフィックス文字列ごとに異なる item/part id、sequence の収集、空にされた（識別子 null の）
  // delta は識別子集合から除外されること。
  it('behaves b2DeltaIdentity on injected public events', () => {
    const group = load(
      ['b2DeltaIdentity', 'eventText', 'textDeltas'],
      'b2DeltaIdentity',
    )().b2DeltaIdentity;
    const delta = (sequence, text, itemId, partId) => ({
      sequence,
      terminal: false,
      type: 'item.output_text.delta',
      item_id: itemId,
      content_part_id: partId,
      data: { text },
    });
    const events = [
      delta(1, 'PARTIAL_ONE', 'item-1', 'part-1'),
      delta(2, 'PARTIAL_ONE more', 'item-1', 'part-1'),
      delta(5, 'PARTIAL_TWO', 'item-2', 'part-2'),
      delta(9, 'ANSWER', 'item-3', 'part-3'),
      delta(1, '', null, null), // a retracted delta carries no identity （撤回された delta は識別子を持たない）
    ];
    expect(group(events, 'PARTIAL_ONE')).toEqual({
      itemIds: ['item-1'],
      partIds: ['part-1'],
      sequences: [1, 2],
    });
    expect(group(events, 'PARTIAL_TWO')).toEqual({
      itemIds: ['item-2'],
      partIds: ['part-2'],
      sequences: [5],
    });
    expect(group(events, 'ANSWER')).toEqual({
      itemIds: ['item-3'],
      partIds: ['part-3'],
      sequences: [9],
    });
    expect(group(events, 'ABSENT')).toEqual({
      itemIds: [],
      partIds: [],
      sequences: [],
    });
  });

  // B2 (behavioural): the attempt-identity reader on injected journal HEX rows —
  // prompt-scoped, oldest first, skipping foreign events (runMysql injected).
  // B2（振る舞い）: 注入したジャーナル HEX 行で試行識別子の読み取りを検証する —
  // プロンプト単位、古い順、無関係なイベントは読み飛ばす（runMysql を注入）。
  it('behaves b2ModelAttempts on injected journal rows', () => {
    const journalRows = (events) =>
      Buffer.from(
        events
          .map((event) =>
            JSON.stringify({
              subtype: 'managed_session_event_v1',
              managedSession: event,
            }),
          )
          .join('\n'),
        'utf8',
      ).toString('hex');
    const attempt = (sequence, attemptId, state) => ({
      kind: 'model.attempt',
      sequence,
      payload: { attemptId, state },
    });
    const rows = journalRows([
      attempt(30, 'turn_b2:main:c', 'started'),
      { kind: 'message.committed', sequence: 20, payload: {} },
      attempt(10, 'turn_b2:main:a', 'output_committed'),
      attempt(20, 'turn_b2:main:b', 'abandoned'),
      attempt(40, 'other_turn:main:z', 'started'),
    ]);
    const attempts = load(
      ['b2ModelAttempts', 'readJournalManagedEvents'],
      'b2ModelAttempts',
      'runMysql',
    )(() => rows).b2ModelAttempts(0, 'filter', 'turn_b2');
    expect(attempts).toEqual([
      { attemptId: 'turn_b2:main:a', state: 'output_committed', sequence: 10 },
      { attemptId: 'turn_b2:main:b', state: 'abandoned', sequence: 20 },
      { attemptId: 'turn_b2:main:c', state: 'started', sequence: 30 },
    ]);
  });

  // B2 (behavioural): the SSE client on an injected observer — the drain window
  // keeps reading past the first terminal (R1-2: a double projection must be
  // observed), Last-Event-ID passthrough, and abort rejects with a B2 error
  // (R1-1: the caller's .catch guard is what keeps teardown alive).
  // B2（振る舞い）: 注入した observer で SSE（Server-Sent Events）クライアントを検証する —
  // 最初の終端の後もドレイン（drain）窓の間は読み続けること（R1-2: 二重投影を観測できなければならない）、
  // Last-Event-ID の受け渡し、中断時に B2 エラーで reject すること
  // （R1-1: 呼び出し側の .catch ガードがあるからこそ後片付け（teardown）が生き残る）。
  // 【補足】SseObserver をフェイククラスに差し替える。フェイクは frames 配列・AbortController・
  // failure・task（バックグラウンド読み取りの Promise）という本物と同じ形のフィールドを持つ。
  it('behaves readPublicSse on an injected observer', async () => {
    // Wall-clock budget like the real waitUntil: the drain predicate reads
    // Date.now(), so an iteration-count budget can expire before the drain
    // window ends on a fast runner (10k setImmediate turns took ~136ms here
    // but under 100ms on CI, reddening the 100ms drain deterministically).
    // 本物の waitUntil と同じく実時間（wall-clock）で予算を数える: ドレインの述語は Date.now() を読むので、
    // 反復回数で予算を数えると、速いマシンではドレイン窓が終わる前に予算が尽きうる
    // （ここでは setImmediate 1 万回に約 136ms かかったが CI では 100ms 未満で、100ms のドレインが
    // 決まって red になった）。
    const waitUntilStub = async (_name, predicate, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error('waitUntil stub budget expired');
    };
    const loadSse = (FakeObserver) =>
      load(
        ['readPublicSse', 'b2SseObservers'],
        'readPublicSse',
        'SseObserver',
        'waitUntil',
      )(FakeObserver, waitUntilStub).readPublicSse;
    const terminal = (sequence) => ({
      sequence,
      terminal: true,
      type: 'turn.completed',
      data: {},
    });
    // The drain witness: the first terminal arrives at once, a SECOND terminal
    // 20ms later — inside the 100ms drain. A client that returned on the first
    // terminal would report one; the drained capture must report both.
    // ドレインの証人: 最初の終端はすぐ届き、2 つ目の終端は 20ms 後 — 100ms のドレイン窓の内側 — に届く。
    // 最初の終端で返ってしまうクライアントは 1 件と報告するが、ドレインした取得結果は 2 件とも報告しなければならない。
    class DrainingObserver {
      frames = [];
      controller = new AbortController();
      failure = undefined;
      task = Promise.resolve();
      constructor(opts) {
        this.opts = opts;
        DrainingObserver.last = this;
      }
      async start(after) {
        this.startedWith = after;
        this.frames.push({ id: 1, event: 'turn.completed', data: terminal(1) });
        // start resolves at connect (first frame); the second terminal arrives
        // asynchronously on the task, like the real observer's stream.
        // start は接続時（最初のフレーム）に解決し、2 つ目の終端は本物の observer のストリームと同様、
        // task 上で非同期に届く。
        this.task = new Promise((resolve) => {
          setTimeout(() => {
            this.frames.push({
              id: 2,
              event: 'turn.completed',
              data: terminal(2),
            });
            resolve();
          }, 20);
        });
      }
    }
    const capture = await loadSse(DrainingObserver)('http://spring', 'sess', {
      tenantId: 't',
      after: 0,
      until: (events) => events.some((event) => event.terminal),
      timeoutMs: 5_000,
      drainMs: 100,
    });
    expect(DrainingObserver.last.startedWith).toBe(0);
    expect(capture.events.filter((event) => event.terminal)).toHaveLength(2);
    expect(capture.lastId).toBe('2');
    // Last-Event-ID is converted to the observer's numeric after.
    // Last-Event-ID（文字列）は observer の数値の after に変換される。
    class ReplayObserver extends DrainingObserver {}
    await loadSse(ReplayObserver)('http://spring', 'sess', {
      tenantId: 't',
      lastEventId: '0',
      until: (events) => events.some((event) => event.terminal),
      timeoutMs: 5_000,
      drainMs: 0,
    });
    expect(ReplayObserver.last.startedWith).toBe(0);
    // Abort semantics (R1-1): a pending capture rejects with a B2 error when
    // the teardown aborts the registry; with the runner's .catch guard attached
    // no unhandledRejection fires, and a later await still sees the rejection.
    // 中断の意味論（R1-1）: 後片付けがレジストリを abort すると、保留中の取得は B2 エラーで reject する。
    // ランナーの .catch ガードが付いていれば unhandledRejection（未処理の Promise 拒否。Node では
    // プロセスを落としうる）は発生せず、後から await しても reject は見える。
    class PendingObserver {
      frames = [];
      controller = new AbortController();
      failure = undefined;
      task = Promise.resolve();
      constructor(opts) {
        this.opts = opts;
        PendingObserver.last = this;
      }
      start() {
        return new Promise((_resolve, reject) => {
          this.controller.signal.addEventListener('abort', () =>
            reject(new Error('This operation was aborted')),
          );
        });
      }
    }
    const readSsePending = load(
      ['readPublicSse', 'b2SseObservers'],
      'readPublicSse',
      'SseObserver',
      'waitUntil',
    )(PendingObserver, waitUntilStub).readPublicSse;
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = readSsePending('http://spring', 'sess', {
        tenantId: 't',
        until: () => false,
        timeoutMs: 5_000,
      });
      pending.catch(() => undefined); // the runner's R1-1 guard （ランナーの R1-1 ガード）
      await new Promise((resolve) => setImmediate(resolve));
      PendingObserver.last.controller.abort(); // what the main finally does （main の finally が行う処理）
      await expect(pending).rejects.toThrow(/B2 live SSE aborted/);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    // S1: the observer-failure catch branch — a wire failure observed mid
    // capture must surface as the B2 failed error, not a generic one.
    // S1: observer 失敗の catch 分岐 — 取得中に観測した通信上の失敗は、汎用エラーではなく
    // 「B2 failed」エラーとして表面化しなければならない。
    class FailingObserver {
      frames = [];
      controller = new AbortController();
      failure = undefined;
      task = Promise.resolve();
      start() {
        this.failure = new Error('wire violation');
        return Promise.resolve();
      }
    }
    await expect(
      loadSse(FailingObserver)('http://spring', 'sess', {
        tenantId: 't',
        until: () => false,
        timeoutMs: 1_000,
      }),
      // Anchored: without the failure branch the same error text resurfaces
      // wrapped in the incomplete branch, which a substring match would pass.
      // 先頭アンカー付き: 失敗分岐が無いと同じエラー文が incomplete 分岐に包まれて再登場し、
      // 部分一致だとそれでも通ってしまう。
    ).rejects.toThrow(/^B2 live SSE failed: Error: wire violation/);
    // S1: the capture-incomplete catch branch — a wait budget exhausted with
    // no observer failure and no abort must surface as incomplete.
    // S1: 取得未完了の catch 分岐 — observer の失敗も中断も無いまま待ち予算が尽きた場合は
    // incomplete として表面化しなければならない。
    await expect(
      loadSse(DrainingObserver)('http://spring', 'sess', {
        tenantId: 't',
        until: () => false,
        timeoutMs: 20,
      }),
    ).rejects.toThrow(/B2 live SSE capture incomplete/);
  });

  // B2 (behavioural): the shared SseObserver parse loop — split frames, the
  // wire-format assertions (id === sequence, event === type, SSE content-type)
  // and early close. This is the tree's split-frame witness now that the
  // runner drives the shared observer instead of a private loop (R1-5).
  // B2（振る舞い）: 共有の SseObserver の解析ループ — 分割されたフレーム、通信形式のアサーション
  // （id === sequence、event === type、SSE の content-type）、早期クローズ。ランナーが独自ループではなく
  // 共有 observer を使うようになったので、これがツリー内唯一の「分割フレーム」の証人である（R1-5）。
  // 【補足】vi.stubGlobal('fetch', ...) でグローバルの fetch を差し替え、1 文字ずつのチャンクに
  // 分けた ReadableStream を返させる。テスト末尾の vi.unstubAllGlobals() で元に戻す。
  it('behaves SseObserver on split chunks and wire violations', async () => {
    const { SseObserver } = await import(
      '../../integration-tests/helpers/hosted-sse-observer.js'
    );
    const chunksOf = (text, size) => {
      const chunks = [];
      for (let i = 0; i < text.length; i += size)
        chunks.push(text.slice(i, i + size));
      return chunks;
    };
    const sseResponse = (chunks, contentType = 'text/event-stream') => ({
      status: 200,
      headers: {
        get: (name) => (name === 'content-type' ? contentType : null),
      },
      body: new ReadableStream({
        start(controller) {
          for (const chunk of chunks)
            controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }),
    });
    const opts = {
      surface: 'public',
      sessionId: 'sess',
      storeUrl: 'http://spring',
      tenantId: 't',
      timeoutMs: 5_000,
    };
    const stream =
      'id: 1\nevent: item.output_text.delta\ndata: {"sequence":1,"type":"item.output_text.delta","data":{"text":"A"}}\n\n' +
      'id: 2\nevent: turn.completed\ndata: {"sequence":2,"type":"turn.completed","terminal":true}\n\n';
    vi.stubGlobal('fetch', async () => sseResponse(chunksOf(stream, 1)));
    const observer = new SseObserver(opts);
    await observer.start(0);
    await observer.task;
    expect(observer.failure).toBeUndefined();
    expect(observer.frames.map((frame) => frame.id)).toEqual([1, 2]);
    expect(observer.frames[0].data.data.text).toBe('A');
    // id disagreeing with the payload sequence is a wire failure, not a frame.
    // id とペイロードの sequence が食い違うのは通信上の失敗であり、フレームとしては扱わない。
    vi.stubGlobal('fetch', async () =>
      sseResponse([
        'id: 9\nevent: item.output_text.delta\ndata: {"sequence":1,"type":"item.output_text.delta"}\n\n',
      ]),
    );
    const badId = new SseObserver(opts);
    await badId.start();
    await badId.task;
    expect(badId.failure).toBeDefined();
    expect(badId.frames).toHaveLength(0);
    // A 200 that is not an SSE stream fails at start, not as zero frames.
    // SSE ストリームでない 200 応答は「0 フレーム」ではなく start の時点で失敗する。
    vi.stubGlobal('fetch', async () => sseResponse([], 'text/html'));
    const html = new SseObserver(opts);
    await expect(html.start()).rejects.toThrow();
    vi.unstubAllGlobals();
  });

  // B2 (behavioural): the lifted stream-view audit (R1-6) — every clause is
  // executed on injected views, including the double-terminal, shared-Part,
  // missing-item, blanking and replay-Part regressions (R1-2/R1-3/R1-4).
  // B2（振る舞い）: 切り出したストリームビュー監査（R1-6） — 二重終端、Part の共有、item 欠落、
  // 空白化、replay の Part に関する退行（R1-2/R1-3/R1-4）を含め、注入したビューで全条件を実行する。
  // 【補足】3 つのビュー: live（接続し続けた SSE で見えたイベント）、reload（後から再読込した履歴。
  // 撤回されたプレフィックスは空白化される）、replay（Last-Event-ID で再接続したクライアントの見え方）。
  // views() が正常形を返し、各ケースはそのコピーを 1 か所だけ壊して監査が red になることを確かめる。
  it('behaves assertB2StreamViews on injected views', () => {
    const audit = load(
      [
        'assertB2StreamViews',
        'b2DeltaIdentity',
        'textDeltas',
        'eventText',
        'reconciledBetween',
      ],
      'assertB2StreamViews',
    )().assertB2StreamViews;
    const delta = (sequence, text, partId, itemId = 'item_turn_assistant') => ({
      sequence,
      terminal: false,
      type: 'item.output_text.delta',
      turn_id: 'turn_x',
      item_id: itemId,
      content_part_id: partId,
      data: { text },
    });
    const blanked = (sequence) => ({
      sequence,
      terminal: false,
      type: 'item.output_text.delta',
      turn_id: 'turn_x',
      item_id: null,
      content_part_id: null,
      data: { text: '' },
    });
    const reconciled = (sequence) => ({
      sequence,
      terminal: false,
      type: 'stream.reconciled',
      turn_id: 'turn_x',
      data: {},
    });
    const terminal = (sequence) => ({
      sequence,
      terminal: true,
      type: 'turn.completed',
      turn_id: 'turn_x',
      data: {},
    });
    const views = () => ({
      live: [
        delta(1, 'P1', 'partA'),
        reconciled(2),
        delta(3, 'P2', 'partB'),
        reconciled(4),
        delta(5, 'ANSWER', 'partC'),
        terminal(6),
      ],
      reload: [
        blanked(1),
        blanked(3),
        delta(5, 'ANSWER', 'partC'),
        terminal(6),
      ],
      replay: [
        blanked(1),
        blanked(3),
        delta(5, 'ANSWER', 'partC'),
        terminal(6),
      ],
      partials: ['P1', 'P2'],
      answer: 'ANSWER',
      firstPrefixSequence: 1,
      secondPrefixSequence: 3,
      originalTurnId: 'turn_x',
    });
    const healthy = audit(views());
    expect(healthy.livePartial1.partIds).toEqual(['partA']);
    expect(healthy.reloadAnswer.partIds).toEqual(['partC']);
    // R1-2: a second terminal in the drained live capture must red.
    // R1-2: ドレインした live 取得に 2 つ目の終端があれば red。
    const doubleTerminal = views();
    doubleTerminal.live.push(terminal(7));
    expect(() => audit(doubleTerminal)).toThrow(/B2 live SSE: .*terminals=2/);
    // A shared content Part means the retraction never broke the continuation.
    // content Part を共有しているのは、撤回が続きの流れを断ち切らなかったことを意味する。
    const sharedPart = views();
    sharedPart.live[2] = delta(3, 'P2', 'partA');
    expect(() => audit(sharedPart)).toThrow(/share a content Part/);
    // R1-3: a generation carrying no item_id must red, not pass via the union.
    // R1-3: item_id を持たない世代は、和集合を経由して通るのではなく red にならなければならない。
    const missingItem = views();
    missingItem.live[0] = delta(1, 'P1', 'partA', null);
    expect(() => audit(missingItem)).toThrow(
      /expected one shared assistant item/,
    );
    // An unblanked prefix in reload must red.
    // reload で空白化されていないプレフィックスがあれば red。
    const unblanked = views();
    unblanked.reload[0] = delta(1, 'P1', 'partA');
    expect(() => audit(unblanked)).toThrow(/not blanked in reload/);
    // R1-4: the replay must match the surviving answer's Part, not just item.
    // R1-4: replay は生き残った回答の item だけでなく Part とも一致しなければならない。
    const replayPart = views();
    replayPart.replay[2] = delta(5, 'ANSWER', 'partD');
    expect(() => audit(replayPart)).toThrow(/B2 replay view/);
    // A wrong converged live text must red.
    // live で収束したテキストが誤っていれば red。
    const wrongText = views();
    wrongText.live[4] = delta(5, 'WRONG', 'partC');
    expect(() => audit(wrongText)).toThrow(/B2 live SSE/);
    // F5: the LIVE answer's identity is load-bearing — a live stream that
    // delivers the surviving answer under the dead generation's Part, with no
    // identity, or under a foreign item must red even when reload/replay are
    // correct (live-only counterexamples).
    // F5: live の回答の識別子は検査上重要 — 生き残った回答を、死んだ世代の Part で、識別子なしで、
    // あるいは無関係な item で届ける live ストリームは、reload/replay が正しくても red でなければならない
    // （live だけの反例）。
    const liveDeadPart = views();
    liveDeadPart.live[4] = delta(5, 'ANSWER', 'partA');
    expect(() => audit(liveDeadPart)).toThrow(
      /live answer identity differs from reload/,
    );
    const liveNoIdentity = views();
    liveNoIdentity.live[4] = delta(5, 'ANSWER', null, null);
    expect(() => audit(liveNoIdentity)).toThrow(
      /live answer carries no identity/,
    );
    const liveForeignItem = views();
    liveForeignItem.live[4] = delta(5, 'ANSWER', 'partZ', 'item_foreign');
    expect(() => audit(liveForeignItem)).toThrow(
      /live answer identity differs from reload/,
    );
    // F6: a replay failure terminal (same turn id, text and identities) must
    // red — a reconnecting client shown a failure while live/reload show
    // success is not a passing B2.
    // F6: replay の失敗終端（ターン id・テキスト・識別子は同じ）は red でなければならない —
    // live/reload が成功を示すのに再接続したクライアントには失敗が見える状態は、B2 の合格ではない。
    const replayFailed = views();
    replayFailed.replay[3] = { ...terminal(6), type: 'turn.failed' };
    expect(() => audit(replayFailed)).toThrow(/B2 replay view/);
    const replayCancelled = views();
    replayCancelled.replay[3] = { ...terminal(6), type: 'turn.cancelled' };
    expect(() => audit(replayCancelled)).toThrow(/B2 replay view/);
    // Adversarial completeness: every remaining clause has a counterexample.
    // A live FAILURE terminal (count still one) must red.
    // 敵対的な網羅: 残りの条件にもすべて反例を用意する。
    // live の「失敗」終端（件数は 1 のまま）は red。
    const liveFailed = views();
    liveFailed.live[5] = { ...terminal(6), type: 'turn.failed' };
    expect(() => audit(liveFailed)).toThrow(/B2 live SSE/);
    // A missing earlier prefix in the live capture must red.
    // live 取得に以前のプレフィックスが欠けていれば red。
    const missingPartial = views();
    missingPartial.live.splice(2, 1);
    expect(() => audit(missingPartial)).toThrow(/B2 live SSE/);
    // Only one retraction in the live capture must red.
    // live 取得の撤回が 1 回しかなければ red。
    const singleRetraction = views();
    singleRetraction.live.splice(3, 1);
    expect(() => audit(singleRetraction)).toThrow(/B2 live SSE/);
    // A retraction AFTER the new prefix (wrong order) must red.
    // 新しいプレフィックスの「後」の撤回（順序違い）は red。
    const lateRetraction = views();
    lateRetraction.live = [
      delta(1, 'P1', 'partA'),
      delta(3, 'P2', 'partB'),
      reconciled(4),
      delta(5, 'ANSWER', 'partC'),
      reconciled(6),
      terminal(7),
    ];
    lateRetraction.firstPrefixSequence = 1;
    lateRetraction.secondPrefixSequence = 3;
    expect(() => audit(lateRetraction)).toThrow(/B2 live SSE/);
    // An unblanked prefix in the REPLAY view must red.
    // replay ビューで空白化されていないプレフィックスは red。
    const replayUnblanked = views();
    replayUnblanked.replay[0] = delta(1, 'P1', 'partA');
    expect(() => audit(replayUnblanked)).toThrow(/B2 replay view/);
    // S1 (per-clause pinning): each case below isolates one audit clause that
    // survived a single-clause deletion before the case existed; every case
    // was delete-control verified against its named clause.
    // An extra delta after the last retraction breaks the converged LIVE text
    // while every identity, ordering and terminal check still holds.
    // S1（条件ごとの固定）: 以下の各ケースは、そのケースが存在する前は単一条件の削除をすり抜けていた
    // 監査条件を 1 つずつ切り出したもの。各ケースは対応する条件を消して red になることを確認済み。
    // 最後の撤回の後に余分な delta があると、識別子・順序・終端のチェックはすべて通ったまま、
    // live の収束テキストだけが壊れる。
    const liveExtraDelta = views();
    liveExtraDelta.live = [
      delta(1, 'P1', 'partA'),
      reconciled(2),
      delta(3, 'P2', 'partB'),
      reconciled(4),
      delta(5, 'ANSWER', 'partC'),
      delta(6, 'EXTRA', 'partC'),
      terminal(7),
    ];
    expect(() => audit(liveExtraDelta)).toThrow(
      /B2 live SSE: text="ANSWEREXTRA"/,
    );
    // No retraction strictly between the two prefixes (both sit between
    // partial2 and the answer): the first ordering clause must red while the
    // count, converged text and second ordering all hold.
    // 2 つのプレフィックスの「間」に撤回が無い（2 回とも partial2 と回答の間にある）: 件数・収束テキスト・
    // 2 つ目の順序はすべて成立したまま、1 つ目の順序条件が red にならなければならない。
    const earlyOrdering = views();
    earlyOrdering.live = [
      delta(1, 'P1', 'partA'),
      delta(3, 'P2', 'partB'),
      reconciled(4),
      reconciled(5),
      delta(6, 'ANSWER', 'partC'),
      terminal(7),
    ];
    expect(() => audit(earlyOrdering)).toThrow(
      /B2 live SSE: text="ANSWER" terminals=1 partial1=1 partial2=1 answer=1 retractions=2/,
    );
    // A PREFIX group under a foreign item (every group still carries an item
    // and the live/reload answer identities agree) must red the one-shared-
    // item clause, not slip through the per-group presence check.
    // 無関係な item に属するプレフィックスのグループ（どのグループも item を持ち、live/reload の回答識別子も
    // 一致している）は、グループごとの存在チェックをすり抜けず「共有 item は 1 つ」の条件で red になること。
    const foreignPrefixItem = views();
    foreignPrefixItem.live[0] = delta(1, 'P1', 'partA', 'item_foreign');
    expect(() => audit(foreignPrefixItem)).toThrow(
      /expected one shared assistant item/,
    );
    // The SECOND reload prefix left unblanked (the first is blanked) must red.
    // reload の「2 つ目」のプレフィックスだけ空白化されていない（1 つ目は空白化済み）場合も red。
    const reloadSecondUnblanked = views();
    reloadSecondUnblanked.reload[1] = delta(3, 'P2', 'partB');
    expect(() => audit(reloadSecondUnblanked)).toThrow(/not blanked in reload/);
    // An extra delta in the REPLAY's converged text must red.
    // replay の収束テキストに余分な delta があれば red。
    const replayExtraDelta = views();
    replayExtraDelta.replay = [
      blanked(1),
      blanked(3),
      delta(5, 'ANSWER', 'partC'),
      delta(6, 'EXTRA', 'partC'),
      terminal(7),
    ];
    expect(() => audit(replayExtraDelta)).toThrow(
      /B2 replay view: text="ANSWEREXTRA"/,
    );
    // A double-projected terminal in the REPLAY must red the count clause.
    // replay で終端が二重投影されていれば、件数の条件で red。
    const replayDoubleTerminal = views();
    replayDoubleTerminal.replay.push(terminal(7));
    expect(() => audit(replayDoubleTerminal)).toThrow(
      /B2 replay view: .*terminals=2/,
    );
    // A MISSING blanked prefix frame in replay (not an unblanked one) must
    // red: dropping the frame leaves the converged text intact, so only the
    // per-sequence blanking clauses catch it.
    // replay で空白化済みプレフィックスのフレームが「欠落」している（空白化されていないのではなく）場合も
    // red: フレームを落としても収束テキストは無傷なので、捕まえられるのは sequence ごとの空白化条件だけ。
    const replayMissingFirst = views();
    replayMissingFirst.replay = replayMissingFirst.replay.filter(
      (event) => event.sequence !== 1,
    );
    expect(() => audit(replayMissingFirst)).toThrow(/B2 replay view/);
    const replayMissingSecond = views();
    replayMissingSecond.replay = replayMissingSecond.replay.filter(
      (event) => event.sequence !== 3,
    );
    expect(() => audit(replayMissingSecond)).toThrow(/B2 replay view/);
    // The replay answer under a foreign ITEM (same Part) must red the item
    // comparison independently of the Part comparison.
    // 無関係な item（Part は同じ）に属する replay の回答は、Part の比較とは独立に item の比較で red になること。
    const replayForeignItem = views();
    replayForeignItem.replay[2] = delta(5, 'ANSWER', 'partC', 'item_foreign');
    expect(() => audit(replayForeignItem)).toThrow(/B2 replay view/);
  });

  // B2: pin the identity/live-SSE observations and their harness-only gate so a
  // regression reds here at unit speed, not only in the real-stack lane.
  // B2: 識別子/live SSE の観測と、それが harness-only でだけ有効になるゲートを固定し、退行が
  // 実スタックのレーンだけでなく単体テストの速さでここで red になるようにする。
  it('pins the B2 stream-identity and live-SSE observations', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain('function b2DeltaIdentity(');
    expect(source).toContain('function b2ModelAttempts(');
    expect(source).toContain('async function readPublicSse(');
    expect(source).toContain('function assertB2StreamViews(');
    expect(source).toContain('function readJournalManagedEvents(');
    expect(source).toContain('function textDeltas(');
    expect(source).toContain('item_id?: string | null;');
    expect(source).toContain('content_part_id?: string | null;');
    expect(source).toContain('turn_id?: string | null;');
    expect(source).toContain('B2 attempt identities:');
    expect(source).toContain('B2 live SSE:');
    expect(source).toContain('B2 stream identities:');
    expect(source).toContain('B2 replay view:');
    expect(source).toContain('b2-identities.json');
    // R1-5: the runner drives the shared observer, not a private parse loop.
    // R1-5: ランナーは独自の解析ループではなく共有の observer を使う。
    expect(source).toContain(
      "import { SseObserver } from '../integration-tests/helpers/hosted-sse-observer.js';",
    );
    // R1-2: the terminal is a progress signal; a bounded drain keeps reading.
    // R1-2: 終端は進捗の合図にすぎず、上限付きのドレインで読み続ける。
    expect(source).toContain('const drainMs = options.drainMs ?? 2_000;');
    // R1-1: the capture promise is marked handled at creation, and the
    // teardown aborts observers (not bare controllers).
    // R1-1: 取得の Promise は作成時点で「処理済み」に印付けし、後片付けは（素の controller ではなく）
    // observer を abort する。
    expect(source).toContain('b2LiveCapture.catch(() => undefined);');
    expect(source).toContain(
      'for (const observer of b2SseObservers) observer.controller.abort();',
    );
    // R1-10: the model-round evidence is named explicitly, not borrowed from
    // a packaged-undefined-<epoch> gate directory.
    // R1-10: モデルラウンドの証拠ディレクトリは明示的に名前を付け、packaged-undefined-<epoch> という
    // ゲート用ディレクトリを流用しない。
    expect(source).toContain('const modelRoundEvidenceDirectory =');
    expect(source).toContain('writeEvidenceFile(modelRoundEvidenceDirectory, ');
    // The live capture starts before the first prefix and only in the
    // harness-only model-round variant; the frozen control plane keeps scope.
    // live 取得は最初のプレフィックスより前に、かつ harness-only のモデルラウンド版でだけ開始する。
    // 凍結したコントロールプレーン側の範囲はそのまま維持する。
    const captureAt = source.indexOf('b2LiveCapture = readPublicSse(');
    expect(captureAt).toBeGreaterThan(-1);
    expect(source.slice(captureAt - 600, captureAt)).toContain(
      'if (harnessOnly)',
    );
    // The converged live view is the deltas after the LAST retraction — the
    // public stream.reconciled frame has no payload, so a raw concatenation of
    // every delta frame would still include the dead prefixes.
    // live の収束ビューは「最後の」撤回より後の delta — 公開の stream.reconciled フレームはペイロードを
    // 持たないので、全 delta フレームを単純連結すると死んだプレフィックスまで含んでしまう。
    const viewsAt = source.indexOf('function assertB2StreamViews(');
    expect(viewsAt).toBeGreaterThan(-1);
    expect(source.slice(viewsAt, viewsAt + 1600)).toContain(
      'event.sequence > last',
    );
    // The attempt-identity check runs before the shared audit (root-cause
    // diagnosis), gated on harnessOnly; the replay uses Last-Event-ID.
    // 試行識別子のチェックは共有監査より前に（根本原因の診断のため）harnessOnly のときだけ実行し、
    // replay は Last-Event-ID を使う。
    const auditAt = source.indexOf('B2 attempt identities:');
    expect(source.slice(auditAt - 600, auditAt)).toContain('if (harnessOnly)');
    expect(source).toContain("lastEventId: '0',");
  });

  // 【補足】「Runtime の準備完了イベントは最初のモデル出力イベントより前に来る」という順序検査が、
  // 遅延時間ではなく sequence 番号の比較で行われていること（遅延ベースの旧変数が消えていること）と、
  // README にもその保証が書かれていることを固定する。
  it('requires Runtime readiness before model output regardless of the delay', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain(
      'if (runtimeReady.event.sequence >= firstModel.event.sequence) {',
    );
    expect(source).not.toContain('modelBeforeRuntimeAssertionDelayMs');
    expect(source).toContain(
      'Runtime readiness did not precede the first model event',
    );
    expect(read('packages/managed-agent-server/README.md')).toContain(
      'Runtime readiness before the first model event',
    );
  });

  // When the assertion fires the operator must tell an ordering defect from
  // provider latency, so the thrown message must carry the deciding sequence
  // operands alongside the in-scope timings (observedAt is a poll-batch stamp,
  // so the timings alone can be identical or argue against the verdict).
  // アサーションが発火したとき、運用者は「順序の欠陥」か「プロバイダーの遅延」かを見分けなければならない。
  // そのため例外メッセージには、判定に使った sequence の値と、その時点の経過時間を一緒に載せる
  // （observedAt はポーリングのバッチ単位の時刻なので、時間だけでは同じ値になったり判定と矛盾したりしうる）。
  it('reports the ordering timings when the assertion fires', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain('firstModelSequence=${firstModel.event.sequence}');
    expect(source).toContain(
      'runtimeReadySequence=${runtimeReady.event.sequence}',
    );
    expect(source).toContain(
      'firstModelEventMs=${firstModel.observedAt - requestStartedAt}',
    );
    expect(source).toContain(
      'runtimeReadyMs=${runtimeReady.observedAt - requestStartedAt}',
    );
    expect(source).toContain('runtimeDelayMs=${runtimeDelayMs}');
  });

  // #12941: the README named scripts/run-managed-hosted-runtime-e2e.ts as the
  // deterministic CI proof, a file that has never existed. Any script the
  // README names must be real.
  // #12941: README が決定的な CI の証明として scripts/run-managed-hosted-runtime-e2e.ts を挙げていたが、
  // そのファイルは一度も存在したことがなかった。README が名指しするスクリプトはすべて実在しなければならない。
  it('names only scripts that exist', () => {
    const readme = read('packages/managed-agent-server/README.md');
    expect(readme).not.toContain('run-managed-hosted-runtime-e2e');
    for (const script of namedScripts(readme)) {
      expect(
        existsSync(new URL(`../../${script}`, import.meta.url)),
        `${script} named in the managed-agent README does not exist`,
      ).toBe(true);
    }
  });

  // With the server defaults flipped on, dropping these pins would make the
  // runner start the durable path off Linux and fail at server startup while
  // `npm run test:scripts` stayed green: trusted recovery is pinned off at
  // both Spring launch sites, and durable local process only ever follows the
  // runtimeTakeover modes.
  // サーバーの既定値が有効側に切り替わった今、これらのピンを外すと、ランナーが Linux 以外で永続経路を
  // 起動してサーバー起動時に失敗する一方、`npm run test:scripts` は green のままになってしまう:
  // 信頼済み回復（trusted recovery）は両方の Spring 起動箇所で無効に固定し、永続ローカルプロセスは
  // runtimeTakeover モードのときにだけ有効にする。
  it('pins the runtime recovery flags for every runner mode', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain(
      'const runtimeTakeover = inflightFailover || continuationFailover;',
    );
    expect(
      source.match(
        /if \(runtimeTakeover && !harnessOnly && process\.platform !== 'linux'\)/,
      ),
      'only orphaned Runtime takeover modes must require Linux',
    ).not.toBeNull();
    expect(
      source.match(
        /QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY:\s*'false'/g,
      ),
      'both Spring launch sites must pin trusted reboot recovery off',
    ).toHaveLength(2);
    expect(
      source.match(
        /QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:\s*'false'/g,
      ),
      'both non-runtimeTakeover branches must pin durable local process off',
    ).toHaveLength(2);
    expect(
      source.match(
        /\.\.\.\(runtimeTakeover\s*\?\s*\{\s*QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:\s*process\.platform === 'linux' \? 'true' : 'false'/g,
      ),
      'both durable local process branches must follow runtimeTakeover, Linux-gated',
    ).toHaveLength(2);
  });

  // The frozen control-plane arm proves #12952 Q2's binding half only if the
  // woken former Spring really tried its stale claim: without the general-log
  // witness every unchanged row would hold just as well after a wake that
  // never reached a store call. A failed run must also wake the stopped JVM
  // before teardown, or stopChild's SIGTERM stays pending on it.
  // 凍結コントロールプレーンの分岐が #12952 Q2 の「束縛」側を証明するのは、起こされた旧 Spring が
  // 実際に古い claim を試みた場合だけ: general log（MySQL の全クエリログ）による証人が無ければ、
  // ストア呼び出しに一度も到達しなかった起床の後でも、変化しなかった行はすべて同じように成立してしまう。
  // また失敗した実行でも、後片付けの前に停止中の JVM を起こさなければならない。さもないと
  // stopChild の SIGTERM が保留されたままになる。
  // 【補足】「凍結」は SIGSTOP でプロセスを一時停止し、「起床」は SIGCONT で再開すること。
  // 停止中のプロセスには SIGTERM が届いても処理されない。
  it('keeps the frozen control-plane wake non-vacuous and woken at teardown', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain("SET GLOBAL general_log = 'ON'");
    expect(source).toMatch(
      /LOCATE\(\$\{sqlString\(formerDispatchOwner\)\}, CONVERT\(argument USING utf8mb4\)\)/,
    );
    // Only statements sent after the wake may count, or the frozen owner's
    // pre-freeze renewals would satisfy the witness on their own.
    // 起床後に送られた文だけを数える。さもないと凍結前の所有者による更新（renewal）だけで証人が満たされてしまう。
    expect(source).toMatch(
      /FROM mysql\.general_log WHERE event_time >= \$\{sqlString\(wokeAt\)\}/,
    );
    const quiet = source.indexOf("'Replacement quiet before the wake'");
    const wake = source.indexOf(
      "signalProcessTree(child.child, 'SIGCONT');",
      quiet,
    );
    const witness = source.indexOf(
      '(remainingMs) => staleClaimUpdates(remainingMs) > 0',
    );
    const compare = source.indexOf('const afterWake = fencedState();');
    expect(quiet).toBeGreaterThan(-1);
    expect(
      wake,
      'the before-wake snapshot must settle before the former pair resumes',
    ).toBeGreaterThan(quiet);
    expect(witness).toBeGreaterThan(wake);
    expect(
      compare,
      'the fenced-state comparison must wait for the stale-claim witness',
    ).toBeGreaterThan(witness);
    // The waits are awaited: a floating one would let the comparison run
    // before anything it waits for was observed.
    // 待機は await される: await されない（浮いた）待機だと、待つべきものが観測される前に比較が実行されてしまう。
    for (const label of [
      'Replacement quiet before the wake',
      'Woken control plane exercises its stale claim',
      'Woken Harness meets the writer fence',
    ]) {
      expect(source).toMatch(new RegExp(`await waitUntil\\(\\s*'${label}'`));
    }
    // A dead replacement would hold every snapshot still: each wait in the
    // window watches the pair, and the verdict checks it once more.
    // 置き換え側が死んでいると、どのスナップショットも変化しないまま成立してしまう: 窓内の各待機は
    // そのペア（replacementSpring と finishingHarness）を監視し、判定でもう一度確認する。
    expect(source).toContain(
      'const owners = [replacementSpring, finishingHarness];',
    );
    for (const label of [
      'Replacement quiet before the wake',
      'Former control plane wake',
      'Woken control plane exercises its stale claim',
      'Woken Harness meets the writer fence',
    ]) {
      const at = source.indexOf(`'${label}'`);
      const end = source.indexOf('\n        );', at);
      expect(at, label).toBeGreaterThan(-1);
      expect(source.slice(at, end), label).toMatch(/\n {10}owners,$/);
    }
    const ownersAlive = source.indexOf(
      'for (const owner of owners) {\n          if (childExited(owner.child)) {\n            throw new Error(',
      compare,
    );
    expect(ownersAlive).toBeGreaterThan(compare);
    expect(ownersAlive).toBeLessThan(
      source.indexOf('const moved = (', compare),
    );
    // The baseline the comparison uses is the snapshot the quiet poll
    // settled on, taken before the wake.
    // 比較の基準は、静穏待ちのポーリングが落ち着いた時点のスナップショットで、起床前に取得したもの。
    const settle = source.indexOf('beforeWake = settled;', quiet);
    expect(
      settle,
      'the snapshot the equality gate compares must be taken before the wake',
    ).toBeGreaterThan(quiet);
    expect(settle).toBeLessThan(wake);
    expect(
      source.slice(wake, compare),
      'the baseline must not be re-taken after the wake',
    ).not.toMatch(/\bbeforeWake\s*=/);
    // The woken Harness needs its home, or the checks hold by absence.
    // 起こされた Harness にはホームディレクトリが必要。無いとチェックは「不在だから成立」してしまう。
    const home = source.indexOf(
      "'Frozen control-plane arm lost the Harness home the wake depends on'",
    );
    expect(home).toBeGreaterThan(quiet);
    expect(home).toBeLessThan(wake);
    // The writer axis: no refusal before the wake, one after it, and the
    // comparison waits for it. The refusal text is the store's own.
    // 書き込み側の軸: 起床前に拒否は 0 件、起床後に 1 件以上あり、比較はそれを待つ。拒否メッセージは
    // ストア（Java の JournalFencing）自身の文言と一致させる。
    const refusal = 'The Managed Session writer grant is stale or unavailable';
    expect(source).toContain(`'${refusal}'`);
    expect(
      read(
        'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/JournalFencing.java',
      ),
    ).toContain(`"${refusal}."`);
    const writerBefore = source.indexOf(
      'if (harness.log().includes(staleWriterRefusal))',
    );
    // Counted on the output kept since the wake, not the rolling log tail.
    // 数えるのはローリングするログ末尾ではなく、起床以降に保持した出力。
    expect(source).toContain(
      'harnessOutputSinceWake.split(staleWriterRefusal).length - 1',
    );
    const writerWitness = source.indexOf('() => staleWriterRefusals() > 0');
    expect(writerBefore).toBeGreaterThan(quiet);
    expect(writerBefore).toBeLessThan(wake);
    expect(writerWitness).toBeGreaterThan(wake);
    expect(compare).toBeGreaterThan(writerWitness);
    const teardown = source.lastIndexOf('} finally {');
    const teardownWake = source.indexOf(
      'for (const child of frozenChildren.splice(0))',
      teardown,
    );
    const stop = source.indexOf('await stopChild(child.child);', teardown);
    expect(teardownWake).toBeGreaterThan(teardown);
    expect(stop).toBeGreaterThan(teardownWake);
  });

  // Every mode now runs through the G0 public Workspace admission, and the
  // failover modes hand the same Session to a replacement owner: both Spring
  // launch sites and both Harness launch sites must carry the admission
  // wiring, or a mode turns red only after the failover kill with an error
  // that reads like a takeover defect instead of a config asymmetry.
  // 現在はすべてのモードが G0 の公開 Workspace 受け入れ（admission）を通り、フェイルオーバー系モードは
  // 同じ Session を置き換え先の所有者に引き渡す: Spring の 2 つの起動箇所と Harness の 2 つの起動箇所すべてに
  // admission の配線が必要。さもないとフェイルオーバーで kill した後になってから、設定の非対称ではなく
  // 引き継ぎの欠陥に見えるエラーで red になる。
  it('pins the G0 workspace admission at both launch sites', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain(
      'const workspaceTurns = runtimeTakeover || bigOutput;',
    );
    expect(
      source.match(
        /\.\.\.\(workspaceTurns \|\| commandRewriteRecovery\s*\?\s*\{\s*workspace:\s*\{\s*workspace_id:\s*boundWorkspaceId\s*\}\s*\}/,
      ),
      'every workspaceTurns or command-rewrite mode must create a Workspace-bound Session',
    ).not.toBeNull();
    expect(
      source.match(
        /directory === runtimeState && workspaceTurns\s*\?\s*\{\s*mode:\s*0o700\s*\}/,
      ),
      'every workspaceTurns mode must keep Runtime state owner-only',
    ).not.toBeNull();
    expect(
      source.match(
        /QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: trustedActorHeader/g,
      ),
      'both Spring launch sites must configure the trusted actor header',
    ).toHaveLength(2);
    expect(
      source.match(/QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED: 'true'/g),
      'both Spring launch sites must enable Hosted Workspace files',
    ).toHaveLength(2);
    expect(
      source.match(/'--managed-runtime-broker-url'/g),
      'both Harness launch sites must pass the Runtime Broker flags',
    ).toHaveLength(2);
    // The mount argument is pushed once into the springArguments both Spring
    // launch sites share; re-gating it would fail validateWorkspaceFiles at
    // startup in every non-workspaceTurns mode while CI stayed green.
    // マウント引数は両 Spring 起動箇所が共有する springArguments に 1 回だけ追加される。これを再び条件付きにすると、
    // workspaceTurns 以外の全モードで起動時に validateWorkspaceFiles が失敗する一方、CI は green のままになる。
    expect(
      source.match(/workspace-mounts\[0\]\.root=/g),
      'the shared Spring arguments must configure the Workspace mount',
    ).toHaveLength(1);
    // The mount root itself must sit in the unconditional mkdir list: a
    // re-gated entry still starts Spring (nothing checks the root exists)
    // and only breaks the real-model side-effect assertion, which no lane
    // runs.
    // マウントのルート自体も無条件の mkdir 一覧に入っていなければならない: 条件付きに戻しても Spring は起動し
    // （ルートの存在を確認する処理は無い）、壊れるのは実モデルの副作用アサーションだけで、それを回すレーンは無い。
    expect(
      source.match(/^\s+workspaceMount,$/m),
      'the Workspace mount root must be created for every mode',
    ).not.toBeNull();
    expect(
      source.match(/INSERT INTO qwen_managed_agent\.ma_workspace\b/g),
      'the Workspace registry row must be seeded for every mode',
    ).toHaveLength(1);
    expect(
      source.match(/INSERT INTO qwen_managed_agent\.ma_workspace_access/g),
      'the Workspace access grant must be seeded for every mode',
    ).toHaveLength(1);
    // The counts above cannot see WHERE an item sits: the runner before the
    // admission alignment gated these same items inside workspaceTurns
    // conditionals and satisfied every count. These negative pins are the
    // symmetry witness. The windows stay short so the gates that must stay
    // (durable local process, the Linux check, the 0700 state dir, the
    // unbound create body) and comments mentioning either predicate do not
    // trip them.
    // 上の件数チェックでは、項目が「どこに」あるかは見えない: admission を揃える前のランナーは、これらの
    // 項目を workspaceTurns の条件内に置いたまま全件数を満たしていた。以下の否定ピンが対称性の証人となる。
    // 窓は短く保ち、残すべきゲート（永続ローカルプロセス、Linux チェック、0700 の状態ディレクトリ、
    // Workspace 非束縛の作成本文）や、どちらかの述語に触れるコメントで誤発火しないようにする。
    // 【補足】「述語名の後 120 文字以内に設定項目が現れる」= 条件の内側に入れられた、とみなして拒否する。
    for (const predicate of ['workspaceTurns', 'runtimeTakeover']) {
      for (const reGated of [
        new RegExp(
          `${predicate}[\\s\\S]{0,120}?QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER`,
        ),
        new RegExp(
          `${predicate}[\\s\\S]{0,120}?QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED`,
        ),
        new RegExp(`${predicate}[\\s\\S]{0,120}?--managed-runtime-broker-url`),
        new RegExp(`${predicate}[\\s\\S]{0,120}?workspaceMount`),
        new RegExp(`if \\(${predicate}\\) \\{\\s*runMysql\\(`),
      ]) {
        expect(
          source.match(reGated),
          `G0 admission re-gated behind ${predicate}: ${reGated}`,
        ).toBeNull();
      }
    }
  });

  // The README currently names no script, so only a fixture can pin the
  // extractor itself: an extractor that stops matching must fail, not pass.
  // README は現在スクリプトを 1 つも名指ししていないので、抽出器そのものを固定できるのはフィクスチャだけ:
  // 一致しなくなった抽出器は（何も見つからず）合格するのではなく、失敗しなければならない。
  it('extracts the script spellings the README could use', () => {
    expect(namedScripts('npx tsx ./scripts/nope.ts')).toEqual([
      'scripts/nope.ts',
    ]);
    expect(namedScripts('see `scripts/nope.ts`')).toEqual(['scripts/nope.ts']);
    expect(namedScripts('packages/foo/scripts/nope.ts')).toEqual([]);
  });

  it('pins the fenced hosted-harness launch block in the server README to a startable form', () => {
    // The oracle is the profile validator itself, not a copy of its rules:
    // the documented launch must supply everything
    // validateHostedHarnessProfile rejects for missing, or the launch fails
    // at startup while this pin stays green. The block is matched exactly —
    // a grammar that parses the fence into argv/env fails open on every
    // shell spelling it does not model. The CLI-side credential names come
    // from the production constants so renaming one reddens this pin instead
    // of stranding the README's spelling.
    // 判定の拠り所（oracle）はプロファイル検証関数そのものであって、その規則のコピーではない: 文書化された
    // 起動コマンドは validateHostedHarnessProfile が「欠落」として拒否するものをすべて与えていなければならず、
    // さもないとこのピンが green のまま起動時に失敗する。ブロックは完全一致で照合する — フェンスを argv/env に
    // 解析する文法を作ると、モデル化していないシェルの書き方すべてで判定が甘くなる（fail open）。
    // CLI 側の認証情報の環境変数名は本番の定数から取るので、名前を変えれば README の綴りが取り残されず
    // このピンが red になる。
    const readme = read('packages/managed-agent-server/README.md');
    const fencedBlocks = fencedShellBlocks(readme);
    const command =
      'qwen serve --profile hosted-harness --port 4171 --hostname 127.0.0.1 --no-web';
    const launchBlocks = fencedBlocks.filter((block) =>
      block.includes(command),
    );
    expect(
      launchBlocks,
      'the README must fence exactly one hosted-harness launch block',
    ).toHaveLength(1);
    expect(launchBlocks[0]).toBe(
      [
        `${QWEN_SERVER_TOKEN_ENV}="$QWEN_MANAGED_AGENT_HARNESS_TOKEN" \\`,
        `${HOSTED_HARNESS_CAPABILITY_DIGEST_ENV}="$QWEN_MANAGED_AGENT_CAPABILITY_DIGEST" \\`,
        command,
      ].join('\n') + '\n',
    );
    // A `$VAR` reference defers to a name the reader was told to export in
    // the Prerequisites section; a renamed or dropped export there expands
    // to empty in the reader's shell and the launch dies at startup, so
    // every name the launch block references must be assigned inside that
    // section — an assignment in a fence anywhere else in the README never
    // reaches the reader's shell.
    // `$VAR` 参照は、Prerequisites（前提条件）節で export するよう読者に指示した名前に委ねている。そこで export が
    // 改名・削除されると読者のシェルでは空に展開され起動時に失敗するので、起動ブロックが参照する名前はすべて
    // その節の中で代入されていなければならない — README の他の場所のフェンス内の代入は読者のシェルに届かない。
    const prereqStart = readme.indexOf('## Prerequisites');
    const prereqEnd = readme.indexOf('## Public Session lifecycle');
    expect(prereqStart).toBeGreaterThan(-1);
    expect(prereqEnd).toBeGreaterThan(prereqStart);
    const assigned = new Set();
    for (const fenced of fencedShellBlocks(
      readme.slice(prereqStart, prereqEnd),
    )) {
      for (const match of fenced.matchAll(
        /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/gm,
      )) {
        assigned.add(match[1]);
      }
    }
    for (const match of launchBlocks[0].matchAll(
      /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    )) {
      expect(
        assigned.has(match[1]),
        `the launch block references $${match[1]}, which the Prerequisites section does not assign`,
      ).toBe(true);
    }
    // The validator's input is parsed from the pinned block so the fixture
    // cannot drift from the documented launch: an edit that drops --no-web
    // or widens --hostname must redden this oracle, not only the exact-text
    // pin above. mode stays the constant serve.ts hardcodes — the launch
    // carries no flag for it — and the deferred `$VAR` credentials stand in
    // as conforming values so the validator judges the launch's shape rather
    // than the placeholder spelling.
    // 検証関数への入力は固定したブロックから解析して作るので、フィクスチャが文書化された起動と食い違うことはない:
    // --no-web を落としたり --hostname を広げたりする編集は、上の完全一致ピンだけでなくこの oracle も red にする。
    // mode は serve.ts がハードコードしている定数のまま（起動コマンドにそのフラグは無い）。後で展開される `$VAR` の
    // 認証情報は適合する値で代用し、検証関数がプレースホルダーの綴りではなく起動の形を判定するようにする。
    expect(() =>
      validateHostedHarnessProfile({
        profile: 'hosted-harness',
        hostname: /--hostname\s+(\S+)/.exec(launchBlocks[0])[1],
        port: Number(/--port\s+(\d+)/.exec(launchBlocks[0])[1]),
        mode: 'http-bridge',
        token: 'documented-value',
        serveWebShell: !launchBlocks[0].includes('--no-web'),
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      }),
    ).not.toThrow();
  });

  it('pairs the 4171 base-url export with a startup-order note in the dual-path entry', () => {
    // The base URL is read once at JVM startup, so the section that moves
    // Spring to 4171 must say the value applies before (or via a restart
    // of) `mvn spring-boot:run`, or the reader's running server stays on
    // the 4170 value exported in Prerequisites.
    // ベース URL は JVM 起動時に一度だけ読まれる。よって Spring を 4171 に移す節は、その値が
    // `mvn spring-boot:run` の前に（または再起動で）適用されると書かなければならない。さもないと
    // 読者の実行中サーバーは Prerequisites で export した 4170 のままになる。
    const readme = read('packages/managed-agent-server/README.md');
    const start = readme.indexOf(
      '## Full WebShell dual-path development entry',
    );
    const end = readme.indexOf('## Embedded Runtime Broker');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const slice = readme.slice(start, end);
    // The export must point at the port the documented launch binds, not at
    // a second copy of the number: a launch-block port bump mirrored into
    // the launch pin above would otherwise leave this assertion green while
    // Spring keeps calling the old port and every Managed Turn fails.
    // export は数値の 2 つ目のコピーではなく、文書化された起動がバインドするポートを指さなければならない:
    // さもないと起動ブロックのポート変更を上の起動ピンに反映しても、このアサーションは green のまま、
    // Spring は古いポートを呼び続けて全 Managed Turn が失敗する。
    const launchBlocks = fencedShellBlocks(readme).filter((fenced) =>
      fenced.includes('qwen serve --profile hosted-harness'),
    );
    expect(
      launchBlocks,
      'the README must fence exactly one hosted-harness launch block',
    ).toHaveLength(1);
    const port = /--port\s+(\d+)/.exec(launchBlocks[0])[1];
    expect(
      slice,
      'the Spring base URL must point at the port the launch block binds',
    ).toContain(
      `QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://127.0.0.1:${port}'`,
    );
    // The caveat sentence is hard-wrapped in the README, so match across the
    // line break; the fallback is the restart clause, not the bare word
    // `restart` that any unrelated sentence in the slice could supply.
    // 注意書きの文は README 内で固定幅改行されているので、改行をまたいで照合する。代替の一致先は
    // 再起動の節であって、範囲内の無関係な文でも満たせる素の単語 `restart` ではない。
    expect(slice.replace(/\s+/g, ' ')).toMatch(
      /read once at JVM startup|restart it with the override/i,
    );
    // The by-hand recipe re-anchors Spring to the Prerequisites environment.
    // Without a store descriptor the Harness answers every attach with
    // 400 invalid_managed_session_store, so the store must come on with the
    // Harness and find its workspace ID there: application.yml derives the
    // switch from the Harness, and Prerequisites exports the ID.
    // 手作業の手順は Spring を Prerequisites の環境に結び付け直す。ストア記述子が無いと Harness は
    // あらゆる attach に 400 invalid_managed_session_store を返すので、ストアは Harness と一緒に有効になり、
    // ワークスペース ID もそこで見つけなければならない: application.yml はスイッチを Harness の設定から導き、
    // Prerequisites が ID を export する。
    expect(
      read(
        'packages/managed-agent-server/server/src/main/resources/application.yml',
      ),
      'the Session Store switch must follow the Harness by default',
    ).toContain(
      "enabled: '${QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED:${qwen.managed-agent.harness.enabled:false}}'",
    );
    const prerequisites = readme.slice(
      readme.indexOf('## Prerequisites'),
      readme.indexOf('## Public Session lifecycle'),
    );
    expect(
      prerequisites,
      'Prerequisites must export the workspace ID that scopes the store',
    ).toMatch(/^export QWEN_MANAGED_AGENT_WORKSPACE_ID='[^']+'$/m);
    // The base URL is read once at JVM startup: exported below the restart
    // cue it never reaches the reader's JVM, and every Turn fails while the
    // recipe reads complete. The cue is hard-wrapped, so compare on the
    // collapsed slice, and require both positions so neither can pass as -1.
    // ベース URL は JVM 起動時に一度だけ読まれる: 再起動の合図より下で export すると読者の JVM に届かず、
    // 手順は完結して見えるのに全 Turn が失敗する。合図は固定幅改行されているので空白を畳んだ範囲で比較し、
    // どちらも -1（見つからない）のまま通らないよう両方の位置を必須にする。
    const flat = slice.replace(/\s+/g, ' ');
    const cue = flat.indexOf('restart it with the override');
    const baseUrlExport = flat.indexOf(
      `QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://127.0.0.1:${port}'`,
    );
    expect(cue, 'the slice must keep the Spring restart cue').toBeGreaterThan(
      -1,
    );
    expect(baseUrlExport).toBeGreaterThan(-1);
    expect(
      baseUrlExport,
      'the Harness base-url export must precede the Spring restart cue',
    ).toBeLessThan(cue);
  });

  it('keeps the review-corrections merge gates behind the CI-gated Hosted proofs', () => {
    // The hosted-harness-mysql CI job runs HostedWorkspaceToolTurnIT (a real
    // file-tool Turn through the packaged worker), fail-closed via the
    // failsafe includes and check-failsafe-reports.js, and the
    // hosted-failover-e2e job runs the three owner-failover E2E modes
    // against the production HTTP durable-store adapter. While both
    // oracles stand, the review-corrections gates must not re-assert those
    // capabilities as unproven — the foundation-boundary banner names that
    // document the current authority, so the false claim reaches
    // integrators in either language.
    // CI の hosted-harness-mysql ジョブは HostedWorkspaceToolTurnIT（パッケージ化した worker を通る実際の
    // ファイルツール Turn）を、failsafe の includes と check-failsafe-reports.js によって fail-closed で実行し、
    // hosted-failover-e2e ジョブは本番の HTTP 永続ストアアダプターに対して 3 つの所有者フェイルオーバー E2E モードを
    // 実行する。この 2 つの oracle がある限り、review-corrections 設計書の「残りのゲート」はそれらの能力を
    // 未証明として再主張してはならない — foundation-boundary のバナーは現時点の正典としてその文書を指すので、
    // 誤った主張がどちらの言語でもインテグレーターに届いてしまう。
    const toolTurnIt =
      'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedWorkspaceToolTurnIT.java';
    expect(
      existsSync(new URL(`../../${toolTurnIt}`, import.meta.url)) &&
        read('.github/workflows/sdk-java.yml').includes(
          'test:e2e:managed-session-failover',
        ),
      'the Hosted tool-turn IT and the failover E2E lane must both exist for this oracle to mean anything',
    ).toBe(true);
    for (const [file, heading, claim] of [
      [
        'docs/design/2026-09-25-managed-agent-review-corrections.md',
        '## Remaining integration gates',
        /what remains unproven is[^.]*\./gi,
      ],
      [
        'docs/design/2026-09-25-managed-agent-review-corrections.zh-CN.md',
        '## 剩余集成门禁',
        /仍未证明[^。]*。/g,
      ],
    ]) {
      const doc = read(file);
      expect(doc, `${file} must keep its merge-gates section`).toContain(
        heading,
      );
      const gates = doc.slice(doc.indexOf(heading));
      for (const [sentence] of gates.matchAll(claim)) {
        expect(
          sentence,
          `${file} lists CI-gated Hosted capabilities as unproven`,
        ).not.toMatch(
          /tool turns|durable-store adapter|worker bundle|工具 Turn/i,
        );
      }
    }
  });

  it('pins the attach-time generation fence in the Harness attachment contract', () => {
    // The attachment paragraph publishes which identities an attach does NOT
    // compare. The Harness keys its in-memory Session by sessionId alone and
    // compares no tenant on attach, so the paragraph must say exactly that —
    // an integrator who reads a tenant-keyed coalescing claim leaves tenant
    // scoping out of their own gateway on the recovery redrive, which is not
    // fenced. The Harness writer generation is the one identity that IS
    // enforced — the contract middleware answers a stale boot id with 409
    // hosted_harness_generation_mismatch and the attach handler rejects a
    // store descriptor whose writerId differs before any coalescing — so the
    // paragraph must name that rejection: an integrator reading "not
    // rejected" for the generation omits the 409 path and every attach fails
    // after a Harness restart with no documented way out. Each fence pin
    // below matches a polarity phrase, not the bare name: the name alone
    // stays green when the paragraph says the generation is not rejected or
    // the store fence is shipped behavior.
    // attachment の段落は、attach が「比較しない」識別情報を公開している。Harness はメモリ上の Session を
    // sessionId だけで引き、attach 時にテナントを比較しないので、段落もまさにそう書かなければならない —
    // テナント単位で束ねると読んだインテグレーターは、フェンスされていない回復時の再駆動で自分のゲートウェイから
    // テナントの範囲制御を外してしまう。Harness の writer 世代だけは強制される識別情報である — 契約ミドルウェアは
    // 古い boot id に 409 hosted_harness_generation_mismatch を返し、attach ハンドラーは writerId が異なる
    // ストア記述子を束ねる前に拒否する — ので、段落はその拒否を明記しなければならない: 世代について
    // 「拒否されない」と読んだインテグレーターは 409 の経路を省き、Harness 再起動後に全 attach が失敗して
    // 文書化された逃げ道も無くなる。以下のフェンスのピンは素の名前ではなく極性（肯定/否定）を含む句に一致させる:
    // 名前だけだと、段落が「世代は拒否されない」や「ストアのフェンスは出荷済みの動作」と書いても green のままになる。
    const readme = read('packages/managed-agent-server/README.md');
    const anchor = readme.indexOf('The Java connector caches an attachment');
    expect(anchor).toBeGreaterThan(-1);
    const end = readme.indexOf('\n\n', anchor);
    expect(end).toBeGreaterThan(anchor);
    const paragraph = readme.slice(anchor, end).replace(/\s+/g, ' ');
    expect(paragraph).toContain(
      'keys its in-memory Session by `sessionId` alone',
    );
    expect(paragraph).toContain(
      'fails closed with `409 hosted_harness_generation_mismatch`',
    );
    expect(paragraph).toContain(
      '`managed_session_store_conflict` fence is target design',
    );
  });

  // 【補足】ここから waitUntil（ランナーの汎用ポーリング待機関数）の単体テストが続く。
  // waitUntil(名前, 述語, タイムアウト ms, 監視する子プロセス) は述語が truthy を返すまで繰り返し呼び、
  // 期限切れ・子プロセスの早期終了・シグナル割り込みのいずれかで reject する。E2E の失敗時に
  // 「何を待っていて、なぜ失敗したか」を正しく報告できることを検証する。
  // このテスト: 述語が投げ続けたエラー（HTTP 503）が最終的な失敗メッセージに含まれること。
  it('waitUntil surfaces the last predicate error', async () => {
    const { waitUntil } = loadWaitUntil();
    await expect(
      waitUntil(
        'probe',
        () => Promise.reject(new Error('HTTP 503 wedged')),
        300,
      ),
    ).rejects.toThrow(/wedged/);
  });

  // A non-Error rejection is recorded on every poll; rendering only Error
  // instances would drop the one diagnostic the budget produced.
  // Error 以外による reject もポーリングのたびに記録される。Error インスタンスだけを表示すると、
  // 待機予算を使って得た唯一の診断情報を落としてしまう。
  // 【補足】JavaScript では Error 以外の任意の値（オブジェクト等）でも throw/reject できる点が Java と異なる。
  it('waitUntil surfaces a non-Error predicate rejection', async () => {
    const { waitUntil } = loadWaitUntil();
    // An object rejection discriminates inspect from String: the latter
    // renders "[object Object]" and drops the one diagnostic the poll
    // produced.
    // オブジェクトでの reject は inspect と String を判別する: 後者は "[object Object]" と表示し、
    // ポーリングが得た唯一の診断情報を落としてしまう。
    await expect(
      waitUntil('probe', () => Promise.reject({ status: 503 }), 300),
    ).rejects.toThrow(/503/);
    // The harness injects its own inspect as a parameter, so the runner's
    // binding is pinned by text: without the import, the free identifier
    // resolves to Node's deprecated global inspect in production.
    // ハーネスは自前の inspect を引数として注入するので、ランナー側の束縛はテキストで固定する:
    // import が無いと、本番ではこの自由識別子が Node の非推奨のグローバル inspect に解決されてしまう。
    expect(read('scripts/run-managed-agent-server-e2e.ts')).toMatch(
      /import \{ inspect \} from 'node:util'/,
    );
  });

  // 【補足】SIGINT（Ctrl+C）を受け取った状態では、ポーリング先頭のチェックで即座に
  // 「Interrupted by SIGINT」として抜けることを、interrupt セッター経由で検証する。
  it('exercises the poll-head interrupt early-exit through the setter', async () => {
    const { waitUntil, interrupt } = loadWaitUntil();
    interrupt('SIGINT');
    await expect(waitUntil('probe', () => false, 300)).rejects.toThrow(
      /Interrupted by SIGINT/,
    );
  });

  // Positive control: with no signal set the same poll fails by deadline,
  // so the setter — not a spurious initial value — drives the exit above.
  // 陽性対照（positive control）: シグナル未設定なら同じポーリングは期限切れで失敗する。つまり上の早期終了を
  // 起こしているのは、紛れ込んだ初期値ではなくセッターである。
  it('does not throw before the signal is set (positive control)', async () => {
    const { waitUntil } = loadWaitUntil();
    await expect(waitUntil('probe', () => false, 300)).rejects.toThrow(
      /did not become ready/,
    );
  });

  it('waitUntil bounds a stalled iteration by the deadline', async () => {
    const { waitUntil } = loadWaitUntil();
    const started = Date.now();
    await expect(
      waitUntil('probe', () => new Promise(() => {}), 300),
    ).rejects.toThrow(/predicate stalled/);
    // A hung predicate used to outlive timeoutMs several-fold.
    // 以前は、ハングした述語が timeoutMs の数倍も生き延びていた。
    // 【補足】このテストは「永遠に解決しない Promise」を返す述語でも、期限で打ち切られることを確認する。
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // The mirror of the stall bound: a poll already in flight at the deadline
  // must be allowed to answer. The final iteration can start with a sliver
  // of budget left, and a dependency that becomes ready inside that sliver
  // is ready — discarding its answer misreports it as a wedged predicate.
  // ストール上限の裏返し: 期限の時点ですでに実行中のポーリングには回答させなければならない。最後の反復は
  // 予算がわずかに残った状態で始まることがあり、そのわずかな間に準備完了になった依存先は準備完了である —
  // その回答を捨てると、述語が固まったと誤報告してしまう。
  it('waitUntil lets the final in-flight poll answer past the deadline', async () => {
    const { waitUntil } = loadWaitUntil();
    let polls = 0;
    await expect(
      waitUntil(
        'probe',
        async () => {
          // Key the transition on the poll count, not the clock: a
          // clock-keyed predicate must outwait one interval before it can
          // answer true, leaving the loop's re-entry a ~30ms sliver that
          // ordinary CI timer lateness eats. The instant first decline
          // re-enters with ~150ms of budget, and this poll's fixed sleep
          // still answers past the 250ms deadline.
          // 状態遷移は時計ではなくポーリング回数で決める: 時計で決める述語は true を返すまでに 1 間隔待つ
          // 必要があり、ループの再入には約 30ms しか残らず、CI の普通のタイマー遅延で消えてしまう。
          // 1 回目に即座に false を返せば約 150ms の予算を残して再入し、このポーリングの固定 sleep（300ms）は
          // 250ms の期限を過ぎてから回答する。
          if (polls++ === 0) return false;
          await new Promise((resolve) => setTimeout(resolve, 300));
          return true;
        },
        250,
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】監視対象の子プロセス（exitCode=1）が終了していれば、述語がハングしていても
  // 「exited early: <名前>」とログ付きで報告することを検証する。
  it('waitUntil reports a child that exited early', async () => {
    const { waitUntil } = loadWaitUntil();
    await expect(
      waitUntil('probe', () => new Promise(() => {}), 300, {
        child: { exitCode: 1, signalCode: null },
        log: () => '',
        name: 'Only',
      }),
    ).rejects.toThrow(/exited early: Only\n/);
  });

  // A child killed BY signal (OOM-kill, segfault) keeps exitCode null and
  // sets signalCode: an exitCode-only early-exit guard never trips, the
  // poll burns its whole site budget, and the failure reads "did not
  // become ready" — pointing at the dependency instead of the dead child.
  // シグナルで殺された子プロセス（OOM kill、segfault）は exitCode が null のまま signalCode が設定される:
  // exitCode だけを見る早期終了ガードは発動せず、ポーリングはその箇所の予算を使い切り、失敗は
  // 「did not become ready」となって、死んだ子ではなく依存先を指してしまう。
  it('waitUntil reports a child that died by signal as exited early', async () => {
    const { waitUntil } = loadWaitUntil();
    await expect(
      waitUntil('probe', () => false, 300, {
        child: { exitCode: null, signalCode: 'SIGKILL' },
        log: () => '',
        name: 'Only',
      }),
    ).rejects.toThrow(/exited early: Only\n/);
  });

  // The model-round terminal wait watches the control plane and the Harness
  // generation finishing the round; either one dying must end the wait and
  // say which one died, and a deadline must still report both tails.
  // モデルラウンドの終端待ちは、コントロールプレーンと、そのラウンドを仕上げる Harness 世代の両方を監視する:
  // どちらかが死んだら待機を終えてどちらが死んだかを示し、期限切れの場合も両方のログ末尾を報告しなければならない。
  it('waitUntil watches every child it is given', async () => {
    const { waitUntil } = loadWaitUntil();
    const live = (name) => ({
      child: { exitCode: null, signalCode: null },
      log: () => `${name} log`,
      name,
    });
    const dead = (name) => ({
      child: { exitCode: 1, signalCode: null },
      log: () => `${name} log`,
      name,
    });
    await expect(
      waitUntil('probe', () => false, 300, [dead('First'), live('Second')]),
    ).rejects.toThrow(/exited early: First\nFirst log/);
    await expect(
      waitUntil('probe', () => false, 300, [live('First'), dead('Second')]),
    ).rejects.toThrow(/exited early: Second\nSecond log/);
    await expect(
      waitUntil('probe', () => false, 300, [live('First'), live('Second')]),
    ).rejects.toThrow(/did not become ready\nFirst log\nSecond log$/);
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toMatch(
      /waitForTerminal\(\s*replacementSpringUrl,\s*tenant,\s*session\.id,\s*0,\s*\[replacementSpring, finishingHarness\],/,
    );
  });

  // A rejecting-then-hanging predicate must keep both facts: the deadline
  // found the hang, so the older real error is named as predating the stall
  // rather than posing as the state the deadline saw.
  // 最初に reject し、その後ハングする述語では両方の事実を残さなければならない: 期限が見つけたのはハングなので、
  // 古い本物のエラーは「期限時点の状態」を装わせず、「ストール前の最後のエラー」として示す。
  it('waitUntil keeps a real predicate error when a later iteration stalls', async () => {
    const { waitUntil } = loadWaitUntil();
    let calls = 0;
    const failure = await waitUntil(
      'probe',
      () =>
        calls++ === 0
          ? Promise.reject(
              new Error('fetch failed', { cause: new Error('ECONNREFUSED') }),
            )
          : new Promise(() => {}),
      300,
    ).catch((error) => error);
    expect(failure.message).toContain(
      'predicate stalled; last error before the stall: ECONNREFUSED',
    );
  });

  // The stall wording is earned by a stalled final poll: a predicate that
  // answers every poll with the same real error must not acquire it.
  // 「ストール」という文言は最後のポーリングが実際にストールした場合にだけ付く: 毎回同じ本物のエラーで
  // 応答する述語にその文言を付けてはならない。
  it('waitUntil names no stall when the error is the deadline state', async () => {
    const { waitUntil } = loadWaitUntil();
    const failure = await waitUntil(
      'probe',
      () =>
        Promise.reject(
          new Error('fetch failed', { cause: new Error('ECONNREFUSED') }),
        ),
      300,
    ).catch((error) => error);
    expect(failure.message).toContain('ECONNREFUSED');
    expect(failure.message).not.toContain('predicate stalled');
  });

  // The mirror: once the predicate answers falsy, a connectivity error from
  // an earlier phase no longer describes the state the deadline found.
  // その裏返し: 述語が falsy を返すようになったら、それ以前の段階の接続エラーは期限時点の状態を表さない（捨てる）。
  it('waitUntil drops an error that later answered iterations supersede', async () => {
    const { waitUntil } = loadWaitUntil();
    let calls = 0;
    const failure = await waitUntil(
      'probe',
      () =>
        calls++ === 0
          ? Promise.reject(
              new Error('fetch failed', { cause: new Error('ECONNREFUSED') }),
            )
          : false,
      300,
    ).catch((error) => error);
    expect(failure.message).toContain('did not become ready');
    expect(failure.message).not.toContain('ECONNREFUSED');
  });

  // spawnSync blocks the event loop, so the stall race cannot bound a
  // synchronous predicate: the remaining budget is handed to the predicate
  // for its own probe timeout, and wall time must stay near the budget
  // rather than near budget + a site-local probe timeout.
  // spawnSync はイベントループをブロックするので、ストール検出の競争（Promise.race）では同期的な述語を
  // 打ち切れない: 残り予算（remainingMs）を述語に渡して自前のプローブのタイムアウトに使わせ、経過時間が
  // 「予算 + 箇所ごとのプローブタイムアウト」ではなく予算付近に収まらなければならない。
  it('waitUntil threads the remaining budget into a synchronous predicate', async () => {
    const { waitUntil } = loadWaitUntil();
    const started = Date.now();
    await expect(
      waitUntil(
        'probe',
        (remainingMs) =>
          spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5_000)'], {
            timeout: remainingMs,
          }).status === 0,
        300,
      ),
    ).rejects.toThrow(/did not become ready/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('crashProcess reports a by-signal exit instead of throwing ESRCH', async () => {
    const { crashProcess } = load(
      ['crashProcess', 'childExited'],
      'crashProcess',
      'process',
    )(process);
    const child = spawn('node', [
      '-e',
      'setTimeout(() => process.kill(process.pid, "SIGKILL"), 20)',
    ]);
    // Let the by-signal death land first: guard reads signalCode, not
    // exitCode, and must refuse with the descriptive pre-exit diagnostic.
    // シグナルによる死を先に起こさせる: ガードは exitCode ではなく signalCode を読み、「クラッシュ注入前に
    // 終了していた」という説明的な診断で拒否しなければならない（ESRCH = 存在しないプロセスへの kill で投げない）。
    await new Promise((resolve) => child.once('exit', resolve));
    await expect(crashProcess(child, 'probe')).rejects.toThrow(
      /exited before the crash was injected/,
    );
  });

  // The pre-crash guard is pinned above; the poll loop and the
  // survived-SIGKILL throw must read a by-signal death too: an exitCode-only
  // poll burns the 5 s deadline on a child SIGKILL already reaped, and an
  // exitCode-only throw reports that dead child as having survived.
  // クラッシュ前のガードは上で固定済み。ポーリングのループと「SIGKILL を生き延びた」という throw も
  // シグナルによる死を読まなければならない: exitCode だけのポーリングは、SIGKILL で回収済みの子に対して
  // 5 秒の期限を使い切り、exitCode だけの throw はその死んだ子を「生き延びた」と報告してしまう。
  it('crashProcess returns promptly once its SIGKILL lands', async () => {
    const { crashProcess } = load(
      ['crashProcess', 'childExited'],
      'crashProcess',
      'process',
    )(process);
    const child = spawn('node', ['-e', 'setTimeout(() => {}, 30_000)']);
    const started = Date.now();
    await expect(crashProcess(child, 'probe')).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // The success document must not reach stdout for a run the operator
  // stopped: every payload is assembled inside the try and printed only
  // after both post-finally throws, so the guard decides before the record
  // exists. A print inside the try would leave the finally's teardown —
  // seconds of stopChild awaits with the handlers still attached —
  // unguarded.
  // 運用者が止めた実行では、成功ドキュメントを stdout に出してはならない: すべてのペイロードは try の中で
  // 組み立て、finally の後の 2 つの throw（失敗・シグナル）を通過した後でだけ出力するので、記録が出る前に
  // ガードが判断する。try の中で出力すると、finally の後片付け — ハンドラーが付いたまま stopChild を数秒
  // await する間 — がガードの外に置かれてしまう。
  it('checks the received signal at the success exit too', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    // The base's eager prints were multi-line calls, so a single-line
    // negative pin is true of base and head alike and can never fire: pin
    // the deferred assignment on every mode branch, and that no success
    // payload is printed eagerly. The freeze arm's wake record reads as a
    // pass line on stdout too, so it defers the same way — no eager
    // console.log of a JSON payload remains inside the try at all.
    // 基準版の即時出力は複数行の呼び出しだったので、1 行の否定ピンは基準版でも head でも真になり決して発火しない:
    // そこで全モード分岐での遅延代入と、成功ペイロードを即時出力しないことを固定する。凍結分岐の起床記録も
    // stdout では合格行に見えるので同じく遅延させる — try の中に JSON ペイロードの即時 console.log は一切残さない。
    expect(source.match(/resultJson = JSON\.stringify\(/g)).toHaveLength(7);
    // Native approvals share one summary; the rewritten-command arm has its
    // own receipt/stage summary instead of forging native execution fields.
    // ネイティブ承認は 1 つの要約を共有する。コマンド書き換え分岐はネイティブ実行のフィールドを偽造せず、
    // 独自の受領/ステージ要約を持つ。
    expect(
      source.match(/approvalResultJson = JSON\.stringify\(/g),
    ).toHaveLength(2);
    expect(source.match(/g3SummaryJson = JSON\.stringify\(/g)).toHaveLength(1);
    expect(source.match(/fencedWriterJson = JSON\.stringify\(/g)).toHaveLength(
      2,
    );
    expect(source).not.toMatch(/console\.log\(\s*JSON\.stringify\(/);
    // No gate typechecks scripts/ (tsx strips types unchecked), so the
    // module-scope binding the deferred print reads is pinned by text:
    // dropped, the print below throws ReferenceError on the success path.
    // scripts/ を型チェックするゲートは無い（tsx は型を検査せずに除去する）ので、遅延出力が読むモジュール
    // スコープの束縛はテキストで固定する: 消えると成功経路で下の出力が ReferenceError を投げる。
    expect(source).toMatch(/^let resultJson: string \| undefined;$/m);
    expect(source).toMatch(/^let approvalResultJson: string \| undefined;$/m);
    expect(source).toMatch(/^let g3SummaryJson: string \| undefined;$/m);
    expect(source).toMatch(/^let fencedWriterJson: string \| undefined;$/m);
    // The behavioural tests inject the signal through this harness's
    // synthesized setter, so the production link — the runner's own
    // handleSignal assigning the module-scope receivedSignal the guards
    // below read — is pinned by text: registered with an empty body, the
    // handlers swallow Ctrl-C and a CI cancellation, and the run prints
    // the success payload and exits 0. Pin the process.on pair only; the
    // finally removes both listeners during teardown.
    // 振る舞いテストはこのハーネスが合成したセッター経由でシグナルを注入するので、本番での結び付き —
    // ランナー自身の handleSignal が、下のガードが読むモジュールスコープの receivedSignal に代入すること —
    // はテキストで固定する: 本体が空のまま登録されると、ハンドラーが Ctrl-C や CI のキャンセルを握りつぶし、
    // 実行は成功ペイロードを出して終了コード 0 で終わってしまう。固定するのは process.on の 2 つだけ。
    // finally は後片付け中に両方のリスナーを外す。
    expect(source).toMatch(
      /const handleSignal = \(signal: NodeJS\.Signals\) => \{\s*receivedSignal = signal;\s*\};/,
    );
    expect(source).toMatch(/process\.on\('SIGINT', handleSignal\);/);
    expect(source).toMatch(/process\.on\('SIGTERM', handleSignal\);/);
    // An interrupted run is a non-pass: the finally's keep decision must
    // still honor the keep switch, or a stopped run deletes its own
    // evidence before the signal throw below reports it.
    // 中断された実行は非合格: finally の「残すか」の判断は QWEN_MANAGED_E2E_KEEP_TMP スイッチを尊重しなければ
    // ならない。さもないと停止した実行が、下のシグナルの throw が報告する前に自分の証拠を削除してしまう。
    expect(source).toMatch(
      /\(failure \|\| receivedSignal\) &&\s*process\.env\['QWEN_MANAGED_E2E_KEEP_TMP'\]/,
    );
    const failureThrow = source.indexOf('if (failure) throw failure;');
    const signalThrow = source.indexOf(
      'if (receivedSignal) throw new Error',
      failureThrow,
    );
    const print = source.indexOf('console.log(resultJson)');
    expect(failureThrow).toBeGreaterThan(-1);
    expect(signalThrow).toBeGreaterThan(failureThrow);
    const approvalPrint = source.indexOf('console.log(approvalResultJson)');
    const summaryPrint = source.indexOf('console.log(g3SummaryJson)');
    expect(approvalPrint).toBeGreaterThan(signalThrow);
    expect(summaryPrint).toBeGreaterThan(approvalPrint);
    expect(summaryPrint).toBeLessThan(print);
    expect(
      print,
      'the success payload must print only after both exit guards',
    ).toBeGreaterThan(signalThrow);
    // The freeze arm's wake record follows the main result, restoring the
    // base's ordering, and sits behind the same two guards.
    // 凍結分岐の起床記録はメインの結果の後に出し（基準版の順序を復元）、同じ 2 つのガードの後ろに置く。
    const wakePrint = source.indexOf('console.log(fencedWriterJson)');
    expect(
      wakePrint,
      'the freeze wake record must print only after the main result',
    ).toBeGreaterThan(print);
  });

  // The loop-skill arm attests a managed model-turn lifecycle; its guards
  // must stay load-bearing: a turn.failed terminal, a body that only shows
  // up in a later round, a union body served to a cron profile, a call id
  // witnessed by substring, a create body without the caller import, or a
  // clear leg that never retires the minted automation would each forge a
  // pass.
  // loop-skill 分岐（/loop スキルによるスケジュール作成・一覧・削除）は管理されたモデルターンの
  // ライフサイクルを証明する。そのガードは検査上重要であり続けなければならない: turn.failed の終端、
  // 後のラウンドにしか現れない本文、cron プロファイルに渡された和集合版の本文、部分文字列で確認した call id、
  // 呼び出し側の import を持たない作成本文、採番された自動化を一度も退役させない clear の段 — どれも
  // 偽の合格を作り出してしまう。
  it('pins the loop-skill arm terminal, body-scope, and call-id contracts', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    // Every /loop turn settles as exactly one turn.completed; the check
    // lives at the call site because waitForTerminal returns on any terminal.
    // /loop のターンはどれもちょうど 1 つの turn.completed で終わる。waitForTerminal はどんな終端でも返るので、
    // このチェックは呼び出し箇所に置く。
    expect(source).toMatch(
      /terminals\.length !== 1\s*\|\|\s*terminals\[0\]\.type !== 'turn\.completed'/,
    );
    // The condition is only as good as the table it is applied to: dropping
    // a row would leave that turn's terminal unchecked while these pins stay
    // green.
    // 条件の価値は適用先の表次第: 表から行を落とすと、これらのピンは green のまま、そのターンの終端が未検査になる。
    expect(source).toMatch(
      /\['create', created\],\s*\['list', listed\],\s*\['clear', cleared\],/,
    );
    // The Session-create body carries a caller loop import whose body is the
    // verbatim bundled reference (readSidecar('bundled-body')), so admission's
    // replace path runs; swapping that argument to another sidecar would take
    // the preserve branch. A second non-loop probe skill carries a marker the
    // server keeps, so the loop marker's absence attests replacement rather than
    // caller skills never arriving. assertCallerImportReplaced checks both and
    // is exercised below as executable code, not just pinned as text.
    // Session 作成の本文は、本文が同梱版（bundled）そのままの参照（readSidecar('bundled-body')）である
    // 呼び出し側の loop import を持つので、admission の「置換」経路が実行される。その引数を別の sidecar に
    // 差し替えると「保持」分岐に入ってしまう。2 つ目の loop 以外のプローブスキルはサーバーが保持するマーカーを持ち、
    // loop マーカーが消えていることが「呼び出し側スキルが届かなかった」のではなく「置換された」ことを証明する。
    // assertCallerImportReplaced は両方を確認し、下でテキストとして固定するだけでなく実行コードとして検証する。
    expect(source).toMatch(/skills: \[/);
    expect(source).toMatch(/readSidecar\('bundled-body'\)/);
    expect(source).toMatch(/body: bundledLoopImport\.body/);
    expect(source).toMatch(
      /const callerImportMarker = 'CALLER-LOOP-IMPORT-MARKER';/,
    );
    expect(source).toMatch(
      /const callerProbeMarker = 'CALLER-PROBE-SKILL-MARKER';/,
    );
    expect(source).toMatch(/description: callerImportMarker/);
    expect(source).toMatch(/name: 'loopprobe'/);
    expect(source).toMatch(/description: callerProbeMarker/);
    expect(source).toMatch(/function assertCallerImportReplaced\(/);
    expect(source).toMatch(
      /assertCallerImportReplaced\(\s*firstRoundMessages,\s*callerImportMarker,\s*callerProbeMarker,?\s*\)/,
    );
    expect(source).toMatch(
      /Caller loop import survived admission; the replace path did not run\. firstRound=/,
    );
    expect(source).toMatch(
      /Caller skills never reached admission; the probe skill marker is absent\. firstRound=/,
    );
    // Execute the guard: a severed guard (false &&, or a never-called closure)
    // leaves the text pins green but these executable assertions red.
    // ガードを実行する: 断ち切られたガード（false && や、呼ばれないクロージャ）はテキストピンを green のまま
    // にするが、この実行アサーションは red になる。
    const { assertCallerImportReplaced } = load(
      ['assertCallerImportReplaced'],
      'assertCallerImportReplaced',
    )();
    const removed = 'CALLER-LOOP-IMPORT-MARKER';
    const preserved = 'CALLER-PROBE-SKILL-MARKER';
    expect(() =>
      assertCallerImportReplaced([{ content: removed }], removed, preserved),
    ).toThrow(/survived admission/);
    expect(() =>
      assertCallerImportReplaced(
        [{ content: 'cron variant' }],
        removed,
        preserved,
      ),
    ).toThrow(/never reached admission/);
    expect(() =>
      assertCallerImportReplaced([{ content: preserved }], removed, preserved),
    ).not.toThrow();
    // The body checks read the first streamed round, and the positive
    // requires the Skill tool result (role 'tool'), not the session prelude.
    // 本文のチェックはストリーミングされた最初のラウンドを読み、陽性判定にはセッション冒頭部ではなく
    // Skill ツールの結果（role 'tool'）を要求する。
    expect(source).toMatch(/loopRequests\[0\]\?\.body\['messages'\]/);
    expect(source).toMatch(
      /message\.role === 'tool' &&\s*JSON\.stringify\(message\)\.includes\(cronOnlyPhrase\)/,
    );
    // Cron-only positive plus union negative, verified against the committed
    // sidecars so asset drift fails closed instead of silently drifting.
    // cron 専用の陽性判定と和集合版の陰性判定を、コミット済みの sidecar と照合して検証するので、
    // 資産がずれた場合は黙ってずれるのではなく失敗側に倒れる。
    expect(source).toMatch(
      /const cronOnlyPhrase = 'requires a fixed interval';/,
    );
    expect(source).toMatch(/const unionMarker = 'LoopWakeup';/);
    expect(source).toMatch(/managed-loop-skill-\$\{variant\}\.json/);
    expect(source).toMatch(/Loop sidecar discriminators drifted/);
    // The client-input predicate is only useful if the round classifiers
    // actually call it. Restoring an inline "last user message" loop inside
    // any of the three sites would bring the regression back with every
    // executed test still green, so the wiring is pinned here too.
    // クライアント入力の述語は、ラウンド分類器が実際にそれを呼んで初めて役に立つ。3 か所のどこかに
    // インラインの「最後の user メッセージ」ループを戻すと、実行テストは全部 green のまま退行が戻ってくるので、
    // ここでは配線も固定する。
    expect(
      source.match(/const text = latestClientUserText\(messages\);/g),
    ).toHaveLength(2);
    expect(source).toMatch(
      /const latestUserText = \(request: \{ body: Record<string, unknown> \}\) =>\s*latestClientUserText\(request\.body\['messages'\]\);/,
    );
    // The classifier decision is executed, not inventoried: the whole
    // lookup → narrowing → gate → answer lives in loopClassifierResponse and
    // is driven against hostile bodies below. What remains structural is the
    // delegation, judged by one predicate that the hostile-source control
    // below proves clause by clause — the unbounded spelling family lived
    // inside the decision, and it is gone with the scanner.
    // classifier の判断は棚卸しではなく実行で検証する: 参照 → 絞り込み → ゲート → 回答の全体は
    // loopClassifierResponse にあり、下で敵対的な本文を与えて動かす。構造として残るのは委譲だけで、
    // それは下の悪意あるソースの対照実験が条件ごとに証明する 1 つの述語で判定する — 際限のない綴りの
    // バリエーションは判断の内側にあり、スキャナとともに消えた。
    // 【補足】ファイル冒頭の classifierDelegation() / delegationViolations() をここで実ソースに適用する。
    const delegation = classifierDelegation(source);
    expect(
      delegationViolations(delegation),
      delegation.calls
        .map((c) => `delegation @ runner:${c.line} — ${c.text}`)
        .join('\n') || 'no loopClassifierResponse call found in the runner',
    ).toEqual([]);
    // The create -> list lifecycle claim: cron_list must echo the created
    // prompt; a mere tool result must not pass.
    // create -> list のライフサイクルの主張: cron_list は作成したプロンプトを返さなければならない。
    // 単にツール結果があるだけでは合格にしない。
    expect(source).toMatch(/includes\('\/loop check the deploy'\)/);
    expect(source).toMatch(/cron_list did not echo the created schedule/);
    // The clear leg retires the id the store minted and the result must state
    // that retirement; a mere tool result is satisfied by a 404 error result.
    // clear の段はストアが採番した id を退役させ、その結果に退役が明記されていなければならない。
    // 単なるツール結果なら 404 エラーの結果でも満たされてしまう。
    expect(source).toMatch(
      /const createdScheduleId = \/asch_\[0-9a-f\]\{32\}\//,
    );
    expect(source).toMatch(/Retired cron schedule \$\{createdScheduleId\}\./);
    expect(source).toMatch(/cron_create printed no automation id/);
    // The fake model's delete fixture extracts the minted id through the
    // executable mintedScheduleId helper (tested below against hostile
    // histories), each arm with its own create-call id. Pin both call sites
    // and the loud-failure fallback so neither arm can fabricate an id the
    // store never minted; a source-spelling count alone would miss a forged
    // `?? 'asch_' + '0'.repeat(32)` fallback.
    // フェイクモデルの削除フィクスチャは、採番済み id を実行可能なヘルパー mintedScheduleId で取り出す
    // （下で敵対的な履歴に対してテスト済み）。各分岐はそれぞれ固有の create 呼び出し id を持つ。2 つの呼び出し箇所と
    // 大きな音で失敗するフォールバックを固定し、どちらの分岐もストアが採番していない id を捏造できないようにする。
    // ソースの綴りを数えるだけでは、偽造された `?? 'asch_' + '0'.repeat(32)` フォールバックを見逃す。
    const minted = mintedIdWiring(source);
    expect(minted.calls).toEqual([
      { boundTo: 'createdId', createCallId: 'loop-cron-create' },
      { boundTo: 'createdId', createCallId: 'loop-fire-create' },
    ]);
    expect(minted.fallbacks).toHaveLength(2);
    // The reported count is the witnessed calls, not the cumulative flattened
    // tool-message length (every chat-completions body repeats prior results).
    // 報告する件数は確認できた呼び出しの数であって、平坦化したツールメッセージの累積長ではない
    // （chat-completions の本文は毎回それまでの結果を繰り返し含むため）。
    expect(source).toMatch(/cronToolResults: cronCallIds\.filter\(/);
    // Call ids match structured fields on both the fake-model confirmation
    // and the scenario assertions, never serialized substrings.
    // call id は、フェイクモデル側の確認でもシナリオのアサーションでも構造化されたフィールドで照合し、
    // シリアライズした文字列の部分一致は決して使わない。
    expect(source).toMatch(
      /entry\.role === 'tool' && entry\.tool_call_id === callId/,
    );
    expect(source).toMatch(
      /\(message as \{ tool_call_id\?: string \}\)\.tool_call_id === callId/,
    );
    expect(source).not.toMatch(/\.includes\(callId\)/);
    expect(source).not.toMatch(/serialized\.includes\('loop-cron-/);
  });

  // The classifier narrowing is executed, not just pinned as text: a plain
  // revert (answer by tool name) AND an additive fallback (answer shouldBlock
  // for any respond_in_schema) both re-create the mis-answer of unrelated side
  // queries. The non-block directions below redden under either mutation.
  // classifier の絞り込みはテキストで固定するだけでなく実行する: 単純な差し戻し（ツール名で回答）も、
  // 追加的なフォールバック（どの respond_in_schema にも shouldBlock で回答）も、無関係な副次クエリへの
  // 誤回答を再現してしまう。下の「ブロック以外」の方向は、どちらの改変でも red になる。
  // 【補足】classifier は LLM にツール呼び出しの可否を判定させる仕組みで、respond_in_schema という
  // ツールの JSON Schema で回答形式を指定する。フェイクモデルは shouldBlock を含むスキーマにだけ
  // 「ブロックしない」と答え、タイトル生成など他の用途のスキーマには答えない（undefined）べき。
  it('executes the classifier block-schema narrowing against hostile schemas', () => {
    const { classifierBlockAnswer } = load(
      ['classifierBlockAnswer'],
      'classifierBlockAnswer',
    )();
    // Stage 1 block schema: only shouldBlock is permitted.
    // ステージ 1 のブロック用スキーマ: shouldBlock だけが許される。
    expect(classifierBlockAnswer({ shouldBlock: { type: 'boolean' } })).toEqual(
      {
        shouldBlock: false,
      },
    );
    // Stage 2 block schema adds thinking/reason.
    // ステージ 2 のブロック用スキーマは thinking/reason が加わる。
    expect(
      classifierBlockAnswer({
        shouldBlock: { type: 'boolean' },
        thinking: { type: 'string' },
        reason: { type: 'string' },
      }),
    ).toEqual({ shouldBlock: false, thinking: '', reason: '' });
    // Non-block side queries (title, tool-use summary, next speaker) must NOT
    // be answered with a schema-invalid allow — an additive fallback reddens
    // these directions.
    // ブロック以外の副次クエリ（タイトル、ツール使用の要約、次の発言者）に、スキーマ違反の allow で
    // 回答してはならない — 追加的なフォールバックはこれらの方向で red になる。
    expect(
      classifierBlockAnswer({ title: { type: 'string' } }),
    ).toBeUndefined();
    expect(
      classifierBlockAnswer({ summary: { type: 'string' } }),
    ).toBeUndefined();
    expect(
      classifierBlockAnswer({ nextSpeaker: { type: 'string' } }),
    ).toBeUndefined();
    // A block-stage field without shouldBlock is still not the block schema:
    // an additive narrowing on thinking/reason would answer these with an
    // allow, and no fixture above carries either field on its own.
    // shouldBlock の無いブロック段階のフィールドは、ブロック用スキーマではない: thinking/reason で絞り込む
    // 追加的な実装はこれらに allow で答えてしまうが、上のフィクスチャにはどちらかのフィールドだけを持つものが無い。
    expect(
      classifierBlockAnswer({ thinking: { type: 'string' } }),
    ).toBeUndefined();
    expect(
      classifierBlockAnswer({ reason: { type: 'string' } }),
    ).toBeUndefined();
    expect(
      classifierBlockAnswer({
        thinking: { type: 'string' },
        reason: { type: 'string' },
      }),
    ).toBeUndefined();
    expect(classifierBlockAnswer(undefined)).toBeUndefined();
    expect(classifierBlockAnswer({})).toBeUndefined();
  });

  // The whole classifier decision is executed against hostile bodies: lookup,
  // narrowing, gate and answer site are one pure function, so a fabricated
  // schema, an additive fallback, a dropped gate or a wrong call id reddens a
  // direction here. No inventory of spellings is involved, which is what ends
  // the evasion family the retired scanner kept chasing.
  // classifier の判断全体を敵対的な本文に対して実行する: 参照・絞り込み・ゲート・回答箇所は 1 つの純粋関数なので、
  // 捏造したスキーマ、追加的なフォールバック、落としたゲート、誤った call id のいずれもここでどれかの方向を red にする。
  // 綴りの棚卸しは一切関与しないので、退役したスキャナが追いかけ続けた「すり抜け」の類はここで終わる。
  it('executes the loop classifier response against hostile bodies', () => {
    const { loopClassifierResponse } = load(
      ['classifierBlockAnswer', 'loopClassifierResponse'],
      'loopClassifierResponse',
      'fakeToolCall',
    )(fakeToolCall);
    const schemaBody = (properties) => ({
      tools: [
        {
          type: 'function',
          function: {
            name: 'respond_in_schema',
            parameters: { type: 'object', properties },
          },
        },
      ],
    });
    // The whole response, so the tool name, the call id and the payload are
    // pinned as one mapping rather than as separate counts. The payload is
    // compared parsed: `fakeToolCall` serialises it, and comparing the string
    // would pin the answer's key insertion order rather than its value.
    // 応答全体を比べ、ツール名・call id・ペイロードを別々の件数ではなく 1 つの対応として固定する。ペイロードは
    // 解析してから比べる: `fakeToolCall` はそれを文字列化するので、文字列で比べると値ではなくキーの挿入順を固定してしまう。
    const expectResponse = (actual, callId, answer) => {
      expect(actual).toEqual({
        toolCalls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: 'respond_in_schema',
              arguments: expect.any(String),
            },
          },
        ],
      });
      expect(JSON.parse(actual.toolCalls[0].function.arguments)).toEqual(
        answer,
      );
    };
    const stage1 = { shouldBlock: { type: 'boolean' } };
    const stage2 = {
      shouldBlock: { type: 'boolean' },
      thinking: { type: 'string' },
      reason: { type: 'string' },
    };
    for (const callId of ['loop-classifier', 'loop-fire-classifier']) {
      expectResponse(
        loopClassifierResponse(schemaBody(stage1), callId),
        callId,
        { shouldBlock: false },
      );
      expectResponse(
        loopClassifierResponse(schemaBody(stage2), callId),
        callId,
        { shouldBlock: false, thinking: '', reason: '' },
      );
      // Non-block side queries also emit respond_in_schema and must fall
      // through, never be answered with a schema-invalid allow.
      // ブロック以外の副次クエリも respond_in_schema を出すが、素通り（undefined）させなければならず、
      // スキーマ違反の allow で答えてはならない。
      for (const properties of [
        { title: { type: 'string' } },
        { toolUseSummary: { type: 'string' } },
        { nextSpeaker: { type: 'string' } },
        {},
      ]) {
        expect(
          loopClassifierResponse(schemaBody(properties), callId),
          JSON.stringify(properties),
        ).toBeUndefined();
      }
    }
    // Absent, non-array and malformed tools fall through rather than throw.
    // tools が無い・配列でない・形が壊れている場合は、例外を投げずに素通りする。
    for (const body of [
      {},
      { tools: null },
      { tools: 'respond_in_schema' },
      { tools: [42, 'x', {}] },
      { tools: [null] },
      { tools: [undefined] },
      { tools: [{ function: null }] },
      { tools: [{ function: { name: 'respond_in_schema' } }] },
      // A non-object `properties` must fall through, not throw in the `in` check.
      // オブジェクトでない `properties` は `in` 演算子のチェックで投げず、素通りしなければならない。
      ...[null, 'x', 42].map((properties) => ({
        tools: [
          {
            function: {
              name: 'respond_in_schema',
              parameters: { properties },
            },
          },
        ],
      })),
      {
        tools: [
          {
            function: {
              name: 'something_else',
              parameters: { properties: stage1 },
            },
          },
        ],
      },
    ]) {
      expect(
        loopClassifierResponse(body, 'loop-classifier'),
        JSON.stringify(body),
      ).toBeUndefined();
    }
    // A malformed element must not lose the allow for a block schema behind it.
    // 壊れた要素があっても、その後ろにあるブロック用スキーマへの allow を失ってはならない。
    expectResponse(
      loopClassifierResponse(
        { tools: [null, schemaBody(stage1).tools[0]] },
        'loop-classifier',
      ),
      'loop-classifier',
      { shouldBlock: false },
    );
    // Several schema tools: the first match wins, so a later block schema does
    // not rescue an earlier non-block one. Documented by assertion, not prose.
    // スキーマツールが複数ある場合: 最初の一致が採用されるので、後ろのブロック用スキーマが前のブロック以外の
    // スキーマを救うことはない。文章ではなくアサーションで文書化する。
    expect(
      loopClassifierResponse(
        {
          tools: [
            {
              function: {
                name: 'respond_in_schema',
                parameters: { properties: { title: { type: 'string' } } },
              },
            },
            {
              function: {
                name: 'respond_in_schema',
                parameters: { properties: stage1 },
              },
            },
          ],
        },
        'loop-classifier',
      ),
    ).toBeUndefined();
  });

  // The fake model's client-input predicate is executed against hostile
  // histories. The runtime appends its effective-permission snapshot as a
  // trailing user message, so "the last user message" stopped being the
  // client's turn: reading it made every /loop branch fall through to the
  // fake's default, and both packaged arms failed while cron_create alone ran.
  // The markers come from production, so a change there is felt here.
  // フェイクモデルの「クライアント入力」述語を敵対的な履歴に対して実行する。ランタイムは実効権限の
  // スナップショットを末尾の user メッセージとして追加するので、「最後の user メッセージ」はもはや
  // クライアントのターンではない: それを読むと /loop の全分岐がフェイクの既定動作に落ち、cron_create だけが
  // 動いて 2 つのパッケージ化された分岐が両方失敗した。マーカー（<system-reminder> タグ）は本番コードから
  // 取るので、本番側の変更はここで検知される。
  it('executes the client-input predicate against hostile histories', () => {
    const { latestClientUserText } = load(
      ['messageText', 'latestClientUserText'],
      'latestClientUserText',
      'SYSTEM_REMINDER_OPEN',
      'SYSTEM_REMINDER_CLOSE',
    )(SYSTEM_REMINDER_OPEN, SYSTEM_REMINDER_CLOSE);
    const reminder = (body) => wrapSystemReminder(body);
    // The real snapshot, from the producer that appends it: a change to the
    // envelope or the body is felt here instead of drifting past a copy.
    // 本物のスナップショットを、それを追加する生成元（getPermissionContextSnapshot）から得る:
    // 包み（タグ）や本文が変われば、コピーとずれていくのではなくここで検知される。
    const permissions = getPermissionContextSnapshot(
      [],
      ApprovalMode.DEFAULT,
    ).text;
    const user = (content) => ({ role: 'user', content });
    const parts = (text) => [{ type: 'text', text }];
    const CLIENT = '/loop list';
    // The regression itself: the client turn, then the injected snapshot.
    // 退行そのもの: クライアントのターンの後に、注入されたスナップショットが続く。
    expect(
      latestClientUserText([user(parts(CLIENT)), user(parts(permissions))]),
    ).toBe(CLIENT);
    // Every spelling of the same two messages, and several snapshots.
    // 同じ 2 メッセージのあらゆる書き方（文字列 / parts 配列、前後空白）と、複数のスナップショット。
    expect(latestClientUserText([user(CLIENT), user(permissions)])).toBe(
      CLIENT,
    );
    expect(
      latestClientUserText([
        user(parts(CLIENT)),
        user(parts(permissions)),
        user(parts(reminder('another context block'))),
      ]),
    ).toBe(CLIENT);
    expect(
      latestClientUserText([user(parts(CLIENT)), user(`  ${permissions}  `)]),
    ).toBe(CLIENT);
    // A trailing message with no text is not a turn either.
    // テキストの無い末尾メッセージもターンではない。
    expect(latestClientUserText([user(parts(CLIENT)), user(parts(''))])).toBe(
      CLIENT,
    );
    // Later assistant and tool traffic does not hide the client turn.
    // 後続の assistant やツールのやり取りがあっても、クライアントのターンは隠れない。
    expect(
      latestClientUserText([
        user(parts(CLIENT)),
        { role: 'assistant', content: null },
        { role: 'tool', content: parts('Cron schedule asch_x created.') },
        user(parts(permissions)),
      ]),
    ).toBe(CLIENT);
    // Multi-part content joins, so a split input is still one turn.
    // 複数 part の内容は連結されるので、分割された入力も 1 つのターンとして扱われる。
    expect(
      latestClientUserText([
        user([
          { type: 'text', text: '/loop ' },
          { type: 'text', text: 'list' },
        ]),
        user(parts(permissions)),
      ]),
    ).toBe(CLIENT);
    // The fire arm discriminates on the automation framing, which is plain
    // prompt text rather than an injected block: it must still be returned.
    // fire 分岐は自動化の枠付け文（Scheduled automation: ...）で判別する。これは注入ブロックではなく
    // 通常のプロンプト文なので、返されなければならない。
    const framing =
      'Scheduled automation: check the deploy\nTrigger: scheduled';
    expect(latestClientUserText([user(parts(framing))])).toBe(framing);
    // Each half of the whole-block test excludes its own shape: an opener
    // with no closer, and a closer with no opener, are both the client's text.
    // 「ブロック全体」判定の前半・後半はそれぞれ自分の形を除外する: 閉じタグの無い開きタグも、
    // 開きタグの無い閉じタグも、どちらもクライアントのテキストである。
    const openOnly = `${SYSTEM_REMINDER_OPEN}\nnot a closed block`;
    expect(latestClientUserText([user(parts(openOnly))])).toBe(openOnly);
    const closeOnly = `${CLIENT}\n${SYSTEM_REMINDER_CLOSE}`;
    expect(latestClientUserText([user(parts(closeOnly))])).toBe(closeOnly);
    // Only a whole block is injected context. Client text that merely mentions
    // the tag is the client's own input.
    // 注入されたコンテキストとみなすのはブロック全体だけ。タグに言及しているだけのクライアントのテキストは、
    // クライアント自身の入力である。
    const mentions = `why does ${SYSTEM_REMINDER_OPEN} appear in my prompt?`;
    expect(latestClientUserText([user(parts(mentions))])).toBe(mentions);
    // The newest client turn wins, not the first one in the history.
    // 履歴の最初ではなく、最新のクライアントのターンが採用される。
    expect(
      latestClientUserText([
        user(parts('/loop 5m check the deploy')),
        user(parts(permissions)),
        user(parts(CLIENT)),
        user(parts(permissions)),
      ]),
    ).toBe(CLIENT);
    // Nothing to read.
    // 読むべきものが無い場合（空文字を返す。配列でない入力も例外にしない）。
    expect(latestClientUserText([user(parts(permissions))])).toBe('');
    expect(latestClientUserText([{ role: 'assistant', content: 'hi' }])).toBe(
      '',
    );
    expect(latestClientUserText([])).toBe('');
    expect(latestClientUserText(undefined)).toBe('');
    expect(latestClientUserText({ role: 'user', content: CLIENT })).toBe('');
  });

  // The delegation predicate is executed against hostile sources, so each of
  // its four clauses is witnessed rather than assumed: on the committed runner
  // every clause is satisfied by both the strong and the weak form, so
  // weakening one would otherwise stay green. The positive controls below carry
  // the shapes the retired inventories used to judge — they are green now by
  // decision. The design record names which of those the packaged arms were
  // measured to catch; most carry no arm verdict.
  // 委譲の述語を悪意あるソースに対して実行し、4 つの条件それぞれを仮定ではなく実証する: コミット済みの
  // ランナーでは、どの条件も強い形と弱い形の両方で満たされるので、1 つを弱めても普通は green のままになる。
  // 下の陽性対照は、退役した棚卸しがかつて判定していた形を含む — 今は方針として green。そのうちどれを
  // パッケージ化された分岐が捕まえると実測されたかは設計記録にあり、大半は分岐による判定を持たない。
  // 【補足】構成: decision（判定関数の最小実装）、arm()（if (flag) { startFakeOpenAIServer(...) } の雛形）、
  // SKILL/FIRE（それぞれ固有 id で委譲する 2 行）を文字列で組み立てて「ランナーのソース」を合成し、
  // cases（違反として検出されるべき形）と equivalent（合格すべき書き換え）の両方を検証する。
  it('executes the delegation predicate against hostile wiring', () => {
    const decision = [
      "function classifierBlockAnswer(p) { return p && 'shouldBlock' in p ? { shouldBlock: false } : undefined; }",
      "function loopClassifierResponse(body, callId) { const t = (body.tools || []).find((x) => x?.function?.name === 'respond_in_schema'); const a = classifierBlockAnswer(t?.function?.parameters?.properties); if (a === undefined) return undefined; return { toolCalls: [fakeToolCall('respond_in_schema', a, callId)] }; }",
    ].join('\n');
    const arm = (flag, lines) =>
      'if (' +
      flag +
      ') {\nfake = await startFakeOpenAIServer(({ body }) => {\n' +
      lines +
      '\n});\n}';
    const skill = (lines) => arm('loopSkill', lines);
    const fire = (lines) => arm('loopFire', lines);
    const delegates = (id) =>
      "const classified = loopClassifierResponse(body, '" +
      id +
      "');\nif (classified !== undefined) return classified;";
    const SKILL = delegates('loop-classifier');
    const FIRE = delegates('loop-fire-classifier');
    const HAND =
      "{ id: 'x', type: 'function', function: { name: 'respond_in_schema', arguments: '{\"shouldBlock\":false}' } }";
    const CRON = "fakeToolCall('cron_list', {}, 'loop-cron-list')";
    const good = [decision, skill(SKILL), fire(FIRE)].join('\n');
    const withSkill = (lines) =>
      [decision, skill(lines), fire(FIRE)].join('\n');
    // Baseline: the committed shape is accepted, so a clause below cannot be
    // satisfied by a fixture that is broken for some unrelated reason.
    // 基準: コミット済みの形は受理される。これにより、下の条件が無関係な理由で壊れたフィクスチャによって
    // 満たされることはない。
    expect(delegationViolations(classifierDelegation(good))).toEqual([]);
    const cases = [
      // One arm silent, and a third call appearing, both break the count.
      // 一方の分岐が呼ばない場合も、3 つ目の呼び出しが現れる場合も、件数を崩す。
      ['call-count', [decision, skill(''), fire(FIRE)].join('\n')],
      [
        'call-count',
        withSkill(SKILL + '\n' + delegates('loop-third-classifier')),
      ],
      // A computed id is not attributable; two arms sharing one id are not
      // told apart.
      // 計算された id は出所を特定できない。2 つの分岐が 1 つの id を共有すると区別できない。
      [
        'literal-call-ids',
        withSkill(
          'const classified = loopClassifierResponse(body, someId);\nif (classified !== undefined) return classified;',
        ),
      ],
      ['literal-call-ids', [decision, skill(SKILL), fire(SKILL)].join('\n')],
      // A delegation in a dead top-level helper is wired to nothing.
      // 使われないトップレベルのヘルパー内の委譲は、どこにも配線されていない。
      [
        'in-fake-callback',
        [
          decision,
          'function unusedSkill() {\n' + SKILL + '\n}',
          skill(''),
          fire(FIRE),
        ].join('\n'),
      ],
      // Any closure inside the callback that the callback does not itself
      // occupy: something must invoke it, so the fake never delegates. All
      // four spellings are judged alike — the earlier member-kind boundary
      // caught the first two and credited the rest.
      // コールバックの内側にあっても、コールバック自身が直接の囲みではないクロージャ: 何かがそれを呼ばなければ
      // ならないので、フェイクは委譲しない。4 つの綴りはすべて同じに判定される — 以前のメンバー種別による
      // 境界は最初の 2 つを捕まえ、残りを合格扱いにしていた。
      [
        'in-fake-callback',
        withSkill('class K { m() { ' + SKILL + ' } }\nvoid K;'),
      ],
      [
        'in-fake-callback',
        withSkill('class K { respond = () => {\n' + SKILL + '\n}; }\nvoid K;'),
      ],
      [
        'in-fake-callback',
        withSkill('const o = { m: () => {\n' + SKILL + '\n} };\nvoid o;'),
      ],
      [
        'in-fake-callback',
        withSkill('const g = () => {\n' + SKILL + '\n};\nvoid g;'),
      ],
      // The remaining callable kinds: each is a function the callback merely
      // declares, so the nearest enclosing function is not the callback.
      // 残りの呼び出し可能な種類（getter・setter・constructor）: どれもコールバックが宣言するだけの関数なので、
      // 最も内側の囲み関数はコールバックではない。
      [
        'in-fake-callback',
        withSkill('const o = { get m() {\n' + SKILL + '\n} };\nvoid o;'),
      ],
      [
        'in-fake-callback',
        withSkill('const o = { set m(v) {\n' + SKILL + '\n} };\nvoid o;'),
      ],
      [
        'in-fake-callback',
        withSkill('class K { constructor() {\n' + SKILL + '\n} }\nvoid K;'),
      ],
      // A function expression is a callable kind too.
      // 関数式（function () {}）も呼び出し可能な種類である。
      [
        'in-fake-callback',
        withSkill('const g = function () {\n' + SKILL + '\n};\nvoid g;'),
      ],
      // Half of a concatenation is not a literal, so the id is not attributable.
      // 連結の片方がリテラルでないので、id の出所を特定できない。
      [
        'literal-call-ids',
        withSkill(
          "const classified = loopClassifierResponse(body, 'loop-' + someVar);\nif (classified !== undefined) return classified;",
        ),
      ],
      // A second binding of the callback's name — here through a destructuring
      // pattern — makes the lookup ambiguous, so the fake is not credited.
      // コールバック名の 2 つ目の束縛 — ここでは分割代入パターン経由 — は参照を曖昧にするので、
      // フェイクとして認めない。
      [
        'in-fake-callback',
        [
          decision,
          'const { skillFake } = extra;',
          'const skillFake = ({ body }) => {\n' + SKILL + '\n};',
          'if (loopSkill) {\nfake = await startFakeOpenAIServer(skillFake);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // A callback argument the resolver cannot reduce to one function credits
      // nothing: fail closed rather than guess which branch runs.
      // 解決器が 1 つの関数に還元できないコールバック引数（三項演算子など）は何も認めない:
      // どちらの分岐が実行されるかを推測せず、失敗側に倒す。
      [
        'in-fake-callback',
        [
          decision,
          'if (loopSkill) {\nfake = await startFakeOpenAIServer(flag ? (({ body }) => {\n' +
            SKILL +
            '\n}) : other);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // Both ids inside ONE callback: the ids differ, the callbacks do not.
      // 両方の id が「1 つの」コールバック内にある: id は異なるが、コールバックは同じ。
      ['distinct-callbacks', withSkill(SKILL + '\n' + FIRE)],
      // A fake name declared twice resolves to nothing rather than guessing
      // which binding a lookup happened to find, so the call is not credited.
      // 2 回宣言されたフェイク名は、参照がたまたま見つけた束縛を推測せず「解決なし」となるので、呼び出しは認められない。
      [
        'in-fake-callback',
        [
          decision,
          'const skillFake = ({ body }) => {\n' + SKILL + '\n};',
          'let skillFake;',
          'if (loopSkill) {\nfake = await startFakeOpenAIServer(skillFake);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
    ];
    for (const [clause, source] of cases) {
      expect(
        delegationViolations(classifierDelegation(source)),
        clause,
      ).toContain(clause);
    }
    // Behaviour-preserving rewrites of the same wiring must stay green, and so
    // must every shape the retired inventories used to judge: the pin no longer
    // enumerates what surrounds a call.
    // 同じ配線の振る舞いを保つ書き換えは green のままでなければならず、退役した棚卸しがかつて判定していた
    // 形もすべて同様: ピンはもはや呼び出しの周囲に何があるかを列挙しない。
    const equivalent = [
      ['arm order', [decision, fire(FIRE), skill(SKILL)].join('\n')],
      ['ids exchanged', [decision, skill(FIRE), fire(SKILL)].join('\n')],
      // The callback hoisted into a const or a named declaration still resolves.
      // const や名前付き宣言に巻き上げたコールバックも解決できる。
      [
        'named hoisted callback',
        [
          decision,
          'const skillFake = ({ body }) => {\n' + SKILL + '\n};',
          'if (loopSkill) {\nfake = await startFakeOpenAIServer(skillFake);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      [
        'by-reference function declaration',
        [
          decision,
          'if (loopSkill) {\nfunction skillFake({ body }) {\n' +
            SKILL +
            '\n}\nfake = await startFakeOpenAIServer(skillFake);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // Every spelling of the gate: the pin does not judge the gate at all.
      // ゲート（if (classified ...) return）のあらゆる綴り: ピンはゲートを一切判定しない。
      ...[
        'if (classified !== undefined) return classified;',
        'if (classified === undefined) { void 0; } else { return classified; }',
        'if (classified) return classified;',
        'if (classified != null) return classified;',
        "if (typeof classified !== 'undefined') return classified;",
        'if (Boolean(classified)) return classified;',
      ].map((gate) => [
        'gate spelling',
        withSkill(
          "const classified = loopClassifierResponse(body, 'loop-classifier');\n" +
            gate,
        ),
      ]),
      // A folded or type-annotated id is the same literal argument.
      // 連結で折り畳まれた id や型注釈付きの id も、同じリテラル引数である。
      [
        'folded literal id',
        withSkill(
          "const classified = loopClassifierResponse(body, 'loop-' + 'classifier');\nif (classified !== undefined) return classified;",
        ),
      ],
      [
        'annotated literal id',
        withSkill(
          "const classified = loopClassifierResponse(body, ('loop-classifier' as string));\nif (classified !== undefined) return classified;",
        ),
      ],
      // Every spelling of the same literal id, and a callee in parentheses.
      // 同じリテラル id のあらゆる綴り（テンプレート、!、satisfies、<string> キャスト、const 経由）と、括弧付きの呼び出し先。
      ...[
        '`loop-classifier`',
        "('loop-classifier'!)",
        "('loop-classifier' satisfies string)",
        "(<string>'loop-classifier')",
        "('loop-' as string) + 'classifier'",
        'ID',
      ].map((id) => [
        'id spelling',
        withSkill(
          "const ID = 'loop-classifier';\nconst classified = loopClassifierResponse(body, " +
            id +
            ');\nif (classified !== undefined) return classified;',
        ),
      ]),
      [
        'parenthesized callee',
        withSkill(
          "const classified = (loopClassifierResponse)(body, 'loop-classifier');\nif (classified !== undefined) return classified;",
        ),
      ],
      // The callback reached through two binding hops still resolves.
      // 束縛を 2 段経由して到達するコールバックも解決できる。
      [
        'two-hop callback alias',
        [
          decision,
          'const skillFake = ({ body }) => {\n' + SKILL + '\n};',
          'const alias = skillFake;',
          'if (loopSkill) {\nfake = await startFakeOpenAIServer(alias);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // The fake-server callee in parentheses is the same registration.
      // 括弧で囲んだフェイクサーバーの呼び出し先も同じ登録である。
      [
        'parenthesized fake-server callee',
        [
          decision,
          'const skillFake = ({ body }) => {\n' + SKILL + '\n};',
          'if (loopSkill) {\nfake = (startFakeOpenAIServer)(skillFake);\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // An extra flag around the fake is not the pin's question either.
      // フェイクを囲む余分なフラグも、ピンの関心事ではない。
      [
        'extra wrapper flag',
        [
          decision,
          'if (loopSkill) {\nif (durableFailover) {\nfake = await startFakeOpenAIServer(({ body }) => {\n' +
            SKILL +
            '\n});\n}\n}',
          fire(FIRE),
        ].join('\n'),
      ],
      // Retired-inventory shapes: green by decision, behaviour owned by the
      // packaged arms. Each of these was a clause in the pin this replaces.
      // 退役した棚卸しの形: 方針として green、振る舞いはパッケージ化された分岐が保証する。これらはそれぞれ、
      // このピンが置き換えた旧ピンの条件だった。
      [
        'unrelated spread',
        withSkill(
          SKILL + "\nif (body['x']) return { content: 'f', ...extra };",
        ),
      ],
      [
        'read-only member call',
        withSkill(
          SKILL +
            '\nconst calls = [' +
            CRON +
            "];\ncalls.sort(cmp);\nif (body['x']) return { toolCalls: calls };",
        ),
      ],
      [
        'removal-only splice',
        withSkill(
          SKILL +
            '\nconst calls = [' +
            CRON +
            "];\ncalls.splice(0, 1);\nif (body['x']) return { toolCalls: calls };",
        ),
      ],
      [
        'computed literal member key',
        withSkill(
          SKILL + "\nif (body['x']) return { ['toolCalls']: [" + CRON + '] };',
        ),
      ],
      [
        'attributable member assignment',
        withSkill(
          SKILL +
            '\nconst answer = { toolCalls: [] };\nanswer.toolCalls = [' +
            CRON +
            "];\nif (body['x']) return answer;",
        ),
      ],
      [
        'unrelated computed-key write',
        withSkill(
          SKILL +
            "\ncounters[someKey] = 1;\nif (body['x']) return { content: 'f' };",
        ),
      ],
      [
        'push-built cron answer',
        withSkill(
          SKILL +
            '\nconst calls = [];\ncalls.push(' +
            CRON +
            ");\nif (body['x']) return { toolCalls: calls };",
        ),
      ],
      // A hand-built allow beside the decision is no longer judged here. This
      // is the coverage the retirement gives up, and the record names it.
      // 判定関数の横に手作りした allow は、もはやここでは判定しない。これは退役によって手放した網羅範囲であり、
      // 設計記録に明記されている。
      [
        'hand-built allow beside the decision',
        withSkill(
          SKILL + "\nif (body['x']) return { toolCalls: [" + HAND + '] };',
        ),
      ],
    ];
    for (const [label, source] of equivalent) {
      expect(delegationViolations(classifierDelegation(source)), label).toEqual(
        [],
      );
    }
    // Every call site carries a location, so a red names where it is.
    // 各呼び出し箇所は位置情報（行番号・テキスト）を持つので、red になったとき場所を示せる。
    const located = classifierDelegation(withSkill('void body;'));
    expect(delegationViolations(located)).not.toEqual([]);
    expect(located.calls.length).toBeGreaterThan(0);
    for (const call of located.calls) {
      expect(call.line).toBeGreaterThan(0);
      expect(call.text).toContain('loopClassifierResponse');
    }
  });

  // The fake-side minted-id extraction is executed, not counted as source
  // spelling: dropping the structured call-id filter or replacing the
  // extraction with a fabricated literal reddens these directions, while a
  // behaviour-preserving consolidation into the helper stays green.
  // フェイク側の「採番済み id の抽出」は、ソースの綴りを数えるのではなく実行して検証する: 構造化された
  // call id の絞り込みを落としたり、抽出を捏造したリテラルに置き換えたりすると、これらの方向が red になる。
  // 一方、振る舞いを保ったままヘルパーに集約する変更は green のまま。
  it('executes the minted-id extraction against hostile histories', () => {
    const { mintedScheduleId } = load(
      ['mintedScheduleId'],
      'mintedScheduleId',
    )();
    const id = `asch_${'a'.repeat(32)}`;
    const createResult = {
      role: 'tool',
      tool_call_id: 'loop-cron-create',
      content: `Created schedule ${id}.`,
    };
    expect(mintedScheduleId([createResult], 'loop-cron-create')).toBe(id);
    expect(
      mintedScheduleId(
        [{ ...createResult, tool_call_id: 'loop-fire-create' }],
        'loop-fire-create',
      ),
    ).toBe(id);
    // No matching result yields undefined — never an invented id, so the
    // fixture keeps failing loud with `?? 'missing-schedule-id'`.
    // 一致する結果が無ければ undefined を返す — 決して id を作り出さないので、フィクスチャは
    // `?? 'missing-schedule-id'` によって大きな音で失敗し続ける。
    expect(mintedScheduleId([], 'loop-cron-create')).toBeUndefined();
    // The wrong call id does not match (the delete fixture's own
    // 'loop-cron-created' argument must not be mistaken for the create result).
    // 誤った call id は一致しない（削除フィクスチャ自身の 'loop-cron-created' という引数を、
    // create の結果と取り違えてはならない — 前方一致では誤一致する）。
    expect(
      mintedScheduleId([createResult], 'loop-fire-create'),
    ).toBeUndefined();
    expect(
      mintedScheduleId(
        [{ role: 'tool', tool_call_id: 'loop-cron-created', content: id }],
        'loop-cron-create',
      ),
    ).toBeUndefined();
    // A non-tool role carrying the call id is not a tool result.
    // call id を持っていても role が tool でなければツール結果ではない。
    expect(
      mintedScheduleId(
        [{ role: 'user', tool_call_id: 'loop-cron-create', content: id }],
        'loop-cron-create',
      ),
    ).toBeUndefined();
    // A matching result without a minted id yields undefined.
    // 一致する結果でも、採番済み id を含まなければ undefined を返す。
    expect(
      mintedScheduleId(
        [{ role: 'tool', tool_call_id: 'loop-cron-create', content: 'no id' }],
        'loop-cron-create',
      ),
    ).toBeUndefined();
  });

  // The loop-fire arm attests a real scheduled fire: the scanner's fired
  // ledger row and the wake turn's model round must name one occurrence. A
  // manual trigger, a skipped slot, a framing that names a different
  // occurrence or schedule, a create round that already carries the framing,
  // or a clear leg that never retires the minted automation would each forge
  // a pass.
  // loop-fire 分岐は本物のスケジュール発火を証明する: スキャナーの「発火済み」台帳行と、起床ターンの
  // モデルラウンドが同じ 1 つの発生（occurrence）を指していなければならない。手動トリガー、スキップされた枠、
  // 別の発生やスケジュールを指す枠付け文、すでに枠付け文を含む create ラウンド、採番された自動化を一度も
  // 退役させない clear の段 — どれも偽の合格を作り出してしまう。
  it('pins the loop-fire arm scheduled-trigger, occurrence-tie, and retirement contracts', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    // The mode exists, is exclusive, and is named in the usage line.
    // そのモードが存在し、他のモードと排他で、使い方の行に名前が載っていること。
    expect(source).toMatch(/argument === '--loop-fire'/);
    expect(source).toMatch(/loopSkill,\s*loopFire,\s*\]\.filter\(Boolean\)/);
    expect(source).toMatch(/\|--loop-fire\]/);
    // The default real-model scenario must stay off for the fire arm: the
    // fire scenario is its own earlier branch, and dropping !loopFire here
    // would run the default scenario under --loop-fire (R1-2).
    // 既定の実モデルシナリオは fire 分岐では無効のままでなければならない: fire のシナリオはそれより前の独自分岐で、
    // ここの !loopFire を落とすと --loop-fire でも既定シナリオが実行されてしまう（R1-2）。
    expect(source).toMatch(/\} else if \(!loopSkill && !loopFire\) \{/);
    // The fire arm shares the files/4 profile but alone sets the 1s scan
    // delay; the cadence stays the cron minimum (no clock shortcut). The
    // profile pin names the assignment itself — the bare ternary matches
    // four other sites and would not see the profile entry dropped (R1-3).
    // fire 分岐は files/4 プロファイルを共有するが、1 秒のスキャン遅延を設定するのは fire 分岐だけ。実行間隔は
    // cron の最小値（1 分）のまま（時計を早めるような近道はしない）。プロファイルのピンは代入そのものを指す —
    // 素の三項演算子は他の 4 か所にも一致し、プロファイル項目が落とされても気づかない（R1-3）。
    expect(source).toMatch(
      /loopSkill \|\| loopFire\s*\?\s*\{\s*QWEN_MANAGED_AGENT_DEFINITION_TOOL_PROFILES:\s*'hosted-workspace-files\/4'/,
    );
    expect(source).toMatch(
      /\.\.\.\(loopFire\s*\?\s*\{ QWEN_MANAGED_AGENT_AUTOMATION_SCAN_DELAY: '1s' \}/,
    );
    expect(source).toMatch(/cron: '\*\/1 \* \* \* \*'/);
    expect(source).toMatch(
      /const loopFirePrompt = 'LOOP-FIRE-PROMPT check the deploy';/,
    );
    expect(source).toMatch(
      /const loopFireWakeResponse = 'LOOP_FIRE_OBSERVED';/,
    );
    // The fake model answers the framing round terminally and the scenario
    // finds it by the framing header; the scheduled-trigger discrimination
    // lives in the guard alone, so a relayed trigger drift reddens the guard
    // while the wake turn still runs. Create/clear cron calls match by
    // structured call id.
    // フェイクモデルは枠付け文のラウンドに終端の応答を返し、シナリオは枠付けの見出しでそれを見つける。
    // 「スケジュールによるトリガーか」の判別はガードだけが担うので、中継されたトリガーがずれると起床ターンは
    // 動いたままガードが red になる。create/clear の cron 呼び出しは構造化された call id で照合する。
    expect(source).toMatch(
      /if \(text\.includes\('Scheduled automation:'\)\) \{/,
    );
    expect(source).toMatch(
      /latestUserText\(request\)\.includes\('Scheduled automation:'\)/,
    );
    expect(source).toMatch(/return \{ content: loopFireWakeResponse \};/);
    expect(source).toMatch(/'loop-fire-create'/);
    expect(source).toMatch(/'loop-fire-delete'/);
    // The scenario sends the /loop 1m input and no caller skills, extracts
    // the minted id structurally, and waits for the fire with the
    // minute-boundary budget.
    // シナリオは /loop 1m の入力を呼び出し側スキル無しで送り、採番された id を構造的に取り出し、
    // 分の境界をまたぐ予算で発火を待つ。
    expect(source).toMatch(/text: `\/loop 1m \$\{loopFirePrompt\}`/);
    expect(source).toMatch(/const fireScheduleId = \/asch_\[0-9a-f\]\{32\}\//);
    // The wake is witnessed on the runs route, not the public turn event
    // stream: a harness-driven wake turn does not ride that stream, and the
    // run mirror's completed state settles from the turn's own committed
    // result. The poll carries the minute-boundary budget.
    // 起床は公開ターンのイベントストリームではなく runs ルートで確認する: Harness 主導の起床ターンはその
    // ストリームに乗らず、run ミラーの completed 状態はターン自身のコミット済み結果から確定する。
    // ポーリングには分の境界をまたぐ予算（150 秒）を与える。
    expect(source).toMatch(/await waitUntil\(\s*'Scheduled fire ledger row',/);
    expect(source).toMatch(/150_000,\s*harness,\s*\);/);
    // The client turns (create, clear) settle as exactly one turn.completed
    // each; the clear leg queues from the create cursor because the wake turn
    // added no public events.
    // クライアントのターン（create、clear）はそれぞれちょうど 1 つの turn.completed で終わる。起床ターンは
    // 公開イベントを追加しないので、clear の段は create のカーソル位置からキューに入れる。
    expect(source).toMatch(
      /\['create', fireCreated\],\s*\['clear', fireCleared\],/,
    );
    expect(source).toMatch(
      /sendFireInput\(\s*'\/loop clear',\s*fireCreated\.lastSequence,?\s*\)/,
    );
    // The negative is race-free: create rounds are selected by their latest
    // user text (the /loop input), which the wake round's framing never is.
    // 否定判定に競合は無い: create のラウンドは最新の user テキスト（/loop 入力）で選ばれ、起床ラウンドの
    // 枠付け文がそれに当たることは決してない。
    expect(source).toMatch(
      /latestUserText\(request\)\.includes\('\/loop 1m'\)/,
    );
    expect(source).toMatch(
      /A create-turn round already carried the automation framing/,
    );
    expect(source).toMatch(/The fire's prompt never reached the model/);
    // The ledger witness polls the public runs route for a scheduled, fired,
    // completed occurrence, then the guard ties it to the wake framing.
    // 台帳の証人は、公開の runs ルートを scheduled・fired・completed の発生が現れるまでポーリングし、
    // その後ガードがそれを起床の枠付け文と結び付ける。
    expect(source).toMatch(/v1\/agent-automations\/\$\{fireScheduleId\}\/runs/);
    expect(source).toMatch(
      /row\['trigger'\] === 'scheduled' &&\s*row\['outcome'\] === 'fired' &&\s*row\['state'\] === 'completed'/,
    );
    expect(source).toMatch(/function assertScheduledFireWitness\(/);
    expect(source).toMatch(
      /assertScheduledFireWitness\(\s*fireRuns,\s*wakeFraming,\s*fireScheduleId,?\s*\)/,
    );
    expect(source).toMatch(/No scheduled occurrence settled fired/);
    expect(source).toMatch(/ledger and model round are not the same fire/);
    expect(source).toMatch(/it is not the fire's turn/);
    // The clear leg retires the minted id and the result must state it.
    // clear の段は採番された id を退役させ、結果にそれが明記されていなければならない。
    expect(source).toMatch(/Retired cron schedule \$\{fireScheduleId\}\./);
    expect(source).toMatch(/mode: 'loop-fire'/);
    expect(source).toMatch(/fireTrigger: firedRun\?\.\['trigger'\]/);
    // Execute the guard: a severed guard (false &&, or a never-called
    // closure) leaves the text pins green but these assertions red.
    // ガードを実行する: 断ち切られたガード（false && や呼ばれないクロージャ）はテキストピンを green のままにするが、
    // これらのアサーションは red になる。
    const { assertScheduledFireWitness } = load(
      ['assertScheduledFireWitness'],
      'assertScheduledFireWitness',
    )();
    const scheduleId = `asch_${'a'.repeat(32)}`;
    const occurrenceKey = '2026-11-17T00:00:00Z';
    const framing = [
      'Scheduled automation: LOOP-FIRE-PROMPT check the deploy',
      `Automation ID: ${scheduleId}`,
      `Occurrence: ${occurrenceKey}`,
      'Trigger: scheduled',
    ].join('\n');
    const firedRow = {
      trigger: 'scheduled',
      outcome: 'fired',
      occurrence_key: occurrenceKey,
    };
    expect(assertScheduledFireWitness([firedRow], framing, scheduleId)).toEqual(
      { occurrenceKey },
    );
    expect(() => assertScheduledFireWitness([], framing, scheduleId)).toThrow(
      /No scheduled occurrence settled fired/,
    );
    expect(() =>
      assertScheduledFireWitness(
        [{ ...firedRow, outcome: 'skipped' }],
        framing,
        scheduleId,
      ),
    ).toThrow(/No scheduled occurrence settled fired/);
    expect(() =>
      assertScheduledFireWitness(
        [{ ...firedRow, trigger: 'manual' }],
        framing,
        scheduleId,
      ),
    ).toThrow(/No scheduled occurrence settled fired/);
    expect(() =>
      assertScheduledFireWitness(
        [firedRow],
        framing.replace(occurrenceKey, 'another-slot'),
        scheduleId,
      ),
    ).toThrow(/not the same fire/);
    expect(() =>
      assertScheduledFireWitness(
        [firedRow],
        framing.replace(scheduleId, `asch_${'b'.repeat(32)}`),
        scheduleId,
      ),
    ).toThrow(/not the fire's turn/);
    // The trigger clause has its own direction: the minted-id case above
    // throws through the Automation ID disjunct with the same message, so
    // without this case deleting !wakeText.includes('Trigger: scheduled')
    // would leave every direction green (R1-1). The framing spells the line
    // verbatim as `Trigger: ${trigger}`.
    // トリガーの条件には独自の方向（反例）が要る: 上の「採番 id 違い」のケースは Automation ID 側の OR 条件で
    // 同じメッセージを投げるので、このケースが無いと !wakeText.includes('Trigger: scheduled') を消しても
    // 全方向が green のままになる（R1-1）。枠付け文はその行を `Trigger: ${trigger}` のとおりに書く。
    expect(() =>
      assertScheduledFireWitness(
        [firedRow],
        framing.replace('Trigger: scheduled', 'Trigger: manual'),
        scheduleId,
      ),
    ).toThrow(/not the fire's turn/);
  });

  // A timed-out spawn sets error and leaves status null with empty stderr,
  // so a status-only check throws "MySQL command failed: " and the one
  // diagnostic a wedged durable-state dump exists to produce is lost.
  // タイムアウトした spawn は error を設定し、status は null、stderr は空のままになる。よって status だけを
  // 見るチェックは「MySQL command failed: 」と投げ、固まった永続状態ダンプが出すべき唯一の診断情報が失われる。
  it('runMysql surfaces the spawn-level reason on a timeout', () => {
    const spawns = [];
    const { runMysql } = load(
      ['runMysql'],
      'runMysql',
      'spawnSync',
      'mysql',
      'mysqlClientEnv',
    )(
      (...args) => {
        spawns.push(args);
        return {
          status: null,
          signal: 'SIGTERM',
          stderr: '',
          error: new Error('spawnSync mysql ETIMEDOUT'),
        };
      },
      'mysql',
      { HOME: '/tmp/mysql-client-home' },
    );
    expect(() => runMysql(3306, 'SELECT 1')).toThrow(/ETIMEDOUT/);
    // A final waitUntil poll can hand runMysql a remaining budget below one
    // client round trip; the floor keeps the last probe possible.
    // waitUntil の最後のポーリングは、クライアント 1 往復に満たない残り予算を runMysql に渡すことがある。
    // 下限（2 秒）があることで最後のプローブも実行可能になる。
    expect(() => runMysql(3306, 'SELECT 1', 3)).toThrow(/ETIMEDOUT/);
    expect(spawns[1][2].timeout).toBeGreaterThanOrEqual(2_000);
    // The default-timeout call pins the opposite direction: a budget above
    // the floor reaches spawnSync unchanged.
    // 既定タイムアウトでの呼び出しは逆方向を固定する: 下限を超える予算はそのまま spawnSync に届く。
    expect(spawns[0][2].timeout).toBe(10_000);
  });

  // --no-defaults does not disable $HOME/.mylogin.cnf, so a developer's
  // mysql_config_editor credential would still auth-connect to the scratch
  // empty-password server. Both client invocations — the mysql client in
  // runMysql and the mysqladmin readiness probe — run against an isolated
  // environment: an empty HOME under the runner's one scratch root (so the
  // finally reclaims it) with MYSQL_PWD and MYSQL_TEST_LOGIN_FILE stripped;
  // the two mysqld server launches deliberately keep the real HOME.
  // --no-defaults を付けても $HOME/.mylogin.cnf は無効にならないので、開発者の mysql_config_editor の
  // 認証情報で、使い捨ての空パスワードサーバーへ認証接続できてしまう。2 つのクライアント呼び出し —
  // runMysql の mysql クライアントと mysqladmin による準備完了プローブ — は隔離された環境で実行する:
  // ランナーの唯一の作業ルート配下の空の HOME（finally で回収される）で、MYSQL_PWD と MYSQL_TEST_LOGIN_FILE を
  // 取り除く。2 つの mysqld サーバー起動は意図的に本物の HOME を維持する。
  it('isolates the MySQL client HOME under the runner scratch root', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toContain("path.join(temporary, 'mysql-client-home')");
    // --no-defaults and the isolated HOME leave two credential sources
    // open: MYSQL_PWD is read as the password, and MYSQL_TEST_LOGIN_FILE
    // relocates .mylogin.cnf ahead of $HOME and past --no-defaults. The
    // shared client environment must strip both, or an exported developer
    // credential reaches the scratch empty-password server.
    // --no-defaults と隔離 HOME でも 2 つの認証情報源が残る: MYSQL_PWD はパスワードとして読まれ、
    // MYSQL_TEST_LOGIN_FILE は .mylogin.cnf の場所を $HOME より優先し --no-defaults も越えて移す。
    // 共有のクライアント環境は両方を取り除かなければならず、さもないと export 済みの開発者の認証情報が
    // 使い捨ての空パスワードサーバーに届いてしまう。
    expect(source).toContain("delete mysqlClientEnv['MYSQL_PWD'];");
    expect(source).toContain("delete mysqlClientEnv['MYSQL_TEST_LOGIN_FILE'];");
    // Per call site, not a whole-file count: a count detects a removed
    // override but stays green when a fifth client invocation without one is
    // added. The mysqld server launches deliberately keep the real HOME, so
    // the isolated override is required on the mysql/mysqladmin clients.
    // ファイル全体の件数ではなく呼び出し箇所ごとに確認する: 件数だと上書きの削除は検出できても、上書きの無い
    // 5 つ目のクライアント呼び出しが追加されたときに green のままになる。mysqld サーバーの起動は意図的に本物の
    // HOME を保つので、隔離した上書きが必要なのは mysql/mysqladmin クライアントだけ。
    const { calls, binaries } = mysqlCalls(source);
    // The exact inventory, not a lower bound — and the scan's binary set is
    // the runner's own command() resolutions, pinned exactly — so a scan
    // that silently stops seeing a call site or a declaration fails here
    // instead of passing against a collapsed population.
    // 下限ではなく正確な棚卸し — 走査のバイナリ集合もランナー自身の command() 解決から得て正確に固定する —
    // ので、呼び出し箇所や宣言を黙って見失った走査は、縮んだ母集団に対して合格せずここで失敗する。
    expect([...binaries].sort()).toEqual(['mysql', 'mysqladmin', 'mysqld']);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      // MySQL honors --no-defaults only as the first option, so pin the
      // position: containment would survive the flag moving off index 0.
      // MySQL は --no-defaults を最初のオプションとしてしか受け付けないので位置を固定する:
      // 「含まれるか」だけだと、フラグが先頭以外に移っても通ってしまう。
      expect(
        call.firstArg,
        `${call.binary} must pass --no-defaults first`,
      ).toBe("'--no-defaults'");
      if (call.binary === 'mysqld') continue;
      expect(
        call.text,
        `${call.binary} must run with the isolated mysqlClientEnv`,
      ).toContain('env: mysqlClientEnv');
    }
  });

  // The inventory promises quote-style blindness: TypeScript reports a
  // no-substitution template literal with its backticks on, so the strip
  // class must cover the third JS string spelling or a backticked launch
  // is never inventoried.
  // 棚卸しは引用符の種類に依存しないと約束している: TypeScript は置換なしテンプレートリテラルをバッククォート付きで
  // 返すので、除去する文字クラスは JS の 3 つ目の文字列表記もカバーしなければならず、さもないとバッククォートで
  // 書いた起動は棚卸しされない。
  it('inventories a MySQL launch spelled with any quote style', () => {
    const { calls } = mysqlCalls(`
      const mysql = command('mysql');
      spawnSync('mysql', ['--no-defaults']);
      spawnSync("mysql", ['--no-defaults']);
      spawnSync(\`mysql\`, ['--no-defaults']);
    `);
    expect(calls).toHaveLength(3);
  });

  // spawnSync blocks the event loop, so waitUntil's race cannot bound a
  // synchronous probe: the mysqladmin readiness probe carries its own
  // timeout, and the lease polls (writer and dispatch lease expiry, the
  // model-round arm's second writer lease, and the approval fault arms'
  // post-crash writer lease) derive each call's timeout from the remaining
  // waitUntil budget rather than a site-local constant that can overshoot
  // the declared budget several-fold.
  // spawnSync はイベントループをブロックするので、waitUntil の競争では同期的なプローブを打ち切れない:
  // mysqladmin の準備完了プローブは自前のタイムアウトを持ち、リースのポーリング（writer と dispatch リースの
  // 期限切れ、モデルラウンド分岐の 2 つ目の writer リース、承認故障分岐のクラッシュ後 writer リース）は、
  // 宣言した予算を数倍超えうる箇所ごとの定数ではなく、waitUntil の残り予算から各呼び出しのタイムアウトを導く。
  it('bounds every synchronous MySQL probe by the poll budget', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toMatch(/spawnSync\(\s*mysqladmin,[\s\S]*?timeout: 10_000/);
    // Pin the forwarded argument, not the parameter list: an arrow that
    // takes remainingMs but never passes it on falls back to the 10 s
    // default inside a budget that may be smaller.
    // 引数リストではなく転送される引数を固定する: remainingMs を受け取っても渡さないアロー関数は、
    // より小さいかもしれない予算の中で既定の 10 秒に戻ってしまう。
    expect(
      source.match(/\(remainingMs\) =>\s*runMysql\([\s\S]*?remainingMs,/g),
      'every lease poll must derive the probe timeout from the waitUntil budget',
    ).toHaveLength(4);
    // The frozen arm's snapshot fans one budget out over several
    // synchronous probes; each takes its share, not the whole budget.
    // 凍結分岐のスナップショットは 1 つの予算を複数の同期プローブに分配する。各プローブは予算全体ではなく
    // その取り分（timeoutMs / fencedProbes）を使う。
    const fenced = source.slice(
      source.indexOf('const fencedState = ('),
      source.indexOf('// The replacement must go quiet first'),
    );
    const probes = Number(source.match(/const fencedProbes = (\d+);/)?.[1]);
    expect(fenced).toContain(
      'const probeMs = Math.max(1, Math.floor(timeoutMs / fencedProbes));',
    );
    expect(fenced.match(/runMysql\(/g)).toHaveLength(probes);
    expect(fenced.match(/^\s*probeMs,$/gm)).toHaveLength(probes);
    expect(fenced).not.toMatch(/^\s*timeoutMs,$/m);
  });

  // The model-round arm samples the head once per generation: each
  // takeover must advance the writer, the journal and the committed
  // sequence, not the writer generation alone.
  // モデルラウンド分岐は世代ごとに head を 1 回サンプリングする: 各引き継ぎでは writer 世代だけでなく、
  // writer・ジャーナル・コミット済み sequence のすべてが前進しなければならない。
  it('requires every head column to advance across the model-round takeovers', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toMatch(
      /!\[0, 1, 2\]\.every\(\s*\(column\) => head\[column\] > heads\[index - 1\]\[column\],?\s*\)/,
    );
    expect(source).toMatch(
      /const currentHead = \(\) =>\s*runMysql\(\s*mysqlPort,\s*`SELECT writer_generation, journal_revision, committed_sequence FROM/,
    );
  });

  // 【補足】Spring Boot の実行可能 jar は Maven の classifier「exec」付きで別ファイルとして作られる。
  // ランナー・Dockerfile・pom.xml の 3 者が同じ -exec.jar を指すことを固定する（素の jar では起動できない）。
  it('selects the executable classifier for the runner and image', () => {
    const script = read('scripts/run-managed-agent-server-e2e.ts');
    expect(script).toContain(
      'qwen-managed-agent-server-${pomVersion}-exec.jar',
    );
    const dockerfile = read('packages/managed-agent-server/Dockerfile');
    expect(dockerfile).toContain('qwen-managed-agent-server-*-exec.jar');
    expect(dockerfile).toContain('/tmp/qwen-managed-agent-server.jar');
    expect(read('packages/managed-agent-server/server/pom.xml')).toContain(
      '<classifier>exec</classifier>',
    );
  });

  // 【補足】Node.js ではタイマーが残っているとプロセスが終了できない。unref() したタイマーは
  // イベントループを生かし続けないので、早く成功しても残りのストール用タイマーを待たずに済む。
  it('unrefs the waitUntil stall timer so a fast success does not idle the runner', () => {
    const source = read('scripts/run-managed-agent-server-e2e.ts');
    expect(source).toMatch(/stallTimer\.unref\(\)/);
  });

  it('copies every core contract asset the pom pulls into the image', () => {
    // The contracts module copies a set of core/src/managed-runtime/contracts
    // assets onto the classpath; the image build must COPY each one or the
    // packaged jar silently lacks it (Maven does not fail on a missing include)
    // and runtime resource reads throw. Pin the Dockerfile COPY set against the
    // pom includes so adding an include without a COPY reddens here.
    // contracts モジュールは core/src/managed-runtime/contracts の資産一式をクラスパスにコピーする。イメージの
    // ビルドはその一つひとつを COPY しなければならず、さもないとパッケージされた jar から黙って欠落し（Maven は
    // include が見つからなくても失敗しない）、実行時のリソース読み込みが例外を投げる。Dockerfile の COPY 集合を
    // pom の includes と照合して固定し、COPY 無しで include を足すとここで red になるようにする。
    const pom = read('packages/managed-agent-server/contracts/pom.xml');
    const block = pom.match(
      /<resource>\s*<directory>\$\{managed\.module\.root\}\/\.\.\/core\/src\/managed-runtime\/contracts<\/directory>[\s\S]*?<\/resource>/,
    )?.[0];
    expect(block).toBeTruthy();
    const includes = [...block.matchAll(/<include>([^<]+)<\/include>/g)].map(
      (m) => m[1],
    );
    expect(includes.length).toBeGreaterThan(0);
    const dockerfile = read('packages/managed-agent-server/Dockerfile');
    // The COPY must precede the RUN that builds the jar, not merely exist in the
    // build stage: a COPY moved below the build still ships a jar without the
    // asset. A commented-out instruction or a COPY appended to the runtime stage
    // cannot satisfy the pin either.
    // COPY はビルドステージに存在するだけでなく、jar をビルドする RUN より前になければならない: ビルドの下に
    // 移した COPY では資産の無い jar が出荷される。コメントアウトした命令や、実行ステージに追加した COPY でも
    // ピンは満たせない。
    expect(contractCopiesMissingBeforeBuild(dockerfile, includes)).toEqual([]);
  });

  it('rejects a contract COPY moved below the jar build', () => {
    const pom = read('packages/managed-agent-server/contracts/pom.xml');
    const block = pom.match(
      /<resource>\s*<directory>\$\{managed\.module\.root\}\/\.\.\/core\/src\/managed-runtime\/contracts<\/directory>[\s\S]*?<\/resource>/,
    )?.[0];
    const includes = [...block.matchAll(/<include>([^<]+)<\/include>/g)].map(
      (m) => m[1],
    );
    const dockerfile = read('packages/managed-agent-server/Dockerfile');
    const loopCopy =
      'COPY packages/core/src/managed-runtime/contracts/managed-loop-skill-*.json packages/core/src/managed-runtime/contracts/';
    expect(dockerfile).toContain(loopCopy);
    // Move the loop COPY out of the pre-build slice to just before the runtime
    // stage: the image would ship a jar without the sidecars (the round-1
    // Critical), so the pin must report the include as missing.
    // loop の COPY をビルド前の範囲から出し、実行ステージの直前へ移す: イメージは sidecar の無い jar を
    // 出荷してしまう（レビュー 1 回目の Critical）ので、ピンはその include を欠落と報告しなければならない。
    const moved = dockerfile
      .replace(`${loopCopy}\n`, '')
      .replace(/^FROM eclipse-temurin/im, `${loopCopy}\nFROM eclipse-temurin`);
    expect(moved).not.toBe(dockerfile);
    // Self-verifying relocation: the COPY must actually land AFTER the jar build,
    // not merely be deleted. A renamed runtime base makes the insert a no-op and
    // leaves copyIdx at -1, reddening this control instead of passing on deletion.
    // 自己検証する移動: COPY は単に削除されるのではなく、実際に jar ビルドの「後」に着地しなければならない。
    // 実行ステージのベースイメージ名が変わると挿入が空振りして copyIdx が -1 のままになり、削除だけで
    // 合格する代わりにこの対照実験が red になる。
    const movedLines = moved.split('\n').map((line) => line.trim());
    const copyIdx = movedLines.indexOf(loopCopy);
    const runIdx = movedLines.findIndex(
      (line) => /^RUN\b/i.test(line) && /\bmvn\b/i.test(line),
    );
    expect(runIdx).toBeGreaterThanOrEqual(0);
    expect(copyIdx).toBeGreaterThan(runIdx);
    expect(contractCopiesMissingBeforeBuild(moved, includes)).toContain(
      'managed-loop-skill-*.json',
    );
  });

  it('the COPY pin scans case-insensitively, joins continuations, and fails closed', () => {
    const pom = read('packages/managed-agent-server/contracts/pom.xml');
    const block = pom.match(
      /<resource>\s*<directory>\$\{managed\.module\.root\}\/\.\.\/core\/src\/managed-runtime\/contracts<\/directory>[\s\S]*?<\/resource>/,
    )?.[0];
    const includes = [...block.matchAll(/<include>([^<]+)<\/include>/g)].map(
      (m) => m[1],
    );
    const dockerfile = read('packages/managed-agent-server/Dockerfile');
    const loopCopy =
      'COPY packages/core/src/managed-runtime/contracts/managed-loop-skill-*.json packages/core/src/managed-runtime/contracts/';
    const moveBelowBuild = (text) =>
      text
        .replace(`${loopCopy}\n`, '')
        .replace(
          /^FROM eclipse-temurin/im,
          `${loopCopy}\nFROM eclipse-temurin`,
        );
    // Lowercase build instruction: Dockerfile instructions are case-insensitive,
    // so the pin must still locate the build and catch a COPY moved below it.
    // 小文字のビルド命令: Dockerfile の命令は大文字小文字を区別しないので、ピンはそれでもビルドの位置を
    // 見つけ、その下に移された COPY を捕まえなければならない。
    const lower = moveBelowBuild(dockerfile.replace(/^RUN mvn/im, 'run mvn'));
    expect(lower).not.toBe(dockerfile);
    expect(contractCopiesMissingBeforeBuild(lower, includes)).toContain(
      'managed-loop-skill-*.json',
    );
    // A continuation-wrapped build (RUN \ then mvn) is one logical instruction;
    // the pin must still catch a COPY moved below it.
    // 継続行で折り返したビルド（RUN \ の次行に mvn）は 1 つの論理命令であり、ピンはその下に移された COPY を捕まえなければならない。
    const wrappedRun = moveBelowBuild(
      dockerfile.replace(/^RUN mvn/im, 'RUN \\\n  mvn'),
    );
    expect(wrappedRun).not.toBe(dockerfile);
    expect(contractCopiesMissingBeforeBuild(wrappedRun, includes)).toContain(
      'managed-loop-skill-*.json',
    );
    // A continuation-wrapped COPY before the build is still recognized (no false red).
    // ビルド前にある継続行で折り返した COPY も認識される（誤って red にしない）。
    const wrappedCopy = dockerfile.replace(
      loopCopy,
      'COPY \\\n  packages/core/src/managed-runtime/contracts/managed-loop-skill-*.json packages/core/src/managed-runtime/contracts/',
    );
    expect(wrappedCopy).not.toBe(dockerfile);
    expect(contractCopiesMissingBeforeBuild(wrappedCopy, includes)).toEqual([]);
    // No locatable jar build: the ordering is unverifiable, so fail closed and
    // report every include missing rather than blessing the whole stage.
    // jar ビルドが見つからない: 順序を検証できないので失敗側に倒し、ステージ全体を合格扱いにせず
    // すべての include を欠落と報告する。
    const noBuild = dockerfile.replace(/^RUN mvn[\s\S]*?(?=^FROM )/im, '');
    expect(noBuild).not.toBe(dockerfile);
    expect(contractCopiesMissingBeforeBuild(noBuild, includes)).toEqual(
      includes,
    );
  });

  it('resolves the project version from the real pom', () => {
    // The runner's own regex executes against the real pom — lifted from
    // the runner source, not copied — so a whitespace change between
    // <artifactId> and <version> or a ${revision} indirection surfaces
    // here, not at the next local run of the script. A routine version
    // bump must stay green: pin the shape the runner depends on (the match
    // anchored at the module's own artifactId and a concrete, non-property
    // version), never today's value.
    // ランナー自身の正規表現を本物の pom に対して実行する — コピーではなくランナーのソースから持ち上げる —
    // ので、<artifactId> と <version> の間の空白の変化や ${revision} による間接参照は、次にスクリプトを
    // ローカル実行したときではなくここで表面化する。通常のバージョン更新は green のままでなければならない:
    // 固定するのは今日の値ではなく、ランナーが依存する形（モジュール自身の artifactId に固定された一致と、
    // プロパティではない具体的なバージョン）である。
    // 【補足】ランナーの `pomXml.match(/.../)` の正規表現リテラル部分を文字列で切り出し、
    // new Function で RegExp オブジェクトに戻して使っている。
    const script = read('scripts/run-managed-agent-server-e2e.ts');
    const patternSource = script.match(
      /pomXml\.match\(\s*(\/(?:\\.|[^\\/])*\/)/,
    )?.[1];
    expect(patternSource).toBeTruthy();
    const pattern = new Function(`return ${patternSource};`)();
    const match = read('packages/managed-agent-server/pom.xml').match(pattern);
    expect(match?.[0]).toContain(
      '<artifactId>qwen-managed-agent-parent</artifactId>',
    );
    expect(match?.[1]).toBeTruthy();
    expect(match?.[1]).not.toContain('${');
    // The descriptive throw stays part of the lookup: a pom whose version
    // the regex cannot read must fail there, not at the jar existsSync.
    // 説明的な throw は参照処理の一部として残す: 正規表現がバージョンを読めない pom は、jar の existsSync ではなく
    // そこで失敗しなければならない。
    expect(script).toContain('Could not read the project <version>');
    // Whitespace inside the element (a formatter wrapping the value) must
    // not flow into the jar path: the lifted pattern's capture is
    // whitespace-tolerant, and an empty element still matches nothing, so
    // the runner's descriptive guard fires.
    // 要素内の空白（フォーマッタが値を折り返した場合）が jar のパスに流れ込んではならない: 持ち上げたパターンの
    // キャプチャは空白に寛容で、空の要素は何にも一致しないので、ランナーの説明的なガードが発火する。
    const wrapped =
      '<artifactId>qwen-managed-agent-parent</artifactId>\n  <version>\n    9.9.9\n  </version>';
    expect(wrapped.match(pattern)?.[1]).toBe('9.9.9');
    expect(
      '<artifactId>qwen-managed-agent-parent</artifactId><version></version>'.match(
        pattern,
      ),
    ).toBeNull();
  });

  it('keeps the image on the loopback default and the jar guard loud', () => {
    const dockerfile = read('packages/managed-agent-server/Dockerfile');
    // The module has no HTTP authentication, so the published image must
    // not bind beyond loopback by default: publishing is the operator's
    // explicit -e opt-in at docker run, documented in the README's
    // container section. The cardinality guard stays loud, so the build
    // fails rather than shipping a wrong or glob-stat jar.
    // Dockerfile instructions are case-insensitive and tolerate leading
    // whitespace, so anchor on the instruction rather than its
    // conventional spelling: a lowercase or indented ENV would
    // reintroduce the published wide bind with an uppercase-only pin
    // green.
    // このモジュールには HTTP 認証が無いので、公開イメージは既定でループバック以外にバインドしてはならない:
    // 公開するかどうかは運用者が docker run で明示的に -e を付けて選ぶもので、README のコンテナ節に記載されている。
    // 件数ガード（jar がちょうど 1 つ）は大きな音で失敗し続けるので、誤った jar やグロブ一致した jar を出荷する
    // 代わりにビルドが失敗する。Dockerfile の命令は大文字小文字を区別せず先頭空白も許すので、慣習的な綴りではなく
    // 命令そのものに固定する: 小文字やインデントされた ENV だと、大文字専用のピンが green のまま公開時の
    // 全インターフェースへのバインドが復活してしまう。
    expect(dockerfile).not.toMatch(
      /^[ \t]*ENV[ \t]+QWEN_MANAGED_AGENT_SERVER_ADDRESS/im,
    );
    expect(dockerfile).not.toMatch(
      /^[ \t]*ENV[ \t]+QWEN_MANAGED_AGENT_RUNTIME_BROKER_HOST/im,
    );
    // Pin the bind default at the file that owns it, not only at one
    // downstream file declining to override it: every Java test passes
    // --server.address on the command line and the e2e runner passes none,
    // so a flipped yml default would otherwise ship silently.
    // バインドの既定値は、それを上書きしない下流のファイル 1 つだけでなく、それを所有するファイルで固定する:
    // Java のテストは全てコマンドラインで --server.address を渡し、e2e ランナーは何も渡さないので、
    // さもないと application.yml の既定値が反転しても黙って出荷されてしまう。
    const applicationYml = read(
      'packages/managed-agent-server/server/src/main/resources/application.yml',
    );
    expect(applicationYml).toMatch(
      /address: '\$\{QWEN_MANAGED_AGENT_SERVER_ADDRESS:127\.0\.0\.1\}'/,
    );
    expect(dockerfile).toMatch(/\{ \[ "\$count" -eq 1 \] \|\|/);
    expect(dockerfile).toContain('expected exactly one executable server jar');
    // Host Maven output must not ride the build context into the stage the
    // guard inspects: a stale jar from a developer's target/ would trip the
    // cardinality check with an artifact this build did not produce. Both
    // spellings — a bare `target` is root-anchored under Docker's pattern
    // syntax.
    // ホストの Maven 出力がビルドコンテキストに乗って、ガードが検査するステージに入ってはならない: 開発者の
    // target/ にある古い jar は、このビルドが作っていない成果物で件数チェックを誤作動させる。両方の綴りが必要 —
    // Docker のパターン構文では素の `target` はルートに固定されるため（入れ子の target 用に **/target も要る）。
    const dockerignore = read('.dockerignore');
    expect(dockerignore).toMatch(/^target$/m);
    expect(dockerignore).toMatch(/^\*\*\/target$/m);
    // The container section must document the opt-in and name the
    // default-bridge exposure, or an operator who skips -p concludes the
    // surface is closed.
    // コンテナ節は明示的な有効化（opt-in）を記載し、既定ブリッジネットワーク上での露出を明記しなければならない。
    // さもないと -p を付けなかった運用者が「外部からは閉じている」と誤解する。
    const readme = read('packages/managed-agent-server/README.md');
    expect(readme).toContain('-e QWEN_MANAGED_AGENT_SERVER_ADDRESS=0.0.0.0');
    expect(readme).toMatch(/with no `-p` at all/);
    // BrokerSecurity refuses a non-loopback server.address under the
    // shipped auto / allow-insecure-bind=false defaults, so a documented
    // wildcard opt-in whose command names neither override crash-loops the
    // container: every block setting SERVER_ADDRESS=0.0.0.0 must pass
    // signed mode with its signing key or the explicit insecure override as
    // -e flags — an override mentioned only in prose is not in the command
    // an operator copies.
    // BrokerSecurity は、出荷時の auto / allow-insecure-bind=false の既定ではループバック以外の server.address を
    // 拒否するので、どちらの上書きも指定しないワイルドカード公開の手順はコンテナをクラッシュループさせる:
    // SERVER_ADDRESS=0.0.0.0 を設定する各ブロックは、署名鍵付きの signed モードか、明示的な insecure 上書きの
    // どちらかを -e フラグで渡さなければならない — 文章で触れただけの上書きは、運用者がコピーするコマンドに入っていない。
    // 【補足】ブロックは「空行で区切られた段落」単位で切り出して検査する。
    for (const document of [dockerfile, readme]) {
      for (const occurrence of document.matchAll(
        /QWEN_MANAGED_AGENT_SERVER_ADDRESS=0\.0\.0\.0/g,
      )) {
        const before = document.lastIndexOf('\n\n', occurrence.index);
        const after = document.indexOf('\n\n', occurrence.index);
        const block = document.slice(
          before === -1 ? 0 : before,
          after === -1 ? undefined : after,
        );
        // The signing key must be forwarded valueless: the = spelling
        // leaves the HMAC secret in the docker run argv, readable by any
        // local user from /proc/<pid>/cmdline for the container's
        // lifetime.
        // 署名鍵は値なし（-e NAME だけ）で転送しなければならない: = 付きの書き方だと HMAC の秘密鍵が
        // docker run の argv に残り、コンテナの存続期間中 /proc/<pid>/cmdline から任意のローカルユーザーに読まれる。
        // 【補足】正規表現の (?!=) は「直後に = が無い」ことを表す否定先読み。
        const signed =
          /-e QWEN_MANAGED_AGENT_AUTH_MODE='?signed'?/.test(block) &&
          /-e QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY(?!=)/.test(block);
        const insecure =
          /-e QWEN_MANAGED_AGENT_AUTH_ALLOW_INSECURE_BIND='?true'?/.test(block);
        expect(
          signed || insecure,
          'a documented server wildcard bind must pass -e AUTH_MODE=signed with a valueless signing key or -e AUTH_ALLOW_INSECURE_BIND=true',
        ).toBe(true);
        // The datasource password is a credential of the same class as
        // the signing key above: spelled with = it sits in the docker run
        // argv, readable from /proc/<pid>/cmdline for the container's
        // lifetime, so the recipe must forward it valueless.
        // データソースのパスワードは上の署名鍵と同類の認証情報: = 付きで書くと docker run の argv に残り、
        // コンテナの存続期間中 /proc/<pid>/cmdline から読めるので、手順は値なしで転送しなければならない。
        expect(
          block,
          'a documented server wildcard bind must pass -e SPRING_DATASOURCE_PASSWORD valueless',
        ).toMatch(/-e SPRING_DATASOURCE_PASSWORD(?!=)/);
        // Flyway runs against SPRING_DATASOURCE_URL at container start and
        // the yml default's 127.0.0.1 is the container itself: a publish
        // recipe that omits the datasource — or points it at loopback —
        // passes the auth guard and then dies at the datasource with the
        // published port refused. toContain stops at the flag name, so pin
        // the loopback spellings away from the host; the <db-host>
        // placeholder the recipes document stays valid.
        // Flyway はコンテナ起動時に SPRING_DATASOURCE_URL に対して実行され、yml 既定値の 127.0.0.1 はコンテナ自身を
        // 指す: データソースを省いた、あるいはループバックを指す公開手順は、認証ガードを通過した後にデータソースで
        // 失敗し、公開ポートは接続を拒否する。toContain はフラグ名までしか見ないので、ホスト部のループバック表記を
        // 否定先読みで除外する。手順が記載する <db-host> プレースホルダーは有効なまま。
        expect(
          block,
          'a documented server wildcard bind must pass -e SPRING_DATASOURCE_URL= with a container-reachable host',
        ).toMatch(
          /-e SPRING_DATASOURCE_URL='?jdbc:mysql:\/\/(?!127\.0\.0\.1|localhost)/,
        );
        // Docker drops a valueless -e whose variable is unset without a
        // warning, so the recipe prose must have the operator export BOTH
        // valueless variables: an instruction naming only the password
        // boots the container with an empty signing key, and the JVM dies
        // at BrokerSecurity's minimum-key guard with the published port
        // refused. The Dockerfile's comment defers to the README's
        // container section rather than repeating the precondition, so
        // the pin is README-only.
        // Docker は変数が未設定の値なし -e を警告なしで捨てるので、手順の文章は運用者に「両方の」値なし変数を
        // export させなければならない: パスワードだけを挙げた指示ではコンテナが空の署名鍵で起動し、JVM は
        // BrokerSecurity の最小鍵長ガードで落ち、公開ポートは接続を拒否する。Dockerfile のコメントは前提条件を
        // 繰り返さず README のコンテナ節に委ねているので、このピンは README だけに適用する。
        if (document === readme) {
          const preceding = document.slice(0, before === -1 ? 0 : before);
          expect(
            preceding,
            'the prose ahead of a documented server wildcard bind must have the operator export both valueless variables',
          ).toMatch(
            /export[\s\S]{0,160}?QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY[\s\S]{0,160}?SPRING_DATASOURCE_PASSWORD/,
          );
        }
      }
    }
  });

  // The jar-selection guard is executable shell, and the text pins above
  // never look inside the loop body: deleting the glob break or forcing the
  // count both left them green. Run the stage's own shell text against
  // fixture target/ populations so the guard's behaviour is pinned, not its
  // spelling.
  // The fixture ends in `cp`, and a Git-Bash-only Windows PATH resolves
  // sh.exe without the coreutils: probe the capability the fixture consumes
  // and skip visibly — an in-body return would record the case as passed for
  // a guard that never ran.
  // jar 選択のガードは実行可能なシェルであり、上のテキストピンはループ本体の中を見ない: グロブの break を消しても、
  // 件数を強制しても、どちらも green のままだった。そこでステージ自身のシェルテキストを、フィクスチャの target/ の
  // 中身（jar の組み合わせ）に対して実行し、ガードの綴りではなく振る舞いを固定する。
  // フィクスチャは `cp` で終わり、Git Bash だけの Windows PATH では coreutils 無しで sh.exe が解決される:
  // フィクスチャが使う能力を事前に調べ、目に見える形でスキップする — 本体内で return すると、実行されなかった
  // ガードに対してそのケースが合格として記録されてしまう。
  // 【補足】it.skipIf(条件) は vitest の機能で、条件が真ならテストを「skipped」として報告する。
  const hasShAndCp =
    spawnSync('sh', ['-c', 'command -v cp >/dev/null 2>&1'], {
      stdio: 'ignore',
    }).status === 0;

  it.skipIf(!hasShAndCp)(
    'fails the image build loudly when the jar selection is ambiguous',
    () => {
      const dockerfile = read('packages/managed-agent-server/Dockerfile');
      const stage = dockerfile.match(
        /cd packages\/managed-agent-server\/server\/target \\[\s\S]*?&& cp "\$main" \/tmp\/qwen-managed-agent-server\.jar/,
      );
      expect(
        stage,
        'the jar-selection RUN stage must be extractable from the Dockerfile',
      ).not.toBeNull();
      const script = stage[0]
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .map((line) => line.trimEnd().replace(/\\$/, ''))
        .join(' ');
      // 【補足】populations は「target/ にある jar の組み合わせ」と期待する終了コード・検出数の表。
      // exec.jar がちょうど 1 つなら成功（status 0。他 classifier の jar は無視）、0 個や 2 個なら
      // 「expected exactly one executable server jar, found N」で失敗（status 1）すること。
      const populations = [
        { jars: [], status: 1, found: 0 },
        { jars: ['qwen-managed-agent-server-1.0.jar'], status: 1, found: 0 },
        { jars: ['qwen-managed-agent-server-1.0-exec.jar'], status: 0 },
        {
          jars: [
            'qwen-managed-agent-server-1.0.jar',
            'qwen-managed-agent-server-1.0-exec.jar',
            'qwen-managed-agent-server-1.0-workspace-bundle.jar',
            'qwen-managed-agent-server-1.0-operator-recovery.jar',
          ],
          status: 0,
        },
        {
          jars: [
            'qwen-managed-agent-server-1.0.jar',
            'qwen-managed-agent-server-1.0-exec.jar',
            'qwen-managed-agent-server-1.0-workspace-bundle.jar',
            'qwen-managed-agent-server-1.0-workspace-migration.jar',
            'qwen-managed-agent-server-1.0-operator-recovery.jar',
          ],
          status: 0,
        },
        {
          jars: [
            'qwen-managed-agent-server-1.0-exec.jar',
            'qwen-managed-agent-server-2.0-exec.jar',
          ],
          status: 1,
          found: 2,
        },
      ];
      for (const { jars, status, found } of populations) {
        const dir = mkdtempSync(join(tmpdir(), 'jar-guard-'));
        try {
          for (const jar of jars) writeFileSync(join(dir, jar), '');
          const fixture = script
            .replace(
              'cd packages/managed-agent-server/server/target',
              `cd '${dir.replaceAll('\\', '/')}'`,
            )
            .replace(
              '/tmp/qwen-managed-agent-server.jar',
              `'${join(dir, 'published.jar').replaceAll('\\', '/')}'`,
            );
          const run = spawnSync('sh', ['-c', fixture], { encoding: 'utf8' });
          expect(run.status, `${jars.length} jars: ${run.stderr}`).toBe(status);
          if (found !== undefined) {
            expect(run.stderr).toContain(
              `expected exactly one executable server jar, found ${found}`,
            );
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );
});
