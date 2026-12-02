/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Session multi-agent orchestrator, one per workspace.
 *
 * Owns, per chat session (session-multi-agent design §3.1): queueing and coalescing of agent runs,
 * starting them (locally through an adapter, or by handing them to a remote
 * Host through the in-memory pickup queue), live progress frames, run status,
 * permission relay, Host leases, and the agent-to-agent chain.
 *
 * Durable output goes through the ACP child (`bridge.appendExternalRecord`):
 * an `agent_mention` record for the post that addressed agents, and an
 * `agent_message` record per finished run. In-flight state lives only here
 * and on the event hub. Bindings and runs are persisted per chat session by
 * the core binding store; the in-memory copy is authoritative while the
 * daemon runs (this assumes one daemon per workspace).
 *
 * Concurrency rules: per (chat session, agent) at most one executing run and
 * at most one queued run (session-multi-agent design §8-3, run-queue.ts), so a native session is
 * never driven by two processes; and per agent, across chat sessions, at
 * most `maxConcurrentRuns` executing runs (default 1). Queued runs start
 * oldest first across sessions; `queuePosition` on a frame counts the
 * agent's queued runs in every session.
 *
 * Record state: a run's terminal frame says whether its `agent_message`
 * record is in the transcript (`recorded`, see contract.ts). A record the
 * ACP child deferred (a main-model turn was running), or one whose write
 * failed, is watched by re-sending the same idempotent request with backoff
 * until it lands, for at most {@link RECORD_WATCH_MAX_MS}; meanwhile the
 * snapshot keeps reporting the run with `recorded: false`.
 *
 * Restart: runs a previous daemon left live are adopted from disk. Queued
 * runs of managed-host agents stay queued; a remote run that was executing
 * under a lease is re-adopted with its lease and last accepted event
 * sequence, so the Host can carry on; every other one is `failed` with
 * "daemon restarted" and offered for {@link SessionAgentOrchestrator.retry}.
 * A run that finished with its record still pending (`run.recorded: false`;
 * the record request itself is in memory only) is offered for retry too,
 * while the transcript is checked for the record in case it landed.
 *
 * Stop: a stopped local run ignores what its adapter still reports while the
 * turn winds down (a late permission request is refused, never shown), and a
 * remote one is answered `cancelled` from then on. A remote run whose lease
 * lapses (its Host went away) ends `offline` without a record and is offered
 * for retry like a restart failure.
 *
 * 日本語
 * セッション・マルチエージェントのオーケストレーター。ワークスペースごとに 1 つ。
 *
 * チャットセッションごとに次を担う（session-multi-agent 設計書 §3.1）: エージェント run のキューイングと
 * まとめ（coalesce）、run の開始（アダプター経由でローカル実行するか、メモリ上の受け取りキュー
 * （pickup queue）経由でリモートの Host に渡す）、ライブな進捗フレーム、run のステータス、
 * 権限（permission）要求の中継、Host のリース、そしてエージェント間の連鎖（chain）。
 *
 * 永続的な出力は ACP 子プロセス（`bridge.appendExternalRecord`）経由で書く: エージェントに
 * 宛てた投稿には `agent_mention` レコード、完了した run ごとに `agent_message` レコード。
 * 実行中の状態はここ（とイベントハブ）にのみ存在する。バインディングと run はチャットセッションごとに
 * core のバインディングストアへ永続化される。デーモン稼働中はメモリ上のコピーが正となる
 * （ワークスペースごとにデーモンは 1 つという前提）。
 *
 * 並行性のルール: （チャットセッション, エージェント）ごとに実行中の run は最大 1、待機中も最大 1
 * （設計書 §8-3、run-queue.ts）。これによりネイティブセッションが 2 つのプロセスから駆動されることはない。
 * さらにエージェントごとに、チャットセッションをまたいで実行中の run は最大 `maxConcurrentRuns`（既定 1）。
 * 待機中の run はセッションをまたいで古い順に開始し、フレームの `queuePosition` は全セッションに
 * おけるそのエージェントの待機中 run を数える。
 *
 * レコード状態: run の終端フレームは、その `agent_message` レコードがトランスクリプトに
 * 書かれたかどうか（`recorded`、contract.ts 参照）を示す。ACP 子プロセスが保留（defer）したレコード
 * （メインモデルのターンが実行中だった場合）や書き込みに失敗したレコードは、同じ冪等リクエストを
 * バックオフ付きで再送して書き込まれるまで監視する（最大 {@link RECORD_WATCH_MAX_MS}）。
 * その間スナップショットは当該 run を `recorded: false` として報告し続ける。
 *
 * 再起動: 前のデーモンが生存状態のまま残した run はディスクから引き継ぐ（adopt）。
 * managed-host エージェントの待機中 run は待機中のまま。リースの下で実行中だったリモート run は、
 * リースと最後に受理したイベントシーケンス番号ごと引き継ぎ、Host が続行できるようにする。
 * それ以外はすべて "daemon restarted" で `failed` とし、{@link SessionAgentOrchestrator.retry} の
 * 対象として提示する。レコードが保留のまま終わった run（`run.recorded: false`。レコードのリクエスト
 * 自体はメモリにしかない）も再試行対象として提示しつつ、レコードが実は書かれていた場合に備えて
 * トランスクリプトを確認する。
 *
 * 停止: 停止されたローカル run は、ターンが収束するまでの間にアダプターが報告してくる内容を無視する
 * （遅れて来た権限要求は拒否し、表示はしない）。リモート run にはそれ以降 `cancelled` と応答する。
 * リースが切れた（Host がいなくなった）リモート run はレコードなしで `offline` として終わり、
 * 再起動時の失敗と同様に再試行対象として提示される。
 */

// 【補足】このファイルの役割: チャットに参加する「セッションエージェント」（qwen / claude / codex 等）の
// 実行（run）を一元管理する中枢クラス SessionAgentOrchestrator を定義する。
// - 主な呼び出し元: packages/cli/src/serve/routes/session-agents.ts（@メンション投稿・停止・再試行・
//   スナップショット等の HTTP ルート）、routes/agent-hosts.ts（リモート Host のリース・イベント・結果受信）、
//   routes/session-agent-squads.ts（スクワッド）
// - 依存先: ./run-queue.ts（キュー規則）、./events.ts（SSE 向けフレーム配信）、./adapters/（各プログラムの実行）、
//   core の session-agents/*（契約型・バインディングストア・連鎖制御・入力組み立て）
// - 状態は「メモリ上の SessionState / LiveRun / SettledRun」と「ディスク上のバインディングファイル」と
//   「ACP 子プロセス経由のトランスクリプト」の 3 層に分かれる点が読み解きのポイント。

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  isAgentAddressable,
  maxConcurrentRunsFor,
  readWorkspaceAgents,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import type { WorkspaceAgent } from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import {
  AGENT_INPUT_CHAR_BUDGET,
  DEFAULT_AGENT_TOKEN_BUDGET,
  AGENT_MESSAGE_SUBTYPE,
  HOST_PROTOCOL_VERSION,
  isBlankAgentText,
  MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS,
  MAX_AGENT_MESSAGE_STEPS,
  type AgentAdapter,
  type AgentAdapterEvent,
  type AgentAdapterTurnInput,
  type AgentMessageRecordPayload,
  type HostPermissionDecision,
  type HostTurnAssignment,
  type HostTurnEventBatch,
  type HostTurnResult,
  type SessionAgentAuthor,
  type SessionAgentPermissionPrompt,
  type SessionAgentProgram,
  type SessionAgentRun,
  type SessionAgentRunFrame,
  type SessionAgentRunStatus,
  type SessionAgentStep,
  type SessionAgentTerminalStatus,
  type SessionAgentsFile,
  type SessionExternalRecordResponse,
  type SessionSquad,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { readSquads as readWorkspaceSquads } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import {
  formatAgentMentionModelText,
  formatAgentMessageModelText,
} from '@qwen-code/qwen-code-core/agents/session-agents/envelope.js';
import {
  canReuseNativeSession,
  isTerminalSessionAgentRunStatus,
  isValidSessionAgentsSessionId,
  listSessionAgentsSessionIds,
  readSessionAgents,
  trimTerminalRuns,
  writeSessionAgents,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  buildAgentInput,
  type BuildAgentInputOptions,
  type ConversationRecordLike,
  type SquadBriefing,
} from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';
import {
  isWithinChainLimit,
  isWithinTokenBudget,
  nextChainDepth,
  normalizeAgentChainLimit,
  normalizeAgentTokenBudget,
  resolveMentionTargetsWithSquads,
  type UnavailableSquadTarget,
} from '@qwen-code/qwen-code-core/agents/session-agents/chain.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeClientRequestContext,
} from '../acp-session-bridge.js';
import {
  MAX_EXTERNAL_RECORD_ID_LENGTH,
  MAX_EXTERNAL_RECORD_MENTION_IDS,
  MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH,
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
} from '../../acp-integration/session-external-record-params.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { sessionAgentNativeSessionId } from '../../runtime/agent-session-source.js';
import {
  getAdapter as defaultGetAdapter,
  type AgentAdapterContext,
} from './adapters/index.js';
import type {
  QwenAcpAdapterBridge,
  QwenSessionSendBinding,
} from './adapters/qwen-acp.js';
import {
  getSessionAgentEventHub,
  type SessionAgentEventHub,
} from './events.js';
import {
  enqueueTrigger,
  isExecutingRun,
  nextRunnable,
  queuePosition,
} from './run-queue.js';

/** Runtime id of this daemon in bindings and author stamps. （バインディングや作者スタンプに記録される、このデーモンのランタイム ID） */
export const LOCAL_SESSION_AGENT_RUNTIME_ID = 'local';
/**
 * A local run with no agent activity (and no person to wait on) for this
 * long is stopped. Paused while a permission is pending.
 *
 * 日本語
 * エージェントの活動がない（かつ人の応答待ちでもない）状態がこの時間続いたローカル run は停止される。
 * 権限要求が保留中の間は計測を一時停止する。
 */
export const SESSION_AGENT_STALL_TIMEOUT_MS = 15 * 60_000;
export const SESSION_AGENT_STALLED_ERROR = 'agent_run_stalled';
export const SESSION_AGENT_RESTARTED_ERROR = 'daemon restarted';
/** Why an orchestrator is stopped (see {@link SessionAgentOrchestrator.dispose}). （オーケストレーターが停止される理由。dispose を参照） */
export type SessionAgentStopReason =
  /** The daemon is stopping (or restarting). （デーモンが停止中、または再起動中） */
  | 'shutdown'
  /** The workspace's runtime was replaced by a new bridge. （ワークスペースのランタイムが新しいブリッジに置き換えられた） */
  | 'runtime_replaced'
  /** The workspace was closed or removed from the daemon. （ワークスペースが閉じられた、またはデーモンから削除された） */
  | 'workspace_closed'
  | 'workspace_untrusted'
  /** `experimental.agentCollaboration` was turned off for the workspace. （ワークスペースで experimental.agentCollaboration が無効化された） */
  | 'collaboration_disabled';
/** The error a local run stopped mid-turn by dispose ends with, per reason. （dispose によりターン途中で停止されたローカル run が、理由ごとに終わるときのエラー文言） */
// 【補足】`Readonly<Record<K, V>>` は「キー K の全値を持つ読み取り専用マップ」型。
// ユニオン型の全メンバーをキーに要求するので、停止理由を追加し忘れるとコンパイルエラーになる。
export const SESSION_AGENT_STOPPED_ERRORS: Readonly<
  Record<SessionAgentStopReason, string>
> = {
  shutdown: SESSION_AGENT_RESTARTED_ERROR,
  runtime_replaced: 'stopped: the workspace runtime was restarted',
  workspace_closed: 'stopped: the workspace was closed',
  workspace_untrusted: 'stopped: the workspace is no longer trusted',
  collaboration_disabled: 'stopped: agent collaboration was turned off',
};
export const SESSION_AGENT_OFFLINE_ERROR = 'runtime went offline';
export const SESSION_AGENT_HOST_REMOVED_ERROR = 'its Agent Host was removed';
/** A run finished before a restart, its reply never in the transcript. （再起動前に終わった run で、その返信がトランスクリプトに書かれなかったもの） */
export const SESSION_AGENT_REPLY_NOT_RECORDED_ERROR =
  'the reply was not recorded before the daemon stopped';
/** Remote turn lease; a Host renews it while it works. （リモートターンのリース期間。Host は作業中これを更新し続ける） */
export const HOST_TURN_LEASE_MS = 60_000;
// 【補足】リース切れ・ストール等を定期点検（sweep）する間隔。
const SWEEP_INTERVAL_MS = 5_000;
// A run's output is kept up to what its record may carry.
// run の出力は、そのレコードが保持できる長さまで保持する。
const MAX_OUTPUT_CHARS = MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS;
const MAX_THOUGHT_CHARS = 65_536;
const MAX_FRAME_STEPS = 8;
/** Steps a run keeps (the oldest go first): what its record may carry. （run が保持するステップ数（古いものから捨てる）: レコードが保持できる数） */
const MAX_RUN_STEPS = MAX_AGENT_MESSAGE_STEPS;
const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
// The ACP child's limit on a mention's display text, so an accepted mention
// can be recorded.
// ACP 子プロセス側のメンション表示テキスト長の上限。受理したメンションを確実に記録できるよう合わせている。
const MAX_MENTION_TEXT_CHARS = MAX_EXTERNAL_RECORD_TEXT_LENGTH;
/** Appended to a reply clipped to the record's display text limit. （レコードの表示テキスト上限で切り詰めた返信の末尾に付ける注記） */
const CLIPPED_REPLY_NOTE = '\n\n[Reply truncated.]';
/**
 * Tokens a turn that reported no count (a failed stats read, a Host that
 * omits usage) is charged against `experimental.agentTokenBudget`. Counted
 * as 0, such turns would let an agent-to-agent loop run unbounded while the
 * chain limit is off (its default). A low estimate of one agent turn (the
 * system prompt and tools alone come near it): the default budget allows
 * about 100 such turns between a person's posts.
 *
 * 日本語
 * トークン数を報告しなかったターン（統計の読み取り失敗や、使用量を省く Host）について、
 * `experimental.agentTokenBudget` に計上するトークン数。0 として数えると、連鎖上限が無効（既定）の間に
 * エージェント間ループが無制限に回り得てしまう。1 エージェントターンの低めの見積もり（システムプロンプトと
 * ツール定義だけでもこれに近い）で、既定の予算なら人の投稿と投稿の間にこうしたターンを約 100 回許す。
 */
export const UNREPORTED_TURN_TOKENS = 10_000;
/** How long a deferred post is carried before it is assumed recorded. （保留された投稿を、記録済みとみなすまで持ち越す時間） */
const PENDING_POST_TTL_MS = 60 * 60_000;
/** First re-check of a deferred / failed `agent_message` record write. （保留・失敗した agent_message レコード書き込みの最初の再確認までの時間） */
export const RECORD_WATCH_INITIAL_MS = 1_000;
const RECORD_WATCH_MAX_INTERVAL_MS = 15_000;
/** How long a pending record is watched before the watcher gives up. （保留中のレコードを、監視をあきらめるまで見守る時間） */
export const RECORD_WATCH_MAX_MS = PENDING_POST_TTL_MS;
/**
 * How long a restarted daemon checks the transcript for the record of a run
 * that finished with it pending. Its writer died with the previous daemon, so
 * this only catches a record that landed before the run's state was saved.
 *
 * 日本語
 * 再起動したデーモンが、レコード保留のまま終わった run のレコードをトランスクリプトで探す時間。
 * 書き手は前のデーモンと一緒に消えているので、これが拾えるのは run の状態が保存される前に
 * 書き込まれていたレコードだけ。
 */
export const RECORD_RECOVERY_WATCH_MAX_MS = 30_000;
/** Terminal runs the snapshot still reports (record pending, or retryable). （スナップショットが引き続き報告する終端済み run の上限数（レコード保留中、または再試行可能）） */
const MAX_SETTLED_RUNS = 200;
/** How long a Host is told "cancelled" for a run stopped while it ran it. （Host が実行中に停止された run について、Host へ "cancelled" と答え続ける期間） */
const CANCELLED_LEASE_TTL_MS = 10 * 60_000;

/**
 * Writes durable records through the ACP child. A record is deferred (and
 * `recordId` is empty) while a main-model turn runs; a Managed session
 * refuses with `errorKind: 'managed_session_unsupported'`.
 *
 * 日本語
 * ACP 子プロセス経由で永続レコードを書き込むもの。メインモデルのターン実行中はレコードが保留され
 * （`recordId` は空）、Managed セッションは `errorKind: 'managed_session_unsupported'` で拒否する。
 *
 * 【補足】`Pick<T, K>` は型 T から K のメンバーだけを抜き出したユーティリティ型。
 * ブリッジ全体ではなく必要なメソッドだけに依存させ、テストでモックしやすくしている。
 */
export type SessionAgentRecordWriter = Pick<
  AcpSessionBridge,
  'appendExternalRecord'
>;

// 【補足】`&` は交差型（intersection type）。両方の型のメンバーをすべて持つ型で、
// Java で 2 つのインターフェースを実装したオブジェクトに相当する。
export type SessionAgentBridge = QwenAcpAdapterBridge &
  SessionAgentRecordWriter;

// 【補足】appendExternalRecord の第 2 引数（index 1）の型を取り出している（`Parameters<F>` は引数のタプル型）。
type RecordRequest = Parameters<
  SessionAgentRecordWriter['appendExternalRecord']
>[1];

/** A linked agent definition, as far as a session turn needs it. （リンクされたエージェント定義のうち、セッションのターンに必要な部分） */
export interface SessionAgentDefinition {
  systemPrompt?: string;
  model?: string;
  tools?: string[];
  disallowedTools?: string[];
  /** Set when the definition names an external executor (refused). （定義が外部実行器を指定している場合に設定される（拒否対象）） */
  executor?: unknown;
}

/** A refusal the route maps to an HTTP status. （ルート側で HTTP ステータスに変換される拒否エラー） */
// 【補足】status（HTTP ステータス）と code（機械可読なエラーコード）を持つ独自例外。
// routes/session-agents.ts などで catch され、レスポンスに変換される。
export class SessionAgentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SessionAgentError';
  }
}

export interface SessionAgentRunSummary {
  runId: string;
  agentId: string;
  status: SessionAgentRunStatus;
}

/** One live run, as {@link SessionAgentOrchestrator.liveRuns} reports it. （liveRuns が報告する、生存中の run 1 件分） */
export interface SessionAgentLiveRunSummary {
  sessionId: string;
  runId: string;
  agentId: string;
  status: SessionAgentRunStatus;
  /** The Host executing it, for a run handed to a remote runtime. （リモートランタイムに渡された run の場合、それを実行している Host） */
  hostId?: string;
}

// 【補足】@メンション投稿（SessionAgentOrchestrator.mention()）の戻り値。HTTP レスポンスとしてクライアントに返る。
export interface SessionAgentMentionResult {
  /** uuid of the `agent_mention` record; empty while it is deferred. （agent_mention レコードの uuid。保留中は空文字） */
  recordId: string;
  /** The ACP child holds the record until the main-model turn settles. （メインモデルのターンが落ち着くまで ACP 子プロセスがレコードを保留している） */
  deferred?: boolean;
  runs: SessionAgentRunSummary[];
  /** Why some mentioned squads were not started (also on the record). （メンションされたスクワッドの一部が開始されなかった理由（レコードにも記載される）） */
  squadError?: string;
}

/**
 * Answer to a Host's lease renewal, event batch or result. A failure means
 * the Host must stop the turn; `reason: 'cancelled'` (with `cancelled:
 * true`) means the person stopped the run here: abort it and post no
 * result. Host routes map it to `HostLeaseStatus.cancelled` (heartbeat) and
 * to 409 `{error: 'cancelled', cancelled: true}` (events, result).
 *
 * 日本語
 * Host からのリース更新・イベントバッチ・結果に対する応答。失敗は Host がターンを止めなければ
 * ならないことを意味する。`reason: 'cancelled'`（`cancelled: true` 付き）は、こちら側で人が run を
 * 停止したことを意味する: Host は処理を中断し、結果を投稿しない。Host 向けルートはこれを
 * `HostLeaseStatus.cancelled`（ハートビート）や 409 `{error: 'cancelled', cancelled: true}`
 * （イベント・結果）に変換する。
 */
export type HostAck =
  | { ok: true; duplicate?: boolean; leaseExpiresAt?: number }
  | { ok: false; reason: 'unknown_run' | 'lease_mismatch' }
  | { ok: false; reason: 'cancelled'; cancelled: true };

// 【補足】オーケストレーターの生成オプション。必須は workspaceCwd と bridge（ACP 子プロセスとの通信路）だけで、
// それ以外は既定実装を持つ差し替え口（主にテスト用）。設定値は「関数」で受け取り、使うたびに最新値を読む。
export interface SessionAgentOrchestratorOptions {
  workspaceCwd: string;
  bridge: SessionAgentBridge;
  hub?: SessionAgentEventHub;
  /** `experimental.agentChainLimit` for this workspace, read per use. （このワークスペースの experimental.agentChainLimit。使用のたびに読む） */
  chainLimit?: () => number;
  /** `experimental.agentTokenBudget` for this workspace, read per use. （このワークスペースの experimental.agentTokenBudget。使用のたびに読む） */
  tokenBudget?: () => number;
  /** Configured `worktree.root` setting (or fail-closed sentinel) for this workspace. （このワークスペースで設定された worktree.root（または安全側に倒すための番兵値）） */
  getWorktreeRoot?: () => string | undefined;
  /** Test seams. （テスト用の差し替え口） */
  readAgents?: (workspaceCwd: string) => Promise<WorkspaceAgent[]>;
  readSquads?: (workspaceCwd: string) => Promise<SessionSquad[]>;
  loadRecords?: (
    sessionId: string,
  ) => Promise<readonly ConversationRecordLike[]>;
  getAdapter?: (
    program: SessionAgentProgram,
    context: AgentAdapterContext,
  ) => AgentAdapter;
  now?: () => number;
  stallTimeoutMs?: number;
  leaseMs?: number;
  /** First re-check delay of a pending record (doubles, capped at 15s). （保留中レコードの最初の再確認までの遅延。倍々に増え、上限 15 秒） */
  recordWatchMs?: number;
  /** Loads a linked agent definition (`WorkspaceAgent.agentType`) by name. （リンクされたエージェント定義（WorkspaceAgent.agentType）を名前で読み込む） */
  loadDefinition?: (
    workspaceCwd: string,
    name: string,
  ) => Promise<SessionAgentDefinition | null>;
  /**
   * The loopback URL of this daemon's `session_send` endpoint for one
   * (chat session, agent) binding
   * (`POST .../sessions/:sessionId/agents/:agentId/send`). Undefined (or not
   * loopback) means local turns are not offered the `session_send` tool.
   *
   * 日本語
   * （チャットセッション, エージェント）のバインディング 1 つに対応する、このデーモンの `session_send`
   * エンドポイントのループバック URL（`POST .../sessions/:sessionId/agents/:agentId/send`）。
   * undefined（またはループバックでない）なら、ローカルのターンに `session_send` ツールは提供されない。
   */
  sessionSendUrl?: (sessionId: string, agentId: string) => string | undefined;
  /**
   * Brings a chat session that is not live back into the bridge, before an
   * external record is written to it again. Default: `bridge.resumeSession`.
   * A standalone (daemon-owned) chat session restores through its own
   * service instead (routes/session-agents.ts).
   *
   * 日本語
   * ライブでないチャットセッションに再び外部レコードを書く前に、そのセッションをブリッジへ復帰させる。
   * 既定は `bridge.resumeSession`。スタンドアロン（デーモン所有）のチャットセッションは、
   * 代わりに専用のサービス経由で復元する（routes/session-agents.ts）。
   */
  restoreSession?: (sessionId: string) => Promise<void>;
  /** Set false in tests to drive sweeps by hand. （テストで点検（sweep）を手動実行するときは false にする） */
  startTimers?: boolean;
}

