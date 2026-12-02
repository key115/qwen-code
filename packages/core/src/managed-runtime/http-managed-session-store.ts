/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドセッション（Managed Session）のジャーナルとリソースを、
// ローカルファイルではなくリモートの HTTP ストア（コントロールプレーン / ブローカー）に保存する
// クライアント実装。ローカル版は local-jsonl-managed-session-journal-store.ts。
// - createHttpManagedSessionStores(): ジャーナルストア・リソースストア・ツール結果ストア・
//   ライフサイクル認可・自動化（/loop）・メモリ等の操作を 1 つのオブジェクトにまとめて返す。
//   主な呼び出し元は packages/cli/src/serve/hosted-harness-session/session-open.ts。
// - readOnlyManagedSessionSnapshot(): HTTP ストアを開かずに、インラインで渡されたスナップショットを
//   検証して読み取る。呼び出し元は original-receipt-checkpoint.ts。
// - 書き込みは「ライター・リース（writer lease）」を取得した 1 プロセスだけが行える単一ライター方式で、
//   トランザクション単位のコミットと、ダイジェスト（SHA-256）による整合性検証を徹底している。
import {
  MANAGED_TOOL_MEASUREMENTS_KIND,
  parseManagedToolMeasurementEvidence,
} from './managed-tool-measurements.js';
import {
  EXECUTION_DIAGNOSTICS_KIND,
  parseManagedExecutionEvidence,
} from './managed-execution-diagnostics.js';
import {
  parseManagedPermissionRules,
  nonEmptyManagedPermissionRules,
  type ManagedPermissionRules,
} from './managed-permission-rules.js';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionRecordError,
  assertManagedSessionKey,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  managedSessionEventRefs,
  managedSessionKeysEqual,
  parseManagedSessionCommitMarker,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type { ManagedSessionJsonValue } from './managed-session-inbox.js';
import { tryParseHarnessCheckpointV1 } from './managed-harness-checkpoint.js';
import {
  CHECKPOINT_HISTORY_KIND,
  checkpointHistoryPage,
  checkpointStorageBody,
  isPagedHarnessCheckpoint,
} from './managed-checkpoint-history.js';
import {
  HOSTED_RECOVERY_RESOURCE_KINDS,
  HOSTED_MODEL_REQUEST_BYTES,
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from './hosted-recovery-records.js';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import {
  MANAGED_MODEL_STATISTICS_RESOURCE_KINDS,
  parseManagedStatisticsEnvelope,
} from './managed-model-statistics.js';
import type {
  HostedHarnessPlacement,
  HostedHarnessReleaseRequest,
  HostedHarnessReleaseReceipt,
} from './hosted-harness-release.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  parseToolResultManifestBytes,
} from './managed-tool-result.js';
import {
  MANAGED_MESSAGE_CHUNKS_KIND,
  managedMessageChunkParts,
} from './managed-message-chunks.js';
import {
  HOSTED_TOOL_RESULT_RESOURCE_LIMITS,
  type DurableToolResultResourceStore,
} from './resource-tool-result-store.js';
import {
  ManagedSessionCommitRejectedError,
  scanManagedSessionJournal,
  type ManagedSessionActivationLease,
  type ManagedSessionCommitProof,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalScan,
  type ManagedSessionJournalStore,
  type ManagedSessionResourceStore,
  type ManagedSessionWakeStamp,
} from './managed-session-storage.js';

// 【補足】HTTP ストアとの通信契約（ヘッダー名・サイズ上限・リース期間の範囲）。
// `as const` で全プロパティを readonly のリテラル型にしている（Java の static final 定数群に近い）。
export const HTTP_MANAGED_SESSION_STORE_CONTRACT = {
  tenantHeader: 'X-Qwen-Tenant-Id',
  writerTokenHeader: 'X-Qwen-Managed-Writer-Token',
  maxInlineResourceBytes: 64 * 1024,
  maxResourcesPerTransaction: 1024,
  minimumWriterTokenLength: 32,
  maximumWriterTokenLength: 512,
  minimumLeaseDurationMs: 1_000,
  maximumLeaseDurationMs: 300_000,
} as const;

const MAX_ATTACHMENT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_NATIVE_SNAPSHOT_PAGE_BYTES = 16 * 1024 * 1024;

// 【補足】リソース種別（kind）ごとに、1 リクエストにインラインで載せられる最大バイト数を返す。
// チェックポイントや添付入力などは既定値（64 KiB）より大きい上限を持つ。
export function managedSessionInlineResourceBytes(kind: string): number {
  if (kind === 'managed-checkpoint')
    return MANAGED_SESSION_LIMITS.maxEventBytes;
  if (kind === 'managed-input') return MAX_ATTACHMENT_INPUT_BYTES;
  if (kind === 'managed-agent-skills') return 2 * 1024 * 1024;
  if (kind === 'hosted-model-request') return HOSTED_MODEL_REQUEST_BYTES;
  return HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
}

const WRITER_TOKEN = new RegExp(
  `^[A-Za-z0-9_-]{${HTTP_MANAGED_SESSION_STORE_CONTRACT.minimumWriterTokenLength},${HTTP_MANAGED_SESSION_STORE_CONTRACT.maximumWriterTokenLength}}$`,
);
const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const debugLogger = createDebugLogger('MANAGED_SESSION_STORE');

// WHATWG URL normalizes IPv4 literals (127.1 → 127.0.0.1) and keeps IPv6
// brackets; a 127.-prefixed DNS name (127.example.com) is not an IPv4 literal.
// WHATWG URL は IPv4 リテラルを正規化し（127.1 → 127.0.0.1）、IPv6 の角括弧は残す。
// 127. で始まる DNS 名（127.example.com）は IPv4 リテラルではない点に注意。
// 【補足】ループバック宛てなら平文 http:// を許可するための判定（allowInsecureHttp 参照）。
function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    (isIPv4(lower) && lower.startsWith('127.')) ||
    lower === '[::1]'
  );
}

// 【補足】createHttpManagedSessionStores() の設定。baseUrl はストアの URL、sessionKey は対象セッション、
// writerId はこのライターの識別子。fetchFn はテスト時にモックの fetch を差し込むための口。
export interface HttpManagedSessionStoreOptions {
  readonly baseUrl: string;
  readonly sessionKey: ManagedSessionKey;
  readonly writerId: string;
  readonly leaseDurationMs?: number;
  readonly requestTimeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  /** Test and controlled-recovery hook. Normal callers generate a fresh token. （テストおよび制御された復旧用のフック。通常の呼び出し元は新しいトークンを生成する） */
  readonly writerToken?: string;
  /**
   * Opt-in for plaintext http:// broker URLs on non-loopback hosts. Writer
   * tokens cross the wire unencrypted on such URLs, so they are refused
   * without this flag.
   *
   * 日本語
   * ループバック以外のホストで平文 http:// のブローカー URL を使うためのオプトイン。
   * その場合ライタートークンが暗号化されずに送信されるため、このフラグが無ければ拒否される。
   */
  readonly allowInsecureHttp?: boolean;
}

export interface ManagedSessionLifecycleAuthority {
  readonly operationId: string;
  readonly claimGeneration: number;
}

export interface CsiApplicationRetirementStatus {
  readonly format: 'qwen-csi-application-retirement/1';
  readonly retirementId: string;
  readonly stage: 'SETTLING' | 'FROZEN' | 'CUT' | 'DRAINED';
  readonly progressVersion: number;
  readonly frozenRequestSha256: string | null;
  readonly cutSha256: string | null;
  readonly finalizeReceiptSha256: string | null;
}

export interface ManagedQueuedUserMessage {
  readonly id: string;
  readonly revision: number;
  readonly input: readonly unknown[];
}

export interface ManagedMemoryQuery {
  readonly operation:
    | 'binding'
    | 'recall'
    | 'search'
    | 'remember'
    | 'get'
    | 'forget';
  readonly inputId?: string;
  readonly callId?: string;
  readonly query?: string;
  readonly content?: string;
  readonly memoryId?: string;
  readonly expectedContent?: string;
}

/**
 * Committed event envelopes of one Harness-owned Turn, in journal order,
 * covering `(afterSequence, throughSequence]`.
 *
 * 日本語
 * ハーネス（Harness）が所有する 1 ターン（Turn）の、コミット済みイベントエンベロープ。
 * ジャーナル順に並び、シーケンス範囲 `(afterSequence, throughSequence]`（左開・右閉）を覆う。
 * 【補足】ingestEvents() でコントロールプレーンへ送る（push する）リクエスト本体。
 */
export interface ManagedEventIngestRequest {
  readonly eventEpoch: string;
  readonly turnId: string;
  readonly promptId: string;
  readonly afterSequence: number;
  readonly throughSequence: number;
  readonly events: readonly unknown[];
  readonly end?: 'parked' | 'recovery_blocked';
}

export interface ManagedEventIngestReceipt {
  readonly cursor: number;
  readonly leaseRenewAfterMillis: number;
  /** The request recorded the Turn's terminal event. （このリクエストでターンの終端イベントが記録されたか） */
  readonly terminal: boolean;
}

