/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { startHookLifecycle } from '../telemetry/hook-lifecycle.js';
import { isShellResultDisplay } from '../utils/shell-result.js';
import type { Config } from '../config/config.js';
import type { HookPlanner, HookEventContext } from './hookPlanner.js';
import { getHookMatcherTarget } from './hookPlanner.js';
import type { HookRunner } from './hookRunner.js';
import type { HookAggregator, AggregatedHookResult } from './hookAggregator.js';
import type { SessionHooksManager } from './sessionHooksManager.js';
import { HookEventName } from './types.js';
import type {
  HookConfig,
  HookInput,
  HookExecutionResult,
  UserPromptSubmitInput,
  UserPromptSource,
  UserPromptExpansionInput,
  StopInput,
  MessageDisplayInput,
  ContextUsageData,
  SessionStartInput,
  SessionEndInput,
  SessionDeleteInput,
  SessionStartSource,
  SessionEndReason,
  AgentType,
  PreToolUseInput,
  PostToolUseInput,
  PostToolUseFailureInput,
  PostToolBatchInput,
  PostToolBatchToolCall,
  PreCompactInput,
  PreCompactTrigger,
  PostCompactInput,
  PostCompactTrigger,
  NotificationInput,
  NotificationType,
  PermissionDeniedInput,
  PermissionDeniedReason,
  PermissionRequestInput,
  PermissionSuggestion,
  SubagentStartInput,
  SubagentStopInput,
  MessagesProvider,
  FunctionHookContext,
  StopFailureInput,
  StopFailureErrorType,
  TodoCreatedInput,
  TodoCompletedInput,
  TodoItem,
  TodoStatus,
  InstructionsLoadedInput,
  InstructionMemoryType,
  InstructionLoadReason,
  BackgroundTaskInfo,
  CronJobInfo,
  FileChangedInput,
  FileChangeEvent,
} from './types.js';
import {
  createHookOutput,
  HookPhase,
  isBlockingHookOutput,
  PermissionMode,
  PreToolUseHookOutput,
} from './types.js';
import {
  MessageBusType,
  type HookProgress,
  type HookProgressOutcome,
} from '../confirmation-bus/types.js';
import { approvalModeToPermissionMode } from './permission-mode.js';
import { randomUUID } from 'node:crypto';
import {
  assertHookExecutionOwner,
  resolveHookExecutionOwner,
} from './hook-execution-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { logHookCall } from '../telemetry/loggers.js';
import { HookCallEvent } from '../telemetry/types.js';
import type { CronJob } from '../services/cronScheduler.js';
import { ToolNames } from '../tools/tool-names.js';

// 【補足】このファイルの役割: フックイベントの「発火口」。エージェント本体の各所（ツール実行前後、
// プロンプト送信、セッション開始/終了、圧縮、サブエージェント起動/終了など）から
// packages/core/src/hooks/hookSystem.ts の HookSystem 経由で fireXxxEvent() が呼ばれ、次を行う:
// 1. イベント固有の入力 JSON（HookInput: session_id, cwd, tool_name など。フックへ stdin/HTTP 本文で渡る）を組み立てる。
// 2. HookPlanner（hookPlanner.ts）で設定由来のフックを、SessionHooksManager（sessionHooksManager.ts）で
//    セッション中に登録されたフック（スキル等）を集めて合流させる。
// 3. HookRunner（hookRunner.ts）で逐次/並列実行し、HookAggregator（hookAggregator.ts）で結果を 1 つに集約する。
// 4. 開始/終了の進捗を MessageBus（confirmation-bus）に流し、テレメトリーにも記録する。
// ホスト型サーバー（packages/cli/src/serve/hosted-harness-model.ts）では ManagedHookDispatcher が
// 渡され、ローカル実行の代わりに外部のフックカタログへ処理を委譲する。

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

/**
 * Serial for {@link HookProgress.invocationId}. Module level, so ids are unique
 * across every HookEventHandler and every MessageBus in this process.
 *
 * 日本語
 * {@link HookProgress.invocationId} 用の連番。モジュールレベルの変数なので、このプロセス内の
 * すべての HookEventHandler・すべての MessageBus にわたって ID が一意になる。
 * 【補足】Node.js はシングルスレッドのイベントループなので、`++` による採番に排他制御は不要。
 */
let hookInvocationSerial = 0;

