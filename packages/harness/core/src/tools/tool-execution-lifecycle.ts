/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Composable execution pipeline for a single tool invocation.
 *
 * Stages: runtime validation → BeforeTool hooks → policy check →
 * confirmation (optional) → execution → AfterTool hooks.
 *
 * The pipeline is decoupled from scheduler state and diagnostics; callers
 * inject confirmation, policy and hooks through options.
 *
 * 日本語
 * 単一のツール呼び出しを実行するための、組み立て可能（composable）な実行パイプライン。
 *
 * 段階: 実行時検証 → BeforeTool フック → ポリシー（権限）チェック →
 * 確認（任意） → 実行 → AfterTool フック。
 *
 * このパイプラインはスケジューラーの状態や診断処理から切り離されており、
 * 呼び出し側が確認・ポリシー・フックを options 経由で注入する。
 *
 * 【補足】このファイルの役割:
 * - 主な呼び出し元は packages/harness/core/src/tools/streaming-tool-executor.ts の
 *   runToolUseLifecycle({...}) 呼び出し（LLM が要求したツール呼び出しを 1 件ずつ実行する箇所）。
 * - 「どの段階で止まったか（stage）」「キャンセルか拒否か」を ToolUseLifecycleResult で返し、
 *   呼び出し側はそれを見て LLM に返すエラーメッセージやテレメトリを組み立てる。
 * - 例外はこの関数内で基本的にすべて捕捉され、戻り値（result / error）として表現される。
 *   そのため呼び出し側は try/catch ではなく stage と error を見て分岐すればよい。
 */

import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from './tools.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import { toError, isCancelledError } from './abort-utils.js';
import type { PostToolUseFailureHookResult } from './hook-types.js';
import {
  handlePostToolUseFailure,
  applyFailureHookResult,
} from './tool-hooks.js';
import { runLogger } from '../utils/runLogger.js';
import type { ToolDenialKind } from '../protocol/schemas/common.js';
import type { ToolPermissionDecision } from '../protocol/schemas/common.js';

// ---------------------------------------------------------------------------
// 型定義
// Types
// ---------------------------------------------------------------------------

/**
 * Outcome of the before-execution phase (hooks + policy + confirmation).
 *
 * - `'proceed'` — Execution should continue normally.
 * - `'denied'` — A user, policy, hook, or controller denied permission.
 * - `'cancelled'` — The prompt or turn was aborted without a permission answer.
 * - `'hook-error'` — Hook evaluation itself failed; `error` describes the failure.
 *
 * 日本語
 * 実行前フェーズ（フック + ポリシー + 確認）の結果。
 *
 * - `'proceed'` — 通常どおり実行を続けてよい。
 * - `'denied'` — ユーザー・ポリシー・フック・コントローラーのいずれかが許可を拒否した。
 * - `'cancelled'` — 許可の回答が得られないままプロンプトやターンが中断された。
 * - `'hook-error'` — フックの評価そのものが失敗した。`error` に失敗内容が入る。
 *
 * 【補足】TypeScript の「判別可能なユニオン型（discriminated union）」。status の値ごとに
 * 持てるフィールドが異なり、switch (outcome.status) で分岐するとそのケース内では型が自動で
 * 絞り込まれる（Java の sealed interface + パターンマッチに近い）。
 * modifiedArgs はフックがツール引数を書き換えた場合にのみ入る。
 * `import('./tool-error.js').ToolErrorType` はファイル先頭で import せずにその場で型だけを参照する書き方。
 */
export type PreExecutionOutcome =
  | {
      status: 'proceed';
      modifiedArgs?: Record<string, unknown>;
    }
  | {
      status: 'denied';
      error: Error;
      errorType?: import('./tool-error.js').ToolErrorType;
      permissionDeniedHookRetry?: boolean;
      toolDenialKind?: ToolDenialKind;
      userFeedback?: string;
      decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
      decisionReason?: string;
    }
  | {
      status: 'cancelled';
      error: Error;
      toolDenialKind?: ToolDenialKind;
      userFeedback?: string;
      decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
      decisionReason?: string;
    }
  | { status: 'hook-error'; error: Error };

