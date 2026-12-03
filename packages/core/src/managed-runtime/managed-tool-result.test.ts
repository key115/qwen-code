/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-result.ts（ツール実行結果を「マニフェスト → ページ → セグメント」の
// 3 層で永続化する managed-tool-result/1 プロトコル）のパーサー・遷移判定・インメモリ参照実装
// （ToolResultSegmentLedger）を、共有契約フィクスチャ contracts/managed-tool-result-v1.fixtures.json と
// JSON Schema contracts/managed-tool-result-v1.schema.json で検証する。Java 側では
// ManagedToolResultConformanceTest.java などが同じ契約を使う。
// 検証の柱:
// 1. フィクスチャ自体がスキーマに適合し、スキーマの全レコード定義が「閉じて」いること。
// 2. TS パーサーの受理/拒否がフィクスチャどおりで、スキーマとの不一致は「スキーマでは表現できない規則」
//    （BEYOND_SCHEMA）に限られること。
// 3. リビジョン遷移・ページ位置・セグメント台帳の振る舞い、最大サイズ時の上限内収まり、
//    TOCTOU（検査後に値が変わる）や非プレーンオブジェクトへの耐性。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Ajv exposes draft 2020-12 through this documented entry point.
// Ajv は JSON Schema draft 2020-12 をこの（ドキュメントに記載された）エントリポイントから公開している。
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { ManagedSessionRecordError } from './managed-session-records.js';
import {
  impliedStatus,
  MANAGED_TOOL_RESULT_KINDS,
  MANAGED_TOOL_RESULT_LIMITS,
  MANAGED_TOOL_RESULT_PROTOCOL,
  MANAGED_TOOL_RESULT_ROUTES,
  ToolResultSegmentLedger,
  isToolResultEnvelopeOf,
  isToolResultManifestChainLink,
  isToolResultManifestSuccessor,
  type ToolResultManifest,
  isToolResultPageAt,
  isToolResultPageSuccessor,
  parseToolResultEnvelope,
  parseToolResultManifest,
  parseToolResultManifestBytes,
  parseToolResultPage,
  parseToolResultPageBytes,
  type ToolResultStoreOutcome,
} from './managed-tool-result.js';

// 【補足】以下はフィクスチャ JSON の型定義。Bytes はバイト列の表現（base64 文字列か、「byte 値を length 個並べる」指定）
// のユニオン型。Step はセグメント台帳への操作 1 回分（publish / seal / prefix）と期待結果。
// Checked は全ケース共通の { id, valid }、TextCase はバイト列（JSON テキスト）として与えるケース（padToBytes まで空白で埋める）、
// RouteCase は Tool v3 の HTTP ルートごとの要求/応答本体のケース。
type Bytes =
  | { readonly base64: string }
  | { readonly fill: { readonly byte: number; readonly length: number } };

interface Step {
  readonly op: 'publish' | 'seal' | 'prefix';
  readonly request: Record<string, unknown>;
  readonly expected: ToolResultStoreOutcome<unknown>;
}

interface Checked {
  readonly id: string;
  readonly valid: boolean;
}

interface TextCase extends Checked {
  readonly text: string;
  readonly padToBytes?: number;
}

interface RouteCase extends Checked {
  readonly route: 'execute' | 'status' | 'cancel' | 'acknowledge';
  readonly body: unknown;
}

interface FixtureSuite {
  readonly contractVersion: 1;
  readonly toolResult: string;
  readonly kinds: unknown;
  readonly limits: unknown;
  readonly routes: unknown;
  readonly errors: ReadonlyArray<{
    readonly status: number | null;
    readonly code: string | null;
    readonly classification: string;
  }>;
  readonly manifest: Record<string, unknown>;
  readonly pages: readonly unknown[];
  readonly stdout: Bytes;
  readonly manifestCases: ReadonlyArray<Checked & { manifest: unknown }>;
  readonly manifestTextCases: readonly TextCase[];
  readonly pageCases: ReadonlyArray<
    Checked & { page: unknown; repeatSegments?: number }
  >;
  readonly pageTextCases: readonly TextCase[];
  readonly pagePositionCases: ReadonlyArray<
    Checked & {
      manifest: unknown;
      streamIndex: number;
      pageIndex: number;
      page: unknown;
    }
  >;
  readonly revisionCases: ReadonlyArray<
    Checked & { previous: unknown; next: unknown }
  >;
  readonly pageRevisionCases: ReadonlyArray<
    Checked & { previous: unknown; next: unknown }
  >;
  readonly segmentSequences: ReadonlyArray<{
    readonly id: string;
    readonly steps: readonly Step[];
  }>;
  readonly envelopeCases: ReadonlyArray<Checked & { result: unknown }>;
  readonly envelopeManifestCases: ReadonlyArray<
    Checked & { result: unknown; manifest: unknown }
  >;
  readonly requests: Record<RouteCase['route'], Record<string, unknown>>;
  readonly requestCases: readonly RouteCase[];
  readonly responseCases: readonly RouteCase[];
}