// 【補足】チャットセッション 1 つ分のメモリ上の状態。file はディスクのバインディングファイルの内容、
// writeChain はファイル書き込みを直列化するための Promise チェーン（前の書き込み完了後に次を書く）。
interface SessionState {
  sessionId: string;
  file: SessionAgentsFile;
  writeChain: Promise<void>;
}

// 【補足】保留中の権限要求 1 件。アダプターが await している Promise の resolve/reject を保持し、
// 人が許可/拒否を選んだときにここから解決する（コールバックを外部へ持ち出す典型パターン）。
interface PendingPermission {
  resolve(optionId: string): void;
  reject(error: Error): void;
}

// 【補足】実行中・待機中の run 1 件分のメモリ上の状態（ディスクには run だけが永続化される）。
interface LiveRun {
  sessionId: string;
  run: SessionAgentRun;
  author: SessionAgentAuthor;
  /** The agent's `maxConcurrentRuns`, as last read from the roster. （ロスター（エージェント一覧）から最後に読んだ maxConcurrentRuns） */
  maxConcurrent: number;
  frame: SessionAgentRunFrame;
  steps: Map<string, SessionAgentStep>;
  // 【補足】ローカル run の中断用 AbortController。stop/ストール/dispose で abort() される。
  controller?: AbortController;
  /** `shutdown`: the orchestrator is stopping (see dispose). （shutdown はオーケストレーター停止中を意味する。dispose 参照） */
  abortReason?: 'cancelled' | 'stalled' | 'shutdown';
  pendingPermissions: Map<string, PendingPermission>;
  voterContexts: Map<string, BridgeClientRequestContext>;
  /** Newest chat record the run's prompt included (the next read cursor). （run のプロンプトに含めた最新のチャットレコード。次回読み取りのカーソル） */
  lastRecordId?: string;
  /**
   * This turn offered the adapter a from-the-start prompt for a refused
   * resume. A fresh native session then already holds the conversation, so
   * the cursor advances normally instead of being reset.
   *
   * 日本語
   * このターンでは、再開（resume）を拒否された場合に備えて、会話を最初から含むプロンプトを
   * アダプターに提供した。その場合新しいネイティブセッションは既に会話全体を持っているので、
   * カーソルはリセットせず通常どおり進める。
   */
  offeredFreshPrompt?: boolean;
  nativeSessionId?: string;
  totalTokens?: number;
  sendCount: number;
  /** Serializes `session_send` handling so records keep their order. （session_send の処理を直列化し、レコードの順序を保つ） */
  sendChain: Promise<void>;
  /** Name of the squad this run leads (`run.squadId`), once known. （この run が率いるスクワッドの名前（run.squadId）。判明したら設定） */
  squadName?: string;
  /**
   * The squad whose leader waited on this (member) run, kept once the run
   * finishes and is released from the engagement: its record and last frame
   * still name the squad.
   *
   * 日本語
   * この（メンバーの）run をリーダーが待っていたスクワッド。run が終わってエンゲージメント
   * （リーダーとメンバーの待ち合わせ関係）から外れた後も保持する: そのレコードと最終フレームは
   * 引き続きスクワッド名を示すため。
   */
  memberSquadId?: string;
  /** Lease, attempt and last sequence live on `run.lease` (persisted). （リース・試行回数・最終シーケンスは run.lease 上にあり永続化される） */
  // 【補足】remote が設定されていれば「リモート Host が実行する run」、なければローカル run。
  remote?: {
    hostId: string;
    program: SessionAgentProgram;
    decisions: HostPermissionDecision[];
  };
}

/**
 * A terminal run the snapshot still reports: its record is pending (watched
 * until it lands), or it was interrupted by a restart and can be retried.
 *
 * 日本語
 * スナップショットが引き続き報告する終端済みの run: そのレコードが保留中（書き込まれるまで監視する）か、
 * 再起動で中断されて再試行可能なもの。
 */
interface SettledRun {
  sessionId: string;
  frame: SessionAgentRunFrame;
  /** The record request being re-sent; absent for a retryable run. （再送中のレコードリクエスト。再試行可能な run では存在しない） */
  request?: RecordRequest;
  /**
   * Adopted after a restart with its record pending: the request is gone,
   * so the watcher only looks for the record in the transcript.
   *
   * 日本語
   * 再起動後にレコード保留のまま引き継いだもの: リクエストは失われているので、
   * 監視側はトランスクリプト内にレコードがあるかを探すだけ。
   */
  recovered?: true;
  /** `error` to show once the record lands (a write error is cleared). （レコードが書き込まれた後に表示する error（書き込みエラーは消去される）） */
  recordedError?: string;
  /**
   * Leaders a member reply owes a wake: fired with the record's uuid once it
   * lands, or with the reply carried as a post if the watcher gives up. The
   * engagement stays active meanwhile.
   *
   * 日本語
   * メンバーの返信が起こすべきリーダーたち: レコードが書き込まれたらその uuid と共に起こし、
   * 監視をあきらめた場合は返信本文を投稿として持たせて起こす。その間エンゲージメントは有効なまま。
   */
  wakes?: PendingWake[];
  timer?: ReturnType<typeof setTimeout>;
}

/** A squad leader to wake once a member reply's record settles. （メンバー返信のレコードが確定したら起こすスクワッドリーダー） */
interface PendingWake {
  squadId: string;
  /** As read when the member finished; its run re-checks the roster. （メンバー終了時点で読んだ値。リーダーの run 側でロスターを再確認する） */
  leader: WorkspaceAgent;
  chainDepth: number;
}

/** A squad an agent's post addressed, with the leader it runs. （エージェントの投稿が宛てたスクワッドと、それを率いるリーダー） */
interface SquadTarget {
  squad: SessionSquad;
  leader: WorkspaceAgent;
}

// 【補足】Host が実行中に人が停止した run のリース情報。Host から後で届くハートビート/イベント/結果に
// `cancelled` と答えるために CANCELLED_LEASE_TTL_MS の間だけ保持する。
interface CancelledLease {
  sessionId: string;
  hostId: string;
  leaseId: string;
  attempt: number;
  at: number;
}

/**
 * A post the ACP child accepted but deferred (a main-model turn was running),
 * so it is not yet in the transcript the delta is read from. Carried here
 * and handed to agents until it shows up in the records.
 *
 * 日本語
 * ACP 子プロセスが受理したが保留した投稿（メインモデルのターンが実行中だった）。そのため差分（delta）の
 * 読み取り元であるトランスクリプトにはまだ存在しない。レコードに現れるまでここで保持し、エージェントに渡す。
 */
interface PendingPost {
  sessionId: string;
  /** The trigger id used for it (`pending:<recordKey>`). （この投稿に使ったトリガー ID（pending:<recordKey>）） */
  id: string;
  kind: 'agent_mention' | 'agent_message';
  speaker: string;
  text: string;
  authorAgentId?: string;
  runId?: string;
  createdAt: number;
}

/** Maps an external-record failure to the error the route / run reports. （外部レコード書き込みの失敗を、ルートや run が報告するエラーへ変換する） */
// 【補足】【注意: 実装との差異】上の 1 行 JSDoc は本来 recordWriteError() の説明であり、
// 位置がずれて clipReplyText() の直前に残っている（下の関数の説明ではない）。
/**
 * A reply's display text within the ACP child's limit for an `agent_message`
 * record (the adapter's final answer is not bounded): longer text keeps its
 * start and says it was cut, so the record is never refused for its size.
 *
 * 日本語
 * 返信の表示テキストを、ACP 子プロセスの `agent_message` レコード上限に収める（アダプターの最終回答には
 * 長さの制限がない）: 長いテキストは先頭を残して切り詰めた旨を付記し、サイズを理由にレコードが拒否されないようにする。
 */
function clipReplyText(text: string): string {
  if (text.length <= MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS) return text;
  let end = MAX_AGENT_MESSAGE_DISPLAY_TEXT_CHARS - CLIPPED_REPLY_NOTE.length;
  // Never split a surrogate pair.
  // サロゲートペアを決して分断しない（【補足】JS の文字列は UTF-16 なので、絵文字等は 2 コード単位で 1 文字。
  // 切断位置の直前が上位サロゲート 0xD800〜0xDBFF なら 1 つ手前で切る）。
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) + CLIPPED_REPLY_NOTE;
}

/**
 * The steps an `agent_message` record carries, within the ACP child's
 * limits: the latest {@link MAX_AGENT_MESSAGE_STEPS}, titles cut to their
 * limit, and none whose id is too long to record.
 *
 * 日本語
 * `agent_message` レコードが ACP 子プロセスの制限内で保持するステップ: 最新の
 * {@link MAX_AGENT_MESSAGE_STEPS} 件、タイトルは上限で切り詰め、ID が長すぎて記録できないものは除く。
 */
function recordSteps(steps: Iterable<SessionAgentStep>): SessionAgentStep[] {
  return [...steps]
    .filter((step) => step.id.length <= MAX_EXTERNAL_RECORD_ID_LENGTH)
    .slice(-MAX_AGENT_MESSAGE_STEPS)
    .map((step) =>
      step.title.length > MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH
        ? {
            ...step,
            title: step.title.slice(0, MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH),
          }
        : step,
    );
}

/**
 * The ACP child refuses a record listing more ids than it holds, so a
 * message addressing more agents or squads is refused here, up front, instead
 * of being written and lost.
 *
 * 日本語
 * ACP 子プロセスは保持できる数より多くの ID を列挙したレコードを拒否する。そのため、それより多くの
 * エージェントやスクワッドに宛てたメッセージは、書き込んでから失われるのではなく、ここで事前に拒否する。
 */
function assertMentionFitsRecord(agents: number, squads: number): void {
  if (
    agents > MAX_EXTERNAL_RECORD_MENTION_IDS ||
    squads > MAX_EXTERNAL_RECORD_MENTION_IDS
  ) {
    throw new SessionAgentError(
      400,
      'too_many_mentions',
      `A message can address at most ${MAX_EXTERNAL_RECORD_MENTION_IDS} agents and ${MAX_EXTERNAL_RECORD_MENTION_IDS} squads.`,
    );
  }
}

// 【補足】ブリッジから reject されたエラーを SessionAgentError に変換する。Managed セッション非対応
// （errorKind またはメッセージ文字列で判定）は 400、それ以外の書き込み失敗は 502（上流エラー）にする。
function recordWriteError(error: unknown): SessionAgentError {
  const data = (error as { data?: unknown } | undefined)?.data;
  const kind =
    typeof data === 'object' && data !== null
      ? (data as { errorKind?: unknown }).errorKind
      : undefined;
  const message = getErrorMessage(error);
  if (
    kind === 'managed_session_unsupported' ||
    message.includes('managed_session_unsupported') ||
    message.includes('not supported in managed sessions')
  ) {
    // TODO(multi-agent): confirm how the bridge surfaces the child's
    // invalidParams `data` (errorKind) on the rejected promise.
    // TODO(multi-agent): 子プロセスの invalidParams の `data`（errorKind）を、ブリッジが reject した
    // Promise 上でどう表に出すかを確認すること（そのため文字列一致でも判定している）。
    return new SessionAgentError(
      400,
      'managed_session_unsupported',
      'Session agents are not supported in managed sessions.',
    );
  }
  return new SessionAgentError(502, 'record_write_failed', message);
}

/** Trigger id for a written or deferred external record. （書き込み済み、または保留中の外部レコードに対するトリガー ID） */
// 【補足】書き込み済みならレコードの uuid、保留中なら `pending:<recordKey>` という仮 ID を使う。
function triggerIdFor(
  response: SessionExternalRecordResponse,
  recordKey: string,
): string {
  return response.deferred || !response.recordId
    ? `pending:${recordKey}`
    : response.recordId;
}

// 【補足】ローカル/リモートを問わず、run 終了時の結果を表す共通の形。
interface FinishOutcome {
  status: SessionAgentTerminalStatus;
  outputText: string;
  error?: string;
  nativeSessionId?: string;
  totalTokens?: number;
  /** The program refused the resume and used a fresh native session. （プログラムが再開を拒否し、新しいネイティブセッションを使った） */
  resumeRejected?: boolean;
}

/**
 * The program an agent runs with: `execution.provider`, default `qwen`.
 * For a managed-host agent without `provider`, "the host's default" is taken
 * to be qwen when offered, else the first program the host advertises.
 *
 * 日本語
 * エージェントが実行に使うプログラム: `execution.provider`、既定は `qwen`。
 * `provider` を持たない managed-host エージェントでは、「Host の既定」を、Host が qwen を
 * 提供していれば qwen、そうでなければ Host が広告する最初のプログラムとみなす。
 * 【補足】hostPrograms を渡したのに provider を Host が提供していなければ undefined（実行不能）を返す。
 */
export function programForAgent(
  agent: WorkspaceAgent,
  hostPrograms?: readonly SessionAgentProgram[],
): SessionAgentProgram | undefined {
  if (agent.execution?.mode !== 'managed-host') {
    // A local agent may run Claude Code or Codex on this machine; whether the
    // CLI is installed is checked by the adapter when the turn starts.
    // ローカルエージェントはこのマシン上で Claude Code や Codex を実行し得る。
    // CLI がインストールされているかは、ターン開始時にアダプターが確認する。
    return agent.execution?.provider ?? 'qwen';
  }
  const provider = agent.execution.provider;
  if (!hostPrograms) return provider ?? 'qwen';
  if (provider) return hostPrograms.includes(provider) ? provider : undefined;
  return hostPrograms.includes('qwen') ? 'qwen' : hostPrograms[0];
}

