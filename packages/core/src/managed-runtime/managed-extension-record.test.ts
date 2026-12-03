/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-extension-record.ts（拡張レコードの構成要素＝操作許可
// OperationGrant、定義ピン DefinitionPin、実行状態 ExtensionRun、モニター実行 MonitorRun の
// パーサーと状態遷移判定）の契約テスト。Java 側と共有する 2 つの契約ファイルを使う:
// - contracts/managed-extension-record-v1.fixtures.json: 正常/異常ケースと期待結果
// - contracts/managed-extension-record-v1.schema.json: 同じ形式の JSON Schema（draft 2020-12）
// TypeScript 実装・JSON Schema・フィクスチャの 3 者が一致すること、そして JSON Schema では
// 表現できない規則（UTF-8 バイト長、NFC 正規化など）だけが差分として残ることを確認する。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv は draft 2020-12 をこの文書化されたエントリポイントで公開している。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_EXTENSION_DELIVERY_TARGETS,
  MANAGED_EXTENSION_MONITOR_STOP_REASONS,
  MANAGED_EXTENSION_REASONS,
  MANAGED_EXTENSION_RECORD_KINDS,
  MANAGED_EXTENSION_RECORD_LIMITS,
  MANAGED_EXTENSION_STATE_LINES,
  isDefinitionPinConsistent,
  isExtensionRunSuccessor,
  isExtensionTransitionAllowed,
  isMonitorRunSuccessor,
  isOperationGrantSuccessor,
  parseDefinitionPin,
  parseExtensionRun,
  parseMonitorRun,
  parseOperationGrant,
  type ExtensionStateLine,
} from './managed-extension-record.js';
import {
  MANAGED_SESSION_DOMAINS,
  MANAGED_SESSION_ENABLED_DOMAINS,
  ManagedSessionRecordError,
  assertManagedSessionDomainEnabled,
} from './managed-session-records.js';

// 【補足】フィクスチャの型定義。Checked は「ケース ID + 期待される妥当性」、Pair は
// 状態遷移ケース（previous → next が valid か）。`&` は交差型で、両方のプロパティを併せ持つ型を作る
// （Java のインターフェース多重継承に近い）。
interface Checked {
  readonly id: string;
  readonly valid: boolean;
}

type Pair = Checked & { readonly previous: unknown; readonly next: unknown };

interface FixtureSuite {
  readonly contractVersion: 1;
  readonly domains: unknown;
  readonly limits: unknown;
  readonly kinds: unknown;
  readonly stateLines: Record<
    ExtensionStateLine,
    {
      readonly states: readonly string[];
      readonly transitions: Record<string, readonly string[]>;
    }
  >;
  readonly deliveryTargets: unknown;
  readonly reasons: unknown;
  readonly monitorStopReasons: unknown;
  readonly grant: Record<string, unknown>;
  readonly definitionPin: unknown;
  readonly run: unknown;
  readonly monitorRun: Record<string, unknown>;
  readonly grantCases: ReadonlyArray<Checked & { readonly grant: unknown }>;
  readonly grantSuccessorCases: readonly Pair[];
  readonly pinCases: ReadonlyArray<Checked & { readonly pin: unknown }>;
  readonly pinConsistencyCases: ReadonlyArray<
    Checked & { readonly first: unknown; readonly second: unknown }
  >;
  readonly runCases: ReadonlyArray<Checked & { readonly run: unknown }>;
  readonly runSuccessorCases: readonly Pair[];
  readonly monitorRunCases: ReadonlyArray<
    Checked & { readonly monitorRun: unknown }
  >;
  readonly monitorRunSuccessorCases: readonly Pair[];
}

interface SchemaDefinition {
  readonly required?: readonly string[];
  readonly properties?: Record<string, unknown>;
  readonly additionalProperties?: unknown;
}

