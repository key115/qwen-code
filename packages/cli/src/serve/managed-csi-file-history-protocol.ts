/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI ファイルワーカーの「ファイル編集履歴（file history）」プロトコルの
// 文書を検証・変換する純粋関数群。扱うもの:
//   - CSI_FILE_HISTORY_PATH への履歴操作リクエスト（bind / snapshot / prepare）の検証
//   - コントロールプレーンから読み戻した prepare の証拠（evidence）の検証
//   - 履歴状態 + バックアップディレクトリ + 保持中バックアップ（pin）の観測値の検証
// 呼び出し元: managed-csi-file-worker.ts の file-history ルート（readCsiFileHistoryEnvelope、
// readCsiPreparationEvidence、readCsiFileHistoryObservation）。
// 失敗はすべて ensure() による固定メッセージ 'Invalid private CSI file history.' の例外。
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  parseHostedFileHistoryState,
  type HostedFileHistoryState,
} from './hosted-file-history-protocol.js';
import type { ManagedCsiBackupPin } from './managed-csi-file-backend.js';
import {
  MANAGED_CSI_FILE_PROTOCOL,
  type ManagedCsiFileBoot,
} from './managed-csi-file-envelope.js';
import { createManagedContextAttestationResponse } from './managed-context-envelope.js';
import { readCsiNativeRequest } from './managed-csi-native-readback.js';
import type { CsiNativeReadbackResponse } from './managed-csi-native-readback.js';
import { historyPath } from './hosted-file-history-protocol.js';
import { parseManagedCsiFileJson } from './managed-csi-file-envelope.js';
import { parseManagedSessionRecordJson } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】CsiFileHistoryOperation は action で判別するユニオン型。'prepare' のときだけ
// preparationRef（永続化された準備レコードへの参照）を持つ。
export const CSI_FILE_HISTORY_PATH =
  '/internal/managed-runtime/csi/v2/file-history';
export type CsiFileHistoryOperation =
  | { kind: 'csi-file-history'; version: 1; action: 'bind' | 'snapshot' }
  | {
      kind: 'csi-file-history';
      version: 1;
      action: 'prepare';
      preparationRef: ManagedSessionDurableRef;
    };
// 【補足】履歴の観測値。backupDirectory はバックアップ置き場のボリュームとディレクトリの
// デバイス番号/inode（10 進文字列）、retainedBackups は保持中のバックアップファイルの固定情報（pin）。
export interface CsiFileHistoryObservation {
  state: HostedFileHistoryState;
  backupDirectory: {
    volumeDevice: string;
    volumeInode: string;
    directoryDevice: string;
    directoryInode: string;
  };
  retainedBackups: ManagedCsiBackupPin[];
}

// 【補足】prepare に含まれる 1 件のツール呼び出し（invocation）。requestDigest は入力 payloadJson の
// SHA-256、inputRef / toolDefinitionRef は永続化済みリソースへの参照。
// CsiHistoryPreparation はそれらをまとめた準備（バッチ）で、paths は書き込み系ツールが触るファイル一覧。
export interface CsiHistoryInvocation {
  executionCallId: string;
  callId: string;
  functionCallId: string;
  toolName: string;
  partIndex: number;
  ordinal: number;
  requestDigest: string;
  inputRef: ManagedSessionDurableRef;
  toolDefinitionRef: ManagedSessionDurableRef;
}
export interface CsiHistoryPreparation {
  stage: 'intent' | 'prepared';
  turnId: string;
  promptId: string;
  batchId: string;
  invocations: CsiHistoryInvocation[];
  paths: string[];
  intentRef?: ManagedSessionDurableRef;
}

