/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scheduled-tasks CRUD over the durable cron file (`scheduled_tasks.json`).
 *
 * This is the daemon-side surface behind the Web Shell "Scheduled tasks"
 * page. It only reads/writes the per-project durable-task file via core's
 * `cronTasksFile` helpers (atomic writes, cross-process lock) — it does NOT
 * run a scheduler of its own. Tasks created here fire the same way
 * cron_create's durable tasks do: an agent session with durable cron enabled
 * loads them from disk (watched, 300 ms debounce) and fires them at their
 * cron time. Disabling a task (`enabled: false`) keeps it on disk but makes
 * the scheduler skip it.
 *
 * Writes use the non-strict `mutate()` gate — creating a scheduled prompt is
 * the same capability class as `POST /session/:id/prompt` (both enqueue a
 * prompt that runs with tool access), and that route is non-strict too, so a
 * loopback web-shell without a token can manage its own schedule.
 *
 * The same CRUD handlers are mounted twice: once unqualified (`/scheduled-tasks`,
 * bound to the primary workspace) and once workspace-qualified
 * (`/workspaces/:workspace/scheduled-tasks`, resolving the cron file + session
 * bridge of any registered workspace). Both share {@link
 * registerScheduledTaskCrudRoutes}; they differ only in how the target
 * workspace and its bridge are resolved per request, so a multi-workspace Web
 * Shell manages each project's schedule against that project's own file.
 *
 * 日本語
 * 永続 cron ファイル（`scheduled_tasks.json`）に対する「スケジュールタスク」の CRUD。
 *
 * Web Shell の「Scheduled tasks」画面の背後にあるデーモン側の窓口。core の `cronTasksFile`
 * ヘルパー（アトミック書き込み、プロセス間ロック）を通じてプロジェクトごとの永続タスクファイルを
 * 読み書きするだけで、独自のスケジューラーは動かさない。ここで作成されたタスクは cron_create の
 * 永続タスクと同じ方法で発火する: 永続 cron を有効にしたエージェントセッションがディスクから
 * 読み込み（ファイル監視、300 ms のデバウンス）、cron の時刻に発火させる。タスクを無効化
 * （`enabled: false`）するとディスク上には残るが、スケジューラーはスキップする。
 *
 * 書き込みは非厳格（non-strict）な `mutate()` ゲートを使う。スケジュールされたプロンプトの作成は
 * `POST /session/:id/prompt` と同じ能力区分（どちらもツールアクセス付きで実行されるプロンプトを
 * キューに入れる）であり、そのルートも非厳格なので、トークンなしのループバック Web Shell でも
 * 自分のスケジュールを管理できる。
 *
 * 同じ CRUD ハンドラーを 2 回マウントする: 1 回は修飾なし（`/scheduled-tasks`、プライマリ
 * ワークスペースに紐付く）、もう 1 回はワークスペース修飾付き
 * （`/workspaces/:workspace/scheduled-tasks`、登録済みの任意のワークスペースの cron ファイルと
 * セッションブリッジを解決する）。両者は {@link registerScheduledTaskCrudRoutes} を共有し、
 * リクエストごとの対象ワークスペースとブリッジの解決方法だけが異なる。これによりマルチワークスペースの
 * Web Shell は、各プロジェクトのスケジュールをそのプロジェクト自身のファイルに対して管理できる。
 */

// 【補足】このファイルの役割（全体像）:
// - registerScheduledTasksRoutes / registerWorkspaceQualifiedScheduledTasksRoutes:
//   packages/cli/src/serve/server.ts から呼ばれ、REST ルートを登録する入口。
// - registerScheduledTaskCrudRoutes: 一覧・作成・更新・削除・手動実行の 5 ルートの共通ハンドラー本体
//   （実行履歴は独立したルートではなく、一覧などで返すタスクの runs フィールドに含まれる）。
// - createScheduledTaskWithExistingSession: 既存セッションをタスクに紐付けて作成する。REST に加えて
//   packages/cli/src/serve/run-qwen-serve.ts（cron ツールの「現在のセッションで定期実行」）からも呼ばれる。
// - scheduledTaskSessionName: タスク名から表示用セッション名を作る。
//   packages/cli/src/serve/scheduled-task-keepalive.ts からも使われる。
// 用語: 「bound session（紐付けセッション）」= タスクの発火時にプロンプトが送られるセッション。
// sessionMode が 'persistent' なら毎回同じセッションに、'per_run' なら発火ごとに子セッションを作る。
// 「gate」= 発火時にモデルを使わず実行するシェルコマンドで、結果次第で実行可否を決める仕組み。
// cron ファイルの読み書きは core の updateCronTasks()（ロック付きの読み取り→変更→書き込み）で行い、
// 並行する書き込み（スケジューラー、他クライアント）との競合をロールバックや観測 ID で防いでいる。

import type { Application, Request, RequestHandler, Response } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { access } from 'node:fs/promises';
import {
  readCronTasks,
  getCronFilePath,
  cronTaskSessionDeletionId,
  cronTaskLegacyDeletionId,
  isCronTaskDeletionObservationIntact,
  updateCronTasks,
  generateCronTaskId,
  appendCronRun,
  annotateCronRunSession,
  taskHasLegacyCondition,
  withTaskGate,
  gateCommandError,
  parseCron,
  nextFireTime,
  nextDurableFireMs,
  SessionService,
  Storage,
  stripTerminalControlSequences,
  isValidCronTaskRoutingId,
  MAX_JOBS,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  type CronGateStatus,
  type CronRunSessionOutcome,
  type CronTaskDelivery,
  type CronTaskDeletionObservation,
  type DurableCronTask,
  type CronTaskRun,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  BridgeClientRequestContext,
  CloseSessionOpts,
} from '@qwen-code/acp-bridge';
import { parseCallerSuppliedSessionId } from '../../config/session-id.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { isChannelDeliveryError } from '../../runtime/channel-delivery-ipc.js';
import {
  parseChannelDelivery,
  type PublicChannelDelivery,
} from '../../runtime/channel-delivery.js';
import type { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
  sendDaemonDrainingError as sendActivityGateError,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  buildScheduledTaskRunPrompt,
  scheduledTaskRunSessionName,
  scheduledTaskRunSourceId,
  SCHEDULED_TASK_RUN_SOURCE_TYPE,
} from '../../runtime/scheduled-task-run.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';

// The per-file create cap, shared with the scheduler's MAX_JOBS. The scheduler
// caps DURABLE loads against a durable-only budget of MAX_JOBS (independent of
// session-only jobs), so a task accepted here is always loadable — no silent
// "created but never fires". Rejecting past the cap returns a clean 409.
// ファイルごとの作成上限。スケジューラーの MAX_JOBS と共通。スケジューラーは永続タスクの読み込みを、
// セッション限定ジョブとは独立した永続専用の MAX_JOBS 枠で制限するため、ここで受理したタスクは
// 必ず読み込める（「作成されたのに発火しない」という黙った失敗が起きない）。上限超過は素直な 409 で拒否する。
// 【補足】以下は入力検証用の長さ上限（プロンプト 10 万文字、名前・cron 式 200 文字など）。
const MAX_SCHEDULED_TASKS = MAX_JOBS;
const MAX_PROMPT_LENGTH = 100_000;
const MAX_NAME_LENGTH = 200;
const MAX_CRON_LENGTH = 200;
const MAX_ROUTING_ID_LENGTH = MAX_CRON_TASK_ROUTING_ID_LENGTH;

/**
 * The slice of the session bridge this route needs. Narrowed to a structural
 * type so tests can stub it without the full bridge.
 *
 * 日本語
 * このルートが必要とするセッションブリッジの一部分。構造的型（structural type）に絞り込んで
 * あるので、テストではブリッジ全体を用意せずにスタブできる。
 *
 * 【補足】TypeScript の interface は構造的型付け（ダックタイピング）なので、Java のように
 * `implements` を宣言しなくても、同じ形のメソッドを持つオブジェクトなら代入できる。
 * 実体は @qwen-code/acp-bridge の AcpSessionBridge。主なメソッド:
 * - spawnOrAttach: タスク用セッションを新規作成（または接続）する
 * - sendPrompt: セッションにプロンプトを送る（手動実行で使用）
 * - closeSession: セッションを閉じる
 * - getSessionSummary: セッションの所属ワークスペースや実行中かどうかを取得する
 */
export interface ScheduledTasksSessionBridge {
  spawnOrAttach(req: {
    workspaceCwd: string;
    modelServiceId?: string;
    sessionScope?: 'single' | 'thread';
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<{ sessionId: string; modelApplied?: boolean }>;
  sendPrompt?(
    sessionId: string,
    req: {
      sessionId: string;
      prompt: Array<{ type: 'text'; text: string }>;
    },
    signal?: AbortSignal,
    context?: { onPromptAdmitted?: () => void },
  ): Promise<unknown>;
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<unknown>;
  /** Persist a restorable transcript anchor for an eligible default session. （対象となる既定セッションについて、復元可能なトランスクリプトの起点を永続化する。） */
  ensureDefaultSessionPersisted?(sessionId: string): Promise<void>;
  /** Advance the in-memory session-catalog revision after a successful
   * persisted removal driven by task cleanup. Optional so existing
   * structural test fakes stay source-compatible; the production bridge
   * always provides it.
   * （タスクの後始末による永続セッション削除が成功した後、メモリ上のセッションカタログの
   * リビジョンを進める。既存の構造的テストフェイクとソース互換を保つため任意だが、
   * 本番のブリッジは常に提供する。） */
  markSessionCatalogChanged?(): void;
  /** Give the task's session a readable name so it's recognizable in the
   * session list (rather than a bare id). Best-effort.
   * （タスクのセッションに読みやすい名前を付け、セッション一覧で（ID だけでなく）
   * 判別できるようにする。ベストエフォート。） */
  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      titleSource?: 'manual' | 'auto';
    },
  ): unknown;
  getSessionSummary(sessionId: string): {
    workspaceCwd: string;
    hasActivePrompt: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  };
}

// Cap for the derived session display name — a session label, not the full
// prompt (which can be up to MAX_PROMPT_LENGTH).
// 派生するセッション表示名の上限。これはセッションのラベルであり、プロンプト全文
// （最大 MAX_PROMPT_LENGTH）ではない。
const MAX_SESSION_NAME_LENGTH = 60;

/** Builds a readable session name for a task — or one of its per-run child
 * sessions — from its name (or prompt). Strips terminal control sequences (C0/C1/DEL/ANSI) — the bridge's title guard REJECTS
 * them, so an unsanitized control char would silently drop the whole rename and
 * leave a bare-id session — plus Unicode Bidi_Control marks (ALM/LRM/RLM,
 * embedding/override, isolates) as a Trojan-Source-style reordering defense for
 * the session list — and truncates on a code-point boundary so slicing can't
 * leave a lone surrogate rendered as `�`.
 *
 * 日本語
 * タスク（またはその実行ごとの子セッション）の読みやすいセッション名を、タスク名（無ければプロンプト）
 * から作る。端末制御シーケンス（C0/C1/DEL/ANSI）を取り除く — ブリッジのタイトル検査はこれらを
 * 拒否するため、除去しない制御文字が 1 つあるだけで名前変更全体が黙って失敗し、ID だけのセッションが
 * 残ってしまう。加えて Unicode の Bidi_Control 記号（ALM/LRM/RLM、埋め込み／上書き、アイソレート）も
 * 除去し、セッション一覧での Trojan Source 型の並べ替え攻撃を防ぐ。さらにコードポイント境界で
 * 切り詰め、切断で孤立したサロゲートが `�` と表示されないようにする。
 *
 * 【補足】JavaScript の文字列は UTF-16 なので、絵文字などは 2 単位（サロゲートペア）で表される。
 * 単純に slice() するとペアの途中で切れる可能性があるため、境界を 1 単位戻す処理をしている。 */
export function scheduledTaskSessionName(label: string): string {
  const cleaned = stripTerminalControlSequences(label)
    // Unicode Bidi_Control marks: ALM (U+061C), LRM/RLM (U+200E/200F), the
    // embedding/override set (U+202A..U+202E), and the isolates (U+2066..U+2069).
    // stripTerminalControlSequences does not cover these; they can visually
    // reorder or invisibly mislead the session name.
    // Unicode の Bidi_Control 記号: ALM (U+061C)、LRM/RLM (U+200E/200F)、埋め込み／上書き
    // (U+202A..U+202E)、アイソレート (U+2066..U+2069)。stripTerminalControlSequences は
    // これらを扱わない。表示上の並びを入れ替えたり、見えない形でセッション名を誤認させたりし得る。
    // 【補足】その後、前後の空白を除き、連続する空白（改行含む）を 1 つの半角スペースにまとめる。
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  let short = cleaned;
  if (cleaned.length > MAX_SESSION_NAME_LENGTH) {
    let cut = MAX_SESSION_NAME_LENGTH - 1;
    // Don't slice between a surrogate pair — back off one unit if the boundary
    // lands right after a high surrogate.
    // サロゲートペアの間で切らない — 境界が上位サロゲートの直後に来たら 1 単位戻す。
    // 【補足】末尾に `…` を付けるので、本文は MAX_SESSION_NAME_LENGTH - 1 単位までにする。
    const boundary = cleaned.charCodeAt(cut - 1);
    if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
    short = `${cleaned.slice(0, cut)}…`;
  }
  return short;
}

/**
 * The workspace a scheduled-task request operates on: the cron file lives under
 * `workspaceCwd`, and `bridge` mints/tears down the task's bound session. A
 * missing bridge means tasks are created unbound (shared per-project
 * durable-owner firing) — the same fallback a bridge-less embedding gets.
 *
 * 日本語
 * スケジュールタスクのリクエストが操作する対象ワークスペース。cron ファイルは `workspaceCwd` 配下にあり、
 * `bridge` はタスクの紐付けセッションを作成・破棄する。ブリッジが無い場合、タスクは紐付けなし
 * （プロジェクト単位で共有される永続オーナーによる発火）で作成される — ブリッジを持たない
 * 組み込み利用と同じフォールバック。
 *
 * 【補足】各フィールド:
 * - runtimeBaseDir: セッション等の実行時データを置くベースディレクトリ
 * - cleanupSession: 紐付けセッションの後始末方法（あればこちらを優先して使う）
 * - assertGenerationOpen: ワークスペースランタイムの世代がまだ有効かを確認し、閉じていれば例外を投げる。
 *   長い非同期処理の途中や書き込み確定の直前で呼び、古い世代での書き込みを防ぐ
 * - activity: デーモン停止（drain）中に新しい作業を受け付けないためのゲート
 * - resolveLiveSessionOwner: セッション ID がどのワークスペースランタイムに属するかを引く関数
 */
export interface ScheduledTaskTarget {
  workspaceCwd: string;
  runtimeBaseDir?: string;
  bridge?: ScheduledTasksSessionBridge;
  cleanupSession?: (sessionId: string) => Promise<unknown>;
  assertGenerationOpen?: () => void;
  activity?: ConversationRuntimeActivityGate;
  resolveLiveSessionOwner?: WorkspaceRegistry['resolveLiveSessionOwner'];
}

// 【補足】既存セッションに紐付けてタスクを作るときの入力。
// - sessionMode: 'persistent' = 毎回そのセッションにプロンプトを送る / 'per_run' = 発火ごとに子セッションを作る
// - modelServiceId / groupId: per_run 時のみ有効（子セッションのモデルとセッショングループ）
// - delivery: 実行結果の配信先（チャネル連携など）
export interface ExistingSessionScheduledTaskCreateInput {
  sessionId: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled?: boolean;
  sessionMode?: 'persistent' | 'per_run';
  modelServiceId?: string;
  groupId?: string;
  name?: string;
  delivery?: CronTaskDelivery;
  /** Shell command run at each fire outside the model (a scheduled-task gate). （発火のたびにモデルの外で実行されるシェルコマンド（スケジュールタスクのゲート）。） */
  gate?: string;
}