// 【補足】createHttpManagedSessionStores() が返すファサード（窓口）。supports*() 系は
// コントロールプレーンがどの機能に対応しているか（サーバーの機能ネゴシエーション結果）を返し、
// 残りは内部の ManagedSessionStoreHttpClient へ処理を委譲する。
export interface HttpManagedSessionStores {
  supportsModelDiagnostics(): boolean;
  supportsExecutionDiagnostics(): boolean;
  /** Whether the control plane delivers a suspended Session's wake inputs. （サスペンド中セッションの起床入力をコントロールプレーンが配送するか） */
  supportsWakeDispatch(): boolean;
  /** Whether this control plane lets a background Session suspend behind the pull. （バックグラウンドのセッションがプル待ちの裏でサスペンドすることを許すか） */
  supportsRuntimeObservation(): boolean;
  supportsActionParking(): boolean;
  /** Whether a park certificate may share its seal with a background hold. （パーク証明書がバックグラウンド保持とシールを共有してよいか） */
  supportsBackgroundActionParking(): boolean;
  /** Whether a wake-started Turn's approval wait may park. （起床で開始したターンの承認待ちをパークしてよいか） */
  supportsWakeActionParking(): boolean;
  /** Whether a clean wake-sealed suspension may release its placement. （正常に起床シールされたサスペンドが配置（placement）を解放してよいか） */
  supportsSuspensionPlacementRelease(): boolean;
  readonly journalStore: ManagedSessionJournalStore;
  readonly resourceStore: ManagedSessionResourceStore;
  readonly publication: HttpToolPublicationOwner;
  readonly toolResultResources: DurableToolResultResourceStore;
  readonly csiRetirement: {
    joinWriter(): Promise<void>;
    prepare(records: readonly unknown[]): Promise<{
      readonly commitBodyBase64: string;
      readonly preparedCommitSha256: string;
    }>;
    complete(retirementId: string): Promise<CsiApplicationRetirementStatus>;
  };
  assertWritable(): Promise<void>;
  stopLocal(): Promise<void>;
  /**
   * Ends the writer lease's renewal timer without fencing the client. A
   * suspension that cannot confirm its seal needs the lease to lapse so a
   * successor generation fences the old writer, while the same client must
   * still be able to reconcile that seal — `stopLocal()` refuses those
   * requests too. An on-demand renewal for a commit still runs.
   *
   * 日本語
   * クライアントをフェンス（無効化）せずに、ライターリースの更新タイマーだけを止める。
   * シールを確認できなかったサスペンドでは、リースを失効させて後継世代に旧ライターを
   * フェンスさせる必要がある一方、同じクライアントはそのシールの照合（reconcile）を続けられなければならない。
   * `stopLocal()` はそうしたリクエストも拒否してしまうため、こちらを使う。
   * コミットのためのオンデマンドな更新は引き続き実行される。
   */
  stopWriterRenewal(): void;
  quiesceOwnership(placement: HostedHarnessPlacement): Promise<void>;
  releaseOwnership(
    request: HostedHarnessReleaseRequest,
  ): Promise<HostedHarnessReleaseReceipt>;
  /**
   * Pushes a Turn's committed envelopes. After a clean seal only the park
   * marker may follow, on the sealed incarnation and before the placement
   * release.
   *
   * 日本語
   * ターンのコミット済みエンベロープを送信する。正常にシールした後に続けてよいのは
   * パークマーカーだけで、それもシール済みのインカネーション上かつ配置解放の前に限られる。
   */
  ingestEvents(
    request: ManagedEventIngestRequest,
  ): Promise<ManagedEventIngestReceipt>;
  close(): Promise<void>;
  setLifecycleAuthority(authority?: ManagedSessionLifecycleAuthority): void;
  authorizeLifecycle(kind?: 'close' | 'delete'): Promise<void>;
  authorizeOrdinary(
    kind?: 'legacy-close' | `configuration:${string}`,
  ): Promise<void>;
  approvalSelection(): Promise<ManagedSessionApprovalSelection | undefined>;
  modelConfig(expectedDigest: string, kind?: 'legacy-close'): Promise<unknown>;
  memory(query: ManagedMemoryQuery): Promise<unknown>;
  automationsCreate(
    definition: ManagedAutomationDefinitionInput,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
  automationsList(
    cursor?: string,
    limit?: number,
  ): Promise<ManagedAutomationPage>;
  automationsRetire(
    automationId: string,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult>;
  claimUserMessages(
    promptId: string,
    initialOnly?: boolean,
  ): Promise<ManagedQueuedUserMessage[]>;
}

export interface ManagedSessionApprovalSelection {
  readonly mode: 'default' | 'auto-edit' | 'yolo' | 'auto';
  readonly permissionRules?: ManagedPermissionRules;
  readonly revision: number;
}

export interface HttpToolPublicationOwner {
  owner(): Promise<{ writerId: string; writerGeneration: number }>;
  request(
    path: string,
    body: Record<string, unknown>,
    token?: string,
  ): Promise<unknown>;
  rememberAdmission(publicationId: string, ref: ManagedSessionDurableRef): void;
}

export class ManagedSessionStoreHttpError extends ManagedSessionRecordError {
  constructor(
    readonly status: number,
    readonly remoteCode: string,
    message: string,
    readonly contentionExhausted?: boolean,
    // The envelope's other scalar fields, such as the limit a refusal names.
    // エラーエンベロープのその他のスカラー項目（拒否理由に含まれる上限値など）。
    readonly details?: Readonly<Record<string, string | number | boolean>>,
    // The refusing store route ("POST /writers:renew", "GET /restore", …).
    // The public message is shared across server predicates (review
    // #14522), so the route travels in its own field.
    // 拒否したストアのルート（"POST /writers:renew" や "GET /restore" など）。
    // 公開メッセージは複数のサーバー側判定で共通なので（review #14522）、ルートは別フィールドで運ぶ。
    readonly route?: string,
  ) {
    super(message);
    this.name = 'ManagedSessionStoreHttpError';
  }
  // Sanitized writer-vs-store-head pairing captured at the moment of the
  // refusal (review #14522), when the refusal carried that context.
  // 拒否時点で取得した「ライター側の状態とストアのヘッド」の対応情報（機密を除去済み）。
  // 拒否がその文脈を含んでいた場合のみ設定される（review #14522）。
  writerRefusalContext?: string;
}

// 【補足】ストアが HTTP ステータスで応答した場合は ManagedSessionStoreHttpError（status/remoteCode を持つ）、
// ネットワーク断・応答読み取り失敗など HTTP 応答として届かなかった場合は ManagedSessionStoreTransportError。
// 後者は「リクエストが届いたか不明」な失敗として isUncertainStoreFailure() で扱われる。
export class ManagedSessionStoreTransportError extends ManagedSessionRecordError {}

/**
 * The fixed-interval /loop definition the internal `automations:create`
 * route admits (the H6 snake_case wire shape). The Session id is forced to
 * the bound Session by the route, so the tool omits it.
 *
 * 日本語
 * 内部ルート `automations:create` が受け付ける、固定間隔の /loop 定義（H6 の snake_case 形式）。
 * セッション ID はルート側でバインド済みセッションに強制されるため、ツールからは送らない。
 */
export interface ManagedAutomationDefinitionInput {
  readonly cron: string;
  readonly prompt: string;
  readonly goal?: string;
  readonly timezone?: string;
  readonly session_mode: 'persistent';
  readonly overlap?: string;
  readonly catch_up?: string;
  readonly catch_up_limit?: number;
  readonly enabled?: boolean;
  readonly gate?: unknown;
}

/** One H6 definition as the internal routes answer it (PublicAutomation). （内部ルートが返す H6 定義 1 件） */
export interface ManagedPublicAutomation {
  readonly id: string;
  readonly sessionId: string;
  readonly cron: string;
  readonly timezone: string;
  readonly goal: string | null;
  readonly state: string;
  readonly enabled: boolean;
}

/** A create/retire answer: the definition plus the Idempotency-Key replay mark. （作成/廃止の応答: 定義と、Idempotency-Key による再送（replay）かどうかの印） */
export interface ManagedAutomationResult {
  readonly automation: ManagedPublicAutomation;
  readonly replayed: boolean;
}

/** One page of the bound Session's definitions (PublicList). （バインド済みセッションの定義一覧の 1 ページ） */
export interface ManagedAutomationPage {
  readonly data: readonly ManagedPublicAutomation[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

// 【補足】自動化 API の応答 JSON を読む。通信系の失敗（TypeError/DOMException）は TransportError に、
// JSON 構文エラーは破損（corrupt）エラーに変換する。以下の asPublicAutomation/parseAutomation* は
// snake_case のワイヤ形式を検証しつつ camelCase の TS オブジェクトへ変換する。
async function readAutomationJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException)
      throw new ManagedSessionStoreTransportError(
        'Managed automation response failed.',
      );
    if (error instanceof SyntaxError)
      throw corrupt('Managed automation response is invalid JSON.');
    throw error;
  }
}

function asPublicAutomation(value: unknown): ManagedPublicAutomation {
  const record = asRecord(value, 'automation definition');
  if (
    typeof record['id'] !== 'string' ||
    typeof record['session_id'] !== 'string' ||
    typeof record['cron'] !== 'string' ||
    typeof record['timezone'] !== 'string' ||
    typeof record['state'] !== 'string' ||
    typeof record['enabled'] !== 'boolean'
  )
    throw corrupt('invalid automation definition.');
  return {
    id: record['id'],
    sessionId: record['session_id'],
    cron: record['cron'],
    timezone: record['timezone'],
    goal: typeof record['goal'] === 'string' ? record['goal'] : null,
    state: record['state'],
    enabled: record['enabled'],
  };
}

function parseAutomationResult(
  value: unknown,
  route: string,
): ManagedAutomationResult {
  const record = asRecord(value, `automation result from ${route}`);
  if (typeof record['replayed'] !== 'boolean')
    throw corrupt(`invalid automation result from ${route}.`);
  return {
    automation: asPublicAutomation(record['body']),
    replayed: record['replayed'],
  };
}

function parseAutomationPage(
  value: unknown,
  route: string,
): ManagedAutomationPage {
  const record = asRecord(value, `automation list from ${route}`);
  if (!Array.isArray(record['data']) || typeof record['has_more'] !== 'boolean')
    throw corrupt(`invalid automation list from ${route}.`);
  const next = record['next_cursor'];
  if (next !== null && next !== undefined && typeof next !== 'string')
    throw corrupt(`invalid automation list cursor from ${route}.`);
  return {
    data: record['data'].map((entry) => asPublicAutomation(entry)),
    hasMore: record['has_more'],
    nextCursor: typeof next === 'string' ? next : null,
  };
}

/**
 * Failures that leave the commit's outcome unknown: the request may have
 * reached the store. A retry is safe only against a proved head, which the
 * writer re-establishes after its lease lapses.
 *
 * 日本語
 * コミットの結果が不明になる失敗（リクエストがストアに届いた可能性がある）かを判定する。
 * 再試行が安全なのは、証明済みのヘッド（head）に対して行う場合だけで、ライターは
 * リース失効後にそのヘッドを再確立する。
 * 【補足】429・5xx・通信エラー・タイムアウト/中断（AbortError/TimeoutError）が該当する。
 */
function isUncertainStoreFailure(error: unknown): boolean {
  return (
    (error instanceof ManagedSessionStoreHttpError &&
      (error.status === 429 || error.status >= 500)) ||
    error instanceof ManagedSessionStoreTransportError ||
    error instanceof TypeError ||
    (error instanceof DOMException &&
      ['AbortError', 'TimeoutError'].includes(error.name))
  );
}

/**
 * True when the Store refused this seal, with a 4xx other than 429, so it
 * did not land. Any other failure, including one raised after a 2xx answer,
 * may have left the head sealed.
 *
 * 日本語
 * ストアがこのシールを 429 以外の 4xx で拒否した（＝シールは反映されていない）場合に true。
 * それ以外の失敗（2xx 応答の後に発生したものを含む）は、ヘッドがシール済みになっている可能性がある。
 */
function sealRefused(error: unknown): boolean {
  return (
    error instanceof ManagedSessionStoreHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// 【補足】HTTP ストア一式を組み立てるファクトリ。リソースストアと HTTP クライアントは相互参照するため、
// 先にリソースストアを作り、クライアント生成後に bind() で結び付ける（循環依存の解消）。
// 返すオブジェクトの各メソッドは client の対応メソッドへの薄い委譲（アロー関数で this を束縛）。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session/session-open.ts
export function createHttpManagedSessionStores(
  options: HttpManagedSessionStoreOptions,
): HttpManagedSessionStores {
  const resources = new HttpManagedSessionResourceStore();
  const client = new ManagedSessionStoreHttpClient(options, resources);
  resources.bind(client);
  return {
    supportsModelDiagnostics: () => client.supportsModelDiagnostics(),
    supportsExecutionDiagnostics: () => client.supportsExecutionDiagnostics(),
    supportsWakeDispatch: () => client.supportsWakeDispatch(),
    supportsRuntimeObservation: () => client.supportsRuntimeObservation(),
    supportsActionParking: () => client.supportsActionParking(),
    supportsBackgroundActionParking: () =>
      client.supportsBackgroundActionParking(),
    supportsWakeActionParking: () => client.supportsWakeActionParking(),
    supportsSuspensionPlacementRelease: () =>
      client.supportsSuspensionPlacementRelease(),
    journalStore: new HttpManagedSessionJournalStore(client),
    resourceStore: resources,
    publication: {
      owner: () => client.publicationOwner(),
      request: (path, body, token) =>
        client.publicationRequest(path, body, token),
      rememberAdmission: (publicationId, ref) =>
        client.rememberAdmission(publicationId, ref),
    },
    toolResultResources: {
      publish: (kind, bytes, resourceId) =>
        client.publishToolResult(kind, bytes, resourceId),
      read: (ref) => client.readResource(ref),
    },
    csiRetirement: {
      joinWriter: () => client.joinOriginalCsiWriter(),
      prepare: (records) => client.prepareOriginalCsiCommit(records),
      complete: (retirementId) =>
        client.completeOriginalCsiRetirement(retirementId),
    },
    assertWritable: () => client.assertWritable(),
    stopLocal: () => client.stopLocal(),
    stopWriterRenewal: () => client.stopWriterRenewal(),
    quiesceOwnership: (placement) => client.quiesceOwnership(placement),
    releaseOwnership: (request) => client.releaseOwnership(request),
    ingestEvents: (request) => client.ingestEvents(request),
    close: () => client.seal(),
    setLifecycleAuthority: (authority) =>
      client.setLifecycleAuthority(authority),
    authorizeLifecycle: (kind) => client.authorizeLifecycle(kind),
    authorizeOrdinary: (kind) => client.authorizeOrdinary(kind),
    approvalSelection: () => client.approvalSelection(),
    modelConfig: (expectedDigest, kind) =>
      client.modelConfig(expectedDigest, kind),
    memory: (query) => client.memory(query),
    automationsCreate: (definition, idempotencyKey) =>
      client.automationsCreate(definition, idempotencyKey),
    automationsList: (cursor, limit) => client.automationsList(cursor, limit),
    automationsRetire: (automationId, idempotencyKey) =>
      client.automationsRetire(automationId, idempotencyKey),
    claimUserMessages: (promptId, initialOnly) =>
      client.claimUserMessages(promptId, initialOnly),
  };
}

/** Fixed inline observation; never opens the HTTP store or acquires a writer. （固定されたインラインの観測。HTTP ストアを開くこともライターを取得することもない） */
// 【補足】処理の流れ:
//   1. フォーマット・セッションキー・ヘッド（head）を検証する。
//   2. トランザクションを revision 順に 1 件ずつ復号し、バイト長と SHA-256 を照合しつつ記述子を作る。
//   3. 全トランザクションを連結してジャーナルとしてスキャンし、ヘッドの値と一致するか確認する。
//   4. 同梱リソースのバイトを検証し、参照グラフを辿って欠落・不整合が無いか確認する。
//   5. 最終的に、参照されていないリソースが含まれていないこと（完全な列挙）まで確認する。
// 呼び出し元: original-receipt-checkpoint.ts
export function readOnlyManagedSessionSnapshot(value: unknown) {
  const snapshot = asRecord(value, 'snapshot');
  if (snapshot['format'] !== 'qwen-csi-receipt-checkpoint-snapshot/1') {
    throw corrupt('snapshot format is unsupported.');
  }
  const sessionKey = assertManagedSessionKey(
    snapshot['sessionKey'] as ManagedSessionJsonValue,
    'snapshot sessionKey',
  );
  const head = parseRestoreHead(snapshot['head']);
  if (
    !['ACTIVE', 'SEALED'].includes(head.state) ||
    head.recoveryStatus !== 'READY' ||
    head.compactedThroughRevision !== 0
  ) {
    throw corrupt('snapshot recovery or compaction is unsupported.');
  }
  const rows = asArray(snapshot['transactions'], 'snapshot transactions');
  if (rows.length !== head.journalRevision || rows.length > 4096) {
    throw corrupt('snapshot transaction enumeration is incomplete.');
  }
  const transactions = rows.map(parseStoredTransaction);
  const chunks: Buffer[] = [];
  const references = new Map<string, Map<number, ManagedSessionDurableRef>>();
  let activationEpoch = 0;
  let checkpointResourceId: string | null = null;
  let totalBytes = 0;
  for (const [index, transaction] of transactions.entries()) {
    if (transaction.journalRevision !== index + 1) {
      throw corrupt('snapshot revisions are not contiguous.');
    }
    const bytes = decodeBase64(transaction.recordBytesBase64, 'recordBytes');
    totalBytes += bytes.length;
    if (
      bytes.length > MANAGED_SESSION_LIMITS.maxTransactionBytes ||
      totalBytes > 128 * 1024 * 1024 ||
      bytes.length !== transaction.byteLength ||
      sha256(bytes) !== transaction.recordDigest
    ) {
      throw corrupt('snapshot transaction bytes conflict.');
    }
    const descriptor = describeTransaction(
      decodeRecords(bytes),
      bytes,
      activationEpoch,
      sessionKey,
    );
    requireStoredTransactionMatches(transaction, descriptor);
    if ((index === 0) !== (descriptor.operation === 'session.create')) {
      throw corrupt('snapshot genesis is missing or repeated.');
    }
    activationEpoch = descriptor.activationEpoch;
    checkpointResourceId =
      descriptor.latestCheckpointResourceId ?? checkpointResourceId;
    for (const ref of descriptor.refs) {
      const revisions = references.get(ref.resourceId) ?? new Map();
      for (const prior of revisions.values()) requireSameRef(prior, ref);
      revisions.set(transaction.journalRevision, ref);
      references.set(ref.resourceId, revisions);
    }
    chunks.push(bytes);
  }
  const journalBytes = Buffer.concat(chunks);
  const scan = scanManagedSessionJournal(journalBytes, sessionKey);
  if (
    scan.header === undefined ||
    scan.uncommitted !== 0 ||
    scan.uncommittedBytes !== 0 ||
    scan.committed !== head.committedSequence ||
    scan.lastMarkerDigest !== head.lastCommitDigest ||
    (scan.activation?.epoch ?? 0) !== head.activationEpoch ||
    checkpointResourceId !== head.latestCheckpointResourceId
  ) {
    throw corrupt('snapshot bytes do not match its complete head.');
  }
  const resources = new Map<
    string,
    { ref: ManagedSessionDurableRef; bytes: Buffer }
  >();
  const resourceRevisions = new Map<string, number[]>();
  const resourceRows = asArray(snapshot['resources'], 'snapshot resources');
  let referenceRows = 0;
  if (resourceRows.length > 4096) {
    throw corrupt('snapshot resource enumeration is incomplete.');
  }
  for (const value of resourceRows) {
    const row = asRecord(value, 'snapshot resource');
    const ref = assertManagedSessionDurableRef(
      row['ref'] as ManagedSessionJsonValue,
      'snapshot resource ref',
    );
    if (resources.has(ref.resourceId))
      throw corrupt('snapshot resource is repeated.');
    const committedRevisions = asArray(
      row['referencedRevisions'],
      'resource revisions',
    ).map((value) => safeCounter(value, 'resource revision'));
    referenceRows += committedRevisions.length;
    if (
      referenceRows > 4096 ||
      committedRevisions.length === 0 ||
      committedRevisions.some(
        (revision, index) =>
          revision < 1 ||
          revision > head.journalRevision ||
          (index > 0 && revision <= committedRevisions[index - 1]),
      )
    ) {
      throw corrupt('snapshot resource reference revisions conflict.');
    }
    resourceRevisions.set(ref.resourceId, committedRevisions);
    const bytes = decodeBase64(
      string(row['bytesBase64'], 'bytesBase64'),
      'resource bytes',
    );
    totalBytes += bytes.length;
    if (
      totalBytes > 128 * 1024 * 1024 ||
      bytes.length !== ref.byteLength ||
      sha256(bytes) !== ref.digest
    ) {
      throw corrupt('snapshot resource bytes conflict.');
    }
    resources.set(ref.resourceId, { ref, bytes });
  }
  const pending = [...references.values()].flatMap((revisions) =>
    [...revisions.entries()].map(([revision, ref]) => ({ revision, ref })),
  );
  for (const { revision, ref } of pending) {
    if (!resourceRevisions.get(ref.resourceId)?.includes(revision)) {
      throw corrupt('snapshot direct resource reference is missing.');
    }
  }
  const visited = new Set<string>();
  while (pending.length > 0) {
    const { revision, ref } = pending.pop()!;
    const key = `${revision}\u0000${ref.resourceId}`;
    const stored = resources.get(ref.resourceId);
    if (stored === undefined) {
      // A manifest committed before the closure edge shipped names page
      // envelopes the Session never staged. Keep such a snapshot
      // inspectable by dropping the dangling page ref from the walk
      // without registering it — adding it would fire the enumeration
      // check below for exactly the snapshots this keeps readable
      // (#13930 R1-43). The same backward-compatibility applies to the
      // extension closure's legacy kinds: a snapshot committed before that
      // closure edge shipped recorded the bundle but never its contributions
      // child (nor the manifest's parts), so an absent one degrades instead of
      // condemning the whole snapshot (R3-1 / R7-1).
      //
      // 日本語
      // クロージャ辺（closure edge）の導入前にコミットされたマニフェストは、セッションが一度も
      // ステージしていないページエンベロープを指していることがある。そうしたスナップショットを
      // 検査可能なままにするため、宙ぶらりんのページ参照は登録せずに走査から外す。登録すると、
      // まさに読めるようにしたいスナップショットで下の列挙チェックが発火してしまう（#13930 R1-43）。
      // 拡張クロージャのレガシー種別にも同じ後方互換を適用する: その辺の導入前にコミットされた
      // スナップショットは、バンドルは記録しても contributions 子リソース（やマニフェストの各パート）を
      // 記録していないので、欠けていてもスナップショット全体を不正とはせず縮退扱いにする（R3-1 / R7-1）。
      if (
        ref.kind === MANAGED_TOOL_RESULT_KINDS.page ||
        LEGACY_EXTENSION_CLOSURE_KINDS.has(ref.kind)
      )
        continue;
      throw corrupt('snapshot resource is missing.');
    }
    if (resourceRevisions.get(ref.resourceId)![0] > revision) {
      // A pre-fix config_install edge may name a child that a later
      // transaction committed. Ignore the stale edge; the child's own
      // reference still registers it.
      // 修正前の config_install 辺は、後のトランザクションでコミットされた子を指していることがある。
      // この古い辺は無視する。子自身の参照によって登録は行われる。
      if (LEGACY_EXTENSION_CLOSURE_KINDS.has(ref.kind)) {
        requireSameRef(stored.ref, ref);
        continue;
      }
      throw corrupt('snapshot dependency was not committed at its use.');
    }
    requireSameRef(stored.ref, ref);
    if (visited.has(key)) continue;
    visited.add(key);
    const revisions = references.get(ref.resourceId) ?? new Map();
    for (const prior of revisions.values()) requireSameRef(prior, ref);
    revisions.set(revision, ref);
    references.set(ref.resourceId, revisions);
    const nested = collectNestedResourceRefs(ref, stored.bytes);
    pending.push(...nested.map((ref) => ({ revision, ref })));
  }
  if (resources.size !== references.size) {
    throw corrupt('snapshot resource enumeration conflicts.');
  }
  for (const [resourceId, revisions] of references) {
    const actual = resourceRevisions.get(resourceId)!;
    if (actual.some((revision) => !revisions.has(revision))) {
      throw corrupt('snapshot resource reference revisions conflict.');
    }
  }
  // 【補足】検査専用なので、書き込み系メソッドはすべて例外を投げる関数に差し替えた
  // 読み取り専用のジャーナルハンドル／リソースストアを返す。
  const rejectWrite = async (): Promise<never> => {
    throw corrupt('snapshot inspection cannot write.');
  };
  const journal: ManagedSessionJournalHandle = {
    sessionKey,
    read: async () =>
      applyActivationLease(
        scanManagedSessionJournal(journalBytes, sessionKey),
        head.activationLease,
      ),
    appendTransaction: rejectWrite,
    blockRecovery: rejectWrite,
    seal: rejectWrite,
    // A snapshot-inspection handle has no open writer; nothing can append.
    // スナップショット検査用ハンドルには開いたライターが無いので、何も追記できない。
    writerSealed: true,
    abort: rejectWrite,
  };
  const resourceStore: ManagedSessionResourceStore = {
    publish: rejectWrite,
    read: async (ref) => {
      const stored = resources.get(ref.resourceId);
      if (stored === undefined) throw corrupt('snapshot resource is missing.');
      requireSameRef(stored.ref, ref);
      return Buffer.from(stored.bytes);
    },
  };
  return { sessionKey, head, transactions, journal, resources: resourceStore };
}

// 【補足】ManagedSessionJournalStore の HTTP 実装。open() でライターリースを取得し、
// 以後は同じハンドルを返す（1 ストア 1 ハンドル）。opening に進行中の Promise を保持し、
// 並行して open() が呼ばれても acquireWriter() が二重に走らないようにしている。
class HttpManagedSessionJournalStore implements ManagedSessionJournalStore {
  private handle: ManagedSessionJournalHandle | undefined;
  private opening: Promise<ManagedSessionJournalHandle> | undefined;

  constructor(private readonly client: ManagedSessionStoreHttpClient) {}

  async open(request: {
    readonly sessionKey: ManagedSessionKey;
  }): Promise<ManagedSessionJournalHandle> {
    if (!managedSessionKeysEqual(request.sessionKey, this.client.sessionKey)) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session store belongs to a different session.',
      );
    }
    if (this.handle !== undefined) return this.handle;
    if (this.opening !== undefined) return this.opening;
    const opening = (async () => {
      await this.client.acquireWriter();
      const handle = new HttpManagedSessionJournalHandle(this.client);
      this.handle = handle;
      return handle;
    })();
    this.opening = opening;
    try {
      return await opening;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }
}

// 【補足】ジャーナルハンドルの HTTP 実装。読み取り・追記・シール等をクライアントへ委譲する。
// 追記失敗時、コミット拒否や結果未確定（Unsettled）以外の致命的エラーならリース更新を止め、
// このライターが使えなくなったリースを延命し続けないようにする。
class HttpManagedSessionJournalHandle implements ManagedSessionJournalHandle {
  readonly sessionKey: ManagedSessionKey;

  constructor(private readonly client: ManagedSessionStoreHttpClient) {
    this.sessionKey = client.sessionKey;
  }

  read(
    options: {
      readonly maxBytes?: number;
    } = {},
  ): Promise<ManagedSessionJournalScan> {
    return this.client.readJournal(options.maxBytes);
  }

  async appendTransaction(records: readonly unknown[]): Promise<void> {
    try {
      await this.client.appendTransaction(records);
    } catch (error) {
      if (
        !(error instanceof ManagedSessionCommitRejectedError) &&
        !(error instanceof ManagedSessionAppendUnsettledError)
      )
        this.client.stopWriterRenewal();
      throw error;
    }
  }

  renewActivation(
    request: Parameters<
      NonNullable<ManagedSessionJournalHandle['renewActivation']>
    >[0],
  ): Promise<ManagedSessionActivationLease | undefined> {
    return this.client.renewActivation(request);
  }

  async settleAppend(): Promise<'landed' | 'absent'> {
    try {
      return await this.client.settleAppend();
    } catch (error) {
      // A permanent settlement failure (another writer owns the position, a
      // malformed head) fences the log exactly like a failed append, so the
      // keepalive must stop instead of extending a lease this writer can no
      // longer use. An unsettled answer stays recoverable.
      // 恒久的な確定失敗（別ライターがその位置を所有している、ヘッドが不正など）は、追記失敗と
      // 同様にログをフェンスする。よってこのライターがもう使えないリースを延長しないよう、
      // キープアライブを止める必要がある。未確定（unsettled）の応答なら回復可能なままとする。
      if (!(error instanceof ManagedSessionAppendUnsettledError)) {
        this.client.stopWriterRenewal();
        // A settlement may have acquired a fresh lease just before proving
        // the fence. Seal it so the takeover it asks for can start.
        // 確定処理がフェンスを証明する直前に新しいリースを取得している可能性がある。
        // 要求された引き継ぎ（takeover）を開始できるよう、それをシールする。
        await this.client.seal().catch(() => undefined);
      }
      throw error;
    }
  }

  blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    return this.client.blockRecovery(request);
  }

  seal(
    _commit?: ManagedSessionCommitProof,
    wake?: ManagedSessionWakeStamp,
  ): Promise<void> {
    return this.client.seal(wake);
  }

  get writerSealed(): boolean {
    return this.client.writerSealed;
  }

  abort(): Promise<void> {
    return this.client.seal();
  }
}

const EXTENSION_RECORD_KINDS = new Set(
  Object.keys(MANAGED_EXTENSION_RECORD_BODIES).map(
    (domain) => `managed-${domain}`,
  ),
);

// Resources a pre-closure-edge snapshot may name without having staged them:
// extension contribution children, plus the children a pre-fix config_install
// record named. The inspection, native-page and commit walks degrade an absent
// or later-committed one instead of condemning the snapshot. One constant so
// the walks cannot drift (R7-1).
// クロージャ辺の導入前のスナップショットが、ステージせずに名前だけ挙げている可能性のあるリソース種別:
// 拡張の contribution 子リソースと、修正前の config_install レコードが挙げていた子リソース。
// 検査・ネイティブページ・コミットの各走査は、これらが欠けている/後でコミットされている場合に
// スナップショットを不正とせず縮退扱いにする。走査間で食い違わないよう定数を 1 つにまとめている（R7-1）。
const LEGACY_EXTENSION_CLOSURE_KINDS = new Set([
  'managed-extension-contributions',
  'managed-extension-contributions-part',
  'managed-extension-config-bundle',
  'managed-extension-root',
  'managed-extension-stage-ack',
  'managed-extension-enable-ack',
]);

// 【補足】リソースストアの HTTP 実装。publish() されたリソースはすぐには送信せず staged（ステージ領域）に
// 保持し、次のトランザクションのコミット時に commitResources() でまとめて送る。
// インライン上限を超える大きなリソースだけは externalizeResource() で先に外部ストレージ（OSS）へ送る。
class HttpManagedSessionResourceStore implements ManagedSessionResourceStore {
  private readonly staged = new Map<
    string,
    { ref: ManagedSessionDurableRef; bytes: Buffer; external?: boolean }
  >();
  private client: ManagedSessionStoreHttpClient | undefined;

  bind(client: ManagedSessionStoreHttpClient): void {
    this.client = client;
  }

  async publish(
    kind: string,
    source: Buffer,
    resourceId?: string,
  ): Promise<ManagedSessionDurableRef> {
    const safeKind = assertManagedSessionStableId(kind, 'resource kind');
    const maxBytes = managedSessionInlineResourceBytes(safeKind);
    const bytes = Buffer.from(source);
    const ref: ManagedSessionDurableRef = {
      resourceId: resourceId ?? randomUUID(),
      kind: safeKind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: sha256(bytes),
    };
    if (source.byteLength > maxBytes) {
      if (this.client === undefined) {
        throw new ManagedSessionRecordError(
          `resource bytes exceed the ${maxBytes}-byte inline limit (kind=${safeKind}, bytes=${source.byteLength}); OSS storage is not enabled.`,
        );
      }
      await this.client.externalizeResource(ref, bytes);
      this.staged.set(ref.resourceId, { ref, bytes, external: true });
      return ref;
    }
    this.staged.set(ref.resourceId, { ref, bytes });
    return ref;
  }

  async read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const validated = assertManagedSessionDurableRef(
      ref as unknown as ManagedSessionJsonValue,
      'resource',
    );
    const staged = this.staged.get(validated.resourceId);
    if (staged !== undefined) {
      requireSameRef(staged.ref, validated);
      return Buffer.from(staged.bytes);
    }
    if (this.client === undefined) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session resource store is not bound.',
      );
    }
    return this.client.readResource(validated);
  }

  // Existence probe for the commit-side closure walk: a staged resource is
  // present; a persisted one is present unless the store answers 404. Any other
  // failure stays fatal (R6-1).
  // コミット側のクロージャ走査で使う存在確認: ステージ済みなら存在する。永続化済みのものは
  // ストアが 404 を返さない限り存在するとみなす。それ以外の失敗は致命的エラーのまま（R6-1）。
  private async has(ref: ManagedSessionDurableRef): Promise<boolean> {
    if (this.staged.has(ref.resourceId)) return true;
    try {
      await this.read(ref);
      return true;
    } catch (error) {
      if (error instanceof ManagedSessionStoreHttpError && error.status === 404)
        return false;
      throw error;
    }
  }

  // 【補足】トランザクションが参照するリソースの推移的閉包（closure）を求め、コミット要求に載せる
  // リソース一覧を作る。ステージ済みでインラインのものは bytesBase64 を同梱し、既に永続化済み・
  // 外部化済みのものはメタデータ（ID・種別・長さ・ダイジェスト）だけを送る。
  async commitResources(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<CommitResource[]> {
    const closure = new Map<string, ManagedSessionDurableRef>();
    const pending = [...refs];
    while (pending.length > 0) {
      const ref = pending.pop()!;
      const existing = closure.get(ref.resourceId);
      if (existing !== undefined) {
        requireSameRef(existing, ref);
        continue;
      }
      closure.set(ref.resourceId, ref);
      if (
        closure.size >
        HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction
      ) {
        throw new ManagedSessionRecordError(
          `a Managed Session transaction references more than ${HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction} resources.`,
        );
      }
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) {
        requireSameRef(staged.ref, ref);
        const nested = collectNestedResourceRefs(ref, staged.bytes);
        const children =
          ref.kind === CHECKPOINT_HISTORY_KIND
            ? nested.filter((child) => this.staged.has(child.resourceId))
            : nested;
        for (const child of children) {
          // A re-staged legacy bundle may name a contributions child (or part)
          // that was never uploaded; degrade it like the persisted arm (R7-1).
          // 再ステージされたレガシーバンドルは、一度もアップロードされていない contributions 子（やパート）を
          // 指していることがある。永続化側の分岐と同様に縮退扱いにする（R7-1）。
          if (
            LEGACY_EXTENSION_CLOSURE_KINDS.has(child.kind) &&
            !(await this.has(child))
          )
            continue;
          pending.push(child);
        }
      } else if (
        ref.kind !== CHECKPOINT_HISTORY_KIND &&
        isReferenceContainer(ref.kind)
      ) {
        for (const nested of collectNestedResourceRefs(
          ref,
          await this.read(ref),
        )) {
          // A legacy bundle may name a contributions child (or part) that was
          // never staged — the commit-side counterpart of the read-side
          // tolerance (R6-1 / R7-1). Drop only an absent one from the closure;
          // a present or conflicting one stays fatal.
          // レガシーバンドルは、一度もステージされていない contributions 子（やパート）を指していることがある。
          // これは読み取り側の許容（R6-1 / R7-1）に対応するコミット側の処理。クロージャから外すのは
          // 存在しないものだけで、存在する・矛盾するものは致命的エラーのまま。
          if (
            LEGACY_EXTENSION_CLOSURE_KINDS.has(nested.kind) &&
            !(await this.has(nested))
          )
            continue;
          pending.push(nested);
        }
      }
    }
    return [...closure.values()].map((ref) => {
      const staged = this.staged.get(ref.resourceId);
      if (staged !== undefined) requireSameRef(staged.ref, ref);
      return {
        resourceId: ref.resourceId,
        kind: ref.kind,
        schemaVersion: ref.schemaVersion,
        byteLength: ref.byteLength,
        digest: ref.digest,
        ...(staged === undefined || staged.external
          ? {}
          : { bytesBase64: staged.bytes.toString('base64') }),
      };
    });
  }

  releaseCommitted(refs: readonly ManagedSessionDurableRef[]): void {
    for (const ref of refs) this.staged.delete(ref.resourceId);
  }

  clear(): void {
    this.staged.clear();
  }
}

