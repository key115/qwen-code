/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * BackgroundTaskRegistry は非同期のバックグラウンドサブエージェントと、`isBackgrounded: false` で実行中の同期サブエージェントを追跡します。親ターンが待機する同期実行も、同じバッジとダイアログに表示します。共通のレジストリと UI を使いますが、ライフサイクルは異なります。
 * - `isBackgrounded: true` のエントリはターンをまたいで残り、終端状態に達すると `<task-notification>` を送ります。親に結果を返す経路はこの通知だけです。`hasUnfinalizedTasks()` の対象になるため、ヘッドレスの呼び出し元は通知が届くまでループを維持します。
 * - `isBackgrounded: false` のエントリは親のツール呼び出しの間だけ存在し、`execute()` が戻るとすぐに登録を解除します。結果は通常のツール結果として返し、XML 通知は送りません。ヘッドレス実行の終了を待たせる対象にも含みません。
 * @fileoverview BackgroundTaskRegistry — tracks background (async) sub-agents
 * and, with `isBackgrounded: false`, the currently-running synchronous
 * sub-agents whose UI is routed through the same pill+dialog while the
 * parent turn waits on them. Both share the registry (and the dialog
 * wiring) but differ in lifecycle:
 *
 * - `isBackgrounded: true` entries persist across turns, emit a
 *   `<task-notification>` on terminal status (the parent's only return
 *   channel), and contribute to `hasUnfinalizedTasks()` so headless callers
 *   keep their loop alive.
 * - `isBackgrounded: false` entries live for the duration of the parent's
 *   tool-call, are unregistered as soon as `execute()` returns, deliver
 *   their result through the normal tool-result channel (no XML envelope),
 *   and don't participate in the headless holdback.
 */

import { ToolConfirmationOutcome } from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import { escapeXml } from '../utils/xml.js';
import { patchAgentMeta } from './agent-transcript.js';
import { runOutsideAgentContext } from './runtime/agent-context.js';
import {
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentApprovalResolvedEvent,
  type AgentEventEmitter,
} from './runtime/agent-events.js';
import type { AgentExternalInput } from './runtime/agent-types.js';
import type { TaskBase, TaskRegistration, TaskStatus } from './tasks/types.js';

const debugLogger = createDebugLogger('BACKGROUND_TASKS');

const MAX_DESCRIPTION_LENGTH = 40;
/**
 * Cap on each agent's rolling `recentActivities` buffer. Exported so UI
 * consumers that render the buffer (e.g. the detail dialog's Progress
 * section) can bound their display to the same value instead of
 * hardcoding a coincidentally-equal number.
 *
 * 日本語
 * 各エージェントが `recentActivities` に保持する直近の活動件数の上限です。詳細ダイアログの「進捗」などの表示側でも同じ上限を使い、たまたま同じ数値を直書きすることがないよう公開します。
 */
export const MAX_RECENT_ACTIVITIES = 10;
export const DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS = 10;
export const BACKGROUND_AGENT_CONCURRENCY_ENV =
  'QWEN_CODE_MAX_BACKGROUND_AGENTS';

function normalizeBackgroundApprovalOutcome(
  outcome: Parameters<BackgroundApproval['respond']>[0],
  confirmationDetails: BackgroundApproval['confirmationDetails'],
): Parameters<BackgroundApproval['respond']>[0] {
  if (
    outcome === ToolConfirmationOutcome.ProceedAlways ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysProject ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysUser ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysServer ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysTool
  ) {
    if (
      confirmationDetails.type === 'plan' &&
      outcome === ToolConfirmationOutcome.ProceedAlways
    ) {
      return outcome;
    }
    return ToolConfirmationOutcome.Cancel;
  }
  return outcome;
}

