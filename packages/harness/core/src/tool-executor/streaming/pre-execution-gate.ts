/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bridges the streaming tool executor (STE) and the tool executor:
 * - adapts `ToolExecutor.execute` to STE's `executeTool`;
 * - wraps hook, policy and confirmation into STE's `preExecutionGate`;
 * - converts STE results back to scheduler `CompletedToolCall`;
 * - runs a full batch with STE.
 *
 * Model functionResponse formatting happens exactly once, in the converter.
 *
 * 日本語
 * ストリーミング・ツール実行器（STE: StreamingToolExecutor）と、ツール実行器（ToolExecutor）をつなぐ橋渡し役:
 * - `ToolExecutor.execute` を STE の `executeTool` の形に合わせる（アダプター）。
 * - フック・ポリシー・ユーザー確認を、STE の `preExecutionGate`（実行前ゲート）としてまとめる。
 * - STE の結果を、スケジューラ形式の `CompletedToolCall` に変換し直す。
 * - STE でバッチ全体を実行する。
 *
 * モデル向けの functionResponse への整形は、変換関数の中でちょうど 1 回だけ行う。
 *
 * 【補足】このファイルの役割（実行前ゲートの流れ）: LLM が要求したツールを「本当に実行してよいか」を決める関門。
 * createToolPreExecutionGate() が返す関数は、ツール 1 件ごとに次の順で判定する:
 *   1. PreToolUse フック（ユーザー設定のスクリプト）を実行。拒否・停止・引数書き換え・追加コンテキストを反映。
 *   2. 権限コンポーネント（context.permission.check）に、ルール・スキルの許可・フックの判定を渡して判断させる。
 *      必要ならユーザーへの確認ダイアログ（ask）やフック（PermissionRequest）が答える。
 *   3. 判断結果を PreExecutionOutcome（proceed / denied / cancelled）に変換して返す。
 * 呼び出し元: streaming-tool-executor.ts と packages/harness/core/src/codemode/scope.ts。
 * ここが無い（または誤る）と、ユーザーが許可していない危険なコマンドやファイル書き込みが実行されてしまう。
 */

import { HookPermissionDecisionAttachment } from '../../attachments/models/hook-attachments.js';
import type { ToolExecutionResult } from './tool-execution-result.js';
import type { LocalToolCallExecutor } from './tool-call-runner.js';
import {
  buildToolStatusResult,
  isCodeModeDisplay,
  Kind,
} from '../../tools/tools.js';
import type {
  PreExecutionGateFn,
  PreExecutionOutcome,
} from '../../tools/tool-execution-lifecycle.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
  ToolResultDisplay,
} from '../../tools/tools.js';
import { getFileDiffFromResultDisplay } from '../../utils/fileDiffUtils.js';
import { runLogger } from '../../utils/runLogger.js';
import { runWithToolCallContext } from '../../utils/toolCallContext.js';
import type { ToolCallRequestInfo, CompletedToolCall } from '../types.js';
import { CoreToolCallStatus } from '../types.js';
import { ToolErrorType } from '../../tools/tool-error.js';
import type { ToolCallStateManager } from '../state-manager.js';
import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import { evaluatePreToolUseHook } from '../../hooks/preToolUseEvaluation.js';
import { createStopContinuationAttachment } from '../../hooks/hookAttachmentHelpers.js';
import { HookEventName, truncateHookOutput } from '../../hooks/types.js';
import { convertToFunctionResponse } from '../../utils/generateContentResponseUtilities.js';
import { partToString } from '../../utils/partUtils.js';

import {
  isDeniedCancellation,
  toToolStatusSummary,
} from '../../utils/tool-utils.js';
import {
  REJECT_MESSAGE,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
} from '../../protocol/transcript/message-utils.js';
// Permission
// 権限まわりの import
import type {
  PermissionDecision,
  PermissionRules,
  PermissionRulesBySource,
} from '../../permissions/manager/decision/index.js';
import type { PermissionContext } from '../../permissions/manager/types.js';
import type {
  ToolPermissionExtra,
  ToolPermissionReason,
} from '../../tools/tool-checkers/checker-reasons.js';
import {
  logPermissionRequested,
  logPermissionResolved,
} from '../../permissions/permission-diagnostics.js';
import { firePermissionDeniedHookForAutoModeClassifierDeny } from '../../permissions/permission-denied-hook.js';
import type { ToolUseContext } from '../../tools/tool-types.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

/** Options for the STE bridge execution. （STE ブリッジ実行のオプション。ゲートや実行コールバックの生成に渡す依存一式） */
export interface ToolGateOptions {
  // 【補足】'model' は結果を LLM に返す通常経路、'programmatic' はコードモードのスクリプトが結果を直接受け取る経路。
  readonly resultConsumption?: 'model' | 'programmatic';
  /** Resolved tool registry lookup. （ツール名からツール定義を引く、解決済みのレジストリ検索関数） */
  readonly resolveTool: (name: string) => AnyDeclarativeTool | undefined;
  /** The existing ToolExecutor for actual tool invocation. （実際のツール呼び出しに使う既存の実行器） */
  readonly toolExecutor: LocalToolCallExecutor;
  /** Scheduler state manager for UI event publishing. （UI 向けイベント配信に使う、スケジューラの状態管理） */
  readonly state: ToolCallStateManager;
  /** Global config. （グローバル設定） */
  readonly config: Config;
  /** Agent loop context (for permissions, hooks, etc.). （エージェントループのコンテキスト。権限やフックなどに使う） */
  readonly context: AgentLoopContext;
  /** Scheduler ID for event correlation. （イベントを相関付けるためのスケジューラ ID） */
  readonly toolCallScopeId: string;
  /** Parent call ID for subagent contexts. （サブエージェントの場合の、親のツール呼び出し ID） */
  readonly parentCallId?: string;
  /** Subagent identifier. （サブエージェントの識別子） */
  readonly subagent?: string;
  /** 当前批次是否已经退场；退场后禁止再发布共享状态。 （現在のバッチがすでに退場済みかどうか。退場後は共有状態を配信してはならない） */
  readonly isRetired?: () => boolean;
}