// 【補足】コントロールプレーンから読み戻した prepare の証拠（managed-csi-native-readback.ts の
// readCurrentCsiNative の戻り値）を検証し、準備内容と準備時点の履歴観測値を取り出す。手順:
//   1. evidence.resources（base64 のリソース本体）を resourceId → Buffer の Map にする。
//   2. intentRef が指すレコード本体を解析し、schemaVersion 2・プロファイル・セッション ID を確認。
//   3. preparation.stage が 'intent' で、invocations と evidence.members が同数・同順で一致すること。
//   4. 各 invocation の入力ラッパーを解析し、payloadJson の SHA-256 が requestDigest と一致、
//      ツール名が read_file / write_file / edit のいずれかであること。
//   5. 書き込み系（read_file 以外）の file_path を正規化して集め、preparation.paths と一致すること。
//   6. レコード中の state 等を readCsiFileHistoryObservation で検証して返す。
export function readCsiPreparationEvidence(
  response: CsiNativeReadbackResponse,
): {
  preparation: CsiHistoryPreparation;
  observation: CsiFileHistoryObservation;
} {
  ensure(response.action === 'prepare');
  const owner = response.identity['sessionId'];
  ensure(typeof owner === 'string');
  const evidence = response.evidence;
  ensure(
    evidence['kind'] === 'intent' &&
      Array.isArray(evidence['resources']) &&
      Array.isArray(evidence['members']),
  );
  const resources = new Map<string, Buffer>();
  for (const candidate of evidence['resources']) {
    const item = object(candidate);
    const ref = object(item['reference']);
    ensure(
      typeof ref['resourceId'] === 'string' &&
        typeof item['bytesBase64'] === 'string',
    );
    resources.set(
      ref['resourceId'],
      Buffer.from(item['bytesBase64'], 'base64'),
    );
  }
  const originalRef = object(evidence['intentRef']);
  ensure(typeof originalRef['resourceId'] === 'string');
  const bytes = resources.get(originalRef['resourceId']);
  ensure(bytes !== undefined);
  const body = closed(parseManagedCsiFileJson(bytes, 64 * 1024), [
    'operationId',
    'revision',
    'previousRecordRef',
    'schemaVersion',
    'profile',
    'runtimeSessionId',
    'state',
    'backupDirectory',
    'retainedBackups',
    'preparation',
    'record',
  ]);
  ensure(
    body['schemaVersion'] === 2 &&
      body['profile'] === response.identity['profile'] &&
      body['runtimeSessionId'] === owner,
  );
  const preparation = closed(body['preparation'], [
    'stage',
    'turnId',
    'promptId',
    'batchId',
    'invocations',
    'paths',
  ]);
  ensure(
    preparation['stage'] === 'intent' &&
      preparation['turnId'] === preparation['promptId'] &&
      Array.isArray(preparation['invocations']) &&
      Array.isArray(preparation['paths']) &&
      preparation['invocations'].length === evidence['members'].length,
  );
  const paths = new Set<string>();
  for (const [index, candidate] of preparation['invocations'].entries()) {
    const invocation = closed(candidate, [
      'executionCallId',
      'callId',
      'functionCallId',
      'toolName',
      'partIndex',
      'ordinal',
      'requestDigest',
      'inputRef',
      'toolDefinitionRef',
    ]);
    ensure(
      typeof invocation['executionCallId'] === 'string' &&
        invocation['executionCallId'].length > 0,
    );
    const member = object(evidence['members'][index]);
    ensure(
      isDeepStrictEqual(member, {
        sessionId: owner,
        promptId: preparation['promptId'],
        batchId: preparation['batchId'],
        callId: invocation['callId'],
        functionCallId: invocation['functionCallId'],
        partIndex: invocation['partIndex'],
        ordinal: invocation['ordinal'],
        argsDigest: invocation['requestDigest'],
        inputRef: invocation['inputRef'],
        toolDefinitionRef: invocation['toolDefinitionRef'],
        dispatchMode: 'deferred',
      }),
    );
    const inputRef = object(invocation['inputRef']);
    ensure(typeof inputRef['resourceId'] === 'string');
    const inputBytes = resources.get(inputRef['resourceId']);
    ensure(inputBytes !== undefined);
    const wrapper = closed(parseManagedCsiFileJson(inputBytes, 64 * 1024), [
      'harnessSessionId',
      'runtimeSessionId',
      'payloadJson',
    ]);
    ensure(
      wrapper['harnessSessionId'] === owner &&
        wrapper['runtimeSessionId'] === owner &&
        typeof wrapper['payloadJson'] === 'string',
    );
    ensure(
      `sha256:${createHash('sha256').update(wrapper['payloadJson']).digest('hex')}` ===
        invocation['requestDigest'],
    );
    const payload = closed(
      parseManagedSessionRecordJson(wrapper['payloadJson'], 64 * 1024),
      ['toolName', 'input'],
    );
    ensure(
      payload['toolName'] === invocation['toolName'] &&
        ['read_file', 'write_file', 'edit'].includes(
          String(invocation['toolName']),
        ),
    );
    const file = historyPath(object(payload['input'])['file_path']);
    if (invocation['toolName'] !== 'read_file') paths.add(file);
  }
  ensure(
    paths.size > 0 &&
      isDeepStrictEqual([...paths].sort(), preparation['paths']),
  );
  return {
    preparation: structuredClone(
      preparation,
    ) as unknown as CsiHistoryPreparation,
    observation: readCsiFileHistoryObservation(
      {
        state: body['state'],
        backupDirectory: body['backupDirectory'],
        retainedBackups: body['retainedBackups'],
      },
      owner,
    ),
  };
}

