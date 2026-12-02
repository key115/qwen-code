/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の CSI（Container Storage Interface、ここでは
// Alibaba Cloud のディスクプラグイン）ワーカーとコントロールプレーンの間でやり取りする
// JSON 文書（envelope）の型定義・生成・厳格な検証をまとめたもの。扱う文書は次のとおり:
//   - boot v3 文書（ManagedCsiBoot）: ワーカー起動時の設定。boot v2（ManagedContextBoot）を包む。
//   - attest（身元証明）リクエスト/レスポンス: マウントされたディスクが予約どおりか証明する。
//   - drain（退役時の封印 seal / 状態確認 status）リクエスト。
//   - acknowledge（ツール結果の配送確定 ACK）リクエスト/レスポンス。
// 主な利用元: managed-csi-worker.ts（HTTP ルート）、managed-runtime-attestation-worker.ts（boot 解析）、
// managed-runtime-tool-executor.ts（ACK 処理）、managed-csi-file-envelope.ts、managed-csi-mount.ts。
// 設計方針: closed()（末尾の関数）で「キー集合が完全一致する」ことを要求し、余分/不足のキーを
// 一切許さない閉じたスキーマ（closed contract）として検証する。失敗時は詳細を漏らさない固定メッセージで throw。
import { createHash } from 'node:crypto';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import {
  createManagedContextAttestationResponse,
  parseManagedContextBoot,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { isCanonicalDecimalText } from './managed-workspace-binding.js';

// 【補足】プロトコル識別子・内部 HTTP パス・ACK 本文のサイズ上限（16 KiB）。
export const MANAGED_CSI_PROTOCOL = 'managed-csi/1';
export const MANAGED_CSI_ATTEST_PATH =
  '/internal/managed-runtime/csi/v1/attest';
export const MANAGED_CSI_DRAIN_PATH = '/internal/managed-runtime/csi/v1/drain';
export const MANAGED_CSI_ACK_PATH =
  '/internal/managed-runtime/csi/v1/acknowledge';
export const MANAGED_CSI_WORKER_ACK_PROTOCOL =
  'managed-csi-original-worker-ack/1';
export const MANAGED_CSI_ACK_LIMIT_BYTES = 16 * 1024;

// 【補足】ツール結果の配送が確定（committed）したことを示す ACK 本体。manifest は
// 永続化されたツール結果マニフェストへの参照、historyRevision は 1 以上の履歴リビジョン。
export interface ManagedCsiAcknowledgement {
  readonly executionCallId: string;
  readonly manifest: ManagedSessionDurableRef;
  readonly deliveryStatus: 'committed';
  readonly historyRevision: number;
}

// 【補足】ACK リクエスト全体。typeof MANAGED_CSI_PROTOCOL は「その定数値そのものの文字列リテラル型」
// を意味し、'managed-csi/1' 以外の値を型レベルで禁止する。
export interface ManagedCsiAckRequest {
  readonly protocolVersion: 1;
  readonly managedCsi: typeof MANAGED_CSI_PROTOCOL;
  readonly workerAck: typeof MANAGED_CSI_WORKER_ACK_PROTOCOL;
  readonly retirementId: string;
  readonly context: ReturnType<typeof createManagedContextAttestationResponse>;
  readonly storage: ManagedCsiStorage;
  readonly pod: ManagedCsiPodIdentity;
  readonly reference: LocalShellCaptureRequest['reference'];
  readonly acknowledgement: ManagedCsiAcknowledgement;
}

export interface ManagedCsiAckResponse extends ManagedCsiAckRequest {
  readonly state: 'ACKNOWLEDGED';
  readonly captureIdentity: ToolResultExpectedIdentity;
}

// 【補足】ACK 検証失敗を表す例外。status は HTTP ステータスに対応し、
// 400 = 形式不正（スキーマ違反）、409 = 形式は正しいが内容がこのワーカーの状態と矛盾。
// constructor(readonly status ...) はパラメータプロパティ構文で、フィールド宣言と代入を兼ねる。
export class ManagedCsiAckRequestError extends Error {
  constructor(readonly status: 400 | 409) {
    super('Managed CSI acknowledgement conflicts.');
  }
}

// 【補足】ACK の生バイト列を JSON として解析する。
//   1. TextDecoder の fatal: true で不正な UTF-8 を例外にする。
//   2. parseManagedSessionRecordJson でサイズ上限・重複キー等の共通検証を先に通す。
//   3. JSON.parse の reviver（第 3 引数 context.source は Node 22+ の「元のソース文字列」取得機能）で、
//      数値は先頭 0 なしの正の整数表記（例: "1", "42"）だけを許可。0・負数・小数・指数表記は拒否する。
// 呼び出し元: managed-csi-worker.ts の acknowledge ルート。
export function parseManagedCsiAckJson(bytes: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  parseManagedSessionRecordJson(text, MANAGED_CSI_ACK_LIMIT_BYTES);
  return JSON.parse(
    text,
    (_key: string, value: unknown, context?: { source?: string }) => {
      if (
        typeof value === 'number' &&
        (context?.source === undefined || !/^[1-9][0-9]*$/.test(context.source))
      )
        throw new Error('Managed CSI acknowledgement JSON is invalid.');
      return value;
    },
  ) as unknown;
}

// 【補足】acknowledgement オブジェクトを検証して型付きの値に変換する。manifest は
// 'managed-tool-result-manifest' v1 で、サイズは 1〜65536 バイトに限る。
// 不正なら空メッセージの Error（呼び出し側で 400/409 に変換される）。
export function parseManagedCsiAcknowledgement(
  value: unknown,
): ManagedCsiAcknowledgement {
  const ack = closed(value, [
    'deliveryStatus',
    'executionCallId',
    'historyRevision',
    'manifest',
  ]);
  const manifest = assertManagedSessionDurableRef(
    ack['manifest'] as ManagedSessionJsonValue,
    'manifest',
  );
  if (
    ack['deliveryStatus'] !== 'committed' ||
    !Number.isSafeInteger(ack['historyRevision']) ||
    (ack['historyRevision'] as number) < 1 ||
    manifest.kind !== 'managed-tool-result-manifest' ||
    manifest.schemaVersion !== 1 ||
    manifest.byteLength < 1 ||
    manifest.byteLength > 65536
  )
    throw new Error();
  return {
    executionCallId: stableId(ack['executionCallId']),
    manifest,
    deliveryStatus: 'committed',
    historyRevision: ack['historyRevision'] as number,
  };
}

// 【補足】ツール結果キャプチャ（capture）の識別情報を検証する。テナント/セッション/ターン/
// 呼び出し ID などをまとめた ToolResultExpectedIdentity（managed-tool-result-store.ts）を返す。
// revision は 1 固定、captureId は小文字英数字・_・- の 1〜128 文字。
export function parseManagedCsiCaptureIdentity(
  value: unknown,
): ToolResultExpectedIdentity {
  const identity = closed(value, [
    'bindingGeneration',
    'callId',
    'captureId',
    'executionCallId',
    'invocationDigest',
    'revision',
    'sessionId',
    'tenantId',
    'turnId',
  ]);
  if (
    !isCanonicalDecimalText(identity['bindingGeneration']) ||
    identity['revision'] !== 1 ||
    typeof identity['captureId'] !== 'string' ||
    !/^[a-z0-9_-]{1,128}$/.test(identity['captureId']) ||
    !invocationDigest(identity['invocationDigest'])
  )
    throw new Error();
  return {
    tenantId: stableId(identity['tenantId']),
    sessionId: stableId(identity['sessionId']),
    turnId: stableId(identity['turnId']),
    executionCallId: stableId(identity['executionCallId']),
    callId: stableId(identity['callId']),
    invocationDigest: identity['invocationDigest'],
    bindingGeneration: identity['bindingGeneration'],
    captureId: identity['captureId'],
    revision: 1,
  };
}

// 【補足】ACK リクエストを 2 段階で検証する:
//   1 段目（失敗 → 400）: キー集合、retirementId（UUID）、reference、acknowledgement の形式。
//   2 段目（失敗 → 409）: Pod 識別、プロトコル版、isolationClass が 'workspace' であること、
//      context / storage / pod の各フィールドが boot 文書と実際の Pod に一致すること。
// 戻り値の storage / pod はスプレッド（{ ...x }）で浅いコピーにしてから返す。
// 呼び出し元: managed-csi-worker.ts、managed-runtime-tool-executor.ts。
export function parseManagedCsiAckRequest(
  value: unknown,
  boot: ManagedCsiBoot,
  pod: ManagedCsiPodIdentity,
): ManagedCsiAckRequest {
  let request: Record<string, unknown>;
  let reference: LocalShellCaptureRequest['reference'];
  let acknowledgement: ManagedCsiAcknowledgement;
  const context = createManagedContextAttestationResponse(boot.context);
  try {
    request = closed(value, ACK_REQUEST_KEYS);
    if (
      typeof request['retirementId'] !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
        request['retirementId'],
      )
    )
      throw new Error();
    const ref = closed(request['reference'], [
      'argsDigest',
      'callId',
      'promptId',
      'sessionId',
    ]);
    if (!invocationDigest(ref['argsDigest'])) throw new Error();
    reference = {
      sessionId: stableId(ref['sessionId']),
      promptId: stableId(ref['promptId']),
      callId: stableId(ref['callId']),
      argsDigest: ref['argsDigest'],
    };
    acknowledgement = parseManagedCsiAcknowledgement(
      request['acknowledgement'],
    );
    closed(request['context'], Object.keys(context).sort());
    closed(request['storage'], STORAGE_KEYS);
    closed(request['pod'], ['namespace', 'nodeName', 'uid']);
  } catch {
    throw new ManagedCsiAckRequestError(400);
  }
  try {
    validateManagedCsiPodIdentity(pod, boot.storage.namespace);
    if (
      request['protocolVersion'] !== 1 ||
      request['managedCsi'] !== MANAGED_CSI_PROTOCOL ||
      request['workerAck'] !== MANAGED_CSI_WORKER_ACK_PROTOCOL ||
      boot.context.isolationClass !== 'workspace'
    )
      throw new Error();
    // 【補足】as const でタプルの要素型を固定し、分割代入で [キー名, 期待値] を取り出す。
    // 期待値の全フィールドがリクエスト側と === で一致するかを確認する。
    for (const [key, expected] of [
      ['context', context],
      ['storage', boot.storage],
      ['pod', pod],
    ] as const) {
      const fields = request[key] as Record<string, unknown>;
      if (
        !Object.entries(expected).every(
          ([name, field]) => fields[name] === field,
        )
      )
        throw new Error();
    }
  } catch {
    throw new ManagedCsiAckRequestError(409);
  }
  return {
    protocolVersion: 1,
    managedCsi: MANAGED_CSI_PROTOCOL,
    workerAck: MANAGED_CSI_WORKER_ACK_PROTOCOL,
    retirementId: request['retirementId'] as string,
    context,
    storage: { ...boot.storage },
    pod: { ...pod },
    reference,
    acknowledgement,
  };
}

