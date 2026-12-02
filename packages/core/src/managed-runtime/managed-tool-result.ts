/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The managed-tool-result/1 contract (O1a of #12723). The shared fixtures in
// contracts/managed-tool-result-v1.fixtures.json pin it, and a conformance
// test in packages/managed-agent-server pins the same constants. The local
// segment store consumes it in O1b; the worker follows in O1c.
//
// 日本語
// managed-tool-result/1 契約（#12723 の O1a）。共有フィクスチャ
// contracts/managed-tool-result-v1.fixtures.json がこれを固定し、packages/managed-agent-server の
// 適合性テスト（conformance test）も同じ定数を固定している。ローカルのセグメントストアが O1b で
// これを利用し、ワーカーは O1c で追随する。
//
// 【補足】このファイルの役割: ツール実行結果（特にシェルの大きな出力）を「マニフェスト → ページ → セグメント」
// の 3 層で永続化する managed-tool-result/1 プロトコルの型・定数・厳格パーサー・不変条件チェックを定義する。
// - マニフェスト: 1 回の実行キャプチャ全体（実行状態・終了コード・各ストリームの記述子）。
// - ページ: 1 ストリームの一部を成すセグメント一覧（1 ページ最大 1024 個、1 ストリーム最大 64 ページ）。
// - セグメント: 実データのチャンク（バイト長と SHA-256）。
// - エンベロープ（ToolResultEnvelope）: Tool v3 呼び出しの確定結果（v2 の結果 + capture 情報）。
// 主な利用元: resource-tool-result-store.ts（ストア実装）、managed-tool-result-store.ts（インターフェース）、
// original-receipt-checkpoint.ts、packages/cli/src/serve 配下の hosted-* / managed-* 各ファイル。
// Java サーバー側（packages/managed-agent-server）と同じ定数・形式を共有するため、変更は両側の契約変更になる。

export const MANAGED_TOOL_RESULT_PROTOCOL = 'managed-tool-result/1';

export const MANAGED_TOOL_RESULT_KINDS = Object.freeze({
  manifest: 'managed-tool-result-manifest',
  page: 'managed-tool-result-page',
  content: 'managed-tool-result-content',
} as const);

// 【補足】各種上限。マニフェスト 64KiB、ページ 256KiB、コンテンツ（ストリーム）最大 32 個、
// ストリームあたりページ 64 枚、ページあたりセグメント 1024 個、セグメント 1 個 16MiB
// （resource-tool-result-store.ts の readRange 1 回の読み出し長上限にも使われる）、ordinal は 0〜65535。
export const MANAGED_TOOL_RESULT_LIMITS = Object.freeze({
  maxManifestBytes: 64 * 1024,
  maxPageBytes: 256 * 1024,
  maxContents: 32,
  maxPagesPerStream: 64,
  maxSegmentsPerPage: 1024,
  maxSegmentBytes: 16 * 1024 * 1024,
  maxOrdinal: 64 * 1024 - 1,
  maxMimeTypeLength: 255,
  /** The Managed Session stable ID rule, which every id field follows. （Managed セッションの安定 ID 規則。すべての ID フィールドがこれに従う） */
  maxIdBytes: MANAGED_SESSION_LIMITS.maxIdBytes,
  maxTokenLength: 128,
} as const);

// 【補足】Tool v3 の内部 HTTP ルート定義（execute / status / cancel / acknowledge）。すべて POST で、
// execute だけ要求本体の上限が 256KiB（他は 16KiB）。キャッシュ禁止（no-store）。
export const MANAGED_TOOL_RESULT_ROUTES = Object.freeze(
  (['execute', 'status', 'cancel', 'acknowledge'] as const).map((key) =>
    Object.freeze({
      key,
      method: 'POST',
      path: `/internal/managed-runtime/v3/${key}`,
      protocolVersion: 3,
      requestBodyLimitBytes: key === 'execute' ? 256 * 1024 : 16 * 1024,
      responseBodyLimitBytes: 1024 * 1024,
      cacheControl: 'no-store',
    } as const),
  ),
);

// 【補足】検証用の正規表現と範囲。GENERATION は 1〜2^63-1 の 10 進文字列（BigInt で比較）、
// SIGNAL は 'SIGTERM' のようなシグナル名、終了コードは符号付き/符号なし 32bit の両方を許容する範囲。
const LIMITS = MANAGED_TOOL_RESULT_LIMITS;
const TOKEN_PATTERN = new RegExp(`^[a-z0-9_-]{1,${LIMITS.maxTokenLength}}$`);
const GENERATION_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_GENERATION = 2n ** 63n - 1n;
const SIGNAL_PATTERN = /^SIG[A-Z0-9]{1,16}$/;
const MIME_TYPE_PATTERN =
  /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*(?:;[\x20-\x7e]*)?$/;
const MIN_EXIT_CODE = -(2 ** 31);
const MAX_EXIT_CODE = 2 ** 32 - 1;

// 【補足】列挙値の配列を `as const` で定義し、下の `(typeof X)[number]` で文字列リテラルのユニオン型を
// 導出している（実行時の配列と型の両方を 1 か所で定義する TS の定番パターン。Java の enum に相当）。
const EXECUTION_STATUSES = [
  'success',
  'error',
  'cancelled',
  'unknown',
] as const;
const CAPTURE_SCOPES = ['process_pty', 'process_pipes', 'tool_native'] as const;
const CAPTURE_POLICIES = ['complete_required', 'best_effort'] as const;
const CAPTURE_STATUSES = [
  'pending',
  'complete',
  'partial',
  'unavailable',
] as const;
const CAPTURE_REASONS = [
  'quota_exhausted',
  'size_limit',
  'producer_lost',
  'storage_failed',
  'cancelled',
] as const;
const ROLES = ['stdout', 'stderr', 'pty', 'result', 'attachment'] as const;
const STREAM_STATES = ['open', 'sealed', 'incomplete'] as const;
const RESULT_EXECUTION_STATUSES = [
  'not_started',
  'success',
  'error',
  'cancelled',
] as const;
const DELIVERY_STATUSES = ['pending', 'committed', 'blocked'] as const;

const MANIFEST_KEYS = [
  'bindingGeneration',
  'callId',
  'captureId',
  'capturePolicy',
  'captureReason',
  'captureScope',
  'captureStatus',
  'contents',
  'executionCallId',
  'executionStatus',
  'exitCode',
  'invocationDigest',
  'revision',
  'sessionId',
  'signal',
  'tenantId',
  'toolResult',
  'turnId',
  'type',
  'upstreamTruncated',
] as const;
const DESCRIPTOR_KEYS = [
  'body',
  'byteLength',
  'digest',
  'missingRanges',
  'mimeType',
  'role',
  'state',
  'streamId',
] as const;
const PAGE_REFERENCE_KEYS = ['byteLength', 'ref', 'segmentCount'] as const;
const PAGE_KEYS = [
  'captureId',
  'firstOrdinal',
  'offset',
  'segments',
  'streamId',
  'toolResult',
  'type',
] as const;
const SEGMENT_KEYS = ['byteLength', 'digest'] as const;
const RANGE_KEYS = ['end', 'start'] as const;
const CAPTURE_KEYS = [
  'captureReason',
  'captureStatus',
  'deliveryStatus',
  'manifest',
  'previewTruncated',
] as const;
/** The fields that no revision of a capture may change. （キャプチャのどのリビジョンでも変更してはならないフィールド） */
const FIXED_KEYS = [
  'tenantId',
  'sessionId',
  'turnId',
  'executionCallId',
  'callId',
  'invocationDigest',
  'bindingGeneration',
  'captureId',
  'captureScope',
  'capturePolicy',
] as const;

export type ToolResultExecutionStatus = (typeof EXECUTION_STATUSES)[number];
export type ToolResultCaptureScope = (typeof CAPTURE_SCOPES)[number];
export type ToolResultCapturePolicy = (typeof CAPTURE_POLICIES)[number];
export type ToolResultCaptureStatus = (typeof CAPTURE_STATUSES)[number];
export type ToolResultCaptureReason = (typeof CAPTURE_REASONS)[number];
export type ToolResultRole = (typeof ROLES)[number];
export type ToolResultStreamState = (typeof STREAM_STATES)[number];
export type ToolResultDeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export interface ToolResultPageReference {
  readonly ref: ManagedSessionDurableRef;
  readonly segmentCount: number;
  readonly byteLength: number;
}

// 【補足】欠落バイト範囲 [start, end)。end が null なら末尾まで（長さ不明）欠落。
export interface ToolResultMissingRange {
  readonly start: number;
  readonly end: number | null;
}

// 【補足】マニフェスト内の 1 コンテンツ（ストリーム）の記述子。body は小さな単一リソース（ref）か、
// ページ参照の列（pages）のどちらか。state は open（書き込み中）/ sealed（確定）/ incomplete（欠落あり）。
export interface ToolResultContentDescriptor {
  readonly streamId: string;
  readonly role: ToolResultRole;
  readonly mimeType: string;
  readonly state: ToolResultStreamState;
  readonly byteLength: number;
  readonly digest: string;
  readonly missingRanges: readonly ToolResultMissingRange[];
  readonly body:
    | { readonly ref: ManagedSessionDurableRef }
    | { readonly pages: readonly ToolResultPageReference[] };
}

export interface ToolResultManifest {
  readonly toolResult: typeof MANAGED_TOOL_RESULT_PROTOCOL;
  readonly type: 'manifest';
  readonly tenantId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly executionCallId: string;
  readonly callId: string;
  readonly invocationDigest: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64bit 値が Number（倍精度浮動小数点）を経由して精度を失わないようにするため） */
  readonly bindingGeneration: string;
  readonly captureId: string;
  readonly revision: number;
  readonly executionStatus: ToolResultExecutionStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly captureScope: ToolResultCaptureScope;
  readonly capturePolicy: ToolResultCapturePolicy;
  readonly captureStatus: ToolResultCaptureStatus;
  readonly captureReason: ToolResultCaptureReason | null;
  readonly upstreamTruncated: boolean;
  readonly contents: readonly ToolResultContentDescriptor[];
}

export interface ToolResultSegment {
  readonly byteLength: number;
  readonly digest: string;
}

export interface ToolResultPage {
  readonly toolResult: typeof MANAGED_TOOL_RESULT_PROTOCOL;
  readonly type: 'page';
  readonly captureId: string;
  readonly streamId: string;
  readonly firstOrdinal: number;
  readonly offset: number;
  readonly segments: readonly ToolResultSegment[];
}

export interface ToolResultCapture {
  // 【補足】Exclude<T, U> はユニオン型 T から U を除く型演算（ここでは 'pending' を除外して 'detached' を追加）。
  /** 'detached': a settled call whose output streams through its own record. （'detached': 呼び出し自体は確定済みで、出力は独自のレコードを通じて流れ続けるもの） */
  readonly captureStatus:
    | Exclude<ToolResultCaptureStatus, 'pending'>
    | 'detached';
  readonly captureReason: ToolResultCaptureReason | null;
  readonly manifest: ManagedSessionDurableRef | null;
  readonly previewTruncated: boolean;
  readonly deliveryStatus: ToolResultDeliveryStatus;
}

/** The settled result of a Tool v3 call: Tool v2's result plus `capture`. （Tool v3 呼び出しの確定結果。Tool v2 の結果に `capture` を加えたもの） */
export interface ToolResultEnvelope {
  readonly executionStatus: (typeof RESULT_EXECUTION_STATUSES)[number];
  readonly responseParts: readonly unknown[];
  readonly error?: { readonly message: string; readonly type?: string };
  /** Null exactly when the call did not start. （呼び出しが開始されなかったときに限り null） */
  readonly capture: ToolResultCapture | null;
}

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

/**
 * Copies an object's fields when its own keys are `keys`, plus any of
 * `optional`, so every later check and use reads one snapshot.
 *
 * 日本語
 * オブジェクト自身のキーが `keys`（`optional` に含まれるものは省略可）とちょうど一致する場合に
 * フィールドをコピーする。以後の検証と利用がすべて同じ 1 つのスナップショットを読むようにするため。
 * 【補足】コピーするのは、getter 等で検証後に値が変わる（TOCTOU）ことを防ぐ意図と考えられる【推測】。
 */
function closed<Key extends string>(
  value: unknown,
  keys: readonly Key[],
  label: string,
  optional: readonly Key[] = [],
): Record<Key, unknown> {
  if (typeof value !== 'object' || value === null) {
    fail(`${label} must be a JSON object.`);
  }
  // An array fails here too, since its prototype is Array.prototype.
  // 配列もここで弾かれる（プロトタイプが Array.prototype のため）。
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${label} must be a plain JSON object.`);
  }
  const present = Object.keys(value);
  if (
    present.some((key) => !keys.includes(key as Key)) ||
    keys.some((key) => !optional.includes(key) && !present.includes(key))
  ) {
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  }
  const snapshot = {} as Record<Key, unknown>;
  for (const key of present as Key[]) {
    snapshot[key] = (value as Record<Key, unknown>)[key];
  }
  return snapshot;
}

// 【補足】以下は小さな検証ヘルパー群。いずれも不正なら fail() で ManagedSessionRecordError を投げ、
// 正しければ（必要なら正規化・freeze した）値を返す。label はエラーメッセージ中のフィールド名。
function list(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(`${label} must be an array.`);
  if (value.length > max) fail(`${label} has more than ${max} entries.`);
  return [...value];
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function exactly<T>(value: unknown, expected: T, label: string): T {
  if (value !== expected) fail(`${label} must be ${String(expected)}.`);
  return expected;
}

function id(value: unknown, label: string): string {
  return assertManagedSessionStableId(value as ManagedSessionJsonValue, label);
}

// The raw model tool-call id lands in ma_tool_execution.tool_call_id
// VARCHAR(128). The shared stable-id rule (maxIdBytes) stays 512 for the
// other id fields; only callId converges to the 128-character column bound.
// モデルが出した生のツール呼び出し ID は ma_tool_execution.tool_call_id VARCHAR(128) 列に格納される。
// 共通の安定 ID 規則（maxIdBytes）は他の ID フィールドでは 512 のままで、callId だけが
// 128 文字の列上限に合わせられる。
function toolCallId(value: unknown, label: string): string {
  const callId = id(value, label);
  if (callId.length > 128) {
    fail(`${label} exceeds the 128-character tool-call bound.`);
  }
  return callId;
}

function token(value: unknown, label: string): string {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    fail(`${label} must match ${TOKEN_PATTERN.source}.`);
  }
  return value;
}

function count(value: unknown, label: string, min = 0, max?: number): number {
  const number = assertManagedSessionSequence(
    value as ManagedSessionJsonValue,
    label,
  );
  if (number < min || (max !== undefined && number > max)) {
    fail(`${label} is out of range.`);
  }
  return number;
}

function digest(value: unknown, label: string): string {
  return assertManagedSessionDigest(value as ManagedSessionJsonValue, label);
}

function flag(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label} must be a boolean.`);
  return value;
}