// 【補足】operation 部分の検証。prepare の場合は preparationRef が 'managed-file_history' v1 で
// 1〜64 KiB の永続参照であることも確認する。structuredClone で深いコピーを返す。
export function readCsiFileHistoryOperation(
  value: unknown,
): CsiFileHistoryOperation {
  const operation = object(value);
  closed(operation, [
    'kind',
    'version',
    'action',
    ...(operation['action'] === 'prepare' ? ['preparationRef'] : []),
  ]);
  ensure(
    operation['kind'] === 'csi-file-history' && operation['version'] === 1,
  );
  ensure(['bind', 'snapshot', 'prepare'].includes(String(operation['action'])));
  if (operation['action'] === 'prepare') {
    const reference = assertManagedSessionDurableRef(
      operation['preparationRef'] as ManagedSessionJsonValue,
      'CSI preparation',
    );
    ensure(
      reference.kind === 'managed-file_history' &&
        reference.schemaVersion === 1 &&
        reference.byteLength > 0 &&
        reference.byteLength <= 64 * 1024,
    );
  }
  return structuredClone(operation) as unknown as CsiFileHistoryOperation;
}

// 【補足】file-history ルートのリクエスト本文（envelope）を検証する。boot v5/v6 のみ対応。
// identity・context・installedContext が boot とインストール済み状態に深く一致することを確認し、
// さらに readCsiNativeRequest にダミーの bind リクエスト（固定 requestId）を通して、
// ネイティブ読み戻しプロトコル側の検証条件も満たすことを確かめてから operation を返す。
export function readCsiFileHistoryEnvelope(
  value: unknown,
  boot: ManagedCsiFileBoot,
  installedContext: Record<string, unknown>,
): CsiFileHistoryOperation {
  const body = closed(value, [
    'protocolVersion',
    'managedCsi',
    'identity',
    'context',
    'installedContext',
    'operation',
  ]);
  ensure(
    (boot.version === 5 || boot.version === 6) &&
      body['protocolVersion'] === 2 &&
      body['managedCsi'] === MANAGED_CSI_FILE_PROTOCOL,
  );
  ensure(
    isDeepStrictEqual(body['identity'], boot.identity) &&
      isDeepStrictEqual(
        body['context'],
        createManagedContextAttestationResponse(boot.context),
      ) &&
      isDeepStrictEqual(body['installedContext'], installedContext),
  );
  readCsiNativeRequest({
    protocolVersion: 1,
    requestId: '00000000-0000-4000-8000-000000000000',
    action: 'bind',
    identity: boot.identity,
    context: body['context'],
    installedContext,
    subject: null,
  });
  return readCsiFileHistoryOperation(body['operation']);
}

