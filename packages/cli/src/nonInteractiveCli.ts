/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非対話（ヘッドレス）モードで 1 つのユーザー入力を処理する中核。
// `qwen -p "..."` のようなワンショット実行や、SDK 向け stream-json セッションの各ターンで
// runNonInteractive() が呼ばれ、プロンプト前処理（スラッシュコマンド・@参照・画像の vision bridge）→
// LLM へのストリーミング送信 → ツール呼び出し（Tool Calling）の実行 → 結果の再送信、というエージェントループを回し、
// 出力を TEXT / JSON / STREAM_JSON の各形式でアダプター経由で書き出す。
// 加えて Goal（自律継続ゴール）、cron/loop のスケジュール実行、バックグラウンドタスク・エージェント、
// structured_output（構造化出力）契約、実行予算（RunBudget）、Mod フックなどの終了処理もここで扱う。
// 主な呼び出し元: packages/cli/src/llm.tsx（ワンショット実行）、
// packages/cli/src/nonInteractive/session.ts（stream-json セッションの各ユーザーメッセージ処理）。
// スラッシュコマンドは nonInteractiveCliCommands.ts、補助関数は nonInteractive/nonInteractiveHelpers.ts にある。

import { t } from './i18n/index.js';
import { isWrappedSystemReminderPart } from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { getLastApiPromptCancellation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  runAgentLoop,
  type AgentLoopResult,
  type AgentLoopRound,
  type AgentLoopSettledCall,
  type AgentLoopToolExecutor,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import type { SendMessageOptions } from '@qwen-code/qwen-code-core/core/client.js';
import type { CompletedToolCall } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { WorkflowRunHandle } from '@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js';

import { shellResultText } from '@qwen-code/qwen-code-core/shellResult';
import type {
  BackgroundTaskStatus,
  ConcurrencyBatch,
  Config,
  CronJob,
  CronScheduler,
  GoalRuntime,
  GoalSnapshotV2,
  GoalTurnHost,
  GoalContinuationTurn,
  GoalTurnPermit,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  RuntimeContentGeneratorView,
  ServerLlmStreamEvent,
  UserPromptAdmission,
} from '@qwen-code/qwen-code-core';
import { formatDuration } from './ui/utils/formatters.js';
import { waitForPendingMemoryTasks } from './nonInteractive/memory-tasks.js';
import { cancelAndSettleWorkflowRuns } from './nonInteractive/workflow-shutdown.js';
import { isSlashCommand } from './ui/utils/commandUtils.js';
import { sanitizeTerminalText } from './ui/utils/textUtils.js';
import { isInlineModelOverrideAllowed } from './utils/acpModelUtils.js';
import type { LoadedSettings } from './config/settings.js';
import {
  executeToolCall,
  shutdownTelemetry,
  isTelemetrySdkInitialized,
  LlmEventType,
  FatalInputError,
  promptIdContext,
  OutputFormat,
  InputFormat,
  LoopType,
  ToolNames,
  goalToolResultProvenance,
  uiTelemetryService,
  parseAndFormatApiError,
  createDebugLogger,
  detectAutonomousSentinel,
  detectLoopSentinel,
  SendMessageType,
  buildSessionRecoveryPlanFromApiHistory,
  restoreWorktreeContext,
  TeamEventType,
  ApprovalMode,
  ToolConfirmationOutcome,
  createDuplicateProviderToolCallResponse,
  findPlanModeEntryBatchBoundaryIndex,
  markDuplicateProviderToolCallResponseSent,
  findRepeatedDuplicateProviderToolCall,
  getCachedToolCallFingerprint,
  isReplayOfHandledToolCall,
  recordHandledToolCall,
  isToolCallConcurrencySafe,
  canonicalToolName,
  Kind,
  parsePositiveIntegerEnv,
  partitionByConcurrencySafety,
  PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
  ToolErrorType,
  finalizeToolResponses,
  clampInlineMediaPart,
  formatFullTurnVisionNotice,
  formatVisionBridgeNotice,
  getFullTurnVisionModelSelector,
  hasImageParts,
  runVisionBridge,
  shouldRunVisionBridge,
  splitImageParts,
  GoalPersistenceUnavailableError,
  GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForHeadlessFailure,
  goalPauseReasonForRunBudget,
  addAgentOutputMessageAttributes,
  endInteractionSpan,
  getErrorType,
  getActiveInteractionSpan,
  buildGoalContinuationParts,
} from '@qwen-code/qwen-code-core';
import type { Content, Part, PartListUnion } from '@google/genai';
import type { CLIUserMessage, PermissionMode } from './nonInteractive/types.js';
import type { JsonOutputAdapterInterface } from './nonInteractive/io/BaseJsonOutputAdapter.js';
import { JsonOutputAdapter } from './nonInteractive/io/JsonOutputAdapter.js';
import { StreamJsonOutputAdapter } from './nonInteractive/io/StreamJsonOutputAdapter.js';
import type { ControlService } from './nonInteractive/control/ControlService.js';

import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { ModSession, type ModTurn } from './services/mod-session.js';
import { frameModPrompt } from './services/mod-prompt-frame.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import { logAgentLoopEntry } from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import { handleAtCommand } from './ui/hooks/atCommandProcessor.js';
import {
  AlreadyReportedError,
  handleError,
  handleToolError,
  handleCancellationError,
  handleMaxTurnsExceededError,
  handleBudgetExceededError,
} from './utils/errors.js';
import { RunBudgetEnforcer } from './utils/runBudget.js';
import {
  settleChatRecording,
  subscribeToHeadlessChatRecordingFailures,
} from './nonInteractive/chat-recording-failure.js';
import { registerCleanup } from './utils/cleanup.js';
import { cleanupReviewWorktreeLeases } from './services/review-worktree-lease.js';

const debugLogger = createDebugLogger('NON_INTERACTIVE_CLI');

// 【補足】ターンが中断（Ctrl+C 相当の AbortSignal、SDK からの interrupt など）されたことを表す例外。
// nonInteractive/session.ts が instanceof で判定し、セッション全体を落とさずに次の入力を待つために使う。
export class TurnInterruptedError extends Error {
  constructor() {
    super('Operation cancelled.');
    this.name = 'TurnInterruptedError';
  }
}

/** `$.turn.abort` ends the turn as an interrupt does, in every mode. （Mod から `$.turn.abort` が呼ばれた場合、どのモードでも割り込みと同じようにターンを終了させる） */
// 【補足】TurnInterruptedError を継承しているので、呼び出し側は通常の中断と同じ経路で処理できる。メッセージだけ差し替えている。
class ModTurnAbortedError extends TurnInterruptedError {
  constructor() {
    super();
    this.message = 'A Mod ended the turn.';
  }
}

// 【補足】Config ごとに「バックグラウンドエージェントを復元済みのセッション ID」を記録する。
// WeakMap（キーが GC されるとエントリも消える Map。Java の WeakHashMap 相当）なので Config 破棄時にリークしない。
// 同じセッションで runNonInteractive() が複数回呼ばれても復元処理を 1 回に抑えるため。
const restoredBackgroundAgentSessions = new WeakMap<Config, Set<string>>();

/**
 * Maximum wait, in milliseconds, for in-flight background tasks to emit
 * their terminal `task_notification` after `abortAll()` on the
 * structured-output success path. Tasks are marked cancelled
 * synchronously by `abortAll`, but the natural task handler emits the
 * notification on a later microtask — without a brief holdback the
 * structured-output run would silently drop those events. Capped so a
 * slow agent can't block exit indefinitely.
 *
 * 日本語
 * structured_output（構造化出力）の成功経路で `abortAll()` を呼んだ後、実行中のバックグラウンドタスクが
 * 終端の `task_notification` を出すのを待つ最大時間（ミリ秒）。タスクは `abortAll` で同期的に
 * キャンセル済みとマークされるが、通知自体はタスクハンドラーが後のマイクロタスクで発行する。
 * 少し待たないと structured-output の実行はそのイベントを黙って取りこぼす。
 * 遅いエージェントが終了を無期限に妨げないよう上限を設けている。
 */
const STRUCTURED_SHUTDOWN_HOLDBACK_MS = 500;

/**
 * The memory-wait window for a one-shot run whose caller supplied no stop
 * signal (the `llm.tsx` shape). Mirrors the stream-JSON session's
 * `EOF_MEMORY_WAIT_TIMEOUT_MS`; each drain arms its own window.
 *
 * 日本語
 * 呼び出し元が停止シグナルを渡さないワンショット実行（`llm.tsx` からの呼び出し形）で、
 * メモリ処理（バックグラウンドのメモリ抽出など）の完了を待つ時間枠。stream-JSON セッション側の
 * `EOF_MEMORY_WAIT_TIMEOUT_MS` と揃えている。待機（drain）のたびに個別の時間枠を設定する。
 */
const ONE_SHOT_MEMORY_WAIT_TIMEOUT_MS = 5_000;

// 【補足】プロンプトが loop.md 用のセンチネル（/loop で登録された特殊な目印文字列）か、
// autonomous（自律実行）用センチネルかを判定する。どちらもヘッドレスでは展開できないのでスキップ対象。
function isHeadlessLoopSentinel(prompt: string): boolean {
  return (
    detectLoopSentinel(prompt) !== null ||
    detectAutonomousSentinel(prompt) !== null
  );
}

/**
 * Body of the synthesised `tool_result` for a `tool_use` block that was
 * suppressed because a sibling `structured_output` call took precedence
 * as the terminal output for the same turn.
 *
 * Two variants — the success-path body drops the trailing "Re-issue this
 * call in a separate turn if needed." sentence because the session
 * terminates immediately after synthesis (no model or SDK consumer can
 * act on the advice). The retry-path body keeps it: when the structured
 * call failed validation, the model is about to receive these parts in
 * the next turn and may legitimately re-issue the suppressed call.
 *
 * Shared between the main-turn and drain-turn synthesis sites so a
 * future wording change can't desync them.
 *
 * 日本語
 * 同じターン内で兄弟の `structured_output` 呼び出しが終端出力として優先されたため実行を抑止された
 * `tool_use` ブロックに対して、合成する `tool_result` の本文。
 *
 * 2 種類ある。成功経路の本文は末尾の「必要なら別ターンで再発行してください」という一文を省く。
 * 合成直後にセッションが終了するため、モデルも SDK 利用者もその助言に従えないからである。
 * リトライ経路の本文はその一文を残す。structured 呼び出しが検証に失敗した場合、モデルは次のターンで
 * これらのパーツを受け取り、抑止された呼び出しを正当に再発行し得るためである。
 *
 * メインターンとドレインターン（キューに溜まった入力を処理するターン）の両方の合成箇所で共有し、
 * 将来文言を変えても両者がずれないようにしている。
 */
const SUPPRESSED_OUTPUT_SUCCESS =
  "Skipped: this turn's structured_output contract took precedence as the terminal output.";
const SUPPRESSED_OUTPUT_RETRY = `${SUPPRESSED_OUTPUT_SUCCESS} Re-issue this call in a separate turn if needed.`;
function suppressedOutputBody(structuredCaptured: boolean): string {
  return structuredCaptured
    ? SUPPRESSED_OUTPUT_SUCCESS
    : SUPPRESSED_OUTPUT_RETRY;
}

import { normalizePartList } from './utils/normalize-part-list.js';
import {
  extractPartsFromUserMessage,
  buildSystemMessage,
  createToolProgressHandler,
  createAgentToolProgressHandler,
  computeUsageFromMetrics,
  buildInitialSystemReminders,
  insertAfterFunctionResponses,
} from './nonInteractive/nonInteractiveHelpers.js';
import { LoopReason } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { formatLoopDetectedMessage } from './utils/loop-detected-message.js';
import type { LoopStop } from './utils/loop-detected-message.js';

// 【補足】ヘッドレス実行中の Goal ターン 1 回分の状態。
// permit: GoalRuntime から得たターン実行許可（goalId/revision/turnId の組）。
// controller: このターンだけを中断するための AbortController。
// origin: 'runtime' は Goal ランタイムが自動継続で起こしたターン、'user' はユーザー入力起点のターン。
// `'runtime' | 'user'` は文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
interface HeadlessGoalTurn extends GoalContinuationTurn {
  permit: GoalTurnPermit;
  turnKey: string;
  controller: AbortController;
  origin: 'runtime' | 'user';
}

// 【補足】2 つの Goal ターン許可が同一か（goalId・revision・turnId がすべて一致するか）を比較する。
// left が undefined のときは `left?.goalId` が undefined となり false になる（オプショナルチェーン）。
function sameGoalPermit(
  left: GoalTurnPermit | undefined,
  right: GoalTurnPermit,
): boolean {
  return (
    left?.goalId === right.goalId &&
    left.revision === right.revision &&
    left.turnId === right.turnId
  );
}

/**
 * The TEXT rendering of a Goal control's outcome.
 *
 * Exported so its shape can be pinned directly: the states worth checking --
 * a Goal mid-run, one with no budget, one that has billed nothing -- are far
 * cheaper to construct as snapshots than to drive a headless run into.
 *
 * 日本語
 * Goal 操作の結果を TEXT 形式で表現したもの。
 *
 * 出力の形を直接テストで固定できるよう export している。確認したい状態（実行途中の Goal、予算なしの Goal、
 * まだ何も消費していない Goal など）は、ヘッドレス実行を実際に回して作るよりスナップショットとして
 * 組み立てる方がずっと安価だからである。
 *
 * 【補足】出力例:
 *   Goal active: テストを全部通す
 *   Usage: 3 of 10 turns · 1,234 tokens
 *   （非 active なら）Reason: ...
 */
export function formatGoalState(
  snapshot: GoalSnapshotV2,
  operation: 'status' | 'set' | 'edit' | 'pause' | 'resume' | 'clear',
): string {
  const goal = snapshot.goal;
  if (!goal) {
    return operation === 'clear' ? 'Goal cleared.' : 'No Goal is set.';
  }
  const status =
    goal.status === 'usage_limited' ? 'usage limited' : goal.status;
  const summary = `Goal ${status}: ${goal.objective}`;
  // Spelled out rather than abbreviated: this output is read in a terminal
  // scrollback and piped into scripts, neither of which is helped by `1.2k`.
  // 省略表記ではなく完全な数値で書く。この出力はターミナルのスクロールバックで読まれたり
  // スクリプトにパイプされたりするが、どちらにとっても `1.2k` のような表記は役に立たない。
  const usage: string[] = [];
  if (goal.turnCount > 0) {
    const turns = goal.turnBudget ?? goal.turnCount;
    usage.push(
      `${goal.turnCount}${goal.turnBudget === undefined ? '' : ` of ${goal.turnBudget}`} ${turns === 1 ? 'turn' : 'turns'}`,
    );
  }
  if (goal.activeTimeMs > 0 && goal.activeTimeBudgetMs !== undefined) {
    usage.push(
      `${formatDuration(goal.activeTimeMs, { hideTrailingZeros: true })} of ${formatDuration(goal.activeTimeBudgetMs, { hideTrailingZeros: true })} active`,
    );
  }
  if (goal.tokensUsed > 0) {
    const used = goal.tokensUsed.toLocaleString('en-US');
    usage.push(
      goal.tokenBudget === undefined
        ? `${used} tokens`
        : `${used} of ${goal.tokenBudget.toLocaleString('en-US')} tokens`,
    );
  }
  const lines = [summary];
  if (usage.length > 0) lines.push(`Usage: ${usage.join(' · ')}`);
  // Every non-active status now carries a reason, so gating on two of them
  // drops a paused Goal's reason from TEXT output while STREAM_JSON still
  // ships it -- and the user doc promises every pause states why.
  // Written to stdout as it is, so it is sanitized: a pause reason can embed
  // a raw provider error.
  //
  // 日本語
  // active 以外のステータスはすべて理由を持つようになったので、2 種類のステータスだけに絞って表示すると、
  // STREAM_JSON では送られる一時停止中 Goal の理由が TEXT 出力からは落ちてしまう。しかもユーザー向け
  // ドキュメントは「一時停止には必ず理由が示される」と約束している。
  // stdout にそのまま書き出すのでサニタイズ（制御文字の除去）する。一時停止理由には
  // プロバイダーの生のエラーメッセージが含まれ得るためである。
  if (goal.status !== 'active' && goal.lastReason) {
    lines.push(`Reason: ${sanitizeTerminalText(goal.lastReason)}`);
  }
  return lines.join('\n');
}

// 【補足】ユーザー入力起点のターンについて、Goal ランタイムからターン実行許可（permit）を取得する。
// 手順:
//   1. 既に turnKey 用の許可があればそれを、なければ beginTurn() で即時に取得を試みる。
//   2. 取得できた、または Goal が active でなければ（許可不要）すぐ返す。
//   3. それ以外（別のターンが実行中で許可が空いていない）は runtime.subscribe() で状態変化を監視し、
//      許可が出るか Goal が非 active になった時点で resolve する。AbortSignal で中断されたら undefined で resolve。
// settled フラグで resolve/reject の二重呼び出しを防ぎ、終了時に購読とリスナーを必ず解除する。
async function claimUserGoalTurn(
  runtime: GoalRuntime,
  turnKey: string,
  signal: AbortSignal,
): Promise<GoalTurnPermit | undefined> {
  const immediate =
    runtime.permitForTurn(turnKey) ?? runtime.beginTurn(turnKey);
  if (immediate || runtime.getSnapshot().goal?.status !== 'active') {
    return immediate;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (permit: GoalTurnPermit | undefined, error?: unknown) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      if (error !== undefined) reject(error);
      else resolve(permit);
    };
    const inspect = () => {
      try {
        const permit = runtime.permitForTurn(turnKey);
        if (permit || runtime.getSnapshot().goal?.status !== 'active') {
          finish(permit);
        }
      } catch (error) {
        finish(undefined, error);
      }
    };
    const onAbort = () => finish(undefined);

    unsubscribe = runtime.subscribe(inspect);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else inspect();
  });
}

/**
 * Headless handling for fired loop sentinels. loop.md and autonomous sentinel
 * expansion is interactive-only for now, so a bare sentinel can't be turned into
 * a real prompt here — the tick is skipped (no-op) rather than sent to the model
 * as empty content. Returns true when `job` was a sentinel so the caller skips
 * enqueuing it.
 *
 * A recurring SESSION (non-durable) loop.md job would otherwise stay in
 * `scheduler.sessionSize` and re-fire every interval, pinning the headless run
 * open forever (the hold-open resolves only when sessionSize hits zero); delete
 * it so the run can terminate. Durable jobs are left untouched here — they
 * persist for a future owning session and never count toward sessionSize — and
 * a one-shot job is already removed before it fires.
 *
 * Note: a DURABLE loop.md sentinel never even reaches this callback in headless,
 * because `setSkipDurableFire` filters it at the scheduler before any fire or
 * lastFiredAt persist (otherwise the tick would be marked fired while the work
 * is skipped — silent loss). This guard's durable branch is kept defensive.
 *
 * 日本語
 * 発火したループ用センチネルのヘッドレスでの扱い。loop.md と autonomous センチネルの展開は現状
 * 対話モード専用なので、ここでは素のセンチネルを実際のプロンプトに変換できない。空の内容としてモデルに
 * 送る代わりに、そのティックはスキップ（何もしない）する。`job` がセンチネルだった場合は true を返し、
 * 呼び出し側はキューへの投入を行わない。
 *
 * 繰り返し実行される SESSION（非永続）の loop.md ジョブは、そのままだと `scheduler.sessionSize` に残り続けて
 * 間隔ごとに再発火し、ヘッドレス実行を永遠に開いたままにしてしまう（実行の保持は sessionSize が 0 に
 * なったときにだけ解除される）。そのため削除して実行が終了できるようにする。永続（durable）ジョブは
 * ここでは触らない。将来それを所有するセッションのために保存され、sessionSize にも数えられないからである。
 * 一回限り（one-shot）のジョブは発火前に既に削除されている。
 *
 * 注意: 永続の loop.md センチネルは、ヘッドレスではそもそもこのコールバックに到達しない。
 * `setSkipDurableFire` がスケジューラー側で、発火や lastFiredAt の保存より前に除外するためである
 * （そうしないとティックが発火済みと記録される一方で処理はスキップされ、黙って失われる）。
 * このガードの durable 分岐は防御的に残しているもの。
 */
export function skipHeadlessLoopSentinel(
  scheduler: CronScheduler,
  job: CronJob,
): boolean {
  if (!isHeadlessLoopSentinel(job.prompt)) {
    return false;
  }
  if (job.recurring && !job.durable) {
    // A user created this recurring loop.md cron via /loop in interactive mode;
    // deleting it here is otherwise silent, so leave a trace of why it vanished
    // from `cron list` when the same workspace is later run headless.
    // この繰り返し loop.md cron はユーザーが対話モードの /loop で作成したもの。ここで削除すると
    // 他には何の痕跡も残らないので、後で同じワークスペースをヘッドレスで実行したときに
    // `cron list` から消えた理由が分かるようログを残す。
    debugLogger.debug(
      'skipHeadlessLoopSentinel: cleaning up recurring session loop.md cron in headless mode',
      { jobId: job.id },
    );
    // delete() removes the in-memory job synchronously before any await, so the
    // sessionSize check that follows this call sees it gone; the returned promise
    // has no on-disk work for a session job. Fire-and-forget, but swallow a
    // rejection so a future async delete() can't surface as an unhandled
    // rejection (fatal under Node's --unhandled-rejections=throw).
    // delete() は await より前にメモリ上のジョブを同期的に削除するので、この呼び出しの直後に行われる
    // sessionSize のチェックからは既に消えて見える。セッションジョブなので返される Promise に
    // ディスク上の処理はない。投げっぱなし（fire-and-forget）にするが、将来 delete() が非同期化しても
    // 未処理の Promise 拒否（unhandled rejection。Node の --unhandled-rejections=throw では致命的）
    // にならないよう、拒否は握りつぶす。
    void scheduler.delete(job.id).catch(() => {
      /* session job: nothing to clean up on a delete failure */
      /* （セッションジョブなので削除失敗時に後始末するものはない） */
    });
  }
  return true;
}

// 【補足】プロバイダー（LLM API）が同じツール呼び出し ID を重複して返し続けた場合に、
// ループ検出としてターンを止めるときの停止理由。
const PROVIDER_DUPLICATE_ID_LOOP_STOP: LoopStop = {
  loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
  loopReason: LoopReason.PROVIDER_DUPLICATE_ID,
};

function emitLoopDetectedMessage(
  config: Config,
  stop: LoopStop | undefined,
): string {
  const message = formatLoopDetectedMessage(stop);
  // In TEXT mode the adapter swallows LoopDetected, so we print here. In
  // JSON modes the adapter emits a structured result, which is enough.
  // TEXT モードではアダプターが LoopDetected イベントを捨てるので、ここで stderr に表示する。
  // JSON 系モードではアダプターが構造化された結果を出すので、それで十分。
  if (config.getOutputFormat() !== OutputFormat.TEXT) {
    return message;
  }
  process.stderr.write(`${message}\n`);
  return message;
}

/** Emits a slash command's reply as an assistant message. （スラッシュコマンドの応答をアシスタントメッセージとして出力する） */
// 【補足】`as unknown as ...` は二段キャストで型チェックを迂回している（Java の強制キャストに近い）。
// アダプターの processEvent が受け取る LLM ストリームイベントの形を最小限だけ作って流し込むため。
function emitNonInteractiveAssistantText(
  adapter: JsonOutputAdapterInterface,
  message: string,
): void {
  adapter.startAssistantMessage();
  adapter.processEvent({
    type: LlmEventType.Content,
    value: message,
  } as unknown as Parameters<JsonOutputAdapterInterface['processEvent']>[0]);
  adapter.finalizeAssistantMessage();
}

/**
 * Emits a final message for slash command results.
 * Note: systemMessage should already be emitted before calling this function.
 *
 * 日本語
 * スラッシュコマンドの結果について最終メッセージを出力する。
 * 注意: この関数を呼ぶ前に systemMessage は出力済みである必要がある。
 *
 * 【補足】beforeEmit は result を出す直前に呼ばれるフック（メモリタスク待ちなどの後始末用）。
 * LLM 呼び出しを伴わないため apiDurationMs / numTurns は 0 で固定。
 */
async function emitNonInteractiveFinalMessage(params: {
  message: string;
  isError: boolean;
  adapter: JsonOutputAdapterInterface;
  config: Config;
  startTimeMs: number;
  beforeEmit: () => Promise<void>;
}): Promise<void> {
  const { message, isError, adapter, config } = params;

  // JSON output mode: emit assistant message and result
  // (systemMessage should already be emitted by caller)
  // JSON 出力モード: アシスタントメッセージと result を出力する
  // （systemMessage は呼び出し元が出力済みのはず）
  emitNonInteractiveAssistantText(adapter, message);

  const metrics = uiTelemetryService.getMetrics();
  const usage = computeUsageFromMetrics(metrics);
  const outputFormat = config.getOutputFormat();
  const stats =
    outputFormat === OutputFormat.JSON
      ? uiTelemetryService.getMetrics()
      : undefined;

  await params.beforeEmit();
  adapter.emitResult({
    isError,
    durationMs: Date.now() - params.startTimeMs,
    apiDurationMs: 0,
    numTurns: 0,
    errorMessage: isError ? message : undefined,
    usage,
    stats,
    summary: message,
  });
}

/**
 * Provides optional overrides for `runNonInteractive` execution.
 *
 * @param abortController - Optional abort controller for cancellation.
 * @param adapter - Optional JSON output adapter for structured output formats.
 * @param userMessage - Optional CLI user message payload for preformatted input.
 * @param controlService - Optional control service for future permission handling.
 *
 * 日本語
 * `runNonInteractive` の実行を上書きするための任意オプション。
 * （各 @param の訳）abortController: キャンセル用の AbortController / adapter: 構造化出力形式用の
 * JSON 出力アダプター / userMessage: 整形済み入力として渡す CLI ユーザーメッセージ /
 * controlService: 将来の権限処理用の制御サービス。
 *
 * 【補足】ワンショット実行（llm.tsx）はほぼ空のまま渡し、stream-json セッション（nonInteractive/session.ts）は
 * adapter・abortController・controlService・recoverableCancellation などを渡してセッションを使い回す。
 * 全プロパティが `?:`（オプショナル）なので、Java のビルダーの代わりにオブジェクトリテラルで必要な分だけ指定する。
 */