// ---------------------------------------------------------------------------
// Bridge Callbacks
// ブリッジ用のコールバック
// ---------------------------------------------------------------------------

/**
 * Creates the `executeTool` callback for STE that delegates to the
 * existing ToolExecutor infrastructure.
 *
 * ToolExecutor returns a thin `ToolExecutorOutput { result, outputFile? }`
 * wrapper. We return `result` directly to STE — `outputFile` is passed
 * through `result.data.outputFile` for downstream consumption.
 *
 * 日本語
 * STE 用の `executeTool` コールバックを作り、既存の ToolExecutor の仕組みに処理を委譲する。
 *
 * ToolExecutor は薄いラッパー `ToolExecutorOutput { result, outputFile? }` を返す。STE には `result` を
 * そのまま返し、`outputFile` は後段で使えるよう `result.data.outputFile` を通じて受け渡す。
 * 【注意: 実装との差異】この JSDoc は直後の型 HookPermissionVerdict に付いているが、内容は
 * 下の createToolExecuteCallback() の説明である（位置がずれている）。
 */
// 【補足】PreToolUse フックが返す権限判定。'allow' は許可を上乗せ、'ask' は確認を要求、'deny' は即拒否。
type HookPermissionVerdict = 'allow' | 'ask' | 'deny';

/**
 * A hook `deny` needs no permission check: nothing downstream is allowed to
 * grant what a hook refused, so the gate settles it on the spot.
 *
 * 日本語
 * フックの `deny` には権限チェックが不要。フックが拒否したものを後段の誰も許可してはならないので、
 * ゲートがその場で決着させる。
 */
function isHookDenial(verdict: HookPermissionVerdict | undefined): boolean {
  return verdict === 'deny';
}

/** Union two additive overlays, bucket by bucket and source by source. （追加型の 2 つのルール上書き（overlay）を、allow/deny/ask の区分ごと・ソースごとに和集合にする） */
function combineRuleOverlays(
  a: PermissionRules,
  b: PermissionRules,
): PermissionRules {
  return {
    allow: combineBySource(a.allow, b.allow),
    deny: combineBySource(a.deny, b.deny),
    ask: combineBySource(a.ask, b.ask),
  };
}

// 【補足】既存のルールがあれば上書き分を合成し、無ければ上書き分をそのまま使う。
function mergeRuleOverlay(
  base: PermissionRules | undefined,
  overlay: PermissionRules,
): PermissionRules {
  return base ? combineRuleOverlays(base, overlay) : overlay;
}

function combineBySource(
  a: PermissionRulesBySource,
  b: PermissionRulesBySource,
): PermissionRulesBySource {
  const out: PermissionRulesBySource = { ...a };
  for (const [source, patterns] of Object.entries(b)) {
    if (!patterns || patterns.length === 0) continue;
    const key = source as keyof PermissionRulesBySource;
    const existing = out[key];
    out[key] = existing ? [...existing, ...patterns] : [...patterns];
  }
  return out;
}

/**
 * The gate's wording for a rejection that carried no message of its own.
 * `getCancellationProtocolContent` has to recognise this exact string, so it is
 * not spelled out twice.
 *
 * 日本語
 * 拒否に独自のメッセージが付いていなかった場合に、ゲートが使う文言。
 * `getCancellationProtocolContent` がこの文字列と完全一致で判定する必要があるため、定数にして二重に書かない。
 */
const USER_REJECTED_WITHOUT_FEEDBACK = 'User rejected tool use.';

/**
 * Translate a permission decision into the lifecycle outcome.
 *
 * Cancelled and denied are distinct. The decision does not carry who denied
 * (hook or human), so that attribution stays host-side. Denial text lives in
 * `toolCheck.extra.denialReason` for check-stage denials and in `reason` for
 * ask-stage denials.
 *
 * 日本語
 * 権限の判断結果（PermissionDecision）を、ライフサイクルの結果（PreExecutionOutcome）に変換する。
 *
 * キャンセルと拒否は別物として扱う。判断結果には「誰が拒否したか（フックか人間か）」は含まれないので、
 * その帰属はホスト側に残す。拒否理由のテキストは、チェック段階の拒否なら `toolCheck.extra.denialReason` に、
 * 確認（ask）段階の拒否なら `reason` にある。
 *
 * 【補足】戻り値:
 * - allow → { status: 'proceed' }（引数が修正されていれば modifiedArgs 付き）
 * - aborted（回答前に中断）→ { status: 'cancelled' }
 * - それ以外 → { status: 'denied' }。ユーザー自身の拒否なら toolDenialKind: 'user-rejected' と
 *   フィードバックを付け、モデルへ「ユーザーが拒否した」と伝わるようにする。
 */