/**
 * Callback that performs the actual tool execution.
 * Receives the (possibly arg-modified) invocation and per-tool signal.
 * Returns the raw ToolResult.
 *
 * 日本語
 * 実際のツール実行を行うコールバック。
 * （引数書き換え後の可能性がある）invocation と、ツールごとの中断シグナル（AbortSignal）を受け取り、
 * 加工前の ToolResult を返す。
 */
export type ExecuteFn = (
  invocation: AnyToolInvocation,
  signal: AbortSignal,
) => Promise<ToolResult>;

/**
 * Optional pre-execution gate callback.
 *
 * Called before execution to evaluate hooks, policy, and user confirmation.
 * The caller (typically the Scheduler) implements this to integrate with
 * its existing hook/policy/confirmation infrastructure.
 *
 * Returns a `PreExecutionOutcome` indicating whether execution should proceed.
 *
 * 日本語
 * 任意指定の実行前ゲート（gate）コールバック。
 *
 * 実行前に呼ばれ、フック・ポリシー・ユーザー確認を評価する。
 * 呼び出し側（通常はスケジューラー）が、既存のフック/ポリシー/確認の仕組みと
 * 連携させるためにこれを実装する。
 *
 * 実行を続けるべきかどうかを `PreExecutionOutcome` で返す。
 */
export type PreExecutionGateFn = (
  invocation: AnyToolInvocation,
  request: ToolCallRequestInfo,
  tool: AnyDeclarativeTool,
  signal: AbortSignal,
  toolUseContext?: import('./tool-types.js').ToolUseContext,
) => Promise<PreExecutionOutcome>;

/**
 * Optional post-execution callback.
 *
 * Called after successful execution to fire AfterTool hooks and perform
 * any cleanup or reporting. The result is provided for inspection but
 * must not be mutated.
 *
 * 日本語
 * 任意指定の実行後コールバック。
 *
 * 実行が成功した後に呼ばれ、AfterTool フックの発火や後処理・報告を行う。
 * result は確認用に渡されるが、書き換えてはならない。
 */
export type PostExecutionFn = (
  invocation: AnyToolInvocation,
  request: ToolCallRequestInfo,
  tool: AnyDeclarativeTool,
  result: ToolResult,
) => Promise<void>;

/**
 * Optional failure hook callback.
 *
 * Called when execution throws or returns an error, giving hooks a chance
 * to recover (return a ToolResult) or enhance the error message.
 *
 * 日本語
 * 任意指定の失敗時フックのコールバック。
 *
 * 実行が例外を投げた、またはエラーを返したときに呼ばれ、フックに回復の機会
 * （ToolResult を返す）やエラーメッセージを補強する機会を与える。
 * 【補足】実際には下の runToolUseLifecycle では「execute が例外を投げた場合」にのみ呼ばれる
 * （ToolResult.error を返した場合には呼ばれない）。
 */
export type FailureHookFn = (
  toolName: string,
  error: Error,
  toolInput: Record<string, unknown>,
) => Promise<PostToolUseFailureHookResult | undefined>;