function generation(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !GENERATION_PATTERN.test(value) ||
    BigInt(value) > MAX_GENERATION
  ) {
    fail(`${label} must be canonical decimal text from 1 to 2^63-1.`);
  }
  return value;
}

function reference(
  value: unknown,
  label: string,
  kind: string,
  maxBytes?: number,
): ManagedSessionDurableRef {
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    label,
  );
  if (ref.kind !== kind || ref.schemaVersion !== 1) {
    fail(`${label} must reference ${kind} version 1.`);
  }
  if (
    maxBytes !== undefined &&
    (ref.byteLength < 1 || ref.byteLength > maxBytes)
  ) {
    fail(`${label} must be 1 to ${maxBytes} bytes.`);
  }
  return Object.freeze(ref);
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

function parseExitCode(value: unknown): number {
  if (
    !Number.isInteger(value) ||
    (value as number) < MIN_EXIT_CODE ||
    (value as number) > MAX_EXIT_CODE
  ) {
    fail('manifest.exitCode must be an integer from -2^31 to 2^32-1.');
  }
  return value as number;
}

function parseSignal(value: unknown): string {
  if (typeof value !== 'string' || !SIGNAL_PATTERN.test(value)) {
    fail('manifest.signal must be SIG followed by 1 to 16 of [A-Z0-9].');
  }
  return value;
}