// 【補足】ホスト環境（managed 実行）向けのフック実行の差し替え口。HookSystem / HookEventHandler の
// コンストラクタに渡されると、ローカルのレジストリ・ランナーを使わずにこちらへ丸ごと委譲する
// （executeHooks() 冒頭の分岐を参照）。実装は packages/cli/src/serve/hosted-harness-model.ts。
export interface ManagedHookDispatcher {
  hasHooksForEvent(eventName: string): boolean;
  execute(
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult>;
}

/** Longest prompt text used as a hook's display name. （フックの表示名として使うプロンプト文字列の最大長） */
const HOOK_DISPLAY_NAME_MAX_LENGTH = 80;

/**
 * Maps one hook's execution result to the outcome reported on the bus. A hook
 * that exits cleanly but decides to block or deny is reported as blocked, so a
 * consumer does not have to re-parse the output.
 *
 * 日本語
 * 1 つのフックの実行結果を、バス（MessageBus）へ報告する結果種別に変換する。正常終了したが
 * ブロック/拒否を決定したフックは blocked として報告するので、受け手が出力を再解析する必要がない。
 *
 * 【補足】判定順: 1) result.outcome が明示されていればそれを優先（timeout / cancelled / blocking /
 * non_blocking_error）、2) success=false なら error、3) 出力 JSON がブロック判定なら blocked、
 * 4) それ以外は success。
 */
function toProgressOutcome(
  eventName: HookEventName,
  result: HookExecutionResult,
): { outcome: HookProgressOutcome; blockedReason?: string } {
  switch (result.outcome) {
    case 'timeout':
      return { outcome: 'timeout' };
    case 'cancelled':
      return { outcome: 'cancelled' };
    case 'blocking':
      return {
        outcome: 'blocked',
        blockedReason: blockedReasonOf(eventName, result),
      };
    case 'non_blocking_error':
      return { outcome: 'error' };
    case 'success':
    case undefined:
      break;
    default: {
      const exhaustive: never = result.outcome;
      return exhaustive;
    }
  }
  if (!result.success) {
    return { outcome: 'error' };
  }
  if (result.output && isBlockingHookOutput(eventName, result.output)) {
    return {
      outcome: 'blocked',
      blockedReason: blockedReasonOf(eventName, result),
    };
  }
  return { outcome: 'success' };
}

// 【補足】ブロック理由の文字列を取り出す。PreToolUse では permissionDecisionReason、
// それ以外のイベントでは stopReason → reason の順で採用する。
function blockedReasonOf(
  eventName: HookEventName,
  result: HookExecutionResult,
): string | undefined {
  if (!result.output) {
    return undefined;
  }
  const output = createHookOutput(eventName, result.output);
  const reason =
    output instanceof PreToolUseHookOutput
      ? output.getPermissionDecisionReason()
      : output.stopReason || output.reason;
  return reason || undefined;
}

// 【補足】UI の進捗表示用のフック名。name が無ければ type ごとの代表値を使い、prompt 型は
// 空白を正規化して最大 80 文字（超えたら末尾を「…」）に縮める。config.type による switch で
// TypeScript がユニオン型を絞り込む（判別共用体 discriminated union）ため、各 case で
// command / url / id / prompt に型安全にアクセスできる。
function getHookDisplayName(config: HookConfig): string {
  if (config.name) {
    return config.name;
  }
  switch (config.type) {
    case 'command':
      return config.command || 'command hook';
    case 'http':
      return config.url || 'http hook';
    case 'function':
      return config.id || 'function hook';
    case 'prompt': {
      const prompt = config.prompt.replace(/\s+/g, ' ').trim();
      return prompt.length > HOOK_DISPLAY_NAME_MAX_LENGTH
        ? `${prompt.slice(0, HOOK_DISPLAY_NAME_MAX_LENGTH - 1)}…`
        : prompt || 'prompt hook';
    }
    default:
      return 'hook';
  }
}

// 【補足】ツール結果をフックへ渡す前に、表示用フィールド（returnDisplay / result_display）を
// プレーンテキストに揃える。シェルツールと AskUserQuestion ツールは UI 用に構造化オブジェクトを
// 持つが、フック側には従来どおり文字列を渡す必要がある（外部フックとの互換性維持）。
// 元オブジェクトは変更せず、スプレッドで浅いコピーを作って差し替える。
// `[displayKey]: ...` は計算プロパティ名（computed property name）で、変数の値をキーにする構文。
function normalizeHookDisplayResponse(
  toolName: string,
  response: Record<string, unknown>,
  displayKey: 'returnDisplay' | 'result_display',
): Record<string, unknown> {
  const display = response[displayKey];
  if (toolName === ToolNames.SHELL && isShellResultDisplay(display)) {
    return { ...response, [displayKey]: display.text };
  }
  if (
    toolName === ToolNames.ASK_USER_QUESTION &&
    display !== null &&
    typeof display === 'object' &&
    'type' in display &&
    display.type === 'ask_user_question_answers' &&
    'text' in display &&
    typeof display.text === 'string'
  ) {
    // Preserve the existing hook contract without changing the stored UI result.
    // 保存済みの UI 用結果は変えずに、既存のフック契約（文字列で渡す）を維持する。
    return { ...response, [displayKey]: display.text };
  }
  return response;
}

/**
 * Hook event bus that coordinates hook execution across the system
 * （システム全体のフック実行を調整するフックイベントバス）
 *
 * 【補足】名前は Handler だが、役割は「イベント入力の組み立て → 計画 → 実行 → 集約」を束ねる
 * ファサード。各 fireXxxEvent() は戻り値 AggregatedHookResult（hookAggregator.ts）を返し、
 * 呼び出し側（HookSystem 経由でツールスケジューラーやクライアント）がブロック/追加コンテキスト等を解釈する。
 */
export class HookEventHandler {
  private readonly config: Config;
  private readonly hookPlanner: HookPlanner;
  private readonly hookRunner: HookRunner;
  private readonly hookAggregator: HookAggregator;
  private readonly sessionHooksManager: SessionHooksManager;
  /** Optional provider for conversation history （会話履歴を提供する任意の関数。function フックに渡される） */
  private messagesProvider?: MessagesProvider;

  // 【補足】FileChanged イベントを発火する。file-changed-watcher.ts が監視するファイルの変更を検知した際に
  // HookSystem 経由で呼ばれる。matcher はファイル名（basename）と照合される（hookPlanner.ts 参照）。
  async fireFileChangedEvent(
    filePath: string,
    event: FileChangeEvent,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: FileChangedInput = {
      ...this.createBaseInput(HookEventName.FileChanged),
      file_path: filePath,
      event,
    };
    return this.executeHooks(
      HookEventName.FileChanged,
      input,
      { filePath },
      signal,
    );
  }

  constructor(
    config: Config,
    hookPlanner: HookPlanner,
    hookRunner: HookRunner,
    hookAggregator: HookAggregator,
    sessionHooksManager: SessionHooksManager,
    messagesProvider?: MessagesProvider,
    // 【補足】`private readonly` 付きのコンストラクタ引数は「パラメータプロパティ」で、
    // 同名のフィールド宣言と代入を自動で行う TypeScript 独自構文（Java にはない省略記法）。
    // runtimeId はこのランタイム（HookSystem 単位）の識別子で、フック実行の所有者検証に使う。
    private readonly runtimeId: string = randomUUID(),
    private readonly managedDispatcher?: ManagedHookDispatcher,
  ) {
    this.config = config;
    this.hookPlanner = hookPlanner;
    this.hookRunner = hookRunner;
    this.hookAggregator = hookAggregator;
    this.sessionHooksManager = sessionHooksManager;
    this.messagesProvider = messagesProvider;
  }

  /**
   * Set the messages provider for automatic conversation history passing
   * （会話履歴を自動で渡すためのメッセージプロバイダーを設定する）
   */
  setMessagesProvider(provider: MessagesProvider): void {
    this.messagesProvider = provider;
  }

  /**
   * Get the current messages provider
   * （現在のメッセージプロバイダーを取得する）
   */
  getMessagesProvider(): MessagesProvider | undefined {
    return this.messagesProvider;
  }