function decisionToPreExecutionOutcome(
  decision: PermissionDecision<ToolPermissionReason>,
  opts: {
    aborted?: boolean;
    /** The prompt was shown and explicitly rejected by whoever answered it. （確認プロンプトが表示され、回答者が明示的に拒否した） */
    userRejected?: boolean;
    modifiedArgs?: Record<string, unknown>;
    /** The PermissionDenied hook asked for a retry of this denial. （PermissionDenied フックがこの拒否の再試行を求めた） */
    permissionDeniedHookRetry?: boolean;
  } = {},
): PreExecutionOutcome {
  if (decision.kind === 'allow') {
    return opts.modifiedArgs
      ? { status: 'proceed', modifiedArgs: opts.modifiedArgs }
      : { status: 'proceed' };
  }

  const reason = decision.reason ?? denialReasonOf(decision);
  const userFeedback = opts.userRejected
    ? decision.denialMessage?.trim() || undefined
    : undefined;
  // The refuser's own wording — carried on denialMessage when the ask stage
  // rejected with one — is the truest account of why the call did not run, so
  // prefer it over the ask wording being answered, then fall back to a default.
  // 拒否した側自身の言葉（確認段階で理由付きで拒否された場合は denialMessage に載る）が、
  // 呼び出しが実行されなかった理由を最も正確に表すので、確認時の文言よりそれを優先し、無ければ既定文言にする。
  const message = opts.userRejected
    ? (userFeedback ?? USER_REJECTED_WITHOUT_FEEDBACK)
    : (decision.denialMessage ??
      reason?.message ??
      'This tool call was not permitted.');

  if (opts.aborted) {
    return {
      status: 'cancelled',
      error: new Error(message),
      toolDenialKind: reason?.denialKind,
    };
  }

  return {
    status: 'denied',
    error: new Error(message),
    errorType: ToolErrorType.PERMISSION_DENIED,
    ...(opts.permissionDeniedHookRetry
      ? { permissionDeniedHookRetry: true }
      : {}),
    toolDenialKind: opts.userRejected ? 'user-rejected' : reason?.denialKind,
    ...(userFeedback ? { userFeedback } : {}),
    decisionReasonType: opts.userRejected
      ? 'permissionPromptTool'
      : decisionReasonTypeOf(reason),
    decisionReason: message,
  };
}

// 【補足】チェック段階で付けられた拒否理由を toolCheck.extra から取り出す。
function denialReasonOf(
  decision: PermissionDecision<ToolPermissionReason>,
): ToolPermissionReason | undefined {
  const extra = decision.toolCheck.extra as ToolPermissionExtra | undefined;
  return extra?.denialReason;
}

function decisionReasonTypeOf(reason: ToolPermissionReason | undefined) {
  // Managed rules retain host provenance; the existing wire category stays rule.
  // 管理ルール（managed rule）はホスト側の出所情報を保持するが、通信上の既存カテゴリは 'rule' のままにする。
  // 【補足】ユーザーとの対話（interaction）による判断は 'permissionPromptTool' として報告する。
  if (reason?.attribution?.type === 'managedRule') return 'rule' as const;
  return reason?.attribution?.type === 'interaction'
    ? ('permissionPromptTool' as const)
    : reason?.attribution?.type;
}

// 【補足】STE がツール本体を実行するときに呼ぶコールバックの型。
type ToolExecuteCallback = (
  invocation: AnyToolInvocation,
  request: ToolCallRequestInfo,
  tool: AnyDeclarativeTool,
  signal: AbortSignal,
  toolUseContext?: ToolUseContext,
) => Promise<ToolResult>;

/** Wraps LocalToolCallExecutor execution for the programmatic script path. （LocalToolCallExecutor の実行を、プログラム的なスクリプト経路（コードモード）向けに包む） */
// 【補足】処理内容:
// 1. バッチが退場していなければ、引数を反映して状態を Executing にする（UI に「実行中」を表示）。
// 2. runWithToolCallContext() で非同期コンテキスト（AsyncLocalStorage 相当）に callId 等を載せ、
//    その中で toolExecutor.execute() を呼ぶ。ツール内部のログや子処理が「どの呼び出しか」を参照できる。
// 3. ライブ出力・PID の更新は状態管理へ流す（退場後は捨てる）。
// 4. ToolResult だけを返す（3 状態の判定は STE 側の責任）。
export function createToolExecuteCallback(
  options: ToolGateOptions,
): ToolExecuteCallback {
  const { toolExecutor, state, toolCallScopeId, parentCallId, subagent } =
    options;

  return async (
    invocation,
    request,
    tool,
    signal,
    toolUseContext,
  ): Promise<ToolResult> => {
    if (!options.isRetired?.()) {
      state.updateArgs(request.callId, request.args, invocation);
      state.updateStatus(request.callId, CoreToolCallStatus.Executing);
    }

    const output = await runWithToolCallContext(
      {
        callId: request.callId,
        toolCallScopeId,
        parentCallId,
        subagent,
      },
      () =>
        toolExecutor.execute({
          resultConsumption: options.resultConsumption,
          call: {
            status: CoreToolCallStatus.Executing,
            request,
            tool,
            invocation,
            startTime: Date.now(),
          },
          signal,
          queryLifecycle: toolUseContext?.queryLifecycle,
          sessionId: toolUseContext?.sessionId,
          parentRequestSetId: toolUseContext?.parentRequestSetId,
          parentBusinessInfo: toolUseContext?.parentBusinessInfo,
          fileReadState: toolUseContext?.fileReadState,
          skillPermissionOverlay: toolUseContext?.skillPermissionOverlay,
          skillHookContext: toolUseContext?.skillHookContext,
          customContext: toolUseContext?.customContext,
          pendingHookOutputs: toolUseContext?.pendingHookOutputs,
          pendingHookAttachments: toolUseContext?.pendingHookAttachments,
          modelDisplayName: toolUseContext?.modelDisplayName,
          modelKey: toolUseContext?.modelKey,
          modelEntry: toolUseContext?.modelEntry,
          internalExecutionOwner: toolUseContext?.internalExecutionOwner,
          outputUpdateHandler: (id, out) => {
            if (options.isRetired?.()) return;
            state.updateStatus(id, CoreToolCallStatus.Executing, {
              liveOutput: out,
            });
          },
          onUpdateToolCall: (updated) => {
            if (
              updated.status === CoreToolCallStatus.Executing &&
              'pid' in updated &&
              updated.pid &&
              !options.isRetired?.()
            ) {
              state.updateStatus(request.callId, CoreToolCallStatus.Executing, {
                pid: updated.pid,
              });
            }
          },
          callId: request.callId,
          toolCallScopeId,
        }),
    );

    return output.result;
  };
}

