/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションへの拡張機能（extension）設定インストール操作を記録する
// `managed-config_install` レコードの検証と状態遷移ルール。インストールは 2 フェーズコミット風に進む:
//   preparing → prepared（ステージング完了の ACK が揃う）→ committed → active（有効化 ACK が揃う）
//   途中失敗は failed、コミット後の不整合は recovery_required。
// recovery_required からは「直前のバンドルへ戻す」補償操作（mode: 'recoverPrevious'）を開始できる。
// 主な利用箇所: managed-session-authority.ts（書き込み時の検証）、
// packages/cli/src/serve/hosted-extension-session.ts（インストールの実行）、
// packages/cli/src/serve/hosted-runtime-recovery.ts（再起動時の回復）。
import { createHash } from 'node:crypto';
import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import {
  parseManagedExtensionApplyCommand,
  type ManagedExtensionApplyCommand,
} from './managed-extension-package.js';

export const MANAGED_EXTENSION_CONFIG_KIND = 'hosted-extension-config';

// 【補足】インストール操作のフェーズ一覧（`as const` で文字列リテラルのユニオン型を導出する）。
export const MANAGED_CONFIG_INSTALL_PHASES = [
  'preparing',
  'prepared',
  'committed',
  'active',
  'recovery_required',
  'failed',
] as const;

export type ManagedConfigInstallPhase =
  (typeof MANAGED_CONFIG_INSTALL_PHASES)[number];

// 【補足】レコード内容（エンベロープ部分を除く）。主なフィールド:
// - command: 元の適用コマンド（operationId と expectedRevision を含む）
// - mode: 'apply'（通常の適用）/ 'recoverPrevious'（前の設定へ戻す補償操作）
// - phaseOperationId: このフェーズ列の操作 ID（補償時は決定的に導出した別 ID）
// - configRevision / previousConfigRevision: 設定の改訂番号（常に previous + 1）
// - previousBundleRef / restoresBundleRef / bundleRef: 以前・復元対象・新しい設定バンドルへの参照
// - rootSnapshotRef: 設定ルートのスナップショット
// - stageAckRefs / enableAckRefs: ステージング・有効化の確認応答（ACK）の参照（最大 8 個、重複なし）
// - error: failed / recovery_required のときのみ { code } を持つ
export interface ManagedConfigInstallContent {
  readonly kind: typeof MANAGED_EXTENSION_CONFIG_KIND;
  readonly formatVersion: 1;
  readonly command: ManagedExtensionApplyCommand;
  readonly mode: 'apply' | 'recoverPrevious';
  readonly phaseOperationId: string;
  readonly configRevision: number;
  readonly previousConfigRevision: number;
  readonly phase: ManagedConfigInstallPhase;
  readonly previousBundleRef: ManagedSessionDurableRef | null;
  readonly restoresBundleRef: ManagedSessionDurableRef | null;
  readonly bundleRef: ManagedSessionDurableRef | null;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly stageAckRefs: readonly ManagedSessionDurableRef[];
  readonly enableAckRefs: readonly ManagedSessionDurableRef[];
  readonly error: { readonly code: string } | null;
}

// 【補足】保存されるレコード（内容 + 操作 ID・レコード改訂番号・前の改訂への参照のエンベロープ）。
// `extends` はインターフェースの継承で、Java の interface 継承とほぼ同じ。
export interface ManagedConfigInstallRecord
  extends ManagedConfigInstallContent {
  readonly operationId: string;
  readonly revision: number;
  readonly previousRecordRef: ManagedSessionDurableRef | null;
}

// 【補足】現在有効な設定の結び付け（どの改訂のどのバンドルを使うか）。managedConfigBinding() で作る。
export interface ManagedConfigBinding {
  readonly revision: number;
  readonly previousRevision: number | null;
  readonly bundleRef: ManagedSessionDurableRef;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
}

const CONTENT_KEYS = [
  'kind',
  'formatVersion',
  'command',
  'mode',
  'phaseOperationId',
  'configRevision',
  'previousConfigRevision',
  'phase',
  'previousBundleRef',
  'restoresBundleRef',
  'bundleRef',
  'rootSnapshotRef',
  'stageAckRefs',
  'enableAckRefs',
  'error',
] as const;

// 【補足】値が拡張設定インストールの内容らしいか（kind だけを見る軽量判定）。
export function isManagedExtensionConfig(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === MANAGED_EXTENSION_CONFIG_KIND
  );
}

export function parseManagedConfigInstallContent(
  value: unknown,
): ManagedConfigInstallContent {
  return parse(value, false) as ManagedConfigInstallContent;
}

export function parseManagedConfigInstallRecord(
  value: unknown,
): ManagedConfigInstallRecord {
  return parse(value, true) as ManagedConfigInstallRecord;
}

