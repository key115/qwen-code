/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv（JSON Schema バリデーター）は、draft 2020-12 をこの文書化されたエントリポイントから公開している。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS,
  MANAGED_EVENT_ENVELOPE_FORMAT_VERSION,
  MANAGED_EVENT_ENVELOPE_STREAMS,
  MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES,
  MANAGED_PUBLIC_EVENT_KIND_PATTERN,
  isManagedEventEnvelopeRedelivered,
  managedEventEnvelopeFrom,
  managedEventEnvelopeFromPublicEvent,
  managedEventEnvelopeKey,
  parseManagedEventEnvelope,
  parseManagedPublicEventRow,
  type ManagedEventEnvelope,
  type ManagedPublicEventRow,
} from './managed-event-envelope.js';
import {
  MANAGED_SESSION_EVENT_KINDS,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  managedSessionEventsDigest,
  managedSessionJsonDigest,
  parseManagedSessionEvent,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// 【補足】このファイルの役割: managed-event-envelope.ts（セッションのイベントを外部へ配るときの共通の「封筒」
// = ManagedEventEnvelope 形式。テナント・セッション・ストリーム・シーケンス番号で冪等性キーを持つ）の契約テスト。
// 検証データ contracts/managed-event-envelope-v1.fixtures.json と JSON Schema
// contracts/managed-event-envelope-v1.schema.json を共有し、主に次を確認する:
// - フィクスチャがスキーマに適合し、TS 側の定数（イベント種別・ストリーム・上限・禁止フィールド）と一致すること
// - 封筒のパース・重複判定（再配送かどうか）・ジャーナル行 / 公開イベント行からの封筒の導出
// - スキーマでは表現できない規則（UTF-8 バイト長・NFC 正規化・孤立サロゲート）以外でスキーマとの判定が一致すること
// - 「契約だけを宣言し、まだ本番コードからは使わない」ことを、リポジトリ全体の import を AST で走査して保証すること

// 【補足】フィクスチャ JSON の型定義。*Cases はそれぞれ id を持つテストケースの配列
// （封筒単体の妥当性、重複判定、ジャーナル行からの導出、公開イベント行からの導出）。
interface Checked {
  readonly id: string;
}

interface FixtureSuite {
  readonly contract: string;
  readonly contractVersion: 1;
  readonly formatVersion: 1;
  readonly kinds: unknown;
  readonly streams: unknown;
  readonly forbiddenFields: unknown;
  readonly limits: unknown;
  readonly envelope: unknown;
  readonly envelopeCases: ReadonlyArray<
    Checked & { readonly valid: boolean; readonly envelope: unknown }
  >;
  readonly dedupeCases: ReadonlyArray<
    Checked & {
      readonly same: boolean;
      readonly parseable: readonly [boolean, boolean];
      readonly first: unknown;
      readonly second: unknown;
    }
  >;
  readonly fromEventCases: ReadonlyArray<
    Checked & { readonly event: unknown; readonly envelope: unknown }
  >;
  readonly fromPublicEventCases: ReadonlyArray<
    Checked & {
      readonly row: unknown;
      readonly workspaceId: string;
      readonly envelope: unknown;
    }
  >;
}

// 【補足】スキーマの $defs 内の 1 定義のうち、このテストが参照するプロパティだけを型にしたもの。
interface SchemaDefinition {
  readonly required?: readonly string[];
  readonly properties?: Record<string, unknown>;
  readonly additionalProperties?: unknown;
  readonly enum?: unknown;
  readonly maxLength?: number;
  readonly pattern?: string;
}

/**
 * Values the schema accepts although the contract refuses them: JSON Schema
 * cannot state UTF-8 byte limits, NFC normalization or well-formed UTF-16.
 *
 * 日本語
 * スキーマは受け入れるが契約は拒否する値: JSON Schema では UTF-8 のバイト長上限、NFC 正規化、
 * 正しい形の UTF-16（孤立サロゲートを含まないこと）を表現できない。
 */
const BEYOND_SCHEMA = [
  'event-id-lone-surrogate',
  'event-id-not-nfc',
  'event-id-over-512-bytes',
  'session-id-lone-surrogate',
  'session-id-not-nfc',
  'session-id-over-512-bytes',
  'tenant-id-lone-surrogate',
  'tenant-id-not-nfc',
  'tenant-id-over-512-bytes',
  'workspace-id-lone-surrogate',
  'workspace-id-not-nfc',
  'workspace-id-over-512-bytes',
];

// 【補足】ESM には __dirname が無いため、import.meta.url（file:// URL）からこのファイルのディレクトリを求める。
// フィクスチャとスキーマを読み込み、Ajv（strict モード）でスキーマ全体をコンパイルしておく。
const thisDirectory = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      thisDirectory,
      'contracts',
      'managed-event-envelope-v1.fixtures.json',
    ),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(
      thisDirectory,
      'contracts',
      'managed-event-envelope-v1.schema.json',
    ),
    'utf8',
  ),
) as { readonly $id: string; readonly $defs: Record<string, SchemaDefinition> };
const ajv = new Ajv2020({ strict: true });
const validateSuite = ajv.compile(schema);