// 【補足】レコードやフレームに付ける「作者」情報を組み立てる。`...(cond ? {k: v} : {})` は
// 値があるときだけプロパティを含めるための頻出イディオム（undefined のキー自体を作らない）。
function authorFor(
  agent: WorkspaceAgent,
  runtimeId?: string,
  program?: SessionAgentProgram,
): SessionAgentAuthor {
  return {
    agentId: agent.id,
    name: agent.name,
    ...(agent.color ? { color: agent.color } : {}),
    ...(program ? { program } : {}),
    ...(runtimeId ? { runtimeId } : {}),
  };
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// 【補足】URL が http(s) かつループバック宛てかを判定する。session_send のトークンを外部ホストへ
// 送らないためのセキュリティ上のガード。
function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      LOOPBACK_HOSTNAMES.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * The stdio MCP server that exposes `session_send` to a local Claude / Codex
 * turn: this CLI's hidden `agents session-send-mcp` command, pointed at the
 * run's endpoint, with the run's token in its environment.
 *
 * 日本語
 * ローカルの Claude / Codex ターンに `session_send` を公開する stdio MCP サーバー:
 * この CLI の隠しコマンド `agents session-send-mcp` を、run のエンドポイントを指すよう起動し、
 * run のトークンを環境変数で渡す。
 * 【補足】これにより外部 CLI のエージェントも MCP ツール経由でチャットへ投稿（他エージェントへの
 * メンション含む）できる。トークンはコマンドライン引数ではなく環境変数で渡し、ps 等での漏洩を避けている。
 */
export function buildSessionSendServer(
  url: string,
  token: string,
): NonNullable<AgentAdapterTurnInput['sessionSendServer']> | undefined {
  // Same entry precedent as `currentCliWorkerLaunch`.
  // `currentCliWorkerLaunch` と同じエントリポイント決定方法に倣う。
  const cliEntry = process.env['QWEN_CLI_ENTRY'] || process.argv[1];
  if (!cliEntry) return undefined;
  // Inspector flags would make every MCP child open a debugger.
  // インスペクター系のフラグを引き継ぐと、MCP 子プロセスがすべてデバッガーを開いてしまう。
  const execArgv = process.execArgv.filter(
    (arg) => !/^--(inspect|debug)/.test(arg),
  );
  // TODO(multi-agent): a dev build started through a loader env var (see
  // `processBootLoaderEnv`) does not pass it on here; production bundles do
  // not need it.
  // TODO(multi-agent): ローダー用環境変数で起動した開発ビルド（`processBootLoaderEnv` 参照）は、
  // ここでその変数を引き継がない。本番バンドルでは不要。
  return {
    command: process.execPath,
    args: [...execArgv, cliEntry, 'agents', 'session-send-mcp', '--url', url],
    env: { QWEN_SESSION_SEND_TOKEN: token },
  };
}

// 【補足】トークン比較を timingSafeEqual（定数時間比較）で行い、タイミング攻撃で一致文字数を
// 推測されるのを防ぐ。長さが違うと timingSafeEqual は例外を投げるので先に長さを比べる。
function tokensMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function tokenBudgetError(budget: number, names: string[]): string {
  return `Agent token budget (${budget.toLocaleString('en-US')} tokens since your last message) reached; not started: ${names
    .map((name) => `@${name}`)
    .join(', ')}. Post a message to continue.`;
}

/** Why mentioned squads were not started, one sentence each. （メンションされたスクワッドが開始されなかった理由を、1 件 1 文で） */
// 【補足】【注意: 実装との差異】上の 1 行 JSDoc は本来 squadUnavailableError() の説明であり、
// 位置がずれて unreachedAgentsError() の直前に残っている。
/**
 * Why an agent's post started no one: the agents it named that cannot run,
 * and the `@tokens` that matched no agent. Undefined when it named none.
 *
 * 日本語
 * エージェントの投稿が誰も起動しなかった理由: 名指ししたが実行できないエージェント（一時停止・引退）と、
 * どのエージェントにも一致しなかった `@トークン`。どちらもなければ undefined。
 */
function unreachedAgentsError(
  unavailable: readonly WorkspaceAgent[],
  unknown: readonly string[],
): string | undefined {
  const reasons = [
    ...(unavailable.length > 0
      ? [
          `${unavailable.map((agent) => `@${agent.name}`).join(', ')} cannot run (paused or retired)`,
        ]
      : []),
    ...(unknown.length > 0
      ? [`${unknown.map((name) => `@${name}`).join(', ')} matched no agent`]
      : []),
  ];
  return reasons.length > 0
    ? `This post reached no agent: ${reasons.join('; ')}.`
    : undefined;
}

function squadUnavailableError(
  unavailable: readonly UnavailableSquadTarget[],
): string {
  return unavailable
    .map(({ squad, reason }) =>
      reason === 'retired'
        ? `Squad @${squad.name} is retired.`
        : reason === 'leader_disabled'
          ? `Squad @${squad.name} was not started: its leader is paused. Resume the leader or pick another one.`
          : `Squad @${squad.name} was not started: it needs a new leader (the leader agent was ${
              reason === 'leader_retired' ? 'retired' : 'removed'
            }).`,
    )
    .join(' ');
}

const PROGRAM_LABELS: Readonly<Record<SessionAgentProgram, string>> = {
  qwen: 'Qwen Code',
  claude: 'Claude Code',
  codex: 'Codex',
};

// 【補足】空でないエラー文だけを空白でつなぐ。`(error): error is string` は型ガード（type predicate）で、
// filter の結果を `string[]` に絞り込ませるための TypeScript 構文。
function joinErrors(...errors: Array<string | undefined>): string | undefined {
  const present = errors.filter((error): error is string => !!error);
  return present.length > 0 ? present.join(' ') : undefined;
}

function chainLimitError(limit: number, names: string[]): string {
  return `Agent chain limit (${limit}) reached; not started: ${names
    .map((name) => `@${name}`)
    .join(', ')}.`;
}

/** Reads a definition the way the daemon's agent-definition routes do. （デーモンのエージェント定義ルートと同じ方法で定義を読み込む） */
async function defaultLoadDefinition(
  workspaceCwd: string,
  name: string,
): Promise<SessionAgentDefinition | null> {
  // Lazy: the routes module is heavy and only an agent with `agentType`
  // running outside this daemon's ACP child needs it.
  // 遅延読み込み: ルートモジュールは重く、必要なのは `agentType` を持ち、このデーモンの ACP 子プロセス
  // の外で動くエージェントだけ（【補足】動的 import() で初回呼び出し時にだけモジュールを読み込む）。
  const { createDaemonSubagentManager } = await import(
    '../workspace-agents.js'
  );
  return createDaemonSubagentManager(workspaceCwd).loadSubagent(name);
}

/**
 * Persona text for a turn the ACP child does not resolve itself (a Claude /
 * Codex turn, or any remote turn): the linked definition's prompt followed
 * by the agent's own instructions. Fails closed like `resolveAgentPersona`.
 * TODO(multi-agent): model-facing text — needs eval before release. For a
 * remote qwen turn the Host wraps all of this under "configured with these
 * instructions", after the identity contract, while a local qwen turn puts
 * the definition prompt before it.
 *
 * 日本語
 * ACP 子プロセスが自分では解決しないターン（Claude / Codex のターン、またはあらゆるリモートターン）向けの
 * ペルソナ文: リンクされた定義のプロンプトの後に、エージェント自身の指示を続ける。
 * `resolveAgentPersona` と同様に、安全側に倒して失敗する（fail closed）。
 * TODO(multi-agent): モデルに見せるテキストなので、リリース前に評価が必要。リモートの qwen ターンでは
 * Host がこれ全体を、アイデンティティ契約の後で "configured with these instructions" の下に包むが、
 * ローカルの qwen ターンでは定義プロンプトをその前に置く。
 *
 * 【補足】例外を投げるケース: 定義が見つからない / 外部 executor を宣言している /
 * qwen 以外のプログラムでツール制限を持つ（Claude/Codex 側では強制できないため）。
 */
export async function resolveTurnPersona(
  agent: WorkspaceAgent,
  program: SessionAgentProgram,
  loadDefinition: (name: string) => Promise<SessionAgentDefinition | null>,
): Promise<{ instructions?: string; model?: string }> {
  let definitionPrompt: string | undefined;
  let definitionModel: string | undefined;
  if (agent.agentType) {
    const loaded = await loadDefinition(agent.agentType);
    if (!loaded) {
      throw new Error(`Agent definition "${agent.agentType}" is unavailable.`);
    }
    if (loaded.executor !== undefined) {
      throw new Error(
        `Agent definition "${agent.agentType}" declares an external executor, which a workspace Agent cannot use. Set execution.mode to "managed-host" on the Agent instead, or use a definition without an executor block.`,
      );
    }
    if (
      program !== 'qwen' &&
      ((loaded.tools?.length && !loaded.tools.includes('*')) ||
        loaded.disallowedTools?.length)
    ) {
      throw new Error(
        `Agent definition "${agent.agentType}" restricts tools, which the ${program} runtime cannot enforce. Use the Qwen runtime for this definition, or choose a definition without tool restrictions.`,
      );
    }
    definitionPrompt = loaded.systemPrompt?.trim() || undefined;
    definitionModel = loaded.model?.trim() || undefined;
  }
  const instructions = [definitionPrompt, agent.instructions?.trim()]
    .filter(Boolean)
    .join('\n\n');
  // A definition's model names a Qwen model; Claude / Codex keep their own
  // default unless the agent record names one.
  // 定義の model は Qwen のモデル名を指す。Claude / Codex は、エージェントのレコードが
  // モデルを指定しない限り自身の既定モデルを使う。
  const model =
    agent.model ??
    (program === 'qwen' && definitionModel && definitionModel !== 'inherit'
      ? definitionModel
      : undefined);
  return {
    ...(instructions ? { instructions } : {}),
    ...(model ? { model } : {}),
  };
}

// 【補足】ワークスペースごとのオーケストレーター本体。生成・保持はこのファイル末尾の
// ensureSessionAgentOrchestrator()（ワークスペース cwd 単位のレジストリ）で行われ、主に
// routes/session-agents.ts から呼ばれる。ワークスペースを閉じる等の際に dispose() される。
// 公開 API は mention / stop / retry / snapshot 系、Host 向け（pickup・リース更新・イベント・結果）、
// session_send 系に大別される。
export class SessionAgentOrchestrator {
  readonly workspaceCwd: string;
  readonly bridge: SessionAgentBridge;
  private readonly hub: SessionAgentEventHub;
  private readonly chainLimit: () => number;
  private readonly tokenBudget: () => number;
  private readonly readAgents: (
    workspaceCwd: string,
  ) => Promise<WorkspaceAgent[]>;
  private readonly readSquads: (
    workspaceCwd: string,
  ) => Promise<SessionSquad[]>;
  /** Squad names by id, as last read (frames carry them). （最後に読んだスクワッド ID → 名前（フレームに載せる）） */
  private readonly squadNames = new Map<string, string>();
  private readonly loadRecords: (
    sessionId: string,
  ) => Promise<readonly ConversationRecordLike[]>;
  private readonly adapterFor: (
    program: SessionAgentProgram,
    context: AgentAdapterContext,
  ) => AgentAdapter;
  private readonly now: () => number;
  private readonly stallTimeoutMs: number;
  private readonly leaseMs: number;
  private readonly sessionSendUrl?: (
    sessionId: string,
    agentId: string,
  ) => string | undefined;
  private readonly recordWatchMs: number;
  private readonly getWorktreeRoot?: () => string | undefined;
  private readonly restoreSession: (sessionId: string) => Promise<void>;
  private readonly loadDefinition: (
    workspaceCwd: string,
    name: string,
  ) => Promise<SessionAgentDefinition | null>;
  // 【補足】セッション ID → 読み込み中/読み込み済みの状態。Promise を保持するので、同じセッションへの
  // 同時アクセスでもディスク読み込みは 1 回で済む。
  private readonly sessions = new Map<string, Promise<SessionState>>();
  /** States adopted by startup recovery; `session()` hands these out. （起動時リカバリーで引き継いだ状態。session() がこれを渡す） */
  private readonly startupStates = new Map<string, SessionState>();
  /** Every adopted state, by session id (for cross-session scheduling). （引き継いだ全状態をセッション ID で保持（セッション横断のスケジューリング用）） */
  private readonly states = new Map<string, SessionState>();
  // 【補足】run ID → 生存中（待機中・実行中）の run。
  private readonly live = new Map<string, LiveRun>();
  // 【補足】保留された投稿（PendingPost）。トランスクリプトに現れるまでエージェントへの入力に補う。
  private readonly pendingPosts = new Map<string, PendingPost>();
  /** By run id; insertion order is age (oldest evicted first). （run ID がキー。挿入順＝古さで、古いものから追い出す） */
  // 【補足】JS の Map は挿入順を保持する（Java の LinkedHashMap 相当）ので、先頭が最古になる。
  private readonly settled = new Map<string, SettledRun>();
  /** By run id: remote runs cancelled here while a Host executed them. （run ID がキー: Host の実行中にこちらで取り消したリモート run） */
  private readonly cancelledLeases = new Map<string, CancelledLease>();
  /**
   * `session_send` bearer token per (chat session, agent) binding
   * (32 random bytes, hex), in memory only. See {@link rotateSendToken}.
   *
   * 日本語
   * （チャットセッション, エージェント）のバインディングごとの `session_send` 用 Bearer トークン
   * （32 ランダムバイトの 16 進表現）。メモリ上にのみ保持する。{@link rotateSendToken} 参照。
   */
  private readonly sendTokens = new Map<string, string>();
  /** States with unsaved event sequences, flushed by the sweep. （未保存のイベントシーケンスを持つ状態。sweep で書き出す） */
  private readonly dirty = new Set<SessionState>();
  // 【補足】起動時リカバリー（recoverOnStartup）の完了を表す Promise。公開 API はこれを await してから動く。
  private readonly recovered: Promise<void>;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  /** What a local run dispose stops ends with (see dispose's reason). （dispose で止めたローカル run が終わるときのエラー文。dispose の reason 参照） */
  private stoppedError = SESSION_AGENT_RESTARTED_ERROR;

  // 【補足】コンストラクター: オプションの既定値を埋め、起動時リカバリーを非同期で開始し（失敗しても
  // 標準エラーに出すだけで例外にしない）、定期点検タイマー（sweep）を起動する。
  constructor(options: SessionAgentOrchestratorOptions) {
    this.workspaceCwd = options.workspaceCwd;
    this.bridge = options.bridge;
    this.hub = options.hub ?? getSessionAgentEventHub(options.workspaceCwd);
    this.chainLimit = options.chainLimit ?? (() => 0);
    this.tokenBudget =
      options.tokenBudget ?? (() => DEFAULT_AGENT_TOKEN_BUDGET);
    this.readAgents = options.readAgents ?? readWorkspaceAgents;
    this.readSquads = options.readSquads ?? readWorkspaceSquads;
    this.getWorktreeRoot = options.getWorktreeRoot;
    this.loadRecords =
      options.loadRecords ??
      (async (sessionId) => {
        const worktreeRoot = this.getWorktreeRoot?.();
        const data = await new SessionService(this.workspaceCwd, {
          ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
        }).loadSession(sessionId);
        return data?.conversation.messages ?? [];
      });
    this.adapterFor = options.getAdapter ?? defaultGetAdapter;
    this.now = options.now ?? Date.now;
    this.stallTimeoutMs =
      options.stallTimeoutMs ?? SESSION_AGENT_STALL_TIMEOUT_MS;
    this.leaseMs = options.leaseMs ?? HOST_TURN_LEASE_MS;
    this.sessionSendUrl = options.sessionSendUrl;
    this.recordWatchMs = options.recordWatchMs ?? RECORD_WATCH_INITIAL_MS;
    this.restoreSession =
      options.restoreSession ??
      (async (sessionId) => {
        await this.bridge.resumeSession({
          sessionId,
          workspaceCwd: this.workspaceCwd,
        });
      });
    this.loadDefinition = options.loadDefinition ?? defaultLoadDefinition;
    this.recovered = this.recoverOnStartup().catch((error) => {
      writeStderrLine(
        `qwen serve: session agent recovery failed in ${this.workspaceCwd}: ${getErrorMessage(error)}`,
      );
    });
    if (options.startTimers !== false) {
      this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
      this.sweepTimer.unref?.();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Public API                                                             */
  /* ---------------------------------------------------------------------- */
  // 公開 API（ルート等の外部から呼ばれるメソッド群）

  /**
   * A person posted `text` addressing agents in chat session `sessionId`.
   * Records the post (it does not start a main-model turn) and starts or
   * queues one run per addressed agent. Idempotent on `clientMessageId`.
   *
   * 日本語
   * 人がチャットセッション `sessionId` で、エージェント宛ての `text` を投稿した。
   * 投稿を記録し（メインモデルのターンは開始しない）、宛先エージェントごとに run を 1 つ開始または
   * キューに入れる。`clientMessageId` に対して冪等。
   *
   * 【補足】処理の流れ:
   * 1. 入力検証（セッション ID・本文長・clientMessageId の形式）。
   * 2. ロスターとスクワッドを読み、本文中の @メンションを解決（宛先がなければ 400）。
   * 3. `agent_mention` レコードを ACP 子プロセス経由でトランスクリプトに追記（recordKey で冪等化）。
   *    既存レコード（再送）なら、前回キューに入った run を返して終了。
   * 4. 保留された場合は PendingPost として保持。人の投稿なのでトークン予算（chainTokens）をリセット。
   * 5. スクワッドのリーダー → 個別エージェントの順に enqueue し、永続化してから pumpAgent で起動を試みる。
   * 呼び出し元: packages/cli/src/serve/routes/session-agents.ts のメンション投稿ルート。
   */
  async mention(
    sessionId: string,
    input: { text: unknown; clientMessageId: unknown },
  ): Promise<SessionAgentMentionResult> {
    this.assertRunning();
    if (!isValidSessionAgentsSessionId(sessionId)) {
      throw new SessionAgentError(
        400,
        'invalid_session_id',
        'Invalid session id.',
      );
    }
    const { text, clientMessageId } = input;
    if (
      typeof text !== 'string' ||
      text.trim().length === 0 ||
      text.length > MAX_MENTION_TEXT_CHARS
    ) {
      throw new SessionAgentError(400, 'invalid_text', 'text is required.');
    }
    if (
      typeof clientMessageId !== 'string' ||
      !CLIENT_MESSAGE_ID_PATTERN.test(clientMessageId)
    ) {
      throw new SessionAgentError(
        400,
        'invalid_client_message_id',
        'clientMessageId must be 1-128 characters of [A-Za-z0-9_.:-].',
      );
    }
    const roster = await this.readAgents(this.workspaceCwd);
    const squads = await this.loadSquads();
    const targets = resolveMentionTargetsWithSquads(text, roster, squads);
    // A squad target runs its leader (resolution already checked it can).
    // スクワッド宛てならそのリーダーを実行する（実行可能かは解決時に確認済み）。
    // 【補足】flatMap で「見つかれば 1 要素、なければ 0 要素」の配列を返し、filter+map を一度に行っている。
    const squadLeaders = targets.squads.flatMap((squad) => {
      const leader = roster.find((agent) => agent.id === squad.leaderAgentId);
      return leader ? [{ squad, leader }] : [];
    });
    assertMentionFitsRecord(targets.agents.length, squadLeaders.length);
    const squadError =
      targets.unavailableSquads.length > 0
        ? squadUnavailableError(targets.unavailableSquads)
        : undefined;
    if (targets.agents.length === 0 && squadLeaders.length === 0) {
      const details = {
        unavailable: targets.unavailable.map((agent) => agent.name),
        unknown: targets.unknown,
        ...(targets.unavailableSquads.length > 0
          ? {
              unavailableSquads: targets.unavailableSquads.map(
                ({ squad, reason }) => ({ name: squad.name, reason }),
              ),
            }
          : {}),
      };
      if (squadError) {
        throw new SessionAgentError(
          400,
          'squad_unavailable',
          squadError,
          details,
        );
      }
      throw new SessionAgentError(
        400,
        'no_agents_mentioned',
        'The message does not @-mention any available agent.',
        details,
      );
    }
    const state = await this.session(sessionId);
    const recordKey = `mention:${clientMessageId}`;
    let record: SessionExternalRecordResponse;
    try {
      record = await this.appendRecord(sessionId, {
        kind: 'agent_mention',
        recordKey,
        // Passed unchanged: the main model detects the envelope by its
        // exact start and end.
        // 加工せずにそのまま渡す: メインモデルはエンベロープ（包み）をその正確な開始・終了文字列で検出するため。
        modelText: formatAgentMentionModelText(text, [
          ...targets.agents.map((agent) => agent.name),
          ...squadLeaders.map(({ squad }) => squad.name),
        ]),
        payload: {
          displayText: text,
          mentionedAgentIds: targets.agents.map((agent) => agent.id),
          ...(squadLeaders.length > 0
            ? { mentionedSquadIds: squadLeaders.map(({ squad }) => squad.id) }
            : {}),
          ...(squadError ? { error: squadError } : {}),
        },
      });
    } catch (error) {
      throw recordWriteError(error);
    }
    const triggerId = triggerIdFor(record, recordKey);
    if (!record.created) {
      // A replayed request: the first one already queued its runs.
      // 再送されたリクエスト: 最初のリクエストが既に run をキューに入れている。
      return {
        recordId: record.recordId,
        ...(record.deferred ? { deferred: true } : {}),
        runs: state.file.runs
          .filter((run) => run.triggerRecordIds.includes(triggerId))
          .map((run) => ({
            runId: run.id,
            agentId: run.agentId,
            status: run.status,
          })),
      };
    }
    if (record.deferred) {
      this.addPendingPost({
        sessionId,
        id: triggerId,
        kind: 'agent_mention',
        speaker: 'User',
        text,
        createdAt: this.now(),
      });
    }
    // A person posted: the agents' shared token budget starts over.
    // 人が投稿したので、エージェント共有のトークン予算をリセットする。
    delete state.file.chainTokens;
    const depth = nextChainDepth({ kind: 'human' });
    const runs: SessionAgentRunSummary[] = [];
    const addRun = (summary: SessionAgentRunSummary) => {
      if (!runs.some((existing) => existing.runId === summary.runId)) {
        runs.push(summary);
      }
    };
    // Squads first, so a leader also named directly runs in squad mode.
    // スクワッドを先に処理する。リーダーが個別にも名指しされていた場合に、スクワッドモードで実行されるように
    // （【補足】後続の個別 enqueue は既存の待機中 run にまとめられ、squadId が保たれる）。
    for (const { squad, leader } of squadLeaders) {
      this.startEngagement(state, squad, triggerId);
      addRun(this.enqueue(state, leader, triggerId, depth, squad.id));
    }
    for (const agent of targets.agents) {
      addRun(this.enqueue(state, agent, triggerId, depth));
    }
    // The runs are already queued in memory and the record is written, so a
    // failed save is logged (by persist) rather than reported as a refusal;
    // a local run re-saves before it starts and fails there if it cannot.
    // run は既にメモリ上でキューに入り、レコードも書き込み済みなので、保存失敗は拒否として返さず
    // （persist が）ログに残すだけにする。ローカル run は開始前に再保存し、それもできなければそこで失敗する。
    await this.persist(state).catch(() => {});
    for (const agent of targets.agents) this.pumpAgent(agent.id);
    for (const { leader } of squadLeaders) this.pumpAgent(leader.id);
    return {
      recordId: record.recordId,
      ...(record.deferred ? { deferred: true } : {}),
      runs,
      ...(squadError ? { squadError } : {}),
    };
  }

  /**
   * Cancels one run (queued or executing), or dismisses a `retryable` one
   * (its final frame then has neither `recorded` nor `retryable`). False
   * when it is neither: unknown, finished, or finished with its record still
   * pending.
   *
   * 日本語
   * run を 1 つ取り消す（待機中または実行中）か、`retryable` な run を却下する（その場合最終フレームは
   * `recorded` も `retryable` も持たない）。どちらでもない場合（不明、終了済み、またはレコード保留のまま
   * 終了済み）は false を返す。
   */
  async cancel(sessionId: string, runId: string): Promise<boolean> {
    const live = this.live.get(runId);
    if (!live || live.sessionId !== sessionId) {
      const settled = this.settled.get(runId);
      if (settled?.sessionId !== sessionId || !settled.frame.retryable) {
        return false;
      }
      this.dropSettled(runId, {});
      // Dismissed: a later restart must not offer it again.
      // 却下済み: 後の再起動で再び再試行対象として提示してはならない（recorded: false を消して永続化する）。
      const state = await this.session(sessionId);
      const run = state.file.runs.find((candidate) => candidate.id === runId);
      if (run?.recorded === false) {
        delete run.recorded;
        await this.persist(state).catch(() => {});
      }
      return true;
    }
    const state = await this.session(sessionId);
    await this.cancelLive(state, live);
    return true;
  }

  /**
   * Runs a `failed` or `offline` run again (typically one a daemon restart
   * interrupted), or any run the snapshot offers as `retryable` (one whose
   * record a restart lost): queues a NEW run with the same triggers and
   * chain depth, `retryOf: runId`, and, when the old run is still in the
   * snapshot (retryable, or its record pending), publishes its final frame
   * with `retriedAsRunId`; a run whose record already landed gets no frame.
   * Refuses (SessionAgentError) when the run is unknown
   * (404 `run_not_found`), not retryable (409 `run_not_retryable`),
   * already retried (409 `run_already_retried`), or its agent can no longer
   * take work (409 `agent_unavailable`).
   * Squads carry over. A leader's retry leads its squad again (`squadId`),
   * re-opening the engagement a restart or a failure ended. A member whose
   * record is still pending owes its leaders a wake ({@link SettledRun.wakes}):
   * the new run takes its place as an outstanding run of those engagements,
   * so its reply wakes them instead.
   *
   * 日本語
   * `failed` または `offline` の run（典型的にはデーモン再起動で中断されたもの）、またはスナップショットが
   * `retryable` として提示する任意の run（再起動でレコードが失われたもの）を再実行する:
   * 同じトリガーと連鎖深さで、`retryOf: runId` を持つ新しい run をキューに入れる。旧 run がまだ
   * スナップショットにある（再試行可能、またはレコード保留中）なら、`retriedAsRunId` 付きの最終フレームを
   * 発行する。レコードが既に書き込まれた run にはフレームを出さない。
   * 次の場合は拒否（SessionAgentError）する: run が不明（404 `run_not_found`）、再試行不可
   * （409 `run_not_retryable`）、既に再試行済み（409 `run_already_retried`）、
   * エージェントがもう仕事を受けられない（409 `agent_unavailable`）。
   * スクワッドは引き継がれる。リーダーの再試行は再びスクワッドを率い（`squadId`）、再起動や失敗で
   * 終わったエンゲージメントを再開する。レコードがまだ保留中のメンバーはリーダーを起こす義務を負っている
   * （{@link SettledRun.wakes}）: 新しい run がそれらのエンゲージメントの未完了 run として取って代わり、
   * その返信が代わりにリーダーを起こす。
   */
  async retry(
    sessionId: string,
    runId: string,
  ): Promise<SessionAgentRunSummary> {
    this.assertRunning();
    if (!isValidSessionAgentsSessionId(sessionId)) {
      throw new SessionAgentError(
        400,
        'invalid_session_id',
        'Invalid session id.',
      );
    }
    const state = await this.session(sessionId);
    const run = state.file.runs.find((candidate) => candidate.id === runId);
    if (!run) {
      throw new SessionAgentError(404, 'run_not_found', 'No such run.');
    }
    if (
      run.status !== 'failed' &&
      run.status !== 'offline' &&
      this.settled.get(runId)?.frame.retryable !== true
    ) {
      throw new SessionAgentError(
        409,
        'run_not_retryable',
        'Only a failed or offline run can be retried.',
      );
    }
    const roster = await this.readAgents(this.workspaceCwd);
    const agent = roster.find((candidate) => candidate.id === run.agentId);
    if (!agent || !isAgentAddressable(agent)) {
      throw new SessionAgentError(
        409,
        'agent_unavailable',
        'This agent is disabled or no longer exists.',
      );
    }
    // The squad a leader run led, if it still exists and is still led by
    // this agent.
    // リーダー run が率いていたスクワッド（まだ存在し、かつ今もこのエージェントが率いている場合のみ）。
    const ledSquad = run.squadId
      ? (await this.loadSquads()).find(
          (candidate) =>
            candidate.id === run.squadId &&
            candidate.leaderAgentId === agent.id,
        )
      : undefined;
    // After the roster and squad reads, which another retry call may have
    // raced.
    // ロスターとスクワッドの読み込み（await）の後で確認する。その間に別の retry 呼び出しが
    // 競合して先に再試行しているかもしれないため。
    if (state.file.runs.some((candidate) => candidate.retryOf === runId)) {
      throw new SessionAgentError(
        409,
        'run_already_retried',
        'This run was already retried.',
      );
    }
    const trigger = run.triggerRecordIds[0];
    if (trigger === undefined) {
      throw new SessionAgentError(
        409,
        'run_not_retryable',
        'This run has no trigger to answer.',
      );
    }
    // Synchronous from here to the persist, so no settle ends a carried
    // engagement in between.
    // ここから persist までは同期処理（await なし）なので、その間に終了処理が割り込んで
    // 引き継いだエンゲージメントを終わらせることはない。
    if (ledSquad) this.startEngagement(state, ledSquad, trigger);
    // A new run id: the record key is `agent:<runId>`, and the old run may
    // already own one, which would make the retry's reply a silent no-op.
    // 新しい run ID を使う: レコードキーは `agent:<runId>` で、旧 run が既にそのキーのレコードを
    // 持っているかもしれず、そうなると再試行の返信が（冪等性により）黙って無視されてしまうため。
    let summary: SessionAgentRunSummary | undefined;
    for (const triggerId of run.triggerRecordIds) {
      summary = this.enqueue(
        state,
        agent,
        triggerId,
        run.chainDepth,
        ledSquad?.id,
      );
    }
    const retried = summary && this.live.get(summary.runId)?.run;
    if (!retried) {
      throw new SessionAgentError(
        409,
        'run_not_retryable',
        'This run has no trigger to answer.',
      );
    }
    retried.retryOf ??= runId;
    if (run.recorded === false) delete run.recorded;
    // The wakes a member's pending record owed: the new run answers for it.
    // メンバーの保留レコードが負っていたリーダー起こし: 新しい run がそれを引き受ける。
    for (const { squadId } of this.settled.get(runId)?.wakes ?? []) {
      this.trackDelegation(state, squadId, retried.id);
    }
    this.dropSettled(runId, { retriedAsRunId: retried.id });
    // Saves the dropped `pendingWakeRunIds`; the engagements stay open on
    // the new run.
    // 外した `pendingWakeRunIds` を保存する。エンゲージメントは新しい run の上で開いたまま。
    this.settleEngagements(state);
    await this.persist(state).catch(() => {});
    this.pumpAgent(agent.id);
    return {
      runId: retried.id,
      agentId: agent.id,
      status: retried.status,
    };
  }

  /** "Stop all agents" for one chat session. Returns the runs it stopped. （チャットセッション 1 つに対する「全エージェント停止」。停止した run の ID を返す） */
  async stopAll(sessionId: string): Promise<string[]> {
    // A member reply still being recorded no longer wakes its leader.
    // まだ記録中のメンバー返信は、もうリーダーを起こさない。
    let droppedWakes = false;
    for (const settled of this.settled.values()) {
      if (settled.sessionId === sessionId && settled.wakes) {
        delete settled.wakes;
        droppedWakes = true;
      }
    }
    const runs = [...this.live.values()].filter(
      (live) => live.sessionId === sessionId,
    );
    if (runs.length === 0) {
      if (droppedWakes) {
        const state = await this.session(sessionId);
        if (this.settleEngagements(state)) {
          await this.persist(state).catch(() => {});
        }
      }
      return [];
    }
    const state = await this.session(sessionId);
    // Queued first, so finishing an executing run cannot start one of them.
    // 待機中の run を先に止める。実行中 run の終了処理が、待機中の run を起動してしまわないように
    // （【補足】Number(true)=1 なので、実行中でないもの（0）が前に並ぶ）。
    runs.sort(
      (a, b) => Number(isExecutingRun(a.run)) - Number(isExecutingRun(b.run)),
    );
    for (const live of runs) await this.cancelLive(state, live);
    return runs.map((live) => live.run.id);
  }

  /**
   * Answers a pending permission of a run. `voter` is the requesting
   * client's context (loopback bit, client id), forwarded to the bridge so a
   * `local-only` policy judges the real voter.
   *
   * 日本語
   * run の保留中の権限要求に回答する。`voter` は要求元クライアントのコンテキスト（ループバックかどうか、
   * クライアント ID）で、`local-only` ポリシーが実際の投票者を判定できるようブリッジへ転送される。
   *
   * 【補足】リモート run なら回答を decisions に積み、即時フレームで Host のロングポーリングを起こす。
   * ローカル run なら、アダプターが await している PendingPermission の Promise を resolve する。
   */
  resolvePermission(
    sessionId: string,
    runId: string,
    requestId: string,
    optionId: unknown,
    voter?: BridgeClientRequestContext,
  ): void {
    const live = this.live.get(runId);
    if (!live || live.sessionId !== sessionId) {
      throw new SessionAgentError(404, 'run_not_found', 'No such live run.');
    }
    const prompt = live.frame.permission;
    if (!prompt || prompt.requestId !== requestId) {
      throw new SessionAgentError(
        404,
        'permission_not_found',
        'No pending permission request for this run.',
      );
    }
    if (
      typeof optionId !== 'string' ||
      !prompt.options.some((option) => option.optionId === optionId)
    ) {
      throw new SessionAgentError(400, 'invalid_option', 'Unknown optionId.');
    }
    if (live.remote) {
      // A second answer replaces the first (the Host applies the newest
      // `decisionId` it has not applied yet). The frame wakes the Host's
      // decisions long-poll, which follows run frames of its runtime.
      // 2 回目の回答は 1 回目を置き換える（Host は未適用のうち最新の `decisionId` を適用する）。
      // このフレームが Host の decisions ロングポーリング（自ランタイムの run フレームを追っている）を起こす。
      const decision: HostPermissionDecision = {
        runId,
        attempt: live.run.attempts,
        requestId,
        optionId,
        decisionId: randomUUID(),
      };
      live.remote.decisions = [
        ...live.remote.decisions.filter(
          (existing) => existing.requestId !== requestId,
        ),
        decision,
      ];
      // Unthrottled: this frame is the Host's wake-up, not streaming.
      // 間引かない: このフレームはストリーミングではなく Host を起こすためのもの。
      this.publish(live, { immediate: true });
      return;
    }
    const pending = live.pendingPermissions.get(requestId);
    if (!pending) {
      throw new SessionAgentError(
        409,
        'permission_already_answered',
        'This permission request was already answered.',
      );
    }
    if (voter) live.voterContexts.set(requestId, voter);
    live.pendingPermissions.delete(requestId);
    pending.resolve(optionId);
  }

  /**
   * An agent posted `text` with its `session_send` tool: the MCP child calls
   * the (chat session, agent) endpoint with that binding's token. The post is
   * attributed to the agent's CURRENT executing local run in that session.
   * Resolves once the post is recorded and routed; rejects with a
   * SessionAgentError: 401 `invalid_session_send_token` (unknown binding or
   * wrong token), 400 `invalid_text`, 409 `run_not_running` (no run of that
   * agent is executing in the session right now).
   *
   * 日本語
   * エージェントが `session_send` ツールで `text` を投稿した: MCP 子プロセスが、その
   * （チャットセッション, エージェント）エンドポイントをバインディングのトークン付きで呼び出す。
   * 投稿は、そのセッションでそのエージェントが「現在」実行中のローカル run に帰属させる。
   * 投稿が記録・ルーティングされたら resolve し、次の SessionAgentError で reject する:
   * 401 `invalid_session_send_token`（不明なバインディング、またはトークン不一致）、400 `invalid_text`、
   * 409 `run_not_running`（そのセッションで今そのエージェントの run が実行されていない）。
   * 【補足】エージェント間連鎖（A が B を @メンション）の入口。呼び出し元は routes/session-agents.ts の send ルート。
   */
  async postFromAgent(
    sessionId: string,
    agentId: string,
    token: string,
    text: unknown,
  ): Promise<void> {
    this.assertRunning();
    const expected = this.sendTokens.get(this.sendKey(sessionId, agentId));
    // One answer for "no such binding" and "wrong token": the route is not
    // behind the daemon bearer.
    // 「バインディングが存在しない」と「トークン不一致」を同じ応答にする: このルートはデーモンの
    // Bearer 認証の内側にないため（【補足】区別するとバインディングの有無を外部から推測できてしまう）。
    if (!expected || !tokensMatch(expected, token)) {
      throw new SessionAgentError(
        401,
        'invalid_session_send_token',
        'Unknown agent binding or invalid session_send token.',
      );
    }
    if (
      typeof text !== 'string' ||
      isBlankAgentText(text) ||
      text.length > MAX_MENTION_TEXT_CHARS
    ) {
      throw new SessionAgentError(400, 'invalid_text', 'text is required.');
    }
    const live = [...this.live.values()].find(
      (candidate) =>
        candidate.sessionId === sessionId &&
        candidate.run.agentId === agentId &&
        !candidate.remote &&
        !candidate.abortReason &&
        isExecutingRun(candidate.run),
    );
    if (!live) {
      throw new SessionAgentError(
        409,
        'run_not_running',
        'The agent has no running turn in this session.',
      );
    }
    const state = await this.session(sessionId);
    live.frame.activityAt = this.now();
    await this.queueSessionSend(state, live, text);
  }

  /** Live frames of one chat session (what a reconnecting client renders). （チャットセッション 1 つ分のライブフレーム（再接続したクライアントが描画する内容）） */
  // 【補足】events.ts のハブはリプレイしないため、クライアントは SSE 接続時にまずこれを取得する。
  async snapshot(sessionId: string): Promise<SessionAgentRunFrame[]> {
    if (!isValidSessionAgentsSessionId(sessionId)) {
      throw new SessionAgentError(
        400,
        'invalid_session_id',
        'Invalid session id.',
      );
    }
    await this.recovered;
    const frames = [...this.live.values()]
      .filter((live) => live.sessionId === sessionId)
      .map((live) => this.buildFrame(live));
    // Finished runs whose record is still pending, and retryable ones.
    // 終了したがレコードがまだ保留中の run と、再試行可能な run も含める。
    for (const settled of this.settled.values()) {
      if (settled.sessionId === sessionId) frames.push({ ...settled.frame });
    }
    return frames;
  }

  /**
   * Every live (queued or executing) run across all chat sessions. Read-only:
   * the roster view reports agent status and runtime load from it, and roster
   * changes that would strand a run (retire, move) refuse on it. Waits for
   * startup recovery, so a run recovered from disk is never missed.
   *
   * 日本語
   * 全チャットセッションにわたる生存中（待機中または実行中）の run すべて。読み取り専用:
   * ロスター画面はここからエージェントの状態とランタイム負荷を表示し、run を宙に浮かせてしまうロスター変更
   * （引退、移動）はこれを見て拒否する。起動時リカバリーを待つので、ディスクから復元した run を見落とさない。
   */
  async liveRuns(): Promise<SessionAgentLiveRunSummary[]> {
    await this.recovered;
    return [...this.live.values()].map((live) => ({
      sessionId: live.sessionId,
      runId: live.run.id,
      agentId: live.run.agentId,
      status: live.run.status,
      ...(live.remote ? { hostId: live.remote.hostId } : {}),
    }));
  }

  /**
   * Resolves once startup recovery has adopted the runs a previous daemon
   * left. Host routes await it before `renewLease` / `acceptHostEvents` /
   * `completeHostTurn`, so a Host whose run is being re-adopted is not
   * told `unknown_run` in that window.
   *
   * 日本語
   * 前のデーモンが残した run を起動時リカバリーが引き継いだ時点で resolve する。Host 向けルートは
   * `renewLease` / `acceptHostEvents` / `completeHostTurn` の前にこれを await するので、
   * run を再引き継ぎ中の Host がその隙間で `unknown_run` と告げられることはない。
   */
  ready(): Promise<void> {
    return this.recovered;
  }

  /**
   * Stops this daemon's executing local runs and the timers. A stopped run
   * ends `failed` with the error for `reason` ("daemon restarted" for a
   * shutdown; see {@link SESSION_AGENT_STOPPED_ERRORS}), writes no record
   * (the bridge is going away, or the workspace is off limits) and is saved
   * `recorded: false`, so the next orchestrator for this workspace offers it
   * for retry; queued local runs stay queued on disk and are offered the
   * same way (see adopt). Remote runs are left on disk as they are (queued,
   * or executing under their lease with the last accepted sequence), so the
   * next orchestrator (after a restart, or a replaced bridge) re-adopts them
   * and their Host carries on. Idempotent: a later call's reason is ignored.
   *
   * 日本語
   * このデーモンで実行中のローカル run とタイマーを停止する。停止された run は `reason` に対応する
   * エラー（shutdown なら "daemon restarted"。{@link SESSION_AGENT_STOPPED_ERRORS} 参照）で `failed`
   * として終わり、レコードは書かず（ブリッジが消えようとしている、またはワークスペースが立ち入り禁止）、
   * `recorded: false` で保存される。そのため、このワークスペースの次のオーケストレーターが再試行対象として
   * 提示する。待機中のローカル run はディスク上で待機中のまま残り、同様に提示される（adopt 参照）。
   * リモート run はディスク上にそのまま残す（待機中、またはリースの下で最終受理シーケンス付きで実行中）ので、
   * 次のオーケストレーター（再起動後、またはブリッジ置き換え後）が再び引き継ぎ、Host は作業を続けられる。
   * 冪等: 2 回目以降の呼び出しの reason は無視される。
   *
   * 【補足】abort() で各ローカル run の実行（アダプター）を中断させ、保留中の権限要求は reject して
   * 待ち状態を解く。その後、未保存の状態（dirty）を書き出す。
   */
  async dispose(reason: SessionAgentStopReason = 'shutdown'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.stoppedError = SESSION_AGENT_STOPPED_ERRORS[reason];
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const settled of this.settled.values()) {
      if (settled.timer) clearTimeout(settled.timer);
    }
    // `stopped` already keeps queued runs from starting.
    // `stopped` フラグにより、待機中の run は既に開始されなくなっている。
    for (const live of this.live.values()) {
      if (
        live.remote ||
        live.author.runtimeId !== LOCAL_SESSION_AGENT_RUNTIME_ID ||
        !isExecutingRun(live.run)
      ) {
        continue;
      }
      live.abortReason = 'shutdown';
      for (const pending of live.pendingPermissions.values()) {
        pending.reject(new Error('daemon stopping'));
      }
      live.pendingPermissions.clear();
      live.controller?.abort();
    }
    for (const state of this.dirty) await this.persist(state).catch(() => {});
    this.dirty.clear();
  }

  /* ---------------------------------------------------------------------- */
  /* Remote queue (Host protocol v2). HTTP wiring lives elsewhere.           */
  /* ---------------------------------------------------------------------- */
  // リモートキュー（Host プロトコル v2）。HTTP との結線は別の場所（routes/agent-hosts.ts）にある。

  /**
   * Hands the next eligible queued turn to `hostId`, which offers `programs`.
   * The assignment carries a lease the Host must renew (events and
   * `renewLease` both renew it) before it expires.
   *
   * 日本語
   * `programs` を提供する `hostId` に、次に実行可能な待機中ターンを渡す。割り当てにはリースが付き、
   * Host は期限切れ前にそれを更新しなければならない（イベント送信と `renewLease` のどちらでも更新される）。
   *
   * 【補足】処理の流れ:
   * 1. 全セッションの待機中 run を古い順に走査し、この Host に割り当て可能な managed-host エージェントの
   *    ものを探す（同時実行数上限・提供プログラム・キュー先頭であることを確認）。
   * 2. await の後で状況が変わり得るので再確認し、同期的に `running` へ遷移させて「確保（claim）」する。
   * 3. リース（leaseId, attempt, 期限）を発行し、ペルソナ・会話差分からプロンプトを組み立てる。
   * 4. 永続化してフレームを発行し、HostTurnAssignment を返す。失敗時は run を failed で終える。
   * 呼び出し元: routes/agent-hosts.ts の Host 向け pickup ルート（ロングポーリング）。
   */
  async pickupForHost(
    hostId: string,
    programs: readonly SessionAgentProgram[],
  ): Promise<HostTurnAssignment | undefined> {
    if (this.stopped) return undefined;
    await this.recovered;
    const roster = await this.readAgents(this.workspaceCwd);
    // Oldest first across chat sessions, like local runs.
    // ローカル run と同様、チャットセッションをまたいで古い順に処理する。
    const queued = [...this.live.values()]
      .filter((live) => live.run.status === 'queued')
      .sort((a, b) => a.run.createdAt - b.run.createdAt);
    for (const live of queued) {
      const { run } = live;
      if (run.status !== 'queued') continue;
      const agent = roster.find((candidate) => candidate.id === run.agentId);
      if (
        !agent ||
        !isAgentAddressable(agent) ||
        agent.execution?.mode !== 'managed-host' ||
        !agent.execution.hostIds.includes(hostId)
      ) {
        continue;
      }
      live.maxConcurrent = maxConcurrentRunsFor(agent);
      if (this.executingCount(agent.id) >= live.maxConcurrent) continue;
      const program = programForAgent(agent, programs);
      if (!program) continue;
      const state = await this.session(live.sessionId);
      if (run.status !== 'queued') continue;
      if (nextRunnable(state.file.runs, agent.id)?.id !== run.id) continue;
      // Re-checked after the await: a concurrent pickup may have started one.
      // await の後で再確認する: 並行する別の pickup が既に 1 つ開始したかもしれないため。
      if (this.executingCount(agent.id) >= live.maxConcurrent) continue;

      // Claim synchronously: a concurrent pickup sees `running` and skips.
      // 同期的に確保する: 並行する pickup は `running` を見てスキップする
      // （【補足】JS はシングルスレッドなので、await を挟まない区間は他の処理に割り込まれない）。
      const now = this.now();
      run.status = 'running';
      run.attempts += 1;
      run.startedAt = now;
      delete run.error;
      const lease: NonNullable<SessionAgentRun['lease']> = {
        hostId,
        leaseId: randomUUID(),
        attempt: run.attempts,
        expiresAt: now + this.leaseMs,
        lastSequence: 0,
      };
      run.lease = lease;
      live.author = authorFor(agent, hostId, program);
      live.remote = { hostId, program, decisions: [] };
      live.frame.activityAt = now;
      this.republishQueued(agent.id);
      try {
        const persona = await resolveTurnPersona(agent, program, (name) =>
          this.loadDefinition(this.workspaceCwd, name),
        );
        const binding = state.file.bindings[agent.id] ?? { agentId: agent.id };
        const records = await this.loadRecords(live.sessionId);
        const squad = await this.squadBriefingFor(live, roster);
        // A native session lives on one runtime. On a different Host the
        // agent starts a fresh one that has seen nothing, so it gets the
        // conversation from the start (bounded by the budget), not the delta
        // after the old runtime's cursor.
        // ネイティブセッションは 1 つのランタイム上にしか存在しない。別の Host ではエージェントは何も
        // 見ていない新しいセッションを始めるので、旧ランタイムのカーソル以降の差分ではなく、
        // 会話を最初から（予算の範囲内で）渡す。
        const sameRuntime =
          binding.runtimeId === hostId &&
          canReuseNativeSession(binding, hostId, program);
        // A native session lives on one runtime; resume only there.
        // ネイティブセッションは 1 つのランタイム上にしかないので、再開（resume）はそこでのみ行う。
        const nativeSessionId = sameRuntime
          ? binding.nativeSessionId
          : undefined;
        const readThroughRecordId = sameRuntime
          ? binding.readThroughRecordId
          : undefined;
        const inputOptions: Omit<
          BuildAgentInputOptions,
          'readThroughRecordId'
        > = {
          records,
          trigger: {
            agentId: agent.id,
            agentName: agent.name,
            recordIds: run.triggerRecordIds,
          },
          budgetChars: AGENT_INPUT_CHAR_BUDGET,
          pendingMessages: this.pendingFor(live.sessionId, agent.id, records),
          ...(squad ? { squad } : {}),
        };
        const input = buildAgentInput({ ...inputOptions, readThroughRecordId });
        live.lastRecordId = input.lastRecordId;
        // A resume the Host's program refuses starts a fresh native session,
        // which must get the conversation from the start in this same turn.
        // Host 側のプログラムが再開を拒否すると新しいネイティブセッションが始まり、それにはこの同じターンで
        // 会話を最初から渡さなければならない（【補足】そのため差分プロンプトとは別に freshPrompt も用意して渡す）。
        const freshPrompt =
          nativeSessionId && readThroughRecordId !== undefined
            ? buildAgentInput(inputOptions).prompt
            : undefined;
        live.offeredFreshPrompt = freshPrompt !== undefined;
        await this.persist(state);
        this.publish(live);
        return {
          protocol: HOST_PROTOCOL_VERSION,
          sessionId: live.sessionId,
          runId: run.id,
          attempt: lease.attempt,
          leaseId: lease.leaseId,
          // Renewals before this returns are not reflected; fine for a lease
          // this fresh.
          // これが返る前の更新は反映されないが、発行直後のリースなので問題ない。
          leaseExpiresAt: lease.expiresAt,
          // The linked definition (`agentType`) is resolved here: the Host
          // does not have this workspace's definitions.
          // リンクされた定義（`agentType`）はここで解決する: Host はこのワークスペースの定義を持っていないため。
          agent: { ...this.authorOf(live), ...persona },
          program,
          prompt: input.prompt,
          ...(freshPrompt !== undefined ? { freshPrompt } : {}),
          ...(nativeSessionId ? { nativeSessionId } : {}),
        };
      } catch (error) {
        await this.finishRun(state, live, {
          status: 'failed',
          outputText: '',
          error: getErrorMessage(error),
        });
      }
    }
    return undefined;
  }

  /**
   * Extends a Host's lease on a run it is executing. Returns `{ok: true,
   * leaseExpiresAt}`; `{ok: false, reason: 'cancelled', cancelled: true}`
   * when the run was cancelled here (the Host aborts the turn and posts no
   * result); `{ok: false, reason: 'unknown_run' | 'lease_mismatch'}` when
   * the lease is stale (the Host drops the turn).
   *
   * 日本語
   * Host が実行中の run のリースを延長する。`{ok: true, leaseExpiresAt}` を返す。run がこちらで
   * 取り消されていれば `{ok: false, reason: 'cancelled', cancelled: true}`（Host はターンを中断し結果を
   * 投稿しない）。リースが古ければ `{ok: false, reason: 'unknown_run' | 'lease_mismatch'}`（Host はターンを破棄する）。
   * 【補足】検証は fence()（フェンシング: 古い attempt / leaseId からの要求を弾く仕組み）で行う。
   */
  renewLease(
    hostId: string,
    runId: string,
    attempt: number,
    leaseId: string,
  ): HostAck {
    const fenced = this.fence(hostId, runId, attempt, leaseId);
    if (!fenced.ok) return fenced;
    const lease = fenced.live.run.lease!;
    lease.expiresAt = this.now() + this.leaseMs;
    return { ok: true, leaseExpiresAt: lease.expiresAt };
  }

  /**
   * Gives back a pickup the Host never received (its pickup response was
   * lost): the run is queued again for any Host, and the next claim gets
   * attempt + 1. Fenced like {@link renewLease}; returns `{ok: true}` or
   * the same failures.
   *
   * 日本語
   * Host が受け取らなかった pickup を返却する（pickup のレスポンスが失われた場合）: run は任意の Host 向けに
   * 再び待機中になり、次の確保では attempt + 1 になる。{@link renewLease} と同様にフェンシングされ、
   * `{ok: true}` または同じ失敗を返す。
   */
  releaseHostAssignment(
    hostId: string,
    assignment: {
      sessionId: string;
      runId: string;
      attempt: number;
      leaseId: string;
    },
  ): HostAck {
    const fenced = this.fence(
      hostId,
      assignment.runId,
      assignment.attempt,
      assignment.leaseId,
      assignment.sessionId,
    );
    if (!fenced.ok) return fenced;
    const { live } = fenced;
    live.run.status = 'queued';
    delete live.run.lease;
    delete live.run.startedAt;
    delete live.remote;
    live.author = { ...live.author };
    delete live.author.runtimeId;
    // The Host never ran it: nothing it streamed belongs to the next attempt.
    // Host は実行していないので、ストリーミングされた内容は次の試行には属さない（クリアする）。
    delete live.frame.permission;
    delete live.frame.outputText;
    delete live.frame.thoughtText;
    delete live.frame.steps;
    live.steps.clear();
    const state = this.states.get(live.sessionId);
    // 【補足】`void` は「Promise を意図的に待たない（fire-and-forget）」ことを示す書き方（lint 対策も兼ねる）。
    if (state) void this.persist(state).catch(() => {});
    // Wakes other Hosts' pickups and refreshes queue positions.
    // 他の Host の pickup を起こし、待ち順位を更新する。
    this.publish(live);
    this.republishQueued(live.run.agentId);
    return { ok: true };
  }

  /**
   * Folds an ordered event batch from a Host, like a local turn's events.
   * Same returns as {@link renewLease}, plus `{ok: true, duplicate: true}`
   * for a batch at or below the last accepted sequence. The sequence is
   * persisted with the run (flushed by the sweep), so fencing survives a
   * daemon restart.
   *
   * 日本語
   * Host から届いた順序付きイベントバッチを、ローカルターンのイベントと同様に取り込む。
   * 戻り値は {@link renewLease} と同じで、加えて最終受理シーケンス以下のバッチには
   * `{ok: true, duplicate: true}` を返す。シーケンスは run と共に永続化される（sweep で書き出し）ので、
   * フェンシングはデーモン再起動を越えて有効。
   */
  acceptHostEvents(hostId: string, batch: HostTurnEventBatch): HostAck {
    const fenced = this.fence(
      hostId,
      batch.runId,
      batch.attempt,
      batch.leaseId,
      batch.sessionId,
    );
    if (!fenced.ok) return fenced;
    const { live } = fenced;
    const lease = live.run.lease!;
    if (batch.sequence <= (lease.lastSequence ?? 0)) {
      return { ok: true, duplicate: true };
    }
    // TODO(multi-agent): a gap in `sequence` is accepted as-is; a Host that
    // dropped a batch loses those deltas from the live frame only (the final
    // text comes with the result). Needs a real Host to decide on resend.
    // TODO(multi-agent): `sequence` の欠番はそのまま受け入れる。バッチを落とした Host は、その差分を
    // ライブフレームからのみ失う（最終テキストは結果と共に届く）。再送の要否は実際の Host で判断する必要がある。
    lease.lastSequence = batch.sequence;
    lease.expiresAt = this.now() + this.leaseMs;
    const state = this.states.get(live.sessionId);
    if (state) {
      this.dirty.add(state);
      for (const event of batch.events) this.applyEvent(state, live, event);
    }
    return { ok: true, leaseExpiresAt: lease.expiresAt };
  }

  /**
   * A Host finished a turn. Returns `{ok: true}`, or a failure as in
   * {@link renewLease} (a cancelled run's result is dropped).
   *
   * 日本語
   * Host がターンを終えた。`{ok: true}`、または {@link renewLease} と同様の失敗を返す
   * （取り消された run の結果は破棄される）。
   * 【補足】処理中の session_send（sendChain）を待ってから finishRun で終了処理（レコード書き込み等）を行う。
   */
  async completeHostTurn(
    hostId: string,
    result: HostTurnResult,
  ): Promise<HostAck> {
    const fenced = this.fence(
      hostId,
      result.runId,
      result.attempt,
      result.leaseId,
      result.sessionId,
    );
    if (!fenced.ok) return fenced;
    const state = await this.session(result.sessionId);
    await fenced.live.sendChain;
    await this.finishRun(state, fenced.live, {
      status: result.result.status,
      outputText: result.result.outputText,
      ...(result.result.error ? { error: result.result.error } : {}),
      ...(result.result.nativeSessionId
        ? { nativeSessionId: result.result.nativeSessionId }
        : {}),
      ...(result.result.totalTokens !== undefined
        ? { totalTokens: result.result.totalTokens }
        : {}),
      ...(result.result.resumeRejected ? { resumeRejected: true } : {}),
    });
    return { ok: true };
  }

  /**
   * Permission decisions waiting for `hostId`. Kept until the Host reports
   * `permission_resolved` (or the run ends), so a lost response is resent;
   * the Host must apply each (runId, attempt, requestId) once.
   *
   * 日本語
   * `hostId` を待っている権限判断の一覧。Host が `permission_resolved` を報告する（または run が終わる）まで
   * 保持するので、失われた応答は再送される。Host は各 (runId, attempt, requestId) を 1 回だけ適用しなければならない。
   */
  decisionsForHost(hostId: string): HostPermissionDecision[] {
    const decisions: HostPermissionDecision[] = [];
    for (const live of this.live.values()) {
      if (live.remote?.hostId !== hostId) continue;
      decisions.push(...live.remote.decisions);
    }
    return decisions;
  }

  /**
   * Ends the runs a removed Agent Host leaves stranded: the ones it was
   * running, and queued runs of agents it was the only Host for (now
   * local, so no Host picks them up and no local slot starts them). Each
   * ends `offline`, offered to the owner for a retry. Returns how many.
   *
   * 日本語
   * 削除された Agent Host が取り残す run を終わらせる: その Host が実行中だった run と、その Host が
   * 唯一の Host だったエージェントの待機中 run（エージェントはローカル扱いになったので、どの Host も拾わず、
   * ローカルの枠も開始しない）。それぞれ `offline` で終わり、所有者に再試行対象として提示される。終了させた件数を返す。
   */
  async endRunsForRemovedHost(
    hostId: string,
    agentsMadeLocal: readonly string[],
  ): Promise<number> {
    await this.recovered;
    const madeLocal = new Set(agentsMadeLocal);
    const stranded = [...this.live.values()].filter(
      (live) =>
        live.remote?.hostId === hostId ||
        (live.run.status === 'queued' && madeLocal.has(live.run.agentId)),
    );
    for (const live of stranded) {
      const state = await this.session(live.sessionId);
      await this.finishRun(state, live, {
        status: 'offline',
        outputText: live.frame.outputText ?? '',
        error: SESSION_AGENT_HOST_REMOVED_ERROR,
        // A queued run never started a turn: charging it the unreported-turn
        // fallback would burn the session's agent chain budget for nothing
        // (cancelLive skips finishRun for queued runs for the same reason).
        // Zero is not nullish, so it overrides the `?? UNREPORTED_TURN_TOKENS`
        // default and lands as `totalTokens: 0` on the run and record.
        // 待機中の run はターンを開始していない: 「未報告ターン」の代替値を課すと、セッションの
        // エージェント連鎖予算を無駄に消費してしまう（cancelLive が待機中 run で finishRun を省くのも同じ理由）。
        // 0 は nullish ではないので `?? UNREPORTED_TURN_TOKENS` の既定値を上書きし、run とレコードに
        // `totalTokens: 0` として記録される。
        ...(live.run.status === 'queued' ? { totalTokens: 0 } : {}),
      });
    }
    return stranded.length;
  }

  /**
   * Periodic work: lease expiry for remote runs, stall watchdog for local
   * ones. Public so tests (and a shutdown path) can drive it.
   *
   * 日本語
   * 定期処理: リモート run のリース期限切れ判定と、ローカル run のストール監視（watchdog）。
   * テスト（とシャットダウン経路）から駆動できるよう public にしている。
   *
   * 【補足】SWEEP_INTERVAL_MS（5 秒）ごとに setInterval から呼ばれる。手順:
   * 1. 未保存状態（dirty）を書き出す。 2. 期限切れの cancelledLeases を掃除する。
   * 3. リース切れのリモート run を `offline` で終了。 4. 権限待ちでないローカル run が
   *    stallTimeoutMs 以上無活動なら abort（abortReason = 'stalled'）。
   */
  sweep(): void {
    const now = this.now();
    for (const state of this.dirty) void this.persist(state).catch(() => {});
    this.dirty.clear();
    for (const [runId, cancelled] of [...this.cancelledLeases]) {
      if (now - cancelled.at > CANCELLED_LEASE_TTL_MS) {
        this.cancelledLeases.delete(runId);
      }
    }
    for (const live of [...this.live.values()]) {
      if (!isExecutingRun(live.run)) continue;
      if (live.remote) {
        const lease = live.run.lease;
        if (lease && lease.expiresAt < now) {
          void this.session(live.sessionId).then((state) =>
            this.finishRun(state, live, {
              status: 'offline',
              outputText: live.frame.outputText ?? '',
              error: SESSION_AGENT_OFFLINE_ERROR,
            }),
          );
        }
        continue;
      }
      // Paused while a person is deciding a permission.
      // 人が権限を判断している間は（ストール判定を）一時停止する。
      if (live.frame.permission) continue;
      if (now - live.frame.activityAt >= this.stallTimeoutMs) {
        live.abortReason = 'stalled';
        live.controller?.abort();
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Internals                                                              */
  /* ---------------------------------------------------------------------- */
  // 内部実装（private メソッド群）

  // 【補足】dispose 後の新規操作を 503 で拒否する。
  private assertRunning(): void {
    if (this.stopped) {
      throw new SessionAgentError(
        503,
        'orchestrator_stopped',
        'Session agents are stopping in this workspace.',
      );
    }
  }

  // 【補足】セッション状態を取得する（なければディスクから読み込み adopt する）。Promise 自体を
  // sessions に入れるので、同時呼び出しでも同じ状態オブジェクトが共有される。起動時リカバリーの完了を待ってから読む。
  private session(sessionId: string): Promise<SessionState> {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = this.recovered.then(async () => {
        // Recovery may have adopted this session after this call began;
        // one in-memory state per session, always.
        // この呼び出しの開始後にリカバリーがこのセッションを引き継いだかもしれない。
        // セッションごとのメモリ上の状態は常に 1 つだけにする。
        const recovered = this.startupStates.get(sessionId);
        if (recovered) return recovered;
        const file = await readSessionAgents(this.workspaceCwd, sessionId);
        return this.adopt(file, undefined);
      });
      this.sessions.set(sessionId, state);
      // A failed read must not poison the session for the daemon's life.
      // 読み込みの失敗が、デーモンが動いている間ずっとそのセッションを使えなくしてはならない
      // （【補足】reject された Promise をキャッシュから消し、次回再読み込みさせる）。
      state.catch(() => {
        if (this.sessions.get(sessionId) === state) {
          this.sessions.delete(sessionId);
        }
      });
    }
    return state;
  }

  /**
   * Takes a file read from disk into memory. Live runs on disk at this point
   * belong to a previous daemon (one daemon per workspace). With `roster`
   * (startup recovery): queued runs of managed-host agents stay queued for
   * pickup, and a remote run executing under a lease (`running`) is
   * re-adopted with that lease (renewed for one period) and its last
   * accepted sequence. Every other live run is `failed` with "daemon
   * restarted" and offered for {@link retry} (`retryable` in the snapshot);
   * a leased one is also fenced as cancelled, so its Host aborts. A remote
   * run that was `awaiting_approval` is in that last group: the prompt it
   * waits on was in memory only.
   *
   * 日本語
   * ディスクから読んだファイルをメモリに取り込む。この時点でディスク上にある生存中の run は前のデーモンの
   * もの（ワークスペースごとにデーモンは 1 つ）。`roster` あり（起動時リカバリー）の場合: managed-host
   * エージェントの待機中 run は pickup 用に待機中のまま、リースの下で実行中（`running`）のリモート run は
   * そのリース（1 期間分更新）と最終受理シーケンスごと再び引き継ぐ。それ以外の生存中 run はすべて
   * "daemon restarted" で `failed` とし、{@link retry} の対象として提示する（スナップショット上で `retryable`）。
   * リース付きのものは取り消し済みとしてもフェンシングし、その Host に中断させる。`awaiting_approval` だった
   * リモート run も最後のグループに入る: 待っていた権限プロンプトはメモリ上にしかなかったため。
   */
  private adopt(
    file: SessionAgentsFile,
    roster: readonly WorkspaceAgent[] | undefined,
  ): SessionState {
    const state: SessionState = {
      sessionId: file.sessionId,
      file,
      writeChain: Promise.resolve(),
    };
    this.states.set(file.sessionId, state);
    const now = this.now();
    let changed = false;
    const authorOf = (run: SessionAgentRun): SessionAgentAuthor => {
      const agent = roster?.find((candidate) => candidate.id === run.agentId);
      return agent
        ? authorFor(
            agent,
            agent.execution?.mode === 'managed-host'
              ? undefined
              : LOCAL_SESSION_AGENT_RUNTIME_ID,
            programForAgent(agent),
          )
        : { agentId: run.agentId, name: run.agentId };
    };
    for (const run of file.runs) {
      if (isTerminalSessionAgentRunStatus(run.status)) {
        // A run cancelled while a Host ran it keeps its lease (finishRun).
        // Host の実行中に取り消された run はリースを保持している（finishRun 参照）。
        if (
          run.status === 'cancelled' &&
          run.lease &&
          now - (run.endedAt ?? run.createdAt) <= CANCELLED_LEASE_TTL_MS
        ) {
          this.rememberCancelledLease(file.sessionId, run);
        }
        if (run.recorded === false && !this.settled.has(run.id)) {
          if (this.adoptUnrecorded(file, run, authorOf(run), now)) {
            changed = true;
          }
        }
        continue;
      }
      if (this.live.has(run.id)) continue;
      const agent = roster?.find((candidate) => candidate.id === run.agentId);
      const remoteAgent =
        agent !== undefined && agent.execution?.mode === 'managed-host';
      if (run.status === 'queued' && remoteAgent) {
        this.live.set(run.id, this.newLive(file.sessionId, run, agent));
        continue;
      }
      if (run.status === 'running' && run.lease && remoteAgent) {
        const live = this.newLive(file.sessionId, run, agent);
        const program = programForAgent(agent) ?? 'qwen';
        live.author = authorFor(agent, run.lease.hostId, program);
        live.remote = { hostId: run.lease.hostId, program, decisions: [] };
        run.lease.expiresAt = now + this.leaseMs;
        this.live.set(run.id, live);
        changed = true;
        continue;
      }
      if (run.lease) this.rememberCancelledLease(file.sessionId, run);
      run.status = 'failed';
      run.error = SESSION_AGENT_RESTARTED_ERROR;
      run.endedAt = now;
      // No record: a further restart still offers it (see adoptUnrecorded).
      // レコードなし: さらに再起動しても引き続き再試行対象として提示される（adoptUnrecorded 参照）。
      run.recorded = false;
      delete run.lease;
      changed = true;
      this.addSettled(run.id, {
        sessionId: file.sessionId,
        frame: {
          type: 'run',
          sessionId: file.sessionId,
          runId: run.id,
          author: authorOf(run),
          status: 'failed',
          error: SESSION_AGENT_RESTARTED_ERROR,
          activityAt: now,
          recorded: false,
          retryable: true,
        },
      });
    }
    this.restorePendingWakes(state, roster);
    // Member runs that died with the previous daemon wake no leader.
    // 前のデーモンと共に消えたメンバー run はリーダーを起こさない。
    if (this.settleEngagements(state)) changed = true;
    if (changed) void this.persist(state).catch(() => {});
    return state;
  }

  /**
   * A run a previous daemon finished whose record is not known to have
   * landed (`recorded: false`): offered for retry (`retryable`), while the
   * transcript is checked for the record. A cancelled or already retried
   * one is let go. Returns whether `run` changed.
   *
   * 日本語
   * 前のデーモンが終わらせたが、レコードが書き込まれたか分からない run（`recorded: false`）:
   * トランスクリプトでレコードを確認しつつ、再試行対象（`retryable`）として提示する。取り消し済み、または
   * 既に再試行済みのものは手放す。`run` を変更したかどうかを返す。
   */
  private adoptUnrecorded(
    file: SessionAgentsFile,
    run: SessionAgentRun,
    author: SessionAgentAuthor,
    now: number,
  ): boolean {
    if (
      run.status === 'cancelled' ||
      file.runs.some((candidate) => candidate.retryOf === run.id)
    ) {
      delete run.recorded;
      return true;
    }
    // A run a restart (or any dispose) failed, or one that went offline,
    // never wrote a record: there is nothing to look for.
    // 再起動（や任意の dispose）で failed になった run や、offline になった run はレコードを書いていない:
    // 探すものがない。
    const wroteRecord =
      run.status !== 'offline' &&
      !Object.values(SESSION_AGENT_STOPPED_ERRORS).includes(run.error ?? '');
    this.addSettled(run.id, {
      sessionId: file.sessionId,
      frame: {
        type: 'run',
        sessionId: file.sessionId,
        runId: run.id,
        author,
        status: run.status,
        error: run.error ?? SESSION_AGENT_REPLY_NOT_RECORDED_ERROR,
        ...(run.totalTokens !== undefined
          ? { totalTokens: run.totalTokens }
          : {}),
        activityAt: run.endedAt ?? now,
        recorded: false,
        retryable: true,
      },
      ...(wroteRecord ? { recovered: true as const } : {}),
    });
    if (wroteRecord) this.watchRecord(run.id);
    return false;
  }

  /**
   * Member replies that owed their squad leader a wake when the previous
   * daemon stopped (`pendingWakeRunIds`, saved by settleEngagements). Each
   * one's run is watched for its record again (see adoptUnrecorded), which
   * wakes the leader with the record once it is found in the transcript, or
   * with the reply carried as a post once the watcher gives up (see
   * watchRecord). An entry whose run is gone, let go (cancelled, retried) or
   * not watched, or whose leader is unavailable, wakes no one; the
   * engagement then ends as usual. Needs the roster (startup recovery).
   *
   * 日本語
   * 前のデーモン停止時に、スクワッドリーダーを起こす義務を負っていたメンバー返信（`pendingWakeRunIds`、
   * settleEngagements が保存）。それぞれの run のレコードを再び監視し（adoptUnrecorded 参照）、
   * トランスクリプトでレコードが見つかればそのレコードでリーダーを起こし、監視をあきらめたら返信を投稿として
   * 持たせて起こす（watchRecord 参照）。run が消えた・手放された（取り消し・再試行）・監視されていない、
   * またはリーダーが利用不可のエントリは誰も起こさず、エンゲージメントは通常どおり終わる。
   * ロスターが必要（起動時リカバリー時のみ）。
   */
  private restorePendingWakes(
    state: SessionState,
    roster: readonly WorkspaceAgent[] | undefined,
  ): void {
    if (!roster) return;
    for (const [squadId, engagement] of Object.entries(
      state.file.squads ?? {},
    )) {
      if (!engagement.active || !engagement.pendingWakeRunIds) continue;
      const leader = roster.find(
        (agent) => agent.id === engagement.leaderAgentId,
      );
      if (!leader || !isAgentAddressable(leader)) {
        writeStderrLine(
          `qwen serve: squad ${squadId} in session ${state.sessionId} lost its leader across a restart; its pending wake was dropped.`,
        );
        continue;
      }
      for (const runId of engagement.pendingWakeRunIds) {
        const settled = this.settled.get(runId);
        const run = state.file.runs.find((candidate) => candidate.id === runId);
        if (!run || !settled?.recovered) continue;
        if (settled.sessionId !== state.sessionId) continue;
        const wakes = (settled.wakes ??= []);
        if (wakes.some((wake) => wake.squadId === squadId)) continue;
        wakes.push({
          squadId,
          leader,
          chainDepth: nextChainDepth({
            kind: 'agent',
            chainDepth: run.chainDepth,
          }),
        });
      }
    }
  }

  // 【補足】起動時リカバリー。ディスク上の全セッションのバインディングファイルを読み、引き継ぐべき run
  // （生存中、Host に取り消しを伝える必要がある run、レコード保留の run）を持つものだけ adopt する。
  // ロスターは必要になった時点で 1 回だけ読む（`??=`）。コンストラクターから呼ばれ、結果は this.recovered。
  private async recoverOnStartup(): Promise<void> {
    const ids = await listSessionAgentsSessionIds(this.workspaceCwd);
    if (ids.length === 0) return;
    let roster: WorkspaceAgent[] | undefined;
    for (const sessionId of ids) {
      let file: SessionAgentsFile;
      try {
        file = await readSessionAgents(this.workspaceCwd, sessionId);
      } catch (error) {
        writeStderrLine(
          `qwen serve: skipping unreadable session agents file for ${sessionId}: ${getErrorMessage(error)}`,
        );
        continue;
      }
      // Nothing to adopt: no live run, no remote run cancelled while its
      // Host ran it (whose Host must still be told), and no finished run
      // whose record is pending (offered for retry).
      // 引き継ぐものがない: 生存中の run がなく、Host 実行中に取り消されたリモート run（その Host にまだ
      // 伝える必要がある）もなく、レコード保留のまま終わった run（再試行対象として提示）もない。
      if (
        file.runs.every(
          (run) =>
            isTerminalSessionAgentRunStatus(run.status) &&
            !(run.status === 'cancelled' && run.lease) &&
            run.recorded !== false,
        )
      ) {
        continue;
      }
      roster ??= await this.readAgents(this.workspaceCwd);
      const state = this.adopt(file, roster);
      this.startupStates.set(sessionId, state);
      if (!this.sessions.has(sessionId)) {
        this.sessions.set(sessionId, Promise.resolve(state));
      }
    }
  }

  // 【補足】run から LiveRun（メモリ上の付随状態）を初期化する。managed-host エージェントは
  // 実行 Host が決まるまで runtimeId を持たない。
  private newLive(
    sessionId: string,
    run: SessionAgentRun,
    agent: WorkspaceAgent,
  ): LiveRun {
    const maxConcurrent = maxConcurrentRunsFor(agent);
    const author = authorFor(
      agent,
      agent.execution?.mode === 'managed-host'
        ? undefined
        : LOCAL_SESSION_AGENT_RUNTIME_ID,
      programForAgent(agent),
    );
    return {
      sessionId,
      run,
      author,
      maxConcurrent,
      frame: {
        type: 'run',
        sessionId,
        runId: run.id,
        author,
        status: run.status,
        activityAt: this.now(),
      },
      steps: new Map(),
      pendingPermissions: new Map(),
      voterContexts: new Map(),
      sendCount: 0,
      sendChain: Promise.resolve(),
    };
  }

  /**
   * Queues (or coalesces) a run of `agent`. `squadId` runs it as that
   * squad's leader; without one, a leader whose squad engagement is active
   * in this session runs in squad mode anyway (a person or agent addressing
   * the leader mid-engagement).
   *
   * 日本語
   * `agent` の run をキューに入れる（またはまとめる）。`squadId` があればそのスクワッドのリーダーとして
   * 実行する。なくても、このセッションでスクワッドのエンゲージメントが有効なリーダーはスクワッドモードで
   * 実行される（エンゲージメント中に人やエージェントがリーダーに話しかけた場合）。
   * 【補足】キュー規則は run-queue.ts の enqueueTrigger に委ね、ここでは LiveRun の生成とフレーム発行を行う。
   * 新しい run の ID は `sr_<uuid>` 形式。
   */
  private enqueue(
    state: SessionState,
    agent: WorkspaceAgent,
    recordId: string,
    chainDepth: number,
    squadId?: string,
  ): SessionAgentRunSummary {
    const squad = squadId ?? this.activeSquadLedBy(state, agent.id);
    const outcome = enqueueTrigger(state.file.runs, {
      agentId: agent.id,
      recordId,
      chainDepth,
      now: this.now(),
      newRunId: () => `sr_${randomUUID()}`,
      ...(squad ? { squadId: squad } : {}),
    });
    let live = this.live.get(outcome.run.id);
    if (!live) {
      live = this.newLive(state.sessionId, outcome.run, agent);
      this.live.set(outcome.run.id, live);
    }
    this.publish(live);
    return {
      runId: outcome.run.id,
      agentId: agent.id,
      status: outcome.run.status,
    };
  }

  /** Executing runs of `agentId` in every chat session, local or remote. （全チャットセッションにおける `agentId` の実行中 run 数（ローカル・リモートとも）） */
  private executingCount(agentId: string): number {
    let count = 0;
    for (const live of this.live.values()) {
      if (live.run.agentId === agentId && isExecutingRun(live.run)) count += 1;
    }
    return count;
  }

  /**
   * Starts queued LOCAL runs of `agentId`, oldest first across chat
   * sessions, while it is under its `maxConcurrentRuns` and each run is
   * next in its own session. Remote runs wait for a Host's pickup. Then
   * republishes the agent's queued frames (their positions moved).
   *
   * 日本語
   * `agentId` の待機中「ローカル」run を、チャットセッションをまたいで古い順に、`maxConcurrentRuns` 未満で
   * あり、かつ各 run がそのセッションで次の順番である限り開始する。リモート run は Host の pickup を待つ。
   * その後、エージェントの待機中フレームを再発行する（待ち順位が動いたため）。
   * 【補足】mention / retry / run 終了時などに呼ばれる「キューを進めるポンプ」。runLocal は await せずに
   * 起動し（fire-and-forget）、例外は標準エラーへ記録する。
   */
  private pumpAgent(agentId: string): void {
    if (this.stopped) return;
    const queued = [...this.live.values()]
      .filter(
        (live) =>
          live.run.agentId === agentId &&
          live.run.status === 'queued' &&
          live.author.runtimeId === LOCAL_SESSION_AGENT_RUNTIME_ID,
      )
      .sort((a, b) => a.run.createdAt - b.run.createdAt);
    for (const live of queued) {
      if (this.executingCount(agentId) >= live.maxConcurrent) break;
      const state = this.states.get(live.sessionId);
      if (!state) continue;
      if (nextRunnable(state.file.runs, agentId)?.id !== live.run.id) continue;
      // Claims the run synchronously (status `running`) before its first
      // await, so the count above sees it on the next iteration.
      // runLocal は最初の await より前に同期的に run を確保する（ステータス `running`）ので、
      // 次のループ反復では上のカウントにそれが反映される。
      void this.runLocal(state, live).catch((error) => {
        writeStderrLine(
          `qwen serve: session agent run ${live.run.id} crashed: ${getErrorMessage(error)}`,
        );
      });
    }
    this.republishQueued(agentId);
  }

  // 【補足】エージェントの待機中 run のフレームを再発行する（queuePosition の更新と、Host の pickup 起床のため）。
  private republishQueued(agentId: string): void {
    for (const live of this.live.values()) {
      if (live.run.agentId === agentId && live.run.status === 'queued') {
        this.publish(live);
      }
    }
  }

  // 【補足】ローカル run を 1 ターン実行する中心メソッド。手順:
  // 1. 同期的に `running` へ遷移し AbortController を用意（中断は stop / ストール / dispose から）。
  // 2. ロスターを再確認し、プログラム（qwen / claude / codex）とペルソナを決定。
  // 3. バインディング（ネイティブセッション ID・既読カーソル）から再開可否を判断し、会話差分プロンプトを組み立てる。
  // 4. バインディングを永続化してからアダプターの runTurn() を呼び、イベントは applyEvent()、
  //    権限要求は awaitPermission() で受ける。
  // 5. 例外・中断理由（abortReason）から最終結果（FinishOutcome）を決め、session_send の完了を待って finishRun()。
  private async runLocal(state: SessionState, live: LiveRun): Promise<void> {
    const { run } = live;
    // Claim synchronously so the one-executing-run rule holds.
    // 「実行中は 1 つ」のルールを守るため、同期的に確保する。
    run.status = 'running';
    run.startedAt = this.now();
    run.attempts += 1;
    delete run.error;
    const controller = new AbortController();
    live.controller = controller;
    live.frame.activityAt = this.now();
    this.publish(live);

    let outcome: FinishOutcome;
    try {
      const roster = await this.readAgents(this.workspaceCwd);
      const agent = roster.find((candidate) => candidate.id === run.agentId);
      if (!agent || !isAgentAddressable(agent)) {
        throw new Error('This agent is disabled or no longer exists.');
      }
      if (agent.execution?.mode === 'managed-host') {
        throw new Error('This agent now runs on a remote runtime.');
      }
      const program = programForAgent(agent)!;
      live.author = authorFor(agent, LOCAL_SESSION_AGENT_RUNTIME_ID, program);
      live.maxConcurrent = maxConcurrentRunsFor(agent);
      // The qwen ACP child resolves its persona itself (from the roster).
      // qwen の ACP 子プロセスはペルソナを自分で（ロスターから）解決する。
      const persona =
        program === 'qwen'
          ? {
              ...(agent.instructions
                ? { instructions: agent.instructions }
                : {}),
              ...(agent.model ? { model: agent.model } : {}),
            }
          : await resolveTurnPersona(agent, program, (name) =>
              this.loadDefinition(this.workspaceCwd, name),
            );
      const binding = state.file.bindings[agent.id] ?? { agentId: agent.id };
      const records = await this.loadRecords(state.sessionId);
      const squad = await this.squadBriefingFor(live, roster);
      // The agent's native session is reusable only on the runtime and with
      // the program that created it. After a move (remote -> local) or a
      // program change it starts fresh, so it gets the conversation from the
      // start (bounded by the budget), not the delta after the old cursor.
      // エージェントのネイティブセッションは、それを作ったランタイムとプログラムでのみ再利用できる。
      // 移動（リモート → ローカル）やプログラム変更の後は新規に始まるので、旧カーソル以降の差分ではなく、
      // 会話を最初から（予算の範囲内で）渡す。
      const sameNativeSession = canReuseNativeSession(
        binding,
        LOCAL_SESSION_AGENT_RUNTIME_ID,
        program,
      );
      const resumable =
        sameNativeSession &&
        binding.runtimeId === LOCAL_SESSION_AGENT_RUNTIME_ID
          ? binding.nativeSessionId
          : undefined;
      // Qwen's hidden session id is planned (deterministic per agent and
      // chat session) and must be on disk with the running run before the
      // session is created: the ACP child authorizes it from this file.
      // Qwen の隠しセッション ID は事前に決まっており（エージェントとチャットセッションごとに決定的）、
      // セッション作成前に、実行中 run と一緒にディスクへ書かれていなければならない:
      // ACP 子プロセスはこのファイルを見てそのセッションを許可するため。
      const nativeSessionId =
        program === 'qwen'
          ? sessionAgentNativeSessionId(agent.id, state.sessionId)
          : resumable;
      const readThroughRecordId = sameNativeSession
        ? binding.readThroughRecordId
        : undefined;
      const inputOptions: Omit<BuildAgentInputOptions, 'readThroughRecordId'> =
        {
          records,
          trigger: {
            agentId: agent.id,
            agentName: agent.name,
            recordIds: run.triggerRecordIds,
          },
          budgetChars: AGENT_INPUT_CHAR_BUDGET,
          pendingMessages: this.pendingFor(state.sessionId, agent.id, records),
          ...(squad ? { squad } : {}),
        };
      const input = buildAgentInput({ ...inputOptions, readThroughRecordId });
      live.lastRecordId = input.lastRecordId;
      // A resume the program refuses starts a fresh native session, which
      // must get the conversation from the start in this same turn.
      // プログラムが再開を拒否すると新しいネイティブセッションが始まり、それにはこの同じターンで
      // 会話を最初から渡さなければならない。
      const freshPrompt =
        nativeSessionId && readThroughRecordId !== undefined
          ? buildAgentInput(inputOptions).prompt
          : undefined;
      live.offeredFreshPrompt = freshPrompt !== undefined;
      state.file.bindings[agent.id] = {
        ...binding,
        agentId: agent.id,
        ...(nativeSessionId
          ? {
              nativeSessionId,
              runtimeId: LOCAL_SESSION_AGENT_RUNTIME_ID,
            }
          : {}),
      };
      await this.persist(state);
      if (controller.signal.aborted) throw new Error('cancelled');
      // A Claude / Codex process lives for one turn: its `session_send`
      // server gets a fresh token now. The hidden qwen session outlives the
      // turn, so the adapter rotates the token only when it (re)creates it.
      // Claude / Codex のプロセスは 1 ターンだけ生存するので、その `session_send` サーバーには今ここで新しい
      // トークンを発行する。qwen の隠しセッションはターンをまたいで生き続けるので、アダプターはセッションを
      // （再）作成するときだけトークンを入れ替える。
      const sessionSend: QwenSessionSendBinding = {
        isCurrent: () => this.sendTokenIsCurrent(state.sessionId, agent.id),
        rotate: () => this.rotateSendToken(state.sessionId, agent.id),
      };
      const sessionSendServer =
        program === 'qwen'
          ? undefined
          : this.rotateSendToken(state.sessionId, agent.id);
      const adapter = this.adapterFor(program, {
        workspaceCwd: this.workspaceCwd,
        bridge: this.bridge,
        agentId: agent.id,
        permissionVoteContext: (requestId) => live.voterContexts.get(requestId),
        sessionSend,
        ...(this.getWorktreeRoot
          ? { getWorktreeRoot: this.getWorktreeRoot }
          : {}),
      });
      const result = await adapter.runTurn({
        prompt: input.prompt,
        ...(freshPrompt !== undefined ? { freshPrompt } : {}),
        ...persona,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        cwd: this.workspaceCwd,
        ...(sessionSendServer ? { sessionSendServer } : {}),
        signal: controller.signal,
        onEvent: (event) => this.applyEvent(state, live, event),
        awaitPermission: (prompt) => this.awaitPermission(live, prompt),
      });
      outcome = {
        status: result.status,
        outputText: result.outputText,
        ...(result.error ? { error: result.error } : {}),
        ...(result.nativeSessionId
          ? { nativeSessionId: result.nativeSessionId }
          : {}),
        ...(result.totalTokens !== undefined
          ? { totalTokens: result.totalTokens }
          : {}),
        ...(result.resumeRejected ? { resumeRejected: true } : {}),
      };
    } catch (error) {
      outcome = {
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        outputText: live.frame.outputText ?? '',
        error: getErrorMessage(error),
      };
    }
    // 【補足】中断理由が分かっている場合は、アダプターの戻り値より中断理由を優先して最終状態を決める。
    if (live.abortReason === 'stalled') {
      outcome = {
        ...outcome,
        status: 'failed',
        error: SESSION_AGENT_STALLED_ERROR,
      };
    } else if (live.abortReason === 'cancelled') {
      outcome = { ...outcome, status: 'cancelled' };
      delete outcome.error;
    } else if (live.abortReason === 'shutdown') {
      outcome = {
        ...outcome,
        status: 'failed',
        error: this.stoppedError,
      };
    }
    await live.sendChain;
    await this.finishRun(state, live, outcome);
  }

  // 【補足】アダプターから権限要求を受けたときに返す Promise。人の回答（resolvePermission）で resolve、
  // 停止や dispose で reject される。既に中断済みなら即 reject する。
  private awaitPermission(
    live: LiveRun,
    prompt: SessionAgentPermissionPrompt,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (live.controller?.signal.aborted) {
        reject(new Error('cancelled'));
        return;
      }
      live.pendingPermissions.set(prompt.requestId, { resolve, reject });
    });
  }

  // 【補足】アダプター（ローカル）または Host（acceptHostEvents 経由）からのイベント 1 件を LiveRun と
  // フレームに反映し、フレームを発行する。イベント種別ごとの処理は下の switch を参照。
  private applyEvent(
    state: SessionState,
    live: LiveRun,
    event: AgentAdapterEvent,
  ): void {
    if (isTerminalSessionAgentRunStatus(live.run.status)) return;
    // Stopping: the turn is winding down. Nothing it still reports may
    // revive the run; a late permission request is refused by the adapter
    // (`awaitPermission` rejects) and never shown. Only its token count and
    // native session id are kept.
    // 停止中: ターンは収束に向かっている。まだ報告されてくる内容が run を復活させてはならない。
    // 遅れて来た権限要求はアダプター側で拒否され（`awaitPermission` が reject する）、表示されない。
    // 保持するのはトークン数とネイティブセッション ID だけ。
    if (
      live.abortReason &&
      event.type !== 'usage' &&
      event.type !== 'native_session'
    ) {
      return;
    }
    const frame = live.frame;
    frame.activityAt = this.now();
    switch (event.type) {
      case 'native_session':
        live.nativeSessionId = event.nativeSessionId;
        break;
      // 【補足】テキスト・思考の差分は連結し、上限を超えたら末尾側（最新）を残す（slice の負のインデックス）。
      case 'text_delta':
        frame.outputText = ((frame.outputText ?? '') + event.text).slice(
          -MAX_OUTPUT_CHARS,
        );
        break;
      case 'thought_delta':
        frame.thoughtText = ((frame.thoughtText ?? '') + event.text).slice(
          -MAX_THOUGHT_CHARS,
        );
        break;
      case 'step':
        live.steps.set(event.step.id, event.step);
        // Bounded: the oldest steps go first (an update keeps its place).
        // 件数に上限あり: 古いステップから捨てる（既存ステップの更新は元の位置を保つ。Map.set は既存キーの順序を変えない）。
        for (const id of live.steps.keys()) {
          if (live.steps.size <= MAX_RUN_STEPS) break;
          live.steps.delete(id);
        }
        frame.steps = [...live.steps.values()].slice(-MAX_FRAME_STEPS);
        break;
      case 'permission_request':
        frame.permission = event.prompt;
        live.run.status = 'awaiting_approval';
        void this.persist(state).catch(() => {});
        break;
      case 'permission_resolved':
        if (frame.permission?.requestId === event.requestId) {
          delete frame.permission;
          live.run.status = 'running';
          void this.persist(state).catch(() => {});
        }
        live.pendingPermissions.delete(event.requestId);
        live.voterContexts.delete(event.requestId);
        if (live.remote) {
          live.remote.decisions = live.remote.decisions.filter(
            (decision) => decision.requestId !== event.requestId,
          );
        }
        break;
      case 'usage':
        live.totalTokens = event.totalTokens;
        frame.totalTokens = event.totalTokens;
        break;
      case 'session_send':
        void this.queueSessionSend(state, live, event.text).catch(() => {});
        break;
      // 【補足】網羅性チェック: 全ケースを処理していれば event は never 型になる。イベント種別が増えて
      // case を追加し忘れると、ここでコンパイルエラーになる（Java の switch パターンマッチの網羅性検査に相当）。
      default: {
        const exhaustive: never = event;
        void exhaustive;
      }
    }
    this.publish(live);
  }

  /**
   * Chains one `session_send` post behind the run's earlier ones. The
   * returned promise reports this post's outcome; a failure is also shown on
   * the run frame.
   *
   * 日本語
   * `session_send` の投稿 1 件を、その run の先行する投稿の後ろに連結する。返す Promise はこの投稿の結果を
   * 報告し、失敗は run フレームにも表示される。
   * 【補足】sendChain 側は catch 済みの Promise にしておき、1 件の失敗で後続の投稿チェーンが止まらないようにしている。
   */
  private queueSessionSend(
    state: SessionState,
    live: LiveRun,
    text: string,
  ): Promise<void> {
    const done = live.sendChain.then(() =>
      this.handleSessionSend(state, live, text),
    );
    live.sendChain = done.catch((error) => {
      live.frame.error = getErrorMessage(error);
      this.publish(live);
    });
    return done;
  }

  /**
   * An agent posted into the chat session with `session_send`: recorded as
   * an `agent_mention` authored by that agent, then routed like a reply.
   *
   * 日本語
   * エージェントが `session_send` でチャットセッションに投稿した: そのエージェントを作者とする
   * `agent_mention` として記録し、返信と同様にルーティングする（宛先エージェントの run を起動する）。
   */
  private async handleSessionSend(
    state: SessionState,
    live: LiveRun,
    text: string,
  ): Promise<void> {
    if (isBlankAgentText(text)) return;
    // A Host relays a remote agent's post unchecked; the HTTP entry points
    // refuse the same text (see postFromAgent), and the record could not
    // hold it.
    // Host はリモートエージェントの投稿を検査せずに中継する。HTTP の入口は同じテキストを拒否するし
    // （postFromAgent 参照）、レコードもそれを保持できないので、ここでも長さを検査する。
    if (text.length > MAX_MENTION_TEXT_CHARS) {
      throw new SessionAgentError(
        400,
        'invalid_text',
        `A session_send post of ${text.length.toLocaleString('en-US')} characters was not posted: the limit is ${MAX_MENTION_TEXT_CHARS.toLocaleString('en-US')}.`,
      );
    }
    const roster = await this.readAgents(this.workspaceCwd);
    const targets = resolveMentionTargetsWithSquads(
      text,
      roster,
      await this.loadSquads(),
      live.run.agentId,
    );
    const squadTargets = this.agentSquadTargets(
      state,
      live.run.agentId,
      targets.squads,
      roster,
    );
    assertMentionFitsRecord(targets.agents.length, squadTargets.length);
    const squadError =
      targets.unavailableSquads.length > 0
        ? squadUnavailableError(targets.unavailableSquads)
        : undefined;
    // A handoff that reaches no one says why, so its author can tell.
    // 誰にも届かない引き継ぎ（handoff）には理由を付け、作者がそれと分かるようにする。
    const postError = joinErrors(
      squadError,
      targets.agents.length === 0 && squadTargets.length === 0
        ? unreachedAgentsError(targets.unavailable, targets.unknown)
        : undefined,
    );
    const squadMembers = await this.squadMembersFor(live);
    live.sendCount += 1;
    const recordKey = `send:${live.run.id}:${live.sendCount}`;
    let record: SessionExternalRecordResponse;
    try {
      record = await this.appendRecord(state.sessionId, {
        kind: 'agent_mention',
        recordKey,
        modelText: formatAgentMentionModelText(
          text,
          [
            ...targets.agents.map((agent) => agent.name),
            ...squadTargets.map(({ squad }) => squad.name),
          ],
          { authorName: live.author.name },
        ),
        payload: {
          displayText: text,
          mentionedAgentIds: targets.agents.map((agent) => agent.id),
          ...(squadTargets.length > 0
            ? { mentionedSquadIds: squadTargets.map(({ squad }) => squad.id) }
            : {}),
          author: live.author,
          ...(postError ? { error: postError } : {}),
        },
      });
    } catch (error) {
      throw recordWriteError(error);
    }
    if (postError) {
      live.frame.error = postError;
      this.publish(live);
    }
    const triggerId = triggerIdFor(record, recordKey);
    if (record.deferred) {
      this.addPendingPost({
        sessionId: state.sessionId,
        id: triggerId,
        kind: 'agent_mention',
        speaker: `${live.author.name} (agent)`,
        text,
        authorAgentId: live.run.agentId,
        createdAt: this.now(),
      });
    }
    const limitError = this.routeMentions(
      state,
      live,
      targets.agents,
      triggerId,
      squadMembers,
      squadTargets,
    );
    if (limitError) {
      live.frame.error = limitError;
      this.publish(live);
    }
  }

  /**
   * Starts follow-up runs for agents and squads an agent addressed. Returns
   * the chain limit error when the hop is refused, undefined otherwise.
   *
   * 日本語
   * エージェントが宛てたエージェントやスクワッドについて、後続の run を開始する。ホップ（連鎖の 1 段）が
   * 拒否された場合は連鎖上限（またはトークン予算）のエラー文を、そうでなければ undefined を返す。
   * 【補足】連鎖深さ（chainDepth）の上限とトークン予算の両方を確認してから enqueue し、永続化後に pumpAgent する。
   */
  private routeMentions(
    state: SessionState,
    author: LiveRun,
    agents: readonly WorkspaceAgent[],
    recordId: string,
    squadMembers?: ReadonlySet<string>,
    squads: readonly SquadTarget[] = [],
  ): string | undefined {
    if ((agents.length === 0 && squads.length === 0) || this.stopped) {
      return undefined;
    }
    const names = [
      ...agents.map((agent) => agent.name),
      ...squads.map(({ squad }) => squad.name),
    ];
    const depth = nextChainDepth({
      kind: 'agent',
      chainDepth: author.run.chainDepth,
    });
    const limit = normalizeAgentChainLimit(this.chainLimit());
    if (!isWithinChainLimit(depth, limit)) {
      return chainLimitError(limit, names);
    }
    const budget = normalizeAgentTokenBudget(this.tokenBudget());
    if (!isWithinTokenBudget(state.file.chainTokens ?? 0, budget)) {
      return tokenBudgetError(budget, names);
    }
    // Squads first, so a leader also named directly runs in squad mode.
    // スクワッドを先に処理する。リーダーが個別にも名指しされていた場合に、スクワッドモードで実行されるように。
    for (const { squad, leader } of squads) {
      this.startEngagement(state, squad, recordId);
      this.enqueue(state, leader, recordId, depth, squad.id);
    }
    for (const agent of agents) {
      const summary = this.enqueue(state, agent, recordId, depth);
      if (squadMembers?.has(agent.id)) {
        this.trackDelegation(state, author.run.squadId, summary.runId);
      }
    }
    void this.persist(state)
      .catch(() => {})
      .then(() => {
        for (const { leader } of squads) this.pumpAgent(leader.id);
        for (const agent of agents) this.pumpAgent(agent.id);
      });
    return undefined;
  }

  // 【補足】生存中の run を取り消す。状態により 3 通り:
  // - 待機中: 即座に cancelled にしてフレームを出し終了（レコードは書かない）。
  // - リモート実行中: 取り消し済みリースを記録し（以後 Host に cancelled と応答）、finishRun で終える。
  // - ローカル実行中: abortReason を設定して AbortController を abort。保留中の権限要求は reject。
  //   run の終了は、アダプターのターンが収束した後に runLocal → finishRun で行われる。
  private async cancelLive(state: SessionState, live: LiveRun): Promise<void> {
    const { run } = live;
    if (isTerminalSessionAgentRunStatus(run.status)) return;
    if (run.status === 'queued') {
      // Never started: nothing to write into the transcript, so the final
      // frame carries no `recorded` (contract: the client drops the card).
      // 開始していない: トランスクリプトに書くものがないので、最終フレームは `recorded` を持たない
      // （契約上、クライアントはそのカードを消す）。
      run.status = 'cancelled';
      run.endedAt = this.now();
      this.live.delete(run.id);
      this.releaseOutstanding(state, run.id);
      this.settleEngagements(state);
      this.publish(live);
      this.hub.forgetRun(state.sessionId, run.id);
      this.republishQueued(run.agentId);
      await this.persist(state).catch(() => {});
      return;
    }
    if (live.remote) {
      // From here on the Host's renew / events / result calls answer
      // `cancelled`: it aborts the turn and posts no result.
      // ここから先、Host のリース更新・イベント・結果の呼び出しには `cancelled` と応答する:
      // Host はターンを中断し、結果を投稿しない。
      this.rememberCancelledLease(state.sessionId, run);
      await live.sendChain;
      await this.finishRun(state, live, {
        status: 'cancelled',
        outputText: live.frame.outputText ?? '',
      });
      return;
    }
    live.abortReason = 'cancelled';
    for (const pending of live.pendingPermissions.values()) {
      pending.reject(new Error('cancelled'));
    }
    live.pendingPermissions.clear();
    // The card stops asking at once; the run ends when its turn winds down.
    // カード（UI）は即座に権限の問い合わせをやめる。run 自体はターンが収束した時点で終わる。
    if (live.frame.permission || run.status === 'awaiting_approval') {
      delete live.frame.permission;
      run.status = 'running';
      this.publish(live);
    }
    live.controller?.abort();
  }

  /**
   * Closes a run: writes its `agent_message` record, updates the binding,
   * persists, publishes the terminal frame, routes @-mentions in the reply,
   * and starts the agent's next queued run.
   *
   * 日本語
   * run を閉じる: `agent_message` レコードを書き、バインディングを更新し、永続化し、終端フレームを発行し、
   * 返信中の @メンションをルーティングし、エージェントの次の待機中 run を開始する。
   *
   * 【補足】このファイルで最も重要な終了処理。おおまかな順序:
   * 1. ステータスを先に終端へ変える（二重終了の防止）。保留中の権限要求を reject。
   * 2. 返信テキストを決定・切り詰め。返信中の @メンションを解決し、連鎖上限・トークン予算で後続を制限。
   * 3. スクワッド: この run を待っていたリーダーを起こす（wakes）候補を決める。
   * 4. `agent_message` レコードを書く（保留・失敗なら watch して後で再送、shutdown/offline なら書かず retryable）。
   * 5. バインディング（ネイティブセッション ID・既読カーソル）、run の recorded / トークン累計を更新。
   * 6. 終端フレームを発行し、live から外し、必要なら settled（監視・再試行対象）へ移す。
   * 7. 後続 run を enqueue、エンゲージメントを整理、永続化して pumpAgent で次を開始。
   */
  private async finishRun(
    state: SessionState,
    live: LiveRun,
    outcome: FinishOutcome,
  ): Promise<void> {
    const { run } = live;
    if (isTerminalSessionAgentRunStatus(run.status)) return;
    // Mark first so a concurrent sweep / cancel cannot finish it twice.
    // 最初に印を付けて、並行する sweep / cancel が二重に終了処理できないようにする。
    run.status = outcome.status;
    run.endedAt = this.now();
    const runtimeId = live.remote?.hostId ?? LOCAL_SESSION_AGENT_RUNTIME_ID;
    for (const pending of live.pendingPermissions.values()) {
      pending.reject(new Error('run ended'));
    }
    live.pendingPermissions.clear();

    const replyText = !isBlankAgentText(outcome.outputText)
      ? outcome.outputText
      : outcome.status === 'completed'
        ? ''
        : (live.frame.outputText ?? '');
    // Only whitespace or invisible characters (a leader's U+200B) is no
    // reply: a squad leader's `no_action`, never a blank message.
    // 空白や不可視文字（リーダーの U+200B）だけの返信は「返信なし」: スクワッドリーダーの `no_action` であり、
    // 空のメッセージとしては扱わない。
    const displayText = isBlankAgentText(replyText)
      ? ''
      : clipReplyText(replyText);
    // A remote run whose Host went away, or a local one the daemon stopped
    // with: no record yet. It is offered for retry like a run a restart cut
    // short; dismissing it lets it go.
    // Host がいなくなったリモート run や、デーモンが停止とともに止めたローカル run: まだレコードがない。
    // 再起動で中断された run と同様に再試行対象として提示し、却下されれば手放す。
    const retryable =
      outcome.status === 'offline' || live.abortReason === 'shutdown';
    const nativeSessionId = outcome.nativeSessionId ?? live.nativeSessionId;
    const totalTokens = outcome.totalTokens ?? live.totalTokens;
    /** What this turn costs the session's agent token budget. （このターンがセッションのエージェント用トークン予算から消費する量） */
    const chargedTokens = totalTokens ?? UNREPORTED_TURN_TOKENS;

    // Route before writing so a refused hop is recorded on the message.
    // レコードを書く前にルーティングを判定し、拒否されたホップの理由がメッセージに記録されるようにする。
    let followUps: WorkspaceAgent[] = [];
    /** Squads the reply addressed: each starts (or joins) an engagement. （返信が宛てたスクワッド: それぞれエンゲージメントを開始（または参加）する） */
    let squadFollowUps: SquadTarget[] = [];
    let error = outcome.error;
    if (outcome.status === 'completed' && displayText.trim() && !this.stopped) {
      try {
        const roster = await this.readAgents(this.workspaceCwd);
        const targets = resolveMentionTargetsWithSquads(
          displayText,
          roster,
          await this.loadSquads(),
          run.agentId,
        );
        followUps = targets.agents;
        squadFollowUps = this.agentSquadTargets(
          state,
          run.agentId,
          targets.squads,
          roster,
        );
        if (targets.unavailableSquads.length > 0) {
          error = joinErrors(
            error,
            squadUnavailableError(targets.unavailableSquads),
          );
        }
        const names = [
          ...followUps.map((agent) => agent.name),
          ...squadFollowUps.map(({ squad }) => squad.name),
        ];
        const depth = nextChainDepth({
          kind: 'agent',
          chainDepth: run.chainDepth,
        });
        const limit = normalizeAgentChainLimit(this.chainLimit());
        const budget = normalizeAgentTokenBudget(this.tokenBudget());
        // This run's tokens count before its own mentions are routed.
        // この run 自身のトークンは、そのメンションをルーティングする前に計上する。
        const spent = (state.file.chainTokens ?? 0) + chargedTokens;
        if (names.length > 0 && !isWithinChainLimit(depth, limit)) {
          error = joinErrors(error, chainLimitError(limit, names));
          followUps = [];
          squadFollowUps = [];
        } else if (names.length > 0 && !isWithinTokenBudget(spent, budget)) {
          error = joinErrors(error, tokenBudgetError(budget, names));
          followUps = [];
          squadFollowUps = [];
        }
      } catch (routeError) {
        error = `Could not route mentions: ${getErrorMessage(routeError)}`;
        followUps = [];
        squadFollowUps = [];
      }
    }

    // A squad leader's delegations: the follow-ups that are its members are
    // tracked, so their replies wake it again.
    // スクワッドリーダーの委任: 後続のうちメンバーであるものを追跡し、その返信がリーダーを再び起こすようにする。
    const squadMembers =
      followUps.length > 0 ? await this.squadMembersFor(live) : undefined;
    // A member its leader is waiting on: wake the leader, which is one more
    // hop and is charged to the budget like any other.
    // リーダーが待っているメンバーの場合: リーダーを起こす。これも 1 ホップであり、他と同様に予算へ計上される。
    const wakes: Array<{ squadId: string; leader: WorkspaceAgent }> = [];
    const waiting = this.releaseOutstanding(state, run.id);
    if (!run.squadId && waiting.length > 0) live.memberSquadId = waiting[0];
    const memberSquadName = live.memberSquadId
      ? this.squadNames.get(live.memberSquadId)
      : undefined;
    // A run a person stopped does not wake anyone.
    // 人が停止した run は誰も起こさない。
    if (waiting.length > 0 && outcome.status !== 'cancelled' && !this.stopped) {
      try {
        const roster = await this.readAgents(this.workspaceCwd);
        const depth = nextChainDepth({
          kind: 'agent',
          chainDepth: run.chainDepth,
        });
        const limit = normalizeAgentChainLimit(this.chainLimit());
        const budget = normalizeAgentTokenBudget(this.tokenBudget());
        const spent = (state.file.chainTokens ?? 0) + chargedTokens;
        for (const squadId of waiting) {
          const leaderId = state.file.squads?.[squadId]?.leaderAgentId;
          const leader = roster.find((agent) => agent.id === leaderId);
          if (!leader || !isAgentAddressable(leader)) {
            error = joinErrors(
              error,
              `Squad @${this.squadNames.get(squadId) ?? squadId} stops here: its leader is unavailable.`,
            );
          } else if (!isWithinChainLimit(depth, limit)) {
            error = joinErrors(error, chainLimitError(limit, [leader.name]));
          } else if (!isWithinTokenBudget(spent, budget)) {
            error = joinErrors(error, tokenBudgetError(budget, [leader.name]));
          } else {
            wakes.push({ squadId, leader });
          }
        }
      } catch (wakeError) {
        error = joinErrors(
          error,
          `Could not wake the squad leader: ${getErrorMessage(wakeError)}`,
        );
      }
    }

    const payload: AgentMessageRecordPayload = {
      displayText,
      author: {
        ...this.authorOf(live),
        runtimeId,
        // A member's reply carries its squad for display; `squadName` stays
        // the leader's mark.
        // メンバーの返信は表示用にスクワッド名を持つ。`squadName` はリーダーの印として残す。
        ...(memberSquadName ? { memberSquadName } : {}),
      },
      runId: run.id,
      status: outcome.status,
      ...(error ? { error } : {}),
      ...(live.steps.size > 0
        ? { steps: recordSteps(live.steps.values()) }
        : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(run.triggerRecordIds.length > 0
        ? { triggerRecordId: run.triggerRecordIds.at(-1) }
        : {}),
      // A leader with nothing to do replies with nothing: recorded, shown
      // as one muted line.
      // やることのないリーダーは何も返さない: それでも記録され、控えめな 1 行として表示される。
      ...(run.squadId &&
      outcome.status === 'completed' &&
      displayText.trim().length === 0
        ? { squadOutcome: 'no_action' as const }
        : {}),
    };
    // The trigger id follow-ups read this reply by (`pending:` while the
    // record is not yet in the transcript).
    // 後続 run がこの返信を読むためのトリガー ID（レコードがまだトランスクリプトにない間は `pending:`）。
    let recordId: string | undefined;
    /** The record's uuid once it is in the transcript. （トランスクリプトに書き込まれた後のレコード uuid） */
    let landedRecordId: string | undefined;
    const recordKey = `agent:${run.id}`;
    const request: RecordRequest = {
      kind: 'agent_message',
      recordKey,
      modelText: formatAgentMessageModelText(payload),
      payload,
    };
    let watch = false;
    if (!retryable) {
      try {
        const written = await this.appendRecord(state.sessionId, request);
        recordId = triggerIdFor(written, recordKey);
        if (written.deferred || !written.recordId) {
          watch = true;
          if (displayText.trim()) {
            this.addPendingPost({
              sessionId: state.sessionId,
              id: recordId,
              kind: 'agent_message',
              speaker: `${live.author.name} (agent)`,
              text: displayText,
              authorAgentId: run.agentId,
              runId: run.id,
              createdAt: this.now(),
            });
          }
        } else {
          landedRecordId = written.recordId;
        }
      } catch (writeError) {
        const refusal = recordWriteError(writeError);
        error = `Could not record the reply: ${refusal.message}`;
        followUps = [];
        squadFollowUps = [];
        // A managed session refuses every write; anything else is retried by
        // the record watcher, which also reports when it lands.
        // Managed セッションはすべての書き込みを拒否する。それ以外の失敗はレコード監視（watcher）が再試行し、
        // 書き込めた時点でそれも報告する。
        watch = refusal.code !== 'managed_session_unsupported';
      }
    }
    const nextDepth = nextChainDepth({
      kind: 'agent',
      chainDepth: run.chainDepth,
    });
    // What the leaders this reply owes a wake read it by. A reply whose write
    // is being retried wakes them once it lands (see watchRecord); one that
    // will never be recorded is carried to them as a post, with the error.
    // この返信が起こすべきリーダーたちが、返信を読むための ID。書き込みを再試行中の返信は、書き込めた時点で
    // リーダーを起こす（watchRecord 参照）。決して記録されない返信は、エラー付きの投稿としてリーダーに渡す。
    let wakeTrigger = recordId;
    if (!wakeTrigger && wakes.length > 0 && !watch) {
      wakeTrigger = this.addUnrecordedReply(
        state.sessionId,
        run.id,
        this.authorOf(live),
        displayText,
        error,
      );
    }

    const binding = state.file.bindings[run.agentId] ?? {
      agentId: run.agentId,
    };
    if (nativeSessionId) {
      binding.nativeSessionId = nativeSessionId;
      binding.runtimeId = runtimeId;
      if (live.author.program) binding.program = live.author.program;
    }
    if (outcome.resumeRejected && !live.offeredFreshPrompt) {
      // A fresh native session holds none of the earlier conversation: drop
      // the cursor so the next prompt carries the history again (bounded by
      // AGENT_INPUT_CHAR_BUDGET). When this turn already sent the
      // from-the-start prompt, the new session has it; advance as usual.
      // 新しいネイティブセッションはそれまでの会話を何も持っていない: カーソルを消して、次のプロンプトが
      // 履歴を再び運ぶようにする（AGENT_INPUT_CHAR_BUDGET の範囲内）。このターンで既に最初からのプロンプトを
      // 送っていれば新しいセッションはそれを持っているので、通常どおり進める。
      delete binding.readThroughRecordId;
    } else if (outcome.status === 'completed' && live.lastRecordId) {
      // Advance the cursor only when the agent answered: a failed or
      // cancelled run's input is offered again next time.
      // エージェントが回答したときだけカーソルを進める: 失敗・取り消しされた run の入力は次回また渡す。
      binding.readThroughRecordId = live.lastRecordId;
    }
    state.file.bindings[run.agentId] = binding;
    if (error) run.error = error;
    else delete run.error;
    if (landedRecordId) run.recorded = true;
    else if (watch || retryable) run.recorded = false;
    else delete run.recorded;
    if (totalTokens !== undefined) run.totalTokens = totalTokens;
    state.file.chainTokens = (state.file.chainTokens ?? 0) + chargedTokens;
    // Kept on a remote run cancelled here, so a restarted daemon can still
    // answer its Host `cancelled` (see adopt).
    // こちらで取り消したリモート run ではリースを残す。再起動したデーモンでも Host に `cancelled` と
    // 答えられるように（adopt 参照）。
    if (!(outcome.status === 'cancelled' && live.remote)) delete run.lease;
    state.file.runs = trimTerminalRuns(state.file.runs);

    live.frame.error = error;
    if (!error) delete live.frame.error;
    delete live.frame.permission;
    if (landedRecordId) {
      live.frame.recorded = true;
      live.frame.recordId = landedRecordId;
    } else if (watch || retryable) {
      live.frame.recorded = false;
    }
    if (retryable) live.frame.retryable = true;
    this.publish(live);
    this.hub.forgetRun(state.sessionId, run.id);
    this.live.delete(run.id);
    if (retryable) {
      this.addSettled(run.id, {
        sessionId: state.sessionId,
        frame: this.buildFrame(live),
      });
    } else if (watch) {
      this.addSettled(run.id, {
        sessionId: state.sessionId,
        frame: this.buildFrame(live),
        request,
        ...(payload.error ? { recordedError: payload.error } : {}),
        ...(!wakeTrigger && wakes.length > 0
          ? {
              wakes: wakes.map(({ squadId, leader }) => ({
                squadId,
                leader,
                chainDepth: nextDepth,
              })),
            }
          : {}),
      });
      this.watchRecord(run.id);
    }

    if (recordId) {
      // Squads first, so a leader also named directly runs in squad mode.
      // スクワッドを先に処理する。リーダーが個別にも名指しされていた場合に、スクワッドモードで実行されるように。
      for (const { squad, leader } of squadFollowUps) {
        this.startEngagement(state, squad, recordId);
        this.enqueue(state, leader, recordId, nextDepth, squad.id);
      }
      for (const agent of followUps) {
        const summary = this.enqueue(state, agent, recordId, nextDepth);
        if (squadMembers?.has(agent.id)) {
          this.trackDelegation(state, run.squadId, summary.runId);
        }
      }
    }
    if (wakeTrigger) {
      for (const { squadId, leader } of wakes) {
        this.enqueue(state, leader, wakeTrigger, nextDepth, squadId);
      }
    }
    this.settleEngagements(state);
    await this.persist(state).catch(() => {});
    this.pumpAgent(run.agentId);
    for (const { leader } of squadFollowUps) this.pumpAgent(leader.id);
    for (const agent of followUps) this.pumpAgent(agent.id);
    if (wakeTrigger) for (const { leader } of wakes) this.pumpAgent(leader.id);
  }

  /**
   * A member reply that will never be in the transcript (its write was
   * refused, or its watcher gave up): carried as a pending post so the
   * leader still reads it, and why it is missing. Returns its trigger id.
   * TODO(multi-agent): model-facing text — needs eval before release.
   *
   * 日本語
   * トランスクリプトに決して入らないメンバー返信（書き込みが拒否された、または監視があきらめた）:
   * リーダーがそれでも読めるよう、欠落理由と共に保留投稿として持たせる。そのトリガー ID を返す。
   * TODO(multi-agent): モデルに見せるテキストなので、リリース前に評価が必要。
   */
  private addUnrecordedReply(
    sessionId: string,
    runId: string,
    author: SessionAgentAuthor,
    displayText: string,
    error: string | undefined,
  ): string {
    const id = `pending:unrecorded:${runId}`;
    const note = error
      ? `[This reply is not in the conversation record: ${error}]`
      : '[This reply is not in the conversation record.]';
    this.addPendingPost({
      sessionId,
      id,
      kind: 'agent_message',
      speaker: `${author.name} (agent)`,
      text: `${displayText.trim() ? displayText : '(no reply text)'}\n\n${note}`,
      authorAgentId: author.agentId,
      runId,
      createdAt: this.now(),
    });
    return id;
  }

  /**
   * Wakes the leaders a member reply owed once its record settled (see
   * {@link SettledRun.wakes}). Synchronous up to the enqueue, so no settle
   * can end the engagement in between; a person who stopped everything
   * meanwhile already dropped the wakes.
   *
   * 日本語
   * メンバー返信のレコードが確定した時点で、その返信が起こすべきだったリーダーたちを起こす
   * （{@link SettledRun.wakes} 参照）。enqueue までは同期処理なので、その間に終了処理がエンゲージメントを
   * 終わらせることはない。その間に人が全停止した場合は、既に wakes が破棄されている。
   */
  private wakeLeaders(
    sessionId: string,
    wakes: readonly PendingWake[],
    triggerId: string,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || this.stopped) return;
    const woken: string[] = [];
    for (const { squadId, leader, chainDepth } of wakes) {
      if (!state.file.squads?.[squadId]?.active) continue;
      this.enqueue(state, leader, triggerId, chainDepth, squadId);
      woken.push(leader.id);
    }
    this.settleEngagements(state);
    void this.persist(state)
      .catch(() => {})
      .then(() => {
        for (const agentId of woken) this.pumpAgent(agentId);
      });
  }

  private addPendingPost(post: PendingPost): void {
    this.pendingPosts.set(`${post.sessionId}\u0000${post.id}`, post);
  }

  /**
   * Deferred posts another agent should see, dropping those that have since
   * landed in `records` (matched by kind, text, author and, for a reply, its
   * run id; records do not carry their `recordKey`).
   *
   * 日本語
   * 他のエージェントが見るべき保留投稿。その後 `records` に書き込まれたものは除く（種類・本文・作者、
   * 返信なら run ID で照合する。レコードは `recordKey` を持たないため）。
   * 【補足】TTL（PENDING_POST_TTL_MS）を過ぎたものや書き込み済みのものは、ついでにここで削除する。
   * 自分自身（agentId）が書いた投稿は自分には渡さない。
   */
  private pendingFor(
    sessionId: string,
    agentId: string,
    records: readonly ConversationRecordLike[],
  ): Array<{ id: string; speaker: string; text: string }> {
    const now = this.now();
    const out: Array<{ id: string; speaker: string; text: string }> = [];
    for (const [key, post] of [...this.pendingPosts]) {
      if (post.sessionId !== sessionId) continue;
      const landed = records.some((record) => {
        if (record.subtype !== post.kind) return false;
        const payload = record.systemPayload as
          | {
              displayText?: unknown;
              runId?: unknown;
              author?: { agentId?: unknown };
            }
          | undefined;
        return (
          payload?.displayText === post.text &&
          (post.runId === undefined || payload.runId === post.runId) &&
          (payload.author?.agentId ?? undefined) === post.authorAgentId
        );
      });
      if (landed || now - post.createdAt > PENDING_POST_TTL_MS) {
        this.pendingPosts.delete(key);
        continue;
      }
      if (post.authorAgentId === agentId) continue;
      out.push({ id: post.id, speaker: post.speaker, text: post.text });
    }
    return out;
  }

  /**
   * Writes an external record, restoring the chat session once when it is
   * not live (closed by the idle reaper while an agent worked), the way
   * create-sub-session.ts delivers to a parent that is no longer resident
   * (a standalone chat session through its own service, see
   * {@link SessionAgentOrchestratorOptions.restoreSession}).
   *
   * 日本語
   * 外部レコードを書き込む。チャットセッションがライブでない場合（エージェントの作業中にアイドル回収
   * （idle reaper）で閉じられた場合）は一度だけセッションを復元してから再試行する。これは create-sub-session.ts
   * が、もう常駐していない親セッションに届けるやり方と同じ（スタンドアロンのチャットセッションは専用サービス経由。
   * {@link SessionAgentOrchestratorOptions.restoreSession} 参照）。
   */
  private async appendRecord(
    sessionId: string,
    request: Parameters<SessionAgentRecordWriter['appendExternalRecord']>[1],
  ): Promise<SessionExternalRecordResponse> {
    try {
      return await this.bridge.appendExternalRecord(sessionId, request);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
      await this.restoreSession(sessionId);
      return this.bridge.appendExternalRecord(sessionId, request);
    }
  }

  // 【補足】フェンシング（fencing）: Host からの要求が「現在有効なリース」（hostId・leaseId・attempt が一致し、
  // 実行中）のものかを検証する。古い試行や別 Host からの遅延した要求が run の状態を壊すのを防ぐ。
  // 戻り値の `Extract<HostAck, { ok: false }>` は HostAck のうち ok: false のメンバーだけを取り出した型。
  private fence(
    hostId: string,
    runId: string,
    attempt: number,
    leaseId: string,
    sessionId?: string,
  ): { ok: true; live: LiveRun } | Extract<HostAck, { ok: false }> {
    // Checked first: a cancel answers `cancelled` while it is finishing too.
    // 最初に確認する: 取り消しは、終了処理中であっても `cancelled` と応答する。
    const cancelled = this.cancelledLeases.get(runId);
    if (
      cancelled &&
      cancelled.hostId === hostId &&
      cancelled.leaseId === leaseId &&
      cancelled.attempt === attempt &&
      (sessionId === undefined || cancelled.sessionId === sessionId)
    ) {
      return { ok: false, reason: 'cancelled', cancelled: true };
    }
    const live = this.live.get(runId);
    if (!live || (sessionId !== undefined && live.sessionId !== sessionId)) {
      return { ok: false, reason: 'unknown_run' };
    }
    const lease = live.run.lease;
    if (
      !live.remote ||
      !lease ||
      !isExecutingRun(live.run) ||
      lease.hostId !== hostId ||
      lease.leaseId !== leaseId ||
      lease.attempt !== attempt
    ) {
      return { ok: false, reason: 'lease_mismatch' };
    }
    return { ok: true, live };
  }

  // 【補足】リース付き run が取り消されたことを cancelledLeases に記録する（sweep で TTL 経過後に削除）。
  private rememberCancelledLease(
    sessionId: string,
    run: SessionAgentRun,
  ): void {
    if (!run.lease) return;
    this.cancelledLeases.set(run.id, {
      sessionId,
      hostId: run.lease.hostId,
      leaseId: run.lease.leaseId,
      attempt: run.lease.attempt,
      at: run.endedAt ?? this.now(),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* session_send tokens                                                    */
  /* ---------------------------------------------------------------------- */
  // session_send 用トークン

  private sendKey(sessionId: string, agentId: string): string {
    return `${sessionId}\u0000${agentId}`;
  }

  /** The binding's endpoint, when this daemon can offer `session_send`. （このデーモンが session_send を提供できる場合の、バインディングのエンドポイント） */
  private sendUrlFor(sessionId: string, agentId: string): string | undefined {
    const url = this.sessionSendUrl?.(sessionId, agentId);
    return url && isLoopbackUrl(url) ? url : undefined;
  }

  /**
   * Mints the binding's next token (the previous one stops working) and
   * returns the stdio server carrying it; undefined (and no token) when the
   * daemon cannot offer the tool.
   *
   * 日本語
   * バインディングの次のトークンを発行し（以前のトークンは無効になる）、それを持つ stdio サーバー定義を返す。
   * デーモンがツールを提供できない場合は undefined を返し、トークンも持たない。
   */
  private rotateSendToken(
    sessionId: string,
    agentId: string,
  ): AgentAdapterTurnInput['sessionSendServer'] {
    const key = this.sendKey(sessionId, agentId);
    const url = this.sendUrlFor(sessionId, agentId);
    if (!url) {
      this.sendTokens.delete(key);
      return undefined;
    }
    const token = randomBytes(32).toString('hex');
    this.sendTokens.set(key, token);
    return buildSessionSendServer(url, token);
  }

  /** False when a live session may carry a token this daemon lost. （ライブなセッションが、このデーモンが失ったトークンを持っている可能性がある場合に false） */
  // 【補足】例えばデーモン再起動後はメモリ上のトークンが消えるので、qwen アダプターはこれを見て
  // 隠しセッションを作り直し（rotate）、新しいトークンを渡す。
  private sendTokenIsCurrent(sessionId: string, agentId: string): boolean {
    if (!this.sendUrlFor(sessionId, agentId)) return true;
    return this.sendTokens.has(this.sendKey(sessionId, agentId));
  }

  /* ---------------------------------------------------------------------- */
  /* Record watch and settled runs                                          */
  /* ---------------------------------------------------------------------- */
  // レコード監視と終端済み（settled）run

  /** Keeps a terminal run in the snapshot; evicts the oldest past the cap. （終端済み run をスナップショットに残す。上限を超えたら最古のものを追い出す） */
  private addSettled(runId: string, settled: SettledRun): void {
    this.settled.set(runId, settled);
    while (this.settled.size > MAX_SETTLED_RUNS) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.settled.get(oldest);
      if (evicted?.timer) clearTimeout(evicted.timer);
      this.settled.delete(oldest);
    }
  }

  /**
   * Forgets a settled run and publishes its final frame without `recorded`
   * or `retryable` (the client drops the card), merged with `extra`.
   *
   * 日本語
   * 終端済み run を忘れ、`recorded` も `retryable` も持たない最終フレーム（`extra` をマージしたもの）を発行する
   * （クライアントはそのカードを消す）。`Partial<T>` は T の全プロパティを任意にした型。
   */
  private dropSettled(
    runId: string,
    extra: Partial<SessionAgentRunFrame>,
  ): void {
    const settled = this.settled.get(runId);
    if (!settled) return;
    if (settled.timer) clearTimeout(settled.timer);
    this.settled.delete(runId);
    const frame: SessionAgentRunFrame = { ...settled.frame, ...extra };
    delete frame.recorded;
    delete frame.retryable;
    this.hub.publish(frame);
    this.hub.forgetRun(settled.sessionId, runId);
  }

  /**
   * Re-sends a pending `agent_message` record until it is in the transcript,
   * then publishes the run's frame with `recorded: true`. The child is
   * idempotent on `recordKey`: a still-deferred record answers `deferred`
   * again, a landed one answers its uuid. Only when the chat session is not
   * live (its deferred records died with it) is the transcript checked, and
   * the record written again (restoring the session) if it is not there.
   * Backs off from {@link recordWatchMs} to 15s; gives up after
   * {@link RECORD_WATCH_MAX_MS}, leaving the run in the snapshot with
   * `recorded: false`. Either way, the squad leaders the reply owes a wake
   * ({@link SettledRun.wakes}) are woken then.
   *
   * 日本語
   * 保留中の `agent_message` レコードを、トランスクリプトに入るまで再送し、入ったら `recorded: true` 付きで
   * run のフレームを発行する。子プロセスは `recordKey` に対して冪等: まだ保留中のレコードには再び `deferred`、
   * 書き込み済みのものにはその uuid を返す。チャットセッションがライブでない場合（保留レコードはセッションと共に
   * 消えた）に限りトランスクリプトを確認し、なければ（セッションを復元して）レコードを書き直す。
   * 間隔は {@link recordWatchMs} から 15 秒までバックオフし、{@link RECORD_WATCH_MAX_MS} 経過であきらめて
   * run を `recorded: false` のままスナップショットに残す。いずれの場合も、その返信が起こすべきスクワッドリーダー
   * （{@link SettledRun.wakes}）はその時点で起こされる。
   *
   * 【補足】request がない（再起動後に引き継いだ recovered の）場合は再送できないので、
   * トランスクリプトを RECORD_RECOVERY_WATCH_MAX_MS の間探すだけ。setTimeout による再帰的スケジュールで実装されている。
   */
  private watchRecord(runId: string): void {
    const settled = this.settled.get(runId);
    const request = settled?.request;
    if (!settled || (!request && !settled.recovered)) return;
    const { sessionId } = settled;
    const startedAt = this.now();
    const maxMs = request ? RECORD_WATCH_MAX_MS : RECORD_RECOVERY_WATCH_MAX_MS;
    let delayMs = this.recordWatchMs;
    const check = async (): Promise<void> => {
      settled.timer = undefined;
      if (this.stopped || this.settled.get(runId) !== settled) return;
      let recordId: string | undefined;
      if (!request) {
        recordId = await this.findAgentMessageRecord(sessionId, runId).catch(
          () => undefined,
        );
      } else {
        try {
          const response = await this.bridge.appendExternalRecord(
            sessionId,
            request,
          );
          if (!response.deferred && response.recordId) {
            recordId = response.recordId;
          }
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            try {
              recordId = await this.findAgentMessageRecord(sessionId, runId);
              if (!recordId) {
                const response = await this.appendRecord(sessionId, request);
                if (!response.deferred && response.recordId) {
                  recordId = response.recordId;
                }
              }
            } catch {
              // Retried on the next check.
              // 次回のチェックで再試行される。
            }
          }
        }
      }
      if (this.stopped || this.settled.get(runId) !== settled) return;
      if (recordId) {
        this.settled.delete(runId);
        const frame: SessionAgentRunFrame = {
          ...settled.frame,
          recorded: true,
          recordId,
        };
        delete frame.retryable;
        if (settled.recordedError) frame.error = settled.recordedError;
        else delete frame.error;
        this.hub.publish(frame);
        this.hub.forgetRun(sessionId, runId);
        this.markRecorded(sessionId, runId);
        if (settled.wakes) this.wakeLeaders(sessionId, settled.wakes, recordId);
        return;
      }
      if (this.now() - startedAt >= maxMs) {
        // Given up: the leaders it owed a wake still get the reply, and why
        // it is not recorded, so they can decide. A run adopted after a
        // restart has no request: its reply text died with that daemon.
        // あきらめた場合: 起こすべきリーダーには、返信とそれが記録されていない理由を渡し、判断を任せる。
        // 再起動後に引き継いだ run はリクエストを持たない: その返信本文は前のデーモンと共に消えた。
        const wakes = settled.wakes;
        if (wakes) {
          delete settled.wakes;
          const reply =
            request?.kind === 'agent_message' ? request.payload : undefined;
          const trigger = this.addUnrecordedReply(
            sessionId,
            runId,
            reply?.author ?? settled.frame.author,
            reply?.displayText ?? '',
            settled.frame.error,
          );
          this.wakeLeaders(sessionId, wakes, trigger);
        }
        return;
      }
      delayMs = Math.min(delayMs * 2, RECORD_WATCH_MAX_INTERVAL_MS);
      schedule();
    };
    const schedule = () => {
      settled.timer = setTimeout(() => void check(), delayMs);
      settled.timer.unref?.();
    };
    schedule();
  }

  /** Persists that run `runId`'s record is in the transcript. （run `runId` のレコードがトランスクリプトにあることを永続化する） */
  private markRecorded(sessionId: string, runId: string): void {
    const state = this.states.get(sessionId);
    const run = state?.file.runs.find((candidate) => candidate.id === runId);
    if (!state || !run || run.recorded === true) return;
    run.recorded = true;
    void this.persist(state).catch(() => {});
  }

  /** uuid of run `runId`'s `agent_message` record in the transcript. （トランスクリプト内にある、run `runId` の agent_message レコードの uuid） */
  private async findAgentMessageRecord(
    sessionId: string,
    runId: string,
  ): Promise<string | undefined> {
    const records = await this.loadRecords(sessionId);
    return records.find(
      (record) =>
        record.subtype === AGENT_MESSAGE_SUBTYPE &&
        (record.systemPayload as { runId?: unknown } | undefined)?.runId ===
          runId,
    )?.uuid;
  }

  /* ---------------------------------------------------------------------- */
  /* Frames                                                                 */
  /* ---------------------------------------------------------------------- */
  // フレーム

  /**
   * 1-based position among the agent's queued runs in EVERY chat session
   * (runs start oldest first across sessions, up to `maxConcurrentRuns`).
   *
   * 日本語
   * 「全」チャットセッションにおける、そのエージェントの待機中 run の中での 1 始まりの順位
   * （run はセッションをまたいで古い順に、`maxConcurrentRuns` まで開始される）。
   * 【補足】上の英語は付与する queuePosition の意味だけを述べている。メソッド全体としては、LiveRun から
   * 配信用フレームを組み立てる（作者・ステータス・ステップのコピー・待ち順位・スクワッド情報を付与する）。
   */
  private buildFrame(live: LiveRun): SessionAgentRunFrame {
    const position = queuePosition(
      [...this.live.values()].map((candidate) => candidate.run),
      live.run,
    );
    const frame: SessionAgentRunFrame = {
      ...live.frame,
      author: this.authorOf(live),
      status: live.run.status,
      ...(live.frame.steps ? { steps: [...live.frame.steps] } : {}),
    };
    if (position !== undefined) frame.queuePosition = position;
    else delete frame.queuePosition;
    const squadId =
      live.run.squadId ?? this.memberSquadOf(live) ?? live.memberSquadId;
    const squadName = squadId ? this.squadNames.get(squadId) : undefined;
    if (squadId) frame.squadId = squadId;
    else delete frame.squadId;
    if (squadName) frame.squadName = squadName;
    else delete frame.squadName;
    return frame;
  }

  /* ---------------------------------------------------------------------- */
  /* Squads                                                                 */
  /* ---------------------------------------------------------------------- */
  // スクワッド
  // 【補足】スクワッド = リーダー 1 名とメンバーからなるエージェントのチーム。「エンゲージメント」は
  // チャットセッション内でスクワッドが稼働中であることを表す状態（state.file.squads[squadId]）で、
  // リーダーが委任したメンバー run（outstandingRunIds）の返信を待ち、返信が来たらリーダーを再び起こす。

  /** The workspace's squads; an unreadable file reads as none (logged). （ワークスペースのスクワッド一覧。読めないファイルは「なし」として扱う（ログに残す）） */
  private async loadSquads(): Promise<SessionSquad[]> {
    try {
      const squads = await this.readSquads(this.workspaceCwd);
      for (const squad of squads) this.squadNames.set(squad.id, squad.name);
      return squads;
    } catch (error) {
      writeStderrLine(
        `qwen serve: could not read squads in ${this.workspaceCwd}: ${getErrorMessage(error)}`,
      );
      return [];
    }
  }

  /** The author a run is shown and recorded under: a leader names its squad. （run を表示・記録する際の作者。リーダーはスクワッド名を伴う） */
  private authorOf(live: LiveRun): SessionAgentAuthor {
    const squadId = live.run.squadId;
    const squadName =
      squadId === undefined
        ? undefined
        : (live.squadName ?? this.squadNames.get(squadId));
    return squadName ? { ...live.author, squadName } : live.author;
  }

  /** Opens (or keeps) the squad's engagement in this chat session. （このチャットセッションでスクワッドのエンゲージメントを開始する（既に有効なら維持する）） */
  private startEngagement(
    state: SessionState,
    squad: SessionSquad,
    triggerId: string,
  ): void {
    const engagements = (state.file.squads ??= {});
    const existing = engagements[squad.id];
    if (existing?.active) {
      existing.leaderAgentId = squad.leaderAgentId;
      return;
    }
    engagements[squad.id] = {
      leaderAgentId: squad.leaderAgentId,
      startedByRecordId: triggerId,
      outstandingRunIds: [],
      active: true,
    };
  }

  /**
   * The squads an agent's post starts (or joins) an engagement for, with
   * their leaders: agents may @-mention squads, as in Multica's comment
   * triggers. Not a squad the author leads (it would wake itself), nor one
   * whose engagement is active while the author is a member of it (its reply
   * wakes the leader through the member rule when the leader waits on it).
   *
   * 日本語
   * エージェントの投稿がエンゲージメントを開始（または参加）するスクワッドと、そのリーダー: Multica の
   * コメントトリガーと同様、エージェントもスクワッドを @メンションできる。ただし、作者自身が率いるスクワッド
   * （自分を起こしてしまう）と、作者がメンバーで、かつエンゲージメントが有効なスクワッド（リーダーが待って
   * いれば、メンバー規則により返信がリーダーを起こす）は除く。
   */
  private agentSquadTargets(
    state: SessionState,
    authorAgentId: string,
    squads: readonly SessionSquad[],
    roster: readonly WorkspaceAgent[],
  ): SquadTarget[] {
    return squads.flatMap((squad) => {
      if (squad.leaderAgentId === authorAgentId) return [];
      if (
        state.file.squads?.[squad.id]?.active &&
        squad.members.some((member) => member.agentId === authorAgentId)
      ) {
        return [];
      }
      const leader = roster.find((agent) => agent.id === squad.leaderAgentId);
      return leader ? [{ squad, leader }] : [];
    });
  }

  /** An active engagement in this session led by `agentId`, if any. （このセッションで `agentId` が率いる有効なエンゲージメント（あれば）のスクワッド ID） */
  private activeSquadLedBy(
    state: SessionState,
    agentId: string,
  ): string | undefined {
    for (const [squadId, engagement] of Object.entries(
      state.file.squads ?? {},
    )) {
      if (engagement.active && engagement.leaderAgentId === agentId) {
        return squadId;
      }
    }
    return undefined;
  }

  /** The engagement whose leader waits on this (member) run. （リーダーがこの（メンバーの）run を待っているエンゲージメント） */
  private memberSquadOf(live: LiveRun): string | undefined {
    const engagements = this.states.get(live.sessionId)?.file.squads;
    for (const [squadId, engagement] of Object.entries(engagements ?? {})) {
      if (engagement.outstandingRunIds.includes(live.run.id)) return squadId;
    }
    return undefined;
  }

  /** Member agent ids of the squad `live` leads (itself excluded). （`live` が率いるスクワッドのメンバーのエージェント ID 群（自分自身は除く）） */
  private async squadMembersFor(
    live: LiveRun,
  ): Promise<ReadonlySet<string> | undefined> {
    const squadId = live.run.squadId;
    if (!squadId) return undefined;
    const squad = (await this.loadSquads()).find(
      (candidate) => candidate.id === squadId,
    );
    if (!squad) return undefined;
    return new Set(
      squad.members
        .map((member) => member.agentId)
        .filter((agentId) => agentId !== live.run.agentId),
    );
  }

  /** The leader delegated to a member: wait for that run's reply. （リーダーがメンバーに委任した: その run の返信を待つ（outstandingRunIds に追加）） */
  private trackDelegation(
    state: SessionState,
    squadId: string | undefined,
    runId: string,
  ): void {
    const engagement = squadId ? state.file.squads?.[squadId] : undefined;
    if (!engagement?.active) return;
    if (!engagement.outstandingRunIds.includes(runId)) {
      engagement.outstandingRunIds.push(runId);
    }
    const live = this.live.get(runId);
    if (live) this.publish(live);
  }

  /**
   * Stops waiting on a finished (or dropped) run. Returns the squads whose
   * leader was waiting on it.
   *
   * 日本語
   * 終了した（または破棄された）run の待機をやめる。リーダーがそれを待っていたスクワッドの ID を返す。
   */
  private releaseOutstanding(state: SessionState, runId: string): string[] {
    const released: string[] = [];
    for (const [squadId, engagement] of Object.entries(
      state.file.squads ?? {},
    )) {
      if (!engagement.outstandingRunIds.includes(runId)) continue;
      engagement.outstandingRunIds = engagement.outstandingRunIds.filter(
        (id) => id !== runId,
      );
      if (engagement.active) released.push(squadId);
    }
    return released;
  }

  /**
   * Ends every engagement of this session with nothing outstanding and no
   * leader run queued or executing for it. Outstanding ids of runs that are
   * no longer live (ended without a wake: a restart, a cancel) are dropped
   * first. Also saves which member replies still owe each leader a wake
   * (`pendingWakeRunIds`, from {@link SettledRun.wakes}), so a restart
   * restores them (see restorePendingWakes). Returns whether anything changed.
   *
   * 日本語
   * このセッションのエンゲージメントのうち、未完了の run がなく、そのためのリーダー run も待機中・実行中で
   * ないものをすべて終了させる。もう生存していない run（起こさずに終わった: 再起動、取り消し）の未完了 ID は
   * 先に取り除く。また、各リーダーをまだ起こす義務を負っているメンバー返信（{@link SettledRun.wakes} 由来の
   * `pendingWakeRunIds`）を保存し、再起動時に復元できるようにする（restorePendingWakes 参照）。
   * 何か変わったかどうかを返す（呼び出し側はそれを見て永続化する）。
   */
  private settleEngagements(state: SessionState): boolean {
    let changed = false;
    for (const [squadId, engagement] of Object.entries(
      state.file.squads ?? {},
    )) {
      const owed: string[] = [];
      for (const [runId, settled] of this.settled) {
        if (
          settled.sessionId === state.sessionId &&
          settled.wakes?.some((wake) => wake.squadId === squadId) === true
        ) {
          owed.push(runId);
        }
      }
      const saved = engagement.pendingWakeRunIds ?? [];
      if (
        saved.length !== owed.length ||
        saved.some((runId, index) => runId !== owed[index])
      ) {
        if (owed.length > 0) engagement.pendingWakeRunIds = owed;
        else delete engagement.pendingWakeRunIds;
        changed = true;
      }
      if (!engagement.active) continue;
      const outstanding = engagement.outstandingRunIds.filter(
        (runId) => this.live.get(runId)?.sessionId === state.sessionId,
      );
      if (outstanding.length !== engagement.outstandingRunIds.length) {
        engagement.outstandingRunIds = outstanding;
        changed = true;
      }
      if (outstanding.length > 0) continue;
      const leading = [...this.live.values()].some(
        (live) =>
          live.sessionId === state.sessionId &&
          live.run.squadId === squadId &&
          !isTerminalSessionAgentRunStatus(live.run.status),
      );
      if (leading) continue;
      // A member reply still being recorded will wake the leader.
      // まだ記録中のメンバー返信がリーダーを起こすので、まだ終了しない。
      if (owed.length > 0) continue;
      engagement.active = false;
      changed = true;
    }
    return changed;
  }

  /**
   * The squad briefing for a leader run (`run.squadId`), or undefined when
   * the run is not a leader's or the squad is gone. Members that cannot run
   * (disabled, retired, missing) are left out.
   *
   * 日本語
   * リーダー run（`run.squadId`）向けのスクワッド概要（briefing）。run がリーダーのものでない、または
   * スクワッドが消えていれば undefined。実行できないメンバー（無効・引退・存在しない）は除外する。
   * 【補足】この概要は buildAgentInput に渡され、リーダーのプロンプトにメンバー一覧（名前・役割・説明・
   * プログラム・実行場所）として埋め込まれる。
   */
  private async squadBriefingFor(
    live: LiveRun,
    roster: readonly WorkspaceAgent[],
  ): Promise<SquadBriefing | undefined> {
    const squadId = live.run.squadId;
    if (!squadId) return undefined;
    const squad = (await this.loadSquads()).find(
      (candidate) => candidate.id === squadId,
    );
    if (!squad) return undefined;
    live.squadName = squad.name;
    const byId = new Map(roster.map((agent) => [agent.id, agent]));
    return {
      name: squad.name,
      ...(squad.instructions ? { instructions: squad.instructions } : {}),
      members: squad.members.flatMap((member) => {
        const agent = byId.get(member.agentId);
        if (
          !agent ||
          agent.id === live.run.agentId ||
          !isAgentAddressable(agent)
        ) {
          return [];
        }
        const program = programForAgent(agent);
        return [
          {
            name: agent.name,
            ...(member.role ? { role: member.role } : {}),
            ...(agent.description ? { description: agent.description } : {}),
            ...(program ? { program: PROGRAM_LABELS[program] } : {}),
            runtime:
              agent.execution?.mode === 'managed-host'
                ? `remote runtime ${agent.execution.hostIds.join(', ')}`
                : 'this computer',
          },
        ];
      }),
    };
  }

  // 【補足】LiveRun の最新状態でフレームを組み立て、events.ts のハブへ発行する（間引きはハブ側で行う）。
  private publish(live: LiveRun, options: { immediate?: boolean } = {}): void {
    live.frame.status = live.run.status;
    live.frame.author = live.author;
    this.hub.publish(this.buildFrame(live), options);
  }

  /** Serialized whole-file write of the in-memory state. （メモリ上の状態をファイル全体として直列化して書き込む） */
  // 【補足】writeChain に then で連結することで、書き込みが重ならず順番に行われる（ミューテックス代わり）。
  // 返す Promise（next）は失敗を呼び出し元に伝えるが、writeChain 側は catch してログに出すだけにし、
  // 1 回の失敗で以後のチェーンがすべて reject されるのを防いでいる。
  private persist(state: SessionState): Promise<void> {
    const next = state.writeChain.then(async () => {
      await writeSessionAgents(this.workspaceCwd, state.file);
    });
    state.writeChain = next.catch((error) => {
      writeStderrLine(
        `qwen serve: could not save session agents for ${state.sessionId}: ${getErrorMessage(error)}`,
      );
    });
    return next;
  }
}

/* ------------------------------------------------------------------------ */
/* One orchestrator per workspace                                           */
/* ------------------------------------------------------------------------ */
// ワークスペースごとに 1 つのオーケストレーター
// 【補足】ワークスペースの cwd → オーケストレーターのモジュールレベル・レジストリ。
// 主な利用元: packages/cli/src/serve/routes/session-agents.ts（ensure / disposeAll）。

const orchestrators = new Map<string, SessionAgentOrchestrator>();

// 【補足】既存のオーケストレーターを返すだけ（生成はしない）。
export function getSessionAgentOrchestrator(
  workspaceCwd: string,
): SessionAgentOrchestrator | undefined {
  return orchestrators.get(workspaceCwd);
}

/**
 * The workspace's orchestrator, created on first use. A runtime whose bridge
 * was replaced gets a fresh one; the old one's runs are stopped.
 *
 * 日本語
 * ワークスペースのオーケストレーター。初回利用時に生成する。ブリッジが置き換えられたランタイムには新しい
 * ものを作り、古いものの run は停止する（dispose('runtime_replaced')）。
 */
export function ensureSessionAgentOrchestrator(
  options: SessionAgentOrchestratorOptions,
): SessionAgentOrchestrator {
  const existing = orchestrators.get(options.workspaceCwd);
  if (existing && existing.bridge === options.bridge) return existing;
  if (existing) void existing.dispose('runtime_replaced');
  const created = new SessionAgentOrchestrator(options);
  orchestrators.set(options.workspaceCwd, created);
  return created;
}

// 【補足】ワークスペース 1 つ分のオーケストレーターをレジストリから外して停止する（ワークスペースを閉じる等）。
export async function disposeSessionAgentOrchestrator(
  workspaceCwd: string,
  reason: SessionAgentStopReason = 'shutdown',
): Promise<void> {
  const existing = orchestrators.get(workspaceCwd);
  if (!existing) return;
  orchestrators.delete(workspaceCwd);
  await existing.dispose(reason);
}

// 【補足】全ワークスペースのオーケストレーターを並行に停止する（デーモン停止時など）。
export async function disposeAllSessionAgentOrchestrators(
  reason: SessionAgentStopReason = 'shutdown',
): Promise<void> {
  const all = [...orchestrators.keys()];
  await Promise.all(
    all.map((cwd) => disposeSessionAgentOrchestrator(cwd, reason)),
  );
}
