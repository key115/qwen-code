/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Session（マネージドセッション）の「意味上の権威
// （semantic authority）」である LocalManagedSessionAuthority を定義する。
// セッションは追記専用のジャーナル（JSONL ログ）として永続化され、このクラスは
//   - ログを読み直して（open）インメモリの索引（イベント ID、チェックポイント、
//     アクション、拡張（Stage H）レコードなど）を再構築し、
//   - 新しいトランザクション（イベント群 + コミットマーカー）を検証してから
//     ジャーナルハンドルに渡す（commit）、
// という役割を持つ。物理的な直列化・フェンシング・永続化はジャーナルストア側
// （local-jsonl-managed-session-journal-store.ts など）が担う。
// 主な利用元: packages/cli/src/serve/ 配下のホスト型セッション実装
// （hosted-* 系）や managed-runtime 内の各種 operations ファイル。
// 関連: managed-session-records.ts（レコード形式・検証）、
// managed-session-storage.ts（ジャーナル/リソースのインターフェース）、
// managed-harness-checkpoint.ts（Harness チェックポイント形式）。
// 書き込みはすべて runSerial() でキュー化され、1 つずつ順番に処理される。

import { randomUUID } from 'node:crypto';
import { parseManagedToolStage } from './managed-tool-stage-record.js';
import {
  assertManagedConfigInstallSuccessor,
  isManagedExtensionConfig,
  managedConfigBinding,
  parseManagedConfigInstallContent,
  parseManagedConfigInstallRecord,
  type ManagedConfigBinding,
} from './managed-config-install.js';
import type { SessionWriterLease } from '../services/session-writer-lease.js';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { acquireLocalManagedSessionWriter } from './local-managed-session-writer.js';
import {
  isDefinitionPinConsistent,
  isTerminalRunState,
  parseMonitorRun,
  parseOperationGrant,
  type ExtensionRun,
  type OperationGrant,
} from './managed-extension-record.js';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  managedExtensionRecordKey,
  managedTaskId,
  projectManagedTask,
  type ManagedExtensionRecordBody,
  type ManagedSessionTaskView,
} from './managed-extension-projection.js';
import {
  parseAutomationRunRecord,
  parseScheduleRecord,
} from './managed-automation-record.js';
import { automationRunId } from './managed-automation-operations.js';
import {
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from './managed-history-maintenance-record.js';
import {
  authorizeParsedHarnessCheckpoint,
  parseHarnessCheckpointObject,
  HARNESS_MODEL_START_PHASES,
  tryParseHarnessCheckpointV1,
  type HarnessCheckpointV1,
  type HarnessCheckpointParseResult,
  type HarnessRunAuthorization,
} from './managed-harness-checkpoint.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_FORMAT_VERSION,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  ManagedSessionWritesStoppedError,
  assertManagedSessionChildContinuationEnabled,
  assertManagedSessionChildRunKindEnabled,
  assertManagedSessionChannelAdapterEnabled,
  assertManagedSessionDigest,
  assertManagedSessionDomainEnabled,
  isChildNotificationSource,
  assertManagedSessionScheduleSessionModeEnabled,
  assertManagedSessionEventActor,
  ManagedSessionAppendUnsettledError,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  assertManagedSessionTransaction,
  boundedString,
  managedSessionDomainCarriesRecord,
  managedSessionEventsDigest,
  managedSessionKeysEqual,
  managedSessionReaderFacingBody,
  parseManagedSessionCommitMarker,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  validateManagedReaderFacingRecord,
  type ManagedSessionActorClass,
  type ManagedSessionDomain,
  type ManagedSessionCommitMarker,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionJsonValue,
  type ManagedSessionEventKind,
  type ManagedSessionHeader,
  type ManagedSessionKey,
  type ManagedSessionSubject,
} from './managed-session-records.js';
import { readManagedBranchCheckpoint } from './managed-session-resources.js';
import { ManagedCheckpointHistory } from './managed-checkpoint-history.js';
import { readManagedMessageBody } from './managed-message-chunks.js';
import {
  parseMcpConfiguration,
  parseMcpOperation,
} from './managed-mcp-record.js';
import {
  parseHookRegistration,
  parseHookExecution,
} from './managed-hook-record.js';
import {
  isChildSessionRun,
  parseChildRun,
} from './managed-child-run-record.js';
import {
  parseChannelDelivery,
  parseChannelRoute,
} from './managed-channel-record.js';
import { decodeChannelPolicy } from './managed-channel-operations.js';
import {
  parseChildAcceptance,
  type ChildAcceptance,
} from './managed-child-acceptance-record.js';
import {
  parseSessionMessage,
  type SessionMessage,
} from './managed-session-message-record.js';
import {
  parseSessionCommand,
  type SessionCommand,
} from './managed-session-command-record.js';
import {
  MANAGED_TEAM_LEADER,
  parseTeamMessage,
  parseTeamPlan,
  parseTeamState,
  parseTeamTask,
} from './managed-team-record.js';
import {
  ManagedSessionCommitRejectedError,
  managedSessionActivationStateFrom,
  managedSessionCommandKey,
  type ManagedSessionActivationState,
  type ManagedSessionCommitProof,
  type ManagedSessionCommitReceipt,
  type ManagedSessionCommittedTransaction,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalScan,
  type ManagedSessionResourceStore,
  type ManagedSessionWakeStamp,
} from './managed-session-storage.js';

export type {
  ManagedSessionActivationState,
  ManagedSessionCommitReceipt,
} from './managed-session-storage.js';

// 【補足】ジャーナル 1 行に載るマネージドセッション本体の 3 種（ヘッダー・イベント・
// コミットマーカー）のユニオン型（判別共用体）。
export type ManagedSessionRecordBody =
  | ManagedSessionHeader
  | ManagedSessionEvent
  | ManagedSessionCommitMarker;

export interface ManagedHistoryCompaction {
  readonly summaryRef: ManagedSessionDurableRef;
  readonly compactionId: string;
  readonly fromSequence: number;
  readonly toSequence: number;
  readonly replacedMessageIds: readonly string[];
}

export interface ManagedSessionCommand {
  readonly operation: string;
  readonly commandId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly contentDigest: string;
  /** Required for execution commands; the caller's view of the log tail. （実行系コマンドでは必須。呼び出し側が把握しているログ末尾のシーケンス番号） */
  // 【補足】楽観的排他（optimistic concurrency）用。実際の末尾と食い違えばコミットは拒否される。
  readonly expectedSequence?: number;
}

// 【補足】上の ManagedSessionCommand は 1 トランザクションを識別するコマンド。
// commandId と contentDigest により、同じコマンドの再送を冪等に扱える。

export interface ManagedSessionActor {
  readonly class: ManagedSessionActorClass;
  /** The activation the Harness holds; rejected once a later epoch exists. （Harness が保持するアクティベーション。より新しいエポックが存在すると拒否される） */
  readonly activation?: {
    readonly activationId: string;
    readonly epoch: number;
  };
}

/**
 * Storage-spec restore basis. `checkpoint` means a checkpoint resource exists,
 * not that a Harness may run; use `harnessRunAuthorization()` for that gate.
 * `blocked` is a real outcome, not an error path: execution continuation
 * depends on a checkpoint, so a session that has model or tool history but no
 * checkpoint must not silently restart from an older state or an empty history.
 *
 * 日本語
 * ストレージ仕様上の復元基準（restore basis）。`checkpoint` はチェックポイント
 * リソースが存在することを意味するだけで、Harness が実行してよいことは意味しない。
 * その判定には `harnessRunAuthorization()` を使う。`blocked` はエラー経路ではなく
 * 正規の結果である: 実行の継続はチェックポイントに依存するため、モデルやツールの
 * 履歴があるのにチェックポイントがないセッションを、古い状態や空の履歴から
 * 黙って再開してはならない。
 */
export type ManagedSessionRestoreBasis = 'checkpoint' | 'initial' | 'blocked';

/**
 * Storage §2.2 closed set. `blocked` is a recovery status, not a basis;
 * a continuation without a checkpoint uses `restoreBasis=null`.
 *
 * 日本語
 * ストレージ仕様 §2.2 の閉じた集合。`blocked` は復旧状態であって基準ではない。
 * チェックポイントのない継続は `restoreBasis=null` を使う。
 */
export type ManagedSessionRestoreBundleBasis =
  | 'checkpoint'
  | 'initial'
  | 'history_rewind'
  | 'history_copy'
  | 'format_upgrade';

export type ManagedSessionRestoreRecoveryStatus = 'ok' | 'blocked';

export interface ManagedSessionRestoreBundle {
  readonly formatVersion: typeof MANAGED_SESSION_FORMAT_VERSION;
  readonly sessionKey: ManagedSessionKey;
  readonly engine: 'managed';
  readonly throughSequence: number;
  readonly checkpointRef: ManagedSessionDurableRef | null;
  readonly restoreBasis: ManagedSessionRestoreBundleBasis | null;
  readonly restoreProofRef: ManagedSessionDurableRef | null;
  readonly recoveryStatus: ManagedSessionRestoreRecoveryStatus;
}

// 【補足】復元バンドルの各フィールドの組み合わせが仕様どおりかを検査する。
//   - restoreBasis=null       → blocked かつ checkpointRef/restoreProofRef とも null
//   - 'checkpoint'            → checkpointRef あり、restoreProofRef は null
//   - 'initial'               → 両 ref とも null、recoveryStatus は ok
//   - history_rewind/copy/format_upgrade → restoreProofRef あり、checkpointRef は null
// 末尾の `const _exhaustive: never` は網羅性チェック。ユニオンに新しい値が追加されて
// 分岐を書き忘れるとコンパイルエラーになる（Java の switch 式の網羅性検査に近い）。
export function assertManagedSessionRestoreBundle(
  bundle: ManagedSessionRestoreBundle,
): void {
  const hasCheckpoint = bundle.checkpointRef !== null;
  const hasProof = bundle.restoreProofRef !== null;
  const { restoreBasis, recoveryStatus } = bundle;

  if (restoreBasis === null) {
    if (recoveryStatus !== 'blocked' || hasCheckpoint || hasProof) {
      throw new ManagedSessionRecordError(
        'a restore bundle without restoreBasis must be blocked with both refs null.',
      );
    }
    return;
  }

  if (restoreBasis === 'checkpoint') {
    if (!hasCheckpoint || hasProof) {
      throw new ManagedSessionRecordError(
        'checkpoint restore requires checkpointRef and a null restoreProofRef.',
      );
    }
    return;
  }

  if (restoreBasis === 'initial') {
    if (hasCheckpoint || hasProof || recoveryStatus !== 'ok') {
      throw new ManagedSessionRecordError(
        'initial restore requires both refs null and is not a blocked downgrade.',
      );
    }
    return;
  }

  if (
    restoreBasis === 'history_rewind' ||
    restoreBasis === 'history_copy' ||
    restoreBasis === 'format_upgrade'
  ) {
    if (hasCheckpoint || !hasProof) {
      throw new ManagedSessionRecordError(
        `${restoreBasis} restore requires restoreProofRef and a null checkpointRef.`,
      );
    }
    return;
  }

  const _exhaustive: never = restoreBasis;
  throw new ManagedSessionRecordError(
    `unknown restoreBasis ${String(_exhaustive)}.`,
  );
}

export interface ManagedSessionCheckpoint {
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly stateRef: ManagedSessionDurableRef;
  readonly boundary: string | null;
}

export type ManagedSessionActionState =
  | 'requested'
  | 'decided'
  | 'cancelled'
  | 'expired';

export interface ManagedSessionAction {
  readonly requestId: string;
  readonly kind: string;
  readonly source: string;
  readonly inputRevision: number;
  readonly optionsRef: ManagedSessionDurableRef | null;
  readonly state: ManagedSessionActionState;
  readonly decisionRef: ManagedSessionDurableRef | null;
}

export interface ManagedSessionCheckpointReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly checkpoint: ManagedSessionCheckpoint;
}

export interface ManagedSessionDomainReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly recordRef: ManagedSessionDurableRef;
  readonly revision: number;
}

/** One committed revision of a Stage H record, as its chain holds it. （Stage H レコードのコミット済みリビジョン 1 つ。そのリビジョンチェーンが保持する形） */
// 【補足】Stage H = 拡張ドメイン（MCP、Hook、子実行、チャネル、チーム、スケジュール等）の
// レコード群。各レコードはリビジョン番号付きのチェーンとして追記される。
export interface ManagedSessionExtensionRecord {
  readonly domain: ManagedSessionDomain;
  readonly recordId: string;
  readonly revision: number;
  /** The command that committed the first revision; stable for the record. （最初のリビジョンをコミットしたコマンド。レコードの生涯を通じて不変） */
  readonly operationId: string;
  readonly recordRef: ManagedSessionDurableRef;
  /** The closed record body, parsed and frozen. （閉じた形のレコード本体。解析済みかつ凍結済み） */
  readonly record: unknown;
  readonly run: ExtensionRun;
  readonly task: ManagedSessionTaskView | null;
}

export interface ManagedSessionExtensionReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly domain: ManagedSessionDomain;
  readonly recordId: string;
  readonly taskId: string | null;
  readonly revision: number;
  readonly recordRef: ManagedSessionDurableRef;
}

/**
 * What an operation/command identity already landed: an extension record
 * revision, or the marker of an operation honored without one (decision
 * replay — the honored revision is named, nothing was revised).
 *
 * 日本語
 * ある operation/command の識別子で既にコミットされたもの: 拡張レコードの
 * リビジョン、またはレコードを伴わずに受理された操作のマーカー（決定のリプレイ ―
 * 受理済みリビジョンを名指しするだけで、何も改訂されていない）。
 *
 * 【補足】`kind` で判別するタグ付きユニオン（discriminated union）。
 * `if (x.kind === 'record')` と書くと TypeScript が型を絞り込み、x.result にアクセスできる。
 */
export type CommittedExtensionOperation =
  | {
      readonly kind: 'record';
      readonly result: ManagedSessionExtensionReceipt;
    }
  | {
      readonly kind: 'replayed';
      readonly receipt: ManagedSessionCommitReceipt;
      readonly domain: ManagedSessionDomain;
      readonly recordId: string;
      readonly revision: number;
      readonly recordRef: ManagedSessionDurableRef;
    };

export interface ManagedSessionInputRequest {
  readonly inputId: string;
  readonly turnId: string;
  readonly source: string;
  readonly contentRef: ManagedSessionDurableRef;
  readonly deadline: number | null;
  readonly admissionRef: ManagedSessionDurableRef;
  readonly wakeReason: string;
  /**
   * The earliest instant this input may start a turn (epoch ms), or null for
   * immediate delivery. The self-paced loop wakeup is the first producer; the
   * wake pump defers a not-yet-due input rather than polling. Distinct from
   * `deadline`, which is the absolute turn completion deadline.
   *
   * 日本語
   * この入力がターンを開始してよい最も早い時刻（エポックミリ秒）。null なら即時配送。
   * 最初の生成元は自己ペースのループ起床（self-paced loop wakeup）で、
   * wake ポンプはポーリングせず、まだ期限に達していない入力を後回しにする。
   * ターン完了の絶対期限である `deadline` とは別物。
   */
  readonly notBefore?: number | null;
}

// 【補足】以下はこのファイル固有のエラークラス群。どれも ManagedSessionRecordError を継承し、
// 機械可読な `code` を持つ（呼び出し側は instanceof か code で判別する）。
// `override readonly code` は親クラスのプロパティを上書きすることを明示する TS 構文。
export class ManagedSessionConflictError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_conflict';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionConflictError';
  }
}

export class ManagedSessionTitleSupersededError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_title_superseded';

  constructor() {
    super('A later Session title attempt has already committed.');
    this.name = 'ManagedSessionTitleSupersededError';
  }
}

/** The refusal for an activation ID the log already holds. （ログに既に存在するアクティベーション ID に対する拒否エラー） */
export function activationAlreadyInstalledError(
  activationId: string,
): ManagedSessionConflictError {
  return new ManagedSessionConflictError(
    `activation ${activationId} was already installed.`,
  );
}

/** The digest-chain head of a log that has no commit marker yet. （まだコミットマーカーのないログにおけるダイジェストチェーンの先頭値。64 個の '0'） */
export const EMPTY_COMMIT_PREFIX_HASH = '0'.repeat(64);

/**
 * A crash between the last event and its commit marker. The remedy is to
 * truncate the tail under an exclusive writer, which needs a lease capability
 * that does not exist yet, so the authority stays blocked instead of reusing
 * the sequences the tail already consumed.
 *
 * 日本語
 * 最後のイベントとそのコミットマーカーの間でクラッシュした状態。対処は排他的
 * ライターの下で末尾を切り詰める（truncate）ことだが、それには未実装のリース能力が
 * 必要なため、末尾が既に消費したシーケンス番号を再利用するのではなく、
 * 権威（authority）はブロックされたままになる。
 * 【補足】明示的な修復は LocalManagedSessionAuthority.recoverUncommittedTail() で行う。
 */
export class ManagedSessionUncommittedTailError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_uncommitted_tail';

  constructor(
    message: string,
    readonly uncommittedRecords: number,
  ) {
    super(message);
    this.name = 'ManagedSessionUncommittedTailError';
  }
}

export class ManagedSessionAlreadyExistsError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_already_exists';

  constructor(readonly sessionId: string) {
    super(`Managed Session ${sessionId} already exists.`);
    this.name = 'ManagedSessionAlreadyExistsError';
  }
}

export class ManagedSessionNotFoundError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_not_found';

  constructor(readonly sessionId: string) {
    super(`Managed Session ${sessionId} was not found.`);
    this.name = 'ManagedSessionNotFoundError';
  }
}

export interface OpenManagedSessionAuthorityOptions {
  readonly journal: ManagedSessionJournalHandle;
  readonly sessionKey: ManagedSessionKey;
  readonly cwd: string;
  readonly version: string;
  /** Supplied when creating a session; ignored once a header exists. （セッション作成時に指定する。ヘッダーが既にあれば無視される） */
  readonly create?: {
    readonly definitionRef: ManagedSessionDurableRef;
    readonly rootSnapshotRef: ManagedSessionDurableRef;
    readonly createdBy: string;
  };
  /** Reject an existing header instead of reopening it through a create path. （作成経路で既存ヘッダーを再オープンせず、拒否する） */
  readonly requireNew?: boolean;
  readonly now?: () => number;
  /**
   * The commit proof the sealed predecessor pinned into its writer lock. When
   * supplied, the scanned log must match it exactly: a mismatch means the log
   * drifted after the seal, and the session stays blocked rather than
   * continuing from an unproven state.
   *
   * 日本語
   * 封印（seal）された前任者がライターロックに固定したコミット証明（commit proof）。
   * 指定された場合、走査したログはこれと完全一致しなければならない。不一致は
   * 封印後にログが変化したことを意味し、証明されていない状態から続行せず
   * セッションはブロックされたままになる。
   */
  readonly expectedCommitProof?: ManagedSessionCommitProof;
  /** Required only for domain records, whose bodies live in resources. （ドメインレコードにのみ必要。その本体はリソースストアに置かれる） */
  readonly resources?: ManagedSessionResourceStore;
  /**
   * Keeps the Stage H resources that opening verified until
   * `takeVerifiedExtensionResources()` takes them. Otherwise they are
   * released once the log is open.
   *
   * 日本語
   * オープン時に検証した Stage H リソースを、`takeVerifiedExtensionResources()` が
   * 取得するまで保持する。指定しなければログのオープン完了時に解放される。
   */
  readonly retainVerifiedResources?: boolean;
}

/** How long resume waits for a settle answer before its one extra read. （再開（resume）時に、決着の回答を待ってから追加の 1 回の読み取りを行うまでの待機時間） */
const UNSETTLED_RESUME_BUDGET_MS = 30_000;

/**
 * The semantic authority for one Managed Session. It validates complete
 * transactions, then gives them to one journal handle; the selected store owns
 * physical serialization, fencing and durability.
 *
 * 日本語
 * 1 つの Managed Session に対する意味上の権威（semantic authority）。完全な
 * トランザクションを検証してから 1 つのジャーナルハンドルに渡す。物理的な
 * 直列化、フェンシング（fencing）、永続性は選択されたストアが担う。
 *
 * 【補足】コンストラクタは private で、生成は静的ファクトリ LocalManagedSessionAuthority.open()
 * のみ（非同期でログを読む必要があるため。Java の static factory パターンと同じ）。
 * コンストラクタ引数の `private readonly x` は TS のパラメータプロパティで、
 * 宣言と代入を兼ねる。インメモリ索引（eventIds, actions, extensionRecords など）は
 * open() 時にログ全体から再構築され、以後はコミットのたびに更新される。
 */
export class LocalManagedSessionAuthority {
  private readonly checkpointHistory: ManagedCheckpointHistory | undefined;
  private constructor(
    private readonly journal: ManagedSessionJournalHandle,
    private readonly sessionKey: ManagedSessionKey,
    private readonly cwd: string,
    private readonly version: string,
    private readonly now: () => number,
    private readonly header: ManagedSessionHeader,
    private readonly events: ManagedSessionEvent[],
    private readonly transactions: Map<
      string,
      ManagedSessionCommittedTransaction
    >,
    private committed: number,
    private lastMarkerDigest: string | null,
    private lastRecordUuid: string | null,
    private activation: ManagedSessionActivationState | undefined,
    private readonly resources: ManagedSessionResourceStore | undefined,
  ) {
    this.checkpointHistory =
      resources && new ManagedCheckpointHistory(resources);
  }