// 【補足】内容（envelope=false）またはレコード全体（envelope=true）の厳格な検証。主な検査:
// 1. キー集合が完全一致、kind/formatVersion/mode/phase が既知の値、configRevision = previous + 1
// 2. phaseOperationId が mode に応じた ID（補償時は managedExtensionCompensationOperationId）
// 3. previousConfigRevision がコマンドの期待改訂（補償時は +1）と一致
// 4. フェーズに応じた ACK 数（prepared/committed/active はステージ ACK 2 以上、active は有効化 ACK 2 以上、
//    preparing/prepared/failed は有効化 ACK 0 件）
// 5. error はちょうど failed / recovery_required のときだけ存在
// 6. restoresBundleRef は補償時のみ、bundleRef は preparing/failed 以外で必須
// 7. エンベロープの revision 1 は前参照なし、それ以外は前参照ありで種別も正しいこと
// 不正なら invalid() で ManagedSessionRecordError を投げる。
function parse(
  value: unknown,
  envelope: boolean,
): ManagedConfigInstallContent | ManagedConfigInstallRecord {
  const body = object(value);
  const expected = envelope
    ? [...CONTENT_KEYS, 'operationId', 'revision', 'previousRecordRef']
    : CONTENT_KEYS;
  if (
    Object.keys(body).length !== expected.length ||
    Object.keys(body).some(
      (key) => !(expected as readonly string[]).includes(key),
    ) ||
    body['kind'] !== MANAGED_EXTENSION_CONFIG_KIND ||
    body['formatVersion'] !== 1 ||
    !['apply', 'recoverPrevious'].includes(String(body['mode'])) ||
    !revision(body['configRevision'], 1) ||
    !revision(body['previousConfigRevision'], 0) ||
    body['configRevision'] !== Number(body['previousConfigRevision']) + 1 ||
    !(MANAGED_CONFIG_INSTALL_PHASES as readonly unknown[]).includes(
      body['phase'],
    )
  )
    invalid();
  const command = parseManagedExtensionApplyCommand(body['command']);
  const phase = body['phase'] as ManagedConfigInstallPhase;
  const compensating = body['mode'] === 'recoverPrevious';
  if (
    body['phaseOperationId'] !==
    (compensating
      ? managedExtensionCompensationOperationId(command.operationId)
      : command.operationId)
  )
    invalid();
  if (
    Number(body['previousConfigRevision']) !==
    command.expectedRevision + (compensating ? 1 : 0)
  )
    invalid();
  const stageAckRefs = refs(body['stageAckRefs']);
  const enableAckRefs = refs(body['enableAckRefs']);
  if (
    (['prepared', 'committed', 'active'].includes(phase) &&
      stageAckRefs.length < 2) ||
    (phase === 'active' && enableAckRefs.length < 2) ||
    (['preparing', 'prepared', 'failed'].includes(phase) &&
      enableAckRefs.length !== 0)
  )
    invalid();
  const error = body['error'] === null ? null : object(body['error']);
  if (
    error &&
    (Object.keys(error).length !== 1 ||
      typeof error['code'] !== 'string' ||
      !/^[a-z][a-z0-9_]{0,127}$/u.test(error['code']))
  )
    invalid();
  if (
    (phase === 'failed' || phase === 'recovery_required') !==
    (error !== null)
  )
    invalid();
  const parsed: ManagedConfigInstallContent = {
    kind: MANAGED_EXTENSION_CONFIG_KIND,
    formatVersion: 1,
    command,
    mode: body['mode'] as 'apply' | 'recoverPrevious',
    phaseOperationId: body['phaseOperationId'] as string,
    configRevision: body['configRevision'] as number,
    previousConfigRevision: body['previousConfigRevision'] as number,
    phase,
    previousBundleRef:
      body['previousBundleRef'] === null
        ? null
        : ref(body['previousBundleRef']),
    restoresBundleRef:
      body['restoresBundleRef'] === null
        ? null
        : ref(body['restoresBundleRef']),
    bundleRef: body['bundleRef'] === null ? null : ref(body['bundleRef']),
    rootSnapshotRef: ref(body['rootSnapshotRef']),
    stageAckRefs,
    enableAckRefs,
    error: error ? { code: error['code'] as string } : null,
  };
  if ((parsed.restoresBundleRef !== null) !== compensating) invalid();
  if (parsed.bundleRef === null && !['preparing', 'failed'].includes(phase))
    invalid();
  if (!envelope) return parsed;
  if (
    body['operationId'] !== command.operationId ||
    !revision(body['revision'], 1)
  )
    invalid();
  const previousRecordRef =
    body['previousRecordRef'] === null ? null : ref(body['previousRecordRef']);
  if (
    (body['revision'] === 1) !== (previousRecordRef === null) ||
    (previousRecordRef &&
      (previousRecordRef.kind !== 'managed-config_install' ||
        previousRecordRef.schemaVersion !== 1))
  )
    invalid();
  return {
    ...parsed,
    operationId: command.operationId,
    revision: body['revision'] as number,
    previousRecordRef,
  };
}