/**
 * Creates the `preExecutionGate` callback for the tool-execution-lifecycle
 * pipeline. Uses the Permission Pipeline (rule-based) for all decisions.
 *
 * When `context.toolPermissionContext` is not set (e.g., headless/SDK mode),
 * a default context is built that asks for all tools, ensuring safe
 * always-ask behavior.
 *
 * 日本語
 * tool-execution-lifecycle パイプライン用の `preExecutionGate` コールバックを作る。
 * すべての判断に権限パイプライン（ルールベース）を使う。
 *
 * `context.toolPermissionContext` が設定されていない場合（例: ヘッドレス / SDK モード）は、
 * すべてのツールで確認を求める既定コンテキストを作り、安全な「常に確認」動作を保証する。
 * 【注意: 実装との差異】現在の実装は `context.permissionContext?.()` を使い、未設定時は scene: 'main' を補うだけ。
 * また `context.permission` 自体が無い場合は確認ではなく即拒否（fail closed）する。
 */
export function createToolPreExecutionGate(
  options: ToolGateOptions,
): PreExecutionGateFn {
  const { config, context, state } = options;

  return async (
    invocation: AnyToolInvocation,
    request: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    signal: AbortSignal,
    toolUseContext?: ToolUseContext,
  ): Promise<PreExecutionOutcome> =>
    (async () => {
      const evaluate = async (): Promise<PreExecutionOutcome> => {
        if (!options.isRetired?.()) {
          state.updateArgs(request.callId, request.args, invocation);
        }

        // 1. PreToolUse Hook
        // 1. PreToolUse フック（ツール実行前に走るユーザー定義フック）を評価する
        const hookResult = await evaluatePreToolUseHook(
          config,
          tool,
          request,
          invocation,
          signal,
          toolUseContext?.modelKey,
          toolUseContext,
        );

        // Guard: if the request was cancelled while the hook was running,
        // bail out immediately to avoid rendering stale permission UI.
        // ガード: フック実行中にリクエストがキャンセルされたら、古くなった権限確認 UI を出さないよう即座に抜ける。
        if (signal.aborted) {
          return {
            status: 'denied',
            error: new Error('Request cancelled during pre-tool-use hook'),
          };
        }

        // 【補足】フックがエラー（ブロック）を返した場合は拒否。STOP_EXECUTION なら「続行停止」のアタッチメントを
        // 積み、ツール結果の後でターン自体を止めさせる。
        if (hookResult.status === 'error') {
          if (
            hookResult.errorType === ToolErrorType.STOP_EXECUTION &&
            toolUseContext?.pendingHookAttachments
          ) {
            toolUseContext.pendingHookAttachments.push(
              createStopContinuationAttachment(
                hookResult.error.message,
                'PreToolUse',
                tool.name,
                request.callId,
              ),
            );
          }
          return { status: 'denied', error: hookResult.error };
        }

        const {
          hookDecision,
          hookSystemMessage,
          modifiedArgs,
          newInvocation,
          additionalContext,
        } = hookResult;

        // 【補足】フックが追加コンテキスト（モデルに伝えたい補足情報）を返したら、出力キューに積む。
        // 後でツール結果と一緒にモデルへ注入される。
        if (additionalContext && toolUseContext?.pendingHookOutputs) {
          toolUseContext.pendingHookOutputs.push({
            hookEventName: HookEventName.PreToolUse,
            output: truncateHookOutput(additionalContext),
            sourceType: 'additionalContext',
            toolName: tool.name,
          });
        }

        if (
          hookResult.status === 'continue' &&
          hookResult.pendingAttachments?.length &&
          toolUseContext?.pendingHookAttachments
        ) {
          toolUseContext.pendingHookAttachments.push(
            ...hookResult.pendingAttachments,
          );
        }

        // 【補足】フックが引数を書き換えた場合は request を更新し、「フックによる変更」の印を付ける
        // （tool-call-runner.ts がこの印を見て結果に注記を足す）。
        if (modifiedArgs && newInvocation) {
          request.args = modifiedArgs;
          request.inputModifiedByHook = true;
        }

        // 2. Judge the call.
        //
        // A hook deny settles here: nothing downstream may grant what a hook
        // refused. Its other two verdicts are expressed as overrides, so the
        // tool still analyses its own input either way.
        // 2. 呼び出しを判定する。
        //
        // フックの deny はここで決着する。フックが拒否したものを後段の誰も許可してはならない。
        // 残りの 2 つの判定（allow / ask）は上書き（override）として表現されるので、どちらの場合も
        // ツール自身による入力の分析は行われる。
        const hookVerdict =
          hookDecision === 'allow' ||
          hookDecision === 'ask' ||
          hookDecision === 'deny'
            ? (hookDecision as HookPermissionVerdict)
            : undefined;

        if (isHookDenial(hookVerdict)) {
          return {
            status: 'denied',
            error: new Error(
              hookSystemMessage ?? 'A PreToolUse hook denied this call.',
            ),
            decisionReason: hookSystemMessage,
          };
        }

        const permission = context.permission;
        if (!permission) {
          // Fail closed: with no permission object nothing can judge this
          // call, and running it unjudged is the one outcome never wanted.
        // フェイルクローズ（fail closed）: 権限オブジェクトが無ければ誰もこの呼び出しを判定できず、
        // 判定なしで実行することだけは絶対に避けたい結果なので、拒否する。
          return {
            status: 'denied',
            error: new Error(
              'No permission object is available, so this tool call cannot be authorized.',
            ),
          };
        }

        // 【補足】権限判定のコンテキストを組み立てる:
        // - declared: エージェントが宣言した基本コンテキスト（モード、追加ルール等）。
        // - skillRules.grants: 実行中のスキルが許可したツールパターン（スキルの allowed-tools）。
        // - フックが allow なら、このツール名をセッション許可ルールとして上乗せする。
        // `...(cond ? {...} : undefined)` は条件付きでプロパティを足すスプレッドの書き方。
        const declared = context.permissionContext?.();
        const grants =
          toolUseContext?.skillPermissionOverlay?.allowedToolPatterns;
        const permissionContext: PermissionContext = {
          ...declared,
          agentId: context.agentId ?? declared?.agentId,
          scene: declared?.scene ?? 'main',
          ...(grants && grants.length > 0
            ? {
                skillRules: {
                  ...declared?.skillRules,
                  grants,
                },
              }
            : undefined),
          ...(hookVerdict === 'allow'
            ? {
                additionalRules: mergeRuleOverlay(declared?.additionalRules, {
                  allow: { session: [tool.name] },
                  deny: {},
                  ask: {},
                }),
              }
            : undefined),
        };
        // 展开会求值 live getter；把 run-subagent 的 mode getter 原样挂回，
        // 让弹窗挂起期间的重跑仍按父会话实时模式计算。
        // （スプレッド展開は live getter をその場で評価してしまう。run-subagent の mode getter をそのまま
        // 付け直し、確認ダイアログが保留されている間の再評価でも、親セッションの現在のモードで計算されるようにする）
        const modeDescriptor = declared
          ? Object.getOwnPropertyDescriptor(declared, 'mode')
          : undefined;
        if (modeDescriptor?.get) {
          Object.defineProperty(permissionContext, 'mode', modeDescriptor);
        }

        // The complete context this check runs under, as proof of what each
        // context (main session, subagent, fork) actually supplies.
        // このチェックが実行される完全なコンテキストをログに残す。各コンテキスト（メインセッション、
        // サブエージェント、フォーク）が実際に何を渡しているかの証拠にするため。
        // 【補足】Map・関数・AbortSignal は JSON 化できないので、replacer で文字列表現に置き換える。
        try {
          runLogger.log(
            `[permission-check] context tool=${tool.name} callId=${request.callId} ` +
              `agentId=${context.agentId ?? '-'} context=${JSON.stringify(
                permissionContext,
                (_key, value) => {
                  if (value instanceof Map) {
                    return `[Map:${[...value.keys()].join(',')}]`;
                  }
                  if (typeof value === 'function') {
                    return '[function]';
                  }
                  if (value instanceof AbortSignal) {
                    return '[AbortSignal]';
                  }
                  return value;
                },
              )}`,
          );
        } catch {
          // Logging never blocks a decision.
          // ログ出力の失敗が判断を妨げることはない。
        }

        // The object the component checks against; kept so an amended input
        // can be told from the original by identity below.
        // 権限コンポーネントが照合に使うオブジェクト。後で参照の同一性（identity）によって、
        // 修正された入力と元の入力を見分けられるように保持しておく。
        const checkInput = request.args ?? {};
        const permCheckStartedAt = Date.now();
        // The breaker popup is a plain gate: approving it allows this action
        // and rejecting it denies this action. Neither changes the permission
        // mode — a rejection is about the one call, not a request to leave
        // Auto for the rest of the session.
        // ブレーカー（breaker）のポップアップは単純なゲート: 承認すればこの操作を許可し、拒否すればこの操作を拒否する。
        // どちらも権限モードは変えない。拒否は 1 件の呼び出しに対するもので、残りのセッションで
        // Auto モードを抜けたいという意味ではない。
        // 【補足】permission.check() は非同期で、ask になった場合はユーザーの回答（またはフック）が来るまで待つ。
        let decision = await permission.check(
          {
            toolName: tool.name,
            input: checkInput,
            toolUseId: request.callId,
            agentId: context.agentId,
            signal,
            ...(hookVerdict !== undefined
              ? {
                  preToolUseHookVerdict: {
                    behavior: hookVerdict,
                    ...(hookSystemMessage !== undefined
                      ? { message: hookSystemMessage }
                      : {}),
                  },
                }
              : undefined),
          },
          permissionContext,
        );

        // 【補足】askFacts: 確認（ask）段階で「誰が回答したか」（prompt = ユーザー、hook = フック など）の記録。
        // peek は読むだけで取り除かない（後で consume する）。
        const askFacts =
          decision.decidedBy === 'ask'
            ? config.permissionAskChannel.askFacts.peek(request.callId)
            : undefined;

        // 【補足】確認段階で拒否されたが回答者がいない（例: 自動判定で拒否）場合、チェック段階の拒否理由を
        // reason に移して、モデルに伝える理由を具体的にする。
        if (
          decision.kind === 'deny' &&
          decision.decidedBy === 'ask' &&
          decision.settlement !== 'aborted' &&
          !askFacts?.winnerParty
        ) {
          const denialReason = denialReasonOf(decision);
          if (denialReason) {
            decision = { ...decision, reason: denialReason };
          }
        }

        // Session diagnostics (permission.requested / permission.resolved).
        // セッション診断ログ（permission.requested / permission.resolved）を記録する。
        try {
          const diagContext = {
            sessionId: config.getSessionId(),
            promptId: request.prompt_id,
            toolCallId: request.callId,
            toolName: tool.name,
            input: request.args ?? {},
          };
          const diagDurationMs = Date.now() - permCheckStartedAt;
          if (decision.decidedBy === 'ask') {
            logPermissionRequested(
              diagContext,
              decision.reason?.message,
              decision.suggestions?.length,
              decision.suggestions,
            );
            const winner = askFacts?.winnerParty;
            logPermissionResolved({
              context: diagContext,
              source:
                winner === 'hook'
                  ? 'hook'
                  : winner !== undefined
                    ? 'user'
                    : 'system',
              decision,
              outcome: winner,
              durationMs: diagDurationMs,
            });
          } else {
            logPermissionResolved({
              context: diagContext,
              source: 'policy',
              decision,
              durationMs: diagDurationMs,
            });
          }
        } catch {
          // Swallowed: a diagnostic failure is never a reason to deny a tool.
          // 例外は握りつぶす: 診断の失敗はツールを拒否する理由にならない。
        }

        // When the PermissionRequest hook decides the ask, the transcript
        // carries a hook_permission_decision attachment either way.
        // PermissionRequest フックが確認を決着させた場合は、許可・拒否どちらでも
        // トランスクリプトに hook_permission_decision アタッチメントを載せる。
        if (
          decision.decidedBy === 'ask' &&
          (decision.kind === 'allow' || decision.kind === 'deny') &&
          askFacts?.winnerParty === 'hook' &&
          toolUseContext?.pendingHookAttachments
        ) {
          toolUseContext.pendingHookAttachments.push(
            new HookPermissionDecisionAttachment({
              type: 'hook_permission_decision',
              decision: decision.kind === 'allow' ? 'allow' : 'deny',
              toolUseID: request.callId,
              hookEvent: HookEventName.PermissionRequest,
            }),
          );
        }

        if (decision.decidedBy === 'ask') {
          // 【補足】回答者の記録を消費（削除）して、次の呼び出しに持ち越さないようにする。
          try {
            config.permissionAskChannel.askFacts.consume(request.callId);
          } catch {}
        }

        // An approving settlement can amend the call — the question tool's
        // answers ride here. The component hands the amended input back on
        // the decision, but the execution lifecycle only rebuilds the
        // invocation from modifiedArgs, so the amendment must travel as one.
        // Reference identity tells an amended input from the original: the
        // component only replaces it when a settlement supplied one.
        // 承認による決着は呼び出し内容を修正できる（質問ツールの回答はここに載ってくる）。権限コンポーネントは
        // 修正後の入力を判断結果に載せて返すが、実行ライフサイクルは modifiedArgs からしか invocation を
        // 作り直さないので、修正は modifiedArgs として渡す必要がある。
        // 修正された入力か元の入力かは参照の同一性で判別する: コンポーネントは、決着側が新しい入力を
        // 与えた場合にだけ入力を差し替えるため。
        const settledInput =
          decision.kind === 'allow' && decision.input !== checkInput
            ? decision.input
            : undefined;

        // The PermissionDenied hook speaks only on auto-mode classifier
        // denials and may request a retry; the flag must ride the denying
        // outcome. Interrupted turns are cancellations, not denials.
        // PermissionDenied フックが発火するのは Auto モードの分類器（classifier）による拒否のときだけで、
        // フックは再試行を要求できる。そのフラグは拒否の結果に載せて運ぶ必要がある。
        // 中断されたターンはキャンセルであって拒否ではない（だから中断時やユーザー・フックが回答した場合は発火しない）。
        const permissionDeniedHookRetry =
          decision.kind === 'deny' &&
          decision.settlement !== 'aborted' &&
          !signal.aborted &&
          askFacts?.winnerParty !== 'prompt' &&
          askFacts?.winnerParty !== 'hook'
            ? await firePermissionDeniedHookForAutoModeClassifierDeny({
                hookSystem: config.getHookSystem(),
                reason: decision.reason ?? denialReasonOf(decision),
                toolName: tool.name,
                toolInput: request.args ?? {},
                toolUseId: request.callId,
                signal,
                model: toolUseContext?.modelKey,
              })
            : false;

        return decisionToPreExecutionOutcome(decision, {
          // A refusal stays a denial even when the same action also aborts the
          // rest of the turn; only an abort that lands before any answer is a
          // cancellation.
          // 同じ操作でターンの残りも中断される場合でも、拒否は拒否のまま扱う。
          // 回答が出る前に中断が起きた場合だけがキャンセル。
          aborted: signal.aborted && decision.settlement !== 'rejected',
          // Who answered is the one thing the component cannot say: a hook deny
          // reaches it as the same `rejected` a human No does. Each of the
          // host's racers records itself as the winner, so a rejection counts
          // as the user's only when the prompt won — one nobody can be
          // attributed to is not claimed as theirs.
          // 権限コンポーネントには「誰が回答したか」だけは分からない。フックの deny も人間の「No」も、
          // 同じ `rejected` として届く。ホスト側で競合する各回答者（racer）は自分を勝者として記録するので、
          // 確認プロンプトが勝った場合だけ拒否をユーザーのものとみなす。誰にも帰属できない拒否を
          // ユーザーのものとは主張しない。
          userRejected:
            decision.settlement === 'rejected' &&
            askFacts?.winnerParty === 'prompt',
          modifiedArgs: settledInput ?? modifiedArgs,
          ...(permissionDeniedHookRetry
            ? { permissionDeniedHookRetry: true }
            : {}),
        });
      };

      const outcome = await evaluate();

      return outcome;
    })();
}

