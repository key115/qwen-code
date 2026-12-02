/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ツール公開（tool publication）」プロトコル
// （managed-tool-publication/1）のワイヤ形式（JSON）の型定義と厳格なパーサー群。
// シェル（run_shell_command）やモニター（monitor）の出力キャプチャを、外部の公開先（publisher）に
// 予約（reserve）・更新（renew）・遮断（fence）・未開始で閉じる（close_not_started）ための要求と、
// その応答（grant）、およびキャプチャ対象を特定するバインディング（binding）を扱う。
// - createToolPublicationToken は packages/cli/src/serve/hosted-workspace-tool-turn.ts から呼ばれる。
// - toolPublicationManifestIdentity は original-receipt-checkpoint.ts と
//   packages/cli/src/serve/workspace-recovery-session.ts で結果マニフェストの照合に使われる。
// すべての parse 関数は「閉じた」キー集合・値域・サイズ上限を検証し、Object.freeze した不変値を返す。
import { createHash, randomBytes } from 'node:crypto';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionKey,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  assertManagedSessionTime,
  MANAGED_SESSION_LIMITS,
  managedSessionKeysEqual,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type { ToolResultExpectedIdentity } from './managed-tool-result-store.js';

export const TOOL_PUBLICATION_PROTOCOL = 'managed-tool-publication/1';
// 【補足】サイズ上限: maxBodyBytes=各 JSON 本体 64KiB、maxCaptureBytes=キャプチャ全体 2^41 バイト（2TiB）、
// producerBytes / admissionBytes は grant 応答でこの固定値と一致することが要求されるバッファ予算。
export const TOOL_PUBLICATION_LIMITS = Object.freeze({
  maxBodyBytes: 64 * 1024,
  maxCaptureBytes: 2 ** 41,
  producerBytes: 2 * 1024 * 1024 + 64 * 1024 + 2 * 256 * 1024,
  admissionBytes: 2 * 1024 * 1024,
});

// 【補足】公開の所有者（書き手）。writerGeneration は世代番号で、古い世代の書き手からの要求を
// 区別・排除（フェンシング）するために使われる【推測】。
export interface ToolPublicationOwner {
  readonly writerId: string;
  readonly writerGeneration: number;
}

// 【補足】1 回のツール実行キャプチャを、セッション・ターン・モデル呼び出し・引数・アクティベーション・
// チェックポイントに結び付ける識別情報一式。`typeof TOOL_PUBLICATION_PROTOCOL` は定数の
// リテラル型（'managed-tool-publication/1' という文字列そのもの）を型として使う TS 特有の書き方。
export interface ToolPublicationBinding extends ToolPublicationOwner {
  readonly publication: typeof TOOL_PUBLICATION_PROTOCOL;
  readonly publicationId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly turnId: string;
  readonly executionCallId: string;
  readonly modelCallId: string;
  readonly runtimeBindingId: string;
  readonly reference: {
    readonly sessionId: string;
    readonly promptId: string;
    readonly callId: string;
    readonly argsDigest: string;
  };
  readonly bindingGeneration: string;
  readonly captureId: string;
  readonly revision: 1;
  readonly captureScope: 'process_pipes';
  readonly capturePolicy: 'complete_required';
  readonly argsRef: ManagedSessionDurableRef;
  readonly requestDigest: string;
  readonly activationId: string;
  readonly activationEpoch: number;
  readonly intentSequence: number;
  readonly checkpointRef: ManagedSessionDurableRef;
}

// 【補足】要求は operation で判別される: reserve はバインディングとキャプチャ容量を渡して新規予約、
// renew/fence/close_not_started は既存の publicationId を指定して延長・遮断・未開始クローズを行う。
export type ToolPublicationRequest = {
  readonly publication: typeof TOOL_PUBLICATION_PROTOCOL;
  readonly sessionKey: ManagedSessionKey;
  readonly owner: ToolPublicationOwner;
} & (
  | {
      readonly operation: 'reserve';
      readonly binding: ToolPublicationBinding;
      readonly captureBytes: number;
    }
  | {
      readonly operation: 'renew' | 'fence' | 'close_not_started';
      readonly publicationId: string;
    }
);