function parseMimeType(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length > LIMITS.maxMimeTypeLength ||
    !MIME_TYPE_PATTERN.test(value)
  ) {
    fail(`${label} must be a lowercase MIME type of at most 255 characters.`);
  }
  return value;
}

function parseMissingRanges(
  value: unknown,
  state: ToolResultStreamState,
  byteLength: number,
  label: string,
): readonly ToolResultMissingRange[] {
  const ranges = list(value, label, state === 'incomplete' ? 1 : 0);
  return Object.freeze(
    ranges.map((item) => {
      const range = closed(item, RANGE_KEYS, `${label}[0]`);
      const start = count(range.start, `${label}[0].start`);
      const end = nullable(range.end, (end) =>
        count(end, `${label}[0].end`, start + 1),
      );
      // A v1 stream stores a prefix, so only its tail can be missing.
      // v1 のストリームは先頭からの連続部分（prefix）を保存するので、欠落しうるのは末尾だけ。
      if (start !== byteLength) {
        fail(`${label}[0].start must be the stored byte length.`);
      }
      return Object.freeze({ start, end });
    }),
  );
}

function parsePageReference(
  value: unknown,
  label: string,
): ToolResultPageReference {
  const page = closed(value, PAGE_REFERENCE_KEYS, label);
  const segmentCount = count(
    page.segmentCount,
    `${label}.segmentCount`,
    1,
    LIMITS.maxSegmentsPerPage,
  );
  return Object.freeze({
    ref: reference(
      page.ref,
      `${label}.ref`,
      MANAGED_TOOL_RESULT_KINDS.page,
      LIMITS.maxPageBytes,
    ),
    segmentCount,
    byteLength: count(
      page.byteLength,
      `${label}.byteLength`,
      segmentCount,
      segmentCount * LIMITS.maxSegmentBytes,
    ),
  });
}