// 【補足】ライター取得（/writers:acquire 等）でストアから与えられる許可内容。機能フラグ群（supports*() の元）、
// ライター世代（writerGeneration）、リース期限、取得時点のジャーナルのヘッド情報を持つ。
interface WriterGrant {
  readonly activationLeaseRenewal: boolean;
  readonly wakeDispatch: boolean;
  readonly runtimeObservation: boolean;
  readonly actionParking: boolean;
  readonly backgroundActionParking: boolean;
  readonly wakeActionParking: boolean;
  readonly suspensionPlacementRelease: boolean;
  readonly activationLease?: ManagedSessionActivationLease;
  readonly writerGeneration: number;
  readonly leaseUntil: number;
  readonly journalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
}

// 【補足】復元（GET /restore 等）で得るストア側ジャーナルの「ヘッド」（最新の確定状態の要約）。
// journalRevision は最新トランザクションの revision（トランザクションごとに 1 ずつ増える）、
// committedSequence はコミット済みイベントの通番。
interface RestoreHead {
  readonly activationLease?: ManagedSessionActivationLease;
  readonly state: string;
  readonly writerGeneration: number;
  readonly journalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly compactedThroughRevision: number;
  readonly recoveryStatus: string;
  readonly recoveryDetailCode: string | null;
}

interface NativeSnapshotManifest {
  readonly snapshotId: string;
  readonly coveredJournalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly resourceCount: number;
  readonly lastPageDigest: string;
}

interface CommitResource {
  readonly resourceId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly byteLength: number;
  readonly digest: string;
  readonly bytesBase64?: string;
}

// 【補足】1 トランザクション（JSONL レコード群）の要約。describeTransaction() がレコードから算出し、
// コミット要求に添付したり、ストアに保存済みのトランザクションとの一致確認に使ったりする。
interface TransactionDescriptor {
  readonly transactionId: string;
  readonly operation: string;
  readonly commandId: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string | null;
  readonly previousCommitDigest: string | null;
  readonly commitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly refs: ManagedSessionDurableRef[];
}

// 【補足】HTTP ストアとの通信を一手に担う中核クラス（このファイルの大部分）。主な責務:
//   - ライターリースの取得・更新（タイマーによるキープアライブ）・シール（引き渡し）
//   - ジャーナルの読み取り（restore + トランザクション列挙）とトランザクション追記（commit）
//   - 結果不明のコミット（pendingAppend）の確定（settleAppend）
//   - リソースの読み書き、ライフサイクル/実行の認可、自動化・メモリ等の内部 API 呼び出し
// 状態（grant, sealed, locallyStopped 等）を多く持つので、各メソッドは先に状態を確認してから通信する。
class ManagedSessionStoreHttpClient {
  supportsExecutionDiagnostics(): boolean {
    return true;
  }
  supportsModelDiagnostics(): boolean {
    return true;
  }
  supportsWakeDispatch(): boolean {
    return this.grant?.wakeDispatch === true;
  }

  supportsRuntimeObservation(): boolean {
    return this.grant?.runtimeObservation === true;
  }

  supportsActionParking(): boolean {
    return this.grant?.actionParking === true;
  }

  supportsBackgroundActionParking(): boolean {
    return this.grant?.backgroundActionParking === true;
  }

  supportsWakeActionParking(): boolean {
    return this.grant?.wakeActionParking === true;
  }

  supportsSuspensionPlacementRelease(): boolean {
    return this.grant?.suspensionPlacementRelease === true;
  }

  readonly sessionKey: ManagedSessionKey;
  private readonly baseUrl: string;
  private readonly writerId: string;
  private readonly writerToken: string;
  private readonly leaseDurationMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private grant: WriterGrant | undefined;
  private renewPromise: Promise<void> | undefined;
  private ownershipRelease?: {
    request: HostedHarnessReleaseRequest;
    body: Readonly<Record<string, unknown>>;
    receipt?: HostedHarnessReleaseReceipt;
  };
  /**
   * The re-acquisition a lapsed lease started. Seal and local stop await it
   * so they never read the grant-less window as "never held a writer", and a
   * late grant is sealed instead of adopted by a closed client.
   *
   * 日本語
   * 失効したリースが開始した再取得処理。シールやローカル停止はこれを待つので、許可（grant）が
   * 無い隙間を「ライターを一度も持っていない」と誤読しない。また遅れて届いた許可は、
   * 閉じたクライアントが採用するのではなくシールされる。
   */
  private acquirePromise: Promise<void> | undefined;
  private renewingAuthority?: ManagedSessionLifecycleAuthority;
  private renewTimer: NodeJS.Timeout | undefined;
  private renewalStopped = false;
  private retirementJoin?: Promise<void>;
  private readonly writerRenewalFailures: unknown[] = [];
  private preparedRetirement?: {
    recordDigest: string;
    commitBodyBase64: string;
    preparedCommitSha256: string;
  };
  private sealed = false;
  /** Settles once every seal started so far has answered. （これまでに開始したシールがすべて応答したら確定する Promise） */
  private sealsAnswered?: Promise<void>;
  /**
   * The last failure of a seal that may have landed; acquireWriter refuses
   * while it is set. A writer-conflict refusal clears it, and once a seal
   * succeeds `sealed` refuses first.
   *
   * 日本語
   * 反映された可能性があるシールの直近の失敗。これが設定されている間 acquireWriter は拒否する。
   * ライター競合による拒否でクリアされ、シールが成功した後は `sealed` が先に拒否する。
   */
  private uncertainSeal?: Error;
  private locallyStopped = false;
  private lifecycleAuthority?: ManagedSessionLifecycleAuthority;
  /**
   * The commit whose outcome the store could not observe. Its record digest
   * and the revision it was submitted against are kept so the next attempt
   * can ask the durable head whether it landed instead of assuming the log is
   * dead; a lapsed writer lease is re-acquirable, so the answer is knowable.
   *
   * 日本語
   * ストアで結果を観測できなかったコミット。そのレコードダイジェストと、送信時の基準 revision を
   * 保持しておき、次の試行で「ログが死んだ」と決めつけずに、永続化されたヘッドへ反映済みかを問い合わせる。
   * 失効したライターリースは再取得できるので、答えは知り得る。
   */
  private pendingAppend:
    | {
        readonly recordDigest: string;
        readonly baseRevision: number;
        readonly commitResources?: readonly CommitResource[];
        readonly descriptor?: TransactionDescriptor;
      }
    | undefined;

  get writerSealed(): boolean {
    return this.sealed;
  }

  setLifecycleAuthority(authority?: ManagedSessionLifecycleAuthority): void {
    this.lifecycleAuthority = authority;
  }

  // 【補足】通常の実行（ツール実行・設定変更など）をコントロールプレーンに認可してもらう。
  // 拒否された場合は this.json() が ManagedSessionStoreHttpError を投げ、呼び出し元の処理が中断される。
  // `configuration:${string}` はテンプレートリテラル型で、"configuration:" で始まる任意の文字列を表す。
  async authorizeOrdinary(
    kind?: 'legacy-close' | `configuration:${string}`,
  ): Promise<void> {
    await this.assertWritable();
    await this.json('/execution:authorize', 'POST', {
      ...(kind ? { kind } : {}),
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: this.grant!.writerGeneration,
    });
  }