interface SchemaDefinition {
  readonly required?: readonly string[];
  readonly properties?: Record<string, unknown>;
  readonly additionalProperties?: unknown;
}

/**
 * Fixture cases that the schema accepts although the contract refuses them.
 * JSON Schema cannot state UTF-8 byte limits, NFC, well-formed UTF-16, the
 * 2^63-1 bound readably, unique stream IDs, sums across a list, a count
 * that depends on another field, or a comparison between two fields.
 *
 * 日本語
 * スキーマは受理するが、契約としては拒否されるフィクスチャのケース。
 * JSON Schema では、UTF-8 のバイト数上限、NFC 正規化、正しい形式の UTF-16（孤立サロゲートなし）、
 * 2^63-1 という上限（読みやすい形で）、ストリーム ID の一意性、リストにまたがる合計、
 * 他のフィールドに依存する件数、2 つのフィールド間の比較を表現できない。
 * 【補足】下の 'agrees with the schema ...' テストで、スキーマとパーサーの判定差がこの一覧と完全一致することを検証する。
 * 新しい不一致が生まれたら（どちらかのバグ）テストが失敗する。
 */
const BEYOND_SCHEMA = {
  manifest: [
    'callId-lone-high-surrogate',
    'callId-not-nfc',
    'callId-over-128',
    'duplicate-stream-id',
    'executionCallId-lone-high-surrogate',
    'executionCallId-not-nfc',
    'executionCallId-over-512-bytes',
    'generation-over-int64',
    'invocationDigest-lone-high-surrogate',
    'invocationDigest-not-nfc',
    'invocationDigest-over-512-bytes',
    'missing-range-after-a-gap',
    'missing-range-empty',
    'missing-range-inside-stored-bytes',
    'missing-range-reversed',
    'no-pages-for-stored-bytes',
    'page-longer-than-its-segments-allow',
    'page-shorter-than-its-segment-count',
    'pages-add-up-to-less',
    'pages-add-up-to-more',
    'pages-for-an-empty-stream',
    'resource-body-digest-mismatch',
    'resource-body-length-mismatch',
    'sessionId-lone-high-surrogate',
    'sessionId-not-nfc',
    'sessionId-over-512-bytes',
    'tenantId-lone-high-surrogate',
    'tenantId-lone-low-surrogate',
    'tenantId-not-nfc',
    'tenantId-over-512-bytes',
    'tenantId-two-byte-over-512-bytes',
    'turnId-lone-high-surrogate',
    'turnId-not-nfc',
    'turnId-over-512-bytes',
  ],
  page: ['ends-past-the-largest-count', 'first-ordinal-past-the-last'],
  envelope: ['manifest-not-nfc-id'],
};

// 【補足】ESM には __dirname が無いため、import.meta.url（file:// URL）から fileURLToPath でパスに変換して
// contracts ディレクトリを求める。validateSuite はスキーマのルート（フィクスチャ全体の形）を検証する関数。
const contractDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'contracts',
);
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-tool-result-v1.fixtures.json'),
    'utf8',
  ),
) as FixtureSuite;
const schema = JSON.parse(
  fs.readFileSync(
    path.join(contractDirectory, 'managed-tool-result-v1.schema.json'),
    'utf8',
  ),
) as { readonly $id: string; readonly $defs: Record<string, SchemaDefinition> };
const ajv = new Ajv2020({ strict: true });
const validateSuite = ajv.compile(schema);

// 【補足】スキーマ内の $defs/<definition>（サブスキーマ）で value を検証する。定義が無ければテストの誤りとして例外。
function schemaAccepts(definition: string, value: unknown): boolean {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  if (!validate) {
    throw new Error(`The schema has no ${definition} definition.`);
  }
  return validate(value) as boolean;
}

// 【補足】以下はフィクスチャ展開用ヘルパー:
// - bytesOf: Bytes 指定から Buffer を作る（`'base64' in spec` は in 演算子による型ガードでユニオンを絞り込む）。
// - textOf: TextCase のテキストを UTF-8 化し、padToBytes まで空白（0x20）で埋める（サイズ上限の境界テスト用）。
// - pageOf: repeatSegments 指定があれば 1 個のセグメントを指定回数複製したページを作る（大きなページをフィクスチャに直書きしないため）。
// - throwsContractError: 契約違反（ManagedSessionRecordError）で失敗したら true。それ以外の例外は再送出してテストを失敗させる。
// - isDeepFrozen: 再帰的に Object.freeze されているか。
function bytesOf(spec: Bytes): Buffer {
  return 'base64' in spec
    ? Buffer.from(spec.base64, 'base64')
    : Buffer.alloc(spec.fill.length, spec.fill.byte);
}