// 【補足】既存セッション紐付け作成で発生する業務エラー。HTTP ステータスとエラーコードを持ち、
// REST ハンドラーはそのまま応答に変換し、cron ツール経由ではメッセージがツール結果として使われる。
// `readonly status` のようにコンストラクタ引数に修飾子を付けると、同名のフィールドが自動で宣言・代入される
// （TypeScript の「パラメータプロパティ」）。
export class ExistingSessionScheduledTaskCreateError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ExistingSessionScheduledTaskCreateError';
  }
}

// 【補足】既存セッションをタスクに紐付けてよいかを検査し、不可なら
// ExistingSessionScheduledTaskCreateError を投げる。検査項目（順に）:
// 1. ブリッジがあるか（無ければ 409 session_binding_unavailable）
// 2. （cron ツール経由なら）呼び出し元のプロンプトがまだ実行中か
// 3. セッションの所有ランタイムが利用可能・一意・同じワークスペースか
// 4. セッションが存在し、同じワークスペースに属するか
// 5. 実行中のプロンプトや保留中のやり取り（権限確認など）が無いか
//    （cron ツール経由は呼び出し元自身が実行中なので allowActivePrompt=true で許容）
// 6. 既に別タスク用に予約されていないか、サブセッション／特殊な起動元のセッションでないか
// 作成処理の冒頭と、cron ファイル更新のロック内の両方で呼ばれ、その間の状態変化も検出する。
function assertReusableScheduledTaskSession(
  target: ScheduledTaskTarget,
  sessionId: string,
  allowActivePrompt: boolean,
  assertCallerPromptActive?: () => void,
): void {
  const { bridge, workspaceCwd } = target;
  if (!bridge) {
    throw new ExistingSessionScheduledTaskCreateError(
      409,
      'session_binding_unavailable',
      'Session management is not available for this workspace',
    );
  }
  assertCallerPromptActive?.();
  // 【補足】`ReturnType<NonNullable<...>>` は「resolveLiveSessionOwner 関数の戻り値の型」を
  // 型レベルで取り出す記法（関数型から戻り値型を抽出するユーティリティ型）。
  let owner:
    | ReturnType<NonNullable<ScheduledTaskTarget['resolveLiveSessionOwner']>>
    | undefined;
  try {
    owner = target.resolveLiveSessionOwner?.(sessionId);
  } catch (error) {
    writeStderrLine(
      `qwen serve: failed to resolve scheduled-task session owner '${sessionId}': ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new ExistingSessionScheduledTaskCreateError(
      500,
      'scheduled_tasks_session_failed',
      'Failed to look up the requested session',
    );
  }
  if (owner?.kind === 'unavailable') {
    throw new ExistingSessionScheduledTaskCreateError(
      503,
      'workspace_runtime_unavailable',
      'The workspace runtime is unavailable',
    );
  }
  if (owner?.kind === 'ambiguous') {
    throw new ExistingSessionScheduledTaskCreateError(
      500,
      'ambiguous_session_owner',
      `Session owner is ambiguous for "${sessionId}"`,
    );
  }
  if (owner?.kind === 'found' && owner.runtime.workspaceCwd !== workspaceCwd) {
    throw new ExistingSessionScheduledTaskCreateError(
      400,
      'session_workspace_mismatch',
      "The requested session belongs to a different workspace; use that workspace's scheduled-task endpoint",
    );
  }

  let summary: ReturnType<ScheduledTasksSessionBridge['getSessionSummary']>;
  try {
    summary = bridge.getSessionSummary(sessionId);
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      throw new ExistingSessionScheduledTaskCreateError(
        404,
        'session_not_found',
        `Session '${sessionId}' was not found`,
      );
    }
    writeStderrLine(
      `qwen serve: failed to look up scheduled-task session '${sessionId}': ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new ExistingSessionScheduledTaskCreateError(
      500,
      'scheduled_tasks_session_failed',
      'Failed to look up the requested session',
    );
  }
  if (summary.workspaceCwd !== workspaceCwd) {
    throw new ExistingSessionScheduledTaskCreateError(
      400,
      'session_workspace_mismatch',
      "The requested session belongs to a different workspace; use that workspace's scheduled-task endpoint",
    );
  }
  if (
    (!allowActivePrompt && summary.hasActivePrompt) ||
    (summary.pendingInteractionCount ?? 0) > 0
  ) {
    throw new ExistingSessionScheduledTaskCreateError(
      409,
      'session_busy',
      allowActivePrompt
        ? 'The caller session has a pending interaction; resolve it before binding the session to a task'
        : 'The requested session is busy; wait for its active prompt or pending interaction to finish before binding it to a task',
    );
  }
  // 【補足】タスク専用に作られたセッション（sourceType 'scheduled_task'）は再利用できない。
  // 親セッションを持つもの・起動元 ID を持つもの・既定以外の起動元のものも、タスクの所有者にはなれない。
  if (summary.sourceType === 'scheduled_task') {
    throw new ExistingSessionScheduledTaskCreateError(
      409,
      'session_already_bound',
      'The requested session is already reserved for a scheduled task',
    );
  }
  if (
    summary.parentSessionId !== undefined ||
    summary.sourceId !== undefined ||
    (summary.sourceType !== undefined && summary.sourceType !== 'default')
  ) {
    throw new ExistingSessionScheduledTaskCreateError(
      409,
      'session_source_ineligible',
      'The requested session source cannot own a scheduled task',
    );
  }
}

// 【補足】既存セッションを紐付けたスケジュールタスクを作成し、cron ファイルに追記する。
// options.source で呼び出し経路を区別する（判別可能なユニオン型。source の値で型が絞り込まれる）:
// - 'rest': REST の作成ルートから。セッションを ensureDefaultSessionPersisted() で永続化してから紐付ける
// - 'cron-tool': run-qwen-serve.ts 経由で cron ツールから。呼び出し元セッション自身が実行中なので
//   実行中プロンプトを許容し、assertCallerPromptActive で呼び出し元の生存を確認する
// 手順: 入力検証（cron 式・プロンプト・ゲート）→ セッション検査 →（REST なら永続化）→
// タスクオブジェクト生成 → ロック下で再検査しつつ追記 → 世代が閉じていたらロールバック。
// sessionOwnedByTask: false は「セッションはタスクの所有物ではない」= タスク削除時にセッションを消さない意味。
export async function createScheduledTaskWithExistingSession(
  target: ScheduledTaskTarget,
  input: ExistingSessionScheduledTaskCreateInput,
  options:
    | { source: 'rest' }
    | { source: 'cron-tool'; assertCallerPromptActive: () => void },
): Promise<DurableCronTask> {
  if (
    input.cron.length === 0 ||
    input.cron.length > MAX_CRON_LENGTH ||
    validateCron(input.cron) !== null
  ) {
    throw new ExistingSessionScheduledTaskCreateError(
      400,
      'invalid_cron',
      'The scheduled-task cron expression is invalid',
    );
  }
  const prompt = input.prompt.trim();
  if (prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH) {
    throw new ExistingSessionScheduledTaskCreateError(
      400,
      'invalid_prompt',
      'The scheduled-task prompt is invalid',
    );
  }
  const gate = input.gate?.trim();
  if (gate !== undefined) {
    const gateError = gateCommandError(gate);
    if (gateError) {
      throw new ExistingSessionScheduledTaskCreateError(
        400,
        'invalid_gate',
        `The scheduled-task gate ${gateError}`,
      );
    }
    if (!input.recurring) {
      throw new ExistingSessionScheduledTaskCreateError(
        400,
        'gate_requires_recurring',
        GATE_REQUIRES_RECURRING_MESSAGE,
      );
    }
  }
  const allowActivePrompt = options.source === 'cron-tool';
  const assertCallerPromptActive =
    options.source === 'cron-tool'
      ? options.assertCallerPromptActive
      : undefined;
  assertReusableScheduledTaskSession(
    target,
    input.sessionId,
    allowActivePrompt,
    assertCallerPromptActive,
  );
  target.assertGenerationOpen?.();

  if (options.source === 'rest') {
    const ensurePersisted = target.bridge?.ensureDefaultSessionPersisted;
    if (!ensurePersisted) {
      throw new ExistingSessionScheduledTaskCreateError(
        409,
        'session_binding_unavailable',
        'Session persistence is not available for this workspace',
      );
    }
    // 【補足】`.call(target.bridge, ...)` で this をブリッジに束縛して呼ぶ。メソッドを変数に取り出すと
    // JavaScript では this が失われるため（Java のメソッド参照とは異なる挙動）。
    try {
      await ensurePersisted.call(target.bridge, input.sessionId);
    } catch (error) {
      target.assertGenerationOpen?.();
      if (error instanceof SessionNotFoundError) {
        throw new ExistingSessionScheduledTaskCreateError(
          404,
          'session_not_found',
          `Session '${input.sessionId}' was not found`,
        );
      }
      writeStderrLine(
        `qwen serve: failed to persist scheduled-task session '${input.sessionId}': ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ExistingSessionScheduledTaskCreateError(
        500,
        'session_persistence_failed',
        'Failed to persist the requested session',
      );
    }
    target.assertGenerationOpen?.();
  }

  const now = Date.now();
  // withTaskGate keeps the downgrade fuse (`condition`) in step with the gate.
  // withTaskGate はダウングレード用のヒューズ（`condition`）をゲートと整合させる。
  // 【補足】lastFiredAt を「現在の分の頭」に設定し、作成直後の同じ分に即発火しないようにしている。
  // condition は旧バージョン向けの互換フィールドで、ゲート付きタスクを古いバイナリが
  // 無条件に実行しないようにする安全装置（packages/core/src/services/cronTasksFile.ts の withTaskGate 参照）。
  const task: DurableCronTask = withTaskGate(
    {
      id: generateCronTaskId(),
      cron: input.cron,
      prompt,
      recurring: input.recurring,
      createdAt: now,
      lastFiredAt: now - (now % 60_000),
      enabled: input.enabled !== false,
      sessionId: input.sessionId,
      sessionOwnedByTask: false,
      sessionMode: input.sessionMode === 'per_run' ? 'per_run' : 'persistent',
      ...(input.sessionMode === 'per_run' && input.modelServiceId !== undefined
        ? { modelServiceId: input.modelServiceId }
        : {}),
      ...(input.sessionMode === 'per_run' && input.groupId !== undefined
        ? { groupId: input.groupId }
        : {}),
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    },
    gate,
  );
  // 【補足】updateCronTasks はファイルロックを取って現在のタスク配列を読み、コールバックの戻り値を
  // 書き戻す（read-modify-write）。コールバック内で例外を投げれば書き込みは行われない。
  // before/after は、書き込み後に世代閉鎖を検知した場合のロールバック用に保存しておく。
  let before: DurableCronTask[] | undefined;
  let after: DurableCronTask[] | undefined;
  await runWithScheduledTaskTarget(target, () =>
    updateCronTasks(
      target.workspaceCwd,
      (tasks) => {
        assertReusableScheduledTaskSession(
          target,
          input.sessionId,
          allowActivePrompt,
          assertCallerPromptActive,
        );
        if (tasks.some((candidate) => candidate.id === task.id)) {
          throw new ExistingSessionScheduledTaskCreateError(
            409,
            'scheduled_task_id_conflict',
            'The generated scheduled-task id already exists; retry creation',
          );
        }
        if (
          tasks.some((candidate) => candidate.sessionId === input.sessionId)
        ) {
          throw new ExistingSessionScheduledTaskCreateError(
            409,
            'session_already_bound',
            'The requested session is already bound to another scheduled task',
          );
        }
        if (tasks.length >= MAX_SCHEDULED_TASKS) {
          throw new ExistingSessionScheduledTaskCreateError(
            409,
            'max_tasks_reached',
            `Maximum number of scheduled tasks (${MAX_SCHEDULED_TASKS}) reached`,
          );
        }
        before = tasks;
        after = [...tasks, task];
        return after;
      },
      { assertCanCommit: target.assertGenerationOpen },
    ),
  );
  try {
    target.assertGenerationOpen?.();
  } catch (error) {
    await rollbackCronMutation(target, before, after, 'scheduled-task create');
    throw error;
  }
  return task;
}

// 【補足】ハンドラー用: ワークスペース世代が閉じていればエラー応答を送って false を返す。
// 世代閉鎖以外の例外はそのまま再送出する。
function requireOpenGeneration(
  target: ScheduledTaskTarget,
  res: Response,
): boolean {
  try {
    target.assertGenerationOpen?.();
    return true;
  } catch (error) {
    if (sendGenerationClosedError(res, error)) return false;
    throw error;
  }
}

// 【補足】直前の cron ファイル変更を取り消す。ファイル内容が自分の書き込んだ after と完全一致
// （isDeepStrictEqual）する場合だけ before に戻す。その間に他の書き込みが入っていれば何もしない
// （他者の変更を巻き戻さないための安全策）。失敗はログに出すだけで例外にはしない。
async function rollbackCronMutation(
  target: ScheduledTaskTarget,
  before: DurableCronTask[] | undefined,
  after: DurableCronTask[] | undefined,
  route: string,
): Promise<void> {
  if (!before || !after) return;
  await runWithScheduledTaskTarget(target, () =>
    updateCronTasks(target.workspaceCwd, (tasks) =>
      isDeepStrictEqual(tasks, after) ? before : tasks,
    ),
  ).catch((error) => {
    writeStderrLine(
      `qwen serve: ${route} failed to roll back a stale task mutation: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

/**
 * Puts a one-shot task back after its manual run failed to dispatch.
 *
 * Unlike {@link rollbackCronMutation} this is keyed by task id, not by
 * whole-file equality: the dispatch window is wide enough for an unrelated
 * write to land on the same workspace file (a recurring task's tick persist, a
 * keepalive binding a task, another client's PATCH), and an equality-gated
 * undo would silently decline — permanently destroying a schedule that never
 * executed. Restores at the task's original position and no-ops when the task
 * is still present or was explicitly deleted. Failed tasks stay paused with
 * their run outcome until the user re-enables them.
 *
 * 日本語
 * 手動実行のディスパッチに失敗した単発（one-shot）タスクを元に戻す。
 *
 * {@link rollbackCronMutation} と違い、ファイル全体の一致ではなくタスク ID をキーにする。
 * ディスパッチ中の時間幅は広く、無関係な書き込み（繰り返しタスクの発火記録の保存、keepalive による
 * タスクの紐付け、他クライアントの PATCH）が同じワークスペースのファイルに入り得る。一致を条件にした
 * 取り消しでは黙って見送られ、一度も実行されていないスケジュールが永久に失われてしまう。
 * 元の位置に復元し、タスクがまだ存在する場合や明示的に削除された場合は何もしない。
 * 失敗したタスクは実行結果付きで一時停止（enabled: false）のまま残り、ユーザーが再有効化するまで待つ。
 *
 * 【補足】「明示的に削除された」かどうかは削除観測（deletion observation）で判定する。
 * cron ファイル層は削除 ID（タスク ID やセッション ID 由来の guardIds）ごとに削除の世代と履歴を記録しており、
 * 単発タスクを消費した時点の観測（removalObservation）と復元時点の観測（restoreObservation）を比べて、
 * その間に誰かが同じタスクを削除していれば復元しない（ユーザーの削除を復活させないため）。
 */
async function restoreConsumedOneShot(
  target: ScheduledTaskTarget,
  before: DurableCronTask[] | undefined,
  failedTask: DurableCronTask,
  removalObservation: CronTaskDeletionObservation | undefined,
  route: string,
  deletionGuardId?: string,
): Promise<void> {
  const id = failedTask.id;
  const guardId = deletionGuardId ?? cronTaskLegacyDeletionId(id);
  const guardIds = [
    ...new Set([
      guardId,
      scheduledTaskDeletionGuardId(id, {
        provided: true,
        sessionId: failedTask.sessionId ?? null,
      }),
      cronTaskLegacyDeletionId(id),
      ...(failedTask.sessionId
        ? [cronTaskSessionDeletionId(failedTask.sessionId)]
        : []),
    ]),
  ];
  const index =
    before?.findIndex(
      (task) =>
        task.id === id &&
        (task.sessionId ?? null) === (failedTask.sessionId ?? null),
    ) ?? -1;
  const original = index === -1 ? undefined : before![index];
  if (!original || !removalObservation) return;
  let restoreObservation: CronTaskDeletionObservation | undefined;
  await runWithScheduledTaskTarget(target, () =>
    updateCronTasks(
      target.workspaceCwd,
      (tasks) => {
        if (
          !isCronTaskDeletionObservationIntact(
            removalObservation,
            restoreObservation,
            guardIds,
          )
        ) {
          return tasks;
        }
        if (
          tasks.some(
            (task) =>
              task.id === id &&
              (task.sessionId ?? null) === (failedTask.sessionId ?? null),
          )
        ) {
          return tasks;
        }
        const restored = [...tasks];
        restored.splice(Math.min(index, restored.length), 0, {
          ...failedTask,
          enabled: false,
        });
        return restored;
      },
      {
        observeDeletionIds: guardIds,
        onDeletionGenerations: (generations, history) => {
          restoreObservation = { generations, history };
        },
      },
    ),
  ).catch((error) => {
    writeStderrLine(
      `qwen serve: ${route} failed to restore the consumed one-shot task: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

// 【補足】紐付けセッションを片付ける（ベストエフォート、失敗は無視）。
// cleanupSession があればそれに任せ、無ければブリッジでセッションを閉じてから
// SessionService で永続データを削除し、削除できたらセッションカタログの変更を通知する。
async function teardownBoundSession(
  target: ScheduledTaskTarget,
  sessionId: string,
): Promise<void> {
  if (target.cleanupSession) {
    await target.cleanupSession(sessionId).catch(() => {});
  } else if (target.bridge) {
    await target.bridge.closeSession(sessionId).catch(() => {});
    const removed = await new SessionService(target.workspaceCwd, {
      runtimeBaseDir: target.runtimeBaseDir,
    })
      .removeSession(sessionId)
      .catch(() => false);
    if (removed) target.bridge.markSessionCatalogChanged?.();
  }
}

// 【補足】per_run モードのタスクを手動実行する: タスクの紐付けセッションを親とする子セッション
// （スレッド）を新規作成し、そこへ実行用プロンプトを送る。戻り値は子セッションの ID。
// 手順:
// 1. spawnOrAttach で子セッションを作成（指定モデルが適用できなければ失敗）
// 2. 表示名を「タスク名＋実行時刻」に設定（失敗しても続行）
// 3. sendPrompt でプロンプト送信。ターン完了は待たず、「プロンプトが受理された（onPromptAdmitted）」
//    時点か、ターンが先に失敗した時点まで待つ（Promise.race）
// 4. groupId があれば子セッションをそのグループに所属させる（失敗はログのみ）
// 途中で例外が出たら子セッションを片付けてから再送出する。
async function dispatchTaskToFreshSession(
  target: ScheduledTaskTarget,
  task: DurableCronTask,
): Promise<string> {
  const { bridge } = target;
  const sendPrompt = bridge?.sendPrompt?.bind(bridge);
  if (!bridge || !sendPrompt || !task.sessionId) {
    throw new Error('Fresh-session dispatch is unavailable for this task');
  }
  const triggeredAt = task.lastFiredAt ?? Date.now();
  const child = await runWithScheduledTaskTarget(target, () =>
    bridge.spawnOrAttach({
      workspaceCwd: target.workspaceCwd,
      ...(task.modelServiceId ? { modelServiceId: task.modelServiceId } : {}),
      sessionScope: 'thread',
      parentSessionId: task.sessionId,
      sourceType: SCHEDULED_TASK_RUN_SOURCE_TYPE,
      sourceId: scheduledTaskRunSourceId(task.id),
    }),
  );
  try {
    if (task.modelServiceId && child.modelApplied === false) {
      throw new Error(
        `Scheduled task model selection failed: ${task.modelServiceId}`,
      );
    }
    try {
      bridge.updateSessionMetadata(child.sessionId, {
        displayName: scheduledTaskRunSessionName(
          task.name ?? task.prompt,
          triggeredAt,
        ),
        titleSource: 'auto',
      });
    } catch {
      // The prompt can still run with the generated session id as its label.
      // 生成されたセッション ID をラベルにしたままでも、プロンプトは実行できる。
    }
    // 【補足】外部から resolve できる Promise を作るイディオム。`!`（確定代入アサーション）は
    // 「Promise のコンストラクタ内で必ず代入される」とコンパイラに伝えるためのもの。
    let markPromptAdmitted!: () => void;
    const promptAdmitted = new Promise<void>((resolve) => {
      markPromptAdmitted = resolve;
    });
    const turn = sendPrompt(
      child.sessionId,
      {
        sessionId: child.sessionId,
        prompt: [
          {
            type: 'text',
            text: buildScheduledTaskRunPrompt({
              id: task.id,
              name: task.name,
              cron: task.cron,
              prompt: task.prompt,
              triggeredAt,
              trigger: 'manual',
              ...(task.gate ? { gate: task.gate } : {}),
            }),
          },
        ],
      },
      undefined,
      {
        onPromptAdmitted: markPromptAdmitted,
      },
    );
    // 【補足】ターン全体の失敗は後からでもログに残す（未処理の Promise 拒否にしないため）。
    void turn.catch((error) => {
      writeStderrLine(
        `qwen serve: scheduled-task session ${child.sessionId} prompt failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    await Promise.race([
      promptAdmitted,
      turn.then(
        () => undefined,
        (error) => Promise.reject(error),
      ),
    ]);
    if (task.groupId) {
      try {
        await runWithScheduledTaskTarget(target, () =>
          createSessionOrganizationService(
            target.workspaceCwd,
          ).updateSessionOrganization(child.sessionId, {
            groupId: task.groupId,
            color: null,
          }),
        );
        bridge.markSessionCatalogChanged?.();
      } catch (error) {
        writeStderrLine(
          `qwen serve: scheduled-task session ${child.sessionId} could not be assigned to group ${task.groupId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    await teardownBoundSession(target, child.sessionId);
    throw error;
  }
  return child.sessionId;
}

/**
 * Resolves the target workspace for one request. Returns null when it can't be
 * resolved (unknown or untrusted `:workspace`), in which case the resolver has
 * ALREADY sent the error response and the handler must just return.
 *
 * 日本語
 * 1 つのリクエストの対象ワークスペースを解決する。解決できない（`:workspace` が未知または未信頼）
 * 場合は null を返す。そのときリゾルバーは「既に」エラー応答を送っているので、ハンドラーは
 * 単に return すればよい。
 */
type ResolveScheduledTaskTarget = (
  req: Request,
  res: Response,
) => ScheduledTaskTarget | null;

// 【補足】共通 CRUD ルート登録関数の依存。resolveTarget がリクエストごとの対象ワークスペースを
// 決める（修飾なし版は常にプライマリ、修飾付き版は :workspace から解決）。
// safeBody はリクエストボディを安全にオブジェクトとして取り出す関数、
// channelDeliveryAuthorizations はチャネル配信先（delivery）を使ってよいかの認可ストア。
interface RegisterScheduledTaskCrudRoutesDeps {
  /** Path prefix the five routes mount under: `''` for the primary
   * (unqualified) surface, `'/workspaces/:workspace'` for the qualified one.
   * （5 つのルートをマウントするパスのプレフィックス。プライマリ（修飾なし）用は `''`、
   * 修飾付き用は `'/workspaces/:workspace'`。） */
  prefix: string;
  resolveTarget: ResolveScheduledTaskTarget;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
}

// 【補足】修飾なし版（プライマリワークスペース用）の依存。boundWorkspace はプライマリの cwd、
// getRuntime は現在のプライマリランタイム（あれば世代チェック等に使う）。
interface RegisterScheduledTasksRoutesDeps {
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  /**
   * Session bridge used to mint or validate a task session. When absent,
   * creates without `sessionId` remain unbound.
   * （タスク用セッションの作成や検証に使うセッションブリッジ。無い場合、`sessionId` なしの
   * 作成は紐付けなしのままになる。）
   */
  bridge?: ScheduledTasksSessionBridge;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  getRuntime?: () => WorkspaceRuntime | undefined;
  cleanupSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<unknown>;
  workspaceRegistry?: WorkspaceRegistry;
}

interface RegisterWorkspaceQualifiedScheduledTasksRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  /**
   * When true, a task created through a qualified route binds to a dedicated
   * session in the target workspace (its bridge mints one). Must mirror the
   * primary surface's `bridge` gate — the daemon only keeps bound sessions
   * resident + rehydrated when scheduled-task session management is on, so
   * binding without it would leave the task firing in a session nothing
   * revives. Off → tasks are created unbound (shared-owner firing).
   *
   * （true のとき、修飾付きルート経由で作成したタスクは対象ワークスペース内の専用セッションに
   * 紐付く（そのブリッジがセッションを作る）。プライマリ側の `bridge` ゲートと揃える必要がある —
   * デーモンはスケジュールタスクのセッション管理が有効なときだけ紐付けセッションを常駐・再水和
   * （rehydrate）させるので、無効なのに紐付けると、誰も復活させないセッションでタスクが発火し続けてしまう。
   * false → タスクは紐付けなし（共有オーナーによる発火）で作成される。）
   */
  manageScheduledTaskSessions: boolean;
  cleanupSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<unknown>;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

// 【補足】対象ワークスペースの runtimeBaseDir を有効にした状態で fn を実行する。
// Storage.runWithResolvedRuntimeBaseDir は非同期コンテキスト（AsyncLocalStorage 系）にベースディレクトリを
// 載せ、その中で行うファイル操作（cron ファイル等）が正しいディレクトリを向くようにする。
// `Awaited<T>` は「T が Promise ならその中身の型」を表すユーティリティ型。
async function runWithScheduledTaskTarget<T>(
  target: ScheduledTaskTarget,
  fn: () => T | Promise<T>,
): Promise<Awaited<T>> {
  const result =
    target.runtimeBaseDir === undefined
      ? fn()
      : Storage.runWithResolvedRuntimeBaseDir(target.runtimeBaseDir, fn);
  return (await result) as Awaited<T>;
}

/** On-the-wire task shape — normalizes the optional on-disk fields so the
 * client never has to special-case `undefined` name/enabled/runs.
 * （通信上のタスク形状。ディスク上の任意フィールドを正規化し、クライアントが name/enabled/runs の
 * `undefined` を特別扱いしなくて済むようにする。） */
// 【補足】ディスク上の DurableCronTask を API 応答用に変換したもの（変換は下の toView()）。
// 省略可能なフィールドを null や [] に揃えるのが主目的。
interface ScheduledTaskView {
  id: string;
  name: string | null;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  sessionId: string | null;
  sessionMode: 'persistent' | 'per_run';
  modelServiceId: string | null;
  groupId: string | null;
  runs: CronTaskRun[];
  delivery?: CronTaskDelivery;
  /** The gate command, or null for an ungated task. （ゲートコマンド。ゲートなしのタスクでは null。） */
  gate: string | null;
  /** Summary of the gate's recent runs; null until the gate first ran. （ゲートの最近の実行の要約。ゲートが初めて実行されるまでは null。） */
  gateStatus: CronGateStatus | null;
}

// 【補足】ゲートは繰り返しタスク専用であることを示すエラーメッセージ（作成・更新の両方で使う）。
// 単発タスクだと、ゲートが何も出力しなかった場合に何も配信されないままタスクが消費されてしまうため。
const GATE_REQUIRES_RECURRING_MESSAGE =
  'A gate needs a recurring task: a one-shot whose gate prints nothing would be consumed with nothing delivered';

/** Next scheduled fire (epoch ms) for an enabled task, or null when the task
 * is disabled (it won't fire) or its cron can't be projected. A GET-time
 * snapshot the client counts down against — kept server-side so every cron
 * shape (including hand-written ones) uses core's single next-fire authority,
 * with no cron parser shipped to the browser. Uses the scheduler's jittered
 * fire time (`nextDurableFireMs`), not the bare cron boundary, so the countdown
 * matches when the task actually fires (the tick offsets each fire by a
 * deterministic per-task jitter of up to the jitter window).
 *
 * 日本語
 * 有効なタスクの次回発火時刻（エポックミリ秒）。タスクが無効（発火しない）か、cron から
 * 次回を算出できない場合は null。GET 時点のスナップショットで、クライアントはこれを基準に
 * カウントダウンする。サーバー側で計算することで、どんな cron 形式（手書きのものも含む）でも
 * core の唯一の次回発火計算に従い、ブラウザに cron パーサーを載せずに済む。cron の境界そのものではなく
 * スケジューラーのジッター付き発火時刻（`nextDurableFireMs`）を使うので、カウントダウンは実際の発火と一致する
 * （tick は各発火を、タスクごとに決定的なジッター（最大でジッター窓まで）だけずらす）。 */
function computeNextRunAt(task: DurableCronTask): number | null {
  if (task.enabled === false) return null;
  return nextDurableFireMs(task);
}

function toView(task: DurableCronTask): ScheduledTaskView {
  return {
    id: task.id,
    name:
      typeof task.name === 'string' && task.name.length > 0 ? task.name : null,
    cron: task.cron,
    prompt: task.prompt,
    recurring: task.recurring,
    // Absent enabled defaults to enabled — tool-created tasks never write it.
    // A legacy guarded task (isolated run mode + precondition, both removed) is
    // reported as NOT runnable — `enabled: false` with no `nextRunAt` — so the
    // management UI never shows it as active or offers a Run affordance for a
    // task the scheduler refuses to fire. Fail closed on the read path too, not
    // just the tick. `POST /:id/run` rejects it as a second guard.
    // enabled が無ければ有効扱い — ツールで作られたタスクはこれを書かない。
    // 旧形式のガード付きタスク（isolated 実行モード＋前提条件。どちらも廃止済み）は「実行不可」
    // として報告する — `enabled: false` かつ `nextRunAt` なし。これにより、スケジューラーが発火を
    // 拒否するタスクを管理 UI が有効と表示したり「実行」操作を出したりしない。tick だけでなく
    // 読み取り経路でもフェイルクローズ（fail closed）にする。`POST /:id/run` も二重のガードとして拒否する。
    enabled: task.enabled !== false && !taskHasLegacyCondition(task),
    createdAt: task.createdAt,
    lastFiredAt: task.lastFiredAt,
    nextRunAt: taskHasLegacyCondition(task) ? null : computeNextRunAt(task),
    // The task's bound session (its run-history transcript), or null for an
    // unbound tool-created/legacy task.
    // タスクの紐付けセッション（その実行履歴のトランスクリプト）。ツール作成／旧形式の
    // 紐付けなしタスクでは null。
    sessionId:
      typeof task.sessionId === 'string' && task.sessionId.length > 0
        ? task.sessionId
        : null,
    sessionMode: task.sessionMode === 'per_run' ? 'per_run' : 'persistent',
    modelServiceId: task.modelServiceId ?? null,
    groupId: task.groupId ?? null,
    // Absent runs (tool-created / never-fired) normalizes to [] so the client
    // never special-cases undefined.
    // runs が無い（ツール作成／未発火）場合は [] に正規化し、クライアントが undefined を特別扱いしないようにする。
    runs: Array.isArray(task.runs) ? task.runs : [],
    ...(task.delivery !== undefined ? { delivery: task.delivery } : {}),
    gate:
      typeof task.gate === 'string' && task.gate.length > 0 ? task.gate : null,
    gateStatus: task.gateStatus ?? null,
  };
}

// Same validation cron_create runs: parseCron rejects malformed syntax,
// nextFireTime rejects expressions that parse but never match a real date
// (e.g. "0 0 30 2 *") — which would otherwise persist a task that silently
// never fires. Returns an error message, or null when valid.
// cron_create と同じ検証: parseCron は構文の誤りを拒否し、nextFireTime は構文上は正しいが
// 実在の日付に一致しない式（例: "0 0 30 2 *" = 2 月 30 日）を拒否する — さもないと
// 黙って一度も発火しないタスクが保存されてしまう。エラーメッセージを返し、妥当なら null。
function validateCron(cron: string): string | null {
  try {
    parseCron(cron);
    nextFireTime(cron, new Date());
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * A canonical string for a cron expression's *effective* schedule, so two
 * expressions that fire identically compare equal regardless of surface form
 * (`0 9 * * *` vs `00 9 * * *`, extra whitespace, `7` vs `0` for Sunday). Used
 * to decide whether a PATCH genuinely changed the schedule before re-seating
 * the anchor. Returns null when the cron can't be parsed. The `*`-vs-full-range
 * wildness flags are included because dom/dow wildness changes cron's firing
 * semantics even when the expanded sets match.
 *
 * 日本語
 * cron 式の「実効的な」スケジュールを表す正規化文字列。表記が違っても同じように発火する 2 つの式
 * （`0 9 * * *` と `00 9 * * *`、余分な空白、日曜日の `7` と `0`）が等しく比較されるようにする。
 * PATCH で起点（anchor）を据え直す前に、スケジュールが本当に変わったかを判断するのに使う。
 * cron を解析できなければ null を返す。`*` と全範囲指定の「ワイルド」フラグも含めるのは、
 * 展開後の集合が同じでも、日（dom）／曜日（dow）のワイルドさで cron の発火の意味が変わるため。
 *
 * 【補足】出力例: "0|9|1,2,...,31|1,...,12|0,...,6|W|W"（分|時|日|月|曜日|domワイルド|dowワイルド）。
 * 標準 cron では日と曜日が両方指定されると OR 条件になるため、ワイルドかどうかが意味を持つ。
 */
function canonicalCron(cron: string): string | null {
  try {
    const f = parseCron(cron);
    const s = (set: Set<number>) => [...set].sort((a, b) => a - b).join(',');
    return [
      s(f.minute),
      s(f.hour),
      s(f.dayOfMonth),
      s(f.month),
      s(f.dayOfWeek),
      f.domIsWild ? 'W' : '',
      f.dowIsWild ? 'W' : '',
    ].join('|');
  } catch {
    return null;
  }
}

// 【補足】クエリ `?expectedSessionId=` で指定される「対象タスクが紐付いているはずのセッション」。
// 同じファイル内にタスク ID が重複し得る（【推測】手編集や旧バージョンが書いたファイルなど）ため、
// 紐付けセッションも合わせて指定することで操作対象を一意に特定する（楽観的な所有者チェック）。
// provided=false は未指定（ID だけで照合）、sessionId=null は「紐付けなしのタスク」を期待する意味。
interface ExpectedScheduledTaskOwner {
  provided: boolean;
  sessionId: string | null;
}

// 【補足】クエリから expectedSessionId を読み取る。`expectedSessionId[...]=` のような配列・オブジェクト形式
// （Express のクエリパーサーが解釈するもの）や文字列以外は 400 で拒否する。空文字は null（紐付けなし）を意味する。
function readExpectedScheduledTaskOwner(
  req: Request,
  res: Response,
): ExpectedScheduledTaskOwner | undefined {
  const hasBracketedSelector = Object.keys(req.query).some((key) =>
    key.startsWith('expectedSessionId['),
  );
  const value = req.query['expectedSessionId'];
  if (hasBracketedSelector) {
    res.status(400).json({
      error: 'expectedSessionId must be a single session id or an empty value',
      code: 'invalid_expected_session_id',
    });
    return undefined;
  }
  if (value === undefined) return { provided: false, sessionId: null };
  if (typeof value !== 'string') {
    res.status(400).json({
      error: 'expectedSessionId must be a single session id or an empty value',
      code: 'invalid_expected_session_id',
    });
    return undefined;
  }
  return { provided: true, sessionId: value || null };
}

// 【補足】削除観測（deletion observation）で使う削除 ID を作る。期待する所有者が指定されていれば
// `[sessionId, id]` の JSON、未指定なら旧形式のタスク ID ベースの削除 ID。
function scheduledTaskDeletionGuardId(
  id: string,
  expectedOwner: ExpectedScheduledTaskOwner,
): string {
  return expectedOwner.provided
    ? JSON.stringify([expectedOwner.sessionId, id])
    : cronTaskLegacyDeletionId(id);
}

// 【補足】ID（と、指定されていれば期待する紐付けセッション）に一致するタスクの添字を探す。
// 一致がちょうど 1 件なら index を返し、0 件なら -1、2 件以上なら -1 と ambiguous=true を返す
// （曖昧なまま操作すると別のタスクを書き換えてしまうため）。
function findScheduledTaskIndex(
  tasks: readonly DurableCronTask[],
  id: string,
  expectedOwner: ExpectedScheduledTaskOwner,
): { index: number; ambiguous: boolean } {
  let index = -1;
  let matches = 0;
  for (const [candidateIndex, task] of tasks.entries()) {
    if (task.id !== id) continue;
    if (
      expectedOwner.provided &&
      (task.sessionId ?? null) !== expectedOwner.sessionId
    ) {
      continue;
    }
    index = candidateIndex;
    matches += 1;
  }
  return { index: matches === 1 ? index : -1, ambiguous: matches > 1 };
}

// 【補足】ID が曖昧なら 409 を送って true を返す（呼び出し側は true なら return する）。
function sendAmbiguousScheduledTaskIdError(
  res: Response,
  ambiguous: boolean,
): boolean {
  if (!ambiguous) return false;
  res.status(409).json({
    error: 'Scheduled task id is ambiguous; retry with its expectedSessionId',
    code: 'ambiguous_scheduled_task_id',
  });
  return true;
}

// 【補足】ブリッジが過負荷（SystemOverloadedError。負荷率やイベントループ遅延が閾値超え）で
// 新しいセッション作成を拒否したときの応答。503 と Retry-After: 15 秒を返し、原因を stderr に記録する。
function sendScheduledTaskOverload(
  res: Response,
  error: SystemOverloadedError,
  route: string,
): void {
  writeStderrLine(
    `qwen serve: ${route} load admission rejected (reason=${error.reason}, loadRatio=${error.loadRatio}, eventLoopLagP99Ms=${error.eventLoopLagP99Ms})`,
  );
  res.set('Retry-After', '15');
  res.status(503).json({
    error: error.message,
    code: 'system_overloaded',
    reason: error.reason,
    loadRatio: error.loadRatio,
    eventLoopLagP99Ms: error.eventLoopLagP99Ms,
  });
}

// 【補足】スケジュールタスクの共通 CRUD ルート 5 本を登録する。
//   GET    {prefix}/scheduled-tasks          一覧
//   POST   {prefix}/scheduled-tasks          作成
//   PATCH  {prefix}/scheduled-tasks/:id      更新
//   DELETE {prefix}/scheduled-tasks/:id      削除
//   POST   {prefix}/scheduled-tasks/:id/run  手動実行
// registerScheduledTasksRoutes（prefix=''）と registerWorkspaceQualifiedScheduledTasksRoutes
// （prefix='/workspaces/:workspace'）の両方から呼ばれる。
function registerScheduledTaskCrudRoutes(
  app: Application,
  deps: RegisterScheduledTaskCrudRoutesDeps,
): void {
  const {
    prefix,
    resolveTarget,
    mutate,
    safeBody,
    channelDeliveryAuthorizations,
  } = deps;
  const base = `${prefix}/scheduled-tasks`;

  // 【補足】ハンドラーを包む高階関数。リクエストごとに:
  // 1. resolveTarget で対象ワークスペースを解決（失敗時はリゾルバーが応答済み）
  // 2. activity ゲートがあればその中で実行（デーモン停止（drain）中は新規作業を拒否し、
  //    実行中の作業は停止処理が待つ）
  // 3. 世代が閉じていないことを確認してから本来のハンドラーを呼ぶ
  // drain 由来のエラーは sendActivityGateError で応答に変換する。
  const withTarget =
    (
      handler: (
        req: Request,
        res: Response,
        target: ScheduledTaskTarget,
      ) => Promise<void>,
    ): RequestHandler =>
    async (req, res) => {
      const target = resolveTarget(req, res);
      if (!target) return;
      const operation = async () => {
        if (!requireOpenGeneration(target, res)) return;
        await handler(req, res, target);
      };
      try {
        if (target.activity) {
          await target.activity.run(operation);
        } else {
          await operation();
        }
      } catch (error) {
        if (sendActivityGateError(res, error)) return;
        throw error;
      }
    };

  // ── List ──────────────────────────────────────────────────────────
  // ── 一覧 ──
  // 【補足】cron ファイルを読み、各タスクを toView() で API 形式に変換して `{ v: 1, tasks }` を返す。
  // 【推測】v はレスポンス形式のバージョン番号。
  app.get(
    base,
    withTarget(async (_req, res, target) => {
      try {
        const tasks = await runWithScheduledTaskTarget(target, () =>
          readCronTasks(target.workspaceCwd),
        );
        if (!requireOpenGeneration(target, res)) return;
        res.status(200).json({ v: 1, tasks: tasks.map(toView) });
      } catch (err) {
        if (sendActivityGateError(res, err)) return;
        // A malformed/corrupt file throws (fix-or-delete contract) rather than
        // reading as empty — surface it instead of hiding the user's tasks
        // behind a silent [].
        // 不正／破損したファイルは空として読まず例外を投げる（「直すか消すか」の契約）—
        // 黙って [] を返してユーザーのタスクを隠すのではなく、エラーとして表に出す。
        writeStderrLine(
          `qwen serve: GET ${base} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(500).json({
          error:
            'Failed to read scheduled tasks (the tasks file may be corrupt)',
          code: 'scheduled_tasks_read_failed',
        });
      }
    }),
  );

  // ── Create ────────────────────────────────────────────────────────
  // ── 作成 ──
  // 【補足】処理の流れ:
  // 1. ボディの各フィールドを検証（cron, prompt, name, recurring, enabled, sessionMode,
  //    modelServiceId, groupId, sessionId, delivery, 廃止フィールド, gate）。不正なら 400
  // 2. sessionId 指定あり → 既存セッションに紐付けて作成（createScheduledTaskWithExistingSession）
  // 3. 指定なし・ブリッジあり → タスク専用セッションを新規作成（sourceType 'scheduled_task'）して紐付け
  //    指定なし・ブリッジなし → 紐付けなしで作成
  // 4. ロック下で上限・ID 重複を確認しながら cron ファイルに追記
  // 5. 失敗・競合時は作ったセッションを片付け、世代閉鎖時は追記もロールバック
  // 6. delivery 付きならチャネル配信の認可を登録し、201 で作成したタスクを返す
  // mutate() は非厳格ゲート（ファイル冒頭の説明参照）。
  app.post(
    base,
    mutate(),
    withTarget(async (req, res, target) => {
      const { workspaceCwd, bridge } = target;
      const body = safeBody(req);

      const cron = typeof body['cron'] === 'string' ? body['cron'].trim() : '';
      if (cron.length === 0) {
        res.status(400).json({
          error: '`cron` is required and must be a non-empty string',
          code: 'invalid_cron',
        });
        return;
      }
      if (cron.length > MAX_CRON_LENGTH) {
        res.status(400).json({
          error: `\`cron\` exceeds ${MAX_CRON_LENGTH}-character limit`,
          code: 'invalid_cron',
        });
        return;
      }
      const cronError = validateCron(cron);
      if (cronError) {
        res.status(400).json({ error: cronError, code: 'invalid_cron' });
        return;
      }

      const prompt =
        typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
      if (prompt.length === 0) {
        res.status(400).json({
          error: '`prompt` is required and must be a non-empty string',
          code: 'invalid_prompt',
        });
        return;
      }
      if (prompt.length > MAX_PROMPT_LENGTH) {
        res.status(400).json({
          error: `\`prompt\` exceeds ${MAX_PROMPT_LENGTH}-character limit`,
          code: 'invalid_prompt',
        });
        return;
      }

      const nameResult = parseNameField(body['name']);
      if (nameResult.error) {
        res.status(400).json({ error: nameResult.error, code: 'invalid_name' });
        return;
      }

      if (
        body['recurring'] !== undefined &&
        typeof body['recurring'] !== 'boolean'
      ) {
        res.status(400).json({
          error: '`recurring` must be a boolean',
          code: 'invalid_recurring',
        });
        return;
      }
      if (
        body['enabled'] !== undefined &&
        typeof body['enabled'] !== 'boolean'
      ) {
        res.status(400).json({
          error: '`enabled` must be a boolean',
          code: 'invalid_enabled',
        });
        return;
      }
      const sessionMode =
        body['sessionMode'] === undefined ? 'persistent' : body['sessionMode'];
      if (sessionMode !== 'persistent' && sessionMode !== 'per_run') {
        res.status(400).json({
          error: '`sessionMode` must be "persistent" or "per_run"',
          code: 'invalid_session_mode',
        });
        return;
      }
      const modelServiceId = body['modelServiceId'];
      if (
        modelServiceId !== undefined &&
        !isValidCronTaskRoutingId(modelServiceId)
      ) {
        res.status(400).json({
          error: `\`modelServiceId\` must be a non-empty string of at most ${MAX_ROUTING_ID_LENGTH} characters without control characters`,
          code: 'invalid_model_service_id',
        });
        return;
      }
      const groupId = body['groupId'];
      if (groupId !== undefined && !isValidCronTaskRoutingId(groupId)) {
        res.status(400).json({
          error: `\`groupId\` must be a non-empty string of at most ${MAX_ROUTING_ID_LENGTH} characters without control characters`,
          code: 'invalid_group_id',
        });
        return;
      }
      // 【補足】モデル指定とグループ指定は、発火ごとに子セッションを作る per_run でのみ意味を持つ。
      if (
        sessionMode !== 'per_run' &&
        (modelServiceId !== undefined || groupId !== undefined)
      ) {
        res.status(400).json({
          error:
            '`modelServiceId` and `groupId` are only supported when `sessionMode` is "per_run"',
          code: 'session_routing_requires_per_run',
        });
        return;
      }
      // 【補足】指定されたセッショングループが実在するかを確認する。
      if (typeof groupId === 'string') {
        const groups = await runWithScheduledTaskTarget(target, () =>
          createSessionOrganizationService(workspaceCwd).listGroups(),
        );
        if (!groups.groups.some((group) => group.id === groupId)) {
          res.status(400).json({
            error: `Group not found: ${groupId}`,
            code: 'group_not_found',
          });
          return;
        }
      }
      // 【補足】呼び出し側が指定したセッション ID を解析する。kind は 'valid' / 'invalid' / 未指定 の
      // 判別可能なユニオン。'valid' なら既存セッションへの紐付けとして扱う。
      const parsedSessionId = parseCallerSuppliedSessionId(body['sessionId']);
      if (parsedSessionId.kind === 'invalid') {
        res.status(400).json({
          error:
            '`sessionId` must be an RFC UUID v1-v5 (e.g. "550e8400-e29b-41d4-a716-446655440000")',
          code: 'invalid_session_id',
        });
        return;
      }
      const providedSessionId =
        parsedSessionId.kind === 'valid'
          ? parsedSessionId.sessionId
          : undefined;
      // 【補足】delivery（実行結果をチャネル（チャット連携等）へ配信する設定）を解析する。
      // 解析エラー（ChannelDeliveryError）は 400、それ以外の例外は想定外として再送出する。
      let delivery: PublicChannelDelivery | undefined;
      if (body['delivery'] !== undefined) {
        try {
          delivery = parseChannelDelivery(body['delivery']);
        } catch (err) {
          if (!isChannelDeliveryError(err)) throw err;
          res.status(400).json({ error: err.message, code: err.code });
          return;
        }
      }
      if (sessionMode === 'per_run' && delivery !== undefined) {
        res.status(400).json({
          error: 'Per-run sessions do not support channel delivery',
          code: 'session_mode_delivery_unsupported',
        });
        return;
      }
      // 【補足】廃止されたフィールド（runMode, condition）が送られてきたら、黙って無視せず 400 で知らせる。
      const removedField = findRemovedTaskField(body);
      if (removedField) {
        res.status(400).json(removedFieldError(removedField));
        return;
      }
      // 【補足】recurring / enabled は未指定なら true（明示的に false のときだけ false）。
      const recurring = body['recurring'] !== false;
      const enabled = body['enabled'] !== false;
      // 【補足】gate は null も「ゲートなし」として扱う。gateCommandError がコマンドの形式を検証する。
      let gate: string | undefined;
      if (body['gate'] !== undefined && body['gate'] !== null) {
        const gateError = gateCommandError(body['gate']);
        if (gateError) {
          res
            .status(400)
            .json({ error: `\`gate\` ${gateError}`, code: 'invalid_gate' });
          return;
        }
        gate = (body['gate'] as string).trim();
        if (!recurring) {
          res.status(400).json({
            error: GATE_REQUIRES_RECURRING_MESSAGE,
            code: 'gate_requires_recurring',
          });
          return;
        }
      }
      const taskId = generateCronTaskId();

      // 【補足】per_run は子セッションを作ってプロンプトを送れるブリッジが必須。
      if (sessionMode === 'per_run' && (!bridge || !bridge.sendPrompt)) {
        res.status(409).json({
          error: 'Fresh-session dispatch is not available for this workspace',
          code: 'session_mode_unavailable',
        });
        return;
      }

      // 【補足】既存セッション紐付けの経路。検証・永続化・追記はすべて
      // createScheduledTaskWithExistingSession に任せ、ここでは結果を HTTP 応答に変換する。
      // workspace_runtime_unavailable は一時的な状態なので Retry-After: 1 を付ける。
      if (providedSessionId !== undefined) {
        try {
          const task = await createScheduledTaskWithExistingSession(
            target,
            {
              sessionId: providedSessionId,
              cron,
              prompt,
              recurring,
              enabled,
              sessionMode,
              ...(typeof modelServiceId === 'string' ? { modelServiceId } : {}),
              ...(typeof groupId === 'string' ? { groupId } : {}),
              ...(delivery !== undefined ? { delivery } : {}),
              ...(nameResult.value !== undefined
                ? { name: nameResult.value }
                : {}),
              ...(gate !== undefined ? { gate } : {}),
            },
            { source: 'rest' },
          );
          // 【補足】配信先付きタスクなら、そのセッションがこのタスクの発火時に配信先へ送ってよいことを
          // 認可ストア（packages/cli/src/serve/channel-delivery-authorization.ts）に登録する。
          if (task.delivery && task.sessionId) {
            channelDeliveryAuthorizations?.registerScheduledTask(workspaceCwd, {
              sessionId: task.sessionId,
              taskId: task.id,
              target: task.delivery.target,
              recurring: task.recurring,
              lastFiredAt: task.lastFiredAt ?? undefined,
            });
          }
          res.status(201).json(toView(task));
        } catch (error) {
          if (error instanceof ExistingSessionScheduledTaskCreateError) {
            if (error.code === 'workspace_runtime_unavailable') {
              res.set('Retry-After', '1');
            }
            res
              .status(error.status)
              .json({ error: error.message, code: error.code });
            return;
          }
          if (sendActivityGateError(res, error)) return;
          if (sendGenerationClosedError(res, error)) return;
          writeStderrLine(
            `qwen serve: POST ${base} failed to create a task for session '${providedSessionId}': ${error instanceof Error ? error.message : String(error)}`,
          );
          res.status(500).json({
            error: 'Failed to create scheduled task',
            code: 'scheduled_tasks_write_failed',
          });
        }
        return;
      }

      // 【補足】新規セッション作成の経路。sessionMintedHere は「このリクエストでセッションを作った」印で、
      // 失敗時にそのセッションだけを片付けるために使う。
      let boundSessionId: string | undefined;
      let sessionMintedHere = false;
      if (bridge) {
        // Best-effort pre-check; the write-lock checks below are authoritative.
        // ベストエフォートの事前チェック。正式な判定は下の書き込みロック内のチェック。
        // 【補足】上限超過が明らかなら、無駄にセッションを作る前に断る。
        try {
          const tasks = await runWithScheduledTaskTarget(target, () =>
            readCronTasks(workspaceCwd),
          );
          if (tasks.length >= MAX_SCHEDULED_TASKS) {
            res.status(409).json({
              error: `Maximum number of scheduled tasks (${MAX_SCHEDULED_TASKS}) reached`,
              code: 'max_tasks_reached',
            });
            return;
          }
        } catch {
          // Read failure → skip the pre-check; the write below is authoritative.
          // 読み込み失敗 → 事前チェックを飛ばす。正式な判定は下の書き込み。
        }
        if (!requireOpenGeneration(target, res)) return;
        // 【補足】タスク専用セッションを作成する。sourceType/sourceId でタスクとの対応を記録し、
        // 作成後に世代が閉じていたら即座に片付ける。表示名の設定は失敗しても続行する。
        try {
          const session = await runWithScheduledTaskTarget(target, () =>
            bridge.spawnOrAttach({
              workspaceCwd,
              sessionScope: 'thread',
              sourceType: 'scheduled_task',
              sourceId: taskId,
            }),
          );
          boundSessionId = session.sessionId;
          sessionMintedHere = true;
          if (!requireOpenGeneration(target, res)) {
            await teardownBoundSession(target, boundSessionId);
            return;
          }
          try {
            await runWithScheduledTaskTarget(target, async () =>
              bridge.updateSessionMetadata(boundSessionId!, {
                displayName: scheduledTaskSessionName(
                  nameResult.value ?? prompt,
                ),
                titleSource: 'auto',
              }),
            );
          } catch {
            // metadata update is non-critical
            // メタデータ更新は致命的ではない
          }
        } catch (err) {
          if (sendActivityGateError(res, err)) return;
          if (sendGenerationClosedError(res, err)) return;
          if (err instanceof SystemOverloadedError) {
            sendScheduledTaskOverload(res, err, `POST ${base}`);
            return;
          }
          writeStderrLine(
            `qwen serve: POST ${base} failed to create the task's session: ${err instanceof Error ? err.message : String(err)}`,
          );
          res.status(500).json({
            error: "Failed to create the task's session",
            code: 'scheduled_tasks_session_failed',
          });
          return;
        }
      }

      const now = Date.now();
      // withTaskGate keeps the downgrade fuse (`condition`) in step with the gate.
      // withTaskGate はダウングレード用のヒューズ（`condition`）をゲートと整合させる。
      const task: DurableCronTask = withTaskGate(
        {
          id: taskId,
          cron,
          prompt,
          recurring,
          createdAt: now,
          // Pin to the creation minute so the scheduler can't fire during the
          // minute the task was created — same guard cronScheduler.create uses.
          // 作成した分（minute）の頭に固定し、タスクを作成したその分のうちにスケジューラーが
          // 発火させないようにする — cronScheduler.create と同じガード。
          lastFiredAt: now - (now % 60_000),
          enabled,
          sessionMode,
          ...(typeof modelServiceId === 'string' ? { modelServiceId } : {}),
          ...(typeof groupId === 'string' ? { groupId } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
          ...(boundSessionId !== undefined
            ? {
                sessionId: boundSessionId,
              }
            : {}),
          ...(nameResult.value !== undefined ? { name: nameResult.value } : {}),
        },
        gate,
      );

      // Best-effort teardown of the just-minted session when the create can't be
      // committed. closeSession only tears down the live child; removeSession also
      // deletes the persisted transcript/title record — both are needed, or a
      // rejected create (the loser of a concurrent create at the cap boundary,
      // which passes the pre-check but loses the authoritative write) would leave
      // a named session in the list with no owning task.
      // 作成を確定できなかったとき、作ったばかりのセッションをベストエフォートで破棄する。
      // closeSession は稼働中の子プロセスを止めるだけで、removeSession は永続化された
      // トランスクリプト／タイトル記録も削除する — 両方必要。さもないと拒否された作成
      // （上限ぎりぎりでの同時作成の敗者。事前チェックは通ったが正式な書き込みで負けたもの）が、
      // 所有タスクの無い名前付きセッションを一覧に残してしまう。
      const rollbackSession = async () => {
        if (boundSessionId !== undefined && sessionMintedHere) {
          await teardownBoundSession(target, boundSessionId);
        }
      };

      // 【補足】updateCronTasks のコールバック内から結果を外へ伝えるためのフラグ群。
      // コールバックが入力配列をそのまま返すと「書き込みなし」となり、フラグで後から 409 に変換する。
      let overCap = false;
      let duplicateId = false;
      let rollbackBefore: DurableCronTask[] | undefined;
      let rollbackAfter: DurableCronTask[] | undefined;
      try {
        await runWithScheduledTaskTarget(target, () =>
          updateCronTasks(
            workspaceCwd,
            (tasks) => {
              if (tasks.some((candidate) => candidate.id === task.id)) {
                duplicateId = true;
                return tasks;
              }
              // Cap check under the write lock so two concurrent creates can't both
              // slip past a stale count. Returning the input unchanged is a no-op
              // (no write), which the flag below turns into a 409.
              // 上限チェックを書き込みロック下で行い、同時に 2 つの作成が古い件数を見て
              // 両方すり抜けることを防ぐ。入力をそのまま返すのは何もしない（書き込みなし）ことであり、
              // 下のフラグがそれを 409 に変換する。
              if (tasks.length >= MAX_SCHEDULED_TASKS) {
                overCap = true;
                return tasks;
              }
              rollbackBefore = tasks;
              rollbackAfter = [...tasks, task];
              return rollbackAfter;
            },
            { assertCanCommit: target.assertGenerationOpen },
          ),
        );
      } catch (err) {
        await rollbackSession();
        if (sendActivityGateError(res, err)) return;
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: POST ${base} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(500).json({
          error: 'Failed to create scheduled task',
          code: 'scheduled_tasks_write_failed',
        });
        return;
      }
      // 【補足】書き込み後に世代が閉じていたら（ランタイムの入れ替え等と競合）、追記とセッションを取り消す。
      if (rollbackBefore && rollbackAfter) {
        try {
          target.assertGenerationOpen?.();
        } catch (error) {
          await rollbackCronMutation(
            target,
            rollbackBefore,
            rollbackAfter,
            `POST ${base}`,
          );
          await rollbackSession();
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      if (duplicateId) {
        await rollbackSession();
        res.status(409).json({
          error:
            'The generated scheduled-task id already exists; retry creation',
          code: 'scheduled_task_id_conflict',
        });
        return;
      }
      if (overCap) {
        await rollbackSession();
        res.status(409).json({
          error: `Maximum number of scheduled tasks (${MAX_SCHEDULED_TASKS}) reached`,
          code: 'max_tasks_reached',
        });
        return;
      }
      if (task.delivery && task.sessionId) {
        channelDeliveryAuthorizations?.registerScheduledTask(workspaceCwd, {
          sessionId: task.sessionId,
          taskId: task.id,
          target: task.delivery.target,
          recurring: task.recurring,
          lastFiredAt: task.lastFiredAt ?? undefined,
        });
      }
      res.status(201).json(toView(task));
    }),
  );

  // ── Update (name / enabled / cron / prompt / recurring / delivery) ──
  // ── 更新（name / enabled / cron / prompt / recurring / delivery） ──
  // 【補足】部分更新（PATCH）。処理の流れ:
  // 1. ボディの各フィールドをロック外で事前検証し、patch（設定する値）と clearXxx（削除するフィールド）に振り分ける
  // 2. ロック下で対象タスクを探し、現在の状態に依存する拒否条件（旧形式・アーカイブ由来の無効化・
  //    per_run への変換可否・ゲートと単発の組み合わせなど）をフラグで記録
  // 3. 許可されれば新しいタスクを組み立て、必要に応じてスケジュールの起点（anchor）を据え直して書き込む
  // 4. ロック外でフラグを HTTP ステータスに変換して応答する
  // 【補足】`Partial<T>` は T の全フィールドを省略可能にしたユーティリティ型。
  app.patch(
    `${base}/:id`,
    mutate(),
    withTarget(async (req, res, target) => {
      const { workspaceCwd, bridge } = target;
      const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
      if (id.length === 0) {
        res
          .status(400)
          .json({ error: 'Task id is required', code: 'invalid_id' });
        return;
      }
      const expectedOwner = readExpectedScheduledTaskOwner(req, res);
      if (!expectedOwner) return;
      const body = safeBody(req);

      // Pre-validate every provided field OUTSIDE the write lock — cron parsing
      // and type checks don't need it, and validating inside the mutate callback
      // would mean holding the lock to reject a bad request.
      // 指定された全フィールドを書き込みロックの「外」で事前検証する — cron の解析や型チェックに
      // ロックは不要で、mutate コールバック内で検証すると、不正なリクエストを拒否するためだけに
      // ロックを保持することになる。
      // 【補足】missingGroupId は「指定グループが存在しない」ことを記録しておき、拒否するかはロック内で
      // 現在のタスクの groupId と比べて決める（既に同じ ID が設定済みなら再送として許容する）。
      const patch: Partial<DurableCronTask> = {};
      let clearName = false;
      let clearDelivery = false;
      let clearModelServiceId = false;
      let clearGroupId = false;
      let clearGate = false;
      let missingGroupId: string | undefined;

      const removedPatchField = findRemovedTaskField(body);
      if (removedPatchField) {
        res.status(400).json(removedFieldError(removedPatchField));
        return;
      }

      // 【補足】`'cron' in body` はキーの存在判定。キーが無ければ「変更しない」、
      // あれば値を検証する（PATCH の意味論）。
      if ('cron' in body) {
        const cron =
          typeof body['cron'] === 'string' ? body['cron'].trim() : '';
        if (cron.length === 0 || cron.length > MAX_CRON_LENGTH) {
          res.status(400).json({
            error: '`cron` must be a non-empty string within the length limit',
            code: 'invalid_cron',
          });
          return;
        }
        const cronError = validateCron(cron);
        if (cronError) {
          res.status(400).json({ error: cronError, code: 'invalid_cron' });
          return;
        }
        patch.cron = cron;
      }
      if ('prompt' in body) {
        const prompt =
          typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
        if (prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH) {
          res.status(400).json({
            error:
              '`prompt` must be a non-empty string within the length limit',
            code: 'invalid_prompt',
          });
          return;
        }
        patch.prompt = prompt;
      }
      if ('name' in body) {
        const nameResult = parseNameField(body['name']);
        if (nameResult.error) {
          res
            .status(400)
            .json({ error: nameResult.error, code: 'invalid_name' });
          return;
        }
        if (nameResult.value === undefined) {
          clearName = true;
        } else {
          patch.name = nameResult.value;
        }
      }
      if ('recurring' in body) {
        if (typeof body['recurring'] !== 'boolean') {
          res.status(400).json({
            error: '`recurring` must be a boolean',
            code: 'invalid_recurring',
          });
          return;
        }
        patch.recurring = body['recurring'];
      }
      if ('enabled' in body) {
        if (typeof body['enabled'] !== 'boolean') {
          res.status(400).json({
            error: '`enabled` must be a boolean',
            code: 'invalid_enabled',
          });
          return;
        }
        patch.enabled = body['enabled'];
      }
      if ('sessionMode' in body) {
        if (
          body['sessionMode'] !== 'persistent' &&
          body['sessionMode'] !== 'per_run'
        ) {
          res.status(400).json({
            error: '`sessionMode` must be "persistent" or "per_run"',
            code: 'invalid_session_mode',
          });
          return;
        }
        // The per-run admission checks live inside the mutation below, where the
        // task's CURRENT mode is known: the edit dialog re-sends the task's own
        // sessionMode on every PATCH, so gating on the raw value here would make
        // a prompt-only edit of an existing per_run task unsavable wherever
        // fresh-session dispatch is unavailable.
        // per_run の受け入れチェックは、タスクの「現在の」モードが分かる下の mutation 内にある。
        // 編集ダイアログは毎回の PATCH でタスク自身の sessionMode を再送するので、ここで生の値で
        // 判定すると、新規セッションへのディスパッチが使えない環境では、既存の per_run タスクの
        // プロンプトだけの編集すら保存できなくなってしまう。
        patch.sessionMode = body['sessionMode'];
      }
      // 【補足】modelServiceId / groupId / delivery / gate は null（や空文字）で「削除」を意味する。
      if ('modelServiceId' in body) {
        const value = body['modelServiceId'];
        if (value === null || value === '') {
          clearModelServiceId = true;
        } else if (!isValidCronTaskRoutingId(value)) {
          res.status(400).json({
            error: `\`modelServiceId\` must be null or a non-empty string of at most ${MAX_ROUTING_ID_LENGTH} characters without control characters`,
            code: 'invalid_model_service_id',
          });
          return;
        } else {
          patch.modelServiceId = value;
        }
      }
      if ('groupId' in body) {
        const value = body['groupId'];
        if (value === null || value === '') {
          clearGroupId = true;
        } else if (!isValidCronTaskRoutingId(value)) {
          res.status(400).json({
            error: `\`groupId\` must be null or a non-empty string of at most ${MAX_ROUTING_ID_LENGTH} characters without control characters`,
            code: 'invalid_group_id',
          });
          return;
        } else {
          const groups = await runWithScheduledTaskTarget(target, () =>
            createSessionOrganizationService(workspaceCwd).listGroups(),
          );
          if (!groups.groups.some((group) => group.id === value)) {
            missingGroupId = value;
          }
          patch.groupId = value;
        }
      }
      if ('delivery' in body) {
        if (body['delivery'] === null) {
          clearDelivery = true;
        } else {
          try {
            patch.delivery = parseChannelDelivery(body['delivery']);
          } catch (err) {
            if (!isChannelDeliveryError(err)) throw err;
            res.status(400).json({ error: err.message, code: err.code });
            return;
          }
        }
      }
      if ('gate' in body) {
        if (body['gate'] === null || body['gate'] === '') {
          clearGate = true;
        } else {
          const gateError = gateCommandError(body['gate']);
          if (gateError) {
            res.status(400).json({
              error: `\`gate\` must be null or a shell command; it ${gateError}`,
              code: 'invalid_gate',
            });
            return;
          }
          patch.gate = (body['gate'] as string).trim();
        }
      }
      // 【補足】変更点が 1 つも無いリクエストは 400 empty_patch。
      if (
        Object.keys(patch).length === 0 &&
        !clearName &&
        !clearDelivery &&
        !clearModelServiceId &&
        !clearGroupId &&
        !clearGate
      ) {
        res.status(400).json({
          error: 'No updatable fields provided',
          code: 'empty_patch',
        });
        return;
      }

      // 【補足】ロック内の判定結果を外へ運ぶフラグ。blockedXxx が立った場合はファイルを書き換えず
      // （入力配列をそのまま返す）、ロック解放後に対応するエラー応答を返す。
      let found = false;
      let ambiguousId = false;
      let updated: DurableCronTask | undefined;
      let blockedByArchive = false;
      let blockedLegacy = false;
      let blockedGateOneShot = false;
      let blockedSessionModeDelivery = false;
      let blockedSessionModeUnavailable = false;
      let blockedSessionModeUnbound = false;
      let blockedGroupNotFound = false;
      let rollbackBefore: DurableCronTask[] | undefined;
      let rollbackAfter: DurableCronTask[] | undefined;
      try {
        await runWithScheduledTaskTarget(target, () =>
          updateCronTasks(
            workspaceCwd,
            (tasks) => {
              const match = findScheduledTaskIndex(tasks, id, expectedOwner);
              if (match.ambiguous) {
                ambiguousId = true;
                return tasks;
              }
              const idx = match.index;
              if (idx === -1) return tasks; // not found → no write （見つからない → 書き込みなし）
              found = true;
              const current = tasks[idx]!;
              if (
                missingGroupId !== undefined &&
                current.groupId !== missingGroupId
              ) {
                blockedGroupNotFound = true;
                return tasks;
              }
              // Both per-run admission checks apply to an actual CONVERSION.
              // Re-sending the mode the task already has changes nothing, so it
              // must not be refused (see the note on `patch.sessionMode` above).
              // per_run の 2 つの受け入れチェックは、実際の「変換」にだけ適用する。タスクが既に持つ
              // モードを再送しても何も変わらないので、拒否してはならない（上の `patch.sessionMode` の注記参照）。
              const convertingToPerRun =
                patch.sessionMode === 'per_run' &&
                current.sessionMode !== 'per_run';
              if (convertingToPerRun && (!bridge || !bridge.sendPrompt)) {
                blockedSessionModeUnavailable = true;
                return tasks; // no write （書き込みなし）
              }
              // `dispatchTaskToFreshSession` needs a bound session to attribute
              // the child to and throws without one. Tool-created durable tasks
              // start unbound (`cron_create` omits sessionId), so accepting the
              // conversion here would leave a task whose every manual run 500s
              // with a phantom failed-run record until keepalive binds it.
              // `dispatchTaskToFreshSession` は子セッションの帰属先となる紐付けセッションを必要とし、
              // 無ければ例外を投げる。ツールで作られた永続タスクは紐付けなしで始まる（`cron_create` は
              // sessionId を省く）ので、ここで変換を受け入れると、keepalive が紐付けるまで手動実行のたびに
              // 500 になり、幻の失敗実行記録が残るタスクになってしまう。
              if (convertingToPerRun && !current.sessionId) {
                blockedSessionModeUnbound = true;
                return tasks; // no write （書き込みなし）
              }
              // A legacy guarded task (isolated + precondition, both removed) can't be
              // enabled: `toView` reports it disabled, so the only PATCH the Web Shell
              // sends for it is the Enable toggle — which would 200 here and then read
              // back disabled again, an Enable control that can never succeed with no
              // error explaining why. Reject the enable with the recreate remediation
              // instead of acknowledging an update that changes nothing runnable.
              // 旧形式のガード付きタスク（isolated＋前提条件。どちらも廃止済み）は有効化できない:
              // `toView` が無効と報告するため、Web Shell がそれに送る PATCH は「有効化」トグルだけになる。
              // ここで 200 を返すと読み戻しでまた無効と表示され、理由のエラーも無いまま決して成功しない
              // 有効化操作になってしまう。何も実行可能にならない更新を受理する代わりに、
              // 作り直しを案内して有効化を拒否する。
              if (patch.enabled === true && taskHasLegacyCondition(current)) {
                blockedLegacy = true;
                return tasks; // no write （書き込みなし）
              }
              // A legacy guarded task's `condition` is its own fail-closed
              // marker, not a gate's downgrade fuse: clearing a gate would strip
              // it (always-run), and setting one would dress it up as a gate.
              // 旧形式ガード付きタスクの `condition` は、ゲートのダウングレード用ヒューズではなく
              // それ自体がフェイルクローズの目印。ゲートを消すとそれが外れて（常に実行に）なり、
              // ゲートを設定するとゲートに見せかけてしまう。
              if (
                (patch.gate !== undefined || clearGate) &&
                taskHasLegacyCondition(current)
              ) {
                blockedLegacy = true;
                return tasks; // no write （書き込みなし）
              }
              // A task disabled BY archiving its session (`disabledByArchive`) can't
              // be re-enabled through this generic PATCH: its bound session is still
              // archived and can't fire, so flipping `enabled: true` here would show
              // an enabled task with a countdown that never runs. The task/session
              // lifecycle must stay coupled — the caller has to unarchive the session
              // (which clears the marker and reloads it). Reject and leave the file
              // untouched.
              // セッションのアーカイブによって無効化されたタスク（`disabledByArchive`）は、この汎用 PATCH では
              // 再有効化できない: 紐付けセッションはまだアーカイブされたままで発火できないため、ここで
              // `enabled: true` にすると、決して実行されないカウントダウン付きの有効なタスクが表示されてしまう。
              // タスクとセッションのライフサイクルは連動させる必要があり、呼び出し側はセッションのアーカイブを
              // 解除しなければならない（それで目印が消え、再読み込みされる）。拒否してファイルは触らない。
              if (
                patch.enabled === true &&
                current.disabledByArchive === true
              ) {
                blockedByArchive = true;
                return tasks; // no write （書き込みなし）
              }
              // 【補足】現在のタスクに patch を上書きマージ（スプレッド構文）して新しいタスクを作る。
              // 元の current は変更しない（イミュータブルに扱う）。
              let next: DurableCronTask = { ...current, ...patch };
              // `name: null/""` clears the field rather than storing an empty name,
              // so toView reports it as unnamed and isValidTask never sees a "".
              // `name: null/""` は空の名前を保存するのではなくフィールドを削除する。これにより toView は
              // 名前なしと報告し、isValidTask が "" を目にすることはない。
              // 【補足】per_run 以外ではモデル・グループ指定は意味を持たないので削除し、
              // per_run と delivery の組み合わせは拒否する。
              if (clearName) delete next.name;
              if (clearDelivery) delete next.delivery;
              if (clearModelServiceId) delete next.modelServiceId;
              if (clearGroupId) delete next.groupId;
              if (next.sessionMode !== 'per_run') {
                delete next.modelServiceId;
                delete next.groupId;
              }
              if (next.sessionMode === 'per_run' && next.delivery) {
                blockedSessionModeDelivery = true;
                return tasks;
              }
              // The downgrade fuse (`condition`) moves with the gate, and a
              // changed or cleared gate starts its status over: the summary
              // described a different command.
              // ダウングレード用ヒューズ（`condition`）はゲートと一緒に動き、ゲートが変更・削除されたら
              // その状態（gateStatus）はリセットする: 要約は別のコマンドについてのものだったため。
              if (clearGate || patch.gate !== undefined) {
                next = withTaskGate(next, clearGate ? undefined : patch.gate);
                if (clearGate || patch.gate !== current.gate) {
                  delete next.gateStatus;
                }
              }
              // Refused only when this edit makes the combination (sets a
              // gate, or turns the task one-shot): a task already in it, from
              // an older daemon or a hand edit, keeps its other edits and can
              // still clear the gate.
              // 拒否するのは、この編集がその組み合わせ（ゲート付きの単発）を作り出す場合（ゲートを設定する、
              // または単発に変える）だけ。古いデーモンや手編集で既にその状態にあるタスクは、
              // 他の編集を保存でき、ゲートを消すこともできる。
              if (
                next.gate !== undefined &&
                !next.recurring &&
                ((patch.gate !== undefined && patch.gate !== current.gate) ||
                  (patch.recurring === false && current.recurring !== false))
              ) {
                blockedGateOneShot = true;
                return tasks;
              }
              // Re-seat the task's schedule anchor to "now" whenever an edit would
              // otherwise let the scheduler retroactively fire an already-past slot.
              // 編集によってスケジューラーが過ぎた枠を遡って発火させてしまう場合には、
              // タスクのスケジュール起点（anchor）を「現在」に据え直す。
              // 【補足】スケジューラーは起点（繰り返しは lastFiredAt、単発は createdAt）以降で最初の cron 時刻を
              // 発火対象とし、取りこぼした時刻があれば追いつき（catch-up）発火する。起点が古いままだと、
              // 再有効化や cron 変更の直後に過去の時刻ぶんの発火が起きてしまう。
              const justReEnabled =
                current.enabled === false && patch.enabled === true;
              // Compare the EFFECTIVE schedule, not the raw string: a cosmetic edit
              // (`0 9 * * *` → `00 9 * * *`, whitespace) must not re-seat the anchor
              // and drop a legitimately-pending catch-up fire.
              // 生の文字列ではなく「実効的な」スケジュールを比較する: 見た目だけの編集
              // （`0 9 * * *` → `00 9 * * *`、空白）で起点を据え直して、正当に保留中の追いつき発火を
              // 失ってはならない。
              const cronChanged =
                patch.cron !== undefined &&
                canonicalCron(patch.cron) !== canonicalCron(current.cron);
              const becameRecurring =
                patch.recurring === true && current.recurring !== true;
              const becameOneShot =
                patch.recurring === false && current.recurring !== false;
              // A bare re-enable of a one-shot whose last run is a failed
              // dispatch is a RETRY request, not a schedule change: its slot
              // was already consumed by the fire that failed, and re-seating
              // the anchor would strand it (a date-pinned cron's next
              // occurrence is up to a year out, and the tick's candidate
              // window only spans the jitter around now). Keep the consumed
              // anchors so the scheduler's missed-one-shot pass delivers it —
              // the confirm-first notification is the one-shot retry surface.
              // 最後の実行がディスパッチ失敗だった単発タスクを単に再有効化するのは「再試行」の要求であって
              // スケジュール変更ではない: その枠は失敗した発火で既に消費されており、起点を据え直すと
              // 取り残される（日付固定の cron の次回は最大 1 年先になり、tick の候補窓は現在の前後のジッター幅しか
              // 見ない）。消費済みの起点をそのまま残し、スケジューラーの「取りこぼした単発」処理に配信させる —
              // 確認優先（confirm-first）の通知が単発タスクの再試行の窓口となる。
              // 【補足】`.at(-1)` は配列の末尾要素を取る（負の添字が使える ES2022 のメソッド）。
              const retryFailedOneShot =
                !next.recurring &&
                justReEnabled &&
                !cronChanged &&
                !becameOneShot &&
                current.runs?.at(-1)?.sessionDispatchFailed === true;
              // Re-seated REGARDLESS of enabled: a schedule edit made while the task
              // is paused must not leave a stale anchor that fires retroactively when
              // it's later re-enabled in a SEPARATE request (the re-enable patch has no
              // schedule change of its own to trigger the re-seat). Re-seating a paused
              // task's anchor is harmless — it doesn't fire until enabled.
              // 起点の据え直しは enabled に「関係なく」行う: 一時停止中に行ったスケジュール編集が古い起点を
              // 残すと、後で「別の」リクエストで再有効化したときに遡って発火してしまう（再有効化の PATCH 自体には
              // 据え直しを起こすスケジュール変更が無いため）。一時停止中のタスクの起点を据え直しても無害 —
              // 有効化されるまで発火しない。
              // 【補足】`{ ... }` は単なるブロック文で、now / minute のスコープをこの中に限定するためのもの。
              {
                const now = Date.now();
                const minute = now - (now % 60_000);
                if (
                  next.recurring &&
                  (justReEnabled || cronChanged || becameRecurring)
                ) {
                  // A recurring task's anchor is lastFiredAt: resume from now so a
                  // re-enable / cron edit / one-shot→recurring flip doesn't retroactively
                  // fire a past slot (matters most for a bound task, whose catch-up runs
                  // on every file-watch reload).
                  // 繰り返しタスクの起点は lastFiredAt: 現在から再開し、再有効化／cron 編集／
                  // 単発→繰り返しへの切り替えで過去の枠を遡って発火させない（特に紐付けタスクで重要。
                  // その追いつき処理はファイル監視による再読み込みのたびに走るため）。
                  next.lastFiredAt = minute;
                } else if (
                  !next.recurring &&
                  !retryFailedOneShot &&
                  (justReEnabled || cronChanged || becameOneShot)
                ) {
                  // A one-shot's anchor is createdAt. Re-seat it on a schedule change
                  // (cron edit, or recurring→one-shot) OR a re-enable so the task fires
                  // at its NEXT occurrence — otherwise the scheduler reads its original
                  // long-past slot as a MISSED one-shot and fires + permanently deletes
                  // it. A one-shot disabled past its slot then re-enabled would
                  // otherwise be silently destroyed on the next reload.
                  // 単発タスクの起点は createdAt。スケジュール変更（cron 編集、または繰り返し→単発）か
                  // 再有効化のときに据え直し、タスクが「次の」該当時刻に発火するようにする — さもないと
                  // スケジューラーは元のずっと過去の枠を「取りこぼした単発」と読み、発火させたうえで永久に
                  // 削除してしまう。枠を過ぎてから無効化され、その後再有効化された単発タスクは、
                  // 次の再読み込みで黙って消されてしまうことになる。
                  next.createdAt = now;
                  next.lastFiredAt = minute;
                }
              }
              updated = next;
              rollbackBefore = tasks;
              rollbackAfter = tasks.map((t, i) => (i === idx ? next : t));
              return rollbackAfter;
            },
            { assertCanCommit: target.assertGenerationOpen },
          ),
        );
      } catch (err) {
        if (sendActivityGateError(res, err)) return;
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: PATCH ${base}/${id} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(500).json({
          error: 'Failed to update scheduled task',
          code: 'scheduled_tasks_write_failed',
        });
        return;
      }
      if (sendAmbiguousScheduledTaskIdError(res, ambiguousId)) return;
      if (rollbackBefore && rollbackAfter) {
        try {
          target.assertGenerationOpen?.();
        } catch (error) {
          await rollbackCronMutation(
            target,
            rollbackBefore,
            rollbackAfter,
            `PATCH ${base}/${id}`,
          );
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      // The 404 must precede the group check: a PATCH naming a missing group
      // for a task id that does not exist is a missing TASK, not a bad group.
      // (`updated` stays unset on every blocked path below, so only `found`
      // gates here; the !updated backstop stays at the tail.)
      // 404 はグループのチェックより先でなければならない: 存在しないタスク ID に対して存在しない
      // グループを指定した PATCH は、不正なグループではなく「タスクが無い」ケースである。
      // （下の拒否経路ではどれも `updated` は未設定のままなので、ここでは `found` だけで判定する。
      // !updated の最終防衛線は末尾に残してある。）
      if (!found) {
        res
          .status(404)
          .json({ error: 'Task not found', code: 'task_not_found' });
        return;
      }
      if (missingGroupId !== undefined && blockedGroupNotFound) {
        res.status(400).json({
          error: `Group not found: ${missingGroupId}`,
          code: 'group_not_found',
        });
        return;
      }
      if (blockedLegacy) {
        res.status(409).json({
          error:
            'This task uses the removed isolated run mode with a precondition and can no longer be enabled or run. Recreate it (and call the `create_sub_session` tool from the prompt if you need per-run isolation).',
          code: 'task_legacy_unsupported',
        });
        return;
      }
      if (blockedByArchive) {
        res.status(409).json({
          error:
            'This task was disabled by archiving its session; unarchive the session to re-enable it.',
          code: 'task_session_archived',
        });
        return;
      }
      if (blockedSessionModeUnavailable) {
        res.status(409).json({
          error: 'Fresh-session dispatch is not available for this workspace',
          code: 'session_mode_unavailable',
        });
        return;
      }
      if (blockedSessionModeUnbound) {
        res.status(409).json({
          error:
            'This task is not bound to a session yet, so it cannot run in a new session every run. Try again once it has run or been opened at least once.',
          code: 'session_mode_requires_bound_session',
        });
        return;
      }
      if (blockedSessionModeDelivery) {
        res.status(409).json({
          error: 'Per-run sessions do not support channel delivery',
          code: 'session_mode_delivery_unsupported',
        });
        return;
      }
      if (blockedGateOneShot) {
        res.status(400).json({
          error: GATE_REQUIRES_RECURRING_MESSAGE,
          code: 'gate_requires_recurring',
        });
        return;
      }
      if (!updated) {
        res
          .status(404)
          .json({ error: 'Task not found', code: 'task_not_found' });
        return;
      }
      // Keep the bound session's display name in sync with the task's effective
      // label (its name, or its prompt when unnamed) — the session was named
      // after the task at create, so a rename (or a prompt edit while unnamed)
      // should follow. Only when the effective label actually changed, so a bare
      // cron/enabled edit doesn't touch the session. Best-effort: a metadata
      // failure must not fail the PATCH the schedule already committed.
      // 紐付けセッションの表示名を、タスクの実効的なラベル（名前、名前が無ければプロンプト）と同期させる —
      // セッションは作成時にタスクにちなんで命名されたので、名前変更（または名前なし状態でのプロンプト編集）
      // にも追従すべき。実効ラベルが実際に変わったときだけ行い、cron／enabled だけの編集ではセッションに
      // 触れない。ベストエフォート: メタデータの失敗で、既に確定したスケジュールの PATCH を失敗させてはならない。
      // 【補足】sessionOwnedByTask === false（既存セッションを紐付けた場合）はユーザー所有のセッションなので
      // 名前を書き換えない。
      const effectiveLabelChanged =
        patch.name !== undefined ||
        clearName ||
        (patch.prompt !== undefined && updated.name === undefined);
      if (
        bridge &&
        updated.sessionId &&
        updated.sessionOwnedByTask !== false &&
        effectiveLabelChanged
      ) {
        try {
          bridge.updateSessionMetadata(updated.sessionId, {
            displayName: scheduledTaskSessionName(
              updated.name ?? updated.prompt,
            ),
            titleSource: 'auto',
          });
        } catch {
          // non-critical — the schedule change already persisted
          // 致命的ではない — スケジュールの変更は既に永続化済み
        }
      }
      // 【補足】配信設定の変更をチャネル配信の認可ストアに反映する（設定あり → 登録、削除 → 取り消し）。
      if (updated.delivery && updated.sessionId) {
        channelDeliveryAuthorizations?.registerScheduledTask(workspaceCwd, {
          sessionId: updated.sessionId,
          taskId: updated.id,
          target: updated.delivery.target,
          recurring: updated.recurring,
          lastFiredAt: updated.lastFiredAt ?? undefined,
        });
      }
      if (clearDelivery && updated.sessionId) {
        channelDeliveryAuthorizations?.revokeScheduledTask(
          workspaceCwd,
          updated.sessionId,
          updated.id,
        );
      }
      res.status(200).json(toView(updated));
    }),
  );

  // ── Delete ────────────────────────────────────────────────────────
  // ── 削除 ──
  // 【補足】タスクを cron ファイルから取り除き、タスク所有のセッションなら閉じ、配信認可を取り消す。
  // 既存セッションを紐付けたタスク（sessionOwnedByTask === false）のセッションは残す。
  app.delete(
    `${base}/:id`,
    mutate(),
    withTarget(async (req, res, target) => {
      const { workspaceCwd, bridge } = target;
      const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
      if (id.length === 0) {
        res
          .status(400)
          .json({ error: 'Task id is required', code: 'invalid_id' });
        return;
      }
      const expectedOwner = readExpectedScheduledTaskOwner(req, res);
      if (!expectedOwner) return;
      // Single atomic read-modify-write: capture the task's bound session AND
      // remove it in one cycle, closing the TOCTOU window a separate
      // read-then-remove would open (and cutting three file reads to one). A
      // task-owned session is torn down after; a caller-owned session survives.
      // 1 回のアトミックな読み取り→変更→書き込みで、タスクの紐付けセッションの取得と削除を同時に行い、
      // 読み取りと削除を分けた場合に生じる TOCTOU（チェックと使用の間の競合）の隙を塞ぐ（ファイル読み込みも
      // 3 回から 1 回に減る）。タスク所有のセッションはその後で破棄し、呼び出し側所有のセッションは残す。
      let boundSessionId: string | undefined;
      let sessionOwnedByTask = true;
      let removed = false;
      let ambiguousId = false;
      let rollbackBefore: DurableCronTask[] | undefined;
      let rollbackAfter: DurableCronTask[] | undefined;
      try {
        await runWithScheduledTaskTarget(target, async () => {
          // 【補足】cron ファイル自体が無ければ（ENOENT）何もせず抜け、下で 404 になる。
          // 【推測】削除のためだけに空ファイルを作ってしまわないようにする意図。
          try {
            await access(getCronFilePath(workspaceCwd));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
          }
          await updateCronTasks(
            workspaceCwd,
            (tasks) => {
              const selection = findScheduledTaskIndex(
                tasks,
                id,
                expectedOwner,
              );
              if (selection.ambiguous) {
                ambiguousId = true;
                return tasks;
              }
              const idx = selection.index;
              if (idx === -1) return tasks; // not found → no write （見つからない → 書き込みなし）
              const match = tasks[idx]!.sessionId;
              if (typeof match === 'string' && match.length > 0) {
                boundSessionId = match;
                sessionOwnedByTask = tasks[idx]!.sessionOwnedByTask !== false;
              }
              removed = true;
              rollbackBefore = tasks;
              rollbackAfter = tasks.filter((_, i) => i !== idx);
              return rollbackAfter;
            },
            {
              assertCanCommit: target.assertGenerationOpen,
              // Rejected owners and ambiguous ids cannot veto restoration.
              // A bound-owner intent also records a consumed task's deletion.
              // 所有者不一致で拒否された要求や曖昧な ID は、（単発タスクの）復元を拒否する根拠にはならない。
              // 紐付け所有者を指定した削除意図は、消費済みタスクの削除としても記録される。
              // 【補足】deletionIds で記録した削除 ID は restoreConsumedOneShot() の削除観測で参照され、
              // 手動実行の失敗による復元より、ユーザーの明示的な削除が優先されるようにする。
              deletionIds: () =>
                ambiguousId
                  ? []
                  : [scheduledTaskDeletionGuardId(id, expectedOwner)],
            },
          );
        });
      } catch (err) {
        if (sendActivityGateError(res, err)) return;
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: DELETE ${base}/${id} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(500).json({
          error: 'Failed to delete scheduled task',
          code: 'scheduled_tasks_write_failed',
        });
        return;
      }
      if (sendAmbiguousScheduledTaskIdError(res, ambiguousId)) return;
      if (rollbackBefore && rollbackAfter) {
        try {
          target.assertGenerationOpen?.();
        } catch (error) {
          await rollbackCronMutation(
            target,
            rollbackBefore,
            rollbackAfter,
            `DELETE ${base}/${id}`,
          );
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      if (!removed) {
        res
          .status(404)
          .json({ error: 'Task not found', code: 'task_not_found' });
        return;
      }
      // Remove the now-orphaned live session only after its child confirms that
      // no background work still owns it. The idle reaper retries after holds
      // clear; the transcript remains on disk as history either way.
      // 孤立した稼働中セッションは、その子プロセスが「もうバックグラウンド作業が保持していない」と
      // 確認してから閉じる（closeIfUnheld）。保持が外れた後はアイドル回収処理が再試行する。
      // いずれにせよトランスクリプトは履歴としてディスクに残る。
      if (boundSessionId && sessionOwnedByTask && bridge) {
        try {
          await runWithScheduledTaskTarget(target, () =>
            bridge.closeSession(boundSessionId!, undefined, {
              closeIfUnheld: true,
              reason: 'scheduled_task_deleted',
            }),
          );
        } catch (error) {
          if (sendActivityGateError(res, error)) return;
        }
      }
      if (boundSessionId) {
        channelDeliveryAuthorizations?.revokeScheduledTask(
          workspaceCwd,
          boundSessionId,
          id,
        );
      }
      res.status(200).json({ deleted: true, id });
    }),
  );

  // ── Manual run ────────────────────────────────────────────────────
  // Persistent tasks are recorded here and executed by the client in their
  // bound session. Per-run tasks are dispatched here because only the daemon
  // can create the fresh child session and attribute it to this run.
  // ── 手動実行 ──
  // persistent タスクはここで実行を記録するだけで、実行自体はクライアントが紐付けセッションで行う。
  // per_run タスクはここでディスパッチする。新しい子セッションを作り、この実行に帰属させられるのは
  // デーモンだけだから。
  // 【補足】処理の流れ:
  // 1. ロック下で対象タスクを探し、旧形式・無効化済みなら拒否。実行記録（runs）を追加し、
  //    単発タスクならストアから取り除く（同時に削除観測を取得）
  // 2. 世代閉鎖ならロールバック
  // 3. per_run なら dispatchTaskToFreshSession() で子セッションへ送信。失敗したら実行記録に失敗を書き込み、
  //    単発タスクは一時停止状態で復元する
  // 4. 記録された実行と（per_run なら）子セッション ID を返す
  app.post(
    `${base}/:id/run`,
    mutate(),
    withTarget(async (req, res, target) => {
      const { workspaceCwd } = target;
      const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
      if (id.length === 0) {
        res
          .status(400)
          .json({ error: 'Task id is required', code: 'invalid_id' });
        return;
      }
      const expectedOwner = readExpectedScheduledTaskOwner(req, res);
      if (!expectedOwner) return;
      // A manual run is stamped at its exact instant (not minute-rounded like a
      // scheduler fire): the scheduler compares slots as `slot > lastFiredAt`, so
      // a precise timestamp behaves correctly, and — unlike rounding — it can't
      // collide with the creation-minute anchor that describeLastRun reads as
      // "never run" when a task is run manually within its creation minute.
      // 手動実行は（スケジューラーの発火のように分単位に丸めず）正確な時刻で記録する: スケジューラーは
      // 枠を `slot > lastFiredAt` で比較するので正確なタイムスタンプでも正しく動き、しかも丸めと違って、
      // 作成した分の中で手動実行したときに describeLastRun が「未実行」と読む作成分の起点と衝突しない。
      const now = Date.now();
      const runId = generateCronTaskId();
      let found = false;
      let ambiguousId = false;
      let blockedDisabled = false;
      let blockedLegacy = false;
      let updated: DurableCronTask | undefined;
      let rollbackBefore: DurableCronTask[] | undefined;
      let rollbackAfter: DurableCronTask[] | undefined;
      let removalObservation: CronTaskDeletionObservation | undefined;
      try {
        await runWithScheduledTaskTarget(target, () =>
          updateCronTasks(
            workspaceCwd,
            (tasks) => {
              const match = findScheduledTaskIndex(tasks, id, expectedOwner);
              if (match.ambiguous) {
                ambiguousId = true;
                return tasks;
              }
              const idx = match.index;
              if (idx === -1) return tasks; // not found → no write （見つからない → 書き込みなし）
              found = true;
              const current = tasks[idx]!;
              // A legacy guarded task (isolated + precondition, both removed) must not
              // run from ANY path. The scheduler already skips it and the list view
              // reports it disabled; reject a direct `/run` too — its on-disk
              // `enabled` may still be true, so the disabled check below is not enough.
              // Executing it here would run the prompt with its safety gate ignored,
              // which is exactly what the removal must never allow.
              // 旧形式のガード付きタスク（isolated＋前提条件。どちらも廃止済み）は「どの」経路からも
              // 実行してはならない。スケジューラーは既にスキップし、一覧表示も無効と報告している。直接の
              // `/run` も拒否する — ディスク上の `enabled` はまだ true のことがあるので、下の無効チェックだけでは
              // 足りない。ここで実行すると安全ゲートを無視してプロンプトを走らせることになり、それこそ
              // 廃止によって決して許してはならないことである。
              if (taskHasLegacyCondition(current)) {
                blockedLegacy = true;
                return tasks; // no write （書き込みなし）
              }
              // A disabled task must not record a manual run: it's paused (and if it
              // was disabled by archiving its session, that session can't even fire),
              // so stamping lastFiredAt + a 'manual' entry would write a phantom "ran"
              // record. Mirrors the PATCH route's refusal to re-enable such tasks and
              // the UI, where onRunPrompt already rejects before recording.
              // 無効化されたタスクは手動実行を記録してはならない: 一時停止中であり（セッションのアーカイブで
              // 無効化されたならそのセッションは発火すらできない）、lastFiredAt と 'manual' の記録を刻むと
              // 幻の「実行済み」記録を書き込んでしまう。そうしたタスクの再有効化を拒否する PATCH ルートや、
              // 記録前に既に拒否する UI（onRunPrompt）と同じ方針。
              if (current.enabled === false) {
                blockedDisabled = true;
                return tasks; // no write （書き込みなし）
              }
              // 【補足】実行記録を追加する。appendCronRun は件数上限（MAX_TASK_RUNS）付きのリング状履歴に時刻順で追記し、新しい配列を返す。
              // persistent タスクの記録には実行先セッション ID を付ける（per_run は子セッションが後で決まる）。
              const next: DurableCronTask = {
                ...current,
                lastFiredAt: now,
                runs: appendCronRun(current.runs, {
                  at: now,
                  runId,
                  kind: 'manual',
                  ...(current.sessionMode !== 'per_run' && current.sessionId
                    ? { sessionId: current.sessionId }
                    : {}),
                }),
              };
              updated = next;
              // A one-shot's manual run IS its single fire — remove it from the store
              // so the scheduler doesn't ALSO fire it at its original scheduled time
              // (its slot is still in the future, so stamping lastFiredAt=now wouldn't
              // stop that fire). The response still returns the recorded run.
              // 単発タスクの手動実行は、それ自体が唯一の発火 — ストアから取り除き、スケジューラーが
              // 元の予定時刻に「さらに」発火させないようにする（その枠はまだ未来にあるので、lastFiredAt=now を
              // 刻むだけではその発火を止められない）。応答では記録された実行をそのまま返す。
              rollbackBefore = tasks;
              const nextTasks = !current.recurring
                ? tasks.filter((_, i) => i !== idx)
                : tasks.map((t, i) => (i === idx ? next : t));
              rollbackAfter = nextTasks;
              return nextTasks;
            },
            {
              assertCanCommit: target.assertGenerationOpen,
              // 【補足】単発タスクを消費（ストアから除去）する前に、そのタスクに関わる削除 ID の世代を観測しておく。
              // ディスパッチ失敗時に restoreConsumedOneShot() がこの観測（removalObservation）と比べ、
              // 間に明示的な削除が入っていないかを確かめる。
              observeDeletionIds: (tasks) => {
                const match = findScheduledTaskIndex(tasks, id, expectedOwner);
                if (match.ambiguous || match.index < 0) return [];
                const task = tasks[match.index]!;
                const generationGuards = [
                  ...new Set([
                    scheduledTaskDeletionGuardId(id, {
                      provided: true,
                      sessionId: task.sessionId ?? null,
                    }),
                    cronTaskLegacyDeletionId(id),
                  ]),
                ];
                if (task.sessionId) {
                  generationGuards.push(
                    cronTaskSessionDeletionId(task.sessionId),
                  );
                }
                return generationGuards;
              },
              onDeletionGenerations: (generations, history) => {
                removalObservation = { generations, history };
              },
            },
          ),
        );
      } catch (err) {
        if (sendActivityGateError(res, err)) return;
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: POST ${base}/${id}/run failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(500).json({
          error: 'Failed to record scheduled task run',
          code: 'scheduled_tasks_write_failed',
        });
        return;
      }
      if (sendAmbiguousScheduledTaskIdError(res, ambiguousId)) return;
      if (rollbackBefore && rollbackAfter) {
        try {
          target.assertGenerationOpen?.();
        } catch (error) {
          await rollbackCronMutation(
            target,
            rollbackBefore,
            rollbackAfter,
            `POST ${base}/${id}/run`,
          );
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      if (blockedLegacy) {
        res.status(409).json({
          error:
            'This task uses the removed isolated run mode with a precondition and can no longer run. Recreate it (and call the `create_sub_session` tool from the prompt if you need per-run isolation).',
          code: 'task_legacy_unsupported',
        });
        return;
      }
      if (blockedDisabled) {
        res.status(409).json({
          error:
            'Cannot run a disabled task; enable it first (unarchive its session if it was archived).',
          code: 'task_disabled',
        });
        return;
      }
      if (!found || !updated) {
        res
          .status(404)
          .json({ error: 'Task not found', code: 'task_not_found' });
        return;
      }
      // 【補足】per_run タスクは、ここで子セッションを作ってディスパッチする。
      // persistOutcome は実行記録（runId で特定）に結果（子セッション ID またはディスパッチ失敗）を
      // 書き足す関数。単発タスクは既にストアから消えているので、繰り返しタスクだけを対象にする。
      // `updated!` の `!` は非 null アサーション（ここでは undefined でないことが確定している）。
      if (updated.sessionMode === 'per_run') {
        const persistOutcome = async (outcome: CronRunSessionOutcome) => {
          if (!updated!.recurring) return;
          await runWithScheduledTaskTarget(target, () =>
            updateCronTasks(
              workspaceCwd,
              (tasks) =>
                tasks.map((task) =>
                  task.id === updated!.id &&
                  (task.sessionId ?? null) === (updated!.sessionId ?? null)
                    ? annotateCronRunSession(task, now, outcome, runId)
                    : task,
                ),
              { assertCanCommit: target.assertGenerationOpen },
            ),
          );
        };
        let childSessionId: string;
        try {
          childSessionId = await dispatchTaskToFreshSession(target, updated);
        } catch (error) {
          updated = annotateCronRunSession(
            updated,
            now,
            { dispatchFailed: true },
            runId,
          );
          if (updated.recurring) {
            await persistOutcome({ dispatchFailed: true }).catch(
              (persistError) => {
                // Matches the success path and rollbackCronMutation: a lost
                // marker leaves a run record indistinguishable from an
                // un-attributed run, so say so rather than swallowing it.
                // 成功経路や rollbackCronMutation と同様: 目印が失われると、実行記録は帰属先不明の実行と
                // 区別できなくなるので、握りつぶさずにその旨を出力する。
                writeStderrLine(
                  `qwen serve: POST ${base}/${id}/run could not record the failed dispatch: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
                );
              },
            );
          } else {
            // The mutation above consumed this one-shot before dispatch so it
            // could not race its scheduled slot. A synchronous admission
            // failure preserves the failed run for inspection, paused until
            // explicitly re-enabled. A concurrent delete vetoes restoration.
            // 上の mutation は、予定の枠と競合しないようディスパッチ前にこの単発タスクを消費した。
            // 受け入れ時点での同期的な失敗では、失敗した実行を調査用に残し、明示的に再有効化されるまで
            // 一時停止状態にする。並行して削除が行われていれば復元は見送る。
            await restoreConsumedOneShot(
              target,
              rollbackBefore,
              updated,
              removalObservation,
              `POST ${base}/${id}/run fresh-session dispatch`,
              scheduledTaskDeletionGuardId(id, expectedOwner),
            );
          }
          if (error instanceof SystemOverloadedError) {
            sendScheduledTaskOverload(res, error, `POST ${base}/${id}/run`);
            return;
          }
          writeStderrLine(
            `qwen serve: POST ${base}/${id}/run could not create a fresh session: ${error instanceof Error ? error.message : String(error)}`,
          );
          res.status(500).json({
            error: 'Failed to create a fresh session for the scheduled task',
            code: 'scheduled_task_session_dispatch_failed',
          });
          return;
        }
        updated = annotateCronRunSession(
          updated,
          now,
          { sessionId: childSessionId },
          runId,
        );
        await persistOutcome({ sessionId: childSessionId }).catch((error) => {
          writeStderrLine(
            `qwen serve: POST ${base}/${id}/run could not attribute fresh session ${childSessionId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
      // 【補足】単発タスクは手動実行で消費されたので、その配信認可を取り消す。
      if (!updated.recurring && updated.sessionId) {
        channelDeliveryAuthorizations?.revokeScheduledTask(
          workspaceCwd,
          updated.sessionId,
          updated.id,
        );
      }
      const view = toView(updated);
      // A consumed one-shot was removed from the store — its manual run WAS its
      // single fire, so the returned view must not advertise a future nextRunAt on
      // an entity the next GET omits (the shipped dialog reloads, but an embedder
      // gets this object from the SDK).
      // 消費された単発タスクはストアから取り除かれた — その手動実行が唯一の発火だったので、返すビューは、
      // 次の GET には含まれない実体について未来の nextRunAt を示してはならない（同梱のダイアログは再読み込み
      // するが、組み込み利用者は SDK からこのオブジェクトを受け取る）。
      if (!updated.recurring) view.nextRunAt = null;
      res.status(200).json(view);
    }),
  );
}

/**
 * The primary (unqualified) `/scheduled-tasks` surface, bound to the daemon's
 * primary workspace. Every request resolves to the same fixed workspace + bridge.
 *
 * 日本語
 * デーモンのプライマリワークスペースに紐付いた、プライマリ（修飾なし）の `/scheduled-tasks` 窓口。
 * すべてのリクエストが同じ固定のワークスペース＋ブリッジに解決される。
 *
 * 【注意: 実装との差異】ワークスペース（boundWorkspace）は固定だが、ブリッジは getRuntime() が返す
 * 現在のランタイムの bridge が優先される（runtime?.bridge ?? bridge）ため、ランタイムが入れ替われば
 * リクエストごとに変わり得る。また getRuntime がランタイムを返さない間は 503、未信頼なら 403 になる。
 * 【補足】登録元: packages/cli/src/serve/server.ts の registerScheduledTasksRoutes(app, {...})。
 */
export function registerScheduledTasksRoutes(
  app: Application,
  deps: RegisterScheduledTasksRoutesDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    bridge,
    channelDeliveryAuthorizations,
  } = deps;
  registerScheduledTaskCrudRoutes(app, {
    prefix: '',
    resolveTarget: (_req, res) => {
      const runtime = deps.getRuntime?.();
      if (deps.getRuntime && !runtime) {
        res.set('Retry-After', '1');
        res.status(503).json({
          error: 'Workspace runtime is not active',
          code: 'workspace_runtime_unavailable',
        });
        return null;
      }
      if (runtime && !requireTrustedWorkspaceRuntime(runtime, res)) return null;
      return {
        workspaceCwd: boundWorkspace,
        ...(runtime
          ? {
              runtimeBaseDir: runtime.sessionRuntimeBaseDir,
              ...(deps.cleanupSession
                ? {
                    cleanupSession: (sessionId: string) =>
                      deps.cleanupSession!(runtime, sessionId),
                  }
                : {}),
            }
          : {}),
        // The runtime bridge only refines an ENABLED deps bridge; it must never
        // re-enable binding when deps `bridge` is undefined. server.ts passes
        // the bridge only when resident task-session management is on, and a
        // bound task must always have something to keep it resident + rehydrate
        // it — the same gate the qualified surface enforces below.
        // ランタイムのブリッジは「有効な」deps のブリッジを置き換えるだけで、deps の `bridge` が undefined のときに
        // 紐付けを再び有効にしてはならない。server.ts は常駐タスクセッション管理が有効なときだけブリッジを渡し、
        // 紐付けタスクには必ずそれを常駐させ再水和する仕組みが必要 — 下の修飾付き窓口が課すのと同じゲート。
        bridge: bridge === undefined ? undefined : (runtime?.bridge ?? bridge),
        ...(runtime?.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        ...(deps.workspaceRegistry
          ? {
              resolveLiveSessionOwner: (sessionId: string) =>
                deps.workspaceRegistry!.resolveLiveSessionOwner(sessionId),
            }
          : {}),
      };
    },
    mutate,
    safeBody,
    channelDeliveryAuthorizations,
  });
}

/**
 * The workspace-qualified `/workspaces/:workspace/scheduled-tasks` surface. Each
 * request resolves `:workspace` (a workspace id or absolute path) to a
 * registered runtime, requiring it be trusted before any read or write — the
 * same gate the other qualified routes use — then targets that workspace's cron
 * file and, when session management is on, its bridge. Lets a multi-workspace
 * Web Shell manage every registered project's schedule, not just the primary's.
 *
 * 日本語
 * ワークスペース修飾付きの `/workspaces/:workspace/scheduled-tasks` 窓口。各リクエストは
 * `:workspace`（ワークスペース ID または絶対パス）を登録済みランタイムに解決し、読み書きの前に
 * 信頼済みであることを要求する（他の修飾付きルートと同じゲート）。そのうえでそのワークスペースの
 * cron ファイルと、セッション管理が有効ならそのブリッジを対象にする。マルチワークスペースの Web Shell が、
 * プライマリだけでなく登録済みの全プロジェクトのスケジュールを管理できるようにする。
 *
 * 【補足】Conversations ランタイム（provenance 'live-conversation'）に対しては追加の制約がある:
 * activity ゲートが無ければ利用不可とし、sessionId を指定しない作成（新しいセッションを作ってしまう）は
 * 400 live_session_creation_reserved で拒否する（そのワークスペースのセッション作成は会話機能専用）。
 */
export function registerWorkspaceQualifiedScheduledTasksRoutes(
  app: Application,
  deps: RegisterWorkspaceQualifiedScheduledTasksRoutesDeps,
): void {
  const {
    workspaceRegistry,
    mutate,
    safeBody,
    manageScheduledTaskSessions,
    channelDeliveryAuthorizations,
    cleanupSession,
  } = deps;
  registerScheduledTaskCrudRoutes(app, {
    prefix: '/workspaces/:workspace',
    resolveTarget: (req, res) => {
      const runtime = resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return null;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
      if (
        runtime.provenance === 'live-conversation' &&
        !deps.conversationRuntimeActivity
      ) {
        sendConversationRuntimeUnavailable(res);
        return null;
      }
      if (
        runtime.provenance === 'live-conversation' &&
        req.method === 'POST' &&
        req.params['id'] === undefined &&
        parseCallerSuppliedSessionId(safeBody(req)['sessionId']).kind ===
          'absent'
      ) {
        res.status(400).json({
          error:
            'Generic scheduled tasks cannot create sessions in the Conversations workspace.',
          code: 'live_session_creation_reserved',
        });
        return null;
      }
      return {
        workspaceCwd: runtime.workspaceCwd,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        ...(runtime.provenance === 'live-conversation' &&
        deps.conversationRuntimeActivity
          ? { activity: deps.conversationRuntimeActivity }
          : {}),
        ...(cleanupSession
          ? {
              cleanupSession: (sessionId: string) =>
                cleanupSession(runtime, sessionId),
            }
          : {}),
        // Mirror the primary surface: only bind a session when management is on,
        // so a bound task always has something to keep it resident + rehydrate it.
        // プライマリ窓口と揃える: セッション管理が有効なときだけセッションを紐付け、紐付けタスクには
        // 必ずそれを常駐させ再水和する仕組みがあるようにする。
        bridge: manageScheduledTaskSessions ? runtime.bridge : undefined,
        ...(runtime.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        resolveLiveSessionOwner: (sessionId: string) =>
          workspaceRegistry.resolveLiveSessionOwner(sessionId),
      };
    },
    mutate,
    safeBody,
    channelDeliveryAuthorizations,
  });
}

/**
 * Fields that a previous version accepted but this one has removed (the
 * isolated run mode and its precondition). A body that still carries one comes
 * from a stale SDK, a cached Web Shell, or a hand-written client that believes
 * it is installing a per-run / guarded task. Left unvalidated they would be
 * ignored as unknown keys and the caller would silently get a plain,
 * unconditional shared task — a materially different task from the one it asked
 * for. Detected on both POST and PATCH so those clients fail closed.
 *
 * 日本語
 * 以前のバージョンでは受け付けていたが、このバージョンで廃止したフィールド（isolated 実行モードと
 * その前提条件）。これを含むボディは、古い SDK、キャッシュされた Web Shell、または実行ごとの／ガード付きの
 * タスクを作っているつもりの手書きクライアントから来ている。検証しなければ未知のキーとして無視され、
 * 呼び出し側は黙って、単純で無条件の共有タスク — 求めたものとは実質的に異なるタスク — を得てしまう。
 * POST と PATCH の両方で検出し、そうしたクライアントをフェイルクローズにする。
 *
 * 【補足】`as const` を付けると配列が読み取り専用のタプル型 `readonly ['runMode', 'condition']` になり、
 * 要素がただの string ではなくリテラル型として扱われる。
 */
const REMOVED_TASK_FIELDS = ['runMode', 'condition'] as const;

// 【補足】ボディに廃止フィールドがあればその名前を返す。戻り値型の `(typeof X)[number]` は
// 「X の要素型」= 'runMode' | 'condition' のユニオン型。
function findRemovedTaskField(
  body: Record<string, unknown>,
): (typeof REMOVED_TASK_FIELDS)[number] | undefined {
  return REMOVED_TASK_FIELDS.find((field) => field in body);
}

// 【補足】廃止フィールドに対する 400 応答のボディ。代替手段（タスクのプロンプトから
// create_sub_session ツールを呼ぶ）を案内する。
function removedFieldError(field: string): { error: string; code: string } {
  return {
    error: `\`${field}\` is no longer supported: the isolated scheduled-task run mode was removed. Every task now runs in its bound session; call the \`create_sub_session\` tool from the task prompt for per-run isolation.`,
    code: 'unsupported_field',
  };
}

/**
 * Parses an optional `name` field. Accepts:
 *  - absent / null / empty-string → `{ value: undefined }` (unnamed / clear)
 *  - a non-empty string within the length cap → `{ value: trimmed }`
 *  - anything else → `{ error }`
 *
 * 日本語
 * 任意の `name` フィールドを解析する。受け付けるもの:
 *  - 未指定 / null / 空文字 → `{ value: undefined }`（名前なし / 削除）
 *  - 長さ上限内の空でない文字列 → `{ value: 前後の空白を除いた値 }`
 *  - それ以外 → `{ error }`
 */
function parseNameField(raw: unknown): { value?: string; error?: string } {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw !== 'string') {
    return { error: '`name` must be a string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { value: undefined };
  if (trimmed.length > MAX_NAME_LENGTH) {
    return { error: `\`name\` exceeds ${MAX_NAME_LENGTH}-character limit` };
  }
  return { value: trimmed };
}