export interface RunNonInteractiveOptions {
  // 【補足】人間が入力したプロンプトの元情報（ワークフロー意図の判定などに使う）。
  humanInput?: HumanPromptInput;
  /**
   * A structured SDK message whose `input` also carries blocks that are not
   * text: its text blocks, which the Mods' prompt.submit hooks hear, and its
   * other blocks as `input` serializes them, which follow a rewritten text.
   *
   * 日本語
   * `input` にテキスト以外のブロックも含む構造化 SDK メッセージ。text は Mod の prompt.submit フックが
   * 受け取るテキストブロック、blocks は `input` がシリアライズした形のその他ブロックで、
   * （フックで）書き換えられたテキストの後ろに続けられる。
   */
  promptParts?: { text: string; blocks: string[] };
  /**
   * An SDK message no person typed: it carries tool blocks or answers a tool
   * call. The Mods' prompt.submit hooks do not hear it.
   *
   * 日本語
   * 人間が入力したのではない SDK メッセージであることを示す。ツールブロックを含むか、
   * ツール呼び出しへの応答である。Mod の prompt.submit フックはこれを受け取らない。
   */
  fromTool?: boolean;
  modSession?: ModSession;
  abortController?: AbortController;
  adapter?: JsonOutputAdapterInterface;
  userMessage?: CLIUserMessage;
  controlService?: ControlService;
  sendMessageType?: SendMessageType;
  notificationDisplayText?: string;
  captureMonitorNotifications?: boolean;
  captureMonitorRegistrations?: boolean;
  // 【補足】result を出力し終えた直後に呼ばれるコールバック。session.ts の continue 処理が
  // 「結果は送達済み」と記録するのに使う（後述の emitResult を参照）。
  onResultEmitted?: () => void;
  /** Stop memory waiting at the session EOF deadline without cancelling a turn. （ターンをキャンセルせずに、セッション EOF の期限でメモリ待ちを打ち切るためのシグナル） */
  memoryWaitStopSignal?: AbortSignal;
  /**
   * Emit a terminal result and return from this turn when its controller is
   * aborted with {@link TurnInterruptedError}, instead of exiting the process.
   * Reusable stream-json sessions use this so a protocol interrupt does not
   * tear down the session; one-shot callers retain the process-level default.
   *
   * 日本語
   * コントローラーが {@link TurnInterruptedError} で中断されたとき、プロセスを終了させる代わりに
   * 終端の result を出力してこのターンから戻る。使い回し可能な stream-json セッションはこれを使い、
   * プロトコル上の割り込みでセッションが壊れないようにする。ワンショット呼び出しはプロセス単位の
   * 既定動作（終了）のままにする。
   */
  recoverableCancellation?: boolean;
  /**
   * Continue the most recent unfinished turn from chat history instead of
   * submitting `input` (which is ignored). No new user message enters the
   * transcript: an orphaned trailing user entry is re-submitted with Retry
   * semantics, and dangling tool calls are closed with synthesized error
   * functionResponses sent as a ToolResult. When the last turn ended
   * cleanly the run emits a no-op result and exits 0.
   *
   * 日本語
   * `input` を送信する代わりに（`input` は無視される）、チャット履歴上で最後に未完了だったターンを
   * 再開する。新しいユーザーメッセージは記録に入らない。末尾に取り残されたユーザーエントリは
   * Retry の意味で再送信され、応答のないツール呼び出しは合成したエラー functionResponse を
   * ToolResult として送ることで閉じられる。最後のターンが正常に終わっていた場合は、何もしない
   * result を出して終了コード 0 で終わる。
   */
  continueInterrupted?: boolean;
}

/**
 * Partition headless tool-call requests into consecutive batches by
 * concurrency safety, mirroring the interactive scheduler
 * (CoreToolScheduler). Consecutive concurrency-safe calls (independent
 * sub-agents, read-only shells, pure reads) merge into a single parallel
 * batch; every unsafe call (edits, writes, mutating shells) forms its own
 * sequential batch. Request order is preserved.
 *
 * Reuses core's `partitionByConcurrencySafety` so the headless and
 * interactive runtimes share one partition algorithm and can't diverge on
 * which tool sets they parallelize. Kinds are resolved from the registry
 * under the tool's canonical name (via `canonicalToolName`, as execution and
 * the interactive scheduler do) so a legacy alias — e.g. `search_file_content`
 * for `grep` — classifies with the same safety and doesn't parallelize
 * differently from the TUI. A valid ToolCall envelope uses its hidden target's
 * identity for the same reason. An unregistered tool resolves to `undefined`,
 * which {@link isToolCallConcurrencySafe} treats as unsafe.
 *
 * 日本語
 * ヘッドレスのツール呼び出し要求を、並行実行の安全性（concurrency safety）に基づいて連続したバッチに
 * 分割する。対話モードのスケジューラー（CoreToolScheduler）と同じ動作。連続する並行安全な呼び出し
 * （独立したサブエージェント、読み取り専用のシェル、純粋な読み取り）は 1 つの並列バッチにまとめ、
 * 安全でない呼び出し（編集、書き込み、状態を変えるシェル）はそれぞれ単独の逐次バッチになる。
 * 要求の順序は保たれる。
 *
 * core の `partitionByConcurrencySafety` を再利用し、ヘッドレスと対話の両ランタイムが同じ分割
 * アルゴリズムを共有して、どのツールを並列化するかで食い違わないようにしている。Kind（ツール種別）は
 * ツールの正規名（実行時や対話スケジューラーと同様に `canonicalToolName` で求める）でレジストリから
 * 解決するので、旧エイリアス（例: `grep` に対する `search_file_content`）も同じ安全性で分類され、
 * TUI と異なる並列化にはならない。同じ理由で、有効な ToolCall エンベロープは隠れた対象ツールの
 * 識別情報を使う。未登録のツールは `undefined` に解決され、{@link isToolCallConcurrencySafe} は
 * それを安全でないものとして扱う。
 *
 * 【補足】例: [read_file, read_file, edit, glob] → [[read_file, read_file], [edit], [glob]]
 */
function partitionHeadlessToolCalls(
  requests: ToolCallRequestInfo[],
  config: Config,
): Array<ConcurrencyBatch<ToolCallRequestInfo>> {
  // A PreToolUse or PermissionRequest hook can replace a read-only command
  // after this check, so such a shell call runs alone. A skill earlier in
  // the batch may register those hooks before the call runs.
  //
  // 日本語
  // PreToolUse / PermissionRequest フックはこの判定の後で読み取り専用コマンドを別のコマンドに
  // 差し替えられるので、そうしたシェル呼び出しは単独で実行する。またバッチ内で先に呼ばれた skill が
  // 実行前にそれらのフックを登録する可能性もある（skillBefore はそれを追跡するフラグ）。
  let skillBefore = false;
  return partitionByConcurrencySafety(requests, (request) => {
    const executionRequest = getHeadlessExecutionRequest(request, config);
    const canonicalName = canonicalToolName(executionRequest.name);
    const kind = config.getToolRegistry().getTool(canonicalName)?.kind;
    const inputMayChange =
      kind === Kind.Execute &&
      (skillBefore ||
        (!config.getDisableAllHooks() &&
          (config.hasHooksForEvent('PreToolUse') ||
            config.hasHooksForEvent('PermissionRequest'))));
    skillBefore ||= canonicalName === ToolNames.SKILL;
    return (
      !inputMayChange &&
      isToolCallConcurrencySafe(
        executionRequest.name,
        kind,
        executionRequest.args,
      )
    );
  });
}

// 【補足】`tool_call` という汎用ラッパーツール（遅延ロードされ隠れているツールを名前指定で呼ぶためのもの）
// 経由の要求を、実際に実行される対象ツールの要求に展開する。
// args.name が対象ツール名、args.arguments がその引数（JSON 文字列の場合はパースする）。
// 形式が不正、または対象が「遅延かつ非表示」のツールでなければ元の要求をそのまま返す。
// 並行安全性の判定（partitionHeadlessToolCalls）で、ラッパーではなく中身のツールの種別を見るために使う。
function getHeadlessExecutionRequest(
  request: ToolCallRequestInfo,
  config: Config,
): ToolCallRequestInfo {
  if (canonicalToolName(request.name) !== ToolNames.TOOL_CALL) {
    return request;
  }

  const targetName = request.args['name'];
  let targetArgs = request.args['arguments'];
  if (typeof targetArgs === 'string') {
    try {
      targetArgs = JSON.parse(targetArgs) as unknown;
    } catch {
      return request;
    }
  }
  if (
    typeof targetName !== 'string' ||
    typeof targetArgs !== 'object' ||
    targetArgs === null ||
    Array.isArray(targetArgs)
  ) {
    return request;
  }

  const registry = config.getToolRegistry();
  const target = registry.getTool(canonicalToolName(targetName));
  if (!target || !registry.isDeferredAndHidden(target.name)) {
    return request;
  }

  return {
    ...request,
    name: target.name,
    args: targetArgs as Record<string, unknown>,
  };
}

/**
 * Executes the non-interactive CLI flow for a single request.
 *
 * 日本語
 * 1 件のリクエストについて非対話 CLI の処理フローを実行する。
 *
 * 【補足】引数: config（セッション全体の設定・各種サービスへの入口）、settings（ユーザー/ワークスペース設定）、
 * input（ユーザーのプロンプト文字列）、prompt_id（このリクエストの ID。テレメトリやログの紐付けに使う）、
 * options（RunNonInteractiveOptions）。戻り値は終了コード（0 = 成功）。
 * 主な呼び出し元: packages/cli/src/llm.tsx（`qwen -p` などのワンショット）、
 * packages/cli/src/nonInteractive/session.ts（stream-json セッションの各ターン）。
 * 大まかな流れ:
 *   1. 出力アダプター・Mod セッション・各種状態（ターン数、Goal、バックグラウンドタスク等）を準備
 *   2. スラッシュコマンド / @参照 / 画像を処理して最初のメッセージを組み立てる
 *   3. LLM へ送信 → ストリームを処理 → ツール呼び出しを実行 → 結果を再送信、を終了まで繰り返す
 *   4. キューされた通知・cron・Goal 継続ターンを処理（drain）
 *   5. result を出力し、後始末（テレメトリ停止、ワークツリー掃除など）をして終了コードを返す
 */
