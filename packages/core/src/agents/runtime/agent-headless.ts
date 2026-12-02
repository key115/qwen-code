/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * AgentHeadless は、AgentCore を使ってタスクを順番に実行するラッパーです。
 * ヘッドレスタスクを一度に1つ実行し、後続のタスク用にチャットセッションを保持します。モデルの推論とツールのスケジューリングはすべて AgentCore に委ねます。
 * 継続的な対話エージェントについては AgentInteractive（フェーズ2）を参照してください。
 * @fileoverview AgentHeadless — sequential task execution wrapper around AgentCore.
 *
 * AgentHeadless runs one headless task at a time while retaining its chat
 * session for follow-up tasks.
 * It delegates all model reasoning and tool scheduling to AgentCore.
 *
 * For persistent interactive agents, see AgentInteractive (Phase 2).
 */

import type { Content, FunctionDeclaration } from '@google/genai';
import type { Config } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type { RuntimeContentGeneratorView } from './agent-context.js';
import { createChildAbortController } from '../../utils/abortController.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { getErrorMessage } from '../../utils/errors.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import type {
  AgentEventEmitter,
  AgentStartEvent,
  AgentErrorEvent,
  AgentFinishEvent,
  AgentHooks,
} from './agent-events.js';
import { AgentEventType } from './agent-events.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type { SubagentExecutor } from './subagent-executor.js';
import type {
  PromptConfig,
  ModelConfig,
  RunConfig,
  ToolConfig,
  AgentExternalInput,
} from './agent-types.js';
import { AgentTerminateMode } from './agent-types.js';
import { logSubagentExecution } from '../../telemetry/loggers.js';
import { SubagentExecutionEvent } from '../../telemetry/types.js';
import { AgentCore, EXTERNAL_MESSAGE_PREFIX } from './agent-core.js';
import { DEFAULT_QWEN_MODEL } from '../../config/models.js';

const debugLogger = createDebugLogger('SUBAGENT');

// `lastError` is spliced into the parent model's tool result, persisted into
// chat history and re-sent on every later turn, so it gets the same treatment
// as the sibling model-visible error text in workflow-orchestrator.ts: control
// characters stripped, then bounded. A provider SDK can pack a whole response
// body into `message` (#13597).
//
// 日本語
// lastError は親のモデルのツール結果に埋め込まれ、
// チャット履歴に保存され、後続の全ターンで再送されます。
// workflow-orchestrator.ts でモデルへ見せるエラーと同じく、制御文字を除去して
// 長さを制限します。プロバイダー SDK は応答の本文全体を
// message に入れることがあるためです（#13597）。
const MAX_MODEL_VISIBLE_ERROR_LENGTH = 500;
// `getErrorMessage` composes `<message> (cause: <detail>)`, so bounding that
// composed string head-first would cut off exactly the cause the fold adds —
// the half that tells the parent what to change. The message is therefore
// bounded short of the total, reserving room for the cause, and the outer bound
// above stays as the backstop for a long cause.
//
// 日本語
// getErrorMessage は <message> (cause: <detail>) を組み立てます。
// 結合後に先頭から長さを制限すると、追加した原因が切り落とされます。
// どこを変更すべきかを伝える部分なので、
// メッセージには全体より短い上限を設け、原因を入れる余地を確保します。
// 原因が長い場合も、上で定義した全体の上限が適用されます。
const MAX_MODEL_VISIBLE_MESSAGE_LENGTH = MAX_MODEL_VISIBLE_ERROR_LENGTH - 100;

/**
 * Whitespace runs collapse to a single space rather than being deleted, so a
 * multi-line provider body keeps its token boundaries — `stripAnsiAndControl`
 * removes `\n`/`\r`/`\t` outright, which would weld adjacent tokens into ones
 * that never existed. The result is still single-line, so it cannot forge the
 * blank-line separator this string is later spliced into.
 *
 * The Unicode format class is dropped on top of the escape/control strip:
 * `\p{Cf}` covers the characters that reorder a row (U+202E) or hide text
 * (zero-width), which `stripAnsiAndControl` leaves alone and which would
 * otherwise survive into text that is rendered for a human and grepped by
 * later consumers. Same clean step as `sanitizeForStderr`
 * (`packages/cli/src/utils/errors.ts`); it is *not* the same pass as
 * `sanitizeDescription`, which strips before it collapses whitespace and so
 * welds the token boundaries this step exists to keep.
 *
 * 日本語
 * 連続した空白は削除せず、空白1つにまとめます。複数行のプロバイダー応答の単語の境界を保つためです。stripAnsiAndControl は改行、復帰、タブを削除するので、そのまま使うと隣接する語が連結します。結果は1行に収め、その後の空行の区切りに影響しないようにします。
 * Unicode の書式制御文字も取り除き、表示内容と検索対象のテキストを揃えます。packages/cli/src/utils/errors.ts の sanitizeForStderr と同じ整形です。sanitizeDescription は文字を除去してから空白をまとめるので、ここで保つ必要がある単語の境界が失われます。
 */