// 【補足】runToolUseLifecycle() に渡す設定。必須は invocation/request/tool/signal/execute の 5 つで、
// 残りの ? 付きプロパティ（オプショナル）は省略するとその段階がスキップされる。
/** Configuration for runToolUseLifecycle(). */
// （runToolUseLifecycle() の設定。）
export interface ToolUseLifecycleOptions {
  /** The built tool invocation. */
  // （構築済みのツール呼び出し（invocation）。パラメータ検証済みで、execute() 可能な状態。）
  readonly invocation: AnyToolInvocation;
  /** The original tool call request info. */
  // （元のツール呼び出し要求情報。callId・ツール名・引数などを含む。）
  readonly request: ToolCallRequestInfo;
  /** The resolved tool definition. */
  // （解決済みのツール定義。）
  readonly tool: AnyDeclarativeTool;
  /** Per-tool abort signal. */
  // （ツールごとの中断シグナル。ユーザーの Esc などで aborted になる。）
  readonly signal: AbortSignal;
  /** Actual execution function — delegates to executeToolWithHooks or equivalent. */
  // （実際の実行関数。executeToolWithHooks などに処理を委譲する。）
  readonly execute: ExecuteFn;
  /**
   * Optional pre-execution gate (hooks, policy, confirmation).
   * If omitted, execution proceeds unconditionally.
   * （任意の実行前ゲート（フック・ポリシー・確認）。省略すると無条件で実行に進む。）
   */
  readonly preExecutionGate?: PreExecutionGateFn;
  /**
   * Optional post-execution callback (after-hooks, diagnostics).
   * If omitted, no post-processing is performed.
   * （任意の実行後コールバック（after フック、診断）。省略すると後処理は何もしない。）
   */
  readonly postExecution?: PostExecutionFn;
  /**
   * Optional failure hook (PostToolUseFailure).
   * Called when execution throws, enabling error recovery or enhancement.
   * If omitted, errors pass through unchanged.
   * （任意の失敗時フック（PostToolUseFailure）。実行が例外を投げたときに呼ばれ、
   *   エラーからの回復や補強を可能にする。省略するとエラーはそのまま返る。）
   */
  readonly failureHook?: FailureHookFn;
  /**
   * Optional ToolUseContext forwarded to the pre-execution gate.
   * Carries skill permission overlays and other query-scoped state.
   * （実行前ゲートに転送される任意の ToolUseContext。スキルの権限オーバーレイなど、
   *   クエリ単位の状態を運ぶ。）
   */
  readonly toolUseContext?: import('./tool-types.js').ToolUseContext;
}

/** Result of the lifecycle pipeline. */
// （ライフサイクルパイプラインの結果。）
export interface ToolUseLifecycleResult {
  /** The raw ToolResult, or undefined if execution was blocked/cancelled. */
  // （加工前の ToolResult。実行がブロック/キャンセルされた場合は undefined。）
  readonly result: ToolResult | undefined;
  /** Error if the pipeline failed at any stage. */
  // （いずれかの段階でパイプラインが失敗した場合のエラー。）
  readonly error: Error | undefined;
  /** Whether the call ended by cancellation rather than a permission denial. */
  // （権限拒否ではなくキャンセルによって終わったかどうか。）
  readonly cancelled: boolean;
  /** Invocation that was actually executed, after any pre-gate arg rewrite. */
  // （実際に実行された invocation。実行前ゲートが引数を書き換えた場合は再構築後のもの。）
  readonly invocation?: AnyToolInvocation;
  /**
   * Which stage produced the outcome:
   * - `'validation'` — A runtime precondition failed before permission checks.
   * - `'pre-gate'` — Blocked by hooks, policy, or user confirmation.
   * - `'build'` — Rebuilding the invocation after a pre-gate arg rewrite failed.
   * - `'execution'` — Produced by the execute callback.
   * - `'post-hook'` — After-hook failed (result is still available).
   * - `'abort'` — Cancelled by abort signal before execution started.
   *
   * 日本語
   * どの段階が結果を生んだか:
   * - `'validation'` — 権限チェックより前の実行時前提条件チェックで失敗した。
   * - `'pre-gate'` — フック・ポリシー・ユーザー確認によってブロックされた。
   * - `'build'` — 実行前ゲートの引数書き換え後、invocation の再構築に失敗した。
   * - `'execution'` — execute コールバックが生んだ結果（成功も含む）。
   * - `'post-hook'` — after フックが失敗した（result は利用可能なまま）。
   * - `'abort'` — 実行開始前に中断シグナルでキャンセルされた。
   */
  readonly stage:
    | 'validation'
    | 'pre-gate'
    | 'build'
    | 'execution'
    | 'post-hook'
    | 'abort';
  /** Pre-gate terminal status when the gate blocked execution. */
  // （実行前ゲートが実行をブロックした場合の最終ステータス。
  //   Exclude<..., 'proceed'> は「'proceed' 以外の status」という型。）
  readonly preExecutionStatus?: Exclude<
    PreExecutionOutcome['status'],
    'proceed'
  >;
  /** Error type supplied by policy/hook gates. */
  // （ポリシー/フックのゲートが指定したエラー種別。）
  readonly errorType?: import('./tool-error.js').ToolErrorType;
  /** PermissionDenied hook requested that the model may retry this denied tool. */
  // （PermissionDenied フックが「この拒否されたツールをモデルが再試行してよい」と要求したか。）
  readonly permissionDeniedHookRetry?: boolean;
  /** Stable permission denial status produced by the pre-execution gate. */
  // （実行前ゲートが生成した、安定した（表示文言に依存しない）権限拒否の種別。）
  readonly toolDenialKind?: ToolDenialKind;
  /** 原始用户拒绝反馈；不得从工具结果或错误文案推断。 */
  // （ユーザーが拒否時に入力した生のフィードバック。ツール結果やエラー文言から推測してはならない。）
  readonly userFeedback?: string;
  /** Structured permission reason metadata produced by the pre-execution gate. */
  // （実行前ゲートが生成した、構造化された権限判定理由のメタデータ。）
  readonly decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
  readonly decisionReason?: string;
  /** Additional contexts from PostToolUseFailure hooks. */
  // （PostToolUseFailure フックが追加したコンテキスト文字列。LLM への結果に添えられる。）
  readonly failureAdditionalContexts?: string[];
}