  /**
   * Snapshot of current background tasks for hook payloads.
   * Non-blocking: reads registry state synchronously.
   *
   * 日本語
   * フックの入力に含める、現在のバックグラウンドタスクのスナップショット。
   * ノンブロッキング: レジストリの状態を同期的に読むだけ。
   * 【補足】取得に失敗しても（レジストリ未初期化など）フック実行は止めず、空配列を返す。
   */
  private getBackgroundTaskSnapshot(): BackgroundTaskInfo[] {
    try {
      const registry = this.config.getBackgroundTaskRegistry();
      return registry.getAll().map((task) => ({
        id: task.id,
        status: task.status,
        agent_type: task.subagentType ?? 'unknown',
        started_at: new Date(task.startTime).toISOString(),
        description: task.description,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Snapshot of current cron jobs for hook payloads.
   * Non-blocking: reads scheduler state synchronously.
   *
   * 日本語
   * フックの入力に含める、現在の cron ジョブのスナップショット。
   * ノンブロッキング: スケジューラーの状態を同期的に読むだけ。失敗時は空配列。
   */
  private getCronJobSnapshot(): CronJobInfo[] {
    try {
      const scheduler = this.config.getCronScheduler();
      return scheduler.list().map((job: CronJob) => ({
        id: job.id,
        schedule: job.cronExpr,
        prompt: job.prompt,
        recurring: job.recurring,
        next_run: job.fireAtMs
          ? new Date(job.fireAtMs).toISOString()
          : undefined,
        last_run: job.lastFiredAt
          ? new Date(job.lastFiredAt).toISOString()
          : undefined,
        enabled: true,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Fire a UserPromptSubmit event
   * Called by handleHookExecutionRequest - executes hooks directly
   *
   * 日本語
   * UserPromptSubmit イベントを発火する。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。
   * 【注意: 実装との差異】現在のコードベースに handleHookExecutionRequest という関数は存在しない。
   * 実際には hookSystem.ts の HookSystem.fireUserPromptSubmitEvent() から呼ばれる（その呼び出し元の 1 つが
   * config/config.ts の MessageBus HOOK_EXECUTION_REQUEST 購読ハンドラー。【推測】旧名はこれを指す）。
   * 【補足】submittedPrompt（加工前にユーザーが送信した原文）は空白のみでなければ submitted_prompt
   * として、source（入力の出所）は指定時のみ入力 JSON に含める（条件付きスプレッド）。
   */
  async fireUserPromptSubmitEvent(
    prompt: string,
    signal?: AbortSignal,
    submittedPrompt?: string,
    source?: UserPromptSource,
  ): Promise<AggregatedHookResult> {
    const input: UserPromptSubmitInput = {
      ...this.createBaseInput(HookEventName.UserPromptSubmit),
      prompt,
      ...(typeof submittedPrompt === 'string' &&
      submittedPrompt.trim().length > 0
        ? { submitted_prompt: submittedPrompt }
        : {}),
      ...(source ? { source } : {}),
    };

    return this.executeHooks(
      HookEventName.UserPromptSubmit,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire an InstructionsLoaded event.
   * Called when instruction/context files are loaded during session startup or
   * import resolution.
   *
   * 日本語
   * InstructionsLoaded イベントを発火する。
   * セッション起動時や import 解決時に、指示/コンテキストファイル（QWEN.md など）が読み込まれたときに呼ばれる。
   */
  async fireInstructionsLoadedEvent(
    filePath: string,
    memoryType: InstructionMemoryType,
    loadReason: InstructionLoadReason,
    options: {
      triggerFilePath?: string;
      parentFilePath?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: InstructionsLoadedInput = {
      ...this.createBaseInput(HookEventName.InstructionsLoaded),
      file_path: filePath,
      memory_type: memoryType,
      load_reason: loadReason,
      trigger_file_path: options.triggerFilePath,
      parent_file_path: options.parentFilePath,
    };

    return this.executeHooks(
      HookEventName.InstructionsLoaded,
      input,
      {
        filePath,
      },
      signal,
    );
  }

  /**
   * Fire a UserPromptExpansion event
   * Called when a slash command expands into a prompt.
   *
   * 日本語
   * UserPromptExpansion イベントを発火する。
   * スラッシュコマンドがプロンプトへ展開されたときに呼ばれる（matcher はコマンド名と照合）。
   */
  async fireUserPromptExpansionEvent(
    commandName: string,
    commandArgs: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: UserPromptExpansionInput = {
      ...this.createBaseInput(HookEventName.UserPromptExpansion),
      command_name: commandName,
      command_args: commandArgs,
      prompt,
    };

    return this.executeHooks(
      HookEventName.UserPromptExpansion,
      input,
      { commandName },
      signal,
    );
  }

  /**
   * Fire a Stop event
   * Called by handleHookExecutionRequest - executes hooks directly
   *
   * 日本語
   * Stop イベントを発火する（エージェントが応答を終えようとするとき）。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。
   * 【注意: 実装との差異】handleHookExecutionRequest は存在せず、実際は HookSystem.fireStopEvent() 経由
   * （config/config.ts の HOOK_EXECUTION_REQUEST 購読ハンドラーなどから呼ばれる）。
   * 【補足】stopHookActive は「Stop フックの指示で既に会話を継続中か」を示し、フック側が無限継続を
   * 避ける判断に使う。バックグラウンドタスクと cron の一覧、コンテキスト使用量も入力に含める。
   */
  async fireStopEvent(
    stopHookActive: boolean = false,
    lastAssistantMessage: string = '',
    contextUsage?: ContextUsageData,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: StopInput = {
      ...this.createBaseInput(HookEventName.Stop),
      stop_hook_active: stopHookActive,
      last_assistant_message: lastAssistantMessage,
      background_tasks: this.getBackgroundTaskSnapshot(),
      crons: this.getCronJobSnapshot(),
      ...contextUsage,
    };

    return this.executeHooks(HookEventName.Stop, input, undefined, signal);
  }

  /**
   * Fire a MessageDisplay event
   * Called repeatedly as the assistant's reply streams (before Stop). Fire-and-forget:
   * callers should not await this on the critical streaming path — see client.ts, which
   * fires it without blocking the next chunk's display.
   *
   * 日本語
   * MessageDisplay イベントを発火する。
   * アシスタントの返信がストリーミングされる間（Stop より前）に繰り返し呼ばれる。投げっぱなし
   * （fire-and-forget）: 呼び出し側はストリーミングのクリティカルパス上でこれを await すべきではない。
   * client.ts を参照。そこでは次のチャンクの表示をブロックせずに発火している。
   */
  async fireMessageDisplayEvent(
    messageId: string,
    displayedText: string,
    isFinal: boolean,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: MessageDisplayInput = {
      ...this.createBaseInput(HookEventName.MessageDisplay),
      message_id: messageId,
      displayed_text: displayedText,
      is_final: isFinal,
    };

    return this.executeHooks(
      HookEventName.MessageDisplay,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a SessionStart event
   * Called when a new session starts or resumes
   * （SessionStart イベントを発火する。新しいセッションの開始時または再開時に呼ばれる）
   */
  async fireSessionStartEvent(
    source: SessionStartSource,
    model: string,
    permissionMode?: PermissionMode,
    agentType?: AgentType,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SessionStartInput = {
      ...this.createBaseInput(HookEventName.SessionStart),
      permission_mode: permissionMode ?? PermissionMode.Default,
      source,
      model,
      agent_type: agentType,
    };

    // Pass source as context for matcher filtering
    // matcher 絞り込み用のコンテキストとして source（startup / resume など）を渡す
    return this.executeHooks(
      HookEventName.SessionStart,
      input,
      {
        trigger: source,
      },
      signal,
    );
  }

  /**
   * Fire a SessionEnd event
   * Called when a session ends
   * （SessionEnd イベントを発火する。セッション終了時に呼ばれる）
   */
  async fireSessionEndEvent(
    reason: SessionEndReason,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SessionEndInput = {
      ...this.createBaseInput(HookEventName.SessionEnd),
      reason,
    };

    // Pass reason as context for matcher filtering
    // matcher 絞り込み用のコンテキストとして終了理由（reason）を trigger に入れて渡す
    return this.executeHooks(
      HookEventName.SessionEnd,
      input,
      {
        trigger: reason,
      },
      signal,
    );
  }

  /**
   * Fire a SessionDelete event after an explicitly selected session is deleted.
   * （明示的に選ばれたセッションが削除された後に SessionDelete イベントを発火する）
   */
  async fireSessionDeleteEvent(
    deletedSessionId: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SessionDeleteInput = {
      ...this.createBaseInput(HookEventName.SessionDelete),
      deleted_session_id: deletedSessionId,
    };

    return this.executeHooks(
      HookEventName.SessionDelete,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a PreToolUse event
   * Called before tool execution begins
   * （PreToolUse イベントを発火する。ツール実行の開始前に呼ばれる）
   *
   * 【補足】フックはここでツール呼び出しを拒否（deny）・許可（allow）したり、入力を書き換えたりできる。
   * その解釈は戻り値の AggregatedHookResult を受け取る呼び出し側（HookSystem 経由のツール実行処理）が行う。
   * `...(tool_call_id && { tool_call_id })` は、値が falsy なら `...''` / `...undefined` となり何も展開されない
   * ことを利用した条件付きプロパティ追加。
   */
  async firePreToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
  ): Promise<AggregatedHookResult> {
    const input: PreToolUseInput = {
      ...this.createBaseInput(HookEventName.PreToolUse),
      permission_mode: permissionMode,
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: toolUseId,
      ...(tool_call_id && { tool_call_id }),
    };

    // Pass tool name as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてツール名を渡す
    return this.executeHooks(
      HookEventName.PreToolUse,
      input,
      {
        toolName,
      },
      signal,
    );
  }

  /**
   * Fire a PostToolUse event
   * Called after successful tool execution
   * （PostToolUse イベントを発火する。ツール実行が成功した後に呼ばれる）
   */
  async firePostToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: Record<string, unknown>,
    toolUseId: string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
    durationMs?: number,
  ): Promise<AggregatedHookResult> {
    const input: PostToolUseInput = {
      ...this.createBaseInput(HookEventName.PostToolUse),
      permission_mode: permissionMode,
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: normalizeHookDisplayResponse(
        toolName,
        toolResponse,
        'returnDisplay',
      ),
      tool_use_id: toolUseId,
      ...(tool_call_id && { tool_call_id }),
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
    };

    // Pass tool name as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてツール名を渡す
    return this.executeHooks(
      HookEventName.PostToolUse,
      input,
      {
        toolName,
      },
      signal,
    );
  }

  /**
   * Fire a PostToolUseFailure event
   * Called when tool execution fails
   * （PostToolUseFailure イベントを発火する。ツール実行が失敗したときに呼ばれる。
   * isInterrupt はユーザー中断による失敗かを示す）
   */
  async firePostToolUseFailureEvent(
    toolUseId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    errorMessage: string,
    isInterrupt?: boolean,
    permissionMode?: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
    durationMs?: number,
  ): Promise<AggregatedHookResult> {
    const input: PostToolUseFailureInput = {
      ...this.createBaseInput(HookEventName.PostToolUseFailure),
      permission_mode: permissionMode ?? PermissionMode.Default,
      tool_use_id: toolUseId,
      ...(tool_call_id && { tool_call_id }),
      tool_name: toolName,
      tool_input: toolInput,
      error: errorMessage,
      is_interrupt: isInterrupt,
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
    };

    // Pass tool name as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてツール名を渡す
    return this.executeHooks(
      HookEventName.PostToolUseFailure,
      input,
      {
        toolName,
      },
      signal,
    );
  }

  /**
   * Fire a PreCompact event
   * Called before conversation compaction begins
   * （PreCompact イベントを発火する。会話履歴の圧縮（compaction）開始前に呼ばれる。
   * customInstructions は手動圧縮時にユーザーが与えた要約指示）
   */
  async firePreCompactEvent(
    trigger: PreCompactTrigger,
    customInstructions: string = '',
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: PreCompactInput = {
      ...this.createBaseInput(HookEventName.PreCompact),
      trigger,
      custom_instructions: customInstructions,
    };

    // Pass trigger as context for matcher filtering
    // matcher 絞り込み用のコンテキストとして trigger（manual / auto など）を渡す
    return this.executeHooks(
      HookEventName.PreCompact,
      input,
      {
        trigger,
      },
      signal,
    );
  }

  /**
   * Fire a PostToolBatch event
   * Called once after every tool call in a batch has resolved
   * （PostToolBatch イベントを発火する。1 回のモデル応答に含まれる一連のツール呼び出しが
   * すべて完了した後に 1 度だけ呼ばれる。各呼び出しの表示用結果は文字列に正規化して渡す）
   */
  async firePostToolBatchEvent(
    toolCalls: PostToolBatchToolCall[],
    permissionMode: PermissionMode = PermissionMode.Default,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: PostToolBatchInput = {
      ...this.createBaseInput(HookEventName.PostToolBatch),
      permission_mode: permissionMode,
      tool_calls: toolCalls.map((call) =>
        call.tool_response
          ? {
              ...call,
              tool_response: normalizeHookDisplayResponse(
                call.tool_name,
                call.tool_response,
                'result_display',
              ),
            }
          : call,
      ),
    };

    return this.executeHooks(
      HookEventName.PostToolBatch,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a Notification event
   * （Notification イベントを発火する。権限確認待ちなど、ユーザーへの通知時に呼ばれる）
   */
  async fireNotificationEvent(
    message: string,
    notificationType: NotificationType,
    title?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: NotificationInput = {
      ...this.createBaseInput(HookEventName.Notification),
      message,
      notification_type: notificationType,
      title,
    };

    // Pass notification_type as context for matcher filtering
    // matcher 絞り込み用のコンテキストとして通知種別（notification_type）を渡す
    return this.executeHooks(
      HookEventName.Notification,
      input,
      {
        notificationType,
      },
      signal,
    );
  }

  /**
   * Fire a PermissionRequest event
   * Called when a permission dialog is about to be shown to the user
   * （PermissionRequest イベントを発火する。ユーザーに権限確認ダイアログを表示する直前に呼ばれる。
   * フックが allow/deny を返せばダイアログを出さずに決着させられる）
   */
  async firePermissionRequestEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionMode: PermissionMode,
    permissionSuggestions?: PermissionSuggestion[],
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: PermissionRequestInput = {
      ...this.createBaseInput(HookEventName.PermissionRequest),
      permission_mode: permissionMode,
      tool_name: toolName,
      tool_input: toolInput,
      permission_suggestions: permissionSuggestions,
    };

    // Pass tool name as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてツール名を渡す
    return this.executeHooks(
      HookEventName.PermissionRequest,
      input,
      {
        toolName,
      },
      signal,
    );
  }

  /**
   * Fire a PermissionDenied event for AUTO-mode classifier denials. Unlike
   * PermissionRequest, this event does not ask hooks to approve or modify the
   * call. A threshold fallback may still show a manual dialog afterward.
   *
   * 日本語
   * AUTO モードの分類器（classifier）が拒否したときに PermissionDenied イベントを発火する。
   * PermissionRequest と異なり、このイベントはフックに呼び出しの承認や変更を求めない（通知のみ）。
   * 閾値によるフォールバックで、その後に手動の確認ダイアログが表示されることはありうる。
   */
  async firePermissionDeniedEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    reason: PermissionDeniedReason,
    signal?: AbortSignal,
    tool_call_id?: string,
  ): Promise<AggregatedHookResult> {
    const input: PermissionDeniedInput = {
      ...this.createBaseInput(HookEventName.PermissionDenied),
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: toolUseId,
      ...(tool_call_id && { tool_call_id }),
      reason,
    };

    return this.executeHooks(
      HookEventName.PermissionDenied,
      input,
      {
        toolName,
      },
      signal,
    );
  }

  /**
   * Fire a SubagentStart event
   * Called when a subagent is spawned via the Agent tool
   * （SubagentStart イベントを発火する。Agent ツール経由でサブエージェントが起動されたときに呼ばれる）
   */
  async fireSubagentStartEvent(
    agentId: string,
    agentType: AgentType | string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SubagentStartInput = {
      ...this.createBaseInput(HookEventName.SubagentStart),
      permission_mode: permissionMode,
      agent_id: agentId,
      agent_type: agentType,
    };

    // Pass agentType as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてエージェント種別を渡す（String() で文字列化）
    return this.executeHooks(
      HookEventName.SubagentStart,
      input,
      {
        agentType: String(agentType),
      },
      signal,
    );
  }

  /**
   * Fire a SubagentStop event
   * Called when a subagent has finished responding
   * （SubagentStop イベントを発火する。サブエージェントが応答を終えたときに呼ばれる。
   * Stop と同様、フックはブロックして作業継続を指示できる）
   */
  async fireSubagentStopEvent(
    agentId: string,
    agentType: AgentType | string,
    agentTranscriptPath: string,
    lastAssistantMessage: string,
    stopHookActive: boolean,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SubagentStopInput = {
      ...this.createBaseInput(HookEventName.SubagentStop),
      permission_mode: permissionMode,
      stop_hook_active: stopHookActive,
      agent_id: agentId,
      agent_type: agentType,
      agent_transcript_path: agentTranscriptPath,
      last_assistant_message: lastAssistantMessage,
      background_tasks: this.getBackgroundTaskSnapshot(),
      crons: this.getCronJobSnapshot(),
    };

    // Pass agentType as context for matcher filtering
    // matcher 絞り込み用のコンテキストとしてエージェント種別を渡す（String() で文字列化）
    return this.executeHooks(
      HookEventName.SubagentStop,
      input,
      {
        agentType: String(agentType),
      },
      signal,
    );
  }

  /**
   * Fire a StopFailure event
   * Called when an API error ends the turn (instead of Stop)
   * Fire-and-forget: output and exit codes are ignored
   *
   * 日本語
   * StopFailure イベントを発火する。
   * API エラーでターンが終わったときに（Stop の代わりに）呼ばれる。
   * 投げっぱなし（fire-and-forget）: 出力や終了コードは無視される。
   */
  async fireStopFailureEvent(
    error: StopFailureErrorType,
    errorDetails?: string,
    lastAssistantMessage?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: StopFailureInput = {
      ...this.createBaseInput(HookEventName.StopFailure),
      error,
      error_details: errorDetails,
      last_assistant_message: lastAssistantMessage,
    };

    // Pass error type as context for matcher filtering (fieldToMatch: 'error')
    // matcher 絞り込み用のコンテキストとしてエラー種別を渡す（照合フィールドは 'error'）
    return this.executeHooks(
      HookEventName.StopFailure,
      input,
      { error },
      signal,
    );
  }

  /**
   * Fire a PostCompact event
   * Called after conversation compaction completes
   * （PostCompact イベントを発火する。会話履歴の圧縮が完了した後に、要約文とともに呼ばれる）
   */
  async firePostCompactEvent(
    trigger: PostCompactTrigger,
    compactSummary: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: PostCompactInput = {
      ...this.createBaseInput(HookEventName.PostCompact),
      trigger,
      compact_summary: compactSummary,
    };

    // Pass trigger as context for matcher filtering
    // matcher 絞り込み用のコンテキストとして trigger（manual / auto など）を渡す
    return this.executeHooks(
      HookEventName.PostCompact,
      input,
      { trigger },
      signal,
    );
  }

  /**
   * Fire a TodoCreated event
   * Called when a new todo item is added to the list
   * （TodoCreated イベントを発火する。新しい TODO 項目がリストに追加されたときに呼ばれる。
   * phase は検証段階（Validation、ブロック可能）か書き込み後（PostWrite）かを示す）
   */
  async fireTodoCreatedEvent(
    todoId: string,
    todoContent: string,
    todoStatus: TodoStatus,
    allTodos: TodoItem[],
    phase: HookPhase,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: TodoCreatedInput = {
      ...this.createBaseInput(HookEventName.TodoCreated),
      hook_event_name: 'TodoCreated',
      todo_id: todoId,
      todo_content: todoContent,
      todo_status: todoStatus,
      all_todos: allTodos,
      phase,
    };

    return this.executeHooks(
      HookEventName.TodoCreated,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a TodoCompleted event
   * Called when a todo item's status changes to 'completed'
   * （TodoCompleted イベントを発火する。TODO 項目の状態が 'completed' に変わったときに呼ばれる）
   */
  async fireTodoCompletedEvent(
    todoId: string,
    todoContent: string,
    previousStatus: 'pending' | 'in_progress',
    allTodos: TodoItem[],
    phase: HookPhase,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: TodoCompletedInput = {
      ...this.createBaseInput(HookEventName.TodoCompleted),
      hook_event_name: 'TodoCompleted',
      todo_id: todoId,
      todo_content: todoContent,
      previous_status: previousStatus,
      all_todos: allTodos,
      phase,
    };

    return this.executeHooks(
      HookEventName.TodoCompleted,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Execute hooks for a specific event (direct execution without MessageBus)
   * Used as fallback when MessageBus is not available
   *
   * 日本語
   * 特定イベントのフックを実行する（MessageBus を介さない直接実行）。
   * MessageBus が利用できない場合のフォールバックとして使われる。
   * 【注意: 実装との差異】現在はすべての fireXxxEvent() がこのメソッドを常に通る主経路であり、
   * フォールバック専用ではない。MessageBus 経由のフック実行要求（config/config.ts の
   * HOOK_EXECUTION_REQUEST 購読）も HookSystem → fireXxxEvent() を経てここに来る。
   * このクラス自身が MessageBus を使うのは進捗通知（publishHookProgress）だけ。
   *
   * 【補足】処理手順:
   * 1. managedDispatcher があれば（ホスト実行）そちらへ委譲して終了。
   * 2. 実行所有者（owner: runtimeId / sessionId / agentId）を解決・検証し、HookPlanner で計画を作る。
   * 3. セッションフック（SessionHooksManager）を取得し、信頼ゲート付きのものはフォルダー信頼を再確認。
   * 4. 設定フック → セッションフックの順に連結し、どちらかが sequential を要求すれば逐次実行。
   * 5. HookRunner で実行（開始/終了コールバックで進捗とライフサイクルテレメトリーを発行）。
   * 6. HookAggregator で集約し、共通出力フィールドの処理とテレメトリー記録を行って返す。
   * 例外時は「フェイルクローズ（fail-closed）」: success=false を返し、TodoCreated/TodoCompleted では
   * decision='block' にして、フック機構の故障で検証をすり抜けないようにする。
   */
  private async executeHooks(
    eventName: HookEventName,
    input: HookInput,
    context?: HookEventContext,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    if (this.managedDispatcher) {
      if (!this.managedDispatcher.hasHooksForEvent(eventName)) {
        return { success: true, allOutputs: [], errors: [], totalDuration: 0 };
      }
      // 【補足】会話履歴は structuredClone（ディープコピー）して渡し、委譲先が書き換えても
      // 元の履歴に影響しないようにしている。
      const messages = this.messagesProvider?.();
      const managedInput = {
        ...input,
        ...(messages ? { messages: structuredClone(messages) } : {}),
      };
      return this.managedDispatcher.execute(eventName, managedInput, signal);
    }
    const failClosedResult: AggregatedHookResult = {
      success: false,
      allOutputs: [],
      errors: [],
      totalDuration: 0,
      finalOutput:
        eventName === HookEventName.TodoCreated ||
        eventName === HookEventName.TodoCompleted
          ? {
              decision: 'block',
              reason: `Hook system failed while processing ${eventName}`,
            }
          : undefined,
    };

    try {
      // 【補足】実行所有者を確定する。AsyncLocalStorage 由来の現在の実行コンテキスト
      // （hook-execution-context.ts）を基に、sessionId / agentId は入力 JSON と同じ値で上書きする。
      // assertHookExecutionOwner は別ランタイム/別セッションの所有者で実行しようとしたら例外を投げる
      // （→ catch でフェイルクローズ）。Object.freeze で以後の改変を防ぐ。
      const owner = Object.freeze({
        ...resolveHookExecutionOwner(
          this.runtimeId,
          this.config.getSessionId(),
        ),
        sessionId: input.session_id,
        agentId: input.agent_id ?? null,
      });
      assertHookExecutionOwner(
        owner,
        this.runtimeId,
        this.config.getSessionId(),
      );
      const plan = this.hookPlanner.createExecutionPlan(
        eventName,
        context,
        owner,
      );

      // Get session hooks and merge with registry hooks
      // セッションフックを取得し、レジストリのフックと合流させる
      // 【補足】matcher 非対応イベント（matcherTarget が undefined）は全件、対応イベントは
      // 照合値でマッチしたものだけを取得する。
      const sessionId = input.session_id;
      const matcherTarget = getHookMatcherTarget(eventName, context)?.target;
      const registeredSessionHooks =
        sessionId !== undefined
          ? matcherTarget === undefined
            ? this.sessionHooksManager.getHooksForEvent(sessionId, eventName)
            : this.sessionHooksManager.getMatchingHooks(
                sessionId,
                eventName,
                matcherTarget,
              )
          : [];
      // The second side of the project-skill trust gate: a hook registered
      // from a repository's `.qwen/skills/` frontmatter (`trustGated`) runs
      // only while the folder is STILL trusted. `Config.isExplicitlyTrustedFolder()`
      // is live under an IDE connection, so a revocation mid-session
      // silences the hook at its next event without a restart or any
      // per-skill unregistration; trust granted again lets it fire. Only
      // consulted when a gated entry is present — nothing else changes.
      //
      // 日本語
      // プロジェクトスキルの信頼ゲートの「後段」: リポジトリの `.qwen/skills/` の frontmatter から
      // 登録されたフック（`trustGated`）は、フォルダーが「今も」信頼されている間だけ実行される。
      // IDE 接続時は `Config.isExplicitlyTrustedFolder()` が動的に変わるため、セッション途中で信頼が
      // 取り消されれば、再起動やスキル単位の登録解除なしに次のイベントからフックが鳴らなくなる。
      // 再び信頼されれば発火する。ゲート付きエントリーがあるときだけ確認し、それ以外は何も変わらない。
      const sessionHooks = registeredSessionHooks.some(
        (entry) => entry.trustGated === true,
      )
        ? registeredSessionHooks.filter(
            (entry) =>
              !entry.trustGated || this.config.isExplicitlyTrustedFolder(),
          )
        : registeredSessionHooks;
      if (sessionHooks.length !== registeredSessionHooks.length) {
        debugLogger.debug(
          `Skipping ${registeredSessionHooks.length - sessionHooks.length} project-skill hook(s) for ${eventName}: the folder is no longer trusted`,
        );
      }

      // Merge hook configs from registry plan and session hooks
      // レジストリの計画とセッションフックのフック設定を合流させる
      // 【補足】順序は「設定フックが先、セッションフックが後」。後段の onHookStart で index が
      // registryHookConfigs.length 未満かどうかで出所（ソース or 'session'）を判定しているので、この順序は重要。
      const registryHookConfigs = plan?.hookConfigs || [];
      const sessionHookConfigs = sessionHooks.map((entry) => entry.config);
      const allHookConfigs = [...registryHookConfigs, ...sessionHookConfigs];

      if (allHookConfigs.length === 0) {
        return {
          success: true,
          allOutputs: [],
          errors: [],
          totalDuration: 0,
        };
      }

      // Determine execution strategy: sequential if any hook requires it
      // 実行戦略を決める: どれか 1 つでも要求すれば逐次実行
      const sequential =
        (plan?.sequential ?? false) ||
        sessionHooks.some((entry) => entry.sequential === true);

      // Build function hook context with messages from provider
      // プロバイダーから得た会話履歴を含めて、function フック用のコンテキストを組み立てる
      // 【補足】function フック（コード内で登録されたコールバック）だけが受け取る追加情報。
      // command/http フックには渡らない。
      const messages = this.messagesProvider?.();
      const functionContext: FunctionHookContext = {
        messages,
        toolUseID:
          'tool_use_id' in input ? (input.tool_use_id as string) : undefined,
        signal,
      };

      const totalHooks = allHookConfigs.length;
      // One id per hook in this batch, allocated at start and reused at end, so
      // a consumer pairs the two even when several batches of the same event
      // overlap (tool calls run up to QWEN_CODE_MAX_TOOL_CONCURRENCY at a time).
      // このバッチのフックごとに ID を 1 つ割り当てる。開始時に確保して終了時にも使い回すので、
      // 同じイベントのバッチが複数重なっても（ツール呼び出しは最大 QWEN_CODE_MAX_TOOL_CONCURRENCY 個
      // 同時に走る）受け手は開始と終了を対応付けられる。
      const invocationIds = allHookConfigs.map(
        () => `hook-${++hookInvocationSerial}`,
      );
      // Read once per batch so a hook's start and end carry the same value by
      // construction rather than by relying on async context propagation.
      // Same source as the hook input's `agent_id`.
      // バッチごとに 1 度だけ読むことで、非同期コンテキストの伝播に頼らず、構造的にフックの開始と
      // 終了が同じ値を持つようにする。フック入力の `agent_id` と同じ出所。
      const agentId = owner.agentId ?? undefined;
      // 【補足】index → テレメトリー用ライフサイクル（startHookLifecycle の戻り値）の対応表。
      // `ReturnType<typeof f>` は関数 f の戻り値型を取り出す型演算子。
      // onHookStart / onHookEnd は HookRunner から各フックの開始・終了時に呼ばれるコールバック。
      // 既に中断（aborted）済みならライフサイクルは記録しない。
      const lifecycles = new Map<
        number,
        ReturnType<typeof startHookLifecycle>
      >();
      const onHookStart = (config: HookConfig, index: number) => {
        const lifecycle = signal?.aborted
          ? undefined
          : startHookLifecycle(
              this.config,
              owner,
              eventName,
              config,
              index,
              index < registryHookConfigs.length
                ? (plan?.hookSources?.[index] ?? 'unknown')
                : 'session',
            );
        lifecycles.set(index, lifecycle);
        const hookName = this.getHookName(config);
        debugLogger.debug(
          `Hook ${hookName} started for event ${eventName} (${index + 1}/${totalHooks})`,
        );
        this.publishHookProgress({
          phase: 'start',
          ...(lifecycle ? { hookLifecycle: lifecycle.started } : {}),
          eventName,
          hookName: getHookDisplayName(config),
          hookType: config.type,
          invocationId: invocationIds[index],
          ...(agentId ? { agentId } : {}),
          index,
          total: totalHooks,
          ...(config.statusMessage
            ? { statusMessage: config.statusMessage }
            : {}),
        });
      };

      const onHookEnd = (
        config: HookConfig,
        result: HookExecutionResult,
        index: number,
      ) => {
        const hookName = this.getHookName(config);
        debugLogger.debug(
          `Hook ${hookName} ended for event ${eventName}: ${result.success ? 'success' : 'failed'}`,
        );
        const { outcome, blockedReason } = toProgressOutcome(eventName, result);
        const systemMessage = result.output?.systemMessage;
        const hookLifecycle = lifecycles.get(index)?.finish(result, outcome);
        this.publishHookProgress({
          phase: 'end',
          ...(hookLifecycle ? { hookLifecycle } : {}),
          eventName,
          hookName: getHookDisplayName(config),
          hookType: config.type,
          invocationId: invocationIds[index],
          ...(agentId ? { agentId } : {}),
          index,
          total: totalHooks,
          ...(config.statusMessage
            ? { statusMessage: config.statusMessage }
            : {}),
          durationMs: result.duration,
          outcome,
          ...(result.error ? { error: result.error.message } : {}),
          ...(result.exitCode !== undefined
            ? { exitCode: result.exitCode }
            : {}),
          ...(typeof systemMessage === 'string' && systemMessage
            ? { systemMessage }
            : {}),
          ...(blockedReason ? { blockedReason } : {}),
          ...(result.isAsync === true ? { async: true } : {}),
        });
      };

      // Execute hooks according to the merged strategy
      // 合流後の戦略に従ってフックを実行する
      const results = sequential
        ? await this.hookRunner.executeHooksSequential(
            allHookConfigs,
            eventName,
            input,
            onHookStart,
            onHookEnd,
            signal,
            functionContext,
          )
        : await this.hookRunner.executeHooksParallel(
            allHookConfigs,
            eventName,
            input,
            onHookStart,
            onHookEnd,
            signal,
            functionContext,
          );

      // Aggregate results
      // 結果を集約する（イベントごとのルールで複数フックの決定・出力を 1 つにまとめる）
      const aggregated = this.hookAggregator.aggregateResults(
        results,
        eventName,
      );

      // Process common hook output fields centrally
      // フック出力の共通フィールドを一箇所で処理する
      this.processCommonHookOutputFields(aggregated);

      // Log hook execution for telemetry
      // テレメトリー用にフック実行を記録する
      this.logHookExecution(eventName, input, results, aggregated);

      return aggregated;
    } catch (error) {
      debugLogger.error(`Hook event bus error for ${eventName}: ${error}`);

      const normalizedError =
        error instanceof Error ? error : new Error(String(error));
      failClosedResult.errors = [normalizedError];
      if (failClosedResult.finalOutput) {
        failClosedResult.finalOutput.reason = `${failClosedResult.finalOutput.reason}: ${normalizedError.message}`;
      }
      return failClosedResult;
    }
  }

  /**
   * Publishes a hook's start or end on the MessageBus. Progress is only
   * observed, so a missing bus or a failing subscriber never affects the hook
   * or its result.
   *
   * Every execution publishes exactly one start and one end; nothing here
   * throttles or drops events, even for a high-frequency event such as
   * MessageDisplay:
   * - dropping any end would break the start/end pairing by `invocationId`
   *   and leave a consumer's status line hanging forever;
   * - how to present a frequent event differs per surface (fold it in the
   *   terminal UI, dedupe it in headless output, keep all of it for
   *   telemetry), so that choice belongs to the consumer;
   * - Claude Code likewise dedupes hook progress in its display layer, not
   *   at the publisher.
   *
   * 日本語
   * フックの開始または終了を MessageBus に発行する。進捗は観測されるだけなので、バスが無くても、
   * 購読者が失敗しても、フック自体やその結果には一切影響しない。
   *
   * 各実行はちょうど 1 回の開始と 1 回の終了を発行する。MessageDisplay のような高頻度イベントでも、
   * ここで間引きや破棄はしない:
   * - 終了を 1 つでも落とすと `invocationId` による開始/終了の対応が崩れ、受け手のステータス行が
   *   永遠に残ってしまう。
   * - 高頻度イベントの見せ方は表示面ごとに異なる（ターミナル UI では折りたたむ、ヘッドレス出力では
   *   重複除去する、テレメトリーでは全件残す）ので、その選択は受け手に属する。
   * - Claude Code も同様に、発行側ではなく表示層でフック進捗を重複除去している。
   *
   * 【補足】bus.publish が同期で例外を投げても、Promise を返して reject しても握りつぶせるよう、
   * Promise.resolve() で包んで .catch() し、外側にも try/catch を置いている。`void` は
   * 「意図的に await しない」ことを示し、未処理 Promise の lint 警告を抑える。
   */
  private publishHookProgress(message: Omit<HookProgress, 'type'>): void {
    const bus = this.config.getMessageBus?.();
    if (!bus) {
      return;
    }
    try {
      void Promise.resolve(
        bus.publish({ type: MessageBusType.HOOK_PROGRESS, ...message }),
      ).catch((error: unknown) => {
        debugLogger.debug(`Failed to publish hook progress: ${error}`);
      });
    } catch (error) {
      debugLogger.debug(`Failed to publish hook progress: ${error}`);
    }
  }

  /**
   * Create base hook input with common fields
   * （共通フィールドを持つフック入力の土台を作る）
   *
   * 【補足】全イベント共通の入力 JSON（session_id, transcript_path, cwd, hook_event_name, timestamp,
   * permission_mode, agent_id, prompt_id 等）を作る。各 fireXxxEvent() はこれをスプレッドして
   * イベント固有フィールドを足す。【推測】フィールド名が snake_case なのは Claude Code のフック入力形式に合わせるため。
   * prompt_id は AsyncLocalStorage（promptIdContext）から取り出す、現在処理中のプロンプトの ID。
   */
  private createBaseInput(eventName: HookEventName): HookInput {
    // Get the transcript path from the Config
    // Config から会話記録（transcript）ファイルのパスを取得する
    const transcriptPath = this.config.getTranscriptPath();
    const sourceType = this.config.getSessionSourceType();
    const sourceId = this.config.getSessionSourceId();

    const owner = resolveHookExecutionOwner(
      this.runtimeId,
      this.config.getSessionId(),
    );
    assertHookExecutionOwner(owner, this.runtimeId, this.config.getSessionId());
    const agentId = owner.agentId;
    const promptId = promptIdContext.getStore();

    return {
      session_id: owner.sessionId,
      ...(sourceType !== undefined ? { source_type: sourceType } : {}),
      ...(sourceId !== undefined ? { source_id: sourceId } : {}),
      transcript_path: transcriptPath,
      cwd: this.config.getWorkingDir(),
      hook_event_name: eventName,
      timestamp: new Date().toISOString(),
      // Tool and subagent events spread this first and set their own mode.
      // ツール系・サブエージェント系イベントはこれを先に展開した上で、自前のモードで上書きする。
      permission_mode: approvalModeToPermissionMode(
        this.config.getApprovalMode(),
      ),
      ...(agentId ? { agent_id: agentId } : {}),
      ...(promptId ? { prompt_id: promptId } : {}),
    };
  }

  /**
   * Process common hook output fields centrally
   * （フック出力の共通フィールドを一箇所で処理する）
   */
  private processCommonHookOutputFields(
    aggregated: AggregatedHookResult,
  ): void {
    if (!aggregated.finalOutput) {
      return;
    }

    // Handle systemMessage - show to user in transcript mode (not to agent)
    // systemMessage を処理する。トランスクリプトモードでユーザーに見せる（エージェントには見せない）
    // 【注意: 実装との差異】ここではデバッグログに warn 出力するだけで、ユーザーへの表示は行っていない。
    // UI 表示は進捗イベント（publishHookProgress の systemMessage）や呼び出し側で行われる。
    const systemMessage = aggregated.finalOutput.systemMessage;
    if (systemMessage && !aggregated.finalOutput.suppressOutput) {
      debugLogger.warn(`Hook system message: ${systemMessage}`);
    }

    // Handle continue=false - this should stop the entire agent execution
    // continue=false を処理する。これはエージェントの実行全体を止めるべきもの
    // 【補足】ここでは停止理由をログに出すだけ。実際の停止は集約結果を受け取った呼び出し側が判断する。
    if (aggregated.finalOutput.continue === false) {
      const stopReason =
        aggregated.finalOutput.stopReason ||
        aggregated.finalOutput.reason ||
        'No reason provided';
      debugLogger.debug(`Hook requested to stop execution: ${stopReason}`);
    }
  }

  // 【補足】テレメトリーに送るフック入力から機微情報を除く。TODO 系イベントでは TODO 本文と
  // 全 TODO 一覧を削除し、phase も既知の 2 値（PostWrite / Validation）に正規化する
  // 【推測】ユーザーの作業内容がテレメトリーとして外部へ送られないようにするプライバシー対策。
  private sanitizeHookInputForTelemetry(
    eventName: HookEventName,
    input: HookInput,
  ): Record<string, unknown> {
    const telemetryInput: Record<string, unknown> = { ...input };

    if (eventName === HookEventName.TodoCreated) {
      delete telemetryInput['todo_content'];
      delete telemetryInput['all_todos'];
      if ('phase' in telemetryInput) {
        telemetryInput['phase'] =
          telemetryInput['phase'] === HookPhase.PostWrite
            ? HookPhase.PostWrite
            : HookPhase.Validation;
      }
    }

    if (eventName === HookEventName.TodoCompleted) {
      delete telemetryInput['todo_content'];
      delete telemetryInput['all_todos'];
      if ('phase' in telemetryInput) {
        telemetryInput['phase'] =
          telemetryInput['phase'] === HookPhase.PostWrite
            ? HookPhase.PostWrite
            : HookPhase.Validation;
      }
    }

    return telemetryInput;
  }

  /**
   * Log hook execution for observability
   * （可観測性（observability）のためにフック実行を記録する。失敗があれば警告ログ、
   * 各フックの結果は HookCallEvent としてテレメトリーに送る）
   */
  private logHookExecution(
    eventName: HookEventName,
    input: HookInput,
    results: HookExecutionResult[],
    aggregated: AggregatedHookResult,
  ): void {
    const failedHooks = results.filter((r) => !r.success);
    const successCount = results.length - failedHooks.length;
    const errorCount = failedHooks.length;

    if (errorCount > 0) {
      const failedNames = failedHooks
        .map((r) => this.getHookNameFromResult(r))
        .join(', ');

      debugLogger.warn(
        `Hook(s) [${failedNames}] failed for event ${eventName}. Check debug logs for more details.`,
      );
    } else {
      debugLogger.debug(
        `Hook execution for ${eventName}: ${successCount} hooks executed successfully, ` +
          `total duration: ${aggregated.totalDuration}ms`,
      );
    }

    const telemetryInput = this.sanitizeHookInputForTelemetry(eventName, input);

    for (const result of results) {
      const hookName = this.getHookNameFromResult(result);
      const hookType = this.getHookTypeFromResult(result);

      const hookCallEvent = new HookCallEvent(
        eventName,
        hookType,
        hookName,
        telemetryInput,
        result.duration,
        result.success,
        result.output ? { ...result.output } : undefined,
        result.exitCode,
        result.stdout,
        result.stderr,
        result.error?.message,
      );

      logHookCall(this.config, hookCallEvent);
    }

    for (const error of aggregated.errors) {
      debugLogger.warn(`Hook execution error: ${error.message}`);
    }
  }

  /**
   * Get hook name from config for display or telemetry
   * （表示やテレメトリー用に、設定からフック名を取得する）
   */
  private getHookName(config: HookConfig): string {
    if (config.type === 'command') {
      return config.name || config.command || 'unknown-command';
    }
    return config.name || 'unknown-hook';
  }

  /**
   * Get hook name from execution result for telemetry
   * （テレメトリー用に、実行結果からフック名を取得する）
   */
  private getHookNameFromResult(result: HookExecutionResult): string {
    return this.getHookName(result.hookConfig);
  }

  /**
   * Get hook type from execution result for telemetry
   * （テレメトリー用に、実行結果からフック種別を取得する）
   */
  private getHookTypeFromResult(
    result: HookExecutionResult,
  ): 'command' | 'http' | 'function' | 'prompt' {
    return result.hookConfig.type;
  }
}
