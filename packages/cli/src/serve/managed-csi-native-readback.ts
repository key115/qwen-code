/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI ファイルワーカーが、コントロールプレーン（ランタイムブローカー）に
// 保存されている「正本（native）」の状態を読み戻す（readback）ための要求生成・応答検証を行う。
// ワーカーは受け取った HTTP 要求本文を信用せず、bind / prepare（履歴準備）/ execute（ツール実行）の
// 前に必ずこの読み戻しで「ブローカー側に記録済みの意図・認可・入力リソース」を取得し、それと照合する。
// 主な関数:
// - readCurrentCsiNative(): ブローカーの CSI_NATIVE_READBACK_PATH に POST して応答を検証付きで返す。
// - readCsiNativeRequest() / readCsiNativeResponse() / readCsiNativeGrant(): 厳格なスキーマ検証。
// 呼び出し元: managed-csi-file-worker.ts の context / history / execute ルート。
// 検証はすべて「キー集合が完全一致（closed）」「値の範囲・形式が厳密」で、外れれば例外（フェイルクローズド）。
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  MANAGED_SESSION_LIMITS,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  createManagedContextAttestationResponse,
  parseManagedContextBoot,
} from './managed-context-envelope.js';
import {
  computeManagedContextDigest,
  isCanonicalDecimalText,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';
import {
  parseManagedCsiFileJson,
  type ManagedCsiFileBoot,
} from './managed-csi-file-envelope.js';
import { matchesCsiFilesProfile } from './managed-csi-file-profile.js';

// 【補足】ブローカー側の読み戻しエンドポイント、要求（16KiB）・応答（8MiB）の上限、UUID 形式（バージョン 1〜8、
// RFC 4122 バリアント）の正規表現。CONFIG は managed-csi-file-worker.ts の CONFIG と同じ値
// （ツール集合とポリシーのバージョン文字列の SHA-256）。COMMON は要求・応答に共通するキー。
export const CSI_NATIVE_READBACK_PATH =
  '/internal/runtime-broker/csi/v1/native:read';
export const CSI_NATIVE_REQUEST_LIMIT = 16 * 1024;
export const CSI_NATIVE_RESPONSE_LIMIT = 8 * 1024 * 1024;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONFIG = `sha256:${createHash('sha256')
  .update('csi-files-retirement-tools/1\0csi-files-retirement-policy/1')
  .digest('hex')}`;
const COMMON = [
  'protocolVersion',
  'requestId',
  'action',
  'identity',
  'context',
  'installedContext',
];

// 【補足】読み戻し要求。action ごとに subject の型が決まる:
// - 'bind': null
// - 'prepare': 履歴準備の意図を指す永続参照（kind = 'managed-file_history' の DurableRef）
// - 'execute': 実行呼び出し ID（文字列）
// ユニオン型 `A | B | null` は Java のオーバーロードではなく「値がいずれかの型」を表す。
export interface CsiNativeReadbackRequest {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly action: 'bind' | 'prepare' | 'execute';
  readonly identity: Record<string, unknown>;
  readonly context: Record<string, unknown>;
  readonly installedContext: Record<string, unknown>;
  readonly subject: ManagedSessionDurableRef | string | null;
}

// 【補足】読み戻し応答。共通フィールドは要求と完全一致が必須。head はブローカー側ログの先頭位置
// （revision/sequence とダイジェスト）、evidence は action ごとの証拠（ready / intent / authorization）。
export interface CsiNativeReadbackResponse {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly action: CsiNativeReadbackRequest['action'];
  readonly identity: Record<string, unknown>;
  readonly context: Record<string, unknown>;
  readonly installedContext: Record<string, unknown>;
  readonly head: { revision: number; sequence: number; digest: string };
  readonly evidence: Record<string, unknown>;
}

// 【補足】要求オブジェクトを検証し、深いコピーを返す。共通フィールドの検証に加え、action ごとに
// subject の形式を確認し、JSON 化したサイズが 16KiB 以内であることを確認する。
// managed-csi-file-worker.ts の context ルートでは、ダミーの requestId で呼んで「この
// installedContext なら後で正しい要求を組み立てられるか」の事前検証にも使われている。
export function readCsiNativeRequest(value: unknown): CsiNativeReadbackRequest {
  const body = closed(value, [...COMMON, 'subject']);
  common(body);
  switch (body['action']) {
    case 'bind':
      ensure(body['subject'] === null);
      break;
    case 'prepare':
      ref(body['subject'], 'managed-file_history');
      break;
    case 'execute':
      id(body['subject']);
      break;
    default:
      throw invalid();
  }
  ensure(Buffer.byteLength(JSON.stringify(body)) <= CSI_NATIVE_REQUEST_LIMIT);
  return structuredClone(body) as unknown as CsiNativeReadbackRequest;
}

// 【補足】ブローカー応答を、送った要求と照らし合わせて検証する。
// 1. 要求自体を再検証し、応答の共通フィールド（identity/context 等）が要求と完全一致か確認
// 2. head の revision/sequence が正、digest が 64 桁 16 進であるか確認
// 3. action ごとの evidence を検証:
//    - bind: { kind: 'ready' } のみ
//    - prepare: kind 'intent'、intentRef が要求の subject と一致、members（1〜4096 件の実行参照）が
//      ordinal 昇順・callId/functionCallId 重複なし・全員同じ promptId/batchId。各メンバーの入力と
//      ツール定義の参照を「必要リソース」に集め、resources がそれとちょうど一致するかを確認
//    - execute: kind 'authorization'。grant（認可）が実行参照・preparedRef・identity 等と一致し、
//      認可の revision/sequence が head を超えないこと。入力リソースを復元して payloadJson の
//      SHA-256 が argsDigest と一致するかを確認。preparedRef が null（履歴準備なし）で許されるのは read_file だけ
// 4. 全体サイズが 8MiB 以内であることを確認して深いコピーを返す
export function readCsiNativeResponse(
  value: unknown,
  request: CsiNativeReadbackRequest,
): CsiNativeReadbackResponse {
  readCsiNativeRequest(request);
  const body = closed(value, [...COMMON, 'head', 'evidence']);
  common(body);
  for (const field of COMMON)
    ensure(
      isDeepStrictEqual(
        body[field],
        request[field as keyof CsiNativeReadbackRequest],
      ),
    );
  const head = closed(body['head'], ['revision', 'sequence', 'digest']);
  ensure(counter(head['revision']) > 0 && counter(head['sequence']) > 0);
  digest(head['digest']);
  const owner = object(body['identity'])['sessionId'];
  const evidence = object(body['evidence']);
  switch (body['action']) {
    case 'bind':
      closed(evidence, ['kind']);
      ensure(evidence['kind'] === 'ready');
      break;
    case 'prepare': {
      closed(evidence, ['kind', 'intentRef', 'resources', 'members']);
      ensure(
        evidence['kind'] === 'intent' &&
          isDeepStrictEqual(evidence['intentRef'], request.subject),
      );
      const required = new Map<string, ManagedSessionDurableRef>();
      add(required, ref(evidence['intentRef'], 'managed-file_history'));
      const members = list(evidence['members']);
      ensure(members.length > 0 && members.length <= 4096);
      let previous = -1;
      let prompt: unknown;
      let batch: unknown;
      const calls = new Set<unknown>();
      const functions = new Set<unknown>();
      for (const candidate of members) {
        const member = execution(candidate, owner);
        const ordinal = counter(member['ordinal']);
        ensure(
          ordinal > previous &&
            !calls.has(member['callId']) &&
            !functions.has(member['functionCallId']),
        );
        ensure(
          prompt === undefined ||
            (prompt === member['promptId'] && batch === member['batchId']),
        );
        prompt = member['promptId'];
        batch = member['batchId'];
        previous = ordinal;
        calls.add(member['callId']);
        functions.add(member['functionCallId']);
        add(required, ref(member['inputRef'], 'managed-tool-input'));
        add(
          required,
          ref(member['toolDefinitionRef'], 'managed-tool-definition'),
        );
      }
      resources(evidence['resources'], required);
      break;
    }
    case 'execute': {
      closed(evidence, [
        'kind',
        'executionReference',
        'preparedRef',
        'authorizationRevision',
        'authorizationSequence',
        'grant',
        'resources',
      ]);
      ensure(evidence['kind'] === 'authorization');
      const reference = execution(evidence['executionReference'], owner);
      const required = new Map<string, ManagedSessionDurableRef>();
      const inputRef = ref(reference['inputRef'], 'managed-tool-input');
      add(required, inputRef);
      add(
        required,
        ref(reference['toolDefinitionRef'], 'managed-tool-definition'),
      );
      const prepared = evidence['preparedRef'];
      if (prepared !== null)
        add(required, ref(prepared, 'managed-file_history'));
      const grant = readCsiNativeGrant(evidence['grant']);
      ensure(
        grant['executionCallId'] === request.subject &&
          isDeepStrictEqual(grant['executionReference'], reference) &&
          isDeepStrictEqual(grant['preparedRef'], prepared),
      );
      for (const field of ['authorizationRevision', 'authorizationSequence']) {
        const count = counter(evidence[field]);
        ensure(
          count === grant[field] &&
            count <=
              counter(
                head[
                  field === 'authorizationRevision' ? 'revision' : 'sequence'
                ],
              ),
        );
      }
      for (const field of ['identity', 'context', 'installedContext'])
        ensure(isDeepStrictEqual(grant[field], body[field]));
      const bytes = resources(evidence['resources'], required);
      const input = closed(
        parseManagedCsiFileJson(bytes.get(inputRef.resourceId)!, 64 * 1024),
        ['harnessSessionId', 'runtimeSessionId', 'payloadJson'],
      );
      ensure(
        input['harnessSessionId'] === owner &&
          input['runtimeSessionId'] === owner &&
          typeof input['payloadJson'] === 'string',
      );
      ensure(
        `sha256:${createHash('sha256').update(input['payloadJson']).digest('hex')}` ===
          reference['argsDigest'],
      );
      const payload = closed(
        parseManagedSessionRecordJson(input['payloadJson'], 64 * 1024),
        ['toolName', 'input'],
      );
      if (prepared === null) ensure(payload['toolName'] === 'read_file');
      break;
    }
    default:
      throw invalid();
  }
  ensure(Buffer.byteLength(JSON.stringify(body)) <= CSI_NATIVE_RESPONSE_LIMIT);
  return structuredClone(body) as unknown as CsiNativeReadbackResponse;
}

// 【補足】実行の認可（grant）文書を検証する。バインド ID・世代番号（10 進文字列）・認可の
// revision/sequence（正の整数）を確認し、意図（intent）の revision/sequence が認可より厳密に前であること
// （= 意図が記録された後に認可された）、checkpointRef と preparedRef の参照種別を確認する。
export function readCsiNativeGrant(value: unknown): Record<string, unknown> {
  const grant = closed(value, [
    'protocolVersion',
    'runtimeBindingId',
    'bindingGeneration',
    'authorizedBindingVersion',
    'executionCallId',
    'dispatchGeneration',
    'authorizationRevision',
    'authorizationSequence',
    'executionReference',
    'intent',
    'checkpointRef',
    'preparedRef',
    'identity',
    'context',
    'installedContext',
  ]);
  ensure(grant['protocolVersion'] === 1);
  commonContext(grant);
  id(grant['runtimeBindingId']);
  id(grant['executionCallId']);
  execution(
    grant['executionReference'],
    object(grant['identity'])['sessionId'],
  );
  for (const field of [
    'bindingGeneration',
    'authorizedBindingVersion',
    'dispatchGeneration',
  ])
    ensure(isCanonicalDecimalText(grant[field]));
  for (const field of ['authorizationRevision', 'authorizationSequence'])
    ensure(counter(grant[field]) > 0);
  const intent = closed(grant['intent'], ['revision', 'sequence']);
  ensure(
    counter(intent['revision']) > 0 &&
      counter(intent['sequence']) > 0 &&
      counter(intent['revision']) < counter(grant['authorizationRevision']) &&
      counter(intent['sequence']) < counter(grant['authorizationSequence']),
  );
  ref(grant['checkpointRef'], 'managed-checkpoint');
  if (grant['preparedRef'] !== null)
    ref(grant['preparedRef'], 'managed-file_history');
  return grant;
}

// 【補足】要求・応答・grant に共通する検証: protocolVersion=1、requestId が UUID、identity/context の検証。
function common(value: Record<string, unknown>): void {
  ensure(value['protocolVersion'] === 1);
  uuid(value['requestId']);
  commonContext(value);
}

// 【補足】identity / context / installedContext の三つ組を検証する。
// - identity: CSI ファイル用プロファイル（matchesCsiFilesProfile）であり、sessionId が UUID
// - context: protocolVersion 3・isolationClass 'session'。中身を boot v2 文書に見立てて
//   parseManagedContextBoot() に通し、各フィールドの形式を既存の検証ロジックで確認する
//   （token はダミー値。`protocolVersion: _version, ...fields` は分割代入で 1 項目だけ除外する書き方）
// - installedContext: operationId が sessionId から決定的に導出した UUID と一致し、binding の
//   tenant/workspace/storage が context と一致、cwdRelative '.'、contextRevision '1'、
//   contextConfigRef が CONFIG、contextDigest が binding のダイジェストと一致すること
function commonContext(value: Record<string, unknown>): void {
  const identity = closed(value['identity'], [
    'profile',
    'sessionId',
    'capabilityDigest',
  ]);
  ensure(
    matchesCsiFilesProfile(identity['profile'], identity['capabilityDigest']),
  );
  uuid(identity['sessionId']);
  const context = closed(value['context'], [
    'protocolVersion',
    'managedContext',
    'runtimeInstanceId',
    'runtimeIncarnation',
    'leaseId',
    'epoch',
    'provisionRequestId',
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
    'mountRoot',
    'capabilityDigest',
    'isolationClass',
  ]);
  ensure(
    context['protocolVersion'] === 3 &&
      context['isolationClass'] === 'session' &&
      context['capabilityDigest'] === identity['capabilityDigest'],
  );
  const { protocolVersion: _version, ...fields } = context;
  parseManagedContextBoot({
    ...fields,
    type: 'boot',
    version: 2,
    token: 'validation-token',
  });
  const installed = closed(value['installedContext'], [
    'protocolVersion',
    'managedContext',
    'operationId',
    'sessionId',
    'contextDigest',
    'binding',
  ]);
  ensure(
    installed['protocolVersion'] === 3 &&
      installed['managedContext'] === 'managed-context/1' &&
      installed['sessionId'] === identity['sessionId'],
  );
  // 【補足】sessionId の MD5 からバージョン 3 形式の UUID を作る（hash[6] の上位 4 ビットを 3 に、
  // hash[8] の上位 2 ビットを RFC 4122 バリアント 10 に設定）。名前空間 UUID は使わず sessionId だけを
  // ハッシュしている点が標準の UUIDv3 と異なる。operationId がこの値でなければ拒否する。
  const owner = identity['sessionId'] as string;
  const hash = createHash('md5').update(owner).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  ensure(
    installed['operationId'] ===
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
  const binding = closed(installed['binding'], [
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
    'cwdRelative',
    'contextConfigRef',
    'contextRevision',
  ]);
  for (const field of [
    'tenantId',
    'workspaceId',
    'workspaceGeneration',
    'storageId',
  ])
    ensure(binding[field] === context[field]);
  ensure(
    binding['cwdRelative'] === '.' &&
      binding['contextRevision'] === '1' &&
      binding['contextConfigRef'] === CONFIG,
  );
  ensure(
    computeManagedContextDigest(binding as unknown as ManagedContextBinding) ===
      installed['contextDigest'],
  );
}

// 【補足】ツール実行参照（executionReference）を検証する。セッションが owner と一致し、
// dispatchMode が 'deferred'、各 ID が UUID / 安定 ID、argsDigest が "sha256:<hex>"、
// 入力参照とツール定義参照が別リソースであることを確認する。
function execution(value: unknown, owner: unknown): Record<string, unknown> {
  const result = closed(value, [
    'sessionId',
    'promptId',
    'callId',
    'argsDigest',
    'batchId',
    'functionCallId',
    'partIndex',
    'ordinal',
    'inputRef',
    'toolDefinitionRef',
    'dispatchMode',
  ]);
  ensure(
    result['sessionId'] === owner && result['dispatchMode'] === 'deferred',
  );
  for (const field of ['promptId', 'callId', 'batchId']) uuid(result[field]);
  id(result['functionCallId']);
  digest(result['argsDigest'], true);
  counter(result['partIndex']);
  counter(result['ordinal']);
  ensure(
    ref(result['inputRef'], 'managed-tool-input').resourceId !==
      ref(result['toolDefinitionRef'], 'managed-tool-definition').resourceId,
  );
  return result;
}

// 【補足】応答に同梱されたリソース本体（Base64）を検証し、resourceId → バイト列の Map を返す。
// 各エントリについて: 参照が「必要リソース」に含まれ内容も一致、Base64 が正規形（再エンコードで同じ文字列）、
// 64KiB 以内、byteLength と SHA-256 ダイジェストが参照と一致、重複なし。最後に過不足がないことを確認する。
function resources(
  value: unknown,
  required: Map<string, ManagedSessionDurableRef>,
): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  for (const candidate of list(value)) {
    const entry = closed(candidate, ['reference', 'bytesBase64']);
    const reference = object(entry['reference']);
    const resourceId = id(reference['resourceId']);
    ensure(
      required.has(resourceId) &&
        isDeepStrictEqual(required.get(resourceId), reference),
    );
    ensure(typeof entry['bytesBase64'] === 'string');
    const encoded = entry['bytesBase64'] as string;
    const bytes = Buffer.from(encoded, 'base64');
    ensure(
      bytes.toString('base64') === encoded &&
        bytes.length <= 64 * 1024 &&
        bytes.length === reference['byteLength'] &&
        createHash('sha256').update(bytes).digest('hex') ===
          reference['digest'] &&
        !result.has(resourceId),
    );
    result.set(resourceId, bytes);
  }
  ensure(result.size === required.size);
  return result;
}

// 【補足】永続参照（DurableRef: resourceId/kind/schemaVersion/byteLength/digest 等）を検証し、種別 kind と
// サイズ上限（チェックポイントはイベント上限、それ以外は 64KiB）を確認する。
function ref(value: unknown, kind: string): ManagedSessionDurableRef {
  const result = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'CSI native resource',
  );
  ensure(
    result.kind === kind &&
      result.schemaVersion === 1 &&
      result.byteLength > 0 &&
      result.byteLength <=
        (kind === 'managed-checkpoint'
          ? MANAGED_SESSION_LIMITS.maxEventBytes
          : 64 * 1024),
  );
  return result;
}