// 【補足】コンテンツ記述子の検証。body は pages / ref のどちらか一方だけを持つ必要がある。
// - ref 形式: 単一リソースで確定済みの内容専用（open 状態では使えない）。長さとダイジェストが記述子と一致。
// - pages 形式: 各ページ参照のバイト数の合計が記述子の byteLength と一致。
function parseDescriptor(
  value: unknown,
  label: string,
): ToolResultContentDescriptor {
  const entry = closed(value, DESCRIPTOR_KEYS, label);
  const state = oneOf(entry.state, STREAM_STATES, `${label}.state`);
  const byteLength = count(entry.byteLength, `${label}.byteLength`);
  const streamDigest = digest(entry.digest, `${label}.digest`);
  const body = closed(entry.body, ['pages', 'ref'], `${label}.body`, [
    'pages',
    'ref',
  ]);
  const forms = Object.keys(body);
  if (forms.length !== 1) {
    fail(`${label}.body must have exactly one of pages and ref.`);
  }
  let parsedBody: ToolResultContentDescriptor['body'];
  if (forms[0] === 'ref') {
    if (state === 'open') fail(`${label}.body.ref cannot grow while open.`);
    const ref = reference(
      body.ref,
      `${label}.body.ref`,
      MANAGED_TOOL_RESULT_KINDS.content,
    );
    if (ref.byteLength !== byteLength || ref.digest !== streamDigest) {
      fail(`${label}.body.ref must hold exactly the stored bytes.`);
    }
    parsedBody = Object.freeze({ ref });
  } else {
    const pages = list(
      body.pages,
      `${label}.body.pages`,
      LIMITS.maxPagesPerStream,
    ).map((page, index) =>
      parsePageReference(page, `${label}.body.pages[${index}]`),
    );
    if (pages.reduce((sum, page) => sum + page.byteLength, 0) !== byteLength) {
      fail(`${label}.body.pages must add up to the stored byte length.`);
    }
    parsedBody = Object.freeze({ pages: Object.freeze(pages) });
  }
  return Object.freeze({
    streamId: token(entry.streamId, `${label}.streamId`),
    role: oneOf(entry.role, ROLES, `${label}.role`),
    mimeType: parseMimeType(entry.mimeType, `${label}.mimeType`),
    state,
    byteLength,
    digest: streamDigest,
    missingRanges: parseMissingRanges(
      entry.missingRanges,
      state,
      byteLength,
      `${label}.missingRanges`,
    ),
    body: parsedBody,
  });
}

/** The capture status that a manifest's descriptors imply. （マニフェストの記述子群から導かれるキャプチャ状態） */
// 【補足】判定順: open が 1 つでもあれば pending → 全部 sealed（かつ 1 つ以上）なら complete →
// 全部が「incomplete かつ 0 バイト」（空配列も含む）なら unavailable → それ以外は partial。
export function impliedStatus(
  contents: readonly ToolResultContentDescriptor[],
): ToolResultCaptureStatus {
  if (contents.some((entry) => entry.state === 'open')) return 'pending';
  if (contents.length > 0 && contents.every((e) => e.state === 'sealed')) {
    return 'complete';
  }
  if (
    contents.every(
      (entry) => entry.state === 'incomplete' && entry.byteLength === 0,
    )
  ) {
    return 'unavailable';
  }
  return 'partial';
}

// 【補足】ストリーム構成の検証: streamId の重複禁止、stdout/stderr/pty/result は各 1 つまで、
// キャプチャ範囲（scope）に合わないロールは禁止（PTY 時は stdout/stderr 不可、パイプ時は pty 不可、
// tool_native ではプロセス系ロール全部不可）。attachment は複数可。
function assertRoles(
  scope: ToolResultCaptureScope,
  contents: readonly ToolResultContentDescriptor[],
): void {
  const streams = new Set(contents.map((entry) => entry.streamId));
  if (streams.size !== contents.length) {
    fail('manifest.contents must not repeat a streamId.');
  }
  const roles = contents.map((entry) => entry.role);
  for (const role of ['stdout', 'stderr', 'pty', 'result'] as const) {
    if (roles.filter((each) => each === role).length > 1) {
      fail(`manifest.contents has more than one ${role} stream.`);
    }
  }
  const excluded: readonly ToolResultRole[] =
    scope === 'process_pty'
      ? ['stdout', 'stderr']
      : scope === 'process_pipes'
        ? ['pty']
        : ['stdout', 'stderr', 'pty'];
  if (roles.some((role) => excluded.includes(role))) {
    fail(`manifest.contents has a stream role outside ${scope}.`);
  }
}

/** Validates a manifest object and returns a frozen copy of it. （マニフェストオブジェクトを検証し、凍結（freeze）したコピーを返す） */
// 【補足】主な不変条件: captureStatus は記述子から導かれる状態（impliedStatus）と一致すること、
// captureReason は「バイトが欠けている（partial / unavailable）」ときに限り設定されること。
export function parseToolResultManifest(value: unknown): ToolResultManifest {
  const manifest = closed(value, MANIFEST_KEYS, 'manifest');
  exactly(manifest.toolResult, MANAGED_TOOL_RESULT_PROTOCOL, 'toolResult');
  exactly(manifest.type, 'manifest', 'manifest.type');
  const captureScope = oneOf(
    manifest.captureScope,
    CAPTURE_SCOPES,
    'manifest.captureScope',
  );
  const executionStatus = oneOf(
    manifest.executionStatus,
    EXECUTION_STATUSES,
    'manifest.executionStatus',
  );
  const exitCode = nullable(manifest.exitCode, parseExitCode);
  const signal = nullable(manifest.signal, parseSignal);
  // Without a process, or before its outcome is known, neither is recorded.
  // プロセスが無い場合（tool_native）や結果がまだ分からない場合（unknown）は、終了コードもシグナルも記録しない。
  // 【補足】それ以外の場合は、終了コードとシグナルの両方が同時に設定されることはない（どちらか一方か両方 null）。
  if (
    captureScope === 'tool_native' || executionStatus === 'unknown'
      ? exitCode !== null || signal !== null
      : exitCode !== null && signal !== null
  ) {
    fail('manifest.exitCode and manifest.signal do not fit the outcome.');
  }
  const contents = Object.freeze(
    list(manifest.contents, 'manifest.contents', LIMITS.maxContents).map(
      (entry, index) => parseDescriptor(entry, `manifest.contents[${index}]`),
    ),
  );
  assertRoles(captureScope, contents);
  const captureStatus = oneOf(
    manifest.captureStatus,
    CAPTURE_STATUSES,
    'manifest.captureStatus',
  );
  if (captureStatus !== impliedStatus(contents)) {
    fail('manifest.captureStatus does not match its streams.');
  }
  const captureReason = nullable(manifest.captureReason, (reason) =>
    oneOf(reason, CAPTURE_REASONS, 'manifest.captureReason'),
  );
  if (
    (captureReason === null) !==
    (captureStatus === 'pending' || captureStatus === 'complete')
  ) {
    fail('manifest.captureReason must be set exactly when bytes are missing.');
  }
  return Object.freeze({
    toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
    type: 'manifest',
    tenantId: id(manifest.tenantId, 'manifest.tenantId'),
    sessionId: id(manifest.sessionId, 'manifest.sessionId'),
    turnId: id(manifest.turnId, 'manifest.turnId'),
    executionCallId: id(manifest.executionCallId, 'manifest.executionCallId'),
    callId: toolCallId(manifest.callId, 'manifest.callId'),
    invocationDigest: id(
      manifest.invocationDigest,
      'manifest.invocationDigest',
    ),
    bindingGeneration: generation(
      manifest.bindingGeneration,
      'manifest.bindingGeneration',
    ),
    captureId: token(manifest.captureId, 'manifest.captureId'),
    revision: count(manifest.revision, 'manifest.revision', 1),
    executionStatus,
    exitCode,
    signal,
    captureScope,
    capturePolicy: oneOf(
      manifest.capturePolicy,
      CAPTURE_POLICIES,
      'manifest.capturePolicy',
    ),
    captureStatus,
    captureReason,
    upstreamTruncated: flag(
      manifest.upstreamTruncated,
      'manifest.upstreamTruncated',
    ),
    contents,
  });
}

