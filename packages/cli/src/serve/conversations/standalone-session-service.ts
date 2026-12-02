/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「standalone セッション」（特定プロジェクトに属さない
// Live 会話。Conversations ルート直下の専用ディレクトリ conversation-<hash> を作業ディレクトリとする）の
// 作成・取得・一覧・復元（load/resume）・名前変更・エクスポート・アーカイブ・削除を一手に担うサービス層。
// - 生成: packages/cli/src/serve/server.ts（new StandaloneSessionService({...})）。
// - 主な呼び出し元: packages/cli/src/serve/routes/standalone-sessions.ts（/standalone/sessions 系 HTTP ルート）、
//   packages/cli/src/serve/live/live-task-service.ts（Live Voice のタスクツール create_thread での createWithInitialPrompt 等）、
//   packages/cli/src/serve/create-sub-session.ts（子セッション作成）、routes/session.ts / acp-http/dispatch.ts（互換経路）。
// - 下位層: ACP ブリッジ（runtime.bridge = ACP 子プロセスを管理する @qwen-code/acp-bridge）、
//   ConversationWorkspace（conversation-workspace.ts: ディレクトリの同一性検証）、
//   StandaloneDeletionJournal（standalone-deletion-journal.ts: 削除のクラッシュ回復用ジャーナル）、
//   SessionArchiveCoordinator（server/session-archive.ts: セッション ID 単位の共有/排他ロック）。
// 設計上の要点: 「安全に完了 or ロールバックできない」状況では runtime を終端隔離（terminal quarantine）して
// 以後の作成を止める（fail closed）。ディスク上の状態とメモリ上の状態のずれを常に疑い、再検証を多用する。

import {
  applySessionStartupConfig,
  isSessionStartupConfigError,
  parseSessionStartupConfig,
  type SessionStartupConfig,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import { randomUUID } from 'node:crypto';
import {
  CdWhilePromptActiveError,
  RequestedSessionIdRejectedError,
  SessionArchivingError,
  SessionNotFoundError,
  StandaloneSessionSpawnError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeConversationDirectoryExpectation,
  BridgeRestoredSession,
  BridgeRestoreSessionRequest,
  BridgeSession,
  BridgeSessionSummary,
  BridgeStandaloneRestoreSessionRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  type ServeWorkspaceProvidersStatus,
} from '@qwen-code/acp-bridge/status';
import {
  isScheduledTaskRunSource,
  STANDALONE_SESSION_SOURCE_TYPE,
} from '@qwen-code/acp-bridge/sessionSource';
import {
  createDebugLogger,
  readSessionPrs,
  SessionIdCaseConflictError,
  SessionStorageEntryError,
  SessionTranscriptDurabilityError,
  SessionTranscriptChangedError,
  SessionWriterError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
  type ApprovalMode,
  type SessionArchiveState,
  type SessionListItem,
  type SessionService,
  type SessionWriterErrorKind,
  type SessionWriterLease,
} from '@qwen-code/qwen-code-core';
import {
  AcpChildCapacityExceededError,
  SystemOverloadedError,
  type AcpChildCapacity,
} from '@qwen-code/acp-bridge/bridgeErrors';
import {
  parseCallerSuppliedSessionId,
  normalizeSessionIdForLookup,
  type CallerSuppliedSessionIdParseResult,
} from '../../config/session-id.js';
import {
  readLoadableConversationSession,
  type LoadableConversationSession,
} from '../../runtime/live-session-source.js';
import {
  ConversationDirectoryIdentityError,
  isSameConversationPath,
  type ConversationDirectoryIdentity,
} from '../../utils/conversation-directory-identity.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  exportSessionTranscript,
  type SessionExportFormat,
  type SessionExportResult,
} from '../server/session-export.js';
import { listWorkspaceSessionsForResponse } from '../server/session-list.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { ConversationWorkspace } from './conversation-workspace.js';
import { ConversationRuntimeOwnershipError } from './conversation-runtime-errors.js';
import {
  StandaloneDeletionJournalError,
  type StandaloneDeletionJournal,
  type StandaloneDeletionRecordV2,
} from './standalone-deletion-journal.js';

import type { DaemonLogger } from '../daemon-logger.js';
import {
  emitDaemonLog,
  recordDaemonError,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';

// 【補足】セッション作成が失敗したときの診断情報（運用者向けテレメトリ/ログに出す）。
// phase = どの段階で失敗したか、reason = 失敗原因の分類、dispatchState = ACP 子プロセスへ
// 作成要求を送ったか（送っていれば相手側に残骸がある可能性）、cleanupOutcome = 後始末の結果。
// TypeScript の文字列リテラルのユニオン型（'a' | 'b'）は Java の enum に近いが、実体はただの文字列。
// recordCreationFailure() で OpenTelemetry 属性に変換され、エラーオブジェクトにも添付される。
interface CreationDiagnostic {
  sessionId: string;
  relatedSessionId?: string;
  workspaceId?: string;
  phase:
    | 'runtime'
    | 'parent_validation'
    | 'directory_prepare'
    | 'spawn_pre_dispatch'
    | 'spawn_dispatched'
    | 'source_persistence'
    | 'durable_validation'
    | 'model_selection'
    | 'binding'
    | 'initial_prompt';
  reason:
    | 'unknown'
    | 'rpc_timeout'
    | 'transport_closed'
    | 'runtime_changed'
    | 'source_not_confirmed';
  dispatchState: 'not_dispatched' | 'dispatched' | 'unknown';
  cleanupOutcome:
    | 'not_needed'
    | 'rolled_back'
    | 'closed'
    | 'quarantined'
    | 'unknown';
}

// 【補足】1 回の作成試行を表す可変オブジェクト。createInternal() で生成し、createUnderExclusive() 等が
// 処理を進めるたびに diagnostic.phase などを書き換える（参照渡しで状態を共有する）。cause は根本原因のエラー。
interface CreationAttempt {
  diagnostic: CreationDiagnostic;
  cause?: unknown;
}

const debugLogger = createDebugLogger('STANDALONE_SESSION_SERVICE');

// 【補足】このサービスが投げるエラーコード一覧。HTTP ステータスへの変換は
// packages/cli/src/serve/server/error-response.ts 側で行われる。クライアントはこの code で分岐する。
export type StandaloneSessionServiceErrorCode =
  | 'invalid_request'
  | 'standalone_session_not_found'
  | 'standalone_session_conflict'
  | 'standalone_session_operation_failed'
  | 'session_archived'
  | 'session_busy'
  | 'model_selection_failed'
  | 'standalone_creation_rolled_back'
  | 'standalone_creation_outcome_unknown'
  | 'managed_engine_quarantined'
  | 'working_directory_missing'
  | 'working_directory_compromised'
  | 'deletion_recovery_compromised'
  | 'transcript_deletion_failed'
  | 'transcript_deletion_outcome_unknown'
  | 'working_directory_recovery_failed';

// 【補足】このサービス固有の例外クラス。retryable = クライアントが再試行してよいか、
// capacity = ACP 子プロセス数の上限超過時の内訳（server/error-response.ts が 503 応答に含める）。
// コンストラクタ引数の `readonly code` のように修飾子付き引数は TypeScript の
// 「パラメータプロパティ」で、Java でいうフィールド宣言＋代入を一度に書く省略記法。
export class StandaloneSessionServiceError extends Error {
  override readonly name = 'StandaloneSessionServiceError';
  creationDiagnostic?: Readonly<CreationDiagnostic>;

  constructor(
    readonly code: StandaloneSessionServiceErrorCode,
    readonly sessionId: string | undefined,
    message: string,
    readonly retryable = false,
    readonly capacity?: AcpChildCapacity,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// 【補足】POST /standalone/sessions のリクエスト。sessionId はクライアント側が決める UUID（冪等性のため）。
// startupConfig = 起動時に適用する設定（モデル等）、modelServiceId = 使用するモデルサービス、approvalMode = ツール承認モード。
export interface CreateStandaloneSessionRequest {
  startupConfig?: SessionStartupConfig;
  sessionId: string;
  modelServiceId?: string;
  approvalMode?: ApprovalMode;
}

// 【補足】子セッション（親 standalone セッションから派生するサブセッション）作成要求。
// promptId は最初に送るプロンプトの ID、sourceType/sourceId はスケジュールタスク等の発生元識別に使う。
export interface CreateStandaloneChildSessionRequest
  extends CreateStandaloneSessionRequest {
  parentSessionId: string;
  promptId: string;
  sourceType?: string;
  sourceId?: string;
}

// 【補足】作成結果。projectlessOutputDirectory = このセッション専用の作業ディレクトリ（エージェントの cwd）。
export interface CreatedStandaloneSession {
  session: BridgeSession;
  projectlessOutputDirectory: string;
  workingDirectory: { state: 'ready' };
}

// 【補足】GET /standalone/session-options の応答型。Omit<T, K> は型 T からプロパティ K を除いた型を作る
// ユーティリティ型（Java には直接の対応なし）。ワークスペースのパス等の内部情報をクライアントに出さないため除外している。
export type StandaloneSessionOptions = Omit<
  ServeWorkspaceProvidersStatus,
  'workspaceCwd' | 'acpChannelLive'
>;

// 【補足】repairDirectory() の結果。'recreated' は作業ディレクトリが消えていたので空で作り直したことを示す。
export interface StandaloneSessionDirectoryResult {
  sessionId: string;
  projectlessOutputDirectory: string;
  workingDirectory: {
    state: 'ready' | 'recreated';
    warnings?: string[];
  };
}

export interface StandaloneSessionMetadataResult {
  sessionId: string;
  displayName: string;
}

// 【補足】archive/unarchive/delete は複数 ID を一括処理し、ID ごとに成功・失敗を振り分けて返す
// （1 件の失敗で全体を失敗にしない）。以下の *Result 型がその振り分け先の配列を持つ。
// fileCleanupPending = 削除自体は確定したが付随ファイルの後片付けが残っている ID。
export interface StandaloneBatchError {
  sessionId: string;
  code: StandaloneSessionServiceErrorCode | SessionWriterErrorKind;
  message: string;
}

export interface ArchiveStandaloneSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
}

export interface UnarchiveStandaloneSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
}

export interface DeleteStandaloneSessionsResult {
  removed: string[];
  notFound: string[];
  errors: StandaloneBatchError[];
  fileCleanupPending: string[];
}

// 【補足】初期プロンプト付きで作成した結果。lastEventId はプロンプト送信直前のイベント ID で、クライアントは
// ここから SSE（Server-Sent Events）を再生すれば取りこぼしがない。turn はプロンプト処理完了を表す Promise。
// ReturnType<AcpSessionBridge['sendPrompt']> は「sendPrompt メソッドの戻り値の型」を取り出す型演算。
export interface CreatedStandaloneChildSession
  extends CreatedStandaloneSession {
  initialPrompt: {
    promptId: string;
    lastEventId: number;
    turn: ReturnType<AcpSessionBridge['sendPrompt']>;
  };
}

type CreatedStandaloneSessionInternal = CreatedStandaloneSession & {
  initialPrompt?: CreatedStandaloneChildSession['initialPrompt'];
};

export interface StandaloneSessionSummary extends BridgeSessionSummary {
  sessionId: string;
  sourceType: typeof STANDALONE_SESSION_SOURCE_TYPE;
  context: { kind: 'standalone' };
}

// 【補足】get() で、作成処理がまだ進行中の ID を問い合わせたときに返す仮の状態。
// StandaloneSessionLookup はサマリーか作成中かのユニオン型で、呼び出し側は 'state' in x 等で判別する。
export interface StandaloneSessionCreating {
  sessionId: string;
  state: 'creating';
}

export type StandaloneSessionLookup =
  | StandaloneSessionSummary
  | StandaloneSessionCreating;

export interface ListStandaloneSessionsOptions {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  cursor?: string;
  size?: number;
  archiveState?: SessionArchiveState;
  signal?: AbortSignal;
}

export interface ListStandaloneSessionsResult {
  sessions: StandaloneSessionSummary[];
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

// 【補足】load/resume で受け付けるオプション。Pick<T, K> は型 T から K のプロパティだけを抜き出す型。
// ブリッジの復元リクエストのうちクライアントが指定してよい項目だけに絞っている。
export type RestoreStandaloneSessionOptions = Pick<
  BridgeRestoreSessionRequest,
  | 'clientId'
  | 'historyPageSize'
  | 'liveReplayMode'
  | 'compactedReplayMode'
  | 'hideInheritedHistory'
  | 'approvalMode'
>;

export interface RestoredStandaloneSession extends BridgeRestoredSession {
  sourceType: typeof STANDALONE_SESSION_SOURCE_TYPE;
  context: { kind: 'standalone' };
  projectlessOutputDirectory: string;
  workingDirectory: {
    state: 'ready' | 'recreated';
    warnings?: string[];
  };
}

// 【補足】コンストラクタに注入する依存関係（DI）。具体実装は server.ts で組み立てられる。
// - ensureRuntime: Conversations 用 WorkspaceRuntime（ACP ブリッジ＋セッション保存先）を起動/取得する。
// - assertRuntimeCurrent: 渡した runtime がまだ現役か検査し、入れ替わっていれば例外を投げる。
//   非同期処理の await の前後で runtime が差し替わる可能性があるため、本クラスは何度もこれを呼ぶ。
// - quarantineRuntime: runtime を隔離（以後の利用を止める）。終端隔離 beginTerminalQuarantine() から呼ぶ。
// - runRuntimeActivity: runtime の「利用中」区間を登録して実行する（シャットダウンと競合させないため）。
// - workspace: ディレクトリ操作。Pick で必要なメソッドだけに型を絞り、テストでモックしやすくしている。
// - deletionJournal: 削除の途中経過をディスクに記録し、クラッシュ後の回復に使う。
// - lifecycle: セッション ID 単位の共有/排他ロック（runSharedMany / runExclusiveAfterShared）。
// - requestedSessionIdAdmission: クライアント指定 ID の予約（同じ ID の同時作成/復元を防ぐ）。
// - hasForeignSessionOwner: 他の runtime（別ワークスペース）がその ID を使っていないか確認する。
// - invalidateSessionListCache: セッション一覧キャッシュの無効化。
export interface StandaloneSessionServiceOptions {
  daemonLog?: Pick<DaemonLogger, 'warn'>;
  /**
   * Channel label for standalone transcript exports, resolved once per
   * daemon at boot (same value as the workspace-session export route) so
   * both export surfaces bucket identically.
   *
   * 日本語
   * standalone のトランスクリプト（会話記録）エクスポートに付けるチャネルラベル。
   * デーモン起動時に一度だけ解決される（ワークスペースセッションのエクスポートルートと同じ値）ので、
   * 両方のエクスポート経路が同じ区分（bucket）で集計される。
   */
  exportChannel?: string;
  ensureRuntime(): Promise<WorkspaceRuntime>;
  assertRuntimeCurrent(runtime: WorkspaceRuntime): void;
  quarantineRuntime(runtime: WorkspaceRuntime): Promise<void>;
  runRuntimeActivity<T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T>;
  workspace: Pick<
    ConversationWorkspace,
    | 'assertExactRoot'
    | 'prepareStandaloneDirectory'
    | 'discardEmptyConversationDirectory'
    | 'inspectStandaloneDirectory'
    | 'ensureStandaloneDirectory'
    | 'inspectStandaloneDeletionPaths'
    | 'createStandaloneDeletionExpectation'
    | 'stageStandaloneDirectory'
    | 'restoreStagedStandaloneDirectory'
    | 'removeStagedStandaloneDirectory'
    | 'confirmStandaloneRootDurability'
  >;
  deletionJournal: StandaloneDeletionJournal;
  lifecycle: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  hasForeignSessionOwner(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<boolean>;
  invalidateSessionListCache(runtime: WorkspaceRuntime): void;
}

// 【補足】作成処理中のセッションを表すメモリ上のエントリ（this.creating マップの値）。
// scope = トップレベルか子か、state = 実行中か、終端隔離で凍結されたか（凍結されたら finally でも消さない）。
// reservation = requestedSessionIdAdmission で取った ID 予約（作成終了時に release する）。
interface CreatingEntry {
  readonly canonicalSessionId: string;
  readonly runtime: WorkspaceRuntime;
  readonly scope: 'top-level' | 'child';
  state: 'running' | 'quarantine-frozen';
  reservation?: { release(): void };
}

// 【補足】セッションごとの作業ディレクトリの記録（this.directoryStates の値）。
// pinned = 作成/検査時に記録したディレクトリの同一性（パス・デバイス番号・inode）。以後これと一致するかで改ざんを検知する。
// agentBound = ACP 子プロセス側にディレクトリを束縛（binding）済みかどうか。eventEpoch はそのときのイベントバスの世代
// （デーモン再起動等で変わる）、released は束縛の確定後に保持を解放したか。両方一致して初めて「再利用可能」と判断する。
interface DirectoryState {
  pinned: ConversationDirectoryIdentity;
  agentBound?: {
    eventEpoch: string;
    released: boolean;
  };
}

interface PreparedRestoreDirectory {
  identity: ConversationDirectoryIdentity;
  state: 'ready' | 'recreated';
}

// 【補足】ディスク上（永続化済み）のセッションの状態。kind で判別する判別共用体（discriminated union）。
// missing=存在しない / conflict=大文字小文字違いの ID が複数ある等で一意に決まらない /
// foreign=存在するが standalone 以外（通常のワークスペースセッション等）/ standalone=該当（保存 ID・場所・メタデータ付き）。
// storageSessionId はディスク上の実際の綴り（大文字小文字を区別しない FS での表記揺れ対策で正規化 ID と区別する）。
type StoredStandaloneState =
  | { kind: 'missing' }
  | { kind: 'conflict' }
  | { kind: 'foreign' }
  | {
      kind: 'standalone';
      storageSessionId: string;
      location: SessionArchiveState;
      source: LoadableConversationSession;
    };

// 【補足】「runtime の終端隔離を開始した」ことを呼び出し階層の上へ伝えるための内部専用例外。
// completion は隔離処理の完了 Promise。上位（restore()/createInternal() の catch）はこれを待ってから
// 利用者向けエラー（conflict / creation_outcome_unknown）に変換する。途中の catch 節は
// `instanceof TerminalQuarantineSignal` なら握りつぶさず再送出する決まりになっている。
class TerminalQuarantineSignal extends Error {
  constructor(
    readonly completion: Promise<void>,
    cause?: unknown,
  ) {
    super('Terminal Conversations runtime quarantine started', { cause });
  }
}

/**
 * Whether a bridge refusal is the Managed engine's liftable quarantine
 * refusal: pending proof, never a terminal verdict a runtime freeze should
 * follow.
 *
 * 日本語
 * ブリッジからの拒否が、Managed エンジンの「解除可能な」隔離による拒否かどうかを判定する。
 * これは証明待ち（Runtime ワーカーの停止が確認されれば解除される）の一時的な状態であり、
 * runtime を凍結すべき終端的な判定ではない。
 *
 * 【補足】エラーの data.errorKind が 'managed_engine_quarantined' かを見る。unknown 型の値を
 * typeof / null チェックで段階的に絞り込む書き方は TypeScript の型ガード（narrowing）の典型例。
 * 該当すれば呼び出し側は retryable な managed_engine_quarantined エラーに変換する。
 */
function isManagedEngineQuarantineRefusal(error: unknown): boolean {
  const data =
    typeof error === 'object' && error !== null
      ? (error as { data?: unknown }).data
      : undefined;
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { errorKind?: unknown }).errorKind === 'managed_engine_quarantined'
  );
}

function invalidRequest(): StandaloneSessionServiceError {
  return new StandaloneSessionServiceError(
    'invalid_request',
    undefined,
    '`sessionId` must be an RFC UUID v1-v5.',
  );
}

// 【補足】クライアント指定のセッション ID を検証し、正規化（小文字化）した ID を返す。不正なら invalid_request。
// Extract<T, U> はユニオン型 T のうち U に代入可能なメンバーだけを取り出す型（ここでは kind: 'valid' の場合）。
// 以降のコードで `sessionId` と書かれている変数はすべてこの正規化済み ID。
function parseRequiredSessionId(
  value: unknown,
): Extract<CallerSuppliedSessionIdParseResult, { kind: 'valid' }> {
  const parsed = parseCallerSuppliedSessionId(value);
  if (parsed.kind !== 'valid') throw invalidRequest();
  return parsed;
}

// 【補足】エラーコードから定型メッセージ付きの StandaloneSessionServiceError を作るファクトリ。
// retryable の既定値は「working_directory_missing なら true」（引数の既定値に式を書ける点が Java と異なる）。
// Record<K, V> は「キー K の全てに値 V を持つオブジェクト」型で、コード追加時にメッセージの書き忘れを型エラーで検出できる。
function serviceError(
  code: StandaloneSessionServiceErrorCode,
  sessionId: string,
  retryable = code === 'working_directory_missing',
  cause?: unknown,
): StandaloneSessionServiceError {
  const messages: Record<StandaloneSessionServiceErrorCode, string> = {
    invalid_request: 'The standalone session request is invalid.',
    standalone_session_not_found: 'The standalone session was not found.',
    standalone_session_conflict:
      'The standalone session id or durable state conflicts with an existing session.',
    standalone_session_operation_failed:
      'The standalone session operation failed.',
    session_archived: 'The standalone session is archived.',
    session_busy: 'The standalone session is busy.',
    model_selection_failed:
      'The selected model could not be applied to the standalone session.',
    standalone_creation_rolled_back:
      'Standalone session creation failed before durable source persistence and was rolled back.',
    standalone_creation_outcome_unknown:
      'Standalone session creation could not be safely completed or rolled back.',
    managed_engine_quarantined:
      'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
    working_directory_missing: 'The standalone working directory is missing.',
    working_directory_compromised:
      'The standalone working directory identity is compromised.',
    deletion_recovery_compromised:
      'Standalone session deletion recovery is compromised.',
    transcript_deletion_failed:
      'The standalone transcript could not be deleted.',
    transcript_deletion_outcome_unknown:
      'The standalone transcript deletion outcome is unknown.',
    working_directory_recovery_failed:
      'The standalone working directory could not be recovered.',
  };
  return new StandaloneSessionServiceError(
    code,
    sessionId,
    messages[code],
    retryable,
    undefined,
    { cause },
  );
}

// 【補足】記録済みディレクトリ同一性を、ブリッジ（ACP 子プロセス側）へ渡す「期待値」形式に変換する。
// 子プロセスはこの root/child のパス・device・inode と実物を照合し、一致したときだけ cwd 束縛を受け入れる。
function toBridgeExpectation(
  canonicalSessionId: string,
  identity: ConversationDirectoryIdentity,
): BridgeConversationDirectoryExpectation {
  return {
    canonicalSessionId,
    root: {
      canonicalPath: identity.root.canonicalRoot,
      device: identity.root.device,
      inode: identity.root.inode,
    },
    child: {
      name: identity.name,
      canonicalPath: identity.canonicalPath,
      device: identity.device,
      inode: identity.inode,
    },
  };
}

// 【補足】ディスク上の一覧項目（SessionListItem）から API 応答用サマリーを組み立てる（非ライブ時の既定値:
// clientCount=0, hasActivePrompt=false）。`...(cond ? { x } : {})` は「条件を満たすときだけプロパティを足す」
// スプレッド構文の定番イディオムで、undefined のプロパティを応答 JSON に出さないために使う。
function toStandaloneSummary(
  item: SessionListItem,
  workspaceCwd: string,
  canonicalSessionId: string,
  isArchived: boolean,
  source: LoadableConversationSession,
): StandaloneSessionSummary {
  const displayName = item.customTitle || item.prompt || undefined;
  return {
    sessionId: canonicalSessionId,
    workspaceCwd,
    createdAt: item.startTime,
    updatedAt: new Date(item.mtime).toISOString(),
    ...(displayName ? { displayName } : {}),
    ...(item.customTitle && item.titleSource
      ? { titleSource: item.titleSource }
      : {}),
    sourceType: STANDALONE_SESSION_SOURCE_TYPE,
    context: { kind: 'standalone' },
    ...(source.metadata.parentSessionId !== undefined
      ? {
          parentSessionId: normalizeSessionIdForLookup(
            source.metadata.parentSessionId,
          ),
        }
      : {}),
    clientCount: 0,
    hasActivePrompt: false,
    isArchived,
  };
}

// 【補足】ISO 文字列の 2 つの時刻のうち新しい方を返す（片方が無ければもう片方）。
function laterTimestamp(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (!first) return second;
  if (!second) return first;
  return Date.parse(first) >= Date.parse(second) ? first : second;
}

// 【補足】ディスク上のサマリーに、ブリッジが保持するライブ情報（接続クライアント数、実行中プロンプト、
// 権限待ち、ターンエラー等）を上書きマージする。PR 一覧はライブ側を優先し、同じ番号の永続側エントリを除いて結合する。
// 呼び出し元: getWithRequiredScope()（GET /standalone/sessions/:id）。
function mergeLiveStandaloneSummary(
  persisted: StandaloneSessionSummary,
  live: BridgeSessionSummary,
): StandaloneSessionSummary {
  const merged: StandaloneSessionSummary = {
    ...persisted,
    ...(live.displayName !== undefined
      ? { displayName: live.displayName }
      : {}),
    updatedAt: laterTimestamp(live.updatedAt, persisted.updatedAt),
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    ...(live.activeWorkState !== undefined
      ? { activeWorkState: live.activeWorkState }
      : {}),
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    ...(live.isWaitingForPermission !== undefined
      ? { isWaitingForPermission: live.isWaitingForPermission }
      : {}),
    ...(live.isWaitingForUserQuestion !== undefined
      ? { isWaitingForUserQuestion: live.isWaitingForUserQuestion }
      : {}),
    ...(live.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: live.pendingInteractionCount }
      : {}),
    ...(live.hasTurnError !== undefined
      ? { hasTurnError: live.hasTurnError }
      : {}),
    ...(live.turnError ? { turnError: live.turnError } : {}),
    ...(live.pendingInteractions
      ? { pendingInteractions: live.pendingInteractions }
      : {}),
    isArchived: false,
  };
  if (persisted.prs || live.prs) {
    const livePrs = live.prs ?? [];
    merged.prs = [
      ...(persisted.prs ?? []).filter(
        (persistedPr) =>
          !livePrs.some((livePr) => livePr.number === persistedPr.number),
      ),
      ...livePrs,
    ];
  }
  return merged;
}