// 【補足】公開先からの許可応答。state が OPEN のときだけ expiresAt（有効期限）を持ち、
// FENCED / NOT_STARTED では null。bindingDigest で予約時のバインディングと照合できる。
export interface ToolPublicationGrant {
  readonly publication: typeof TOOL_PUBLICATION_PROTOCOL;
  readonly publicationId: string;
  readonly bindingDigest: string;
  readonly state: 'OPEN' | 'FENCED' | 'NOT_STARTED';
  readonly expiresAt: number | null;
  readonly captureBytes: number;
  readonly producerBytes: number;
  readonly admissionBytes: number;
}

const BINDING_KEYS = [
  'publication',
  'publicationId',
  'sessionKey',
  'turnId',
  'executionCallId',
  'modelCallId',
  'runtimeBindingId',
  'reference',
  'bindingGeneration',
  'captureId',
  'revision',
  'captureScope',
  'capturePolicy',
  'argsRef',
  'requestDigest',
  'writerId',
  'writerGeneration',
  'activationId',
  'activationEpoch',
  'intentSequence',
  'checkpointRef',
] as const;

// 【補足】`asserts condition` は TS のアサーション関数: 正常に戻れば以降 condition が真であると
// 型推論される（Java には無い機能）。偽なら一律のエラーメッセージで例外を投げる。
function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid managed tool publication.');
}

// 【補足】プレーンオブジェクト（プロトタイプが Object.prototype か null）で、キー集合が keys と
// 完全一致することを確認し、浅いコピーを返す。クラスインスタンス等の混入やプロトタイプ汚染を防ぐ。
function closed(
  value: unknown,
  keys: readonly string[],
): Record<string, ManagedSessionJsonValue> {
  requireValue(value !== null && typeof value === 'object');
  requireValue(
    Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null,
  );
  const present = Object.keys(value);
  requireValue(
    present.length === keys.length &&
      present.every((key) => keys.includes(key)),
  );
  return Object.fromEntries(
    present.map((key) => [
      key,
      (value as Record<string, ManagedSessionJsonValue>)[key],
    ]),
  );
}

// 【補足】以下は値の検証ヘルパー: id=安定 ID、token=小文字英数と _- の 1〜128 文字、
// count=1 以上 max 以下の整数、wireDigest='sha256:'+64 桁 hex、ref=指定 kind の永続参照（サイズ上限付き）、
// bounded=JSON 化した全体が 64KiB 以内であることを確認して freeze。
function id(value: ManagedSessionJsonValue | undefined): string {
  return assertManagedSessionStableId(value, 'publication id');
}

function token(value: ManagedSessionJsonValue | undefined): string {
  const text = id(value);
  requireValue(/^[a-z0-9_-]{1,128}$/.test(text));
  return text;
}

function count(
  value: ManagedSessionJsonValue | undefined,
  max = Number.MAX_SAFE_INTEGER - 1,
): number {
  const result = assertManagedSessionSequence(value, 'publication count');
  requireValue(result > 0 && result <= max);
  return result;
}

function wireDigest(value: ManagedSessionJsonValue | undefined): string {
  requireValue(
    typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value),
  );
  return value;
}

function ref(
  value: ManagedSessionJsonValue | undefined,
  kind: string,
): ManagedSessionDurableRef {
  const result = assertManagedSessionDurableRef(value, 'publication ref');
  requireValue(
    result.kind === kind &&
      result.schemaVersion === 1 &&
      result.byteLength > 0 &&
      result.byteLength <=
        (kind === 'managed-checkpoint'
          ? MANAGED_SESSION_LIMITS.maxEventBytes
          : TOOL_PUBLICATION_LIMITS.maxBodyBytes),
  );
  return Object.freeze(result);
}

function bounded<T>(value: T): T {
  requireValue(
    Buffer.byteLength(JSON.stringify(value)) <=
      TOOL_PUBLICATION_LIMITS.maxBodyBytes,
  );
  return Object.freeze(value);
}