// ---------------------------------------------------------------------------
// Pipeline
// パイプライン本体
// ---------------------------------------------------------------------------

/**
 * Runs the full lifecycle for a single tool invocation.
 *
 * This is the composable, pure-function pipeline that the STE's
 * `executeTool` callback should delegate to.
 *
 *
 * 日本語
 * 単一のツール呼び出しについて、ライフサイクル全体を実行する。
 *
 * STE（StreamingToolExecutor）の `executeTool` コールバックが処理を委譲すべき、
 * 組み立て可能で純粋関数的なパイプライン。
 *
 * 【補足】処理の流れ:
 * 0. 開始前に signal が中断済みなら、何もせず stage='abort' で返す。
 * 1. invocation.validateBeforePermission があれば実行時検証を行う。失敗なら stage='validation'。
 *    （権限確認ダイアログを出す前に、明らかに無効な呼び出しを弾くため）
 * 2. preExecutionGate があればフック・ポリシー・ユーザー確認を評価する。
 *    proceed 以外なら stage='pre-gate' で返す。フックが引数を書き換えたら invocation を再構築する。
 * 3. execute() で実際にツールを実行する。例外時は failureHook で回復を試みる。
 * 4. postExecution（after フック）を呼ぶ。失敗しても result は保持したまま stage='post-hook' で返す。
 * 5. 成功として返す。ただしツールが ToolResult.error を返した場合は error も埋める。
 *
 * （戻り値: 成功時は ToolResult、それ以外はエラー/キャンセルを表す結果。）
 * @returns A ToolResult on success, or an error/cancellation result.
 */