// 【補足】スキーマ内の envelope 定義（$defs/envelope）だけで値を検証し、受け入れるかどうかを返す。
function schemaAccepts(value: unknown): boolean {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/envelope`);
  if (!validate) {
    throw new Error('The schema has no envelope definition.');
  }
  return validate(value) as boolean;
}

// 【補足】parse が契約エラー（ManagedSessionRecordError）を投げれば true、成功すれば false を返す。
// それ以外の例外（バグによる TypeError など）は握りつぶさず再送出し、テストを失敗させる。
function throwsContractError(parse: () => unknown): boolean {
  try {
    parse();
    return false;
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return true;
    throw error;
  }
}

// 【補足】オブジェクトが入れ子の末端まで凍結（Object.freeze）されているかを再帰的に調べる。
function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return (
    Object.isFrozen(value) &&
    Object.values(value).every((child) => isDeepFrozen(child))
  );
}

// 【補足】リポジトリのルート（packages/core/src/managed-runtime から 4 階層上）と、検査対象モジュールのパス。
// 下の正規表現は、走査対象のソース拡張子・テスト専用ファイル・拡張子の除去に使う。
const repoRoot = path.resolve(thisDirectory, '..', '..', '..', '..');
const moduleFile = path.join(thisDirectory, 'managed-event-envelope.ts');

const SCANNABLE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;
const TEST_ONLY_FILE = /\.test\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;
const SOURCE_SUFFIX = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;

// Static module specifiers of one source file, collected with the
// TypeScript AST — the detection shape of
// scripts/check-tui-dep-direction.mjs — so comments, string literals and
// interpolated templates can neither mask nor fake an import. Import and
// export declarations, dynamic import(), require()-family calls,
// import.meta.resolve(), import-type queries, import-equals and ambient
// module declarations are covered; computed or interpolated specifiers
// have no static name and stay out of reach, as Decision 5 records.
//
// 日本語
// 1 つのソースファイルの静的なモジュール指定子を、TypeScript の AST で集める
// （scripts/check-tui-dep-direction.mjs と同じ検出方式）。そのため、コメント・文字列リテラル・
// 埋め込み式のあるテンプレートが import を隠したり偽装したりすることはできない。import / export 宣言、
// 動的 import()、require() 系の呼び出し、import.meta.resolve()、import 型クエリ、import-equals、
// アンビエントモジュール宣言を対象とする。計算された指定子や埋め込み式を含む指定子は静的な名前を持たないので
// 対象外であり、設計書の決定事項 5 にそのことが記録されている。
function collectModuleSpecifiers(source: string, fileName: string): string[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const specifiers: string[] = [];
  const MODULE_CALLS = new Set([
    'require',
    'require.resolve',
    'module.require',
    'require.main.require',
    'import.meta.resolve',
  ]);
  const literal = (node: ts.Node): string | undefined =>
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      ? node.text
      : undefined;
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined
    ) {
      const specifier = literal(node.moduleSpecifier);
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const specifier = literal(node.moduleReference.expression);
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (
        ts.isLiteralTypeNode(argument) &&
        ts.isStringLiteral(argument.literal)
      ) {
        specifiers.push(argument.literal.text);
      }
    } else if (ts.isModuleDeclaration(node)) {
      const specifier = literal(node.name);
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    } else if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const callee =
        expression.kind === ts.SyntaxKind.ImportKeyword
          ? 'import'
          : ts.isIdentifier(expression)
            ? expression.text
            : ts.isPropertyAccessExpression(expression)
              ? `${expression.expression.getText(sourceFile)}.${expression.name.text}`
              : undefined;
      if (
        callee === 'import' ||
        (callee !== undefined && MODULE_CALLS.has(callee))
      ) {
        const first = node.arguments[0];
        if (first !== undefined) {
          const specifier = literal(first);
          if (specifier !== undefined) {
            specifiers.push(specifier);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

// Whether one static specifier resolves to this module: the package deep
// path through the workspace wildcard exports (dist or src form), or a
// relative specifier from the importing file. A bare import of the package
// root names no module — it can only reach a re-export, one of the blind
// spots Decision 5 names.
//
// 日本語
// 1 つの静的な指定子がこのモジュールを指すかどうか: ワークスペースのワイルドカード exports を通した
// パッケージの深いパス（dist または src 形式）か、import 元ファイルからの相対指定子であれば該当する。
// パッケージルートの素の import はモジュールを名指ししない。それが届くのは再エクスポートだけであり、
// 決定事項 5 が挙げる死角の 1 つである。
function namesEnvelopeModule(specifier: string, fromFile: string): boolean {
  const corePackage = '@qwen-code/qwen-code-core/';
  if (specifier.startsWith(corePackage)) {
    const subpath = specifier
      .slice(corePackage.length)
      .replace(/^(?:dist|src)\//, '')
      .replace(SOURCE_SUFFIX, '');
    return subpath === 'managed-runtime/managed-event-envelope';
  }
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const resolved = path
      .resolve(path.dirname(fromFile), specifier)
      .replace(SOURCE_SUFFIX, '');
    return resolved === moduleFile.replace(SOURCE_SUFFIX, '');
  }
  return false;
}

// Production files importing the envelope module anywhere under the given
// roots. node_modules/ and dist/ stay skipped by rule — a built tree's
// dist/ holds this module's own compiled copy, which names it for real —
// symlinks are never followed, and test files are not production
// consumers. Any specifier naming this module must carry its name, so only
// files containing the raw substring pay for the AST parse; the substring
// never accuses, the AST does.
//
// 日本語
// 指定されたルート配下で、この封筒モジュールを import している本番ファイルを探す。node_modules/ と dist/ は
// 規則として飛ばす（ビルド済みツリーの dist/ には、このモジュール自身のコンパイル済みコピーがあり、本当に名指ししているため）。
// シンボリックリンクはたどらず、テストファイルは本番の利用者ではない。このモジュールを指す指定子は必ずその名前を含むので、
// 生の部分文字列を含むファイルだけが AST 解析のコストを払う。部分文字列で有罪にすることはなく、判定するのは AST である。
function findEnvelopeConsumers(roots: readonly string[]): string[] {
  const consumers: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') {
          walk(full);
        }
        continue;
      }
      if (!SCANNABLE_FILE.test(entry.name) || TEST_ONLY_FILE.test(entry.name)) {
        continue;
      }
      const content = fs.readFileSync(full, 'utf8');
      if (!content.includes('managed-event-envelope')) {
        continue;
      }
      const specifiers = collectModuleSpecifiers(content, full);
      if (
        specifiers.some((specifier) => namesEnvelopeModule(specifier, full))
      ) {
        consumers.push(path.relative(repoRoot, full));
      }
    }
  };
  for (const root of roots) {
    walk(root);
  }

  return consumers.sort();
}

// Every workspace package's scannable root: its src/ when it has one, the
// package tree itself when it does not (that is what covers
// packages/web-shell/client), plus the repo-root code directories that are
// not workspaces at all but resolve the same deep imports. A workspace
// that disappears lands in missing so the gate fails loudly rather than
// shrinking its scan.
//
// 日本語
// 各ワークスペースパッケージの走査ルート: src/ があればそれ、無ければパッケージのツリー自体
// （packages/web-shell/client はこれで対象になる）。さらに、ワークスペースではないが同じ深い import を解決できる
// リポジトリ直下のコードディレクトリも加える。ワークスペースが消えた場合は missing に入れ、
// 走査範囲が黙って縮むのではなく、ゲートが大きな音を立てて失敗するようにする。
// 【補足】package.json の workspaces で '!' 始まりは除外、'/*' 終わりはその直下の各パッケージに展開する。
function workspaceSourceRoots(): { roots: string[]; missing: string[] } {
  const { workspaces = [] } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as { readonly workspaces?: readonly string[] };
  const excluded = new Set(
    workspaces
      .filter((workspace) => workspace.startsWith('!'))
      .map((workspace) => workspace.slice(1)),
  );
  const missing: string[] = [];
  const packageDirs: string[] = [];
  for (const workspace of workspaces) {
    if (workspace.startsWith('!')) {
      continue;
    }
    if (workspace.endsWith('/*')) {
      const parent = workspace.slice(0, -2);
      if (!fs.existsSync(path.join(repoRoot, parent))) {
        missing.push(parent);
        continue;
      }
      for (const child of fs.readdirSync(path.join(repoRoot, parent), {
        withFileTypes: true,
      })) {
        const relative = `${parent}/${child.name}`;
        if (!child.isDirectory() || excluded.has(relative)) {
          continue;
        }
        // Only real packages count; containers such as packages/channels
        // contribute their member workspaces through their own entries.
        // 本物のパッケージ（package.json を持つもの）だけを数える。packages/channels のような入れ物は、
        // そのメンバーのワークスペースを自身のエントリ経由で提供する。
        if (fs.existsSync(path.join(repoRoot, relative, 'package.json'))) {
          packageDirs.push(relative);
        }
      }
      continue;
    }
    if (!fs.existsSync(path.join(repoRoot, workspace))) {
      missing.push(workspace);
      continue;
    }
    packageDirs.push(workspace);
  }
  const roots = packageDirs.map((relative) => {
    const absolute = path.join(repoRoot, relative);
    const sourceRoot = path.join(absolute, 'src');
    return fs.existsSync(sourceRoot) ? sourceRoot : absolute;
  });
  for (const extra of ['scripts', 'integration-tests']) {
    const absolute = path.join(repoRoot, extra);
    if (fs.existsSync(absolute)) {
      roots.push(absolute);
    } else {
      missing.push(extra);
    }
  }
  return { roots, missing };
}

describe('Managed event envelope contract', () => {
  // 【補足】フィクスチャ全体が共有スキーマに適合し、代表の封筒がそのままパースできることを確認する。
  it('validates the shared fixtures against the shared schema', () => {
    expect(validateSuite(fixtures)).toBe(true);
    expect(validateSuite.errors).toBeNull();
    expect(parseManagedEventEnvelope(fixtures.envelope)).toStrictEqual(
      fixtures.envelope,
    );
  });

  // 【補足】スキーマ内のレコード定義がすべて「閉じている」（additionalProperties: false で、
  // 全プロパティが required）ことを確認する。開いた定義があると未知のフィールドや欠落を見逃すため。
  it('closes every record definition of the schema', () => {
    const open = Object.entries(schema.$defs)
      .filter(
        ([, definition]) =>
          definition.properties !== undefined &&
          (definition.additionalProperties !== false ||
            Object.keys(definition.properties).some(
              (key) => !definition.required?.includes(key),
            )),
      )
      .map(([name]) => name);

    expect(open).toEqual([]);
  });

  // 【補足】フィクスチャ・スキーマ内の契約名・バージョン・イベント種別・ストリーム・上限値・禁止フィールドが、
  // TS 側の定数と完全に一致することを固定する（片方だけ変更されたら失敗する）。
  it('pins the contract pin values to the committed record vocabulary', () => {
    expect(fixtures.contract).toBe('managed-event-envelope/1');
    expect(fixtures.contractVersion).toBe(1);
    expect(fixtures.formatVersion).toBe(MANAGED_EVENT_ENVELOPE_FORMAT_VERSION);
    expect(fixtures.kinds).toStrictEqual([...MANAGED_SESSION_EVENT_KINDS]);
    expect(schema.$defs['journalKind'].enum).toStrictEqual([
      ...MANAGED_SESSION_EVENT_KINDS,
    ]);
    expect(schema.$defs['publicKind'].maxLength).toBe(
      MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES,
    );
    expect(new RegExp(schema.$defs['publicKind'].pattern ?? '').source).toBe(
      MANAGED_PUBLIC_EVENT_KIND_PATTERN.source,
    );
    expect(fixtures.streams).toStrictEqual([...MANAGED_EVENT_ENVELOPE_STREAMS]);
    expect(
      (schema.$defs['envelope'].properties?.['stream'] as { enum: unknown })
        .enum,
    ).toStrictEqual([...MANAGED_EVENT_ENVELOPE_STREAMS]);
    expect((schema.$defs['stableId'] as { maxLength: number }).maxLength).toBe(
      MANAGED_SESSION_LIMITS.maxIdBytes,
    );
    expect(
      (
        schema.$defs['envelope'].properties?.['occurredAt'] as {
          maximum: number;
        }
      ).maximum,
    ).toBe(MANAGED_SESSION_LIMITS.maxTimeMs);
    expect(fixtures.forbiddenFields).toStrictEqual([
      ...MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS,
    ]);
    expect(fixtures.limits).toStrictEqual({
      maxIdBytes: MANAGED_SESSION_LIMITS.maxIdBytes,
      maxJsonDepth: MANAGED_SESSION_LIMITS.maxJsonDepth,
      maxPublicKindBytes: MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES,
      maxTimeMs: MANAGED_SESSION_LIMITS.maxTimeMs,
    });
  });

  // 【補足】各ケース一覧の中でケース ID が重複していないこと（重複があると it.each のテスト名が衝突し、取り違えの原因になる）。
  it('uses each case id once in each list', () => {
    for (const list of [
      fixtures.envelopeCases,
      fixtures.dedupeCases,
      fixtures.fromEventCases,
      fixtures.fromPublicEventCases,
    ]) {
      const ids = list.map((fixture) => fixture.id);

      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // 【補足】ジャーナルの全イベント種別について、少なくとも 1 つ有効な封筒のケースが存在することを確認する（網羅性）。
  it('commits one valid envelope for every event kind of the record', () => {
    const validKinds = new Set(
      fixtures.envelopeCases
        .filter(
          (fixture) =>
            fixture.valid &&
            (fixture.envelope as ManagedEventEnvelope).stream ===
              'authoritative_journal',
        )
        .map(
          (fixture) =>
            (fixture.envelope as ManagedEventEnvelope).kind as string,
        ),
    );

    expect(validKinds).toEqual(new Set(MANAGED_SESSION_EVENT_KINDS));
  });

  // The second stream makes the key's `stream` term load-bearing: the same
  // tenant, Session and sequence on the two streams name two facts.
  // 2 つ目のストリームがあることで、キーの `stream` 項が意味を持つ: 同じテナント・セッション・シーケンスでも、
  // ストリームが異なれば 2 つの別の事実を指す。
  // 【補足】全ストリームに有効な封筒があり、「同じシーケンス・別ストリーム」のケースが別物（same: false）と判定され、
  // そのキーの差が stream だけであることを確認する。
  it('pins a valid envelope and a discriminating dedupe row for every stream', () => {
    const validStreams = new Set(
      fixtures.envelopeCases
        .filter((fixture) => fixture.valid)
        .map((fixture) => (fixture.envelope as ManagedEventEnvelope).stream),
    );
    const discriminating = fixtures.dedupeCases.find(
      (fixture) => fixture.id === 'same-sequence-different-stream',
    );

    expect(validStreams).toEqual(new Set(MANAGED_EVENT_ENVELOPE_STREAMS));
    expect(discriminating?.same).toBe(false);
    expect(discriminating?.parseable).toEqual([true, true]);
    const [first, second] = [
      parseManagedEventEnvelope(discriminating?.first),
      parseManagedEventEnvelope(discriminating?.second),
    ];
    expect(first.stream).not.toBe(second.stream);
    expect({
      ...managedEventEnvelopeKey(first),
      stream: second.stream,
    }).toEqual(managedEventEnvelopeKey(second));
  });

  // 【補足】封筒の単体ケース: 有効ならパース結果が入力と厳密に等しく深く凍結されていること、
  // 無効なら契約エラーになること。
  it.each(fixtures.envelopeCases)('parses the $id envelope', (fixture) => {
    if (fixture.valid) {
      const parsed = parseManagedEventEnvelope(fixture.envelope);

      expect(parsed).toStrictEqual(fixture.envelope);
      expect(isDeepFrozen(parsed)).toBe(true);
    } else {
      expect(
        throwsContractError(() => parseManagedEventEnvelope(fixture.envelope)),
      ).toBe(true);
    }
  });

  // 【補足】禁止フィールド（absolutePath・pid・runtimeEndpoint・secretHandle など、実行環境の内部情報や秘密）を足すと、
  // そのフィールド名を含む契約エラーで拒否されることを確認する（漏洩防止）。
  it('names each forbidden field when refusing it', () => {
    for (const field of MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS) {
      const leak = { ...(fixtures.envelope as object), [field]: 'leaked' };

      expect(() => parseManagedEventEnvelope(leak)).toThrow(
        new RegExp(`forbidden field "${field}"`),
      );
      expect(throwsContractError(() => parseManagedEventEnvelope(leak))).toBe(
        true,
      );
    }
  });

  // 【補足】すべての禁止フィールドについて、それを含む無効ケースがフィクスチャに存在すること（Java 側でも検証されるように）。
  it('pins a fixture case for every forbidden field', () => {
    const uncovered = MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS.filter(
      (field) =>
        !fixtures.envelopeCases.some(
          (fixture) =>
            typeof fixture.envelope === 'object' &&
            fixture.envelope !== null &&
            Object.hasOwn(fixture.envelope as Record<string, unknown>, field) &&
            !fixture.valid,
        ),
    );

    expect(uncovered).toEqual([]);
  });

  // The *-missing family is the corpus's per-field statement of
  // requiredness: every member varies the canonical envelope by exactly one
  // omitted key, so a sweep that skips a row cannot go unnoticed.
  //
  // 日本語
  // *-missing 系のケース群は、フィールドごとの必須性をコーパスとして表明したものである。各メンバーは
  // 正準の封筒からちょうど 1 つのキーを省いたものなので、ある行を飛ばす一括処理があっても見逃されない。
  it('omits exactly one key in each *-missing envelope case', () => {
    const canonicalKeyCount = Object.keys(fixtures.envelope as object).length;
    const offenders = fixtures.envelopeCases
      .filter((fixture) => fixture.id.endsWith('-missing'))
      .filter(
        (fixture) =>
          typeof fixture.envelope !== 'object' ||
          fixture.envelope === null ||
          canonicalKeyCount - Object.keys(fixture.envelope as object).length !==
            1,
      )
      .map((fixture) => fixture.id);

    expect(offenders).toEqual([]);
  });

  // 【補足】重複判定ケース: 2 つの封筒が同じイベントの再配送（redelivery）かどうかを、厳密なキー比較で判定する。
  it.each(fixtures.dedupeCases)(
    'compares the $id redelivery by exact key',
    ({ first, second, same, parseable }) => {
      // A `same: false` verdict must come from the declared reason: an
      // operand that silently degrades from parseable against its row's
      // declaration would keep the comparison green while the row stops
      // comparing two envelopes at all.
      //
      // 日本語
      // `same: false` という判定は、宣言された理由から生じなければならない。オペランドが行の宣言に反して
      // 黙ってパース不能に劣化すると、比較は通り続けるのに、その行は 2 つの封筒を比べることを完全にやめてしまう。
      // 【補足】そのため、まず各オペランドのパース可否が宣言（parseable）どおりかを確認してから、
      // 再配送判定が両方向（first, second / second, first）で same と一致することを確かめる。
      expect([
        !throwsContractError(() => parseManagedEventEnvelope(first)),
        !throwsContractError(() => parseManagedEventEnvelope(second)),
      ]).toEqual([...parseable]);
      expect(isManagedEventEnvelopeRedelivered(first, second)).toBe(same);
      expect(isManagedEventEnvelopeRedelivered(second, first)).toBe(same);
    },
  );

  // Written from the fixture literals, never recomputed from the parsed
  // envelope — a recomputed expectation is self-referential exactly the way
  // an unpinned key would be.
  //
  // 日本語
  // 期待値はフィクスチャのリテラルから書き、パースした封筒から再計算することはしない。再計算した期待値は、
  // 固定されていないキーと全く同じように自己参照的になってしまう。
  // 【補足】冪等性キーは (tenantId, sessionId, stream, sequence) の 4 項目。
  it('derives the idempotence key from the parsed envelope', () => {
    const parsed = parseManagedEventEnvelope(fixtures.envelope);

    expect(managedEventEnvelopeKey(parsed)).toStrictEqual({
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      stream: 'authoritative_journal',
      sequence: 42,
    });
  });

  // 【補足】コミット済みのジャーナルイベント行から封筒を導出し、期待値と一致すること、payloadRef のダイジェストが
  // そのイベントのダイジェストであること、結果が深く凍結されていることを確認する。
  it.each(fixtures.fromEventCases)(
    'derives the $id envelope from the committed row',
    (fixture) => {
      const event = parseManagedSessionEvent(fixture.event);
      const derived = managedEventEnvelopeFrom(event);

      expect(derived).toStrictEqual(fixture.envelope);
      expect(derived.payloadRef.digest).toBe(
        managedSessionEventsDigest([event]),
      );
      expect(isDeepFrozen(derived)).toBe(true);
    },
  );

  // Written from the fixture literals (the digests were recomputed outside
  // this module), never recomputed from the derived envelope.
  // 日本語: 期待値はフィクスチャのリテラルから書く（ダイジェストはこのモジュールの外で計算されたもの）。
  // 導出した封筒から再計算することはしない。
  // 【補足】公開イベント行（public_event ストリーム）から封筒を導出する場合の検証。ワークスペース ID は呼び出し側が渡す。
  it.each(fixtures.fromPublicEventCases)(
    'derives the $id envelope from the committed public row',
    (fixture) => {
      const row = parseManagedPublicEventRow(fixture.row);
      const derived = managedEventEnvelopeFromPublicEvent(
        row,
        fixture.workspaceId,
      );

      expect(derived).toStrictEqual(fixture.envelope);
      expect(derived.payloadRef.digest).toBe(managedSessionJsonDigest([row]));
      expect(isDeepFrozen(derived)).toBe(true);
    },
  );

  // 【補足】封筒で表現できない公開イベント行（余分なキー、欠落、0 や小数のシーケンス、型違い、大文字の種別、
  // 空の ID、制御文字、非有限数、負の時刻）はすべて拒否され、空のワークスペース ID での導出も拒否されることを確認する。
  it('refuses a public row an envelope cannot name', () => {
    const row = fixtures.fromPublicEventCases[0].row as Record<string, unknown>;
    const variants: ReadonlyArray<readonly [string, unknown]> = [
      ['extra key', { ...row, itemId: 'item-1' }],
      [
        'missing turnId',
        Object.fromEntries(
          Object.entries(row).filter(([key]) => key !== 'turnId'),
        ),
      ],
      ['sequence zero', { ...row, sequence: 0 }],
      ['fractional sequence', { ...row, sequence: 1.5 }],
      ['terminal not boolean', { ...row, terminal: 'false' }],
      ['uppercase type', { ...row, type: 'Turn.accepted' }],
      ['empty turnId', { ...row, turnId: '' }],
      ['control eventId', { ...row, eventId: 'evt\u0007' }],
      ['non-finite data', { ...row, data: { ratio: Number.NaN } }],
      ['negative createdAt', { ...row, createdAt: -1 }],
    ];
    const accepted = variants
      .filter(
        ([, variant]) =>
          !throwsContractError(() => parseManagedPublicEventRow(variant)),
      )
      .map(([label]) => label);

    expect(accepted).toEqual([]);
    const parsed: ManagedPublicEventRow = parseManagedPublicEventRow(row);
    expect(() => managedEventEnvelopeFromPublicEvent(parsed, '')).toThrow(
      /envelope\.workspaceId must be a non-empty string/,
    );
  });

  // The derivation digests `[row]`, so `data` sits two levels down: a chain
  // of maxJsonDepth - 1 objects is the deepest it accepts. The row parse
  // must draw the same line, or it would accept a row no envelope can name;
  // the Java mirror builds the same rows from the same fixture limit.
  //
  // 日本語
  // 導出は `[row]` のダイジェストを取るので、`data` は 2 階層下に位置する: maxJsonDepth - 1 個のオブジェクトの
  // 連鎖が受け入れられる最深である。行のパースも同じ線を引かなければならず、そうでないと
  // どの封筒も名指しできない行を受け入れてしまう。Java 側のミラーも同じフィクスチャの上限から同じ行を組み立てる。
  it('refuses data too deep to digest in the parse and the derivation alike', () => {
    const limits = fixtures.limits as { readonly maxJsonDepth: number };
    const nested = (objects: number): ManagedSessionJsonValue => {
      let value: ManagedSessionJsonValue = {};
      for (let level = 1; level < objects; level++) value = { a: value };
      return value;
    };
    const row = (objects: number) => ({
      ...(fixtures.fromPublicEventCases[0].row as object),
      data: nested(objects),
    });
    const deepest = row(limits.maxJsonDepth - 1);
    const tooDeep = row(limits.maxJsonDepth);

    expect(
      managedEventEnvelopeFromPublicEvent(
        parseManagedPublicEventRow(deepest),
        'workspace-1',
      ).stream,
    ).toBe('public_event');
    expect(throwsContractError(() => parseManagedPublicEventRow(tooDeep))).toBe(
      true,
    );
  });

  // 【補足】スキーマとモジュールの判定が、スキーマで表現できない規則（BEYOND_SCHEMA のケース）以外で一致することを確認する。
  // モジュールが受け入れるのにスキーマが拒否するケースは、スキーマ側の誤りなので 0 件でなければならない。
  it('agrees with the schema except where the schema cannot state a rule', () => {
    // A case the module accepts and the schema refuses would put the
    // schema in the wrong.
    // モジュールが受け入れスキーマが拒否するケースは、スキーマの誤りを意味する。
    const acceptedButSchemaInvalid: string[] = [];
    const disagreements = fixtures.envelopeCases
      .filter((fixture) => {
        const schemaValid = schemaAccepts(fixture.envelope);
        if (fixture.valid && !schemaValid) {
          acceptedButSchemaInvalid.push(fixture.id);
        }
        return schemaValid !== fixture.valid;
      })
      .map((fixture) => fixture.id)
      .sort();

    expect(acceptedButSchemaInvalid).toEqual([]);
    expect(disagreements).toEqual(BEYOND_SCHEMA);
  });

  // 【補足】プロトタイプ経由で継承したプロパティを持つオブジェクトや、プロパティを付けた関数は、
  // 見た目のキーが同じでも「プレーンな JSON オブジェクトではない」として拒否する。
  it('refuses objects that are not plain JSON objects', () => {
    const inherited = Object.assign(
      Object.create({ inherited: true }) as object,
      fixtures.envelope,
    );
    const callable = Object.assign(() => undefined, fixtures.envelope);

    expect(
      throwsContractError(() => parseManagedEventEnvelope(inherited)),
    ).toBe(true);
    expect(throwsContractError(() => parseManagedEventEnvelope(callable))).toBe(
      true,
    );
    expect(() => parseManagedEventEnvelope(inherited)).toThrow(
      /^envelope must be a plain JSON object\.$/,
    );
    expect(() => parseManagedEventEnvelope(callable)).toThrow(
      /^envelope must be a plain JSON object\.$/,
    );
  });

  // 【補足】リポジトリ全体を走査し、この封筒モジュールを import する本番ファイルが 1 つも無いことを確認する。
  // 走査対象が消えていない（missing が空）ことも同時に確認し、走査範囲が黙って縮むのを防ぐ。
  it('declares the contract without enabling any consumer', () => {
    // The house enablement pattern gates on a registry (e.g. the enabled
    // domain list); this contract adds no registry entry, so its non-
    // enablement is structural: no production file may import it. The scan
    // covers every workspace package (its src/, or the package tree when it
    // has none — that is what covers packages/web-shell/client) plus the
    // root-level scripts/ and integration-tests/ trees, because the
    // wildcard exports of @qwen-code/qwen-code-core make this module
    // deep-importable from any of them. Its named blind spots are
    // re-exports, computed or interpolated specifiers, symlinks and
    // languages outside the scanned extension set — Decision 5 of the
    // design doc lists them rather than implying them.
    //
    // 日本語
    // このリポジトリでの有効化の流儀は、レジストリ（例: 有効なドメインの一覧）でゲートすることである。この契約は
    // レジストリに項目を追加しないので、「有効化されていないこと」は構造的に保証する: どの本番ファイルもこれを
    // import してはならない。@qwen-code/qwen-code-core のワイルドカード exports によって、このモジュールは
    // どこからでも深い import ができるため、走査対象はすべてのワークスペースパッケージ（その src/、無ければパッケージの
    // ツリー。packages/web-shell/client はこれで対象になる）と、ルート直下の scripts/ と integration-tests/ である。
    // 既知の死角は、再エクスポート、計算された指定子や埋め込み式を含む指定子、シンボリックリンク、
    // 走査対象の拡張子以外の言語であり、設計書の決定事項 5 がそれらを暗に示すのではなく明示的に列挙している。
    const { roots, missing } = workspaceSourceRoots();

    expect(missing).toEqual([]);
    expect(roots.length).toBeGreaterThan(0);
    expect(findEnvelopeConsumers(roots)).toEqual([]);
  });

  // 【補足】上の走査ロジック自体のテスト: 一時ディレクトリに「静的 import・動的 import・require で本当に使うファイル」と
  // 「コメント・文字列・テンプレートで名前に触れるだけのファイル」「テストファイル」を置き、
  // 前者 3 つだけが利用者として検出されることを確認する（偽陰性・偽陽性の両方を防ぐ）。
  it('names a planted consumer and exonerates prose mentions', () => {
    const deepSpecifier =
      '@qwen-code/qwen-code-core/managed-runtime/managed-event-envelope.js';
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'envelope-gate-'));
    try {
      fs.writeFileSync(
        path.join(tree, 'consumer.ts'),
        `import { parseManagedEventEnvelope } from '${deepSpecifier}';\nvoid parseManagedEventEnvelope;\n`,
      );
      fs.writeFileSync(
        path.join(tree, 'dynamic.mjs'),
        `const envelope = await import('${deepSpecifier}');\nvoid envelope;\n`,
      );
      fs.writeFileSync(
        path.join(tree, 'require-probe.cjs'),
        `const envelope = require('${deepSpecifier}');\nvoid envelope;\n`,
      );
      // A comment, a plain string literal and an interpolated template all
      // name the module without importing it; none may be accused.
      // コメント、普通の文字列リテラル、埋め込み式のあるテンプレートは、どれも import せずにモジュール名に触れるだけなので、
      // どれも有罪にしてはならない。
      fs.writeFileSync(
        path.join(tree, 'prose.ts'),
        [
          '// references managed-event-envelope in a comment',
          "const name = 'managed-event-envelope';",
          'const specifier = `@qwen-code/qwen-code-core/${name}`;',
          'void specifier;',
          '',
        ].join('\n'),
      );
      // Test-only files are not production consumers.
      // テスト専用ファイルは本番の利用者ではない。
      fs.writeFileSync(
        path.join(tree, 'consumer.test.ts'),
        `import { parseManagedEventEnvelope } from '${deepSpecifier}';\nvoid parseManagedEventEnvelope;\n`,
      );

      expect(
        findEnvelopeConsumers([tree]).map((entry) => path.basename(entry)),
      ).toEqual(['consumer.ts', 'dynamic.mjs', 'require-probe.cjs']);
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });
});