// 【補足】2 つのディレクトリ同一性が完全一致するか（パスだけでなく device/inode、ルート側も含めて比較）。
// 同じパスでも削除→再作成されれば inode が変わるので、「同じ実体か」を判定できる。
function isSameDirectoryIdentity(
  first: ConversationDirectoryIdentity,
  second: ConversationDirectoryIdentity,
): boolean {
  return (
    first.storageSessionId === second.storageSessionId &&
    first.name === second.name &&
    first.canonicalPath === second.canonicalPath &&
    first.device === second.device &&
    first.inode === second.inode &&
    first.root.canonicalRoot === second.root.canonicalRoot &&
    first.root.device === second.root.device &&
    first.root.inode === second.root.inode
  );
}

// 【補足】standalone セッション操作の中心クラス。公開メソッドはほぼ共通して次の形をとる:
//   1. parseRequiredSessionId() で ID を検証・正規化
//   2. ensureRuntime() で Conversations runtime を取得し、runRuntimeActivity() 内で実行
//   3. assertExactRoot() で Conversations ルートディレクトリが差し替えられていないか確認
//   4. lifecycle（SessionArchiveCoordinator）でセッション ID 単位のロックを取る
//      - runSharedMany: 読み取り・プロンプト送信など（共有ロック。排他ロック保持中なら SessionArchivingError）
//      - runExclusiveAfterShared: 作成・復元・改名・アーカイブ・削除など（既存の共有ロックが抜けるのを待って排他実行）
//   5. ディスク上の状態とブリッジ上のライブ状態を照合し、矛盾すれば conflict などのエラー
// フィールド:
// - responseCreateRuntimes / responseRestoreRuntimes: 応答オブジェクト→runtime の対応。HTTP クライアントが
//   応答受信前に切断したとき cleanupDisconnected*() でクライアントを切り離すのに使う。WeakMap（キーが GC されると
//   自動的に消える Map）なので、応答オブジェクトが不要になればリークしない。
// - pendingLifecycleLeaseReleases: 解放に失敗した書き込みリース（次回取得前に再解放を試みる）。
// - creating: 作成中セッション。directoryStates: セッションごとの作業ディレクトリ記録。
// - reconciliations: runtime ごとの「削除ジャーナル回復」処理の Promise（同時実行を 1 本にまとめる）。
// - terminal: 終端隔離が始まったら true。以後の作成はすべて拒否される。
export class StandaloneSessionService {
  private readonly responseCreateRuntimes = new WeakMap<
    CreatedStandaloneSession,
    WorkspaceRuntime
  >();
  private readonly responseRestoreRuntimes = new WeakMap<
    RestoredStandaloneSession,
    WorkspaceRuntime
  >();
  private readonly pendingLifecycleLeaseReleases = new Map<
    string,
    SessionWriterLease
  >();
  private readonly creating = new Map<string, CreatingEntry>();
  private readonly directoryStates = new Map<string, DirectoryState>();
  private readonly reconciliations = new WeakMap<
    WorkspaceRuntime,
    Promise<void>
  >();
  private terminal = false;

  constructor(private readonly options: StandaloneSessionServiceOptions) {}