/**
 * Fixture cases that the schema accepts although the contract refuses them.
 * JSON Schema cannot state UTF-8 byte limits, NFC, well-formed UTF-16, the
 * 2^63-1 bound readably, a kind derived from another field, or a bound that
 * depends on another field.
 *
 * 日本語
 * スキーマは受け入れるが、契約（実装）としては拒否するフィクスチャケースの一覧。
 * JSON Schema では、UTF-8 のバイト数上限、NFC 正規化、正しい UTF-16（孤立サロゲートの禁止）、
 * 2^63-1 という上限の読みやすい表現、他フィールドから導かれる kind、他フィールドに依存する上限を
 * 記述できないため、これらのケースだけは「スキーマと実装が食い違う」ことが想定どおりとなる。
 */
const BEYOND_SCHEMA = {
  grant: [
    'generation-past-int64',
    'operation-id-high-surrogate-followed-by-a',
    'operation-id-lone-low-surrogate',
    'operation-id-lone-surrogate',
    'operation-id-not-nfc',
    'operation-id-over-512-bytes',
    'operation-id-two-byte-over-512-bytes',
    'owner-id-lone-surrogate',
    'owner-id-not-nfc',
    'owner-id-over-512-bytes',
    'owner-id-two-byte-over-512-bytes',
    'scope-record-of-another-domain',
    'tenant-id-lone-surrogate',
    'tenant-id-not-nfc',
    'tenant-id-over-512-bytes',
    'tenant-id-two-byte-over-512-bytes',
  ],
  pin: [
    'definition-id-lone-surrogate',
    'definition-id-not-nfc',
    'definition-id-over-512-bytes',
    'definition-id-two-byte-over-512-bytes',
  ],
  run: [
    'delivery-id-lone-surrogate',
    'delivery-id-not-nfc',
    'delivery-id-over-512-bytes',
    'delivery-id-two-byte-over-512-bytes',
    'dispatch-id-lone-surrogate',
    'dispatch-id-not-nfc',
    'dispatch-id-over-512-bytes',
    'dispatch-id-two-byte-over-512-bytes',
    'effect-id-lone-surrogate',
    'effect-id-not-nfc',
    'effect-id-over-512-bytes',
    'effect-id-two-byte-over-512-bytes',
    'execution-call-id-lone-surrogate',
    'execution-call-id-not-nfc',
    'execution-call-id-over-512-bytes',
    'execution-call-id-two-byte-over-512-bytes',
    'runtime-binding-id-lone-surrogate',
    'runtime-binding-id-not-nfc',
    'runtime-binding-id-over-512-bytes',
    'runtime-binding-id-two-byte-over-512-bytes',
  ],
  monitorRun: [
    'max-events-short',
    'monitor-id-lone-surrogate',
    'monitor-id-not-nfc',
    'monitor-id-over-512-bytes',
    'monitor-id-two-byte-over-512-bytes',
    'notified-past-observations',
    'observations-past-max-events',
    'owner-scope-id-lone-surrogate',
    'owner-scope-id-not-nfc',
    'owner-scope-id-over-512-bytes',
    'owner-scope-id-two-byte-over-512-bytes',
  ],
};

// 【補足】契約ファイルを読み込み、Ajv（JSON Schema バリデーター）でスキーマをコンパイルする。
// strict: true はスキーマ自体の曖昧な記述もエラーにするモード。validateSuite はフィクスチャ全体の検証関数。
const contractDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'contracts',
);
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-extension-record-v1.fixtures.json'),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-extension-record-v1.schema.json'),
    'utf8',
  ),
) as { readonly $id: string; readonly $defs: Record<string, SchemaDefinition> };
const ajv = new Ajv2020({ strict: true });
const validateSuite = ajv.compile(schema);

// 【補足】スキーマ内の個別定義（$defs/<definition>）で値を検証するヘルパー。
function schemaAccepts(definition: string, value: unknown): boolean {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  if (!validate) {
    throw new Error(`The schema has no ${definition} definition.`);
  }
  return validate(value) as boolean;
}