// 【補足】サイズ上限 → 厳格な UTF-8 デコード → JSON 解析、の順でバイト列を値に変換する共通処理。
function parseBoundedJson(bytes: Uint8Array, maxBytes: number): unknown {
  if (bytes.byteLength > maxBytes) {
    fail(`record exceeds ${maxBytes} bytes.`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return fail('record is not UTF-8.');
  }
  return parseManagedSessionRecordJson(text, maxBytes);
}

/** Parses a manifest resource body of at most 64 KiB. （最大 64KiB のマニフェストリソース本体を解析する） */
export function parseToolResultManifestBytes(
  bytes: Uint8Array,
): ToolResultManifest {
  return parseToolResultManifest(
    parseBoundedJson(bytes, LIMITS.maxManifestBytes),
  );
}

/** Validates a page object and returns a frozen copy of it. （ページオブジェクトを検証し、凍結したコピーを返す） */
// 【補足】セグメントは 1 個以上、各セグメントは 1 バイト〜16MiB。firstOrdinal は全セグメントが
// ordinal 上限内に収まる範囲で、offset + 総バイト数が安全な整数範囲に収まることも確認する。
export function parseToolResultPage(value: unknown): ToolResultPage {
  const page = closed(value, PAGE_KEYS, 'page');
  exactly(page.toolResult, MANAGED_TOOL_RESULT_PROTOCOL, 'page.toolResult');
  exactly(page.type, 'page', 'page.type');
  const segments = list(
    page.segments,
    'page.segments',
    LIMITS.maxSegmentsPerPage,
  ).map((item, index) => {
    const segment = closed(item, SEGMENT_KEYS, `page.segments[${index}]`);
    return Object.freeze({
      byteLength: count(
        segment.byteLength,
        `page.segments[${index}].byteLength`,
        1,
        LIMITS.maxSegmentBytes,
      ),
      digest: digest(segment.digest, `page.segments[${index}].digest`),
    });
  });
  if (segments.length === 0) fail('page.segments must not be empty.');
  const firstOrdinal = count(
    page.firstOrdinal,
    'page.firstOrdinal',
    0,
    LIMITS.maxOrdinal + 1 - segments.length,
  );
  const offset = count(page.offset, 'page.offset');
  count(
    offset + segments.reduce((sum, segment) => sum + segment.byteLength, 0),
    'page end',
  );
  return Object.freeze({
    toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
    type: 'page',
    captureId: token(page.captureId, 'page.captureId'),
    streamId: token(page.streamId, 'page.streamId'),
    firstOrdinal,
    offset,
    segments: Object.freeze(segments),
  });
}

/** Parses a page resource body of at most 256 KiB. （最大 256KiB のページリソース本体を解析する） */
export function parseToolResultPageBytes(bytes: Uint8Array): ToolResultPage {
  return parseToolResultPage(parseBoundedJson(bytes, LIMITS.maxPageBytes));
}

// 【補足】検証エラー（ManagedSessionRecordError）だけを undefined に変換し、それ以外の例外は再送出する。
// is〜 系の真偽判定関数で「不正なら false」とするために使う。
function attempt<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return undefined;
    throw error;
  }
}

function pagesOf(
  entry: ToolResultContentDescriptor,
): readonly ToolResultPageReference[] | undefined {
  return 'pages' in entry.body ? entry.body.pages : undefined;
}

/**
 * Whether `page` is page `pageIndex` of stream `streamIndex` in `manifest`:
 * the same capture and stream, the position that the earlier pages imply,
 * and the segment count and byte total that its reference records.
 *
 * 日本語
 * `page` が `manifest` 内のストリーム `streamIndex` のページ `pageIndex` であるかどうか:
 * 同じキャプチャ・同じストリームであり、それより前のページから導かれる位置（firstOrdinal / offset）にあり、
 * 参照に記録されたセグメント数とバイト合計に一致すること。
 * 【補足】resource-tool-result-store.ts の readRange() で、読んだページが正しい位置のものか確認するのに使われる。
 */
export function isToolResultPageAt(
  manifest: unknown,
  streamIndex: number,
  pageIndex: number,
  page: unknown,
): boolean {
  const parsedManifest = attempt(() => parseToolResultManifest(manifest));
  const parsedPage = attempt(() => parseToolResultPage(page));
  const entry = parsedManifest?.contents[streamIndex];
  const pages = entry && pagesOf(entry);
  const slot = pages?.[pageIndex];
  if (!parsedManifest || !parsedPage || !entry || !pages || !slot) {
    return false;
  }
  const earlier = pages.slice(0, pageIndex);
  return (
    parsedPage.captureId === parsedManifest.captureId &&
    parsedPage.streamId === entry.streamId &&
    parsedPage.firstOrdinal ===
      earlier.reduce((sum, each) => sum + each.segmentCount, 0) &&
    parsedPage.offset ===
      earlier.reduce((sum, each) => sum + each.byteLength, 0) &&
    parsedPage.segments.length === slot.segmentCount &&
    parsedPage.segments.reduce((sum, each) => sum + each.byteLength, 0) ===
      slot.byteLength
  );
}

// 【補足】JSON 文字列化して比較する簡易な深い等価判定（キー順序も一致する前提。パース済みの値同士なら成り立つ）。
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// 【補足】記述子の更新が「追記のみ」の正当な継続かを判定する。
// - streamId / role / mimeType は不変。open でなくなった（確定済みの）記述子は完全一致のみ可。
// - open の記述子は pages 形式のまま、ページ数が減らず、最後以外のページは不変、
//   最後のページはセグメント数・バイト数が減らないこと。同じ長さでダイジェストだけ変わるのは不可。
function isDescriptorSuccessor(
  previous: ToolResultContentDescriptor,
  next: ToolResultContentDescriptor,
): boolean {
  if (
    previous.streamId !== next.streamId ||
    previous.role !== next.role ||
    previous.mimeType !== next.mimeType
  ) {
    return false;
  }
  if (previous.state !== 'open') return sameJson(previous, next);
  const before = pagesOf(previous) ?? [];
  const after = pagesOf(next);
  // The page rules below also keep byteLength from shrinking.
  // 下のページ規則によって byteLength が縮まないことも保証される。
  if (
    !after ||
    (next.byteLength === previous.byteLength &&
      next.digest !== previous.digest) ||
    after.length < before.length
  ) {
    return false;
  }
  const last = before.length - 1;
  return before.every((page, index) =>
    index < last
      ? sameJson(page, after[index])
      : after[index].segmentCount >= page.segmentCount &&
        after[index].byteLength >= page.byteLength,
  );
}