// 【補足】必要リソースの Map に参照を追加する。同じ resourceId が既にあれば内容が完全一致する場合のみ許す。
function add(
  required: Map<string, ManagedSessionDurableRef>,
  reference: ManagedSessionDurableRef,
): void {
  const previous = required.get(reference.resourceId);
  ensure(previous === undefined || isDeepStrictEqual(previous, reference));
  required.set(reference.resourceId, reference);
}

// 【補足】以下は小さな検証ヘルパー群。counter: 0 以上の安全な整数、id: 安定 ID、digest: SHA-256 の 16 進
// （prefix=true なら "sha256:" 付き）、uuid / list / object: 形式チェック、closed: オブジェクトのキー集合が
// keys と完全一致（余分なキーも不足も拒否）。ensure は条件が偽なら例外を投げる。
// `asserts condition` は TypeScript の「アサーション関数」で、呼び出し後はコンパイラが condition を真とみなす。
function counter(value: unknown): number {
  ensure(Number.isSafeInteger(value) && (value as number) >= 0);
  return value as number;
}
function id(value: unknown): string {
  return assertManagedSessionStableId(
    value as ManagedSessionJsonValue,
    'CSI native identity',
  );
}
function digest(value: unknown, prefix = false): void {
  ensure(
    typeof value === 'string' &&
      (prefix ? /^sha256:[0-9a-f]{64}$/ : /^[0-9a-f]{64}$/).test(value),
  );
}
function uuid(value: unknown): void {
  ensure(typeof value === 'string' && UUID.test(value));
}
function list(value: unknown): unknown[] {
  ensure(Array.isArray(value));
  return value as unknown[];
}
function object(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  const result = object(value);
  ensure(isDeepStrictEqual(Object.keys(result).sort(), [...keys].sort()));
  return result;
}
function ensure(condition: boolean): asserts condition {
  if (!condition) throw invalid();
}
function invalid(): Error {
  return new Error('Invalid private CSI native readback.');
}