// 【補足】内容から有効設定の結び付けを作る。previousConfigRevision が 0（初回）なら previousRevision は null。
export function managedConfigBinding(
  content: ManagedConfigInstallContent,
): ManagedConfigBinding {
  if (!content.bundleRef) invalid();
  return {
    revision: content.configRevision,
    previousRevision: content.previousConfigRevision || null,
    bundleRef: content.bundleRef,
    rootSnapshotRef: content.rootSnapshotRef,
  };
}

// 【補足】前のレコード（previous）から次の内容（next）への遷移が妥当か検証する。不正なら例外。
// - 前が無い（最初のインストール）: preparing / apply / previousConfigRevision 0 で始まること
// - 別の操作に切り替わる: 前の操作が active か failed（ただし失敗した補償操作の後は不可）で終わっており、
//   次は preparing / apply で、前の有効改訂（failed なら元の previous、active なら configRevision）から始めること
// - 同じ操作の続き: transitions 表のフェーズ遷移に従い、コマンドや各参照は不変
//   （preparing で bundleRef が未設定だった場合のみ、その設定を許す）
// - 補償開始（recovery_required/apply → preparing/recoverPrevious）: 改訂番号を +1 し、
//   今のバンドルを previous、さらに前のバンドルを restores に設定すること
export function assertManagedConfigInstallSuccessor(
  previous: ManagedConfigInstallRecord | undefined,
  next: ManagedConfigInstallContent,
): void {
  if (!previous) {
    if (
      next.phase !== 'preparing' ||
      next.mode !== 'apply' ||
      next.previousConfigRevision !== 0
    )
      invalid();
    return;
  }
  if (previous.command.operationId !== next.command.operationId) {
    if (
      !['active', 'failed'].includes(previous.phase) ||
      (previous.phase === 'failed' && previous.mode === 'recoverPrevious') ||
      next.phase !== 'preparing' ||
      next.mode !== 'apply' ||
      next.previousConfigRevision !==
        (previous.phase === 'failed'
          ? previous.previousConfigRevision
          : previous.configRevision)
    )
      invalid();
    return;
  }
  const transitions: Record<ManagedConfigInstallPhase, readonly string[]> = {
    preparing: ['prepared', 'failed'],
    prepared: ['committed', 'failed'],
    committed: ['active', 'recovery_required'],
    active: [],
    recovery_required: ['active', 'recovery_required'],
    failed: [],
  };
  const compensation =
    previous.phase === 'recovery_required' &&
    previous.mode === 'apply' &&
    next.mode === 'recoverPrevious' &&
    next.phase === 'preparing';
  if (
    (!compensation && !transitions[previous.phase].includes(next.phase)) ||
    JSON.stringify(previous.command) !== JSON.stringify(next.command) ||
    (!compensation &&
      (previous.mode !== next.mode ||
        previous.phaseOperationId !== next.phaseOperationId ||
        previous.configRevision !== next.configRevision ||
        (!(previous.phase === 'preparing' && previous.bundleRef === null) &&
          JSON.stringify(previous.bundleRef) !==
            JSON.stringify(next.bundleRef)) ||
        JSON.stringify(previous.rootSnapshotRef) !==
          JSON.stringify(next.rootSnapshotRef) ||
        JSON.stringify(previous.previousBundleRef) !==
          JSON.stringify(next.previousBundleRef) ||
        JSON.stringify(previous.restoresBundleRef) !==
          JSON.stringify(next.restoresBundleRef))) ||
    (compensation &&
      (next.configRevision !== previous.configRevision + 1 ||
        previous.previousBundleRef === null ||
        JSON.stringify(next.previousBundleRef) !==
          JSON.stringify(previous.bundleRef) ||
        JSON.stringify(next.restoresBundleRef) !==
          JSON.stringify(previous.previousBundleRef)))
  )
    invalid();
}

// 【補足】補償操作用の操作 ID を、元の operationId から決定的に導出する。
// SHA-256 の先頭 16 バイトに UUID のバージョン（5）とバリアントのビットを立てて UUID 形式に整形する
// （名前ベース UUID v5 と同様の手法）。同じ入力なら常に同じ ID になるので、再試行しても冪等。
export function managedExtensionCompensationOperationId(
  operationId: string,
): string {
  const bytes = createHash('sha256')
    .update(`managed-extension-recoverPrevious:${operationId.toLowerCase()}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function ref(value: unknown): ManagedSessionDurableRef {
  return assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'extension config reference',
  );
}

// 【補足】参照配列の検証（最大 8 件、resourceId の重複禁止）。
function refs(value: unknown): readonly ManagedSessionDurableRef[] {
  if (!Array.isArray(value) || value.length > 8) invalid();
  const parsed = value.map(ref);
  if (new Set(parsed.map((entry) => entry.resourceId)).size !== parsed.length)
    invalid();
  return parsed;
}

// 【補足】`value is number` は型ガード。minimum 以上の安全な整数かを判定する。
function revision(value: unknown, minimum: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

function invalid(): never {
  throw new ManagedSessionRecordError('Invalid Managed configuration install.');
}