/**
 * Whether `next` continues the same capture as `previous`: the same
 * capture identity, a later revision, and a contents chain that only
 * extends what the earlier revision recorded. This is the integrity a
 * record's output advance insists on — a higher number from another
 * capture would chain the record's view to bytes the capture never wrote.
 * Unlike `isToolResultManifestSuccessor` this admits a gap: when one
 * forward inside the funnel throws once, the missed revision carries
 * nothing the next revision does not already extend, by construction, so
 * the record goes forward by it.
 *
 * 日本語
 * `next` が `previous` と同じキャプチャの続きであるかどうか: キャプチャの識別子が同じで、リビジョンが後であり、
 * コンテンツの連鎖が前のリビジョンの記録を延長するだけであること。これはレコードの出力を前進させる際に
 * 要求される整合性である — 別のキャプチャのより大きな番号を受け入れると、そのキャプチャが一度も
 * 書いていないバイトにレコードの見え方を結び付けてしまう。
 * `isToolResultManifestSuccessor` と異なり、こちらはリビジョンの飛び（gap）を許す: ファネル（funnel）内の
 * 転送が一度例外を投げた場合でも、取りこぼしたリビジョンは構造上、次のリビジョンが既に延長している内容しか
 * 持たないので、レコードはそれを飛ばして前進できる。
 */
export function isToolResultManifestChainLink(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseToolResultManifest(previous));
  const after = attempt(() => parseToolResultManifest(next));
  return (
    !!before &&
    !!after &&
    FIXED_KEYS.every((key) => before[key] === after[key]) &&
    after.revision > before.revision &&
    after.contents.length >= before.contents.length &&
    before.contents.every((entry, index) =>
      isDescriptorSuccessor(entry, after.contents[index]),
    )
  );
}

/**
 * Whether `next` may follow `previous` as the next revision of one capture:
 * a pending revision's successor may only extend what it recorded; a fully
 * sealed revision gets exactly one — the revision that names the physical
 * end over byte-for-byte identical descriptors, never a newer story.
 *
 * 日本語
 * `next` が 1 つのキャプチャの次のリビジョンとして `previous` の後に続けられるかどうか:
 * pending のリビジョンの後継は、記録済みの内容を延長することしかできない。完全に封印（sealed）された
 * リビジョンには後継がちょうど 1 つだけ許される — バイト単位で同一の記述子のまま、物理的な終了
 * （実行結果）を明記するリビジョンであり、別の新しい内容を語るものは決して許されない。
 * 【補足】条件: revision がちょうど +1、FIXED_KEYS 不変、upstreamTruncated は true→false に戻らない、
 * コンテンツ数は減らない。pending の場合、実行結果が既知ならそれも不変。
 */
export function isToolResultManifestSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseToolResultManifest(previous));
  const after = attempt(() => parseToolResultManifest(next));
  if (
    !before ||
    !after ||
    after.revision !== before.revision + 1 ||
    FIXED_KEYS.some((key) => before[key] !== after[key]) ||
    (before.upstreamTruncated && !after.upstreamTruncated) ||
    after.contents.length < before.contents.length
  ) {
    return false;
  }
  if (before.captureStatus === 'pending') {
    if (
      before.executionStatus !== 'unknown' &&
      (before.executionStatus !== after.executionStatus ||
        before.exitCode !== after.exitCode ||
        before.signal !== after.signal)
    ) {
      return false;
    }
    return before.contents.every((entry, index) =>
      isDescriptorSuccessor(entry, after.contents[index]),
    );
  }
  // The settle-family transition, one and only one leg: still previews
  // nothing of the physical end → exactly the revision that names it.
  // 確定（settle）系の遷移で、許されるのはただ 1 段だけ: 物理的な終了をまだ何も示していない状態 →
  // それを明記するちょうど 1 つのリビジョン。
  // 【補足】つまり「complete かつ executionStatus=unknown（終了コード等なし）」から、
  // コンテンツは完全に同一のまま executionStatus（と必要なら終了コード/シグナル）を確定させる遷移のみ許可する。
  // partial / unavailable のリビジョンには後継が無い。
  return (
    before.captureStatus === 'complete' &&
    before.executionStatus === 'unknown' &&
    before.exitCode === null &&
    before.signal === null &&
    after.executionStatus !== 'unknown' &&
    sameJson(before.contents, after.contents)
  );
}

/**
 * Whether `next` may replace `previous` as the last page of an open stream:
 * the same position, and every earlier segment unchanged.
 *
 * 日本語
 * open なストリームの最後のページとして、`next` が `previous` を置き換えてよいかどうか:
 * 位置が同じで、それまでのセグメントがすべて変わっていないこと（末尾への追加のみ可）。
 */
export function isToolResultPageSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseToolResultPage(previous));
  const after = attempt(() => parseToolResultPage(next));
  return (
    !!before &&
    !!after &&
    before.captureId === after.captureId &&
    before.streamId === after.streamId &&
    before.firstOrdinal === after.firstOrdinal &&
    before.offset === after.offset &&
    before.segments.every(
      (segment, index) =>
        after.segments[index]?.byteLength === segment.byteLength &&
        after.segments[index]?.digest === segment.digest,
    )
  );
}

