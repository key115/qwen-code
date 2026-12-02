/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
  parseManagedExtensionRuntimeConfiguration,
} from './managed-extension-profile.js';
import {
  computeManagedContextDigest,
  isCanonicalDecimalText,
  isManagedIdentifier,
  isWorkspaceStorageId,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';

// TypeScript half of the managed-context/1 envelope contract (W0a-2). The
// shared fixtures in contracts/managed-context-v1.fixtures.json pin it, and a
// conformance test in packages/managed-agent-server pins the same key sets,
// routes and digests. The Runtime worker serves it for boot v2 (W0c-1).
//
// 日本語
// managed-context/1 エンベロープ契約（W0a-2）の TypeScript 側の実装。contracts/managed-context-v1.fixtures.json の
// 共有フィクスチャがこれを固定し、packages/managed-agent-server（Java 側）の適合性テストが同じキー集合・
// ルート・ダイジェストを固定している。Runtime ワーカーは boot v2 のためにこれを提供する（W0c-1）。
//
// 【補足】このファイルの役割（まとめ）: Broker（管理側サーバー）と Runtime ワーカーの間でやり取りする
// 文書を厳密に検証・生成する。
// - boot: Broker がワーカー起動時に渡す文書（トークン・リース・テナント・ワークスペース・マウント先など）
// - ready: ワーカーが起動完了を知らせる文書（127.0.0.1 の待ち受け URL）
// - attest: Broker がワーカーの身元を確認する要求とその応答
// - context（installation）: セッションごとのコンテキスト（作業ディレクトリ等のバインディング）を
//   ワーカーに設置する要求と、その受領記録（receipt）
// どの文書も「キー集合が完全一致する閉じたオブジェクト」でなければ拒否する（readClosed）。
// 主な利用元: managed-runtime-attestation-worker.ts（boot 解析・ready 生成）、
// managed-context-worker.ts / managed-csi-file-worker.ts（ManagedContextInstallations の生成）、
// managed-workspace-activation.ts（設置記録の参照）、managed-csi-native-readback.ts。

// 【補足】プロトコル名・boot/ready のバージョン・リクエスト本文の上限（16KiB）。
export const MANAGED_CONTEXT_PROTOCOL = 'managed-context/1';
export const MANAGED_CONTEXT_BOOT_VERSION = 2;
export const MANAGED_CONTEXT_READY_VERSION = 2;
export const MANAGED_CONTEXT_BODY_LIMIT_BYTES = 16 * 1024;

// 【補足】ワーカーが提供する 2 つの内部ルート（attest と context）の定義。Object.freeze と `as const` で
// 実行時・型の両面から変更不可にしている（Java の不変リスト＋定数に相当）。
export const MANAGED_CONTEXT_ROUTES = Object.freeze([
  Object.freeze({
    key: 'attest',
    method: 'POST',
    path: '/internal/managed-runtime/v3/attest',
    protocolVersion: 3,
    requestBodyLimitBytes: MANAGED_CONTEXT_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_CONTEXT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
  Object.freeze({
    key: 'context',
    method: 'POST',
    path: '/internal/managed-runtime/v3/context',
    protocolVersion: 3,
    requestBodyLimitBytes: MANAGED_CONTEXT_BODY_LIMIT_BYTES,
    responseBodyLimitBytes: MANAGED_CONTEXT_BODY_LIMIT_BYTES,
    cacheControl: 'no-store',
  }),
] as const);

const PROTOCOL_VERSION = MANAGED_CONTEXT_ROUTES[0].protocolVersion;
const INVALID_BOOT_MESSAGE = 'Managed context boot document is invalid.';
const MAXIMUM_MOUNT_ROOT_BYTES = 4096;
/** The Broker's limit for a Runtime Session ID, in UTF-16 code units. （Broker が定める Runtime セッション ID の上限長。UTF-16 コード単位で数える） */
const MAXIMUM_SESSION_ID_LENGTH = 512;
const MAXIMUM_PORT = 65535;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
/** The token68 syntax of a bearer credential (RFC 6750), 1 to 512 long. （Bearer 認証情報の token68 構文（RFC 6750）。長さは 1〜512） */
const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const MAXIMUM_TOKEN_LENGTH = 512;
/** In Unicode mode, this class matches only unpaired surrogates. （Unicode モード（u フラグ）では、この文字クラスはペアになっていないサロゲートだけに一致する） */
const LONE_SURROGATE_PATTERN = /[\ud800-\udfff]/u;
// 【補足】絶対パス: `/` 始まり（POSIX）、`C:\` / `C:/`（Windows ドライブ）、`\\`（UNC パス）。
const ABSOLUTE_PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
// 【補足】ready の URL は `http://127.0.0.1:<ポート>` のみ許可（ループバック限定・先頭 0 のポート不可）。
const READY_URL_PATTERN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;

// Each list is sorted, so it compares element by element with sorted keys.
// 各リストはソート済みなので、ソートしたキーと要素ごとに比較できる。
// 【補足】各 *_KEYS は文書ごとに「過不足なく存在しなければならない」キーの一覧（readClosed で使用）。
const BOOT_KEYS = Object.freeze([
  'capabilityDigest',
  'epoch',
  'isolationClass',
  'leaseId',
  'managedContext',
  'mountRoot',
  'provisionRequestId',
  'runtimeIncarnation',
  'runtimeInstanceId',
  'storageId',
  'tenantId',
  'token',
  'type',
  'version',
  'workspaceGeneration',
  'workspaceId',
] as const);
const READY_KEYS = Object.freeze([
  'epoch',
  'leaseId',
  'managedContext',
  'runtimeIncarnation',
  'runtimeInstanceId',
  'type',
  'url',
  'version',
] as const);
const ATTESTATION_KEYS = Object.freeze([
  'capabilityDigest',
  'isolationClass',
  'managedContext',
  'mountRoot',
  'protocolVersion',
  'provisionRequestId',
  'storageId',
  'tenantId',
  'workspaceGeneration',
  'workspaceId',
] as const);
const INSTALLATION_KEYS = Object.freeze([
  'binding',
  'contextDigest',
  'managedContext',
  'operationId',
  'protocolVersion',
  'sessionId',
] as const);
const BINDING_KEYS = Object.freeze([
  'contextConfigRef',
  'contextRevision',
  'cwdRelative',
  'storageId',
  'tenantId',
  'workspaceGeneration',
  'workspaceId',
] as const);
/** The boot fields that an attestation request must repeat exactly. （attest 要求が完全に同じ値で繰り返さなければならない boot のフィールド） */
const ATTESTED_KEYS = Object.freeze([
  'provisionRequestId',
  'tenantId',
  'workspaceId',
  'workspaceGeneration',
  'storageId',
  'mountRoot',
  'capabilityDigest',
  'isolationClass',
] as const);
/** The binding fields that must match the Workspace the Runtime booted in. （Runtime が起動したワークスペースと一致しなければならないバインディングのフィールド） */
const WORKSPACE_KEYS = Object.freeze([
  'tenantId',
  'workspaceId',
  'workspaceGeneration',
  'storageId',
] as const);

// 【補足】隔離の単位: セッションごと、またはワークスペースごと。
export type ManagedContextIsolationClass = 'session' | 'workspace';

// 【補足】boot v2 文書の型。`typeof MANAGED_CONTEXT_BOOT_VERSION` は定数の値そのもの（2）を型として使う
// リテラル型。`import('./...').X` はインライン型 import（ファイル先頭に import 文を書かずに型だけ参照する）。
export interface ManagedContextBoot {
  readonly type: 'boot';
  readonly managedExtensions?: import('./managed-extension-profile.js').ManagedExtensionRuntimeConfiguration;
  readonly version: typeof MANAGED_CONTEXT_BOOT_VERSION;
  readonly managedContext: typeof MANAGED_CONTEXT_PROTOCOL;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly provisionRequestId: string;
  readonly token: string;
  readonly epoch: number;
  readonly capabilityDigest: string;
  readonly isolationClass: ManagedContextIsolationClass;
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number（倍精度浮動小数点で 2^53 までしか正確でない）を経由しないようにする） */
  readonly workspaceGeneration: string;
  readonly storageId: string;
  /** Where the Broker mounted the Workspace; data until it is verified. （Broker がワークスペースをマウントした場所。検証されるまでは単なるデータとして扱う） */
  readonly mountRoot: string;
}

// 【補足】ready v2 文書の型（ワーカー → Broker）。
export interface ManagedContextReady {
  readonly type: 'ready';
  readonly version: typeof MANAGED_CONTEXT_READY_VERSION;
  readonly managedContext: typeof MANAGED_CONTEXT_PROTOCOL;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly url: string;
}

// 【補足】attest v3 の応答（boot の身元情報をそのまま返す）。
export interface ManagedContextAttestationResponse {
  readonly managedExtensions?: import('./managed-extension-profile.js').ManagedExtensionRuntimeConfiguration;
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly managedContext: typeof MANAGED_CONTEXT_PROTOCOL;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly provisionRequestId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: string;
  readonly storageId: string;
  readonly mountRoot: string;
  readonly capabilityDigest: string;
  readonly isolationClass: ManagedContextIsolationClass;
}

// 【補足】コンテキスト設置の受領記録（同じ operationId の再要求には同じ receipt を返す）。
export interface ManagedContextReceipt {
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly managedContext: typeof MANAGED_CONTEXT_PROTOCOL;
  readonly operationId: string;
  readonly sessionId: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly epoch: number;
  readonly contextDigest: string;
  readonly contextRevision: string;
  readonly workspaceGeneration: string;
}

// 【補足】拒否の種類（HTTP ステータスとエラーコードの組）。判別可能なユニオン型（discriminated union）
// で、`'status' in x` や status/code の値で分岐できる。
// - 400 managed_runtime_attestation_invalid: 形式不正
// - 409 managed_runtime_identity_conflict: 身元（テナント・ワークスペース等）が boot と不一致
// - 409 managed_context_conflict: 同じ操作/セッションに別のコンテキストが既に設置済み
// - 409 managed_context_unavailable: 検証できない／記録できない
export type ManagedContextRefusal =
  | {
      readonly status: 400;
      readonly code: 'managed_runtime_attestation_invalid';
    }
  | {
      readonly status: 409;
      readonly code: 'managed_runtime_identity_conflict';
    }
  | { readonly status: 409; readonly code: 'managed_context_conflict' }
  | { readonly status: 409; readonly code: 'managed_context_unavailable' };

// 【補足】処理結果: 成功（200 と本文）か拒否のいずれか。ジェネリクス Body で本文の型を指定する。
export type ManagedContextOutcome<Body> =
  | { readonly status: 200; readonly body: Body }
  | ManagedContextRefusal;

const INVALID: ManagedContextRefusal = Object.freeze({
  status: 400,
  code: 'managed_runtime_attestation_invalid',
});
const IDENTITY_CONFLICT: ManagedContextRefusal = Object.freeze({
  status: 409,
  code: 'managed_runtime_identity_conflict',
});
const CONTEXT_CONFLICT: ManagedContextRefusal = Object.freeze({
  status: 409,
  code: 'managed_context_conflict',
});
const CONTEXT_UNAVAILABLE: ManagedContextRefusal = Object.freeze({
  status: 409,
  code: 'managed_context_unavailable',
});

/**
 * Validates a boot v2 document and returns a frozen copy of it. Throws
 * without echoing the input, which carries the bearer token.
 *
 * 日本語
 * boot v2 文書を検証し、凍結（freeze）したコピーを返す。入力には Bearer トークンが含まれるので、
 * 例外メッセージに入力をそのまま含めることはしない。
 * 【補足】検証内容: キー集合の完全一致（managedExtensions は任意）、type/version/プロトコル名、
 * トークン・各 ID・エポックの形式、attest 対象フィールドの形式。さらに、拡張機能用の capabilityDigest と
 * managedExtensions の有無が一致していること（拡張用ダイジェストなら設定必須、そうでなければ設定不可）。
 */
export function parseManagedContextBoot(value: unknown): ManagedContextBoot {
  const hasExtensions =
    !!value &&
    typeof value === 'object' &&
    Object.hasOwn(value, 'managedExtensions');
  const boot = readClosed(
    value,
    hasExtensions ? [...BOOT_KEYS, 'managedExtensions'].sort() : BOOT_KEYS,
  );
  if (
    !boot ||
    boot['type'] !== 'boot' ||
    boot['version'] !== MANAGED_CONTEXT_BOOT_VERSION ||
    boot['managedContext'] !== MANAGED_CONTEXT_PROTOCOL ||
    !isBearerToken(boot['token']) ||
    !isManagedIdentifier(boot['runtimeInstanceId']) ||
    !isManagedIdentifier(boot['runtimeIncarnation']) ||
    !isManagedIdentifier(boot['leaseId']) ||
    !isEpoch(boot['epoch']) ||
    !hasValidAttestedFields(boot)
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  if (
    [
      MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
      MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
    ].includes(boot['capabilityDigest'] as string) !== hasExtensions
  )
    throw new Error(INVALID_BOOT_MESSAGE);
  if (hasExtensions) {
    boot['managedExtensions'] = parseManagedExtensionRuntimeConfiguration(
      boot['managedExtensions'],
      boot['capabilityDigest'] as string,
    );
  }
  return Object.freeze(boot) as unknown as ManagedContextBoot;
}

// 【補足】managed-runtime-attestation-worker.ts（と managed-csi-file-envelope.ts）が、HTTP サーバーの
// 待ち受け開始後に呼んで Broker へ返す。
/** The ready v2 record for a worker listening on the loopback `port`. （ループバックの `port` で待ち受けるワーカー用の ready v2 レコード） */
export function createManagedContextReady(
  boot: ManagedContextBoot,
  port: number,
): ManagedContextReady {
  const identity = parseManagedContextBoot(boot);
  if (!Number.isInteger(port) || port < 1 || port > MAXIMUM_PORT) {
    throw new Error('Managed context ready port is invalid.');
  }
  return Object.freeze({
    type: 'ready',
    version: MANAGED_CONTEXT_READY_VERSION,
    managedContext: MANAGED_CONTEXT_PROTOCOL,
    runtimeInstanceId: identity.runtimeInstanceId,
    runtimeIncarnation: identity.runtimeIncarnation,
    leaseId: identity.leaseId,
    epoch: identity.epoch,
    url: `http://127.0.0.1:${port}`,
  });
}

/** Whether a ready record is exactly ready v2 for this boot document. （ready レコードが、この boot 文書に対する ready v2 と厳密に一致するか） */
export function isManagedContextReady(
  value: unknown,
  boot: ManagedContextBoot,
): boolean {
  const identity = parseManagedContextBoot(boot);
  const ready = readClosed(value, READY_KEYS);
  if (
    !ready ||
    ready.type !== 'ready' ||
    ready.version !== MANAGED_CONTEXT_READY_VERSION ||
    ready.managedContext !== MANAGED_CONTEXT_PROTOCOL ||
    ready.runtimeInstanceId !== identity.runtimeInstanceId ||
    ready.runtimeIncarnation !== identity.runtimeIncarnation ||
    ready.leaseId !== identity.leaseId ||
    ready.epoch !== identity.epoch ||
    typeof ready.url !== 'string'
  ) {
    return false;
  }
  const port = READY_URL_PATTERN.exec(ready.url)?.[1];
  return port !== undefined && Number(port) <= MAXIMUM_PORT;
}

/** The attestation v3 response, built from the boot document alone. （boot 文書だけから組み立てる attest v3 の応答） */
export function createManagedContextAttestationResponse(
  boot: ManagedContextBoot,
): ManagedContextAttestationResponse {
  return attestationResponse(parseManagedContextBoot(boot));
}

/**
 * Checks an attestation v3 request body against the boot document: 400 for
 * a bad shape, 409 when any attested field differs, compared exactly.
 *
 * 日本語
 * attest v3 のリクエスト本文を boot 文書と照合する: 形式が不正なら 400、attest 対象のフィールドが
 * 1 つでも異なれば（厳密比較）409。
 * 【補足】managedExtensions は JSON.stringify した結果同士で比較している（構造の完全一致を簡易に判定）。
 */
export function checkManagedContextAttestation(
  body: unknown,
  boot: ManagedContextBoot,
): ManagedContextOutcome<ManagedContextAttestationResponse> {
  const identity = parseManagedContextBoot(boot);
  const request = readClosed(
    body,
    identity.managedExtensions
      ? [...ATTESTATION_KEYS, 'managedExtensions'].sort()
      : ATTESTATION_KEYS,
  );
  if (
    !request ||
    request['protocolVersion'] !== PROTOCOL_VERSION ||
    request['managedContext'] !== MANAGED_CONTEXT_PROTOCOL ||
    !hasValidAttestedFields(request)
  ) {
    return INVALID;
  }
  let managedExtensions;
  if (identity.managedExtensions) {
    try {
      managedExtensions = parseManagedExtensionRuntimeConfiguration(
        request['managedExtensions'],
        request['capabilityDigest'] as string,
      );
    } catch {
      return INVALID;
    }
  }
  if (
    ATTESTED_KEYS.some((key) => request[key] !== identity[key]) ||
    JSON.stringify(managedExtensions) !==
      JSON.stringify(identity.managedExtensions)
  ) {
    return IDENTITY_CONFLICT;
  }
  return { status: 200, body: attestationResponse(identity) };
}

// 【補足】記録済みの設置 1 件（operationId ごと）。
interface Installation {
  readonly sessionId: string;
  readonly contextDigest: string;
  readonly receipt: ManagedContextReceipt;
}

/** An installation request that passed steps 1 to 3, read once. （手順 1〜3 を通過し、一度だけ読み取られた設置要求） */
interface InstallationRequest {
  readonly operationId: string;
  readonly sessionId: string;
  readonly contextDigest: string;
  readonly binding: ManagedContextBinding;
}

/**
 * The context installations of one Runtime, kept for its lifetime. Each
 * request is checked in the contract's order; a repeated installation
 * returns its original receipt, and a refused request records nothing.
 *
 * 日本語
 * 1 つの Runtime のコンテキスト設置記録。Runtime の存続期間中保持する。各要求は契約で定められた順に
 * 検査され、同じ設置の繰り返しには最初の受領記録を返し、拒否された要求は何も記録しない。
 * 【補足】契約上の手順（コード中の「step」）:
 * 1〜3) 形式・ダイジェスト・ワークスペース部分の検査（#read）
 * 4〜5) 既存の設置との照合: 同一なら元の receipt、矛盾すれば競合（#match）
 * 6) バインディングの実効ディレクトリが検証できるか（呼び出し元が渡す verify）
 * 7) 記録して receipt を返す（#record）
 * managed-context-worker.ts と managed-csi-file-worker.ts が生成し、managed-workspace-activation.ts も参照する。
 */
export class ManagedContextInstallations {
  readonly #boot: ManagedContextBoot;
  readonly #operations = new Map<string, Installation>();
  /** The context installed for each Session. （セッションごとに設置されたコンテキスト） */
  readonly #sessions = new Map<string, InstallationRequest>();

  constructor(boot: ManagedContextBoot) {
    this.#boot = parseManagedContextBoot(boot);
  }

  /**
   * Installs one Session's context. `verify` is step 6: it answers whether
   * the binding's effective directory can be verified.
   *
   * 日本語
   * 1 セッションのコンテキストを設置する。`verify` は手順 6 で、バインディングの実効ディレクトリを
   * 検証できるかを答える。
   * 【補足】canRecord は記録してよい状態か（例: Runtime が終了処理中でないか）を呼び出し元が判定する関数。
   * verify は非同期（await 中に他の要求が割り込み得る）なので、検証後にもう一度 #match で照合し直す。
   */
  async install(
    body: unknown,
    verify: (binding: ManagedContextBinding) => Promise<boolean>,
    canRecord: () => boolean = () => true,
  ): Promise<ManagedContextOutcome<ManagedContextReceipt>> {
    const request = this.#read(body);
    if ('status' in request) {
      return request;
    }
    const earlier = this.#match(request);
    if (earlier) {
      return earlier;
    }
    if (!canRecord()) return CONTEXT_UNAVAILABLE;
    const verified = await verify(request.binding);
    // Another installation may have been recorded during the verification.
    // 検証の間に、別の設置が記録されているかもしれない。
    return (
      this.#match(request) ??
      (verified && canRecord() ? this.#record(request) : CONTEXT_UNAVAILABLE)
    );
  }

  /** The binding installed for a Session, if any. （セッションに設置されたバインディング。無ければ undefined） */
  installed(sessionId: string): ManagedContextBinding | undefined {
    return this.#sessions.get(sessionId)?.binding;
  }

  // 【補足】セッションの設置要求を、プロトコル情報付きの凍結オブジェクトとして返す（無ければ undefined）。
  installation(
    sessionId: string,
  ): Readonly<Record<string, unknown>> | undefined {
    const request = this.#sessions.get(sessionId);
    return request
      ? Object.freeze({
          protocolVersion: PROTOCOL_VERSION,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          ...request,
        })
      : undefined;
  }

  /**
   * Every installed Session's id and binding. The file-tool boundary check
   * reads it to tell "inside a sibling Session" from "inside the mount".
   *
   * 日本語
   * 設置済みの全セッションの ID とバインディング。ファイルツールの境界チェックがこれを読み、
   * 「兄弟セッションの中」なのか「マウントの中」なのかを区別する。
   */
  bindings(): ReadonlyArray<readonly [string, ManagedContextBinding]> {
    return [...this.#sessions.entries()].map(
      ([sessionId, request]) => [sessionId, request.binding] as const,
    );
  }

  /** Steps 1 to 3: the shape, the digest and the Workspace part. （手順 1〜3: 形式、ダイジェスト、ワークスペース部分） */
  // 【補足】要求の contextDigest は、バインディングからワーカー自身が計算し直した値と一致しなければならない
  // （改ざん・不整合の検出）。ワークスペース部分が boot と違えば身元の競合とする。
  #read(body: unknown): InstallationRequest | ManagedContextRefusal {
    const request = readClosed(body, INSTALLATION_KEYS);
    const binding = request && readClosed(request.binding, BINDING_KEYS);
    if (
      !request ||
      !binding ||
      request.protocolVersion !== PROTOCOL_VERSION ||
      request.managedContext !== MANAGED_CONTEXT_PROTOCOL ||
      !isManagedIdentifier(request.operationId) ||
      !isRuntimeSessionId(request.sessionId) ||
      !isDigest(request.contextDigest)
    ) {
      return INVALID;
    }
    const contextDigest = digestOf(binding);
    if (
      contextDigest === undefined ||
      contextDigest !== request.contextDigest
    ) {
      return INVALID;
    }
    if (WORKSPACE_KEYS.some((key) => binding[key] !== this.#boot[key])) {
      return IDENTITY_CONFLICT;
    }
    return {
      operationId: request.operationId,
      sessionId: request.sessionId,
      contextDigest,
      binding: Object.freeze(binding) as ManagedContextBinding,
    };
  }

  /** Steps 4 and 5: the original receipt, a conflict, or nothing. （手順 4 と 5: 元の受領記録、競合、または何もなし） */
  // 【補足】同じ operationId が既にあれば、内容が同じなら元の receipt（冪等な再試行）、違えば競合。
  // operationId は新しくても、同じセッションに別ダイジェストのコンテキストが設置済みなら競合。
  #match(
    request: InstallationRequest,
  ): ManagedContextOutcome<ManagedContextReceipt> | undefined {
    const previous = this.#operations.get(request.operationId);
    if (previous) {
      return previous.sessionId === request.sessionId &&
        previous.contextDigest === request.contextDigest
        ? { status: 200, body: previous.receipt }
        : CONTEXT_CONFLICT;
    }
    const installed = this.#sessions.get(request.sessionId);
    return installed !== undefined &&
      installed.contextDigest !== request.contextDigest
      ? CONTEXT_CONFLICT
      : undefined;
  }

  /** Step 7: records the installation and returns its receipt. （手順 7: 設置を記録し、その受領記録を返す） */
  #record(
    request: InstallationRequest,
  ): ManagedContextOutcome<ManagedContextReceipt> {
    const { operationId, sessionId, contextDigest, binding } = request;
    const receipt: ManagedContextReceipt = Object.freeze({
      protocolVersion: PROTOCOL_VERSION,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      operationId,
      sessionId,
      runtimeInstanceId: this.#boot.runtimeInstanceId,
      runtimeIncarnation: this.#boot.runtimeIncarnation,
      epoch: this.#boot.epoch,
      contextDigest,
      contextRevision: binding.contextRevision,
      workspaceGeneration: binding.workspaceGeneration,
    });
    this.#operations.set(
      operationId,
      Object.freeze({ sessionId, contextDigest, receipt }),
    );
    this.#sessions.set(sessionId, request);
    return { status: 200, body: receipt };
  }
}

// 【補足】boot の身元情報から attest 応答を組み立てる（トークンは含めない）。
function attestationResponse(
  identity: ManagedContextBoot,
): ManagedContextAttestationResponse {
  return Object.freeze({
    protocolVersion: PROTOCOL_VERSION,
    managedContext: MANAGED_CONTEXT_PROTOCOL,
    runtimeInstanceId: identity.runtimeInstanceId,
    runtimeIncarnation: identity.runtimeIncarnation,
    leaseId: identity.leaseId,
    epoch: identity.epoch,
    provisionRequestId: identity.provisionRequestId,
    tenantId: identity.tenantId,
    workspaceId: identity.workspaceId,
    workspaceGeneration: identity.workspaceGeneration,
    storageId: identity.storageId,
    mountRoot: identity.mountRoot,
    capabilityDigest: identity.capabilityDigest,
    isolationClass: identity.isolationClass,
    ...(identity.managedExtensions
      ? { managedExtensions: identity.managedExtensions }
      : {}),
  });
}

/**
 * Copies an object's fields when its own keys are exactly `keys`, so every
 * later check and use reads one snapshot. Anything else is undefined.
 *
 * 日本語
 * オブジェクト自身のキーがちょうど `keys` と一致する場合にフィールドをコピーし、以後の検査と利用が
 * すべて同じ 1 つのスナップショットを読むようにする。それ以外（余分なキー・不足するキー・配列など）は undefined。
 * 【補足】スナップショットを取るのは、ゲッター等で読むたびに値が変わる入力に対し、「検査した値」と
 * 「使う値」がずれる（TOCTOU）のを防ぐため。`<Key extends string>` は Key を文字列型に制約したジェネリクス。
 */
function readClosed<Key extends string>(
  value: unknown,
  keys: readonly Key[],
): Record<Key, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const present = Object.keys(value).sort();
  if (
    present.length !== keys.length ||
    !present.every((key, index) => key === keys[index])
  ) {
    return undefined;
  }
  const snapshot = {} as Record<Key, unknown>;
  for (const key of keys) {
    snapshot[key] = (value as Record<Key, unknown>)[key];
  }
  return snapshot;
}

// 【補足】attest 対象フィールドの形式検査。`(typeof ATTESTED_KEYS)[number]` は配列要素の型
// （＝キー名のユニオン型）を取り出す書き方。
function hasValidAttestedFields(
  fields: Record<(typeof ATTESTED_KEYS)[number], unknown>,
): boolean {
  return (
    isManagedIdentifier(fields.provisionRequestId) &&
    isManagedIdentifier(fields.tenantId) &&
    isManagedIdentifier(fields.workspaceId) &&
    isCanonicalDecimalText(fields.workspaceGeneration) &&
    isWorkspaceStorageId(fields.storageId) &&
    isMountRoot(fields.mountRoot) &&
    isDigest(fields.capabilityDigest) &&
    (fields.isolationClass === 'session' ||
      fields.isolationClass === 'workspace')
  );
}

/** The W0a digest of a closed binding, or undefined when it is invalid. （閉じたバインディングの W0a ダイジェスト。不正なら undefined） */
function digestOf(
  binding: Record<(typeof BINDING_KEYS)[number], unknown>,
): string | undefined {
  try {
    return computeManagedContextDigest(binding as ManagedContextBinding);
  } catch {
    return undefined;
  }
}

// 【補足】以下の is* 関数は戻り値型が `value is string` などの「型ガード」で、true を返した分岐では
// 呼び出し側で value がその型に絞り込まれる（Java の instanceof 後のキャストを自動で行うイメージ）。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * A Runtime Session ID: 1 to 512 UTF-16 units as the Broker counts them,
 * well-formed so that every JSON encoder carries it unchanged, and no NUL.
 *
 * 日本語
 * Runtime セッション ID: Broker の数え方で 1〜512 UTF-16 単位、どの JSON エンコーダーでも変化せずに
 * 運べるよう整形式（孤立サロゲートを含まない）で、NUL 文字を含まないこと。
 */
function isRuntimeSessionId(value: unknown): value is string {
  return (
    isNonEmptyString(value) &&
    value.length <= MAXIMUM_SESSION_ID_LENGTH &&
    !value.includes('\0') &&
    !LONE_SURROGATE_PATTERN.test(value)
  );
}

function isBearerToken(value: unknown): value is string {
  return (
    matches(BEARER_TOKEN_PATTERN, value) &&
    (value as string).length <= MAXIMUM_TOKEN_LENGTH
  );
}

function matches(pattern: RegExp, value: unknown): boolean {
  return typeof value === 'string' && pattern.test(value);
}

function isEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isDigest(value: unknown): value is string {
  return matches(DIGEST_PATTERN, value);
}

/**
 * An absolute path of 1 to 4096 UTF-8 bytes: well-formed UTF-16 without a
 * Unicode Cc control character (C0, DEL and C1).
 *
 * 日本語
 * 1〜4096 UTF-8 バイトの絶対パス: 整形式の UTF-16 で、Unicode の Cc 制御文字（C0、DEL、C1）を含まないこと。
 * 【補足】for...of で文字列を回すとコードポイント単位（サロゲートペアは 1 文字）で取り出される。
 * 長さはまず UTF-16 単位で粗く弾き、最後に UTF-8 のバイト数で正確に確認している。
 */
function isMountRoot(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > MAXIMUM_MOUNT_ROOT_BYTES ||
    !ABSOLUTE_PATH_PATTERN.test(value)
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return false;
    }
  }
  return Buffer.byteLength(value, 'utf8') <= MAXIMUM_MOUNT_ROOT_BYTES;
}