function textOf(fixture: TextCase): Buffer {
  const text = Buffer.from(fixture.text, 'utf8');
  if (fixture.padToBytes === undefined) return text;
  if (fixture.padToBytes < text.byteLength) {
    throw new Error(`${fixture.id} is longer than its padding.`);
  }
  return Buffer.concat([
    text,
    Buffer.alloc(fixture.padToBytes - text.byteLength, 0x20),
  ]);
}

function pageOf(fixture: FixtureSuite['pageCases'][number]): unknown {
  if (fixture.repeatSegments === undefined) return fixture.page;
  const page = fixture.page as { segments: unknown[] };
  if (page.segments.length !== 1) {
    throw new Error(`${fixture.id} must repeat exactly one segment.`);
  }
  return {
    ...page,
    segments: Array.from(
      { length: fixture.repeatSegments },
      () => page.segments[0],
    ),
  };
}

function throwsContractError(parse: () => unknown): boolean {
  try {
    parse();
    return false;
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return true;
    throw error;
  }
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return (
    Object.isFrozen(value) &&
    Object.values(value).every((child) => isDeepFrozen(child))
  );
}

/** A copy of `value` whose `field` reads `first` once, then `later`. （`field` を 1 回目に読むと `first`、2 回目以降は `later` を返す `value` のコピー） */
// 【補足】Object.defineProperty で getter を定義し、読み取り回数を数える。パーサーが各フィールドを 1 回だけ読む
// （検査した値と保存する値が同じ = TOCTOU 対策）ことの検証に使う。
function withChangingField(
  value: Record<string, unknown>,
  field: string,
  first: unknown,
  later: unknown,
): { readonly value: Record<string, unknown>; reads(): number } {
  let reads = 0;
  const copy = { ...value };
  Object.defineProperty(copy, field, {
    enumerable: true,
    get: () => {
      reads++;
      return reads === 1 ? first : later;
    },
  });
  return { value: copy, reads: () => reads };
}

// 【補足】impliedStatus（ストリーム記述子一覧からキャプチャ全体の状態を導く関数）の検証:
// open が 1 つでもあれば pending、全部 sealed なら complete、全部が 0 バイトの incomplete なら unavailable、
// 一部でもバイトがある incomplete なら partial。空配列は unavailable（complete ではない）。
// `Parameters<typeof impliedStatus>[0][number]` は「impliedStatus の第 1 引数（配列）の要素型」を取り出す型演算。
describe('impliedStatus', () => {
  const descriptor = (
    state: 'open' | 'sealed' | 'incomplete',
    byteLength = 1,
  ): Parameters<typeof impliedStatus>[0][number] => ({
    streamId: 'stdout',
    role: 'stdout',
    mimeType: 'text/plain',
    state,
    byteLength,
    digest: 'a'.repeat(64),
    missingRanges: [{ start: 0, end: null }],
    body: { pages: [] },
  });

  it('declares the empty descriptor list unavailable, never complete', () => {
    // The shared rule the stream and result captures both use; a private
    // re-derivation answered 'complete' here — every([]) vacuously sealed.
    //
    // 日本語
    // ストリームキャプチャと結果キャプチャの両方が使う共通ルール。以前の独自の再実装はここで 'complete' と
    // 答えていた — every([]) が空配列に対して自明に真（vacuous truth）となり「すべて sealed」と見なされたため。
    expect(impliedStatus([])).toBe('unavailable');
  });

  it('keeps open descriptors pending and full seals complete', () => {
    expect(impliedStatus([descriptor('open'), descriptor('sealed')])).toBe(
      'pending',
    );
    expect(impliedStatus([descriptor('sealed')])).toBe('complete');
    expect(impliedStatus([descriptor('sealed', 0)])).toBe('complete');
    expect(impliedStatus([descriptor('incomplete', 0)])).toBe('unavailable');
    expect(impliedStatus([descriptor('incomplete', 3)])).toBe('partial');
  });
});