  // 【補足】コントロールプレーンのキューに溜まったユーザーメッセージ（最大 32 件）を、指定プロンプト用に
  // 取得（claim）する。ルート未対応（404 not_found）の古いサーバーなら空配列を返して互換を保つ。
  async claimUserMessages(
    promptId: string,
    initialOnly?: boolean,
  ): Promise<ManagedQueuedUserMessage[]> {
    await this.assertWritable();
    let value: unknown;
    try {
      value = await this.json('/user-messages:claim', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: this.grant!.writerGeneration,
        promptId,
        initialOnly: initialOnly ?? false,
      });
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreHttpError &&
        error.status === 404 &&
        error.remoteCode === 'not_found'
      )
        return [];
      throw error;
    }
    if (!Array.isArray(value) || value.length > 32)
      throw corrupt('invalid user message queue.');
    return value.map((entry) => {
      const message = asRecord(entry, 'queued user message');
      if (
        typeof message['id'] !== 'string' ||
        !message['id'].startsWith('umsg_') ||
        !Number.isSafeInteger(message['revision']) ||
        Number(message['revision']) < 1 ||
        !Array.isArray(message['input'])
      )
        throw corrupt('invalid queued user message.');
      return {
        id: message['id'],
        revision: Number(message['revision']),
        input: message['input'],
      };
    });
  }

  // 【補足】メモリ（記憶）機能の問い合わせ。応答はストリーム（ReadableStream）をチャンク単位で読み、
  // 64 KiB を超えたら読み取りを中止（cancel）して破損エラーにする（巨大応答によるメモリ圧迫を防ぐ）。
  // タイムアウトは通常より短い最大 6 秒。
  async memory(query: ManagedMemoryQuery): Promise<unknown> {
    await this.assertWritable();
    return this.withRetry(false, 'POST', '/memory:query', async (timeoutMs) => {
      const response = await this.request(
        '/memory:query',
        'POST',
        {
          ...query,
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: this.grant!.writerGeneration,
        },
        Math.min(timeoutMs, 6_000),
      );
      const reader = response.body?.getReader();
      if (!reader) throw corrupt('Memory response has no body.');
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          length += item.value.byteLength;
          if (length > 64 * 1024) {
            await reader.cancel();
            throw corrupt('Memory response exceeds its byte limit.');
          }
          chunks.push(item.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch (error) {
        if (error instanceof TypeError || error instanceof DOMException)
          throw new ManagedSessionStoreTransportError(
            'Managed memory response failed.',
          );
        if (error instanceof SyntaxError)
          throw corrupt('Memory response is invalid JSON.');
        throw error;
      } finally {
        reader.releaseLock();
      }
    });
  }

  /**
   * Fixed-interval /loop: create an H6 definition bound to this Session.
   * The Idempotency-Key derives from the tool execution's identity, so a
   * re-drive meets the claim or the replay rather than minting a second
   * definition. A transport fault is not retried here — the tool execution
   * stays pending and its re-drive reuses the key (design decision 9).
   *
   * 日本語
   * 固定間隔の /loop: このセッションにバインドされた H6 定義を作成する。
   * Idempotency-Key（冪等性キー）はツール実行の識別子から導出されるので、再実行しても
   * 既存の claim か replay に当たり、2 つ目の定義が作られることはない。通信障害はここでは
   * 再試行しない — ツール実行は保留のまま残り、その再実行が同じキーを再利用する（設計判断 9）。
   */
  async automationsCreate(
    definition: ManagedAutomationDefinitionInput,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:create',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:create',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            definition,
          },
          timeoutMs,
          'application/json',
          { 'Idempotency-Key': idempotencyKey },
        );
        return parseAutomationResult(
          await readAutomationJson(response),
          'POST /automations:create',
        );
      },
    );
  }

  /** One page of the bound Session's definitions (ungated, Session-scoped). （バインド済みセッションの定義一覧 1 ページ。ゲート無し・セッション単位） */
  async automationsList(
    cursor?: string,
    limit?: number,
  ): Promise<ManagedAutomationPage> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:list',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:list',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            ...(cursor === undefined ? {} : { cursor }),
            ...(limit === undefined ? {} : { limit }),
          },
          timeoutMs,
        );
        return parseAutomationPage(
          await readAutomationJson(response),
          'POST /automations:list',
        );
      },
    );
  }

  /** Retire a definition of the bound Session; a retired id answers the replay. （バインド済みセッションの定義を廃止する。廃止済み ID なら replay として応答する） */
  async automationsRetire(
    automationId: string,
    idempotencyKey: string,
  ): Promise<ManagedAutomationResult> {
    await this.assertWritable();
    return this.withRetry(
      false,
      'POST',
      '/automations:retire',
      async (timeoutMs) => {
        const response = await this.request(
          '/automations:retire',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            automationId,
          },
          timeoutMs,
          'application/json',
          { 'Idempotency-Key': idempotencyKey },
        );
        return parseAutomationResult(
          await readAutomationJson(response),
          'POST /automations:retire',
        );
      },
    );
  }

  // 【補足】コントロールプレーンからモデル設定を取得する。expectedDigest（"sha256:" + 64 桁 hex）で
  // 期待する設定内容を指定する。応答は 16 KiB までに制限してストリームで読む。
  async modelConfig(
    expectedDigest: string,
    kind?: 'legacy-close',
  ): Promise<unknown> {
    if (!/^sha256:[0-9a-f]{64}$/u.test(expectedDigest)) {
      throw corrupt('model configuration digest is invalid.');
    }
    await this.assertWritable();
    return this.withRetry(
      true,
      'POST',
      '/model-config:query',
      async (timeoutMs) => {
        const response = await this.request(
          '/model-config:query',
          'POST',
          {
            workspaceId: this.sessionKey.workspaceId,
            writerId: this.writerId,
            writerGeneration: this.grant!.writerGeneration,
            expectedDigest,
            ...(kind ? { kind } : {}),
          },
          timeoutMs,
        );
        const reader = response.body?.getReader();
        if (!reader) throw corrupt('Model configuration response has no body.');
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            let item: ReadableStreamReadResult<Uint8Array>;
            try {
              item = await reader.read();
            } catch (error) {
              if (error instanceof TypeError || error instanceof DOMException) {
                throw new ManagedSessionStoreTransportError(
                  'Managed Session Store model configuration response failed.',
                );
              }
              throw error;
            }
            if (item.done) break;
            length += item.value.byteLength;
            if (length > 16 * 1024) {
              await reader.cancel();
              throw corrupt(
                'Model configuration response exceeds its byte limit.',
              );
            }
            chunks.push(item.value);
          }
          try {
            return JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            ) as unknown;
          } catch {
            throw corrupt('Model configuration response is invalid JSON.');
          }
        } finally {
          reader.releaseLock();
        }
      },
    );
  }

  // 【補足】コントロールプレーンで選択された承認モード（default / auto-edit / yolo / auto）と
  // 権限ルールを取得する。null なら未選択として undefined を返す。キー数・型・revision を厳密に検証する。
  async approvalSelection(): Promise<
    ManagedSessionApprovalSelection | undefined
  > {
    await this.assertWritable();
    const value = await this.json('/approval:query', 'POST', {
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: this.grant!.writerGeneration,
    });
    if (value === null) return undefined;
    const selection = asRecord(value, 'approval selection');
    if (
      Object.keys(selection).length !==
        (selection['permissionRules'] === undefined ? 2 : 3) ||
      !['default', 'auto-edit', 'yolo', 'auto'].includes(
        String(selection['mode']),
      ) ||
      typeof selection['mode'] !== 'string' ||
      typeof selection['revision'] !== 'number' ||
      !Number.isSafeInteger(selection['revision']) ||
      selection['revision'] < 0
    )
      throw corrupt('approval selection is invalid.');
    let permissionRules: ManagedPermissionRules | undefined;
    try {
      permissionRules =
        selection['permissionRules'] === undefined
          ? undefined
          : nonEmptyManagedPermissionRules(
              parseManagedPermissionRules(selection['permissionRules']),
            );
    } catch {
      throw corrupt('approval selection rules are invalid.');
    }
    if (
      selection['revision'] === 0 &&
      (selection['mode'] === 'auto' || permissionRules)
    )
      throw corrupt('approval selection revision is invalid.');
    return {
      mode: selection['mode'] as ManagedSessionApprovalSelection['mode'],
      revision: selection['revision'],
      ...(permissionRules ? { permissionRules } : {}),
    };
  }

  // 【補足】セッションのクローズ/削除などライフサイクル操作をコントロールプレーンに認可してもらう。
  async authorizeLifecycle(kind?: 'close' | 'delete'): Promise<void> {
    if (kind) await this.assertWritable();
    const grant = this.grant;
    if (!grant)
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is not active.',
      );
    await this.json('/lifecycle:authorize', 'POST', {
      ...(kind ? { kind } : {}),
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: grant.writerGeneration,
    });
  }
  private readonly publicationAdmissions = new Map<string, string>();

  constructor(
    options: HttpManagedSessionStoreOptions,
    private readonly resources: HttpManagedSessionResourceStore,
  ) {
    // 【補足】コンストラクタでは設定値を検証する: ライタートークン（未指定なら 32 バイト乱数を
    // base64url 化）、リース期間、タイムアウト、baseUrl（認証情報・クエリ・フラグメント禁止、
    // 非ループバックへの平文 http は allowInsecureHttp が無ければ拒否）。
    this.sessionKey = options.sessionKey;
    this.writerId = assertManagedSessionStableId(options.writerId, 'writerId');
    this.writerToken =
      options.writerToken ?? randomBytes(32).toString('base64url');
    if (!WRITER_TOKEN.test(this.writerToken)) {
      throw new ManagedSessionRecordError(
        'writerToken must be a 32-512 character Base64URL secret.',
      );
    }
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    if (
      !Number.isInteger(this.leaseDurationMs) ||
      this.leaseDurationMs <
        HTTP_MANAGED_SESSION_STORE_CONTRACT.minimumLeaseDurationMs ||
      this.leaseDurationMs >
        HTTP_MANAGED_SESSION_STORE_CONTRACT.maximumLeaseDurationMs
    ) {
      throw new ManagedSessionRecordError(
        'leaseDurationMs must be an integer from 1000 through 300000.',
      );
    }
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1) {
      throw new ManagedSessionRecordError(
        'requestTimeoutMs must be a positive integer.',
      );
    }
    const parsed = new URL(options.baseUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new ManagedSessionRecordError(
        'baseUrl must be an HTTP(S) URL without credentials, query, or fragment.',
      );
    }
    if (
      parsed.protocol === 'http:' &&
      !isLoopbackHostname(parsed.hostname) &&
      options.allowInsecureHttp !== true
    ) {
      throw new ManagedSessionRecordError(
        'baseUrl uses plaintext HTTP on a non-loopback host; writer tokens would cross the wire unencrypted. Pass allowInsecureHttp: true to opt in.',
      );
    }
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  // 【補足】/writers:acquire でライターリースを取得し、得た許可（grant）を保存して更新タイマーを開始する。
  // 呼び出し元: HttpManagedSessionJournalStore.open()、reacquireWriter()（失効リースの再取得）。
  // 既に開いている・シール済み・停止済みなら拒否する。
  async acquireWriter(): Promise<void> {
    if (this.ownershipRelease)
      throw corrupt('ownership release has fenced this writer.');
    if (this.grant !== undefined || this.sealed || this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
    }
    // A seal that failed without the Store refusing it may have landed, and
    // the Store gives a sealed head a new writer generation on acquire. Stay
    // unsettled until a later seal succeeds or meets a writer conflict.
    // ストアに拒否されずに失敗したシールは反映済みの可能性があり、ストアはシール済みヘッドに対する
    // acquire で新しいライター世代を与えてしまう。後のシールが成功するかライター競合に当たるまで
    // 「未確定」のままにしておく。
    if (this.uncertainSeal !== undefined)
      throw new ManagedSessionAppendUnsettledError(this.uncertainSeal);
    const grant = parseWriterGrant(
      await this.json('/writers:acquire', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        leaseMillis: this.leaseDurationMs,
      }),
    );
    this.grant = grant;
    // Sanitized writer-grant observation (review #14522): the boot id and
    // generation, never the lease token.
    // 機密を除いたライター許可の観測ログ（review #14522）: ブート ID と世代のみを出し、
    // リーストークンは決して出さない。
    debugLogger.debug(
      `Managed Session Store writer acquired: session=${this.sessionKey.sessionId} writerId=${this.writerId} acquiredWriterGeneration=${grant.writerGeneration} journalRevision=${grant.journalRevision} committedSequence=${grant.committedSequence} leaseUntil=${new Date(grant.leaseUntil).toISOString()}`,
    );
    this.scheduleRenewal();
  }

  // 【補足】ストアからジャーナル全体を復元して ManagedSessionJournalScan を返す。手順:
  //   1. GET /restore でヘッドを取得し、取得済みライター許可と矛盾しないか確認する。
  //   2. ネイティブスナップショットがあればそのページを、続けてトランザクションを revision 順に取得する。
  //   3. 各トランザクションのバイト長・ダイジェスト・連鎖（previousCommitDigest）を検証して連結する。
  //   4. 連結したバイト列をスキャンし、ヘッドの値と一致することを確認する。
  // 呼び出し元: HttpManagedSessionJournalHandle.read()
  async readJournal(maxBytes?: number): Promise<ManagedSessionJournalScan> {
    await this.ensureWriter();
    const response = asRecord(
      await this.json(
        `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&includeNativeSnapshot=true`,
        'GET',
      ),
      'restore head',
    );
    const head = parseRestoreHead(response);
    const usesSnapshot = response['nativeSnapshot'] != null;
    this.requireHeadMatchesGrant(head);
    // Sanitized grant/head pair (review #14522): a restored head that
    // matches the acquired writer generation proves the previous boot's
    // writer stayed fenced; the lease-active verdict is implied by the
    // acquire itself succeeding.
    // 機密を除いた許可/ヘッドの組（review #14522）: 復元したヘッドが取得したライター世代と一致すれば、
    // 前回ブートのライターがフェンスされたままであることの証明になる。リースが有効であることは
    // acquire が成功したこと自体から分かる。
    debugLogger.debug(
      `Managed Session Store restore head matches grant: session=${this.sessionKey.sessionId} writerId=${this.writerId} acquiredWriterGeneration=${this.requireGrant().writerGeneration} headGeneration=${head.writerGeneration} journalRevision=${head.journalRevision} committedSequence=${head.committedSequence} state=${head.state}`,
    );
    const chunks: Buffer[] = [];
    let afterRevision = 0;
    let activationEpoch = 0;
    let committedSequence = 0;
    let lastCommitDigest: string | null = null;
    let latestCheckpointResourceId: string | null = null;
    const append = (value: unknown): TransactionDescriptor => {
      const transaction = parseStoredTransaction(value);
      if (
        transaction.journalRevision !== afterRevision + 1 ||
        (usesSnapshot && transaction.journalRevision > head.journalRevision)
      ) {
        throw corrupt('transaction revisions are not contiguous.');
      }
      const bytes = decodeBase64(
        transaction.recordBytesBase64,
        'recordBytesBase64',
      );
      if (
        bytes.byteLength !== transaction.byteLength ||
        sha256(bytes) !== transaction.recordDigest
      ) {
        throw corrupt('transaction bytes do not match their metadata.');
      }
      const descriptor = describeTransaction(
        decodeRecords(bytes),
        bytes,
        activationEpoch,
        this.sessionKey,
      );
      requireStoredTransactionMatches(transaction, descriptor);
      if (
        usesSnapshot &&
        (transaction.previousCommitDigest !== lastCommitDigest ||
          (afterRevision === 0
            ? transaction.operation !== 'session.create' ||
              transaction.eventCount !== 0
            : transaction.operation === 'session.create' ||
              transaction.firstSequence !== committedSequence + 1))
      ) {
        throw corrupt('snapshot transaction chain is discontinuous.');
      }
      activationEpoch = descriptor.activationEpoch;
      committedSequence = transaction.lastSequence;
      lastCommitDigest = transaction.commitDigest;
      latestCheckpointResourceId =
        descriptor.latestCheckpointResourceId ?? latestCheckpointResourceId;
      chunks.push(bytes);
      afterRevision = transaction.journalRevision;
      return descriptor;
    };
    if (usesSnapshot) {
      const snapshot = await this.readNativeSnapshot(
        response['nativeSnapshot'],
        head,
        append,
      );
      if (
        afterRevision !== snapshot.coveredJournalRevision ||
        committedSequence !== snapshot.committedSequence ||
        lastCommitDigest !== snapshot.lastCommitDigest ||
        activationEpoch !== snapshot.activationEpoch ||
        latestCheckpointResourceId !== snapshot.latestCheckpointResourceId
      ) {
        throw corrupt('snapshot prefix does not match its manifest.');
      }
    }
    // 【補足】残りのトランザクションを 100 件ずつページング取得する（カーソルは afterRevision）。
    // 各ページの前に ensureWriter() でリースが有効か確認する（長い読み取り中に失効しないように）。
    while (afterRevision < head.journalRevision) {
      await this.ensureWriter();
      const limit = usesSnapshot
        ? Math.min(100, head.journalRevision - afterRevision)
        : 100;
      const page = asRecord(
        await this.json(
          `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${afterRevision}&limit=${limit}`,
          'GET',
        ),
        'transaction page',
      );
      const transactions = asArray(page['transactions'], 'transactions');
      if (transactions.length === 0) {
        throw corrupt('transaction page did not advance the journal.');
      }
      for (const value of transactions) {
        append(value);
      }
      const nextRevision = safeCounter(page['nextRevision'], 'nextRevision');
      const hasMore = boolean(page['hasMore'], 'hasMore');
      if (nextRevision !== afterRevision) {
        throw corrupt('transaction page nextRevision is inconsistent.');
      }
      if (!hasMore && afterRevision !== head.journalRevision) {
        throw corrupt('transaction page ended before the journal head.');
      }
    }
    const bytes = Buffer.concat(chunks);
    const scan = scanManagedSessionJournal(
      bytes,
      this.sessionKey,
      usesSnapshot ? undefined : maxBytes,
    );
    if (
      (usesSnapshot || maxBytes === undefined) &&
      (scan.committed !== head.committedSequence ||
        scan.lastMarkerDigest !== head.lastCommitDigest ||
        (scan.activation?.epoch ?? 0) !== head.activationEpoch ||
        (usesSnapshot &&
          latestCheckpointResourceId !== head.latestCheckpointResourceId))
    ) {
      throw corrupt('journal bytes do not match the durable head.');
    }
    // 【補足】スナップショット経由の場合は、読み取り中にヘッドが巻き戻っていないか再度 /restore で確認する。
    // 最後に、読み取ったヘッドの値で grant（ローカルに保持するヘッドのコピー）を更新する。
    if (usesSnapshot) {
      await this.ensureWriter();
      const current = parseRestoreHead(
        await this.json(
          `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
          'GET',
        ),
      );
      this.requireHeadMatchesGrant(current);
      this.requireHeadMatchesGrant(head);
      if (
        current.journalRevision < head.journalRevision ||
        current.committedSequence < head.committedSequence
      )
        throw corrupt('restore head regressed while reading the snapshot.');
    }
    this.grant = {
      ...this.requireGrant(),
      writerGeneration: head.writerGeneration,
      leaseUntil: this.requireGrant().leaseUntil,
      journalRevision: head.journalRevision,
      committedSequence: head.committedSequence,
      lastCommitDigest: head.lastCommitDigest,
      activationEpoch: head.activationEpoch,
    };
    const result =
      usesSnapshot && maxBytes !== undefined
        ? scanManagedSessionJournal(bytes, this.sessionKey, maxBytes)
        : scan;
    return maxBytes === undefined
      ? applyActivationLease(result, head.activationLease)
      : result;
  }

  // 【補足】アクティベーション（実行権）リースを /writers:renew で更新する。サーバーが対応していなければ
  // undefined。リースが既に失効していれば先にライターを再取得する。更新でヘッドが変わっていたら破損扱い。
  // エラーの分類: ライフサイクル系の拒否 → CommitRejected（確定的な拒否）、不確実な失敗 → AppendUnsettled
  // （結果不明、後で確定）、それ以外 → リース更新を止めて再送出。
  // `Parameters<NonNullable<...>>[0]` は「インターフェースのメソッドの第 1 引数の型」を取り出すユーティリティ型。
  async renewActivation(
    activation: Parameters<
      NonNullable<ManagedSessionJournalHandle['renewActivation']>
    >[0],
  ): Promise<ManagedSessionActivationLease | undefined> {
    if (!this.requireGrant().activationLeaseRenewal) return undefined;
    let reacquiring = false;
    try {
      if (this.requireGrant().leaseUntil <= Date.now()) {
        reacquiring = true;
        await this.reacquireWriter();
        reacquiring = false;
      }
      await this.ensureWriter();
      const grant = this.requireGrant();
      const renewed = parseWriterGrant(
        await this.json('/writers:renew', 'POST', {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          leaseMillis: this.leaseDurationMs,
          activation,
        }),
      );
      if (
        renewed.writerGeneration !== grant.writerGeneration ||
        renewed.journalRevision !== grant.journalRevision ||
        renewed.committedSequence !== grant.committedSequence ||
        renewed.lastCommitDigest !== grant.lastCommitDigest ||
        renewed.activationEpoch !== grant.activationEpoch ||
        !renewed.activationLease
      )
        throw corrupt('activation renewal changed the journal head.');
      this.grant = renewed;
      this.scheduleRenewal();
      return renewed.activationLease;
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreHttpError &&
        ((error.status === 409 &&
          [
            'workspace_lifecycle_admission_closed',
            'workspace_lifecycle_claim_fenced',
          ].includes(error.remoteCode)) ||
          (this.lifecycleAuthority &&
            (error.status === 403 ||
              (error.status === 409 &&
                (error.remoteCode.startsWith('workspace_lifecycle_') ||
                  error.remoteCode === 'workspace_unavailable')))))
      )
        throw new ManagedSessionCommitRejectedError(error);
      if (
        isUncertainStoreFailure(error) ||
        (!reacquiring &&
          this.requireGrant().leaseUntil <= Date.now() &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          error.remoteCode === 'managed_session_writer_conflict')
      )
        throw new ManagedSessionAppendUnsettledError(asError(error));
      this.stopWriterRenewal();
      throw error;
    }
  }

  // 【補足】ストアが作成したネイティブスナップショット（コミット済みプレフィックスをページ化したもの）を読む。
  // マニフェストのスコープ・形式・範囲を検証した後、ページを 100 件ずつ取得し、各ページについて
  //   - バイト長/ダイジェスト、ページ連鎖（previousPageDigest）の連続性
  //   - リソース一覧（census）の重複・矛盾
  //   - 含まれるトランザクションを append コールバック（readJournal 側）で連結
  //   - トランザクションの直接参照・リソース本文内の入れ子参照がすべて census にあること
  // を確認する。戻り値のマニフェストは呼び出し元でトランザクション連結結果と突き合わせる。
  private async readNativeSnapshot(
    value: unknown,
    head: RestoreHead,
    append: (transaction: unknown) => TransactionDescriptor,
  ): Promise<NativeSnapshotManifest> {
    const descriptor = asRecord(value, 'native snapshot descriptor');
    const raw = asRecord(descriptor['snapshot'], 'native snapshot manifest');
    const manifestRef = assertManagedSessionDurableRef(
      descriptor['manifest'] as ManagedSessionJsonValue,
      'native manifest',
    );
    const snapshot: NativeSnapshotManifest = {
      snapshotId: string(raw['snapshotId'], 'snapshotId'),
      coveredJournalRevision: safeCounter(
        raw['coveredJournalRevision'],
        'coveredJournalRevision',
      ),
      committedSequence: safeCounter(
        raw['committedSequence'],
        'committedSequence',
      ),
      lastCommitDigest: nullableDigest(
        raw['lastCommitDigest'],
        'lastCommitDigest',
      ),
      activationEpoch: safeCounter(raw['activationEpoch'], 'activationEpoch'),
      latestCheckpointResourceId: nullableString(
        raw['latestCheckpointResourceId'],
        'latestCheckpointResourceId',
      ),
      resourceCount: safeCounter(raw['resourceCount'], 'resourceCount'),
      lastPageDigest: digest(raw['lastPageDigest'], 'lastPageDigest'),
    };
    if (
      raw['format'] !== 'qwen-managed-native-session-snapshot/1' ||
      raw['payloadFormat'] !== 'committed-prefix-v1' ||
      raw['tenantId'] !== this.sessionKey.tenantId ||
      raw['workspaceId'] !== this.sessionKey.workspaceId ||
      raw['sessionId'] !== this.sessionKey.sessionId ||
      snapshot.snapshotId.length === 0 ||
      Buffer.byteLength(snapshot.snapshotId, 'utf8') > 512 ||
      snapshot.coveredJournalRevision < 1 ||
      snapshot.coveredJournalRevision > head.journalRevision ||
      snapshot.committedSequence > head.committedSequence ||
      snapshot.activationEpoch > head.activationEpoch ||
      raw['pageCount'] !== snapshot.coveredJournalRevision ||
      manifestRef.kind !== 'managed-native-journal-snapshot' ||
      manifestRef.schemaVersion !== 1 ||
      manifestRef.byteLength > MAX_NATIVE_SNAPSHOT_PAGE_BYTES
    ) {
      throw corrupt('native snapshot scope, format or coverage is invalid.');
    }
    const resources = new Map<string, ManagedSessionDurableRef>();
    let after = 0;
    let previousDigest: string | null = null;
    while (after < snapshot.coveredJournalRevision) {
      await this.ensureWriter();
      const result = asRecord(
        await this.json(
          `/journal-snapshots/${encodeURIComponent(snapshot.snapshotId)}/pages?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${after}&limit=100`,
          'GET',
        ),
        'native snapshot pages',
      );
      const pages = asArray(result['pages'], 'native snapshot pages');
      if (pages.length === 0 || pages.length > 100)
        throw corrupt('native snapshot pages did not advance.');
      let responseBytes = 0;
      for (const item of pages) {
        const stored = asRecord(item, 'native snapshot page');
        const ref = assertManagedSessionDurableRef(
          stored['resource'] as ManagedSessionJsonValue,
          'native page resource',
        );
        if (
          ref.kind !== 'managed-native-journal-snapshot-page' ||
          ref.schemaVersion !== 1 ||
          ref.byteLength > MAX_NATIVE_SNAPSHOT_PAGE_BYTES ||
          string(stored['bytesBase64'], 'native page bytes').length >
            Math.ceil(ref.byteLength / 3) * 4
        ) {
          throw corrupt('native snapshot page resource is invalid.');
        }
        const bytes = decodeBase64(
          string(stored['bytesBase64'], 'native page bytes'),
          'native page bytes',
        );
        responseBytes += bytes.byteLength;
        if (
          bytes.byteLength !== ref.byteLength ||
          sha256(bytes) !== ref.digest ||
          responseBytes > MAX_NATIVE_SNAPSHOT_PAGE_BYTES
        )
          throw corrupt('native snapshot page digest or size is invalid.');
        const page = asRecord(
          parseManagedSessionRecordJson(
            bytes.toString('utf8'),
            MAX_NATIVE_SNAPSHOT_PAGE_BYTES,
          ),
          'native snapshot page body',
        );
        if (
          stored['journalRevision'] !== after + 1 ||
          page['journalRevision'] !== after + 1 ||
          page['previousPageDigest'] !== previousDigest ||
          after >= snapshot.coveredJournalRevision
        ) {
          throw corrupt('native snapshot page chain is discontinuous.');
        }
        const census = asArray(page['resources'], 'native resource census');
        if (
          census.length >
          HTTP_MANAGED_SESSION_STORE_CONTRACT.maxResourcesPerTransaction
        )
          throw corrupt('native resource census is too large.');
        const seen = new Set<string>();
        const added: ManagedSessionDurableRef[] = [];
        for (const item of census) {
          const { bytesBase64, ...metadata } = asRecord(
            item,
            'native resource',
          );
          const resource = assertManagedSessionDurableRef(
            metadata as ManagedSessionJsonValue,
            'native resource',
          );
          if (
            bytesBase64 != null ||
            seen.has(resource.resourceId) ||
            [
              'managed-native-journal-snapshot',
              'managed-native-journal-snapshot-page',
            ].includes(resource.kind) ||
            (resources.has(resource.resourceId) &&
              !isDeepStrictEqual(resources.get(resource.resourceId), resource))
          ) {
            throw corrupt('native resource census conflicts.');
          }
          seen.add(resource.resourceId);
          if (!resources.has(resource.resourceId)) added.push(resource);
          resources.set(resource.resourceId, resource);
        }
        const transaction = asRecord(
          page['transaction'],
          'native snapshot transaction',
        );
        if (transaction['journalRevision'] !== after + 1)
          throw corrupt('native snapshot transaction revision conflicts.');
        const declared = append(transaction).refs;
        const nested: typeof declared = [];
        for (const resource of added) {
          const body = await this.readResource(resource);
          nested.push(...collectNestedResourceRefs(resource, body));
        }
        // Direct references are the transaction's own census: a missing one is
        // corrupt, exactly like the inspection walk's direct-reference guard.
        // 直接参照はトランザクション自身の census そのもの: 欠けていれば破損とする。
        // 検査走査（readOnlyManagedSessionSnapshot）の直接参照チェックと全く同じ扱い。
        for (const resource of declared) {
          if (!isDeepStrictEqual(resources.get(resource.resourceId), resource))
            throw corrupt(
              'native resource dependency is missing or conflicting.',
            );
        }
        // Transitive refs collected from resource bodies: a bundle committed
        // before the contributions closure edge shipped names a contributions
        // child (and manifest parts) the snapshot never staged. Degrade only
        // those absent legacy kinds, mirroring the inspection walk's tolerance
        // (R3-1 / R4-6 / R7-1); a directly declared ref stays on the strict
        // path above.
        // リソース本文から集めた推移的参照: contributions クロージャ辺の導入前にコミットされたバンドルは、
        // スナップショットが一度もステージしていない contributions 子（とマニフェストのパート）を指す。
        // 検査走査の許容に合わせ、欠けているレガシー種別だけを縮退扱いにする（R3-1 / R4-6 / R7-1）。
        // 直接宣言された参照は上の厳格な経路のまま。
        for (const resource of nested) {
          if (
            LEGACY_EXTENSION_CLOSURE_KINDS.has(resource.kind) &&
            !resources.has(resource.resourceId)
          )
            continue;
          if (!isDeepStrictEqual(resources.get(resource.resourceId), resource))
            throw corrupt(
              'native resource dependency is missing or conflicting.',
            );
        }
        previousDigest = ref.digest;
        after++;
      }
      if (
        safeCounter(result['nextRevision'], 'nextRevision') !== after ||
        boolean(result['hasMore'], 'hasMore') !==
          after < snapshot.coveredJournalRevision
      ) {
        throw corrupt('native snapshot cursor is inconsistent.');
      }
    }
    if (
      previousDigest !== snapshot.lastPageDigest ||
      resources.size !== snapshot.resourceCount
    ) {
      throw corrupt('native snapshot digest or resource count conflicts.');
    }
    return snapshot;
  }

  // 【補足】1 トランザクション分のレコードをストアにコミットする中核処理。手順:
  //   1. 前回の結果不明コミット（pendingAppend）があれば、まず settleAppend() で確定させる。
  //   2. ensureWriter() でリースを確認（失敗が不確実なら pendingAppend を記録して Unsettled を投げる）。
  //   3. commitBody() でコミット要求本体（レコード・記述子・リソース）を組み立てる。
  //   4. /transactions:commit(-v2) または公開（publication）経由のルートへ送信する。不確実な失敗は
  //      通常 3 回まで試行する（renewActivation 操作はリースが有効な間それ以上続けることがある）。
  //      テナントガード競合の待ち時間は requestTimeoutMs 分の共有予算（contentionDeadline）で制限する。
  //   5. 受領証（receipt）が送信内容と一致するか検証し、grant のヘッド情報を進める。
  // 呼び出し元: HttpManagedSessionJournalHandle.appendTransaction()
  async appendTransaction(records: readonly unknown[]): Promise<void> {
    if (this.pendingAppend !== undefined) await this.settleAppend();
    try {
      await this.ensureWriter();
    } catch (error) {
      const grant = this.grant;
      if (
        isUncertainStoreFailure(error) ||
        (grant !== undefined &&
          grant.leaseUntil <= Date.now() &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409)
      ) {
        this.pendingAppend = {
          recordDigest: sha256(encodeRecords(records)),
          baseRevision: grant?.journalRevision ?? 0,
        };
        throw new ManagedSessionAppendUnsettledError(asError(error));
      }
      throw error;
    }
    const grant = this.requireGrant();
    const {
      recordBytes,
      descriptor,
      commitResources,
      publicationId,
      commitBody,
      needsVersionTwo,
    } = await this.commitBody(records, grant);
    let committed: unknown;
    // One contention budget shared by the whole commit: the guard retries
    // inside json() and publicationRequest() stop at this deadline and each
    // guard retry's own timeout shrinks to it, and once guard retries have
    // spent it the outer loop starts no restart either — so three attempts
    // cannot each spend a fresh requestTimeoutMs behind one held tenant
    // guard (#13800).
    // コミット全体で 1 つの競合予算を共有する: json() と publicationRequest() 内のガード再試行は
    // この期限で止まり、各ガード再試行のタイムアウトもこの期限まで縮む。ガード再試行が予算を
    // 使い切ったら外側のループも再開しない — これにより、保持されたテナントガード 1 つの裏で
    // 3 回の試行がそれぞれ新たに requestTimeoutMs を消費することを防ぐ（#13800）。
    const contentionDeadline = Date.now() + this.requestTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        committed =
          publicationId === undefined
            ? await this.json(
                needsVersionTwo
                  ? '/transactions:commit-v2'
                  : '/transactions:commit',
                'POST',
                commitBody,
                contentionDeadline,
              )
            : await this.publicationRequest(
                `/publications/${encodeURIComponent(publicationId)}/receipts/commit`,
                commitBody,
                undefined,
                contentionDeadline,
              );
        break;
      } catch (error) {
        await this.annotateWriterRefusal(error);
        // The store replays committed commands before evaluating these atomic guards.
        // ストアはこれらのアトミックなガードを評価する前に、コミット済みコマンドを再生（replay）する。
        if (
          descriptor.operation === 'manageMcp' &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          [
            'unsupported_feature',
            'turn_active',
            'session_context_busy',
          ].includes(error.remoteCode)
        )
          throw new ManagedSessionCommitRejectedError(error);
        if (
          attempt === 0 &&
          error instanceof ManagedSessionStoreHttpError &&
          ((error.status === 409 &&
            (error.remoteCode === 'workspace_lifecycle_admission_closed' ||
              // An ordinary write that reaches the store after a lifecycle
              // claim was admitted is refused before anything is written.
              // The same refusal is rollbackable under the claim below, so
              // whether the claim was set yet must not decide the outcome.
              // ライフサイクル claim が受理された後にストアへ届いた通常の書き込みは、何も書かれる前に
              // 拒否される。同じ拒否は下の claim ありの条件でもロールバック可能なので、claim が
              // 既に設定済みかどうかで結果が変わってはならない。
              error.remoteCode === 'workspace_lifecycle_claim_fenced' ||
              // The verdict/mint gate's refusal is a rollbackable
              // non-commit: the corrected retry must reach the backend
              // without the authority latching a write failure behind it.
              // 判定/発行（verdict/mint）ゲートの拒否はロールバック可能な非コミット: 修正した再試行が、
              // オーソリティに書き込み失敗をラッチ（固定）されずにバックエンドへ届く必要がある。
              error.remoteCode === 'child_run_lineage_minted' ||
              // So is a session message the lineage refuses: only the
              // store holds a child's lineage, so the authority could not
              // refuse it first, and the Session's log stays writable.
              // 系譜（lineage）が拒否したセッションメッセージも同様: 子の系譜を持つのはストアだけなので
              // オーソリティが先に拒否することはできず、セッションのログは書き込み可能なまま残る。
              error.remoteCode === 'session_message_lineage_refused' ||
              error.remoteCode ===
                'context_compression_authorization_revoked' ||
              (descriptor.operation === 'contextCompression' &&
                error.remoteCode === 'workspace_unavailable'))) ||
            (this.lifecycleAuthority &&
              (error.status === 403 ||
                (error.status === 409 &&
                  (error.remoteCode.startsWith('workspace_lifecycle_') ||
                    error.remoteCode === 'workspace_unavailable')))))
        )
          throw new ManagedSessionCommitRejectedError(error);
        const uncertain = isUncertainStoreFailure(error);
        // Activation can retry beyond the usual attempt cap. A guard refusal
        // must still stop that lane once the shared budget cannot fit another
        // guard retry, even when the inner call never retried the guard.
        // A contended refusal is a definite non-commit the store rolled back.
        // Once the shared budget cannot fit another guard retry it is
        // terminal for every operation, not only for activation renewal:
        // treating it as an unknown outcome would keep a phantom append
        // pending and name a bounded contention as a store outage.
        // アクティベーション更新は通常の試行上限を超えて再試行できる。それでもガード拒否は、
        // 共有予算に次のガード再試行が収まらなくなった時点で（内側の呼び出しが一度もガード再試行を
        // していなくても）止めなければならない。競合による拒否は、ストアがロールバックした確定的な
        // 非コミットである。予算が尽きたらアクティベーション更新に限らず全操作で終端扱いにする:
        // 結果不明として扱うと、幻の追記が保留されたままになり、有限の競合をストア障害と誤認してしまう。
        const contentionSpent =
          error instanceof ManagedSessionStoreHttpError &&
          (error.contentionExhausted === true ||
            (publicationId === undefined &&
              error.status === 503 &&
              error.remoteCode === 'tenant_guard_contended' &&
              contentionDeadline - Date.now() <= 250));
        const exhausted = attempt >= 2;
        // A spent guard budget is a definite non-commit the store rolled back,
        // so it stays the terminal failure it already was. Everything else
        // that left the outcome unknown keeps the attempt: the next append
        // proves from the durable head whether it landed, instead of fencing
        // a journal whose writer lease only lapsed.
        // 予算切れのガードはストアがロールバックした確定的な非コミットなので、従来どおり終端の失敗とする。
        // 結果を不明にしたそれ以外の失敗は試行を保持する: 次の追記で永続ヘッドから反映済みかを証明し、
        // ライターリースが失効しただけのジャーナルをフェンスしてしまうことを避ける。
        const unsettled =
          !contentionSpent &&
          (isUncertainStoreFailure(error) ||
            (grant.leaseUntil <= Date.now() &&
              error instanceof ManagedSessionStoreHttpError &&
              error.status === 409));
        if (
          !uncertain ||
          contentionSpent ||
          (exhausted &&
            (descriptor.operation !== 'renewActivation' ||
              this.renewalStopped ||
              grant.leaseUntil <= Date.now()))
        ) {
          if (unsettled) {
            this.pendingAppend = {
              recordDigest: sha256(recordBytes),
              baseRevision: grant.journalRevision,
              commitResources,
              descriptor,
            };
            throw new ManagedSessionAppendUnsettledError(asError(error));
          }
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            exhausted ? Math.min(1000, grant.leaseUntil - Date.now()) : 250,
          ),
        );
        if (
          exhausted &&
          (this.renewalStopped || grant.leaseUntil <= Date.now())
        ) {
          if (unsettled) {
            this.pendingAppend = {
              recordDigest: sha256(recordBytes),
              baseRevision: grant.journalRevision,
              commitResources,
              descriptor,
            };
            throw new ManagedSessionAppendUnsettledError(asError(error));
          }
          throw error;
        }
      }
    }
    const receipt = asRecord(committed, 'commit receipt');
    const revision = safeCounter(receipt['journalRevision'], 'journalRevision');
    if (
      revision !== grant.journalRevision + 1 ||
      (publicationId === undefined
        ? string(receipt['transactionId'], 'transactionId') !==
            descriptor.transactionId ||
          string(receipt['commandId'], 'commandId') !== descriptor.commandId ||
          string(receipt['operation'], 'operation') !== descriptor.operation ||
          safeCounter(receipt['firstSequence'], 'firstSequence') !==
            descriptor.firstSequence ||
          safeCounter(receipt['lastSequence'], 'lastSequence') !==
            descriptor.lastSequence ||
          safeCounter(receipt['committedSequence'], 'committedSequence') !==
            descriptor.lastSequence ||
          nullableDigest(receipt['commitDigest'], 'commitDigest') !==
            descriptor.commitDigest
        : safeCounter(receipt['historyRevision'], 'historyRevision') !==
            descriptor.lastSequence ||
          !descriptor.refs.some(
            (ref) =>
              ref.resourceId ===
              asRecord(receipt['toolOutcomeRef'], 'toolOutcomeRef')[
                'resourceId'
              ],
          ))
    ) {
      throw corrupt('commit receipt does not match the submitted transaction.');
    }
    this.grant = {
      ...this.requireGrant(),
      journalRevision: revision,
      committedSequence: descriptor.lastSequence,
      lastCommitDigest: descriptor.commitDigest,
      activationEpoch: descriptor.activationEpoch,
    };
    this.resources.releaseCommitted(commitResources);
    for (const ref of descriptor.refs)
      this.publicationAdmissions.delete(ref.resourceId);
  }

  /**
   * Asks the durable head whether the commit whose acknowledgement was lost
   * landed. A lapsed writer lease is re-acquired first, which is what lets a
   * Session outlive an outage longer than its lease: the head, not the dead
   * grant, decides. A head that advanced by someone else is fatal, because
   * this writer's in-memory position can no longer extend it.
   *
   * 日本語
   * 応答（ACK）が失われたコミットが反映されたかどうかを、永続化されたヘッドに問い合わせる。
   * 失効したライターリースは先に再取得する。これにより、リース期間より長い障害の後でもセッションが
   * 生き延びられる: 判断するのは失効した許可ではなくヘッドである。他者によって進められたヘッドは
   * 致命的エラーとする。このライターのメモリ上の位置からはもう延長できないため。
   * 【補足】戻り値: 'landed'（反映済み）/ 'absent'（未反映、再送してよい）。判定方法:
   *   - ヘッドの revision が送信時の基準 revision のまま → absent
   *   - 基準 + 1 で、その位置のトランザクションのダイジェストが一致 → landed
   *   - それ以外 → ManagedSessionJournalFencedError（引き継ぎが必要）
   */
  async settleAppend(): Promise<'landed' | 'absent'> {
    const pending = this.pendingAppend;
    if (pending === undefined) return 'absent';
    let reacquired = false;
    for (;;) {
      try {
        if (this.grant === undefined) {
          throw new ManagedSessionRecordError(
            'the HTTP Managed Session writer is not active.',
          );
        }
        if (this.grant.leaseUntil <= Date.now()) await this.reacquireWriter();
        const head = parseRestoreHead(
          await this.json(
            `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
            'GET',
          ),
        );
        this.requireHeadMatchesGrant(head);
        if (head.journalRevision === pending.baseRevision) {
          this.pendingAppend = undefined;
          this.adoptHead(head);
          return 'absent';
        }
        if (
          pending.descriptor === undefined ||
          head.journalRevision !== pending.baseRevision + 1
        ) {
          throw new ManagedSessionJournalFencedError(
            `the journal advanced to revision ${head.journalRevision} past this writer's ${pending.baseRevision} while its append outcome was unknown; the Session needs a takeover.`,
          );
        }
        const page = asRecord(
          await this.json(
            `/transactions?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&afterRevision=${pending.baseRevision}&limit=1`,
            'GET',
          ),
          'transaction page',
        );
        const rows = asArray(page['transactions'], 'transactions');
        const stored = parseStoredTransaction(rows[0]);
        if (
          stored.journalRevision !== head.journalRevision ||
          stored.recordDigest !== pending.recordDigest
        ) {
          throw new ManagedSessionJournalFencedError(
            'the journal holds a different transaction at this append position; the Session needs a takeover.',
          );
        }
        this.resources.releaseCommitted(pending.commitResources ?? []);
        for (const ref of pending.descriptor.refs)
          this.publicationAdmissions.delete(ref.resourceId);
        this.pendingAppend = undefined;
        this.adoptHead(head);
        return 'landed';
      } catch (error) {
        if (error instanceof ManagedSessionAppendUnsettledError) throw error;
        // The read grant can lapse after the check above but before the Store
        // answers, and a real backend then refuses with a writer conflict.
        // That is recoverable once by re-acquiring and re-reading; a conflict
        // with a lease that is still live, or a second one, means another
        // writer holds the log and stays permanent.
        // 読み取り用の許可は、上のチェックの後・ストアが応答する前に失効することがあり、その場合
        // 実際のバックエンドはライター競合（409）で拒否する。これは再取得と再読み込みで 1 回だけ回復可能。
        // リースがまだ有効な状態での競合や 2 回目の競合は、別のライターがログを保持していることを
        // 意味するので恒久的なエラーとする。
        const lapsed =
          this.grant !== undefined && this.grant.leaseUntil <= Date.now();
        if (
          !reacquired &&
          lapsed &&
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409
        ) {
          reacquired = true;
          continue;
        }
        if (isUncertainStoreFailure(error))
          throw new ManagedSessionAppendUnsettledError(asError(error));
        throw error;
      }
    }
  }

  /**
   * Adopts the committed head from a store read. The writer generation must
   * already match (the caller checked), so only the log position and the
   * activation epoch move.
   *
   * 日本語
   * ストアから読んだコミット済みヘッドを採用する。ライター世代は既に一致している（呼び出し元で確認済み）
   * ので、動くのはログ位置とアクティベーションエポックだけ。
   */
  private adoptHead(head: RestoreHead): void {
    this.grant = {
      ...this.requireGrant(),
      journalRevision: head.journalRevision,
      committedSequence: head.committedSequence,
      lastCommitDigest: head.lastCommitDigest,
      activationEpoch: head.activationEpoch,
    };
    this.scheduleRenewal();
  }

  // 【補足】コミット要求の本体を組み立てる。レコードを JSONL バイト列にし、トランザクション記述子を作り、
  // 現在のヘッド（grant.lastCommitDigest）を正しく延長しているか確認する。
  // needsVersionTwo: ホスト型復旧リソースや v3 のアクション選択肢、sourceBootId 付きの撤回イベントを含む場合は
  // 新しい /transactions:commit-v2 ルートが必要になる。
  // publicationId: ツール結果の公開（publication）として受理済みのリソースを含む場合、公開用ルート経由で
  // コミットする（1 トランザクションに複数の公開を混在させることは禁止）。
  private async commitBody(records: readonly unknown[], grant: WriterGrant) {
    const recordBytes = encodeRecords(records);
    const descriptor = describeTransaction(
      records,
      recordBytes,
      grant.activationEpoch,
      this.sessionKey,
    );
    if (descriptor.previousCommitDigest !== grant.lastCommitDigest) {
      throw new ManagedSessionRecordError(
        'the transaction does not extend the HTTP journal head.',
      );
    }
    const commitResources = await this.resources.commitResources(
      descriptor.refs,
    );
    const needsVersionTwo =
      commitResources.some(
        (resource) =>
          HOSTED_RECOVERY_RESOURCE_KINDS.has(resource.kind) ||
          (resource.kind === 'managed-action-options' &&
            resource.bytesBase64 &&
            JSON.parse(
              Buffer.from(resource.bytesBase64, 'base64').toString('utf8'),
            ).v === 3),
      ) ||
      records.some((record) => {
        const event = (
          record as {
            managedSession?: {
              kind?: string;
              payload?: Record<string, unknown>;
            };
          }
        ).managedSession;
        return (
          event?.kind === 'message.retracted' &&
          event.payload?.['sourceBootId'] !== undefined
        );
      });
    const publicationIds = new Set(
      descriptor.refs.flatMap((ref) => {
        const id = this.publicationAdmissions.get(ref.resourceId);
        return id === undefined ? [] : [id];
      }),
    );
    if (publicationIds.size > 1) {
      throw new ManagedSessionRecordError(
        'Transaction mixes publication admissions.',
      );
    }
    const publicationId = [...publicationIds][0];
    const commitBody = {
      workspaceId: this.sessionKey.workspaceId,
      writerId: this.writerId,
      writerGeneration: grant.writerGeneration,
      expectedJournalRevision: grant.journalRevision,
      expectedCommittedSequence: grant.committedSequence,
      transactionId: descriptor.transactionId,
      operation: descriptor.operation,
      commandId: descriptor.commandId,
      contentDigest: descriptor.contentDigest,
      firstSequence: descriptor.firstSequence,
      lastSequence: descriptor.lastSequence,
      eventCount: descriptor.eventCount,
      eventsDigest: descriptor.eventsDigest,
      previousCommitDigest: descriptor.previousCommitDigest,
      commitDigest: descriptor.commitDigest,
      activationEpoch: descriptor.activationEpoch,
      latestCheckpointResourceId: descriptor.latestCheckpointResourceId,
      recordCount: records.length,
      recordBytesBase64: recordBytes.toString('base64'),
      recordDigest: sha256(recordBytes),
      resources: commitResources,
    };
    return {
      recordBytes,
      descriptor,
      commitResources,
      publicationId,
      commitBody,
      needsVersionTwo,
    };
  }

  // 【補足】以下 3 メソッドは「元の CSI ライター」の退役（retirement）手順。
  //   joinOriginalCsiWriter(): リース更新を止め、未解決の権限（再取得中・結果不明コミット）が無く、
  //     世代 1・エポック 1・リース有効であることを確認する（Promise をキャッシュして 1 度だけ実行）。
  //   prepareOriginalCsiCommit(): releaseActivation トランザクションのコミット本体を準備し、Base64 と
  //     SHA-256 を返す（同じレコードなら同じ結果を返す冪等な処理）。
  //   completeOriginalCsiRetirement(): ストア側の状態機械 SETTLING → FROZEN → CUT → DRAINED を
  //     freeze / cut / finalize の各ルートで進め、DRAINED に到達したことを確認する。
  // 【推測】CSI は旧方式の実行基盤を指し、新方式への移行時に旧ライターを安全に引退させるための仕組み。
  joinOriginalCsiWriter(): Promise<void> {
    if (this.retirementJoin) return this.retirementJoin;
    this.stopRenewal();
    const renewal = this.renewPromise;
    if (this.acquirePromise || this.pendingAppend)
      return Promise.reject(
        corrupt('original CSI writer has unresolved authority.'),
      );
    this.retirementJoin = (async () => {
      await renewal;
      if (this.writerRenewalFailures.length)
        throw this.writerRenewalFailures[0];
      const grant = this.requireGrant();
      if (
        grant.writerGeneration !== 1 ||
        grant.activationEpoch !== 1 ||
        grant.leaseUntil <= Date.now()
      ) {
        throw corrupt('original CSI writer cannot prepare retirement.');
      }
    })();
    return this.retirementJoin;
  }

  async prepareOriginalCsiCommit(records: readonly unknown[]) {
    if (!this.retirementJoin)
      throw corrupt('original CSI writer has not joined.');
    await this.retirementJoin;
    const recordDigest = sha256(encodeRecords(records));
    if (this.preparedRetirement) {
      if (recordDigest !== this.preparedRetirement.recordDigest)
        throw corrupt('original CSI preparation conflicts.');
      const { commitBodyBase64, preparedCommitSha256 } =
        this.preparedRetirement;
      return { commitBodyBase64, preparedCommitSha256 };
    }
    const { descriptor, commitResources, publicationId, commitBody } =
      await this.commitBody(records, this.requireGrant());
    if (
      descriptor.operation !== 'releaseActivation' ||
      descriptor.eventCount !== 1 ||
      records.length !== 2 ||
      descriptor.latestCheckpointResourceId !== null ||
      publicationId !== undefined ||
      commitResources.length !== 1 ||
      commitResources[0]!.kind !== 'managed-activation-boundary' ||
      commitResources[0]!.bytesBase64 === undefined
    ) {
      throw corrupt('original CSI release preparation is invalid.');
    }
    const bytes = Buffer.from(JSON.stringify(commitBody), 'utf8');
    this.preparedRetirement = {
      recordDigest,
      commitBodyBase64: bytes.toString('base64'),
      preparedCommitSha256: sha256(bytes),
    };
    const { commitBodyBase64, preparedCommitSha256 } = this.preparedRetirement;
    return { commitBodyBase64, preparedCommitSha256 };
  }

  async completeOriginalCsiRetirement(
    retirementId: string,
  ): Promise<CsiApplicationRetirementStatus> {
    assertManagedSessionStableId(retirementId, 'retirementId');
    const readStatus = (
      value: unknown,
      previous?: CsiApplicationRetirementStatus,
    ): CsiApplicationRetirementStatus => {
      const status = asRecord(value, 'CSI retirement status');
      const stage = status['stage'];
      if (
        Object.keys(status).sort().join(',') !==
          'cutSha256,finalizeReceiptSha256,format,frozenRequestSha256,progressVersion,retirementId,stage' ||
        status['format'] !== 'qwen-csi-application-retirement/1' ||
        status['retirementId'] !== retirementId ||
        !['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].includes(String(stage))
      ) {
        throw corrupt('original CSI retirement status conflicts.');
      }
      const progressVersion = safeCounter(
        status['progressVersion'],
        'progressVersion',
      );
      const frozenRequestSha256 = nullableDigest(
        status['frozenRequestSha256'],
        'frozenRequestSha256',
      );
      const cutSha256 = nullableDigest(status['cutSha256'], 'cutSha256');
      const finalizeReceiptSha256 = nullableDigest(
        status['finalizeReceiptSha256'],
        'finalizeReceiptSha256',
      );
      if (
        progressVersion !==
          ['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].indexOf(String(stage)) + 1 ||
        (stage === 'SETTLING') !== (frozenRequestSha256 === null) ||
        ['SETTLING', 'FROZEN'].includes(String(stage)) !==
          (cutSha256 === null) ||
        (stage === 'DRAINED') !== (finalizeReceiptSha256 !== null)
      ) {
        throw corrupt('original CSI retirement progress is incomplete.');
      }
      if (
        previous &&
        (progressVersion < previous.progressVersion ||
          (previous.frozenRequestSha256 !== null &&
            frozenRequestSha256 !== previous.frozenRequestSha256) ||
          (previous.cutSha256 !== null && cutSha256 !== previous.cutSha256))
      ) {
        throw corrupt(
          'original CSI retirement status changed its saved progress.',
        );
      }
      return {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: stage as CsiApplicationRetirementStatus['stage'],
        progressVersion,
        frozenRequestSha256,
        cutSha256,
        finalizeReceiptSha256,
      };
    };
    let status = readStatus(
      await this.json(
        `/csi-retirement?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}&retirementId=${encodeURIComponent(retirementId)}`,
        'GET',
      ),
    );
    const identity = {
      format: 'qwen-csi-application-retirement/1',
      workspaceId: this.sessionKey.workspaceId,
      retirementId,
    };
    if (status.stage === 'SETTLING') {
      if (!this.preparedRetirement)
        throw corrupt('original CSI retirement has no prepared body.');
      status = readStatus(
        await this.json('/csi-retirement:freeze', 'POST', {
          ...identity,
          commitBodyBase64: this.preparedRetirement.commitBodyBase64,
        }),
        status,
      );
      if (status.stage === 'SETTLING')
        throw corrupt('original CSI retirement did not freeze.');
    }
    if (status.stage === 'FROZEN') {
      status = readStatus(
        await this.json('/csi-retirement:cut', 'POST', {
          ...identity,
          frozenRequestSha256: status.frozenRequestSha256,
        }),
        status,
      );
      if (status.stage !== 'CUT' && status.stage !== 'DRAINED')
        throw corrupt('original CSI retirement did not commit its cut.');
    }
    if (status.stage === 'CUT') {
      status = readStatus(
        await this.json('/csi-retirement:finalize', 'POST', {
          ...identity,
          cutSha256: status.cutSha256,
        }),
        status,
      );
    }
    if (status.stage !== 'DRAINED')
      throw corrupt('original CSI retirement has not drained.');
    return status;
  }

  // 【補足】ツール結果の公開（publication）関連。publicationOwner() は現在のライター ID と世代を返し、
  // rememberAdmission() は「どのツール結果リソースがどの公開 ID で受理されたか」を記録する
  // （commitBody() がこれを見て公開ルート経由でコミットするか決める）。
  async publicationOwner(): Promise<{
    writerId: string;
    writerGeneration: number;
  }> {
    await this.ensureWriter();
    return {
      writerId: this.writerId,
      writerGeneration: this.requireGrant().writerGeneration,
    };
  }

  rememberAdmission(
    publicationId: string,
    ref: ManagedSessionDurableRef,
  ): void {
    assertManagedSessionStableId(publicationId, 'publicationId');
    const checked = assertManagedSessionDurableRef(
      ref as unknown as ManagedSessionJsonValue,
      'admission ref',
    );
    if (checked.kind !== 'managed-tool-outcome')
      throw new ManagedSessionRecordError(
        'Publication admission kind is invalid.',
      );
    const previous = this.publicationAdmissions.get(checked.resourceId);
    if (previous !== undefined && previous !== publicationId)
      throw new ManagedSessionRecordError('Publication admission conflicts.');
    this.publicationAdmissions.set(checked.resourceId, publicationId);
  }

  async publicationRequest(
    path: string,
    body: Record<string, unknown>,
    token?: string,
    contentionDeadline?: number,
  ): Promise<unknown> {
    await this.ensureWriter();
    if (
      !/^\/(?:grants|receipts\/verify|publications\/[a-z0-9_-]{1,128}\/(?:finished|admissions\/prepare|receipts\/commit))$/u.test(
        path,
      )
    )
      throw new ManagedSessionRecordError('Publication owner path is invalid.');
    const readOnly = path.endsWith('/finished');
    const method = readOnly ? 'GET' : 'POST';
    // Same engine as the commit lane: the caller's shared contention
    // deadline caps each attempt, and a contended 503 earns the guard
    // retry instead of returning uncapped (#13800 R2-2).
    // コミット経路と同じ仕組み: 呼び出し元の共有競合期限が各試行を制限し、競合による 503 は
    // 上限なしで返すのではなくガード再試行の対象になる（#13800 R2-2）。
    // 【補足】path は正規表現で許可されたルートのみ（任意パスへのリクエストを防ぐ）。
    // ライタートークン等をヘッダーで送り、redirect: 'error' でリダイレクト先へトークンが漏れるのを防ぐ。
    return this.withRetry(
      readOnly,
      method,
      path,
      async (timeoutMs) => {
        const url = `${this.baseUrl}/internal/managed-tool-publications/v1/sessions/${encodeURIComponent(
          this.sessionKey.sessionId,
        )}${path}?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`;
        const response = await this.fetchFn(url, {
          method,
          headers: {
            Accept: 'application/json',
            ...(readOnly ? {} : { 'Content-Type': 'application/json' }),
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]:
              this.sessionKey.tenantId,
            [HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader]:
              this.writerToken,
            'X-Qwen-Managed-Writer-Id': this.writerId,
            'X-Qwen-Managed-Writer-Generation': String(
              this.requireGrant().writerGeneration,
            ),
            ...(token ? { 'X-Qwen-Tool-Publication-Token': token } : {}),
          },
          ...(readOnly ? {} : { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const error = await readHttpError(response);
          // Record the refusing route alongside the code (review #14522):
          // the public message is shared across server predicates, so the
          // route must travel in its own field, not the printable text.
          // 拒否したルートをコードと一緒に記録する（review #14522）: 公開メッセージは複数のサーバー側判定で
          // 共通なので、ルートは表示用テキストではなく専用フィールドで運ぶ必要がある。
          throw new ManagedSessionStoreHttpError(
            response.status,
            error.code,
            error.message,
            undefined,
            error.details,
            `${method} ${path}`,
          );
        }
        if (response.headers.get('Cache-Control') !== 'no-store')
          throw corrupt(
            'Publication response is missing Cache-Control: no-store.',
          );
        return readBoundedPublicationJson(response);
      },
      contentionDeadline,
    );
  }

  // 【補足】インライン上限を超えるリソースを外部ストレージへアップロードする。
  // /resources:allocate で領域を確保 → /resources/{id}:upload で本体を送信 → /resources/{id}:finalize で
  // 確定、という 3 段階の手順（各段は withRetry で再試行可能）で、
  // 呼び出し元は HttpManagedSessionResourceStore.publish()。
  async externalizeResource(
    ref: ManagedSessionDurableRef,
    bytes: Buffer,
  ): Promise<void> {
    await this.ensureWriter();
    const grant = this.requireGrant();
    const query =
      `workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}` +
      `&writerId=${encodeURIComponent(this.writerId)}` +
      `&writerGeneration=${grant.writerGeneration}`;
    const allocatePath = '/resources:allocate';
    await this.withRetry(true, 'POST', allocatePath, async (timeoutMs) => {
      await this.request(
        allocatePath,
        'POST',
        {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          resourceId: ref.resourceId,
          kind: ref.kind,
          schemaVersion: ref.schemaVersion,
          byteLength: ref.byteLength,
          digest: ref.digest,
        },
        timeoutMs,
      );
    });
    const uploadPath = `/resources/${encodeURIComponent(ref.resourceId)}:upload?${query}`;
    await this.withRetry(true, 'POST', uploadPath, async (timeoutMs) => {
      await this.request(
        uploadPath,
        'POST',
        { bytesBase64: bytes.toString('base64') },
        timeoutMs,
      );
    });
    const finalizePath = `/resources/${encodeURIComponent(ref.resourceId)}:finalize?${query}`;
    await this.withRetry(true, 'POST', finalizePath, async (timeoutMs) => {
      await this.request(finalizePath, 'POST', undefined, timeoutMs);
    });
  }

  // 【補足】リソース本体をストアから取得する。宣言長（ref.byteLength）を超えたら読み取りを中止し、
  // 応答ヘッダー（種別・スキーマ版・ダイジェスト）と実バイトの SHA-256 で完全性を検証する。
  async readResource(ref: ManagedSessionDurableRef): Promise<Buffer> {
    await this.ensureWriter();
    const path = `/resources/${encodeURIComponent(ref.resourceId)}?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`;
    return this.withRetry(true, 'GET', path, async (timeoutMs) => {
      const response = await this.request(
        path,
        'GET',
        undefined,
        timeoutMs,
        'application/octet-stream, application/json',
      );
      if (!response.body) throw corrupt('resource response has no body.');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (error instanceof TypeError || error instanceof DOMException) {
              throw new ManagedSessionStoreTransportError(
                `Managed Session Store response failed: ${error.message}.`,
              );
            }
            throw error;
          }
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > ref.byteLength) {
            await reader.cancel();
            throw corrupt('resource response exceeds its declared length.');
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks);
      if (
        response.headers.get('X-Qwen-Resource-Kind') !== ref.kind ||
        response.headers.get('X-Qwen-Resource-Schema-Version') !==
          String(ref.schemaVersion) ||
        response.headers.get('X-Qwen-Resource-Digest') !== ref.digest ||
        bytes.byteLength !== ref.byteLength ||
        sha256(bytes) !== ref.digest
      ) {
        throw corrupt(
          `resource ${ref.resourceId} failed integrity verification.`,
        );
      }
      return bytes;
    });
  }

  // 【補足】書き込み可能であることを確認する（実際にはリースを即時更新し、拒否されれば例外になる）。
  async assertWritable(): Promise<void> {
    await this.renewWriter();
  }

  // 【補足】ツール結果リソースを /tool-results:publish で直接ストアへ公開する（ステージを経由しない）。
  // 種別ごとのサイズ上限は HOSTED_TOOL_RESULT_RESOURCE_LIMITS（resource-tool-result-store.ts）で定義。
  async publishToolResult(
    kind: string,
    source: Buffer,
    resourceId: string = randomUUID(),
  ): Promise<ManagedSessionDurableRef> {
    const limit = HOSTED_TOOL_RESULT_RESOURCE_LIMITS[kind];
    if (
      !Object.hasOwn(HOSTED_TOOL_RESULT_RESOURCE_LIMITS, kind) ||
      source.byteLength < 1 ||
      source.byteLength > limit
    ) {
      throw new ManagedSessionRecordError(
        'Unsupported tool result resource or size.',
      );
    }
    assertManagedSessionStableId(resourceId, 'tool result resourceId');
    const bytes = Buffer.from(source);
    const ref: ManagedSessionDurableRef = {
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: sha256(bytes),
    };
    await this.ensureWriter();
    const grant = this.requireGrant();
    const receipt = assertManagedSessionDurableRef(
      (await this.json('/tool-results:publish', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...ref,
        bytesBase64: bytes.toString('base64'),
      })) as ManagedSessionJsonValue,
      'tool result publication',
    );
    requireSameRef(receipt, ref);
    return ref;
  }

  // 【補足】復旧不能な状態（リソース・ワークスペース・実行のいずれかが原因）をストアに記録し、
  // セッションの自動復旧を止める。受領証が要求内容と一致するか確認する。
  async blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    await this.ensureWriter();
    const grant = this.requireGrant();
    const receipt = asRecord(
      await this.json('/recovery:block', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        recoveryStatus: request.status,
        recoveryDetailCode: request.detailCode,
      }),
      'recovery state receipt',
    );
    if (
      safeCounter(receipt['writerGeneration'], 'writerGeneration') !==
        grant.writerGeneration ||
      string(receipt['recoveryStatus'], 'recoveryStatus') !== request.status ||
      string(receipt['recoveryDetailCode'], 'recoveryDetailCode') !==
        request.detailCode
    ) {
      throw corrupt(
        'recovery state receipt does not match the active writer request.',
      );
    }
  }

  async seal(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.retirementJoin)
      throw corrupt('original CSI retirement owns the final boundary.');
    // The seal joins sealsAnswered before it waits on acquirePromise, so a
    // reacquire that starts meanwhile still waits for it.
    // シールは acquirePromise を待つ前に sealsAnswered に合流するので、その間に始まった
    // 再取得もこのシールを待つことになる。
    // 【補足】シール＝ライターを閉じてヘッドを SEALED 状態にし、次のライター（後継）へ引き渡すこと。
    // 結果が不確実な失敗は uncertainSeal に記録し、以後の acquireWriter() を拒否させる。
    const sealing = (async () => {
      await this.acquirePromise?.catch(() => undefined);
      await this.sealGrant(wake);
    })();
    const answered = sealing.then(
      () => undefined,
      (error: unknown) => {
        if (!sealRefused(error)) this.uncertainSeal = asError(error);
        // Most refusals come before the Store replays a seal that landed, so
        // they say nothing about an earlier one. A writer conflict comes
        // after that replay: the head has left this writer generation, so no
        // seal of it can still decide the Session.
        // ほとんどの拒否は、ストアが反映済みシールを再生する前に起きるので、以前のシールについては
        // 何も分からない。ライター競合はその再生の後に起きる: ヘッドは既にこのライター世代を離れており、
        // その世代のシールがセッションの行方を決めることはもう無い（よって uncertainSeal をクリアする）。
        else if (
          error instanceof ManagedSessionStoreHttpError &&
          error.remoteCode === 'managed_session_writer_conflict'
        )
          this.uncertainSeal = undefined;
      },
    );
    this.sealsAnswered = Promise.all([this.sealsAnswered, answered]).then(
      () => undefined,
    );
    return sealing;
  }

  private async sealGrant(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.sealed) return;
    const grant = this.grant;
    this.stopWriterRenewal();
    if (grant === undefined) {
      this.sealed = true;
      this.resources.clear();
      return;
    }
    const receipt = asRecord(
      await this.json('/writers:seal', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        // The Store refuses a stamp whose revision is not the head's.
        // ストアは、revision がヘッドのものと異なる起床スタンプを拒否する。
        ...(wake === undefined
          ? {}
          : { wake: { revision: grant.journalRevision, ...wake } }),
      }),
      'seal receipt',
    );
    if (
      safeCounter(receipt['writerGeneration'], 'writerGeneration') !==
        grant.writerGeneration ||
      string(receipt['state'], 'state') !== 'SEALED'
    ) {
      throw corrupt('seal receipt does not match the active writer.');
    }
    this.sealed = true;
    this.stopRenewal();
    this.resources.clear();
  }

  // 【補足】ストアへ通知せずにローカルだけで停止する（以後の更新・書き込みは拒否される）。
  // 進行中のリース更新・再取得が終わるのを待ってから戻る。
  async stopLocal(): Promise<void> {
    this.locallyStopped = true;
    this.stopRenewal();
    await this.renewPromise?.catch(() => undefined);
    await this.acquirePromise?.catch(() => undefined);
  }

  // 【補足】コミット済みイベントを /events:ingest でコントロールプレーンへ送る。シール後は
  // end === 'parked'（パークマーカー）の送信だけを、まだ配置解放・ローカル停止していない場合に限り許可する。
  async ingestEvents(
    request: ManagedEventIngestRequest,
  ): Promise<ManagedEventIngestReceipt> {
    let grant: WriterGrant;
    if (this.sealed) {
      if (
        request.end !== 'parked' ||
        this.grant === undefined ||
        this.locallyStopped ||
        this.ownershipRelease
      )
        throw new ManagedSessionRecordError(
          'the HTTP Managed Session writer is not active.',
        );
      grant = this.grant;
    } else {
      await this.ensureWriter();
      grant = this.requireGrant();
    }
    const receipt = asRecord(
      await this.json('/events:ingest', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...request,
      }),
      'event ingest receipt',
    );
    return {
      cursor: safeCounter(receipt['cursor'], 'cursor'),
      leaseRenewAfterMillis: safeCounter(
        receipt['leaseRenewAfterMillis'],
        'leaseRenewAfterMillis',
      ),
      terminal: boolean(receipt['terminal'], 'terminal'),
    };
  }

  // 【補足】ホスト型ハーネスの所有権（配置 placement）を解放する。初回呼び出しで要求内容と
  // コミット証明（最後のコミット番号・プレフィックスハッシュ）を固定して ownershipRelease に保存し、
  // 以後のライター操作はすべてフェンスされる。再呼び出しは同一内容でなければ拒否し、受領済みなら
  // 保存済みの受領証を返す（冪等）。受領証は全項目を要求と突き合わせて検証する。
  async releaseOwnership(
    request: HostedHarnessReleaseRequest,
  ): Promise<HostedHarnessReleaseReceipt> {
    assertManagedSessionStableId(request.operationId, 'release operationId');
    assertManagedSessionStableId(request.instanceId, 'release instanceId');
    if (
      request.bootId !== this.writerId ||
      !Number.isSafeInteger(request.placementEpoch) ||
      request.placementEpoch < 1
    )
      throw corrupt('ownership release does not match the writer.');
    if (!this.ownershipRelease) {
      const grant = this.grant;
      if (grant === undefined || this.locallyStopped) {
        throw new ManagedSessionRecordError(
          'the HTTP Managed Session writer is not active.',
        );
      }
      if (
        request.commitProof.lastCommitSequence !== grant.committedSequence ||
        request.commitProof.committedPrefixHash !== grant.lastCommitDigest
      )
        throw corrupt('ownership release does not match the committed head.');
      this.stopWriterRenewal();
      this.ownershipRelease = {
        request: { ...request, commitProof: { ...request.commitProof } },
        body: {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          journalRevision: grant.journalRevision,
          ...request,
          commitProof: { ...request.commitProof },
        },
      };
    }
    const release = this.ownershipRelease;
    if (
      request.operationId !== release.request.operationId ||
      request.instanceId !== release.request.instanceId ||
      request.bootId !== release.request.bootId ||
      request.placementEpoch !== release.request.placementEpoch ||
      request.commitProof.lastCommitSequence !==
        release.request.commitProof.lastCommitSequence ||
      request.commitProof.committedPrefixHash !==
        release.request.commitProof.committedPrefixHash
    )
      throw corrupt('ownership release identity changed.');
    if (release.receipt) return release.receipt;
    await this.renewPromise?.catch(() => undefined);
    const value = asRecord(
      await this.json('/writers:release-ownership', 'POST', release.body),
      'ownership release receipt',
    );
    const proof = asRecord(value['commitProof'], 'release commit proof');
    const receipt: HostedHarnessReleaseReceipt = {
      format: 'qwen-hosted-harness-release/1',
      state: 'RELEASED',
      tenantId: string(value['tenantId'], 'tenantId'),
      workspaceId: string(value['workspaceId'], 'workspaceId'),
      sessionId: string(value['sessionId'], 'sessionId'),
      operationId: string(value['operationId'], 'operationId'),
      instanceId: string(value['instanceId'], 'instanceId'),
      bootId: string(value['bootId'], 'bootId'),
      placementEpoch: safeCounter(value['placementEpoch'], 'placementEpoch'),
      writerGeneration: safeCounter(
        value['writerGeneration'],
        'writerGeneration',
      ),
      journalRevision: safeCounter(value['journalRevision'], 'journalRevision'),
      committedSequence: safeCounter(
        value['committedSequence'],
        'committedSequence',
      ),
      commitProof: {
        lastCommitSequence: safeCounter(
          proof['lastCommitSequence'],
          'lastCommitSequence',
        ),
        committedPrefixHash: digest(
          proof['committedPrefixHash'],
          'committedPrefixHash',
        ),
      },
    };
    if (
      value['format'] !== receipt.format ||
      value['state'] !== receipt.state ||
      !managedSessionKeysEqual(receipt, this.sessionKey) ||
      receipt.operationId !== request.operationId ||
      receipt.instanceId !== request.instanceId ||
      receipt.bootId !== request.bootId ||
      receipt.placementEpoch !== request.placementEpoch ||
      receipt.writerGeneration !== release.body['writerGeneration'] ||
      receipt.journalRevision !== release.body['journalRevision'] ||
      receipt.committedSequence !== request.commitProof.lastCommitSequence ||
      receipt.commitProof.lastCommitSequence !==
        request.commitProof.lastCommitSequence ||
      receipt.commitProof.committedPrefixHash !==
        request.commitProof.committedPrefixHash
    )
      throw corrupt('ownership release receipt does not match the request.');
    release.receipt = receipt;
    this.sealed = true;
    this.resources.clear();
    return receipt;
  }

  // 【補足】所有権解放の前段として、ストアに配置を静止（QUIESCING）状態にしてもらう。
  async quiesceOwnership(placement: HostedHarnessPlacement): Promise<void> {
    const grant = this.requireGrant();
    const response = asRecord(
      await this.json('/writers:quiesce-ownership', 'POST', {
        workspaceId: this.sessionKey.workspaceId,
        writerId: this.writerId,
        writerGeneration: grant.writerGeneration,
        ...placement,
      }),
      'ownership quiesce receipt',
    );
    if (response['state'] !== 'QUIESCING')
      throw corrupt('ownership quiesce was not acknowledged.');
  }

  stopWriterRenewal(): void {
    this.renewalStopped = true;
    this.stopRenewal();
  }

  // 【補足】ストアへ書き込む/読む前に毎回呼ぶ前提条件チェック。所有権解放済み・CSI 退役中なら拒否し、
  // 有効なライター許可があることを確認する。
  private async ensureWriter(): Promise<void> {
    if (this.ownershipRelease)
      throw corrupt('ownership release has fenced this writer.');
    if (this.retirementJoin)
      throw corrupt('original CSI writer admission is closed.');
    // A concurrent re-acquisition owns the grant-less window; wait for it
    // instead of reading it as a writer that was never acquired.
    // 並行中の再取得が「許可が無い期間」を所有している。一度も取得されていないライターと
    // 誤読せず、それを待つ。
    if (this.acquirePromise !== undefined)
      await this.acquirePromise.catch(() => undefined);
    const grant = this.requireGrant();
    // 【補足】リース残り時間がリース期間の 1/3 以下なら、通信前にその場で更新しておく。
    if (grant.leaseUntil - Date.now() <= this.leaseDurationMs / 3) {
      await this.renewWriter();
    }
  }

  /**
   * Replaces a writer lease that lapsed. The expired grant is put back when
   * the acquisition itself fails, so a later settlement asks the Store again
   * instead of finding a writer-less client and fencing the log.
   *
   * 日本語
   * 失効したライターリースを取り直す。取得自体が失敗した場合は失効した許可を元に戻すので、後の確定処理は
   * ライター不在のクライアントを見てログをフェンスするのではなく、もう一度ストアに問い合わせる。
   */
  private async reacquireWriter(): Promise<void> {
    const expired = this.grant;
    this.stopRenewal();
    await this.renewPromise?.catch(() => undefined);
    // A seal on its way to the Store decides this writer's end first. The
    // Store gives a sealed head a new writer generation on acquire, so an
    // acquire that lands after the seal would reopen the Session behind it,
    // and one that lands first would make the seal meet a newer writer. A
    // seal that starts during this wait replaces sealsAnswered, so wait
    // again until none has. Then acquireWriter refuses a sealed client, and
    // one whose seal may have landed.
    // ストアへ向かっているシールが、このライターの終わりを先に決める。ストアはシール済みヘッドへの
    // acquire に新しいライター世代を与えるので、シールの後に届いた acquire はセッションを裏で再開してしまい、
    // 先に届いた acquire はシールをより新しいライターにぶつけてしまう。この待機中に始まったシールは
    // sealsAnswered を置き換えるので、置き換えが無くなるまで待ち直す。その後 acquireWriter は、
    // シール済みのクライアントや、シールが反映された可能性のあるクライアントを拒否する。
    let answered = this.sealsAnswered;
    while (answered !== undefined) {
      await answered;
      answered =
        answered === this.sealsAnswered ? undefined : this.sealsAnswered;
    }
    // A renewal in flight may have answered after the caller saw the lease
    // lapse; it moved the lease forward and re-armed the timer, so keep that
    // grant. Dropping it for an acquire, which a Store holding the Session's
    // lifecycle can delay, leaves authorizeLifecycle, and any caller that
    // reads the grant without first waiting in ensureWriter, refusing
    // locally until the acquire answers. Only a lease that moved past the
    // lapsed one counts: a refused renewal leaves the lapsed lease in place,
    // and a commit, a head adoption or a journal read copies it into a new
    // grant; in either case a wall-clock step back could make the lapsed
    // lease look live.
    // 呼び出し元がリース失効を見た後に、進行中の更新が応答している可能性がある。その更新はリースを
    // 前へ進めタイマーを再設定しているので、その許可を保持する。セッションのライフサイクルを握るストアは
    // acquire を遅らせ得るため、acquire のためにそれを捨てると、authorizeLifecycle や ensureWriter で
    // 待たずに許可を読む呼び出し元が、acquire の応答まで手元で拒否し続けることになる。
    // 数えるのは失効したリースより先へ進んだリースだけ: 拒否された更新は失効リースをそのまま残し、
    // コミット・ヘッド採用・ジャーナル読み取りはそれを新しい許可へコピーする。どちらの場合も、
    // 壁時計（wall-clock）が巻き戻ると失効リースが有効に見えてしまうため。
    if (
      expired !== undefined &&
      this.grant !== undefined &&
      this.grant.leaseUntil > expired.leaseUntil &&
      this.grant.leaseUntil > Date.now()
    )
      return;
    // No renewal may fire while there is no grant: renewWriter() would
    // throw out of the timer callback. The wait may have re-armed the
    // timer (for example, a renewal that answered schedules the next one,
    // and a renewal the timer started or joined that met a transient error
    // schedules a retry); reaching this line after that takes a wall-clock
    // step back, or a renewed lease that ran out between that re-arm and
    // the check above. A successful acquire arms its own timer; a failed
    // one restores the lapsed grant without one.
    // 許可が無い間はリース更新を発火させてはならない: renewWriter() がタイマーのコールバックから
    // 例外を投げてしまう。上の待機がタイマーを再設定している可能性がある（例: 応答した更新が次の更新を
    // 予約する、タイマーが開始/合流した更新が一時的エラーに当たって再試行を予約する）。その後にここへ
    // 到達するのは、壁時計が巻き戻った場合か、再設定から上のチェックまでの間に更新済みリースが切れた
    // 場合である。成功した acquire は自分でタイマーを設定し、失敗した acquire はタイマー無しで失効した
    // 許可を復元する。
    this.stopRenewal();
    this.grant = undefined;
    const acquire = (async () => {
      await this.acquireWriter();
      // A seal or local stop that started while the POST was in flight must
      // not leave the newly acquired lease live on a closed client.
      // POST の送信中に始まったシールやローカル停止によって、閉じたクライアント上に
      // 新しく取得したリースが生きたまま残ってはならない（よって即座にシールする）。
      if (this.sealed || this.locallyStopped) await this.sealGrant();
    })();
    this.acquirePromise = acquire;
    try {
      await acquire;
    } catch (error) {
      this.grant = expired;
      throw error;
    } finally {
      if (this.acquirePromise === acquire) this.acquirePromise = undefined;
    }
  }

  // 【補足】/writers:renew でリースを延長する。進行中の更新があり、同じライフサイクル権限の下で
  // 送られたものならその Promise を共有する（重複リクエストを防ぐ）。成功すると grant の期限と
  // 機能フラグを更新し、次回の更新タイマーを予約する。失敗は writerRenewalFailures に記録する。
  private renewWriter(): Promise<void> {
    if (this.ownershipRelease)
      return Promise.reject(
        corrupt('ownership release has fenced this writer.'),
      );
    if (this.retirementJoin)
      return Promise.reject(corrupt('original CSI writer renewal is closed.'));
    if (this.locallyStopped) {
      return Promise.reject(
        new ManagedSessionRecordError(
          'the HTTP Managed Session writer is locally stopped.',
        ),
      );
    }
    if (this.renewPromise !== undefined) {
      if (
        this.lifecycleAuthority?.operationId ===
          this.renewingAuthority?.operationId &&
        this.lifecycleAuthority?.claimGeneration ===
          this.renewingAuthority?.claimGeneration
      )
        return this.renewPromise;
      // That renewal answers for the authority it was sent under. An
      // ordinary renewal that reaches the store after a lifecycle claim was
      // admitted is fenced, and the fence says nothing about the claim now
      // asking, so renew again under it either way.
      // 進行中の更新は、それが送られたときの権限について応答する。ライフサイクル claim の受理後に
      // ストアへ届いた通常の更新はフェンスされるが、そのフェンスは今要求している claim については
      // 何も語らない。よって成否にかかわらず、その claim の下でもう一度更新する。
      const renewAgain = () => this.renewWriter();
      return this.renewPromise.then(renewAgain, renewAgain);
    }
    const grant = this.requireGrant();
    this.renewingAuthority = this.lifecycleAuthority
      ? { ...this.lifecycleAuthority }
      : undefined;
    const renewal = (async () => {
      const renewed = parseWriterGrant(
        await this.json('/writers:renew', 'POST', {
          workspaceId: this.sessionKey.workspaceId,
          writerId: this.writerId,
          writerGeneration: grant.writerGeneration,
          leaseMillis: this.leaseDurationMs,
        }),
      );
      if (renewed.writerGeneration !== grant.writerGeneration) {
        throw corrupt('writer generation changed during renewal.');
      }
      this.grant = {
        ...this.requireGrant(),
        leaseUntil: renewed.leaseUntil,
        wakeDispatch: renewed.wakeDispatch,
        runtimeObservation: renewed.runtimeObservation,
        actionParking: renewed.actionParking,
        backgroundActionParking: renewed.backgroundActionParking,
        wakeActionParking: renewed.wakeActionParking,
        suspensionPlacementRelease: renewed.suspensionPlacementRelease,
      };
      this.scheduleRenewal();
    })();
    const noted = renewal.catch(async (error: unknown) => {
      this.writerRenewalFailures.push(error);
      // A refused renewal currently stops the timer silently; the lease
      // then expires and every later write meets the same shared 409 text.
      // Record the pairing before it is swallowed (review #14522).
      // 拒否された更新は現状タイマーを黙って止める。するとリースが失効し、以後のすべての書き込みが
      // 同じ共通の 409 テキストに当たる。握りつぶされる前に対応情報を記録しておく（review #14522）。
      await this.annotateWriterRefusal(error);
      throw error;
    });
    this.renewPromise = noted.finally(() => {
      this.renewPromise = undefined;
    });
    return this.renewPromise;
  }

  // Review #14522 discriminator: when the store refuses a writer operation
  // with the shared writer-conflict text, record which grant this writer
  // presented and the store-head generation/revision/state verdict at the
  // same instant, sanitized (writer id is the boot id; never a token). The
  // pair separates a grant the wake never re-acquired from a grant the
  // store already judges superseded or unleased.
  // review #14522 の判別用: ストアが共通のライター競合テキストでライター操作を拒否したとき、
  // このライターが提示した許可と、同時点のストアヘッドの世代/revision/状態を、機密を除いて記録する
  // （writer id はブート ID で、トークンは決して記録しない）。この組により「起床時に再取得しなかった許可」と
  // 「ストアが既に置き換え済み・リース無しと判断している許可」を区別できる。
  private async annotateWriterRefusal(error: unknown): Promise<void> {
    if (
      !(error instanceof ManagedSessionStoreHttpError) ||
      error.status !== 409
    )
      return;
    const grant = this.grant;
    const grantView =
      grant === undefined
        ? 'grant=absent'
        : `grantGeneration=${grant.writerGeneration} grantRevision=${grant.journalRevision} grantCommitted=${grant.committedSequence}`;
    let headView: string;
    try {
      const head = parseRestoreHead(
        await this.json(
          `/restore?workspaceId=${encodeURIComponent(this.sessionKey.workspaceId)}`,
          'GET',
        ),
      );
      headView = `headGeneration=${head.writerGeneration} headRevision=${head.journalRevision} headCommitted=${head.committedSequence} state=${head.state}`;
    } catch (probe) {
      headView = `headProbeFailed(${
        probe instanceof Error ? probe.message : String(probe)
      })`;
    }
    const detail = `writerId=${this.writerId} ${grantView} ${headView}`;
    error.writerRefusalContext = detail;
    debugLogger.debug(
      `Managed Session Store writer refused: session=${this.sessionKey.sessionId} ${detail}`,
    );
  }

  // 【補足】次回のリース自動更新を setTimeout で予約する（キープアライブ）。通常はリース期間の半分後、
  // 再試行時は 1 秒後（ただしリース期限の 500ms 前を超えず、最短 250ms）。一時的な失敗（通信・5xx）なら
  // 再試行を予約し、それ以外の失敗ではタイマーを止めたままにする（リースは自然に失効する）。
  // unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
  private scheduleRenewal(retrying = false): void {
    this.stopRenewal();
    if (
      this.renewalStopped ||
      this.sealed ||
      this.locallyStopped ||
      this.retirementJoin ||
      this.grant === undefined ||
      this.grant.leaseUntil <= Date.now()
    )
      return;
    const delay = Math.max(
      250,
      Math.min(
        retrying ? 1000 : Math.floor(this.leaseDurationMs / 2),
        this.grant.leaseUntil - Date.now() - 500,
      ),
    );
    this.renewTimer = setTimeout(() => {
      void this.renewWriter().catch((error: unknown) => {
        if (
          error instanceof ManagedSessionStoreTransportError ||
          (error instanceof ManagedSessionStoreHttpError &&
            [500, 502, 503, 504].includes(error.status))
        ) {
          this.scheduleRenewal(true);
        }
      });
    }, delay);
    this.renewTimer.unref();
  }

  private stopRenewal(): void {
    if (this.renewTimer !== undefined) clearTimeout(this.renewTimer);
    this.renewTimer = undefined;
  }

  private requireHeadMatchesGrant(head: RestoreHead): void {
    const grant = this.requireGrant();
    if (
      head.state !== 'ACTIVE' ||
      head.writerGeneration !== grant.writerGeneration ||
      head.recoveryStatus !== 'READY' ||
      head.compactedThroughRevision !== 0
    ) {
      throw corrupt('restore head is not readable by this writer.');
    }
    // A head below this writer's committed position is a server-side
    // regression; re-baselining onto it would silently forget our own
    // commits, so only an equal-or-ahead head may replace the grant.
    // このライターのコミット済み位置より後ろのヘッドはサーバー側の巻き戻り（regression）である。
    // それを基準に取り直すと自分のコミットを黙って忘れてしまうので、許可を置き換えてよいのは
    // 同じかそれより進んだヘッドだけ。
    if (
      head.journalRevision < grant.journalRevision ||
      head.committedSequence < grant.committedSequence
    ) {
      throw corrupt(
        `restore head regressed below this writer's committed position (head ${head.journalRevision}/${head.committedSequence} < grant ${grant.journalRevision}/${grant.committedSequence}).`,
      );
    }
  }

  private requireGrant(): WriterGrant {
    if (this.grant === undefined || this.sealed || this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is not active.',
      );
    }
    return this.grant;
  }

  // 【補足】JSON を返すストア API 呼び出しの共通ヘルパー。GET と /writers:renew は冪等なので
  // 一時的失敗時の再試行を許可する（retryable = true）。応答本文の読み取り失敗は TransportError、
  // JSON 構文エラーは破損エラーに変換する。
  private async json(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    contentionDeadline?: number,
  ): Promise<unknown> {
    return this.withRetry(
      method === 'GET' || path === '/writers:renew',
      method,
      path,
      async (timeoutMs) => {
        const response = await this.request(path, method, body, timeoutMs);
        try {
          return (await response.json()) as unknown;
        } catch (error) {
          if (
            error instanceof TypeError ||
            (error instanceof DOMException &&
              ['AbortError', 'TimeoutError'].includes(error.name))
          ) {
            throw new ManagedSessionStoreTransportError(
              `Managed Session Store response failed: ${error.message}.`,
            );
          }
          throw corrupt(
            `Managed Session Store returned invalid JSON: ${error instanceof Error ? error.message : String(error)}.`,
          );
        }
      },
      contentionDeadline,
    );
  }

  /**
   * Reads are idempotent and the lease renewal is fenced by generation, so
   * a dropped connection or a transient 5xx there — at any point of the
   * exchange, body streaming included — must not masquerade as missing
   * history on a cold restore. Those calls retry the whole exchange twice
   * with a short jittered backoff, all inside one `requestTimeoutMs`
   * budget, so a wedged endpoint blocks no longer than before. Commits are
   * not retried here for transport failures; their callers handle that
   * outcome themselves. A bounded `tenant_guard_contended` refusal is the
   * exception: the store rolled the transaction back before writing
   * anything, so it is a definite non-commit and is retried on any route,
   * commits included, until the call's budget (or the caller's shared
   * contention deadline) is spent. A terminal failure names the endpoint
   * and, once a retry actually ran, the attempt count.
   *
   * 日本語
   * 読み取りは冪等で、リース更新は世代によってフェンスされている。よってそれらで接続断や一時的な 5xx が
   * （本文のストリーミング中を含め、やり取りのどの時点でも）起きても、コールドリストア時に「履歴が無い」
   * かのように見えてはならない。そうした呼び出しは、短いジッター付きバックオフでやり取り全体を 2 回まで
   * 再試行し、それらはすべて 1 つの `requestTimeoutMs` 予算内で行うので、固まったエンドポイントが
   * 以前より長くブロックすることはない。コミットは通信障害に対してここでは再試行しない。その結果は
   * 呼び出し元が自分で処理する。例外は上限付きの `tenant_guard_contended` 拒否: ストアは何も書く前に
   * トランザクションをロールバックしているので確定的な非コミットであり、コミットを含むどのルートでも、
   * 呼び出しの予算（または呼び出し元の共有競合期限）を使い切るまで再試行する。終端の失敗では
   * エンドポイント名と、実際に再試行した場合はその試行回数をメッセージに含める。
   * 【補足】ジェネリクス `<T>` で、run コールバックの戻り値型をそのまま返す（Java の <T> T method() と同様）。
   */
  private async withRetry<T>(
    retryable: boolean,
    method: 'GET' | 'POST',
    path: string,
    run: (timeoutMs: number) => Promise<T>,
    contentionDeadline?: number,
  ): Promise<T> {
    const deadline = Date.now() + this.requestTimeoutMs;
    // A caller that retries this helper itself passes one contention
    // deadline for all of its calls, so their guard retries share a single
    // budget instead of each restarting a fresh requestTimeoutMs (#13800).
    // このヘルパー自体を再試行する呼び出し元は、全呼び出しに共通の競合期限を 1 つ渡す。これにより
    // それらのガード再試行は単一の予算を共有し、各呼び出しが新たに requestTimeoutMs を始め直さない（#13800）。
    const guardDeadline = Math.min(deadline, contentionDeadline ?? deadline);
    let attempt = 0;
    // Guard retries are counted apart so they never spend the transient
    // path's three-attempt allowance.
    // ガード再試行は別に数え、一時的失敗用の 3 回の試行枠を消費しないようにする。
    let guardRetries = 0;
    // The latest contention refusal seen: when the shared deadline
    // aborts a later attempt instead of the store answering again, the
    // terminal throw keeps the guard's own name instead of renaming it
    // a transport failure (#13800 R1-7).
    // 直近に見た競合拒否: ストアが再応答する前に共有期限が後続の試行を中断した場合でも、
    // 終端の例外は通信障害と名前を変えずにガード自身の名前を保つ（#13800 R1-7）。
    let contendedRefusal: ManagedSessionStoreHttpError | undefined;
    for (;;) {
      attempt++;
      try {
        // Guard retries run inside the caller's shared contention deadline:
        // a slower guard answer aborts there rather than each retry
        // restarting the full requestTimeoutMs (#13800 P2). A call's first
        // attempt keeps its own budget, so a restart the caller earned after
        // a non-contention failure is not issued already expired (#13800
        // R2-2).
        // ガード再試行は呼び出し元の共有競合期限の内側で行う: ガードの応答が遅ければそこで中断し、
        // 再試行ごとに requestTimeoutMs 全体を始め直さない（#13800 P2）。呼び出しの最初の試行は
        // 自分の予算を保つので、競合以外の失敗の後に呼び出し元が得た再開が、最初から期限切れの
        // 状態で発行されることはない（#13800 R2-2）。
        const attemptDeadline = guardRetries > 0 ? guardDeadline : deadline;
        return await run(Math.max(1, attemptDeadline - Date.now()));
      } catch (error) {
        // A bounded tenant-guard wait is a definite non-commit: the store
        // rolled the transaction back before writing anything. Keep retrying
        // it — on any route — for the rest of this request budget instead of
        // spending the three-attempt cap in ~15 s and latching the Session's
        // writes behind a contention window it could have outlasted (#13800).
        // 上限付きのテナントガード待ちは確定的な非コミット: ストアは何も書く前にトランザクションを
        // ロールバックしている。3 回の試行枠を約 15 秒で使い切り、やり過ごせたはずの競合期間の裏で
        // セッションの書き込みをラッチしてしまうのではなく、このリクエスト予算の残りの間、
        // どのルートでも再試行を続ける（#13800）。
        const contended =
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 503 &&
          error.remoteCode === 'tenant_guard_contended';
        if (contended) contendedRefusal = error;
        if (contended && guardDeadline - Date.now() > 250) {
          debugLogger.debug(
            `Managed Session Store ${method} ${path} attempt ${attempt} found the tenant guard contended; retrying.`,
          );
          guardRetries++;
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        const transient =
          error instanceof ManagedSessionStoreTransportError ||
          (error instanceof ManagedSessionStoreHttpError &&
            [500, 502, 503, 504].includes(error.status));
        // Past its window a contended guard is terminal: a transient retry
        // there would only time out and rename it a transport failure.
        // 期間を過ぎた競合ガードは終端扱い: そこで一時的失敗として再試行しても、タイムアウトして
        // 通信障害と名前が変わるだけである。
        if (
          !retryable ||
          !transient ||
          contended ||
          attempt - guardRetries >= 3 ||
          Date.now() >= deadline
        ) {
          if (
            contendedRefusal !== undefined &&
            guardDeadline - Date.now() <= 250
          ) {
            throw new ManagedSessionStoreHttpError(
              contendedRefusal.status,
              contendedRefusal.remoteCode,
              attempt > 1
                ? `Managed Session Store ${method} ${path} failed after ${attempt} attempts: ${contendedRefusal.message}`
                : `Managed Session Store ${method} ${path} failed: ${contendedRefusal.message}`,
              // Report upward whether guard retries actually consumed
              // the shared budget (#13800 R2-2): a first attempt that
              // only collided with the near-deadline instant did not
              // spend it, and the caller's restart stays allowed.
              // ガード再試行が実際に共有予算を消費したかどうかを上位へ報告する（#13800 R2-2）:
              // 期限直前の瞬間に衝突しただけの最初の試行は予算を使っておらず、呼び出し元の再開は許可されたまま。
              guardRetries > 0 || undefined,
              contendedRefusal.details,
              contendedRefusal.route,
            );
          }
          if (transient) {
            const detail =
              attempt > 1
                ? `Managed Session Store ${method} ${path} failed after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`
                : `Managed Session Store ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`;
            if (error instanceof ManagedSessionStoreHttpError)
              throw new ManagedSessionStoreHttpError(
                error.status,
                error.remoteCode,
                detail,
                undefined,
                error.details,
                error.route,
              );
            if (error instanceof ManagedSessionStoreTransportError)
              throw new ManagedSessionStoreTransportError(detail);
          }
          throw error;
        }
        debugLogger.debug(
          `Managed Session Store ${method} ${path} attempt ${attempt} failed (${error instanceof Error ? error.message : String(error)}); retrying.`,
        );
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            200 * (attempt - guardRetries) + Math.floor(Math.random() * 100),
          ),
        );
      }
    }
  }

  // 【補足】ストアへの HTTP リクエストを 1 回送る最下層の処理。テナント ID・ライタートークン・
  // （あれば）ライフサイクル権限をヘッダーに付け、AbortSignal.timeout() でタイムアウトさせる。
  // fetch 自体の失敗は TransportError、非 2xx は HttpError に変換する。キャッシュ禁止（no-store）
  // ヘッダーが無い応答は破損扱いにする（【推測】途中のプロキシ等にキャッシュされた古い応答を信用しないため）。
  private async request(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    timeoutMs = this.requestTimeoutMs,
    accept = 'application/json',
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<Response> {
    if (this.ownershipRelease && path !== '/writers:release-ownership')
      throw corrupt('ownership release has fenced this writer.');
    if (this.locallyStopped) {
      throw new ManagedSessionRecordError(
        'the HTTP Managed Session writer is locally stopped.',
      );
    }
    let response: Response;
    try {
      response = await this.fetchFn(`${this.sessionUrl()}${path}`, {
        method,
        redirect: 'error',
        headers: {
          Accept: accept,
          [HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader]:
            this.sessionKey.tenantId,
          [HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader]:
            this.writerToken,
          ...(this.lifecycleAuthority
            ? {
                'X-Qwen-Lifecycle-Operation-Id':
                  this.lifecycleAuthority.operationId,
                'X-Qwen-Lifecycle-Claim-Generation': String(
                  this.lifecycleAuthority.claimGeneration,
                ),
              }
            : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(extraHeaders ?? {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ManagedSessionStoreTransportError(
        `Managed Session Store request failed: ${error instanceof Error ? error.message : String(error)}.`,
      );
    }
    if (!response.ok) {
      const error = await readHttpError(response);
      // Record the refusing route alongside the code (review #14522): the
      // public message is shared across server predicates, so the route
      // must travel in its own field, not the printable text.
      // 拒否したルートをコードと一緒に記録する（review #14522）: 公開メッセージは複数のサーバー側判定で
      // 共通なので、ルートは表示用テキストではなく専用フィールドで運ぶ必要がある。
      throw new ManagedSessionStoreHttpError(
        response.status,
        error.code,
        error.message,
        undefined,
        error.details,
        `${method} ${path}`,
      );
    }
    if (response.headers.get('Cache-Control') !== 'no-store') {
      throw corrupt(
        'Managed Session Store response is missing Cache-Control: no-store.',
      );
    }
    return response;
  }

  private sessionUrl(): string {
    return `${this.baseUrl}/internal/managed-session-store/v1/sessions/${encodeURIComponent(this.sessionKey.sessionId)}`;
  }
}

// 【補足】1 トランザクション分のレコード配列から TransactionDescriptor を作る（検証込み）。
// 2 種類の形がある:
//   - ジェネシス（セッション作成）: [実行エンジンレコード, マネージドヘッダー] の 2 件。operation は 'session.create'。
//   - 通常: [イベント..., コミットマーカー]。イベントからアクティベーションエポックの変化や
//     最新チェックポイントを拾い、マーカーから通番・ダイジェストを取り出す。
// 呼び出し元: commitBody()（送信前）、readJournal()/readOnlyManagedSessionSnapshot()（保存済みの検証）。
// export されており、packages/cli/src/serve/workspace-recovery-session.ts や hosted-side-query.ts からも使われる。
export function describeTransaction(
  records: readonly unknown[],
  bytes: Buffer,
  currentActivationEpoch: number,
  expectedSessionKey: ManagedSessionKey,
): TransactionDescriptor {
  const possibleHeader =
    records.length === 2
      ? envelope(records[1], 'possible genesis header record')
      : undefined;
  if (possibleHeader?.['subtype'] === MANAGED_SESSION_HEADER_SUBTYPE) {
    const first = envelope(records[0], 'genesis engine record');
    if (first['subtype'] !== 'session_execution_engine') {
      throw new ManagedSessionRecordError(
        'the genesis transaction must contain the engine and Managed header.',
      );
    }
    const header = parseManagedSessionHeader(possibleHeader['managedSession']);
    if (
      !managedSessionKeysEqual(header.sessionKey, expectedSessionKey) ||
      first['sessionId'] !== expectedSessionKey.sessionId ||
      possibleHeader['sessionId'] !== expectedSessionKey.sessionId
    ) {
      throw new ManagedSessionRecordError(
        'the genesis transaction belongs to a different session.',
      );
    }
    const digest = sha256(bytes);
    return {
      transactionId: `session.create:${header.sessionKey.sessionId}`,
      operation: 'session.create',
      commandId: `session.create:${header.sessionKey.sessionId}`,
      contentDigest: digest,
      firstSequence: 0,
      lastSequence: 0,
      eventCount: 0,
      eventsDigest: null,
      previousCommitDigest: null,
      commitDigest: null,
      activationEpoch: currentActivationEpoch,
      latestCheckpointResourceId: null,
      refs: dedupeRefs([
        header.definitionRef,
        header.rootSnapshotRef,
        ...(header.baseTranscriptProof === undefined
          ? []
          : [header.baseTranscriptProof]),
      ]),
    };
  }
  if (records.length < 2) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must include events and a commit marker.',
    );
  }
  const eventRecords = records.slice(0, -1).map((record, index) => {
    const parsed = envelope(record, `event record ${index + 1}`);
    if (parsed['subtype'] !== MANAGED_SESSION_EVENT_SUBTYPE) {
      throw new ManagedSessionRecordError(
        'a Managed Session transaction contains a non-event record.',
      );
    }
    const event = parseManagedSessionEvent(parsed['managedSession']);
    if (
      !managedSessionKeysEqual(event.sessionKey, expectedSessionKey) ||
      parsed['sessionId'] !== expectedSessionKey.sessionId
    ) {
      throw new ManagedSessionRecordError(
        'the event transaction belongs to a different session.',
      );
    }
    return event;
  });
  const markerRecord = envelope(records[records.length - 1], 'commit record');
  if (markerRecord['subtype'] !== MANAGED_SESSION_COMMIT_SUBTYPE) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must end with a commit marker.',
    );
  }
  if (markerRecord['sessionId'] !== expectedSessionKey.sessionId) {
    throw new ManagedSessionRecordError(
      'the commit marker belongs to a different session.',
    );
  }
  const marker = parseManagedSessionCommitMarker(
    markerRecord['managedSession'],
  );
  let activationEpoch = currentActivationEpoch;
  let latestCheckpointResourceId: string | null = null;
  for (const event of eventRecords) {
    if (event.kind === 'activation.changed') {
      activationEpoch = event.payload['epoch'] as number;
    }
    if (event.kind === 'checkpoint.committed') {
      const ref = assertManagedSessionDurableRef(
        event.payload['stateRef'],
        'checkpoint state',
      );
      if (ref.kind === 'managed-checkpoint') {
        latestCheckpointResourceId = ref.resourceId;
      }
    }
  }
  return {
    transactionId: marker.transactionId,
    operation: marker.operation,
    commandId: marker.commandId,
    contentDigest: marker.contentDigest,
    firstSequence: marker.firstSequence,
    lastSequence: marker.lastSequence,
    eventCount: marker.eventCount,
    eventsDigest: marker.eventsDigest,
    previousCommitDigest: marker.previousCommitDigest,
    commitDigest: managedToolDigest(
      marker,
      MANAGED_SESSION_LIMITS.maxCommitMarkerBytes,
    ),
    activationEpoch,
    latestCheckpointResourceId,
    refs: dedupeRefs(
      eventRecords.flatMap((event) => managedSessionEventRefs(event)),
    ),
  };
}

// 【補足】リソース参照を resourceId で重複排除する。同じ ID でメタデータが異なれば例外（requireSameRef）。
function dedupeRefs(
  found: Iterable<ManagedSessionDurableRef>,
): ManagedSessionDurableRef[] {
  const refs = new Map<string, ManagedSessionDurableRef>();
  for (const ref of found) {
    const existing = refs.get(ref.resourceId);
    if (existing !== undefined) requireSameRef(existing, ref);
    else refs.set(ref.resourceId, ref);
  }
  return [...refs.values()];
}

// 【補足】任意の JSON 値を（再帰の代わりにスタック pending を使って）深さ優先で走査し、
// resourceId/kind/schemaVersion/byteLength/digest の 5 項目を持つオブジェクトをリソース参照として集める。
// 参照オブジェクトの内側はそれ以上辿らない。
function collectRefs(records: readonly unknown[]): ManagedSessionDurableRef[] {
  const refs = new Map<string, ManagedSessionDurableRef>();
  const pending: unknown[] = [...records];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    if (
      Object.hasOwn(record, 'resourceId') &&
      Object.hasOwn(record, 'kind') &&
      Object.hasOwn(record, 'schemaVersion') &&
      Object.hasOwn(record, 'byteLength') &&
      Object.hasOwn(record, 'digest')
    ) {
      const ref = assertManagedSessionDurableRef(
        record as ManagedSessionJsonValue,
        'resource ref',
      );
      const existing = refs.get(ref.resourceId);
      if (existing !== undefined) requireSameRef(existing, ref);
      else refs.set(ref.resourceId, ref);
      continue;
    }
    pending.push(...Object.values(record));
  }
  return [...refs.values()];
}

// 【補足】encodeRecords: レコード配列を JSONL（1 行 1 JSON、末尾改行あり）のバイト列にする（上限チェック付き）。
// decodeRecords はその逆。envelope は JSON 往復で値を正規化し、サイズ上限内のオブジェクトであることを確認する。
function encodeRecords(records: readonly unknown[]): Buffer {
  if (records.length < 1) {
    throw new ManagedSessionRecordError(
      'a Managed Session transaction must contain records.',
    );
  }
  const bytes = Buffer.from(
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  if (bytes.byteLength > MANAGED_SESSION_LIMITS.maxTransactionBytes) {
    throw new ManagedSessionRecordError(
      `transaction exceeds ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes.`,
    );
  }
  return bytes;
}

function decodeRecords(bytes: Buffer): unknown[] {
  const text = bytes.toString('utf8');
  if (!text.endsWith('\n')) throw corrupt('transaction is not complete JSONL.');
  return text
    .slice(0, -1)
    .split('\n')
    .map((line) =>
      parseManagedSessionRecordJson(line, MANAGED_SESSION_LIMITS.maxEventBytes),
    );
}

function envelope(value: unknown, label: string): Record<string, unknown> {
  const parsed = parseManagedSessionRecordJson(
    JSON.stringify(value),
    MANAGED_SESSION_LIMITS.maxEventBytes,
  );
  return asRecord(parsed, label);
}

// 【補足】ストアに保存済みのトランザクション 1 件（ワイヤ形式）。recordBytesBase64 が JSONL 本体で、
// それ以外は記述子と同じメタデータ。parseStoredTransaction() で検証付きで生成し、
// requireStoredTransactionMatches() で本体から再計算した記述子と一致するか確認する。
export interface StoredTransaction {
  readonly journalRevision: number;
  readonly transactionId: string;
  readonly operation: string;
  readonly commandId: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string | null;
  readonly previousCommitDigest: string | null;
  readonly commitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly recordBytesBase64: string;
  readonly byteLength: number;
  readonly recordDigest: string;
}

export function parseStoredTransaction(value: unknown): StoredTransaction {
  const record = asRecord(value, 'stored transaction');
  if (string(record['recordEncoding'], 'recordEncoding') !== 'identity') {
    throw corrupt('stored transaction encoding is not supported.');
  }
  return {
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    transactionId: string(record['transactionId'], 'transactionId'),
    operation: string(record['operation'], 'operation'),
    commandId: string(record['commandId'], 'commandId'),
    contentDigest: digest(record['contentDigest'], 'contentDigest'),
    firstSequence: safeCounter(record['firstSequence'], 'firstSequence'),
    lastSequence: safeCounter(record['lastSequence'], 'lastSequence'),
    eventCount: safeCounter(record['eventCount'], 'eventCount'),
    eventsDigest: nullableDigest(record['eventsDigest'], 'eventsDigest'),
    previousCommitDigest: nullableDigest(
      record['previousCommitDigest'],
      'previousCommitDigest',
    ),
    commitDigest: nullableDigest(record['commitDigest'], 'commitDigest'),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
    latestCheckpointResourceId: nullableString(
      record['latestCheckpointResourceId'],
      'latestCheckpointResourceId',
    ),
    recordBytesBase64: string(record['recordBytesBase64'], 'recordBytesBase64'),
    byteLength: safeCounter(record['byteLength'], 'byteLength'),
    recordDigest: digest(record['recordDigest'], 'recordDigest'),
  };
}

export function requireStoredTransactionMatches(
  stored: StoredTransaction,
  descriptor: TransactionDescriptor,
): void {
  if (
    stored.transactionId !== descriptor.transactionId ||
    stored.operation !== descriptor.operation ||
    stored.commandId !== descriptor.commandId ||
    stored.contentDigest !== descriptor.contentDigest ||
    stored.firstSequence !== descriptor.firstSequence ||
    stored.lastSequence !== descriptor.lastSequence ||
    stored.eventCount !== descriptor.eventCount ||
    stored.eventsDigest !== descriptor.eventsDigest ||
    stored.previousCommitDigest !== descriptor.previousCommitDigest ||
    stored.commitDigest !== descriptor.commitDigest ||
    stored.activationEpoch !== descriptor.activationEpoch ||
    stored.latestCheckpointResourceId !== descriptor.latestCheckpointResourceId
  ) {
    throw corrupt('stored transaction metadata does not match its records.');
  }
}

// 【補足】parseWriterGrant / parseRestoreHead / parseActivationLease: ストア応答（unknown）を検証しながら
// 型付きオブジェクトに変換する。機能フラグは厳密に true のときだけ有効（未知・欠落は false）。
function parseWriterGrant(value: unknown): WriterGrant {
  const record = asRecord(value, 'writer grant');
  return {
    activationLeaseRenewal: record['activationLeaseRenewal'] === true,
    wakeDispatch: record['wakeDispatch'] === true,
    runtimeObservation: record['runtimeObservation'] === true,
    actionParking: record['actionParking'] === true,
    backgroundActionParking: record['backgroundActionParking'] === true,
    wakeActionParking: record['wakeActionParking'] === true,
    suspensionPlacementRelease: record['suspensionPlacementRelease'] === true,
    ...(record['activationLease'] == null
      ? {}
      : { activationLease: parseActivationLease(record['activationLease']) }),
    writerGeneration: safeCounter(
      record['writerGeneration'],
      'writerGeneration',
    ),
    leaseUntil: safeCounter(record['leaseUntil'], 'leaseUntil'),
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    committedSequence: safeCounter(
      record['committedSequence'],
      'committedSequence',
    ),
    lastCommitDigest: nullableDigest(
      record['lastCommitDigest'],
      'lastCommitDigest',
    ),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
  };
}

function parseRestoreHead(value: unknown): RestoreHead {
  const record = asRecord(value, 'restore head');
  return {
    ...(record['activationLease'] == null
      ? {}
      : { activationLease: parseActivationLease(record['activationLease']) }),
    state: string(record['state'], 'state'),
    writerGeneration: safeCounter(
      record['writerGeneration'],
      'writerGeneration',
    ),
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    committedSequence: safeCounter(
      record['committedSequence'],
      'committedSequence',
    ),
    lastCommitDigest: nullableDigest(
      record['lastCommitDigest'],
      'lastCommitDigest',
    ),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
    latestCheckpointResourceId: nullableString(
      record['latestCheckpointResourceId'],
      'latestCheckpointResourceId',
    ),
    compactedThroughRevision: safeCounter(
      record['compactedThroughRevision'],
      'compactedThroughRevision',
    ),
    recoveryStatus: string(record['recoveryStatus'], 'recoveryStatus'),
    recoveryDetailCode: nullableString(
      record['recoveryDetailCode'],
      'recoveryDetailCode',
    ),
  };
}

function parseActivationLease(value: unknown): ManagedSessionActivationLease {
  const lease = asRecord(value, 'activation lease');
  return {
    activationId: assertManagedSessionStableId(
      string(lease['activationId'], 'activationId'),
      'activationId',
    ),
    epoch: safeCounter(lease['epoch'], 'activation epoch'),
    renewalSeq: safeCounter(lease['renewalSeq'], 'activation renewalSeq'),
    expiresAt: safeCounter(lease['expiresAt'], 'activation expiresAt'),
  };
}

// 【補足】ストアが持つ最新のアクティベーションリース（更新番号・期限）を、ジャーナルのスキャン結果に
// 上書き反映する。ジャーナル上のアクティベーションと ID・エポックが一致し、値が後退していないことが条件。
function applyActivationLease(
  scan: ManagedSessionJournalScan,
  lease?: ManagedSessionActivationLease,
): ManagedSessionJournalScan {
  if (!lease) return scan;
  const activation = scan.activation;
  if (
    !activation ||
    activation.phase !== 'active' ||
    activation.activationId !== lease.activationId ||
    activation.epoch !== lease.epoch ||
    lease.renewalSeq < activation.renewalSeq ||
    lease.expiresAt < activation.expiresAt
  )
    throw corrupt('activation lease conflicts with the journal.');
  return { ...scan, activation: { ...activation, ...lease } };
}

/**
 * Every ref a committed resource closes over transitively. Exported so the
 * envelope-closure invariant (a `managed-input` carrying attachment refs)
 * has a directly testable seam.
 *
 * 日本語
 * コミット済みリソースが推移的に閉包として含むすべての参照。エンベロープ閉包の不変条件
 * （添付参照を運ぶ `managed-input`）を直接テストできる継ぎ目（seam）とするため export している。
 * 【補足】リソース種別ごとに本文の形式が異なるので、種別で分岐して本文を解析し、中に含まれる子リソース参照を返す。
 * 子を持たない種別は空配列。コミット時のクロージャ計算・スナップショット検証の両方で使われる。
 */
export function collectNestedResourceRefs(
  ref: ManagedSessionDurableRef,
  bytes: Buffer,
): ManagedSessionDurableRef[] {
  if (ref.kind === MANAGED_MESSAGE_CHUNKS_KIND) {
    return managedMessageChunkParts(ref.kind, bytes);
  }
  if (ref.kind === 'managed-tool-outcome-chunks') {
    const manifest = asRecord(
      JSON.parse(bytes.toString('utf8')),
      'outcome chunks',
    );
    if (Object.keys(manifest).length !== 1 || !('parts' in manifest)) {
      throw corrupt('outcome chunk manifest fields conflict.');
    }
    const parts = asArray(manifest['parts'], 'outcome parts');
    if (parts.length < 2 || parts.length > 69) {
      throw corrupt('outcome chunk count exceeds its bounds.');
    }
    return parts.map((part) => {
      const checked = assertManagedSessionDurableRef(
        part as ManagedSessionJsonValue,
        'outcome chunk part',
      );
      if (checked.kind !== 'managed-tool-outcome-part') {
        throw corrupt('outcome chunks must reference outcome parts.');
      }
      return checked;
    });
  }
  if (ref.kind === CHECKPOINT_HISTORY_KIND)
    return collectRefs([checkpointHistoryPage(bytes)]);
  if (ref.kind === 'managed-checkpoint') {
    if (isPagedHarnessCheckpoint(bytes))
      return collectRefs([checkpointStorageBody(bytes)]);
    const parsed = tryParseHarnessCheckpointV1(bytes);
    return parsed.ok ? collectRefs([parsed.checkpoint]) : [];
  }
  if (ref.kind === 'managed-file_history') {
    const record = asRecord(
      parseManagedSessionRecordJson(
        bytes.toString('utf8'),
        MANAGED_SESSION_LIMITS.maxEventBytes,
      ),
      'file history',
    );
    // Only `preparation` is walked: a bind/result record's previousRecordRef
    // belongs to its original journal transaction, while a prepared record
    // re-admits its predecessor through preparation.intentRef, which SQL's
    // activation proof reads from this transaction.
    // 走査するのは `preparation` だけ: bind/result レコードの previousRecordRef は元のジャーナル
    // トランザクションに属する。一方、準備済みレコードは preparation.intentRef を通じて前任を再受理し、
    // SQL 側のアクティベーション証明はそれをこのトランザクションから読む。
    return record['schemaVersion'] === 2 &&
      [
        'csi-files-retirement/1',
        'csi-files-retirement/2',
        'csi-files-retirement/3',
      ].includes(String(record['profile']))
      ? collectRefs([record['preparation']])
      : [];
  }
  if (HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind)) {
    return hostedRecoveryReferences(
      parseHostedRecoveryResource(bytes, undefined, ref.kind),
    );
  }
  if (ref.kind === MANAGED_TOOL_MEASUREMENTS_KIND) {
    if (ref.schemaVersion !== 1)
      throw corrupt('Unsupported tool measurements version.');
    parseManagedToolMeasurementEvidence(bytes);
    return [];
  }
  if (ref.kind === EXECUTION_DIAGNOSTICS_KIND) {
    if (ref.schemaVersion !== 1)
      throw corrupt('Unsupported execution diagnostics version.');
    parseManagedExecutionEvidence(bytes);
    return [];
  }
  if (MANAGED_MODEL_STATISTICS_RESOURCE_KINDS.has(ref.kind)) {
    if (ref.schemaVersion !== 1)
      throw corrupt('diagnostics resource schema is unsupported.');
    parseManagedStatisticsEnvelope(
      ref.kind,
      parseManagedSessionRecordJson(bytes.toString('utf8'), 64 * 1024),
    );
    return [];
  }
  if (
    EXTENSION_RECORD_KINDS.has(ref.kind) ||
    ref.kind === 'managed-config_install' ||
    ref.kind === 'managed-extension-config-bundle' ||
    ref.kind === 'managed-extension-contributions' ||
    ref.kind === 'managed-definition' ||
    ref.kind === 'managed-action-options' ||
    ref.kind === 'managed-hook-plan' ||
    ref.kind === 'managed-hook-message-chunks'
  ) {
    // A config_install record names its own bundle, root snapshot and the
    // stage/enable acknowledgements (managed-session-resource-references.ts),
    // and its predecessor through previousRecordRef. The commit closes over
    // the record's own edges but not the predecessor chain — re-closing it
    // would grow linearly with the session's config history (R1-2), and a
    // pre-fix predecessor's children were never persisted (R1-1).
    // config_install レコードは、自身のバンドル・ルートスナップショット・stage/enable の確認応答
    // （managed-session-resource-references.ts）と、previousRecordRef による前任を指す。コミットは
    // レコード自身の辺だけを閉包に含め、前任の連鎖は含めない — 連鎖を閉じ直すとセッションの設定履歴に
    // 比例して増え続け（R1-2）、また修正前の前任の子は永続化されていない（R1-1）ため。
    const record = parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    if (ref.kind === 'managed-hook-plan')
      return collectRefs([(record as { messagesRef?: unknown }).messagesRef]);
    if (ref.kind === 'managed-hook-message-chunks')
      return collectRefs((record as { parts: unknown[] }).parts);
    if (ref.kind === 'managed-config_install') {
      // Exclude previousRecordRef: it belongs to the predecessor's own
      // transaction. Re-closing the chain would grow linearly (R1-2); pre-fix
      // records can also name children that were never uploaded (R1-1).
      // previousRecordRef は除外する: それは前任自身のトランザクションに属する。連鎖を閉じ直すと
      // 線形に増え（R1-2）、修正前のレコードは一度もアップロードされていない子を指すこともある（R1-1）。
      // 【補足】`previousRecordRef: _` は分割代入で取り出して捨てる書き方、`...ownEdges` は残りのプロパティ。
      const { previousRecordRef: _, ...ownEdges } = asRecord(
        record,
        'config install record',
      );
      return collectRefs([ownEdges]);
    }
    return collectRefs([record]);
  }
  // A result manifest names its page envelopes: they are Session resources
  // too, staged exactly like the manifest, and a commit that closes over
  // the manifest but not its pages would leave the Artifact's read chain
  // 404ing on the page hop (#13856). A body this parse cannot represent
  // has no pages to close over, exactly like the input branch below.
  // 結果マニフェストはページエンベロープを指す: それらもセッションのリソースで、マニフェストと同様に
  // ステージされる。マニフェストだけを閉包に含めてページを含めないと、Artifact の読み取りチェーンが
  // ページへの移動で 404 になる（#13856）。この解析で表現できない本文には閉包に含めるページが無い
  // （下の input 分岐と同じ扱い）。
  if (ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest) {
    try {
      return collectRefs([parseToolResultManifestBytes(bytes)]);
    } catch {
      return [];
    }
  }
  // An input's envelope embeds what it admits — a channel attachment's ref
  // among them. The commit closes over those bytes exactly like an
  // explicit ref, or a reopened reader finds the envelope but 404s on its
  // attachments (R8 P1). A body this parse cannot represent has no refs
  // to close over by definition.
  // 入力（input）のエンベロープは、受け入れたもの（チャネル添付の参照など）を埋め込んでいる。コミットは
  // それらのバイトを明示的な参照と全く同様に閉包に含める。さもないと、再オープンした読み手は
  // エンベロープは見つけても添付で 404 になる（R8 P1）。この解析で表現できない本文は、定義上
  // 閉包に含める参照を持たない。
  if (ref.kind === 'managed-input') {
    try {
      return collectRefs([
        parseManagedSessionRecordJson(
          bytes.toString('utf8'),
          MANAGED_SESSION_LIMITS.maxEventBytes,
        ),
      ]);
    } catch {
      return [];
    }
  }
  return [];
}

// 【補足】本文の中に他リソースへの参照を含み得る種別か。ステージされていない（永続化済みの）リソースでも、
// これに該当すればコミット時にストアから本文を読んで子参照を辿る（commitResources() 参照）。
function isReferenceContainer(kind: string): boolean {
  return (
    EXTENSION_RECORD_KINDS.has(kind) ||
    HOSTED_RECOVERY_RESOURCE_KINDS.has(kind) ||
    [
      'managed-config_install',
      'managed-extension-config-bundle',
      'managed-extension-contributions',
      'managed-definition',
      'managed-checkpoint',
      CHECKPOINT_HISTORY_KIND,
      'managed-file_history',
      'managed-action-options',
      'managed-hook-plan',
      'managed-hook-message-chunks',
      MANAGED_MESSAGE_CHUNKS_KIND,
      'managed-tool-outcome-chunks',
      // Phase 3b: a draining Harness commits a manifest it never staged in
      // memory, so the closure must walk its pages server-side exactly like
      // the resident staged arm does, or the pages stay unreferenced.
      // フェーズ 3b: ドレイン中のハーネスはメモリ上でステージしていないマニフェストをコミットするので、
      // 常駐中のステージ側と全く同様に、クロージャがサーバー側でそのページを辿らなければならない。
      // さもないとページが参照されないまま残る。
      MANAGED_TOOL_RESULT_KINDS.manifest,
    ].includes(kind)
  );
}

function requireSameRef(
  left: ManagedSessionDurableRef,
  right: ManagedSessionDurableRef,
): void {
  if (
    left.resourceId !== right.resourceId ||
    left.kind !== right.kind ||
    left.schemaVersion !== right.schemaVersion ||
    left.byteLength !== right.byteLength ||
    left.digest !== right.digest
  ) {
    throw new ManagedSessionRecordError(
      `resource ${right.resourceId} was reused with different metadata.`,
    );
  }
}

// 【補足】エラー応答 `{ error: { code, message, ...その他スカラー } }` を解析する。形式が想定外なら
// 汎用コード 'managed_session_store_http_error' にフォールバックする（エラー処理中に例外を増やさない）。
async function readHttpError(response: Response): Promise<{
  code: string;
  message: string;
  details?: Record<string, string | number | boolean>;
}> {
  try {
    const body = asRecord((await response.json()) as unknown, 'error response');
    const error = asRecord(body['error'], 'error');
    const details: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(error))
      if (
        key !== 'code' &&
        key !== 'message' &&
        (typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean')
      )
        details[key] = value;
    return {
      code: string(error['code'], 'error.code'),
      message: string(error['message'], 'error.message'),
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  } catch {
    return {
      code: 'managed_session_store_http_error',
      message: `Managed Session Store returned HTTP ${response.status}.`,
    };
  }
}

// 【補足】公開（publication）ルートの応答 JSON を最大 4 MiB までに制限して読む。
async function readBoundedPublicationJson(
  response: Response,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw corrupt('Publication response has no body.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > 4 * 1024 * 1024)
        throw corrupt('Publication response exceeds its byte limit.');
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// 【補足】以下は unknown 型の値を検証しつつ具体的な型へ絞り込む小さなヘルパー群（asRecord, asArray, string,
// safeCounter, digest, decodeBase64 など）。不正値はすべて corrupt()（"Managed Session Store: ..." という
// ManagedSessionRecordError）として扱い、サーバー応答を一切信用しない方針を一貫させている。
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw corrupt(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw corrupt(`${label} must be an array.`);
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw corrupt(`${label} must be a non-empty string.`);
  }
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : string(value, label);
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw corrupt(`${label} must be boolean.`);
  return value;
}

function safeCounter(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw corrupt(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  const result = string(value, label);
  if (!/^[0-9a-f]{64}$/.test(result)) {
    throw corrupt(`${label} must be a lowercase SHA-256 digest.`);
  }
  return result;
}

function nullableDigest(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : digest(value, label);
}

function decodeBase64(value: string, label: string): Buffer {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  ) {
    throw corrupt(`${label} must be canonical Base64.`);
  }
  return Buffer.from(value, 'base64');
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function corrupt(message: string): ManagedSessionRecordError {
  return new ManagedSessionRecordError(`Managed Session Store: ${message}`);
}