// ---------------------------------------------------------------------------
// Result Conversion
// 結果の変換
// ---------------------------------------------------------------------------

/**
 * Build a single functionResponse Part for error/cancel responses.
 * （エラー・キャンセル応答用の functionResponse Part を 1 つだけ作る）
 */
function buildErrorResponsePart(
  request: ToolCallRequestInfo,
  payload: Record<string, string>,
): Array<import('@google/genai').Part> {
  return [
    {
      functionResponse: {
        id: request.callId,
        name: request.originalRequestName ?? request.name,
        response: payload,
      },
    },
  ];
}

/**
 * Convert STE's ToolExecutionResult to Scheduler's CompletedToolCall.
 *
 * This is the single place where raw tool output (string/Part[]) is
 * converted to model functionResponse Part[].
 *
 * 日本語
 * STE の ToolExecutionResult を、スケジューラ形式の CompletedToolCall に変換する。
 *
 * ツールの生出力（文字列 / Part[]）をモデル向けの functionResponse Part[] に変換するのは、ここ 1 か所だけ。
 * 【補足】呼び出し元: streaming-tool-executor.ts（各ツール完了時）。変換後は
 * tool-result-conversion.ts の completedToolCallToResult() で最終的な tool_result になる。
 * try/catch で即 rethrow しているだけなので、実質的には Impl を呼んで settlement を付け足す処理。
 */