// 【補足】エンベロープ内の capture の検証。規則:
// - captureReason は complete / detached 以外のときだけ必須（complete / detached では null でなければならない）。
// - manifest 参照は unavailable / detached 以外で必須、detached では必ず null。
function parseCapture(value: unknown): ToolResultCapture {
  const capture = closed(value, CAPTURE_KEYS, 'result.capture');
  const captureStatus = oneOf(
    capture.captureStatus,
    ['complete', 'partial', 'unavailable', 'detached'] as const,
    'result.capture.captureStatus',
  );
  const captureReason = nullable(capture.captureReason, (reason) =>
    oneOf(reason, CAPTURE_REASONS, 'result.capture.captureReason'),
  );
  const reasonless =
    captureStatus === 'complete' || captureStatus === 'detached';
  if ((captureReason === null) !== reasonless) {
    fail(
      'result.capture.captureReason must be set unless the capture is complete or detached.',
    );
  }
  const manifest = nullable(capture.manifest, (ref) =>
    reference(
      ref,
      'result.capture.manifest',
      MANAGED_TOOL_RESULT_KINDS.manifest,
      LIMITS.maxManifestBytes,
    ),
  );
  if (
    manifest === null &&
    captureStatus !== 'unavailable' &&
    captureStatus !== 'detached'
  ) {
    fail(
      'result.capture.manifest is required unless the capture is unavailable or detached.',
    );
  }
  if (manifest !== null && captureStatus === 'detached') {
    fail('result.capture.manifest must be null while the capture is detached.');
  }
  return Object.freeze({
    captureStatus,
    captureReason,
    manifest,
    previewTruncated: flag(
      capture.previewTruncated,
      'result.capture.previewTruncated',
    ),
    deliveryStatus: oneOf(
      capture.deliveryStatus,
      DELIVERY_STATUSES,
      'result.capture.deliveryStatus',
    ),
  });
}

/** Validates a settled Tool v3 result and returns a frozen copy of it. （確定した Tool v3 の結果を検証し、凍結したコピーを返す） */
// 【補足】not_started なら capture は必ず null。error は任意で、message（必須）と type（任意）は空でない文字列。
// `...(cond ? { x } : {})` はプロパティを条件付きで含めるスプレッド構文のイディオム。
export function parseToolResultEnvelope(value: unknown): ToolResultEnvelope {
  const result = closed(
    value,
    ['capture', 'error', 'executionStatus', 'responseParts'],
    'result',
    ['error'],
  );
  const executionStatus = oneOf(
    result.executionStatus,
    RESULT_EXECUTION_STATUSES,
    'result.executionStatus',
  );
  if (!Array.isArray(result.responseParts)) {
    fail('result.responseParts must be an array.');
  }
  const capture =
    executionStatus === 'not_started'
      ? exactly(result.capture, null, 'result.capture')
      : parseCapture(result.capture);
  let error: ToolResultEnvelope['error'];
  if ('error' in result) {
    const fields = closed(result.error, ['message', 'type'], 'result.error', [
      'type',
    ]);
    const text = (value: unknown, label: string) => {
      if (typeof value !== 'string' || value.length === 0) {
        fail(`${label} must be a non-empty string.`);
      }
      return value;
    };
    error = Object.freeze({
      message: text(fields.message, 'result.error.message'),
      ...('type' in fields
        ? { type: text(fields.type, 'result.error.type') }
        : {}),
    });
  }
  return Object.freeze({
    executionStatus,
    responseParts: Object.freeze([...result.responseParts]),
    ...(error ? { error } : {}),
    capture,
  });
}

/**
 * Whether a settled result agrees with the final manifest revision it
 * references: the same outcome and the same concluded capture.
 *
 * 日本語
 * 確定した結果が、それが参照する最終マニフェストリビジョンと一致しているかどうか:
 * 同じ実行結果で、同じ結論のキャプチャ状態・理由であること。
 */
export function isToolResultEnvelopeOf(
  result: unknown,
  manifest: unknown,
): boolean {
  const envelope = attempt(() => parseToolResultEnvelope(result));
  const parsed = attempt(() => parseToolResultManifest(manifest));
  return (
    !!envelope?.capture?.manifest &&
    !!parsed &&
    parsed.executionStatus === envelope.executionStatus &&
    parsed.captureStatus === envelope.capture.captureStatus &&
    parsed.captureReason === envelope.capture.captureReason
  );
}

// 【補足】以下はセグメントストア（ToolResultSegmentStore）の要求・応答の型。
// 応答は ok / refused の判別共用体で、refused の理由コードは invalid（形式不正）/ conflict（状態矛盾）/
// digest_mismatch（ダイジェスト不一致）の 3 種類。
export type ToolResultStoreCode =
  | 'managed_tool_result_invalid'
  | 'managed_tool_result_conflict'
  | 'managed_tool_result_digest_mismatch';

export type ToolResultStoreOutcome<Result> =
  | { readonly status: 'ok'; readonly result: Result }
  | { readonly status: 'refused'; readonly code: ToolResultStoreCode };

export interface ToolResultSegmentReceipt {
  readonly ordinal: number;
  readonly byteLength: number;
  readonly digest: string;
}

export interface ToolResultSealReceipt {
  readonly segmentCount: number;
  readonly byteLength: number;
  readonly digest: string;
}

export interface ToolResultPrefix extends ToolResultSealReceipt {
  readonly sealed: boolean;
}

export interface ToolResultPublishRequest {
  readonly captureId: string;
  readonly streamId: string;
  readonly ordinal: number;
  readonly bytes: Uint8Array;
  readonly expectedDigest: string | null;
}

export interface ToolResultSealRequest extends ToolResultSealReceipt {
  readonly captureId: string;
  readonly streamId: string;
}

export interface ToolResultPrefixRequest {
  readonly captureId: string;
  readonly streamId: string;
}

/** Shared request gates for the in-memory ledger and the local store. （インメモリ台帳とローカルストアで共有する要求の検証関門） */
// 【補足】publish 要求: bytes は 1 バイト〜16MiB の Uint8Array、digest は任意（あれば受信データと照合される）。
// 下の seal / prefix 要求のパーサーも同様に、このファイルの ToolResultSegmentLedger（インメモリ台帳）と
// local-managed-tool-result-store.ts（ローカルストア）のほか、resource-tool-result-store.ts や
// packages/cli/src/serve/remote-shell-result-publication.ts からも使われる。
export function parseToolResultPublishRequest(
  request: unknown,
): ToolResultPublishRequest {
  const value = closed(
    request,
    ['bytes', 'captureId', 'digest', 'ordinal', 'streamId'],
    'publish',
    ['digest'],
  );
  const bytes = value.bytes;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 1 ||
    bytes.byteLength > LIMITS.maxSegmentBytes
  ) {
    fail('publish.bytes must be 1 to 16 MiB.');
  }
  return {
    captureId: token(value.captureId, 'captureId'),
    streamId: token(value.streamId, 'streamId'),
    ordinal: count(value.ordinal, 'publish.ordinal', 0, LIMITS.maxOrdinal),
    bytes,
    expectedDigest:
      'digest' in value ? digest(value.digest, 'publish.digest') : null,
  };
}