// 【補足】ACK レスポンスの検証。managed-runtime-tool-executor.ts の acknowledgeOriginalCsi() が
// 自ら組み立てたレスポンスを返す前にこれで自己検証する。state が 'ACKNOWLEDGED' であること、リクエスト部分を
// parseManagedCsiAckRequest で再検証すること、さらに captureIdentity がテナント・実行呼び出し ID・
// 呼び出し ID・引数ダイジェストの点でリクエストと一致するかを確認する。不一致はすべて 409。
export function parseManagedCsiAckResponse(
  value: unknown,
  boot: ManagedCsiBoot,
  pod: ManagedCsiPodIdentity,
): ManagedCsiAckResponse {
  try {
    const response = closed(
      value,
      [...ACK_REQUEST_KEYS, 'captureIdentity', 'state'].sort(),
    );
    if (response['state'] !== 'ACKNOWLEDGED') throw new Error();
    const request = parseManagedCsiAckRequest(
      Object.fromEntries(ACK_REQUEST_KEYS.map((key) => [key, response[key]])),
      boot,
      pod,
    );
    const identity = parseManagedCsiCaptureIdentity(
      response['captureIdentity'],
    );
    if (
      identity.tenantId !== boot.context.tenantId ||
      identity.executionCallId !== request.acknowledgement.executionCallId ||
      identity.callId !== request.reference.callId ||
      identity.invocationDigest !== request.reference.argsDigest
    )
      throw new Error();
    return { ...request, state: 'ACKNOWLEDGED', captureIdentity: identity };
  } catch {
    throw new ManagedCsiAckRequestError(409);
  }
}