export async function runToolUseLifecycle(
  options: ToolUseLifecycleOptions,
): Promise<ToolUseLifecycleResult> {
  // 【補足】分割代入（destructuring）で options の各プロパティをローカル変数に取り出している。
  // effectiveInvocation は「実際に実行する invocation」。手順 2 でフックが引数を書き換えると差し替わる。
  const {
    invocation,
    request,
    tool,
    signal,
    execute,
    preExecutionGate,
    postExecution,
    failureHook,
  } = options;
  let effectiveInvocation = invocation;

  // -----------------------------------------------------------------------
  // 0. Abort check
  // 0. 中断チェック
  // -----------------------------------------------------------------------
  if (signal.aborted) {
    runLogger.debug(`[ToolLifecycle] "${tool.name}" aborted before start`);
    return {
      result: undefined,
      error: new Error('Operation cancelled'),
      cancelled: true,
      stage: 'abort',
      invocation: effectiveInvocation,
      toolDenialKind: 'cancelled',
    };
  }

  // -----------------------------------------------------------------------
  // 1. Runtime validation (before hooks, policy, confirmation)
  // 1. 実行時検証（フック・ポリシー・確認より前に行う）
  // 【補足】validateBeforePermission はツールが任意で実装するメソッド。問題がなければ
  // 何も返さず（undefined）、問題があればエラー入りの ToolResult を返す。
  // ...options.toolUseContext はスプレッド構文で、コンテキストの全プロパティをコピーした上で
  // signal と callId を追加/上書きしている。
  // -----------------------------------------------------------------------
  if (effectiveInvocation.validateBeforePermission) {
    try {
      const validationResult = await effectiveInvocation.validateBeforePermission({
        ...options.toolUseContext,
        signal,
        callId: request.callId,
      });
      if (validationResult) {
        const error = new Error(
          validationResult.error?.message ?? 'Tool validation failed',
        );
        runLogger.debug(
          `[ToolLifecycle] "${tool.name}" runtime validation failed: ${error.message}`,
        );
        return {
          result: validationResult,
          error,
          cancelled: false,
          stage: 'validation',
          invocation: effectiveInvocation,
        };
      }
    } catch (validationError) {
      // 【補足】検証処理自体が例外を投げた場合。中断が原因ならキャンセル扱いにする。
      const error = toError(validationError);
      const cancelled = isCancelledError(validationError, signal);
      runLogger.warn(
        `[ToolLifecycle] "${tool.name}" runtime validation threw: ${error.message}`,
      );
      return {
        result: undefined,
        error,
        cancelled,
        stage: 'validation',
        invocation: effectiveInvocation,
        ...(cancelled ? { toolDenialKind: 'cancelled' as const } : {}),
      };
    }
  }

  // -----------------------------------------------------------------------
  // 2. Pre-execution gate (hooks, policy, confirmation)
  // 2. 実行前ゲート（フック・ポリシー・確認）
  // -----------------------------------------------------------------------
  if (preExecutionGate) {
    try {
      const gateOutcome = await preExecutionGate(
        effectiveInvocation,
        request,
        tool,
        signal,
        options.toolUseContext,
      );

      // PermissionRequest { interrupt: true } both denies this tool and aborts
      // the turn. Preserve that specific denial instead of rendering it as a
      // generic user cancellation; other outcomes keep the existing behavior.
      // （日本語）PermissionRequest フックが { interrupt: true } を返すと、このツールを拒否すると同時に
      // ターン自体も中断する。その特定の拒否を一般的な「ユーザーによるキャンセル」として
      // 表示してしまわないよう保持する。それ以外の結果は従来どおりの挙動とする。
      // 【補足】つまり「ゲート待ちの間にユーザーが中断した」場合は、ゲートの結果に関わらず
      // キャンセル扱い。ただし denied の場合だけは拒否情報を優先して下の case 'denied' に進む。
      if (signal.aborted && gateOutcome.status !== 'denied') {
        return {
          result: undefined,
          error: new Error('Operation cancelled'),
          cancelled: true,
          stage: 'abort',
          invocation: effectiveInvocation,
          toolDenialKind: 'cancelled',
        };
      }

      switch (gateOutcome.status) {
        case 'proceed':
          // Continue to execution. Args may have been modified by hooks.
          // （日本語）実行へ進む。引数がフックによって変更されている可能性がある。
          // 【補足】request.args も書き換えるため、後続のログや結果表示にも変更後の引数が反映される。
          // tool.build() はパラメータ検証も行うので、不正な引数に書き換えられた場合は例外になり stage='build' で返る。
          if (gateOutcome.modifiedArgs) {
            try {
              request.args = gateOutcome.modifiedArgs;
              effectiveInvocation = tool.build(gateOutcome.modifiedArgs, options.toolUseContext);
            } catch (buildError) {
              const error = toError(buildError);
              runLogger.warn(
                `[ToolLifecycle] "${tool.name}" rebuild after pre-gate failed: ${error.message}`,
              );
              return {
                result: undefined,
                error,
                cancelled: false,
                stage: 'build',
              };
            }
          }
          runLogger.debug(`[ToolLifecycle] "${tool.name}" pre-gate: proceed`);
          break;
        case 'denied':
          runLogger.debug(
            `[ToolLifecycle] "${tool.name}" pre-gate: denied — ${gateOutcome.error.message}`,
          );
          return {
            result: undefined,
            error: gateOutcome.error,
            cancelled: false,
            stage: 'pre-gate',
            invocation: effectiveInvocation,
            preExecutionStatus: gateOutcome.status,
            errorType: gateOutcome.errorType,
            permissionDeniedHookRetry: gateOutcome.permissionDeniedHookRetry,
            toolDenialKind: gateOutcome.toolDenialKind,
            userFeedback: gateOutcome.userFeedback,
            decisionReasonType: gateOutcome.decisionReasonType,
            decisionReason: gateOutcome.decisionReason,
          };
        case 'cancelled':
          runLogger.debug(
            `[ToolLifecycle] "${tool.name}" pre-gate: cancelled — ${gateOutcome.error.message}`,
          );
          return {
            result: undefined,
            error: gateOutcome.error,
            cancelled: true,
            stage: 'pre-gate',
            invocation: effectiveInvocation,
            preExecutionStatus: gateOutcome.status,
            toolDenialKind: gateOutcome.toolDenialKind,
            userFeedback: gateOutcome.userFeedback,
            decisionReasonType: gateOutcome.decisionReasonType,
            decisionReason: gateOutcome.decisionReason,
          };
        case 'hook-error':
          runLogger.warn(
            `[ToolLifecycle] "${tool.name}" pre-gate: hook-error — ${gateOutcome.error.message}`,
          );
          return {
            result: undefined,
            error: gateOutcome.error,
            cancelled: false,
            stage: 'pre-gate',
            invocation: effectiveInvocation,
            preExecutionStatus: gateOutcome.status,
          };
        default:
          // Exhaustiveness check for future gate outcome additions
          // （日本語）将来ゲート結果の種類が追加されたときのための網羅性チェック
          break;
      }
    } catch (gateError) {
      // If the gate itself throws, treat as a pre-gate error
      // （日本語）ゲート自体が例外を投げた場合は、実行前ゲートのエラーとして扱う
      runLogger.warn(
        `[ToolLifecycle] "${tool.name}" pre-gate threw: ${toError(gateError).message}`,
      );
      return {
        result: undefined,
        error: toError(gateError),
        cancelled: signal.aborted,
        stage: 'pre-gate',
        invocation: effectiveInvocation,
        ...(signal.aborted ? { toolDenialKind: 'cancelled' as const } : {}),
      };
    }
  }

  // -----------------------------------------------------------------------
  // 3. Execute
  // 3. 実行
  // 【補足】recoveredAdditionalContexts は、失敗時フックがエラーから回復した場合に
  // フックが追加したコンテキストを保持し、最後の成功結果に載せるための変数。
  // -----------------------------------------------------------------------
  let toolResult: ToolResult;
  let recoveredAdditionalContexts: string[] | undefined;
  const execStartMs = Date.now();
  try {
    toolResult = await execute(effectiveInvocation, signal);
    runLogger.debug(
      `[ToolLifecycle] "${tool.name}" executed in ${Date.now() - execStartMs}ms`,
    );
  } catch (execError) {
    const cancelled = isCancelledError(execError, signal);
    const execErr = toError(execError);
    runLogger.warn(
      `[ToolLifecycle] "${tool.name}" execution failed (${Date.now() - execStartMs}ms, cancelled=${cancelled}): ${execErr.message}`,
    );

    // --- Failure hook (PostToolUseFailure) ---
    // （日本語）失敗時フック（PostToolUseFailure）。
    // 【補足】キャンセル（ユーザー中断）の場合はフックを呼ばない。中断は「失敗」ではないため。
    // effectiveInvocation.params || {} は params が無い（undefined 等）場合に空オブジェクトを使う。
    if (!cancelled && failureHook) {
      const toolInput = (effectiveInvocation.params || {}) as Record<
        string,
        unknown
      >;
      const failureResult = await handlePostToolUseFailure(
        tool.name,
        execErr,
        toolInput,
        failureHook,
      );
      const applied = applyFailureHookResult(failureResult, execErr);
      if (applied.recovered) {
        // Hook fully recovered — treat as successful execution
        // （日本語）フックが完全に回復した — 実行成功として扱う
        runLogger.debug(
          `[ToolLifecycle] "${tool.name}" failure-hook recovered execution error`,
        );
        toolResult = applied.result;
        recoveredAdditionalContexts = applied.additionalContexts;
        // Fall through to post-execution and success path below
        // （日本語）この下の実行後処理・成功パスへそのまま進む
      } else {
        return {
          result: undefined,
          error: applied.error,
          cancelled: false,
          stage: 'execution',
          invocation: effectiveInvocation,
          failureAdditionalContexts: applied.additionalContexts,
        };
      }
    } else {
      // 【補足】キャンセル時または失敗時フックが無い場合は、そのままエラーとして返す。
      // キャンセルなら toolDenialKind='interrupted'（実行途中で中断された）を付ける。
      return {
        result: undefined,
        error: execErr,
        cancelled,
        stage: 'execution',
        invocation: effectiveInvocation,
        ...(cancelled ? { toolDenialKind: 'interrupted' as const } : {}),
      };
    }
  }

  // Check abort after execution
  // （日本語）実行後に中断されていないか確認する
  // 【補足】ツールが中断シグナルを無視して完了まで走った場合でも、結果はキャンセルとして扱う。
  if (signal.aborted) {
    return {
      result: toolResult,
      error: new Error('Operation cancelled during execution'),
      cancelled: true,
      stage: 'execution',
      invocation: effectiveInvocation,
      toolDenialKind: 'interrupted',
    };
  }

  // -----------------------------------------------------------------------
  // 4. Post-execution callback (after-hooks, diagnostics)
  // 4. 実行後コールバック（after フック、診断）
  // -----------------------------------------------------------------------
  if (postExecution) {
    try {
      await postExecution(effectiveInvocation, request, tool, toolResult);
    } catch (postError) {
      // Post-hook failure does not invalidate the result, but we report it.
      // （日本語）after フックの失敗は結果を無効にしないが、エラーとして報告はする。
      runLogger.warn(
        `[ToolLifecycle] "${tool.name}" post-hook failed: ${toError(postError).message}`,
      );
      return {
        result: toolResult,
        error: toError(postError),
        cancelled: false,
        stage: 'post-hook',
        invocation: effectiveInvocation,
      };
    }
  }

  // -----------------------------------------------------------------------
  // 5. Success
  // 5. 成功
  // 【補足】「パイプラインとしては成功」でも、ツール自身が ToolResult.error を返していれば
  // error を設定する（例: ファイルが見つからない等）。呼び出し側は error の有無で失敗表示を判断する。
  // -----------------------------------------------------------------------
  return {
    result: toolResult,
    error: toolResult.error ? new Error(toolResult.error.message) : undefined,
    cancelled: false,
    stage: 'execution',
    invocation: effectiveInvocation,
    failureAdditionalContexts: recoveredAdditionalContexts,
  };
}