// 【補足】ブローカーから現在の正本状態を読み戻す。手順:
//   1. boot v5/v6 以外は拒否。要求を組み立てて readCsiNativeRequest で検証（requestId は毎回新規 UUID）
//   2. boot.authority.origin + CSI_NATIVE_READBACK_PATH に Bearer トークン付きで POST
//      （リダイレクト禁止、15 秒タイムアウト = AbortSignal.timeout）
//   3. 200・非圧縮・no-store・application/json であることを確認
//   4. 本文をストリームで読み、8MiB を超えた時点で中断（巨大応答によるメモリ枯渇の防止）
//   5. JSON を厳格に解析し、readCsiNativeResponse で要求と照合して返す
// 呼び出し元: managed-csi-file-worker.ts の history（bind / prepare）と execute ルート。
export async function readCurrentCsiNative(
  boot: ManagedCsiFileBoot,
  installedContext: Record<string, unknown>,
  action: CsiNativeReadbackRequest['action'],
  subject: CsiNativeReadbackRequest['subject'],
): Promise<CsiNativeReadbackResponse> {
  if (boot.version !== 5 && boot.version !== 6) throw invalid();
  const request = readCsiNativeRequest({
    protocolVersion: 1,
    requestId: randomUUID(),
    action,
    identity: boot.identity,
    context: createManagedContextAttestationResponse(boot.context),
    installedContext,
    subject,
  });
  const response = await fetch(
    `${boot.authority.origin}${CSI_NATIVE_READBACK_PATH}`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${boot.context.token}`,
        'content-type': 'application/json',
        'cache-control': 'no-store',
      },
      body: JSON.stringify(request),
    },
  );
  ensure(
    response.status === 200 &&
      response.headers.get('content-encoding') === null &&
      response.headers.get('cache-control') === 'no-store' &&
      response.headers.get('content-type')?.split(';')[0].trim() ===
        'application/json',
  );
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      ensure(length <= CSI_NATIVE_RESPONSE_LIMIT);
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return readCsiNativeResponse(
    parseManagedCsiFileJson(Buffer.concat(chunks), CSI_NATIVE_RESPONSE_LIMIT),
    request,
  );
}