// 【補足】ACK リクエストに必須のキー一覧。closed() はソート済みのキー列と比較するため、
// ここもアルファベット順に並べてある。
const ACK_REQUEST_KEYS = [
  'acknowledgement',
  'context',
  'managedCsi',
  'pod',
  'protocolVersion',
  'reference',
  'retirementId',
  'storage',
  'workerAck',
];

function stableId(value: unknown): string {
  return assertManagedSessionStableId(value as ManagedSessionJsonValue, 'id');
}

// 【補足】`value is string` は型ガード（type guard）。true を返した後の呼び出し側では
// value が string 型として扱われる（Java の instanceof 後のキャストを自動化したようなもの）。
// 形式は任意の "sha256:" 接頭辞 + 16 進 64 桁。
function invocationDigest(value: unknown): value is string {
  return typeof value === 'string' && /^(?:sha256:)?[0-9a-f]{64}$/.test(value);
}

// 【補足】boot 文書の storage 部。PVC/PV の UID、CSI ドライバ名（Alibaba Cloud ディスク固定）、
// ボリュームハンドル、ディスクシリアル、物理キー（physicalKey(): バックエンド・ドライバ・
// ハンドルの SHA-256）、登録/予約のリビジョンなど、どのディスクを使うべきかを特定する情報。
export interface ManagedCsiStorage {
  readonly clusterDomain: string;
  readonly namespace: string;
  readonly pvcUid: string;
  readonly pvUid: string;
  readonly driver: 'diskplugin.csi.alibabacloud.com';
  readonly volumeHandle: string;
  readonly backendDomain: string;
  readonly diskSerial: string;
  readonly physicalKey: string;
  readonly registrationRevision: string;
  readonly reservationId: string;
  readonly reservationRevision: string;
}