  // 【補足】GET /standalone/session-options: 新規 standalone セッションで選べるモデルプロバイダー・
  // 現在の既定値・承認モードを返す。runtime が返した workspaceCwd が自分の runtime と違えば、
  // runtime の所有権が乗っ取られた可能性があるので ConversationRuntimeOwnershipError で拒否する。
  async getOptions(): Promise<StandaloneSessionOptions> {
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      this.options.assertRuntimeCurrent(runtime);
      const status = await runtime.workspaceService.getWorkspaceProvidersStatus(
        {
          route: 'GET /standalone/session-options',
          workspaceCwd: runtime.workspaceCwd,
        },
      );
      this.options.assertRuntimeCurrent(runtime);
      if (status.workspaceCwd !== runtime.workspaceCwd) {
        throw new ConversationRuntimeOwnershipError(
          'conversation_runtime_ownership_compromised',
          false,
        );
      }
      return {
        v: status.v,
        initialized: status.initialized,
        ...(status.current !== undefined ? { current: status.current } : {}),
        ...(status.approvalMode !== undefined
          ? { approvalMode: status.approvalMode }
          : {}),
        providers: status.providers,
        ...(status.errors !== undefined ? { errors: status.errors } : {}),
      };
    });
  }

  // 【補足】終端隔離の開始時に呼ばれ、以後の作成を拒否（terminal=true）し、その runtime 上で作成中の
  // エントリを 'quarantine-frozen' にする（凍結エントリは createInternal() の finally でも削除されず、
  // 同じ ID の再作成を防ぎ続ける）。外部からは server.ts の onTerminalQuarantine コールバック経由でも呼ばれる。
  freezeForTerminalQuarantine(runtime: WorkspaceRuntime): void {
    this.terminal = true;
    for (const entry of this.creating.values()) {
      if (entry.runtime === runtime) entry.state = 'quarantine-frozen';
    }
  }

  // 【補足】GET /standalone/sessions/:id。トップレベル（親を持たない）セッションのみ対象。
  // getForInternalTask() は live-task-service.ts 等の内部処理用で、子セッションも対象に含める。
  get(rawSessionId: string): Promise<StandaloneSessionLookup> {
    return this.getWithRequiredScope(rawSessionId, 'top-level');
  }

  getForInternalTask(rawSessionId: string): Promise<StandaloneSessionLookup> {
    return this.getWithRequiredScope(rawSessionId, 'any');
  }

  private async getWithRequiredScope(
    rawSessionId: string,
    requiredScope: 'top-level' | 'any',
  ): Promise<StandaloneSessionLookup> {
    // 【補足】処理の流れ:
    //   1. 作成中なら { state: 'creating' } を即返す（スコープ不一致の子セッションなら not_found 扱い）。
    //   2. 共有ロック下でディスクからサマリーを読み、削除ジャーナルが残っていれば（削除途中）conflict（retryable）。
    //   3. アーカイブ済みならディスクの情報のみ返す。ブリッジにライブセッションが無ければ同様。
    //   4. ライブセッションがあれば、standalone の性質（sourceType・親 ID・worktree なし等）が
    //      ディスクと一致するか確認してからライブ情報をマージして返す。
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const creating = this.creating.get(sessionId);
    if (
      creating !== undefined &&
      (requiredScope === 'any' || creating.scope === 'top-level')
    ) {
      return { sessionId, state: 'creating' };
    }
    if (creating) {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    const runtime = await this.options.ensureRuntime();
    try {
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
        this.options.assertRuntimeCurrent(runtime);
        return this.options.lifecycle.runSharedMany([sessionId], async () => {
          this.options.assertRuntimeCurrent(runtime);
          const persisted = await this.readStandaloneSummary(
            runtime,
            sessionId,
            requiredScope,
          );
          if (await this.options.deletionJournal.hasRecord(sessionId)) {
            throw serviceError('standalone_session_conflict', sessionId, true);
          }
          this.options.assertRuntimeCurrent(runtime);
          if (persisted.isArchived) return persisted;
          let live: BridgeSessionSummary;
          try {
            live = runtime.bridge.getSessionSummary(sessionId);
          } catch (error) {
            if (error instanceof SessionNotFoundError) return persisted;
            throw error;
          }
          if (
            live.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
            live.sourceId !== undefined ||
            normalizeSessionIdForLookup(live.parentSessionId ?? '') !==
              normalizeSessionIdForLookup(persisted.parentSessionId ?? '') ||
            live.worktree !== undefined ||
            live.branch !== undefined
          ) {
            throw serviceError('standalone_session_conflict', sessionId);
          }
          this.options.assertRuntimeCurrent(runtime);
          return mergeLiveStandaloneSummary(persisted, live);
        });
      });
    } catch (error) {
      if (error instanceof SessionIdCaseConflictError) {
        throw serviceError('standalone_session_conflict', sessionId);
      }
      throw error;
    }
  }

  // 【補足】GET /standalone/sessions: トップレベル standalone セッションの一覧（ページング対応）。
  // 1. listWorkspaceSessionsForResponse()（server/session-list.ts）で 'standalone-top-level' の一覧を得る。
  // 2. 不正 ID・sourceId/親/worktree/branch 付きの項目を除外し、正規化 ID が重複（大文字小文字違い）したものは両方除外する。
  // 3. 各項目について共有ロック下で「削除途中でない」「ディスク上も standalone・トップレベル」
  //    「アーカイブ状態が一覧と一致」を再確認し、安定している項目だけを返す（並行操作中の項目は黙って省く）。
  // signal（AbortSignal）はクライアント切断時に throwIfAborted() で処理を打ち切るためのもの。
  async list(
    options: ListStandaloneSessionsOptions = {},
  ): Promise<ListStandaloneSessionsResult> {
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      this.options.assertRuntimeCurrent(runtime);
      const result = await listWorkspaceSessionsForResponse(
        runtime.bridge,
        runtime.workspaceCwd,
        {
          conversationKind: 'standalone-top-level',
          ...(options.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options.size !== undefined ? { size: options.size } : {}),
          ...(options.archiveState !== undefined
            ? { archiveState: options.archiveState }
            : {}),
        },
        {
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
          ...(runtime.trusted === false ? { allowSidecarWrite: false } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        },
      );
      this.options.assertRuntimeCurrent(runtime);
      const byCanonicalId = new Map<string, StandaloneSessionSummary>();
      const conflictedIds = new Set<string>();
      for (const raw of result.sessions) {
        const parsed = parseCallerSuppliedSessionId(raw.sessionId);
        if (parsed.kind !== 'valid') continue;
        if (
          raw.sourceId !== undefined ||
          raw.parentSessionId !== undefined ||
          raw.worktree !== undefined ||
          raw.branch !== undefined
        ) {
          continue;
        }
        if (conflictedIds.has(parsed.sessionId)) continue;
        if (byCanonicalId.has(parsed.sessionId)) {
          byCanonicalId.delete(parsed.sessionId);
          conflictedIds.add(parsed.sessionId);
          continue;
        }
        const {
          sourceId: _sourceId,
          parentSessionId: _parentSessionId,
          ...summary
        } = raw;
        byCanonicalId.set(parsed.sessionId, {
          ...summary,
          sessionId: parsed.sessionId,
          workspaceCwd: runtime.workspaceCwd,
          sourceType: STANDALONE_SESSION_SOURCE_TYPE,
          context: { kind: 'standalone' },
        });
      }
      const sessions: StandaloneSessionSummary[] = [];
      for (const summary of byCanonicalId.values()) {
        options.signal?.throwIfAborted();
        let stable = false;
        try {
          stable = await this.options.lifecycle.runSharedMany(
            [summary.sessionId],
            async () => {
              options.signal?.throwIfAborted();
              if (
                await this.options.deletionJournal.hasRecord(summary.sessionId)
              ) {
                return false;
              }
              options.signal?.throwIfAborted();
              const durable = await this.inspectStoredStandalone(
                runtime,
                summary.sessionId,
              );
              options.signal?.throwIfAborted();
              return (
                durable.kind === 'standalone' &&
                durable.source.metadata.parentSessionId === undefined &&
                (durable.location === 'archived') ===
                  (summary.isArchived === true)
              );
            },
          );
        } catch (error) {
          // 【補足】排他ロック中（アーカイブ/削除などの最中）の項目は一覧から外すだけでエラーにしない。
          if (!(error instanceof SessionArchivingError)) throw error;
        }
        options.signal?.throwIfAborted();
        if (stable) sessions.push(summary);
      }
      return {
        sessions,
        ...(result.nextCursor !== undefined
          ? { nextCursor: result.nextCursor }
          : {}),
        ...(result.liveMergeFailed ? { liveMergeFailed: true } : {}),
        ...(result.truncated ? { truncated: true } : {}),
      };
    });
  }

  // 【補足】POST /standalone/sessions/:id/repair-directory: 作業ディレクトリが消えていた場合に作り直す。
  // 実装は「一時的なクライアント ID で resume して（restore 内でディレクトリが再作成・再束縛される）、
  // すぐにそのクライアントを切り離す」というもの。切り離しは 1 回だけ再試行し、それでも失敗すれば
  // working_directory_recovery_failed（retryable）。
  async repairDirectory(
    rawSessionId: string,
  ): Promise<StandaloneSessionDirectoryResult> {
    const clientId = randomUUID();
    const restored = await this.restore('resume', rawSessionId, { clientId });
    try {
      await this.cleanupDisconnectedRestore(restored);
    } catch {
      try {
        await this.cleanupDisconnectedRestore(restored);
      } catch {
        throw serviceError(
          'working_directory_recovery_failed',
          restored.sessionId,
          true,
        );
      }
    }
    return {
      sessionId: restored.sessionId,
      projectlessOutputDirectory: restored.projectlessOutputDirectory,
      workingDirectory: restored.workingDirectory,
    };
  }

  // 【補足】PATCH /standalone/sessions/:id/metadata: 表示名の変更。
  // - ライブセッションがあればブリッジ経由で更新（ACP 子プロセスがトランスクリプトに書き込む）。
  // - 無ければデーモン側が書き込みリース（session writer lease: 同じトランスクリプトへの同時書き込みを防ぐ
  //   ファイルベースの排他権）を取得し、直接ディスク上のタイトルを書き換える。
  //   assertStorageUnchanged / assertCanMutate はコールバックとして渡され、書き込み直前に
  //   「リースをまだ保持しているか」「runtime が現役か」を検査させる（チェックと書き込みの間の競合を狭める）。
  // 排他ロック内で、先に未完了の削除ジャーナルを回復（reconcile）してから処理する。
  async rename(
    rawSessionId: string,
    displayName: string,
    clientId?: string,
  ): Promise<StandaloneSessionMetadataResult> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    this.assertDisplayName(displayName);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      return this.options.lifecycle.runExclusiveAfterShared(
        sessionId,
        async () => {
          await this.reconcileDeletionUnderExclusive(runtime, sessionId);
          const durable = await this.requireTopLevelStoredStandalone(
            runtime,
            sessionId,
          );
          let live: BridgeSessionSummary | undefined;
          try {
            live = runtime.bridge.getSessionSummary(sessionId);
          } catch (error) {
            if (!(error instanceof SessionNotFoundError)) throw error;
          }
          if (live) {
            this.assertMatchingLiveStandalone(live, durable, sessionId);
            runtime.bridge.updateSessionMetadata(
              sessionId,
              { displayName },
              clientId !== undefined ? { clientId } : undefined,
            );
          } else {
            await runWithWorkspaceRuntimeStorage(runtime, async () => {
              const service = createWorkspaceRuntimeSessionService(runtime);
              const lease = await this.acquireLifecycleLease(
                service,
                durable.storageSessionId,
              );
              try {
                const renamed = await service.renameSessionForLifecycle(
                  durable.storageSessionId,
                  displayName,
                  'manual',
                  durable.location,
                  {
                    assertStorageUnchanged: () =>
                      lease.assertOwnedAndUnchanged(),
                    assertCanMutate: () =>
                      this.options.assertRuntimeCurrent(runtime),
                  },
                );
                if (!renamed) {
                  throw serviceError('standalone_session_not_found', sessionId);
                }
              } catch (error) {
                await this.releaseLifecycleLease(
                  lease,
                  durable.storageSessionId,
                );
                throw error;
              }
              if (
                !(await this.releaseLifecycleLease(
                  lease,
                  durable.storageSessionId,
                ))
              ) {
                throw new SessionWriterUnavailableError();
              }
            });
            runtime.bridge.markSessionCatalogChanged();
          }
          this.options.invalidateSessionListCache(runtime);
          return { sessionId, displayName };
        },
      );
    });
  }

  // 【補足】GET /standalone/sessions/:id/export: トランスクリプトを指定形式で書き出す。
  // 共有ロック下で実行し、削除途中（ジャーナルあり）なら conflict。実処理は server/session-export.ts。
  async export(
    rawSessionId: string,
    format: SessionExportFormat,
  ): Promise<SessionExportResult> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        const durable = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (await this.options.deletionJournal.hasRecord(sessionId)) {
          throw serviceError('standalone_session_conflict', sessionId, true);
        }
        return exportSessionTranscript({
          workspaceCwd: runtime.workspaceCwd,
          sessionId: durable.storageSessionId,
          format,
          archiveState: durable.location,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          config: { getChannel: () => this.options.exportChannel },
        });
      });
    });
  }

  // 【補足】一括操作の入口（routes/standalone-sessions.ts から呼ばれる）。ID 配列を検証・重複除去してから
  // 各 *Many() 実装へ委譲する。
  archive(rawSessionIds: string[]): Promise<ArchiveStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.archiveMany(sessionIds);
  }

  unarchive(
    rawSessionIds: string[],
  ): Promise<UnarchiveStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.unarchiveMany(sessionIds);
  }

  delete(rawSessionIds: string[]): Promise<DeleteStandaloneSessionsResult> {
    const sessionIds = this.parseSessionIds(rawSessionIds);
    return this.deleteMany(sessionIds);
  }

  // 【補足】作成/復元の応答を返す前に HTTP クライアントが切断した場合の後始末。
  // routes/standalone-sessions.ts が切断を検知して呼ぶ。応答オブジェクトから runtime を引き、
  // ブリッジ上のクライアント接続を外す（セッション自体は残す）。対応する runtime が無ければ操作失敗。
  async cleanupDisconnectedCreate(
    created: CreatedStandaloneSession,
  ): Promise<void> {
    const runtime = this.responseCreateRuntimes.get(created);
    if (!runtime || created.session.clientId === undefined) {
      throw serviceError(
        'standalone_session_operation_failed',
        created.session.sessionId,
      );
    }
    await runtime.bridge.detachClient(
      created.session.sessionId,
      created.session.clientId,
    );
    this.responseCreateRuntimes.delete(created);
  }

  async cleanupDisconnectedRestore(
    restored: RestoredStandaloneSession,
  ): Promise<void> {
    const runtime = this.responseRestoreRuntimes.get(restored);
    if (!runtime) {
      throw serviceError(
        'standalone_session_operation_failed',
        restored.sessionId,
      );
    }
    await runtime.bridge.detachClient(restored.sessionId, restored.clientId);
    this.responseRestoreRuntimes.delete(restored);
  }

  // 【補足】セッション復元の入口群。すべて private restore() に委譲する。
  // - load: 履歴の再生（history replay）付きで開く。resume: 履歴再生なしで続きから再開する。
  // - resumeForInternalTask: 内部タスク用。子セッションも対象（requiredScope='any'）。
  // - restoreLegacyForCompatibility: 旧形式（legacy）で永続化された standalone セッションを
  //   旧ルート（routes/session.ts、acp-http/dispatch.ts）から開くための互換経路。
  load(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('load', rawSessionId, options);
  }

  resume(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('resume', rawSessionId, options);
  }

  resumeForInternalTask(
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore('resume', rawSessionId, options, 'any', 'any');
  }

  restoreLegacyForCompatibility(
    action: 'load' | 'resume',
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions = {},
  ): Promise<RestoredStandaloneSession> {
    return this.restore(action, rawSessionId, options, 'legacy', 'any');
  }

  // 【補足】共有ロック保持中に呼ぶ前提で、セッションがプロンプトを受け付けられる状態かを検証する。
  // 確認内容: (1) ディスク上でアクティブな standalone セッションである (2) 記録済み作業ディレクトリが
  // 存在し同一性が一致 (3) ライブセッションの性質がディスクと一致 (4) エージェントの現在 cwd が記録ディレクトリと同じ
  // (5) ディレクトリ束縛が現在のイベントエポックで確定・解放済み。戻り値はディスク上の保存 ID。
  // 呼び出し元: dispatchPrompt() / continueSession() / createInternal()（子作成時の親検証）。
  async assertCwdReadyUnderShared(
    expectedRuntime: WorkspaceRuntime,
    rawSessionId: string,
  ): Promise<string> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    this.options.assertRuntimeCurrent(expectedRuntime);
    await this.options.workspace.assertExactRoot(expectedRuntime.workspaceCwd);
    this.options.assertRuntimeCurrent(expectedRuntime);
    const durable = await this.assertActiveStandaloneSession(
      expectedRuntime,
      sessionId,
      'any',
      'any',
    );
    const state = this.directoryStates.get(sessionId);
    if (!state) throw serviceError('working_directory_missing', sessionId);
    await this.assertPinnedDirectory(sessionId, state.pinned);
    this.options.assertRuntimeCurrent(expectedRuntime);
    const summary = expectedRuntime.bridge.getSessionSummary(sessionId);
    if (
      summary.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      summary.sourceId !== undefined ||
      normalizeSessionIdForLookup(summary.parentSessionId ?? '') !==
        normalizeSessionIdForLookup(
          durable.source.metadata.parentSessionId ?? '',
        ) ||
      summary.worktree !== undefined ||
      summary.branch !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    const currentCwd = expectedRuntime.bridge.getSessionCurrentCwd(sessionId);
    if (!isSameConversationPath(currentCwd, state.pinned.canonicalPath)) {
      throw serviceError('working_directory_compromised', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    const eventEpoch = expectedRuntime.bridge.getSessionEventEpoch(sessionId);
    if (!this.isReusableBinding(sessionId, state.pinned, eventEpoch)) {
      throw serviceError('working_directory_missing', sessionId);
    }
    this.options.assertRuntimeCurrent(expectedRuntime);
    return durable.storageSessionId;
  }

  // 【補足】プロンプト送信を、セッションの共有ロック内で安全に開始するためのラッパー。
  // dispatch コールバック（呼び出し元: routes/session.ts、live/live-task-service.ts）が実際の送信を行う。
  // ポイント: 共有ロックは「プロンプトがブリッジに受理（admitted）されるまで」だけ保持し、
  // プロンプト完了（数分かかり得る）までは保持しない。そのため:
  //   - admission という Promise を作り、onPromptAdmitted() か dispatch 結果の確定（成功/失敗どちらでも）で解決する。
  //   - `let resolveAdmission!` の `!` は「必ず代入される」と型チェッカーに伝える確定代入アサーション。
  //   - ロック区間を抜けたあと、result（プロンプト全体の Promise）をそのまま返す。
  async dispatchPrompt<T>(
    rawSessionId: string,
    dispatch: (
      runtime: WorkspaceRuntime,
      canonicalSessionId: string,
      onPromptAdmitted: () => void,
    ) => Promise<T>,
  ): Promise<T> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    let result!: Promise<T>;
    await this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      await this.options.lifecycle.runSharedMany([sessionId], async () => {
        await this.assertCwdReadyUnderShared(runtime, sessionId);
        let resolveAdmission!: () => void;
        const admission = new Promise<void>((resolve) => {
          resolveAdmission = resolve;
        });
        let admitted = false;
        const onPromptAdmitted = () => {
          if (admitted) return;
          admitted = true;
          resolveAdmission();
        };
        result = dispatch(runtime, sessionId, onPromptAdmitted);
        void result.then(resolveAdmission, resolveAdmission);
        await admission;
      });
    });
    return result;
  }

  // 【補足】dispatchPrompt() と似ているが、dispatch の完了まで共有ロックを保持し続ける版。
  // 【推測】短時間で終わるセッション操作（続行指示など）を、アーカイブ/削除と競合させずに行うためのもの。
  async continueSession<T>(
    rawSessionId: string,
    dispatch: (
      runtime: WorkspaceRuntime,
      canonicalSessionId: string,
    ) => Promise<T>,
  ): Promise<T> {
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    return this.options.runRuntimeActivity(runtime, async () => {
      this.options.assertRuntimeCurrent(runtime);
      return this.options.lifecycle.runSharedMany([sessionId], async () => {
        await this.assertCwdReadyUnderShared(runtime, sessionId);
        this.options.assertRuntimeCurrent(runtime);
        const result = await dispatch(runtime, sessionId);
        this.options.assertRuntimeCurrent(runtime);
        return result;
      });
    });
  }

  // 【補足】削除ジャーナルに残っている（＝前回の削除が途中で中断した）セッションを最大 32 件、
  // 排他ロック下で回復（ロールバック or 削除の完遂）する。作成・復元・改名・一括操作の前に呼ばれる。
  // 同じ runtime に対して実行中の回復があればその Promise を共有し、二重実行しない（single-flight パターン）。
  // 完了（成功/失敗問わず）したら reconciliations から自分を取り除く。
  private reconcilePendingDeletions(runtime: WorkspaceRuntime): Promise<void> {
    const existing = this.reconciliations.get(runtime);
    if (existing) return existing;
    const pending = (async () => {
      const sessionIds = await this.options.deletionJournal.listSessionIds(32);
      for (const sessionId of sessionIds) {
        try {
          await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
            },
          );
        } catch {
          // A compromised or temporarily unavailable record is isolated to
          // its UUID. The exact operation for that UUID will surface the
          // structured failure while other sessions remain usable.
          //
          // 日本語
          // 改ざんされた、または一時的に利用できないレコードの影響はその UUID だけに閉じ込める。
          // その UUID に対する個別の操作が構造化された失敗を表面化させ、他のセッションは使い続けられる。
        }
      }
    })();
    this.reconciliations.set(runtime, pending);
    const clearPending = () => {
      if (this.reconciliations.get(runtime) === pending) {
        this.reconciliations.delete(runtime);
      }
    };
    void pending.then(clearPending, clearPending);
    return pending;
  }

  private async reconcileDeletionUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
    allowCommittedCleanupPending = false,
  ): Promise<'none' | 'rolled-back' | 'committed' | 'cleanup-pending'> {
    // 【補足】1 セッション分の削除ジャーナル回復（排他ロック保持中に呼ぶこと）。戻り値:
    //   'none'           = ジャーナルなし（削除途中ではない）
    //   'rolled-back'    = トランスクリプトがまだ残っていたので削除を取り消し、ディレクトリを元に戻した
    //   'committed'      = トランスクリプトは消えていたので削除を完遂した
    //   'cleanup-pending'= 完遂したが付随ファイルの後片付けが残った（allowCommittedCleanupPending=true のときのみ返す）
    // 判断の要点（「トランスクリプトが消えたか」が削除のコミットポイント）:
    //   1. ジャーナルを読み、他 runtime の所有やライブセッションが無いことを確認（あれば回復は危険なので compromised）。
    //   2. ジャーナルに記録した作業ディレクトリ（通常名 / ".deleting" 付きの退避名）の現状を検査する。
    //   3. v1 ジャーナルかつトランスクリプトが残っている、または standalone として健在 → ロールバック
    //      （退避名のディレクトリを通常名に戻し、ジャーナルを消す）。
    //   4. v2 ジャーナルでトランスクリプトが残っていれば削除をやり直し、消えていれば削除の永続化を確認 → 完遂
    //      （退避ディレクトリ削除、付随状態・添付の削除、ジャーナル消去）。
    // 書き込みリースは各分岐で必ず解放する（解放失敗は cleanupPending として扱う）。
    this.options.assertRuntimeCurrent(runtime);
    const root = await this.options.workspace.assertExactRoot(
      runtime.workspaceCwd,
    );
    let journal;
    try {
      journal = await this.options.deletionJournal.read(sessionId, root);
    } catch (error) {
      if (error instanceof StandaloneDeletionJournalError) {
        throw serviceError('deletion_recovery_compromised', sessionId);
      }
      throw error;
    }
    if (!journal) return 'none';

    if (await this.options.hasForeignSessionOwner(runtime, sessionId)) {
      throw serviceError('deletion_recovery_compromised', sessionId);
    }

    try {
      runtime.bridge.getSessionSummary(sessionId);
      throw serviceError('deletion_recovery_compromised', sessionId);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }

    const record = journal.prepared;
    const expected =
      record.directory.kind === 'present'
        ? await this.options.workspace.createStandaloneDeletionExpectation(
            sessionId,
            record.directory,
          )
        : undefined;
    const paths = await this.options.workspace.inspectStandaloneDeletionPaths(
      sessionId,
      expected,
    );
    if (paths.status === 'compromised') {
      throw serviceError('deletion_recovery_compromised', sessionId);
    }

    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const lease = await this.acquireLifecycleLease(
        service,
        record.storageSessionId,
      );
      const mapRecoveryError = (error: unknown): never => {
        if (error instanceof StandaloneSessionServiceError) throw error;
        if (error instanceof SessionTranscriptDurabilityError) {
          throw serviceError('transcript_deletion_outcome_unknown', sessionId);
        }
        if (
          error instanceof ConversationDirectoryIdentityError ||
          error instanceof SessionStorageEntryError ||
          error instanceof StandaloneDeletionJournalError
        ) {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        throw serviceError(
          'working_directory_recovery_failed',
          sessionId,
          true,
        );
      };

      let durable: StoredStandaloneState;
      try {
        durable = await this.inspectStoredStandalone(runtime, sessionId);
        await lease.assertOwnedAndUnchanged();
        if (durable.kind === 'conflict' || durable.kind === 'foreign') {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        // 【補足】旧形式（v1）ジャーナルは削除を完遂する情報を持たないため、ロールバック専用。
        // トランスクリプトが既に消えていれば結果不明（outcome_unknown）、場所がずれていれば改ざん扱い。
        if (record.version === 1 && durable.kind !== 'standalone') {
          const physical =
            await service.getSessionTranscriptLocationForLifecycle(
              record.storageSessionId,
            );
          if (physical === undefined) {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical !== record.transcriptLocation) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (record.directory.kind === 'absent') {
            if (paths.status !== 'absent') {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          } else if (paths.status === 'staged') {
            await this.options.workspace.restoreStagedStandaloneDirectory(
              sessionId,
              expected!,
            );
          } else if (paths.status !== 'normal') {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          await this.options.workspace.confirmStandaloneRootDurability(root);
          await lease.assertOwnedAndUnchanged();
          if (
            !(await this.releaseLifecycleLease(lease, record.storageSessionId))
          ) {
            throw serviceError(
              'working_directory_recovery_failed',
              sessionId,
              true,
            );
          }
          try {
            await this.options.deletionJournal.clear(sessionId, root);
          } catch (error) {
            return mapRecoveryError(error);
          }
          return 'rolled-back';
        }
        // 【補足】standalone として健在 = トランスクリプト削除前に中断した → ディレクトリを戻してロールバック。
        // それ以外（missing）= トランスクリプトは削除済みまたは削除途中 → v2 ジャーナルの情報で削除を完遂する。
        if (durable.kind === 'standalone') {
          if (
            durable.storageSessionId !== record.storageSessionId ||
            durable.location !== record.transcriptLocation ||
            durable.source.metadata.parentSessionId !== undefined
          ) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (record.directory.kind === 'absent') {
            if (paths.status !== 'absent') {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          } else if (paths.status === 'staged') {
            await this.options.workspace.restoreStagedStandaloneDirectory(
              sessionId,
              expected!,
            );
          } else if (paths.status !== 'normal') {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          await this.options.workspace.confirmStandaloneRootDurability(root);
          await lease.assertOwnedAndUnchanged();
        } else {
          if (record.version !== 2) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          const physical =
            await service.getSessionTranscriptLocationForLifecycle(
              record.storageSessionId,
            );
          if (
            physical === 'conflict' ||
            (physical !== undefined && physical !== record.transcriptLocation)
          ) {
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          if (physical === record.transcriptLocation) {
            const removed = await service.removeSessionTranscriptForLifecycle(
              record.storageSessionId,
              record.transcriptLocation,
              record.transcriptParent,
              {
                assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
                assertCanMutate: () =>
                  this.options.assertRuntimeCurrent(runtime),
              },
            );
            if (
              !removed ||
              (await service.getSessionTranscriptLocationForLifecycle(
                record.storageSessionId,
              )) !== undefined
            ) {
              throw serviceError('deletion_recovery_compromised', sessionId);
            }
          }
          await service.confirmSessionTranscriptDeletionForLifecycle(
            record.transcriptLocation,
            record.transcriptParent,
          );
        }
      } catch (error) {
        await this.releaseLifecycleLease(lease, record.storageSessionId);
        return mapRecoveryError(error);
      }

      if (durable.kind === 'standalone') {
        if (
          !(await this.releaseLifecycleLease(lease, record.storageSessionId))
        ) {
          throw serviceError(
            'working_directory_recovery_failed',
            sessionId,
            true,
          );
        }
        try {
          await this.options.deletionJournal.clear(sessionId, root);
        } catch (error) {
          return mapRecoveryError(error);
        }
        return 'rolled-back';
      }

      // 【補足】ここから先は「削除コミット済み」の後片付け。失敗しても削除自体は取り消さず、
      // cleanupPending として記録する（ジャーナルを残して次回の回復で再試行させる）。
      // ただしディレクトリ同一性の違反（ConversationDirectoryIdentityError）は改ざんの疑いなので即エラー。
      let cleanupPending = false;
      if (record.directory.kind === 'absent') {
        if (paths.status !== 'absent') {
          await this.releaseLifecycleLease(lease, record.storageSessionId);
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
        try {
          await this.options.workspace.confirmStandaloneRootDurability(root);
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      } else if (paths.status === 'staged') {
        try {
          await this.options.workspace.removeStagedStandaloneDirectory(
            sessionId,
            expected!,
          );
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      } else if (paths.status !== 'absent') {
        await this.releaseLifecycleLease(lease, record.storageSessionId);
        throw serviceError('deletion_recovery_compromised', sessionId);
      } else {
        try {
          await this.options.workspace.confirmStandaloneRootDurability(root);
        } catch (error) {
          if (error instanceof ConversationDirectoryIdentityError) {
            await this.releaseLifecycleLease(lease, record.storageSessionId);
            throw serviceError('deletion_recovery_compromised', sessionId);
          }
          cleanupPending = true;
        }
      }
      let cleanupOwnershipLost = false;
      try {
        await service.cleanupRemovedSessionStateForLifecycle(
          record.storageSessionId,
          {
            assertCanMutate: () => this.options.assertRuntimeCurrent(runtime),
            assertCleanupOwned: () => {
              this.options.assertRuntimeCurrent(runtime);
              lease.assertCleanupOwned();
            },
          },
        );
      } catch (error) {
        cleanupPending = true;
        cleanupOwnershipLost =
          error instanceof SessionWriterError ||
          error instanceof ConversationRuntimeOwnershipError;
      }
      if (!cleanupOwnershipLost) {
        try {
          await runtime.bridge.deleteSessionAttachments(sessionId, {
            assertCanCommit: () => this.options.assertRuntimeCurrent(runtime),
          });
        } catch {
          cleanupPending = true;
        }
      }
      if (!(await this.releaseLifecycleLease(lease, record.storageSessionId))) {
        cleanupPending = true;
      }
      if (!cleanupPending) {
        try {
          await this.options.deletionJournal.clear(sessionId, root);
        } catch {
          cleanupPending = true;
        }
      }
      this.directoryStates.delete(sessionId);
      runtime.bridge.markSessionCatalogChanged();
      this.options.invalidateSessionListCache(runtime);
      if (cleanupPending) {
        if (allowCommittedCleanupPending) return 'cleanup-pending';
        throw serviceError(
          'working_directory_recovery_failed',
          sessionId,
          true,
        );
      }
      return 'committed';
    });
  }

  // 【補足】ディスク上のセッション状態を StoredStandaloneState に分類して返す（例外ではなく値で返す）。
  // runWithWorkspaceRuntimeStorage() は、この runtime のセッション保存先を前提に処理を走らせるためのラッパー
  // （workspace-runtime-storage.ts）。大文字小文字だけ違う ID が複数あれば SessionIdCaseConflictError → conflict。
  private async inspectStoredStandalone(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<StoredStandaloneState> {
    try {
      return await runWithWorkspaceRuntimeStorage(runtime, async () => {
        const service = createWorkspaceRuntimeSessionService(runtime);
        const storageSessionId =
          await service.findSessionIdIgnoringCase(sessionId);
        if (storageSessionId === undefined) return { kind: 'missing' };
        const location = await service.getSessionLocation(storageSessionId);
        if (location === 'conflict') return { kind: 'conflict' };
        if (location !== 'active' && location !== 'archived') {
          return { kind: 'missing' };
        }
        const source = await readLoadableConversationSession(
          storageSessionId,
          service,
        );
        if (source?.kind !== 'standalone') return { kind: 'foreign' };
        return {
          kind: 'standalone',
          storageSessionId,
          location,
          source,
        };
      });
    } catch (error) {
      if (error instanceof SessionIdCaseConflictError) {
        return { kind: 'conflict' };
      }
      throw error;
    }
  }

  private async acquireLifecycleLease(
    service: SessionService,
    storageSessionId: string,
  ): Promise<SessionWriterLease> {
    // 【補足】ライフサイクル操作（改名・アーカイブ・削除など）用に、トランスクリプトの書き込みリースを取得する。
    // 1. 以前の解放に失敗したリースが残っていれば、先に再解放を試みる（解放できなければ取得不可エラー）。
    // 2. 通常の書き込みリースを取得。既に他の書き手がいる等で取れなければ、メンテナンス用リースで代替する
    //    （【推測】メンテナンスリースは書き手が生きていても後片付け系の操作を許すための弱いリース）。
    const pendingKey = normalizeSessionIdForLookup(storageSessionId);
    const pending = this.pendingLifecycleLeaseReleases.get(pendingKey);
    if (
      pending &&
      !(await this.releaseLifecycleLease(pending, storageSessionId)) &&
      this.pendingLifecycleLeaseReleases.get(pendingKey) === pending
    ) {
      throw new SessionWriterUnavailableError({
        message: 'A previous session writer lease is still being released.',
      });
    }
    // Parent-side lifecycle and maintenance acquisitions on the
    // Conversations runtime share the ACP writer's hardened local policy so a
    // provably dead same-domain writer does not fence recovery forever.
    //
    // 日本語
    // Conversations runtime 上で親（デーモン）側が行うライフサイクル用・メンテナンス用のリース取得は、
    // ACP の書き手と同じ強化されたローカルポリシーを共有する。これにより、同じドメインの書き手が
    // 確実に死んでいる場合に、そのリースが回復処理を永遠に締め出すことがない。
    // 【補足】`as const` はリテラル型（'daemon' など）を string に広げずに保持させる指定。
    const leaseOptions = {
      processKind: 'daemon' as const,
      reclaimPolicy: 'local' as const,
      takeoverPolicy: 'certified' as const,
    };
    try {
      return await service.acquireSessionWriterLease(
        storageSessionId,
        leaseOptions,
      );
    } catch (error) {
      if (
        !(error instanceof SessionWriterUnavailableError) &&
        !(error instanceof SessionTranscriptChangedError)
      ) {
        throw error;
      }
      return service.acquireSessionMaintenanceLease(
        storageSessionId,
        leaseOptions,
      );
    }
  }

  private async releaseLifecycleLease(
    lease: SessionWriterLease,
    storageSessionId: string,
  ): Promise<boolean> {
    // 【補足】リースを解放する（最大 2 回試行）。戻り値 true=解放成功、false=失敗または既に失われていた。
    // 失敗して未解放（または解放の永続化が未確認）のまま残ったリースは pendingLifecycleLeaseReleases に登録し、
    // 次の acquireLifecycleLease() で再解放させる。SessionWriterLostError（リースが既に奪われた）は再試行しない。
    const pendingKey = normalizeSessionIdForLookup(storageSessionId);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await lease.release();
        if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
          this.pendingLifecycleLeaseReleases.delete(pendingKey);
        }
        return true;
      } catch (error) {
        if (error instanceof SessionWriterLostError) {
          if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
            this.pendingLifecycleLeaseReleases.delete(pendingKey);
          }
          return false;
        }
        // The lease clears retryable terminal failures itself.
        // （訳）再試行可能な終端的失敗はリース自身が後始末する。
      }
    }
    if (!lease.isReleased || lease.isReleaseDurabilityPending) {
      this.pendingLifecycleLeaseReleases.set(pendingKey, lease);
    } else if (this.pendingLifecycleLeaseReleases.get(pendingKey) === lease) {
      this.pendingLifecycleLeaseReleases.delete(pendingKey);
    }
    return false;
  }

  // 【補足】一括操作用: 1〜100 件の ID を検証し、正規化後の重複を除いて元の順序で返す。
  private parseSessionIds(rawSessionIds: string[]): string[] {
    if (rawSessionIds.length === 0 || rawSessionIds.length > 100) {
      throw invalidRequest();
    }
    const sessionIds: string[] = [];
    const seen = new Set<string>();
    for (const rawSessionId of rawSessionIds) {
      const { sessionId } = parseRequiredSessionId(rawSessionId);
      if (!seen.has(sessionId)) {
        seen.add(sessionId);
        sessionIds.push(sessionId);
      }
    }
    return sessionIds;
  }

  // 【補足】表示名の検証: 空白のみ不可・256 文字以内・制御文字（\p{Cc}: Unicode の Control カテゴリ）を含まない。
  // 型注釈は string だが、HTTP 由来の値は実行時に別の型かもしれないので typeof も確認している。
  private assertDisplayName(displayName: string): void {
    if (
      typeof displayName !== 'string' ||
      displayName.trim().length === 0 ||
      displayName.length > 256 ||
      /\p{Cc}/u.test(displayName)
    ) {
      throw new StandaloneSessionServiceError(
        'invalid_request',
        undefined,
        '`displayName` must be a non-empty string of at most 256 characters without control characters.',
      );
    }
  }

  // 【補足】ディスク上にトップレベル standalone セッションとして存在することを要求する。
  // 存在しなければ not_found、standalone でない・保存 ID の綴りが正規化 ID と違う・親がある場合は conflict。
  private async requireTopLevelStoredStandalone(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<Extract<StoredStandaloneState, { kind: 'standalone' }>> {
    const durable = await this.inspectStoredStandalone(runtime, sessionId);
    if (durable.kind === 'missing') {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    if (
      durable.kind !== 'standalone' ||
      durable.storageSessionId.toLowerCase() !== sessionId ||
      durable.source.metadata.parentSessionId !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    return durable;
  }

  // 【補足】ライブ（ブリッジ上）のセッションが、トップレベル standalone の性質を持つか確認する
  // （sourceType='standalone'、sourceId/親/worktree/branch なし）。違えば同じ ID の別物とみなし conflict。
  private assertMatchingLiveStandalone(
    live: BridgeSessionSummary,
    durable: Extract<StoredStandaloneState, { kind: 'standalone' }>,
    sessionId: string,
  ): void {
    if (
      live.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      live.sourceId !== undefined ||
      live.parentSessionId !== undefined ||
      durable.source.metadata.parentSessionId !== undefined ||
      live.worktree !== undefined ||
      live.branch !== undefined
    ) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
  }

  // 【補足】アーカイブ/削除の前に、ライブセッションがあれば閉じる。
  // プロンプト実行中や接続中クライアントがいれば session_busy（retryable）。killSession は
  // requireZeroAttaches=true で「誰も接続していない場合のみ」終了させる。閉じたあとも残っていれば busy。
  // 閉じたら directoryStates の束縛情報（agentBound）を捨て、ディレクトリ記録（pinned）だけ残す。
  private async closeLiveStandaloneIfPresent(
    runtime: WorkspaceRuntime,
    durable: Extract<StoredStandaloneState, { kind: 'standalone' }>,
    sessionId: string,
  ): Promise<void> {
    let live: BridgeSessionSummary;
    try {
      live = runtime.bridge.getSessionSummary(sessionId);
    } catch (error) {
      if (error instanceof SessionNotFoundError) return;
      throw error;
    }
    this.assertMatchingLiveStandalone(live, durable, sessionId);
    if (live.hasActivePrompt || live.clientCount > 0) {
      throw serviceError('session_busy', sessionId, true);
    }
    try {
      const closed = await runtime.bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
      if (!closed) throw serviceError('session_busy', sessionId, true);
    } catch (error) {
      if (error instanceof StandaloneSessionServiceError) throw error;
      throw serviceError('session_busy', sessionId, true);
    }
    try {
      runtime.bridge.getSessionSummary(sessionId);
      throw serviceError('session_busy', sessionId, true);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }
    const directory = this.directoryStates.get(sessionId);
    if (directory) {
      this.directoryStates.set(sessionId, { pinned: directory.pinned });
    }
  }

  // 【補足】一括操作で 1 件失敗したときのエラーを、応答用の { sessionId, code, message } に変換する。
  // 想定外のエラーは内部情報を漏らさないよう汎用の operation_failed メッセージに置き換える。
  private batchError(sessionId: string, error: unknown): StandaloneBatchError {
    if (error instanceof StandaloneSessionServiceError) {
      return { sessionId, code: error.code, message: error.message };
    }
    // Preserve the session-writer protocol kind so a batch caller can
    // distinguish a fenced same-session conflict from a storage failure.
    // （訳）セッション書き手プロトコルのエラー種別をそのまま残し、一括操作の呼び出し側が
    // 「同一セッションの書き込み権争いで締め出された」のか「ストレージ障害」なのかを区別できるようにする。
    if (error instanceof SessionWriterError) {
      return { sessionId, code: error.errorKind, message: error.message };
    }
    const mapped = serviceError(
      'standalone_session_operation_failed',
      sessionId,
    );
    return { sessionId, code: mapped.code, message: mapped.message };
  }

  // 【補足】アーカイブ/アンアーカイブが例外で終わっても、実際にはディスク上の移動が完了している場合がある。
  // 期待した場所（expectedLocation）に移っていればカタログ変更通知と一覧キャッシュ無効化だけ行う（ベストエフォート）。
  private async reconcileCatalogAfterLifecycleError(
    runtime: WorkspaceRuntime,
    sessionId: string,
    expectedLocation: 'active' | 'archived',
  ): Promise<void> {
    try {
      const durable = await this.inspectStoredStandalone(runtime, sessionId);
      if (
        durable.kind !== 'standalone' ||
        durable.location !== expectedLocation
      ) {
        return;
      }
      runtime.bridge.markSessionCatalogChanged();
      this.options.invalidateSessionListCache(runtime);
    } catch {
      return;
    }
  }

  // 【補足】一括アーカイブ。ID ごとに排他ロックを取り、次の順で処理する:
  //   1. 削除ジャーナルの回復 → トップレベル standalone の存在確認（既にアーカイブ済みなら alreadyArchived）
  //   2. ライブセッションを閉じる（busy ならエラー）
  //   3. 書き込みリースを取得し、リース保持下で状態を再確認してから archiveSessions() でトランスクリプトを移動
  //      （ロック取得前後で状態が変わっている可能性を潰す「ダブルチェック」）
  //   4. リースを解放（失敗すれば SessionWriterUnavailableError）
  // 成功時はカタログ変更を通知し、一覧キャッシュを無効化する。unarchiveMany() も同じ構造で方向が逆。
  // `result[outcome].push(...)` は outcome の文字列をキーとして結果オブジェクトの配列を選ぶ書き方。
  private async archiveMany(
    sessionIds: string[],
  ): Promise<ArchiveStandaloneSessionsResult> {
    const result: ArchiveStandaloneSessionsResult = {
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
              const durable = await this.requireTopLevelStoredStandalone(
                runtime,
                sessionId,
              );
              if (durable.location === 'archived') return 'alreadyArchived';
              await this.closeLiveStandaloneIfPresent(
                runtime,
                durable,
                sessionId,
              );
              return runWithWorkspaceRuntimeStorage(runtime, async () => {
                const service = createWorkspaceRuntimeSessionService(runtime);
                const lease = await this.acquireLifecycleLease(
                  service,
                  durable.storageSessionId,
                );
                let archiveOutcome: 'archived' | 'alreadyArchived';
                try {
                  const locked = await this.requireTopLevelStoredStandalone(
                    runtime,
                    sessionId,
                  );
                  if (locked.location === 'archived') {
                    archiveOutcome = 'alreadyArchived';
                  } else {
                    await lease.assertOwnedAndUnchanged();
                    const archived = await service.archiveSessions(
                      [locked.storageSessionId],
                      {
                        knownLocation: 'active',
                        resolveConflicts: false,
                        assertStorageUnchanged: () =>
                          lease.assertOwnedAndUnchanged(),
                        assertCanMutate: () =>
                          this.options.assertRuntimeCurrent(runtime),
                        assertCleanupOwned: () => {
                          this.options.assertRuntimeCurrent(runtime);
                          lease.assertCleanupOwned();
                        },
                      },
                    );
                    if (archived.errors[0]) throw archived.errors[0].error;
                    archiveOutcome =
                      archived.archived.length > 0
                        ? 'archived'
                        : 'alreadyArchived';
                  }
                } catch (error) {
                  await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  );
                  throw error;
                }
                if (
                  !(await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  ))
                ) {
                  throw new SessionWriterUnavailableError();
                }
                return archiveOutcome;
              });
            },
          );
          result[outcome].push(sessionId);
          runtime.bridge.markSessionCatalogChanged();
          this.options.invalidateSessionListCache(runtime);
        } catch (error) {
          await this.reconcileCatalogAfterLifecycleError(
            runtime,
            sessionId,
            'archived',
          );
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  private async unarchiveMany(
    sessionIds: string[],
  ): Promise<UnarchiveStandaloneSessionsResult> {
    const result: UnarchiveStandaloneSessionsResult = {
      unarchived: [],
      alreadyActive: [],
      notFound: [],
      errors: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            async () => {
              await this.reconcileDeletionUnderExclusive(runtime, sessionId);
              const durable = await this.requireTopLevelStoredStandalone(
                runtime,
                sessionId,
              );
              if (durable.location === 'active') return 'alreadyActive';
              // 【補足】アーカイブ済みなのにライブセッションが存在するのは矛盾なので conflict。
              try {
                runtime.bridge.getSessionSummary(sessionId);
                throw serviceError('standalone_session_conflict', sessionId);
              } catch (error) {
                if (!(error instanceof SessionNotFoundError)) throw error;
              }
              return runWithWorkspaceRuntimeStorage(runtime, async () => {
                const service = createWorkspaceRuntimeSessionService(runtime);
                const lease = await this.acquireLifecycleLease(
                  service,
                  durable.storageSessionId,
                );
                let unarchiveOutcome: 'unarchived' | 'alreadyActive';
                try {
                  const locked = await this.requireTopLevelStoredStandalone(
                    runtime,
                    sessionId,
                  );
                  if (locked.location === 'active') {
                    unarchiveOutcome = 'alreadyActive';
                  } else {
                    await lease.assertOwnedAndUnchanged();
                    const unarchived = await service.unarchiveSessions(
                      [locked.storageSessionId],
                      {
                        knownLocation: 'archived',
                        resolveConflicts: false,
                        assertStorageUnchanged: () =>
                          lease.assertOwnedAndUnchanged(),
                        assertCanMutate: () =>
                          this.options.assertRuntimeCurrent(runtime),
                        assertCleanupOwned: () => {
                          this.options.assertRuntimeCurrent(runtime);
                          lease.assertCleanupOwned();
                        },
                      },
                    );
                    if (unarchived.errors[0]) throw unarchived.errors[0].error;
                    unarchiveOutcome =
                      unarchived.unarchived.length > 0
                        ? 'unarchived'
                        : 'alreadyActive';
                  }
                } catch (error) {
                  await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  );
                  throw error;
                }
                if (
                  !(await this.releaseLifecycleLease(
                    lease,
                    durable.storageSessionId,
                  ))
                ) {
                  throw new SessionWriterUnavailableError();
                }
                return unarchiveOutcome;
              });
            },
          );
          result[outcome].push(sessionId);
          runtime.bridge.markSessionCatalogChanged();
          this.options.invalidateSessionListCache(runtime);
        } catch (error) {
          await this.reconcileCatalogAfterLifecycleError(
            runtime,
            sessionId,
            'active',
          );
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  // 【補足】一括削除。ID ごとに排他ロック下で deleteUnderExclusive() を実行し、結果を
  // removed / notFound / errors / fileCleanupPending に振り分ける。
  private async deleteMany(
    sessionIds: string[],
  ): Promise<DeleteStandaloneSessionsResult> {
    const result: DeleteStandaloneSessionsResult = {
      removed: [],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    };
    const runtime = await this.options.ensureRuntime();
    await this.options.runRuntimeActivity(runtime, async () => {
      await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
      await this.reconcilePendingDeletions(runtime);
      for (const sessionId of sessionIds) {
        try {
          const outcome = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            () => this.deleteUnderExclusive(runtime, sessionId),
          );
          if (outcome === 'notFound') {
            result.notFound.push(sessionId);
          } else {
            result.removed.push(sessionId);
            if (outcome === 'cleanupPending') {
              result.fileCleanupPending.push(sessionId);
            }
          }
        } catch (error) {
          if (
            error instanceof StandaloneSessionServiceError &&
            error.code === 'standalone_session_not_found'
          ) {
            result.notFound.push(sessionId);
          } else {
            result.errors.push(this.batchError(sessionId, error));
          }
        }
      }
    });
    return result;
  }

  private async deleteUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<'removed' | 'cleanupPending' | 'notFound'> {
    // 【補足】1 セッションの削除本体（クラッシュしても回復できるジャーナル方式）。手順:
    //   0. 前回の中断した削除があれば回復（完遂済みならそのまま removed / cleanupPending を返す）。
    //   1. 存在確認、他 runtime の所有がないこと、ライブセッションを閉じる。
    //   2. 書き込みリースを取得し、状態を再確認。作業ディレクトリの同一性を新たに取り直す。
    //   3. ジャーナルに 'prepared' を書く → ディレクトリを "<name>.deleting" に改名（退避）→ 'staged' を書く。
    //   4. トランスクリプトを削除（＝コミットポイント）。失敗時はトランスクリプトの実在を確認し、
    //      残っていればロールバック（transcript_deletion_failed, retryable）、消えていれば削除の永続化を確認して続行、
    //      判定不能なら transcript_deletion_outcome_unknown（ジャーナルを残し、次回回復に委ねる）。
    //   5. 付随状態・添付ファイル・退避ディレクトリを削除。失敗は cleanupPending。
    //   6. リース解放、ジャーナル消去、メモリ上の記録削除、カタログ変更通知。
    // finally でリース未解放なら必ず解放する（Java の try-finally と同じ）。
    const recovered = await this.reconcileDeletionUnderExclusive(
      runtime,
      sessionId,
      true,
    );
    if (recovered === 'committed') return 'removed';
    if (recovered === 'cleanup-pending') return 'cleanupPending';
    let durable: Extract<StoredStandaloneState, { kind: 'standalone' }>;
    try {
      durable = await this.requireTopLevelStoredStandalone(runtime, sessionId);
    } catch (error) {
      if (
        error instanceof StandaloneSessionServiceError &&
        error.code === 'standalone_session_not_found'
      ) {
        return 'notFound';
      }
      throw error;
    }
    if (await this.options.hasForeignSessionOwner(runtime, sessionId)) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    await this.closeLiveStandaloneIfPresent(runtime, durable, sessionId);
    const root = await this.options.workspace.assertExactRoot(
      runtime.workspaceCwd,
    );

    return runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const lease = await this.acquireLifecycleLease(
        service,
        durable.storageSessionId,
      );
      let transcriptCommitted = false;
      let directoryWasStaged = false;
      let cleanupPending = false;
      let leaseReleased = false;
      try {
        const locked = await this.requireTopLevelStoredStandalone(
          runtime,
          sessionId,
        );
        if (
          locked.storageSessionId !== durable.storageSessionId ||
          locked.location !== durable.location
        ) {
          throw serviceError('standalone_session_conflict', sessionId);
        }
        await lease.assertOwnedAndUnchanged();
        const transcriptParent =
          await service.getSessionTranscriptParentIdentityForLifecycle(
            locked.location,
          );
        // The local session was closed above and the lifecycle lease is now
        // held, so capture the directory identity fresh rather than trusting
        // a pin that may predate another participant's legitimate recreation.
        //
        // 日本語
        // ローカルのセッションは上で閉じられ、ライフサイクル用リースも保持しているので、
        // 他の参加者が正当に再作成した可能性のある以前の記録（pin）を信用せず、
        // ディレクトリの同一性をあらためて取得する。
        const pinned = this.effectiveDirectoryPin(runtime, sessionId);
        const paths =
          await this.options.workspace.inspectStandaloneDeletionPaths(
            sessionId,
            pinned,
          );
        if (paths.status === 'compromised' || paths.status === 'staged') {
          throw serviceError('working_directory_compromised', sessionId);
        }
        // 【補足】削除ジャーナル（v2）に書く内容を組み立てる。ディレクトリの通常名・退避名・device/inode、
        // トランスクリプトの場所と親ディレクトリの同一性、Conversations ルートの同一性を記録し、
        // 回復時にこれらが一致することを確認できるようにする（inode=0 の FS では inode 検証不可として記録）。
        const directory: StandaloneDeletionRecordV2['directory'] =
          paths.status === 'normal'
            ? {
                kind: 'present',
                normalName: paths.identity.name,
                stagedName: `${paths.identity.name}.deleting`,
                device: paths.identity.device,
                inode: paths.identity.inode,
                inodeVerifiable: paths.identity.inode !== 0,
              }
            : { kind: 'absent' };
        const prepared: StandaloneDeletionRecordV2 = {
          version: 2,
          phase: 'prepared',
          sessionId,
          storageSessionId: locked.storageSessionId,
          transcriptLocation: locked.location,
          transcriptParent,
          root: {
            canonicalPath: root.canonicalRoot,
            device: root.device,
            inode: root.inode,
            inodeVerifiable: root.inodeVerifiable,
          },
          directory,
        };
        await this.options.deletionJournal.writePrepared(prepared, root);
        if (paths.status === 'normal') {
          try {
            await this.options.workspace.stageStandaloneDirectory(
              sessionId,
              paths.identity,
            );
            directoryWasStaged = true;
            await this.options.deletionJournal.writeStaged(
              { ...prepared, phase: 'staged' },
              root,
            );
          } catch (error) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.identity,
            );
            throw error;
          }
        }

        try {
          transcriptCommitted =
            await service.removeSessionTranscriptForLifecycle(
              locked.storageSessionId,
              locked.location,
              prepared.transcriptParent,
              {
                assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
                assertCanMutate: () =>
                  this.options.assertRuntimeCurrent(runtime),
              },
            );
        } catch (error) {
          if (error instanceof SessionTranscriptDurabilityError) {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          let physical: SessionArchiveState | 'conflict' | undefined;
          try {
            physical = await service.getSessionTranscriptLocationForLifecycle(
              locked.storageSessionId,
            );
          } catch {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical === locked.location) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.status === 'normal' ? paths.identity : undefined,
            );
            throw serviceError('transcript_deletion_failed', sessionId, true);
          }
          if (physical === undefined) {
            try {
              await service.confirmSessionTranscriptDeletionForLifecycle(
                locked.location,
                prepared.transcriptParent,
              );
            } catch {
              throw serviceError(
                'transcript_deletion_outcome_unknown',
                sessionId,
              );
            }
            transcriptCommitted = true;
          } else {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
        }
        if (!transcriptCommitted) {
          let physical: SessionArchiveState | 'conflict' | undefined;
          try {
            physical = await service.getSessionTranscriptLocationForLifecycle(
              locked.storageSessionId,
            );
          } catch {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
          if (physical === undefined) {
            try {
              await service.confirmSessionTranscriptDeletionForLifecycle(
                locked.location,
                prepared.transcriptParent,
              );
            } catch {
              throw serviceError(
                'transcript_deletion_outcome_unknown',
                sessionId,
              );
            }
            transcriptCommitted = true;
          } else if (physical === locked.location) {
            await this.rollbackPreparedDeletion(
              sessionId,
              root,
              paths.status === 'normal' ? paths.identity : undefined,
            );
            throw serviceError('transcript_deletion_failed', sessionId, true);
          } else {
            throw serviceError(
              'transcript_deletion_outcome_unknown',
              sessionId,
            );
          }
        }

        let cleanupOwnershipLost = false;
        try {
          await service.cleanupRemovedSessionStateForLifecycle(
            locked.storageSessionId,
            {
              assertCanMutate: () => this.options.assertRuntimeCurrent(runtime),
              assertCleanupOwned: () => {
                this.options.assertRuntimeCurrent(runtime);
                lease.assertCleanupOwned();
              },
            },
          );
        } catch (error) {
          cleanupPending = true;
          cleanupOwnershipLost =
            error instanceof SessionWriterError ||
            error instanceof ConversationRuntimeOwnershipError;
        }
        if (!cleanupOwnershipLost) {
          try {
            await runtime.bridge.deleteSessionAttachments(sessionId, {
              assertCanCommit: () => this.options.assertRuntimeCurrent(runtime),
            });
          } catch {
            cleanupPending = true;
          }
          if (directoryWasStaged && paths.status === 'normal') {
            try {
              await this.options.workspace.removeStagedStandaloneDirectory(
                sessionId,
                paths.identity,
              );
            } catch {
              cleanupPending = true;
            }
          }
        }
        if (
          !(await this.releaseLifecycleLease(lease, durable.storageSessionId))
        ) {
          cleanupPending = true;
        }
        leaseReleased = true;
        if (!cleanupPending) {
          try {
            await this.options.deletionJournal.clear(sessionId, root);
          } catch {
            cleanupPending = true;
          }
        }
        this.directoryStates.delete(sessionId);
        runtime.bridge.markSessionCatalogChanged();
        this.options.invalidateSessionListCache(runtime);
        return cleanupPending ? 'cleanupPending' : 'removed';
      } finally {
        if (!leaseReleased) {
          await this.releaseLifecycleLease(lease, durable.storageSessionId);
        }
      }
    });
  }

  // 【補足】トランスクリプト削除前の段階で削除を取り消す: 退避中ディレクトリを通常名に戻し、
  // ルートの永続化（fsync 相当）を確認してからジャーナルを消す。失敗は working_directory_recovery_failed。
  private async rollbackPreparedDeletion(
    sessionId: string,
    root: ConversationDirectoryIdentity['root'],
    expected?: ConversationDirectoryIdentity,
  ): Promise<void> {
    try {
      if (expected) {
        const paths =
          await this.options.workspace.inspectStandaloneDeletionPaths(
            sessionId,
            expected,
          );
        if (paths.status === 'staged') {
          await this.options.workspace.restoreStagedStandaloneDirectory(
            sessionId,
            expected,
          );
        } else if (paths.status !== 'normal') {
          throw serviceError('deletion_recovery_compromised', sessionId);
        }
      }
      await this.options.workspace.confirmStandaloneRootDurability(root);
      await this.options.deletionJournal.clear(sessionId, root);
    } catch (error) {
      if (error instanceof StandaloneSessionServiceError) throw error;
      throw serviceError('working_directory_recovery_failed', sessionId, true);
    }
  }

  private async restore(
    action: 'load' | 'resume',
    rawSessionId: string,
    options: RestoreStandaloneSessionOptions,
    requiredPersistence: 'any' | 'legacy' = 'any',
    requiredScope: 'top-level' | 'any' = 'top-level',
  ): Promise<RestoredStandaloneSession> {
    // 【補足】セッション復元（load/resume）の本体。主な流れ:
    //   1. 削除ジャーナル回復 → ID の復元予約（同じ ID の同時作成と競合させない）→ 排他ロック取得。
    //   2. ディスク上でアクティブな standalone であることを確認（requiredPersistence/requiredScope で絞り込む）。
    //   3. 既にブリッジ上にライブセッションがあれば、その要約・イベントエポック・現在 cwd を控える。
    //      legacy 互換経路で旧形式のライブセッションが残っていれば、一旦閉じてから standalone として開き直す。
    //   4. prepareRestoreDirectory() で作業ディレクトリを確認（消えていれば、ライブセッションを閉じてから再作成）。
    //   5. ブリッジの restoreStandaloneSession() で ACP 側にセッションを復元/接続し、応答の性質を厳しく検証。
    //      期待と違えば結果を破棄して runtime を終端隔離する（信用できない状態を使い続けないため）。
    //   6. 既存の束縛がそのまま再利用できればディレクトリ再確認のみ、できなければ bindAndRelease() で束縛し直す。
    //   7. 応答を組み立て、切断時の後始末用に runtime を記録して返す。
    // 例外処理: TerminalQuarantineSignal は隔離完了を待って conflict に変換。finally で ID 予約を必ず解放。
    const { sessionId } = parseRequiredSessionId(rawSessionId);
    const runtime = await this.options.ensureRuntime();
    let reservation: { release(): void } | undefined;
    try {
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
        this.options.assertRuntimeCurrent(runtime);
        await this.reconcilePendingDeletions(runtime);
        this.options.assertRuntimeCurrent(runtime);
        reservation = this.options.requestedSessionIdAdmission.reserveRestore(
          sessionId,
          {
            bridge: runtime.bridge,
            workspaceCwd: runtime.workspaceCwd,
            workspaceId: runtime.workspaceId,
          },
        );
        this.options.assertRuntimeCurrent(runtime);
        return this.options.lifecycle.runExclusiveAfterShared(
          sessionId,
          async () => {
            await this.reconcileDeletionUnderExclusive(runtime, sessionId);
            const durable = await this.assertActiveStandaloneSession(
              runtime,
              sessionId,
              requiredPersistence,
              requiredScope,
            );

            let existing: BridgeSessionSummary | undefined;
            let existingEpoch: string | undefined;
            let existingCurrentCwd: string | undefined;
            try {
              existing = runtime.bridge.getSessionSummary(sessionId);
              this.options.assertRuntimeCurrent(runtime);
              existingEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
              this.options.assertRuntimeCurrent(runtime);
              existingCurrentCwd =
                runtime.bridge.getSessionCurrentCwd(sessionId);
              this.options.assertRuntimeCurrent(runtime);
            } catch (error) {
              if (!(error instanceof SessionNotFoundError)) throw error;
              // 【補足】要約は取れたのにエポック/cwd 取得時に消えた = 途中で状態が変わった不整合なので隔離する。
              if (existing) this.beginTerminalQuarantine(runtime);
            }
            const existingIsLegacyStandalone =
              existing !== undefined &&
              requiredPersistence === 'legacy' &&
              existing.sourceId === undefined &&
              (existing.sourceType === undefined ||
                existing.sourceType === 'default') &&
              normalizeSessionIdForLookup(existing.parentSessionId ?? '') ===
                normalizeSessionIdForLookup(
                  durable.source.metadata.parentSessionId ?? '',
                ) &&
              existing.worktree === undefined &&
              existing.branch === undefined;
            if (existing && existingIsLegacyStandalone) {
              if (existing.hasActivePrompt || existing.clientCount > 0) {
                throw serviceError('session_busy', sessionId, true);
              }
              try {
                const closed = await runtime.bridge.killSession(sessionId, {
                  requireZeroAttaches: true,
                });
                this.options.assertRuntimeCurrent(runtime);
                if (!closed) {
                  throw serviceError('session_busy', sessionId, true);
                }
              } catch (error) {
                if (error instanceof StandaloneSessionServiceError) throw error;
                throw serviceError('session_busy', sessionId, true);
              }
              existing = undefined;
              existingEpoch = undefined;
              existingCurrentCwd = undefined;
            }
            if (
              existing &&
              (existing.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
                existing.sourceId !== undefined ||
                normalizeSessionIdForLookup(existing.parentSessionId ?? '') !==
                  normalizeSessionIdForLookup(
                    durable.source.metadata.parentSessionId ?? '',
                  ) ||
                existing.worktree !== undefined ||
                existing.branch !== undefined)
            ) {
              throw serviceError('standalone_session_conflict', sessionId);
            }
            const prepared = await this.prepareRestoreDirectory(
              runtime,
              sessionId,
              async () => {
                if (!existing) return;
                if (existing.hasActivePrompt || existing.clientCount > 0) {
                  throw serviceError('session_busy', sessionId, true);
                }
                try {
                  const closed = await runtime.bridge.killSession(sessionId, {
                    requireZeroAttaches: true,
                  });
                  this.options.assertRuntimeCurrent(runtime);
                  if (!closed) {
                    throw serviceError('session_busy', sessionId, true);
                  }
                } catch (error) {
                  if (error instanceof StandaloneSessionServiceError) {
                    throw error;
                  }
                  throw serviceError('session_busy', sessionId, true);
                }
                existing = undefined;
                existingEpoch = undefined;
                existingCurrentCwd = undefined;
              },
            );
            this.options.assertRuntimeCurrent(runtime);
            // 【補足】既存ライブセッションの束縛が、このデーモンが確定させたもの（同じディレクトリ・同じエポック・
            // cwd 一致）なら再利用可能。再利用できないのにプロンプト実行中なら、cwd を変えられないので busy。
            const reusableBeforeAttach =
              existingEpoch !== undefined &&
              this.isReusableBinding(
                sessionId,
                prepared.identity,
                existingEpoch,
              ) &&
              existingCurrentCwd !== undefined &&
              isSameConversationPath(
                existingCurrentCwd,
                prepared.identity.canonicalPath,
              );
            if (existing?.hasActivePrompt && !reusableBeforeAttach) {
              throw serviceError('session_busy', sessionId, true);
            }

            this.options.assertRuntimeCurrent(runtime);
            // 【補足】ブリッジへの復元要求。履歴関連（historyPageSize/リプレイモード）は load のときだけ渡し、
            // load では historyReplay: 'response'（履歴を HTTP 応答に含める）を指定する。
            const request: BridgeStandaloneRestoreSessionRequest = {
              sessionId,
              workspaceCwd: runtime.workspaceCwd,
              ...(durable.source.metadata.parentSessionId !== undefined
                ? {
                    parentSessionId: normalizeSessionIdForLookup(
                      durable.source.metadata.parentSessionId,
                    ),
                  }
                : {}),
              ...(options.clientId !== undefined
                ? { clientId: options.clientId }
                : {}),
              ...(action === 'load' && options.historyPageSize !== undefined
                ? { historyPageSize: options.historyPageSize }
                : {}),
              ...(action === 'load' && options.compactedReplayMode !== undefined
                ? { compactedReplayMode: options.compactedReplayMode }
                : {}),
              ...(action === 'load' && options.liveReplayMode !== undefined
                ? { liveReplayMode: options.liveReplayMode }
                : {}),
              ...(options.hideInheritedHistory !== undefined
                ? { hideInheritedHistory: options.hideInheritedHistory }
                : {}),
              ...(options.approvalMode !== undefined
                ? { approvalMode: options.approvalMode }
                : {}),
              ...(action === 'load' ? { historyReplay: 'response' } : {}),
            };
            const restored = await runtime.bridge.restoreStandaloneSession(
              action,
              request,
            );
            this.assertRuntimeCurrentOrQuarantine(runtime);
            // 【補足】復元結果の検証。既存セッションがあったなら「接続（attached）」、無かったなら「新規起動」で
            // あるはずで、食い違えば別の誰かが割り込んだ可能性がある。beginTerminalQuarantine() は戻り値型 never
            // （必ず例外を投げる）なので、以降のコードでは restoredSummary などが確定代入済みと型推論される。
            if (
              restored.sessionId !== sessionId ||
              restored.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              restored.sourceId !== undefined ||
              restored.worktree !== undefined ||
              restored.branch !== undefined ||
              (existing === undefined && restored.attached) ||
              (existing !== undefined && !restored.attached)
            ) {
              await this.discardUntrustedSpawnResult(runtime.bridge, restored);
              this.beginTerminalQuarantine(runtime);
            }
            let restoredSummary: BridgeSessionSummary;
            try {
              restoredSummary = runtime.bridge.getSessionSummary(sessionId);
            } catch {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }
            const expectedParent = durable.source.metadata.parentSessionId;
            if (
              restoredSummary.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              restoredSummary.sourceId !== undefined ||
              normalizeSessionIdForLookup(
                restoredSummary.parentSessionId ?? '',
              ) !== normalizeSessionIdForLookup(expectedParent ?? '') ||
              restoredSummary.worktree !== undefined ||
              restoredSummary.branch !== undefined
            ) {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }
            this.options.assertRuntimeCurrent(runtime);
            const eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
            if (existingEpoch !== undefined && existingEpoch !== eventEpoch) {
              await this.discardRestoreResult(runtime, sessionId, restored);
              this.beginTerminalQuarantine(runtime);
            }

            // 【補足】再利用できる場合はディレクトリの存在と同一性だけ再確認。できない場合は
            // bindAndRelease() でエージェントの cwd を作業ディレクトリへ移して束縛し直す
            // （プロンプト実行中なら cwd を変えられないので busy）。
            const canReuse =
              restored.attached &&
              this.isReusableBinding(
                sessionId,
                prepared.identity,
                eventEpoch,
              ) &&
              restored.currentCwd !== undefined &&
              isSameConversationPath(
                restored.currentCwd,
                prepared.identity.canonicalPath,
              );
            if (canReuse) {
              try {
                await this.assertPinnedDirectory(sessionId, prepared.identity);
              } catch (error) {
                await this.discardRestoreResult(runtime, sessionId, restored);
                throw error;
              }
            } else {
              if (restored.hasActivePrompt) {
                await this.discardRestoreResult(runtime, sessionId, restored);
                throw serviceError('session_busy', sessionId, true);
              }
              try {
                this.options.assertRuntimeCurrent(runtime);
                await this.bindAndRelease(
                  runtime,
                  sessionId,
                  prepared.identity,
                );
                restored.currentCwd = prepared.identity.canonicalPath;
              } catch (error) {
                if (error instanceof TerminalQuarantineSignal) throw error;
                await this.discardRestoreResult(runtime, sessionId, restored);
                if (error instanceof StandaloneSessionServiceError) {
                  throw error;
                }
                if (error instanceof CdWhilePromptActiveError) {
                  throw serviceError('session_busy', sessionId, true);
                }
                throw serviceError('working_directory_compromised', sessionId);
              }
            }
            this.options.assertRuntimeCurrent(runtime);
            const response: RestoredStandaloneSession = {
              ...restored,
              sessionId,
              workspaceCwd: runtime.workspaceCwd,
              currentCwd: prepared.identity.canonicalPath,
              sourceType: STANDALONE_SESSION_SOURCE_TYPE,
              context: { kind: 'standalone' },
              projectlessOutputDirectory: prepared.identity.canonicalPath,
              workingDirectory: {
                state: prepared.state,
                ...(prepared.state === 'recreated'
                  ? {
                      warnings: [
                        'The previous standalone working directory was missing and was recreated; its files could not be recovered.',
                      ],
                    }
                  : {}),
              },
            };
            this.responseRestoreRuntimes.set(response, runtime);
            return response;
          },
        );
      });
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) {
        await error.completion.catch(() => undefined);
        throw serviceError('standalone_session_conflict', sessionId);
      }
      if (error instanceof SessionIdCaseConflictError) {
        if (requiredPersistence === 'legacy') throw error;
        throw serviceError('standalone_session_conflict', sessionId);
      }
      throw error;
    } finally {
      reservation?.release();
    }
  }

  // 【補足】作成の入口群。すべて private createInternal() に委譲する。
  // - createWithInitialPrompt: 作成直後に最初のプロンプトを受理させる（live-task-service.ts の createThread() で projectless スレッドを作る際に使用）。
  // - create: POST /standalone/sessions。プロンプトなしで作成のみ。
  // - createChildWithInitialPrompt: 親セッション配下の子セッションを作り、初期プロンプトを受理させる
  //   （create-sub-session.ts 用）。初期プロンプト情報が無い結果は想定外なので outcome_unknown。
  async createWithInitialPrompt(
    request: CreateStandaloneSessionRequest,
    prompt: string,
  ): Promise<CreatedStandaloneSession> {
    const created = await this.createInternal(request, prompt);
    return {
      session: created.session,
      projectlessOutputDirectory: created.projectlessOutputDirectory,
      workingDirectory: created.workingDirectory,
    };
  }

  create(
    request: CreateStandaloneSessionRequest,
  ): Promise<CreatedStandaloneSession> {
    return this.createInternal(request);
  }

  async createChildWithInitialPrompt(
    request: CreateStandaloneChildSessionRequest,
    prompt: string,
  ): Promise<CreatedStandaloneChildSession> {
    const created = await this.createInternal(
      request,
      prompt,
      request,
      request.promptId,
    );
    if (!created.initialPrompt) {
      throw serviceError(
        'standalone_creation_outcome_unknown',
        normalizeSessionIdForLookup(request.sessionId),
      );
    }
    return { ...created, initialPrompt: created.initialPrompt };
  }

  private async createInternal(
    request: CreateStandaloneSessionRequest,
    prompt?: string,
    parentRequest?: Pick<
      CreateStandaloneChildSessionRequest,
      'parentSessionId'
    >,
    promptId: string = randomUUID(),
  ): Promise<CreatedStandaloneSessionInternal> {
    // 【補足】作成処理の外枠。主な流れ:
    //   1. startupConfig を検証・正規化し、ID を検証。子の場合は親 ID を検証（自分自身を親にはできない）。
    //   2. runtime 取得 → ルート確認 → 削除ジャーナル回復 → creating マップに登録（同 ID の同時作成は conflict）
    //      → ID の作成予約（reserveCreate: 他経路での同 ID 作成を防ぐ）。
    //   3. 子の場合は親の共有ロックを取り、親が利用可能な standalone トップレベルであることを確認してから、
    //      自分の排他ロック下で createUnderExclusive() を実行する（ロック順: 親の共有 → 子の排他）。
    // 例外処理:
    //   - TerminalQuarantineSignal → 隔離完了を待ち、standalone_creation_outcome_unknown として診断を記録。
    //   - SystemOverloadedError（負荷による受付拒否）→ 診断を記録せずそのまま再送出（503 として返す）。
    //   - その他 → 診断を記録して再送出。
    // finally: 凍結されていない自分のエントリなら creating から外し、ID 予約を解放する。
    const startupConfig = parseSessionStartupConfig(
      request.startupConfig,
      request,
    );
    request = { ...request, ...(startupConfig ? { startupConfig } : {}) };
    const { sessionId } = parseRequiredSessionId(request.sessionId);
    let entry: CreatingEntry | undefined;
    const attempt: CreationAttempt = {
      diagnostic: {
        sessionId,
        phase: 'runtime',
        reason: 'unknown',
        dispatchState: 'not_dispatched',
        cleanupOutcome: 'not_needed',
      },
    };
    try {
      if (parentRequest !== undefined)
        attempt.diagnostic.phase = 'parent_validation';
      const parentSessionId =
        parentRequest === undefined
          ? undefined
          : parseRequiredSessionId(parentRequest.parentSessionId).sessionId;
      if (parentSessionId !== undefined) {
        attempt.diagnostic.phase = 'parent_validation';
        attempt.diagnostic.relatedSessionId = parentSessionId;
        if (parentSessionId === sessionId)
          throw serviceError('standalone_session_conflict', parentSessionId);
      }
      attempt.diagnostic.phase = 'runtime';
      const runtime = await this.options.ensureRuntime();
      attempt.diagnostic.workspaceId = runtime.workspaceId;
      return await this.options.runRuntimeActivity(runtime, async () => {
        this.options.assertRuntimeCurrent(runtime);
        await this.options.workspace.assertExactRoot(runtime.workspaceCwd);
        this.options.assertRuntimeCurrent(runtime);
        await this.reconcilePendingDeletions(runtime);
        this.options.assertRuntimeCurrent(runtime);
        const creatingEntry = this.insertCreating(
          sessionId,
          runtime,
          parentSessionId === undefined ? 'top-level' : 'child',
        );
        entry = creatingEntry;
        creatingEntry.reservation =
          await this.options.requestedSessionIdAdmission.reserveCreate(
            sessionId,
            {
              bridge: runtime.bridge,
              workspaceCwd: runtime.workspaceCwd,
              workspaceId: runtime.workspaceId,
            },
          );
        this.options.assertRuntimeCurrent(runtime);
        const create = async (persistedParentSessionId?: string) => {
          const created = await this.options.lifecycle.runExclusiveAfterShared(
            sessionId,
            () =>
              this.createUnderExclusive(
                runtime,
                sessionId,
                request,
                prompt,
                promptId,
                attempt,
                persistedParentSessionId,
              ),
          );
          this.responseCreateRuntimes.set(created, runtime);
          return created;
        };
        if (parentSessionId === undefined) return create();
        return this.options.lifecycle.runSharedMany(
          [parentSessionId],
          async () => {
            attempt.diagnostic.phase = 'parent_validation';
            const persistedParentSessionId =
              await this.assertCwdReadyUnderShared(runtime, parentSessionId);
            const parent = runtime.bridge.getSessionSummary(parentSessionId);
            if (
              parent.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
              parent.sourceId !== undefined ||
              parent.parentSessionId !== undefined
            ) {
              throw serviceError(
                'standalone_session_conflict',
                parentSessionId,
              );
            }
            return create(persistedParentSessionId);
          },
        );
      });
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) {
        attempt.cause ??= error.cause ?? error;
        attempt.diagnostic.cleanupOutcome = 'unknown';
        await error.completion.then(
          () => {
            attempt.diagnostic.cleanupOutcome = 'quarantined';
          },
          () => undefined,
        );
        const outcome = serviceError(
          'standalone_creation_outcome_unknown',
          sessionId,
          false,
          attempt.cause,
        );
        this.recordCreationFailure(attempt, outcome);
        throw outcome;
      }
      const loadRefusal =
        error instanceof SystemOverloadedError
          ? error
          : error instanceof StandaloneSessionSpawnError &&
              error.cause instanceof SystemOverloadedError
            ? error.cause
            : undefined;
      if (loadRefusal) {
        // Expected backpressure, not a creation defect: answer the retryable
        // 503 without creation-failure diagnostics operators alert on.
        // （訳）想定内のバックプレッシャー（過負荷時の受付拒否）であり作成の欠陥ではない。運用者がアラートを
        // 出す作成失敗診断を記録せずに、再試行可能な 503 を返す。
        // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する Null 合体代入演算子。
        attempt.cause ??= loadRefusal;
        throw loadRefusal;
      }
      attempt.cause ??= error;
      this.recordCreationFailure(attempt, error);
      throw error;
    } finally {
      const ownedEntry = entry;
      if (
        ownedEntry &&
        ownedEntry.state !== 'quarantine-frozen' &&
        this.creating.get(sessionId) === ownedEntry
      ) {
        this.creating.delete(sessionId);
        ownedEntry.reservation?.release();
      }
    }
  }

  // 【補足】作成失敗の診断を記録する。原因エラーの型から reason を補完し（タイムアウト / 通信路切断 /
  // runtime 入れ替わり）、StandaloneSessionServiceError なら診断を添付（server/error-response.ts が
  // 500 応答時のエラー記録で creationDiagnostic を参照する）、
  // デーモンのテレメトリ（recordDaemonError / emitDaemonLog）とログに出力する。記録自体の失敗は無視する。
  private recordCreationFailure(
    attempt: CreationAttempt,
    error: unknown,
  ): void {
    const diagnostic = attempt.diagnostic;
    const cause =
      attempt.cause instanceof StandaloneSessionSpawnError
        ? attempt.cause.cause
        : attempt.cause;
    if (diagnostic.reason === 'unknown') {
      if (cause instanceof BridgeTimeoutError)
        diagnostic.reason = 'rpc_timeout';
      else if (cause instanceof BridgeChannelClosedError)
        diagnostic.reason = 'transport_closed';
      else if (cause instanceof ConversationRuntimeOwnershipError)
        diagnostic.reason = 'runtime_changed';
    }
    if (error instanceof StandaloneSessionServiceError) {
      error.creationDiagnostic = { ...diagnostic };
    }
    const message = 'Standalone session creation failed.';
    const attributes = {
      'session.id': diagnostic.sessionId,
      'creation.phase': diagnostic.phase,
      'creation.reason': diagnostic.reason,
      'creation.dispatch_state': diagnostic.dispatchState,
      'creation.cleanup_outcome': diagnostic.cleanupOutcome,
      ...(diagnostic.relatedSessionId
        ? { 'creation.related_session_id': diagnostic.relatedSessionId }
        : {}),
      ...(diagnostic.workspaceId
        ? { 'workspace.id': diagnostic.workspaceId }
        : {}),
    };
    try {
      recordDaemonError(undefined, new Error(message), attributes);
      emitDaemonLog(message, attributes);
    } catch {
      /* Diagnostics must not affect creation. */
      // （訳）診断の記録失敗が作成処理に影響してはならない。
    }
    try {
      this.options.daemonLog?.warn(message, { ...diagnostic });
    } catch {
      /* Best effort. */
      // （訳）ベストエフォート（失敗しても無視する）。
    }
  }

  // 【補足】作成中エントリを登録する。終端隔離後（terminal）は作成不可。同じ ID が作成中なら conflict（retryable）。
  private insertCreating(
    canonicalSessionId: string,
    runtime: WorkspaceRuntime,
    scope: 'top-level' | 'child',
  ): CreatingEntry {
    if (this.terminal) {
      this.options.assertRuntimeCurrent(runtime);
      throw serviceError(
        'standalone_creation_outcome_unknown',
        canonicalSessionId,
      );
    }
    if (this.creating.has(canonicalSessionId)) {
      throw serviceError(
        'standalone_session_conflict',
        canonicalSessionId,
        true,
      );
    }
    const entry: CreatingEntry = {
      canonicalSessionId,
      runtime,
      scope,
      state: 'running',
    };
    this.creating.set(canonicalSessionId, entry);
    return entry;
  }

  private async createUnderExclusive(
    runtime: WorkspaceRuntime,
    sessionId: string,
    request: CreateStandaloneSessionRequest & {
      sourceType?: string;
      sourceId?: string;
    },
    prompt: string | undefined,
    promptId: string,
    attempt: CreationAttempt,
    parentSessionId?: string,
  ): Promise<CreatedStandaloneSessionInternal> {
    // 【補足】排他ロック下での作成本体。各段階で attempt.diagnostic.phase を更新しながら進む:
    //   durable_validation : 削除ジャーナル回復、同 ID のトランスクリプトがディスクに無いことを確認
    //   directory_prepare  : 作業ディレクトリ（conversation-<hash>）を作成し同一性を記録
    //   spawn_*            : ブリッジ経由で ACP 子プロセスにセッションを起動（spawnStandaloneSession）
    //   source_persistence : 「standalone である」というメタデータがディスクに書かれたか確認
    //   model_selection    : スケジュールタスクで指定モデルが適用できなかった場合はロールバック
    //   binding            : エージェントの cwd を作業ディレクトリに束縛（＋startupConfig の適用）
    //   initial_prompt     : 初期プロンプトの受理を待つ
    // 失敗時の後始末は段階により異なる: ディスク永続化前ならロールバック（rolled_back）、
    // 束縛以降の失敗はセッションを閉じる（closed）、状態が信用できなければ終端隔離（quarantined）。
    attempt.diagnostic.phase = 'durable_validation';
    this.options.assertRuntimeCurrent(runtime);
    await this.reconcileDeletionUnderExclusive(runtime, sessionId);
    this.options.assertRuntimeCurrent(runtime);
    await this.assertPersistedSessionAbsent(runtime, sessionId);
    this.options.assertRuntimeCurrent(runtime);
    attempt.diagnostic.phase = 'directory_prepare';
    const prepared =
      await this.options.workspace.prepareStandaloneDirectory(sessionId);
    this.options.assertRuntimeCurrent(runtime);
    this.directoryStates.set(sessionId, { pinned: prepared.identity });

    attempt.diagnostic.phase = 'spawn_pre_dispatch';
    attempt.diagnostic.dispatchState = 'unknown';
    let session: BridgeSession;
    try {
      session = await runtime.bridge.spawnStandaloneSession({
        workspaceCwd: runtime.workspaceCwd,
        sessionId,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(request.modelServiceId !== undefined
          ? { modelServiceId: request.modelServiceId }
          : {}),
        ...(request.approvalMode !== undefined
          ? { approvalMode: request.approvalMode }
          : {}),
      });
    } catch (error) {
      // 【補足】起動失敗。StandaloneSessionSpawnError.dispatched で「子プロセスに要求が届いたか」が分かる。
      // 届いていない（not_dispatched）なら相手側に残骸は無いので通常エラーとして返せる。
      // 届いた/不明なら相手側の状態が分からないため、最後の beginTerminalQuarantine() で runtime を隔離する。
      attempt.cause = error;
      attempt.diagnostic.dispatchState =
        error instanceof StandaloneSessionSpawnError
          ? error.dispatched
            ? 'dispatched'
            : 'not_dispatched'
          : 'unknown';
      if (attempt.diagnostic.dispatchState !== 'not_dispatched')
        attempt.diagnostic.phase = 'spawn_dispatched';
      if (error instanceof StandaloneSessionSpawnError && !error.dispatched) {
        // A paired Bridge refuses an ID a direct creator registered after
        // shared admission. Nothing was dispatched, so nothing is rolled back,
        // and the live owner's transcript on disk is expected.
        //
        // 日本語
        // 共有の受付（admission）の後に、別の直接作成者が登録した ID を、対になるブリッジが拒否したケース。
        // 何もディスパッチされていないのでロールバックするものは無く、ディスク上にある
        // ライブ所有者のトランスクリプトは想定どおりのものである。
        // 【補足】conflict でない場合は、本当に何もディスクに書かれていないか確認し、書かれていれば隔離する。
        const conflict =
          error.cause instanceof RequestedSessionIdRejectedError &&
          error.cause.errorKind === 'session_id_conflict';
        if (!conflict) {
          try {
            await this.assertPersistedSessionAbsent(runtime, sessionId);
          } catch {
            this.beginTerminalQuarantine(runtime);
          }
        }
        if (error.cause instanceof SystemOverloadedError) {
          // Load backpressure is a retryable refusal, not a creation defect:
          // keep the 503 system_overloaded contract instead of a 500 rollback.
          // （訳）負荷によるバックプレッシャーは再試行可能な拒否であって作成の欠陥ではない。
          // 500 のロールバックエラーではなく、503 system_overloaded という API 契約を守る。
          throw error.cause;
        }
        const outcome = conflict
          ? serviceError('standalone_session_conflict', sessionId, false, error)
          : serviceError(
              'standalone_creation_rolled_back',
              sessionId,
              true,
              error,
            );
        if (!conflict) attempt.diagnostic.cleanupOutcome = 'rolled_back';
        if (error.cause instanceof AcpChildCapacityExceededError) {
          throw new StandaloneSessionServiceError(
            outcome.code,
            sessionId,
            outcome.message,
            outcome.retryable,
            {
              code: error.cause.code,
              maxConcurrentChildren: error.cause.maxConcurrentChildren,
              committedAcpChildren: error.cause.committedAcpChildren,
            },
            { cause: error },
          );
        }
        throw outcome;
      }
      this.beginTerminalQuarantine(runtime);
    }
    attempt.diagnostic.dispatchState = 'dispatched';
    attempt.diagnostic.phase = 'spawn_dispatched';
    this.assertRuntimeCurrentOrQuarantine(runtime);
    // 【補足】起動結果の検証。新規作成なのに既存へ接続（attached）した、ID が違う、standalone 以外の属性が付いた、
    // 親の永続化状態が期待と違う、のいずれかなら結果を破棄して隔離する。
    if (
      session.attached ||
      session.sessionId !== sessionId ||
      session.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      session.sourceId !== undefined ||
      session.worktree !== undefined ||
      session.branch !== undefined ||
      (parentSessionId === undefined
        ? session.parentSessionPersisted !== undefined
        : session.parentSessionPersisted !== true)
    ) {
      await this.discardUntrustedSpawnResult(runtime.bridge, session);
      this.beginTerminalQuarantine(runtime);
    }
    if (session.sourcePersisted !== true) {
      attempt.diagnostic.phase = 'source_persistence';
      attempt.diagnostic.reason = 'source_not_confirmed';
      const outcome = serviceError(
        'standalone_creation_rolled_back',
        sessionId,
        true,
      );
      attempt.cause = outcome;
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.cleanRollbackBeforePersistence(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'rolled_back';
      throw outcome;
    }
    attempt.diagnostic.phase = 'durable_validation';

    try {
      await this.assertDurableStandaloneSession(
        runtime,
        sessionId,
        parentSessionId,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      attempt.cause = error;
      this.beginTerminalQuarantine(runtime);
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (
      isScheduledTaskRunSource(request) &&
      request.modelServiceId !== undefined &&
      session.modelApplied === false
    ) {
      attempt.diagnostic.phase = 'model_selection';
      attempt.cause = serviceError('model_selection_failed', sessionId, true);
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.rollbackSessionAndDiscardDirectory(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'rolled_back';
      throw serviceError('model_selection_failed', sessionId, true);
    }
    // 【補足】束縛段階。startupConfig があれば bindAndRelease() の beforeRelease コールバック内（束縛確定後・
    // 解放前）で適用する。適用失敗（SessionStartupConfigError）ならセッションを完全にロールバックし、
    // それ以外の失敗はセッションを閉じて outcome_unknown / managed_engine_quarantined を返す。
    let initialPrompt:
      | CreatedStandaloneChildSession['initialPrompt']
      | undefined;
    const startupConfig = request.startupConfig;
    let startupPreparationFailed = false;
    attempt.diagnostic.phase = 'binding';
    try {
      await this.bindAndRelease(
        runtime,
        sessionId,
        prepared.identity,
        startupConfig
          ? async () => {
              const startupConfigApplied = await applySessionStartupConfig(
                runtime.bridge,
                sessionId,
                startupConfig,
              ).catch((error: unknown) => {
                startupPreparationFailed = isSessionStartupConfigError(error);
                throw error;
              });
              this.assertRuntimeCurrentOrQuarantine(runtime);
              session = {
                ...session,
                modelApplied: true,
                startupConfigApplied,
              };
            }
          : undefined,
      );
      if (prompt !== undefined) {
        attempt.diagnostic.phase = 'initial_prompt';
        initialPrompt = await this.admitInitialPrompt(
          runtime.bridge,
          sessionId,
          prompt,
          promptId,
        );
      }
      this.assertRuntimeCurrentOrQuarantine(runtime);
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      attempt.cause = error;
      if (startupPreparationFailed) {
        attempt.diagnostic.cleanupOutcome = 'unknown';
        await this.rollbackSessionAndDiscardDirectory(runtime, sessionId);
        attempt.diagnostic.cleanupOutcome = 'rolled_back';
        throw error;
      }
      attempt.diagnostic.cleanupOutcome = 'unknown';
      await this.closeOwnedSessionOrQuarantine(runtime, sessionId);
      attempt.diagnostic.cleanupOutcome = 'closed';
      // bindAndRelease already translates its quarantine refusals at the
      // throw site: let the classification through rather than rewrapping
      // it as a creation-outcome failure.
      //
      // 日本語
      // bindAndRelease は隔離による拒否を送出箇所で既に変換している。作成結果不明の失敗として
      // 包み直さず、その分類をそのまま通す。
      if (
        error instanceof StandaloneSessionServiceError &&
        error.code === 'managed_engine_quarantined'
      ) {
        throw error;
      }
      if (isManagedEngineQuarantineRefusal(error)) {
        throw serviceError(
          'managed_engine_quarantined',
          sessionId,
          true,
          error,
        );
      }
      throw serviceError(
        'standalone_creation_outcome_unknown',
        sessionId,
        false,
        error,
      );
    }

    try {
      runtime.bridge.markSessionCatalogChanged();
      this.options.invalidateSessionListCache(runtime);
    } catch {
      // The durable session and admitted prompt are already committed.
      // （訳）永続化済みのセッションと受理済みのプロンプトは既に確定しているので、通知の失敗は無視する。
    }
    return {
      session: {
        ...session,
        currentCwd: prepared.identity.canonicalPath,
      },
      projectlessOutputDirectory: prepared.identity.canonicalPath,
      workingDirectory: { state: 'ready' },
      ...(initialPrompt ? { initialPrompt } : {}),
    };
  }

  private async bindAndRelease(
    runtime: WorkspaceRuntime,
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
    beforeRelease?: () => Promise<void>,
  ): Promise<void> {
    // 【補足】エージェント（ACP 子プロセス）の作業ディレクトリを、記録済みディレクトリに束縛する 3 段階の手続き:
    //   1. changeSessionCwd: cwd を移す（managedRelocation='live-conversation'、同一性の期待値付き）。
    //      移動後の cwd と実ディレクトリの同一性を確認し、イベントエポックを控える。
    //   2. commitManagedConversationBinding: 子プロセス側で束縛を確定（成果物ストアの切り替え等）。
    //      失敗時は 1 回だけ再試行。解除可能な Managed エンジン隔離なら retryable エラー、それ以外は終端隔離。
    //   3. beforeRelease（任意、startupConfig 適用など）→ releaseManagedConversationBinding で束縛の保持を解放
    //      （【推測】これでプロンプト受付が可能になる）。同様に 1 回再試行。
    // 各段階の後でエポックが変わっていれば（子プロセスが再生成された）隔離する。
    // directoryStates の agentBound を released:false → true と更新し、isReusableBinding() の判定材料にする。
    const expectation = toBridgeExpectation(sessionId, pinned);
    const changed = await runtime.bridge.changeSessionCwd(sessionId, {
      path: pinned.canonicalPath,
      allowedRoots: [runtime.workspaceCwd],
      managedRelocation: 'live-conversation',
      conversationDirectoryExpectation: expectation,
    });
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (!isSameConversationPath(changed.newCwd, pinned.canonicalPath)) {
      throw serviceError('working_directory_compromised', sessionId);
    }
    await this.assertPinnedDirectory(sessionId, pinned);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    const eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    try {
      await runtime.bridge.commitManagedConversationBinding(
        sessionId,
        expectation,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      try {
        this.assertRuntimeCurrentOrQuarantine(runtime);
        await runtime.bridge.commitManagedConversationBinding(
          sessionId,
          expectation,
        );
      } catch (retryError) {
        if (retryError instanceof TerminalQuarantineSignal) {
          throw new TerminalQuarantineSignal(retryError.completion, error);
        }
        // A quarantined-engine refusal lifts once its stop proves: keeping
        // the activation retryable, not freezing the runtime that might
        // lift seconds later. Translate at the throw site, once, so every
        // caller — create and restore alike — sees one classification.
        //
        // 日本語
        // 隔離中エンジンによる拒否は、その停止が証明されれば解除される。数秒後に解除されるかもしれない
        // runtime を凍結せず、有効化（activation）を再試行可能なままにしておく。送出箇所で一度だけ変換し、
        // 作成・復元どちらの呼び出し元からも同じ分類に見えるようにする。
        if (isManagedEngineQuarantineRefusal(retryError)) {
          throw serviceError(
            'managed_engine_quarantined',
            sessionId,
            true,
            retryError,
          );
        }
        this.beginTerminalQuarantine(runtime, error);
      }
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    await this.assertPinnedDirectory(sessionId, pinned);
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (runtime.bridge.getSessionEventEpoch(sessionId) !== eventEpoch) {
      this.beginTerminalQuarantine(runtime);
    }
    this.directoryStates.set(sessionId, {
      pinned,
      agentBound: { eventEpoch, released: false },
    });
    if (beforeRelease) {
      await beforeRelease();
      this.assertRuntimeCurrentOrQuarantine(runtime);
    }
    try {
      this.assertRuntimeCurrentOrQuarantine(runtime);
      await runtime.bridge.releaseManagedConversationBinding(
        sessionId,
        expectation,
      );
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      try {
        this.assertRuntimeCurrentOrQuarantine(runtime);
        await runtime.bridge.releaseManagedConversationBinding(
          sessionId,
          expectation,
        );
      } catch (retryError) {
        if (retryError instanceof TerminalQuarantineSignal) {
          throw new TerminalQuarantineSignal(retryError.completion, error);
        }
        // Same one-shot translation as the commit arm above: the release
        // path's callers classify a liftable quarantine once.
        // （訳）上の commit 側と同じ一度きりの変換。release 経路の呼び出し元も、解除可能な隔離を一度だけ分類する。
        if (isManagedEngineQuarantineRefusal(retryError)) {
          throw serviceError(
            'managed_engine_quarantined',
            sessionId,
            true,
            retryError,
          );
        }
        this.directoryStates.set(sessionId, { pinned });
        this.beginTerminalQuarantine(runtime, error);
      }
    }
    this.assertRuntimeCurrentOrQuarantine(runtime);
    if (runtime.bridge.getSessionEventEpoch(sessionId) !== eventEpoch) {
      this.directoryStates.set(sessionId, { pinned });
      this.beginTerminalQuarantine(runtime);
    }
    this.directoryStates.set(sessionId, {
      pinned,
      agentBound: { eventEpoch, released: true },
    });
  }

  // 【補足】記録済みの作業ディレクトリが実在し、同一性（device/inode 等）が一致するかを検査する。
  // 無ければ working_directory_missing（retryable: repair-directory で回復可能）、不一致なら compromised。
  private async assertPinnedDirectory(
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
  ): Promise<void> {
    const inspected = await this.options.workspace.inspectStandaloneDirectory(
      sessionId,
      pinned,
    );
    if (inspected.status === 'missing') {
      throw serviceError('working_directory_missing', sessionId);
    }
    if (inspected.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
  }

  // 【補足】同じ ID（大文字小文字を無視）のトランスクリプトがディスクに無いことを確認する。あれば conflict。
  private async assertPersistedSessionAbsent(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    const existing = await runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).findSessionIdIgnoringCase(
        sessionId,
      ),
    );
    if (existing !== undefined) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
  }

  // 【補足】ディスク上でアクティブ（非アーカイブ）な standalone セッションであることを要求し、保存 ID と
  // メタデータを返す。requiredPersistence='legacy' なら旧形式で保存されたもののみ、requiredScope='top-level'
  // なら親なしのみを対象とし、条件外は not_found 扱い。アーカイブ済みは session_archived。
  // `as const` を付けたオブジェクトは kind がリテラル型になり、result.kind での型の絞り込みが効く。
  private async assertActiveStandaloneSession(
    runtime: WorkspaceRuntime,
    sessionId: string,
    requiredPersistence: 'any' | 'legacy' = 'any',
    requiredScope: 'top-level' | 'any' = 'top-level',
  ): Promise<{
    storageSessionId: string;
    source: LoadableConversationSession;
  }> {
    const result = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId === undefined) return { kind: 'not-found' } as const;
      const location = await service.getSessionLocation(storageSessionId);
      if (location === 'conflict') return { kind: 'conflict' } as const;
      if (location !== 'active' && location !== 'archived') {
        return { kind: 'not-found' } as const;
      }
      const source = await readLoadableConversationSession(
        storageSessionId,
        service,
      );
      if (
        source?.kind !== 'standalone' ||
        (requiredPersistence === 'legacy' && source.persistence !== 'legacy') ||
        (requiredScope === 'top-level' &&
          source.metadata.parentSessionId !== undefined)
      ) {
        return { kind: 'not-found' } as const;
      }
      if (location === 'archived') return { kind: 'archived' } as const;
      return { kind: 'active', storageSessionId, source } as const;
    });
    if (result.kind === 'conflict') {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    if (result.kind === 'archived') {
      throw serviceError('session_archived', sessionId);
    }
    if (result.kind !== 'active') {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    return result;
  }

  /**
   * A pin is authoritative only while its matching local bridge session
   * generation remains resident. A bare pin left by a terminal close, an
   * entry whose session an idle reap dropped, or a replaced event epoch is
   * daemon-local history: discard it rather than condemning a directory
   * another participant may have legitimately recreated. An indeterminate
   * bridge probe fails closed by propagating.
   *
   * 日本語
   * ディレクトリの記録（pin）が信頼できるのは、それに対応するローカルのブリッジセッションの世代が
   * まだ常駐している間だけである。終端的なクローズで残された束縛なしの pin、アイドル回収（idle reap）で
   * セッションが破棄されたエントリ、あるいはイベントエポックが入れ替わったものは、デーモンローカルの
   * 過去の記録にすぎない。他の参加者が正当に再作成した可能性のあるディレクトリを不正とみなすのではなく、
   * その pin を破棄する。ブリッジへの問い合わせ結果が確定しない場合は、例外を伝播させて安全側（fail closed）に倒す。
   *
   * 【補足】戻り値 undefined は「期待する同一性なし（現在の実物をそのまま受け入れる）」を意味し、
   * prepareRestoreDirectory() や deleteUnderExclusive() で検査の基準として使われる。
   */
  private effectiveDirectoryPin(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): ConversationDirectoryIdentity | undefined {
    const state = this.directoryStates.get(sessionId);
    if (!state) return undefined;
    const bound = state.agentBound;
    if (!bound) {
      this.directoryStates.delete(sessionId);
      return undefined;
    }
    let eventEpoch: string;
    try {
      eventEpoch = runtime.bridge.getSessionEventEpoch(sessionId);
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        this.directoryStates.delete(sessionId);
        return undefined;
      }
      throw error;
    }
    if (eventEpoch !== bound.eventEpoch) {
      this.directoryStates.delete(sessionId);
      return undefined;
    }
    return state.pinned;
  }

  // 【補足】復元前に作業ディレクトリを用意する。有効な pin があればそれと照合し、
  // 存在して一致すれば 'ready'、無ければ beforeRecreate（既存ライブセッションを閉じる処理）を実行してから
  // 空のディレクトリを作り直して 'recreated'（中のファイルは復元できない旨の警告が応答に付く）。
  private async prepareRestoreDirectory(
    runtime: WorkspaceRuntime,
    sessionId: string,
    beforeRecreate?: () => Promise<void>,
  ): Promise<PreparedRestoreDirectory> {
    const expected = this.effectiveDirectoryPin(runtime, sessionId);
    const inspected = await this.options.workspace.inspectStandaloneDirectory(
      sessionId,
      expected,
    );
    if (inspected.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
    if (inspected.status === 'ready') {
      if (!this.directoryStates.get(sessionId)) {
        this.directoryStates.set(sessionId, { pinned: inspected.identity });
      }
      return { identity: inspected.identity, state: 'ready' };
    }

    await beforeRecreate?.();
    const ensured = await this.options.workspace.ensureStandaloneDirectory(
      sessionId,
      expected,
    );
    if (ensured.status === 'compromised') {
      throw serviceError('working_directory_compromised', sessionId);
    }
    this.directoryStates.set(sessionId, { pinned: ensured.identity });
    return { identity: ensured.identity, state: 'recreated' };
  }

  // 【補足】このデーモンが以前に確定・解放した束縛が、同じディレクトリかつ同じイベントエポックのまま
  // 残っているか（＝ cwd の再束縛を省略してよいか）を判定する。
  private isReusableBinding(
    sessionId: string,
    pinned: ConversationDirectoryIdentity,
    eventEpoch: string,
  ): boolean {
    const state = this.directoryStates.get(sessionId);
    return (
      state !== undefined &&
      isSameDirectoryIdentity(state.pinned, pinned) &&
      state.agentBound?.released === true &&
      state.agentBound.eventEpoch === eventEpoch
    );
  }

  // 【補足】信用できない/失敗した復元結果を取り消す。束縛情報を捨て、既存セッションへの接続なら
  // クライアントを切り離し、新規起動ならセッションを終了する。どちらもできなければ終端隔離（never を返す）。
  private async discardRestoreResult(
    runtime: WorkspaceRuntime,
    sessionId: string,
    session: BridgeRestoredSession,
  ): Promise<void> {
    const state = this.directoryStates.get(sessionId);
    if (state) this.directoryStates.set(sessionId, { pinned: state.pinned });
    try {
      this.options.assertRuntimeCurrent(runtime);
      if (session.attached) {
        await runtime.bridge.detachClient(session.sessionId, session.clientId);
        return;
      }
      const closed = await runtime.bridge.killSession(session.sessionId, {
        requireZeroAttaches: true,
      });
      if (closed) return;
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
    }
    this.beginTerminalQuarantine(runtime);
  }

  // 【補足】ディスクから standalone セッションのサマリー（一覧項目＋関連 PR 一覧）を読む。get() 用。
  // PR 情報の読み込み失敗は無視（null）する。保存 ID の綴りが正規化 ID と違えば conflict。
  private async readStandaloneSummary(
    runtime: WorkspaceRuntime,
    sessionId: string,
    requiredScope: 'top-level' | 'any',
  ): Promise<StandaloneSessionSummary> {
    const durable = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId === undefined) return undefined;
      const location = await service.getSessionLocation(storageSessionId);
      if (location === 'conflict') {
        throw serviceError('standalone_session_conflict', sessionId);
      }
      if (location === undefined) return undefined;
      const source = await readLoadableConversationSession(
        storageSessionId,
        service,
      );
      if (source?.kind !== 'standalone') {
        return undefined;
      }
      if (
        requiredScope === 'top-level' &&
        source.metadata.parentSessionId !== undefined
      ) {
        return undefined;
      }
      const item = await service.getSessionListItem(storageSessionId, location);
      if (!item) return undefined;
      let prs: Awaited<ReturnType<typeof readSessionPrs>>;
      try {
        prs = await readSessionPrs(
          service.getPrSessionPathForArchiveState(storageSessionId, location),
        );
      } catch {
        prs = null;
      }
      return { item, location, source, prs };
    });
    if (!durable) {
      throw serviceError('standalone_session_not_found', sessionId);
    }
    if (durable.item.sessionId.toLowerCase() !== sessionId) {
      throw serviceError('standalone_session_conflict', sessionId);
    }
    const summary = toStandaloneSummary(
      durable.item,
      runtime.workspaceCwd,
      sessionId,
      durable.location === 'archived',
      durable.source,
    );
    return durable.prs
      ? {
          ...summary,
          prs: durable.prs.map(({ number, url }) => ({ number, url })),
        }
      : summary;
  }

  // 【補足】起動直後に、子プロセスがディスクへ書いた作成メタデータが期待どおり（standalone・sourceId なし・
  // 親 ID 一致・アクティブ）かを確認する。違えば既に永続化された不正な状態なので終端隔離する。
  private async assertDurableStandaloneSession(
    runtime: WorkspaceRuntime,
    sessionId: string,
    parentSessionId?: string,
  ): Promise<void> {
    const durable = await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storageSessionId =
        await service.findSessionIdIgnoringCase(sessionId);
      if (storageSessionId !== sessionId) return undefined;
      const location = await service.getSessionLocation(storageSessionId);
      if (location !== 'active') return undefined;
      const metadata = await service.readCreationMetadataIfReadable(
        storageSessionId,
        'active',
      );
      return { metadata };
    });
    if (
      durable?.metadata?.sourceType !== STANDALONE_SESSION_SOURCE_TYPE ||
      durable.metadata.sourceId !== undefined ||
      normalizeSessionIdForLookup(durable.metadata.parentSessionId ?? '') !==
        normalizeSessionIdForLookup(parentSessionId ?? '')
    ) {
      this.beginTerminalQuarantine(runtime);
    }
  }

  // 【補足】作成のロールバック: セッションを閉じ、ディスク上のトランスクリプトを削除し、
  // 確かに消えたことを確認する。どこかで失敗すれば（状態が不明なので）終端隔離する。
  // rollbackSessionAndDiscardDirectory() はこれに加えて空の作業ディレクトリも削除する（削除失敗はログのみ）。
  private async cleanRollbackBeforePersistence(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    try {
      await this.closeOwnedSessionOrQuarantine(runtime, sessionId);
      const absent = await runWithWorkspaceRuntimeStorage(runtime, async () => {
        const service = createWorkspaceRuntimeSessionService(runtime);
        const removed = await service.removeSession(sessionId);
        if (removed) runtime.bridge.markSessionCatalogChanged();
        return (
          (await service.findSessionIdIgnoringCase(sessionId)) === undefined
        );
      });
      if (!absent) this.beginTerminalQuarantine(runtime);
      this.options.invalidateSessionListCache(runtime);
    } catch (error) {
      if (error instanceof TerminalQuarantineSignal) throw error;
      this.beginTerminalQuarantine(runtime);
    }
  }

  private async rollbackSessionAndDiscardDirectory(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    await this.cleanRollbackBeforePersistence(runtime, sessionId);
    try {
      await this.options.workspace.discardEmptyConversationDirectory(sessionId);
    } catch (error) {
      debugLogger.warn(
        `Could not discard the rolled-back standalone directory for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.directoryStates.delete(sessionId);
  }

  private async closeOwnedSessionOrQuarantine(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<void> {
    try {
      const closed = await runtime.bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
      if (closed) return;
    } catch {
      // Unknown close outcome requires terminal containment.
      // （訳）クローズの結果が不明な場合は、終端的な封じ込め（隔離）が必要になる。
    }
    this.beginTerminalQuarantine(runtime);
  }

  private async discardUntrustedSpawnResult(
    bridge: AcpSessionBridge,
    session: BridgeSession,
  ): Promise<void> {
    try {
      if (session.attached) {
        await bridge.detachClient(session.sessionId, session.clientId);
      } else {
        await bridge.killSession(session.sessionId, {
          requireZeroAttaches: true,
        });
      }
    } catch {
      // Terminal quarantine below owns the unknown cleanup outcome.
      // （訳）後始末の結果が不明な場合は、この後に呼び出し側が行う終端隔離が責任を持つ。
    }
  }

  // 【補足】初期プロンプトを送信し、「受理（admitted）」されるまで待つ（完了までは待たない）。
  // 送信前の lastEventId を控えて返すので、クライアントはそこから SSE を再生できる。
  // 受理前に turn が終わった（失敗含む）場合は admitted=false のまま進むので、原因を cause に付けて例外にする。
  private async admitInitialPrompt(
    bridge: AcpSessionBridge,
    sessionId: string,
    prompt: string,
    promptId: string,
  ): Promise<CreatedStandaloneChildSession['initialPrompt']> {
    const lastEventId = bridge.getSessionLastEventId(sessionId);
    let resolveAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    let admitted = false;
    const turn = bridge.sendPrompt(
      sessionId,
      { sessionId, prompt: [{ type: 'text', text: prompt }] },
      undefined,
      {
        promptId,
        onPromptAdmitted: () => {
          if (admitted) return;
          admitted = true;
          resolveAdmission();
        },
      },
    );
    let admissionFailure: unknown;
    void turn.then(resolveAdmission, (error: unknown) => {
      admissionFailure = error;
      resolveAdmission();
    });
    await admission;
    if (!admitted) {
      throw new Error('Initial prompt was not admitted', {
        cause: admissionFailure,
      });
    }
    return { promptId, lastEventId, turn };
  }

  // 【補足】runtime の終端隔離を開始し、必ず TerminalQuarantineSignal を投げる（戻り値型 never =
  // 正常に戻ることがない関数。Java には直接の対応がない）。
  // runtime が既に現役でなければ隔離せず凍結のみ。現役なら quarantineRuntime()（server.ts で
  // conversationRuntimeManager.quarantine() に接続）を開始し、その完了 Promise をシグナルに載せる。
  // 「安全に完了もロールバックもできない」状態でのみ呼ばれ、以後このサービスでの作成は全面停止する。
  private beginTerminalQuarantine(
    runtime: WorkspaceRuntime,
    cause?: unknown,
  ): never {
    try {
      this.options.assertRuntimeCurrent(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      throw new TerminalQuarantineSignal(Promise.reject(error), cause ?? error);
    }
    let completion: Promise<void>;
    try {
      completion = this.options.quarantineRuntime(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      completion = Promise.reject(error);
    }
    if (!this.terminal) this.freezeForTerminalQuarantine(runtime);
    throw new TerminalQuarantineSignal(completion, cause);
  }

  // 【補足】runtime が現役でなければ凍結して TerminalQuarantineSignal を投げる版の assertRuntimeCurrent。
  // ACP 子プロセスへ副作用のある操作を送った後（取り消し不能な段階）で使い分けられている。
  private assertRuntimeCurrentOrQuarantine(runtime: WorkspaceRuntime): void {
    try {
      this.options.assertRuntimeCurrent(runtime);
    } catch (error) {
      this.freezeForTerminalQuarantine(runtime);
      throw new TerminalQuarantineSignal(Promise.reject(error), error);
    }
  }
}