// 【補足】バインディングの検証。bindingGeneration は文字列で表した 1 以上の 64bit 符号付き整数
// （Java の long の最大値 9223372036854775807 以下）で、JS の number では精度が足りないため BigInt で比較する。
export function parseToolPublicationBinding(
  value: unknown,
): ToolPublicationBinding {
  const r = closed(value, BINDING_KEYS);
  requireValue(
    r['publication'] === TOOL_PUBLICATION_PROTOCOL &&
      r['revision'] === 1 &&
      r['captureScope'] === 'process_pipes' &&
      r['capturePolicy'] === 'complete_required',
  );
  const generation = id(r['bindingGeneration']);
  requireValue(
    /^[1-9][0-9]{0,18}$/.test(generation) &&
      BigInt(generation) <= 9223372036854775807n,
  );
  const reference = closed(r['reference'], [
    'sessionId',
    'promptId',
    'callId',
    'argsDigest',
  ]);
  return bounded({
    publication: TOOL_PUBLICATION_PROTOCOL,
    publicationId: token(r['publicationId']),
    sessionKey: Object.freeze(assertManagedSessionKey(r['sessionKey'])),
    turnId: id(r['turnId']),
    executionCallId: id(r['executionCallId']),
    modelCallId: id(r['modelCallId']),
    runtimeBindingId: id(r['runtimeBindingId']),
    reference: Object.freeze({
      sessionId: id(reference['sessionId']),
      promptId: id(reference['promptId']),
      callId: id(reference['callId']),
      argsDigest: wireDigest(reference['argsDigest']),
    }),
    bindingGeneration: generation,
    captureId: token(r['captureId']),
    revision: 1,
    captureScope: 'process_pipes',
    capturePolicy: 'complete_required',
    argsRef: ref(r['argsRef'], 'managed-tool-input'),
    requestDigest: wireDigest(r['requestDigest']),
    writerId: id(r['writerId']),
    writerGeneration: count(r['writerGeneration']),
    activationId: id(r['activationId']),
    activationEpoch: count(r['activationEpoch']),
    intentSequence: count(r['intentSequence']),
    checkpointRef: ref(r['checkpointRef'], 'managed-checkpoint'),
  });
}

// 【補足】要求の検証。operation によって許されるキー集合が変わる。reserve の場合は、
// バインディング内のセッションキー・書き手 ID・世代が要求の sessionKey / owner と一致することも確認する
// （別人・別セッションのバインディングを流用できないようにする）。
export function parseToolPublicationRequest(
  value: unknown,
): ToolPublicationRequest {
  requireValue(value !== null && typeof value === 'object');
  const operation = (value as Record<string, unknown>)['operation'];
  requireValue(
    typeof operation === 'string' &&
      ['reserve', 'renew', 'fence', 'close_not_started'].includes(operation),
  );
  const r = closed(value, [
    'publication',
    'operation',
    'sessionKey',
    'owner',
    ...(operation === 'reserve'
      ? ['binding', 'captureBytes']
      : ['publicationId']),
  ]);
  requireValue(r['publication'] === TOOL_PUBLICATION_PROTOCOL);
  const o = closed(r['owner'], ['writerId', 'writerGeneration']);
  const common = {
    publication: TOOL_PUBLICATION_PROTOCOL,
    sessionKey: Object.freeze(assertManagedSessionKey(r['sessionKey'])),
    owner: Object.freeze({
      writerId: id(o['writerId']),
      writerGeneration: count(o['writerGeneration']),
    }),
  } as const;
  if (operation === 'reserve') {
    const binding = parseToolPublicationBinding(r['binding']);
    requireValue(
      managedSessionKeysEqual(binding.sessionKey, common.sessionKey) &&
        binding.writerId === common.owner.writerId &&
        binding.writerGeneration === common.owner.writerGeneration,
    );
    return bounded({
      ...common,
      operation,
      binding,
      captureBytes: count(
        r['captureBytes'],
        TOOL_PUBLICATION_LIMITS.maxCaptureBytes,
      ),
    });
  }
  return bounded({
    ...common,
    operation: operation as 'renew' | 'fence' | 'close_not_started',
    publicationId: token(r['publicationId']),
  });
}