export function resolveMaxConcurrentBackgroundAgents(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[BACKGROUND_AGENT_CONCURRENCY_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS;
  }

  // Parse through the shared helper so only plain decimal integers are
  // accepted; Number() alone would let "0x10"/"1e2"/"1.0" slip through.
  //
  // 日本語
  // 共通のヘルパーで解析し、通常の 10 進整数表記だけを受け付けます。
  // Number() だけでは "0x10"、"1e2"、"1.0" といった表記も受け付けてしまいます。
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${BACKGROUND_AGENT_CONCURRENCY_ENV}=${JSON.stringify(raw)}, ` +
        `using default (${DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS})`,
    );
    return DEFAULT_MAX_CONCURRENT_BACKGROUND_AGENTS;
  }

  return parsed;
}

export const MAX_CONCURRENT_BACKGROUND_AGENTS =
  resolveMaxConcurrentBackgroundAgents();

/**
 * Normalize the `agents.maxParallelAgentsByModel` setting into a clean
 * model-ID → cap map. Drops entries whose key is blank or whose value is not
 * a positive integer (mirrors the validation the global cap goes through) so
 * a malformed settings file degrades to "no per-model cap" rather than
 * throwing at construction.
 *
 * 日本語
 * `agents.maxParallelAgentsByModel` を正規化し、モデル ID ごとの上限を持つマップを作ります。キーが空か、値が正の整数でない項目は、全体上限と同じ規則で除外します。設定ファイルに不正な値があっても構築時に例外にせず、そのモデルの個別上限が未設定という扱いにします。
 */
function normalizePerModelConcurrency(
  raw: ReadonlyMap<string, number> | Record<string, number> | undefined,
): Map<string, number> {
  const result = new Map<string, number>();
  if (!raw) {
    return result;
  }
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [model, value] of entries) {
    const key = model?.trim();
    if (!key) {
      continue;
    }
    if (!Number.isInteger(value) || value < 1) {
      debugLogger.warn(
        `Invalid maxParallelAgentsByModel[${JSON.stringify(model)}]=` +
          `${JSON.stringify(value)}; ignoring (must be a positive integer).`,
      );
      continue;
    }
    result.set(key, value);
  }
  return result;
}

/**
 * Cap on how many fully-finalized terminal entries (those that have
 * already emitted their terminal `task-notification`) the registry
 * retains. Without this cap, every short-lived background subagent
 * leaves a row in the Background tasks dialog and pill forever,
 * crowding out the running entries the user actually opened the
 * dialog to find. Mirrors the rationale + retention pattern in
 * `MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS` and
 * `BackgroundShellRegistry.MAX_RETAINED_TERMINAL_SHELLS`.
 *
 * Entries that are still `running`, `paused`, or `cancelled` but
 * not yet notified are NEVER evicted — pruning a not-yet-notified
 * cancelled entry would break the SDK contract that every
 * `register` pairs with exactly one terminal `task-notification`.
 *
 * 日本語
 * 終了処理が完了し、終端の `task-notification` を送信済みのエントリを保持する上限です。上限がなければ短時間で終わったサブエージェントもすべて「バックグラウンドタスク」のダイアログとバッジに残り、利用者が探す実行中の項目が埋もれます。`MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS` および `BackgroundShellRegistry.MAX_RETAINED_TERMINAL_SHELLS` と同じ方針で保持件数を制限します。
 * `running`、`paused`、または `cancelled` でも終了通知をまだ送っていないエントリは取り除きません。キャンセル後、通知前に取り除くと、各 `register` に終端の `task-notification` がちょうど 1 件対応するという SDK の契約が破られるためです。
 */
export const MAX_RETAINED_TERMINAL_AGENTS = 32;

// Grace period after cancel() before emitting a fallback cancelled
// notification. The natural handler (bgBody) almost always settles and
// emits the terminal notification with the real partial result well
// within this window; the timeout only fires for pathological tools
// that ignore AbortSignal. Must be long enough that normal scheduler
// unwind wins the race, short enough that a stuck headless wait loop
// doesn't feel hung.
//
// 日本語
// cancel() の後、予備のキャンセル通知を出すまでの猶予時間です。
// 通常のハンドラー（bgBody）はたいていこの時間内に決着し、
// 実際の途中結果を含む終端通知を十分早く送ります。
// タイムアウトが必要なのは、AbortSignal に応答しない例外的なツールだけです。
// 通常はスケジューラーの終了処理が先に完了するだけの長さを確保しつつ、
// ヘッドレスモードの待機ループが進まなくても、利用者に停止したと思わせない程度の
// 短さにします。
const CANCEL_GRACE_MS = 5000;

/**
 * Outcome used to auto-reject a parked approval that can no longer be
 * answered (the agent terminated, or the entry was gone when the event
 * arrived). `Cancel` resolves the parked tool call as denied so the
 * agent's reasoning loop unblocks instead of hanging.
 *
 * 日本語
 * エージェントの終了やイベント到着前のエントリ削除で、もう回答できない保留中の承認要求を自動的に拒否するための結果です。`Cancel` は待機中のツール呼び出しを拒否として決着させ、エージェントの推論ループが待ち続けるのを防ぎます。
 */
const REJECTED_OUTCOME = ToolConfirmationOutcome.Cancel;

/**
 * Single source of truth for the human-facing label of a background
 * entry. Shared by the notification payload (model-facing) and the TUI
 * dialog (user-facing) so the two surfaces never drift.
 *
 * When `includePrefix` is true (default), returns `subagentType: desc`;
 * when false, returns the bare truncated description — used where the
 * subagent type is already rendered separately (e.g. the dialog header).
 *
 * 日本語
 * バックグラウンドのエントリに付ける、読み手向けラベルの共通定義です。モデルに渡す通知のペイロードと、ユーザーに表示する TUI ダイアログが同じ定義を使い、表記のずれを防ぎます。
 * `includePrefix` が true（既定）の場合は `subagentType: desc` を返し、false の場合は長さを制限した説明文だけを返します。後者はダイアログの見出しなど、サブエージェントの種類を別に表示している場合に使います。
 */
export function buildBackgroundEntryLabel(
  entry: { description: string; subagentType?: string },
  options: { includePrefix?: boolean } = {},
): string {
  const { includePrefix = true } = options;
  let raw = entry.description;
  if (
    entry.subagentType &&
    raw.toLowerCase().startsWith(entry.subagentType.toLowerCase() + ':')
  ) {
    raw = raw.slice(entry.subagentType.length + 1).trimStart();
  }
  const truncated =
    raw.length > MAX_DESCRIPTION_LENGTH
      ? raw.slice(0, MAX_DESCRIPTION_LENGTH - 1) + '\u2026'
      : raw;
  return includePrefix && entry.subagentType
    ? `${entry.subagentType}: ${truncated}`
    : truncated;
}

// Subagent-produced strings (description, result, error) can contain `<`,
// `>`, or literal `</task-notification>` — without escaping, a subagent
// summarizing HTML or another agent's notification could close the
// envelope early and forge sibling tags (e.g. a faked <status>) that the
// parent model would treat as trusted metadata. Use the shared helper.

/**
 *
 * 日本語
 * 非推奨です。`./tasks/types.js` の `TaskStatus` を使用してください。既存の利用側、特に `nonInteractiveCli.ts` が変更なしでコンパイルできるよう、1 リリースの間は別名として保持します。基になる共用体型は同じです。
 * @deprecated Use `TaskStatus` from `./tasks/types.js`. Kept as a one-release
 * alias so existing consumers (notably `nonInteractiveCli.ts`) compile
 * unchanged; the underlying union is identical.
 */
export type BackgroundTaskStatus = TaskStatus;

export interface AgentCompletionStats {
  totalTokens: number;
  outputTokens: number;
  toolUses: number;
  durationMs: number;
}

/**
 * A tool call from a background agent that is parked waiting for the user
 * to approve or reject it from the parent session's UI ("permission
 * bubbling"). Without this, a background agent whose `approvalMode` still
 * requires confirmation for some call would be auto-denied — defeating the
 * point of backgrounding. The entry holds everything the shared
 * confirmation component needs to render plus the `respond` callback that
 * resumes the parked tool call.
 *
 * `confirmationDetails` deliberately omits `onConfirm` (the runtime owns
 * that via `respond`) — the UI renders the rest and calls `respond` with
 * the chosen outcome.
 *
 * 日本語
 * バックグラウンドエージェントのツール呼び出しを一時保留し、親セッションの UI でユーザーが許可または拒否するのを待つための情報です。この方法で承認要求を親に引き継がなければ、`approvalMode` で確認が必要な呼び出しはバックグラウンドに移すだけで自動拒否されてしまいます。エントリには共通の確認コンポーネントが表示に使う情報と、保留中の呼び出しを再開する `respond` コールバックを保持します。
 * `confirmationDetails` には意図的に `onConfirm` を含めません。ランタイムが `respond` を通してこの処理を管理します。UI は残りの情報を表示し、ユーザーが選んだ結果を `respond` に渡します。
 */
export interface BackgroundApproval {
  /** Tool-call id the approval belongs to. （この承認要求が対象とするツール呼び出しの ID です。） */
  callId: string;
  /** Tool name (e.g. `Shell`) — drives the row/notification label. （行や通知のラベルに使うツール名です。例は `Shell` です。） */
  name: string;
  /** Render-friendly one-line description of the call. （ツール呼び出しの内容を、画面表示に適した 1 行で説明します。） */
  description: string;
  /** Everything the confirmation UI needs except the owned `onConfirm`. （ランタイムが所有する `onConfirm` を除く、確認 UI の表示に必要な情報です。） */
  confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
  /** Resolve the parked call with the user's outcome. （ユーザーが選んだ結果で保留中の呼び出しを決着させます。） */
  respond: AgentApprovalRequestEvent['respond'];
  /** Emission timestamp (ms) — newest-first ordering in the UI. （通知を発行した時刻をミリ秒で表します。UI では新しい順に並べるために使います。） */
  at: number;
  /**
   * Set ONLY for approvals bridged from a NESTED agent onto this entry
   * (see AgentTool's nested approval bridge): the nested runtime's
   * subagentId (`<name>-<suffix>`), so the UI can say which descendant is
   * actually waiting. Undefined for the entry's own approvals — the
   * runtime id and the registry agentId use different suffixes, so
   * comparing them cannot distinguish own from nested; the bridge caller
   * declares it instead.
   *
   * 日本語
   * 入れ子のエージェントからこのエントリへ承認要求を引き継ぐ場合だけ設定します（AgentTool の入れ子の承認処理参照）。値は要求元ランタイムの subagentId（`<name>-<suffix>`）で、UI が実際に待っている子孫を示せます。エントリ自身の要求では undefined です。ランタイムの ID とレジストリの agentId は接尾辞が異なるため、比較しても自身の要求か子孫の要求かを区別できません。そのため、引き継ぐ呼び出し元が明示します。
   */
  subagentId?: string;
}

/**
 * A compact record of a recent tool invocation — drives the Progress
 * section of the detail dialog. The Agent tool maintains a rolling
 * buffer of these on each background entry by subscribing to the
 * subagent's event emitter.
 *
 * 日本語
 * 最近のツール呼び出しの簡潔な記録で、詳細ダイアログの「進捗」欄に使います。Agent ツールはサブエージェントの発行するイベントを購読し、各バックグラウンドエントリに直近の記録を一定数保持します。
 */
export interface BackgroundActivity {
  /** Tool name (e.g. `Bash`, `Read`). （ツール名です。例えば `Bash` や `Read` です。） */
  name: string;
  /** Short one-line description — the tool's own render-friendly summary. （ツール自身が出す、表示に適した短い 1 行の要約です。） */
  description: string;
  /** Emission timestamp (ms). （イベントを発行した時刻をミリ秒で表します。） */
  at: number;
}

/**
 * A tool call a foreground agent is waiting on through the parent session's
 * inline confirmation prompt. Display-only: unlike {@link BackgroundApproval}
 * it carries no `respond`, because the prompt is answered inline, not from
 * the Background tasks dialog.
 *
 * 日本語
 * フォアグラウンドのエージェントが、親セッション内の確認プロンプトを通して回答を待っているツール呼び出しです。表示専用であり、{@link BackgroundApproval} と異なり `respond` は保持しません。「バックグラウンドタスク」ダイアログではなく、親セッションのプロンプトで回答するためです。
 */
export interface InlineApprovalNotice {
  /** Tool-call id the prompt belongs to. （この確認プロンプトが対象とするツール呼び出しの ID です。） */
  callId: string;
  /** Tool name (e.g. `grep_search`). （ツール名です。例えば `grep_search` です。） */
  name: string;
  /** Render-friendly one-line description of the call. （ツール呼び出しの内容を、画面表示に適した 1 行で説明します。） */
  description: string;
  /** Emission timestamp (ms). （イベントを発行した時刻をミリ秒で表します。） */
  at: number;
}

/**
 * Agent kind of `TaskState`. Tracks one running subagent — either a
 * synchronous foreground run (`isBackgrounded: false`, awaited by the
 * parent's tool-call) or an async background run (`isBackgrounded: true`,
 * persists across turns and emits a terminal `<task-notification>`).
 *
 * Carries the shared `TaskBase` envelope plus agent-specific state:
 * subagent config, prompt, stats, recent activity buffer, persisted
 * sidecar metadata path, message queue, and resume hooks.
 *
 * 日本語
 * `TaskState` のうち、エージェントを表す種類です。親のツール呼び出しが同期的に待つフォアグラウンド実行（`isBackgrounded: false`）、またはターンをまたいで存続し、終了時に `<task-notification>` を送る非同期のバックグラウンド実行（`isBackgrounded: true`）を 1 件追跡します。
 * 共通の `TaskBase` の項目に加え、サブエージェントの設定、プロンプト、統計、直近の活動のバッファー、永続化した付随メタデータファイルのパス、メッセージキュー、再開用フックを保持します。
 */
export interface AgentTask extends TaskBase {
  sourceTurnId?: string;
  kind: 'agent';
  /**
   *
   * 日本語
   * 非推奨です。代わりに `id` を参照してください。互換性を保つ期間中は別名として残し、値は常に `id` と同じです。
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   */
  agentId: string;
  subagentType?: string;
  /**
   * Concrete model ID this agent runs with (resolved from the subagent's
   * model selector at launch time). Used to enforce per-model concurrency
   * caps (`agents.maxParallelAgentsByModel`); undefined when the model
   * could not be resolved, in which case a background entry is bounded only
   * by the global cap (foreground per-model claims are keyed by their own
   * resolved model and excluded from the global budget).
   *
   * 日本語
   * エージェントが使用する具体的なモデル ID です。起動時にサブエージェントのモデルセレクターから解決し、モデル単位の同時実行上限（`agents.maxParallelAgentsByModel`）を適用するために使います。解決できなければ undefined となり、バックグラウンド実行には全体上限だけを適用します。フォアグラウンドのモデル別予約は、その実行で解決したモデルをキーに管理し、全体のバックグラウンド用の枠には数えません。
   */
  model?: string;
  /**
   * AgentId of the sub-agent that spawned this one; null when launched
   * from the top-level session. Drives the nested-agent tree display in
   * the LiveAgentPanel and BackgroundTasksDialog. Mirrors
   * `AgentMeta.parentAgentId`.
   *
   * 日本語
   * このエージェントを起動したサブエージェントの agentId です。最上位のセッションから直接起動した場合は null です。`AgentMeta.parentAgentId` と同じ値を使い、LiveAgentPanel と BackgroundTasksDialog で親子関係をツリー表示します。
   */
  parentAgentId?: string | null;
  /**
   * Display name (`subagentType`) of the spawning sub-agent, captured at
   * registration time. Display-only: lets the orphan annotation
   * ("· from <parent>") survive the parent's eviction from the registry.
   *
   * 日本語
   * 起動元のサブエージェントの表示名（`subagentType`）を登録時に記録します。表示専用で、親がレジストリから取り除かれた後も、子の注記「· from <parent>」を表示できます。
   */
  parentName?: string;
  /**
   * Launch depth (0-based; 0 = spawned by the top-level session). Same
   * value as `AgentMeta.depth` / `childLaunchDepth()`. User-facing level
   * = depth + 1.
   *
   * 日本語
   * 起動の深さは 0 始まりで、0 は最上位のセッションからの直接起動を表します。`AgentMeta.depth` および `childLaunchDepth()` と同じ値で、ユーザーに表示する階層は depth + 1 です。
   */
  depth?: number;
  /**
   * True if the task is running asynchronously (parent has moved on, the
   * task persists across turns and emits a terminal XML notification).
   * False if the parent's tool-call is synchronously awaiting it; the
   * result is delivered through the normal tool-result channel and no
   * XML envelope fires. Replaces the older `flavor: 'foreground' |
   * 'background'` discriminator — same binary fact, named after the
   * question every read site asks.
   *
   * 日本語
   * 非同期で動くタスクは true です。親は先に進み、タスクはターンをまたいで存続し、終了時に XML 通知を送ります。親のツール呼び出しが同期的に待つ場合は false です。結果は通常のツール結果として返し、XML 通知は発行しません。以前の flavor: 'foreground' | 'background' と同じ二者択一を、各参照箇所が実際に知りたい「バックグラウンド化されたか」という名前で表します。
   */
  isBackgrounded: boolean;
  /** The live run has its own working directory and survives session relocation. （実行中のタスクが独自の作業ディレクトリを持ち、セッションの作業場所が移っても存続することを示します。） */
  workspacePinned?: boolean;
  status: TaskStatus;
  result?: string;
  error?: string;
  /**
   * Present when the task cannot accept input or be continued, including
   * one-shot executors and paused tasks blocked from recovery.
   *
   * 日本語
   * 単発実行の処理や復旧できない一時停止中のタスクなど、入力の受付または処理の続行ができないときに設定します。
   */
  resumeBlockedReason?: string;
  /**
   * Asked once, as the terminal notification is built: text the session
   * adds to it for the model, outside the agent's own result, or undefined.
   *
   * 日本語
   * 終端通知を組み立てるときに 1 回だけ呼び出します。エージェント自身の結果とは別に、セッションがモデル向けの通知へ加えるテキストを返します。追加がなければ undefined です。
   */
  notificationFollowUp?: () => string | undefined;
  /**
   * Present when `send_message` must not reach the running task, though
   * its own inputs (a Monitor it started) still do.
   *
   * 日本語
   * 実行中のタスクに `send_message` を届けてはいけない場合に設定します。そのタスク自身の入力（自分で開始した Monitor の通知など）は引き続き届きます。
   */
  messagesBlockedReason?: string;
  stats?: AgentCompletionStats;
  toolUseId?: string;
  /**
   * The original user-supplied prompt for the background task. Surfaced
   * verbatim in the detail dialog's Prompt section. Optional because
   * resume-restored entries may not have it.
   *
   * 日本語
   * バックグラウンドタスクのためにユーザーが指定した元のプロンプトです。詳細ダイアログの「プロンプト」欄にそのまま表示します。再開時に復元したエントリには残っていない場合があるため、省略可能です。
   */
  prompt?: string;
  /**
   * Rolling buffer (newest last, capped at MAX_RECENT_ACTIVITIES) of
   * recent tool invocations by this agent. Feeds the detail dialog's
   * Progress section. Replaced as a new array each time an activity is
   * appended so reference-based change detection works. Optional:
   * callers may register without providing it, and `appendActivity`
   * initializes the array lazily.
   *
   * 日本語
   * このエージェントによる最近のツール呼び出しを MAX_RECENT_ACTIVITIES 件まで保持します。新しいものは末尾で、詳細ダイアログの「進捗」欄に使います。参照の変化を検出できるよう、活動を加えるたびに新しい配列に置き換えます。登録時には省略でき、`appendActivity` が初回の追加時に初期化します。
   */
  recentActivities?: readonly BackgroundActivity[];
  /**
   * Tool calls this background agent has parked awaiting user approval
   * (permission bubbling). Empty/absent unless the agent opted into
   * bubbling AND a tool call reached `awaiting_approval`. Each is answered
   * via its `respond` callback; answering removes it from this list.
   * Newest last, mirroring `recentActivities`.
   *
   * 日本語
   * バックグラウンドのエージェントがユーザーの承認を待つため保留したツール呼び出しです。親への承認要求の引き継ぎを有効にし、かつ呼び出しが `awaiting_approval` に達するまでは、空または未設定です。各要求に `respond` コールバックで回答すると、リストから取り除かれます。`recentActivities` と同様、新しい項目を末尾に置きます。
   */
  pendingApprovals?: readonly BackgroundApproval[];
  /**
   * Tool calls this FOREGROUND agent is waiting on through the parent
   * session's inline confirmation prompt, newest last. Display-only, so
   * the live panel can say the agent is waiting for approval instead of
   * showing its last activity as if it were still running. Set by
   * {@link BackgroundTaskRegistry.trackInlineApprovals}.
   *
   * 日本語
   * フォアグラウンドのエージェントが、親セッション内の確認プロンプトで回答を待っているツール呼び出しの一覧です。新しい項目を末尾に置きます。これは表示専用です。ライブパネルは直前の活動がまだ進行中であるかのように見せず、「承認待ち」と表示できます。{@link BackgroundTaskRegistry.trackInlineApprovals} が設定します。
   */
  inlineApprovals?: readonly InlineApprovalNotice[];
  /** Absolute path to the agent's sidecar metadata file. （エージェントに付随するメタデータファイルの絶対パスです。） */
  metaPath?: string;
  /**
   * Inputs queued for delivery between tool rounds.
   * Strings are parent `send_message` payloads; notification objects are
   * owner-routed Monitor notifications.
   *
   * 日本語
   * ツール実行のラウンド間で配信する入力の待ち行列です。文字列は親の `send_message` の本文、通知オブジェクトは所有者を指定して転送された Monitor 通知です。
   */
  pendingMessages?: AgentExternalInput[];
  /**
   * Persisted sidecar status to write when the current cancellation settles.
   * Explicit user cancellation uses `cancelled`; shutdown interruption keeps
   * `running` so `/resume` can recover the work later.
   *
   * 日本語
   * 現在のキャンセルが確定したときに、付随メタデータファイルへ保存する状態です。ユーザーによる明示的なキャンセルは `cancelled`、シャットダウンによる中断は後で `/resume` から復旧できるよう `running` を維持します。
   */
  persistedCancellationStatus?: Extract<TaskStatus, 'running' | 'cancelled'>;
}

/**
 *
 * 日本語
 * 非推奨です。`AgentTask` に改名しました。外部 SDK の利用者向けに型の別名を 1 リリースの間維持し、PR 2 が取り込まれた後のリリースで削除します。
 * @deprecated Renamed to `AgentTask`. Kept as a one-release type alias for
 * external SDK consumers; will be removed in the release after PR 2 lands.
 */
export type BackgroundTaskEntry = AgentTask;

/**
 * Shape callers pass to {@link BackgroundTaskRegistry.register}; the
 * registry derives the shared `TaskBase` envelope (`id`, `kind`,
 * `outputOffset`, `notified`) from these and the surrounding context.
 * `outputFile` is required here because every agent run reserves a JSONL
 * transcript path at registration.
 *
 * 日本語
 * 呼び出し元が {@link BackgroundTaskRegistry.register} に渡すデータの構造です。レジストリはこの入力と周囲のコンテキストから共通の `TaskBase` 項目（`id`、`kind`、`outputOffset`、`notified`）を設定します。各エージェントの実行は登録時に JSONL の会話記録用パスを確保するため、ここでは `outputFile` が必須です。
 */
export type AgentTaskRegistration = TaskRegistration<AgentTask>;

export interface BackgroundTaskRegisterOptions {
  suppressRegisterCallback?: boolean;
  preserveNotificationState?: boolean;
  slotReservation?: BackgroundSlotReservation;
}

export interface NotificationMeta {
  sourceTurnId?: string;
  agentId: string;
  status: TaskStatus;
  stats?: AgentCompletionStats;
  toolUseId?: string;
  todoWorkChainId?: string;
  label?: string;
}

export type BackgroundNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: NotificationMeta,
) => void;

export type BackgroundRegisterCallback = (entry: AgentTask) => void;

interface BackgroundTaskCancelOptions {
  notify?: boolean;
  persistedStatus?: Extract<TaskStatus, 'running' | 'cancelled'>;
}

/**
 * Fires on entry status transitions: `register`, `complete`, `fail`,
 * `cancel`, `finalizeCancelled`, `finalizeCancellationIfPending`,
 * `abandon`, `unregisterForeground`, and `reset`. Intentionally does
 * NOT fire on `appendActivity` so consumers that only care about the
 * roster don't re-render on every tool call a background agent makes.
 *
 * Ordering relative to the registry mutation falls into two camps:
 *   - **Keeps the entry around** (`register` / `complete` / `fail` /
 *     `cancel` / `finalizeCancelled` /
 *     `finalizeCancellationIfPending` / `abandon`): emit while the
 *     entry is still in the Map (the status field has been mutated
 *     in place to its terminal value), so a callback that re-reads
 *     `registry.get(entry.agentId)` sees the entry. Snapshot-style
 *     consumers calling `getAll()` see the new status too.
 *   - **Removes the entry** (`unregisterForeground`, `reset`):
 *     deletes from the Map BEFORE emitting so snapshot-style
 *     consumers drop the row. The `entry` arg carries the agent's
 *     last live state for log / display consumers; `registry.get`
 *     and `getAll` already reflect the deletion.
 *
 * 日本語
 * エントリの状態が変わる `register`、`complete`、`fail`、`cancel`、`finalizeCancelled`、`finalizeCancellationIfPending`、`abandon`、`unregisterForeground`、`reset` で通知します。エージェント一覧だけを必要とする利用側が毎回のツール呼び出しで再描画しないよう、`appendActivity` では通知しません。
 * 通知とレジストリ更新の順序は 2 通りです。
 * - エントリを残す `register`、`complete`、`fail`、`cancel`、`finalizeCancelled`、`finalizeCancellationIfPending`、`abandon` では、状態更新をその場で反映し、Map にエントリがある間に通知します。コールバックで `registry.get(`entry`.agentId)` を呼ぶとそのエントリが返り、`getAll()` にも新しい状態が反映されています。
 * - `unregisterForeground` と `reset` では、通知前にエントリを Map から削除し、スナップショットの一覧から対象の行が消えるようにします。ログや表示用に渡す `entry` 引数には最後の状態が残りますが、`registry.get` と `getAll` はすでに削除後の状態です。
 */
export type BackgroundStatusChangeCallback = (entry?: AgentTask) => void;

/** Fires on `appendActivity` — scoped to detail-view consumers. （`appendActivity` で発行し、詳細表示を行う利用側だけに通知します。） */
export type BackgroundActivityChangeCallback = (entry: AgentTask) => void;

/**
 * Fires when a background agent's pending-approval queue changes (a tool
 * call is parked for confirmation, or a parked one is answered/cleared).
 * Distinct from `statusChange` so the footer pill and roster snapshot can
 * react to "needs approval" without re-rendering on every tool call, and
 * distinct from `activityChange` so a consumer can subscribe to approvals
 * alone. The arg carries the affected entry (with its current
 * `pendingApprovals`).
 *
 * 日本語
 * バックグラウンドエージェントの承認待ちキューが変化したときに通知します。呼び出しを承認待ちにしたとき、回答したとき、要求を取り除いたときが該当します。`statusChange` とは別にし、フッターのバッジと一覧が呼び出しごとに再描画せず「承認が必要」の変化だけを反映できるようにします。`activityChange` とも別なので、承認だけを購読できます。引数には現在の `pendingApprovals` を含む対象エントリを渡します。
 */
export type BackgroundApprovalChangeCallback = (entry: AgentTask) => void;

export type ResidentAgentContinuationResult =
  | 'continued'
  | 'fallback'
  | 'capacity_wait'
  | 'not_completed';

/**
 * Session-scoped handle for a background agent whose runtime remains alive
 * after a completed turn. The handle is deliberately not part of AgentTask:
 * task state is serializable, while the live runtime is process-local.
 *
 * 日本語
 * ターンの完了後もランタイムが存続するバックグラウンドエージェントを指す、セッション単位のハンドルです。AgentTask はシリアライズできますが、実行中のランタイムはプロセス内にだけ存在するため、ハンドルは AgentTask から分けています。
 */
export interface ResidentBackgroundAgent {
  continue(input: AgentExternalInput): ResidentAgentContinuationResult;
  dispose(): void;
}

type MessageWaiter = () => void;

export interface BackgroundTaskRegistryOptions {
  maxConcurrentBackgroundAgents?: number;
  /**
   * Per-model concurrency caps keyed by concrete model ID. Each value is the
   * maximum number of top-level sub-agents (background and foreground
   * alike) that may run concurrently on that model. A model not present here
   * falls back to the global `maxConcurrentBackgroundAgents` cap for
   * background launches and is uncapped for foreground launches — list a
   * model here to bound its foreground fan-out. Useful when a model has a
   * lower concurrency capacity than the rest of the fleet.
   *
   * 日本語
   * 具体的なモデル ID ごとの同時実行上限です。各値は、そのモデルで同時に動かせる最上位サブエージェント数の上限で、フォアグラウンドとバックグラウンドを合わせて数えます。記載のないモデルでは、バックグラウンド起動には全体の `maxConcurrentBackgroundAgents` が適用され、フォアグラウンドの起動数には上限がありません。フォアグラウンドの並列起動数も制限したいモデルをここに指定します。一部のモデルだけ同時実行可能数が少ない場合に使えます。
   */
  maxConcurrentBackgroundAgentsByModel?:
    | ReadonlyMap<string, number>
    | Record<string, number>;
}

export interface BackgroundSlotReservation {
  readonly id: symbol;
  /**
   * Concrete model ID the slot was reserved for; undefined when the launch
   * path could not resolve a model. Carried so the per-model cap can be
   * checked consistently across reserve → consume → release.
   *
   * 日本語
   * 枠を予約した具体的なモデル ID です。起動経路でモデルを解決できなければ undefined です。予約、消費、解放のすべてでモデルごとの上限を一貫して検証できるよう保持します。
   */
  readonly model?: string;
}

interface BackgroundSlotWaiter {
  readonly signal?: AbortSignal;
  /** Concrete model ID the waiter needs a slot for (per-model cap check). （待機中の起動が枠を必要とする具体的なモデル ID です。モデル別上限の判定に使います。） */
  readonly model?: string;
  /**
   * Owner whose notification should count this launch. Undefined preserves
   * the legacy behavior for callers that do not provide owner information.
   *
   * 日本語
   * この起動を通知の件数に含める所有者です。所有者情報を提供しない呼び出し元は undefined とし、従来の動作を維持します。
   */
  readonly ownerId: string | null | undefined;
  readonly resolve: (reservation: BackgroundSlotReservation) => void;
  readonly reject: (error: Error) => void;
  readonly onAbort: () => void;
}

interface BackgroundSlotClaim {
  readonly model: string | undefined;
  /** Undefined means the caller did not opt into owner tracking. （undefined は、呼び出し元が所有者の追跡を有効にしていないことを表します。） */
  readonly ownerId: string | null | undefined;
  /**
   * True for a top-level FOREGROUND launch that reserves only against the
   * per-model cap. Foreground claims are counted in the per-model tally (so
   * background and foreground share one model's cap) but excluded from the
   * global background budget, owner-scoped outstanding-launch notifications,
   * and headless liveness — none of which should treat a synchronous
   * foreground run as a background launch.
   *
   * 日本語
   * 最上位のフォアグラウンド起動がモデル別の枠だけを予約する場合に true になります。1 つのモデルの上限をフォアグラウンドとバックグラウンドで共有するため、フォアグラウンドの予約もモデル別の件数に含めます。一方、バックグラウンド全体の予算、所有者別の未完了起動の通知、ヘッドレス実行を継続するかの判定には含めません。これらは同期的なフォアグラウンド処理をバックグラウンド起動として扱うべきではないためです。
   */
  readonly foreground?: boolean;
}

const BACKGROUND_SLOT_WAIT_CANCELLED =
  'Agent launch cancelled while waiting for a background slot.';

export const FOREGROUND_MODEL_SLOT_WAIT_CANCELLED =
  'Agent launch cancelled while waiting for a model slot.';

export class BackgroundTaskRegistry {
  private readonly agents = new Map<string, AgentTask>();
  private readonly residentAgents = new Map<string, ResidentBackgroundAgent>();
  private readonly messageWaiters = new Map<string, Set<MessageWaiter>>();
  private readonly finishingAgents = new Set<string>();
  private readonly finishingWaiters = new Map<
    string,
    Set<(settled: boolean) => void>
  >();
  private readonly waitQueue: BackgroundSlotWaiter[] = [];
  // Waiters for a foreground per-model slot. Kept separate from `waitQueue`
  // because a foreground waiter is admitted on per-model headroom alone and
  // must not be gated by the global background budget that `drainWaitQueue`
  // enforces.
  //
  // 日本語
  // フォアグラウンドでモデル別の枠を待っている起動です。`waitQueue` とは分けて管理します。
  // フォアグラウンドの起動はモデル別の空きだけで受け付けるため、
  // `drainWaitQueue` が適用するバックグラウンド全体の予算に
  // 制約されないようにします。
  private readonly foregroundWaitQueue: BackgroundSlotWaiter[] = [];
  // Maps each outstanding slot reservation to the concrete model ID and the
  // owner that initiated it. A Map rather than a Set lets concurrency checks
  // count the model while owner-scoped notifications count launches that have
  // not reached register() yet.
  //
  // 日本語
  // 未消費の枠の予約ごとに、具体的なモデル ID と
  // 予約した所有者を対応付けます。Set ではなく Map を使うことで、同時実行判定では
  // モデル別の件数を数え、所有者別の通知では register() に達していない
  // 起動も数えられます。
  private readonly reservedBackgroundSlots = new Map<
    symbol,
    BackgroundSlotClaim
  >();
  private readonly maxConcurrentBackgroundAgents: number;
  // Per-model concurrency caps keyed by concrete model ID. Empty when no
  // `agents.maxParallelAgentsByModel` is configured, in which case
  // background launches fall back to the global cap and foreground launches
  // are uncapped.
  //
  // 日本語
  // 具体的なモデル ID をキーにしたモデル別の同時実行上限です。
  // `agents.maxParallelAgentsByModel` を設定していない場合は空で、
  // バックグラウンドの起動には全体上限を適用し、フォアグラウンドの起動数は
  // 制限しません。
  private readonly maxConcurrentBackgroundAgentsByModel: Map<string, number>;
  private notificationCallback?: BackgroundNotificationCallback;
  private registerCallback?: BackgroundRegisterCallback;
  private statusChangeCallback?: BackgroundStatusChangeCallback;
  private activityChangeCallback?: BackgroundActivityChangeCallback;
  private approvalChangeCallback?: BackgroundApprovalChangeCallback;

  constructor(options: BackgroundTaskRegistryOptions = {}) {
    const configured =
      options.maxConcurrentBackgroundAgents ?? MAX_CONCURRENT_BACKGROUND_AGENTS;
    this.maxConcurrentBackgroundAgents =
      Number.isInteger(configured) && configured >= 1
        ? configured
        : MAX_CONCURRENT_BACKGROUND_AGENTS;
    this.maxConcurrentBackgroundAgentsByModel = normalizePerModelConcurrency(
      options.maxConcurrentBackgroundAgentsByModel,
    );
  }

  /**
   * Whether a new background agent may start. Always bounded by the global
   * cap; when `model` is given and a per-model cap is configured for it, the
   * per-model cap must also have room.
   *
   * 日本語
   * 新しいバックグラウンドエージェントを開始できるかを示します。全体の上限を常に適用し、`model` を指定してモデル別上限が設定されていれば、その枠にも空きが必要です。
   */
  canStartBackgroundAgent(model?: string): boolean {
    if (
      this.getClaimedBackgroundSlotCount() >= this.maxConcurrentBackgroundAgents
    ) {
      return false;
    }
    const perModelCap = this.resolvePerModelCap(model);
    if (
      perModelCap !== undefined &&
      this.getClaimedBackgroundSlotCount(model) >= perModelCap
    ) {
      return false;
    }
    return true;
  }

  getMaxConcurrentBackgroundAgents(): number {
    return this.maxConcurrentBackgroundAgents;
  }

  assertCanStartBackgroundAgent(model?: string): void {
    const claimed = this.getClaimedBackgroundSlotCount();
    if (claimed >= this.maxConcurrentBackgroundAgents) {
      debugLogger.warn(
        `Background agent concurrency cap reached: ` +
          `${claimed}/${this.maxConcurrentBackgroundAgents}. ` +
          `Refusing new background agent.`,
      );
      throw new Error(
        `Cannot start background agent: maximum concurrent background agents ` +
          `(${this.maxConcurrentBackgroundAgents}) reached. Stop an existing ` +
          `agent first.`,
      );
    }
    const perModelCap = this.resolvePerModelCap(model);
    if (perModelCap !== undefined) {
      const claimedForModel = this.getClaimedBackgroundSlotCount(model);
      if (claimedForModel >= perModelCap) {
        debugLogger.warn(
          `Background per-model concurrency cap reached for ` +
            `${JSON.stringify(model)}: ${claimedForModel}/${perModelCap} ` +
            `(foreground sub-agent claims included). Refusing new background agent.`,
        );
        const foregroundClaims = this.countForegroundClaimsOnModel(model);
        const reason =
          foregroundClaims > 0
            ? `a running foreground sub-agent counts toward it. Wait for it to ` +
              `finish or stop an agent on that model first.`
            : `it is already held by running background agents. Wait for one to ` +
              `finish or stop an agent on that model first.`;
        throw new Error(
          `Cannot start background agent: the concurrency cap ` +
            `for model "${model}" (${perModelCap}) reached — ${reason}`,
        );
      }
    }
  }

  /** Configured per-model cap for `model`, or undefined when none applies. （`model` に設定されているモデル別上限を返します。適用する上限がなければ undefined です。） */
  resolvePerModelCap(model?: string): number | undefined {
    if (model === undefined) {
      return undefined;
    }
    return this.maxConcurrentBackgroundAgentsByModel.get(model);
  }

  async waitForBackgroundSlot(
    signal?: AbortSignal,
    model?: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation> {
    if (signal?.aborted) {
      throw new Error(BACKGROUND_SLOT_WAIT_CANCELLED);
    }
    const reservation = this.tryReserveBackgroundSlot(model, ownerId);
    if (reservation) {
      return reservation;
    }

    return new Promise<BackgroundSlotReservation>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waitQueue.indexOf(waiter);
        if (index !== -1) {
          this.waitQueue.splice(index, 1);
        }
        reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
      };
      const waiter: BackgroundSlotWaiter = {
        signal,
        model,
        ownerId,
        resolve,
        reject,
        onAbort,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  tryReserveBackgroundSlot(
    model?: string,
    ownerId?: string | null,
  ): BackgroundSlotReservation | undefined {
    if (!this.canStartBackgroundAgent(model)) {
      return undefined;
    }
    return this.reserveBackgroundSlot(model, ownerId);
  }

  /**
   * Reserve a per-model slot for a top-level FOREGROUND launch. Consults only
   * the per-model cap — never the global background budget — so a foreground
   * run is never blocked by background agents running on other models. Returns
   * `undefined` when the model has no configured cap (the caller should not
   * wait) or when the model's per-model cap is already full.
   *
   * 日本語
   * 最上位のフォアグラウンド起動用にモデル別の枠を予約します。モデル別上限だけを調べるため、別モデルのバックグラウンドエージェントによりブロックされることはありません。モデルに上限が設定されていない場合（呼び出し元は待たなくてよい場合）も、上限がすでに埋まっている場合も、戻り値は `undefined` です。
   */
  tryReserveForegroundModelSlot(
    model: string,
    ownerId?: string | null,
  ): BackgroundSlotReservation | undefined {
    const cap = this.resolvePerModelCap(model);
    if (cap === undefined) {
      return undefined;
    }
    if (this.getClaimedBackgroundSlotCount(model) >= cap) {
      return undefined;
    }
    return this.reserveBackgroundSlot(model, ownerId, true);
  }

  /**
   * Reserve a foreground per-model slot, waiting if the model's cap is full.
   * Returns `undefined` immediately when the model has no configured cap, so
   * the caller can treat "no cap" and "reserved" uniformly.
   *
   * 日本語
   * モデル別のフォアグラウンド枠を予約し、満員なら空くまで待ちます。モデルに上限がなければ直ちに `undefined` を返し、呼び出し元は「上限なし」と「予約できた」を同じように扱えます。
   */
  async reserveForegroundModelSlotOrWait(
    signal: AbortSignal | undefined,
    model: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation | undefined> {
    if (this.resolvePerModelCap(model) === undefined) {
      return undefined;
    }
    const immediate = this.tryReserveForegroundModelSlot(model, ownerId);
    if (immediate) {
      return immediate;
    }
    return await this.waitForForegroundModelSlot(signal, model, ownerId);
  }

  /**
   * Wait for a foreground per-model slot to free. Rejects with a
   * foreground-specific cancellation message (not the background one) so an
   * aborted foreground launch is not reported as a background-subsystem
   * failure.
   *
   * 日本語
   * フォアグラウンドのモデル別枠が空くのを待ちます。待機が中止された場合はフォアグラウンド専用のキャンセルメッセージで拒否し、バックグラウンド機構の障害と誤って報告するのを防ぎます。
   */
  async waitForForegroundModelSlot(
    signal: AbortSignal | undefined,
    model: string,
    ownerId?: string | null,
  ): Promise<BackgroundSlotReservation> {
    if (signal?.aborted) {
      throw new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED);
    }
    const reservation = this.tryReserveForegroundModelSlot(model, ownerId);
    if (reservation) {
      return reservation;
    }
    return new Promise<BackgroundSlotReservation>((resolve, reject) => {
      const onAbort = () => {
        const index = this.foregroundWaitQueue.indexOf(waiter);
        if (index !== -1) {
          this.foregroundWaitQueue.splice(index, 1);
        }
        reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
      };
      const waiter: BackgroundSlotWaiter = {
        signal,
        model,
        ownerId,
        resolve,
        reject,
        onAbort,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.foregroundWaitQueue.push(waiter);
    });
  }

  getQueuedCount(): number {
    return this.waitQueue.length;
  }

  /** Number of foreground launches currently waiting on a per-model slot. （現在、モデル別枠を待機しているフォアグラウンド起動の数です。） */
  getForegroundQueuedCount(): number {
    return this.foregroundWaitQueue.length;
  }

  /**
   * Number of slots currently claimed on `model` — running background agents
   * plus outstanding foreground and background claims. Lets a caller render
   * occupancy (`claimed/cap`) rather than only queue depth when a launch is
   * blocked behind a running agent, which is the common case the queue-depth
   * text alone cannot describe.
   *
   * 日本語
   * `model` で現在使われている枠の数です。実行中のバックグラウンドエージェントと、フォアグラウンド・バックグラウンド両方の未消費予約を含めます。既存の実行があるため起動を待つ場合、キューの長さだけでは状況が分からないので、利用側は `claimed/cap` として枠の占有状況を表示できます。
   */
  getClaimedModelSlotCount(model: string): number {
    return this.getClaimedBackgroundSlotCount(model);
  }

  releaseBackgroundSlot(reservation: BackgroundSlotReservation): void {
    if (this.reservedBackgroundSlots.delete(reservation.id)) {
      this.drainQueues();
    }
  }

  register(
    registration: AgentTaskRegistration,
    options: BackgroundTaskRegisterOptions = {},
  ): AgentTask {
    const existing = this.agents.get(registration.agentId);
    const wasRunningBackground =
      existing?.isBackgrounded === true && existing.status === 'running';
    if (registration.status === 'running' && registration.isBackgrounded) {
      const isReplacingRunning = existing?.status === 'running';
      if (!isReplacingRunning) {
        if (options.slotReservation) {
          this.consumeBackgroundSlot(options.slotReservation);
        } else {
          this.assertCanStartBackgroundAgent(registration.model);
        }
      }
    }
    if (existing && existing !== registration) {
      this.disposeResidentAgent(registration.agentId);
    }

    // Mutate the registration in place to graduate it to an `AgentTask`.
    // Returning the same reference lets callers (e.g. the resume service)
    // continue using their local variable post-register and lets external
    // consumers see updates the registry makes without an extra `get()`.
    //
    // 日本語
    // 登録用データをその場で更新して `AgentTask` にします。
    // 同じ参照を返すため、再開サービスなどの呼び出し元は
    // 登録後も手元の変数をそのまま使え、外部の利用側にも
    // `get()` し直さずにレジストリの更新が反映されます。
    const entry = registration as AgentTask;
    entry.id = registration.agentId;
    entry.kind = 'agent';
    entry.outputOffset = options.preserveNotificationState
      ? ((registration as AgentTask).outputOffset ?? 0)
      : 0;
    entry.notified = options.preserveNotificationState
      ? ((registration as AgentTask).notified ?? false)
      : false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    if (!options.preserveNotificationState) {
      entry.sourceTurnId =
        getInvocationContext()?.promptId ?? promptIdContext.getStore();
    }
    entry.pendingMessages = registration.pendingMessages ?? [];
    // Resolve the parent's display name at registration time — before the
    // parent can evict — so the UI's orphan annotation survives it. Owned
    // here rather than at call sites so every registration path that
    // carries a parentAgentId (spawn, resume, future flavors) gets it
    // without remembering to. A caller-provided name wins.
    //
    // 日本語
    // 登録時に親の表示名を解決し、親がレジストリから取り除かれる前に保存します。
    // これにより、その後も UI で親が一覧にいない子に親名の注記を表示できます。
    // 処理を各呼び出し元でなくこの箇所に置けば、parentAgentId を渡すすべての
    // 登録経路（起動、再開、将来追加する方式）で、個別の対応を忘れずに済みます。
    // 呼び出し元が名前を指定した場合はその値を優先します。
    if (entry.parentName === undefined && entry.parentAgentId != null) {
      entry.parentName = this.agents.get(entry.parentAgentId)?.subagentType;
    }
    this.agents.set(entry.agentId, entry);
    this.releaseFinishingWaiters(entry.agentId, true);
    debugLogger.info(`Registered background agent: ${entry.agentId}`);
    if (
      wasRunningBackground &&
      (!entry.isBackgrounded || entry.status !== 'running')
    ) {
      this.drainQueues();
    }

    // Foreground entries are paired with a synchronous tool-call result on
    // the parent's response and never emit a terminal `task_notification`
    // (see emitNotification's isBackgrounded gate). Letting them fire the
    // register callback would emit a `task_started` SDK event without a
    // matching completion event, breaking the lifecycle contract for SDK
    // consumers.
    //
    // 日本語
    // フォアグラウンドエントリの結果は、親への同期的なツール結果として返し、
    // 終端の `task_notification` を発行しません
    // （emitNotification の isBackgrounded の判定を参照）。登録コールバックをここで呼ぶと、
    // SDK の `task_started` イベントだけが発行され、対応する完了イベントがないため、
    // SDK の利用側が依存するライフサイクルの
    // 契約が破られます。
    if (
      entry.isBackgrounded &&
      this.registerCallback &&
      !options.suppressRegisterCallback
    ) {
      try {
        this.registerCallback(entry);
      } catch (error) {
        debugLogger.error('Failed to emit register callback:', error);
      }
    }
    this.emitStatusChange(entry);
    return entry;
  }

  /**
   * Restart a completed background task for another turn while preserving its
   * resident runtime. Capacity is checked before mutating the entry so a
   * rejected restart leaves the completed task intact.
   *
   * 日本語
   * 完了したバックグラウンドタスクを、メモリ上のランタイムを保持したまま次のターンとして再開します。エントリを更新する前に空き枠を確認し、再開が拒否された場合は完了状態を保ちます。
   */
  restartCompletedAgent(
    agentId: string,
    abortController: AbortController,
  ): AgentTask | undefined {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.isBackgrounded || entry.status !== 'completed') {
      return undefined;
    }

    this.assertCanStartBackgroundAgent(entry.model);

    entry.status = 'running';
    entry.startTime = Date.now();
    entry.endTime = undefined;
    entry.abortController = abortController;
    entry.result = undefined;
    entry.error = undefined;
    entry.resumeBlockedReason = undefined;
    entry.stats = undefined;
    entry.recentActivities = [];
    entry.pendingApprovals = [];
    entry.persistedCancellationStatus = undefined;

    return this.register(entry);
  }

  registerResidentAgent(
    agentId: string,
    resident: ResidentBackgroundAgent,
  ): void {
    const existing = this.residentAgents.get(agentId);
    if (existing === resident) return;
    if (existing) {
      this.disposeResidentAgent(agentId, existing);
    }
    this.residentAgents.set(agentId, resident);
  }

  continueResidentAgent(
    agentId: string,
    message: string,
  ): ResidentAgentContinuationResult {
    const entry = this.agents.get(agentId);
    const resident = this.residentAgents.get(agentId);
    if (entry?.status !== 'completed') return 'not_completed';
    if (!resident) return 'fallback';
    return resident.continue(message);
  }

  unregisterResidentAgent(
    agentId: string,
    resident?: ResidentBackgroundAgent,
  ): boolean {
    const current = this.residentAgents.get(agentId);
    if (!current || (resident && current !== resident)) return false;
    return this.residentAgents.delete(agentId);
  }

  disposeResidentAgent(
    agentId: string,
    resident?: ResidentBackgroundAgent,
  ): boolean {
    const current = this.residentAgents.get(agentId);
    if (!current || (resident && current !== resident)) return false;
    this.residentAgents.delete(agentId);
    try {
      current.dispose();
    } catch (error) {
      debugLogger.error(
        `Failed to dispose resident background agent ${agentId}:`,
        error,
      );
    }
    return true;
  }

  disposeResidentAgents(): void {
    this.disposeAllResidentAgents();
  }

  // Transition a still-running entry to 'completed' and emit the terminal
  // notification. No-op if the entry is already terminal *and* has been
  // notified — protects against duplicate emission when cancel aborts the
  // signal and the natural handler also races to completion.
  //
  // 日本語
  // 実行中のエントリを 'completed' に移し、終端通知を発行します。
  // すでに終端状態であり、なおかつ通知済みなら何もしません。
  // cancel がシグナルを中止するのと通常のハンドラーが完了するのが
  // 競合した場合にも、二重通知を防げます。
  complete(
    agentId: string,
    result: string,
    stats?: AgentCompletionStats,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    // Allow running → completed (normal path) and cancelled → completed
    // (cancel raced the natural handler: the reasoning loop finished with
    // a real result before the abort landed, and we prefer to surface that
    // real result over the bare cancel).
    //
    // 日本語
    // 通常の running → completed に加え、cancelled → completed も許容します。
    // キャンセルと通常のハンドラーが競合して、中止が届く前に推論ループが
    // 実際の結果を返したなら、キャンセルだけを知らせるより
    // その結果を伝える方を優先するためです。
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    const wasCancelled = entry.status === 'cancelled';
    entry.status = 'completed';
    entry.endTime = Date.now();
    entry.result = result;
    entry.stats = stats;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Background agent completed: ${agentId}`);

    this.rejectPendingApprovals(entry);
    if (wasCancelled) {
      this.disposeResidentAgent(agentId);
    }
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.drainQueues();
  }

  /**
   * Remove a foreground entry from the registry without emitting any
   * terminal notification. Called by the foreground tool-call's `finally`
   * path, which has already delivered the result through the tool-result
   * channel — the registry entry has served its UI-surfacing purpose.
   * Background entries must go through complete/fail/finalizeCancelled
   * instead, so this throws if asked to remove one.
   *
   * 日本語
   * 終端通知を送らず、フォアグラウンドのエントリをレジストリから取り除きます。フォアグラウンドのツール呼び出しの `finally` から実行します。この時点では通常のツール結果をすでに返しており、UI 表示用のエントリは役割を終えています。バックグラウンドのエントリは complete、fail、finalizeCancelled のいずれかを通る必要があるため、ここで削除しようとすると例外を送出します。
   */
  unregisterForeground(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.isBackgrounded) {
      throw new Error(
        `unregisterForeground called on non-foreground entry ${agentId} ` +
          `(isBackgrounded=true). ` +
          `Background entries must terminate via complete/fail/finalizeCancelled.`,
      );
    }
    // Delete BEFORE emitting so snapshot-style consumers (those that
    // re-pull `getAll()` from inside the callback) no longer include
    // this entry. The reverse order (emit-then-delete) caused the
    // foreground agent to linger as `status='running'` in the footer
    // pill / dialog: the callback's `getAll()` still saw it, and no
    // second status-change fired after the deletion. Diverges from
    // complete/fail/cancel/finalize ordering on purpose — those
    // keep the entry around (terminal state) so callbacks can inspect
    // it on re-read; unregister removes it outright.
    //
    // 日本語
    // 通知の前に削除し、コールバック内で getAll() を呼び直して
    // スナップショットを更新する利用側にも、
    // このエントリが残らないようにします。以前は通知してから削除したため、
    // 終了済みのフォアグラウンドエージェントがフッターのバッジやダイアログに
    // status='running' のまま残りました。コールバック内の `getAll()` が削除前の状態を返し、
    // その後の削除では 2 回目の状態変更通知を出さなかったためです。
    // complete、fail、cancel、finalize と順序が異なるのは意図したものです。それらは
    // 終端状態のエントリを残し、コールバックが読み直せますが、
    // 登録解除の場合はエントリ自体を取り除きます。
    this.deleteAgent(agentId);
    this.emitStatusChange(entry);
    debugLogger.info(`Unregistered foreground agent: ${agentId}`);
    this.drainQueues();
  }

  // See complete() for the cancelled → terminal path rationale.
  //
  // 日本語
  // cancelled から終端状態への遷移を認める理由は complete() を参照してください。
  fail(agentId: string, error: string, stats?: AgentCompletionStats): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    entry.status = 'failed';
    entry.endTime = Date.now();
    entry.error = error;
    entry.stats = stats;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Background agent failed: ${agentId}`);

    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Cancellation aborts the signal and marks the entry as cancelled, but
  // does *not* emit the terminal notification immediately. The natural
  // completion path (bgBody) fires complete()/fail()/finalizeCancelled()
  // with the real partial/final result, which carries far more information
  // than a bare "cancelled" message. A deferred fallback handles the rare
  // case where a tool ignores AbortSignal and bgBody never settles — the
  // timeout lands on finalizeCancellationIfPending(), which is a no-op
  // once the natural handler has already emitted.
  //
  // Foreground entries (`isBackgrounded === false`) take a partial path
  // through this method: status flips to 'cancelled' and the meta sidecar
  // is patched, but the Map entry is *not* removed. Removal is the caller's
  // responsibility via `unregisterForeground()` in the tool-call's finally
  // path — without that follow-up, the foreground entry leaks. Callers
  // outside `agent.ts` that invoke `cancel()` on a foreground entry must
  // pair it with `unregisterForeground()`.
  //
  // 日本語
  // キャンセルはシグナルを中止し、エントリを cancelled にしますが、
  // この時点では終端通知を送りません。通常の完了経路である bgBody が
  // complete()、fail()、finalizeCancelled() のいずれかを呼び、
  // 「キャンセルされた」とだけ伝えるより情報の多い、実際の途中結果または最終結果を返します。
  // まれにツールが AbortSignal を無視して bgBody が決着しない場合には、
  // 遅延させた予備の処理を使います。
  // タイムアウト時は finalizeCancellationIfPending() を呼びますが、
  // 通常のハンドラーが通知済みなら何もしません。
  //
  // フォアグラウンドのエントリ（`isBackgrounded === false`）には、このメソッドの
  // 一部だけを適用します。状態を 'cancelled' にし、付随するメタデータファイルを更新しますが、
  // Map のエントリは削除しません。削除は呼び出し元がツール呼び出しの finally で
  // `unregisterForeground()` を使って行います。この後処理がないと
  // フォアグラウンドのエントリが残ります。agent.ts の外で
  // フォアグラウンドエントリの `cancel()` を呼ぶ場合も、
  // `unregisterForeground()` と組み合わせる必要があります。
  cancel(agentId: string, options: BackgroundTaskCancelOptions = {}): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return;
    const persistedStatus = options.persistedStatus ?? 'cancelled';

    // Reject parked approvals BEFORE aborting. Order matters: abort()
    // synchronously unwinds the agent's awaiting tool batch, which emits a
    // synthetic TOOL_RESULT for the parked call — the approval bridge's
    // onResult then clears the queue, and a reject that ran after the abort
    // would find nothing left to answer. Rejecting first guarantees each
    // parked call's `respond(Cancel)` actually fires, and the bridge's
    // subsequent clear is a no-op on the already-emptied queue.
    //
    // 日本語
    // 中止する前に保留中の承認要求を拒否します。順序が重要です。abort() は
    // エージェントが待っているツール呼び出しのバッチを同期的に終了処理し、保留中の
    // 呼び出しに対して合成した TOOL_RESULT を発行します。その後、承認を橋渡しする処理の
    // onResult がキューを消去するので、中止後に拒否しようとしても回答先が残りません。
    // 先に拒否すれば、保留中の各呼び出しの
    // `respond(Cancel)` が確実に実行されます。後続の消去は
    // すでに空のキューに対して行うため、何も変わりません。
    this.rejectPendingApprovals(entry);
    entry.abortController.abort();
    entry.status = 'cancelled';
    entry.endTime = Date.now();
    entry.persistedCancellationStatus = persistedStatus;
    this.releaseFinishingWaiters(agentId, true);
    this.disposeResidentAgent(agentId);
    if (entry.metaPath) {
      patchAgentMeta(entry.metaPath, {
        status: persistedStatus,
        lastUpdatedAt: new Date().toISOString(),
        lastError: undefined,
      });
    }
    debugLogger.info(`Background agent cancelled: ${agentId}`);
    this.emitStatusChange(entry);
    this.drainQueues();

    // Foreground entries don't emit XML notifications and unregister
    // themselves in the tool-call's finally path, so the grace timer
    // would only ever no-op for them.
    //
    // 日本語
    // フォアグラウンドのエントリは XML 通知を出さず、ツール呼び出しの finally で
    // 自身の登録を解除するため、猶予タイマーが発火しても
    // 何もすることがありません。
    if (!entry.isBackgrounded) return;

    if (options.notify === false) {
      // Session reset paths intentionally suppress the old task's terminal
      // notification so it cannot leak into a new conversation.
      //
      // 日本語
      // セッションのリセットでは、古いタスクの終端通知が新しい会話に混ざらないよう、
      // 意図してその通知を抑止します。
      entry.notified = true;
      this.drainQueues();
      return;
    }

    const timer = setTimeout(() => {
      this.finalizeCancellationIfPending(agentId);
    }, CANCEL_GRACE_MS);
    timer.unref?.();
  }

  /**
   * Marks a paused interrupted task as intentionally discarded/cancelled
   * without emitting a task-notification. Used when the user explicitly
   * abandons a recovered task instead of resuming it.
   *
   * 日本語
   * 中断により一時停止したタスクを、task-notification を発行せず、明示的に破棄またはキャンセルしたものとして扱います。復旧可能なタスクを再開せず、ユーザーが自ら破棄した場合に使います。
   */
  abandon(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'paused') return;

    entry.status = 'cancelled';
    entry.endTime = Date.now();
    entry.notified = true;
    this.releaseFinishingWaiters(agentId, true);
    debugLogger.info(`Abandoned paused background agent: ${agentId}`);
    this.rejectPendingApprovals(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Emit the terminal cancelled notification once the agent's natural
  // handler has confirmed that the reasoning loop ended because of the
  // abort (terminateMode === CANCELLED). Attaches the partial result and
  // stats so the parent model still sees whatever work the agent had
  // captured before the abort landed, instead of a bare "cancelled" line.
  //
  // 日本語
  // エージェントの通常のハンドラーが、推論ループが中止によって終了したことを
  // 確認した時点で、キャンセルの終端通知を発行します。
  // 判定は terminateMode === CANCELLED です。途中結果と統計を添えることで、
  // 中止が届くまでに取得できた成果を親モデルが受け取り、
  // 単に "cancelled" の 1 行が届くだけにならないようにします。
  finalizeCancelled(
    agentId: string,
    partialResult: string,
    stats?: AgentCompletionStats,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    if (entry.status !== 'running' && entry.status !== 'cancelled') return;
    if (entry.notified) return;

    entry.status = 'cancelled';
    entry.endTime ??= Date.now();
    if (partialResult) entry.result = partialResult;
    entry.stats = stats;
    this.releaseFinishingWaiters(agentId, true);
    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  // Emit the terminal cancelled notification for entries that were cancelled
  // but for which no natural handler delivered a follow-up complete()/fail()/
  // finalizeCancelled(). Used by shutdown paths (abortAll) to guarantee the
  // SDK contract (every registered agent produces exactly one
  // task-notification).
  //
  // 日本語
  // キャンセルしたエントリに対して通常のハンドラーから後続の
  // complete()、fail()、finalizeCancelled() が届かなかった場合に、キャンセルの終端通知を送ります。
  // シャットダウン経路（abortAll）で使い、登録された各エージェントが
  // ちょうど 1 件の task-notification を生成するという SDK の
  // 契約を守ります。
  finalizeCancellationIfPending(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'cancelled' || entry.notified) return;
    // Defensive: the entry is already 'cancelled', which only cancel() /
    // finalizeCancelled() / abandon() produce, and all of those reject
    // parked approvals — so this is normally a no-op. Kept so the
    // one-notification-per-agent shutdown fallback can never settle an
    // entry while a parked respond() callback is still outstanding.
    //
    // 日本語
    // 念のための処理です。この時点のエントリはすでに 'cancelled' で、この状態を作るのは
    // cancel()、finalizeCancelled()、abandon() だけです。いずれも保留中の
    // 承認要求を拒否するため、通常はここで何もする必要はありません。
    // それでも、終了時に各エージェントへ 1 回だけ通知する予備処理が、
    // 未回答の respond() コールバックを残したままエントリを確定するのを防ぎます。
    this.rejectPendingApprovals(entry);
    this.emitNotification(entry);
    this.emitStatusChange(entry);
    this.disposeResidentAgent(agentId);
    this.drainQueues();
  }

  /**
   * Append a recent tool activity to a running entry's rolling buffer.
   * No-op if the entry is not running — late events after a cancellation
   * shouldn't leak into the Progress section.
   *
   * 日本語
   * 実行中エントリの直近の活動バッファーに、ツールの活動を 1 件追加します。実行中でなければ何もしません。キャンセル後に届いたイベントを「進捗」に表示しないためです。
   */
  appendActivity(agentId: string, activity: BackgroundActivity): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return;

    const prior = entry.recentActivities ?? [];
    const next = [...prior, activity];
    if (next.length > MAX_RECENT_ACTIVITIES) {
      next.splice(0, next.length - MAX_RECENT_ACTIVITIES);
    }
    entry.recentActivities = next;
    this.emitActivityChange(entry);
  }

  /**
   * Park a tool call awaiting user approval ("permission bubbling").
   * Returns a discriminated result — mirroring the workflow registry's
   * `parkPendingApproval` — so the bridge can tell an expected duplicate
   * (an already-parked call whose event the scheduler re-emitted) apart
   * from an unparkable entry (gone or terminal), which the caller
   * auto-rejects so the agent's reasoning loop doesn't block forever.
   * Late approvals after cancellation must not resurrect a parked prompt;
   * duplicate callIds are ignored so a re-emitted event can't double-list
   * the same call.
   *
   * 日本語
   * ユーザーの承認を待つツール呼び出しを保留します。ワークフローのレジストリの `parkPendingApproval` と同じように、結果を種類ごとに区別して返します。すでに保留済みの呼び出しの再通知は想定内の重複ですが、エントリが消去済みまたは終了済みなら保留できません。橋渡しする側はこの 2 つを区別し、後者を自動拒否して推論ループが永久に待つのを防ぎます。キャンセル後に遅れて届いた要求でプロンプトを復活させず、重複した callId は無視して一覧への二重登録を防ぎます。
   */
  addPendingApproval(
    agentId: string,
    approval: BackgroundApproval,
  ): 'parked' | 'duplicate' | 'unavailable' {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.isBackgrounded || entry.status !== 'running') {
      return 'unavailable';
    }
    const prior = entry.pendingApprovals ?? [];
    // Identity is (subagentId, callId), mirroring the workflow registry's
    // source key: generated callIds (`call_qwen_N`) are only unique per
    // conversation, so multiple nested runtimes bridged onto one entry can
    // share a callId. Own approvals stay unstamped (undefined), so a
    // same-call re-emission from the entry's own runtime still dedupes.
    //
    // 日本語
    // 識別キーは (subagentId, callId) で、ワークフローのレジストリが使う発行元のキーに合わせます。
    // 自動生成する callId（`call_qwen_N`）は会話内でのみ一意なので、
    // 複数の入れ子のランタイムが 1 つのエントリへ承認を引き継ぐと、
    // 同じ callId を持つ場合があります。エントリ自身の承認では subagentId を付けないため（undefined）、
    // 自分のランタイムが同一呼び出しを再通知した場合も重複を除けます。
    if (
      prior.some(
        (a) =>
          a.callId === approval.callId && a.subagentId === approval.subagentId,
      )
    )
      return 'duplicate';
    entry.pendingApprovals = [...prior, approval];
    debugLogger.info(
      `Parked approval for background agent ${agentId} ` +
        `(call ${approval.callId}` +
        (approval.subagentId ? `, nested ${approval.subagentId}` : '') +
        `, ${entry.pendingApprovals.length} pending)`,
    );
    this.emitApprovalChange(entry);
    return 'parked';
  }

  /**
   * Answer a parked approval with the user's outcome. Invokes the parked
   * call's `respond` callback (which re-enters the agent's runtime frames
   * and resumes the tool), removes it from the queue, and fires an approval
   * change. No-op if the call isn't parked (already answered or cleared).
   *
   * 日本語
   * 保留中の承認要求に、ユーザーが選んだ結果で回答します。対象の呼び出しの `respond` は、そのエージェントのランタイムの実行コンテキストに入り直してツールを再開します。キューから呼び出しを取り除き、承認状態の変化を通知します。すでに回答または消去され、保留中でなければ何もしません。
   */
  async resolvePendingApproval(
    agentId: string,
    callId: string,
    outcome: Parameters<BackgroundApproval['respond']>[0],
    payload?: Parameters<BackgroundApproval['respond']>[1],
    subagentId?: string,
  ): Promise<boolean> {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    const approval = entry.pendingApprovals?.find(
      (a) => a.callId === callId && a.subagentId === subagentId,
    );
    if (!approval) return false;
    // Remove before responding so a re-entrant read inside the respond
    // chain (or a racing TOOL_RESULT clear) sees the call already gone.
    //
    // 日本語
    // 回答する前にキューから取り除きます。respond の処理中に再び読み取られた場合や、
    // TOOL_RESULT による消去と競合した場合にも、すでに取り除いた状態が見えます。
    entry.pendingApprovals = (entry.pendingApprovals ?? []).filter(
      (a) => !(a.callId === callId && a.subagentId === subagentId),
    );
    this.emitApprovalChange(entry);
    try {
      const normalizedOutcome = normalizeBackgroundApprovalOutcome(
        outcome,
        approval.confirmationDetails,
      );
      await approval.respond(
        normalizedOutcome,
        normalizedOutcome === outcome ? payload : undefined,
      );
    } catch (error) {
      debugLogger.error(
        `Failed to resolve background approval for ${agentId}/${callId}` +
          (subagentId ? ` (nested ${subagentId})` : '') +
          ':',
        error,
      );
      this.fail(
        agentId,
        `Failed to resolve background approval: ${callId}` +
          (subagentId ? ` (nested ${subagentId})` : ''),
      );
      entry.abortController.abort();
      return false;
    }
    return true;
  }

  /**
   * Drop a parked approval WITHOUT responding. Used when the underlying
   * tool call settled through another path (e.g. the scheduler resolved it
   * via an IDE confirmation handler) so the stale prompt must clear without
   * double-answering. Mirrors the foreground `pendingConfirmation` clear in
   * the Agent tool's TOOL_RESULT handler.
   *
   * 日本語
   * 保留していた承認要求を、回答せずに取り除きます。例えば IDE の確認ハンドラーを通じてスケジューラーが決定を得た場合など、他の経路でツール呼び出しが決着したときに使います。すでに不要なプロンプトを消し、二重に回答しないようにします。Agent ツールの TOOL_RESULT ハンドラーがフォアグラウンドの `pendingConfirmation` を消去する処理と同じ考え方です。
   */
  clearPendingApproval(
    agentId: string,
    callId: string,
    subagentId?: string,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry?.pendingApprovals?.length) return;
    const next = entry.pendingApprovals.filter(
      (a) => !(a.callId === callId && a.subagentId === subagentId),
    );
    if (next.length === entry.pendingApprovals.length) return;
    entry.pendingApprovals = next;
    this.emitApprovalChange(entry);
  }

  /** Read a background agent's parked approvals (empty if none). （バックグラウンドエージェントの保留中の承認要求を読み取ります。なければ空です。） */
  getPendingApprovals(agentId: string): readonly BackgroundApproval[] {
    return this.agents.get(agentId)?.pendingApprovals ?? [];
  }

  /**
   * Subscribe to a background agent's tool-call event stream and bridge
   * approval requests into this registry's parked-approval queue. Returns
   * an unsubscribe function the caller MUST invoke when the agent
   * terminates. Only wire this up when the agent opted into permission
   * bubbling — otherwise the scheduler auto-denies before any
   * `TOOL_WAITING_APPROVAL` fires and this would never see an event anyway.
   *
   * On agent termination any still-parked approval is auto-rejected via its
   * `respond` callback (handled by the caller's cleanup of the agent), so
   * the reasoning loop never hangs on an unanswered prompt.
   *
   * 日本語
   * バックグラウンドエージェントのツール呼び出しイベントを購読し、承認要求をこのレジストリの承認待ちキューへ橋渡しします。購読解除関数を返すので、エージェントの終了時に呼び出し元が必ず実行してください。これは承認を親に引き継ぐ設定の場合だけ接続します。それ以外は `TOOL_WAITING_APPROVAL` の発行前にスケジューラーが自動拒否するため、ここにはイベントが届きません。
   * エージェントの終了時、呼び出し元の後始末は保留中の各要求を `respond` コールバックで自動拒否し、未回答のプロンプトで推論ループが停止したままになるのを防ぎます。
   */
  bridgeApprovalEvents(
    agentId: string,
    emitter: AgentEventEmitter,
    options?: {
      /**
       * The emitter belongs to a NESTED agent whose approvals are parked
       * on this (ancestor) entry. Stamps each parked approval with the
       * event's subagentId so the UI can name the actual waiter.
       *
       * 日本語
       * このイベントの発行元は、祖先に当たるこのエントリ上で承認を待っている入れ子のエージェントです。各承認要求にイベントの subagentId を付け、実際に回答を待つエージェントを UI に表示できるようにします。
       */
      nestedSource?: boolean;
    },
  ): () => void {
    const onWaiting = (event: AgentApprovalRequestEvent) => {
      const parked = this.addPendingApproval(agentId, {
        callId: event.callId,
        name: event.name,
        description: event.description,
        confirmationDetails: event.confirmationDetails,
        respond: event.respond,
        at: event.timestamp,
        ...(options?.nestedSource ? { subagentId: event.subagentId } : {}),
      });
      if (parked === 'duplicate') {
        // Expected: the scheduler re-notifies the whole batch on every
        // status transition and agent-core re-emits TOOL_WAITING_APPROVAL
        // for every still-awaiting call, so an already-parked call's event
        // can arrive again. Leave the parked prompt untouched — rejecting
        // here would cancel the waiting call while its dialog is still
        // visible, and the runtime's responded set would then no-op the
        // user's real answer. Debug level because re-emissions are
        // frequent while any approval is parked.
        //
        // 日本語
        // 想定どおりの再通知です。スケジューラーは状態が変わるたびにバッチ全体を通知し、
        // agent-core は承認待ちのすべての呼び出しについて TOOL_WAITING_APPROVAL を再発行します。
        // そのため、すでに保留中の呼び出しのイベントが再び届くことがあります。
        // 保留中のプロンプトはそのまま残します。ここで拒否すると、ダイアログがまだ見えているのに
        // 待機中の呼び出しをキャンセルしてしまい、後からユーザーが実際に回答しても
        // ランタイムの回答済み集合により無視されます。
        // 承認待ちの間は再通知が頻繁に起きるため、
        // ログレベルはデバッグとします。
        debugLogger.debug(
          `Dropped re-emitted approval event for already-parked call ` +
            `${agentId}/${event.callId}` +
            (options?.nestedSource ? ` (nested ${event.subagentId})` : ''),
        );
        return;
      }
      if (parked === 'unavailable') {
        // The entry is already gone/terminal — reject so the agent's
        // reasoning loop doesn't block forever on this call. `.catch()`
        // rather than try/catch: respond is async and a late rejection
        // (frames torn down post-termination) must not escape as an
        // unhandledRejection.
        //
        // 日本語
        // エントリが削除済みまたは終了済みなので、エージェントの推論ループがこの呼び出しを
        // 待ち続けないように拒否します。try/catch の代わりに `.catch()` を使うのは、
        // respond が非同期だからです。終了後に実行コンテキストが解放されてから
        // 遅れて拒否された場合も、その拒否を捕捉して
        // unhandledRejection になるのを防ぎます。
        void event.respond(REJECTED_OUTCOME).catch((error) => {
          debugLogger.error(
            `Failed to reject unparkable approval ${agentId}/${event.callId}` +
              (options?.nestedSource ? ` (nested ${event.subagentId})` : '') +
              ':',
            error,
          );
        });
      }
    };
    const onSettled = (event: AgentApprovalResolvedEvent) => {
      // Scheduler resolution can precede the batch's tool results. Clear
      // the stale prompt without responding again. Stamp the nested runtime
      // exactly as onWaiting does so one runtime's result cannot clear a
      // colliding callId parked by another runtime.
      //
      // 日本語
      // バッチのツール結果より先に、スケジューラーが決定を得る場合があります。
      // その場合は再回答せず古いプロンプトを消去します。onWaiting と同じ要領で入れ子の
      // ランタイムを識別し、あるランタイムの結果が、別のランタイムが保留した
      // 同じ callId の要求を消去しないようにします。
      this.clearPendingApproval(
        agentId,
        event.callId,
        options?.nestedSource ? event.subagentId : undefined,
      );
    };
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
    emitter.on(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
    emitter.on(AgentEventType.TOOL_RESULT, onSettled);
    return () => {
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
      emitter.off(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
      emitter.off(AgentEventType.TOOL_RESULT, onSettled);
    };
  }

  /**
   * Record a FOREGROUND agent's inline approval prompts on its entry.
   * The prompt itself stays inline in the parent session; this only keeps
   * `inlineApprovals` in step with it: a `TOOL_WAITING_APPROVAL` adds the
   * call (re-emissions for a call already listed are ignored). Scheduler
   * resolution removes it before the batch ends, including automatic or IDE
   * decisions. The prompt's owner also removes it when the user answers
   * ({@link clearInlineApproval}); `TOOL_RESULT` and terminal transitions
   * provide fallback cleanup.
   * Returns an unsubscribe function the caller MUST invoke when the agent
   * terminates.
   *
   * 日本語
   * フォアグラウンドエージェントが親セッション内で表示する承認プロンプトを、エントリに記録します。プロンプト自体は親セッションに置いたまま、`inlineApprovals` を実際の表示と同期します。`TOOL_WAITING_APPROVAL` で呼び出しを加え、すでに一覧にある呼び出しの再通知は無視します。自動判定や IDE での決定を含め、スケジューラーが決定を得たらバッチの終了前に取り除きます。ユーザーが回答した場合はプロンプトの所有者も取り除きます（{@link clearInlineApproval}）。`TOOL_RESULT` と終端状態への遷移を、取り残された項目の後始末に使います。
   *
   * 購読解除関数を返すので、エージェント終了時に呼び出し元が必ず実行してください。
   */
  trackInlineApprovals(
    agentId: string,
    emitter: AgentEventEmitter,
  ): () => void {
    const onWaiting = (event: AgentApprovalRequestEvent) => {
      const entry = this.agents.get(agentId);
      if (!entry || entry.isBackgrounded || entry.status !== 'running') return;
      const prior = entry.inlineApprovals ?? [];
      if (prior.some((notice) => notice.callId === event.callId)) return;
      entry.inlineApprovals = [
        ...prior,
        {
          callId: event.callId,
          name: event.name,
          description: event.description,
          at: event.timestamp,
        },
      ];
      this.emitApprovalChange(entry);
    };
    const onSettled = (event: AgentApprovalResolvedEvent) =>
      this.clearInlineApproval(agentId, event.callId);
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
    emitter.on(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
    emitter.on(AgentEventType.TOOL_RESULT, onSettled);
    return () => {
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
      emitter.off(AgentEventType.TOOL_APPROVAL_RESOLVED, onSettled);
      emitter.off(AgentEventType.TOOL_RESULT, onSettled);
    };
  }

  /**
   * Drop a call from a foreground agent's `inlineApprovals` once its
   * inline prompt has been answered. No-op if it is not listed.
   *
   * 日本語
   * フォアグラウンドエージェントのインラインプロンプトに回答した時点で、その呼び出しを `inlineApprovals` から取り除きます。一覧になければ何もしません。
   */
  clearInlineApproval(agentId: string, callId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry?.inlineApprovals?.length) return;
    const next = entry.inlineApprovals.filter(
      (notice) => notice.callId !== callId,
    );
    if (next.length === entry.inlineApprovals.length) return;
    entry.inlineApprovals = next;
    this.emitApprovalChange(entry);
  }

  get(agentId: string): AgentTask | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Snapshot of every entry regardless of status. Used by the TUI
   * footer/dialog to render rows for still-running AND terminal-state
   * tasks; the headless holdback loop keys off `hasUnfinalizedTasks`
   * instead, so callers that only need the running slice can filter
   * this snapshot at the call site.
   *
   * 日本語
   * 状態を問わずすべてのエントリを含むスナップショットです。TUI のフッターとダイアログでは、実行中のタスクと終端状態のタスクの両方を表示します。ヘッドレス実行の待機ループは `hasUnfinalizedTasks` を使います。実行中の部分だけを必要とする呼び出し元は、このスナップショットを自分の側で絞り込めます。
   */
  getAll(): AgentTask[] {
    return Array.from(this.agents.values());
  }

  // Counts backgrounded agents that still occupy a slot: running, or
  // cancelled-but-not-yet-finalized. When `model` is given, only agents on
  // that model are counted (per-model cap); otherwise all of them (global).
  //
  // 日本語
  // 枠をまだ使用しているバックグラウンドエージェントを数えます。実行中のものと、
  // キャンセル済みでも終了処理が未確定のものが対象です。`model` を指定した場合は
  // そのモデルだけを数え（モデル別上限）、指定しなければすべてを数えます（全体上限）。
  private getRunningBackgroundCount(model?: string): number {
    let count = 0;
    for (const entry of this.agents.values()) {
      const occupiesSlot =
        entry.isBackgrounded &&
        (entry.status === 'running' ||
          (entry.status === 'cancelled' && !entry.notified));
      if (!occupiesSlot) {
        continue;
      }
      if (model === undefined || entry.model === model) {
        count++;
      }
    }
    return count;
  }

  private getReservedBackgroundSlotCount(model?: string): number {
    if (model === undefined) {
      // Global background budget: foreground per-model claims are excluded —
      // a synchronous foreground run must not consume background capacity.
      //
      // 日本語
      // バックグラウンド全体の予算にはフォアグラウンドのモデル別予約を含めません。
      // 同期的なフォアグラウンド実行がバックグラウンドの枠を使わないようにするためです。
      let count = 0;
      for (const claim of this.reservedBackgroundSlots.values()) {
        if (!claim.foreground) {
          count++;
        }
      }
      return count;
    }
    // Per-model tally: foreground and background claims both count, so the
    // two paths share one model's cap.
    //
    // 日本語
    // モデル別の集計ではフォアグラウンドとバックグラウンドの両方の予約を数え、
    // 2 つの経路で 1 つのモデルの上限を共有します。
    let count = 0;
    for (const claim of this.reservedBackgroundSlots.values()) {
      if (claim.model === model) {
        count++;
      }
    }
    return count;
  }

  private getClaimedBackgroundSlotCount(model?: string): number {
    return (
      this.getRunningBackgroundCount(model) +
      this.getReservedBackgroundSlotCount(model)
    );
  }

  /**
   * Number of FOREGROUND per-model claims currently held on `model`. Used to
   * word the per-model refusal message by the real occupant: a background
   * launch refused on a model held by a foreground sub-agent should be told to
   * wait for that sub-agent, while one refused on a model held only by other
   * background agents should not be sent chasing a foreground sub-agent that
   * is not there.
   *
   * 日本語
   * `model` で現在確保されているフォアグラウンドのモデル別予約数です。モデル別上限による拒否メッセージを、実際に枠を使っているものに合わせて変えるために使います。フォアグラウンドのサブエージェントが枠を使っているなら、それが終わるまで待つよう案内します。バックグラウンドのエージェントしか枠を使っていないなら、存在しないフォアグラウンドのサブエージェントを探すよう案内してはいけません。
   */
  private countForegroundClaimsOnModel(model?: string): number {
    if (model === undefined) {
      return 0;
    }
    let count = 0;
    for (const claim of this.reservedBackgroundSlots.values()) {
      if (claim.foreground && claim.model === model) {
        count++;
      }
    }
    return count;
  }

  private getOutstandingBackgroundLaunchCount(ownerId: string | null): number {
    let count = 0;
    for (const waiter of this.waitQueue) {
      if (waiter.ownerId !== undefined && waiter.ownerId === ownerId) {
        count++;
      }
    }
    for (const claim of this.reservedBackgroundSlots.values()) {
      // Foreground per-model claims are not background launches and must not
      // appear in owner-scoped outstanding-launch notifications.
      //
      // 日本語
      // フォアグラウンドのモデル別予約はバックグラウンド起動ではないため、
      // 所有者別の未完了起動の通知には含めません。
      if (claim.foreground) {
        continue;
      }
      if (claim.ownerId !== undefined && claim.ownerId === ownerId) {
        count++;
      }
    }
    return count;
  }

  private reserveBackgroundSlot(
    model?: string,
    ownerId?: string | null,
    foreground?: boolean,
  ): BackgroundSlotReservation {
    const id = Symbol('background-slot');
    this.reservedBackgroundSlots.set(id, { model, ownerId, foreground });
    return { id, model };
  }

  private consumeBackgroundSlot(reservation: BackgroundSlotReservation): void {
    if (!this.reservedBackgroundSlots.delete(reservation.id)) {
      throw new Error(
        'Invalid background agent slot reservation; it may have been invalidated by session reset.',
      );
    }
  }

  /**
   * Re-scan both wait queues after capacity frees. Foreground waiters are
   * admitted first: a parked foreground launch blocks the user's
   * synchronous turn, whereas a background waiter's caller already expects
   * its result later as a task-notification, so the blocking call must not
   * be starved by continuing background traffic on the same model. The
   * background drain still runs afterward because queued background launches
   * on other models depend on it, and a foreground-first drain cannot trip
   * `drainWaitQueue`'s global-budget break (foreground claims are excluded
   * from that count).
   *
   * 日本語
   * 枠が空いたら両方の待機キューを調べ直します。最初にフォアグラウンドの待機を受け付けます。フォアグラウンド起動の待機中はユーザーの同期ターンも止まりますが、バックグラウンド起動の呼び出し元は task-notification で後から結果を受け取る前提です。同一モデルでバックグラウンド起動が続いても、同期呼び出しを無期限に待たせないためにこの順とします。その後、別のモデル上で待っている起動も進めるため、バックグラウンドのキューも処理します。フォアグラウンドの予約は全体予算に含まれないので、先に扱っても `drainWaitQueue` の全体上限による打ち切りを引き起こしません。
   */
  private drainQueues(): void {
    this.drainForegroundWaitQueue();
    this.drainWaitQueue();
  }

  private drainWaitQueue(): void {
    for (let i = 0; i < this.waitQueue.length; ) {
      // Once the global cap is hit no remaining waiter can be served,
      // regardless of model — bail out instead of scanning the rest.
      //
      // 日本語
      // 全体の上限に達した時点で、モデルにかかわらず残りの起動は受け付けられないため、
      // それ以降の待機項目を走査せずに戻ります。
      if (
        this.getClaimedBackgroundSlotCount() >=
        this.maxConcurrentBackgroundAgents
      ) {
        break;
      }
      const waiter = this.waitQueue[i]!;
      // A waiter whose model is at its per-model cap stays queued even while
      // a different model's waiter behind it can still be served.
      //
      // 日本語
      // 対象のモデルが個別上限に達している起動は待機キューに残します。
      // 後ろで待っている別モデルの起動に空きがあれば、そちらを先に受け付けられます。
      if (!this.canStartBackgroundAgent(waiter.model)) {
        i++;
        continue;
      }
      this.waitQueue.splice(i, 1);
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
        continue;
      }
      waiter.resolve(this.reserveBackgroundSlot(waiter.model, waiter.ownerId));
    }
  }

  /**
   * Admit foreground waiters whose model now has per-model headroom. Unlike
   * `drainWaitQueue`, this never consults the global background budget — a
   * foreground launch is bounded only by its model's cap.
   *
   * 日本語
   * モデル別の枠に空きができたフォアグラウンド起動を受け付けます。`drainWaitQueue` とは異なり、バックグラウンド全体の予算は調べません。フォアグラウンドの起動を制限するのはそのモデルの上限だけです。
   */
  private drainForegroundWaitQueue(): void {
    for (let i = 0; i < this.foregroundWaitQueue.length; ) {
      const waiter = this.foregroundWaitQueue[i]!;
      const cap = this.resolvePerModelCap(waiter.model);
      if (
        cap === undefined ||
        this.getClaimedBackgroundSlotCount(waiter.model) >= cap
      ) {
        i++;
        continue;
      }
      this.foregroundWaitQueue.splice(i, 1);
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
        continue;
      }
      waiter.resolve(
        this.reserveBackgroundSlot(waiter.model, waiter.ownerId, true),
      );
    }
  }

  private rejectWaitQueue(): void {
    const waiters = this.waitQueue.splice(0);
    for (const waiter of waiters) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new Error(BACKGROUND_SLOT_WAIT_CANCELLED));
    }
    const fgWaiters = this.foregroundWaitQueue.splice(0);
    for (const waiter of fgWaiters) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new Error(FOREGROUND_MODEL_SLOT_WAIT_CANCELLED));
    }
    this.reservedBackgroundSlots.clear();
  }

  /**
   * True if any registered task has not yet emitted its terminal
   * task-notification. Covers `running` (still executing) and
   * `cancelled`-but-not-finalized (cancel requested, but the natural
   * handler hasn't fired finalizeCancelled() yet). Headless callers
   * must keep their event loop alive while this returns true, so every
   * task_started is paired with a matching task_notification.
   *
   * 日本語
   * 終端の task-notification をまだ送っていない登録済みタスクがあれば true です。`running` で実行中のものと、`cancelled` でも通常のハンドラーが finalizeCancelled() をまだ呼んでいないものを含みます。ヘッドレスの呼び出し元は true の間イベントループを維持し、各 task_started に必ず対応する task_notification が届くようにします。
   */
  hasUnfinalizedTasks(): boolean {
    for (const entry of this.agents.values()) {
      // Foreground entries block the parent tool-call synchronously, so the
      // headless event loop is already pinned by the `await` on the caller's
      // promise — counting them here would be redundant and would also keep
      // the loop alive for entries that don't even emit a notification.
      //
      // 日本語
      // フォアグラウンドエントリは親のツール呼び出しを同期的に待たせるため、
      // ヘッドレスのイベントループは呼び出し元の Promise に対する `await` ですでに維持されています。
      // ここで数えるのは重複であり、そもそも通知を出さないエントリを理由に
      // ループを延命することにもなってしまいます。
      if (!entry.isBackgrounded) continue;
      if (entry.status === 'running') return true;
      if (entry.status === 'cancelled' && !entry.notified) return true;
    }
    return false;
  }

  /**
   * The agent ids behind `hasUnfinalizedTasks()`, in registration order.
   *
   * Callers that must *name* the outstanding work — rather than just know
   * that some exists — use this. The daemon's active-work snapshot builds
   * one hold per id so a restart controller and the session-retention path
   * both see the same set the registry itself would report, with no second
   * ledger to drift out of sync. Deliberately shares
   * `hasUnfinalizedTasks()`'s predicate (and not `hasRunningTasks()`'s):
   * a cancelled entry still owes its terminal task-notification, and
   * dropping it here would let the daemon reap the session inside the
   * cancel → finalizeCancelled() window.
   *
   * 日本語
   * `hasUnfinalizedTasks()` の対象となるエージェント ID を登録順で返します。
   * 未完了の作業の有無だけでなく、対象を ID で示す必要がある場合に使います。デーモンが実行中の作業のスナップショットを作る際は ID ごとに保持理由を 1 つ作るため、再起動の制御とセッションを保持する処理はレジストリ自身と同じ集合を確認でき、別の台帳との不整合も生じません。`hasRunningTasks()` ではなく `hasUnfinalizedTasks()` と同じ条件を使います。キャンセル済みのエントリにも終端通知を送る義務が残るので、ここで捨てると cancel から finalizeCancelled() までの間にデーモンがセッションを回収できてしまうためです。
   */
  listUnfinalizedBackgroundAgentIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.agents.values()) {
      if (!entry.isBackgrounded) continue;
      if (
        entry.status === 'running' ||
        (entry.status === 'cancelled' && !entry.notified)
      ) {
        ids.push(entry.agentId);
      }
    }
    return ids;
  }

  /**
   * True while any background entry is still actually executing. Unlike
   * `hasUnfinalizedTasks()`, a `cancelled`-but-not-yet-finalized entry
   * does NOT count: its work has already been aborted and only the
   * terminal task-notification is outstanding. Session-switch gates
   * (/clear, /resume) key off this instead — they abort-and-reset the
   * registry right after passing the gate, which suppresses that very
   * notification, so blocking on it made the command silently no-op
   * when the user cleared immediately after cancelling (issue #5949).
   * Headless holdback loops must keep using `hasUnfinalizedTasks()` so
   * every task_started still pairs with a task_notification.
   *
   * 日本語
   * 実際に実行中のバックグラウンドエントリがあれば true です。`hasUnfinalizedTasks()` と異なり、`cancelled` だが終了処理未確定のエントリは数えません。作業自体はすでに中止され、残っているのは終端の task-notification だけです。セッション切り替え（/clear、/resume）の判定にこちらを使うのは、判定に通った直後にレジストリを中止・リセットして、その通知自体も抑止するからです。通知を待つ条件だと、キャンセル直後のクリア操作に応答しないことがありました（#5949）。ヘッドレス側の待機ループでは、各 task_started と task_notification を対応させるため、引き続き `hasUnfinalizedTasks()` を使います。
   */
  hasRunningTasks(): boolean {
    for (const entry of this.agents.values()) {
      if (!entry.isBackgrounded) continue;
      if (entry.status === 'running') return true;
    }
    return false;
  }

  /**
   * Drops every in-memory entry without touching sidecar state.
   *
   * Used only when switching to a different session after the caller has
   * already established that no live work from the current session is still
   * running. Paused/interrupted entries remain recoverable from disk because
   * their sidecars keep the persisted status.
   *
   * 日本語
   * メモリ上のエントリをすべて取り除き、付随メタデータファイルの状態は維持します。
   * 現在のセッションで動作中の作業がないことを呼び出し元が確認し、別のセッションへ切り替える際に限って使います。一時停止や中断したエントリはディスク上に状態が保存されているため、後で復旧できます。
   */
  reset(): void {
    const firstEntry = this.agents.values().next().value as
      | AgentTask
      | undefined;
    if (!firstEntry) {
      this.releaseAllFinishingWaiters(false);
      this.disposeAllResidentAgents();
      this.rejectWaitQueue();
      return;
    }
    for (const entry of this.agents.values()) {
      // Defensive: callers (session switch via /resume, /clear) gate on
      // hasBlockingBackgroundWork() and so only reach reset() once every
      // entry is terminal — at which point parked approvals were already
      // rejected. Reject again here so a future caller that drops the guard
      // can't strand a parked respond() callback (a hung agent loop).
      //
      // 日本語
      // 念のための処理です。/resume や /clear でセッションを切り替える呼び出し元は
      // hasBlockingBackgroundWork() を確認するので、すべてのエントリが
      // 終端状態に達した後にだけ reset() に入ります。その時点で承認待ちは
      // すでに拒否されているはずですが、ここでも拒否して、将来この確認を省く呼び出し元ができても
      // respond() コールバックが保留されたままエージェントのループが止まらないようにします。
      this.rejectPendingApprovals(entry);
      this.wakeMessageWaiters(entry.agentId);
    }
    this.rejectWaitQueue();
    this.releaseAllFinishingWaiters(false);
    this.agents.clear();
    this.disposeAllResidentAgents();
    this.emitStatusChange(firstEntry);
  }

  /**
   * Enqueue a message for delivery to a running background agent.
   * The agent drains this queue between tool rounds.
   *
   * 日本語
   * 実行中のバックグラウンドエージェントに送るメッセージをキューへ追加します。エージェントはツール実行のラウンドとラウンドの間でキューの内容を取り出します。
   */
  queueMessage(agentId: string, message: string): boolean {
    return this.queueExternalInput(agentId, message);
  }

  /**
   * Enqueue generalized external input for an agent. Use queueMessage for the
   * parent send_message text path; this lower-level API also accepts
   * structured inputs such as owner-routed Monitor notifications.
   *
   * 日本語
   * エージェント向けの汎用の外部入力をキューに追加します。親の send_message のテキストには queueMessage を使います。こちらの低水準 API は、所有者に転送する Monitor 通知などの構造化入力も受け付けます。
   */
  queueExternalInput(agentId: string, input: AgentExternalInput): boolean {
    const entry = this.agents.get(agentId);
    if (
      !entry ||
      entry.resumeBlockedReason !== undefined ||
      entry.status !== 'running' ||
      this.finishingAgents.has(agentId)
    ) {
      return false;
    }
    const queue = entry.pendingMessages!;
    queue.push(input);
    debugLogger.info(
      `Queued message for background agent ${agentId} (${queue.length} pending)`,
    );
    this.wakeMessageWaiters(agentId);
    return true;
  }

  /** Close the input queue after its final drain but before async teardown. （最後にキューを読み出した後、非同期の終了処理に入る前に入力キューを閉じます。） */
  beginFinishing(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running') return false;
    this.finishingAgents.add(agentId);
    return true;
  }

  isFinishing(agentId: string): boolean {
    return this.finishingAgents.has(agentId);
  }

  /** Wait until a finishing task publishes its terminal state. （終了処理中のタスクが終端状態を公開するまで待ちます。） */
  waitForFinishing(agentId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.finishingAgents.has(agentId)) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      const settle = (settled: boolean) => {
        signal.removeEventListener('abort', onAbort);
        const waiters = this.finishingWaiters.get(agentId);
        waiters?.delete(settle);
        if (waiters?.size === 0) this.finishingWaiters.delete(agentId);
        resolve(settled);
      };
      const onAbort = () => settle(false);
      const waiters = this.finishingWaiters.get(agentId) ?? new Set();
      waiters.add(settle);
      this.finishingWaiters.set(agentId, waiters);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  /**
   * Drain all pending messages for an agent. Returns the messages
   * and clears the queue. Called by the agent's reasoning loop.
   *
   * 日本語
   * エージェントの保留中のメッセージをすべて返し、キューを空にします。エージェントの推論ループが呼び出します。
   */
  drainMessages(agentId: string): AgentExternalInput[] {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.pendingMessages!.length) return [];
    const messages = entry.pendingMessages!.splice(0);
    debugLogger.info(
      `Drained ${messages.length} message(s) for background agent ${agentId}`,
    );
    return messages;
  }

  async waitForMessages(
    agentId: string,
    signal: AbortSignal,
  ): Promise<AgentExternalInput[]> {
    const immediate = this.drainMessages(agentId);
    if (immediate.length > 0) return immediate;

    const entry = this.agents.get(agentId);
    if (!entry || entry.status !== 'running' || signal.aborted) return [];

    return new Promise<AgentExternalInput[]>((resolve) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        const waiters = this.messageWaiters.get(agentId);
        if (!waiters) return;
        waiters.delete(onWake);
        if (waiters.size === 0) {
          this.messageWaiters.delete(agentId);
        }
      };
      const resolveWithDrain = () => {
        cleanup();
        resolve(this.drainMessages(agentId));
      };
      const onWake = () => resolveWithDrain();
      const onAbort = () => {
        cleanup();
        resolve([]);
      };

      let waiters = this.messageWaiters.get(agentId);
      if (!waiters) {
        waiters = new Set<MessageWaiter>();
        this.messageWaiters.set(agentId, waiters);
      }
      waiters.add(onWake);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        cleanup();
        resolve([]);
        return;
      }
    });
  }

  wakeExternalInputWaiters(agentId: string): void {
    this.wakeMessageWaiters(agentId);
  }

  setNotificationCallback(
    cb: BackgroundNotificationCallback | undefined,
  ): void {
    this.notificationCallback = cb;
  }

  setRegisterCallback(cb: BackgroundRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  setStatusChangeCallback(
    cb: BackgroundStatusChangeCallback | undefined,
  ): void {
    this.statusChangeCallback = cb;
  }

  /**
   * Retract `cb`, but only if it is still the installed one.
   *
   * The slot holds a single callback, so a subscriber that clears it
   * unconditionally on teardown can unhook whoever claimed it afterwards. This
   * makes the retraction safe to call from any owner's dispose path without
   * having to know whether it is still the owner.
   *
   * 日本語
   * `cb` が現在も登録されている場合だけ、登録を解除します。
   * 枠に登録できるコールバックは 1 つなので、購読者が終了時に無条件で消去すると、後から登録した別の購読者まで解除してしまいます。この判定により、現在の所有者かどうかを呼び出し側が把握していなくても、各所有者の後始末で安全に解除できます。
   */
  clearStatusChangeCallback(cb: BackgroundStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) {
      this.statusChangeCallback = undefined;
    }
  }

  setActivityChangeCallback(
    cb: BackgroundActivityChangeCallback | undefined,
  ): void {
    this.activityChangeCallback = cb;
  }

  setApprovalChangeCallback(
    cb: BackgroundApprovalChangeCallback | undefined,
  ): void {
    this.approvalChangeCallback = cb;
  }

  abortAll(options: BackgroundTaskCancelOptions = {}): void {
    const cancelOptions: BackgroundTaskCancelOptions = {
      persistedStatus: 'running',
      ...options,
    };
    for (const entry of Array.from(this.agents.values())) {
      if (entry.status === 'running') {
        this.cancel(entry.agentId, cancelOptions);
      }

      if (cancelOptions.notify === false) {
        entry.notified = true;
        continue;
      }

      // Shutdown path: no natural handler will run, so emit the cancelled
      // notification here to honour the one-notification-per-agent contract.
      //
      // 日本語
      // シャットダウン経路では通常のハンドラーが実行されないので、ここでキャンセル通知を送り、
      // エージェントごとに通知を 1 件送るという契約を守ります。
      this.finalizeCancellationIfPending(entry.agentId);
    }
    this.disposeAllResidentAgents();
    debugLogger.info('Aborted all background agents');
  }

  private buildDisplayLabel(entry: AgentTask): string {
    return buildBackgroundEntryLabel(entry);
  }

  private emitNotification(entry: AgentTask): void {
    // Mark notified *before* invoking the callback so that a re-entrant
    // terminal call inside the callback chain (cancel → complete race)
    // sees the flag and short-circuits, rather than firing twice.
    //
    // 日本語
    // コールバックを呼ぶ前に通知済みと記録します。
    // コールバックの処理中に再び終端処理が呼ばれても（cancel と complete の競合）、
    // このフラグを見て直ちに戻り、通知の二重発行を防げます。
    if (entry.notified) return;
    entry.notified = true;
    let followUp: string | undefined;
    try {
      followUp = entry.notificationFollowUp?.();
    } catch (error) {
      debugLogger.error('Failed to build a notification follow-up:', error);
    }

    // Foreground entries return their result through the parent's normal
    // tool-result channel (the `returnDisplay` field on the synchronous
    // tool-call). Emitting the XML envelope on top would feed the parent
    // model the same payload twice.
    //
    // 日本語
    // フォアグラウンドのエントリは親の通常のツール結果の経路、
    // つまり同期ツール呼び出しの `returnDisplay` フィールドで結果を返します。
    // さらに XML 通知まで発行すると、親モデルが
    // 同じペイロードを 2 回受け取ることになります。
    if (!entry.isBackgrounded) return;

    if (!this.notificationCallback) return;

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';

    const label = this.buildDisplayLabel(entry);
    const displayLine = `Background agent "${label}" ${statusText}.`;

    const ownerId = entry.parentAgentId ?? null;
    let remaining = 0;
    for (const candidate of this.agents.values()) {
      if (
        candidate.isBackgrounded &&
        (candidate.parentAgentId ?? null) === ownerId &&
        (candidate.status === 'running' || candidate.status === 'paused')
      ) {
        remaining++;
      }
    }
    remaining += this.getOutstandingBackgroundLaunchCount(ownerId);

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.agentId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      `<status>${escapeXml(entry.status)}</status>`,
      `<summary>Agent "${escapeXml(entry.description)}" ${statusText}.</summary>`,
      `<remaining>${remaining}</remaining>`,
      `<all-terminal>${remaining === 0}</all-terminal>`,
    );
    if (entry.result) {
      xmlParts.push(`<result>${escapeXml(entry.result)}</result>`);
    }
    if (entry.error) {
      xmlParts.push(`<result>Error: ${escapeXml(entry.error)}</result>`);
    }
    if (entry.outputFile) {
      xmlParts.push(
        `<output-file>${escapeXml(entry.outputFile)}</output-file>`,
      );
    }
    if (entry.stats) {
      xmlParts.push(
        '<usage>',
        `<total_tokens>${entry.stats.totalTokens}</total_tokens>`,
        `<tool_uses>${entry.stats.toolUses}</tool_uses>`,
        `<duration_ms>${entry.stats.durationMs}</duration_ms>`,
        '</usage>',
      );
    }
    if (followUp) {
      xmlParts.push(`<follow-up>${escapeXml(followUp)}</follow-up>`);
    }
    xmlParts.push('</task-notification>');

    const meta: NotificationMeta = {
      agentId: entry.agentId,
      sourceTurnId: entry.sourceTurnId,
      status: entry.status,
      stats: entry.stats,
      toolUseId: entry.toolUseId,
      todoWorkChainId: entry.todoWorkChainId,
      label: buildBackgroundEntryLabel(entry, { includePrefix: false }),
    };

    try {
      // The terminal transition (complete/fail/cancel) that reaches this
      // point runs inside the finished agent's AsyncLocalStorage frame, and
      // ALS context follows every async continuation the callback starts —
      // including the React state update that drains the notification into
      // a new conversation turn. Without exiting the frame here, that turn
      // resolves Config.getModel() to the SUBAGENT's model and the main
      // session's history can overflow its smaller context window (#7156).
      // A notification is main-session-owned, so emit it with no agent
      // frame at all.
      //
      // 日本語
      // ここに達する終端処理（complete、fail、cancel）は、終了したエージェントの
      // AsyncLocalStorage の実行コンテキスト内で動作します。ALS のコンテキストは
      // コールバックが開始する非同期の後続処理すべてに引き継がれます。
      // 通知を取り出して会話の新しいターンに反映する React の状態更新もその一部です。
      // ここでコンテキストから抜けなければ、そのターンの Config.getModel() は
      // サブエージェントのモデルを返し、メインセッションの履歴がそのモデルの
      // 小さいコンテキストウィンドウに収まらなくなる場合があります（#7156）。
      // 通知の所有者はメインセッションなので、エージェントの実行コンテキストから
      // 完全に抜けた状態で発行します。
      runOutsideAgentContext(() =>
        this.notificationCallback!(displayLine, xmlParts.join('\n'), meta),
      );
    } catch (error) {
      debugLogger.error('Failed to emit background notification:', error);
    }
  }

  private emitStatusChange(entry?: AgentTask): void {
    this.pruneTerminalEntries();
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background status change:', error);
    }
  }

  /**
   * Evict the oldest fully-finalized terminal entries (those with
   * `notified === true`) once their count exceeds
   * `MAX_RETAINED_TERMINAL_AGENTS`. Sorted by `endTime` (then
   * `startTime` as a tiebreaker for entries that share an endTime).
   *
   * Running, paused, and cancelled-but-not-yet-notified entries are
   * excluded from the eviction set:
   *   - running / paused: the user explicitly cares about live work,
   *     and pruning a paused entry would silently drop a recoverable
   *     task without giving the user a chance to resume / abandon it.
   *   - cancelled but not notified: the natural handler (or grace
   *     timer) is still going to fire `finalizeCancelled` /
   *     `finalizeCancellationIfPending`. Evicting now would break the
   *     SDK contract that every `register` pairs with exactly one
   *     terminal `task-notification`.
   *
   * The caller (typically `emitStatusChange`) is responsible for
   * invoking this after every transition that mutates `notified` or
   * `endTime`. Cap-exceeded eviction is a best-effort: a transition
   * that sets `notified = true` outside the status-change path (the
   * `cancel({ notify: false })` shortcut and `abortAll`'s loop body)
   * may briefly carry a few extra entries until the next transition
   * triggers another prune. Both of those paths are reset / shutdown
   * adjacent — the registry is about to be cleared via `reset()`
   * anyway, so the extra retention does not leak across sessions.
   *
   * 日本語
   * 終了処理と通知が完了したエントリ（`notified === true`）が `MAX_RETAINED_TERMINAL_AGENTS` を超えたら、古い順に取り除きます。`endTime` で並べ、同時刻なら `startTime` で順序を決めます。
   * 実行中、一時停止中、またはキャンセル済みでも通知前のエントリは取り除きません。
   * - 実行中と一時停止中の作業はユーザーが確認する対象です。一時停止中のエントリを取り除くと、再開や破棄を選ぶ機会もなく復旧可能なタスクが消えてしまいます。
   * - キャンセル後の通知前には、通常のハンドラーか猶予タイマーがこれから `finalizeCancelled` または `finalizeCancellationIfPending` を呼びます。先に取り除くと、各 `register` に終端の `task-notification` がちょうど 1 件対応するという SDK の契約を破ります。
   * 呼び出し元（通常は `emitStatusChange`）が、`notified` または `endTime` を更新する各遷移の後にこの処理を呼びます。上限超過の整理は可能な時点で行います。`cancel({ notify: false })` の短絡経路や `abortAll` のループが状態変更通知を通さず `notified = true` にした場合、次の遷移で整理するまで、数件多く保持することがあります。どちらもリセットやシャットダウンに伴う処理で、間もなく `reset()` でレジストリが空になるため、余分な保持は別のセッションに持ち越されません。
   */
  private pruneTerminalEntries(): void {
    const evictable = Array.from(this.agents.values())
      .filter((entry) => entry.notified === true)
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (evictable.length > MAX_RETAINED_TERMINAL_AGENTS) {
      const oldest = evictable.shift();
      if (oldest) {
        this.deleteAgent(oldest.agentId);
      }
    }
  }

  private deleteAgent(agentId: string): boolean {
    this.releaseFinishingWaiters(agentId, false);
    this.disposeResidentAgent(agentId);
    return this.agents.delete(agentId);
  }

  private releaseFinishingWaiters(agentId: string, settled: boolean): void {
    this.finishingAgents.delete(agentId);
    const waiters = this.finishingWaiters.get(agentId);
    if (!waiters) return;
    this.finishingWaiters.delete(agentId);
    for (const resolve of waiters) resolve(settled);
  }

  private releaseAllFinishingWaiters(settled: boolean): void {
    for (const agentId of Array.from(this.finishingAgents)) {
      this.releaseFinishingWaiters(agentId, settled);
    }
  }

  private disposeAllResidentAgents(): void {
    for (const agentId of Array.from(this.residentAgents.keys())) {
      this.disposeResidentAgent(agentId);
    }
  }

  private wakeMessageWaiters(agentId: string): void {
    const waiters = this.messageWaiters.get(agentId);
    if (!waiters) return;
    this.messageWaiters.delete(agentId);
    for (const waiter of waiters) {
      waiter();
    }
  }

  private emitActivityChange(entry: AgentTask): void {
    if (!this.activityChangeCallback) return;
    try {
      this.activityChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background activity change:', error);
    }
  }

  private emitApprovalChange(entry: AgentTask): void {
    if (!this.approvalChangeCallback) return;
    try {
      this.approvalChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit background approval change:', error);
    }
  }

  /**
   * Auto-reject and drop every parked approval for an entry. Called when
   * the entry reaches a terminal state so the agent's reasoning loop never
   * hangs on a prompt no one will answer, and the UI surface clears. Each
   * parked call is resolved with `Cancel` (denied). Safe to call on entries
   * with no parked approvals.
   *
   * 日本語
   * このエントリで保留中の承認要求をすべて自動拒否し、キューから外します。終端状態に達した際に呼び、もう回答されないプロンプトで推論ループが止まったままになるのを防ぎ、UI 上の要求も消去します。保留中の各呼び出しを `Cancel`（拒否）として決着させます。承認待ちがないエントリに対しても実行できます。
   */
  private rejectPendingApprovals(entry: AgentTask): void {
    // A foreground agent's inline prompts are answered (or torn down) by
    // the parent session; only the display record needs clearing here.
    //
    // 日本語
    // フォアグラウンドエージェントのインラインプロンプトへの回答や終了処理は親セッションが行います。
    // そのためここでは、表示用の記録だけを消去します。
    const hadInline = (entry.inlineApprovals?.length ?? 0) > 0;
    if (hadInline) entry.inlineApprovals = [];
    const parked = entry.pendingApprovals;
    if (!parked?.length) {
      if (hadInline) this.emitApprovalChange(entry);
      return;
    }
    entry.pendingApprovals = [];
    for (const approval of parked) {
      // `respond` is async — a `.catch()` on the promise is the only thing
      // that actually intercepts its rejection (a surrounding try/catch
      // would only see synchronous throws and let the rejection escape as
      // an unhandledRejection).
      //
      // 日本語
      // `respond` は非同期なので、拒否を実際に捕捉するには Promise に `.catch()` を付けます。
      // 周囲の try/catch で捕捉できるのは同期的な例外だけです。
      // それだけでは、Promise の拒否を処理できず、
      // unhandledRejection として伝わってしまいます。
      void approval.respond(REJECTED_OUTCOME).catch((error) => {
        debugLogger.error(
          `Failed to auto-reject parked approval ${entry.agentId}/${approval.callId}` +
            (approval.subagentId ? ` (nested ${approval.subagentId})` : '') +
            ':',
          error,
        );
      });
    }
    this.emitApprovalChange(entry);
  }
}