export function convertToolResultToCompletedToolCall(
  steResult: ToolExecutionResult,
  toolCallScopeId: string,
  model: import('../../provider/model/model.js').Model | undefined,
): CompletedToolCall {
  try {
    const completed = convertToolResultToCompletedToolCallImpl(
      steResult,
      toolCallScopeId,
      model,
    );
    completed.settlement = steResult.settlement;
    return completed;
  } catch (error) {
    throw error;
  }
}

// 【補足】変換の本体。結果の状態で 4 通りに分岐する:
// 1. cancelled → Cancelled（キャンセル用のメッセージを functionResponse に入れる）
// 2. error があり result が無い → Error（invocation が無ければ引数不正、あれば想定外例外）
// 3. result.error がある → Error（ツール自身が報告したエラー）
// 4. それ以外 → Success（llmContent をモデル（プロバイダー）に合った functionResponse に変換）
// `tool!` の `!` は非 null アサーション（null でないとコンパイラに伝えるだけで、実行時チェックはしない）。
function convertToolResultToCompletedToolCallImpl(
  steResult: ToolExecutionResult,
  toolCallScopeId: string,
  model: import('../../provider/model/model.js').Model | undefined,
): CompletedToolCall {
  const { request, tool, invocation, result, error, cancelled, durationMs } =
    steResult;

  const effectiveName = request.originalRequestName ?? request.name;
  const rawOutputFile = result?.data?.['outputFile'];
  const outputFile =
    typeof rawOutputFile === 'string' ? rawOutputFile : undefined;

  if (cancelled) {
    const errorMessage = error?.message ?? 'Operation cancelled';
    const responseParts = buildErrorResponsePart(request, {
      output: getCancellationProtocolContent(errorMessage),
    });

    return {
      status: CoreToolCallStatus.Cancelled,
      request,
      tool: tool!,
      invocation: invocation!,
      response: {
        callId: request.callId,
        responseParts,
        resultDisplay: resolveAgentResultDisplay(tool, result),
        error: new Error(errorMessage),
        errorType: undefined,
        outputFile,
        contentLength: errorMessage.length,
        toolUseResult:
          result?.toolUseResult ??
          buildToolStatusResult(
            isDeniedCancellation(errorMessage) ? 'denied' : 'cancelled',
            toToolStatusSummary(errorMessage),
          ),
        mcpMeta: result?.mcpMeta,
        readOutputReplacement: result?.readOutputReplacement,
        toolDenialKind: steResult.toolDenialKind ?? 'cancelled',
        userFeedback: steResult.userFeedback,
        decisionReasonType: steResult.decisionReasonType,
        decisionReason: steResult.decisionReason,
      },
      durationMs,
      outcome: undefined,
      toolCallScopeId,
      resultMessages: steResult.resultMessages,
    };
  }

  if (error && !result) {
    return {
      status: CoreToolCallStatus.Error,
      request,
      tool,
      response: {
        callId: request.callId,
        responseParts: buildErrorResponsePart(request, {
          error: error.message,
        }),
        resultDisplay: undefined,
        error,
        errorType: invocation
          ? ToolErrorType.UNHANDLED_EXCEPTION
          : ToolErrorType.INVALID_TOOL_PARAMS,
        contentLength: error.message.length,
      },
      durationMs,
      toolCallScopeId,
      resultMessages: steResult.resultMessages,
    };
  }

  if (result?.error) {
    return {
      status: CoreToolCallStatus.Error,
      request,
      tool,
      response: {
        callId: request.callId,
        responseParts: buildErrorResponsePart(request, {
          error: result.error.message,
        }),
        resultDisplay: resolveAgentResultDisplay(tool, result),
        error: new Error(result.error.message),
        errorType: result.error.type,
        contentLength: result.error.message.length,
        data: result.data,
        toolUseResult: result.toolUseResult,
        mcpMeta: result.mcpMeta,
        readOutputReplacement: result.readOutputReplacement,
        toolDenialKind: steResult.toolDenialKind,
        userFeedback: steResult.userFeedback,
        decisionReasonType: steResult.decisionReasonType,
        decisionReason: steResult.decisionReason,
      },
      durationMs,
      toolCallScopeId,
      resultMessages: steResult.resultMessages,
    };
  }

  // Success — convert raw llmContent to model functionResponse Part[]
  // 成功時 — 生の llmContent をモデル向けの functionResponse Part[] に変換する
  const llmContent = result?.llmContent ?? '';
  const responseParts = convertToFunctionResponse(
    effectiveName,
    request.callId,
    llmContent,
    model,
  );

  return {
    status: CoreToolCallStatus.Success,
    request,
    tool: tool!,
    invocation: invocation!,
    response: {
      callId: request.callId,
      responseParts,
      resultDisplay: resolveAgentResultDisplay(tool, result),
      error: undefined,
      errorType: undefined,
      contentLength: partToString(llmContent, { verbose: true }).length,
      data: result?.data,
      toolUseResult: result?.toolUseResult,
      mcpMeta: result?.mcpMeta,
      readOutputReplacement: result?.readOutputReplacement,
      repeatNeutral:
        result?.repeatNeutral === true && !result.isError ? true : undefined,
      // See `ToolCallResponseInfo.diffStat`: `resultDisplay` below is
      // Agent-only, so the deltas ride on a display-neutral field.
      // `ToolCallResponseInfo.diffStat` を参照。下の `resultDisplay` は Agent 専用なので、
      // 差分の増減は表示に依存しないフィールドに載せて運ぶ。
      diffStat: getFileDiffFromResultDisplay(result?.returnDisplay)?.diffStat,
      outputFile,
      isError: result?.isError === true ? true : undefined,
    },
    durationMs,
    toolCallScopeId,
    resultMessages: steResult.resultMessages,
  };
}