export function parseToolPublicationGrant(
  value: unknown,
): ToolPublicationGrant {
  const r = closed(value, [
    'publication',
    'publicationId',
    'bindingDigest',
    'state',
    'expiresAt',
    'captureBytes',
    'producerBytes',
    'admissionBytes',
  ]);
  requireValue(
    r['publication'] === TOOL_PUBLICATION_PROTOCOL &&
      typeof r['state'] === 'string' &&
      ['OPEN', 'FENCED', 'NOT_STARTED'].includes(r['state']),
  );
  requireValue(
    r['producerBytes'] === TOOL_PUBLICATION_LIMITS.producerBytes &&
      r['admissionBytes'] === TOOL_PUBLICATION_LIMITS.admissionBytes,
  );
  const expiresAt =
    r['state'] === 'OPEN'
      ? assertManagedSessionTime(r['expiresAt'], 'grant expiry')
      : null;
  requireValue(
    r['state'] === 'OPEN'
      ? expiresAt !== null && expiresAt > 0
      : r['expiresAt'] === null,
  );
  return bounded({
    publication: TOOL_PUBLICATION_PROTOCOL,
    publicationId: token(r['publicationId']),
    bindingDigest: assertManagedSessionDigest(
      r['bindingDigest'],
      'binding digest',
    ),
    state: r['state'] as ToolPublicationGrant['state'],
    expiresAt,
    captureBytes: count(
      r['captureBytes'],
      TOOL_PUBLICATION_LIMITS.maxCaptureBytes,
    ),
    producerBytes: TOOL_PUBLICATION_LIMITS.producerBytes,
    admissionBytes: TOOL_PUBLICATION_LIMITS.admissionBytes,
  });
}

// 【補足】バイト列 → 厳格な UTF-8 デコード（不正バイトで例外）→ JSON 解析 → kind に応じたパーサー、
// の順で検証する入口。オブジェクトリテラルを関数のディスパッチテーブルとして使っている。
export function parseToolPublicationBytes(
  kind: 'binding' | 'request' | 'grant',
  bytes: Uint8Array,
): ToolPublicationBinding | ToolPublicationRequest | ToolPublicationGrant {
  requireValue(bytes.byteLength <= TOOL_PUBLICATION_LIMITS.maxBodyBytes);
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const value = parseManagedSessionRecordJson(
    text,
    TOOL_PUBLICATION_LIMITS.maxBodyBytes,
  );
  return {
    binding: parseToolPublicationBinding,
    request: parseToolPublicationRequest,
    grant: parseToolPublicationGrant,
  }[kind](value);
}

// 【補足】実際にディスパッチするペイロード JSON（{ toolName, input }）がバインディングと整合するか検証する。
// 1. ツール名ごとの入力形状（許可キー・値域）を確認する。
// 2. ペイロード全体の SHA-256 が binding.requestDigest と一致すること。
// 3. input のダイジェストが binding.reference.argsDigest と一致すること。
// これにより、予約時と異なるコマンドを実行・公開することを防ぐ。
export function assertToolPublicationPayload(
  binding: ToolPublicationBinding,
  payloadJson: string,
): void {
  const parsed = parseToolPublicationBinding(binding);
  const payload = closed(
    parseManagedSessionRecordJson(payloadJson, 256 * 1024),
    ['toolName', 'input'],
  );
  requireValue(
    payload['input'] !== null &&
      typeof payload['input'] === 'object' &&
      !Array.isArray(payload['input']),
  );
  const input = payload['input'] as Record<string, ManagedSessionJsonValue>;
  const toolName = payload['toolName'];
  // H3: the detached capture family publishes background Shell and Monitor
  // payloads beside the foreground Shell; each family keeps its own closed
  // input shape.
  // H3: 切り離されたキャプチャ系統（detached capture family）は、フォアグラウンドの Shell に加えて
  // バックグラウンドの Shell と Monitor のペイロードも公開する。各系統はそれぞれ独自の閉じた入力形状を保つ。
  if (toolName === 'run_shell_command') {
    assertShellPublicationInput(input);
  } else if (toolName === 'monitor') {
    assertMonitorPublicationInput(input);
  } else {
    requireValue(false);
  }
  requireValue(
    parsed.requestDigest ===
      `sha256:${createHash('sha256').update(payloadJson).digest('hex')}` &&
      parsed.reference.argsDigest === `sha256:${managedToolDigest(input)}`,
  );
}