// 【補足】パースが「契約違反エラー（ManagedSessionRecordError）」で失敗したかを判定する。
// それ以外の例外（TypeError などの実装バグ）は握りつぶさず再送出して、テストを失敗させる。
function throwsContractError(parse: () => unknown): boolean {
  try {
    parse();
    return false;
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return true;
    throw error;
  }
}

// 【補足】オブジェクトが入れ子の末端まで再帰的に凍結（Object.freeze）されているかを判定する。
function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return (
    Object.isFrozen(value) &&
    Object.values(value).every((child) => isDeepFrozen(child))
  );
}

// 【補足】フィクスチャの valid に応じた共通アサーション。
// valid=true: パース結果が入力と厳密に等しく、深く凍結されていること。
// valid=false: 契約違反エラーで拒否されること。
function expectParsed(
  parse: (value: unknown) => unknown,
  fixture: Checked,
  value: unknown,
): void {
  if (fixture.valid) {
    const parsed = parse(value);

    expect(parsed).toStrictEqual(value);
    expect(isDeepFrozen(parsed)).toBe(true);
  } else {
    expect(throwsContractError(() => parse(value))).toBe(true);
  }
}

describe('Managed extension record contract', () => {
  // 【補足】共有フィクスチャ全体が共有スキーマに適合することを検証する（契約ファイル同士の整合性）。
  it('validates the shared fixtures against the shared schema', () => {
    expect(validateSuite(fixtures)).toBe(true);
    expect(validateSuite.errors).toBeNull();
  });

  // 【補足】スキーマ内のすべてのレコード定義が「閉じている」こと、つまり
  // additionalProperties: false で未知のキーを禁止し、かつ全プロパティが required であることを検証する。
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

  // 【補足】実装側の定数（ドメイン一覧、上限値、kind、状態ライン、配信ターゲット、理由コード）が
  // フィクスチャと完全一致することを検証する。JSON.parse(JSON.stringify(...)) は
  // 凍結オブジェクトなどを素の JSON 値へ変換して比較するための手法。
  it('pins the domains, limits, kinds, state lines and reasons', () => {
    expect(fixtures.contractVersion).toBe(1);
    expect(fixtures.domains).toStrictEqual([...MANAGED_SESSION_DOMAINS]);
    expect(fixtures.limits).toStrictEqual({
      ...MANAGED_EXTENSION_RECORD_LIMITS,
    });
    expect(fixtures.kinds).toStrictEqual({ ...MANAGED_EXTENSION_RECORD_KINDS });
    expect(fixtures.stateLines).toStrictEqual(
      JSON.parse(JSON.stringify(MANAGED_EXTENSION_STATE_LINES)),
    );
    expect(fixtures.deliveryTargets).toStrictEqual(
      JSON.parse(JSON.stringify(MANAGED_EXTENSION_DELIVERY_TARGETS)),
    );
    expect(fixtures.reasons).toStrictEqual(
      JSON.parse(JSON.stringify(MANAGED_EXTENSION_REASONS)),
    );
    expect(fixtures.monitorStopReasons).toStrictEqual(
      JSON.parse(JSON.stringify(MANAGED_EXTENSION_MONITOR_STOP_REASONS)),
    );
  });

  // 【補足】monitor_run ドメインが登録済みかつ有効化されており、送信時のドメイン有効チェックを通ることを検証する。
  it('registers monitor_run and enables it for submission', () => {
    // H3's enablement (#13856) lifted the gate after the physical pass.
    // H3 の有効化（#13856）により、物理パスの後でゲートが解除された。
    expect(MANAGED_SESSION_DOMAINS).toContain('monitor_run');
    expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain('monitor_run');
    expect(() =>
      assertManagedSessionDomainEnabled('monitor_run'),
    ).not.toThrow();
  });

  // 【補足】各状態ラインの全状態ペア（from × to）について、遷移可否がフィクスチャの遷移表と
  // 完全一致することを総当たりで検証する。さらに 'constructor' や 'toString' のような
  // Object.prototype 上の名前を状態名・ライン名として渡しても遷移が許可されない
  // （プロトタイプ汚染的な誤判定がない）ことも確認する。
  it('allows exactly the listed step between every pair of states', () => {
    const wrong: string[] = [];
    for (const [stateLine, { states, transitions }] of Object.entries(
      fixtures.stateLines,
    )) {
      for (const from of states) {
        for (const to of states) {
          if (
            isExtensionTransitionAllowed(
              stateLine as ExtensionStateLine,
              from,
              to,
            ) !== transitions[from].includes(to)
          ) {
            wrong.push(`${stateLine}: ${from} -> ${to}`);
          }
        }
      }
    }

    expect(wrong).toEqual([]);
    expect(isExtensionTransitionAllowed('run', 'reserved', 'constructor')).toBe(
      false,
    );
    expect(isExtensionTransitionAllowed('run', 'toString', 'admitted')).toBe(
      false,
    );
    expect(
      isExtensionTransitionAllowed(
        'toString' as ExtensionStateLine,
        'reserved',
        'admitted',
      ),
    ).toBe(false);
  });

  // 【補足】各ケース一覧の中でケース ID が重複しないことを検証する（フィクスチャの健全性）。
  it('uses each case id once in each list', () => {
    for (const list of [
      fixtures.grantCases,
      fixtures.grantSuccessorCases,
      fixtures.pinCases,
      fixtures.pinConsistencyCases,
      fixtures.runCases,
      fixtures.runSuccessorCases,
      fixtures.monitorRunCases,
      fixtures.monitorRunSuccessorCases,
    ]) {
      const ids = list.map((fixture) => fixture.id);

      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // 【補足】以下の it.each は、フィクスチャの各ケースを 1 テストずつ実行する。
  // *Cases はパース（valid なら厳密一致＋凍結、invalid なら契約エラー）、
  // *SuccessorCases は previous → next の遷移可否、pinConsistencyCases は 2 つのピンの整合性
  // （引数の順序を入れ替えても同じ結果になる対称性も確認）を検証する。
  it.each(fixtures.grantCases)('parses the $id grant', (fixture) => {
    expectParsed(parseOperationGrant, fixture, fixture.grant);
  });

  it.each(fixtures.grantSuccessorCases)(
    'checks the $id grant successor',
    ({ previous, next, valid }) => {
      expect(isOperationGrantSuccessor(previous, next)).toBe(valid);
    },
  );

  it.each(fixtures.pinCases)('parses the $id definition pin', (fixture) => {
    expectParsed((value) => parseDefinitionPin(value), fixture, fixture.pin);
  });

  it.each(fixtures.pinConsistencyCases)(
    'checks the $id pin pair',
    ({ first, second, valid }) => {
      expect(isDefinitionPinConsistent(first, second)).toBe(valid);
      expect(isDefinitionPinConsistent(second, first)).toBe(valid);
    },
  );

  it.each(fixtures.runCases)('parses the $id run', (fixture) => {
    expectParsed((value) => parseExtensionRun(value), fixture, fixture.run);
  });

  it.each(fixtures.runSuccessorCases)(
    'checks the $id run successor',
    ({ previous, next, valid }) => {
      expect(isExtensionRunSuccessor(previous, next)).toBe(valid);
    },
  );

  it.each(fixtures.monitorRunCases)('parses the $id monitor', (fixture) => {
    expectParsed(parseMonitorRun, fixture, fixture.monitorRun);
  });

  it.each(fixtures.monitorRunSuccessorCases)(
    'checks the $id monitor successor',
    ({ previous, next, valid }) => {
      expect(isMonitorRunSuccessor(previous, next)).toBe(valid);
    },
  );

  // 【補足】各パースケースについて JSON Schema の判定と実装の判定を比較し、
  // (1) 実装が受け入れるのにスキーマが拒否するケースは 0 件（あればスキーマ側の誤り）、
  // (2) 食い違うケースがちょうど BEYOND_SCHEMA の一覧と一致する、ことを検証する。
  it('agrees with the schema except where the schema cannot state a rule', () => {
    const lists = {
      grant: fixtures.grantCases.map((each) => ({
        ...each,
        value: each.grant,
        definition: 'operationGrant',
      })),
      pin: fixtures.pinCases.map((each) => ({
        ...each,
        value: each.pin,
        definition: 'definitionPin',
      })),
      run: fixtures.runCases.map((each) => ({
        ...each,
        value: each.run,
        definition: 'extensionRun',
      })),
      monitorRun: fixtures.monitorRunCases.map((each) => ({
        ...each,
        value: each.monitorRun,
        definition: 'monitorRun',
      })),
    };
    // A case the module accepts and the schema refuses would put the
    // schema in the wrong.
    // モジュール（実装）が受け入れてスキーマが拒否するケースがあれば、スキーマの方が誤っていることになる。
    const acceptedButSchemaInvalid: string[] = [];
    const disagreements = Object.fromEntries(
      Object.entries(lists).map(([name, cases]) => [
        name,
        cases
          .filter((fixture) => {
            const schemaValid = schemaAccepts(
              fixture.definition,
              fixture.value,
            );
            if (fixture.valid && !schemaValid) {
              acceptedButSchemaInvalid.push(fixture.id);
            }
            return schemaValid !== fixture.valid;
          })
          .map((fixture) => fixture.id)
          .sort(),
      ]),
    );

    expect(acceptedButSchemaInvalid).toEqual([]);
    expect(disagreements).toEqual(BEYOND_SCHEMA);
  });

  // 【補足】getter で「1 回目と 2 回目で違う値を返す」フィールドを仕込み、parseMonitorRun が
  // 各フィールドを 1 回だけ読み、検証した値そのものを結果に使うことを検証する。
  // 検証時と使用時で値が変わる TOCTOU（time-of-check to time-of-use）型の抜け穴を防ぐため。
  it('reads each monitor field once, so the checked value is kept', () => {
    for (const field of Object.keys(fixtures.monitorRun)) {
      let reads = 0;
      const copy = { ...fixtures.monitorRun };
      Object.defineProperty(copy, field, {
        enumerable: true,
        get: () => {
          reads++;
          return reads === 1 ? fixtures.monitorRun[field] : 'changed';
        },
      });

      expect(parseMonitorRun(copy)).toStrictEqual(fixtures.monitorRun);
      expect(reads).toBe(1);
    }
  });

  // 【補足】穴あき配列（sparse array。new Array(1) や [a, , b]）は JSON では表現できないので、
  // phases に含まれていたら拒否することを検証する。
  it('refuses a sparse phase list, which JSON cannot carry', () => {
    const withPhases = (phases: unknown[]) => ({
      ...fixtures.grant,
      resourceScope: {
        ...(fixtures.grant['resourceScope'] as object),
        phases,
      },
    });

    expect(
      throwsContractError(() => parseOperationGrant(withPhases(new Array(1)))),
    ).toBe(true);
    expect(
      throwsContractError(() =>
        // eslint-disable-next-line no-sparse-arrays
        parseOperationGrant(withPhases(['send_segment', , 'query_receipt'])),
      ),
    ).toBe(true);
  });

  // 【補足】プロトタイプに継承プロパティを持つオブジェクトや、プロパティを付けた関数のように
  // 「素の JSON オブジェクト（plain object）」でない値を拒否することを検証する。
  it('refuses objects that are not plain JSON objects', () => {
    const inherited = Object.assign(
      Object.create({ inherited: true }) as object,
      fixtures.grant,
    );
    const callable = Object.assign(() => undefined, fixtures.grant);

    expect(throwsContractError(() => parseOperationGrant(inherited))).toBe(
      true,
    );
    expect(throwsContractError(() => parseOperationGrant(callable))).toBe(true);
  });
});