export function parseToolResultSealRequest(
  request: unknown,
): ToolResultSealRequest {
  const value = closed(
    request,
    ['byteLength', 'captureId', 'digest', 'segmentCount', 'streamId'],
    'seal',
  );
  return {
    captureId: token(value.captureId, 'captureId'),
    streamId: token(value.streamId, 'streamId'),
    segmentCount: count(
      value.segmentCount,
      'seal.segmentCount',
      0,
      LIMITS.maxOrdinal + 1,
    ),
    byteLength: count(value.byteLength, 'seal.byteLength'),
    digest: digest(value.digest, 'seal.digest'),
  };
}

export function parseToolResultPrefixRequest(
  request: unknown,
): ToolResultPrefixRequest {
  const value = closed(request, ['captureId', 'streamId'], 'prefix');
  return {
    captureId: token(value.captureId, 'captureId'),
    streamId: token(value.streamId, 'streamId'),
  };
}

function refused(code: ToolResultStoreCode): ToolResultStoreOutcome<never> {
  return Object.freeze({ status: 'refused', code });
}

function ok<Result>(result: Result): ToolResultStoreOutcome<Result> {
  return Object.freeze({ status: 'ok', result: Object.freeze(result) });
}

function sha256(chunks: readonly Uint8Array[]): string {
  const hash = createHash('sha256');
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest('hex');
}

interface Stream {
  readonly segments: Map<number, Uint8Array>;
  seal?: ToolResultSealReceipt;
}

/**
 * The segment store semantics in memory: the reference that every segment
 * store must answer alike. Lengths and digests come from the received bytes;
 * a caller's digest is only compared. A refused operation records nothing.
 *
 * 日本語
 * セグメントストアの意味論をメモリ上で実装したもの: すべてのセグメントストアが同じように応答すべき
 * 参照実装である。長さとダイジェストは受信したバイトから計算し、呼び出し側のダイジェストは比較にのみ使う。
 * 拒否された操作は何も記録しない。
 * 【補足】`#streams` は JavaScript のネイティブ private フィールド（Java の private と同様に外部から不可視。
 * TS の `private` は型チェックのみだが `#` は実行時にも隠蔽される）。
 * 【補足】ResourceToolResultSegmentStore と異なり、ここでは ordinal の順不同の publish も受け付け、
 * seal 時に 0〜segmentCount-1 が揃っていることを確認する。
 */
export class ToolResultSegmentLedger {
  readonly #streams = new Map<string, Stream>();

  publish(request: unknown): ToolResultStoreOutcome<ToolResultSegmentReceipt> {
    const fields = attempt(() => parseToolResultPublishRequest(request));
    if (!fields) return refused('managed_tool_result_invalid');
    const bytes = Uint8Array.from(fields.bytes);
    const received = sha256([bytes]);
    if (fields.expectedDigest !== null && fields.expectedDigest !== received) {
      return refused('managed_tool_result_digest_mismatch');
    }
    const key = streamKey(fields);
    const stream = this.#streams.get(key);
    const stored = stream?.segments.get(fields.ordinal);
    if (stored) {
      return sha256([stored]) === received &&
        stored.byteLength === bytes.byteLength
        ? ok(segmentReceipt(fields.ordinal, stored))
        : refused('managed_tool_result_conflict');
    }
    if (stream?.seal && fields.ordinal >= stream.seal.segmentCount) {
      return refused('managed_tool_result_conflict');
    }
    const target: Stream = stream ?? { segments: new Map() };
    target.segments.set(fields.ordinal, bytes);
    this.#streams.set(key, target);
    return ok(segmentReceipt(fields.ordinal, bytes));
  }

  seal(request: unknown): ToolResultStoreOutcome<ToolResultSealReceipt> {
    const fields = attempt(() => parseToolResultSealRequest(request));
    if (!fields) return refused('managed_tool_result_invalid');
    const wanted = {
      segmentCount: fields.segmentCount,
      byteLength: fields.byteLength,
      digest: fields.digest,
    };
    const key = streamKey(fields);
    const stream: Stream = this.#streams.get(key) ?? {
      segments: new Map(),
    };
    if (stream.seal) {
      return sameJson(stream.seal, wanted)
        ? ok({ ...stream.seal })
        : refused('managed_tool_result_conflict');
    }
    const ordinals = [...stream.segments.keys()];
    if (
      ordinals.length !== fields.segmentCount ||
      ordinals.some((ordinal) => ordinal >= fields.segmentCount)
    ) {
      return refused('managed_tool_result_conflict');
    }
    const chunks = ordinals
      .sort((left, right) => left - right)
      .map((ordinal) => stream.segments.get(ordinal)!);
    if (
      chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0) !==
        fields.byteLength ||
      sha256(chunks) !== fields.digest
    ) {
      return refused('managed_tool_result_digest_mismatch');
    }
    stream.seal = Object.freeze(wanted);
    this.#streams.set(key, stream);
    return ok({ ...wanted });
  }

  /** The verified prefix: the stored segments from ordinal 0 without a gap. （検証済みの先頭部分: ordinal 0 から欠番なく連続して保存されているセグメント群） */
  prefix(request: unknown): ToolResultStoreOutcome<ToolResultPrefix> {
    const fields = attempt(() => parseToolResultPrefixRequest(request));
    if (fields === undefined) return refused('managed_tool_result_invalid');
    const key = streamKey(fields);
    const stream = this.#streams.get(key);
    const chunks: Uint8Array[] = [];
    for (
      let chunk = stream?.segments.get(0);
      chunk;
      chunk = stream?.segments.get(chunks.length)
    ) {
      chunks.push(chunk);
    }
    return ok({
      segmentCount: chunks.length,
      byteLength: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
      digest: sha256(chunks),
      sealed: stream?.seal !== undefined,
    });
  }
}

function streamKey(fields: {
  readonly captureId?: unknown;
  readonly streamId?: unknown;
}): string {
  // Tokens never contain a slash, so the key cannot be ambiguous.
  // トークンにはスラッシュが含まれないので、連結したキーが曖昧になることはない。
  return `${token(fields.captureId, 'captureId')}/${token(
    fields.streamId,
    'streamId',
  )}`;
}

function segmentReceipt(
  ordinal: number,
  bytes: Uint8Array,
): ToolResultSegmentReceipt {
  return { ordinal, byteLength: bytes.byteLength, digest: sha256([bytes]) };
}