/** Only displays that carry nested progress reach the UI; others project from toolUseResult. （入れ子の進捗を持つ表示（Agent ツール・コードモード）だけをそのまま UI に渡す。それ以外は toolUseResult から表示を組み立てる） */
function resolveAgentResultDisplay(
  tool: AnyDeclarativeTool | undefined,
  result: ToolResult | undefined,
): ToolResultDisplay | undefined {
  return tool?.kind === Kind.Agent || isCodeModeDisplay(result?.returnDisplay)
    ? result?.returnDisplay
    : undefined;
}

/**
 * What the model sees when a call ended by cancellation instead of running.
 *
 * A message that is itself a cancellation phrase only says the call did not run,
 * so it must not be dressed up as something the user said. Anything else reached
 * here as a denial's own wording — a hook's, a rule's — and is carried through as
 * the account of why.
 *
 * 日本語
 * 呼び出しが実行されずにキャンセルで終わったとき、モデルに見せる内容。
 *
 * メッセージ自体がキャンセルの定型句であれば「実行されなかった」としか言っていないので、
 * ユーザーが何か言ったかのように装ってはならない（定型の REJECT_MESSAGE にする）。それ以外の文言は
 * 拒否側（フックやルール）自身の言葉としてここに届いたものなので、理由の説明としてそのまま伝える。
 */
function getCancellationProtocolContent(message: string): string {
  const trimmed = message.trim();

  if (
    !trimmed ||
    trimmed === USER_REJECTED_WITHOUT_FEEDBACK ||
    /^user cancelled/i.test(trimmed) ||
    /^operation cancelled/i.test(trimmed) ||
    /^request cancelled/i.test(trimmed)
  ) {
    return REJECT_MESSAGE;
  }

  return `${REJECT_MESSAGE_WITH_REASON_PREFIX}${trimmed}`;
}