/** Boot v3 wraps the unchanged closed boot-v2 contract. （boot v3 は、変更されていない閉じた boot v2 の契約をそのまま包む。） */
export interface ManagedCsiBoot {
  readonly type: 'boot';
  readonly version: 3;
  readonly managedCsi: typeof MANAGED_CSI_PROTOCOL;
  readonly context: ManagedContextBoot;
  readonly storage: ManagedCsiStorage;
}

// 【補足】ワーカーが動いている Kubernetes Pod の識別情報（UID・名前空間・ノード名）。
export interface ManagedCsiPodIdentity {
  readonly uid: string;
  readonly namespace: string;
  readonly nodeName: string;
}

// 【補足】実際のマウントを観測した結果のレシート。mountId は /proc/self/mountinfo の ID、
// source は /dev/nvmeXnY のデバイス、rootDevice / rootInode はマウントルートディレクトリの
// st_dev / st_ino（10 進文字列）。managed-csi-mount.ts が生成する。
export interface ManagedCsiMountReceipt {
  readonly mountId: string;
  readonly device: string;
  readonly source: string;
  readonly diskSerial: string;
  readonly rootDevice: string;
  readonly rootInode: string;
}

// 【補足】attest リクエストの期待形を boot 文書から作る。Object.freeze で不変化している。
// validateManagedCsiAttestationRequest() がこれと受信値を比較する。
export function createManagedCsiAttestationRequest(boot: ManagedCsiBoot) {
  return Object.freeze({
    protocolVersion: 1,
    managedCsi: MANAGED_CSI_PROTOCOL,
    provisionRequestId: boot.context.provisionRequestId,
    physicalKey: boot.storage.physicalKey,
    registrationRevision: boot.storage.registrationRevision,
    reservationId: boot.storage.reservationId,
    reservationRevision: boot.storage.reservationRevision,
  });
}

// 【補足】drain リクエストの検証失敗（400 = 形式不正、409 = 状態と矛盾）。
export class ManagedCsiDrainRequestError extends Error {
  constructor(readonly status: 400 | 409) {
    super('Managed CSI drain request is invalid.');
  }
}