// 【補足】契約テスト本体。主なテスト:
// - スキーマ自体の健全性（フィクスチャがスキーマに適合、全レコード定義が additionalProperties: false で閉じている）。
// - プロトコル名・kind・上限・ルート定義がフィクスチャと TS 定数で一致、ケース ID の重複なし。
// - it.each 群: マニフェスト/ページ（オブジェクト・バイト列）のパース、ページ位置、リビジョン遷移、セグメント台帳の再生、
//   結果エンベロープのパースとマニフェストとの整合性。
// - スキーマとパーサーの一致度、Tool v3 ルートの要求/応答がスキーマだけで判定できること。
// - 正準フィクスチャ（マニフェスト・ページ・stdout バイト）の内部整合、エラー表の網羅、最大サイズでの上限内収まり、
//   各フィールドの単一読み取り、非プレーンオブジェクトの拒否、台帳がバイト列をコピーして保持し台帳間で独立していること。
describe('Managed tool result contract', () => {
  it('validates the shared fixtures against the shared schema', () => {
    expect(validateSuite(fixtures)).toBe(true);
    expect(validateSuite.errors).toBeNull();
  });

  // 【補足】スキーマの各 $defs 定義について、additionalProperties: false であり、required のキーがすべて properties に
  // 定義され、任意（optional）キーは決められた少数（afterSequence など）だけであることを確認する。
  // 「閉じていない」定義があれば未知のキーを黙って受け入れてしまうため。
  it('closes every record definition of the schema', () => {
    const open: string[] = [];
    for (const [name, definition] of Object.entries(schema.$defs)) {
      if (definition.properties === undefined) continue;
      const optional = sortedKeys(definition.properties).filter(
        (key) => !definition.required?.includes(key),
      );
      if (
        definition.additionalProperties !== false ||
        !(definition.required ?? []).every(
          (key) => key in (definition.properties ?? {}),
        ) ||
        optional.some(
          (key) =>
            ![
              'afterSequence',
              'error',
              'lastSequence',
              'result',
              'type',
            ].includes(key),
        )
      ) {
        open.push(name);
      }
    }

    expect(open).toEqual([]);
  });

  it('pins the protocol token, kinds, limits and routes', () => {
    expect(fixtures.contractVersion).toBe(1);
    expect(fixtures.toolResult).toBe(MANAGED_TOOL_RESULT_PROTOCOL);
    expect(fixtures.kinds).toStrictEqual({ ...MANAGED_TOOL_RESULT_KINDS });
    expect(fixtures.limits).toStrictEqual({ ...MANAGED_TOOL_RESULT_LIMITS });
    expect(fixtures.routes).toStrictEqual(
      MANAGED_TOOL_RESULT_ROUTES.map((route) => ({ ...route })),
    );
  });

  it('uses each case id once in each list', () => {
    for (const list of [
      fixtures.manifestCases,
      fixtures.manifestTextCases,
      fixtures.pageCases,
      fixtures.pageTextCases,
      fixtures.pagePositionCases,
      fixtures.revisionCases,
      fixtures.pageRevisionCases,
      fixtures.segmentSequences,
      fixtures.envelopeCases,
      fixtures.envelopeManifestCases,
      fixtures.requestCases,
      fixtures.responseCases,
    ]) {
      const ids = list.map((fixture) => fixture.id);

      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it.each(fixtures.manifestCases)('parses the $id manifest case', (fixture) => {
    if (fixture.valid) {
      const manifest = parseToolResultManifest(fixture.manifest);

      expect(manifest).toStrictEqual(fixture.manifest);
      expect(isDeepFrozen(manifest)).toBe(true);
    } else {
      expect(
        throwsContractError(() => parseToolResultManifest(fixture.manifest)),
      ).toBe(true);
    }
  });

  it.each(fixtures.manifestTextCases)(
    'parses the $id manifest body',
    (fixture) => {
      const parse = () => parseToolResultManifestBytes(textOf(fixture));

      if (fixture.valid) {
        expect(parse()).toStrictEqual(fixtures.manifest);
      } else {
        expect(throwsContractError(parse)).toBe(true);
      }
    },
  );

  it.each(fixtures.pageCases)('parses the $id page case', (fixture) => {
    const page = pageOf(fixture);
    if (fixture.valid) {
      expect(parseToolResultPage(page)).toStrictEqual(page);
    } else {
      expect(throwsContractError(() => parseToolResultPage(page))).toBe(true);
    }
  });

  it.each(fixtures.pageTextCases)('parses the $id page body', (fixture) => {
    const parse = () => parseToolResultPageBytes(textOf(fixture));

    if (fixture.valid) {
      expect(parse()).toStrictEqual(fixtures.pages[0]);
    } else {
      expect(throwsContractError(parse)).toBe(true);
    }
  });

  it.each(fixtures.pagePositionCases)(
    'places the $id page',
    ({ manifest, streamIndex, pageIndex, page, valid }) => {
      expect(isToolResultPageAt(manifest, streamIndex, pageIndex, page)).toBe(
        valid,
      );
    },
  );

  it.each(fixtures.revisionCases)(
    'checks the $id revision',
    ({ previous, next, valid }) => {
      expect(isToolResultManifestSuccessor(previous, next)).toBe(valid);
    },
  );

  // 【補足】isToolResultManifestChainLink（レコードを前進させてよいかの判定。リビジョンの飛びを許す）と
  // isToolResultManifestSuccessor（厳密な次リビジョン判定）の違いを確認する。
  // 同じキャプチャ ID・実行呼び出し ID で、リビジョンが後で、コンテンツが前の内容を延長するときだけ連結できる。
  it('links only the same capture identity on a later, content-extending revision', () => {
    const before = { ...fixtures.manifest, revision: 7 } as ToolResultManifest;
    expect(
      isToolResultManifestChainLink(before, { ...before, revision: 8 }),
    ).toBe(true);
    // A gap the funnel missed once is content-intact by construction and
    // lands like any later link.
    // ファネル（funnel）が一度取りこぼしたリビジョンの飛びは、構造上内容が欠けていないので、
    // 他の後続リンクと同様に受け入れられる。
    expect(
      isToolResultManifestChainLink(before, { ...before, revision: 9 }),
    ).toBe(true);
    expect(
      isToolResultManifestChainLink(before, { ...before, revision: 7 }),
    ).toBe(false);
    expect(
      isToolResultManifestChainLink(before, {
        ...before,
        revision: 8,
        captureId: 'other-capture',
      }),
    ).toBe(false);
    expect(
      isToolResultManifestChainLink(before, {
        ...before,
        revision: 8,
        executionCallId: 'other-call',
      }),
    ).toBe(false);
    // A later revision whose contents chain does not extend the earlier
    // one loses its place, captured or not.
    // コンテンツの連鎖が前のリビジョンを延長しない後のリビジョンは、キャプチャ済みかどうかに関係なく
    // その位置に入れない（連結を拒否される）。
    expect(
      isToolResultManifestChainLink(before, {
        ...before,
        revision: 8,
        contents: before.contents.map((entry, index) =>
          index === 0 ? { ...entry, streamId: 'stderr' } : entry,
        ),
      }),
    ).toBe(false);
    // Unlike the successor rule the earlier revision need not stay pending:
    // the exit leg's next revision carries the settled physical fields.
    // 後継（successor）ルールと異なり、前のリビジョンが pending のままである必要はない:
    // 終了段階（exit leg）の次のリビジョンが、確定した物理フィールド（終了コード等）を運ぶ。
    const sealed = {
      ...fixtures.manifest,
      revision: 2,
      executionStatus: 'success',
      exitCode: 0,
    } as ToolResultManifest;
    expect(
      isToolResultManifestChainLink(sealed, { ...sealed, revision: 3 }),
    ).toBe(true);
    // The settle-leg of the same shape: a fully sealed revision may be
    // followed once, on byte-for-byte identical descriptors only.
    // The complete-unknown preview lets exactly one settled leg through;
    // anything past it stays rejected like before.
    //
    // 日本語
    // 同じ形の確定段階（settle-leg）: 完全に封印されたリビジョンの後には、バイト単位で同一の記述子に
    // 限り、1 回だけ後続を続けられる。
    // 「complete だが実行結果 unknown」のプレビューは、ちょうど 1 つの確定段階だけを通す。
    // それ以降のものは従来どおり拒否される。
    // 【補足】1 つ目: unknown（exitCode null）→ success（exitCode 0）は可。2 つ目: unknown なのに exitCode が
    // 既に入っている版からは不可。3 つ目: 封印済みなのに記述子が変わる版は不可。
    expect(
      isToolResultManifestSuccessor(
        { ...sealed, executionStatus: 'unknown', exitCode: null },
        { ...sealed, revision: 3 },
      ),
    ).toBe(true);
    expect(
      isToolResultManifestSuccessor(
        { ...sealed, executionStatus: 'unknown' },
        { ...sealed, revision: 3 },
      ),
    ).toBe(false);
    expect(
      isToolResultManifestSuccessor(sealed, {
        ...sealed,
        revision: 3,
        contents: sealed.contents.map((entry, index) =>
          index === 0 ? { ...entry, streamId: 'stderr' } : entry,
        ),
      }),
    ).toBe(false);
  });

  it.each(fixtures.pageRevisionCases)(
    'checks the $id page revision',
    ({ previous, next, valid }) => {
      expect(isToolResultPageSuccessor(previous, next)).toBe(valid);
    },
  );

  // 【補足】セグメント台帳（ToolResultSegmentLedger）に操作列（publish / seal / prefix）を順に適用し、
  // 各操作の結果（ok / refused とその内容）がフィクスチャの期待値と一致することを確認する。
  // `ledger[step.op](request)` は操作名でメソッドを動的に呼び分けている。
  it.each(fixtures.segmentSequences)(
    'replays the $id segment sequence',
    ({ steps }) => {
      const ledger = new ToolResultSegmentLedger();
      for (const step of steps) {
        const request =
          step.op === 'publish'
            ? {
                ...step.request,
                bytes: bytesOf(step.request['bytes'] as Bytes),
              }
            : step.request;

        expect(ledger[step.op](request)).toStrictEqual(step.expected);
      }
    },
  );

  it.each(fixtures.envelopeCases)('parses the $id result', (fixture) => {
    if (fixture.valid) {
      const result = parseToolResultEnvelope(fixture.result);

      expect(result).toStrictEqual(fixture.result);
      // Response parts stay the caller's; everything else is frozen.
      // レスポンスパーツ（の中身）は呼び出し側のもののまま残し、それ以外はすべて凍結される。
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.responseParts)).toBe(true);
      expect(isDeepFrozen(result.capture)).toBe(true);
      expect(isDeepFrozen(result.error)).toBe(true);
    } else {
      expect(
        throwsContractError(() => parseToolResultEnvelope(fixture.result)),
      ).toBe(true);
    }
  });

  it.each(fixtures.envelopeManifestCases)(
    'matches the $id result with its manifest',
    ({ result, manifest, valid }) => {
      expect(isToolResultEnvelopeOf(result, manifest)).toBe(valid);
    },
  );

  it('agrees with the schema except where the schema cannot state a rule', () => {
    const disagreements = {
      manifest: new Set<string>(),
      page: new Set<string>(),
      envelope: new Set<string>(),
    };
    // A case the module accepts and the schema refuses would put the
    // schema in the wrong.
    // モジュール（パーサー）が受理するのにスキーマが拒否するケースがあれば、スキーマの方が誤っていることになる。
    // 【補足】逆方向（スキーマは受理・パーサーは拒否）は表現力の限界として BEYOND_SCHEMA に列挙して許容する。
    const acceptedButSchemaInvalid: string[] = [];
    const compare = (
      list: keyof typeof disagreements,
      fixture: Checked,
      schemaValid: boolean,
    ) => {
      if (schemaValid !== fixture.valid) {
        disagreements[list].add(fixture.id);
        if (fixture.valid) acceptedButSchemaInvalid.push(fixture.id);
      }
    };
    for (const fixture of fixtures.manifestCases) {
      compare('manifest', fixture, schemaAccepts('manifest', fixture.manifest));
    }
    for (const fixture of fixtures.pageCases) {
      compare('page', fixture, schemaAccepts('page', pageOf(fixture)));
    }
    for (const fixture of fixtures.envelopeCases) {
      compare('envelope', fixture, schemaAccepts('result', fixture.result));
    }

    expect(acceptedButSchemaInvalid).toEqual([]);
    expect({
      manifest: [...disagreements.manifest].sort(),
      page: [...disagreements.page].sort(),
      envelope: [...disagreements.envelope].sort(),
    }).toEqual(BEYOND_SCHEMA);
  });

  // 【補足】Tool v3 の HTTP ルート（execute/status/cancel/acknowledge）の要求・応答本体は、スキーマだけで受理/拒否が
  // 決まる（パーサー固有の追加規則が無い）こと、および各ルートの代表要求がスキーマに適合することを確認する。
  it('decides every Tool v3 request and response case by the schema', () => {
    const wrong = [
      ...fixtures.requestCases.filter(
        (fixture) =>
          schemaAccepts(`${fixture.route}Request`, fixture.body) !==
          fixture.valid,
      ),
      ...fixtures.responseCases.filter(
        (fixture) =>
          schemaAccepts(`${fixture.route}Response`, fixture.body) !==
          fixture.valid,
      ),
    ].map((fixture) => fixture.id);

    expect(wrong).toEqual([]);
    for (const route of MANAGED_TOOL_RESULT_ROUTES) {
      expect(
        schemaAccepts(`${route.key}Request`, fixtures.requests[route.key]),
      ).toBe(true);
    }
  });

  // 【補足】正準フィクスチャの内部整合: stdout バイト列の長さ・SHA-256 がマニフェストの記述子と一致し、ページのセグメントを
  // 順に切り出した各スライスのダイジェストがセグメントのダイジェストと一致し、各ページが正しい位置にあり、
  // 'publishes-and-seals-a-stream' シーケンスの seal 結果とも一致すること。
  it('keeps the canonical manifest, pages and bytes consistent', () => {
    const stdout = bytesOf(fixtures.stdout);
    const manifest = parseToolResultManifest(fixtures.manifest);
    const stream = manifest.contents[0];
    const pages = fixtures.pages.map((page) => parseToolResultPage(page));
    const segments = pages.flatMap((page) => page.segments);
    let offset = 0;
    const slices = segments.map((segment) => {
      const slice = stdout.subarray(offset, offset + segment.byteLength);
      offset += segment.byteLength;
      return slice;
    });

    expect(stream.byteLength).toBe(stdout.byteLength);
    expect(stream.digest).toBe(sha256(stdout));
    expect(offset).toBe(stdout.byteLength);
    expect(slices.map(sha256)).toEqual(segments.map((each) => each.digest));
    pages.forEach((page, index) => {
      expect(isToolResultPageAt(fixtures.manifest, 0, index, page)).toBe(true);
    });
    const seal = fixtures.segmentSequences
      .find((sequence) => sequence.id === 'publishes-and-seals-a-stream')
      ?.steps.find((step) => step.op === 'seal');
    expect(seal?.expected).toStrictEqual({
      status: 'ok',
      result: {
        segmentCount: segments.length,
        byteLength: stdout.byteLength,
        digest: sha256(stdout),
      },
    });
  });

  // 【補足】セグメント操作列で現れる拒否コードの集合が、エラー表（status が null = HTTP でなくストア由来のエラー）と
  // 過不足なく一致すること（エラー表の記載漏れ・不要な記載を防ぐ）。
  it('lists every store refusal in the error table', () => {
    const table = new Set(
      fixtures.errors
        .filter((error) => error.status === null)
        .map((error) => error.code),
    );
    const codes = new Set(
      fixtures.segmentSequences.flatMap((sequence) =>
        sequence.steps.flatMap((step) =>
          step.expected.status === 'refused' ? [step.expected.code] : [],
        ),
      ),
    );

    expect([...codes].sort()).toEqual([...table].sort());
  });

  // 【補足】最悪ケースのサイズ検証: 各 ID フィールドを最大長、ページ数・セグメント数を上限いっぱいにした
  // マニフェストとページが、それぞれ maxManifestBytes / maxPageBytes 以内に収まり、パースも通ること。
  // 上限値同士の組み合わせが矛盾していない（正当な最大入力が拒否されない）ことの保証になる。
  it('keeps the largest single stream within the manifest limit', () => {
    // JSON doubles every quote, so these identity fields take the most bytes
    // an id can; the store assigns the page IDs.
    // JSON では引用符 1 つが \" とエスケープされ 2 バイトになるので、これらの識別フィールドは ID が取りうる
    // 最大バイト数を占める。ページ ID はストアが割り当てる（ので最大長にはならない）。
    const longest = '"'.repeat(MANAGED_TOOL_RESULT_LIMITS.maxIdBytes);
    const segmentBytes = MANAGED_TOOL_RESULT_LIMITS.maxSegmentBytes;
    const pageBytes =
      segmentBytes * MANAGED_TOOL_RESULT_LIMITS.maxSegmentsPerPage;
    const pages = Array.from(
      { length: MANAGED_TOOL_RESULT_LIMITS.maxPagesPerStream },
      () => ({
        ref: {
          resourceId: randomUUID(),
          kind: MANAGED_TOOL_RESULT_KINDS.page,
          schemaVersion: 1,
          byteLength: MANAGED_TOOL_RESULT_LIMITS.maxPageBytes,
          digest: 'f'.repeat(64),
        },
        segmentCount: MANAGED_TOOL_RESULT_LIMITS.maxSegmentsPerPage,
        byteLength: pageBytes,
      }),
    );
    const manifest = {
      ...fixtures.manifest,
      tenantId: longest,
      sessionId: longest,
      turnId: longest,
      executionCallId: longest,
      // callId has its own 128-character tool-call bound, not maxIdBytes.
      // callId には maxIdBytes ではなく、ツール呼び出し固有の 128 文字上限がある。
      callId: '"'.repeat(128),
      invocationDigest: longest,
      bindingGeneration: '9223372036854775807',
      captureId: 'c'.repeat(128),
      signal: null,
      exitCode: -2147483648,
      contents: [
        {
          streamId: 's'.repeat(128),
          role: 'stdout',
          mimeType: `a/b;${'"'.repeat(251)}`,
          state: 'sealed',
          byteLength: pageBytes * pages.length,
          digest: 'f'.repeat(64),
          missingRanges: [],
          body: { pages },
        },
      ],
    };
    const largestPage = {
      ...(fixtures.pages[0] as object),
      captureId: 'c'.repeat(128),
      streamId: 's'.repeat(128),
      firstOrdinal: 0,
      offset: 9007199254740990 - pageBytes,
      segments: Array.from(
        { length: MANAGED_TOOL_RESULT_LIMITS.maxSegmentsPerPage },
        () => ({ byteLength: segmentBytes, digest: 'f'.repeat(64) }),
      ),
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    const pageBytesOnWire = Buffer.from(JSON.stringify(largestPage), 'utf8');
    const withLongPageIds = {
      ...manifest,
      contents: [
        {
          ...manifest.contents[0],
          body: {
            pages: pages.map((page) => ({
              ...page,
              ref: { ...page.ref, resourceId: longest },
            })),
          },
        },
      ],
    };

    expect(parseToolResultManifestBytes(manifestBytes).contents).toHaveLength(
      1,
    );
    expect(manifestBytes.byteLength).toBeLessThanOrEqual(
      MANAGED_TOOL_RESULT_LIMITS.maxManifestBytes,
    );
    expect(parseToolResultPageBytes(pageBytesOnWire).segments).toHaveLength(
      MANAGED_TOOL_RESULT_LIMITS.maxSegmentsPerPage,
    );
    expect(pageBytesOnWire.byteLength).toBeLessThanOrEqual(
      MANAGED_TOOL_RESULT_LIMITS.maxPageBytes,
    );
    // Page IDs as long as the identity fields do not fit.
    // 識別フィールドと同じ長さのページ ID だと上限に収まらない。
    expect(
      throwsContractError(() =>
        parseToolResultManifestBytes(
          Buffer.from(JSON.stringify(withLongPageIds), 'utf8'),
        ),
      ),
    ).toBe(true);
  });

  // 【補足】各フィールドを「1 回目は正しい値、2 回目以降は別の値」を返す getter にしても、パース結果は元の正しい値になり、
  // 読み取り回数が 1 回であること（検査後に値がすり替わる TOCTOU 攻撃への耐性）。
  it('reads each manifest field once, so the checked value is kept', () => {
    for (const field of sortedKeys(fixtures.manifest)) {
      const changing = withChangingField(
        fixtures.manifest,
        field,
        fixtures.manifest[field],
        field === 'contents' ? [] : 'changed',
      );

      expect(parseToolResultManifest(changing.value)).toStrictEqual(
        fixtures.manifest,
      );
      expect(changing.reads()).toBe(1);
    }
  });

  // 【補足】関数オブジェクトや、プロトタイプに余計なプロパティを持つオブジェクトは、キーが同じでも拒否すること
  // （プロトタイプ汚染などで想定外のプロパティが紛れ込むのを防ぐ）。
  it('refuses objects that are not plain JSON objects', () => {
    const callable = Object.assign(() => undefined, fixtures.manifest);
    const inherited = Object.assign(
      Object.create({ inherited: true }) as object,
      fixtures.manifest,
    );

    expect(throwsContractError(() => parseToolResultManifest(callable))).toBe(
      true,
    );
    expect(throwsContractError(() => parseToolResultManifest(inherited))).toBe(
      true,
    );
  });

  // 【補足】publish 後に呼び出し側が Buffer を書き換えても、台帳は元のバイト（'abc'）を保持していること。
  // 同じ内容の再 publish が ok（冪等）になることで、保存内容が変わっていないと確認できる。
  it('stores a copy of the published bytes', () => {
    const ledger = new ToolResultSegmentLedger();
    const bytes = Buffer.from('abc');
    const request = {
      captureId: 'capture-01',
      streamId: 'stdout',
      ordinal: 0,
      bytes,
    };

    expect(ledger.publish(request).status).toBe('ok');
    bytes.write('xyz');
    expect(ledger.publish({ ...request, bytes: Buffer.from('abc') })).toEqual({
      status: 'ok',
      result: { ordinal: 0, byteLength: 3, digest: sha256(Buffer.from('abc')) },
    });
  });

  // 【補足】台帳インスタンス間で状態が共有されない（static な共有状態が無い）こと。
  // 同じ ordinal に別内容を publish しても、別の台帳なら衝突しない。
  it('keeps each ledger its own segments', () => {
    const first = new ToolResultSegmentLedger();
    const second = new ToolResultSegmentLedger();
    const request = {
      captureId: 'capture-01',
      streamId: 'stdout',
      ordinal: 0,
      bytes: Buffer.from('abc'),
    };

    expect(first.publish(request).status).toBe('ok');
    expect(
      second.publish({ ...request, bytes: Buffer.from('xyz') }).status,
    ).toBe('ok');
  });
});