  private writeFailure: Error | undefined;
  private unsettledActivationRenewal?: {
    readonly activation: ManagedSessionActivationState;
    readonly leaseDurationMs: number;
    readonly renewalSeq: number;
  };
  /**
   * The transaction whose append outcome the journal has not settled yet.
   * While it is held the log is not dead: resume asks the journal whether
   * these exact bytes landed and, when the head has not moved, submits them
   * again under the same command. A writer lease that lapsed under an outage
   * can re-attest instead of fencing the Session for good.
   *
   * 日本語
   * 追記結果をジャーナルがまだ確定（settle）していないトランザクション。これを
   * 保持している間ログは死んでいない: 再開時にジャーナルへ「このバイト列は
   * 書き込まれたか」を問い合わせ、先頭（head）が動いていなければ同じコマンドで
   * 再送する。障害中に失効したライターリースは、セッションを永久に締め出す
   * （fence）代わりに再証明（re-attest）できる。
   */
  private unsettledAppend:
    | {
        readonly key: string;
        readonly marker: ManagedSessionCommitMarker;
        readonly events: readonly ManagedSessionEvent[];
        readonly records: readonly unknown[];
        readonly branches: ReadonlySet<string>;
        readonly lastRecordUuid: string;
        readonly extension?: {
          readonly eventId: string;
          readonly apply: () => void;
        };
      }
    | undefined;
  private recoveryBlocked = false;
  // 【補足】書き込み直列化用の Promise チェーン。runSerial() が前の処理の完了後に
  // 次の処理をつなぐことで、単一スレッドの JS でも await をまたぐ操作の交錯を防ぐ
  // （Java の synchronized / 単一スレッド Executor に相当する役割）。
  private queue: Promise<unknown> = Promise.resolve();
  private retirementPreparation?: Promise<readonly unknown[]>;
  private readonly eventIds = new Map<string, ManagedSessionEvent>();
  private readonly latestByKind = new Map<
    ManagedSessionEventKind,
    ManagedSessionEvent
  >();
  /**
   * The first committed `tool.receipt` per execution call. Shell capture
   * resolves a call's receipt on every accept; scanning the whole log for it
   * made each call O(history).
   *
   * 日本語
   * 実行呼び出し（execution call）ごとの、最初にコミットされた `tool.receipt`。
   * シェルキャプチャは受理のたびに呼び出しの受領記録を解決するため、ログ全体を
   * 走査すると 1 回あたり O(履歴長) になってしまっていた。
   */
  private readonly receiptsByExecutionCall = new Map<
    string,
    ManagedSessionEvent
  >();
  private readonly checkpointSequences = new Map<string, number>();
  private checkpoint: ManagedSessionCheckpoint | undefined;
  private hasContinuation = false;
  private readonly hookOperationActivations = new Set<string>();
  private compactedThrough = 0;
  private readonly domainRecords = new Map<
    string,
    { revision: number; recordRef: ManagedSessionDurableRef }
  >();
  /**
   * The domain, revision and reference each committed domain record event
   * carried, by sequence: a command identity is unique per session, not per
   * domain, so the replay check compares the domain before answering.
   *
   * 日本語
   * コミット済みの各ドメインレコードイベントが持っていたドメイン・リビジョン・参照を
   * シーケンス番号ごとに記録する。コマンド識別子はドメイン単位ではなくセッション単位で
   * 一意なので、リプレイ判定では回答前にドメインも比較する。
   */
  private readonly domainEvents = new Map<
    number,
    { domain: string; revision: number; recordRef: ManagedSessionDurableRef }
  >();
  private readonly actions = new Map<string, ManagedSessionAction>();
  /** The latest revision of each Stage H record, by its chain key. （各 Stage H レコードの最新リビジョン。チェーンキーで索引） */
  private readonly extensionRecords = new Map<
    string,
    ManagedSessionExtensionRecord
  >();
  /** The same records by domain, in the order each record first committed. （同じレコードをドメイン別に、最初にコミットされた順で保持する。Map は挿入順を保つ） */
  private readonly extensionDomains = new Map<
    ManagedSessionDomain,
    Map<string, ManagedSessionExtensionRecord>
  >();
  /**
   * What admission keeps unique, indexed as the Session store indexes it, so
   * checking a new record does not read every earlier one: the command that
   * opened each record, consumed once keys, each Hook occurrence's binding
   * and ordinals, and the digest each Hook catalog pin names.
   *
   * 日本語
   * 受け入れ（admission）時に一意性を保つ対象を、Session ストアと同じ方法で索引化したもの。
   * これにより新しいレコードの検査で過去のレコードをすべて読み直さずに済む:
   * 各レコードを開いたコマンド、消費済みの once キー、各 Hook 発生（occurrence）の
   * バインディングと序数（ordinal）、各 Hook カタログピンが指すダイジェスト。
   */
  private readonly openingOperations = new Map<
    string,
    { readonly domain: ManagedSessionDomain; readonly recordId: string }
  >();
  private readonly hookOnceKeys = new Set<string>();
  private readonly hookOccurrences = new Map<
    string,
    {
      readonly registrationId: string;
      readonly eventName: string;
      readonly planRef: string;
      readonly ordinals: Set<number>;
    }
  >();
  private readonly hookDefinitionPins = new Map<string, string>();
  /**
   * Each continued predecessor's latest continuation, by child run id (H4d).
   * The latest is the only one that can still hold the predecessor: another
   * opens only once it proved it never started. The Java store scans every
   * continuation instead and relies on the same invariant, so a second
   * release condition must change both.
   *
   * 日本語
   * 継続された各前任者（predecessor）の最新の継続（continuation）を、子実行 ID ごとに保持（H4d）。
   * 前任者をまだ保持し得るのは最新のものだけ: 別の継続は、前の継続が一度も
   * 開始しなかったと証明された後にしか開かれない。Java ストアは代わりに全継続を
   * 走査するが同じ不変条件に依存しているので、2 つ目の解放条件を追加するなら
   * 両方を変更しなければならない。
   */
  private readonly childContinuations = new Map<string, string>();
  /**
   * The Stage H record resources an opened log replayed, and the resources
   * they reference, each read and verified once. Resources are immutable by
   * ID, so a later revision that names the same reference needs no second
   * read. Kept past the open only until a caller takes them.
   *
   * 日本語
   * オープンしたログがリプレイした Stage H レコードリソースと、それらが参照する
   * リソース。それぞれ 1 回だけ読み込み・検証される。リソースは ID に対して不変
   * （immutable）なので、同じ参照を指す後続リビジョンは再読み込み不要。
   * オープン後は呼び出し側が取得するまでの間だけ保持される。
   */
  private readonly verifiedResources = new Map<
    string,
    {
      readonly ref: ManagedSessionDurableRef;
      readonly verified: Promise<void>;
    }
  >();
  /** Which revision each committed Stage H event carried, by sequence. （コミット済み各 Stage H イベントが運んだリビジョンを、シーケンス番号ごとに記録） */
  private readonly extensionEvents = new Map<
    number,
    Omit<ManagedSessionExtensionReceipt, 'receipt'>
  >();

  get committedSequence(): number {
    return this.committed;
  }

  /**
   * The highest sequence a compaction already claims to have replaced, so the
   * next one states a range that does not overlap an earlier claim.
   *
   * 日本語
   * 既存のコンパクション（履歴圧縮）が置き換えたと主張している最大のシーケンス番号。
   * 次のコンパクションが以前の主張と重ならない範囲を指定できるようにするため。
   */
  get compactedThroughSequence(): number {
    return this.compactedThrough;
  }

  get activeHistoryMaintenance(): HistoryMaintenance | undefined {
    return this.extensionRecordsInDomain('history_maintenance')
      .map((entry) => parseHistoryMaintenance(entry.record))
      .find((record) => record.phase !== 'settled');
  }

  get sessionHeader(): ManagedSessionHeader {
    return this.header;
  }

  /** The envelope fields every record of this session states. （このセッションの全レコードが記載するエンベロープ項目（cwd と version）） */
  get recordEnvelope(): { readonly cwd: string; readonly version: string } {
    return { cwd: this.cwd, version: this.version };
  }

  /**
   * True after an append failed. Its records may already be on disk, so this
   * authority accepts no further writes and the Session needs recovery.
   *
   * 日本語
   * 追記が失敗した後は true。そのレコードは既にディスク上にあるかもしれないため、
   * この権威はそれ以上の書き込みを受け付けず、Session には復旧が必要になる。
   */
  get writesStopped(): boolean {
    return this.writeFailure !== undefined;
  }

  /**
   * Whether the log records anything beyond activation bookkeeping, which is
   * all a Session that never received input ever writes.
   *
   * 日本語
   * ログにアクティベーション管理以外の何かが記録されているか。入力を一度も
   * 受けていない Session が書くのはアクティベーション管理のレコードだけである。
   */
  get hasSessionContent(): boolean {
    return (
      this.compactedThrough > 0 ||
      this.events.some((event) => event.kind !== 'activation.changed')
    );
  }

  /** The highest activation epoch committed so far; 0 when none exists. （これまでにコミットされた最大のアクティベーションエポック。なければ 0） */
  /** The activation the log currently records, if any. （ログが現在記録しているアクティベーション。なければ undefined） */
  // 【注意: 実装との差異】1 つ目の JSDoc（最大エポック / なければ 0）に対応する getter は
  // 存在せず、直下の currentActivation は ManagedSessionActivationState | undefined を返す。
  // 1 つ目の JSDoc は削除漏れの古いコメントと思われる。
  get currentActivation(): ManagedSessionActivationState | undefined {
    return this.activation;
  }