// 【補足】drain リクエストの組み立て。operation は 'seal'（退役のため封印）か 'status'（状態照会）。
// 【推測】主にテストでリクエストを作るためのヘルパー（本番コードからの呼び出しは見当たらない）。
export function createManagedCsiDrainRequest(
  boot: ManagedCsiBoot,
  pod: ManagedCsiPodIdentity,
  retirementId: string,
  operation: 'seal' | 'status',
) {
  return {
    protocolVersion: 1,
    managedCsi: MANAGED_CSI_PROTOCOL,
    operation,
    retirementId,
    context: createManagedContextAttestationResponse(boot.context),
    storage: boot.storage,
    pod,
  };
}

// 【補足】drain リクエストの検証。形式（operation と retirementId）の不正は 400、
// Pod・プロトコル・context/storage/pod の不一致は 409。ACK と同じ 2 段階構成。
// 呼び出し元: managed-csi-worker.ts、managed-csi-file-envelope.ts。
export function parseManagedCsiDrainRequest(
  value: unknown,
  boot: ManagedCsiBoot,
  pod: ManagedCsiPodIdentity,
): { operation: 'seal' | 'status'; retirementId: string } {
  let request: Record<string, unknown>;
  try {
    request = closed(value, [
      'context',
      'managedCsi',
      'operation',
      'pod',
      'protocolVersion',
      'retirementId',
      'storage',
    ]);
    if (
      (request['operation'] !== 'seal' && request['operation'] !== 'status') ||
      typeof request['retirementId'] !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
        request['retirementId'],
      )
    )
      throw new Error();
  } catch {
    throw new ManagedCsiDrainRequestError(400);
  }
  try {
    validateManagedCsiPodIdentity(pod, boot.storage.namespace);
    if (
      request['protocolVersion'] !== 1 ||
      request['managedCsi'] !== MANAGED_CSI_PROTOCOL
    )
      throw new Error();
    for (const [key, expected] of [
      ['context', createManagedContextAttestationResponse(boot.context)],
      ['storage', boot.storage],
      ['pod', pod],
    ] as const) {
      const actual = closed(request[key], Object.keys(expected).sort());
      if (
        !Object.entries(expected).every(
          ([name, field]) => actual[name] === field,
        )
      )
        throw new Error();
    }
  } catch {
    throw new ManagedCsiDrainRequestError(409);
  }
  return {
    operation: request['operation'],
    retirementId: request['retirementId'],
  } as {
    operation: 'seal' | 'status';
    retirementId: string;
  };
}

// 【補足】受信した attest リクエストが boot から作った期待値と完全一致するか検証する。
export function validateManagedCsiAttestationRequest(
  value: unknown,
  boot: ManagedCsiBoot,
): void {
  const expected = createManagedCsiAttestationRequest(boot);
  try {
    const actual = closed(value, Object.keys(expected).sort());
    if (
      !Object.entries(expected).every(([key, field]) => actual[key] === field)
    )
      throw new Error();
  } catch {
    throw new Error('Managed CSI attestation request is invalid.');
  }
}