// 【補足】Shell 入力: command 必須、timeout は 1〜600000ms、他は任意の既知キーのみ。
function assertShellPublicationInput(
  input: Record<string, ManagedSessionJsonValue>,
): void {
  requireValue(
    typeof input['command'] === 'string' &&
      input['command'].length > 0 &&
      Object.keys(input).every((key) =>
        [
          'command',
          'timeout',
          'description',
          'is_background',
          'directory',
        ].includes(key),
      ) &&
      (input['timeout'] === undefined ||
        (Number.isInteger(input['timeout']) &&
          (input['timeout'] as number) >= 1 &&
          (input['timeout'] as number) <= 600_000)) &&
      (input['description'] === undefined ||
        typeof input['description'] === 'string') &&
      (input['is_background'] === undefined ||
        typeof input['is_background'] === 'boolean') &&
      (input['directory'] === undefined ||
        (typeof input['directory'] === 'string' &&
          input['directory'].length > 0)),
  );
}

// 【補足】Monitor 入力: command 必須、max_events は 1〜10000、idle_timeout_ms は 1〜600000。
function assertMonitorPublicationInput(
  input: Record<string, ManagedSessionJsonValue>,
): void {
  requireValue(
    typeof input['command'] === 'string' &&
      input['command'].length > 0 &&
      Object.keys(input).every((key) =>
        [
          'command',
          'description',
          'max_events',
          'idle_timeout_ms',
          'directory',
          'is_monitor',
        ].includes(key),
      ) &&
      (input['description'] === undefined ||
        typeof input['description'] === 'string') &&
      (input['is_monitor'] === undefined ||
        typeof input['is_monitor'] === 'boolean') &&
      (input['max_events'] === undefined ||
        (Number.isInteger(input['max_events']) &&
          (input['max_events'] as number) >= 1 &&
          (input['max_events'] as number) <= 10_000)) &&
      (input['idle_timeout_ms'] === undefined ||
        (Number.isInteger(input['idle_timeout_ms']) &&
          (input['idle_timeout_ms'] as number) >= 1 &&
          (input['idle_timeout_ms'] as number) <= 600_000)) &&
      (input['directory'] === undefined ||
        (typeof input['directory'] === 'string' &&
          input['directory'].length > 0)),
  );
}

export function toolPublicationBindingDigest(
  binding: ToolPublicationBinding,
): string {
  return managedToolDigest(
    parseToolPublicationBinding(binding),
    TOOL_PUBLICATION_LIMITS.maxBodyBytes,
  );
}

// 【補足】バインディングから、結果マニフェスト（managed-tool-result.ts）と照合すべき識別フィールドを作る。
// 公開された結果が本当にこのツール呼び出しのものかを確認するために使う。
export function toolPublicationManifestIdentity(
  binding: ToolPublicationBinding,
): ToolResultExpectedIdentity {
  const b = parseToolPublicationBinding(binding);
  return {
    tenantId: b.sessionKey.tenantId,
    sessionId: b.sessionKey.sessionId,
    turnId: b.turnId,
    executionCallId: b.executionCallId,
    callId: b.reference.callId,
    invocationDigest: b.reference.argsDigest,
    bindingGeneration: b.bindingGeneration,
    captureId: b.captureId,
    revision: b.revision,
  };
}

// 【補足】256bit の暗号論的乱数を base64url 文字列にした公開用トークンを生成する。
export function createToolPublicationToken(): string {
  return randomBytes(32).toString('base64url');
}