export async function runNonInteractive(
  config: Config,
  settings: LoadedSettings,
  input: string,
  prompt_id: string,
  options: RunNonInteractiveOptions = {},
): Promise<number> {
  // 【補足】promptIdContext は AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
  // Java の ThreadLocal に近い）で、この中で起きる全処理から現在の prompt_id を参照できるようにする。
  return promptIdContext.run(prompt_id, async (): Promise<number> => {
    // Create output adapter based on format
    // 出力形式に応じて出力アダプターを作る
    // 【補足】呼び出し元がアダプターを渡していればそれを使う（セッションで共有）。なければ
    // STREAM_JSON なら StreamJsonOutputAdapter、それ以外（TEXT / JSON）は JsonOutputAdapter を作る。
    let adapter: JsonOutputAdapterInterface;
    const outputFormat = config.getOutputFormat();

    if (options.adapter) {
      adapter = options.adapter;
    } else if (outputFormat === OutputFormat.STREAM_JSON) {
      adapter = new StreamJsonOutputAdapter(
        config,
        config.getIncludePartialMessages(),
      );
    } else {
      adapter = new JsonOutputAdapter(config);
    }
    const ownsAdapter = options.adapter === undefined;
    const modSession =
      options.modSession ?? ModSession.create(config, settings, adapter);
    const ownsModSession = options.modSession === undefined;
    // The prompt's turn, from its admission to its answer or its exit.
    // このプロンプトのターン（受理されてから、応答するか終了するまで）。Mod へ通知するためのもの。
    // 【補足】ownsAdapter / ownsModSession は「この関数内で生成したか」を示し、true のときだけ
    // この関数が最後に close/finalize の責任を持つ（共有物は呼び出し元が片付ける）。
    let modTurn: ModTurn | undefined;
    const unsubscribeRecordingFailure = ownsAdapter
      ? subscribeToHeadlessChatRecordingFailures(config, adapter)
      : undefined;
    let chatRecordingSettlement: Promise<void> | undefined;
    // 【補足】終端出力（result）を書く前に 1 回だけ行う後始末。Mod ターンの完了通知、Mod セッションのクローズ、
    // チャット記録（会話履歴ファイル）の書き込み完了待ちを行う。`??=` は「未設定のときだけ代入」で、
    // 何度呼ばれても同じ Promise を返す（初回だけ実行されるメモ化）。
    const settleBeforeTerminalOutput = (): Promise<void> => {
      chatRecordingSettlement ??= (async () => {
        // An exit that did not reach the answer ended the turn on its way. A
        // tripped run budget aborts the same controller, but is an error.
        // 応答に到達せずに終了した場合は、その途中でターンが終わったことになる。実行予算の超過も
        // 同じコントローラーを中断させるが、こちらはエラー扱いとする。
        await modTurn?.complete(
          abortController.signal.aborted && !budgetEnforcer.getExceeded()
            ? 'aborted'
            : 'error',
        );
        if (ownsModSession) await modSession?.close();
        modSession?.flushLogs();
        await settleChatRecording(config, { finalize: ownsAdapter });
      })();
      return chatRecordingSettlement;
    };
    // A one-shot run has no session EOF moment. Failure and cancellation
    // terminals still get a bounded window per drain: without one, a failed
    // `qwen -p` run with an extraction in flight stays alive after its error
    // envelope is already on the wire. The success terminal instead waits
    // for the memory writes the same turn started, bounded only by the run's
    // own abort — the base behavior, so a success path never introduces a
    // wait deadline the base did not have.
    //
    // 日本語
    // ワンショット実行にはセッション EOF の瞬間がない。失敗・キャンセルの終端でも、待機（drain）ごとに
    // 上限付きの時間枠を設ける。これがないと、メモリ抽出が進行中の `qwen -p` が失敗した場合、エラーの
    // エンベロープを既に送出した後もプロセスが生き続けてしまう。一方、成功の終端では同じターンが開始した
    // メモリ書き込みを待ち、その上限は実行自体の中断（abort）だけとする。これは元々の動作であり、
    // 成功経路で元々なかった待ち期限を新たに持ち込まないためである。
    // 【補足】優先順位: (1) 呼び出し元の停止シグナルがあればそれで打ち切る、(2) 成功時は無期限、
    // (3) 失敗時は ONE_SHOT_MEMORY_WAIT_TIMEOUT_MS（5 秒）のタイマーで打ち切る。
    const drainPendingMemoryTasks = (
      successTerminal: boolean = false,
    ): Promise<void> => {
      const client = config.getLlmClient();
      if (options.memoryWaitStopSignal) {
        return waitForPendingMemoryTasks(
          client,
          abortController.signal,
          options.memoryWaitStopSignal,
        );
      }
      if (successTerminal) {
        return waitForPendingMemoryTasks(client, abortController.signal);
      }
      const oneShotMemoryWindow = new AbortController();
      const oneShotMemoryWindowTimer = setTimeout(
        () => oneShotMemoryWindow.abort(),
        ONE_SHOT_MEMORY_WAIT_TIMEOUT_MS,
      );
      return waitForPendingMemoryTasks(
        client,
        abortController.signal,
        oneShotMemoryWindow.signal,
      ).finally(() => clearTimeout(oneShotMemoryWindowTimer));
    };
    let resultEmitted = false;
    const emitResult = async (
      result: Parameters<JsonOutputAdapterInterface['emitResult']>[0],
    ): Promise<void> => {
      try {
        await settleBeforeTerminalOutput();
        // Fire the callback only after a successful emit. The continue caller
        // (session.ts) uses it to mark the result as delivered and swallow any
        // later error; if emitResult itself throws, the flag must stay unset so
        // the error still surfaces instead of losing both result and error.
        // コールバックは出力が成功した後でのみ呼ぶ。continue の呼び出し元（session.ts）はこれで
        // 結果を送達済みとマークし、以降のエラーを握りつぶす。emitResult 自体が例外を投げた場合は
        // フラグを未設定のままにして、結果とエラーの両方が失われる代わりにエラーが表に出るようにする。
        adapter.emitResult(result);
        resultEmitted = true;
        options.onResultEmitted?.();
        await modSession?.flushOutput();
      } finally {
        // Write the result first, but keep the invocation alive for memory
        // writes — unbounded on a success terminal, as in the base; an
        // error terminal keeps the bounded failure window below.
        // result は先に書き出すが、メモリ書き込みのためにこの呼び出しは生かしておく。成功の終端では
        // 元々の動作どおり無期限、エラーの終端では上記の上限付きの失敗用時間枠を使う。
        await drainPendingMemoryTasks(!result.isError);
      }
    };

    // Get readonly values once at the start
    // 読み取り専用の値を最初に一度だけ取得する
    const sessionId = config.getSessionId();
    const permissionMode = config.getApprovalMode() as PermissionMode;
    // 【補足】/review などが作った一時的な git worktree のリース（借用記録）を片付ける。
    // registerCleanup でプロセス終了時にも実行されるよう登録する（終了時は git を 1 秒で打ち切る）。
    const cleanupReviewWorktrees = (gitTimeout?: number) => {
      // Review leases live in the tool-writable workspace in this mode.
      // このモード（シェルのサンドボックス実行）ではレビューのリースはツールが書き込めるワークスペース内にあるので、ここでは扱わない。
      if (config.getShellExecutionSandbox?.()) return;
      cleanupReviewWorktreeLeases({
        sessionId,
        promptId: prompt_id,
        repositoryRoot: config.getProjectRoot(),
        gitTimeout,
      });
    };
    const unregisterReviewWorktreeCleanup = registerCleanup(() =>
      cleanupReviewWorktrees(1_000),
    );

    // 【補足】turnCount は LLM へ送信したターンの総数、limitedTurnCount は maxSessionTurns の対象になる
    // ターン数（Goal ランタイムが自動で起こしたターンは数えない）。
    let turnCount = 0;
    let limitedTurnCount = 0;
    let totalApiDurationMs = 0;
    const startTime = Date.now();
    // 【補足】以下はテレメトリの「インタラクション span」（ユーザー操作 1 回分の計測区間）を追跡する。
    // 現在どの prompt_id の span を扱っているかを覚えておき、終了時に自分が所有する span だけを閉じる。
    let activeInteractionPromptId = prompt_id;
    let activeInteractionOwner: ReturnType<typeof getActiveInteractionSpan>;
    const selectActiveInteraction = (
      promptId: string,
      startsInteraction = false,
    ) => {
      if (startsInteraction || activeInteractionPromptId !== promptId) {
        activeInteractionOwner = undefined;
      }
      activeInteractionPromptId = promptId;
    };
    const captureActiveInteractionOwner = () => {
      activeInteractionOwner ??= getActiveInteractionSpan(
        activeInteractionPromptId,
      );
      return activeInteractionOwner;
    };
    const endActiveInteraction = (
      status: 'ok' | 'error' | 'cancelled',
      metadata: {
        errorMessage?: string;
        errorType?: string;
      } = {},
    ) => {
      const owner = captureActiveInteractionOwner();
      if (
        !owner ||
        getActiveInteractionSpan(activeInteractionPromptId) !== owner
      ) {
        return;
      }
      endInteractionSpan(status, {
        promptId: activeInteractionPromptId,
        ...metadata,
      });
    };

    const llmClient = config.getLlmClient();
    const abortController = options.abortController ?? new AbortController();
    // 【補足】Goal 関連の状態。queuedGoalTurns は Goal ランタイムが要求した継続ターンの待ち行列、
    // activeGoalTurn は現在実行中の Goal ターン。goalHost は core 側の GoalRuntime に対してこの CLI が
    // 「ターンを開始・中断できるホスト」として振る舞うためのコールバック実装。
    const queuedGoalTurns: HeadlessGoalTurn[] = [];
    let activeGoalTurn: HeadlessGoalTurn | undefined;
    let goalRuntimeUnsubscribe: (() => void) | undefined;
    const emitGoalSnapshot = (snapshot: GoalSnapshotV2) => {
      adapter.processEvent({
        type: LlmEventType.GoalState,
        value: snapshot,
      });
    };
    const observeGoalRuntime = (runtime: GoalRuntime) => {
      goalRuntimeUnsubscribe ??= runtime.subscribe(emitGoalSnapshot);
    };
    const enforceSessionTurnLimit = async (
      isRuntimeGoalTurn: boolean,
    ): Promise<void> => {
      if (isRuntimeGoalTurn) return;

      limitedTurnCount++;
      const maxSessionTurns = config.getMaxSessionTurns();
      if (maxSessionTurns >= 0 && limitedTurnCount > maxSessionTurns) {
        await exitForSessionTurnLimit();
      }
    };
    let goalHostUnbind: (() => void) | undefined;
    const goalHost: GoalTurnHost = {
      startGoalTurn: async (input) => {
        if (
          queuedGoalTurns.some(
            ({ permit }) => permit.turnId === input.permit.turnId,
          )
        ) {
          return;
        }
        const { permit, ...continuation } = input;
        queuedGoalTurns.push({
          permit: { ...permit },
          turnKey: `goal-runtime:${permit.turnId}`,
          controller: new AbortController(),
          origin: 'runtime',
          ...continuation,
        });
      },
      preemptGoalTurn: (reason) => {
        for (const turn of queuedGoalTurns.splice(0)) {
          turn.controller.abort(reason);
        }
        activeGoalTurn?.controller.abort(reason);
      },
    };
    const bindGoalHost = () => {
      goalHostUnbind ??= config.bindGoalTurnHost(goalHost);
    };
    const markGoalTurnDelivered = (turn: HeadlessGoalTurn): void => {
      try {
        config.getGoalRuntime().markTurnDelivered(turn.turnKey);
      } catch {
        // Goal runtime is optional during early initialization.
        // 初期化の早い段階では Goal ランタイムが存在しないこともある。
      }
    };
    let settlingGoalTurn: HeadlessGoalTurn | undefined;
    let goalTurnSettlement: Promise<void> | undefined;
    // 【補足】エラー・中断・上限到達などで実行を打ち切るとき、実行中の Goal ターンを「安全側に倒して（fail-closed）」閉じる。
    // 手順: (1) ターンの controller を中断 → (2) 許可がまだ自分のものなら、Goal が active の場合は
    // 理由付きで pause → (3) チャット記録を flush → (4) finishTurn で許可を返却。
    // 同じターンに対して複数箇所から呼ばれても、進行中の Promise（goalTurnSettlement）を共有して 1 回だけ実行する。
    const failClosedActiveGoalTurn = (
      reason: string,
      pauseReason?: string,
    ): Promise<void> => {
      const turn = activeGoalTurn;
      if (!turn) return Promise.resolve();
      if (settlingGoalTurn === turn && goalTurnSettlement) {
        return goalTurnSettlement;
      }

      settlingGoalTurn = turn;
      goalTurnSettlement = (async () => {
        if (!turn.controller.signal.aborted) {
          turn.controller.abort(reason);
        }

        try {
          const runtime = await config.getGoalRuntimeReady();
          if (
            !sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)
          ) {
            return;
          }

          if (runtime.getSnapshot().goal?.status === 'active') {
            try {
              await runtime.dispatch({
                action: 'pause',
                expectedGoalId: turn.permit.goalId,
                expectedRevision: turn.permit.revision,
                reason:
                  pauseReason ?? goalPauseReasonForHeadlessFailure(reason),
              });
            } catch (error) {
              debugLogger.warn('Failed to pause terminal headless Goal', error);
            }
          }

          try {
            await config.getChatRecordingService?.()?.flush();
          } catch (error) {
            debugLogger.warn('Failed to flush terminal headless Goal', error);
          }

          if (
            sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)
          ) {
            await runtime.finishTurn(turn.permit);
          }
        } catch (error) {
          debugLogger.warn('Failed to close terminal headless Goal', error);
        } finally {
          if (activeGoalTurn === turn) {
            activeGoalTurn = undefined;
          }
          if (settlingGoalTurn === turn) {
            settlingGoalTurn = undefined;
            goalTurnSettlement = undefined;
          }
        }
      })();
      return goalTurnSettlement;
    };
    // 【補足】Goal ターンが正常に終わったときに許可を返却する（finishTurn）。返却処理中に
    // 実行全体が中断された場合は、予算超過かユーザー割り込みかに応じた理由で Goal を pause する。
    const finishGoalTurn = async (turn: HeadlessGoalTurn): Promise<void> => {
      const runtime = await config.getGoalRuntimeReady();
      if (!sameGoalPermit(runtime.permitForTurn(turn.turnKey), turn.permit)) {
        return;
      }

      let abortSettlement: Promise<void> | undefined;
      const pauseOnAbort = () => {
        // Read the enforcer here rather than above: `budgetEnforcer` is
        // declared after `finishGoalTurn`, and this listener only ever runs
        // from call sites that follow its `start()`.
        // 実行予算の判定器はここ（上ではなく）で読む。`budgetEnforcer` は `finishGoalTurn` より後で
        // 宣言されているが、このリスナーはその `start()` より後の呼び出し箇所からしか実行されない。
        // 【補足】const は宣言前に参照すると TDZ（一時的デッドゾーン）エラーになるが、
        // 実行時点で初期化済みなので問題ない、という意味。
        const exceeded = budgetEnforcer.getExceeded();
        abortSettlement ??= runtime
          .dispatch({
            action: 'pause',
            expectedGoalId: turn.permit.goalId,
            expectedRevision: turn.permit.revision,
            // The only thing that aborts this controller without tripping a
            // budget is a signal or the embedder cancelling the run, which
            // `routeAbort` names a user interrupt. Naming it anything else
            // here would make the recorded reason depend on which side of
            // `finishTurn`'s persistence window the same Ctrl+C landed on.
            // 予算超過以外でこのコントローラーを中断するのは、シグナルか埋め込み側（embedder）による
            // 実行キャンセルだけで、`routeAbort` はそれをユーザー割り込みと呼んでいる。ここで別の名前を
            // 付けると、同じ Ctrl+C が `finishTurn` の永続化処理の前後どちらに当たったかで、
            // 記録される理由が変わってしまう。
            reason: exceeded
              ? goalPauseReasonForRunBudget(exceeded.kind)
              : GOAL_PAUSE_REASON_USER_INTERRUPT,
          })
          .then(() => undefined)
          .catch((error) => {
            debugLogger.warn('Failed to pause aborted headless Goal', error);
          });
      };
      abortController.signal.addEventListener('abort', pauseOnAbort, {
        once: true,
      });
      if (abortController.signal.aborted) pauseOnAbort();

      try {
        if (!abortController.signal.aborted) {
          await runtime.finishTurn(turn.permit);
        }
      } finally {
        abortController.signal.removeEventListener('abort', pauseOnAbort);
        await abortSettlement;
      }
    };

    // Run-level budget enforcement for headless / unattended runs
    // (issue #4103). Explicit per-request safety limits still apply to Goal
    // turns; only the generic session turn limit excludes runtime Goal
    // continuations. Tied to the same abortController as user-initiated
    // SIGINT so the existing cancellation plumbing carries the abort;
    // `routeAbort` below interprets the reason so the user sees
    // "budget exceeded" instead of a generic "cancelled" envelope.
    //
    // 日本語
    // ヘッドレス / 無人実行のための実行単位の予算制御（issue #4103）。リクエストごとに明示された安全上限は
    // Goal ターンにも適用され、汎用のセッションターン上限だけがランタイムによる Goal 継続ターンを除外する。
    // ユーザー起点の SIGINT と同じ abortController に結び付け、既存のキャンセル経路で中断を伝える。
    // 下の `routeAbort` が中断理由を解釈するので、ユーザーには汎用の「cancelled」ではなく
    // 「budget exceeded」が表示される。
    // 【補足】上限は壁時計時間（maxWallTimeSeconds）とツール呼び出し回数（maxToolCalls）。
    const budgetEnforcer = new RunBudgetEnforcer(
      {
        maxWallTimeSeconds: config.getMaxWallTimeSeconds(),
        maxToolCalls: config.getMaxToolCalls(),
      },
      abortController,
    );
    const stampBudgetAbort = () => {
      const exceeded = budgetEnforcer.getExceeded();
      if (!exceeded) return;
      endActiveInteraction('error', {
        errorMessage: exceeded.message,
        errorType: 'run_budget_exceeded',
      });
    };
    abortController.signal.addEventListener('abort', stampBudgetAbort, {
      once: true,
    });
    budgetEnforcer.start();

    /**
     * Called at every abort-detection site in place of
     * `handleCancellationError` directly. If a budget tripped, surface the
     * structured budget error (exit 55); otherwise fall through to the
     * SIGINT / user-cancel path (exit 130) so existing behavior is
     * preserved. Both branches call into `process.exit(...)` so the
     * `unreachable` throw is only present to keep the type-checker honest.
     *
     * 日本語
     * 中断を検知するすべての箇所で、`handleCancellationError` を直接呼ぶ代わりに呼ばれる。予算超過で
     * あれば構造化された予算エラー（終了コード 55）を出し、そうでなければ SIGINT / ユーザーキャンセルの
     * 経路（終了コード 130）に進んで既存の動作を保つ。どちらの分岐も `process.exit(...)` を呼ぶので、
     * 末尾の「到達不能」の throw は型チェッカーを満足させるためだけにある。
     *
     * 【補足】このコメントは下の routeAbort() の説明。abortExitCommitted は「中断による終了処理に入った」
     * ことを記録し、後続の後始末で二重に終了処理をしないためのフラグ。戻り値型 `Promise<never>` は
     * 「正常には返らない」ことを型で表す（Java には直接の対応がない）。
     */
    let abortExitCommitted = false;
    const markAbortExitCommitted = (): void => {
      abortExitCommitted = true;
    };
    const cancelWorkflowRuns = () =>
      cancelAndSettleWorkflowRuns(config.getWorkflowRunRegistry());
    const exitForSessionTurnLimit = async (): Promise<never> => {
      await failClosedActiveGoalTurn(
        'Headless Goal stopped after the session turn limit',
      );
      await cancelWorkflowRuns();
      await settleBeforeTerminalOutput();
      return handleMaxTurnsExceededError(config);
    };
    // 【補足】recoverable（回復可能）とは、予算超過ではなく TurnInterruptedError による中断で、
    // かつ呼び出し元がセッション継続を望む（recoverableCancellation）か Mod による中断の場合。
    // そのときはワークフロー実行を止めず、理由の例外をそのまま投げて呼び出し元（session.ts）に処理させる。
    const routeAbort = async (): Promise<never> => {
      const exceeded = budgetEnforcer.getExceeded();
      const reason: unknown = abortController.signal.reason;
      const recoverable =
        !exceeded &&
        reason instanceof TurnInterruptedError &&
        (options.recoverableCancellation === true ||
          reason instanceof ModTurnAbortedError);
      endActiveInteraction(exceeded ? 'error' : 'cancelled', {
        ...(exceeded
          ? {
              errorMessage: exceeded.message,
              errorType: 'run_budget_exceeded',
            }
          : {}),
      });
      await Promise.all([
        recoverable ? undefined : cancelWorkflowRuns(),
        failClosedActiveGoalTurn(
          exceeded?.message ?? 'Headless Goal execution was cancelled',
          exceeded
            ? goalPauseReasonForRunBudget(exceeded.kind)
            : GOAL_PAUSE_REASON_USER_INTERRUPT,
        ),
      ]);
      await settleBeforeTerminalOutput();
      if (exceeded) {
        await handleBudgetExceededError(
          config,
          exceeded,
          markAbortExitCommitted,
        );
        // Explicit unreachable — `handleBudgetExceededError` is `never`
        // in production (it calls `process.exit`). If a test stubs
        // `process.exit` or a future refactor makes the handler
        // resumable, this throw carries the original budget message
        // so the outer catch's `errorMessage` field stays actionable
        // (vs. a useless literal "unreachable").
        // 明示的な到達不能箇所。本番では `handleBudgetExceededError` は `never`（`process.exit` を呼ぶ）。
        // テストが `process.exit` をスタブ化した場合や、将来のリファクタでハンドラーが戻るように
        // なった場合でも、この throw は元の予算メッセージを運ぶので、外側の catch の `errorMessage`
        // が役に立つ内容のままになる（役に立たない "unreachable" という文字列ではなく）。
        throw new Error(exceeded.message);
      }
      if (recoverable) throw reason;
      await handleCancellationError(config, markAbortExitCommitted);
      throw new Error('Operation cancelled.');
    };

    // 【補足】メインターンの後に処理する「ローカルキュー」の 1 要素。バックグラウンドタスクの完了通知、
    // Monitor のイベント、cron の発火、Mod が投入したプロンプトなどがここに積まれ、セッションが
    // アイドルになったタイミングで 1 件ずつ LLM へのターンとして送られる（drain 処理）。
    // displayText は SDK / 利用者に見せる文面、modelText はモデルへ送る文面。
    interface LocalQueueItem {
      displayText: string;
      modelText: string;
      sendMessageType: SendMessageType;
      // A prompt a Mod submitted, which runs as a turn of its own.
      // Mod が投入したプロンプト。独立したターンとして実行される。
      modPrompt?: ModQueuedPrompt;
      todoWorkChainId?: string;
      monitorId?: string;
      workflowHandle?: WorkflowRunHandle;
      sdkNotification?: {
        task_id: string;
        tool_use_id?: string;
        status: BackgroundTaskStatus;
        usage?: {
          total_tokens: number;
          tool_uses: number;
          duration_ms: number;
        };
      };
    }
    const localQueue: LocalQueueItem[] = [];
    // The Mods' own prompts wait for the session to be idle, as the queue's
    // other items do.
    // Mod 自身のプロンプトも、キューの他の要素と同様にセッションがアイドルになるまで待つ。
    const pullModPrompts = () => {
      for (
        let prompt = modSession?.takeSubmittedPrompt();
        prompt;
        prompt = modSession?.takeSubmittedPrompt()
      )
        localQueue.push({
          displayText: prompt.text,
          modelText: frameModPrompt(prompt),
          sendMessageType: SendMessageType.UserQuery,
          modPrompt: prompt,
        });
    };
    // 【補足】sdkOnlyMonitorQueue: モデルには送らず SDK 利用者に通知だけするための Monitor イベントの待ち行列。
    // isCancelledMonitorEvent: 既にキャンセルされた Monitor の「running」イベントは古い情報なので捨てる判定。
    const sdkOnlyMonitorQueue: LocalQueueItem[] = [];
    const isCancelledMonitorEvent = (item: LocalQueueItem) =>
      Boolean(
        item.monitorId &&
          item.sdkNotification?.status === 'running' &&
          config.getMonitorRegistry().get(item.monitorId)?.status ===
            'cancelled',
      );
    const emitNotificationToSdk = (item: LocalQueueItem) => {
      if (item.sendMessageType !== SendMessageType.Notification) return;
      adapter.emitUserMessage([{ text: item.displayText }]);
      if (item.sdkNotification) {
        adapter.emitSystemMessage('task_notification', item.sdkNotification);
      }
    };
    // The client did not send a Mod's prompt, so it learns of it as it does of
    // a notification: the text as a user message, then who submitted it.
    // Mod のプロンプトはクライアントが送ったものではないので、通知と同じ方法で知らせる。
    // まず本文をユーザーメッセージとして、続いて誰が投入したかを system メッセージとして出す。
    const emitModPromptToSdk = (prompt: ModQueuedPrompt) => {
      adapter.emitUserMessage([{ text: prompt.text }]);
      adapter.emitSystemMessage('mod_prompt', { mod: prompt.plugin });
    };
    const flushQueuedNotificationsToSdk = (queue: LocalQueueItem[]) => {
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (!isCancelledMonitorEvent(item)) {
          emitNotificationToSdk(item);
        }
      }
    };
    // 【補足】finalizeOneShotMonitors: ワンショット実行の終了時に、残っている Monitor（バックグラウンドの監視処理）を
    // すべて中断し、以降の Monitor イベントをモデル向けキューに入れないようにして、溜まった通知を SDK にだけ流す。
    let captureMonitorTurnsInLocalQueue = true;
    let oneShotMonitorsFinalized = false;
    const finalizeOneShotMonitors = () => {
      if (
        options.captureMonitorNotifications === false ||
        oneShotMonitorsFinalized
      )
        return;
      oneShotMonitorsFinalized = true;
      captureMonitorTurnsInLocalQueue = false;
      config.getMonitorRegistry().abortAll();
      flushQueuedNotificationsToSdk(sdkOnlyMonitorQueue);
    };

    // EPIPE: don't process.exit here — that bypasses the caller's
    // runExitCleanup → flush() and drops queued JSONL writes. Destroy
    // stdout instead and let the natural return drive cleanup. (Aborting
    // is also wrong: the abort path runs handleCancellationError → exit
    // 130 and re-introduces the same bypass.)
    //
    // 日本語
    // EPIPE（パイプの読み手が先に閉じた。例: `qwen -p ... | head`）のとき、ここで process.exit しない。
    // それをすると呼び出し元の runExitCleanup → flush() を飛ばし、キュー済みの JSONL 書き込みが失われる。
    // 代わりに stdout を破棄し、自然な return で後始末を進めさせる（中断させるのも誤り。中断経路は
    // handleCancellationError → 終了コード 130 となり、同じ飛ばしを再び引き起こす）。
    let pipeBroken = false;
    let workflowApprovalChannelRegistered = false;
    const stdoutErrorHandler = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' && !pipeBroken) {
        pipeBroken = true;
        process.stdout.destroy();
      }
    };

    // Setup signal handlers for graceful shutdown
    // 穏やかな終了（graceful shutdown）のためのシグナルハンドラーを用意する
    // 【補足】SIGINT/SIGTERM を受けたら abortController を中断し、進行中の LLM 通信やツール実行を止める。
    const shutdownHandler = () => {
      debugLogger.debug('[runNonInteractive] Shutdown signal received');
      abortController.abort();
    };

    // ─── Teammate message queue ─────────────────────────
    // When teammates send messages to the leader, they
    // accumulate here and are drained into the LLM
    // conversation between turns.
    //
    // 日本語
    // ─── チームメイトのメッセージキュー ───
    // チームメイト（エージェントチーム機能で並行動作する他のエージェント）がリーダーにメッセージを送ると
    // ここに溜まり、ターンの合間に LLM の会話へ流し込まれる。
    const pendingTeammateMessages: string[] = [];
    // Track the manager we're currently bound to so we can
    // detach the leader callback and approval listener before
    // a new manager is installed (or in `finally`). Without
    // this, a reused stream-json session could leave callbacks
    // attached to a stale TeamManager.
    // 現在バインドしている TeamManager を記録しておき、新しいマネージャーが設定される前（または `finally`）に
    // リーダー用コールバックと承認リスナーを外せるようにする。これがないと、使い回される stream-json
    // セッションで古い TeamManager にコールバックが付いたままになり得る。
    // 【補足】`import('...').TeamManager` は型だけをその場で参照する書き方（import 文を書かずに型を使う）。
    let boundManager: import('@qwen-code/qwen-code-core').TeamManager | null =
      null;
    let approvalListener:
      | ((
          event: import('@qwen-code/qwen-code-core').TeammateApprovalRequestEvent,
        ) => void)
      | null = null;
    const detachFromManager = (
      m: import('@qwen-code/qwen-code-core').TeamManager,
    ) => {
      m.setLeaderMessageCallback(null);
      if (approvalListener) {
        m.getEventEmitter().off(
          TeamEventType.TEAMMATE_APPROVAL_REQUEST,
          approvalListener,
        );
        approvalListener = null;
      }
    };
    const onTeamManagerChangeHandler = (
      manager: import('@qwen-code/qwen-code-core').TeamManager | null,
    ) => {
      // Detach from the previous manager before rebinding.
      // 再バインドの前に以前のマネージャーから外す。
      if (boundManager && boundManager !== manager) {
        detachFromManager(boundManager);
      }
      boundManager = manager;
      if (manager) {
        manager.setLeaderMessageCallback((formatted) => {
          pendingTeammateMessages.push(formatted);
        });

        // Route teammate tool approvals through the session's
        // permission channel.
        // チームメイトのツール承認要求を、このセッションの権限チャネル経由で処理する。
        if (options.controlService) {
          // Stream-json mode: SDK handles approvals. Catch instead of
          // void: the handler's own error path re-issues a respond()
          // that can reject (teammate terminated mid-request), and a
          // voided rejection here is an unhandledRejection in an SDK
          // session — mirror the headless listeners below.
          // stream-json モード: 承認は SDK 側が処理する。void で投げっぱなしにせず catch する。
          // ハンドラー自身のエラー経路が respond() を再発行し、それが拒否され得る（要求の途中で
          // チームメイトが終了した場合）。ここで void にした拒否は SDK セッションでは
          // unhandledRejection になってしまうため、下のヘッドレス用リスナーと同じ扱いにする。
          approvalListener = (event) => {
            options
              .controlService!.permission.handleTeammateApproval(event)
              .catch((err) => {
                debugLogger.warn('Teammate approval handling failed:', err);
              });
          };
        } else {
          // Headless / non-stream-json mode: there is no UI to
          // surface a prompt, so the only safe options are
          // YOLO (auto-approve) or Cancel. Without this fallback
          // listener, the event has no subscriber and the teammate
          // hangs until its 600s stall timeout fires.
          // ヘッドレス / 非 stream-json モード: 確認を表示する UI がないので、安全な選択肢は
          // YOLO（自動承認）かキャンセルのみ。このフォールバックのリスナーがないとイベントの購読者が
          // おらず、チームメイトは 600 秒の停滞タイムアウトが発火するまで止まったままになる。
          // 【補足】YOLO でも hideAlwaysAllow が true の確認（明示的なホスト承認が必要なもの）は
          // 自動承認せずキャンセルする（requiresExplicitHostApproval）。
          approvalListener = (event) => {
            const mode = config.getApprovalMode();
            const confirmationDetails = event.confirmationDetails;
            const requiresExplicitHostApproval =
              confirmationDetails?.type !== 'plan' &&
              confirmationDetails !== undefined &&
              'hideAlwaysAllow' in confirmationDetails &&
              confirmationDetails.hideAlwaysAllow === true;
            if (mode === ApprovalMode.YOLO && !requiresExplicitHostApproval) {
              // `respond` may reject if the teammate terminates between the
              // approval request and our response — catch it so it doesn't
              // become an unhandledRejection that can crash the process.
              // 承認要求からこちらの応答までの間にチームメイトが終了すると `respond` は拒否され得る。
              // プロセスを落としかねない unhandledRejection にならないよう catch する。
              event
                .respond(ToolConfirmationOutcome.ProceedOnce)
                .catch((err) => {
                  debugLogger.warn(
                    'Teammate approval ProceedOnce failed:',
                    err,
                  );
                });
              return;
            }
            // Surface a clear reason on stderr — otherwise the
            // failure looks like the teammate gave up for no reason.
            // 明確な理由を stderr に出す。そうしないとチームメイトが理由もなく諦めたように見える。
            const reason = requiresExplicitHostApproval
              ? mode === ApprovalMode.YOLO
                ? `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": this request requires an explicit interactive approval surface and cannot be bypassed by YOLO mode.`
                : `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": this request requires an explicit interactive approval surface, which is unavailable in non-stream-json mode with the current approval mode (${mode}). Use --input-format stream-json --output-format stream-json to review it.`
              : `Auto-cancelling tool ${event.toolName} requested by teammate "${event.teammateName}": current approval mode (${mode}) cannot prompt in non-stream-json mode. Use --yolo or stream-json to allow teammate tool calls.`;
            process.stderr.write(`[team] ${reason}\n`);
            // Also surface to the leader's LLM, otherwise it just
            // sees the teammate fail without any signal that an
            // approval was needed and the host couldn't prompt.
            // リーダーの LLM にも知らせる。そうしないと LLM からは、承認が必要だったのにホストが
            // 確認を出せなかったという手がかりもなく、チームメイトが失敗したようにしか見えない。
            pendingTeammateMessages.push(
              `<team_notice>\n${reason}\n</team_notice>`,
            );
            event
              .respond(ToolConfirmationOutcome.Cancel, {
                cancelMessage: reason,
              })
              .catch((err) => {
                debugLogger.warn('Teammate approval Cancel failed:', err);
              });
          };
        }
        manager
          .getEventEmitter()
          .on(TeamEventType.TEAMMATE_APPROVAL_REQUEST, approvalListener);
      }
    };

    // First-turn SendMessageType override for continuation turns; null means
    // the regular options.sendMessageType / UserQuery selection applies.
    // 継続（continueInterrupted）ターンで最初の送信だけに使う SendMessageType の上書き。
    // null なら通常どおり options.sendMessageType / UserQuery の選択が適用される。
    let continueSendType: SendMessageType | null = null;

    try {
      process.stdout.on('error', stdoutErrorHandler);

      process.on('SIGINT', shutdownHandler);
      process.on('SIGTERM', shutdownHandler);

      try {
        await modSession?.initialize(abortController.signal);
      } catch (error) {
        adapter.emitMessage(
          await buildSystemMessage(config, sessionId, permissionMode, settings),
        );
        modSession?.flushLogs();
        throw error;
      }

      if (options.controlService) {
        config
          .getWorkflowRunRegistry()
          .setApprovalRequestCallback((entry, approval, rawArgs, signal) =>
            options.controlService!.permission.handleWorkflowApproval(
              entry.runId,
              approval,
              rawArgs,
              signal,
            ),
          );
        workflowApprovalChannelRegistered = true;
      }

      config.onTeamManagerChange(onTeamManagerChangeHandler);

      // Handle the case where a manager already exists (e.g.,
      // a follow-up turn in a stream-json session that created
      // a team on a previous turn).
      // マネージャーが既に存在する場合を扱う（例: 前のターンでチームを作った stream-json セッションの
      // 後続ターン）。
      const existingManager = config.getTeamManager();
      if (existingManager) {
        onTeamManagerChangeHandler(existingManager);
      }

      // Emit systemMessage first (always the first message in JSON mode)
      // まず systemMessage を出力する（JSON モードでは常に最初のメッセージ）
      const systemMessage = await buildSystemMessage(
        config,
        sessionId,
        permissionMode,
        settings,
        modSession,
      );
      adapter.emitMessage(systemMessage);
      modSession?.flushLogs();

      // 【補足】再開（resume）したセッションなら、一時停止中のバックグラウンドエージェントを
      // 1 セッションにつき 1 回だけ読み込み直す（restoredBackgroundAgentSessions で重複を防ぐ）。
      const resumedSessionData = config.getResumedSessionData();
      if (resumedSessionData) {
        const restoredSessions =
          restoredBackgroundAgentSessions.get(config) ?? new Set<string>();
        if (!restoredSessions.has(sessionId)) {
          await config.loadPausedBackgroundAgents(sessionId);
          restoredSessions.add(sessionId);
          restoredBackgroundAgentSessions.set(config, restoredSessions);
        }
      }

      // 【補足】initialPartList は最初に LLM へ送るメッセージのパーツ（null なら input から後で組み立てる）。
      // submittedPrompt は SDK メッセージのテキストブロックを連結した、ユーザーが送った文面。
      let initialPartList: PartListUnion | null = extractPartsFromUserMessage(
        options.userMessage,
      );
      const userMessageContent = options.userMessage?.message.content;
      let submittedPrompt =
        typeof userMessageContent === 'string'
          ? userMessageContent
          : Array.isArray(userMessageContent)
            ? userMessageContent
                .filter((block) => block.type === 'text')
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join(' ')
            : input;
      // Per-turn model override captured from an inline `/model <id> <prompt>`
      // slash command; seeds the loop-scoped `modelOverride` below so the
      // submitted prompt runs on the chosen model without a session switch.
      // インラインの `/model <id> <prompt>` スラッシュコマンドから取得した、ターン単位のモデル上書き。
      // 下のループスコープの `modelOverride` の初期値となり、セッションのモデルを切り替えずに
      // 送信したプロンプトだけを選んだモデルで実行する。
      let inlineModelOverride: string | undefined;
      let promptAdmission: UserPromptAdmission | undefined;
      // The prompt as the Mods' prompt.submit hooks passed it on, the text
      // they rewrote it to, and the context they attached for the model.
      // Mod の prompt.submit フックが受け渡した後のプロンプト、フックが書き換えた後のテキスト、
      // およびフックがモデル向けに添付したコンテキスト。
      let prompt = input;
      let rewrittenText: string | undefined;
      let promptContext: string[] | undefined;
      // A slash command answered with a message while a Mod's prompt waits:
      // the run starts no turn of its own and goes on to run that prompt.
      // Mod のプロンプトが待っている間にスラッシュコマンドがメッセージで応答した場合: この実行は
      // 自分自身のターンを開始せず、そのまま待っているプロンプトの実行に進む。
      let commandReplied = false;
      // The worktree notice a command's reply could not carry; the first
      // request the run sends takes it instead.
      // コマンドの応答に載せられなかったワークツリーの通知。この実行が最初に送るリクエストに代わりに載せる。
      let deferredReminder: string | undefined;

      if (options.continueInterrupted) {
        // Read the full history, not a bounded tail: the Retry send path in
        // client.ts strips the ENTIRE trailing user run, so detection must
        // re-submit exactly that run or the oldest orphans get dropped. This
        // runs once per (rare) continue request, so the full clone is fine.
        // 範囲を限った末尾ではなく履歴全体を読む。client.ts の Retry 送信経路は末尾に連続する
        // ユーザーエントリ全体を取り除くので、検出側もちょうどその連続分を再送しなければ、
        // 最も古い取り残しエントリが失われる。（まれな）continue 要求ごとに 1 回しか実行されないので、
        // 全体を複製しても問題ない。
        // 【補足】手順: (1) 履歴から復旧計画（recoveryPlan）を作る → (2) 継続すべきものがなければ
        // 「No interrupted turn to continue.」を出して 0 で終了 → (3) あればそのパーツを最初の送信内容にし、
        // 種類に応じて Retry か ToolResult として送る → (4) 必要ならシステムリマインダーを
        // functionResponse の後ろに挿入する。
        const history = llmClient.getChat().getHistory();
        const cancellation = getLastApiPromptCancellation(
          llmClient.getChat().getHistoryShallow(),
          await config.getChatRecordingService()!.readActiveTranscriptChain(),
        );
        const recoveryPlan = buildSessionRecoveryPlanFromApiHistory({
          sessionId,
          apiHistory: cancellation ? [] : history,
          completedToolCallIds: llmClient.getChat().getCompletedToolCallIds?.(),
        });
        debugLogger.info('[runNonInteractive] continueInterrupted recovery', {
          kind: recoveryPlan.kind,
          repairs: recoveryPlan.repairs,
          hasContinuation: recoveryPlan.continuation !== undefined,
        });
        if (!recoveryPlan.continuation) {
          await emitNonInteractiveFinalMessage({
            message: 'No interrupted turn to continue.',
            isError: false,
            adapter,
            config,
            startTimeMs: startTime,
            beforeEmit: settleBeforeTerminalOutput,
          });
          return 0;
        }

        initialPartList = recoveryPlan.continuation.parts;
        if (recoveryPlan.continuation.mode === 'retry_user_parts') {
          continueSendType = SendMessageType.Retry;
        } else {
          continueSendType = SendMessageType.ToolResult;
        }

        const reminderParts = buildInitialSystemReminders(config);
        if (reminderParts.length > 0 && initialPartList) {
          const continuationParts = normalizePartList(initialPartList);
          const hasSystemReminderPart = continuationParts.some(
            isWrappedSystemReminderPart,
          );
          if (!hasSystemReminderPart) {
            initialPartList = insertAfterFunctionResponses(
              continuationParts,
              reminderParts,
            );
          }
        }
      }

      if (!initialPartList) {
        // The person's own message, a slash command too, lets the Mods'
        // prompts start turns again.
        // 本人のメッセージ（スラッシュコマンドも含む）があれば、Mod のプロンプトが再びターンを開始できるようになる。
        if (
          !options.fromTool &&
          (options.sendMessageType ?? SendMessageType.UserQuery) ===
            SendMessageType.UserQuery
        )
          modSession?.notePersonPrompt();
        let slashHandled = false;
        // 【補足】入力が `/` で始まるスラッシュコマンド（`//` や `/*` で始まるものは除く）なら nonInteractiveCliCommands.ts の
        // handleSlashCommand() で処理する。最後の引数は「プロンプトの受理判定（admitUserPrompt）」を行う
        // コールバックで、ユーザーが直接入力した UserQuery のときだけ渡す。結果の type
        // （submit_prompt / goal_control / message など）ごとに下の switch で分岐する。
        if (isSlashCommand(input)) {
          const slashCommandResult = await handleSlashCommand(
            input,
            abortController,
            config,
            settings,
            undefined,
            undefined,
            modSession,
            !options.fromTool &&
              (options.sendMessageType ?? SendMessageType.UserQuery) ===
                SendMessageType.UserQuery
              ? async () => {
                  if (abortController.signal.aborted) await routeAbort();
                  promptAdmission = await llmClient.admitUserPrompt(
                    input,
                    prompt_id,
                  );
                  if (abortController.signal.aborted) await routeAbort();
                  return !promptAdmission.blocked;
                }
              : undefined,
          );
          await modSession?.syncSession(
            slashCommandResult.resolvedCommand?.name === 'clear'
              ? 'clear'
              : 'resume',
          );
          switch (slashCommandResult.type) {
            case 'submit_prompt':
              // A slash command can replace the prompt entirely; fall back to @-command processing otherwise.
              // スラッシュコマンドはプロンプトを丸ごと置き換えられる。そうでなければ @ コマンド処理にフォールバックする。
              initialPartList = slashCommandResult.content;
              // Stacked-skill overflow is a warning: the prompt still runs, so
              // the run keeps its exit code and stderr carries the notice.
              // 積み重ねた skill の上限超過は警告扱い。プロンプトは実行されるので終了コードは変えず、
              // 通知は stderr に出す。
              if (slashCommandResult.stackedSkillOverflow) {
                process.stderr.write(
                  `${slashCommandResult.stackedSkillOverflow}\n`,
                );
              }
              // Re-validate provider identity rather than trust the producer:
              // any slash command can set `modelOverride`, so the consumer
              // enforces that it names a model on the active provider before
              // redirecting API calls to it.
              // 生成側を信用せず、プロバイダーの同一性を再検証する。どのスラッシュコマンドでも
              // `modelOverride` を設定できるので、消費側（ここ）で API 呼び出しを向け直す前に、
              // それが現在有効なプロバイダー上のモデルを指していることを強制する。
              if (
                slashCommandResult.modelOverride !== undefined &&
                isInlineModelOverrideAllowed(
                  config,
                  slashCommandResult.modelOverride,
                )
              ) {
                inlineModelOverride = slashCommandResult.modelOverride;
                debugLogger.debug(
                  `[runNonInteractive] inline model override captured: ${inlineModelOverride}`,
                );
              } else if (slashCommandResult.modelOverride !== undefined) {
                debugLogger.warn(
                  `[runNonInteractive] ignoring model override '${slashCommandResult.modelOverride}': not a model on the active provider`,
                );
              }
              slashHandled = true;
              break;
            case 'goal_control': {
              const { snapshot } = slashCommandResult.response;
              const shouldRunGoalWorker =
                snapshot.goal?.status === 'active' &&
                (slashCommandResult.operation.kind === 'set' ||
                  slashCommandResult.operation.kind === 'edit' ||
                  slashCommandResult.operation.kind === 'resume');
              try {
                observeGoalRuntime(await config.getGoalRuntimeReady());
              } catch (error) {
                // `goalCommand` already degrades a persistence-unavailable
                // `status`/`clear` into a successful empty snapshot; asking
                // for the very runtime that just failed must not turn that
                // answer back into an exit-1 crash. Only a snapshot that
                // still needs a worker genuinely requires the runtime.
                // `goalCommand` は永続化が使えないときの `status`/`clear` を、成功した空のスナップショットに
                // 格下げ済み。直前に失敗したランタイムをここで要求して、その応答を終了コード 1 のクラッシュに
                // 戻してはならない。ワーカー（Goal の継続実行）がまだ必要なスナップショットだけが
                // 本当にランタイムを必要とする。
                if (
                  shouldRunGoalWorker ||
                  !(error instanceof GoalPersistenceUnavailableError)
                ) {
                  throw error;
                }
                debugLogger.debug(
                  '[runNonInteractive] canonical Goal runtime unavailable; answering goal_control from the degraded snapshot',
                );
              }
              emitGoalSnapshot(snapshot);

              const message = formatGoalState(
                snapshot,
                slashCommandResult.operation.kind,
              );
              if (!shouldRunGoalWorker) {
                await emitNonInteractiveFinalMessage({
                  message,
                  isError: false,
                  adapter,
                  config,
                  startTimeMs: startTime,
                  beforeEmit: settleBeforeTerminalOutput,
                });
                return 0;
              }

              if (outputFormat === OutputFormat.TEXT) {
                process.stdout.write(`${message}\n`);
              }
              bindGoalHost();
              activeGoalTurn = queuedGoalTurns.shift();
              if (!activeGoalTurn) {
                throw new FatalInputError(
                  'The Goal runtime did not schedule a continuation.',
                );
              }
              markGoalTurnDelivered(activeGoalTurn);
              initialPartList = buildGoalContinuationParts(
                activeGoalTurn,
                config.getToolRegistry?.(),
              );
              slashHandled = true;
              break;
            }
            case 'message': {
              // A Mod command that submitted a prompt hands the work on to
              // the model: its reply is shown, and the prompt's turn starts
              // once the run is idle, as after a turn.
              // プロンプトを投入した Mod コマンドは作業をモデルに引き渡す。その応答は表示され、
              // 投入されたプロンプトのターンは、通常のターン後と同様に実行がアイドルになった時点で始まる。
              if (
                slashCommandResult.messageType !== 'error' &&
                modSession?.hasSubmittedPrompts
              ) {
                // Text output prints only the run's last answer, which is
                // the Mod turn's, so the reply is written as it comes.
                // テキスト出力は実行の最後の回答（＝Mod ターンの回答）しか表示しないので、
                // この応答は届いた時点でそのまま書き出す。
                if (outputFormat === OutputFormat.TEXT)
                  process.stdout.write(`${slashCommandResult.content}\n`);
                else
                  emitNonInteractiveAssistantText(
                    adapter,
                    slashCommandResult.content,
                  );
                commandReplied = true;
                slashHandled = true;
                break;
              }
              // systemMessage already emitted above
              // systemMessage は上で出力済み
              await emitNonInteractiveFinalMessage({
                message: slashCommandResult.content,
                isError: slashCommandResult.messageType === 'error',
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return slashCommandResult.messageType === 'error' ? 1 : 0;
            }
            case 'stream_messages':
              throw new FatalInputError(
                'Stream messages mode is not supported in non-interactive CLI',
              );
            case 'unsupported': {
              await emitNonInteractiveFinalMessage({
                message: slashCommandResult.reason,
                isError: true,
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return 1;
            }
            case 'no_command':
              break;
            default: {
              // 【補足】網羅性チェック（exhaustiveness check）。すべての type を case で処理していれば
              // ここでの型は never になる。新しい type が追加されて処理漏れがあるとコンパイルエラーになる。
              const _exhaustive: never = slashCommandResult;
              throw new FatalInputError(
                `Unhandled slash command result type: ${(_exhaustive as { type: string }).type}`,
              );
            }
          }
        }

        if (!slashHandled) {
          // The hooks hear what was typed, not the serialized blocks.
          // フックが受け取るのは入力されたテキストであり、シリアライズされたブロックではない。
          // 【補足】以下の流れ: (1) Mod の prompt.submit フックにテキストを渡す → drop されたらエラーで終了、
          // 書き換えられたら prompt を差し替える → (2) handleAtCommand() で `@ファイル` 参照を展開して
          // initialPartList を作る。
          const heard = options.promptParts?.text ?? input;
          if (
            modSession &&
            !options.fromTool &&
            heard.trim() &&
            (options.sendMessageType ?? SendMessageType.UserQuery) ===
              SendMessageType.UserQuery
          ) {
            let submitted: Awaited<ReturnType<ModSession['submitPrompt']>>;
            try {
              submitted = await modSession.submitPrompt(
                heard,
                abortController.signal,
              );
            } catch (error) {
              if (abortController.signal.aborted) await routeAbort();
              throw error;
            }
            if ('drop' in submitted) {
              await emitNonInteractiveFinalMessage({
                message: submitted.drop,
                isError: true,
                adapter,
                config,
                startTimeMs: startTime,
                beforeEmit: settleBeforeTerminalOutput,
              });
              return 1;
            }
            if (submitted.text !== heard) {
              rewrittenText = submitted.text;
              prompt = options.promptParts
                ? [rewrittenText, ...options.promptParts.blocks].join('\n')
                : rewrittenText;
              // The transcript keeps the same shape it has without a
              // rewrite: a message's other blocks stay after its text.
              // 記録（transcript）は書き換えがない場合と同じ形を保つ。メッセージのその他のブロックは
              // テキストの後ろに置かれたままになる。
              submittedPrompt = prompt;
            }
            promptContext = submitted.context;
          }
          const { processedQuery, shouldProceed } = await handleAtCommand({
            query: prompt,
            config,
            onDebugMessage: () => {},
            messageId: Date.now(),
            signal: abortController.signal,
          });

          if (!shouldProceed || !processedQuery) {
            // An error occurred during @include processing (e.g., file not found).
            // The error message is already logged by handleAtCommand.
            // @include の処理中にエラーが発生した（例: ファイルが見つからない）。
            // エラーメッセージは handleAtCommand が既にログ出力している。
            throw new FatalInputError(
              'Exiting due to an error processing the @ command.',
            );
          }
          initialPartList = processedQuery as PartListUnion;
        }
      }

      if (!initialPartList) {
        initialPartList = [{ text: prompt }];
      }

      // Inject a worktree context notice into the model's first prompt.
      // Two sources: the `--worktree` startup flag (set by llm.tsx
      // before loadCliConfig) takes precedence over the Phase C resume
      // restore. TUI does this via historyManager.addItem(INFO); here in
      // headless we prepend a `<system-reminder>` block since there is
      // no UI history to write into.
      // モデルへの最初のプロンプトにワークツリーのコンテキスト通知を挿入する。
      // 通知の出所は 2 つあり、`--worktree` 起動フラグ（llm.tsx が loadCliConfig の前に設定）の方が、
      // Phase C の再開時復元（resume restore）より優先される。TUI は historyManager.addItem(INFO) で
      // これを行うが、ヘッドレスには書き込む UI 履歴がないので、先頭に `<system-reminder>` ブロックを付ける。
      const withReminder = (
        existing: PartListUnion,
        text: string,
      ): PartListUnion => {
        const reminderPart: Part = {
          text: `<system-reminder>\n${text}\n</system-reminder>\n\n`,
        };
        return Array.isArray(existing)
          ? [reminderPart, ...existing]
          : [reminderPart, existing];
      };

      // Continuation turns must not prepend reminder text: a ToolResult
      // payload's functionResponse parts have to stay at the HEAD of the
      // user message or Anthropic-compatible backends reject the pairing.
      // A command's reply sends the model nothing, so its notice waits for
      // the first request the run sends.
      // 継続ターンにはリマインダーのテキストを先頭に付けてはならない。ToolResult のペイロードの
      // functionResponse パーツはユーザーメッセージの先頭（HEAD）に置かれていないと、Anthropic 互換の
      // バックエンドが呼び出しと応答の対応付けを拒否する。コマンドの応答はモデルに何も送らないので、
      // その通知は実行が最初に送るリクエストまで待つ。
      // 【補足】継続ターンの除外は remind() 自体ではなく、下の startupNotice / resumedSessionData 側の
      // `options.continueInterrupted` 判定で行っている。
      const remind = (text: string) => {
        if (commandReplied) deferredReminder = text;
        else initialPartList = withReminder(initialPartList ?? [], text);
      };
      const startupNotice = options.continueInterrupted
        ? null
        : config.consumePendingStartupWorktreeNotice();
      if (startupNotice) {
        remind(startupNotice);
        adapter.emitSystemMessage('worktree_started', {
          notice: startupNotice,
        });
      } else if (!options.continueInterrupted && resumedSessionData) {
        try {
          const sessionPath = config
            .getSessionService()
            .getWorktreeSessionPath(sessionId);
          const restored = await restoreWorktreeContext(
            sessionPath,
            (error) => {
              debugLogger.warn('worktree restore warning:', error);
              if (
                error instanceof Error &&
                error.name === 'WorktreeRestoreRefusedError'
              ) {
                process.stderr.write(`⚠ ${error.message}\n`);
              }
            },
            sessionId,
            config.getWorktreeRoot?.(),
          );
          if (restored.contextMessage) {
            remind(restored.contextMessage);
            // Surface the notice in the JSON stream so SDK consumers
            // can react to it (logging, UI hints, etc.).
            // SDK 利用者が反応できる（ログ出力や UI のヒントなど）よう、JSON ストリームにも通知を出す。
            adapter.emitSystemMessage('worktree_restored', {
              slug: restored.session?.slug,
              path: restored.session?.worktreePath,
              branch: restored.session?.worktreeBranch,
            });
          }
        } catch (error) {
          debugLogger.warn(`worktree restore failed (non-fatal):`, error);
        }
      }

      const recoveredAgentsNotice =
        resumedSessionData &&
        !options.continueInterrupted &&
        !isSlashCommand(input)
          ? config.consumePendingRecoveredAgentsNotice()
          : null;
      if (recoveredAgentsNotice) {
        initialPartList = withReminder(initialPartList, recoveredAgentsNotice);
      }

      // 【補足】vision bridge（画像の橋渡し）: 現在のモデルが画像入力に対応しておらず、代わりに使える
      // 画像対応モデルが設定されている場合（shouldRunVisionBridge、core の
      // services/visionBridge/vision-bridge-service.ts）の処理。
      //   - 画像対応モデルがエージェント実行可能（agentCapable）なら、このターン全体をそのモデルで実行する
      //     （fullTurnModelOverride）。
      //   - そうでなければ runVisionBridge() で画像を別モデルに渡してテキストに置き換え、失敗時は画像を外して続行する。
      let initialParts = normalizePartList(initialPartList);
      let fullTurnModelOverride: string | undefined;
      let fullTurnRuntimeView: RuntimeContentGeneratorView | undefined;
      const emitVisionNotice = (subtype: string, notice: string) => {
        if (outputFormat === OutputFormat.TEXT) {
          process.stderr.write(`${notice}\n`);
        } else {
          adapter.emitSystemMessage(subtype, { notice });
        }
      };
      if (
        inlineModelOverride === undefined &&
        shouldRunVisionBridge(config) &&
        hasImageParts(initialParts)
      ) {
        const fullTurnModel = config.getDefaultVisionBridgeModel();
        if (fullTurnModel?.agentCapable) {
          const fullTurnParts = initialParts.map((part) =>
            clampInlineMediaPart(part),
          );
          initialParts = fullTurnParts;
          if (hasImageParts(fullTurnParts)) {
            fullTurnModelOverride =
              getFullTurnVisionModelSelector(fullTurnModel);
            fullTurnRuntimeView = await config
              .getBaseLlmClient()
              .resolveForModel(fullTurnModelOverride.slice(0, -1), {
                failClosed: true,
              });
            emitVisionNotice(
              'vision_routing',
              formatFullTurnVisionNotice(fullTurnModel),
            );
          }
        } else {
          try {
            const bridgeResult = await runVisionBridge({
              config,
              parts: initialParts,
              signal: abortController.signal,
            });
            if (
              bridgeResult.status !== 'skipped' ||
              bridgeResult.egressOccurred
            ) {
              emitVisionNotice(
                'vision_bridge',
                formatVisionBridgeNotice(bridgeResult),
              );
            }
            initialParts =
              bridgeResult.applied && bridgeResult.parts != null
                ? normalizePartList(bridgeResult.parts)
                : splitImageParts(initialParts).nonImageParts;
          } catch (error) {
            debugLogger.debug(
              `vision bridge: failed before replacement; falling back to text-only parts error=${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            emitVisionNotice(
              'vision_bridge_failed',
              'Vision bridge failed; proceeding without the image(s).',
            );
            initialParts = splitImageParts(initialParts).nonImageParts;
          }
        }
      }
      const initialSendType =
        continueSendType ??
        options.sendMessageType ??
        SendMessageType.UserQuery;
      // 【補足】Goal が active な状態でユーザーが通常のプロンプトを送った場合、そのターンも Goal ターンとして
      // 扱うため、claimUserGoalTurn() で実行許可を取り activeGoalTurn（origin: 'user'）を作る。
      // Goal の永続化が使えない（GoalPersistenceUnavailableError）場合は Goal なしで続行する。
      if (
        !activeGoalTurn &&
        !commandReplied &&
        initialSendType === SendMessageType.UserQuery
      ) {
        try {
          const runtime = await config.getGoalRuntimeReady();
          observeGoalRuntime(runtime);
          if (runtime.getSnapshot().goal?.status === 'active') {
            const permit = await claimUserGoalTurn(
              runtime,
              prompt_id,
              abortController.signal,
            );
            if (abortController.signal.aborted) {
              await routeAbort();
            }
            if (permit) {
              const goal = runtime.getSnapshot().goal;
              if (!goal) {
                throw new Error('Goal turn admission lost its active Goal');
              }
              const verifierFeedback = runtime.getVerifierFeedback(permit);
              activeGoalTurn = {
                permit,
                turnKey: prompt_id,
                controller: new AbortController(),
                origin: 'user',
                continuationContext: goal.objective,
                ...(verifierFeedback ? { verifierFeedback } : {}),
              };
              bindGoalHost();
            }
          }
        } catch (error) {
          if (!(error instanceof GoalPersistenceUnavailableError)) {
            throw error;
          }
        }
      }
      let currentMessages: Content[] = [{ role: 'user', parts: initialParts }];

      // Register the callback early so background agents launched during the main
      // tool-call chain can push completions onto the queue.
      // メインのツール呼び出しチェーン中に起動されたバックグラウンドエージェントが完了通知をキューに
      // 積めるよう、コールバックを早めに登録しておく。
      // 【補足】完了通知は localQueue に Notification 種別で積まれ、メインターン終了後の drain 処理で
      // モデルへの新しいターンとして送られる。sdkNotification は SDK 向けの task_notification の中身。
      const registry = config.getBackgroundTaskRegistry();
      registry.setNotificationCallback((displayText, modelText, meta) => {
        localQueue.push({
          displayText,
          modelText,
          sendMessageType: SendMessageType.Notification,
          todoWorkChainId: meta.todoWorkChainId,
          sdkNotification: {
            task_id: meta.agentId,
            tool_use_id: meta.toolUseId,
            status: meta.status,
            usage: meta.stats
              ? {
                  total_tokens: meta.stats.totalTokens,
                  tool_uses: meta.stats.toolUses,
                  duration_ms: meta.stats.durationMs,
                }
              : undefined,
          },
        });
      });

      registry.setRegisterCallback((entry) => {
        adapter.emitSystemMessage('task_started', {
          task_id: entry.agentId,
          tool_use_id: entry.toolUseId,
          description: entry.description,
          subagent_type: entry.subagentType,
        });
      });

      const workflowRegistry = config.getWorkflowRunRegistry();
      workflowRegistry.setCompletionCallback((displayText, modelText, meta) => {
        localQueue.push({
          displayText,
          modelText,
          sendMessageType: SendMessageType.Notification,
          todoWorkChainId: meta.todoWorkChainId,
          workflowHandle: workflowRegistry.getHandle(meta.runId),
        });
      });
      // The model may act on a resume hint immediately. Wait for that runner
      // to release the ID, while still letting other prompts run.
      // モデルは再開のヒント（resume hint）にすぐ反応する可能性がある。そのランナーが ID を解放するまで
      // 待つが、その間も他のプロンプトは実行させる。
      // 【補足】ワークフローの完了通知は、同じ runId のハンドルがまだレジストリに登録されている間は
      // モデルに渡さない（isReadyForModel が false）。
      const isReadyForModel = ({ workflowHandle }: LocalQueueItem): boolean =>
        !workflowHandle ||
        workflowRegistry.getHandle(workflowHandle.runId) !== workflowHandle;

      const monitorRegistry = config.getMonitorRegistry();
      if (options.captureMonitorNotifications !== false) {
        // One-shot headless runs capture monitor notifications locally so any
        // events already emitted before exit can be surfaced to the SDK/model.
        // Persistent stream-json sessions own this callback at the Session
        // layer instead, so future monitor events can continue after the
        // originating turn has already completed.
        // ワンショットのヘッドレス実行では Monitor の通知をローカルに捕捉し、終了前に既に発生した
        // イベントを SDK / モデルに伝えられるようにする。永続的な stream-json セッションでは代わりに
        // Session 層（nonInteractive/session.ts）がこのコールバックを所有するので、元のターンが完了した後も
        // 以降の Monitor イベントを受け続けられる。
        monitorRegistry.setNotificationCallback(
          (displayText, modelText, meta) => {
            if (
              meta.status === 'running' &&
              typeof monitorRegistry.get === 'function'
            ) {
              const entry = monitorRegistry.get(meta.monitorId);
              if (!entry || entry.status !== 'running') return;
            }

            const queueItem = {
              displayText,
              modelText,
              sendMessageType: SendMessageType.Notification,
              todoWorkChainId: meta.todoWorkChainId,
              monitorId: meta.monitorId,
              sdkNotification: {
                task_id: meta.monitorId,
                tool_use_id: meta.toolUseId,
                status: meta.status,
              },
            };

            if (captureMonitorTurnsInLocalQueue) {
              localQueue.push(queueItem);
            } else {
              sdkOnlyMonitorQueue.push(queueItem);
              flushQueuedNotificationsToSdk(sdkOnlyMonitorQueue);
            }
          },
        );
      }

      if (options.captureMonitorRegistrations !== false) {
        monitorRegistry.setRegisterCallback((entry) => {
          adapter.emitSystemMessage('task_started', {
            task_id: entry.monitorId,
            tool_use_id: entry.toolUseId,
            description: entry.description,
          });
        });
      }

      let isFirstTurn = true;
      let isFirstGoalSegment = activeGoalTurn !== undefined;
      let hasUnsentToolResponse = false;
      let modelOverride: string | undefined =
        inlineModelOverride ?? fullTurnModelOverride;
      // An explicit inline `/model <id> <prompt>` override wins for the whole
      // turn: while active, skill-tool `modelOverride` writes (including the
      // undefined-clears case) are skipped so they cannot silently revert the
      // submitted prompt to the session model mid-turn. Unlike useLlmStream's
      // ref-based `applyModelOverride`/`clearModelOverride` helpers, this is a
      // run-scoped const — non-interactive mode is single-turn, so there is no
      // retry-clearing or skill-tool takeover to guard against, just the
      // within-turn precedence above.
      // 明示的なインラインの `/model <id> <prompt>` 上書きはターン全体で優先される。有効な間は skill ツールに
      // よる `modelOverride` の書き込み（undefined によるクリアも含む）をスキップし、ターンの途中で送信した
      // プロンプトが黙ってセッションのモデルに戻されないようにする。useLlmStream の ref ベースの
      // `applyModelOverride`/`clearModelOverride` ヘルパーとは異なり、これは実行スコープの const である。
      // 非対話モードは単一ターンなので、リトライ時のクリアや skill ツールによる乗っ取りを防ぐ必要はなく、
      // 上で述べたターン内の優先順位だけを守ればよい。
      const inlineModelOverrideActive = inlineModelOverride !== undefined;
      const fullTurnModelOverrideActive = fullTurnModelOverride !== undefined;
      if (inlineModelOverrideActive) {
        debugLogger.debug(
          `[runNonInteractive] inline model override active for turn: ${inlineModelOverride}`,
        );
      }
      // Session-scoped because the synthetic `structured_output` tool can
      // be invoked from EITHER the main assistant-turn loop or from a
      // drain-turn (queued notification / cron prompt); whichever fires
      // first wins, and both paths need to surface the same structured
      // result envelope.
      // セッションスコープにしているのは、合成ツール `structured_output` がメインのアシスタントターンの
      // ループからも、drain ターン（キューされた通知 / cron プロンプト）からも呼ばれ得るため。
      // 先に発火した方が採用され、どちらの経路も同じ構造化 result エンベロープを出す必要がある。
      // 【補足】`--json-schema` 指定時、モデルは structured_output ツールで JSON を提出し、その値がここに入る。
      let structuredSubmission: unknown = undefined;
      // Captures the first ~200 chars of model-emitted plain text across
      // turns. Used only to enrich the --json-schema "produced plain
      // text" error: the user/operator gets a hint of what the model
      // actually said instead of a static, context-free message.
      // ターンをまたいで、モデルが出力したプレーンテキストの先頭約 200 文字を記録する。
      // --json-schema の「プレーンテキストを出力した」エラーを補強するためだけに使い、ユーザー / 運用者は
      // 文脈のない固定メッセージではなく、モデルが実際に何を言ったかの手がかりを得られる。
      let plainTextPreview = '';
      const PLAIN_TEXT_PREVIEW_LIMIT = 200;
      let loopDetected = false;
      let loopDetectedMessage = formatLoopDetectedMessage(undefined);

      // Shared terminal block for the structured-output success
      // contract. Both the main-turn loop and the drain-turn post-loop
      // previously reproduced this block verbatim
      // (`registry.abortAll()` → bounded holdback for in-flight
      // background-task `task_notification` events → flush localQueue →
      // finalize one-shot monitors → `adapter.emitResult` → return 0).
      // `finalizeOneShotMonitors` is idempotent (the
      // `oneShotMonitorsFinalized` guard makes the second call a
      // no-op), so unconditional invocation is safe even when the drain
      // path already finalized monitors before reaching here.
      // 構造化出力の成功契約のための共通の終端処理。以前はメインターンのループと drain ターン後の処理の
      // 両方がこのブロックをそのまま複製していた（`registry.abortAll()` → 実行中のバックグラウンドタスクの
      // `task_notification` イベントを上限付きで待つ → localQueue を flush → ワンショットの Monitor を
      // 確定 → `adapter.emitResult` → 0 を返す）。`finalizeOneShotMonitors` は冪等
      // （`oneShotMonitorsFinalized` ガードで 2 回目の呼び出しは何もしない）なので、drain 経路がここに
      // 来る前に Monitor を確定済みでも無条件に呼んで安全である。
      const emitStructuredSuccess = async (): Promise<0> => {
        await modTurn?.complete();
        const owner = captureActiveInteractionOwner();
        if (
          owner &&
          getActiveInteractionSpan(activeInteractionPromptId) === owner
        ) {
          let responseText: string | undefined;
          try {
            responseText = JSON.stringify(structuredSubmission);
          } catch {
            responseText = undefined;
          }
          if (responseText !== undefined) {
            addAgentOutputMessageAttributes(
              config,
              owner,
              responseText,
              'tool_call',
            );
          }
          endActiveInteraction('ok');
        }
        await failClosedActiveGoalTurn(
          'Headless Goal ended with structured output',
          GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
        );
        registry.abortAll();
        await cancelWorkflowRuns();
        // `abortAll()` marks each task `cancelled` synchronously, but
        // the matching `task_notification` is emitted later by the
        // task's natural handler. Hold back briefly (capped at
        // STRUCTURED_SHUTDOWN_HOLDBACK_MS) so consumers see every
        // `task_started` paired with its terminal notification, without
        // blocking exit on a slow agent that the user has already
        // declared done.
        // `abortAll()` は各タスクを同期的に `cancelled` とマークするが、対応する `task_notification` は
        // 後でタスク本来のハンドラーが発行する。少しだけ待つ（上限 STRUCTURED_SHUTDOWN_HOLDBACK_MS）ことで、
        // 利用者はすべての `task_started` が終端の通知と対になっているのを確認でき、かつユーザーが既に
        // 完了と宣言した遅いエージェントのために終了が妨げられることもない。
        // 【補足】50ms ごとに未確定タスクの有無をポーリングする。
        const holdbackDeadline = Date.now() + STRUCTURED_SHUTDOWN_HOLDBACK_MS;
        while (
          Date.now() < holdbackDeadline &&
          registry.hasUnfinalizedTasks()
        ) {
          await new Promise((r) => setTimeout(r, 50));
        }
        flushQueuedNotificationsToSdk(localQueue);
        finalizeOneShotMonitors();
        const metrics = uiTelemetryService.getMetrics();
        const usage = computeUsageFromMetrics(metrics);
        const stats =
          outputFormat === OutputFormat.JSON
            ? uiTelemetryService.getMetrics()
            : undefined;
        await emitResult({
          isError: false,
          durationMs: Date.now() - startTime,
          apiDurationMs: totalApiDurationMs,
          numTurns: turnCount,
          usage,
          stats,
          structuredResult: structuredSubmission,
        });
        return 0;
      };

      // 【補足】ループ検出（同じツール呼び出しの繰り返しなど）で停止したときの終端処理。
      // バックグラウンドタスク・ワークフローを中断し、TEXT モードでは stderr に出力済みなので
      // 終了コード 1 を返すだけ、JSON 系モードではエラーの result を出す。
      const emitLoopDetectedResult = async (): Promise<1> => {
        endActiveInteraction('error', {
          errorMessage: 'loop detected',
          errorType: 'loop_detected',
        });
        await failClosedActiveGoalTurn(
          'Headless Goal stopped after loop detection',
        );
        registry.abortAll();
        await cancelWorkflowRuns();
        flushQueuedNotificationsToSdk(localQueue);
        finalizeOneShotMonitors();

        if (outputFormat === OutputFormat.TEXT) {
          await settleBeforeTerminalOutput();
          try {
            await drainPendingMemoryTasks();
          } catch {
            // Keep the marker for the loop error already written to stderr.
            // stderr に既に書いたループエラーの印（報告済みであること）を保つ。
            // 【補足】AlreadyReportedError は「表示済みなので再表示しない」ことを示す例外。
            throw new AlreadyReportedError(loopDetectedMessage);
          }
          return 1;
        }

        const metrics = uiTelemetryService.getMetrics();
        const usage = computeUsageFromMetrics(metrics);
        const stats =
          outputFormat === OutputFormat.JSON
            ? uiTelemetryService.getMetrics()
            : undefined;
        await emitResult({
          isError: true,
          durationMs: Date.now() - startTime,
          apiDurationMs: totalApiDurationMs,
          numTurns: turnCount,
          errorMessage: loopDetectedMessage,
          usage,
          stats,
        });
        return 1;
      };

      // 【補足】LLM 呼び出しのリトライやモデルのフォールバック（別モデルへの切り替え）が起きたとき、
      // その進捗を stderr に表示する。バッファ済みで破棄されたツール呼び出し数も併記する。
      const emitRetryProgress = (
        event: ServerLlmStreamEvent,
        discardedToolCallCount: number,
        preserveText: boolean,
      ): void => {
        if (event.type === LlmEventType.ModelFallback) {
          process.stderr.write(
            `Falling back from ${event.fromModel} to ${event.toModel} (${discardedToolCallCount} buffered tool call(s) discarded).\n`,
          );
          return;
        }
        if (event.type !== LlmEventType.Retry) return;
        if (!event.retryInfo) {
          const diagnostics = event.retryDiagnostics;
          const diagnosticText = diagnostics
            ? ` [kind=${diagnostics.kind}, reason=${diagnostics.reason}` +
              `${diagnostics.transportCode ? `, transportCode=${diagnostics.transportCode}` : ''}` +
              `${diagnostics.statusCode !== undefined ? `, statusCode=${diagnostics.statusCode}` : ''}` +
              ']'
            : '';
          process.stderr.write(
            `Retrying provider attempt (${discardedToolCallCount} buffered tool call(s) discarded${
              preserveText ? '; preserving delivered text' : ''
            })${diagnosticText}.\n`,
          );
          return;
        }
        const { attempt, maxRetries, delayMs, message } = event.retryInfo;
        const delaySeconds = Math.ceil(delayMs / 1000);
        process.stderr.write(
          `Retrying in ${delaySeconds}s (attempt ${attempt}/${maxRetries})${
            message ? `: ${message}` : ''
          }\n`,
        );
      };

      // 【補足】ストリーム中に Retry / ModelFallback イベントが来たら、その試行で溜めていたツール呼び出し要求を
      // 捨て（pendingRequests を空にする）、アダプターに試行のやり直しを通知する。継続（isContinuation）の
      // リトライなら出力済みテキストは保持し、そうでなければ onDiscardText で破棄させる。
      const discardAbandonedAttempt = (
        event: ServerLlmStreamEvent,
        pendingRequests: ToolCallRequestInfo[],
        onDiscardText?: () => void,
      ): void => {
        if (
          event.type !== LlmEventType.Retry &&
          event.type !== LlmEventType.ModelFallback
        ) {
          return;
        }
        const discardedToolCalls = pendingRequests.splice(0);
        const preserveText =
          event.type === LlmEventType.Retry && event.isContinuation === true;
        adapter.restartAttempt(preserveText, discardedToolCalls);
        if (!preserveText) {
          onDiscardText?.();
        }
        const retryInfo =
          event.type === LlmEventType.Retry ? event.retryInfo : undefined;
        adapter.emitSystemMessage('retry', {
          reason:
            event.type === LlmEventType.Retry ? 'retry' : 'model_fallback',
          ...(retryInfo
            ? {
                attempt: retryInfo.attempt,
                maxRetries: retryInfo.maxRetries,
                delayMs: retryInfo.delayMs,
              }
            : {}),
          discardedToolCalls: discardedToolCalls.length,
          preserveText,
        });
        emitRetryProgress(event, discardedToolCalls.length, preserveText);
      };

      /**
       * Shared per-turn tool-call dispatch for the main-turn loop and
       * `drainBatch`. Both call sites used to reproduce ~120 lines of
       * near-identical logic that filtered `structured_output` to its
       * own pre-scan when `--json-schema` is active, executed each
       * request through `executeToolCall`, captured the `structured_output`
       * args into the session-scoped `structuredSubmission`, and
       * synthesised `tool_result` events for every suppressed sibling
       * `tool_use`. The two blocks differed only by variable name
       * prefixes (`requestsToExecute` vs `itemRequestsToExecute`, etc.)
       * and which scope's `modelOverride` to update — passed in as
       * `setModelOverride` so the caller controls binding.
       *
       * The helper mutates the closure-captured `structuredSubmission`
       * directly (it's session-scoped on purpose: whichever turn
       * captures it terminates the run). The caller is responsible for
       * acting on a non-undefined `structuredSubmission` after the
       * helper returns (main-turn → emitStructuredSuccess(); drain-turn
       * → return so the post-drain code emits success).
       *
       * 日本語
       * メインターンのループと `drainBatch` で共有する、ターン単位のツール呼び出しディスパッチ。
       * 以前は両方の呼び出し箇所が約 120 行のほぼ同じロジックを複製していた。そのロジックは、
       * `--json-schema` 有効時に `structured_output` を独自の事前スキャンに振り分け、各要求を
       * `executeToolCall` で実行し、`structured_output` の引数をセッションスコープの
       * `structuredSubmission` に取り込み、抑止された兄弟の `tool_use` すべてに対して `tool_result`
       * イベントを合成するものだった。2 つのブロックの違いは変数名の接頭辞（`requestsToExecute` と
       * `itemRequestsToExecute` など）と、どのスコープの `modelOverride` を更新するかだけで、後者は
       * `setModelOverride` として渡し、束縛を呼び出し側が制御する。
       *
       * このヘルパーはクロージャで捕捉した `structuredSubmission` を直接書き換える（意図的にセッション
       * スコープにしている。どのターンで捕捉されても実行は終了する）。ヘルパーが戻った後、
       * `structuredSubmission` が undefined でなければそれに応じて動くのは呼び出し側の責任である
       * （メインターン → emitStructuredSuccess()、drain ターン → return して drain 後のコードが成功を出す）。
       *
       * 【補足】この JSDoc は下の processToolCallBatch の説明（間に変数宣言が挟まっている）。
       */
      // Fresh map per call today; copy so a future cached accessor cannot
      // turn this run's cross-turn recording into shared-state mutation.
      // 現状は呼び出しごとに新しい Map が返るが、将来キャッシュするアクセサーになっても、この実行の
      // ターン横断の記録が共有状態の書き換えにならないよう複製しておく。
      // 【補足】キーはプロバイダーのツール呼び出し ID、値は呼び出し内容のフィンガープリント（指紋）。
      // 履歴に既にある呼び出しと同じ ID・同じ内容の「再送（replay）」を検出して二重実行を防ぐ。
      const handledToolCallFingerprints = new Map(
        llmClient.getHistoryToolCallFingerprints(),
      );
      // Tracks duplicate-error responses emitted during this headless run.
      // Once a provider id reaches this set, seeing it again is terminal for
      // the current tool batch so we do not send partial tool responses.
      // このヘッドレス実行中に出した「重複エラー」応答を追跡する。あるプロバイダー ID がこの集合に入った後で
      // 再びそれが現れたら、現在のツールバッチは打ち切りとし、部分的なツール応答を送らないようにする。
      const duplicateProviderToolCallResponseIds = new Set<string>();

      type ToolCallBatchResult = {
        responseParts: Part[];
        repeatedDuplicateProviderToolCall: boolean;
        terminateTurn: boolean;
      };

      // 【補足】processToolCallBatch の大まかな流れ:
      //   1. 同一バッチ内で callId が重複する要求を除外する（structured_output は例外）。
      //   2. 既に処理済みの呼び出しの再送が繰り返されていればバッチ全体を捨てる
      //      （repeatedDuplicateProviderToolCall: true → 呼び出し側がループ検出として停止）。
      //   3. 1 回目の再送には実行せず「重複」エラー応答を返す。
      //   4. --json-schema 有効時は structured_output だけを実行対象にする。
      //   5. 並行安全性で分割したバッチごとに、予算をチェックしつつツールを起動・実行する。
      //   6. 結果を元の要求順に確定し、モデルへ返す responseParts を組み立てる。
      const processToolCallBatch = async (
        batchRequests: ToolCallRequestInfo[],
        setModelOverride: (override: string | undefined) => boolean,
        runtimeView?: RuntimeContentGeneratorView,
      ): Promise<ToolCallBatchResult> => {
        let terminateTurn = false;
        const responseByRequest = new Map<
          ToolCallRequestInfo,
          ToolCallResponseInfo
        >();
        const statusByResponse = new Map<
          ToolCallResponseInfo,
          'success' | 'error' | 'cancelled'
        >();
        const executionRequestByResponse = new Map<
          ToolCallResponseInfo,
          ToolCallRequestInfo
        >();
        const structuredOutputActive =
          config.getJsonSchema() &&
          batchRequests.some((r) => r.name === ToolNames.STRUCTURED_OUTPUT);
        const getProviderResponseId = (
          request: ToolCallRequestInfo,
        ): string | undefined =>
          request.providerCallId ??
          (structuredOutputActive ? undefined : request.callId || undefined);
        const seenBatchCallIds = new Set<string>();
        const duplicateBatchRequests: ToolCallRequestInfo[] = [];
        const uniqueBatchRequests = batchRequests.filter((request) => {
          if (request.callId) {
            if (seenBatchCallIds.has(request.callId)) {
              if (
                structuredOutputActive &&
                request.name === ToolNames.STRUCTURED_OUTPUT
              ) {
                return true;
              }
              debugLogger.debug(
                `Dropping duplicate non-interactive tool callId=${request.callId} name=${request.name}`,
              );
              duplicateBatchRequests.push(request);
              return false;
            }
            seenBatchCallIds.add(request.callId);
          }
          return true;
        });
        const isReplayOfHandledRequest = (
          request: ToolCallRequestInfo,
        ): boolean => {
          const providerCallId = getProviderResponseId(request);
          return providerCallId
            ? isReplayOfHandledToolCall(
                handledToolCallFingerprints,
                providerCallId,
                getCachedToolCallFingerprint(
                  request,
                  request.name,
                  request.args,
                ),
              )
            : false;
        };
        const repeatedDuplicateRequest = findRepeatedDuplicateProviderToolCall(
          [...uniqueBatchRequests, ...duplicateBatchRequests],
          getProviderResponseId,
          isReplayOfHandledRequest,
          duplicateProviderToolCallResponseIds,
        );
        if (repeatedDuplicateRequest) {
          const providerCallId =
            repeatedDuplicateRequest.providerCallId ??
            repeatedDuplicateRequest.callId;
          debugLogger.debug(
            `[runNonInteractive] Dropping batch after repeated duplicate provider tool-call id: ${providerCallId} (tool: ${repeatedDuplicateRequest.name})`,
          );
          return {
            responseParts: [],
            repeatedDuplicateProviderToolCall: true,
            terminateTurn: false,
          };
        }

        const respondedRequests = new Set<ToolCallRequestInfo>();
        const executableBatchRequests: ToolCallRequestInfo[] = [];
        for (const requestInfo of uniqueBatchRequests) {
          const providerCallId = getProviderResponseId(requestInfo);
          if (!providerCallId) {
            executableBatchRequests.push(requestInfo);
            continue;
          }

          if (!isReplayOfHandledRequest(requestInfo)) {
            recordHandledToolCall(
              handledToolCallFingerprints,
              providerCallId,
              getCachedToolCallFingerprint(
                requestInfo,
                requestInfo.name,
                requestInfo.args,
              ),
            );
            executableBatchRequests.push(requestInfo);
            continue;
          }

          markDuplicateProviderToolCallResponseSent(
            providerCallId,
            duplicateProviderToolCallResponseIds,
          );

          const toolResponse =
            createDuplicateProviderToolCallResponse(requestInfo);
          debugLogger.debug(
            `[runNonInteractive] Suppressing duplicate provider tool-call id: ${providerCallId} (tool: ${requestInfo.name})`,
          );
          respondedRequests.add(requestInfo);
          adapter.emitToolResult(requestInfo, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
        }

        // Pre-scan: when --json-schema is active and the model emitted
        // a `structured_output` call alongside other tools in the same
        // turn, the structured call is the terminal contract. Execute
        // every structured_output in original order until one succeeds,
        // suppress every non-structured sibling. See the multi-shape
        // examples in the main loop's prior comment for the
        // [bad/good/side-effect] permutations.
        // 事前スキャン: --json-schema が有効で、モデルが同じターン内で他のツールと一緒に `structured_output`
        // を呼んだ場合、structured 呼び出しが終端の契約となる。structured_output を元の順序で 1 つ成功する
        // まで実行し、structured 以外の兄弟はすべて抑止する。[不正/正常/副作用あり] の組み合わせについては
        // メインループの以前のコメントにある複数パターンの例を参照。
        let requestsToExecute = executableBatchRequests;
        if (structuredOutputActive) {
          requestsToExecute = executableBatchRequests.filter(
            (r) => r.name === ToolNames.STRUCTURED_OUTPUT,
          );
        }
        const planModeEntryBoundaryIndex = findPlanModeEntryBatchBoundaryIndex(
          requestsToExecute.map((request) => request.name),
        );
        const planModeEntryBoundary =
          planModeEntryBoundaryIndex === undefined
            ? undefined
            : requestsToExecute[planModeEntryBoundaryIndex];
        const executedRequests = new Set<ToolCallRequestInfo>(
          respondedRequests,
        );

        // Partition this batch by concurrency safety, then run each
        // partition. Tools that are safe to run concurrently (agent
        // sub-agents, read-only shell, pure reads) run in parallel;
        // everything with side effects (edits, writes, mutating shell)
        // runs sequentially in original order. This mirrors the
        // interactive CoreToolScheduler (partitionToolCalls /
        // runConcurrently) via the shared isToolCallConcurrencySafe rule,
        // so `qwen -p` and the TUI agree on which tools parallelise — a
        // model turn that emits N parallel agent calls no longer executes
        // them one-at-a-time. Regardless of execution order, results are
        // finalised (emitted, recorded, appended to `toolResponseParts`)
        // strictly in original request order, so the model and the event
        // log always see a deterministic sequence.
        // このバッチを並行安全性で分割し、各パーティションを実行する。並行実行して安全なツール
        // （agent のサブエージェント、読み取り専用シェル、純粋な読み取り）は並列に実行し、副作用のある
        // もの（編集、書き込み、状態を変えるシェル）は元の順序で逐次実行する。これは共通の
        // isToolCallConcurrencySafe ルールを通じて対話モードの CoreToolScheduler（partitionToolCalls /
        // runConcurrently）と揃えており、`qwen -p` と TUI でどのツールを並列化するかが一致する。
        // N 個の並列 agent 呼び出しを出したモデルのターンが、1 つずつ実行されることはもうない。
        // 実行順序にかかわらず、結果の確定（出力・記録・`toolResponseParts` への追加）は厳密に元の要求順で
        // 行うので、モデルとイベントログは常に決定的な順序を見る。
        // 【補足】Mod がツールフックを持つ場合（hasToolHooks）は、並列化せず 1 呼び出しずつ逐次実行する。
        const toolBatches = modSession?.hasToolHooks
          ? requestsToExecute.map((request) => ({
              concurrent: false,
              calls: [request],
            }))
          : partitionHeadlessToolCalls(requestsToExecute, config);

        // Tick BEFORE the call so that --max-tool-calls=N caps the run
        // at exactly N executions: the (N+1)th tick aborts before the
        // tool runs. Ticking after would let the (N+1)th tool execute
        // and only then abort. See issue #4103. In a parallel batch the
        // tick still runs serially and in order before each launch, so
        // the cap fires on the same call it would serially.
        //
        // Exempt `structured_output` ONLY when `--json-schema` is
        // active: under --json-schema this is the terminal "I'm done"
        // contract tool, not real work, and counting it would abort
        // an otherwise-valid completion at the budget edge (budget=3,
        // model used 3 tools then emits structured_output as call #4
        // → exit 55 instead of success). Guarding on
        // `getJsonSchema()` keeps the exemption tied to the feature
        // that owns the tool name — an MCP server that registers an
        // unrelated tool literally named `structured_output` would
        // otherwise inherit a free pass.
        //
        // Caveat: failed structured_output calls (Ajv validation
        // failure) also skip the tick, so a model stuck in a
        // validation-retry loop is not bounded by --max-tool-calls.
        // Documented in docs/users/features/headless.md → "Scope".
        // Combine with --max-session-turns or --max-wall-time.
        //
        // 日本語
        // 呼び出しの「前」にカウント（tick）するので、--max-tool-calls=N で実行回数がちょうど N 回に
        // 制限される。N+1 回目の tick はツールが動く前に中断する。後でカウントすると N+1 回目のツールが
        // 実行されてから中断することになる（issue #4103 参照）。並列バッチでも tick は各起動の前に
        // 順番どおり逐次実行されるので、上限は逐次実行のときと同じ呼び出しで発動する。
        //
        // `structured_output` を除外するのは `--json-schema` が有効なときだけ。--json-schema のもとでは
        // これは「完了しました」を表す終端の契約ツールで実作業ではなく、数えてしまうと予算の境界で
        // 本来は有効な完了を中断させてしまう（予算 3、モデルが 3 ツールを使った後に 4 回目として
        // structured_output を出す → 成功ではなく終了コード 55）。`getJsonSchema()` を条件にすることで、
        // 除外をこのツール名を持つ機能に結び付けている。そうしないと、無関係なツールをたまたま
        // `structured_output` という名前で登録した MCP サーバーまで素通りできてしまう。
        //
        // 注意: 失敗した structured_output 呼び出し（Ajv による検証失敗）も tick をスキップするので、
        // 検証リトライのループにはまったモデルは --max-tool-calls では制限されない。
        // docs/users/features/headless.md の "Scope" に記載済み。--max-session-turns か
        // --max-wall-time と組み合わせること。
        const isBudgetExempt = (requestInfo: ToolCallRequestInfo): boolean =>
          requestInfo.name === ToolNames.STRUCTURED_OUTPUT &&
          config.getJsonSchema?.() !== undefined;

        // Build the progress/permission callbacks and START a tool call,
        // returning the in-flight promise. Budget ticking and abort
        // checks are the caller's responsibility (sequenced before the
        // launch) so --max-tool-calls stays exact even in a parallel
        // batch. `async` so a synchronous throw while building the
        // callbacks (e.g. getInputFormat / getToolCallUpdateCallback)
        // surfaces as a rejected promise that Promise.allSettled collects
        // below, instead of aborting the launch loop and leaving the
        // already-launched siblings as unawaited fire-and-forget. The
        // launch/settle debug lines identify which call in a parallel batch
        // is slow or stuck (the serial path made that obvious for free).
        // 進捗 / 権限のコールバックを組み立ててツール呼び出しを「開始」し、実行中の Promise を返す。
        // 予算の tick と中断チェックは呼び出し側の責任（起動の前に順序付けて行う）なので、並列バッチでも
        // --max-tool-calls は正確に保たれる。`async` にしているのは、コールバック構築中の同期的な throw
        // （例: getInputFormat / getToolCallUpdateCallback）を拒否された Promise として表に出し、下の
        // Promise.allSettled で回収させるため。そうしないと起動ループが中断され、既に起動済みの兄弟が
        // await されない投げっぱなしのまま残る。launch/settle のデバッグ行は、並列バッチ内のどの呼び出しが
        // 遅いか・止まっているかを特定するためのもの（逐次実行なら何もせずとも明らかだった）。
        const launchToolCall = async (
          requestInfo: ToolCallRequestInfo,
        ): Promise<ToolCallResponseInfo> => {
          const executionRequest = getHeadlessExecutionRequest(
            requestInfo,
            config,
          );
          debugLogger.debug(
            `[runNonInteractive] launching tool call ${requestInfo.callId} (${executionRequest.name})`,
          );
          const inputFormat =
            typeof config.getInputFormat === 'function'
              ? config.getInputFormat()
              : InputFormat.TEXT;
          const toolCallUpdateCallback =
            inputFormat === InputFormat.STREAM_JSON && options.controlService
              ? options.controlService.permission.getToolCallUpdateCallback()
              : undefined;

          // Build outputUpdateHandler for this tool call. Agent tool
          // has its own complex handler (subagent messages). All other
          // tools with canUpdateOutput=true (e.g., MCP tools) get a
          // generic handler that emits progress via the adapter.
          // このツール呼び出し用の outputUpdateHandler を作る。Agent ツールには専用の複雑なハンドラー
          // （サブエージェントのメッセージ用）がある。canUpdateOutput=true のその他のツール（例: MCP ツール）
          // には、アダプター経由で進捗を出力する汎用ハンドラーを使う。
          const isAgentTool = executionRequest.name === ToolNames.AGENT;
          const { handler: outputUpdateHandler } = isAgentTool
            ? createAgentToolProgressHandler(
                config,
                requestInfo.callId,
                adapter,
              )
            : createToolProgressHandler(executionRequest, adapter);

          const response = await executeToolCall(
            config,
            requestInfo,
            activeGoalTurn
              ? AbortSignal.any([
                  abortController.signal,
                  activeGoalTurn.controller.signal,
                ])
              : abortController.signal,
            {
              recordToolResult: false,
              modToolCall: modSession?.toolCall(() =>
                budgetEnforcer.tickToolCall(),
              ),
              onToolResultFullTurnModel: (model) => {
                if (inlineModelOverrideActive) return false;
                return setModelOverride(model);
              },
              outputUpdateHandler,
              onAllToolCallsComplete: async (completedCalls) => {
                for (const call of completedCalls) {
                  statusByResponse.set(call.response, call.status);
                  executionRequestByResponse.set(call.response, call.request);
                }
              },
              runtimeView,
              ...(toolCallUpdateCallback && {
                onToolCallsUpdate: toolCallUpdateCallback,
              }),
            },
          );
          debugLogger.debug(
            `[runNonInteractive] tool call ${requestInfo.callId} (${executionRequest.name}) settled${
              response.error ? ' with error' : ''
            }`,
          );
          return response;
        };

        // Emit + record a completed tool call in the caller's order.
        // Returns true when this was the terminal structured_output
        // success (the "first valid call ends the session" contract).
        // 完了したツール呼び出しを呼び出し側の順序で出力し記録する。終端となる structured_output の
        // 成功だった場合は true を返す（「最初の有効な呼び出しでセッションを終える」契約）。
        const finalizeToolCall = (
          requestInfo: ToolCallRequestInfo,
          toolResponse: ToolCallResponseInfo,
        ): boolean => {
          const executionRequest =
            executionRequestByResponse.get(toolResponse) ??
            getHeadlessExecutionRequest(requestInfo, config);
          if (toolResponse.error) {
            // In JSON/STREAM_JSON mode, tool errors are tolerated and
            // formatted as tool_result blocks. handleToolError detects
            // mode from config and allows the session to continue so
            // the LLM can decide what to do next. In text mode, we
            // still log the error.
            // JSON/STREAM_JSON モードではツールのエラーは許容され、tool_result ブロックとして整形される。
            // handleToolError は config からモードを判定し、LLM が次の行動を決められるようセッションを
            // 継続させる。テキストモードでもエラーはログに出す。
            handleToolError(
              executionRequest.name,
              toolResponse.error,
              config,
              toolResponse.errorType || 'TOOL_EXECUTION_ERROR',
              shellResultText(toolResponse.resultDisplay),
              { approvalRequired: toolResponse.approvalRequired === true },
            );
          }

          adapter.emitToolResult(executionRequest, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
          terminateTurn ||= toolResponse.terminateTurn === true;
          config
            .getLlmClient()
            .recordCompletedToolCall(
              executionRequest.name,
              executionRequest.args as Record<string, unknown>,
            );

          // Capture model override from skill tool results.
          // Use `in` so that undefined (from inherit/no-model skills)
          // clears a prior override, while non-skill tools (field
          // absent) leave the current override intact.
          // skill ツールの結果からモデルの上書きを取り込む。`in` を使うことで、undefined（inherit /
          // モデル指定なしの skill から来る）は以前の上書きをクリアし、skill 以外のツール（フィールド自体が
          // ない）は現在の上書きをそのまま残す。
          if ('modelOverride' in toolResponse) {
            setModelOverride(toolResponse.modelOverride);
          }

          if (
            requestInfo.name === ToolNames.STRUCTURED_OUTPUT &&
            !toolResponse.error
          ) {
            // Honour the "first valid call ends the session" contract.
            // Captured after the responseParts/modelOverride handling
            // above so future changes to SyntheticOutputTool can't
            // silently drop those signals. structuredSubmission is the
            // session-scoped binding from the enclosing scope.
            // 「最初の有効な呼び出しでセッションを終える」契約を守る。上の responseParts / modelOverride の
            // 処理の後で取り込むので、将来 SyntheticOutputTool を変更してもそれらのシグナルが黙って
            // 失われることはない。structuredSubmission は外側のスコープにあるセッションスコープの変数。
            structuredSubmission = requestInfo.args;
            return true;
          }
          return false;
        };

        // 【補足】plan モードに入るツール呼び出しがバッチ内にある場合、それ以外の兄弟の呼び出しは実行せず、
        // EXECUTION_DENIED（未開始）のエラー応答を合成する。
        const finalizePlanModeEntrySiblingSkip = (
          requestInfo: ToolCallRequestInfo,
        ): void => {
          const error = new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE);
          const responseParts: Part[] = [
            {
              functionResponse: {
                id: requestInfo.callId,
                name: requestInfo.name,
                response: { error: error.message },
              },
            },
          ];
          adapter.emitToolResult(requestInfo, {
            callId: requestInfo.callId,
            responseParts,
            resultDisplay: error.message,
            error,
            errorType: ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          });
          responseByRequest.set(requestInfo, {
            callId: requestInfo.callId,
            responseParts,
            resultDisplay: error.message,
            error,
            errorType: ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          });
          executedRequests.add(requestInfo);
        };

        // 【補足】並列バッチで同時に実行するツール呼び出しの上限。環境変数
        // QWEN_CODE_MAX_TOOL_CONCURRENCY で変更でき、未設定・不正値なら 10。
        const maxToolConcurrency = parsePositiveIntegerEnv(
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'],
          10,
        );

        let sessionEnded = false;
        for (const batch of toolBatches) {
          if (sessionEnded) break;

          if (batch.concurrent && batch.calls.length > 1) {
            // Parallel batch. Tick the budget for each call serially and
            // in order (so --max-tool-calls caps at exactly N and the
            // abort fires on the same call it would serially), launch only
            // the calls that fit the budget — capped at
            // QWEN_CODE_MAX_TOOL_CONCURRENCY in flight — then finalise in
            // request order once all launched calls have settled.
            // 並列バッチ。予算の tick は呼び出しごとに逐次・順番どおりに行い（--max-tool-calls がちょうど N に
            // なり、中断が逐次実行のときと同じ呼び出しで発動するように）、予算内に収まる呼び出しだけを
            // 起動する（同時実行数は QWEN_CODE_MAX_TOOL_CONCURRENCY が上限）。起動したすべての呼び出しが
            // 決着したら、要求順に確定する。
            const launched: Array<{
              requestInfo: ToolCallRequestInfo;
              promise: Promise<ToolCallResponseInfo>;
            }> = [];
            const inFlight = new Set<Promise<void>>();
            for (const requestInfo of batch.calls) {
              if (
                planModeEntryBoundary &&
                requestInfo !== planModeEntryBoundary
              ) {
                finalizePlanModeEntrySiblingSkip(requestInfo);
                continue;
              }
              if (!isBudgetExempt(requestInfo)) {
                budgetEnforcer.tickToolCall();
              }
              // A tick that trips the budget (or an external SIGINT) aborts
              // here; stop launching and route the abort after the
              // already-launched calls settle. Mark the request executed
              // only once it is actually launched, so a
              // budget-tripped-but-unlaunched call still lands in
              // unexecutedCalls and gets a synthetic skipped-output response
              // (matters only if routeAbort ever becomes resumable — today it
              // throws before that synthesis runs).
              // 予算を超えた tick（または外部からの SIGINT）はここで中断を起こす。起動をやめ、起動済みの
              // 呼び出しが決着した後で中断を routeAbort に回す。要求を実行済みとマークするのは実際に起動して
              // からにする。そうすれば予算超過で起動されなかった呼び出しは unexecutedCalls に入り、
              // スキップ済みの合成応答を受け取る（これが意味を持つのは routeAbort が将来再開可能になった場合
              // だけで、現状は合成の前に throw する）。
              if (abortController.signal.aborted) break;
              executedRequests.add(requestInfo);
              const promise = launchToolCall(requestInfo);
              launched.push({ requestInfo, promise });
              // Track a never-rejecting settle marker for the in-flight
              // cap so Promise.race can't throw mid-launch and abandon
              // siblings. The real outcome is read from `promise` below.
              // 同時実行数の上限管理には、決して reject しない「決着マーカー」を使う。こうすると
              // Promise.race が起動の途中で throw して兄弟を置き去りにすることがない。実際の結果は下で
              // `promise` から読む。
              // 【補足】inFlight が上限に達したら、どれか 1 つが終わるまで Promise.race で待ってから次を起動する。
              const marker = promise
                .then(
                  () => {},
                  () => {},
                )
                .finally(() => {
                  inFlight.delete(marker);
                });
              inFlight.add(marker);
              if (inFlight.size >= maxToolConcurrency) {
                await Promise.race(inFlight);
              }
            }

            const settled = await Promise.allSettled(
              launched.map((l) => l.promise),
            );
            for (let i = 0; i < launched.length; i++) {
              const outcome = settled[i];
              if (outcome.status === 'rejected') {
                // Preserve the serial contract: an unexpected rejection
                // (a scheduling failure, not a tool-level error, which
                // surfaces as toolResponse.error) aborts the turn.
                // 逐次実行時の契約を保つ。予期しない reject（ツールレベルのエラーではなくスケジューリングの
                // 失敗。ツールレベルのエラーは toolResponse.error として表れる）はターンを中断させる。
                throw outcome.reason;
              }
              if (finalizeToolCall(launched[i].requestInfo, outcome.value)) {
                sessionEnded = true;
                break;
              }
            }

            if (!sessionEnded && abortController.signal.aborted) {
              // A budget overrun (or SIGINT) tripped mid-launch; finalise the
              // launched calls above, then unwind. Note this is not fully
              // equivalent to the serial path: serial awaits each in-budget
              // call to completion before the tick that trips, whereas here
              // the in-budget siblings were launched before the aborting tick,
              // so when their execution reaches the scheduler's abort re-check
              // they resolve as cancelled rather than completing. The run still
              // exits identically (budget overrun → 55, SIGINT → 130;
              // routeAbort discerns) and sends nothing to the model.
              // 予算超過（または SIGINT）が起動の途中で発生した。起動済みの呼び出しは上で確定し、その後で
              // 巻き戻す。これは逐次経路と完全には同じでない点に注意。逐次では上限を超える tick の前に、
              // 予算内の各呼び出しを完了まで await する。一方ここでは予算内の兄弟は中断を起こす tick より前に
              // 起動されているので、その実行がスケジューラーの中断再チェックに達すると、完了ではなく
              // キャンセルとして決着する。それでも実行の終わり方は同じで（予算超過 → 55、SIGINT → 130。
              // routeAbort が判別する）、モデルには何も送らない。
              await routeAbort();
            }
          } else {
            // Sequential batch (a single tool, or a side-effecting tool):
            // identical to the pre-parallelisation behaviour.
            // 逐次バッチ（ツールが 1 つだけか、副作用のあるツール）: 並列化以前の動作と同じ。
            for (const requestInfo of batch.calls) {
              if (
                planModeEntryBoundary &&
                requestInfo !== planModeEntryBoundary
              ) {
                finalizePlanModeEntrySiblingSkip(requestInfo);
                continue;
              }
              if (!isBudgetExempt(requestInfo)) {
                budgetEnforcer.tickToolCall();
              }
              if (abortController.signal.aborted) await routeAbort();
              executedRequests.add(requestInfo);
              const toolResponse = await launchToolCall(requestInfo);
              if (finalizeToolCall(requestInfo, toolResponse)) {
                sessionEnded = true;
                break;
              }
            }
          }
        }

        // Synthesise tool_result events + retry parts for every
        // tool_use block from the prior assistant message that we did
        // NOT actually execute — non-structured siblings that were
        // suppressed up front, plus any structured_output calls left
        // unexecuted after an earlier one in the batch already
        // succeeded. Runs for both the success and retry paths so the
        // emitted event log pairs every tool_use with a tool_result
        // AND the retry-turn payload (when reached) doesn't leave
        // Anthropic / OpenAI staring at unpaired tool_use blocks.
        // 直前のアシスタントメッセージにある tool_use ブロックのうち、実際には実行しなかったもの
        // （最初から抑止した structured 以外の兄弟と、バッチ内で先の structured_output が既に成功したため
        // 未実行のまま残った structured_output 呼び出し）すべてに対して、tool_result イベントとリトライ用の
        // パーツを合成する。成功経路とリトライ経路の両方で実行するので、出力するイベントログではすべての
        // tool_use が tool_result と対になり、かつ（到達した場合の）リトライターンのペイロードでも
        // Anthropic / OpenAI に対になっていない tool_use ブロックを残さない。
        const unexecutedCalls = executableBatchRequests.filter(
          (r) => !executedRequests.has(r),
        );
        if (unexecutedCalls.length > 0) {
          const skippedOutput = suppressedOutputBody(
            structuredSubmission !== undefined,
          );
          for (const call of unexecutedCalls) {
            const responseParts: Part[] = [
              {
                functionResponse: {
                  id: call.callId,
                  name: call.name,
                  response: { output: skippedOutput },
                },
              },
            ];
            const toolResponse: ToolCallResponseInfo = {
              callId: call.callId,
              responseParts,
              resultDisplay: skippedOutput,
              error: undefined,
              errorType: undefined,
              executionStatus: 'not_started',
            };
            adapter.emitToolResult(call, toolResponse);
            responseByRequest.set(call, toolResponse);
          }
        }

        for (const requestInfo of duplicateBatchRequests) {
          const providerCallId = getProviderResponseId(requestInfo);
          if (!providerCallId) continue;
          markDuplicateProviderToolCallResponseSent(
            providerCallId,
            duplicateProviderToolCallResponseIds,
          );

          const toolResponse =
            createDuplicateProviderToolCallResponse(requestInfo);
          adapter.emitToolResult(requestInfo, toolResponse);
          responseByRequest.set(requestInfo, toolResponse);
        }

        // 【補足】ここから結果の確定処理。元の要求順に応答を並べ、finalizeToolResponses() で
        // 大きな出力のファイル退避などの後処理をしたうえで、チャット記録（recordToolResult）に保存し、
        // モデルへ返す toolResponseParts を作る。
        const orderedResponses = batchRequests.flatMap((request) => {
          const response = responseByRequest.get(request);
          return response ? [{ request, response }] : [];
        });
        const resolvedResponses = orderedResponses.map(
          ({ request, response }) => ({
            request,
            response,
            executionRequest:
              executionRequestByResponse.get(response) ??
              getHeadlessExecutionRequest(request, config),
          }),
        );
        const finalized = await finalizeToolResponses(
          config,
          resolvedResponses.map(({ request, response, executionRequest }) => ({
            callId: request.callId,
            toolName: executionRequest.name,
            responseParts: response.responseParts,
            persistedOutputFiles: response.persistedOutputFiles,
            artifacts: response.artifacts,
          })),
          new Map(
            orderedResponses.map(({ request }) => [
              request.callId,
              request.prompt_id,
            ]),
          ),
        );

        const chatRecordingService = config.getChatRecordingService?.();
        const toolResponseParts: Part[] = [];
        for (let index = 0; index < resolvedResponses.length; index++) {
          const { request, response, executionRequest } =
            resolvedResponses[index];
          const finalizedParts = finalized[index].responseParts;
          toolResponseParts.push(...finalizedParts);
          const goalProvenance = goalToolResultProvenance(
            executionRequest,
            finalizedParts,
          );
          chatRecordingService?.recordToolResult?.(
            finalizedParts,
            {
              callId: request.callId,
              status:
                statusByResponse.get(response) ??
                (response.error ? 'error' : 'success'),
              resultDisplay: response.resultDisplay,
              persistedOutputFiles: finalized[index].persistedOutputFiles,
              artifacts: finalized[index].artifacts,
              error: response.error,
              errorType: response.errorType,
              executionStatus: response.executionStatus,
            },
            ...(goalProvenance ? ([goalProvenance] as const) : ([] as const)),
          );
        }

        return {
          responseParts: toolResponseParts,
          repeatedDuplicateProviderToolCall: false,
          terminateTurn,
        };
      };

      // `experimental.unifiedAgentLoop`: model rounds and tool batches run on
      // the shared agent loop. Each `sharedAgentLoop` branch below replaces
      // the current code next to it, which stays unchanged while the setting
      // exists.
      // `experimental.unifiedAgentLoop`: モデルのラウンドとツールバッチを共通のエージェントループ上で実行する。
      // 下の各 `sharedAgentLoop` 分岐はその隣にある現行コードを置き換えるもので、現行コードはこの設定が
      // 存在する間は変更せずに残す。
      const sharedAgentLoop =
        config.isUnifiedAgentLoopEnabled?.('headless') === true;
      logAgentLoopEntry(config, 'headless');
      type SharedLoopScope = {
        maxRounds?: number;
        runtimeView?: RuntimeContentGeneratorView;
        setModelOverride: (override: string | undefined) => boolean;
        nextRound?: (round: number, parts: Part[]) => AgentLoopRound;
        endsOnTerminateTurn: () => boolean;
        onRoundStart: (round: number) => void;
        onAbort?: () => void;
        // Hears each model event once the adapter has it.
        // アダプターが受け取った後の各モデルイベントを受け取る。
        onEvent?: (event: ServerLlmStreamEvent) => void;
        tracksPreview: boolean;
      };
      // 【補足】runOnSharedLoop: 共通エージェントループ（core の runAgentLoop）でターンを実行する。
      // scope にはメインターン用 / drain ターン用で異なる部分（最大ラウンド数、モデル上書きの書き込み先、
      // 次ラウンドの組み立て方など）を渡す。host のコールバック群（onRoundStart / onModelEvent /
      // selectCalls / beforeToolLaunch / onToolResult など）で、従来ループと同じ出力・予算・
      // structured_output の扱いを再現している。
      const runOnSharedLoop = (
        first: AgentLoopRound,
        scope: SharedLoopScope,
      ): Promise<AgentLoopResult> => {
        const inputFormat =
          typeof config.getInputFormat === 'function'
            ? config.getInputFormat()
            : InputFormat.TEXT;
        const toolCallUpdateCallback =
          inputFormat === InputFormat.STREAM_JSON && options.controlService
            ? options.controlService.permission.getToolCallUpdateCallback()
            : undefined;
        const onToolResultFullTurnModel = (model: string) =>
          !inlineModelOverrideActive && scope.setModelOverride(model);
        let structuredOutputActive = false;
        let planModeSiblings = new Set<ToolCallRequestInfo>();
        let roundStartedAt = 0;
        let attemptPreviewLength = 0;
        // Mods with tool hooks wrap each call, so those calls run one at a
        // time, as they do today. Scheduled one by one, they also skip a
        // plan-mode entry's siblings here rather than in the scheduler.
        // ツールフックを持つ Mod は各呼び出しを包むので、それらの呼び出しは現状どおり 1 つずつ実行する。
        // 1 つずつスケジュールするので、plan モード突入の兄弟のスキップもスケジューラーではなくここで行う。
        const modExecutor: AgentLoopToolExecutor = {
          run: async (requests, signal, hooks) => {
            const settled: AgentLoopSettledCall[] = [];
            const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
              requests.map((request) => request.name),
            );
            for (const [index, request] of requests.entries()) {
              if (planModeEntry !== undefined && index !== planModeEntry) {
                const error = new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE);
                settled.push({
                  status: 'error',
                  request,
                  response: {
                    callId: request.callId,
                    responseParts: [
                      {
                        functionResponse: {
                          id: request.callId,
                          name: request.name,
                          response: { error: error.message },
                        },
                      },
                    ],
                    resultDisplay: error.message,
                    error,
                    errorType: ToolErrorType.EXECUTION_DENIED,
                    executionStatus: 'not_started',
                  },
                });
                continue;
              }
              if (!hooks.beforeLaunch(request, settled)) continue;
              let call: CompletedToolCall | undefined;
              const response = await executeToolCall(config, request, signal, {
                recordToolResult: false,
                isFinished: hooks.isFinished,
                modToolCall: modSession?.toolCall(() =>
                  budgetEnforcer.tickToolCall(),
                ),
                onToolResultFullTurnModel: (model) =>
                  !hooks.isFinished?.() && onToolResultFullTurnModel(model),
                outputUpdateHandler: hooks.output,
                onAllToolCallsComplete: async (calls) => {
                  call = calls[0];
                },
                runtimeView: scope.runtimeView,
                ...(toolCallUpdateCallback && {
                  onToolCallsUpdate: (calls) => {
                    if (!hooks.isFinished?.()) toolCallUpdateCallback(calls);
                  },
                }),
              });
              settled.push({
                status: call?.status ?? (response.error ? 'error' : 'success'),
                request: call?.request ?? request,
                response,
              });
            }
            return settled;
          },
        };
        const ended = (result: AgentLoopResult): AgentLoopResult => {
          if (result.reason !== 'hook_stopped') return result;
          // The turn ends here, so the results answer the calls in history.
          // ターンはここで終わるので、結果を履歴に追加して履歴上の呼び出しへの応答とする。
          // 【補足】フック（hook）がターンを止めた場合（reason: 'hook_stopped'）だけの処理。
          llmClient.addHistory({ role: 'user', parts: result.parts ?? [] });
          if (outputFormat === OutputFormat.TEXT) {
            const notice = t('A hook stopped the turn: {{reason}}', {
              reason: sanitizeTerminalText(result.hookStopReason ?? ''),
            });
            process.stderr.write(`${notice}\n`);
          }
          return result;
        };
        return runAgentLoop({
          client: llmClient,
          config,
          useEventBus: config.isEventBusAgentLoopEnabled?.('headless') === true,
          signal: abortController.signal,
          ...(activeGoalTurn && {
            toolSignal: AbortSignal.any([
              abortController.signal,
              activeGoalTurn.controller.signal,
            ]),
          }),
          first,
          maxRounds: scope.maxRounds,
          duplicates: {
            handled: handledToolCallFingerprints,
            responded: duplicateProviderToolCallResponseIds,
          },
          scheduler: {
            onToolResultFullTurnModel,
            ...(toolCallUpdateCallback && {
              onToolCallsUpdate: toolCallUpdateCallback,
            }),
          },
          ...(modSession?.hasToolHooks && { executor: modExecutor }),
          runtimeView: scope.runtimeView,
          // Record the results of the calls a cancelled batch started, as the
          // current loop does; the abort then ends the run.
          // 現行ループと同様、キャンセルされたバッチが起動済みだった呼び出しの結果は記録する。その後、中断によって実行が終わる。
          keepCancelledResults: 'launched',
          host: {
            onRoundStart: (round) => {
              roundStartedAt = Date.now();
              attemptPreviewLength = plainTextPreview.length;
              scope.onRoundStart(round);
              adapter.startAssistantMessage();
            },
            onModelEvent: async (event, discardedCalls) => {
              captureActiveInteractionOwner();
              if (abortController.signal.aborted) {
                adapter.finalizeAssistantMessage();
                scope.onAbort?.();
                await routeAbort();
              }
              discardAbandonedAttempt(
                event,
                [...discardedCalls],
                scope.tracksPreview
                  ? () => {
                      plainTextPreview = plainTextPreview.slice(
                        0,
                        attemptPreviewLength,
                      );
                    }
                  : undefined,
              );
              adapter.processEvent(event);
              scope.onEvent?.(event);
              if (
                event.type === LlmEventType.HookSystemMessage &&
                outputFormat === OutputFormat.TEXT
              ) {
                process.stderr.write(`${sanitizeTerminalText(event.value)}\n`);
              }
              if (
                scope.tracksPreview &&
                event.type === LlmEventType.Content &&
                plainTextPreview.length < PLAIN_TEXT_PREVIEW_LIMIT
              ) {
                const remaining =
                  PLAIN_TEXT_PREVIEW_LIMIT - plainTextPreview.length;
                plainTextPreview += String(event.value).slice(0, remaining);
              }
              if (event.type === LlmEventType.LoopDetected) {
                if (!loopDetected) {
                  loopDetectedMessage = emitLoopDetectedMessage(
                    config,
                    event.value,
                  );
                }
                loopDetected = true;
              }
              if (event.type === LlmEventType.Error) {
                const errorText = parseAndFormatApiError(
                  event.value.error,
                  config.getContentGeneratorConfig()?.authType,
                  outputFormat === OutputFormat.TEXT ? t : undefined,
                );
                if (outputFormat === OutputFormat.TEXT) {
                  process.stderr.write(`${errorText}\n`);
                }
                throw new AlreadyReportedError(errorText);
              }
            },
            onRoundEnd: () => {
              captureActiveInteractionOwner();
              adapter.finalizeAssistantMessage();
              totalApiDurationMs += Date.now() - roundStartedAt;
            },
            nextRound: scope.nextRound,
            selectCalls: (executable, batch) => {
              structuredOutputActive =
                Boolean(config.getJsonSchema()) &&
                batch.some((r) => r.name === ToolNames.STRUCTURED_OUTPUT);
              const selected = structuredOutputActive
                ? executable.filter(
                    (r) => r.name === ToolNames.STRUCTURED_OUTPUT,
                  )
                : executable;
              const planModeEntry = findPlanModeEntryBatchBoundaryIndex(
                selected.map((r) => r.name),
              );
              planModeSiblings = new Set(
                planModeEntry === undefined
                  ? []
                  : selected.filter((_, index) => index !== planModeEntry),
              );
              return selected;
            },
            beforeToolLaunch: (request, settled) => {
              if (abortController.signal.aborted) return false;
              // A plan-mode sibling skip is not counted, as today.
              // plan モード突入の兄弟としてスキップするものは、現状どおり予算に数えない。
              if (planModeSiblings.has(request)) return true;
              // The first valid structured_output ends the session. The tool is
              // not concurrency-safe, so an earlier one has settled by now.
              // 最初の有効な structured_output でセッションは終わる。このツールは並行安全ではないので、
              // 先の呼び出しはこの時点で既に決着している。
              if (
                structuredOutputActive &&
                settled.some(
                  (call) =>
                    call.request.name === ToolNames.STRUCTURED_OUTPUT &&
                    !call.response.error,
                )
              ) {
                return false;
              }
              // Tick before the launch so --max-tool-calls=N stops at
              // exactly N; structured_output is exempt under --json-schema.
              // 起動前に tick して --max-tool-calls=N がちょうど N で止まるようにする。--json-schema のもとでは
              // structured_output は対象外。
              if (
                request.name !== ToolNames.STRUCTURED_OUTPUT ||
                config.getJsonSchema?.() === undefined
              ) {
                budgetEnforcer.tickToolCall();
              }
              return !abortController.signal.aborted;
            },
            outputHandler: (request) => {
              const executionRequest = getHeadlessExecutionRequest(
                request,
                config,
              );
              return executionRequest.name === ToolNames.AGENT
                ? createAgentToolProgressHandler(
                    config,
                    request.callId,
                    adapter,
                  ).handler
                : createToolProgressHandler(executionRequest, adapter).handler;
            },
            onToolResult: ({ request, executionRequest, response, origin }) => {
              if (origin !== 'executed') {
                adapter.emitToolResult(request, response);
                return false;
              }
              const siblingSkip = planModeSiblings.has(request);
              if (response.error && !siblingSkip) {
                handleToolError(
                  executionRequest.name,
                  response.error,
                  config,
                  response.errorType || 'TOOL_EXECUTION_ERROR',
                  shellResultText(response.resultDisplay),
                  { approvalRequired: response.approvalRequired === true },
                );
              }
              adapter.emitToolResult(
                siblingSkip ? request : executionRequest,
                response,
              );
              if ('modelOverride' in response) {
                scope.setModelOverride(response.modelOverride);
              }
              if (
                request.name === ToolNames.STRUCTURED_OUTPUT &&
                !response.error
              ) {
                structuredSubmission = request.args;
                return true;
              }
              return false;
            },
            skippedOutput: () =>
              suppressedOutputBody(structuredSubmission !== undefined),
            endsOnTerminateTurn: scope.endsOnTerminateTurn,
          },
        }).then(ended);
      };

      let currentPromptId = prompt_id;
      // A teammate turn mints its own prompt id (registered as a background
      // interaction so the ledger excludes it). Track whether the active turn
      // is a teammate turn so its ToolResult continuations keep that id, while
      // a later foreground turn restores the base id — otherwise the registered
      // teammate id would drop every later foreground send from the ledger for
      // the rest of the run (R8-F2).
      // チームメイトのターンは独自の prompt id を発行する（バックグラウンドのインタラクションとして登録され、
      // 台帳（ledger）から除外される）。現在のターンがチームメイトのターンかを追跡し、その ToolResult の
      // 継続ではその id を使い続け、後のフォアグラウンドのターンでは元の id に戻す。そうしないと、
      // 登録されたチームメイトの id のせいで、実行の残りの間に行われるフォアグラウンドの送信がすべて
      // 台帳から落ちてしまう（R8-F2）。
      let teammateTurnActive = false;
      // 【補足】ここからメインのエージェントループ。1 周ごとに: チームメイトのメッセージを取り込む →
      // ターン数上限を確認 → LLM にメッセージを送ってストリームを処理 → ツール呼び出しがあれば実行して
      // その結果を次の currentMessages にして続行、なければ（drain 処理を経て）結果を出して終了する。
      while (true) {
        // Drain pending teammate messages into the conversation.
        // sendMessageStream only reads currentMessages[0].parts,
        // so teammate text must be merged into that same parts
        // array to avoid being silently dropped.
        // Skip on the first turn to avoid replacing the user's
        // initial query — early teammate messages will be picked
        // up on the next iteration.
        // 保留中のチームメイトのメッセージを会話に流し込む。sendMessageStream は currentMessages[0].parts
        // しか読まないので、チームメイトのテキストは同じ parts 配列に統合しないと黙って失われる。
        // ユーザーの最初の問い合わせを置き換えないよう最初のターンではスキップする。早い時点で届いた
        // チームメイトのメッセージは次の周回で拾われる。
        let isTeammateTurn = false;
        if (!isFirstTurn && pendingTeammateMessages.length > 0) {
          const batch = pendingTeammateMessages.splice(0);
          const teammatePart = { text: batch.join('\n\n') };
          if ((hasUnsentToolResponse || activeGoalTurn) && currentMessages[0]) {
            currentMessages[0].parts = [
              ...(currentMessages[0].parts || []),
              teammatePart,
            ];
          } else {
            currentMessages = [{ role: 'user', parts: [teammatePart] }];
          }
          // Treat BOTH the standalone and the merged-into-tool-response
          // cases as a teammate turn. Teammate text is fresh external
          // input, so the loop detector must reset — otherwise a leader
          // that polls task_list while teammate messages keep merging
          // into its tool-response turns climbs the identical-tool-call
          // counter and trips a false LoopDetected. The Teammate send
          // path prepends nothing to the request, so a merged turn's
          // leading functionResponse parts stay paired with their
          // functionCall.
          // 単独の場合とツール応答に統合した場合の「両方」をチームメイトのターンとして扱う。チームメイトの
          // テキストは新しい外部入力なので、ループ検出器をリセットしなければならない。そうしないと、
          // チームメイトのメッセージがツール応答ターンに統合され続ける中で task_list をポーリングする
          // リーダーは、同一ツール呼び出しのカウンターが増え続けて誤って LoopDetected になる。
          // Teammate の送信経路はリクエストの先頭に何も付けないので、統合したターンの先頭の
          // functionResponse パーツは対応する functionCall と対になったまま保たれる。
          isTeammateTurn = true;
        }
        hasUnsentToolResponse = false;

        // A command's reply is not a turn: the run goes straight on to the
        // end of a turn, where the Mods' prompts start.
        // コマンドの応答はターンではない。実行はそのままターンの終わりに進み、そこで Mod のプロンプトが始まる。
        const replyOnly = commandReplied;
        commandReplied = false;
        if (!replyOnly) turnCount++;
        const goalTurn = activeGoalTurn;
        if (!replyOnly)
          await enforceSessionTurnLimit(goalTurn?.origin === 'runtime');

        // 【補足】今回の送信種別（SendMessageType）を決める。優先順位:
        //   Goal ターンの最初の区間 → Goal（ランタイム起点）/ UserQuery（ユーザー起点）、
        //   チームメイトのターン → Teammate、Goal ターンの途中 → ToolResult、
        //   最初のターン → 継続用の上書き / 呼び出し元の指定 / UserQuery、それ以外 → ToolResult（ツール結果の返送）。
        let sendType: SendMessageType;
        if (goalTurn && isFirstGoalSegment) {
          sendType =
            goalTurn.origin === 'runtime'
              ? SendMessageType.Goal
              : SendMessageType.UserQuery;
        } else if (isTeammateTurn) {
          sendType = SendMessageType.Teammate;
        } else if (goalTurn) {
          sendType = SendMessageType.ToolResult;
        } else if (isFirstTurn) {
          sendType =
            continueSendType ??
            options.sendMessageType ??
            SendMessageType.UserQuery;
        } else {
          sendType = SendMessageType.ToolResult;
        }
        if (isTeammateTurn && sendType === SendMessageType.Teammate) {
          selectActiveInteraction(currentPromptId);
          endActiveInteraction('ok');
          currentPromptId = `${prompt_id}/teammate/${turnCount}`;
          teammateTurnActive = true;
        } else if (!teammateTurnActive) {
          // Foreground turn (or a continuation of one): restore the base id so
          // a prior teammate turn's registered id does not exclude this send.
          // A foreground Goal first segment that coincides with a teammate
          // batch keeps the base id too — it is a Goal/UserQuery send, not a
          // Teammate send, so it must not wear (or rotate the ledger key to)
          // the teammate id (R14 deferred).
          // フォアグラウンドのターン（またはその継続）: 元の id に戻し、以前のチームメイトのターンで登録した
          // id がこの送信を除外しないようにする。チームメイトのバッチと重なったフォアグラウンドの Goal の
          // 最初の区間も元の id のままにする。これは Teammate の送信ではなく Goal/UserQuery の送信なので、
          // チームメイトの id を名乗ってはならない（台帳のキーをそれに切り替えてもならない）（R14 で保留）。
          currentPromptId = prompt_id;
        }
        selectActiveInteraction(
          currentPromptId,
          sendType !== SendMessageType.ToolResult,
        );

        // 【補足】LLM 送信（sendMessageStream / runAgentLoop）に渡すオプション。`...(条件 && { ... })` は
        // 条件が真のときだけプロパティを追加するスプレッド構文のイディオム（偽なら false を展開して何も足さない）。
        // 多くの項目は「最初のターンかつユーザー入力（UserQuery）」のときだけ付ける。
        const roundOptions: SendMessageOptions = {
          type: sendType,
          modelOverride,
          ...(options.fromTool && { skipUserPromptSubmit: true }),
          workflowModeEligible:
            isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !goalTurn &&
            !options.continueInterrupted &&
            !isSlashCommand(input),
          // The prompt, or the interrupted turn it continues, is a turn the
          // Mods hear once UserPromptSubmit admits it.
          // プロンプト（またはそれが継続する中断されたターン）は、UserPromptSubmit が受理した時点で
          // Mod に通知されるターンになる。
          ...(modSession &&
            isFirstTurn &&
            (sendType === SendMessageType.UserQuery ||
              options.continueInterrupted) && {
              onPromptAdmitted: () => {
                modTurn = modSession.startTurn(
                  options.continueInterrupted
                    ? ''
                    : (rewrittenText ?? options.humanInput?.text ?? input),
                  abortController.signal,
                  () => {
                    if (abortController.signal.aborted) return false;
                    abortController.abort(new ModTurnAbortedError());
                    return true;
                  },
                  currentPromptId,
                );
              },
            }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !goalTurn &&
            !options.continueInterrupted &&
            !isSlashCommand(input) &&
            options.humanInput &&
            !isSlashCommand(options.humanInput.text) && {
              humanInput:
                rewrittenText !== undefined
                  ? { text: rewrittenText }
                  : options.humanInput,
            }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            promptContext?.length && { promptContext }),
          ...(isFirstTurn &&
            sendType === SendMessageType.UserQuery &&
            !options.continueInterrupted &&
            submittedPrompt.trim().length > 0 && { submittedPrompt }),
          ...(isFirstTurn && promptAdmission && { promptAdmission }),
          ...(isFirstTurn &&
            options.notificationDisplayText && {
              notificationDisplayText: options.notificationDisplayText,
            }),
          ...(goalTurn
            ? {
                goalPermit: goalTurn.permit,
                goalTurnKey: goalTurn.turnKey,
                goalSignal: goalTurn.controller.signal,
                goalOrigin: goalTurn.origin,
                getInterruptedGoalPauseReason: (interruption) => {
                  const exceeded = budgetEnforcer.getExceeded();
                  if (exceeded) {
                    return goalPauseReasonForRunBudget(exceeded.kind);
                  }
                  if (abortController.signal.aborted) {
                    return GOAL_PAUSE_REASON_USER_INTERRUPT;
                  }
                  if (interruption?.cause === 'stop-hook-cap') {
                    return goalPauseReasonForHeadlessFailure(
                      'a Stop hook blocked this session too many times in a row',
                    );
                  }
                  // A turn that died with an error did not end cleanly, so
                  // it must not read as the run simply finishing first --
                  // but it stays in the headless register, which never
                  // tells the reader to run a slash command.
                  // エラーで終わったターンは正常に終わっていないので、単に実行が先に終わったように
                  // 読まれてはならない。ただし表現はヘッドレス向けの言い回しのままにし、読み手に
                  // スラッシュコマンドの実行を促すことはしない。
                  return interruption?.failure
                    ? goalPauseReasonForHeadlessFailure(interruption.failure)
                    : GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED;
                },
              }
            : {}),
          // A runtime Goal run keeps the foreground turn's prompt_id for
          // identity but opens its own ledger turn, so a fallback the
          // foreground turn exhausted is re-probed for the Goal run. The key
          // is stable across the run's segments (goalTurn.turnKey), so sticky
          // marks still persist within the run, as continuations do.
          // ランタイム起点の Goal 実行は識別用にフォアグラウンドのターンの prompt_id を保ちつつ、独自の台帳
          // ターンを開く。これにより、フォアグラウンドのターンで使い切ったフォールバックが Goal 実行では
          // 再度試される。キーは実行の各区間で不変（goalTurn.turnKey）なので、継続と同様に、固定の印
          // （sticky marks）は実行内では保たれる。
          ...(goalTurn &&
            goalTurn.origin === 'runtime' && {
              ledgerTurnKey: `${prompt_id}/goal/${goalTurn.turnKey}`,
            }),
        };
        let shouldFinalizeTurn: boolean;
        if (replyOnly) {
          isFirstTurn = false;
          shouldFinalizeTurn = true;
        } else if (sharedAgentLoop) {
          const result = await runOnSharedLoop(
            {
              parts: currentMessages[0]?.parts || [],
              promptId: currentPromptId,
              options: roundOptions,
            },
            {
              maxRounds: 1,
              runtimeView: fullTurnRuntimeView,
              setModelOverride: (override) => {
                if (inlineModelOverrideActive) return false;
                if (fullTurnModelOverrideActive && modelOverride !== override) {
                  return false;
                }
                if (
                  modelOverride?.endsWith('\0') &&
                  modelOverride !== override
                ) {
                  return false;
                }
                modelOverride = override;
                return true;
              },
              endsOnTerminateTurn: () => activeGoalTurn !== undefined,
              onRoundStart: () => {
                isFirstTurn = false;
                isFirstGoalSegment = false;
              },
              onEvent: (event) => modTurn?.saw(event),
              tracksPreview: true,
            },
          );
          switch (result.reason) {
            case 'surface_ended':
              // Awaited, so the run's finally closes the Mods after it.
              // await しているので、実行の finally はこの後で Mod を閉じる。
              return await emitStructuredSuccess();
            case 'duplicate_provider_call':
              loopDetectedMessage = emitLoopDetectedMessage(
                config,
                PROVIDER_DUPLICATE_ID_LOOP_STOP,
              );
              return await emitLoopDetectedResult();
            case 'loop_detected':
              return await emitLoopDetectedResult();
            case 'cancelled':
              // Awaited, so a recoverable interrupt reaches the catch below and
              // ends with its result, as on the current loop.
              // await しているので、回復可能な割り込みは下の catch に届き、現行ループと同様にその result で終わる。
              return await routeAbort();
            case 'max_session_turns':
              // The client counts turns across the whole session (#15325).
              // クライアントはセッション全体を通してターンを数える（#15325）。
              return await exitForSessionTurnLimit();
            case 'next_round':
              currentMessages = [{ role: 'user', parts: result.parts ?? [] }];
              hasUnsentToolResponse = true;
              shouldFinalizeTurn = false;
              break;
            case 'tool_ended_turn': {
              shouldFinalizeTurn = true;
              if (!activeGoalTurn) break;
              await modTurn?.complete();
              llmClient.addHistory({ role: 'user', parts: result.parts ?? [] });
              await config.getChatRecordingService?.()?.flush();
              await finishGoalTurn(activeGoalTurn);
              activeGoalTurn = undefined;
              selectActiveInteraction(currentPromptId);
              endActiveInteraction('ok');
              const nextGoalTurn = queuedGoalTurns.shift();
              if (nextGoalTurn) {
                teammateTurnActive = false;
                activeGoalTurn = nextGoalTurn;
                markGoalTurnDelivered(nextGoalTurn);
                isFirstGoalSegment = true;
                currentMessages = [
                  {
                    role: 'user',
                    parts: buildGoalContinuationParts(
                      nextGoalTurn,
                      config.getToolRegistry?.(),
                    ),
                  },
                ];
                hasUnsentToolResponse = false;
                continue;
              }
              break;
            }
            default:
              shouldFinalizeTurn = true;
          }
        } else {
          const toolCallRequests: ToolCallRequestInfo[] = [];
          const attemptPreviewLength = plainTextPreview.length;
          const apiStartTime = Date.now();
          const responseStream = llmClient.sendMessageStream(
            currentMessages[0]?.parts || [],
            abortController.signal,
            currentPromptId,
            roundOptions,
          );
          isFirstTurn = false;
          isFirstGoalSegment = false;

          // Start assistant message for this turn
          // このターンのアシスタントメッセージを開始する
          adapter.startAssistantMessage();

          // 【補足】`for await ... of` は非同期イテレーター（AsyncGenerator）からストリームイベントを 1 つずつ
          // 受け取る構文。テキスト（Content）、ツール呼び出し要求（ToolCallRequest）、ループ検出、エラーなどが流れてくる。
          for await (const event of responseStream) {
            captureActiveInteractionOwner();
            if (abortController.signal.aborted) {
              // Pair the startAssistantMessage() above so stream-json mode
              // doesn't leave an unterminated message_start when a budget /
              // SIGINT abort lands mid-stream. Symmetric with the drain-item
              // loop fix below.
              // 上の startAssistantMessage() と対にして、予算超過 / SIGINT による中断がストリームの途中で
              // 起きても stream-json モードで閉じられていない message_start が残らないようにする。
              // 下の drain 要素のループの修正と対称。
              adapter.finalizeAssistantMessage();
              await routeAbort();
            }
            discardAbandonedAttempt(event, toolCallRequests, () => {
              plainTextPreview = plainTextPreview.slice(
                0,
                attemptPreviewLength,
              );
            });
            // Process fallback metadata only after the abandoned attempt has
            // been reset, so batch adapters do not roll the system event back.
            // フォールバックのメタデータは、破棄した試行のリセット後に処理する。そうすればバッチ型の
            // アダプターがその system イベントを巻き戻してしまうことはない。
            adapter.processEvent(event);
            modTurn?.saw(event);
            if (
              event.type === LlmEventType.HookSystemMessage &&
              outputFormat === OutputFormat.TEXT
            ) {
              process.stderr.write(`${sanitizeTerminalText(event.value)}\n`);
            }
            if (event.type === LlmEventType.ToolCallRequest) {
              toolCallRequests.push(event.value);
            }
            if (
              event.type === LlmEventType.Content &&
              plainTextPreview.length < PLAIN_TEXT_PREVIEW_LIMIT
            ) {
              const remaining =
                PLAIN_TEXT_PREVIEW_LIMIT - plainTextPreview.length;
              plainTextPreview += String(event.value).slice(0, remaining);
            }
            if (event.type === LlmEventType.LoopDetected) {
              if (!loopDetected) {
                loopDetectedMessage = emitLoopDetectedMessage(
                  config,
                  event.value,
                );
              }
              loopDetected = true;
            }
            if (event.type === LlmEventType.Error) {
              const errorText = parseAndFormatApiError(
                event.value.error,
                config.getContentGeneratorConfig()?.authType,
                outputFormat === OutputFormat.TEXT ? t : undefined,
              );
              if (outputFormat === OutputFormat.TEXT) {
                process.stderr.write(`${errorText}\n`);
              }
              // The adapter has already captured the formatted error in JSON
              // modes, while text mode wrote it above. Mark the throw so the
              // terminal error result is emitted without formatting it again.
              // JSON 系モードではアダプターが整形済みのエラーを既に取り込んでおり、テキストモードでは上で
              // 書き出した。throw に印を付けて、終端のエラー result を再整形せずに出せるようにする。
              throw new AlreadyReportedError(errorText);
            }
          }
          captureActiveInteractionOwner();

          // Finalize assistant message
          // アシスタントメッセージを確定する
          adapter.finalizeAssistantMessage();
          totalApiDurationMs += Date.now() - apiStartTime;

          if (loopDetected) {
            return await emitLoopDetectedResult();
          }

          shouldFinalizeTurn = toolCallRequests.length === 0;
          if (toolCallRequests.length > 0) {
            // Dispatch the per-turn tool-call batch through the shared
            // helper (see processToolCallBatch above). The helper handles
            // the `--json-schema` pre-scan, executes each request, writes
            // the first valid `structured_output` call's args into the
            // session-scoped `structuredSubmission`, and synthesises
            // tool_result events for every suppressed sibling. The
            // `modelOverride` setter is the only call-site-specific
            // binding — the main turn updates the session-scoped
            // `modelOverride` so the next turn's sendMessageStream sees
            // it; the drain turn updates a per-item `itemModelOverride`
            // scoped to that drain item.
            // このターンのツール呼び出しバッチを共通ヘルパー（上の processToolCallBatch 参照）で処理する。
            // ヘルパーは `--json-schema` の事前スキャン、各要求の実行、最初の有効な `structured_output`
            // 呼び出しの引数のセッションスコープ `structuredSubmission` への書き込み、抑止したすべての兄弟に
            // 対する tool_result イベントの合成を行う。呼び出し箇所ごとに異なる束縛は `modelOverride` の
            // セッターだけで、メインターンは次のターンの sendMessageStream が参照するセッションスコープの
            // `modelOverride` を更新し、drain ターンはその drain 要素に閉じた `itemModelOverride` を更新する。
            // 【補足】セッターが false を返すのは上書きを拒否した場合: インライン `/model` 指定中、
            // vision のフルターン上書き中、または末尾が '\0' の（フルターン vision 用の）上書きが有効な場合。
            const {
              responseParts: toolResponseParts,
              repeatedDuplicateProviderToolCall,
              terminateTurn,
            } = await processToolCallBatch(
              toolCallRequests,
              (override) => {
                if (inlineModelOverrideActive) return false;
                if (fullTurnModelOverrideActive && modelOverride !== override) {
                  return false;
                }
                if (
                  modelOverride?.endsWith('\0') &&
                  modelOverride !== override
                ) {
                  return false;
                }
                modelOverride = override;
                return true;
              },
              fullTurnRuntimeView,
            );

            if (structuredSubmission !== undefined) {
              // Single-shot terminal contract; aborts in-flight background
              // agents, holds back briefly for their terminal
              // task_notification events to land, then emits the
              // structured success envelope. Same helper as the drain-turn
              // post-loop branch — see emitStructuredSuccess above.
              // Awaited, so the run's finally closes the Mods after it.
              // 1 回限りの終端契約。実行中のバックグラウンドエージェントを中断し、その終端の
              // task_notification イベントが届くまで少し待ってから、構造化された成功エンベロープを出す。
              // drain ターン後の分岐と同じヘルパー（上の emitStructuredSuccess 参照）。
              // await しているので、実行の finally はこの後で Mod を閉じる。
              return await emitStructuredSuccess();
            }
            if (
              repeatedDuplicateProviderToolCall &&
              toolResponseParts.length === 0
            ) {
              loopDetectedMessage = emitLoopDetectedMessage(
                config,
                PROVIDER_DUPLICATE_ID_LOOP_STOP,
              );
              return await emitLoopDetectedResult();
            }
            // 【補足】ツールがターン終了を要求し（terminateTurn）、Goal ターン中なら、ツール結果を履歴に
            // 追加してその Goal ターンを閉じ、次の Goal 継続ターンがキューにあればそれを開始する。
            if (terminateTurn && activeGoalTurn) {
              await modTurn?.complete();
              llmClient.addHistory({
                role: 'user',
                parts: toolResponseParts,
              });
              await config.getChatRecordingService?.()?.flush();
              await finishGoalTurn(activeGoalTurn);
              activeGoalTurn = undefined;
              selectActiveInteraction(currentPromptId);
              endActiveInteraction('ok');
              const nextGoalTurn = queuedGoalTurns.shift();
              if (nextGoalTurn) {
                teammateTurnActive = false;
                activeGoalTurn = nextGoalTurn;
                markGoalTurnDelivered(nextGoalTurn);
                isFirstGoalSegment = true;
                currentMessages = [
                  {
                    role: 'user',
                    parts: buildGoalContinuationParts(
                      nextGoalTurn,
                      config.getToolRegistry?.(),
                    ),
                  },
                ];
                hasUnsentToolResponse = false;
                continue;
              }
              shouldFinalizeTurn = true;
            }
            if (!shouldFinalizeTurn) {
              currentMessages = [{ role: 'user', parts: toolResponseParts }];
              hasUnsentToolResponse = true;
            }
          }
        }
        if (shouldFinalizeTurn) {
          // The turn ended; a subsequent foreground turn must not inherit a
          // teammate turn's registered prompt id (R8-F2).
          // ターンが終わった。後続のフォアグラウンドのターンがチームメイトのターンで登録された prompt id を
          // 引き継いではならない（R8-F2）。
          // 【補足】ここからターン終了処理: Goal ターンの完了 → チームメイト待ち → 中断確認 →
          // ローカルキュー（通知・cron・Mod プロンプト）の drain → result 出力、の順に進む。
          teammateTurnActive = false;
          await modTurn?.complete();
          if (activeGoalTurn) {
            const completedGoalTurn = activeGoalTurn;
            await config.getChatRecordingService?.()?.flush();
            await finishGoalTurn(completedGoalTurn);
            if (activeGoalTurn === completedGoalTurn) {
              activeGoalTurn = undefined;
            }
            selectActiveInteraction(currentPromptId);
            endActiveInteraction('ok');
            const nextGoalTurn = queuedGoalTurns.shift();
            if (nextGoalTurn) {
              activeGoalTurn = nextGoalTurn;
              markGoalTurnDelivered(nextGoalTurn);
              isFirstGoalSegment = true;
              currentMessages = [
                {
                  role: 'user',
                  parts: buildGoalContinuationParts(
                    nextGoalTurn,
                    config.getToolRegistry?.(),
                  ),
                },
              ];
              hasUnsentToolResponse = false;
              continue;
            }
          }

          // No more tool calls — check if teammates are active.
          // ツール呼び出しはもうない — 動作中のチームメイトがいるか確認する。
          const teamManager = config.getTeamManager();
          if (teamManager?.hasActiveTeammates()) {
            // If all remaining teammates are stalled, abort them,
            // inject a final status, and let the leader wrap up.
            // 残っているチームメイトが全員停滞していれば、それらを中断し、最終状態を差し込んで、
            // リーダーに締めくくらせる。
            if (teamManager.allRemainingStalled()) {
              teamManager.abortStalledTeammates();
              const status = teamManager.buildTeamStatusSummary();
              pendingTeammateMessages.push(status);
              continue;
            }

            // Wait for messages or termination. On timeout,
            // wait again — don't inject status summaries that
            // cause the leader to poll task_list in a loop.
            // Only break out when a real message arrives or
            // all teammates finish.
            // メッセージか終了を待つ。タイムアウトしたら再び待つ — 状態の要約を差し込むと、リーダーが
            // task_list をループでポーリングする原因になるのでしない。実際のメッセージが届くか、
            // チームメイト全員が終わったときだけ抜ける。
            while (
              teamManager.hasActiveTeammates() &&
              !abortController.signal.aborted
            ) {
              if (pendingTeammateMessages.length > 0) {
                break;
              }
              if (teamManager.allRemainingStalled()) {
                teamManager.abortStalledTeammates();
                const status = teamManager.buildTeamStatusSummary();
                pendingTeammateMessages.push(status);
                break;
              }
              const waitResult = await teamManager.waitForTeammateActivity(
                undefined,
                abortController.signal,
              );
              // Without this log a per-call 120s timeout silently
              // retries until the 600s stall threshold trips —
              // making "teammate stuck" debugging painful in
              // production. `terminated`/`aborted` exit on their
              // own through the loop conditions, so logging
              // `timeout` is enough.
              // このログがないと、呼び出しごとの 120 秒タイムアウトが 600 秒の停滞しきい値に達するまで
              // 黙って再試行され、本番での「チームメイトが止まった」問題のデバッグがつらくなる。
              // `terminated`/`aborted` はループ条件によって自然に抜けるので、`timeout` だけログに出せば十分。
              if (waitResult === 'timeout') {
                debugLogger.warn(
                  '[runNonInteractive] waitForTeammateActivity timed ' +
                    'out (120s); will continue waiting until stall ' +
                    'threshold or messages arrive.',
                );
              }
            }

            // Drain messages and loop back.
            // メッセージを取り込むためにループの先頭へ戻る。
            if (pendingTeammateMessages.length > 0) {
              continue;
            }
            // All terminated with no messages — fall through.
            // メッセージなしで全員が終了した — そのまま下へ進む。
          }

          // If the session was aborted (e.g. Ctrl+C), stop
          // immediately instead of falling through to the
          // success path.
          // セッションが中断された（例: Ctrl+C）なら、成功経路に進まずすぐに止める。
          if (abortController.signal.aborted) {
            await routeAbort();
          }

          // Force one final inbox drain before deciding to exit.
          // A teammate may have written its final send_message
          // and gone IDLE between the last 500ms poll and now —
          // without this, that message is lost.
          // 終了を決める前に、最後にもう一度受信箱（inbox）を強制的に取り込む。最後の 500ms ごとの
          // ポーリングから今までの間に、チームメイトが最後の send_message を書いて IDLE になった
          // 可能性がある — これがないとそのメッセージは失われる。
          if (teamManager) {
            await teamManager.drainLeaderInbox();
          }

          // Also drain any final teammate messages.
          // 最後のチームメイトのメッセージがあればそれも取り込む。
          if (pendingTeammateMessages.length > 0) {
            continue;
          }

          // Drain-turns count toward getMaxSessionTurns() for symmetry with the main
          // loop — otherwise a looping cron or a model that keeps replying to
          // notifications could exceed the cap silently in headless runs.
          // drain ターンもメインループと対称に getMaxSessionTurns() の対象として数える — そうしないと、
          // ループする cron や通知に返信し続けるモデルが、ヘッドレス実行で黙って上限を超えかねない。
          // 【補足】drainBatch(start): localQueue[start] から始まる同種の要素をまとめて 1 つのターンとして
          // LLM に送り、ツール呼び出しがなくなるまで（ターン内のラウンドを）回す。
          const drainBatch = async (start: number) => {
            // Batch contiguous ready items of the same type. Cron prompts
            // run individually for their own preprocessing and approvals.
            // 連続していて準備ができた同種の要素をまとめる。cron プロンプトは独自の前処理と承認があるので
            // 個別に実行する。
            // 【補足】まとめる条件: 同じ sendMessageType・同じ todoWorkChainId・isReadyForModel が真。
            // Mod のプロンプトもまとめない。
            const first = localQueue[start]!;
            const targetType = first.sendMessageType;
            let end = start + 1;
            if (targetType !== SendMessageType.Cron && !first.modPrompt) {
              while (
                end < localQueue.length &&
                localQueue[end]!.sendMessageType === targetType &&
                localQueue[end]!.todoWorkChainId === first.todoWorkChainId &&
                isReadyForModel(localQueue[end]!)
              ) {
                end++;
              }
            }
            const batch = localQueue
              .splice(start, end - start)
              .filter((item) => !isCancelledMonitorEvent(item));

            if (batch.length === 0) return;

            for (const queueItem of batch) {
              emitNotificationToSdk(queueItem);
            }
            if (batch[0]?.modPrompt) emitModPromptToSdk(batch[0].modPrompt);

            const item = {
              displayText: batch.map((i) => i.displayText).join('; '),
              modelText: batch.map((i) => i.modelText).join('\n\n'),
              sendMessageType: targetType,
              todoWorkChainId: batch[0]?.todoWorkChainId,
            };
            const modPrompt = batch[0]?.modPrompt;

            turnCount++;
            await enforceSessionTurnLimit(false);

            const itemParts = deferredReminder
              ? (withReminder(
                  [{ text: item.modelText }],
                  deferredReminder,
                ) as Part[])
              : [{ text: item.modelText }];
            deferredReminder = undefined;
            let itemMessages: Content[] = [{ role: 'user', parts: itemParts }];
            let itemIsFirstTurn = true;
            let itemModelOverride: string | undefined;
            const itemPromptId = `${prompt_id}/automatic/${turnCount}`;
            let itemTurn: ModTurn | undefined;
            const firstOptions: SendMessageOptions = modPrompt
              ? {
                  type: SendMessageType.UserQuery,
                  modelOverride: itemModelOverride,
                  submittedPrompt: modPrompt.text,
                  submittedByMod: modPrompt.plugin,
                  ...(modPrompt.asUser && { submittedAsUser: true }),
                  // Recall looks for what the Mod asked, not the frame.
                  // メモリの想起（recall）では、枠組みではなく Mod が尋ねた内容そのものを検索する。
                  memoryRecallQuery: modPrompt.text,
                  ...(modPrompt.context?.length && {
                    promptContext: modPrompt.context,
                  }),
                  ...(modSession && {
                    onPromptAdmitted: () => {
                      itemTurn = modTurn = modSession.startTurn(
                        modPrompt.text,
                        abortController.signal,
                        () => {
                          if (abortController.signal.aborted) return false;
                          abortController.abort(new ModTurnAbortedError());
                          return true;
                        },
                        itemPromptId,
                      );
                    },
                  }),
                }
              : {
                  type: item.sendMessageType,
                  modelOverride: itemModelOverride,
                  notificationDisplayText: item.displayText,
                  todoWorkChainId: item.todoWorkChainId,
                };

            if (sharedAgentLoop) {
              const result = await runOnSharedLoop(
                {
                  parts: itemMessages[0]?.parts || [],
                  promptId: itemPromptId,
                  options: firstOptions,
                },
                {
                  setModelOverride: (override) => {
                    if (
                      itemModelOverride?.endsWith('\0') &&
                      itemModelOverride !== override
                    ) {
                      return false;
                    }
                    itemModelOverride = override;
                    return true;
                  },
                  nextRound: (_round, parts) => ({
                    parts,
                    promptId: itemPromptId,
                    options: {
                      type: SendMessageType.ToolResult,
                      modelOverride: itemModelOverride,
                    },
                  }),
                  endsOnTerminateTurn: () => false,
                  onRoundStart: (round) =>
                    selectActiveInteraction(itemPromptId, round === 0),
                  onAbort: () => {
                    flushQueuedNotificationsToSdk(localQueue);
                    finalizeOneShotMonitors();
                  },
                  onEvent: (event) => itemTurn?.saw(event),
                  tracksPreview: false,
                },
              );
              if (result.reason === 'duplicate_provider_call') {
                loopDetectedMessage = emitLoopDetectedMessage(
                  config,
                  PROVIDER_DUPLICATE_ID_LOOP_STOP,
                );
                loopDetected = true;
              } else if (result.reason === 'cancelled') {
                await routeAbort();
              } else if (result.reason === 'max_session_turns') {
                await exitForSessionTurnLimit();
              }
              // A duplicate provider call raises no LoopDetected event, so the
              // turn ends as an error here, as it does on the legacy loop.
              // プロバイダーの重複呼び出しは LoopDetected イベントを発生させないので、従来ループと同様に
              // ここでターンをエラーとして終える。
              await itemTurn?.complete(
                result.reason === 'duplicate_provider_call'
                  ? 'error'
                  : undefined,
              );
              return;
            }

            while (true) {
              const itemToolCallRequests: ToolCallRequestInfo[] = [];
              const itemApiStartTime = Date.now();
              selectActiveInteraction(itemPromptId, itemIsFirstTurn);
              const itemStream = llmClient.sendMessageStream(
                itemMessages[0]?.parts || [],
                abortController.signal,
                itemPromptId,
                itemIsFirstTurn
                  ? { ...firstOptions, modelOverride: itemModelOverride }
                  : {
                      type: SendMessageType.ToolResult,
                      modelOverride: itemModelOverride,
                    },
              );
              itemIsFirstTurn = false;

              adapter.startAssistantMessage();

              for await (const event of itemStream) {
                captureActiveInteractionOwner();
                if (abortController.signal.aborted) {
                  // Pair the startAssistantMessage() above so stream-json
                  // mode doesn't leave an unterminated message_start, then
                  // route through `routeAbort` so a budget overrun in the
                  // final drain item surfaces as exit code 55 instead of
                  // being silently swallowed by the outer success path
                  // (drain-loop fall-through; see issue #4103 review).
                  //
                  // Also flush queued task notifications and finalize
                  // one-shot monitors here. Previously this site used a
                  // bare `return` and let control fall through to the
                  // outer holdback loop, which did the flushing before
                  // exiting; routing through `routeAbort` skips that
                  // path, so we re-do it inline to preserve the
                  // task_started↔task_notification pairing invariant.
                  //
                  // 日本語
                  // 上の startAssistantMessage() と対にして stream-json モードで閉じられていない
                  // message_start が残らないようにし、そのうえで `routeAbort` を通す。こうすると最後の drain
                  // 要素で起きた予算超過が、外側の成功経路に黙って飲み込まれる（drain ループからの
                  // 素通り。issue #4103 のレビュー参照）のではなく、終了コード 55 として表に出る。
                  //
                  // また、キューされたタスク通知の flush とワンショットの Monitor の確定もここで行う。
                  // 以前この箇所は素の `return` を使い、制御を外側の待機（holdback）ループに流して、そこで
                  // 終了前に flush していた。`routeAbort` を通すとその経路を飛ばすので、
                  // task_started↔task_notification の対応という不変条件を保つため、ここでやり直す。
                  adapter.finalizeAssistantMessage();
                  flushQueuedNotificationsToSdk(localQueue);
                  finalizeOneShotMonitors();
                  await routeAbort();
                }
                discardAbandonedAttempt(event, itemToolCallRequests);
                itemTurn?.saw(event);
                adapter.processEvent(event);
                if (
                  event.type === LlmEventType.HookSystemMessage &&
                  outputFormat === OutputFormat.TEXT
                ) {
                  process.stderr.write(
                    `${sanitizeTerminalText(event.value)}\n`,
                  );
                }
                if (event.type === LlmEventType.ToolCallRequest) {
                  itemToolCallRequests.push(event.value);
                }
                if (event.type === LlmEventType.LoopDetected) {
                  if (!loopDetected) {
                    loopDetectedMessage = emitLoopDetectedMessage(
                      config,
                      event.value,
                    );
                  }
                  loopDetected = true;
                }
                if (event.type === LlmEventType.Error) {
                  const errorText = parseAndFormatApiError(
                    event.value.error,
                    config.getContentGeneratorConfig()?.authType,
                    outputFormat === OutputFormat.TEXT ? t : undefined,
                  );
                  if (outputFormat === OutputFormat.TEXT) {
                    process.stderr.write(`${errorText}\n`);
                  }
                  // See the matching main-stream branch above.
                  // 上のメインストリーム側の対応する分岐を参照。
                  throw new AlreadyReportedError(errorText);
                }
              }
              captureActiveInteractionOwner();

              adapter.finalizeAssistantMessage();
              totalApiDurationMs += Date.now() - itemApiStartTime;

              if (loopDetected) {
                return;
              }

              if (itemToolCallRequests.length > 0) {
                // Same shared dispatch as the main-turn loop. The only
                // call-site difference is `itemModelOverride` is local to
                // the drain item (so the next iteration's
                // sendMessageStream picks up the per-item override),
                // while the main loop binds to the session-scoped
                // `modelOverride`.
                // メインターンのループと同じ共通ディスパッチ。呼び出し箇所の違いは、`itemModelOverride` が
                // drain 要素ローカルである（次の周回の sendMessageStream が要素ごとの上書きを使う）のに対し、
                // メインループはセッションスコープの `modelOverride` に束縛する点だけ。
                const {
                  responseParts: itemToolResponseParts,
                  repeatedDuplicateProviderToolCall,
                } = await processToolCallBatch(
                  itemToolCallRequests,
                  (override) => {
                    if (
                      itemModelOverride?.endsWith('\0') &&
                      itemModelOverride !== override
                    ) {
                      return false;
                    }
                    itemModelOverride = override;
                    return true;
                  },
                );

                if (structuredSubmission !== undefined) {
                  // Stop processing further turns for this drain item;
                  // the post-drain code will emit the terminal result.
                  // この drain 要素ではこれ以上ターンを処理しない。終端の result は drain 後のコードが出す。
                  return;
                }
                if (
                  repeatedDuplicateProviderToolCall &&
                  itemToolResponseParts.length === 0
                ) {
                  loopDetectedMessage = emitLoopDetectedMessage(
                    config,
                    PROVIDER_DUPLICATE_ID_LOOP_STOP,
                  );
                  loopDetected = true;
                  return;
                }
                itemMessages = [{ role: 'user', parts: itemToolResponseParts }];
              } else {
                break;
              }
            }
            await itemTurn?.complete();
          };

          // Single-flight drain: concurrent callers wait for the running drain so
          // cron jobs firing mid-stream don't produce overlapping turns.
          //
          // Clear via outer `.finally()` rather than inside the async body: when the
          // queue is empty the body runs synchronously, so an inner finally would
          // null the slot BEFORE the outer `drainPromise = p` assignment and leave
          // it stuck forever.
          //
          // 日本語
          // 単一実行（single-flight）の drain: 同時に呼んだ側は実行中の drain を待つので、ストリームの途中で
          // 発火した cron ジョブが重なったターンを生むことはない。
          //
          // スロットのクリアは async 本体の中ではなく外側の `.finally()` で行う。キューが空のとき本体は
          // 同期的に最後まで実行される（最初の await に達しないため）ので、
          // 内側の finally だと外側の `drainPromise = p` の代入より「前に」スロットを null にしてしまい、
          // スロットが永遠に埋まったままになる。
          let drainPromise: Promise<void> | null = null;
          const drainLocalQueue = (): Promise<void> => {
            if (drainPromise) return drainPromise;
            const p = (async () => {
              while ((pullModPrompts(), localQueue.length > 0)) {
                if (loopDetected) return;
                // Stop draining once a queued item's structured_output
                // call captured the terminal contract — no point running
                // more queued prompts that can't influence the result.
                // キューの要素の structured_output 呼び出しが終端の契約を捕捉したら drain をやめる —
                // 結果に影響し得ないキューのプロンプトをさらに実行する意味はない。
                if (structuredSubmission !== undefined) return;
                const start = localQueue.findIndex(isReadyForModel);
                if (start < 0) return;
                await drainBatch(start);
              }
            })();
            drainPromise = p;
            void p.finally(() => {
              if (drainPromise === p) drainPromise = null;
            });
            return p;
          };

          // Start cron scheduler — fires enqueue onto the shared queue.
          // Durable support is fully enabled: file tasks load, the lock
          // is acquired or probed, and missed one-shots are detected —
          // start() below flushes them onto the queue so they execute
          // during this run. The hold-open stays keyed on session-only
          // jobs (plus gates already running), so durable jobs never pin
          // the process: once session jobs, running gates and the drain
          // are done, stop() releases the lock and the run exits;
          // durable jobs persist for a future owning session.
          // cron スケジューラーを開始する — 発火したジョブは共有キューに積まれる。
          // 永続（durable）サポートは完全に有効: ファイルのタスクを読み込み、ロックを取得または確認し、
          // 実行し損ねた一回限りのジョブを検出する — 下の start() がそれらをキューに流し、この実行中に
          // 処理させる。実行を開いたままにする条件はセッション専用ジョブ（と既に実行中のゲート）だけに
          // 基づくので、永続ジョブがプロセスを引き留めることはない。セッションジョブ・実行中のゲート・drain が
          // 終われば stop() がロックを解放して実行が終了し、永続ジョブは将来それを所有するセッションのために残る。
          const scheduler = !config.isCronEnabled()
            ? null
            : config.getCronScheduler();

          if (scheduler) {
            // A headless run can't expand loop sentinels, so durable loop jobs
            // must be skipped at the scheduler level — firing one here would
            // stamp+persist its lastFiredAt while the work is skipped (see
            // skipHeadlessLoopSentinel), silently consuming a tick the owning
            // interactive session should run. Set BEFORE enableDurable so a
            // buffered catch-up flush at start() honors it too.
            // ヘッドレス実行ではループのセンチネルを展開できないので、永続のループジョブはスケジューラーの
            // レベルでスキップしなければならない — ここで発火させると、処理はスキップされるのに lastFiredAt が
            // 記録・保存され（skipHeadlessLoopSentinel 参照）、所有する対話セッションが実行すべきティックを
            // 黙って消費してしまう。start() でのバッファ済みの追いつき（catch-up）flush にも適用されるよう、
            // enableDurable より「前に」設定する。
            scheduler.setSkipDurableFire((job) =>
              isHeadlessLoopSentinel(job.prompt),
            );
            // Durable tasks live under ~/.qwen (user-owned, not in the
            // working tree), so no folder-trust gate is needed here.
            // 永続タスクは ~/.qwen 配下（ユーザー所有で作業ツリー外）にあるので、ここでフォルダー信頼（folder-trust）の
            // ゲートは不要。
            await scheduler
              .enableDurable(config.getSessionId())
              .catch((err) => {
                debugLogger.warn(
                  `Durable cron init failed — persistent tasks will not fire in this run: ${err}`,
                );
              });
            await new Promise<void>((resolve, reject) => {
              // Resolve on SIGINT/SIGTERM too — recurring cron jobs never
              // drop scheduler.sessionSize to 0 on their own, so without
              // this the hold-back loop below is unreachable after an abort.
              // SIGINT/SIGTERM でも resolve する — 繰り返しの cron ジョブは自分では scheduler.sessionSize を
              // 0 にしないので、これがないと中断後に下の待機ループへ到達できない。
              // 【補足】この Promise は「cron の処理がすべて終わるまで」実行を引き留める。resolve 条件は
              // 中断・ループ検出・structured_output の確定・セッションジョブ全消化（checkCronDone）のいずれか。
              const onAbort = () => {
                scheduler.stop();
                resolve();
              };
              if (abortController.signal.aborted) {
                onAbort();
                return;
              }
              abortController.signal.addEventListener('abort', onAbort, {
                once: true,
              });

              const checkCronDone = () => {
                if (loopDetected) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                  return;
                }
                // A drain-turn structured_output makes the rest of the
                // cron schedule moot: we already have a terminal result
                // and the post-drain emit is about to fire. Stop the
                // scheduler so no further jobs enqueue.
                // drain ターンで structured_output が出たら、残りの cron スケジュールは意味がない。既に終端の
                // 結果があり、drain 後の出力がまもなく行われる。これ以上ジョブがキューに積まれないよう
                // スケジューラーを止める。
                if (structuredSubmission !== undefined) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                  return;
                }
                // A gate still running is a fire already consumed — durable
                // ones too (a flushed catch-up is stamped before its gate
                // decides) — so stopping here would abort it and lose the
                // slot. Its settlement re-checks through onFire or the
                // gate-skipped listener.
                // 実行中のゲートは既に消費された発火である — 永続のものも同様（flush された追いつき発火は
                // ゲートが判断する前に記録される） — ので、ここで止めるとそれを中断してその枠を失う。
                // その決着時には onFire か gate-skipped リスナー経由で再チェックされる。
                if (
                  scheduler.sessionSize === 0 &&
                  !scheduler.hasGatesInFlight() &&
                  !drainPromise
                ) {
                  abortController.signal.removeEventListener('abort', onAbort);
                  scheduler.stop();
                  resolve();
                }
              };

              // Propagate drain failures. Without this, a rejected
              // drainLocalQueue() (e.g. a text-mode API error surfacing
              // out of drainBatch) would be swallowed by `void` and
              // checkCronDone would never fire — hanging the run.
              // drain の失敗を伝播させる。これがないと、拒否された drainLocalQueue()（例: drainBatch から
              // 上がってきたテキストモードの API エラー）が `void` で握りつぶされ、checkCronDone が
              // 二度と呼ばれず実行が止まったままになる。
              const onDrainError = (err: unknown) => {
                abortController.signal.removeEventListener('abort', onAbort);
                scheduler.stop();
                reject(err);
              };

              // A gate that settles quietly reaches no consumer, so nothing
              // above would re-check after the final fire of a one-shot or
              // an expiring recurring job; the scheduler reports it here.
              // 静かに決着したゲートはどの消費者にも届かないので、一回限りのジョブや期限切れになる繰り返し
              // ジョブの最後の発火の後、上のどれも再チェックしない。スケジューラーはそれをここで知らせる。
              scheduler.setGateSkippedListener(checkCronDone);
              scheduler.start((job: CronJob) => {
                // A bare loop sentinel can't expand in a headless run, so the
                // tick is skipped. skipHeadlessLoopSentinel also deletes a
                // recurring session job so it stops re-firing and sessionSize
                // can fall to zero — otherwise checkCronDone never resolves and
                // the run hangs. Full headless loop support is a follow-up.
                // 素のループセンチネルはヘッドレス実行では展開できないので、そのティックはスキップする。
                // skipHeadlessLoopSentinel は繰り返しのセッションジョブも削除し、再発火を止めて sessionSize が
                // 0 まで下がれるようにする — そうしないと checkCronDone が resolve せず実行が止まったままになる。
                // ヘッドレスでのループの完全サポートは今後の対応。
                if (skipHeadlessLoopSentinel(scheduler, job)) {
                  checkCronDone();
                  return;
                }
                const label = job.prompt.slice(0, 40);
                localQueue.push({
                  displayText: `${job.cronExpr === '@wakeup' ? 'Loop' : 'Cron'}: ${label}`,
                  modelText: job.prompt,
                  sendMessageType: SendMessageType.Cron,
                  todoWorkChainId: job.todoWorkChainId,
                });
                drainLocalQueue().then(checkCronDone, onDrainError);
              });

              // Check immediately in case jobs were already deleted
              // ジョブが既に削除されている場合に備えてすぐに確認する
              checkCronDone();
            });
          }

          // Wait for background work before emitting the final result.
          // 最終 result を出す前にバックグラウンドの処理を待つ。
          // 【補足】100ms ごとに、キューの drain → 終了条件（未確定タスクなし・実行中ワークフローなし・
          // キュー空）の確認、を繰り返すポーリングループ。
          while (true) {
            if (abortController.signal.aborted) {
              registry.abortAll();
              // Flush queued terminal notifications before routeAbort
              // exits so stream-json consumers always see a task_notification
              // paired with every task_started.
              // routeAbort が終了する前に、キュー済みの終端通知を flush する。こうすれば stream-json の
              // 利用者は、すべての task_started と対になる task_notification を必ず受け取れる。
              flushQueuedNotificationsToSdk(localQueue);
              finalizeOneShotMonitors();
              await routeAbort();
            }
            // Once we enter the final holdback loop, monitor events should no
            // longer extend one-shot runtime. Already-queued events still drain
            // through the model, but later monitor output is SDK-only.
            // 最後の待機ループに入ったら、Monitor のイベントでワンショット実行の時間を延ばすべきではない。
            // 既にキューにあるイベントはモデルを通して drain されるが、以降の Monitor 出力は SDK 向けのみとなる。
            captureMonitorTurnsInLocalQueue = false;
            await drainLocalQueue();
            if (loopDetected) return await emitLoopDetectedResult();
            // A drain-turn structured_output captured the terminal
            // contract — bail out of the holdback loop early and let the
            // post-loop code emit the success result.
            // drain ターンの structured_output が終端の契約を捕捉した — 待機ループを早めに抜け、
            // ループ後のコードに成功の result を出させる。
            if (structuredSubmission !== undefined) break;
            // Wait for every background task's terminal notification, not
            // just the running ones: cancel() marks status 'cancelled'
            // synchronously but the notification is emitted later by the
            // natural handler, and SDK consumers need every task_started
            // paired with one. Monitors are different: they intentionally
            // continue in the background, so final result emission is not
            // gated on monitor lifetime.
            // A workflow that reported completion can still be writing its
            // snapshot and removing its checkpoint.
            // 実行中のものだけでなく、すべてのバックグラウンドタスクの終端通知を待つ。cancel() はステータスを
            // 同期的に 'cancelled' にするが、通知は後で本来のハンドラーが発行し、SDK 利用者はすべての
            // task_started がそれと対になっていることを必要とする。Monitor は異なり、意図的にバックグラウンドで
            // 動き続けるので、最終 result の出力は Monitor の寿命を待たない。
            // 完了を報告したワークフローも、まだスナップショットを書き込みチェックポイントを削除している
            // 最中かもしれない（ハンドルが残っている間は待つ）。
            if (
              !registry.hasUnfinalizedTasks() &&
              !workflowRegistry.hasRunningEntries() &&
              !workflowRegistry
                .list()
                .some(
                  ({ runId, status }) =>
                    (status === 'completed' || status === 'failed') &&
                    workflowRegistry.getHandle(runId),
                ) &&
              localQueue.length === 0
            )
              break;
            await new Promise((r) => setTimeout(r, 100));
          }

          finalizeOneShotMonitors();

          const metrics = uiTelemetryService.getMetrics();
          const usage = computeUsageFromMetrics(metrics);
          // Get stats for JSON format output
          // JSON 形式の出力用に統計を取得する
          const stats =
            outputFormat === OutputFormat.JSON
              ? uiTelemetryService.getMetrics()
              : undefined;

          // A drain-turn structured_output captured the terminal contract
          // — emit the structured success envelope rather than falling
          // through to the "Model produced plain text..." failure path.
          // Same helper as the main-turn path; recomputes its own
          // metrics snapshot after the holdback so any task notifications
          // that landed during shutdown contribute to the totals.
          // drain ターンの structured_output が終端の契約を捕捉した — 「Model produced plain text...」の
          // 失敗経路に進まず、構造化された成功エンベロープを出す。メインターンの経路と同じヘルパーで、
          // 待機の後で独自にメトリクスのスナップショットを取り直すので、終了処理中に届いたタスク通知も
          // 集計に反映される。
          if (structuredSubmission !== undefined) {
            // Awaited, so the run's finally closes the Mods after it.
            // await しているので、実行の finally はこの後で Mod を閉じる。
            return await emitStructuredSuccess();
          }

          // --json-schema contract: the model MUST terminate via the
          // structured_output tool. Reaching this branch means it emitted
          // plain text instead — surface as an error rather than silently
          // returning whatever free-form summary the adapter collected.
          // Returning a non-zero exit code (rather than throwing) avoids
          // the outer catch re-emitting the result a second time.
          // --json-schema の契約: モデルは structured_output ツールで終了しなければならない（MUST）。
          // この分岐に来たということは、代わりにプレーンテキストを出したということ — アダプターが集めた
          // 自由形式の要約を黙って返すのではなく、エラーとして表に出す。throw ではなく 0 以外の終了コードを
          // 返すことで、外側の catch が result をもう一度出してしまうのを避ける。
          if (config.getJsonSchema()) {
            // Enrich the static contract message with diagnostic context:
            // turn count (how many tries the model got) + a preview of
            // what it actually said (truncated). Operators debugging a
            // headless run shouldn't have to scrape `--output-format
            // json` to understand why the contract failed.
            // 固定の契約メッセージに診断用の文脈を加える: ターン数（モデルが何回試せたか）と、実際に
            // 言った内容のプレビュー（切り詰め済み）。ヘッドレス実行をデバッグする運用者が、契約が失敗した
            // 理由を知るために `--output-format json` の出力を掘り返さなくて済むようにする。
            const previewSnippet = plainTextPreview.trim();
            const previewSuffix = previewSnippet
              ? ` Output preview (${plainTextPreview.length}${
                  plainTextPreview.length >= PLAIN_TEXT_PREVIEW_LIMIT ? '+' : ''
                } chars): ${JSON.stringify(previewSnippet)}.`
              : '';
            const errorMessage =
              `Model produced plain text instead of calling the structured_output tool as required by --json-schema after ${turnCount} turn(s).` +
              previewSuffix;
            endActiveInteraction('error', {
              errorMessage: 'model did not produce structured output',
              errorType: 'structured_output_missing',
            });
            await emitResult({
              isError: true,
              durationMs: Date.now() - startTime,
              apiDurationMs: totalApiDurationMs,
              numTurns: turnCount,
              errorMessage,
              usage,
              stats,
            });
            return 1;
          }

          await emitResult({
            isError: false,
            durationMs: Date.now() - startTime,
            apiDurationMs: totalApiDurationMs,
            numTurns: turnCount,
            usage,
            stats,
          });
          return 0;
        }
      }
    } catch (error) {
      // 【補足】実行中のあらゆる例外（API エラー、中断、予算超過、入力エラーなど）がここに集まる。
      // 手順: テレメトリの span を閉じる → Goal ターンを安全側で閉じる → アシスタントメッセージと通知を
      // 確定 → エラーの result を出す → 回復可能な中断なら終了コード 130 を返し、予算超過なら
      // handleBudgetExceededError（終了コード 55）、それ以外は handleError に任せる。
      const budgetExceeded = budgetEnforcer.getExceeded();
      const failureMessage =
        error instanceof Error ? error.message : String(error);
      endActiveInteraction(
        budgetExceeded || !abortController.signal.aborted
          ? 'error'
          : 'cancelled',
        {
          ...(budgetExceeded
            ? {
                errorMessage: budgetExceeded.message,
                errorType: 'run_budget_exceeded',
              }
            : abortController.signal.aborted
              ? {}
              : {
                  errorMessage: 'headless invocation failed',
                  errorType: getErrorType(error),
                }),
        },
      );
      await failClosedActiveGoalTurn(
        error instanceof Error
          ? error.message
          : 'Headless Goal execution failed',
        budgetExceeded
          ? goalPauseReasonForRunBudget(budgetExceeded.kind)
          : undefined,
      );
      // Ensure message_start / message_stop (and content_block events) are
      // properly paired even when an error aborts the turn mid-stream.
      // The call is safe when no message was started (throws → caught) or
      // when already finalized (idempotent guard inside the adapter).
      // エラーでターンがストリームの途中で中断した場合でも、message_start / message_stop（と content_block
      // イベント）が正しく対になるようにする。メッセージが開始されていない場合（throw → catch される）や、
      // 既に確定済みの場合（アダプター内の冪等ガード）でも、この呼び出しは安全。
      try {
        adapter.finalizeAssistantMessage();
      } catch {
        // Expected when no message was started or already finalized
        // メッセージが開始されていないか確定済みの場合は想定どおり
      }

      flushQueuedNotificationsToSdk(localQueue);
      finalizeOneShotMonitors();

      // If a run-level budget tripped during an awaited stream / tool
      // call, the underlying fetch's AbortError lands here before our
      // explicit `routeAbort` sites can fire. Capture the reason so we
      // can (a) include the friendly "Run aborted: …" message in the
      // adapter's terminal result envelope (STREAM_JSON consumers
      // depend on that envelope to close the stream cleanly) and (b)
      // exit with the budget handler's exit code 55 instead of the
      // generic `handleError` exit code 1 from a raw "AbortError".
      // await 中のストリーム / ツール呼び出しの最中に実行単位の予算を超えた場合、下層の fetch の AbortError は
      // 明示的な `routeAbort` の箇所が動くより先にここに届く。理由を捕捉して、(a) アダプターの終端 result
      // エンベロープに分かりやすい「Run aborted: …」メッセージを含められるように（STREAM_JSON の利用者は
      // ストリームをきれいに閉じるためにそのエンベロープに依存している）、(b) 生の「AbortError」による
      // 汎用の `handleError` の終了コード 1 ではなく、予算ハンドラーの終了コード 55 で終了できるようにする。
      // 【注意: 実装との差異】予算超過の理由の捕捉はこの catch 冒頭の `budgetExceeded` で行われており、
      // コメント直下のコードが計算しているのは回復可能な中断かどうか（recoverableCancellation）である。
      const recoverableCancellation =
        !budgetExceeded &&
        abortController.signal.reason instanceof TurnInterruptedError &&
        (options.recoverableCancellation === true ||
          abortController.signal.reason instanceof ModTurnAbortedError);

      // For JSON and STREAM_JSON modes, compute usage from metrics
      // JSON / STREAM_JSON モード用に、メトリクスから使用量を計算する
      const message = budgetExceeded
        ? budgetExceeded.message
        : recoverableCancellation
          ? abortController.signal.reason.message
          : failureMessage;
      const metrics = uiTelemetryService.getMetrics();
      const usage = computeUsageFromMetrics(metrics);
      // Get stats for JSON format output
      // JSON 形式の出力用に統計を取得する
      const stats =
        outputFormat === OutputFormat.JSON
          ? uiTelemetryService.getMetrics()
          : undefined;

      // In TEXT mode the adapter's emitResult writes errorMessage straight
      // to stderr, which would duplicate the line the stream-error handler
      // has already printed. AlreadyReportedError marks the case where the
      // user-facing line is already on the wire — skip the adapter call
      // entirely in that case so we don't emit a phantom blank line.
      // JSON / STREAM_JSON modes still emit normally; the adapter is the
      // primary output channel there, not a duplicate of stderr.
      // TEXT モードではアダプターの emitResult が errorMessage を直接 stderr に書くので、ストリームエラーの
      // ハンドラーが既に表示した行と重複してしまう。AlreadyReportedError はユーザー向けの行が既に出力済み
      // であることを示すので、その場合はアダプターの呼び出しを丸ごと飛ばし、余計な空行を出さないようにする。
      // JSON / STREAM_JSON モードでは通常どおり出力する。そこではアダプターが主な出力経路であり、
      // stderr の重複ではない。
      const isAlreadyReportedError = error instanceof AlreadyReportedError;
      const skipAdapterEmit =
        outputFormat === OutputFormat.TEXT && isAlreadyReportedError;

      // This path must settle independently because skipAdapterEmit bypasses
      // emitResult(), which normally performs the settle step.
      // skipAdapterEmit のときは通常この後始末（settle）を行う emitResult() を通らないので、
      // この経路では独立して後始末を行う必要がある。
      await settleBeforeTerminalOutput();
      try {
        if (!skipAdapterEmit && !resultEmitted) {
          // Wrap in try/catch: emitResult eventually hits stdout.write, which
          // can throw on EPIPE / ERR_STREAM_WRITE_AFTER_END when a piped
          // consumer closes early (`qwen -p ... | head -n 1` is the common
          // case). Letting that throw bubble out skips `handleBudgetExceededError`
          // / `handleError` below, dropping the documented exit code 55
          // contract — precisely when stdout is in trouble. Best-effort emit
          // and continue to the exit handler.
          // try/catch で包む: emitResult は最終的に stdout.write に至り、パイプ先の利用者が早く閉じると
          // EPIPE / ERR_STREAM_WRITE_AFTER_END で throw し得る（`qwen -p ... | head -n 1` がよくある例）。
          // その throw を外に漏らすと下の `handleBudgetExceededError` / `handleError` を飛ばし、
          // ドキュメント化された終了コード 55 の契約が、まさに stdout に問題があるときに失われる。
          // 出力はベストエフォートで行い、終了ハンドラーへ進む。
          await emitResult({
            isError: true,
            durationMs: Date.now() - startTime,
            apiDurationMs: totalApiDurationMs,
            numTurns: turnCount,
            errorMessage: message,
            usage,
            stats,
          });
        } else {
          await drainPendingMemoryTasks();
        }
      } catch (emitErr) {
        if (!abortController.signal.aborted) {
          debugLogger.error(
            `Failed to emit terminal result envelope: ${
              emitErr instanceof Error ? emitErr.message : String(emitErr)
            }`,
          );
        }
      }
      // Preserve terminal output without entering exit cleanup a second time.
      // 終了時の後始末に二度目に入ることなく、終端の出力を保つ。
      if (abortExitCommitted) throw error;
      // Abort or budget expiry can arrive during the memory wait, after the
      // result was written. Re-read the reason without emitting another result.
      // 中断や予算切れは、result を書いた後のメモリ待ちの間に届くこともある。別の result は出さずに
      // 理由を読み直す。
      if (abortController.signal.aborted) {
        try {
          await routeAbort();
        } catch (abortError) {
          if (
            abortError instanceof TurnInterruptedError &&
            abortError === abortController.signal.reason &&
            (options.recoverableCancellation === true ||
              abortError instanceof ModTurnAbortedError)
          ) {
            return 130;
          }
          throw abortError;
        }
      }
      await cancelWorkflowRuns();
      await handleError(
        error,
        config,
        undefined,
        outputFormat === OutputFormat.TEXT ? t : undefined,
      );
    } finally {
      // A prompt a Mod submitted that this run did not start does not wait
      // for the next one, which a stream-json session runs on the same Mods.
      // Mod が投入したがこの実行で開始しなかったプロンプトは、次の実行（stream-json セッションでは
      // 同じ Mod 上で動く）まで持ち越さない。
      // 【補足】finally はここから: 成功・失敗にかかわらず、Mod・Goal・ワークフロー・チーム・予算タイマー・
      // 各レジストリのコールバック・シグナルハンドラー・テレメトリを片付ける。
      modSession?.discardSubmittedPrompts();
      if (ownsModSession) await modSession?.close();
      await modSession?.flushOutput();
      await failClosedActiveGoalTurn(
        'Headless Goal host stopped before its permit was released',
      );
      goalRuntimeUnsubscribe?.();
      goalRuntimeUnsubscribe = undefined;
      goalHostUnbind?.();
      goalHostUnbind = undefined;
      if (workflowApprovalChannelRegistered) {
        config.getWorkflowRunRegistry().setApprovalRequestCallback(undefined);
      }
      cleanupReviewWorktrees();
      unregisterReviewWorktreeCleanup();
      // Unsubscribe the leader message callback and approval
      // listener, but do NOT tear down the team itself — in
      // stream-json sessions the same Config is reused across
      // turns, so the team must survive. Full team cleanup
      // happens via Config.shutdown() / cleanupTeamRuntime()
      // when the session ends.
      // リーダーのメッセージコールバックと承認リスナーの購読は解除するが、チーム自体は破棄しない —
      // stream-json セッションでは同じ Config がターンをまたいで使い回されるので、チームは生き残る必要がある。
      // チームの完全な後始末は、セッション終了時に Config.shutdown() / cleanupTeamRuntime() で行われる。
      config.onTeamManagerChange(null, onTeamManagerChangeHandler);
      if (boundManager) {
        detachFromManager(boundManager);
        boundManager = null;
      }

      // Cancel the wall-clock timer so it doesn't fire after a successful
      // run completes — important for callers (e.g. the `qwen serve`
      // daemon, SDK) that reuse a single process across many runs.
      // 実行が成功裏に終わった後で壁時計タイマーが発火しないよう解除する — 1 つのプロセスを多数の実行で
      // 使い回す呼び出し元（例: `qwen serve` デーモン、SDK）にとって重要。
      budgetEnforcer.stop();
      abortController.signal.removeEventListener('abort', stampBudgetAbort);

      const reg = config.getBackgroundTaskRegistry();
      reg.setNotificationCallback(undefined);
      reg.setRegisterCallback(undefined);
      config.getWorkflowRunRegistry().setCompletionCallback(undefined);
      const monReg = config.getMonitorRegistry();
      // In one-shot (non-Session) runs, abort all running monitors so their
      // piped stdio refs don't keep the Node event loop alive after the result
      // is emitted. Session runs manage monitor lifecycle independently.
      // ワンショット（Session ではない）実行では、実行中の Monitor をすべて中断し、パイプされた stdio の
      // 参照が result の出力後に Node のイベントループを生かし続けないようにする。Session での実行は
      // Monitor のライフサイクルを独自に管理する。
      if (options.captureMonitorNotifications !== false) {
        if (!oneShotMonitorsFinalized) {
          monReg.abortAll({ notify: false });
        }
        monReg.setNotificationCallback(undefined);
      }
      if (options.captureMonitorRegistrations !== false) {
        monReg.setRegisterCallback(undefined);
      }

      unsubscribeRecordingFailure?.();

      process.stdout.removeListener('error', stdoutErrorHandler);
      // Cleanup signal handlers
      // シグナルハンドラーを片付ける
      process.removeListener('SIGINT', shutdownHandler);
      process.removeListener('SIGTERM', shutdownHandler);
      if (isTelemetrySdkInitialized()) {
        await shutdownTelemetry();
      }
    }
    // Unreachable in practice: the catch block awaits handleError() which
    // returns Promise<never> (it always exits the process or rethrows).
    // This return exists only so TS sees the function as total.
    // 実際には到達しない: catch ブロックは Promise<never> を返す handleError() を await する
    // （常にプロセスを終了するか再 throw する）。この return は、TS がこの関数をすべての経路で値を返す
    // ものとみなすためだけにある。
    return 1;
  });
}