// 【補足】履歴観測値の検証。主なチェック:
//   - state は hosted-file-history-protocol.ts の parseHostedFileHistoryState で検証。
//   - バックアップディレクトリはボリュームと同じデバイス上にある（別ファイルシステムへの逃避を防ぐ）。
//   - retainedBackups は名前の昇順・重複なし、名前に区切り文字や制御文字を含まない、
//     デバイスはボリュームと同一、byteLength/mode/digest が妥当。
//   - スナップショットの promptId は NFC 正規化済み・512 バイト以下・制御文字なし。
//   - スナップショットが参照するバックアップ名の集合と pin の集合が過不足なく一致する。
export function readCsiFileHistoryObservation(
  value: unknown,
  owner: string,
): CsiFileHistoryObservation {
  const body = closed(value, ['state', 'backupDirectory', 'retainedBackups']);
  const state = parseHostedFileHistoryState(body['state'], owner);
  const directory = closed(body['backupDirectory'], [
    'volumeDevice',
    'volumeInode',
    'directoryDevice',
    'directoryInode',
  ]);
  for (const value of Object.values(directory)) decimal(value);
  ensure(directory['volumeDevice'] === directory['directoryDevice']);
  ensure(Array.isArray(body['retainedBackups']));
  const pins = new Map<string, ManagedCsiBackupPin>();
  let previous = '';
  for (const candidate of body['retainedBackups']) {
    const pin = closed(candidate, [
      'name',
      'device',
      'inode',
      'byteLength',
      'digest',
      'mode',
    ]);
    const name = pin['name'];
    ensure(
      typeof name === 'string' &&
        name.length > 0 &&
        name.length <= 256 &&
        name !== '.' &&
        name !== '..' &&
        !/[/\\]/.test(name) &&
        [...name].every(
          (char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127,
        ) &&
        name > previous,
    );
    decimal(pin['device']);
    decimal(pin['inode']);
    ensure(pin['device'] === directory['volumeDevice']);
    ensure(
      Number.isSafeInteger(pin['byteLength']) &&
        (pin['byteLength'] as number) >= 0 &&
        (pin['byteLength'] as number) < Number.MAX_SAFE_INTEGER,
    );
    ensure(
      Number.isSafeInteger(pin['mode']) &&
        (pin['mode'] as number) >= 0 &&
        (pin['mode'] as number) <= 0o7777,
    );
    ensure(
      typeof pin['digest'] === 'string' && /^[0-9a-f]{64}$/.test(pin['digest']),
    );
    pins.set(name, structuredClone(pin) as unknown as ManagedCsiBackupPin);
    previous = name;
  }
  const names = new Set<string>();
  for (const snapshot of state.snapshots) {
    ensure(
      snapshot.promptId.normalize('NFC') === snapshot.promptId &&
        Buffer.byteLength(snapshot.promptId) <= 512 &&
        [...snapshot.promptId].every(
          (char) =>
            char.charCodeAt(0) > 31 &&
            (char.charCodeAt(0) < 127 || char.charCodeAt(0) > 159),
        ),
    );
    for (const backup of Object.values(snapshot.trackedFileBackups)) {
      ensure(
        backup.failed !== true && backup.version < Number.MAX_SAFE_INTEGER,
      );
      if (backup.backupFileName !== null) {
        ensure(pins.has(backup.backupFileName));
        names.add(backup.backupFileName);
      }
    }
  }
  ensure(names.size === pins.size);
  return {
    state,
    backupDirectory: structuredClone(
      directory,
    ) as unknown as CsiFileHistoryObservation['backupDirectory'],
    retainedBackups: [...pins.values()],
  };
}

// 【補足】符号なし 64 ビット整数を表す正規の 10 進文字列か検証する（st_dev / st_ino 用）。
function decimal(value: unknown): void {
  ensure(
    typeof value === 'string' &&
      /^(?:0|[1-9][0-9]*)$/.test(value) &&
      value.length <= 20 &&
      BigInt(value) <= 18446744073709551615n,
  );
}

function object(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  const body = object(value);
  ensure(isDeepStrictEqual(Object.keys(body).sort(), [...keys].sort()));
  return body;
}
// 【補足】asserts condition 付きのアサーション関数。戻った後は condition が真であると
// TypeScript が型を絞り込む（例: ensure(typeof x === 'string') の後は x が string 型になる）。
function ensure(condition: boolean): asserts condition {
  if (!condition) throw new Error('Invalid private CSI file history.');
}

// 【補足】履歴レコード内容の意味的ダイジェスト。record フィールドを除いた残りを、キーをソートした
// 正規 JSON にしてから SHA-256 する（managed-csi-file-finalize-protocol.ts の
// csiFinalizationDigest と同じ正規化方式）。
// 【推測】現時点でリポジトリ内に呼び出し元は見当たらない（外部・将来利用向けのエクスポート）。
export function csiHistoryContentDigest(
  content: Record<string, unknown>,
): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value !== null && typeof value === 'object')
      return `{${Object.keys(value)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
        )
        .join(',')}}`;
    const result = JSON.stringify(value);
    ensure(result !== undefined);
    return result;
  };
  const semantic = { ...content };
  delete semantic['record'];
  return createHash('sha256').update(canonical(semantic)).digest('hex');
}