// 【補足】`asserts value is X` はアサーション関数の型シグネチャ。例外なく戻れば、以降
// value は ManagedCsiPodIdentity 型として扱われる。UID は UUID 形式、名前空間は boot と一致、
// ノード名は DNS ラベル（各ラベル 63 文字以下、全体 253 文字以下）形式であることを確認する。
export function validateManagedCsiPodIdentity(
  value: unknown,
  namespace: string,
): asserts value is ManagedCsiPodIdentity {
  const pod = closed(value, ['namespace', 'nodeName', 'uid']);
  if (
    typeof pod['uid'] !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(pod['uid']) ||
    pod['namespace'] !== namespace ||
    typeof pod['nodeName'] !== 'string' ||
    pod['nodeName'].length > 253 ||
    !pod['nodeName']
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw new Error('Managed CSI Pod identity is unavailable.');
}

// 【補足】ワーカーが返す attest レスポンス（マウント証明）の検証。確認内容:
//   - context / storage / pod が boot と期待 Pod に一致。
//   - mount.mountId は 1〜2^32-1、source は /dev/nvme… 形式、diskSerial は予約どおり。
//   - rootDevice（st_dev）が mount.device（"major:minor"）から計算した dev_t と一致
//     → 証明されたルートが本当にそのブロックデバイス上にあることを示す。
export function validateManagedCsiAttestationResponse(
  value: unknown,
  boot: ManagedCsiBoot,
  expectedPod: ManagedCsiPodIdentity,
): void {
  try {
    validateManagedCsiPodIdentity(expectedPod, boot.storage.namespace);
    const response = closed(value, [
      'context',
      'managedCsi',
      'mount',
      'pod',
      'protocolVersion',
      'storage',
    ]);
    const context = createManagedContextAttestationResponse(boot.context);
    for (const [key, expected] of [
      ['context', context],
      ['storage', boot.storage],
      ['pod', expectedPod],
    ] as const) {
      const fields = closed(response[key], Object.keys(expected).sort());
      if (
        !Object.entries(expected).every(
          ([name, field]) => fields[name] === field,
        )
      )
        throw new Error();
    }
    const mount = closed(response['mount'], [
      'device',
      'diskSerial',
      'mountId',
      'rootDevice',
      'rootInode',
      'source',
    ]);
    if (
      response['protocolVersion'] !== 1 ||
      response['managedCsi'] !== MANAGED_CSI_PROTOCOL ||
      !unsignedDecimal(mount['mountId'], 0xffff_ffffn, true) ||
      typeof mount['source'] !== 'string' ||
      mount['source'].length > 128 ||
      !/^\/dev\/nvme(?:0|[1-9][0-9]*)n[1-9][0-9]*$/.test(mount['source']) ||
      mount['diskSerial'] !== boot.storage.diskSerial ||
      !unsignedDecimal(mount['rootDevice'], 0xffff_ffff_ffff_ffffn, false) ||
      !unsignedDecimal(mount['rootInode'], 0xffff_ffff_ffff_ffffn, true) ||
      linuxDeviceNumber(mount['device']) !== mount['rootDevice']
    )
      throw new Error();
  } catch {
    throw new Error('Managed CSI attestation response is invalid.');
  }
}

// 【補足】"major:minor" 文字列を glibc の makedev() と同じビット配置で 64 ビット値に変換し、
// 10 進文字列で返す。ビット配置: minor の下位 8 ビット → bit0-7、major の下位 12 ビット → bit8-19、
// minor の上位 24 ビット → bit20-43、major の上位 20 ビット → bit44-63。
// 64 ビット整数は number では精度が足りないため BigInt（末尾 n のリテラル）で計算する。
/** Linux/glibc dev_t encodes 32-bit major and minor in a 64-bit value. （Linux/glibc の dev_t は、32 ビットのメジャー番号とマイナー番号を 1 つの 64 ビット値にエンコードする。） */
export function linuxDeviceNumber(value: unknown): string {
  if (typeof value !== 'string') throw new Error();
  const parts = value.split(':');
  if (
    parts.length !== 2 ||
    !parts.every((part) => unsignedDecimal(part, 0xffff_ffffn, false))
  )
    throw new Error();
  const major = BigInt(parts[0]);
  const minor = BigInt(parts[1]);
  return (
    ((major & 0xfffn) << 8n) |
    ((major & 0xffff_f000n) << 32n) |
    (minor & 0xffn) |
    ((minor & 0xffff_ff00n) << 12n)
  ).toString();
}

// 【補足】先頭 0 なしの符号なし 10 進文字列で、maximum 以下かを判定する型ガード。
// positive が true なら "0" も拒否する。
function unsignedDecimal(
  value: unknown,
  maximum: bigint,
  positive: boolean,
): value is string {
  return (
    typeof value === 'string' &&
    /^(?:0|[1-9][0-9]{0,19})$/.test(value) &&
    (!positive || value !== '0') &&
    BigInt(value) <= maximum
  );
}

const BOOT_KEYS = ['context', 'managedCsi', 'storage', 'type', 'version'];
const STORAGE_KEYS = [
  'backendDomain',
  'clusterDomain',
  'diskSerial',
  'driver',
  'namespace',
  'physicalKey',
  'pvUid',
  'pvcUid',
  'registrationRevision',
  'reservationId',
  'reservationRevision',
  'volumeHandle',
];
const INVALID = 'Managed CSI boot document is invalid.';

// 【補足】boot v3 文書の解析・検証。呼び出し元: managed-runtime-attestation-worker.ts、
// managed-csi-file-envelope.ts。主な検証:
//   1. キー集合（boot / storage）が完全一致し、context は parseManagedContextBoot で検証。
//   2. 文字列フィールドは空・空白のみ・制御文字（C0/C1）・孤立サロゲートを拒否し長さ上限を課す。
//   3. namespace は DNS ラベル、driver は Alibaba Cloud ディスク固定、reservationId は UUID、
//      physicalKey は 16 進 64 桁で、かつ physicalKey() の再計算値と一致すること。
//   4. context.mountRoot は '/' 始まりの絶対パスで、空要素・'.'・'..'・バックスラッシュを含まない。
// どこで失敗しても固定メッセージ INVALID の Error に置き換える。結果は Object.freeze で不変化。
export function parseManagedCsiBoot(value: unknown): ManagedCsiBoot {
  try {
    const boot = closed(value, BOOT_KEYS);
    const storage = closed(boot['storage'], STORAGE_KEYS);
    const context = parseManagedContextBoot(boot['context']);
    if (
      boot['type'] !== 'boot' ||
      boot['version'] !== 3 ||
      boot['managedCsi'] !== MANAGED_CSI_PROTOCOL
    ) {
      throw new Error(INVALID);
    }
    for (const [key, maximum] of [
      ['clusterDomain', 256],
      ['backendDomain', 256],
      ['volumeHandle', 512],
      ['pvcUid', 128],
      ['pvUid', 128],
    ] as const) {
      const text = storage[key];
      if (
        typeof text !== 'string' ||
        text === '' ||
        /^[ \u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]+$/u.test(
          text,
        ) ||
        text.length > maximum ||
        Array.from(text).some(
          (char) =>
            char.charCodeAt(0) <= 31 ||
            (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159),
        ) ||
        /[\ud800-\udfff]/u.test(text)
      )
        throw new Error(INVALID);
    }
    if (
      typeof storage['namespace'] !== 'string' ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(storage['namespace']) ||
      storage['driver'] !== 'diskplugin.csi.alibabacloud.com' ||
      typeof storage['diskSerial'] !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(storage['diskSerial']) ||
      !isCanonicalDecimalText(storage['registrationRevision']) ||
      !isCanonicalDecimalText(storage['reservationRevision']) ||
      typeof storage['reservationId'] !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
        storage['reservationId'],
      ) ||
      typeof storage['physicalKey'] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(storage['physicalKey']) ||
      !context.mountRoot.startsWith('/') ||
      context.mountRoot.length > 2048 ||
      context.mountRoot.includes('\\') ||
      !context.mountRoot
        .slice(1)
        .split('/')
        .every((part) => part !== '' && part !== '.' && part !== '..') ||
      physicalKey(
        storage['backendDomain'] as string,
        storage['driver'],
        storage['volumeHandle'] as string,
      ) !== storage['physicalKey']
    )
      throw new Error(INVALID);
    return Object.freeze({
      type: 'boot',
      version: 3,
      managedCsi: MANAGED_CSI_PROTOCOL,
      context,
      storage: Object.freeze({ ...storage }) as unknown as ManagedCsiStorage,
    });
  } catch {
    throw new Error(INVALID);
  }
}

// 【補足】物理ディスクを一意に表すキーを計算する。各フィールドを「4 バイトのビッグエンディアン長 +
// UTF-8 バイト列」で連結してから SHA-256 する（長さ接頭辞により、区切り文字の曖昧さによる
// 衝突を防ぐ）。先頭のドメイン分離タグ 'qwen-csi-physical/1' で他用途のハッシュと区別する。
function physicalKey(backend: string, driver: string, handle: string): string {
  const hash = createHash('sha256');
  for (const field of ['qwen-csi-physical/1', backend, driver, handle]) {
    const bytes = Buffer.from(field, 'utf8');
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.byteLength);
    hash.update(size).update(bytes);
  }
  return hash.digest('hex');
}

// 【補足】value がプレーンオブジェクトで、そのキー集合が keys（ソート済み）と完全一致することを
// 確認して Record として返す。余計なキーも欠けたキーも許さない。keys は必ずソート済みで渡すこと。
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID);
  const fields = Object.keys(value).sort();
  if (
    fields.length !== keys.length ||
    !fields.every((field, index) => field === keys[index])
  )
    throw new Error(INVALID);
  return value as Record<string, unknown>;
}