  // 【補足】復旧をブロック状態として永続化する（リソース不足・ワークスペース・実行の
  // いずれかが原因）。ジャーナルが blockRecovery を実装していなければエラー。
  // 成功後は recoveryBlocked フラグを立て、以後の書き込みを拒否させる。
  blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    return this.runSerial(async () => {
      if (this.journal.blockRecovery === undefined) {
        throw new ManagedSessionRecordError(
          'the Managed Session journal cannot persist a recovery block.',
        );
      }
      await this.journal.blockRecovery(request);
      this.recoveryBlocked = true;
    });
  }

  // 【補足】権威を開く静的ファクトリ。処理手順:
  //   1. journal.read() でログ全体を走査（scan）する。
  //   2. expectedCommitProof があれば、コミット位置とダイジェストが封印時と一致するか検査。
  //   3. 未コミットの末尾があれば ManagedSessionUncommittedTailError（書き込み禁止）。
  //   4. ヘッダーがなければ、create 指定時のみ実行エンジン記録 + ヘッダーを追記して新規作成。
  //   5. インスタンスを生成し、全イベントを再生してインメモリ索引を構築する。
  //   6. 拡張（Stage H）レコードを再構築し、不要なら検証済みリソースのキャッシュを破棄する。
  static async open(
    options: OpenManagedSessionAuthorityOptions,
  ): Promise<LocalManagedSessionAuthority> {
    const now = options.now ?? (() => Date.now());
    const { journal } = options;
    const scan = await journal.read();
    if (options.expectedCommitProof !== undefined) {
      const expected = options.expectedCommitProof;
      const actualHash = scan.lastMarkerDigest ?? EMPTY_COMMIT_PREFIX_HASH;
      if (
        scan.committed !== expected.lastCommitSequence ||
        actualHash !== expected.committedPrefixHash
      ) {
        throw new ManagedSessionConflictError(
          `session log commit position ${scan.committed}/${actualHash} does not match the sealed writer proof ${expected.lastCommitSequence}/${expected.committedPrefixHash}.`,
        );
      }
    }
    if (scan.uncommitted > 0) {
      throw new ManagedSessionUncommittedTailError(
        `session log ends with ${scan.uncommitted} uncommitted record(s); truncation under an exclusive writer is required before appending.`,
        scan.uncommitted,
      );
    }
    if (options.requireNew === true && scan.header !== undefined) {
      throw new ManagedSessionAlreadyExistsError(options.sessionKey.sessionId);
    }
    let header = scan.header;
    let lastRecordUuid = scan.lastRecordUuid;
    if (header === undefined) {
      if (scan.foreignRecords > scan.engineRecords) {
        throw new ManagedSessionRecordError(
          'session log has existing records but no Managed header; history import is not supported yet.',
        );
      }
      if (options.create === undefined) {
        throw new ManagedSessionNotFoundError(options.sessionKey.sessionId);
      }
      header = parseManagedSessionHeader({
        formatVersion: MANAGED_SESSION_FORMAT_VERSION,
        sessionKey: options.sessionKey,
        engine: 'managed',
        definitionRef: options.create.definitionRef,
        rootSnapshotRef: options.create.rootSnapshotRef,
        createdBy: options.create.createdBy,
      });
      // Recorded before the header, in the container's own metadata shape, so
      // every existing execution-engine guard sees a Managed session instead of
      // defaulting to legacy and letting a legacy-only operation run on it.
      // 日本語
      // ヘッダーより前に、コンテナ自身のメタデータ形式で記録する。こうすることで既存の
      // 実行エンジン判定ガードがすべて Managed セッションと認識し、レガシー扱いに
      // フォールバックしてレガシー専用の操作が実行されてしまうことを防ぐ。
      const records: unknown[] = [];
      if (scan.engineRecords === 0) {
        const engineUuid = randomUUID();
        records.push({
          uuid: engineUuid,
          parentUuid: lastRecordUuid,
          sessionId: options.sessionKey.sessionId,
          timestamp: new Date(now()).toISOString(),
          type: 'system',
          subtype: 'session_execution_engine',
          cwd: options.cwd,
          version: options.version,
          systemPayload: { version: 1, engine: 'managed' },
        });
        lastRecordUuid = engineUuid;
      }
      const uuid = randomUUID();
      records.push({
        uuid,
        parentUuid: lastRecordUuid,
        sessionId: options.sessionKey.sessionId,
        timestamp: new Date(now()).toISOString(),
        type: 'system',
        subtype: MANAGED_SESSION_HEADER_SUBTYPE,
        cwd: options.cwd,
        version: options.version,
        managedSession: header,
      });
      await journal.appendTransaction(records);
      lastRecordUuid = uuid;
    }
    const authority = new LocalManagedSessionAuthority(
      journal,
      options.sessionKey,
      options.cwd,
      options.version,
      now,
      header,
      scan.events,
      scan.transactions,
      scan.committed,
      scan.lastMarkerDigest,
      lastRecordUuid,
      scan.activation,
      options.resources,
    );
    const branches = await authority.validateRecoveryFacts(scan.events);
    for (const event of scan.events) {
      authority.eventIds.set(event.eventId, event);
      if (event.kind === 'domain.committed') {
        authority.recordDomainEvent(event);
      }
      authority.recordRecoveryFacts(event, branches.has(event.eventId));
      authority.indexCommittedEvent(event);
    }
    await authority.rebuildExtensionRecords();
    if (options.retainVerifiedResources !== true)
      authority.verifiedResources.clear();
    return authority;
  }

  /**
   * Acquires the writer for a Managed session.
   *
   * Managed sessions leave a sealed lock behind on close rather than removing
   * it, so reacquiring one means taking over that seal. The certified takeover
   * verifies the sealed transcript proof against the live file, which is what
   * makes the barrier meaningful: a writer that never sealed cannot silently
   * adopt the log.
   *
   * 日本語
   * Managed セッションのライター（書き込み権）を取得する。
   *
   * Managed セッションは close 時にロックを削除せず「封印済みロック」を残すため、
   * 再取得とはその封印を引き継ぐ（takeover）ことを意味する。認証付きの引き継ぎは
   * 封印されたトランスクリプト証明を実ファイルと照合する。これがバリアを有効にしている:
   * 封印しなかったライターが黙ってログを乗っ取ることはできない。
   */
  static acquireWriter(options: {
    runtimeBaseDir: string;
    sessionId: string;
    transcriptPath: string;
  }): Promise<SessionWriterLease> {
    return acquireLocalManagedSessionWriter(options);
  }

  /** The commit position the current log stands at, for sealing or proofs. （現在のログのコミット位置。封印や証明に使う） */
  get commitProof(): ManagedSessionCommitProof {
    return {
      lastCommitSequence: this.committed,
      committedPrefixHash: this.lastMarkerDigest ?? EMPTY_COMMIT_PREFIX_HASH,
    };
  }

  /**
   * Seals the writer instead of releasing it.
   *
   * `release()` deletes the lock, which leaves a Managed transcript with no
   * barrier at all: any writer can then acquire it and append legacy records,
   * and the authority afterwards refuses to reopen the log at all. Sealing
   * keeps a lock that a default acquire declines, so the authoritative log
   * stays closed to writers that do not know how to take it over.
   *
   * 日本語
   * ライターを解放せずに封印（seal）する。
   *
   * `release()` はロックを削除するため、Managed トランスクリプトにバリアが一切
   * 残らない: どのライターでも取得してレガシーレコードを追記でき、その後この権威は
   * ログの再オープンを拒否してしまう。封印はデフォルトの acquire が拒否するロックを
   * 残すので、引き継ぎ方を知らないライターに対して権威あるログは閉じたままになる。
   * 【補足】退役（retirement）準備中は最終境界を退役処理が所有するため close できない。
   */
  async close(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.retirementPreparation) {
      throw new ManagedSessionConflictError(
        'original CSI retirement owns the final boundary.',
      );
    }
    await this.journal.seal(this.commitProof, wake);
  }

  /**
   * True once the writer seal committed. A close() rejection thrown before
   * that point left the writer open, so the Session is still usable.
   *
   * 日本語
   * ライターの封印がコミットされた後は true。それより前に close() が reject した場合は
   * ライターが開いたままなので、Session はまだ使用可能である。
   */
  get writerSealed(): boolean {
    return this.journal.writerSealed;
  }

  /**
   * Discards a tail that was appended without a commit marker, after proving
   * the retained prefix reads cleanly. Repair is explicit: opening a session
   * reports the tail and refuses to write, because a read-only owner or a
   * compatibility probe must never rewrite a transcript.
   *
   * 日本語
   * コミットマーカーなしで追記された末尾を、残す側の先頭部分が正しく読めることを
   * 証明したうえで破棄する。修復は明示的に行う: セッションのオープンは末尾を報告して
   * 書き込みを拒否するだけである。読み取り専用の所有者や互換性プローブが
   * トランスクリプトを書き換えることは決してあってはならないため。
   */
  static async recoverUncommittedTail(options: {
    lease: SessionWriterLease;
    sessionKey: ManagedSessionKey;
  }): Promise<{ discardedBytes: number; diagnosticPath: string }> {
    return LocalJsonlManagedSessionJournalStore.fromLease(
      options.lease,
      options.sessionKey,
    ).recoverUncommittedTail();
  }

  /**
   * The newest committed event of a kind.
   *
   * Separate from the paged read on purpose: that one starts at the beginning
   * and caps at `maxReadEvents`, so a caller looking for the latest of
   * something would silently find nothing once the log outgrows a page.
   *
   * 日本語
   * 指定種別（kind）の最新のコミット済みイベント。
   *
   * ページング読み取りと意図的に分けている: あちらは先頭から始まり `maxReadEvents` で
   * 打ち切られるため、最新のものを探す呼び出し側は、ログが 1 ページを超えると
   * 黙って何も見つけられなくなってしまう。
   */
  lastEventOfKind(
    kind: ManagedSessionEventKind,
  ): ManagedSessionEvent | undefined {
    return this.latestByKind.get(kind);
  }

  hasCommittedEvent(eventId: string): boolean {
    return this.eventIds.has(eventId);
  }

  committedEvent(eventId: string): ManagedSessionEvent | undefined {
    return this.eventIds.get(eventId);
  }

  /**
   * The first committed `tool.receipt` for an execution call, in the same
   * order a scan from sequence 1 would return.
   *
   * 日本語
   * 実行呼び出しに対する最初のコミット済み `tool.receipt`。シーケンス 1 から走査した
   * 場合と同じ順序（＝最初に見つかるもの）を返す。
   */
  committedReceipt(executionCallId: string): ManagedSessionEvent | undefined {
    return this.receiptsByExecutionCall.get(executionCallId);
  }

  // 【補足】コミット済みイベントを「種別ごとの最新」と「実行呼び出しごとの最初の受領記録」
  // の 2 つの索引に登録する。open() の再生時とコミット時の両方から呼ばれる。
  private indexCommittedEvent(event: ManagedSessionEvent): void {
    this.latestByKind.set(event.kind, event);
    if (event.kind !== 'tool.receipt') return;
    const executionCallId = event.payload['executionCallId'];
    if (
      typeof executionCallId !== 'string' ||
      this.receiptsByExecutionCall.has(executionCallId)
    ) {
      return;
    }
    this.receiptsByExecutionCall.set(executionCallId, event);
  }

  /**
   * Every committed event in an inclusive sequence range.
   *
   * Same reason as {@link lastEventOfKind} for not going through the paged
   * read: a caller describing a range has to see all of it, and a page would
   * silently truncate the description.
   *
   * 日本語
   * 両端を含むシーケンス範囲内のコミット済みイベントすべて。
   *
   * ページング読み取りを経由しない理由は {@link lastEventOfKind} と同じ: 範囲を
   * 記述する呼び出し側はその全体を見る必要があり、ページ単位だと記述が黙って
   * 切り詰められてしまう。
   */
  eventsInSequenceRange(
    fromSequence: number,
    toSequence: number,
  ): readonly ManagedSessionEvent[] {
    if (!(fromSequence <= toSequence)) return [];
    // Journal validation keeps every sequence from 1; no prefix is evicted.
    // ジャーナル検証によりシーケンス 1 から全イベントが保持され、先頭が追い出されることはない。
    // 【補足】そのため sequence N は配列添字 N-1 に対応し、slice で直接切り出せる。
    return this.events.slice(
      Math.max(0, Math.ceil(fromSequence) - 1),
      Math.max(0, Math.floor(toSequence)),
    );
  }

  /**
   * Bounded read of the committed prefix. It never needs a live Harness.
   *
   * 日本語
   * コミット済み部分の上限付き読み取り。稼働中の Harness は一切不要。
   * 【補足】afterSequence より後のイベントを最大 limit 件（maxReadEvents が上限）返す。
   */
  readEvents(
    options: { afterSequence?: number; limit?: number } = {},
  ): readonly ManagedSessionEvent[] {
    const after = options.afterSequence ?? 0;
    const limit = Math.min(
      options.limit ?? MANAGED_SESSION_LIMITS.defaultReadEvents,
      MANAGED_SESSION_LIMITS.maxReadEvents,
    );
    if (limit < 1) {
      throw new ManagedSessionRecordError('readEvents limit must be positive.');
    }
    const out: ManagedSessionEvent[] = [];
    const start = Math.max(0, Math.floor(after) || 0);
    for (let index = start; index < this.events.length; index++) {
      out.push(this.events[index]);
      if (out.length === limit) break;
    }
    return out;
  }

  /**
   * Persists the accepted input and the wake intent in one transaction.
   * With a `replacement`, the replaced input's turn settles `cancelled`
   * (model-free) in the SAME transaction that commits the new input — the
   * self-paced loop wakeup's single-unfired invariant: a re-arm must never
   * leave two unfired inputs pending, even across a crash between the
   * settle and the arm. The caller publishes the turn-result body
   * (`resultRef`) and owns the guard that the replaced turn never started;
   * the fixed `turn:<turnId>` event id here refuses a turn that already
   * settled.
   *
   * 日本語
   * 受理した入力と起床意図（wake intent）を 1 トランザクションで永続化する。
   * `replacement` がある場合、置き換えられる入力のターンは、新しい入力をコミットする
   * のと「同じ」トランザクション内で `cancelled`（モデル不使用）として決着する。
   * これは自己ペースのループ起床における「未発火は 1 つだけ」という不変条件のため:
   * 再アームによって未発火の入力が 2 つ残ることは、決着とアームの間でクラッシュしても
   * あってはならない。呼び出し側はターン結果本体（`resultRef`）を公開し、置き換え対象の
   * ターンが開始していないことのガードも担う。ここで固定のイベント ID
   * `turn:<turnId>` を使うことで、既に決着済みのターンは拒否される。
   */
  submitInput(
    command: ManagedSessionCommand,
    input: ManagedSessionInputRequest,
    replacement?: {
      readonly turnId: string;
      readonly stopReason: string;
      readonly resultRef: ManagedSessionDurableRef;
    },
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() => {
      // Read inside the lock: the committed sequence moves as other
      // transactions commit.
      // ロック（runSerial）の内側で読む: 他のトランザクションがコミットすると
      // コミット済みシーケンスが進むため。
      const occurredAt = this.now();
      if (replacement === undefined) {
        return this.commit(
          command,
          inputEvents(command, input, this.committed + 1, occurredAt),
          INPUT_ACTORS,
        );
      }
      const settle = {
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence: this.committed + 1,
        eventId: `turn:${replacement.turnId}`,
        sessionKey: command.sessionKey,
        kind: 'turn.settled',
        occurredAt,
        payload: {
          turnId: replacement.turnId,
          outcome: 'cancelled',
          stopReason: replacement.stopReason,
          resultRef: replacement.resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      };
      return this.commit(
        command,
        [
          settle,
          ...inputEvents(command, input, this.committed + 2, occurredAt),
        ],
        [{ class: 'authority' }, ...INPUT_ACTORS],
      );
    });
  }

  /**
   * Conditional append for one actor. The events must continue the committed
   * sequence exactly.
   *
   * 日本語
   * 1 アクターによる条件付き追記。イベントはコミット済みシーケンスにちょうど
   * 続く番号でなければならない。
   * 【補足】下の appendExecutionEvent / appendExecutionEvents は、シーケンス番号を
   * ロック内で採番してからイベントを生成するコールバック版。呼び出し側が番号を
   * 事前に知る必要がない。
   */
  appendExecution(
    command: ManagedSessionCommand,
    events: readonly unknown[],
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() =>
      this.commit(
        command,
        events,
        events.map(() => actor),
      ),
    );
  }

  appendExecutionEvent(
    command: ManagedSessionCommand,
    event: (sequence: number) => unknown,
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() =>
      this.commit(command, [event(this.committed + 1)], [actor]),
    );
  }

  appendExecutionEvents(
    command: ManagedSessionCommand,
    events: (firstSequence: number) => readonly unknown[],
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() => {
      const values = events(this.committed + 1);
      return this.commit(
        command,
        values,
        values.map(() => actor),
      );
    });
  }

  /** The latest committed action for this request, if any. （このリクエストに対する最新のコミット済みアクション。なければ undefined） */
  action(requestId: string): ManagedSessionAction | undefined {
    return this.actions.get(requestId);
  }

  /**
   * Harness-only: a tool_call permission ticket. Final decisions go through
   * {@link resolveAction} as the trusted arbiter, not this method.
   *
   * 日本語
   * Harness 専用: tool_call の権限チケット（許可要求）を発行する。最終決定はこのメソッド
   * ではなく、信頼された調停者として {@link resolveAction} を通す。
   * 【補足】同じ requestId が既に requested なら冪等に既存を返し、決定済みなら衝突エラー。
   */
  requestToolAction(
    command: ManagedSessionCommand,
    request: {
      readonly requestId: string;
      readonly kind: string;
      readonly inputRevision: number;
      readonly optionsRef: ManagedSessionDurableRef | null;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionAction> {
    return this.runSerial(async () => {
      const held = actor.activation;
      if (actor.class !== 'harness' || held === undefined) {
        throw new ManagedSessionConflictError(
          'only the current harness may request a tool_call action.',
        );
      }
      const existing = this.actions.get(request.requestId);
      if (existing !== undefined) {
        if (existing.state !== 'requested') {
          throw new ManagedSessionConflictError(
            `action ${request.requestId} is already ${existing.state}.`,
          );
        }
        return existing;
      }
      await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `action:${request.requestId}:requested`,
            sessionKey: command.sessionKey,
            kind: 'action.changed',
            occurredAt: this.now(),
            subject: {
              type: 'activation',
              scopeId: held.activationId,
              activationId: held.activationId,
              epoch: held.epoch,
            },
            payload: {
              requestId: request.requestId,
              kind: request.kind,
              source: 'tool_call',
              inputRevision: request.inputRevision,
              optionsRef: request.optionsRef,
              state: 'requested',
              decisionRef: null,
            },
          },
        ],
        [actor],
      );
      const committed = this.actions.get(request.requestId);
      if (committed === undefined) {
        throw new ManagedSessionRecordError(
          `action ${request.requestId} was requested but not recorded.`,
        );
      }
      return committed;
    });
  }

  /**
   * Arbiter-only final decision. A later conflicting outcome is rejected; the
   * same outcome is idempotent so a duplicate client response is safe. When
   * given, `admit` is asked inside the serial section just before a new
   * outcome is written, so a caller's own precondition cannot change while the
   * write waits its turn; refusing writes nothing.
   *
   * 日本語
   * 調停者専用の最終決定。後から矛盾する結果は拒否されるが、同じ結果なら冪等なので
   * クライアントの重複応答も安全。`admit` が与えられた場合は、新しい結果を書き込む
   * 直前に直列セクション内で呼ばれる。そのため書き込みが順番待ちしている間に
   * 呼び出し側の前提条件が変わることはない。拒否された場合は何も書き込まない。
   */
  resolveAction(
    command: ManagedSessionCommand,
    request: {
      readonly requestId: string;
      readonly state: Exclude<ManagedSessionActionState, 'requested'>;
      readonly decisionRef: ManagedSessionDurableRef | null;
    },
    admit?: () => boolean,
  ): Promise<ManagedSessionAction> {
    return this.runSerial(async () => {
      const existing = this.actions.get(request.requestId);
      if (existing === undefined) {
        throw new ManagedSessionConflictError(
          `action ${request.requestId} has not been requested.`,
        );
      }
      if (existing.state !== 'requested') {
        if (actionDecisionsMatch(existing, request)) {
          return existing;
        }
        throw new ManagedSessionConflictError(
          `action ${request.requestId} already ${existing.state}.`,
        );
      }
      if (admit && !admit()) {
        throw new ManagedSessionConflictError(
          `action ${request.requestId} was not admitted.`,
        );
      }
      await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `action:${request.requestId}:${request.state}`,
            sessionKey: command.sessionKey,
            kind: 'action.changed',
            occurredAt: this.now(),
            payload: {
              requestId: existing.requestId,
              kind: existing.kind,
              source: existing.source,
              inputRevision: existing.inputRevision,
              optionsRef: existing.optionsRef,
              state: request.state,
              decisionRef: request.decisionRef,
            },
          },
        ],
        [{ class: 'trusted_entry' }],
      );
      const committed = this.actions.get(request.requestId);
      if (committed === undefined) {
        throw new ManagedSessionRecordError(
          `action ${request.requestId} was resolved but not recorded.`,
        );
      }
      return committed;
    });
  }

  /** The newest committed checkpoint, if the session has one. （セッションの最新コミット済みチェックポイント。なければ undefined） */
  get latestCheckpoint(): ManagedSessionCheckpoint | undefined {
    return this.checkpoint;
  }

  /**
   * Storage-spec restore basis. The authority decides this; a Harness must not
   * pick a weaker basis for itself. Runnable authorization is a separate gate.
   *
   * 日本語
   * ストレージ仕様上の復元基準。これは権威が決めるもので、Harness が自分で
   * より弱い基準を選んではならない。実行可能かどうかの認可は別のゲートである。
   * 【補足】チェックポイントあり→checkpoint、継続（モデル/ツール履歴）ありでチェックポイントなし
   * →blocked、どちらもなし→initial。
   */
  restoreBasis(): ManagedSessionRestoreBasis {
    if (this.checkpoint !== undefined) return 'checkpoint';
    return this.hasContinuation ? 'blocked' : 'initial';
  }

  /**
   * Storage §2.2 package. `restoreBasis()` still reports `blocked` when
   * continuation exists without a checkpoint; this bundle keeps that case as
   * `restoreBasis=null` plus `recoveryStatus=blocked` so it cannot be renamed
   * to `initial`. A stored checkpoint that fails authorization stays
   * `restoreBasis=checkpoint` with its original ref.
   *
   * 日本語
   * ストレージ仕様 §2.2 のパッケージ（復元バンドル）。継続があるのにチェックポイントが
   * ない場合、`restoreBasis()` は依然 `blocked` を返すが、このバンドルではその状態を
   * `restoreBasis=null` + `recoveryStatus=blocked` として表し、`initial` に
   * 言い換えられないようにする。保存済みチェックポイントが認可に失敗した場合は
   * 元の参照を保ったまま `restoreBasis=checkpoint` のままとなる。
   */
  async restoreBundle(): Promise<ManagedSessionRestoreBundle> {
    const checkpoint = this.checkpoint;
    const identity: Pick<
      ManagedSessionRestoreBundle,
      'formatVersion' | 'sessionKey' | 'engine' | 'throughSequence'
    > = {
      formatVersion: MANAGED_SESSION_FORMAT_VERSION,
      sessionKey: this.sessionKey,
      engine: 'managed',
      throughSequence: this.committed,
    };
    if (checkpoint !== undefined) {
      const authorization = await this.harnessRunAuthorization();
      const bundle: ManagedSessionRestoreBundle = {
        ...identity,
        checkpointRef: checkpoint.stateRef,
        restoreBasis: 'checkpoint',
        restoreProofRef: null,
        recoveryStatus: authorization.status === 'runnable' ? 'ok' : 'blocked',
      };
      assertManagedSessionRestoreBundle(bundle);
      return bundle;
    }
    if (this.hasContinuation) {
      const bundle: ManagedSessionRestoreBundle = {
        ...identity,
        checkpointRef: null,
        restoreBasis: null,
        restoreProofRef: null,
        recoveryStatus: 'blocked',
      };
      assertManagedSessionRestoreBundle(bundle);
      return bundle;
    }
    const bundle: ManagedSessionRestoreBundle = {
      ...identity,
      checkpointRef: null,
      restoreBasis: 'initial',
      restoreProofRef: null,
      recoveryStatus: 'ok',
    };
    assertManagedSessionRestoreBundle(bundle);
    return bundle;
  }

  /**
   * Publishes the Harness state and commits the checkpoint that covers the log
   * up to this point. `boundary` is null for the first checkpoint a legitimate
   * initialisation establishes before any model request.
   *
   * 日本語
   * Harness の状態を公開し、ここまでのログをカバーするチェックポイントをコミットする。
   * 正当な初期化がモデル要求より前に確立する最初のチェックポイントでは、
   * `boundary` は null になる。
   *
   * 【補足】処理の流れ:
   *   1. state が Harness v1 として解析できれば、識別情報（checkpointId,
   *      coveredSequence, previousCheckpointId）を割り当て値で上書きし、
   *      checkpointHistory.prepare() で前回との差分（ページング）形式に整える。
   *   2. resources.publish() で状態本体をリソースストアに保存し stateRef を得る。
   *   3. toolAction 指定時は action.changed(requested) を同一トランザクションに含め、
   *      続けて checkpoint.committed イベントをコミットする。
   * command を関数で渡すと、確定した状態バイト列とカバー範囲から
   * コマンド（contentDigest 等）を後から組み立てられる。
   */
  async commitCheckpoint(
    command:
      | ManagedSessionCommand
      | ((state: Buffer, coveredSequence: number) => ManagedSessionCommand),
    request: {
      state: Buffer | HarnessCheckpointV1;
      boundary: string | null;
      toolAction?: {
        readonly requestId: string;
        readonly kind: string;
        readonly inputRevision: number;
        readonly optionsRef: ManagedSessionDurableRef;
      };
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCheckpointReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit checkpoints.',
      );
    }
    const held = actor.activation;
    if (actor.class !== 'harness' || held === undefined) {
      throw new ManagedSessionConflictError(
        'only the current harness may commit a checkpoint.',
      );
    }
    return this.runSerial(async () => {
      const action = request.toolAction;
      if (action && this.actions.has(action.requestId)) {
        throw new ManagedSessionConflictError('The approval already exists.');
      }
      const previous = this.checkpoint;
      const checkpointId = `ckpt-${this.committed + (action ? 2 : 1)}`;
      const covered = this.committed;
      const previousCheckpointId = previous?.checkpointId ?? null;
      const parsed = Buffer.isBuffer(request.state)
        ? tryParseHarnessCheckpointV1(request.state)
        : {
            ok: true as const,
            checkpoint: parseHarnessCheckpointObject(
              request.state as unknown as ManagedSessionJsonValue,
            ),
          };
      const prepared = parsed.ok
        ? await this.checkpointHistory!.prepare(
            {
              ...parsed.checkpoint,
              identity: {
                ...parsed.checkpoint.identity,
                checkpointId,
                coveredSequence: covered,
                previousCheckpointId,
              },
              resume: { ...parsed.checkpoint.resume, throughSequence: covered },
            },
            previous?.stateRef,
          )
        : undefined;
      const state = prepared?.bytes ?? (request.state as Buffer);
      const assignedCommand =
        typeof command === 'function' ? command(state, covered) : command;
      const stateRef = await store.publish('managed-checkpoint', state);
      const receipt = await this.commit(
        assignedCommand,
        [
          ...(action
            ? [
                {
                  v: MANAGED_SESSION_FORMAT_VERSION,
                  sequence: this.committed + 1,
                  eventId: `action:${action.requestId}:requested`,
                  sessionKey: assignedCommand.sessionKey,
                  kind: 'action.changed',
                  occurredAt: this.now(),
                  subject: {
                    type: 'activation',
                    scopeId: held.activationId,
                    activationId: held.activationId,
                    epoch: held.epoch,
                  },
                  payload: {
                    ...action,
                    source: 'tool_call',
                    state: 'requested',
                    decisionRef: null,
                  },
                },
              ]
            : []),
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + (action ? 2 : 1),
            eventId: checkpointId,
            sessionKey: assignedCommand.sessionKey,
            kind: 'checkpoint.committed',
            occurredAt: this.now(),
            subject: {
              type: 'activation',
              scopeId: held.activationId,
              activationId: held.activationId,
              epoch: held.epoch,
            },
            payload: {
              checkpointId,
              coveredSequence: covered,
              previousCheckpointId,
              stateRef,
              boundary: request.boundary,
            },
          },
        ],
        action ? [actor, actor] : [actor],
      );
      const checkpoint = this.checkpoint;
      if (checkpoint === undefined) {
        throw new ManagedSessionRecordError(
          'checkpoint was committed but not recorded.',
        );
      }
      if (prepared) this.checkpointHistory!.remember(stateRef, prepared);
      return { receipt, checkpoint };
    });
  }

  /**
   * Safety point A/D: a finished turn with no pending Harness work. The
   * terminal `turn.settled` event and the next-turn-ready checkpoint land in
   * one transaction. Storage forbids covering events from this transaction, so
   * `coveredSequence` is the prefix already committed before this call; the
   * settle event is the atomic companion, not part of coverage.
   *
   * 日本語
   * 安全点 A/D: 保留中の Harness 作業がない、終了したターン。終端の `turn.settled`
   * イベントと「次ターン準備完了」のチェックポイントを 1 トランザクションで書き込む。
   * ストレージ仕様は同じトランザクション内のイベントをカバー範囲に含めることを禁じるため、
   * `coveredSequence` はこの呼び出し前に既にコミット済みの部分となる。決着イベントは
   * 不可分（atomic）な相方であって、カバー範囲の一部ではない。
   * 【補足】そのため checkpointId は `ckpt-${covered + 2}`（決着イベントが +1、チェックポイントが +2）。
   */
  async commitTurnComplete(
    command: ManagedSessionCommand,
    request: {
      readonly turn: {
        readonly turnId: string;
        readonly outcome: string;
        readonly stopReason: string | null;
        readonly resultRef: ManagedSessionDurableRef;
        readonly usageRef?: ManagedSessionDurableRef | null;
        readonly occurredAt: number;
        readonly eventId: string;
      };
      readonly boundary: string;
      readonly state: (
        identity: {
          readonly checkpointId: string;
          readonly coveredSequence: number;
          readonly previousCheckpointId: string | null;
        },
        previous: HarnessCheckpointV1,
      ) => Buffer | HarnessCheckpointV1;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCheckpointReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit checkpoints.',
      );
    }
    const held = actor.activation;
    if (actor.class !== 'harness' || held === undefined) {
      throw new ManagedSessionConflictError(
        'only the current harness may commit a checkpoint.',
      );
    }
    return this.runSerial(async () => {
      const authorization = await this.harnessRunAuthorization();
      if (authorization.status !== 'runnable') {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires a runnable Harness checkpoint.',
        );
      }
      const previous = authorization.checkpoint;
      if (!HARNESS_MODEL_START_PHASES.has(previous.continuation.phase)) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires no pending Harness work.',
        );
      }
      const covered = this.committed;
      const checkpointId = `ckpt-${covered + 2}`;
      const previousCheckpointId = this.checkpoint?.checkpointId ?? null;
      const state = request.state(
        {
          checkpointId,
          coveredSequence: covered,
          previousCheckpointId,
        },
        previous,
      );
      const parsed = Buffer.isBuffer(state)
        ? tryParseHarnessCheckpointV1(state)
        : {
            ok: true as const,
            checkpoint: parseHarnessCheckpointObject(
              state as unknown as ManagedSessionJsonValue,
            ),
          };
      if (!parsed.ok) {
        throw new ManagedSessionRecordError(
          parsed.message ?? 'turn-complete checkpoint state is not Harness v1.',
        );
      }
      if (
        parsed.checkpoint.identity.checkpointId !== checkpointId ||
        parsed.checkpoint.identity.coveredSequence !== covered ||
        parsed.checkpoint.identity.previousCheckpointId !==
          previousCheckpointId ||
        !managedSessionKeysEqual(
          parsed.checkpoint.identity.sessionKey,
          this.sessionKey,
        )
      ) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint identity does not match the assigned coverage.',
        );
      }
      if (
        !HARNESS_MODEL_START_PHASES.has(parsed.checkpoint.continuation.phase)
      ) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires no pending Harness work.',
        );
      }
      const prepared = await this.checkpointHistory!.prepare(
        parsed.checkpoint,
        this.checkpoint?.stateRef,
      );
      const stateRef = await store.publish(
        'managed-checkpoint',
        prepared.bytes,
      );
      const subject = {
        type: 'activation' as const,
        scopeId: held.activationId,
        activationId: held.activationId,
        epoch: held.epoch,
      };
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: covered + 1,
            eventId: request.turn.eventId,
            sessionKey: command.sessionKey,
            kind: 'turn.settled',
            occurredAt: request.turn.occurredAt,
            subject,
            payload: {
              turnId: request.turn.turnId,
              outcome: request.turn.outcome,
              stopReason: request.turn.stopReason,
              resultRef: request.turn.resultRef,
              usageRef: request.turn.usageRef ?? null,
              pendingOwnersRef: null,
            },
          },
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: covered + 2,
            eventId: checkpointId,
            sessionKey: command.sessionKey,
            kind: 'checkpoint.committed',
            occurredAt: this.now(),
            subject,
            payload: {
              checkpointId,
              coveredSequence: covered,
              previousCheckpointId,
              stateRef,
              boundary: request.boundary,
            },
          },
        ],
        [actor, actor],
      );
      const checkpoint = this.checkpoint;
      if (checkpoint === undefined) {
        throw new ManagedSessionRecordError(
          'checkpoint was committed but not recorded.',
        );
      }
      this.checkpointHistory!.remember(stateRef, prepared);
      return { receipt, checkpoint };
    });
  }

  /**
   * Reads the physical bytes the newest checkpoint references. Paged roots are
   * not Harness v1; use readParsedCheckpointState for a logical Harness view.
   * A checkpoint whose body cannot be resolved is a blocked recovery, not an
   * empty one, so resource-store failures propagate.
   *
   * 日本語
   * 最新チェックポイントが参照する物理バイト列を読む。ページ化されたルートは
   * Harness v1 ではないため、論理的な Harness ビューには readParsedCheckpointState を使う。
   * 本体を解決できないチェックポイントは「空」ではなく「ブロックされた復旧」なので、
   * リソースストアの失敗はそのまま伝播させる。
   */
  async readCheckpointState(): Promise<Buffer | undefined> {
    const current = this.checkpoint;
    if (current === undefined) return undefined;
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read checkpoints.',
      );
    }
    return store.read(current.stateRef);
  }

  // 【補足】チェックポイント履歴（ページ化された差分）を辿って論理的な Harness v1 状態に
  // 復元し、解析結果（ok/エラー）を返す。
  async readParsedCheckpointState(): Promise<
    HarnessCheckpointParseResult | undefined
  > {
    const current = this.checkpoint;
    if (!current) return undefined;
    if (!this.checkpointHistory) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read checkpoints.',
      );
    }
    return this.checkpointHistory.tryRead(current.stateRef);
  }

  /**
   * Whether a Harness may run from the current restore basis. A stored
   * checkpoint is not runnable until its nine-group v1 state parses and
   * matches this session; opaque historical blobs stay `restoreBasis=
   * checkpoint` but authorize as blocked.
   *
   * 日本語
   * 現在の復元基準から Harness が実行してよいか。保存済みチェックポイントは、
   * その 9 グループからなる v1 状態が解析でき、かつこのセッションと一致するまで
   * 実行可能にならない。不透明な過去のバイナリ（blob）は `restoreBasis=checkpoint`
   * のままだが、認可は blocked となる。
   */
  async harnessRunAuthorization(): Promise<HarnessRunAuthorization> {
    const basis = this.restoreBasis();
    if (basis === 'initial') return { status: 'initial' };
    if (basis === 'blocked') {
      return { status: 'blocked', reason: 'missing_checkpoint' };
    }
    const expected = this.checkpoint;
    if (expected === undefined) {
      return { status: 'blocked', reason: 'missing_checkpoint' };
    }
    let parsed: HarnessCheckpointParseResult;
    try {
      const state = await this.readParsedCheckpointState();
      if (!state) return { status: 'blocked', reason: 'missing_state' };
      parsed = state;
    } catch (error) {
      if (error instanceof ManagedSessionRecordError) {
        return {
          status: 'blocked',
          reason: 'missing_state',
          message: error.message,
        };
      }
      throw error;
    }
    if (!parsed.ok) {
      return {
        status: 'blocked',
        reason: parsed.reason === 'opaque' ? 'opaque_state' : 'invalid_state',
        message: parsed.message,
      };
    }
    return authorizeParsedHarnessCheckpoint(parsed.checkpoint, {
      sessionKey: this.sessionKey,
      checkpointId: expected.checkpointId,
      coveredSequence: expected.coveredSequence,
    });
  }

  /**
   * Every domain may commit into any header this writer creates: readers
   * since #12837 parse them all, so nothing here distinguishes Sessions
   * by their minimumReader. Only the enablement list gates a domain.
   *
   * 日本語
   * このライターが作成したヘッダーには、どのドメインもコミットしてよい: #12837 以降の
   * 読み手はすべてのドメインを解析できるため、ここで minimumReader によって
   * Session を区別することはない。ドメインを制限するのは有効化リストだけである。
   */
  private assertDomainAdmittable(domain: ManagedSessionDomain): void {
    assertManagedSessionDomainEnabled(domain);
  }

  /**
   * Commits one registered domain record. The body is published as a resource
   * first, because the event carries only a reference to it; the authority
   * composes the envelope so a caller cannot choose its own revision or break
   * the per-domain chain.
   *
   * 日本語
   * 登録済みドメインレコードを 1 件コミットする。イベントは本体への参照しか持たないため、
   * 本体を先にリソースとして公開する。エンベロープ（operationId/revision/previousRecordRef）は
   * 権威が組み立てるので、呼び出し側が自分でリビジョンを選んだり、ドメイン単位の
   * チェーンを壊したりすることはできない。
   *
   * 【補足】ドメイン別の追加検査:
   *   - config_install: 拡張設定ならインストール後継の妥当性と configBinding の一致、
   *     MCP 設定（hosted-mcp-settings）なら expectedRevision による楽観的排他。
   *   - session_metadata: タイトル改訂番号（managedRenameRevision）が単調増加すること。
   *     古い番号なら ManagedSessionTitleSupersededError。
   * configBinding があれば config.bound イベントを同一トランザクションに追加する。
   */
  async commitDomainRecord(
    command: ManagedSessionCommand,
    request: {
      domain: ManagedSessionDomain;
      content: Readonly<Record<string, unknown>>;
      configBinding?: ManagedConfigBinding;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionDomainReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit domain records.',
      );
    }
    return this.runSerial(async () => {
      // A retry returns what it committed even if the domain was disabled
      // since.
      // 再試行は、その後ドメインが無効化されていても、以前コミットした結果を返す。
      const replayed = this.replayedDomain(command, request.domain);
      if (replayed !== undefined) return replayed;
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      this.assertDomainAdmittable(request.domain);
      // Refused before publishing, so a retry loop leaves no body behind.
      // 公開（publish）前に拒否するので、再試行ループが孤立した本体リソースを残さない。
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      if (managedSessionDomainCarriesRecord(request.domain)) {
        // The fence in commit() stays the backstop for the event channels;
        // validating the record here keeps a refused domain commit from
        // leaving a published envelope no event will ever reference.
        // 日本語
        // commit() 内のフェンスはイベントチャネルに対する最後の砦として残す。ここで
        // レコードを検証しておけば、拒否されたドメインコミットが、どのイベントからも
        // 参照されない公開済みエンベロープを残すことを防げる。
        const validated = validateManagedReaderFacingRecord(
          request.content['record'],
          this.sessionKey.sessionId,
        );
        if ('error' in validated) {
          throw new ManagedSessionRecordError(
            `${request.domain} record contains an invalid reader-facing record: ${validated.error}`,
          );
        }
      }
      const previous = this.domainRecords.get(request.domain);
      if (request.domain === 'config_install') {
        if (isManagedExtensionConfig(request.content)) {
          const content = parseManagedConfigInstallContent(request.content);
          const saved = previous
            ? JSON.parse(
                (await store.read(previous.recordRef)).toString('utf8'),
              )
            : undefined;
          assertManagedConfigInstallSuccessor(
            isManagedExtensionConfig(saved)
              ? parseManagedConfigInstallRecord(saved)
              : undefined,
            content,
          );
          if (
            content.command.operationId !== command.commandId ||
            (content.phase === 'committed'
              ? JSON.stringify(request.configBinding) !==
                JSON.stringify(managedConfigBinding(content))
              : request.configBinding !== undefined)
          )
            throw new ManagedSessionConflictError(
              'Extension configuration binding conflicts.',
            );
        } else {
          const saved = previous
            ? JSON.parse(
                (await store.read(previous.recordRef)).toString('utf8'),
              )
            : undefined;
          const commandBody = request.content['command'];
          if (
            isManagedExtensionConfig(saved) ||
            request.content['kind'] !== 'hosted-mcp-settings' ||
            !commandBody ||
            typeof commandBody !== 'object' ||
            !('expectedRevision' in commandBody) ||
            commandBody.expectedRevision !== (previous?.revision ?? 0) ||
            request.configBinding !== undefined
          ) {
            throw new ManagedSessionConflictError(
              'MCP settings revision conflicts.',
            );
          }
        }
      } else if (request.configBinding !== undefined) {
        throw new ManagedSessionConflictError(
          'Only an extension configuration install may bind configuration.',
        );
      }
      let content = request.content;
      const incomingTitleRevision = content['managedRenameRevision'];
      if (
        request.domain === 'session_metadata' &&
        incomingTitleRevision !== undefined &&
        (typeof incomingTitleRevision !== 'string' ||
          !/^[1-9][0-9]{0,18}$/u.test(incomingTitleRevision) ||
          BigInt(incomingTitleRevision) > 9223372036854775807n)
      ) {
        throw new ManagedSessionRecordError('Invalid Session title revision.');
      }
      if (request.domain === 'session_metadata' && previous !== undefined) {
        const saved = JSON.parse(
          (await store.read(previous.recordRef)).toString('utf8'),
        ) as Record<string, unknown>;
        const savedRevision = saved['managedRenameRevision'];
        const requestedRevision = content['managedRenameRevision'];
        if (savedRevision !== undefined) {
          if (
            typeof savedRevision !== 'string' ||
            !/^[1-9][0-9]*$/u.test(savedRevision)
          ) {
            throw new ManagedSessionRecordError(
              'Invalid persisted Session title revision.',
            );
          }
          if (
            requestedRevision !== undefined &&
            (typeof requestedRevision !== 'string' ||
              !/^[1-9][0-9]*$/u.test(requestedRevision) ||
              BigInt(requestedRevision) <= BigInt(savedRevision))
          ) {
            throw new ManagedSessionTitleSupersededError();
          }
          // Local/manual title writers retain the hosted ordering watermark.
          // ローカル/手動でタイトルを書く側も、ホスト側の順序付け用ウォーターマーク（改訂番号）を引き継ぐ。
          content = {
            ...content,
            managedRenameRevision: requestedRevision ?? savedRevision,
          };
        }
      }
      const revision = (previous?.revision ?? 0) + 1;
      const recordRef = await store.publish(
        `managed-${request.domain}`,
        Buffer.from(
          // The envelope comes last so a content key can never overwrite the
          // operationId/revision/previousRecordRef this method composes.
          // エンベロープを最後に置くことで、content 側のキーがこのメソッドの組み立てる
          // operationId/revision/previousRecordRef を上書きできないようにする
          // （スプレッド構文では後に書いたキーが勝つ）。
          JSON.stringify({
            ...content,
            operationId: command.commandId,
            revision,
            previousRecordRef: previous?.recordRef ?? null,
          }),
          'utf8',
        ),
      );
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `${request.domain}:${revision}`,
            sessionKey: command.sessionKey,
            kind: 'domain.committed',
            occurredAt: this.now(),
            payload: {
              domain: request.domain,
              version: MANAGED_SESSION_FORMAT_VERSION,
              operationId: command.commandId,
              recordRef,
            },
          },
          ...(request.configBinding
            ? [
                {
                  v: MANAGED_SESSION_FORMAT_VERSION,
                  sequence: this.committed + 2,
                  eventId: `config-bound:${request.configBinding.revision}`,
                  sessionKey: command.sessionKey,
                  kind: 'config.bound' as const,
                  occurredAt: this.now(),
                  payload: { ...request.configBinding },
                },
              ]
            : []),
        ],
        request.configBinding ? [actor, actor] : [actor],
      );
      return { receipt, recordRef, revision };
    });
  }

  /**
   * Commits one revision of a Stage H record (managed-extension-record/1).
   * The resource holds exactly the closed body; its revision chain is keyed
   * by the record's own identity and follows the journal, so the first
   * revision must open its run and each later one must be a successor of the
   * one before. An input commits in the same transaction, together with the
   * wake the authority generates for it.
   *
   * 日本語
   * Stage H レコード（managed-extension-record/1）のリビジョンを 1 つコミットする。
   * リソースには閉じた本体だけが入る。リビジョンチェーンはレコード自身の識別子を
   * キーとしジャーナル順に従うため、最初のリビジョンは実行（run）を開始する形でなければ
   * ならず、以降の各リビジョンは直前のリビジョンの後継でなければならない。
   * 入力（input）は、権威がそのために生成する起床（wake）と一緒に同じトランザクションで
   * コミットされる。
   */
  async commitExtensionRecord(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly record: unknown;
      readonly input?: ManagedSessionInputRequest;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionExtensionReceipt> {
    return this.commitExtensionRecordWithCompaction(command, request, actor);
  }

  // 【補足】履歴メンテナンス（コンテキスト圧縮）レコードのコミット。現在の Harness のみ
  // 実行可能。compaction を渡すと context.compacted イベントも同一トランザクションで
  // 書き込まれる（圧縮結果 'compressed' とコンテキストスナップショットを不可分にするため）。
  commitHistoryMaintenance(
    command: ManagedSessionCommand,
    request: {
      readonly record: HistoryMaintenance;
      readonly compaction?: ManagedHistoryCompaction;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionExtensionReceipt> {
    if (actor.class !== 'harness' || actor.activation === undefined)
      return Promise.reject(
        new ManagedSessionConflictError(
          'History maintenance requires the current Harness.',
        ),
      );
    return this.commitExtensionRecordWithCompaction(
      command,
      { domain: 'history_maintenance', record: request.record },
      { class: 'trusted_entry' },
      request.compaction && { ...request.compaction, actor },
      actor,
    );
  }

  // 【補足】commitExtensionRecord / commitHistoryMaintenance の共通実装。手順:
  //   1. 同一コマンドの再試行ならリプレイ結果を返す（replayedExtension）。
  //   2. アクター・コマンド識別子・入力イベント ID の重複・ドメイン有効化を事前検査。
  //   3. ドメイン固有の検査（history_maintenance の圧縮基準、child_run の種別ゲート、
  //      channel_route のアダプタ有効化、session_message/session_command の入力有無）。
  //   4. リビジョンチェーン検査（assertExtensionRevision）。
  //   5. 本体をリソースとして公開し、domain.committed（+ context.compacted、+ 入力イベント）
  //      をコミット。apply コールバックでインメモリ索引を同時に更新する。
  private async commitExtensionRecordWithCompaction(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly record: unknown;
      readonly input?: ManagedSessionInputRequest;
    },
    actor: ManagedSessionActor,
    compaction?: ManagedHistoryCompaction & {
      readonly actor: ManagedSessionActor;
    },
    maintenanceActor?: ManagedSessionActor,
  ): Promise<ManagedSessionExtensionReceipt> {
    const body = MANAGED_EXTENSION_RECORD_BODIES[request.domain];
    if (body === undefined) {
      throw new ManagedSessionRecordError(
        `domain ${request.domain} has no Stage H record body.`,
      );
    }
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit domain records.',
      );
    }
    return this.runSerial(async () => {
      // A retry returns what it committed even if the domain was disabled
      // since.
      // 再試行は、その後ドメインが無効化されていても、以前コミットした結果を返す。
      const replayed = this.replayedExtension(command);
      if (replayed !== undefined) return replayed;
      if (request.domain === 'history_maintenance') {
        const held = maintenanceActor?.activation;
        const active = this.currentActivation;
        if (
          !held ||
          active?.phase !== 'active' ||
          active.activationId !== held.activationId ||
          active.epoch !== held.epoch
        )
          throw new ManagedSessionConflictError(
            'History maintenance requires the current Harness activation.',
          );
      }
      // Every refusal the caller decides runs before any body publishes.
      // 呼び出し側起因の拒否判定はすべて、本体を公開する前に実行する。
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      if (request.input !== undefined) {
        const preflight = inputEvents(
          command,
          request.input,
          this.committed + 2,
          this.now(),
        );
        preflight.forEach((event, index) => {
          const parsed = parseManagedSessionEvent(event);
          assertManagedSessionEventActor(parsed, INPUT_ACTORS[index]!.class);
          if (this.eventIds.has(parsed.eventId)) {
            throw new ManagedSessionConflictError(
              `event id ${parsed.eventId} is already committed.`,
            );
          }
        });
      }
      if (request.domain !== 'child_run') {
        this.assertDomainAdmittable(request.domain);
      }
      const incoming = compaction
        ? {
            ...(request.record as HistoryMaintenance),
            compactionRevision: this.committed + 1,
          }
        : request.record;
      const parsed = body.parse(incoming);
      if (request.domain === 'history_maintenance') {
        const maintenance = parseHistoryMaintenance(parsed.record);
        const active = this.activeHistoryMaintenance;
        if (active && active.operationId !== maintenance.operationId)
          throw new ManagedSessionConflictError(
            'Session history maintenance is active.',
          );
        if (
          (this.lastEventOfKind('context.compacted')?.sequence ?? 0) !==
          maintenance.expectedCompactionRevision
        )
          throw new ManagedSessionConflictError(
            'The history compaction revision changed.',
          );
        if (maintenance.phase === 'admitted') {
          const settled = new Set(
            this.events
              .filter((event) => event.kind === 'turn.settled')
              .map((event) => event.payload['turnId']),
          );
          const now = this.now();
          if (
            maintenance.historyCutSequence > this.committed ||
            this.events.some(
              (event) =>
                (event.kind === 'message.committed' &&
                  event.sequence > maintenance.historyCutSequence) ||
                (event.kind === 'input.accepted' &&
                  !settled.has(event.payload['turnId']) &&
                  // A not-yet-due loop wakeup is deferred, not about to run:
                  // it must not hold compaction for its whole delay window.
                  // Its continuation re-reads guidance after a compaction, so
                  // compacting beneath it is safe. A due loop input still blocks.
                  // 日本語
                  // まだ期限前のループ起床は「延期中」であって実行直前ではない: 遅延期間中
                  // ずっと圧縮を止めてはならない。その継続は圧縮後に指示を読み直すので、
                  // その下で圧縮しても安全。期限到来済みのループ入力は引き続きブロックする。
                  !(
                    event.payload['source'] === 'loop' &&
                    typeof event.payload['notBefore'] === 'number' &&
                    event.payload['notBefore'] > now
                  )),
            )
          )
            throw new ManagedSessionConflictError(
              'Session history changed or has pending input.',
            );
        }
        if (
          (maintenance.outcome === 'compressed') !==
          (compaction !== undefined)
        )
          throw new ManagedSessionConflictError(
            'A compressed outcome commits together with its context snapshot.',
          );
        if (
          compaction &&
          (compaction.compactionId !== maintenance.operationId ||
            compaction.toSequence !== maintenance.historyCutSequence ||
            compaction.fromSequence !== this.compactedThroughSequence + 1 ||
            (this.lastEventOfKind('context.compacted')?.sequence ?? 0) !==
              maintenance.expectedCompactionRevision)
        )
          throw new ManagedSessionConflictError(
            'The history compaction basis changed.',
          );
      }
      if (request.domain === 'child_run') {
        // The one domain carries two capabilities with independent gates
        // (H3's shell, H4's child agent), so its admission is per kind,
        // decided from the parsed body.
        // 日本語
        // この 1 つのドメインは独立したゲートを持つ 2 つの機能（H3 のシェル、H4 の子
        // エージェント）を運ぶため、受け入れ判定は種別ごとに、解析済み本体から決める。
        const child = parseChildRun(parsed.record);
        assertManagedSessionChildRunKindEnabled(child.kind);
        if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
          assertManagedSessionChildContinuationEnabled();
        }
      }
      await this.verifyExtensionResources(request.domain, parsed.record);
      await this.assertChannelRouteAdmittable(request.domain, parsed);
      this.assertExtensionRevision(
        request.domain,
        body,
        parsed,
        command.commandId,
        (message) => {
          throw new ManagedSessionConflictError(message);
        },
      );
      if (request.domain === 'session_message') {
        // H4d: a receipt and the input that carries its message are one
        // fact, so a redelivery that finds the receipt can never add a
        // second input. Checked after the chain rules, so a different
        // message under a taken id answers as the conflict it is.
        // 日本語
        // H4d: 受領記録とそのメッセージを運ぶ入力は 1 つの事実なので、受領記録を
        // 見つけた再配送が 2 つ目の入力を追加することは決してない。チェーン規則の後で
        // 検査するので、使用済み ID に別のメッセージが来た場合は正しく衝突として扱われる。
        const message = parseSessionMessage(parsed.record);
        const opening =
          message.direction === 'inbound' &&
          this.extensionRecord(request.domain, parsed.recordId) === undefined;
        if (
          opening
            ? request.input?.inputId !== message.inputId
            : request.input !== undefined
        ) {
          throw new ManagedSessionConflictError(
            'An inbound session message opens together with its input, and no other revision carries one.',
          );
        }
      }
      if (request.domain === 'session_command' && request.input !== undefined) {
        // H4e-b3: a command is answered by the leader, never by waking a
        // model, so no revision of it ever carries an input.
        // 日本語
        // H4e-b3: コマンドはモデルを起床させるのではなくリーダーが応答するので、
        // そのどのリビジョンも入力を伴わない。
        throw new ManagedSessionConflictError(
          'A session command never carries an input.',
        );
      }
      // Refused before publishing, so a retry loop leaves no body behind.
      // 公開（publish）前に拒否するので、再試行ループが孤立した本体リソースを残さない。
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      const recordRef = await store.publish(
        `managed-${request.domain}`,
        Buffer.from(JSON.stringify(parsed.record), 'utf8'),
      );
      const sequence = this.committed + (compaction ? 2 : 1);
      const occurredAt = this.now();
      const eventId = `${request.domain}:${
        (this.domainRecords.get(request.domain)?.revision ?? 0) + 1
      }`;
      const values: unknown[] = [
        {
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId,
          sessionKey: command.sessionKey,
          kind: 'domain.committed',
          occurredAt,
          payload: {
            domain: request.domain,
            version: MANAGED_SESSION_FORMAT_VERSION,
            operationId: command.commandId,
            recordRef,
          },
        },
      ];
      const actors = [actor];
      if (compaction) {
        const held = compaction.actor.activation!;
        values.unshift({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence: sequence - 1,
          eventId: `compaction:${compaction.compactionId}`,
          sessionKey: command.sessionKey,
          kind: 'context.compacted',
          occurredAt,
          subject: { type: 'activation', scopeId: held.activationId, ...held },
          payload: {
            compactionId: compaction.compactionId,
            fromSequence: compaction.fromSequence,
            toSequence: compaction.toSequence,
            summaryRef: compaction.summaryRef,
            replacedMessageIds: [...compaction.replacedMessageIds],
            tokenCountsRef: null,
          },
        });
        actors.unshift(compaction.actor);
      }
      if (request.input !== undefined) {
        values.push(
          ...inputEvents(command, request.input, sequence + 1, occurredAt),
        );
        actors.push(...INPUT_ACTORS);
      }
      let applied = undefined as
        | Omit<ManagedSessionExtensionReceipt, 'receipt'>
        | undefined;
      const receipt = await this.commit(command, values, actors, {
        eventId,
        // Applied with the rest of the transaction's state, so no reader
        // sees the event committed and the record not.
        // トランザクションの他の状態と一緒に適用するので、「イベントはコミット済みなのに
        // レコードは未反映」という状態をどの読み手も観測しない。
        apply: () => {
          applied = this.applyExtensionRevision(
            sequence,
            occurredAt,
            command.commandId,
            request.domain,
            parsed,
            recordRef,
          );
        },
      });
      if (applied === undefined) {
        // The command key named another transaction, which the replay
        // check above refuses before anything is published.
        // コマンドキーが別のトランザクションを指していた場合。通常は上のリプレイ検査が
        // 公開前に拒否する。
        throw new ManagedSessionConflictError(
          `command ${command.commandId} was committed without a Stage H record.`,
        );
      }
      return { receipt, ...applied };
    });
  }

  /** The latest committed revision of a Stage H record, if any. （Stage H レコードの最新コミット済みリビジョン。なければ undefined） */
  extensionRecord(
    domain: ManagedSessionDomain,
    recordId: string,
  ): ManagedSessionExtensionRecord | undefined {
    return this.extensionRecords.get(
      managedExtensionRecordKey(this.sessionKey.sessionId, domain, recordId),
    );
  }

  extensionRecordsInDomain(
    domain: ManagedSessionDomain,
  ): readonly ManagedSessionExtensionRecord[] {
    return [...(this.extensionDomains.get(domain)?.values() ?? [])];
  }

  /**
   * The extension commit an earlier `commitExtensionRecord` or
   * `commitOperationReplayed` landed under this operation/command identity,
   * without the content comparison the commit path applies: a caller
   * answering a relayed operation's retry with its original result must
   * never rebuild the revision first (the rebuilt body would not
   * digest-match the committed one).
   *
   * 日本語
   * 以前の `commitExtensionRecord` または `commitOperationReplayed` が、この
   * operation/command 識別子でコミットした拡張コミット。コミット経路が行う内容比較は
   * しない: 中継された操作の再試行に元の結果で応答する呼び出し側は、先にリビジョンを
   * 再構築してはならない（再構築した本体はコミット済みのものとダイジェストが一致しない）。
   */
  committedExtensionOperation(
    operation: string,
    commandId: string,
  ): CommittedExtensionOperation | undefined {
    const previous = this.transactions.get(
      managedSessionCommandKey(operation, commandId),
    );
    if (previous === undefined) {
      return undefined;
    }
    return this.operationFromTransaction(previous);
  }

  /**
   * The same lookup without the operation-name key: an idempotency key is
   * one operation on the public surface, so a retry under a different
   * operation kind must find the landing and conflict, not slip past into
   * a second commit. The transactions map is rebuilt from the journal on
   * reopen, so the check survives the control plane losing its own row.
   *
   * 日本語
   * 操作名をキーに含めない同じ検索。冪等キーは公開 API 上 1 つの操作に対応するので、
   * 別の操作種別での再試行も既存のコミットを見つけて衝突とすべきで、2 回目のコミットに
   * すり抜けてはならない。transactions マップは再オープン時にジャーナルから再構築されるため、
   * コントロールプレーンが自分の行（DB レコード）を失ってもこの検査は有効なまま。
   * 【補足】コマンドキーは `operation + '\0' + commandId` 形式なので、末尾一致で探している。
   */
  committedExtensionOperationByCommandId(commandId: string):
    | {
        readonly operation: string;
        readonly result: CommittedExtensionOperation;
      }
    | undefined {
    for (const [key, previous] of this.transactions) {
      if (!key.endsWith(`\u0000${commandId}`)) {
        continue;
      }
      const result = this.operationFromTransaction(previous);
      if (result !== undefined) {
        return {
          operation: key.slice(0, key.length - commandId.length - 1),
          result,
        };
      }
    }
    return undefined;
  }

  // 【補足】トランザクションのシーケンス範囲を走査し、Stage H レコードのイベントがあれば
  // 'record'、operation.replayed マーカーがあれば 'replayed' として返す。
  private operationFromTransaction(
    previous: ManagedSessionCommittedTransaction,
  ): CommittedExtensionOperation | undefined {
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.extensionEvents.get(sequence);
      if (committed !== undefined) {
        return {
          kind: 'record',
          result: {
            receipt: {
              ...previous.receipt,
              committedSequence: this.committed,
              replayed: true,
            },
            ...committed,
          },
        };
      }
      const event = this.events[sequence - 1];
      if (event?.kind === 'operation.replayed') {
        return {
          kind: 'replayed',
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          domain: event.payload['domain'] as ManagedSessionDomain,
          recordId: event.payload['recordId'] as string,
          revision: event.payload['revision'] as number,
          recordRef: event.payload[
            'recordRef'
          ] as unknown as ManagedSessionDurableRef,
        };
      }
    }
    return undefined;
  }

  /**
   * Commits the decision to honor one extension-record operation without a
   * revision: an unchanged mutation's outcome must survive the caller's
   * answer the way a revision would, or its retry — after a lost answer —
   * would apply its content over a revision another request committed
   * meanwhile. The marker names the extension record revision it honored;
   * it revises nothing itself.
   *
   * 日本語
   * 拡張レコードの操作を、リビジョンを作らずに受理するという決定をコミットする。
   * 変化のない更新の結果も、リビジョンと同じく呼び出し側への応答より長く残らなければ
   * ならない。さもないと、応答が失われた後の再試行が、その間に別リクエストが
   * コミットしたリビジョンの上に自分の内容を適用してしまう。マーカーは受理した
   * 拡張レコードのリビジョンを名指しするだけで、自身は何も改訂しない。
   */
  async commitOperationReplayed(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly recordId: string;
      readonly revision: number;
      readonly recordRef: ManagedSessionDurableRef;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(async () => {
      // The replay answer belongs to this Session's own command log: a
      // command keyed to another Session falls through to
      // assertCommandWritable's fence, the way the sibling replay paths
      // (replayedDomain, replayedExtension) already do.
      // 日本語
      // リプレイの応答はこの Session 自身のコマンドログに属する: 別 Session をキーとする
      // コマンドは、兄弟のリプレイ経路（replayedDomain, replayedExtension）と同様に
      // assertCommandWritable のフェンスへ落ちる。
      const replayed = managedSessionKeysEqual(
        command.sessionKey,
        this.sessionKey,
      )
        ? this.committedExtensionOperation(command.operation, command.commandId)
        : undefined;
      if (replayed !== undefined) {
        return replayed.kind === 'record'
          ? replayed.result.receipt
          : replayed.receipt;
      }
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      const record = this.extensionRecord(request.domain, request.recordId);
      if (
        record === undefined ||
        record.revision !== request.revision ||
        record.recordRef.resourceId !== request.recordRef.resourceId ||
        record.recordRef.digest !== request.recordRef.digest
      ) {
        throw new ManagedSessionConflictError(
          `operation replay of ${request.domain}/${request.recordId} at revision ${request.revision} names no committed revision.`,
        );
      }
      // Refused before publishing, so a retry loop leaves no body behind.
      // 公開（publish）前に拒否するので、再試行ループが孤立した本体リソースを残さない。
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `operation.replayed:${command.commandId}`,
            sessionKey: command.sessionKey,
            kind: 'operation.replayed',
            occurredAt: this.now(),
            payload: {
              domain: request.domain,
              recordId: request.recordId,
              revision: request.revision,
              // The authoritative ref of the honored revision, not the
              // caller's: the guard above proves resourceId and digest,
              // and the marker must answer the ref the record carries.
              // 呼び出し側のものではなく、受理したリビジョンの権威ある参照を使う: 上のガードで
              // resourceId と digest は確認済みであり、マーカーはレコードが持つ参照を返すべきため。
              recordRef: record.recordRef,
            },
          },
        ],
        [actor],
      );
      return receipt;
    });
  }

  /**
   * The Stage H resources read and verified when this log was opened, by
   * resource ID: each record, together with every resource its body
   * references. A caller verifying a wider closure can skip them, still
   * checking that no other reference names the same ID differently, and must
   * itself descend into what those referenced resources reference in turn.
   * Only a log opened with `retainVerifiedResources` keeps them, and only
   * until the first call takes them; a later call returns none.
   *
   * 日本語
   * このログのオープン時に読み込み・検証した Stage H リソースを、リソース ID ごとに返す:
   * 各レコードと、その本体が参照するすべてのリソース。より広い閉包（closure）を検証する
   * 呼び出し側はこれらをスキップできるが、同じ ID を別内容で指す参照がないことは確認し、
   * さらにそれらの参照先リソースが参照するものへは自分で降りていく必要がある。
   * 保持されるのは `retainVerifiedResources` 付きでオープンしたログだけで、かつ最初の
   * 呼び出しが取得するまで。2 回目以降の呼び出しは空を返す。
   */
  async takeVerifiedExtensionResources(): Promise<
    ReadonlyMap<string, ManagedSessionDurableRef>
  > {
    const verified = new Map<string, ManagedSessionDurableRef>();
    for (const [resourceId, entry] of this.verifiedResources) {
      await entry.verified;
      verified.set(resourceId, entry.ref);
    }
    this.verifiedResources.clear();
    return verified;
  }

  /**
   * The Session's task list, rebuilt from the committed records: newest
   * first, then by task ID, both descending.
   *
   * 日本語
   * コミット済みレコードから再構築した Session のタスク一覧。作成日時の新しい順、
   * 同時刻ならタスク ID の降順。
   * 【補足】`(task): task is ManagedSessionTaskView => ...` は型ガード（type predicate）。
   * filter 後の配列から null が除かれた型として扱える。
   */
  taskViews(): readonly ManagedSessionTaskView[] {
    return [...this.extensionRecords.values()]
      .map((record) => record.task)
      .filter((task): task is ManagedSessionTaskView => task !== null)
      .sort((left, right) =>
        left.createdAt !== right.createdAt
          ? right.createdAt - left.createdAt
          : left.taskId < right.taskId
            ? 1
            : -1,
      );
  }

  /**
   * Issues an OperationGrant for the owner of a committed record, so it can
   * finish the listed phases without a model activation. The operation, the
   * revision and the plan come from committed facts: the command that opened
   * the record, its current revision and that revision's resource. The
   * owner, the Workspace generation and the phases are the caller's, and the
   * slices that register phases add their checks. Nothing is journaled, so
   * issuing again later renews the grant, and the Runtime's gate accepts
   * another owner or scope only under a new revision of the record.
   *
   * 日本語
   * コミット済みレコードの所有者に OperationGrant（操作許可）を発行し、モデルの
   * アクティベーションなしで列挙したフェーズを完了できるようにする。操作・リビジョン・
   * 計画はコミット済みの事実（レコードを開いたコマンド、現在のリビジョン、その
   * リビジョンのリソース）から取る。所有者・Workspace 世代・フェーズは呼び出し側が
   * 指定し、フェーズを登録する各スライスが独自の検査を加える。ジャーナルには何も
   * 記録しないので、後で再発行すれば許可が更新される。Runtime のゲートが別の所有者や
   * スコープを受け入れるのは、レコードの新しいリビジョンの下でだけである。
   */
  issueOperationGrant(request: {
    readonly domain: ManagedSessionDomain;
    readonly recordId: string;
    readonly ownerId: string;
    readonly workspaceGeneration: string;
    readonly phases: readonly string[];
    readonly leaseDurationMs: number;
  }): OperationGrant {
    const record = this.extensionRecord(request.domain, request.recordId);
    if (record === undefined) {
      throw new ManagedSessionConflictError(
        `no ${request.domain} record ${request.recordId} is committed.`,
      );
    }
    return parseOperationGrant({
      sessionKey: this.sessionKey,
      operationId: record.operationId,
      domain: request.domain,
      operationRevision: record.revision,
      ownerId: request.ownerId,
      workspaceGeneration: request.workspaceGeneration,
      resourceScope: {
        recordRef: record.recordRef,
        phases: [...request.phases],
      },
      leaseDurationMs: request.leaseDurationMs,
      expiresAt: this.now() + request.leaseDurationMs,
    });
  }

  /**
   * A retried command returns what it committed, before anything is
   * published again.
   *
   * 日本語
   * 再試行されたコマンドは、何かを再度公開する前に、以前コミットした結果を返す。
   * 【補足】同じ commandId で内容ダイジェストが異なれば衝突エラー。セッションキーが
   * 異なる場合は undefined を返し、後段の assertCommandWritable のフェンスに任せる。
   */
  private replayedDomain(
    command: ManagedSessionCommand,
    domain: ManagedSessionDomain,
  ): ManagedSessionDomainReceipt | undefined {
    const previous = this.transactions.get(
      managedSessionCommandKey(command.operation, command.commandId),
    );
    if (
      previous === undefined ||
      !managedSessionKeysEqual(command.sessionKey, this.sessionKey)
    ) {
      return undefined;
    }
    if (previous.contentDigest !== command.contentDigest) {
      throw new ManagedSessionConflictError(
        `command ${command.commandId} was already committed with different content.`,
      );
    }
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.domainEvents.get(sequence);
      // A retry naming another domain falls through to the conflict below
      // rather than resolving with the record its own domain committed.
      // 別ドメインを名指しする再試行は、そのドメインがコミットしたレコードで解決せず、
      // 下の衝突エラーに落ちる。
      if (committed !== undefined && committed.domain === domain) {
        return {
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          revision: committed.revision,
          recordRef: committed.recordRef,
        };
      }
    }
    throw new ManagedSessionConflictError(
      `command ${command.commandId} was committed without a domain record.`,
    );
  }

  /**
   * A retried command returns what it committed, before anything is
   * published again.
   *
   * 日本語
   * 再試行されたコマンドは、何かを再度公開する前に、以前コミットした結果を返す。
   * 【補足】同じ commandId で内容ダイジェストが異なれば衝突エラー。セッションキーが
   * 異なる場合は undefined を返し、後段の assertCommandWritable のフェンスに任せる。
   */
  private replayedExtension(
    command: ManagedSessionCommand,
  ): ManagedSessionExtensionReceipt | undefined {
    const previous = this.transactions.get(
      managedSessionCommandKey(command.operation, command.commandId),
    );
    if (
      previous === undefined ||
      !managedSessionKeysEqual(command.sessionKey, this.sessionKey)
    ) {
      return undefined;
    }
    if (previous.contentDigest !== command.contentDigest) {
      throw new ManagedSessionConflictError(
        `command ${command.commandId} was already committed with different content.`,
      );
    }
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.extensionEvents.get(sequence);
      if (committed !== undefined) {
        return {
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          ...committed,
        };
      }
    }
    throw new ManagedSessionConflictError(
      `command ${command.commandId} was committed without a Stage H record.`,
    );
  }

  /**
   * H5b: a route chain opens and rebinds only for an enabled adapter. The
   * committed policy names the adapter, so the gate reads the policy the
   * closure just verified; a rebind may change the policyRef, so the gate
   * runs on every channel route revision, not only the opening one.
   *
   * 日本語
   * H5b: ルートチェーンの開始と再バインドは、有効化されたアダプタに対してのみ許可される。
   * コミット済みポリシーがアダプタを名指しするので、ゲートは直前に閉包検証したポリシーを
   * 読む。再バインドで policyRef が変わり得るため、ゲートは開始時だけでなく
   * チャネルルートの全リビジョンで実行する。
   */
  private async assertChannelRouteAdmittable(
    domain: ManagedSessionDomain,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
  ): Promise<void> {
    if (domain !== 'channel_route') return;
    const policy = decodeChannelPolicy(
      await this.resources!.read(parseChannelRoute(parsed.record).policyRef),
    );
    assertManagedSessionChannelAdapterEnabled(policy.adapter);
  }

  /**
   * `operationId` is the command that commits the revision. The command that
   * opens a record becomes its operation, so it may open no other record.
   *
   * 日本語
   * `operationId` はリビジョンをコミットするコマンド。レコードを開いたコマンドが
   * そのレコードの操作（operation）になるので、同じコマンドで他のレコードを開くことはできない。
   */
  private assertExtensionRevision(
    domain: ManagedSessionDomain,
    body: ManagedExtensionRecordBody,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
    operationId: string,
    reject: (message: string) => never,
  ): void {
    const previous = this.extensionRecord(domain, parsed.recordId);
    if (domain === 'schedule') {
      // H6b: a definition lives in its target Session, and only the modes
      // the mode gate names open a chain (decisions 1 and 13).
      // Every revision passes the mode gate: the mode is not a fixed key of
      // the chain, so a later revision could otherwise name a mode no
      // first revision may open.
      // 日本語
      // H6b: 定義（スケジュール）は対象 Session 内に置かれ、モードゲートが許可する
      // モードだけがチェーンを開始できる（決定事項 1 と 13）。
      // モードはチェーンの固定キーではないため、全リビジョンがモードゲートを通る。
      // さもないと、後続リビジョンが「最初のリビジョンでは開けないモード」を
      // 名乗れてしまう。
      const schedule = parseScheduleRecord(parsed.record);
      assertManagedSessionScheduleSessionModeEnabled(schedule.sessionMode);
      if (
        schedule.sessionMode === 'persistent' &&
        schedule.targetSessionId !== this.sessionKey.sessionId
      ) {
        reject(
          'Schedule targetSessionId must be this Session for a persistent definition.',
        );
      }
    }
    if (domain === 'automation_run' && previous === undefined) {
      // H6b: a run binds to its live definition at the current revision,
      // and its id is the derivation of its own occurrence, so a second
      // claim of one occurrence meets the committed run (decisions 2, 3).
      // 日本語
      // H6b: 自動化実行（automation run）は現リビジョンの稼働中の定義に結び付き、
      // その ID は自身の発生（occurrence）から導出される。そのため同一発生に対する
      // 2 回目の要求は、コミット済みの実行に突き当たる（決定事項 2, 3）。
      const run = parseAutomationRunRecord(parsed.record);
      const target = this.extensionRecord('schedule', run.scheduleId);
      const schedule =
        target === undefined ? undefined : parseScheduleRecord(target.record);
      if (
        schedule === undefined ||
        isTerminalRunState(schedule.run.state) ||
        schedule.definitionRevision !== run.definitionRevision ||
        schedule.sessionMode !== run.sessionMode ||
        schedule.targetSessionId !== run.targetSessionId
      ) {
        reject(
          'Automation run must bind to its live definition at the current revision.',
        );
      }
      if (
        run.automationRunId !==
        automationRunId(run.scheduleId, run.occurrenceKey)
      ) {
        reject(
          'Automation run id must be derived from its definition and occurrence.',
        );
      }
    }
    if (domain === 'automation_run' && previous !== undefined) {
      // A claim-shaped revision against a run the chain already holds is a
      // second claim of that occurrence: the committed run answers it, not
      // a no-op revision that shifts every later step's number (decision
      // 2). Generic replay by command id never reaches this branch.
      // 日本語
      // チェーンに既にある実行に対する「要求（claim）形」のリビジョンは、その発生への
      // 2 回目の要求である: 以降の全ステップの番号をずらす無意味なリビジョンではなく、
      // コミット済みの実行がそれに答える（決定事項 2）。コマンド ID による汎用リプレイは
      // この分岐には到達しない。
      const run = parseAutomationRunRecord(parsed.record);
      if (run.run.state === 'admitted') {
        reject('A second claim of one occurrence meets the committed run.');
      }
    }
    if (domain === 'channel_delivery' && previous === undefined) {
      // H5c: a delivery goes out through a committed, live binding at the
      // revision it was planned against — never through a retired route or
      // one re-keyed since the plan.
      // 日本語
      // H5c: 配信（delivery）は、計画時に固定したリビジョンのコミット済みかつ稼働中の
      // バインディングを通って送られる。退役したルートや計画後にキーが変わったルートは使わない。
      const delivery = parseChannelDelivery(parsed.record);
      const route = this.extensionRecord('channel_route', delivery.routeId);
      const binding =
        route === undefined ? undefined : parseChannelRoute(route.record);
      if (
        binding === undefined ||
        binding.routeRevision !== delivery.routeRevision ||
        isTerminalRunState(binding.run.state)
      ) {
        reject(
          'Channel delivery must bind to its committed route at the pinned revision.',
        );
      }
    }
    if (domain === 'mcp_configuration') {
      for (const configuration of this.extensionRecordsInDomain(domain)) {
        if (
          !isDefinitionPinConsistent(
            configuration.run.definition,
            parsed.run.definition,
          )
        ) {
          reject('An MCP server revision cannot name two definition digests.');
        }
      }
    }
    if (domain === 'hook_registration') {
      // Every committed registration of a pin names the same digest, so the
      // indexed one decides as all of them would.
      // あるピンのコミット済み登録はすべて同じダイジェストを指すので、索引に入っている
      // 1 件で判定すれば全件で判定したのと同じ結果になる。
      const pin = parsed.run.definition!;
      const digest = this.hookDefinitionPins.get(hookDefinitionPinKey(pin));
      if (digest !== undefined && digest !== pin.definitionDigest) {
        reject('A Hook catalog revision cannot name two definition digests.');
      }
    }
    if (domain === 'hook_execution' && previous === undefined) {
      const execution = parseHookExecution(parsed.record);
      const registration = this.extensionRecord(
        'hook_registration',
        execution.registrationId,
      );
      if (
        registration?.run.state !== 'settled' ||
        JSON.stringify(registration.run.definition) !==
          JSON.stringify(execution.run.definition)
      ) {
        reject(
          'Hook execution must bind to its settled committed registration.',
        );
      }
      if (
        execution.onceKey !== null &&
        this.hookOnceKeys.has(execution.onceKey)
      ) {
        reject('Hook onceKey is already consumed in this Session.');
      }
      const occurrence = this.hookOccurrences.get(execution.occurrenceId);
      if (
        occurrence !== undefined &&
        (occurrence.ordinals.has(execution.ordinal) ||
          occurrence.registrationId !== execution.registrationId ||
          occurrence.eventName !== execution.eventName ||
          occurrence.planRef !== JSON.stringify(execution.planRef))
      ) {
        reject(
          'Hook occurrence must keep its registration, event and plan, with unique ordinals.',
        );
      }
    }
    if (domain === 'mcp_operation' && previous === undefined) {
      const operation = parseMcpOperation(parsed.record);
      const configuration = this.extensionRecord(
        'mcp_configuration',
        operation.configurationId,
      );
      const config =
        configuration === undefined
          ? undefined
          : parseMcpConfiguration(configuration.record);
      if (
        config === undefined ||
        config.releaseState !== 'active' ||
        config.run.state !== 'settled' ||
        config.serverId !== operation.serverId ||
        config.serverRevision !== operation.serverRevision ||
        config.configRevision !== operation.configRevision ||
        config.catalogRevision !== operation.catalogRevision ||
        config.connectionGeneration !== operation.connectionGeneration ||
        config.run.definition?.definitionDigest !==
          operation.run.definition?.definitionDigest
      ) {
        reject(
          'MCP operation must bind to its active committed configuration.',
        );
      }
    }
    if (domain === 'child_run') {
      const child = parseChildRun(parsed.record);
      if (
        isChildSessionRun(child) &&
        child.depth === 1 &&
        child.rootSessionId !== this.sessionKey.sessionId
      ) {
        reject(
          'Child run rootSessionId must be this Session for a first-level child.',
        );
      }
    }
    if (domain === 'child_acceptance') {
      const acceptance = parsed.record as ChildAcceptance;
      const target = this.extensionRecord('child_run', acceptance.childRunId);
      const child =
        target === undefined ? undefined : parseChildRun(target.record);
      if (child === undefined || !isChildSessionRun(child)) {
        reject(
          'Child acceptance must name a child Session run of this Session.',
        );
      }
      if (child.run.state !== 'settled' || child.stopReason !== 'completed') {
        reject(
          'Child acceptance must name a run that ended with its result committed.',
        );
      }
      if (
        child.ownerScopeId !== acceptance.parentScopeId ||
        child.resultVersion !== acceptance.resultVersion
      ) {
        reject(
          'Child acceptance must match its child run scope and result version.',
        );
      }
      const expectedCall =
        child.completion === 'tool' ? child.run.executionCallId : null;
      if (acceptance.parentExecutionCallId !== expectedCall) {
        reject(
          'Child acceptance must attach the completion call its child run names.',
        );
      }
      if (
        child.resultRef === null ||
        acceptance.contentDigest !== child.resultRef.digest ||
        child.terminalReceiptRef === null ||
        acceptance.terminalReceiptRef.digest !== child.terminalReceiptRef.digest
      ) {
        reject(
          'Child acceptance must bind the result and receipt its child run committed.',
        );
      }
    }
    if (domain === 'child_run') {
      // The reverse check of the acceptance's cross-record one (H4b
      // decision 7): the acceptance record is authoritative, so the run's
      // delivery may reach accepted/consumed only after the acceptance
      // chain exists, and may never retract to unknown/rejected once it
      // does. Before any acceptance, accepting → unknown stays legal as
      // the relay's retry vocabulary.
      // 日本語
      // 受理記録側のレコード横断チェックの逆方向（H4b 決定事項 7）: 受理（acceptance）
      // レコードが正であるため、実行の配送状態が accepted/consumed に達するのは受理チェーンが
      // 存在した後だけで、存在した後は unknown/rejected に戻ってはならない。受理前であれば、
      // リレーの再試行用語として accepting → unknown は引き続き許される。
      const child = parseChildRun(parsed.record);
      if (isChildSessionRun(child)) {
        const delivery = child.run.delivery!.state;
        const acceptance = this.extensionRecord(
          'child_acceptance',
          child.childRunId,
        );
        if (
          (delivery === 'accepted' || delivery === 'consumed') &&
          acceptance === undefined
        ) {
          reject(
            'Child run delivery reaches accepted or consumed only with its acceptance record.',
          );
        }
        if (
          (delivery === 'unknown' || delivery === 'rejected') &&
          acceptance !== undefined
        ) {
          reject(
            'Child run delivery cannot go unknown or rejected after its acceptance record.',
          );
        }
      }
    }
    if (domain === 'child_run' && previous === undefined) {
      // H4d's continueChildRun: a continuation opens a new run after a
      // completed one of this Session, in its scope, tree, workspace and
      // definition, and a predecessor is continued at most once, so the
      // chain stays linear. A continuation proven never to have started
      // left the predecessor untouched, so it releases it.
      // 日本語
      // H4d の continueChildRun: 継続（continuation）は、この Session で完了した実行の後に、
      // 同じスコープ・ツリー・ワークスペース・定義で新しい実行を開く。前任者が継続されるのは
      // 高々 1 回なので、チェーンは線形のまま。一度も開始しなかったと証明された継続は
      // 前任者に触れていないため、前任者を解放する（再度継続できる）。
      const child = parseChildRun(parsed.record);
      if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
        const named = this.extensionRecord(
          'child_run',
          child.predecessorChildRunId,
        );
        const predecessor =
          named === undefined ? undefined : parseChildRun(named.record);
        if (predecessor === undefined || predecessor.kind !== child.kind) {
          reject(
            'Child continuation must name a child run of this Session of its own kind.',
          );
        }
        if (predecessor.stopReason !== 'completed') {
          reject(
            'Child continuation must follow a run that completed with its result.',
          );
        }
        if (predecessor.stopRequested) {
          reject(
            'Child continuation cannot revive a run whose stop was requested.',
          );
        }
        if (
          predecessor.ownerScopeId !== child.ownerScopeId ||
          predecessor.rootSessionId !== child.rootSessionId ||
          predecessor.depth !== child.depth ||
          predecessor.workspaceMode !== child.workspaceMode ||
          predecessor.workingDirectory !== child.workingDirectory ||
          JSON.stringify(predecessor.run.definition) !==
            JSON.stringify(child.run.definition)
        ) {
          reject(
            "Child continuation must keep its predecessor's scope, tree, workspace and definition.",
          );
        }
        const continued = this.childContinuations.get(
          child.predecessorChildRunId,
        );
        const sibling =
          continued === undefined
            ? undefined
            : this.extensionRecord('child_run', continued)!.run;
        if (
          sibling !== undefined &&
          sibling.execution !== 'not_started_proven'
        ) {
          reject(
            'Child continuation must name a predecessor no other run continues.',
          );
        }
      }
    }
    if (domain === 'session_message') {
      // H4d: each journal proves what it holds. The records in the parent's
      // journal bind to its child run; a child's own lineage lives with the
      // control plane, whose store checks the other two routes.
      // 日本語
      // H4d: 各ジャーナルは自分が保持するものを証明する。親のジャーナル内のレコードは
      // その子実行に結び付く。子自身の系譜はコントロールプレーン側にあり、
      // 残り 2 つのルートはそちらのストアが検査する。
      const message = parsed.record as SessionMessage;
      const self = this.sessionKey.sessionId;
      if (
        message.direction === 'outbound' &&
        message.senderSessionId !== self
      ) {
        reject('Outbound session message must be sent by this Session.');
      }
      if (message.direction === 'inbound' && message.targetSessionId !== self) {
        reject('Inbound session message must be addressed to this Session.');
      }
      if (
        (message.direction === 'outbound') ===
        (message.route === 'to_child')
      ) {
        const named = this.extensionRecord('child_run', message.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (child === undefined || !isChildSessionRun(child)) {
          reject(
            'Session message must name a child Session run of this Session.',
          );
        }
        if (message.direction === 'inbound') {
          // Before the attach the parent cannot tell its child's Session
          // yet: the delivery waits, it is not a forgery.
          // アタッチ前は親が子の Session をまだ特定できない: 配送は待機中なのであって、
          // 偽造ではない。
          if (child.childSessionId === null) {
            reject(
              'Session message from a child arrives only once its run attached.',
            );
          }
          if (message.senderSessionId !== child.childSessionId) {
            reject(
              'Session message from a child must come from the Session its run attached.',
            );
          }
        } else {
          if (previous === undefined && isTerminalRunState(child.run.state)) {
            reject(
              'Session message to a child must name a run that has not ended.',
            );
          }
          if (
            message.targetSessionId !== null &&
            message.targetSessionId !== child.childSessionId
          ) {
            reject(
              'Session message to a child must target the Session its run attached.',
            );
          }
        }
      }
    }
    if (domain === 'session_command') {
      // H4e-b3: each journal proves what it holds. The leader's receipt
      // binds to a child run of its own journal; a member's own lineage
      // lives with the control plane, whose store checks the outbound side.
      // 日本語
      // H4e-b3: 各ジャーナルは自分が保持するものを証明する。リーダーの受領記録は
      // 自身のジャーナル内の子実行に結び付く。メンバー自身の系譜はコントロールプレーン側に
      // あり、outbound 側はそちらのストアが検査する。
      const command = parsed.record as SessionCommand;
      const self = this.sessionKey.sessionId;
      if (
        command.direction === 'outbound' &&
        command.senderSessionId !== self
      ) {
        reject('Outbound session command must be sent by this Session.');
      }
      if (command.direction === 'inbound') {
        if (command.targetSessionId !== self) {
          reject('Inbound session command must be addressed to this Session.');
        }
        const named = this.extensionRecord('child_run', command.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (child === undefined || !isChildSessionRun(child)) {
          reject(
            'Session command must name a child Session run of this Session.',
          );
        }
        if (child.childSessionId === null) {
          reject(
            'Session command from a child arrives only once its run attached.',
          );
        }
        if (command.senderSessionId !== child.childSessionId) {
          reject(
            'Session command from a child must come from the Session its run attached.',
          );
        }
      }
    }
    if (domain === 'team_state') {
      // H4e: a team lives in its lead's journal, and each member joins as a
      // live child Session run of the lead that no other team lists.
      // 日本語
      // H4e: チームはリーダーのジャーナル内に存在し、各メンバーは、他のどのチームにも
      // 載っていない、リーダーの稼働中の子 Session 実行として参加する。
      const team = parseTeamState(parsed.record);
      if (team.leadSessionId !== this.sessionKey.sessionId) {
        reject('Team must be led by this Session.');
      }
      const before =
        previous === undefined ? [] : parseTeamState(previous.record).members;
      for (const member of team.members) {
        if (before.some((each) => each.childRunId === member.childRunId)) {
          continue;
        }
        const named = this.extensionRecord('child_run', member.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (
          child === undefined ||
          !isChildSessionRun(child) ||
          isTerminalRunState(child.run.state)
        ) {
          reject(
            'Team member must join as a child Session run of this Session that has not ended.',
          );
        }
        if (
          this.extensionRecordsInDomain('team_state').some(
            (other) =>
              other.recordId !== team.teamId &&
              parseTeamState(other.record).members.some(
                (each) => each.childRunId === member.childRunId,
              ),
          )
        ) {
          reject("Team member's child run must belong to no other team.");
        }
      }
    }
    if (
      domain === 'team_task' ||
      domain === 'team_message' ||
      domain === 'team_plan'
    ) {
      // H4e: every team record belongs to a team of this journal, and only
      // an active team takes new ones, so a closing team drains.
      // 日本語
      // H4e: すべてのチームレコードはこのジャーナルのチームに属し、新規レコードを
      // 受け付けるのは active なチームだけ。そのため終了中のチームは残りを処理し切る（drain）。
      const { teamId } = parsed.record as { teamId: string };
      const named = this.extensionRecord('team_state', teamId);
      const team =
        named === undefined ? undefined : parseTeamState(named.record);
      if (
        team === undefined ||
        (previous === undefined && team.lifecycle !== 'active')
      ) {
        reject('Team record must open in an active team of this Session.');
      }
      const takesPart = (name: string) =>
        name === MANAGED_TEAM_LEADER ||
        team.members.some((member) => member.name === name);
      if (domain === 'team_task') {
        const task = parseTeamTask(parsed.record);
        const earlier =
          previous === undefined ? undefined : parseTeamTask(previous.record);
        if (
          earlier === undefined &&
          this.extensionRecordsInDomain('team_task').some((other) => {
            const each = parseTeamTask(other.record);
            return each.teamId === teamId && each.number === task.number;
          })
        ) {
          reject('Team task number must be unique in its team.');
        }
        if (
          task.owner !== null &&
          task.owner !== earlier?.owner &&
          !takesPart(task.owner)
        ) {
          reject('Team task owner must be the leader or a member of its team.');
        }
        const added = task.blockedBy.filter(
          (blocker) => !earlier?.blockedBy.includes(blocker),
        );
        for (const blocker of added) {
          const other = this.extensionRecord('team_task', blocker);
          if (
            other === undefined ||
            parseTeamTask(other.record).teamId !== teamId
          ) {
            reject('Team task must be blocked only by tasks of its team.');
          }
        }
        // Only the new edges can close a cycle: one does exactly when this
        // task is reachable from a new blocker.
        // 循環を閉じ得るのは新しく追加された辺だけ: 新しいブロッカーからこのタスクへ
        // 到達できるときに限り循環ができる。
        // 【補足】以下はスタック（pending）を使った深さ優先探索（DFS）による循環検出。
        const pending = [...added];
        const seen = new Set<string>();
        while (pending.length > 0) {
          const next = pending.pop()!;
          if (next === task.taskId) {
            reject('Team task dependencies must not form a cycle.');
          }
          if (seen.has(next)) continue;
          seen.add(next);
          pending.push(
            ...parseTeamTask(this.extensionRecord('team_task', next)!.record)
              .blockedBy,
          );
        }
      }
      if (domain === 'team_message') {
        const message = parseTeamMessage(parsed.record);
        // Every revision, not only the opening: the roster only grows, so a
        // lawful successor always passes, while one that readdresses the
        // message is refused before its recipient is looked up below.
        // 日本語
        // 開始時だけでなく全リビジョンで検査する: 名簿（roster）は増えるだけなので正当な
        // 後継は常に通る一方、宛先を変えるリビジョンは下で受信者を探す前に拒否される。
        if (!takesPart(message.from) || !takesPart(message.to)) {
          reject(
            'Team message must travel between the leader and members of its team.',
          );
        }
        if (message.targetSessionId !== null) {
          // The leader is this Session; a member is the Session its run
          // attached, so a message to one not attached yet stays planned.
          // リーダーはこの Session、メンバーはその実行がアタッチした Session。そのため
          // まだアタッチしていないメンバー宛のメッセージは planned のまま留まる。
          let target: string | null = this.sessionKey.sessionId;
          if (message.to !== MANAGED_TEAM_LEADER) {
            const member = team.members.find(
              (each) => each.name === message.to,
            )!;
            const child = parseChildRun(
              this.extensionRecord('child_run', member.childRunId)!.record,
            );
            target = isChildSessionRun(child) ? child.childSessionId : null;
          }
          if (message.targetSessionId !== target) {
            reject('Team message must target the Session of its recipient.');
          }
        }
      }
      if (domain === 'team_plan' && previous === undefined) {
        const plan = parseTeamPlan(parsed.record);
        if (
          !team.members.some(
            (member) => member.name === plan.member && member.planModeRequired,
          )
        ) {
          reject(
            'Team plan must come from a member of its team that requires plan mode.',
          );
        }
      }
    }
    if (previous === undefined) {
      if (!body.isStart(parsed.record)) {
        reject(
          `the first revision of ${domain} record ${parsed.recordId} must open its run.`,
        );
      }
      const opened = this.openingOperations.get(operationId);
      if (opened !== undefined) {
        reject(
          `command ${operationId} already opened ${opened.domain} record ${opened.recordId}.`,
        );
      }
      return;
    }
    if (!body.isSuccessor(previous.record, parsed.record)) {
      reject(
        `${domain} record ${parsed.recordId} cannot follow its revision ${previous.revision}.`,
      );
    }
  }

  // 【補足】検証済みのリビジョンをインメモリ索引（extensionRecords, extensionDomains,
  // extensionEvents、および受け入れ用索引）に反映する。タスク種別を持つドメインなら
  // タスクビュー（taskViews() が返すもの）も投影（projectManagedTask）して更新する。
  // commit 時（apply コールバック経由）と open 時の再構築の両方から呼ばれる。
  private applyExtensionRevision(
    sequence: number,
    occurredAt: number,
    operationId: string,
    domain: ManagedSessionDomain,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
    recordRef: ManagedSessionDurableRef,
  ): Omit<ManagedSessionExtensionReceipt, 'receipt'> {
    const sessionId = this.sessionKey.sessionId;
    const key = managedExtensionRecordKey(sessionId, domain, parsed.recordId);
    const previous = this.extensionRecords.get(key);
    const taskKind = MANAGED_EXTENSION_RECORD_BODIES[domain]!.taskKindOf(
      parsed.record,
    );
    const taskId = taskKind === null ? null : managedTaskId(key);
    const record: ManagedSessionExtensionRecord = Object.freeze({
      domain,
      recordId: parsed.recordId,
      revision: (previous?.revision ?? 0) + 1,
      operationId: previous?.operationId ?? operationId,
      recordRef,
      record: parsed.record,
      run: parsed.run,
      task:
        taskKind === null
          ? null
          : Object.freeze({
              taskId: taskId!,
              sessionId,
              kind: taskKind,
              ...projectManagedTask(
                previous?.task ?? null,
                parsed.run,
                occurredAt,
                domain === 'child_run'
                  ? parseChildRun(parsed.record).stopRequested
                  : false,
              ),
            }),
    });
    this.extensionRecords.set(key, record);
    let inDomain = this.extensionDomains.get(domain);
    if (inDomain === undefined) {
      inDomain = new Map();
      this.extensionDomains.set(domain, inDomain);
    }
    inDomain.set(key, record);
    // What admission indexes never changes across a record's revisions.
    // 受け入れ用の索引の対象はレコードのリビジョン間で変化しないので、初回リビジョンでのみ登録する。
    if (previous === undefined) {
      this.openingOperations.set(operationId, {
        domain,
        recordId: parsed.recordId,
      });
      if (domain === 'hook_execution') {
        const execution = parseHookExecution(parsed.record);
        if (execution.onceKey !== null)
          this.hookOnceKeys.add(execution.onceKey);
        let occurrence = this.hookOccurrences.get(execution.occurrenceId);
        if (occurrence === undefined) {
          occurrence = {
            registrationId: execution.registrationId,
            eventName: execution.eventName,
            planRef: JSON.stringify(execution.planRef),
            ordinals: new Set(),
          };
          this.hookOccurrences.set(execution.occurrenceId, occurrence);
        }
        occurrence.ordinals.add(execution.ordinal);
      }
      if (domain === 'hook_registration') {
        const pin = parsed.run.definition!;
        this.hookDefinitionPins.set(
          hookDefinitionPinKey(pin),
          pin.definitionDigest,
        );
      }
      if (domain === 'child_run') {
        const child = parseChildRun(parsed.record);
        if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
          this.childContinuations.set(
            child.predecessorChildRunId,
            child.childRunId,
          );
        }
      }
    }
    const committed = Object.freeze({
      domain,
      recordId: record.recordId,
      taskId,
      revision: record.revision,
      recordRef,
    });
    this.extensionEvents.set(sequence, committed);
    return committed;
  }

  /**
   * Replays the Stage H records a reopened log holds. Every revision was
   * checked when it committed, so one that no longer reads or chains means
   * the log or its resources are corrupt, and opening fails.
   *
   * 日本語
   * 再オープンしたログが保持する Stage H レコードを再生する。各リビジョンはコミット時に
   * 検査済みなので、読めない・チェーンにつながらないリビジョンがあれば、ログか
   * そのリソースが壊れていることを意味し、オープンは失敗する。
   */
  private async rebuildExtensionRecords(): Promise<void> {
    const events = this.events.filter(
      (event) =>
        event.kind === 'domain.committed' &&
        MANAGED_EXTENSION_RECORD_BODIES[
          event.payload['domain'] as ManagedSessionDomain
        ] !== undefined,
    );
    if (events.length > 0 && this.resources === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read Stage H records.',
      );
    }
    // Reading and verifying run a bounded window ahead; the chain checks
    // and the state they build still follow the journal order.
    // 日本語
    // 読み込みと検証は上限付きのウィンドウで先読み（並行実行）するが、チェーン検査と
    // それが構築する状態は引き続きジャーナル順に従う。
    // 【補足】最大 REBUILD_READ_AHEAD 件の Promise を先に起動しておき、shift() で
    // 先頭から順に await する。I/O を並列化しつつ適用順は保つパターン。
    const loads: Array<Promise<LoadedExtensionRevision | null>> = [];
    let started = 0;
    try {
      for (const event of events) {
        while (started < events.length && loads.length < REBUILD_READ_AHEAD) {
          const load = this.loadExtensionRevision(events[started++]!);
          // Awaited in its turn; an earlier failure must not leave it
          // unhandled.
          // 順番が来たら await するが、それ以前の失敗で未処理の reject
          // （unhandled rejection）として残らないよう catch を付けておく。
          load.catch(() => undefined);
          loads.push(load);
        }
        const loaded = await loads.shift()!;
        if (loaded === null) {
          continue;
        }
        const { domain, body, parsed, recordRef } = loaded;
        this.assertExtensionRevision(
          domain,
          body,
          parsed,
          event.payload['operationId'] as string,
          (message) => {
            throw new ManagedSessionRecordError(
              `session log is corrupt: ${message}`,
            );
          },
        );
        this.applyExtensionRevision(
          event.sequence,
          event.occurredAt,
          event.payload['operationId'] as string,
          domain,
          parsed,
          recordRef,
        );
      }
    } catch (error) {
      // No read started ahead outlives the failed open.
      // 先読みで開始した読み込みが、失敗したオープンより後まで残らないようにする。
      await Promise.allSettled(loads);
      throw error;
    }
  }

  /** Reads one committed revision and verifies what it references. （コミット済みリビジョンを 1 件読み込み、その参照先を検証する） */
  private async loadExtensionRevision(
    event: ManagedSessionEvent,
  ): Promise<LoadedExtensionRevision | null> {
    const domain = event.payload['domain'] as ManagedSessionDomain;
    const body = MANAGED_EXTENSION_RECORD_BODIES[domain]!;
    const recordRef = event.payload[
      'recordRef'
    ] as unknown as ManagedSessionDurableRef;
    const bytes = await this.resources!.read(recordRef);
    const value = parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    // A record an envelope domain committed before its body was registered
    // is not a Stage H body; a body that once passed the closed-key rule
    // cannot parse one, so it is skipped intact.
    // 日本語
    // 本体形式が登録される前にエンベロープ形式のドメインがコミットしたレコードは
    // Stage H 本体ではない。閉じたキー規則を一度通った本体はそれを解析できないので、
    // 手を付けずにスキップする。
    if (isPreRegistrationEnvelope(value)) {
      return null;
    }
    const parsed = body.parse(value);
    await this.verifyExtensionResources(domain, parsed.record, true);
    // The record and what it references are verified; nothing reads it again.
    // レコードとその参照先は検証済み。以後これを再度読むことはない（読み込み済みバイト列で登録）。
    await this.verifyResource(recordRef, bytes);
    return { domain, body, parsed, recordRef };
  }

  /**
   * Reads the resources a record references. A commit reads each of them,
   * as the Session store would refuse a missing one; replaying an opened
   * log reads each distinct resource once.
   *
   * 日本語
   * レコードが参照するリソースを読み込む。コミット時は、Session ストアが欠落を拒否する
   * のと同様に各リソースを毎回読む。オープンしたログのリプレイ時は、異なるリソースを
   * それぞれ 1 回だけ読む。
   * 【補足】ドメインごとにどのフィールドがリソース参照かを列挙している。新ドメインを
   * 追加する際はここにも分岐を足す必要がある。
   */
  private async verifyExtensionResources(
    domain: ManagedSessionDomain,
    record: unknown,
    replay = false,
  ): Promise<void> {
    let refs: ReadonlyArray<ManagedSessionDurableRef | null> = [];
    if (domain === 'tool_stage') {
      const stage = parseManagedToolStage(record);
      refs = [stage.inputRef, stage.permissionRef, stage.resultRef];
    } else if (domain === 'mcp_configuration') {
      refs = [parseMcpConfiguration(record).catalogRef];
    } else if (domain === 'mcp_operation') {
      const operation = parseMcpOperation(record);
      refs = [operation.argsRef, operation.resultRef];
    } else if (domain === 'hook_registration') {
      refs = [parseHookRegistration(record).catalogRef];
    } else if (domain === 'hook_execution') {
      const execution = parseHookExecution(record);
      refs = [execution.planRef, execution.inputRef, execution.resultRef];
    } else if (domain === 'child_run') {
      const child = parseChildRun(record);
      refs =
        child.kind === 'shell'
          ? [child.commandRef, child.startReceiptRef, child.outputRef]
          : [child.inputRef, child.resultRef, child.terminalReceiptRef];
    } else if (domain === 'child_acceptance') {
      const acceptance = parseChildAcceptance(record);
      refs = [acceptance.contentRef, acceptance.terminalReceiptRef];
    } else if (domain === 'session_message') {
      refs = [parseSessionMessage(record).contentRef];
    } else if (domain === 'session_command') {
      const command = parseSessionCommand(record);
      refs = [command.argsRef, command.replyRef];
    } else if (domain === 'history_maintenance') {
      const maintenance = parseHistoryMaintenance(record);
      refs = [
        maintenance.requestRef,
        maintenance.candidateRef,
        ...(maintenance.schemaVersion === 2 ? [maintenance.modelStatsRef] : []),
      ];
    } else if (domain === 'team_task') {
      const task = parseTeamTask(record);
      refs = [task.descriptionRef, task.metadataRef];
    } else if (domain === 'team_message') {
      refs = [parseTeamMessage(record).contentRef];
    } else if (domain === 'team_plan') {
      const plan = parseTeamPlan(record);
      refs = [plan.planRef, plan.feedbackRef];
    } else if (domain === 'schedule') {
      refs = [parseScheduleRecord(record).promptRef];
    } else if (domain === 'automation_run') {
      refs = [parseAutomationRunRecord(record).gateOutputRef];
    } else if (domain === 'monitor_run') {
      const monitor = parseMonitorRun(record);
      refs = [
        monitor.commandRef,
        monitor.startReceiptRef,
        monitor.outputRef,
        monitor.lastObservationRef,
      ];
    } else if (domain === 'channel_route') {
      refs = [parseChannelRoute(record).policyRef];
    } else if (domain === 'channel_delivery') {
      const delivery = parseChannelDelivery(record);
      refs = [
        delivery.contentRef,
        ...delivery.segments.flatMap((segment) => [
          segment.contentRef,
          segment.receipt?.proofRef ?? null,
        ]),
      ];
    }
    // Every read settles before a failure is reported, so none outlives
    // the commit or the open it belongs to.
    // 失敗を報告する前にすべての読み込みを決着させる（Promise.allSettled）ので、
    // どの読み込みも所属するコミットやオープンより長く生き残らない。
    const results = await Promise.allSettled(
      refs.map((ref) =>
        ref === null
          ? undefined
          : replay
            ? this.verifyResource(ref)
            : this.resources!.read(ref),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /**
   * Reads a resource once while a log is replayed: a later reference that
   * names the same resource reuses the verification. A reference that
   * describes the ID differently is read again, so the store judges it as
   * it judged the first.
   *
   * 日本語
   * ログのリプレイ中、リソースを 1 回だけ読む: 同じリソースを指す後続の参照は検証結果を
   * 再利用する。同じ ID を異なる記述（kind/digest 等）で指す参照は再度読み込み、
   * 最初と同じ基準でストアに判定させる。
   * 【補足】検証中の Promise 自体をキャッシュするので、並行する同一 ID の検証も 1 回の
   * 読み込みを共有する。失敗した場合はキャッシュから削除する。
   */
  private async verifyResource(
    ref: ManagedSessionDurableRef,
    bytes?: Buffer,
  ): Promise<void> {
    const existing = this.verifiedResources.get(ref.resourceId);
    if (existing !== undefined) {
      if (
        existing.ref.kind === ref.kind &&
        existing.ref.schemaVersion === ref.schemaVersion &&
        existing.ref.byteLength === ref.byteLength &&
        existing.ref.digest === ref.digest
      )
        return existing.verified;
      if (bytes === undefined) await this.resources!.read(ref);
      return;
    }
    const entry = {
      ref: Object.freeze({
        resourceId: ref.resourceId,
        kind: ref.kind,
        schemaVersion: ref.schemaVersion,
        byteLength: ref.byteLength,
        digest: ref.digest,
      }),
      verified:
        bytes === undefined
          ? this.resources!.read(ref).then(() => undefined)
          : Promise.resolve(),
    };
    this.verifiedResources.set(ref.resourceId, entry);
    entry.verified.catch(() => {
      if (this.verifiedResources.get(ref.resourceId) === entry)
        this.verifiedResources.delete(ref.resourceId);
    });
    return entry.verified;
  }

  /**
   * One transaction at a time. The writer lease serialises individual lines,
   * which is not enough: concurrent transactions would interleave their event
   * records around each other's commit markers.
   *
   * 日本語
   * トランザクションは一度に 1 つ。ライターリースは個々の行を直列化するが、それだけでは
   * 不十分: 並行するトランザクションのイベントレコードが互いのコミットマーカーの前後に
   * 混ざり込んでしまう。
   * 【補足】このコメントは本来 runSerial() の説明だが、間に settlePendingAppend() が
   * 挿入されたため位置がずれている【推測】。
   */
  /**
   * Settles a pending append for a caller that reads replay state or
   * publishes a body before it commits. The work rides the serial queue, so
   * a landed transaction is applied before the caller's read.
   *
   * 日本語
   * リプレイ状態を読む、またはコミット前に本体を公開する呼び出し側のために、保留中の
   * 追記を決着させる。処理は直列キューに乗るため、書き込み済みのトランザクションは
   * 呼び出し側の読み取りより前に適用される。
   */
  settlePendingAppend(): Promise<void> {
    return this.runSerial(async () => undefined);
  }

  private runSerial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.retirementPreparation) {
      return Promise.reject(
        new ManagedSessionConflictError(
          'original CSI retirement admission is closed.',
        ),
      );
    }
    const run = async () => {
      // Settle before the operation reads replay state or publishes the body
      // it would rebuild: a landed-but-unacknowledged attempt must be applied
      // first, or the retry answers with the wrong record reference (or no
      // extension record) while the commit itself replays.
      // 日本語
      // 操作がリプレイ状態を読んだり、再構築する本体を公開したりする前に決着させる:
      // 書き込まれたが確認応答のない試行を先に適用しないと、コミット自体はリプレイされる
      // 一方で、再試行が誤ったレコード参照（または拡張レコードなし）で応答してしまう。
      // 【補足】保留中のアクティベーション更新（renewal）も同様に先に決着させる。
      if (this.unsettledAppend !== undefined)
        await this.settleUnsettledAppend();
      if (this.unsettledActivationRenewal !== undefined)
        await this.settleActivationRenewal();
      return operation();
    };
    // 【補足】`this.queue.then(run, run)` は前の処理が成功しても失敗しても次を実行する。
    // queue 自体は常に resolve する Promise に置き換え、エラーが後続に伝播しないようにしている。
    const pending = this.queue.then(run, run);
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  // 【補足】書き込み前の共通ガード: 過去の追記失敗で書き込み停止中でないこと、
  // コマンドのセッションキーがこのセッションと一致すること（別セッションへの誤書き込み防止）。
  private assertCommandWritable(command: ManagedSessionCommand): void {
    if (this.writeFailure !== undefined) {
      throw new ManagedSessionWritesStoppedError(this.writeFailure);
    }
    if (!managedSessionKeysEqual(command.sessionKey, this.sessionKey)) {
      throw new ManagedSessionConflictError(
        'command session key does not match this session.',
      );
    }
  }

  private assertExpectedSequence(command: ManagedSessionCommand): void {
    if (
      command.expectedSequence !== undefined &&
      command.expectedSequence !== this.committed
    ) {
      throw new ManagedSessionConflictError(
        `expectedSequence ${command.expectedSequence} does not match the committed sequence ${this.committed}; re-read before retrying.`,
      );
    }
  }

  /**
   * `extension` names the one Stage H record event the caller prepared and
   * applies its revision once the transaction commits; any other event of a
   * domain with a record body is refused, so no path commits one around its
   * revision chain, and so is any other event that takes an ID of the form
   * those events use, so none can block them.
   *
   * 日本語
   * `extension` は呼び出し側が用意した唯一の Stage H レコードイベントを指し、トランザクションの
   * コミット時にそのリビジョンを適用する。レコード本体を持つドメインの他のイベントは
   * 拒否されるので、リビジョンチェーンを迂回してコミットする経路は存在しない。
   * またそれらのイベントと同じ形式の ID を使う他のイベントも拒否されるので、
   * ID を先取りして妨害することもできない。
   *
   * 【補足】全書き込みが通る中核メソッド。手順:
   *   1. 同じコマンドキーが既にあれば、内容ダイジェスト一致ならリプレイ応答、不一致なら衝突。
   *   2. 各イベントを解析し、履歴メンテナンス中の禁止種別、アクター権限、セッションキー、
   *      アクティベーションのフェンス、エポック、Stage H 経路の強制、イベント ID の重複を検査。
   *   3. シーケンス連続性・サイズ上限・トランザクション全体の制約を検査。
   *   4. encodeTransaction でコミットマーカー付きのレコード列に変換し、
   *      読み手向け本体（reader-facing body）を検証してからジャーナルへ追記する。
   */
  private async commit(
    command: ManagedSessionCommand,
    values: readonly unknown[],
    actors: readonly ManagedSessionActor[],
    extension?: { readonly eventId: string; readonly apply: () => void },
  ): Promise<ManagedSessionCommitReceipt> {
    this.assertCommandWritable(command);
    const key = managedSessionCommandKey(command.operation, command.commandId);
    const previous = this.transactions.get(key);
    if (previous !== undefined) {
      if (previous.contentDigest !== command.contentDigest) {
        throw new ManagedSessionConflictError(
          `command ${command.commandId} was already committed with different content.`,
        );
      }
      return {
        ...previous.receipt,
        committedSequence: this.committed,
        replayed: true,
      };
    }
    this.assertExpectedSequence(command);

    const events = values.map((value, index) => {
      const event = parseManagedSessionEvent(value);
      const maintenance = this.activeHistoryMaintenance;
      if (maintenance) {
        const source = event.payload['source'];
        if (
          event.kind === 'message.committed' ||
          event.kind === 'checkpoint.committed' ||
          event.kind === 'turn.settled' ||
          (event.kind === 'context.compacted' &&
            (!extension ||
              event.payload['compactionId'] !== maintenance.operationId)) ||
          // A wake source is admitted during maintenance: the pump defers
          // its turn until compaction settles, so refusing it would stall a
          // delivery every sibling source parks instead.
          // 日本語
          // 起床（wake）系の入力元はメンテナンス中も受け付ける: ポンプは圧縮が決着するまで
          // そのターンを延期するので、拒否すると、他の同種の入力元なら待機させるだけの
          // 配送を止めてしまう。
          (event.kind === 'input.accepted' &&
            !isChildNotificationSource(source) &&
            ![
              'monitor',
              'automation',
              'channel',
              'session_message',
              'loop',
              'pr_event',
            ].includes(String(source)))
        )
          throw new ManagedSessionConflictError(
            'Session history maintenance is active.',
          );
      }
      const actor = actors[index];
      assertManagedSessionEventActor(event, actor.class);
      if (!managedSessionKeysEqual(event.sessionKey, this.sessionKey)) {
        throw new ManagedSessionConflictError(
          'event session key does not match this session.',
        );
      }
      this.assertActorFence(event, actor);
      if (event.kind === 'activation.changed') {
        this.assertActivationEpoch(event);
      }
      if (
        event.kind === 'domain.committed' &&
        MANAGED_EXTENSION_RECORD_BODIES[
          event.payload['domain'] as ManagedSessionDomain
        ] !== undefined &&
        event.eventId !== extension?.eventId
      ) {
        throw new ManagedSessionConflictError(
          `${event.payload['domain']} records commit only through commitExtensionRecord.`,
        );
      }
      // Only an enabled domain commits records, whatever the path: the
      // generic appends would otherwise take any name in the index. The
      // child_run gate is per capability kind; this commit already passed
      // it in commitExtensionRecord, which is the only path a child_run
      // event may take (the check right above).
      // 日本語
      // 経路にかかわらず、レコードをコミットできるのは有効化されたドメインだけ: さもないと
      // 汎用の追記経路が索引内の任意の名前を使えてしまう。child_run のゲートは機能種別ごとで、
      // child_run イベントが通れる唯一の経路である commitExtensionRecord（直上のチェック）で
      // このコミットは既にそれを通過している。
      if (event.kind === 'domain.committed') {
        const domain = event.payload['domain'] as ManagedSessionDomain;
        if (domain !== 'child_run') {
          this.assertDomainAdmittable(domain);
        }
      }
      if (
        event.eventId !== extension?.eventId &&
        EXTENSION_EVENT_ID.test(event.eventId)
      ) {
        throw new ManagedSessionConflictError(
          `event id ${event.eventId} is reserved for Stage H records.`,
        );
      }
      if (this.eventIds.has(event.eventId)) {
        throw new ManagedSessionConflictError(
          `event id ${event.eventId} is already committed.`,
        );
      }
      return event;
    });
    if (events.length === 0) {
      throw new ManagedSessionRecordError(
        'a transaction must contain at least one event.',
      );
    }
    if (new Set(events.map((event) => event.eventId)).size !== events.length) {
      throw new ManagedSessionConflictError(
        'a transaction must not repeat an event id.',
      );
    }
    if (events[0].sequence !== this.committed + 1) {
      throw new ManagedSessionConflictError(
        `transaction starts at sequence ${events[0].sequence} but the committed sequence is ${this.committed}.`,
      );
    }
    const encoded = events.map((event) => JSON.stringify(event));
    encoded.forEach((line, index) => {
      if (
        Buffer.byteLength(line, 'utf8') > MANAGED_SESSION_LIMITS.maxEventBytes
      ) {
        throw new ManagedSessionRecordError(
          `event ${events[index].eventId} exceeds ${MANAGED_SESSION_LIMITS.maxEventBytes} bytes.`,
        );
      }
    });
    assertManagedSessionTransaction(
      events,
      encoded.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0),
    );

    const { marker, records, lastRecordUuid } = this.encodeTransaction(
      command,
      events,
    );

    for (const event of events) {
      await this.assertReaderFacingBody(event);
    }

    const branches = await this.validateRecoveryFacts(events);

    // Events first, marker last: a crash before the marker leaves the
    // transaction invisible rather than half applied.
    // イベントが先、マーカーが最後: マーカー前にクラッシュしてもトランザクションは
    // 半端に適用されるのではなく「見えない」状態になる（マーカーがコミットの証）。
    try {
      await this.journal.appendTransaction(records);
      this.lastRecordUuid = lastRecordUuid;
    } catch (cause) {
      if (cause instanceof ManagedSessionCommitRejectedError) throw cause;
      if (
        cause instanceof ManagedSessionAppendUnsettledError &&
        this.journal.settleAppend !== undefined
      ) {
        // The store can prove the outcome from its durable head, so keep the
        // exact bytes. Resume submits them again when the head has not moved;
        // re-encoding would mint a new record digest and conflict with a
        // commit that lands after this acknowledgement was lost.
        // 日本語
        // ストアは永続化された先頭（head）から結果を証明できるので、正確なバイト列を保持する。
        // 再開時、head が動いていなければ同じバイト列を再送する。再エンコードすると
        // 新しいレコードダイジェストが生成され、確認応答が失われた後に書き込まれた
        // コミットと衝突してしまう。
        this.unsettledAppend = {
          key,
          marker,
          events,
          records,
          branches,
          lastRecordUuid,
          ...(extension === undefined ? {} : { extension }),
        };
        return await this.resumeUnsettledAppend();
      }
      // Records may already be on disk, so the sequences this transaction
      // claimed are spent whether or not the marker landed.
      // レコードが既にディスク上にあるかもしれないので、マーカーが書き込まれたか否かに
      // かかわらず、このトランザクションが確保したシーケンスは消費済みとみなす
      // （writeFailure を立てて以後の書き込みを停止する）。
      this.writeFailure =
        cause instanceof Error ? cause : new Error(String(cause));
      throw cause;
    }

    return this.applyCommitted(
      key,
      marker,
      events,
      branches,
      lastRecordUuid,
      extension,
    );
  }

  /**
   * Applies one committed transaction to the in-memory authority. The normal
   * append and the settlement of an append whose acknowledgement was lost both
   * come through here, so the two advance the log identically.
   *
   * 日本語
   * コミット済みトランザクション 1 件をインメモリの権威に適用する。通常の追記も、
   * 確認応答が失われた追記の決着も、どちらもここを通るため、両者はログを同一に進める。
   */
  private applyCommitted(
    key: string,
    marker: ManagedSessionCommitMarker,
    events: readonly ManagedSessionEvent[],
    branches: ReadonlySet<string>,
    lastRecordUuid: string,
    extension?: { readonly eventId: string; readonly apply: () => void },
  ): ManagedSessionCommitReceipt {
    this.lastRecordUuid = lastRecordUuid;
    for (const event of events) {
      this.events.push(event);
      this.eventIds.set(event.eventId, event);
      this.indexCommittedEvent(event);
      if (event.kind === 'activation.changed') {
        this.activation = managedSessionActivationStateFrom(event);
      }
      if (event.kind === 'domain.committed') {
        this.recordDomainEvent(event);
      }
      this.recordRecoveryFacts(event, branches.has(event.eventId));
    }
    this.committed = marker.lastSequence;
    this.lastMarkerDigest = managedToolDigest(
      marker,
      MANAGED_SESSION_LIMITS.maxCommitMarkerBytes,
    );
    const receipt: ManagedSessionCommitReceipt = {
      transactionId: marker.transactionId,
      commandId: marker.commandId,
      operation: marker.operation,
      firstSequence: marker.firstSequence,
      lastSequence: marker.lastSequence,
      committedSequence: this.committed,
      replayed: false,
    };
    this.transactions.set(key, {
      receipt,
      contentDigest: marker.contentDigest,
    });
    extension?.apply();
    return receipt;
  }

  /**
   * Resolves the append the journal could not acknowledge. `landed` applies
   * those records here. `absent` submits the same bytes once: the head not
   * having moved is not proof the holder rolled back, and dropping the batch
   * would fence the next commit if that holder then lands. An unsettled
   * answer keeps the attempt so the next append asks again. A definite
   * rejection drops the batch without stopping the writer. Other failures
   * prove the log cannot be trusted and fence it for good.
   *
   * 日本語
   * ジャーナルが確認応答できなかった追記を解決する。`landed`（書き込み済み）なら
   * それらのレコードをここで適用する。`absent`（なし）なら同じバイト列を 1 回再送する:
   * head が動いていないことは保持者がロールバックした証明にはならず、バッチを捨てると、
   * その保持者が後から書き込んだ場合に次のコミットを締め出してしまう。未決着の回答なら
   * 試行を保持し、次の追記で再度問い合わせる。明確な拒否ならライターを止めずにバッチを
   * 破棄する。それ以外の失敗はログが信頼できないことを示し、永久に締め出す（fence）。
   */
  private async settleUnsettledAppend(): Promise<void> {
    if (this.unsettledAppend === undefined) return;
    try {
      await this.resumeUnsettledAppend();
    } catch (cause) {
      if (!(cause instanceof ManagedSessionCommitRejectedError)) throw cause;
    }
  }

  private async resumeUnsettledAppend(): Promise<ManagedSessionCommitReceipt> {
    const pending = this.unsettledAppend;
    if (pending === undefined || this.journal.settleAppend === undefined) {
      throw new ManagedSessionRecordError('no unsettled append to resume.');
    }
    const deadline = this.now() + UNSETTLED_RESUME_BUDGET_MS;
    let outcome: 'landed' | 'absent';
    try {
      outcome = await this.settleUntilKnown(deadline);
    } catch (cause) {
      if (cause instanceof ManagedSessionAppendUnsettledError) throw cause;
      this.unsettledAppend = undefined;
      this.writeFailure =
        cause instanceof Error ? cause : new Error(String(cause));
      throw cause;
    }
    if (outcome === 'absent') {
      try {
        await this.journal.appendTransaction(pending.records);
      } catch (cause) {
        if (cause instanceof ManagedSessionAppendUnsettledError) throw cause;
        this.unsettledAppend = undefined;
        if (cause instanceof ManagedSessionCommitRejectedError) throw cause;
        this.writeFailure =
          cause instanceof Error ? cause : new Error(String(cause));
        throw cause;
      }
    }
    this.unsettledAppend = undefined;
    return this.applyCommitted(
      pending.key,
      pending.marker,
      pending.events,
      pending.branches,
      pending.lastRecordUuid,
      pending.extension,
    );
  }

  // 【補足】ジャーナルの settleAppend() を、結果（landed/absent）が確定するまで
  // 250ms 間隔でポーリングする。期限（UNSETTLED_RESUME_BUDGET_MS）経過後も 1 回だけ
  // 追加で読み、それでも未決着なら ManagedSessionAppendUnsettledError を投げる。
  private async settleUntilKnown(
    deadline: number,
  ): Promise<'landed' | 'absent'> {
    let extraRead = true;
    for (;;) {
      try {
        return await this.journal.settleAppend!();
      } catch (cause) {
        if (!(cause instanceof ManagedSessionAppendUnsettledError)) {
          throw cause;
        }
        if (this.now() >= deadline) {
          if (!extraRead) throw cause;
          extraRead = false;
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  /**
   * Installs a new activation, which is what allows a Harness to append at all.
   *
   * The epoch is the authority's to assign, so the caller supplies an identity
   * and gets back the activation to present on every later append. Only a
   * coordinator may record the transition, so the actor is not a parameter.
   *
   * 日本語
   * 新しいアクティベーションをインストールする。これがあって初めて Harness は追記できる。
   *
   * エポックは権威が割り当てるものなので、呼び出し側は識別子を渡し、以後の全追記で
   * 提示するアクティベーションを受け取る。この遷移を記録できるのはコーディネーター
   * （coordinator）だけなので、アクターは引数にない。
   * 【補足】エポックは単調増加の世代番号で、古いエポックを持つ Harness の書き込みは
   * assertActorFence で拒否される（スプリットブレイン防止のフェンシングトークン）。
   */
  async installActivation(input: {
    readonly activationId: string;
    readonly workerId: string;
    /**
     * How long the install claims the activation stays live. The format
     * requires a horizon; a reader compares it against the writer lock to judge
     * whether the holder is still there.
     *
     * 日本語
     * インストールがアクティベーションの生存を主張する期間。形式上は期限（horizon）が
     * 必須で、読み手はこれをライターロックと比較して保持者がまだ存在するかを判断する。
     */
    readonly leaseDurationMs: number;
    readonly subject?: ManagedSessionSubject;
  }): Promise<{ activationId: string; epoch: number }> {
    // Settlement can land a pending install and advance the epoch; settle
    // first so the epoch assigned below is the one the log will expect.
    // 決着処理で保留中のインストールが書き込まれエポックが進むことがある。先に決着させ、
    // 下で割り当てるエポックがログの期待値と一致するようにする。
    if (
      this.unsettledAppend !== undefined ||
      this.unsettledActivationRenewal !== undefined
    ) {
      await this.settlePendingAppend();
    }
    // The install's command identity is its activation ID, so a repeated ID
    // would replay the earlier receipt without appending, and the epoch below
    // would name an activation the log never recorded. Refuse it before the
    // body is published; the replay check covers a concurrent repeat.
    // 日本語
    // インストールのコマンド識別子はアクティベーション ID なので、ID が重複すると追記せずに
    // 以前の受領記録をリプレイしてしまい、下のエポックはログに記録されていない
    // アクティベーションを指すことになる。本体を公開する前に拒否する。並行した重複は
    // リプレイ検査（receipt.replayed）が担う。
    if (this.hasInstalledActivation(input.activationId)) {
      throw activationAlreadyInstalledError(input.activationId);
    }
    const epoch = (this.activation?.epoch ?? 0) + 1;
    const installRef = await this.publishActivationBody(
      'managed-activation-install',
      {
        version: 1,
        activationId: input.activationId,
        epoch,
        workerId: input.workerId,
        leaseDurationMs: input.leaseDurationMs,
        ...(input.subject ? { subject: input.subject } : {}),
      },
    );
    const receipt = await this.commitActivation({
      activationId: input.activationId,
      epoch,
      workerId: input.workerId,
      phase: 'active',
      leaseDurationMs: input.leaseDurationMs,
      expiresAt: this.now() + input.leaseDurationMs,
      installRef,
      boundaryRef: null,
      operation: 'installActivation',
      subject: input.subject,
    });
    if (receipt === undefined) {
      // Unreachable: install passes no in-queue hold.
      // 到達不能: インストールはキュー内の hold 判定を渡さないため undefined にはならない。
      throw new ManagedSessionRecordError(
        'the activation install was not committed.',
      );
    }
    if (receipt.replayed) {
      throw activationAlreadyInstalledError(input.activationId);
    }
    return { activationId: input.activationId, epoch };
  }

  /** Whether the log already holds an install of this activation ID. （このアクティベーション ID のインストールが既にログにあるか） */
  hasInstalledActivation(activationId: string): boolean {
    return this.transactions.has(
      managedSessionCommandKey('installActivation', `${activationId}:active`),
    );
  }

  /**
   * Extends the current activation's horizon without changing its identity.
   *
   * The install stamps a fixed horizon, so a long-lived worker must renew or a
   * reader eventually sees an expired activation behind a live writer lock.
   * Renewal keeps the activation's id and epoch — it is not a handoff — and a
   * released or missing activation has nothing left to renew.
   *
   * 日本語
   * 現在のアクティベーションの期限を、識別子を変えずに延長する。
   *
   * インストールは固定の期限を刻むので、長時間動くワーカーは更新しなければならない。
   * さもないと、読み手はいずれ「生きたライターロックの裏で期限切れのアクティベーション」
   * を見ることになる。更新はアクティベーションの ID とエポックを保つ（引き継ぎではない）。
   * 解放済み・存在しないアクティベーションには更新すべきものがない。
   *
   * 【補足】2 つの経路がある:
   *   1. ジャーナルが renewActivation を実装していれば、ログにイベントを書かずに
   *      リース（ロック側）だけを更新する（settleActivationRenewal）。
   *   2. 未対応なら activation.changed（phase=active, renewalSeq 付き）をコミットする。
   */
  async renewActivation(input: {
    readonly leaseDurationMs: number;
  }): Promise<ManagedSessionActivationState | undefined> {
    if (this.recoveryBlocked) return undefined;
    const current = this.activation;
    if (current === undefined || current.phase !== 'active') {
      return undefined;
    }
    const renewalSeq = current.renewalSeq + 1;
    if (this.journal.renewActivation) {
      const renewed = await this.runSerial(async () => {
        const live = this.activation;
        if (
          this.recoveryBlocked ||
          !live ||
          live.phase !== 'active' ||
          live.activationId !== current.activationId ||
          live.epoch !== current.epoch
        )
          return { supported: true };
        if (this.writeFailure)
          throw new ManagedSessionWritesStoppedError(this.writeFailure);
        // Settling a lost acknowledgement can already have renewed this identity.
        // 失われた確認応答の決着処理で、この識別子が既に更新済みの可能性がある。
        if (live.renewalSeq !== current.renewalSeq)
          return { supported: true, activation: live };
        this.unsettledActivationRenewal = {
          activation: live,
          leaseDurationMs: input.leaseDurationMs,
          renewalSeq,
        };
        const supported = await this.settleActivationRenewal();
        return {
          supported,
          activation: supported ? this.activation : undefined,
        };
      });
      if (renewed.supported) return renewed.activation;
    }
    const receipt = await this.commitActivation({
      activationId: current.activationId,
      epoch: current.epoch,
      workerId: current.workerId,
      phase: 'active',
      leaseDurationMs: input.leaseDurationMs,
      expiresAt: this.now() + input.leaseDurationMs,
      installRef: current.installRef,
      boundaryRef: null,
      operation: 'renewActivation',
      subject: this.currentActivationSubject,
      renewalSeq,
      // The checks above ran before this renewal waited its turn, so a
      // release, a recovery block, or another renewal can have landed
      // meanwhile; a same-epoch 'active' event here would revive the
      // activation the release just ended or write behind the block.
      // 日本語
      // 上の検査はこの更新が順番待ちする前に実行されたので、その間に解放・復旧ブロック・
      // 別の更新が書き込まれている可能性がある。ここで同一エポックの 'active' イベントを
      // 書くと、解放直後のアクティベーションを復活させたり、ブロックの後ろに書き込んだり
      // してしまうため、キュー内で hold により再確認する。
      hold: (live) =>
        !this.recoveryBlocked &&
        live !== undefined &&
        live.phase === 'active' &&
        live.activationId === current.activationId &&
        live.epoch === current.epoch &&
        live.renewalSeq === current.renewalSeq,
    });
    return receipt === undefined ? undefined : this.activation;
  }

  // 【補足】ジャーナルにリース更新を依頼し、返ってきたリースが現アクティベーションと
  // 整合するか（ID・エポック・renewalSeq 一致、期限が後退しない）を検証して反映する。
  // 戻り値 false はジャーナルが更新をサポートしない（null を返した）ことを示し、
  // 呼び出し側はイベントコミット経路にフォールバックする。
  // 未決着エラー以外の失敗は writeFailure を立ててジャーナルを abort する。
  private async settleActivationRenewal(): Promise<boolean> {
    const pending = this.unsettledActivationRenewal!;
    const current = pending.activation;
    try {
      const lease = await this.journal.renewActivation!({
        activationId: current.activationId,
        epoch: current.epoch,
        renewalSeq: pending.renewalSeq,
        leaseDurationMs: pending.leaseDurationMs,
      });
      if (!lease) {
        this.unsettledActivationRenewal = undefined;
        return false;
      }
      if (
        lease.activationId !== current.activationId ||
        lease.epoch !== current.epoch ||
        lease.renewalSeq !== pending.renewalSeq ||
        !Number.isSafeInteger(lease.expiresAt) ||
        lease.expiresAt < current.expiresAt
      )
        throw new ManagedSessionRecordError(
          'invalid activation lease receipt.',
        );
      this.activation = { ...current, ...lease };
      this.unsettledActivationRenewal = undefined;
      return true;
    } catch (error) {
      if (error instanceof ManagedSessionCommitRejectedError) {
        this.unsettledActivationRenewal = undefined;
        throw error;
      }
      if (!(error instanceof ManagedSessionAppendUnsettledError)) {
        this.unsettledActivationRenewal = undefined;
        this.writeFailure =
          error instanceof Error ? error : new Error(String(error));
        await this.journal.abort().catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Records that the current activation stopped advancing the session.
   *
   * Without it a reader cannot tell a holder that finished from one that
   * vanished, so the boundary is what recovery reads. Releasing an activation
   * that is already gone is not an error: there is nothing left to fence.
   *
   * 日本語
   * 現在のアクティベーションがセッションを進めるのをやめたことを記録する。
   *
   * これがないと、読み手は「正常終了した保持者」と「消えた保持者」を区別できないので、
   * 復旧処理はこの境界（boundary）を読む。既に存在しないアクティベーションの解放は
   * エラーではない: 締め出すべきものが何も残っていないだけである。
   */
  async releaseActivation(): Promise<void> {
    const expected = this.activation;
    if (this.unsettledActivationRenewal) await this.settlePendingAppend();
    if (this.recoveryBlocked) return;
    const current = this.activation;
    if (
      current === undefined ||
      current.activationId !== expected?.activationId ||
      current.epoch !== expected?.epoch ||
      current.phase === 'released' ||
      current.phase === 'revoked'
    ) {
      return;
    }
    const boundaryRef = await this.publishActivationBody(
      'managed-activation-boundary',
      {
        version: 1,
        activationId: current.activationId,
        epoch: current.epoch,
        committedSequence: this.committed,
        lastRecordUuid: this.lastRecordUuid,
      },
    );
    await this.commitActivation({
      activationId: current.activationId,
      epoch: current.epoch,
      workerId: current.workerId,
      phase: 'released',
      leaseDurationMs: null,
      expiresAt: current.expiresAt,
      installRef: null,
      boundaryRef,
      operation: 'releaseActivation',
      subject: this.currentActivationSubject,
      // The pre-queue check ran before the boundary publish awaited, so a
      // recovery block or a successor install can have landed meanwhile; a
      // release that lost the queue to either is skipped, not rejected —
      // there is nothing left of this activation to fence. Identity-only
      // conjuncts keep a same-identity release admissible, so the double
      // release in stopAdvancing still resolves via the replay path.
      // 日本語
      // キュー投入前の検査は境界の公開を await する前に実行されたので、その間に
      // 復旧ブロックや後継のインストールが書き込まれている可能性がある。そのどちらかに
      // 先を越された解放は拒否ではなくスキップする（このアクティベーションに締め出すものは
      // 残っていない）。識別子だけの条件にしているので同一識別子の解放は許可され、
      // stopAdvancing での二重解放もリプレイ経路で解決される。
      hold: (live) =>
        !this.recoveryBlocked &&
        live !== undefined &&
        live.activationId === current.activationId &&
        live.epoch === current.epoch,
    });
  }

  /** Stages one original release without appending or applying it locally. （元の解放を 1 件、追記もローカル適用もせずに準備（ステージ）する） */
  // 【補足】プライベート CSI（Kubernetes の Container Storage Interface）上の元の所有者
  // （original owner）を退役（retirement）させるための準備。hosted-harness 作成・エポック 1・
  // 未圧縮・書き込み停止/復旧ブロックなし・期限内の active なアクティベーションに限り、
  // 解放イベントをエンコード済みレコードとして返す（ジャーナルへの追記はしない）。
  // 以後 retirementPreparation が設定され、runSerial/close は拒否される
  // （最終境界は退役処理が所有するため）。返したレコードは退役処理側
  // （コントロールプレーンの freeze/cut 手順）が永続化する。
  // 設計: docs/design/2026-10-19-private-csi-application-retirement.md
  prepareOriginalCsiRelease(): Promise<readonly unknown[]> {
    if (this.retirementPreparation) return this.retirementPreparation;
    const prepared = this.queue.then(async () => {
      if (this.unsettledAppend !== undefined)
        await this.settleUnsettledAppend();
      if (this.unsettledActivationRenewal !== undefined)
        await this.settleActivationRenewal();
      const current = this.activation;
      if (
        this.writeFailure ||
        this.recoveryBlocked ||
        this.compactedThrough !== 0 ||
        this.header.createdBy !== 'hosted-harness' ||
        !this.resources ||
        !current ||
        current.phase !== 'active' ||
        current.epoch !== 1 ||
        current.expiresAt === null ||
        current.expiresAt <= this.now()
      ) {
        throw new ManagedSessionConflictError(
          'original CSI activation cannot prepare retirement.',
        );
      }
      const boundaryRef = await this.publishActivationBody(
        'managed-activation-boundary',
        {
          version: 1,
          activationId: current.activationId,
          epoch: current.epoch,
          committedSequence: this.committed,
          lastRecordUuid: this.lastRecordUuid,
        },
      );
      const command = {
        operation: 'releaseActivation',
        commandId: `${current.activationId}:released`,
        sessionKey: this.sessionKey,
        contentDigest: this.header.definitionRef.digest,
      };
      const event = parseManagedSessionEvent({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence: this.committed + 1,
        eventId: `activation:${current.activationId}:released`,
        sessionKey: this.sessionKey,
        kind: 'activation.changed',
        occurredAt: this.now(),
        payload: {
          activationId: current.activationId,
          epoch: current.epoch,
          workerId: current.workerId,
          subject: this.currentActivationSubject,
          phase: 'released',
          leaseDurationMs: null,
          expiresAt: current.expiresAt,
          installRef: null,
          boundaryRef,
        },
      });
      return this.encodeTransaction(command, [event]).records;
    });
    this.retirementPreparation = prepared;
    return prepared;
  }

  private async publishActivationBody(
    kind: string,
    body: Record<string, unknown>,
  ): Promise<ManagedSessionDurableRef> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to change the activation.',
      );
    }
    return store.publish(kind, Buffer.from(JSON.stringify(body), 'utf8'));
  }

  get currentActivationSubject(): ManagedSessionSubject | undefined {
    return this.lastEventOfKind('activation.changed')?.payload['subject'] as
      | ManagedSessionSubject
      | undefined;
  }

  private async commitActivation(input: {
    readonly activationId: string;
    readonly epoch: number;
    readonly workerId: string;
    readonly phase: string;
    readonly leaseDurationMs: number | null;
    readonly expiresAt: number | null;
    readonly installRef: ManagedSessionDurableRef | null;
    readonly boundaryRef: ManagedSessionDurableRef | null;
    readonly operation: string;
    readonly renewalSeq?: number;
    readonly subject?: ManagedSessionSubject;
    /**
     * Re-checked inside the serial queue against the live activation before
     * any append; a false verdict writes nothing and resolves undefined.
     *
     * 日本語
     * 追記の前に、直列キュー内で稼働中のアクティベーションに対して再確認される。
     * false なら何も書かず undefined で解決する。
     */
    readonly hold?: (
      current: ManagedSessionActivationState | undefined,
    ) => boolean;
  }): Promise<ManagedSessionCommitReceipt | undefined> {
    // A renewal repeats the install's phase under the same activation, so it
    // needs its own command and event identity or the log's idempotency and
    // event-id uniqueness would reject it as a duplicate of the install.
    // 日本語
    // 更新は同じアクティベーションの下でインストールと同じフェーズを繰り返すので、
    // 独自のコマンド/イベント識別子（:renewal:N 接尾辞）が必要。さもないとログの冪等性と
    // イベント ID の一意性により、インストールの重複として拒否されてしまう。
    const renewalSuffix =
      input.renewalSeq === undefined ? '' : `:renewal:${input.renewalSeq}`;
    return this.runSerial(async () => {
      if (input.hold !== undefined && !input.hold(this.activation)) {
        return undefined;
      }
      return this.commit(
        {
          operation: input.operation,
          commandId: `${input.activationId}:${input.phase}${renewalSuffix}`,
          sessionKey: this.sessionKey,
          contentDigest: this.header.definitionRef.digest,
        },
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `activation:${input.activationId}:${input.phase}${renewalSuffix}`,
            sessionKey: this.sessionKey,
            kind: 'activation.changed',
            occurredAt: this.now(),
            payload: {
              activationId: input.activationId,
              epoch: input.epoch,
              workerId: input.workerId,
              subject: input.subject ?? {
                type: 'activation',
                scopeId: input.activationId,
                activationId: input.activationId,
                epoch: input.epoch,
              },
              phase: input.phase,
              leaseDurationMs: input.leaseDurationMs,
              expiresAt: input.expiresAt,
              installRef: input.installRef,
              boundaryRef: input.boundaryRef,
              ...(input.renewalSeq === undefined
                ? {}
                : { renewalSeq: input.renewalSeq }),
            },
          },
        ],
        [{ class: 'coordinator' }],
      );
    });
  }

  /**
   * Reads back the record an event's reader-facing channel commits, the way
   * the cold projection will read it: a body that is not a reader-facing
   * record fails the whole session at restore, so no writer of the event may
   * commit one. The channel list and the acceptance predicate are the
   * projection's own, so a channel the reader learns is fenced here the same
   * day and the two cannot drift.
   *
   * 日本語
   * イベントの読み手向けチャネルがコミットするレコードを、コールドプロジェクション
   * （再起動後の読み取り）と同じ方法で読み戻す: 読み手向けレコードでない本体は復元時に
   * セッション全体を失敗させるので、そのイベントのどの書き手もそれをコミットしてはならない。
   * チャネル一覧と受理判定はプロジェクション自身のものを使うので、読み手が新しく
   * 理解するチャネルは同じ日にここでもフェンスされ、両者がずれることはない。
   */
  private async assertReaderFacingBody(
    event: ManagedSessionEvent,
  ): Promise<void> {
    const carried = managedSessionReaderFacingBody(event);
    if (carried === undefined) return;
    const noun =
      event.kind === 'turn.settled' ? 'turn result' : `${event.kind} record`;
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        `a resource store is required to commit ${event.kind}.`,
      );
    }
    if (carried.ref === null) {
      throw new ManagedSessionRecordError(
        `a ${noun} resource reference is required to commit ${event.kind}.`,
      );
    }
    const ref = assertManagedSessionDurableRef(
      carried.ref,
      `${event.kind} event ${event.eventId} ref`,
    );
    const body = await readManagedMessageBody(
      (bodyRef) => store.read(bodyRef),
      ref,
    ).catch((cause: unknown) => {
      throw new ManagedSessionRecordError(
        `${noun} is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });
    let value: unknown;
    try {
      // Decode the way the cold reader does: plain JSON.parse, with no wire
      // strictness the reader lacks. A fence stricter than its reader
      // refuses a body the reader accepts, and the refusal latches the
      // session writer off.
      // 日本語
      // コールドリーダーと同じ方法でデコードする: 素の JSON.parse を使い、読み手にない
      // 厳格さは加えない。読み手より厳しいフェンスは読み手が受け入れる本体を拒否し、
      // その拒否がセッションライターを停止状態に固定してしまう。
      value = JSON.parse(body.toString('utf8'));
    } catch {
      throw new ManagedSessionRecordError(
        `${noun} resource ${ref.resourceId} contains an invalid reader-facing record: record is not valid JSON.`,
      );
    }
    const validated = validateManagedReaderFacingRecord(
      carried.inDomainEnvelope
        ? value !== null && typeof value === 'object'
          ? (value as { readonly record?: unknown }).record
          : undefined
        : value,
      this.sessionKey.sessionId,
    );
    if ('error' in validated) {
      throw new ManagedSessionRecordError(
        `${noun} resource ${ref.resourceId} contains an invalid reader-facing record: ${validated.error}`,
      );
    }
  }

  /**
   * Classifies the checkpoints a transaction or a cold log carries. It runs
   * before the first physical append, so a checkpoint whose state cannot be
   * verified never reaches the log or the recovery facts.
   *
   * 日本語
   * トランザクションまたはコールドログが運ぶチェックポイントを分類する。最初の物理的な
   * 追記より前に実行されるので、状態を検証できないチェックポイントがログや復旧用の
   * 事実（recovery facts）に到達することはない。
   * 【補足】戻り値は「ブランチチェックポイント」（履歴の巻き戻し・コピー等で別系統から
   * 持ち込まれた状態）とみなされたイベント ID の集合。
   */
  private async validateRecoveryFacts(
    events: readonly ManagedSessionEvent[],
  ): Promise<Set<string>> {
    const branches = new Set<string>();
    const pendingCheckpoints = new Map<string, number>();
    for (const event of events) {
      const branch = await readManagedBranchCheckpoint(
        event,
        this.resources,
        (id) => pendingCheckpoints.get(id) ?? this.checkpointSequences.get(id),
        this.committed,
      );
      if (branch !== undefined) branches.add(event.eventId);
      if (event.kind === 'checkpoint.committed') {
        pendingCheckpoints.set(
          event.payload['checkpointId'] as string,
          event.sequence,
        );
      }
    }
    return branches;
  }

  // 【補足】イベントから復旧判定用の事実を更新する: 最新チェックポイント、アクションの状態、
  // 圧縮済み範囲、そして hasContinuation（モデル試行・ツール意図/受領・アシスタント/
  // ツール結果メッセージなど「チェックポイントなしでは再開できない履歴」があるか）。
  // hasContinuation は restoreBasis() の判定に使われる。
  private recordRecoveryFacts(
    event: ManagedSessionEvent,
    branch: boolean,
  ): void {
    if (
      event.kind === 'activation.changed' &&
      (event.payload['subject'] as ManagedSessionSubject).type ===
        'hook_operation'
    ) {
      this.hookOperationActivations.add(
        event.payload['activationId'] as string,
      );
    }
    if (event.kind === 'checkpoint.committed') {
      this.checkpointSequences.set(
        event.payload['checkpointId'] as string,
        event.sequence,
      );
    }
    if (branch) {
      this.hasContinuation = true;
      return;
    }
    if (event.kind === 'context.compacted') {
      this.compactedThrough = event.payload['toSequence'] as number;
      this.hasContinuation = true;
      return;
    }
    if (event.kind === 'checkpoint.committed') {
      this.checkpoint = {
        checkpointId: event.payload['checkpointId'] as string,
        coveredSequence: event.payload['coveredSequence'] as number,
        previousCheckpointId: event.payload['previousCheckpointId'] as
          | string
          | null,
        stateRef: event.payload[
          'stateRef'
        ] as unknown as ManagedSessionDurableRef,
        boundary: event.payload['boundary'] as string | null,
      };
      return;
    }
    if (event.kind === 'action.changed') {
      this.actions.set(event.payload['requestId'] as string, {
        requestId: event.payload['requestId'] as string,
        kind: event.payload['kind'] as string,
        source: event.payload['source'] as string,
        inputRevision: event.payload['inputRevision'] as number,
        optionsRef: event.payload[
          'optionsRef'
        ] as ManagedSessionDurableRef | null,
        state: event.payload['state'] as ManagedSessionActionState,
        decisionRef: event.payload[
          'decisionRef'
        ] as ManagedSessionDurableRef | null,
      });
      return;
    }
    if (event.kind === 'turn.settled') {
      // A turn that settled before the Harness committed anything -- one
      // cancelled or failed ahead of its first checkpoint -- left nothing a
      // later run has to resume, so a session without a checkpoint stays
      // initial instead of blocking every later turn.
      // 日本語
      // Harness が何もコミットしないうちに決着したターン（最初のチェックポイントより前に
      // キャンセル・失敗したもの）は、後の実行が再開すべきものを何も残さない。そのため
      // チェックポイントのないセッションは、以後の全ターンをブロックせず initial のままとする。
      if (this.checkpoint !== undefined) this.hasContinuation = true;
      return;
    }
    if (
      (event.kind === 'model.attempt' &&
        !(
          event.subject?.type === 'activation' &&
          this.hookOperationActivations.has(event.subject.activationId)
        )) ||
      event.kind === 'tool.intent' ||
      event.kind === 'tool.receipt' ||
      (event.kind === 'message.committed' &&
        (event.payload['role'] === 'assistant' ||
          event.payload['role'] === 'tool_result'))
    ) {
      this.hasContinuation = true;
    }
  }

  // 【補足】domain.committed イベントからドメインごとのリビジョン番号を数え上げ、
  // 最新レコード（domainRecords）とシーケンス別の記録（domainEvents）を更新する。
  private recordDomainEvent(event: ManagedSessionEvent): void {
    const domain = event.payload['domain'] as string;
    const previous = this.domainRecords.get(domain);
    const committed = {
      revision: (previous?.revision ?? 0) + 1,
      recordRef: event.payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef,
    };
    this.domainRecords.set(domain, committed);
    this.domainEvents.set(event.sequence, { domain, ...committed });
  }

  /** The latest committed record for a registered domain, if any. （登録済みドメインの最新コミット済みレコード。なければ undefined） */
  domainRecord(
    domain: ManagedSessionDomain,
  ): { revision: number; recordRef: ManagedSessionDurableRef } | undefined {
    return this.domainRecords.get(domain);
  }

  // 【補足】アクティベーション変更のエポック規則: 新しい ID なら現エポック + 1 でなければ
  // ならず、同じ ID ならエポックは変えられない。
  private assertActivationEpoch(event: ManagedSessionEvent): void {
    const next = managedSessionActivationStateFrom(event);
    const current = this.activation;
    if (current === undefined || next.activationId !== current.activationId) {
      const expected = (current?.epoch ?? 0) + 1;
      if (next.epoch !== expected) {
        throw new ManagedSessionConflictError(
          `activation ${next.activationId} must use epoch ${expected}, not ${next.epoch}.`,
        );
      }
      return;
    }
    if (next.epoch !== current.epoch) {
      throw new ManagedSessionConflictError(
        `activation ${next.activationId} is at epoch ${current.epoch} and cannot change to ${next.epoch}.`,
      );
    }
  }

  // 【補足】Harness アクターに対するフェンシング検査。Harness は自分が保持する
  // アクティベーション（ID + エポック）を提示し、それがログ上の現在のアクティベーションと
  // 一致し、フェーズが installing/active で、イベントの subject も同じアクティベーションを
  // 指している必要がある。古い Harness（ゾンビ）による書き込みをここで防ぐ。
  private assertActorFence(
    event: ManagedSessionEvent,
    actor: ManagedSessionActor,
  ): void {
    if (actor.class !== 'harness') return;
    const held = actor.activation;
    if (held === undefined) {
      throw new ManagedSessionConflictError(
        'a harness append must present the activation it holds.',
      );
    }
    const current = this.activation;
    if (current === undefined) {
      throw new ManagedSessionConflictError(
        'no activation is committed for this session, so no harness may append.',
      );
    }
    if (
      held.activationId !== current.activationId ||
      held.epoch !== current.epoch
    ) {
      throw new ManagedSessionConflictError(
        `activation ${held.activationId}/${held.epoch} is not the committed activation ${current.activationId}/${current.epoch}.`,
      );
    }
    if (current.phase !== 'installing' && current.phase !== 'active') {
      throw new ManagedSessionConflictError(
        `activation ${current.activationId} is ${current.phase} and may not append.`,
      );
    }
    const subject = event.subject;
    if (
      subject?.type !== 'activation' ||
      subject.activationId !== held.activationId ||
      subject.epoch !== held.epoch
    ) {
      throw new ManagedSessionConflictError(
        'event subject does not match the activation the harness holds.',
      );
    }
  }

  // 【補足】イベント列を JSONL レコード列に変換し、末尾にコミットマーカーを付ける。
  // マーカーは eventsDigest（イベント群のダイジェスト）と previousCommitDigest
  // （直前マーカーのダイジェスト）を持ち、ブロックチェーン風のハッシュチェーンで
  // ログの改ざん・欠落を検出できる。各レコードは parentUuid で前のレコードにつながる。
  private encodeTransaction(
    command: ManagedSessionCommand,
    events: readonly ManagedSessionEvent[],
  ) {
    const marker = parseManagedSessionCommitMarker({
      transactionId: randomUUID(),
      commandId: command.commandId,
      operation: command.operation,
      contentDigest: command.contentDigest,
      firstSequence: events[0].sequence,
      lastSequence: events[events.length - 1].sequence,
      eventCount: events.length,
      eventsDigest: managedSessionEventsDigest(events),
      previousCommitDigest: this.lastMarkerDigest,
    });
    const markerLine = JSON.stringify(marker);
    if (
      Buffer.byteLength(markerLine, 'utf8') >
      MANAGED_SESSION_LIMITS.maxCommitMarkerBytes
    ) {
      throw new ManagedSessionRecordError(
        `commit marker exceeds ${MANAGED_SESSION_LIMITS.maxCommitMarkerBytes} bytes.`,
      );
    }

    const records: unknown[] = [];
    let lastRecordUuid = this.lastRecordUuid;
    for (const event of events) {
      const next = this.createRecord(
        MANAGED_SESSION_EVENT_SUBTYPE,
        event,
        lastRecordUuid,
      );
      records.push(next.record);
      lastRecordUuid = next.uuid;
    }
    const final = this.createRecord(
      MANAGED_SESSION_COMMIT_SUBTYPE,
      marker,
      lastRecordUuid,
    );
    records.push(final.record);
    return { marker, records, lastRecordUuid: final.uuid };
  }

  private createRecord(
    subtype:
      | typeof MANAGED_SESSION_EVENT_SUBTYPE
      | typeof MANAGED_SESSION_COMMIT_SUBTYPE,
    body: ManagedSessionRecordBody,
    parentUuid: string | null,
  ): { readonly uuid: string; readonly record: unknown } {
    const uuid = randomUUID();
    return {
      uuid,
      record: {
        uuid,
        parentUuid,
        sessionId: this.sessionKey.sessionId,
        timestamp: new Date(this.now()).toISOString(),
        type: 'system',
        subtype,
        cwd: this.cwd,
        version: this.version,
        managedSession: body,
      },
    };
  }
}

/** The event IDs `commitExtensionRecord` assigns, `<domain>:<count>`. （`commitExtensionRecord` が割り当てるイベント ID の形式 `<ドメイン>:<番号>`） */
const EXTENSION_EVENT_ID = new RegExp(
  `^(?:${Object.keys(MANAGED_EXTENSION_RECORD_BODIES).join('|')}):[0-9]+$`,
);

// 【補足】inputEvents() が生成する 2 イベント（input.accepted, wake.requested）それぞれの
// アクター。入力受理は信頼された入口（trusted_entry）、起床要求は権威（authority）が書く。
const INPUT_ACTORS: readonly ManagedSessionActor[] = [
  { class: 'trusted_entry' },
  { class: 'authority' },
];

/**
 * The actor-class rule of a domain record commit, run before the body is
 * published so a refusal leaves no orphan behind. The commit checks it
 * again.
 *
 * 日本語
 * ドメインレコードのコミットに関するアクター種別規則。本体を公開する前に実行し、
 * 拒否時に孤立リソースが残らないようにする。コミット時にも再度検査される。
 */
function assertExtensionActor(actorClass: ManagedSessionActorClass): void {
  assertManagedSessionEventActor(
    { kind: 'domain.committed' } as ManagedSessionEvent,
    actorClass,
  );
}

/**
 * The identity rules the commit marker will apply to the command, run
 * before the body is published so a malformed command leaves no orphan
 * behind. The labels name the command because it has no marker yet.
 *
 * 日本語
 * コミットマーカーがコマンドに適用する識別子の規則。本体を公開する前に実行し、
 * 不正なコマンドが孤立リソースを残さないようにする。まだマーカーがないので、
 * エラーラベルはコマンド名（command.*）で示す。
 */
function assertCommandIdentity(command: ManagedSessionCommand): void {
  assertManagedSessionStableId(command.commandId, 'command.commandId');
  boundedString(
    command.operation,
    'command.operation',
    MANAGED_SESSION_LIMITS.maxTextBytes,
  );
  assertManagedSessionDigest(command.contentDigest, 'command.contentDigest');
}

/** Stage H revisions read ahead of the replay when a log is reopened. （ログ再オープン時、リプレイに先行して読み込む Stage H リビジョン数） */
const REBUILD_READ_AHEAD = 32;

interface LoadedExtensionRevision {
  readonly domain: ManagedSessionDomain;
  readonly body: ManagedExtensionRecordBody;
  readonly parsed: ReturnType<ManagedExtensionRecordBody['parse']>;
  readonly recordRef: ManagedSessionDurableRef;
}

/**
 * The envelope `commitDomainRecord` publishes: exactly the three keys every
 * closed Stage H body rejects. A body that carries them is a record of an
 * envelope domain committed before its body was registered, not a Stage H
 * body, and replaying an opened log skips it.
 *
 * 日本語
 * `commitDomainRecord` が公開するエンベロープ: 閉じた Stage H 本体なら必ず拒否する
 * 3 つのキー（operationId, revision, previousRecordRef）を持つ。これを持つ本体は、
 * 本体形式の登録前にエンベロープ形式のドメインがコミットしたレコードであって
 * Stage H 本体ではないので、オープン時のリプレイではスキップする。
 */
function isPreRegistrationEnvelope(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'operationId' in value &&
    'revision' in value &&
    'previousRecordRef' in value
  );
}

/** Hook catalog pins that must name one digest share this key. （同一ダイジェストを指すべき Hook カタログピンが共有するキー。定義 ID と定義リビジョンの組） */
function hookDefinitionPinKey(pin: {
  readonly definitionId: string;
  readonly definitionRevision: number;
}): string {
  return `${pin.definitionId}\u0000${pin.definitionRevision}`;
}

/**
 * An accepted input and the wake the authority generates for it. The wake
 * fact is generated here because an entry may request a wake but must not
 * author it.
 *
 * 日本語
 * 受理した入力と、権威がそのために生成する起床（wake）。入口（entry）は起床を
 * 要求してよいが自ら書いてはならないため、起床の事実はここで生成する。
 * 【補足】sequence に input.accepted、sequence + 1 に wake.requested を割り当てる。
 */
function inputEvents(
  command: ManagedSessionCommand,
  input: ManagedSessionInputRequest,
  sequence: number,
  occurredAt: number,
): readonly unknown[] {
  return [
    {
      v: MANAGED_SESSION_FORMAT_VERSION,
      sequence,
      eventId: `${input.inputId}:accepted`,
      sessionKey: command.sessionKey,
      kind: 'input.accepted',
      occurredAt,
      payload: {
        inputId: input.inputId,
        turnId: input.turnId,
        source: input.source,
        contentRef: input.contentRef,
        deadline: input.deadline,
        admissionRef: input.admissionRef,
        // Omit the field unless a concrete fire time is set: closed readers
        // (the CSI native-activation proof, older parsers) require exactly
        // the six legacy fields, so even an explicit null would break
        // ordinary input admission with the loop feature off. An absent
        // field and a null both mean immediate delivery to the wake pump.
        // 日本語
        // 具体的な発火時刻がない限りこのフィールドは省略する: 閉じた読み手（CSI のネイティブ
        // アクティベーション証明や古いパーサー）は従来の 6 フィールドちょうどを要求するので、
        // 明示的な null でさえ、ループ機能が無効なときの通常の入力受理を壊してしまう。
        // フィールドの欠落も null も、wake ポンプへの即時配送を意味する。
        ...(typeof input.notBefore === 'number'
          ? { notBefore: input.notBefore }
          : {}),
      },
    },
    {
      v: MANAGED_SESSION_FORMAT_VERSION,
      sequence: sequence + 1,
      eventId: `${input.inputId}:wake`,
      sessionKey: command.sessionKey,
      kind: 'wake.requested',
      occurredAt,
      payload: {
        wakeId: `${input.inputId}:wake`,
        reason: input.wakeReason,
        subject: { type: 'turn', turnId: input.turnId },
        sourceEventId: `${input.inputId}:accepted`,
        requiredSequence: sequence,
      },
    },
  ];
}

// 【補足】既存のアクション決定と要求が同一か（状態が同じで、決定参照が両方 null か、
// ダイジェストとバイト長が一致するか）。resolveAction の冪等判定に使う。
function actionDecisionsMatch(
  existing: ManagedSessionAction,
  request: {
    readonly state: ManagedSessionActionState;
    readonly decisionRef: ManagedSessionDurableRef | null;
  },
): boolean {
  if (existing.state !== request.state) return false;
  const left = existing.decisionRef;
  const right = request.decisionRef;
  if (left === null || right === null) return left === right;
  return left.digest === right.digest && left.byteLength === right.byteLength;
}

/**
 * Reads the complete committed prefix. A corrupt line inside the prefix fails
 * the scan rather than being skipped, because skipping it would resume
 * execution from an incomplete state.
 *
 * `maxBytes` bounds the scan to a frozen snapshot: a reader that already froze
 * a byte length has to keep answering from it, or a page it serves would mix in
 * records appended after the cursor was issued.
 *
 * 日本語
 * コミット済みの部分全体を読み込む。その範囲内の壊れた行はスキップせず走査を失敗させる。
 * スキップすると不完全な状態から実行を再開してしまうためである。
 *
 * `maxBytes` は走査を固定されたスナップショットに制限する: 既にバイト長を固定した読み手は
 * それに基づいて答え続ける必要がある。さもないと、返すページにカーソル発行後に
 * 追記されたレコードが混ざってしまう。
 * 【補足】実体は LocalJsonlManagedSessionJournalStore.read() への委譲。権威を開かずに
 * ログだけを読みたい呼び出し側（読み取り専用の参照など）向け。
 */
export async function readManagedSessionLog(options: {
  readonly transcriptPath: string;
  readonly runtimeBaseDir: string;
  readonly sessionKey: ManagedSessionKey;
  readonly maxBytes?: number;
}): Promise<ManagedSessionJournalScan> {
  return LocalJsonlManagedSessionJournalStore.read(options);
}