function collapseModelErrorText(text: string): string {
  return stripAnsiAndControl(text.replace(/\s+/g, ' '))
    .replace(/\p{Cf}/gu, '')
    .trim();
}

/**
 * Bound `text` at `max` characters, ending in `…` when it is cut. The cut is
 * snapped off a high surrogate: the result is persisted into chat history and
 * the JSONL transcript, where an unpaired surrogate serializes as a lone
 * `\udXXX` and renders as U+FFFD — mojibake in the one field #13597 added to
 * make a failure readable. `truncateWorkflowText` and
 * `truncateNotificationLabel` hold the same invariant.
 *
 * 日本語
 * text を最大 max 文字に制限し、切り詰めた場合は末尾に … を付けます。
 * 上位サロゲートで終わらない位置に切断点を調整します。チャット履歴や JSONL のトランスクリプトで単独のサロゲートが \udXXX として保存され、U+FFFD として表示されるのを防ぐためです。#13597 で追加したエラー欄を読みやすく保ちます。truncateWorkflowText と truncateNotificationLabel も同じ条件を守ります。
 */
function boundModelErrorText(text: string, max: number): string {
  if (text.length <= max) return text;
  const before = text.charCodeAt(max - 1);
  const end = before >= 0xd800 && before <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/**
 * Copy of `cause` with every `message` on the chain replaced by its
 * `collapseModelErrorText` copy. Cleaning only `message` left the fold itself
 * raw, and `getErrorMessage` head-caps the composed `<message> (cause: …)` at
 * 1 000 RAW characters before the collapse (#13717): escape bytes in the cause
 * then spent the cap on themselves and the 997-character slice landed
 * mid-sequence, evicting the reason a 9-character message had room for.
 *
 * Only what `describeErrorCause` reads is rebuilt: the cleaned `.message`, the
 * own enumerable properties `Object.assign` carries over (`.code` above all,
 * which `describeSingleError` prefixes), `.name` (its fallback when a subclass
 * sets one), `.cause`, and an `AggregateError`'s `.errors` — into a real
 * `AggregateError`, because the unwrap path tests `instanceof` and
 * `AggregateError instanceof Error` is already true, so an `instanceof Error`
 * guard does not keep one out. `.cause` and `.errors` recurse rather than
 * flatten, on `describeCodedCause`'s own limits (depth 8, `visited` set): that
 * walk prefers the *deepest* link carrying a `code`, so cleaning only the outer
 * link would leave the one actually reported raw. Anything that is not an
 * `Error` passes through untouched, like the rethrow below.
 *
 * 日本語
 * cause チェーン上の message をすべて collapseModelErrorText で整形したコピーです。
 * メッセージ本体だけ整形すると、結合する原因は未整形のままです。getErrorMessage は結合後の <message> (cause: …) を整形前の先頭1000文字に制限します（#13717）。原因の制御文字まで長さに含まれ、997文字で切るとシーケンスの途中になるため、9文字の短いメッセージにも本来入るはずの原因が消えていました。
 * describeErrorCause が参照する内容だけを作り直します。整形済みの .message、Object.assign がコピーする列挙可能な自身のプロパティー（特に describeSingleError が接頭辞に使う .code）、サブクラス向けのフォールバックの .name、.cause、AggregateError の .errors が対象です。展開経路が instanceof を確認し、AggregateError のインスタンスは Error にも該当するため、AggregateError は実際のインスタンスとして組み直します。
 * .cause と .errors は平坦化せず、describeCodedCause と同じ上限（深さ8と visited 集合）で再帰処理します。探索は code を持つ最深部を優先するため、外側だけを整形すると実際に報告する原因が未整形のままになります。Error 以外の値は、下の再送出の経路と同様にそのまま通します。
 */
function cleanModelErrorCause(
  cause: unknown,
  depth = 0,
  visited = new Set<object>(),
): unknown {
  if (!(cause instanceof Error) || depth >= 8 || visited.has(cause)) {
    return cause;
  }
  visited.add(cause);

  const message = collapseModelErrorText(cause.message);
  const isAggregate =
    cause instanceof AggregateError && Array.isArray(cause.errors);
  const cleaned = isAggregate
    ? new AggregateError([], message)
    : new Error(message);
  // Own enumerable properties only: `message`, `stack` and a spec-installed
  // `cause`/`errors` are non-enumerable, so the three below are the ones that
  // have to be re-set explicitly after this copy.
  //
  // 日本語
  // 列挙可能な自身のプロパティーだけがコピーされます。
  // message、stack と、仕様に従って作られた cause や errors は列挙できません。
  // このコピーの後で、下にある3つを明示的に設定し直します。
  Object.assign(cleaned, cause);
  cleaned.name = cause.name;
  if ('cause' in cause) {
    cleaned.cause = cleanModelErrorCause(cause.cause, depth + 1, visited);
  }
  if (isAggregate) {
    (cleaned as AggregateError).errors = (cause as AggregateError).errors.map(
      (error) => cleanModelErrorCause(error, depth + 1, visited),
    );
  }
  return cleaned;
}

// ─── Utilities (unchanged, re-exported for consumers) ────────
//
// 日本語
// 共通ユーティリティーです。利用側のため、既存のものを再エクスポートします。

/**
 * Manages the runtime context state for the subagent.
 * This class provides a mechanism to store and retrieve key-value pairs
 * that represent the dynamic state and variables accessible to the subagent
 * during its execution.
 *
 * 日本語
 * サブエージェントの実行時のコンテキスト状態を管理します。
 * 実行中に参照する動的な状態や変数を、キーと値の組として保存・取得できます。
 */
export class ContextState {
  private state: Record<string, unknown> = {};

  /**
   * Retrieves a value from the context state.
   *
   *
   * 日本語
   * コンテキスト状態から値を取り出します。
   * @param key - The key of the value to retrieve.
   *
   * 取得する値のキーです。
   * @returns The value associated with the key, or undefined if the key is not found.
   *
   * キーに対応する値を返します。キーがなければ undefined です。
   */
  get(key: string): unknown {
    return this.state[key];
  }

  /**
   * Sets a value in the context state.
   *
   *
   * 日本語
   * コンテキスト状態に値を設定します。
   * @param key - The key to set the value under.
   *
   * 値を設定するキーです。
   * @param value - The value to set.
   *
   * 設定する値です。
   */
  set(key: string, value: unknown): void {
    this.state[key] = value;
  }

  /**
   * Retrieves all keys in the context state.
   *
   *
   * 日本語
   * コンテキスト状態の全キーを取得します。
   * @returns An array of all keys in the context state.
   *
   * コンテキスト状態のすべてのキーを配列にして返します。
   */
  get_keys(): string[] {
    return Object.keys(this.state);
  }
}

/**
 * Replaces `${...}` placeholders in a template string with values from a context.
 *
 * Only placeholders whose key exists in the provided `ContextState` are
 * substituted; every other `${identifier}` is left in the string verbatim.
 * Templates here are arbitrary markdown, so a subagent definition body that
 * documents a shell or JS template literal (for example `${baseUrl}` inside a
 * code fence) carries sequences that are text, not context keys.
 *
 *
 * 日本語
 * テンプレート文字列の ${...} プレースホルダーをコンテキストの値で置き換えます。
 * 渡された ContextState にキーがある場合にだけ置き換え、それ以外の ${identifier} はそのまま残します。テンプレートは任意の Markdown です。たとえばコードフェンス内の ${baseUrl} がシェルや JavaScript のテンプレートを説明する場合は、コンテキストのキーではなく本文として扱います。
 * @param template The template string containing placeholders.
 *
 * プレースホルダーを含むテンプレートの文字列です。
 * @param context The `ContextState` object providing placeholder values.
 *
 * プレースホルダーの値を提供する ContextState です。
 * @returns The string with every known placeholder replaced and every unknown
 *     one preserved as literal text.
 *
 * 既知のプレースホルダーをすべて展開し、未知のプレースホルダーをそのまま残した文字列です。
 */
export function templateString(
  template: string,
  context: ContextState,
): string {
  const placeholderRegex = /\$\{([a-zA-Z_]\w*)\}/g;
  const contextKeys = new Set(context.get_keys());

  // Substitute the keys the context actually provides and pass the rest
  // through unchanged.
  //
  // 日本語
  // コンテキストにあるキーだけを置き換え、
  // ほかの値はそのまま通します。
  return template.replace(placeholderRegex, (match, key) =>
    contextKeys.has(key) ? String(context.get(key)) : match,
  );
}

// ─── AgentHeadless ──────────────────────────────────────────
//
// 日本語
// AgentHeadless の実装です。

/**
 * AgentHeadless — sequential task executor.
 *
 * Each execute() call runs one task through AgentCore's reasoning loop. Calls
 * must be sequential; later calls reuse the same chat and prepared tools.
 *
 * 日本語
 * AgentHeadless は、タスクを順番に実行します。
 * execute() を呼ぶたびに、AgentCore の推論ループで1件のタスクを実行します。呼び出しを直列に行い、後続の呼び出しでは同じチャットと準備済みのツールを再利用します。
 */
export class AgentHeadless implements SubagentExecutor {
  private readonly core: AgentCore;
  private finalText: string = '';
  private terminateMode: AgentTerminateMode = AgentTerminateMode.ERROR;
  // Best-effort cause behind an ERROR terminateMode, sanitized and bounded for
  // the parent model's tool result (#13597). Not guaranteed under ERROR: a
  // throw out of `createChat` escapes `execute()` before anything is recorded,
  // and a reasoning-loop ERROR that returns instead of throwing copies only the
  // mode. Consumers must treat `undefined` as a normal outcome.
  //
  // 日本語
  // ERROR で終了したときに取得できた原因です。親のモデルのツール結果に含めるため、整形して長さを制限します（#13597）。
  // ERROR の場合でも値があるとは限りません。
  // createChat が例外を投げる場合は、記録前に execute() の外へ伝わります。
  // 推論ループが例外ではなく結果として ERROR を返す場合はモードだけをコピーします。
  // 利用側は undefined も通常の結果として扱う必要があります。
  private lastError: string | undefined;
  // Which loop detector fired when terminateMode is LOOP_DETECTED (#9450).
  //
  // 日本語
  // terminateMode が LOOP_DETECTED の場合に、どのループ検出器が作動したかを示します（#9450）。
  private loopType: string | null = null;
  private chat?: LlmChat;
  private toolsList?: FunctionDeclaration[];
  private executing = false;
  private hasStartedReasoning = false;
  private externalMessageProvider?: () => AgentExternalInput[];
  private externalMessageWaiter?: (
    signal: AbortSignal,
  ) => Promise<AgentExternalInput[]>;
  private externalMessageWaitPredicate?: () => boolean;

  private constructor(core: AgentCore) {
    this.core = core;
  }

  /**
   * Creates a new AgentHeadless instance.
   *
   *
   * 日本語
   * 新しい AgentHeadless インスタンスを作成します。
   * @param name - The name for the subagent, used for logging and identification.
   *
   * ログと識別に使うサブエージェントの名前です。
   * @param runtimeContext - The shared runtime configuration and services.
   *
   * 共有する実行時の設定とサービスです。
   * @param promptConfig - Configuration for the subagent's prompt and behavior.
   *
   * サブエージェントのプロンプトと挙動の設定です。
   * @param modelConfig - Configuration for the generative model parameters.
   *
   * 生成モデルのパラメーターの設定です。
   * @param runConfig - Configuration for the subagent's execution environment.
   *
   * サブエージェントの実行環境の設定です。
   * @param toolConfig - Optional configuration for tools available to the subagent.
   *
   * サブエージェントに利用可能なツールの任意の設定です。
   * @param eventEmitter - Optional event emitter for streaming events to UI.
   *
   * UI へイベントを流すための任意のエミッターです。
   * @param hooks - Optional lifecycle hooks.
   *
   * 任意のライフサイクルフックです。
   * @param runtimeView - Optional runtime view override.
   *
   * ランタイムビューの任意の上書きです。
   * @param taskName - Optional business/task name for local per-invocation
   *   usage labels.
   *
   * ローカルで起動ごとの使用量ラベルに使う、任意の業務名またはタスク名です。
   * @param subagentId - Optional stable invocation id.
   *
   * 任意の安定した起動 ID です。
   */
  static async create(
    name: string,
    runtimeContext: Config,
    promptConfig: PromptConfig,
    modelConfig: ModelConfig,
    runConfig: RunConfig,
    toolConfig?: ToolConfig,
    eventEmitter?: AgentEventEmitter,
    hooks?: AgentHooks,
    runtimeView?: RuntimeContentGeneratorView,
    taskName?: string,
    subagentId?: string,
  ): Promise<AgentHeadless> {
    if (
      runtimeContext.getAgentExecutionBackend?.() === 'container' &&
      !runtimeContext.getExecutionEnvironment?.()
    ) {
      throw new Error(
        'Container execution is required, but this agent has no execution environment. Start a supported regular subagent.',
      );
    }
    const core = new AgentCore(
      name,
      runtimeContext,
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
      eventEmitter,
      hooks,
      runtimeView,
      taskName,
      subagentId,
    );
    return new AgentHeadless(core);
  }

  /**
   * Executes the task in headless mode.
   *
   * This method orchestrates the subagent's execution lifecycle:
   * 1. Creates a chat session
   * 2. Prepares tools
   * 3. Runs the reasoning loop until completion/termination
   * 4. Emits start/finish/error events
   * 5. Records telemetry
   *
   *
   * 日本語
   * ヘッドレスモードでタスクを実行します。
   * チャットセッションを作成し、ツールを準備します。推論ループを完了または打ち切りまで実行し、開始・終了・エラーのイベントを発行して、テレメトリーを記録します。
   * @param context - The current context state containing variables for prompt templating.
   *
   * プロンプト展開用の変数を含む現在のコンテキストです。
   * @param externalSignal - Optional abort signal for external cancellation.
   *
   * 外部から中断するための任意のシグナルです。
   */
  async execute(
    context: ContextState,
    externalSignal?: AbortSignal,
    options: {
      resetStats?: boolean;
      enforceTimeLimitDuringRetryWait?: boolean;
    } = {},
  ): Promise<void> {
    if (this.executing) {
      throw new Error(
        'AgentHeadless does not support concurrent execute() calls.',
      );
    }

    this.executing = true;
    this.finalText = '';
    this.terminateMode = AgentTerminateMode.ERROR;
    this.lastError = undefined;
    // A re-executed instance (stop-hook continuation, resident turns) must
    // not carry the previous run's loop attribution into an ERROR/FINISH
    // spread; the field is only meaningful for a LOOP_DETECTED stop.
    //
    // 日本語
    // 停止フックの継続や常駐エージェントのターンでインスタンスを再実行する場合、
    // 前回どのループで停止したかの情報を ERROR や FINISH に混ぜないようにします。
    // このフィールドが意味を持つのは LOOP_DETECTED で停止した場合だけです。
    this.loopType = null;
    const resetStats = options.resetStats !== false;
    if (resetStats) {
      this.core.resetExecutionStats();
    }

    try {
      await this.core.runInHookFrame(() =>
        this.executeTurn(
          context,
          externalSignal,
          !resetStats,
          options.enforceTimeLimitDuringRetryWait,
        ),
      );
    } finally {
      this.executing = false;
    }
  }

  async executeExternalInputs(
    inputs: AgentExternalInput[],
    externalSignal?: AbortSignal,
    options: { resetStats?: boolean } = {},
  ): Promise<void> {
    if (inputs.length === 0) return;
    const context = new ContextState();
    context.set('external_inputs_override', inputs);
    await this.execute(context, externalSignal, options);
  }

  private async executeTurn(
    context: ContextState,
    externalSignal?: AbortSignal,
    preserveStats = false,
    enforceTimeLimitDuringRetryWait?: boolean,
  ): Promise<void> {
    const initialMessagesOverride = context.get('initial_messages_override') as
      | Content[]
      | undefined;
    const isContinuation = this.hasStartedReasoning;
    const externalInputsOverride = context.get('external_inputs_override') as
      | AgentExternalInput[]
      | undefined;
    // Record the initial user turn in the observable message log before
    // anything that can throw — createChat / prepareTools failures still
    // get a transcript showing the task that was asked, which is what
    // the background-agent detail view reads via AgentCore.getMessages().
    // Mirrors AgentInteractive's run loop.
    //
    // 日本語
    // 例外を投げる可能性がある処理より前に、最初のユーザーターンを監視用のメッセージログに記録します。
    // createChat や prepareTools に失敗しても、
    // 依頼したタスクを示すトランスクリプトが残ります。
    // バックグラウンドエージェントの詳細ビューは AgentCore.getMessages() でこの内容を取得します。
    // AgentInteractive の実行ループと同じ挙動です。
    const initialTaskText = String(
      (context.get('task_prompt') as string) ?? 'Get Started!',
    );
    if (externalInputsOverride) {
      const transcriptInputs = externalInputsOverride;
      for (const input of transcriptInputs) {
        this.core.eventEmitter.emit(AgentEventType.EXTERNAL_MESSAGE, {
          subagentId: this.core.subagentId,
          kind: typeof input === 'string' ? 'message' : input.kind,
          text: typeof input === 'string' ? input : input.text,
          timestamp: Date.now(),
        });
      }
    } else if (isContinuation) {
      this.core.eventEmitter.emit(AgentEventType.EXTERNAL_MESSAGE, {
        subagentId: this.core.subagentId,
        kind: 'message',
        text: initialTaskText,
        timestamp: Date.now(),
      });
    } else if (
      !initialMessagesOverride ||
      initialMessagesOverride.length === 0
    ) {
      this.core.pushMessage('user', initialTaskText);
    }

    let chat = this.chat;
    if (!chat) {
      chat = await this.core.createChat(context);
      this.chat = chat;
    }

    if (!chat) {
      this.terminateMode = AgentTerminateMode.ERROR;
      this.lastError = 'Failed to create the agent chat session.';
      return;
    }

    // Child controller propagates from optional externalSignal and auto-cleans
    // its parent listener when aborted (see utils/abortController.ts).
    //
    // 日本語
    // 子コントローラーは任意の externalSignal から中断を伝え、
    // 中断時に親のリスナーを自動解除します。utils/abortController.ts を参照してください。
    const abortController = createChildAbortController(externalSignal);

    try {
      if (!this.toolsList) {
        this.toolsList = await this.core.prepareTools();
      }
      const toolsList = this.toolsList;

      const initialMessages = externalInputsOverride
        ? [
            {
              role: 'user' as const,
              parts: externalInputsOverride.map((input) => ({
                text:
                  typeof input === 'string'
                    ? `${EXTERNAL_MESSAGE_PREFIX} ${input}`
                    : input.text,
              })),
            },
          ]
        : isContinuation
          ? [
              {
                role: 'user' as const,
                parts: [
                  { text: `${EXTERNAL_MESSAGE_PREFIX} ${initialTaskText}` },
                ],
              },
            ]
          : initialMessagesOverride && initialMessagesOverride.length > 0
            ? initialMessagesOverride
            : [{ role: 'user' as const, parts: [{ text: initialTaskText }] }];

      const startTime =
        preserveStats && this.core.executionStats.startTimeMs > 0
          ? this.core.executionStats.startTimeMs
          : Date.now();
      const roundOffset = preserveStats ? this.core.executionStats.rounds : 0;
      if (!preserveStats || this.core.executionStats.startTimeMs === 0) {
        this.core.executionStats.startTimeMs = startTime;
        this.core.stats.start(startTime);
      }

      try {
        // Emit start event
        //
        // 日本語
        // 開始イベントを発行します。
        this.core.eventEmitter?.emit(AgentEventType.START, {
          subagentId: this.core.subagentId,
          name: this.core.name,
          model:
            this.core.modelConfig.model ||
            this.core.runtimeContext.getModel() ||
            DEFAULT_QWEN_MODEL,
          tools: (this.core.toolConfig?.tools || ['*']).map((t) =>
            typeof t === 'string' ? t : t.name,
          ),
          timestamp: Date.now(),
        } as AgentStartEvent);

        // Log telemetry for subagent start
        //
        // 日本語
        // サブエージェントの開始をテレメトリーに記録します。
        const startEvent = new SubagentExecutionEvent(
          this.core.name,
          'started',
        );
        logSubagentExecution(this.core.runtimeContext, startEvent);

        // Delegate to AgentCore's reasoning loop
        //
        // 日本語
        // AgentCore の推論ループへ処理を委ねます。
        this.hasStartedReasoning = true;
        const result = await this.core.runReasoningLoop(
          chat,
          initialMessages,
          toolsList,
          abortController,
          {
            maxTurns: this.core.runConfig.max_turns,
            maxTimeMinutes: this.core.runConfig.max_time_minutes,
            startTimeMs: startTime,
            roundOffset,
            getExternalMessages: this.externalMessageProvider,
            waitForExternalMessages: this.externalMessageWaiter,
            shouldWaitForExternalMessages: this.externalMessageWaitPredicate,
            enforceTimeLimitDuringRetryWait,
          },
        );

        this.finalText = result.text;
        this.terminateMode = result.terminateMode ?? AgentTerminateMode.GOAL;
        this.loopType = result.loopType ?? null;
      } catch (error) {
        debugLogger.error('Error during subagent execution:', error);
        this.terminateMode = AgentTerminateMode.ERROR;
        const message = error instanceof Error ? error.message : String(error);
        // Retained on the instance because the rethrow below is what the caller
        // sees; without this the reason is only ever emitted as an event. The
        // model-visible copy is sanitized and bounded and folds in `cause`,
        // which raw `error.message` drops; the event below keeps the full text
        // because it goes to the transcript, not to the model.
        //
        // Bound the message before `getErrorMessage` composes the cause onto
        // it, not after — see MAX_MODEL_VISIBLE_MESSAGE_LENGTH. Non-Error
        // rejections are passed through untouched and rely on the outer bound.
        //
        // Sanitize before bounding, not after: the budget has to be spent on the
        // text the parent actually reads. Bounding the raw message let an
        // ANSI-coloured failure fill it with escape bytes that
        // `stripAnsiAndControl` then deleted, leaving a stub of the reason.
        // Every Error goes through the cleaned copy, not only one long enough to
        // need the bound: `getErrorMessage` head-caps a composed
        // `<message> (cause: …)` at 1 000 RAW characters, so escape bytes in a
        // shorter message still evict the folded cause. A message that cleans
        // to nothing falls back to the name rather than to the raw Error, which
        // would spend that same cap on the very escape bytes the cleaning
        // removed and leave the parent the truthy stub `...`. The folded
        // `cause` is cleaned for the same reason (#13717): it is composed onto
        // the message *inside* that 1 000-RAW-character cap, so leaving it raw
        // let an ANSI-coloured cause evict itself.
        //
        // 日本語
        // 下の再送出が呼び出し側に届くため、原因はインスタンスに保存します。
        // 保存しなければ、原因はイベントに出るだけです。
        // モデルが見るコピーは整形して長さを制限し、cause も含めます。
        // 生の error.message では原因が落ちます。下のイベントに載せる全文は、
        // モデルではなくトランスクリプトに送ります。
        //
        // getErrorMessage が原因を結合する前に、メッセージの長さを制限します。
        // MAX_MODEL_VISIBLE_MESSAGE_LENGTH を参照してください。
        // Error 以外の拒否値はそのまま通し、全体の上限だけを適用します。
        //
        // 先に整形し、その結果に上限を適用します。
        // 親が実際に読むテキストに文字数を使うためです。
        // 生のメッセージを切ると、ANSI で色を付けたエラーの制御文字が上限に数えられ、
        // 後から stripAnsiAndControl が消すため、原因が断片しか残りません。
        // 長さを制限する必要があるものに限らず、すべての Error で整形したコピーを使います。
        // getErrorMessage は組み立てた
        // <message> (cause: …) を生の先頭1000文字で制限します。
        // 短いメッセージでも、エスケープシーケンスが枠を使い、結合した原因が落ちる場合があります。
        // 整形後に空なら、生の Error に戻さず名前を使います。
        // 生の Error に戻すと、整形で除去した文字が同じ上限を消費し、
        // 親には真と評価される ... だけが残ります。
        // 同じ理由で、結合する cause も整形します（#13717）。
        // 原因も生の1000文字の上限内でメッセージに結合するため、
        // ANSI の色付きの原因を未整形のまま渡すと、原因自身が枠から押し出されます。
        const cleanedMessage =
          error instanceof Error ? collapseModelErrorText(error.message) : '';
        const bounded =
          error instanceof Error
            ? {
                message: boundModelErrorText(
                  cleanedMessage || error.name || 'Error',
                  MAX_MODEL_VISIBLE_MESSAGE_LENGTH,
                ),
                cause: cleanModelErrorCause(error.cause),
              }
            : error;
        const clean = collapseModelErrorText(getErrorMessage(bounded));
        this.lastError = boundModelErrorText(
          clean,
          MAX_MODEL_VISIBLE_ERROR_LENGTH,
        );
        this.core.eventEmitter?.emit(AgentEventType.ERROR, {
          subagentId: this.core.subagentId,
          error: message,
          timestamp: Date.now(),
        } as AgentErrorEvent);

        throw error;
      } finally {
        this.core.executionStats.totalDurationMs =
          Date.now() - this.core.executionStats.startTimeMs;
        const summary = this.core.stats.getSummary(Date.now());
        this.core.eventEmitter?.emit(AgentEventType.FINISH, {
          subagentId: this.core.subagentId,
          terminateReason: this.terminateMode,
          ...(this.loopType ? { loopType: this.loopType } : {}),
          timestamp: Date.now(),
          rounds: summary.rounds,
          totalDurationMs: summary.totalDurationMs,
          totalToolCalls: summary.totalToolCalls,
          successfulToolCalls: summary.successfulToolCalls,
          failedToolCalls: summary.failedToolCalls,
          inputTokens: summary.inputTokens,
          outputTokens: summary.outputTokens,
          totalTokens: summary.totalTokens,
        } as AgentFinishEvent);

        const completionEvent = new SubagentExecutionEvent(
          this.core.name,
          this.terminateMode === AgentTerminateMode.GOAL
            ? 'completed'
            : 'failed',
          {
            terminate_reason: this.terminateMode,
            ...(this.loopType ? { loop_type: this.loopType } : {}),
            result: this.finalText,
            execution_summary: this.core.stats.formatCompact(
              'Subagent execution completed',
            ),
          },
        );
        logSubagentExecution(this.core.runtimeContext, completionEvent);

        await this.core.hooks?.onStop?.({
          subagentId: this.core.subagentId,
          name: this.core.name,
          terminateReason: this.terminateMode,
          summary: summary as unknown as Record<string, unknown>,
          timestamp: Date.now(),
        });
      }
    } finally {
      // Outer finally guarantees the child's parent-signal listener is
      // detached even if prepareTools or initialMessages prep throws before
      // the inner try runs.
      //
      // 日本語
      // 外側の finally は、子が親のシグナルに登録したリスナーを必ず解除します。
      // 内側の try に到達する前に prepareTools や initialMessages の準備が例外を投げても、
      // 解除処理は実行されます。
      abortController.abort();
    }
  }

  // ─── Accessors ─────────────────────────────────────────────
  //
  // 日本語
  // 状態を参照するアクセサーです。

  /**
   * Provides access to the underlying AgentCore for advanced use cases.
   * Used by AgentInteractive and InProcessBackend.
   *
   * 日本語
   * 処理を組み合わせる場合などに、内部の AgentCore にアクセスできます。
   * AgentInteractive と InProcessBackend が使います。
   */
  getCore(): AgentCore {
    return this.core;
  }

  get executionStats() {
    return this.core.executionStats;
  }

  set executionStats(value) {
    this.core.executionStats = value;
  }

  getEventEmitter() {
    return this.core.getEventEmitter();
  }

  getStatistics() {
    return this.core.getStatistics();
  }

  getExecutionSummary(): AgentStatsSummary {
    return this.core.getExecutionSummary();
  }

  getFinalText(): string {
    return this.finalText;
  }

  getTerminateMode(): AgentTerminateMode {
    return this.terminateMode;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  /**
   * Sets a callback that the reasoning loop calls between tool rounds
   * to drain external messages (e.g. from SendMessage tool).
   *
   * 日本語
   * ツールのラウンドの間に外部メッセージのキューを読み出す、推論ループ用のコールバックを設定します。
   * メッセージは SendMessage などから届きます。
   */
  setExternalMessageProvider(provider: () => AgentExternalInput[]): void {
    this.externalMessageProvider = provider;
  }

  setExternalMessageWaiter(
    waiter: (signal: AbortSignal) => Promise<AgentExternalInput[]>,
  ): void {
    this.externalMessageWaiter = waiter;
  }

  setExternalMessageWaitPredicate(predicate: () => boolean): void {
    this.externalMessageWaitPredicate = predicate;
  }

  get name(): string {
    return this.core.name;
  }

  get runtimeContext(): Config {
    return this.core.runtimeContext;
  }
}
