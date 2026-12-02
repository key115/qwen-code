/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_WORKFLOW_CALL_TRACES,
  readWorkflowStepId,
  type WorkflowCallTrace,
} from '../workflow-correlation.js';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'node:os';
import {
  deriveApprovalModeConfig,
  deriveConfig,
  deriveWorktreeConfig,
  installSessionWorkflowRevisionWriteThrough,
  type Config,
} from '../../config/config.js';
import {
  createWorkflowSandbox,
  debugLogger,
  describeOversizedBatch,
  WORKFLOW_BATCH_LIMIT,
  type WorkflowSandbox,
} from './workflow-sandbox.js';
import type {
  WorkflowAgentOpts,
  WorkflowAgentResult,
  WorkflowBudget,
  WorkflowMeta,
  WorkflowOrchestratorEmitter,
} from './workflow-sandbox.js';
import { WorkflowBudgetExceededError } from './workflow-budget.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '../../utils/worktree-root.js';
import {
  isWorkflowAgentFailedError,
  isWorkflowRunLevelError,
  WorkflowAgentCapExceededError,
  WorkflowAgentFailedError,
} from './workflow-agent-failure.js';
import { resolveStallMs, runStallResilient } from './workflow-stall.js';
import {
  prepareWorkflowSchema,
  validateStructuredResult,
  type WorkflowSchemaValidate,
} from './workflow-schema.js';
import {
  DISPATCH_AFFECTING_AGENT_OPTS,
  deriveAgentKey,
  deriveArgsSeed,
} from './workflow-journal.js';
import type { WorkflowJournal, JournalReplay } from './workflow-journal.js';
import {
  WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
  WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA,
} from './workflow-prompts.js';
import { AgentTerminateMode, type ToolConfig } from './agent-types.js';
import type { ContextState } from './agent-headless.js';
import type { SubagentExecutor } from './subagent-executor.js';
import {
  attachJsonlTranscriptWriter,
  buildAgentTranscriptAttach,
  getAgentMetaPath,
  readAgentMeta,
  writeAgentMeta,
  type AgentMeta,
} from '../agent-transcript.js';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import type {
  AgentToolCallEvent,
  AgentToolResultEvent,
} from './agent-events.js';
import { resolveBuiltinToolName, ToolNames } from '../../tools/tool-names.js';
import {
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../../core/reasoning-effort.js';
import { parsePositiveIntegerEnv } from '../../utils/env.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { resolveAgentExecutionBackend } from '../../subagents/execution-backend.js';
import {
  GitWorktreeService,
  generateAgentWorktreeSlug,
  writeWorktreeSessionMarker,
} from '../../services/gitWorktreeService.js';
import { SyntheticOutputTool } from '../../tools/syntheticOutput.js';
import { rebuildToolRegistryOnOverride } from '../../tools/agent/agent.js';
import { resolveExternalWorktreeDir } from '../worktree-pin.js';
import { toModelVisibleSubagentResult } from '../subagent-result.js';
import { SUBAGENT_PLAN_LIFECYCLE_TOOLS } from './subagent-plan-tool-policy.js';
import {
  backgroundFixAt,
  backgroundFixHolding,
  settleBackgroundFix,
} from '../../tools/autofix-pr-grants.js';
import { getCurrentAgentId, runWithAgentContext } from './agent-context.js';
import { WorkflowDispatchScheduler } from './workflow-dispatch-scheduler.js';
import {
  canonicalAgentToolName,
  describeAgentToolAllowEntryProblem,
  listAgentToolNames,
  narrowAgentTools,
} from './workflow-agent-tools.js';

/**
 * Default ceiling on total `agent()` calls per workflow run (matches upstream
 * `hOK = 1000`). Counts EVERY dispatch — sequential, `parallel()`, and
 * `pipeline()` all funnel through the one wrapped dispatch — so a fan-out
 * cannot bypass it. The 1001st call throws. Override via env (see below).
 *
 * 日本語
 * 一回のワークフローで agent() を呼べる既定の最大回数です。上流の hOK = 1000 と一致します。逐次起動、parallel()、pipeline() は全て同じラッパー付きの起動処理を通るため、起動を漏れなく数えます。1001 回目は例外になります。環境変数による上書きは下を参照してください。
 */
export const DEFAULT_MAX_AGENTS_PER_RUN = 1000;
export const MAX_WORKFLOW_AGENTS_ENV = 'QWEN_CODE_MAX_WORKFLOW_AGENTS';
/**
 * Absolute upper bound on the env-override agent cap. Even an operator who
 * sets `QWEN_CODE_MAX_WORKFLOW_AGENTS=999999999` cannot exceed this — the
 * intent is to catch fat-finger / misconfig that would silently uncap a
 * runaway workflow (1000-agent default × per-agent token cost). 10000 is
 * 10× the default, generous for legitimate large fan-outs.
 *
 * 日本語
 * 環境変数でエージェント数の上限を上書きする場合の絶対上限です。QWEN_CODE_MAX_WORKFLOW_AGENTS に桁違いの値を誤入力し、ワークフローが際限なくエージェントとトークンを消費するのを防ぎます。10000 は既定の 10 倍で、正当な大規模並行起動に余裕があります。
 */
export const HARD_MAX_AGENTS_PER_RUN_CEILING = 10_000;

/**
 * Resolve the per-run agent cap, honoring `QWEN_CODE_MAX_WORKFLOW_AGENTS`.
 * Mirrors `resolveMaxConcurrentBackgroundAgents` (background-tasks.ts): a
 * non-integer / <1 override is rejected with a debug warning and the default
 * is used. An override above `HARD_MAX_AGENTS_PER_RUN_CEILING` is clamped
 * (with a debug warning) — the env knob is operator-facing, not security-
 * critical, but a misconfigured ceiling shouldn't silently uncap the run.
 *
 * 日本語
 * QWEN_CODE_MAX_WORKFLOW_AGENTS を参照して、実行ごとの起動数の上限を解決します。background-tasks.ts の resolveMaxConcurrentBackgroundAgents と同様、整数でない値や 1 未満の値にはデバッグ警告を出し、既定値を使います。HARD_MAX_AGENTS_PER_RUN_CEILING を超える値は警告して上限に丸めます。運用者向けの設定値が誤っていた場合に、通知なしで実行が無制限にならないようにします。
 */
export function resolveMaxAgentsPerRun(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[MAX_WORKFLOW_AGENTS_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_AGENTS_PER_RUN;
  }
  // Parse through the shared helper so only plain decimal integers are
  // accepted; Number() alone would let "0x10"/"1e3"/"1.0" slip through.
  //
  // 日本語
  // 共通の処理を通し、通常の十進整数表記だけを受け付けます。
  // Number() だけでは "0x10"、"1e3"、"1.0" も数値に変換してしまいます。
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${MAX_WORKFLOW_AGENTS_ENV}=${JSON.stringify(raw)}, ` +
        `using default (${DEFAULT_MAX_AGENTS_PER_RUN})`,
    );
    return DEFAULT_MAX_AGENTS_PER_RUN;
  }
  if (parsed > HARD_MAX_AGENTS_PER_RUN_CEILING) {
    debugLogger.warn(
      `${MAX_WORKFLOW_AGENTS_ENV}=${parsed} exceeds hard ceiling ` +
        `(${HARD_MAX_AGENTS_PER_RUN_CEILING}); clamping.`,
    );
    return HARD_MAX_AGENTS_PER_RUN_CEILING;
  }
  return parsed;
}

export const MAX_WORKFLOW_CONCURRENCY_ENV =
  'QWEN_CODE_MAX_WORKFLOW_CONCURRENCY';
/**
 * Absolute upper bound on the env-override concurrency window. Above this,
 * a single Node process running N concurrent LLM calls is past the point a
 * distributed worker is the better tool. 64 ≈ 4× the 16-default ceiling.
 *
 * 日本語
 * 環境変数で同時実行枠を上書きする場合の絶対上限です。これを超えて一つの Node プロセスから並行して LLM を呼ぶなら、分散ワーカーの方が適しています。64 は既定の最大値 16 の約 4 倍です。
 */
export const HARD_MAX_CONCURRENCY_CEILING = 64;

/**
 * Maximum agents in flight at once within a single run, shared across all
 * `parallel()` / `pipeline()` calls. `min(16, availableParallelism()-2)`
 * mirrors upstream; `max(2, …)` floors small machines at 2 — a window of 1
 * would serialize every `parallel()` and silently defeat the point of a
 * fan-out. `QWEN_CODE_MAX_WORKFLOW_CONCURRENCY` overrides the computed value
 * with an explicit integer in `[1, HARD_MAX_CONCURRENCY_CEILING]`; an invalid
 * override falls back to the cpu-derived default with a debug warning, and an
 * over-ceiling override is clamped.
 *
 * 日本語
 * 一回の実行で同時に進行できるエージェント数です。すべての parallel() と pipeline() の呼び出しで共有します。上流と同じく min(16, availableParallelism()-2) を基にし、max(2, …) で最低 2 枠を保証します。枠が一つだと、小さなマシンでは parallel() がすべて逐次処理になってしまいます。QWEN_CODE_MAX_WORKFLOW_CONCURRENCY を指定すれば、1 以上 HARD_MAX_CONCURRENCY_CEILING 以下の整数で上書きできます。不正な値はデバッグ警告を出して CPU から計算した既定値を使い、大きすぎる値は上限に丸めます。
 */
export function resolveConcurrencyLimit(
  env: Record<string, string | undefined> = process.env,
  availableParallelism: () => number = os.availableParallelism,
): number {
  const raw = env[MAX_WORKFLOW_CONCURRENCY_ENV];
  if (raw !== undefined && raw.trim() !== '') {
    // Parse through the shared helper so only plain decimal integers are
    // accepted; Number() alone would let "0x10"/"1e2"/"1.0" slip through.
    //
    // 日本語
    // 共通の処理を通し、通常の十進整数表記だけを受け付けます。
    // Number() だけでは "0x10"、"1e2"、"1.0" も数値に変換してしまいます。
    const parsed = parsePositiveIntegerEnv(raw, 0);
    if (parsed >= 1) {
      if (parsed > HARD_MAX_CONCURRENCY_CEILING) {
        debugLogger.warn(
          `${MAX_WORKFLOW_CONCURRENCY_ENV}=${parsed} exceeds hard ceiling ` +
            `(${HARD_MAX_CONCURRENCY_CEILING}); clamping.`,
        );
        return HARD_MAX_CONCURRENCY_CEILING;
      }
      return parsed;
    }
    debugLogger.warn(
      `Invalid ${MAX_WORKFLOW_CONCURRENCY_ENV}=${JSON.stringify(raw)}, ` +
        `using cpu-derived default`,
    );
  }
  // `availableParallelism()` honours the process's CPU affinity mask and
  // container CPU limits; `os.cpus()` reports the host and can return an
  // empty array in some sandboxes, which used to make every run serial.
  // Floor of 2: a window of 1 turns `parallel()` into a sequence and
  // silently defeats the point of a fan-out on a small machine.
  //
  // 日本語
  // availableParallelism() は、プロセスに割り当てた CPU と
  // コンテナーの CPU 上限を反映します。os.cpus() はホスト側の値を返し、
  // 一部のサンドボックスでは空配列になり、以前はすべての実行が逐次処理になりました。
  // 最低 2 枠を確保します。1 枠では parallel() が逐次処理となり、
  // 小さなマシンでは並行起動を指定しても並行に動きません。
  return Math.max(2, Math.min(16, availableParallelism() - 2));
}

/**
 * Bound the resource ceiling for workflow subagents so a single `agent()`
 * call cannot loop the model indefinitely. Values mirror conservative
 * upstream defaults; P5 will refine via `budget` once it exists.
 *
 * These are floors on *safety*, not statements about how long real work
 * takes. A long-running agent — a build-and-test step, an analysis of a
 * 2 000-line file, anything that pages through large reads — exceeds 50
 * turns or 10 minutes routinely, and under the GOAL-terminal contract
 * hitting either shows up as a `null` element in `parallel()`: an agent that
 * silently went missing rather than one that visibly failed. So both are
 * operator-tunable via env, on the same env-override pattern as the other
 * workflow bounds; like `QWEN_CODE_MAX_WORKFLOW_AGENTS` (and unlike
 * `QWEN_CODE_WORKFLOW_STALL_SECONDS` / `QWEN_CODE_MAX_WORKFLOW_SECONDS`,
 * which apply valid overrides verbatim), clamped to a hard ceiling.
 *
 * Three time bounds act on a dispatch and they are NOT redundant:
 *  - `stallMs` (3 min default) — no *progress* for this long ⇒ abort + retry.
 *    Held while a tool is in flight, so a slow tool is not a stall.
 *  - `max_time_minutes` (this) — total wall time for ONE attempt, stalled or
 *    not. Bounds the case the watchdog cannot see (a model that keeps
 *    emitting progress forever).
 *  - `QWEN_CODE_MAX_WORKFLOW_SECONDS` (30min default) — the whole run,
 *    every dispatch together. Raising the per-agent bound without raising
 *    this one just moves which limit kills the run.
 *
 * 日本語
 * 一回の agent() がモデルを無期限に呼ばないよう、ワークフローのサブエージェントにリソース上限を設けます。上流の保守的な既定値を踏襲しています。P5 では budget の導入後に見直します。
 * 値は安全上の初期値です。ビルドとテスト、2000 行のファイルの分析、大量のデータを分割して読む作業などは、日常的に 50 ターンまたは 10 分を超えます。GOAL の終了仕様では、いずれかを超えると parallel() の結果が null となり、失敗が表示されずエージェントが消えたように見えます。ほかのワークフロー上限と同様、運用者は環境変数で両方を調整できます。QWEN_CODE_MAX_WORKFLOW_AGENTS と同様に絶対上限を適用します。QWEN_CODE_WORKFLOW_STALL_SECONDS と QWEN_CODE_MAX_WORKFLOW_SECONDS は有効な値をそのまま使います。
 * 起動にはそれぞれ役割の異なる三つの時間制限が適用されます。
 * stallMs（既定 3 分）は、進展がこの時間以上なければ中止して再試行します。実行中のツールを待っている間は停止判定を保留します。
 * max_time_minutes は、進展の有無によらず一回の試行の経過時間を制限します。進捗を出し続けるモデルは進捗監視だけでは止められないためです。
 * QWEN_CODE_MAX_WORKFLOW_SECONDS（既定 30 分）は、全ての起動を含めた実行全体を制限します。一回の試行の時間だけを延ばしても、今度は全体の上限によって停止します。
 */
export const DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS = 50;
export const DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES = 10;
export const WORKFLOW_SUBAGENT_MAX_TURNS_ENV =
  'QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS';
export const WORKFLOW_SUBAGENT_MAX_MINUTES_ENV =
  'QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES';
/** 10× the defaults — generous for a legitimate long agent, still bounded. （既定値の 10 倍です。正当な長時間の処理に余裕を持たせながら、上限は維持します。） */
export const HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING = 500;
export const HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING = 100;

/**
 * Resolve one env-tunable per-subagent bound. Same contract as
 * {@link resolveMaxAgentsPerRun}: a non-integer / <1 override is rejected
 * with a debug warning and the default is used; an override above the hard
 * ceiling is clamped.
 *
 * 日本語
 * 運用者が環境変数で調整できる、サブエージェント単位の上限を解決します。resolveMaxAgentsPerRun と同様、整数でない値や 1 未満の値はデバッグ警告を出して既定値を使い、絶対上限より大きい値は丸めます。
 */
function resolveSubagentBound(
  envName: string,
  defaultValue: number,
  ceiling: number,
  env: Record<string, string | undefined>,
): number {
  const raw = env[envName];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${envName}=${JSON.stringify(raw)}, using default (${defaultValue})`,
    );
    return defaultValue;
  }
  if (parsed > ceiling) {
    debugLogger.warn(
      `${envName}=${parsed} exceeds hard ceiling (${ceiling}); clamping.`,
    );
    return ceiling;
  }
  return parsed;
}

/** Per-attempt turn ceiling for a workflow subagent. （ワークフローのサブエージェントが一回の試行で実行できるターン数の上限です。） */
export function resolveSubagentMaxTurns(
  env: Record<string, string | undefined> = process.env,
  defaultValue = DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS,
): number {
  return resolveSubagentBound(
    WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
    defaultValue,
    HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING,
    env,
  );
}

/** Per-attempt wall-clock ceiling, in minutes, for a workflow subagent. （ワークフローのサブエージェントが一回の試行で使える経過時間の上限です。単位は分です。） */
export function resolveSubagentMaxTimeMinutes(
  env: Record<string, string | undefined> = process.env,
  defaultValue = DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES,
): number {
  return resolveSubagentBound(
    WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
    defaultValue,
    HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING,
    env,
  );
}

/**
 * disallowedTools mirror the upstream `Tg8` workflow-subagent config. These
 * tools would let a subagent break the "final text IS the return value"
 * contract: AskUserQuestion and SendMessage would interact outside the calling
 * script, plan lifecycle tools would interrupt the workflow's plan-mode intent,
 * and MonitorTool depends on AgentTool-owned notification callbacks that
 * workflow subagents do not register. Defense-in-depth alongside the workflow
 * system prompt's return-value contract.
 *
 * A per-call `agent({ disallowedTools })` is unioned on top of this floor and
 * can only narrow the set further; nothing a script passes removes an entry.
 *
 * 日本語
 * disallowedTools は上流のワークフロー用サブエージェント設定 Tg8 に合わせています。最終テキストを戻り値とする仕様を維持するため、スクリプトの外でやり取りする AskUserQuestion と SendMessage、計画モードに介入するツール、ワークフローのサブエージェントが登録しない AgentTool の通知コールバックに依存する MonitorTool を除きます。システムプロンプトにある戻り値の仕様を補う保護です。
 * agent({ disallowedTools }) で指定した拒否は、この共通の拒否リストに追加します。スクリプトから既存の項目を外すことはできません。
 */
export const WORKFLOW_SUBAGENT_DISALLOWED_TOOLS: string[] = [
  ToolNames.ASK_USER_QUESTION,
  ToolNames.SEND_MESSAGE,
  ToolNames.MONITOR,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // AgentTool: workflow subagents must not spawn sub-agents even where
  // maxSubagentDepth would permit nesting — a leaf-spawned agent would run
  // outside the orchestrator's concurrency cap, agent counter, and token
  // budget, and its result would bypass the script's return-value contract.
  // The WorkflowTool itself is already excluded from every subagent; this
  // closes the same loop for plain `agent` calls (review #6189).
  //
  // 日本語
  // ワークフローのサブエージェントには AgentTool で子を作らせません。
  // maxSubagentDepth が入れ子を許す設定でも、
  // 起動管理の同時実行数、エージェント数、トークン予算に
  // 全ての起動を計上し、スクリプトの戻り値の仕様を維持するためです。
  // WorkflowTool は全てのサブエージェントですでに除外しています。
  // 通常の agent 呼び出しにも同じ制約を適用します（レビュー #6189）。
  ToolNames.AGENT,
];

/**
 * `WorkflowExecutionError` preserves the phases and logs the script
 * accumulated before failing — without it, all diagnostic context is lost
 * when the orchestrator's catch block surfaces only `err.message`.
 *
 * `cause` carries the underlying error message but no host-realm Error
 * object: we only ever store strings to avoid re-introducing the T1
 * thrown-Error realm-escape vector.
 *
 * 日本語
 * WorkflowExecutionError はスクリプトが失敗するまでのフェーズとログを保持します。起動管理の catch が err.message だけを報告すると診断の文脈が失われるためです。
 * cause には元のエラーメッセージを保持します。VM の境界を維持するため、ホスト側の Error オブジェクトを渡さず文字列だけを保存します。
 */
export class WorkflowExecutionError extends Error {
  override readonly name = 'WorkflowExecutionError';
  constructor(
    message: string,
    readonly phases: string[],
    readonly logs: string[],
    /**
     * The extracted meta if it was parsed before the script body threw —
     * null otherwise (no declaration in the source, or malformed meta
     * which itself was the failure). Surfaced so the tool's failure
     * display can still show the workflow's name / description / phases.
     *
     * 日本語
     * スクリプト本体が例外を投げる前に解析できた meta です。宣言がない場合や meta 自体が不正で失敗した場合は null です。処理が失敗しても、ツールがワークフローの名前、説明、フェーズを表示できるようにします。
     */
    readonly meta: WorkflowMeta | null = null,
  ) {
    super(message);
  }
}

// FIX-E (Round 4 ARCH-I1): single source of truth for the dispatch return
// type is `workflow-sandbox.ts`. Re-exported here so external consumers
// (WorkflowTool) can import the alias from the orchestrator module.
//
// 日本語
// FIX-E（第 4 ラウンドの ARCH-I1）の対応です。起動処理の戻り値の型は
// workflow-sandbox.ts 一か所で定義します。
// WorkflowTool などの外部の利用箇所がワークフロー起動管理モジュールから型の別名を読み込めるよう、ここで再エクスポートします。
export type { WorkflowAgentResult, WorkflowMeta, WorkflowOrchestratorEmitter };

export interface WorkflowRunRequest {
  script: string;
  args: unknown;
  maxWallClockMs?: number;
  // FIX-D (Round 3 ARCH-I1): `signal` was previously declared here but never
  // read by `run()` — cancellation flows through `createProductionDispatch`'s
  // closure-captured signal, not via per-run state. Removed to prevent
  // P2 authors from extending the wrong field.
  //
  // 日本語
  // FIX-D（第 3 ラウンドの ARCH-I1）の対応です。以前は signal をここで宣言していましたが、
  // run() は参照していませんでした。キャンセルを伝えるのは createProductionDispatch
  // がクロージャーに保持するシグナルです。実行ごとの状態から削除し、
  // P2 の作業で意図と異なるフィールドを拡張しないようにしました。
  /**
   * T40 (PR #4732 R4): caller-owned AbortController linked to the wall-clock
   * timeout. When the sandbox times out, this controller is aborted BEFORE
   * the rejection propagates — letting in-flight subagent dispatches see
   * the cancellation and stop burning tokens. The caller (`WorkflowTool`)
   * also threads this same controller's signal into `createProductionDispatch`
   * and aborts it in its own `finally` block to clean up on normal completion.
   * If omitted, the wall-clock still rejects but in-flight subagents continue
   * until their internal `max_time_minutes` limit.
   *
   * 日本語
   * T40（PR #4732 R4）の対応です。経過時間の上限に連動する、呼び出し元所有の AbortController です。サンドボックスが時間切れになったときは、拒否を伝える前にこのコントローラーを中止し、実行中のサブエージェントにも通知してトークン消費を止めます。呼び出し元の WorkflowTool は同じシグナルを createProductionDispatch に渡し、正常終了時も自身の finally で中止して片付けます。省略しても時間切れは拒否になりますが、実行中のサブエージェントは自身の max_time_minutes まで続きます。
   */
  abortOnTimeout?: AbortController;
  /**
   * P4b: optional host-side event channel. When provided, the orchestrator
   * fires `agentDispatched` / `agentCompleted` inside `countedDispatch`
   * and the sandbox fires `phaseStarted` / `logAppended` from `safePhase`
   * / `safeLog`. Wired into `SandboxOptions.emitter` and used by
   * `WorkflowTool` to keep the `WorkflowRunRegistry` record in sync
   * with the run state for the pill + dialog + detail body.
   *
   * 日本語
   * P4b の任意のホスト側イベント経路です。設定すると、起動管理は countedDispatch 内で agentDispatched と agentCompleted を、サンドボックスは safePhase と safeLog から phaseStarted と logAppended を送ります。SandboxOptions.emitter に接続し、WorkflowTool が表示用のインジケーター、ダイアログ、詳細のために WorkflowRunRegistry の記録を実行状態と同期します。
   */
  emitter?: WorkflowOrchestratorEmitter;
  /**
   * P4b: pre-generated run identifier. Callers that need the id at
   * register-time (e.g. `WorkflowTool` registering the run with
   * `WorkflowRunRegistry` before `run()` resolves) must pre-generate
   * one and pass it here. The orchestrator does NOT validate the
   * shape — it trusts the caller (the production caller uses
   * `wf_<8hex>` to match `generateRunId()`). Omitted by tests and by
   * the historical contract; orchestrator falls back to its own
   * generator so existing call sites work unchanged.
   *
   * 日本語
   * P4b の事前生成した実行 ID です。run() が終わる前に WorkflowTool が WorkflowRunRegistry に登録する場合など、登録時に ID を必要とする呼び出し元は事前に生成して渡します。起動管理側は形式を検査せず、呼び出し元で用意した値を使います。実運用の呼び出し元は generateRunId() と同じ wf_<8hex> 形式を使います。従来の呼び出し元やテストが省略した場合は起動管理側で生成します。
   */
  runId?: string;
  /**
   * P5: optional token budget — the turn's `+500k` target or an operator's
   * per-run cap (see `workflow-budget.ts`). When provided, `countedDispatch`
   * checks `budget.remaining() > 0` BEFORE each `agent()` dispatch and
   * throws `WorkflowBudgetExceededError` if the cap is hit. Also
   * surfaced via `SandboxOptions.budget` so the script-side `budget`
   * global reads the live state (`budget.spent()` / `budget.remaining()`
   * for dynamic-loop patterns).
   *
   * Token recording happens inside the production dispatch
   * (`createProductionDispatch` reads `subagent.core.stats.getSummary
   * (...).outputTokens` after each successful execute and reports back
   * via the `onTokens` callback the WorkflowTool wires through). Test
   * dispatches that want to assert budget gating should call
   * `budget.recordSpent(N)` directly.
   *
   * 日本語
   * P5 の任意のトークン予算です。ターンの +500k のような目標か、運用者の実行単位の上限を使います。workflow-budget.ts を参照してください。指定すれば countedDispatch は各 agent() の起動前に budget.remaining() > 0 を検査し、上限に達していれば WorkflowBudgetExceededError を投げます。SandboxOptions.budget でも公開し、スクリプトのグローバルな budget が最新の spent() と remaining() を読んでループの大きさを調整できます。
   * 実運用の起動処理内でトークンを記録します。createProductionDispatch は正常に execute が終わると subagent.core.stats.getSummary(...).outputTokens を読み、WorkflowTool が接続した onTokens を通じて報告します。予算の判定を検証するテスト用の起動処理は budget.recordSpent(N) を直接呼びます。
   */
  budget?: WorkflowBudget;
  /**
   * P-nested: resolver for the `workflow(nameOrRef, args)` global. When
   * provided, the top-level sandbox exposes `workflow`, which resolves a
   * saved workflow (by name from `.qwen/workflows/<name>.js`, or by
   * `{scriptPath}`) and runs it as a nested orchestration that shares THIS
   * run's agent-count cap, concurrency window, token budget, and emitter
   * (so nested phases/logs and token spend roll into the same registry
   * entry). Nesting is limited to a single level: the nested sandbox is
   * created without a `workflow` impl, so a second-level `workflow()` call
   * throws. When omitted, `workflow()` throws "unavailable". The production
   * caller (`WorkflowTool`) wires `resolveSavedWorkflowScript(ref, config)`;
   * tests inject a mock resolver.
   *
   * 日本語
   * 入れ子の呼び出しに使うグローバル関数 workflow(nameOrRef, args) の解決処理です。指定すると最上位のサンドボックスが workflow を公開し、.qwen/workflows/<name>.js 内の名前か {scriptPath} で保存済みのワークフローを解決して起動します。現在の実行のエージェント数、同時実行枠、トークン予算、イベント送信先を共有し、入れ子のフェーズやログ、使用量も同じレジストリ項目に入ります。入れ子は一段だけです。内側のサンドボックスには workflow の実装を渡さないので、二段目の workflow() は例外になります。解決処理自体を省略した場合も「利用不可」として例外になります。実運用では WorkflowTool が resolveSavedWorkflowScript(ref, config) を接続し、テストではモックを使います。
   */
  resolveSavedWorkflow?: (
    nameOrRef: string | { scriptPath: string },
  ) => Promise<{ script: string; scriptPath?: string; name?: string }>;
  /**
   * P6: append-only resume journal for THIS run. When provided, every live
   * `agent()` dispatch appends a `started` then a `result` line keyed by the
   * rolling prefix-hash. Always set by the production caller (`WorkflowTool`)
   * so any run is resumable; omitted by tests that don't exercise resume.
   *
   * 日本語
   * P6 の、この実行で使う追記専用の再開用ジャーナルです。指定すると、実際に agent() を起動するたび、連鎖した接頭ハッシュをキーに started を、次に result を追記します。実運用では任意の実行を再開できるよう WorkflowTool が常に設定します。再開を検証しないテストでは省略します。
   */
  journal?: WorkflowJournal;
  /**
   * P6: replay maps loaded from a prior run's journal. Present only when
   * resuming (`Workflow({resumeFromRunId})`). Cached results are served for
   * the longest unchanged prefix; the first cache miss flips the run to
   * live for the remainder ("first miss invalidates the suffix").
   *
   * 日本語
   * P6 の、以前の実行のジャーナルから読み込んだ再生用マップです。Workflow({resumeFromRunId}) で再開するときにだけ存在します。先頭から変わっていない最長の範囲はキャッシュした結果を返し、最初にキャッシュが見つからなかった呼び出しから先は実際に起動します。
   */
  resumeReplay?: JournalReplay;
  /** Per-run scheduler shared with the registry-owned run handle. （レジストリが所有する実行ハンドルと共有する、実行ごとのスケジューラーです。） */
  scheduler?: WorkflowDispatchScheduler;
}

export interface WorkflowRunOutcome {
  runId: string;
  result: unknown;
  phases: string[];
  logs: string[];
  /**
   * The script's `export const meta = {...}` declaration (P4). `null` when
   * the script omits the declaration. Surfaced verbatim from the sandbox's
   * `getMeta()` so callers (`/workflows` listing, phase-tree UI) can read
   * the workflow's name / description / phases / whenToUse without
   * re-parsing the script source.
   *
   * 日本語
   * スクリプトの export const meta = {...} 宣言です（P4）。宣言がなければ null です。サンドボックスの getMeta() が返した値をそのまま公開します。/workflows の一覧やフェーズのツリー表示は、元のスクリプトを再解析せず、名前、説明、フェーズ、whenToUse を取得できます。
   */
  meta: WorkflowMeta | null;
}

export type WorkflowAgentDispatch = (
  prompt: string,
  opts: WorkflowAgentOpts,
  dispatchId?: string,
) => Promise<WorkflowAgentResult>;

/**
 * The script-facing `agent()` — `countedDispatch`, the wrapper the sandbox
 * actually calls. Wider than the dispatch it wraps by exactly one value:
 * `null`, for an agent that failed on its own terms. The wrapped dispatch
 * only ever resolves with a result or throws; deciding that a given throw is
 * the agent's failure rather than the run's belongs to the wrapper.
 *
 * 日本語
 * スクリプトが呼ぶ agent() です。サンドボックスが実際に呼ぶラッパー countedDispatch に当たります。内側の起動処理は結果を返すか例外を投げるかのいずれかで、このラッパーはさらに、エージェント単体の失敗を表す null を返せます。エージェント単体と実行全体のどちらの失敗かを判断するのはラッパーです。
 */
export type WorkflowCountedDispatch = (
  prompt: string,
  opts: WorkflowAgentOpts,
  workflowCallId?: string,
) => Promise<WorkflowAgentResult | null>;

/**
 * The per-run figures the registry mirrors: this run's own spend and the cap
 * on this run alone, which differ from `spent()` / `total` when the budget is
 * the whole turn's.
 *
 * 日本語
 * レジストリに反映する実行単位の値です。この実行自身の使用量と上限を表し、ターン全体に予算がある場合は spent() と total とは異なります。
 */
function runBudgetFigures(
  budget: WorkflowBudget,
): [spent: number, total: number | null] {
  return [
    budget.runSpent ? budget.runSpent() : budget.spent(),
    budget.runCap ? budget.runCap() : budget.total,
  ];
}

function generateRunId(): string {
  return `wf_${randomBytes(8).toString('hex')}`;
}

/**
 * Sanitize a user-controlled string for safe interpolation into an error
 * message. Control characters (CR / LF / NUL / etc.) are replaced with a
 * single space so a model-authored agentType cannot fragment a single-line
 * error across log records / OTLP fields / display payloads. P3 R2
 * self-review surfaced this; the corresponding throw site is in
 * `runOverridePath` for `opts.agentType`.
 *
 * 日本語
 * ユーザーが指定できる文字列を、エラーメッセージに安全に埋め込めるよう処理します。CR、LF、NUL などの制御文字があると、モデルが生成した agentType によって一行のエラーがログ、OTLP フィールド、表示データで分割されます。P3 R2 の自己レビューで見つかりました。対応するエラーは runOverridePath の opts.agentType の箇所で投げます。
 */
function sanitizeForErrorMessage(value: string): string {
  // Shared with the extension converters via stripAnsiAndControl: strips ANSI/VT
  // escape sequences and removes C0/C1 control chars (incl. the C1 range the old
  // local regex missed). Removing rather than spacing still keeps the error
  // single-line, which is the original intent here.
  //
  // 日本語
  // 拡張機能の変換処理と stripAnsiAndControl を共有し、ANSI/VT の
  // エスケープシーケンスと C0、C1 の制御文字を除きます。以前のこの箇所の正規表現が
  // 見落としていた C1 も対象です。空白に置き換えず削除しても、
  // エラーを一行に収めるという目的は満たせます。
  return stripAnsiAndControl(value);
}

export interface WorkflowSubagentBounds {
  max_turns: number;
  max_time_minutes: number;
}

/**
 * Build the production agent-dispatch function.
 *
 * Wraps AgentHeadless.create + execute + getFinalText into the
 * `(prompt, opts) => Promise<string>` shape required by the sandbox.
 *
 * Dynamic import lets test mocks swap agent-headless without static-import
 * hoisting interference.
 *
 * FIX-6 (ARCH-C1): accepts an optional AbortSignal and threads it into
 * subagent.execute() so cancellation from the caller propagates correctly.
 * When signal is undefined, subagent.execute() runs without external abort.
 *
 * P3 dispatch routing — two paths:
 *
 *  - **Fast path** (no `agentType` and no `model`): direct
 *    `AgentHeadless.create` with the default workflow subagent prompt and
 *    the hardcoded resource bounds + disallowed-tool floor. P1/P2 behaviour
 *    unchanged — zero added overhead, no SubagentManager touch.
 *
 *  - **Override path** (`agentType` and/or `model` set): route through
 *    `SubagentManager.createAgentHeadless` so per-call model overrides go
 *    through `buildRuntimeContentGeneratorView` (provider routing) and
 *    per-agent MCP servers / hooks get their own ToolRegistry + lifecycle.
 *    `dispose()` runs in a `finally` block so the rebuilt registry never
 *    leaks past a dispatch — even on a thrown subagent.execute().
 *
 * 日本語
 * 実運用のエージェント起動関数を構築します。
 * AgentHeadless の create、execute、getFinalText をまとめ、サンドボックスが要求する (prompt, opts) => Promise<string> の形にします。
 * 動的にインポートするため、静的インポートが先に評価される影響を受けずに、テストで agent-headless を差し替えられます。
 * FIX-6（ARCH-C1）の対応です。任意の AbortSignal を受け取って subagent.execute() に渡し、呼び出し元のキャンセルを伝えます。シグナルが undefined の場合は外部からの中止を接続せずに実行します。
 * P3 以降は二つの起動経路を使います。
 * agentType と model がともに未指定の場合は、既定のサブエージェントプロンプト、固定のリソース上限と共通のツール拒否リストで AgentHeadless.create を直接呼びます。P1、P2 の動作を保ち、SubagentManager への追加処理はありません。
 * agentType または model を指定した場合は SubagentManager.createAgentHeadless を呼びます。モデルの上書きを buildRuntimeContentGeneratorView でプロバイダーのルートへ解決し、エージェントごとの MCP サーバーとフックには独自の ToolRegistry とライフサイクルを使います。finally から dispose() を呼ぶので、subagent.execute() が例外になってもこの起動の後にレジストリが残りません。
 */
export function createProductionDispatch(
  config: Config,
  signal?: AbortSignal,
  /**
   * P5: callback fired after each successful subagent.execute with the
   * agent's output token count (read from `core.stats.getSummary`).
   * `WorkflowTool` wires this to `budget.recordSpent` so the per-run
   * budget tracks every dispatch's cost. Optional — when omitted
   * (tests, legacy callers), the dispatch behaves exactly as before,
   * just without budget recording.
   *
   * 日本語
   * P5 の任意のコールバックです。subagent.execute が正常に終わるたび、core.stats.getSummary から得た出力トークン数を渡します。WorkflowTool が budget.recordSpent に接続し、実行ごとの予算に各起動の使用量を計上します。テストや従来の呼び出し元が省略した場合は、予算の記録なしで従来どおりに動きます。
   */
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  bridgeApprovalEvents?: (
    emitter: AgentEventEmitter,
    dispatchId?: string,
  ) => () => void,
  subagentBounds?: WorkflowSubagentBounds,
  /**
   * When true, the run's `agent()` subagents carry no tools at all
   * (hosted harness's managed workflow child): a text-only `agent()` runs
   * against an empty declaration list, while a tool-bearing `agent()` is
   * refused by narrowing — never letting a tool dispatch reach the wrong
   * tree or host.
   *
   * 日本語
   * true の場合、Hosted Harness の管理対象ワークフローの子プロセスが、この実行の agent() にツールを渡さないことを表します。テキストだけの agent() は宣言一覧が空の状態で実行し、ツールを指定した agent() は拒否します。意図しないワークツリーやホストにツール呼び出しが届くのを防ぎます。
   */
  refuseSubagentTools?: boolean,
  /**
   * The Workflow tool call that started this run. Suffixed onto each
   * subagent id the way the Agent tool suffixes its own call id, so readers
   * that resolve a subagent's spawning call from its id (the trajectory)
   * can nest workflow agents under this call.
   *
   * 日本語
   * この実行を開始した Workflow ツールの呼び出しです。Agent ツールと同じように各サブエージェント ID の末尾へ呼び出し ID を付けます。実行の軌跡など、サブエージェント ID から起動元を解決する処理が、この呼び出しの下にワークフローのエージェントを並べられます。
   */
  parentToolCallId?: string,
): WorkflowAgentDispatch {
  return async (prompt, opts, dispatchId) => {
    // An empty or non-string prompt seeds no `user` record, so the
    // transcript would carry no evidence of what the agent was asked —
    // and a stall retry on top would open the file with an orphaned
    // `agent_retry` marker. Reject at the boundary instead.
    //
    // 日本語
    // プロンプトが空か文字列でなければ user の記録を作らず、
    // エージェントに何を依頼したかが会話記録に残りません。
    // そこで進捗の停滞から再試行すると、対応する起動記録なしで
    // agent_retry が書かれます。入力を受け取る時点で拒否します。
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw new Error('agent() requires a non-empty string prompt.');
    }
    // A host refusing this run's tools (the managed workflow child) also
    // refuses every option that reaches its own filesystem or processes:
    // an agentType resolves (and may start the MCP servers of) a definition
    // on this host, and isolation / workingDir provision or bind a worktree
    // here. They are refused before any of that resolves.
    //
    // 日本語
    // 管理対象ワークフローの子プロセスなど、今回の実行でツールを拒否するホストでは、
    // そのホストのファイルシステムやプロセスへのアクセスを伴うオプションも拒否します。
    // agentType はそのホスト上の定義を解決し、MCP サーバーを起動する場合があります。
    // isolation と workingDir はそこでワークツリーを用意するか、作業先として設定するため、
    // これらを解決する前に拒否します。
    if (refuseSubagentTools === true) {
      const hostBound = HOST_BOUND_AGENT_OPTS.filter(
        (key) => opts[key] !== undefined,
      );
      if (hostBound.length > 0) {
        throw new Error(
          `agent({${hostBound.join(', ')}}): unavailable in this workflow — its agents carry no tools and use nothing on this host, so only text-only agent() calls (optionally with model, effort or schema) can run.`,
        );
      }
    }
    // P-stall: wrap the single-attempt dispatch in the stall watchdog +
    // retry loop. The wrapper owns the per-attempt AbortController +
    // AgentEventEmitter; it chains the caller's `signal` into the
    // per-attempt controller and hands both into `runSingleDispatch`. A
    // stall fires `controller.abort('stalled')`, the attempt returns
    // CANCELLED, runSingleDispatch throws its "did not complete" terminal,
    // and the wrapper retries (up to 3) when `watchdog.stalled()` is set
    // and the parent signal is NOT aborted.
    //
    // 日本語
    // 進捗が止まった場合に備え、単一試行の起動を監視と再試行の
    // ループで包みます。ラッパーは試行ごとの AbortController と
    // AgentEventEmitter を持ち、呼び出し元の signal の中止を
    // 試行ごとのコントローラーへ伝え、両方を runSingleDispatch に渡します。
    // 進捗が止まると controller.abort('stalled') を呼び、
    // 試行が CANCELLED で戻るため、runSingleDispatch は未完了の例外を投げます。
    // watchdog.stalled() が true で親のシグナルが中止されていなければ、
    // ラッパーが最大 3 回まで再試行します。
    const stallMs = resolveStallMs(
      typeof opts.stallMs === 'number' ? opts.stallMs : undefined,
    );
    // Minted per `agent()` call rather than per attempt, so a stall-retried
    // dispatch appends to ONE transcript instead of presenting as two agents
    // to every reader of the subagent transcript dir.
    //
    // 日本語
    // 試行単位ではなく、agent() の一回の呼び出しごとに ID を発行します。
    // 進捗の停滞から再試行しても一つの会話記録に追記するため、
    // サブエージェントの記録ディレクトリを読む処理に二つのエージェントとして表示されません。
    const workflowAgentId =
      `workflow-agent-${randomBytes(8).toString('hex')}` +
      (parentToolCallId ? `-${parentToolCallId}` : '');
    // Resolved once and handed to both the runtime and the transcript so
    // the on-disk records name the same agent that ran. The resolved
    // agentType definition rides along so the override path reuses it
    // instead of re-scanning subagent files per attempt.
    //
    // 日本語
    // 一度だけ解決し、ランタイムと会話記録の両方に渡します。
    // これにより、ディスク上の記録に実際に動いたエージェントの名前が残ります。
    // 解決した agentType の定義も渡し、上書き経路が再利用できるようにします。
    // 試行ごとにサブエージェントのファイルを探索し直す必要はありません。
    const agentIdentity = await resolveWorkflowAgentIdentity(config, opts);
    if (
      resolveAgentExecutionBackend(config, agentIdentity.resolvedAgentType) ===
      'container'
    ) {
      throw Object.assign(
        new Error(
          'Container execution is required; workflow agents are unsupported. Start a regular subagent instead.',
        ),
        { __wfRunFailure: true },
      );
    }
    if (agentIdentity.resolvedAgentType?.executor !== undefined) {
      throw new Error(
        'Workflow agent() does not support external-executor agents: ' +
          'token budgets, schema output, and workflow tool restrictions ' +
          'cannot be enforced. Use an in-process agent definition instead.',
      );
    }
    let attempt = 0;
    let finishTranscript: (status: AgentMeta['status']) => void = () => {};
    let status: AgentMeta['status'] = 'failed';
    try {
      const result = await runStallResilient(
        async (attemptSignal, emitter) => {
          attempt += 1;
          const cleanupApprovalBridge = bridgeApprovalEvents?.(
            emitter,
            dispatchId,
          );
          const cleanupTranscript = attachDispatchTranscript(
            config,
            workflowAgentId,
            prompt,
            agentIdentity.name,
            emitter,
            attempt,
          );
          finishTranscript = cleanupTranscript;
          try {
            return await runSingleDispatch(
              config,
              prompt,
              opts,
              attemptSignal,
              emitter,
              workflowAgentId,
              agentIdentity,
              onTokens,
              subagentBounds,
              refuseSubagentTools,
            );
          } finally {
            cleanupTranscript('running');
            cleanupApprovalBridge?.();
          }
        },
        {
          stallMs,
          signal,
          // The name can carry a model-authored agentType spelling — keep
          // the stall log / abandoned error single-line the same way the
          // "not found" throw site sanitizes it.
          //
          // 日本語
          // 名前にはモデルが指定した agentType の表記が入ることがあります。
          // 見つからない場合のエラーと同様に値を整形し、進捗停止のログや
          // 断念時のエラーを一行に保ちます。
          label: sanitizeForErrorMessage(agentIdentity.name),
        },
      );
      status = 'completed';
      return result;
    } finally {
      finishTranscript(
        status === 'failed' && signal?.aborted ? 'cancelled' : status,
      );
    }
  };
}

/**
 * agent() options that reach the dispatching host's own filesystem or
 * processes; a host refusing its subagents' tools refuses these too.
 *
 * 日本語
 * agent() のうち、起動するホスト自身のファイルシステムやプロセスにアクセスするオプションです。サブエージェントへのツールの提供を拒否するホストは、これらも拒否します。
 */
const HOST_BOUND_AGENT_OPTS = ['agentType', 'isolation', 'workingDir'] as const;

/** Identity resolved once per dispatch — see resolveWorkflowAgentIdentity. （起動ごとに一度解決した識別情報です。resolveWorkflowAgentIdentity を参照してください。） */
interface WorkflowAgentIdentity {
  /** The name the runtime agent runs under and the transcript records. （ランタイムがエージェントを実行する名前であり、会話記録にも残します。） */
  name: string;
  /** The resolved agentType definition, when `opts.agentType` matched one. （opts.agentType が定義に一致した場合の、解決済みの agentType の定義です。） */
  resolvedAgentType?: SubagentConfig;
}

/**
 * Single derivation of a dispatch's identity: the fast path and the
 * ephemeral override default run the runtime agent under it, and the
 * transcript records it, so the on-disk identity always matches the agent
 * that ran. A resolvable agentType wins — the override path runs the agent
 * under the resolved definition's canonical name (the SubagentManager
 * lookup is case-insensitive, so the spelling the script passed may differ
 * from the agent that actually runs), and a label cannot rename a resolved
 * agentType; the label only names dispatches that run without one.
 * Otherwise the shared default. The truthy checks keep `label: ''` and
 * `agentType: ''` from naming the agent ''.
 *
 * Also hands back the resolved definition so `runOverridePath` reuses it
 * instead of calling `findSubagentByName` a second time — that lookup is
 * uncached disk I/O at every non-session level.
 *
 * 日本語
 * 起動に使う識別情報を一か所で決めます。簡略経路も一時的な上書き経路の既定の動作もこの名前で実行し、会話記録にも残すため、ディスク上の名前と実際のエージェントが一致します。agentType を解決できれば、上書き経路は定義の正式名で実行します。SubagentManager の検索は大文字小文字を区別しないため、スクリプトの表記とは異なる場合があります。ラベルが名前を決めるのは agentType を解決できない場合だけです。それ以外に共通の既定名を使い、label: '' や agentType: '' をそのまま空の名前として採用しません。
 * 解決した定義も返し、runOverridePath が findSubagentByName を呼び直さずに再利用できるようにします。セッション以外の階層では、検索ごとにキャッシュなしでディスクを読みます。
 */
async function resolveWorkflowAgentIdentity(
  config: Config,
  opts: WorkflowAgentOpts,
): Promise<WorkflowAgentIdentity> {
  if (opts.agentType) {
    const resolved = await config
      .getSubagentManager()
      .findSubagentByName(opts.agentType);
    if (resolved) {
      return { name: resolved.name, resolvedAgentType: resolved };
    }
  }
  if (typeof opts.label === 'string' && opts.label) {
    return { name: opts.label };
  }
  return { name: opts.agentType || 'workflow-agent' };
}

/**
 * Attach the harness's per-agent JSONL transcript writer to one dispatch
 * attempt, so a workflow subagent leaves the same on-disk record as one
 * launched through `AgentTool`.
 *
 * Workflow dispatch used to leave none. `AgentTool` attaches this writer on
 * both its foreground and background paths, but a workflow `agent()` call
 * goes straight to `AgentHeadless` — so a finished run left only the journal,
 * which stores a hash of the prompt and the returned value and nothing about
 * what any agent actually did (and no `result` line at all for a dispatch
 * that threw). Attaching here, in the stall wrapper's attempt closure rather
 * than inside either dispatch path, covers the fast path and the override
 * path alike: both already receive this same per-attempt emitter.
 *
 * Best-effort by construction. The writer swallows its own IO errors, and a
 * throw from the attach itself must not take down a dispatch that would
 * otherwise succeed — an unobservable agent is strictly better than a failed
 * one.
 *
 * 日本語
 * ハーネスのエージェントごとの JSONL 記録処理を一回の試行に取り付けます。ワークフローのサブエージェントも AgentTool で起動したエージェントと同じ記録をディスクに残せます。
 * 以前、ワークフローの起動は記録を作りませんでした。AgentTool は前景と背景の両方で記録を設定しますが、ワークフローの agent() は AgentHeadless を直接呼ぶため、終了後に残ったのはジャーナルだけです。そこにはプロンプトのハッシュと返り値しかなく、エージェントが行った作業は分かりません。例外になった起動に result の行はありません。個別の起動経路ではなく、進捗監視ラッパーの試行ごとのクロージャーで取り付けます。簡略経路と上書き経路はどちらも、この試行専用の同じイベント送信元を受け取ります。
 * 記録は失敗を許容します。記録処理は自身の入出力エラーを扱い、取り付けで例外が起きても、本来は成功する起動を失敗に変えないようにします。
 */
function attachDispatchTranscript(
  config: Config,
  agentId: string,
  prompt: string,
  /** The name the runtime agent runs under — see resolveWorkflowAgentIdentity. （ランタイムがエージェントを実行する名前です。resolveWorkflowAgentIdentity を参照してください。） */
  agentName: string,
  emitter: AgentEventEmitter,
  /** 1-based attempt; retries append to the transcript attempt 1 opened. （1 から数えた試行番号です。再試行では初回が開いた会話記録に追記します。） */
  attempt: number,
): (status: AgentMeta['status']) => void {
  const append = attempt > 1;
  try {
    const { jsonlPath, options } = buildAgentTranscriptAttach(config, agentId, {
      agentName,
      // The prompt the SCRIPT dispatched, seeded as the transcript's first
      // user record — the same shape AgentTool writes, so a reader that
      // recovers a launch prompt from a transcript needs no workflow-
      // specific branch. A retry re-uses the first attempt's record rather
      // than seeding a second one.
      //
      // 日本語
      // スクリプトが起動時に渡したプロンプトを、会話記録の
      // 最初の user の記録として入れます。AgentTool と同じ形式なので、
      // 会話記録から起動時のプロンプトを復元する処理に、ワークフロー専用の
      // 分岐は要りません。再試行では最初の試行の記録を使い、
      // 二つ目の記録は作りません。
      initialUserPrompt: append ? undefined : prompt,
      appendToExisting: append,
      retryAttempt: append ? attempt : undefined,
    });
    const writer = attachJsonlTranscriptWriter(emitter, jsonlPath, options);
    const metaPath = getAgentMetaPath(
      config.storage.getProjectDir(),
      options.sessionId,
      agentId,
    );
    const now = new Date().toISOString();
    const meta: AgentMeta = {
      agentId,
      agentType:
        stripAnsiAndControl(agentName).slice(0, 200) || 'workflow-agent',
      description: stripAnsiAndControl(prompt).slice(0, 4_096),
      parentSessionId: options.sessionId,
      parentAgentId: getCurrentAgentId() ?? null,
      createdAt:
        (append ? readAgentMeta(metaPath)?.createdAt : undefined) ?? now,
      lastUpdatedAt: now,
      status: 'running',
      isBackgrounded: false,
      workflowOwner: { pid: process.pid, hostname: os.hostname() },
    };
    writeAgentMeta(metaPath, meta);
    return (status) => {
      writer.cleanup();
      writeAgentMeta(metaPath, {
        ...meta,
        status,
        lastUpdatedAt: new Date().toISOString(),
      });
    };
  } catch (error) {
    debugLogger.warn(
      `[Workflow] failed to attach transcript for ${agentId}: ${error}`,
    );
    return () => {};
  }
}

/**
 * The error for a subagent that ended on anything but GOAL.
 *
 * The message is what the operator reads and what the failures list shows.
 * MAX_TURNS, TIMEOUT and ERROR are the agent's own failure, so they carry
 * `WorkflowAgentFailedError` and the dispatch layer settles the call to
 * `null`. CANCELLED stays a plain `Error`, because at this depth it is
 * ambiguous whether the stall watchdog or the run-wide signal aborted the
 * attempt; the stall wrapper owns the information needed to tell them apart.
 *
 * 日本語
 * GOAL 以外で終了したサブエージェントのエラーです。
 * 運用者と失敗一覧にはここで生成するメッセージが表示されます。MAX_TURNS、TIMEOUT、ERROR はエージェント単体の失敗なので、WorkflowAgentFailedError として、起動を扱う層で null に変換します。CANCELLED は通常の Error のままにします。この深さでは進捗監視と実行全体のシグナルのどちらが中止したか分からず、区別に必要な情報は進捗監視のラッパーが持ちます。
 */
function terminalDispatchError(
  workflowAgentId: string,
  mode: AgentTerminateMode,
  subagent: SubagentExecutor,
): Error {
  const message = `Workflow subagent ${workflowAgentId} did not complete (terminate mode: ${mode}).`;
  switch (mode) {
    case AgentTerminateMode.MAX_TURNS:
      return new WorkflowAgentFailedError(message, 'max_turns', mode);
    case AgentTerminateMode.TIMEOUT:
      return new WorkflowAgentFailedError(message, 'timeout', mode);
    case AgentTerminateMode.ERROR:
      return new WorkflowAgentFailedError(message, 'error', mode);
    case AgentTerminateMode.HOOK_STOPPED:
      return new Error(
        `${message} ${sanitizeForErrorMessage(subagent.getFinalText())}`,
      );
    default:
      return new Error(message);
  }
}

/**
 * One single-attempt production dispatch. Receives the per-attempt abort
 * signal (the stall wrapper chains the parent signal into it + the watchdog
 * aborts it on stall) and the per-attempt event emitter (the stall watchdog
 * and the transcript writer are already attached; the override/schema path
 * additionally attaches its `structured_output` capture listeners to the same
 * emitter). Returns the agent result on success; throws on any non-success
 * terminal.
 *
 * 日本語
 * 実運用での一回の起動試行です。試行ごとの中止シグナルを受け取り、進捗監視ラッパーが親のシグナルを連動させるとともに、進捗の停滞でも中止します。試行ごとのイベント送信元には進捗監視と会話記録をすでに接続しており、上書き経路でスキーマを使うときには structured_output の取り込みも追加します。成功時はエージェントの結果を返し、それ以外の終了時は例外を投げます。
 */
async function runSingleDispatch(
  config: Config,
  prompt: string,
  opts: WorkflowAgentOpts,
  attemptSignal: AbortSignal,
  emitter: AgentEventEmitter,
  /**
   * Owned by the caller so every attempt of one `agent()` call shares an
   * identity — it keys the transcript file and the ALS agent-context frame.
   *
   * 日本語
   * 呼び出し元が ID を保持し、一回の agent() の試行全体で共有します。会話記録ファイルと ALS のエージェントコンテキストのキーに使います。
   */
  workflowAgentId: string,
  /** The identity the runtime agent runs under — see resolveWorkflowAgentIdentity. （ランタイムがエージェントを実行する識別情報です。resolveWorkflowAgentIdentity を参照してください。） */
  agentIdentity: WorkflowAgentIdentity,
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  subagentBounds?: WorkflowSubagentBounds,
  refuseSubagentTools?: boolean,
): Promise<WorkflowAgentResult> {
  const { AgentHeadless, ContextState } = await import('./agent-headless.js');
  const ctx = new ContextState();
  ctx.set('task_prompt', prompt);
  debugLogger.debug(`[workflow] Dispatch ${workflowAgentId}`);

  // In the session's own directory, after a `/cd` into the worktree of a
  // background fix of /autofix-pr: beside it, on either path below.
  //
  // 日本語
  // /autofix-pr のバックグラウンド修正用のワークツリーへ /cd した後は、
  // 下のどちらの経路でも、セッション自身のディレクトリ内で、そのワークツリーの隣に用意します。
  const ownDir = config.getTargetDir?.();
  if (opts.workingDir === undefined && ownDir) {
    await settleBackgroundFix({ within: ownDir });
  }
  if (
    opts.workingDir === undefined &&
    ownDir &&
    backgroundFixHolding(ownDir, getCurrentAgentId())
  ) {
    throw new Error(
      `agent(): a background fix agent of /autofix-pr is working in ${ownDir}; its round goes on when it ends.`,
    );
  }

  // The fast path hands `config` to AgentHeadless untouched, so it has no
  // way to honour a directory rebind — `workingDir` MUST route through the
  // override path or it would be silently dropped and the agent would run in
  // the parent working tree. The same holds for every option that changes
  // what a dispatch does (`effort` needs the agent's own content-generator
  // config, `disallowedTools` the override path's deny union), so the guard is
  // driven by the one list the resume key also projects: an option added there
  // cannot silently take this path.
  //
  // 日本語
  // 簡略経路は config をそのまま AgentHeadless に渡すので、
  // 作業ディレクトリを変更できません。workingDir が指定されたら上書き経路に進まなければ、
  // 指定が無視されて親の作業ツリーで
  // エージェントが実行されます。起動の動作に影響するほかのオプションも同様です。
  // effort にはエージェント専用のコンテンツ生成器の設定が必要で、
  // disallowedTools には上書き経路で拒否リストを統合する処理が必要です。
  // この判定には再開キーの導出と同じオプション一覧を使うため、
  // 一覧に追加されたオプションが無視されたまま簡略経路に進むことはありません。
  if (DISPATCH_AFFECTING_AGENT_OPTS.every((key) => opts[key] === undefined)) {
    const subagent = await AgentHeadless.create(
      agentIdentity.name,
      config,
      {
        systemPrompt: WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
      },
      {},
      // T11 (PR #4732 R1): bound resource ceiling so a single agent() call
      // cannot loop the model indefinitely. Without this, runConfig was {}
      // and the loop guards never tripped — combined with the cancellation
      // bug below, workflows were effectively unkillable.
      //
      // 日本語
      // T11（PR #4732 R1）の対応です。リソースに上限を設け、一回の agent() が
      // モデルを何度も呼び続けないようにします。以前は runConfig が空で、
      // ループの停止条件が働きませんでした。後続のキャンセルの不具合も重なり、
      // ワークフローを実質的に停止できませんでした。
      subagentBounds ?? {
        max_turns: resolveSubagentMaxTurns(),
        max_time_minutes: resolveSubagentMaxTimeMinutes(),
      },
      // T11 (PR #4732 R1): disallow SendMessage / ExitPlanMode to align with
      // upstream Tg8 — closes the back-channel that would let a subagent
      // deliver its answer via user message instead of the script's read.
      //
      // 日本語
      // T11（PR #4732 R1）の対応です。上流の Tg8 に合わせ、SendMessage と ExitPlanMode を禁止します。
      // サブエージェントの答えをスクリプトの戻り値として受け取り、
      // ユーザー向けメッセージの経路に出ないようにします。
      refuseSubagentTools === true
        ? { tools: [], disallowedTools: [] }
        : { tools: ['*'], disallowedTools: WORKFLOW_SUBAGENT_DISALLOWED_TOOLS },
      // P-stall: the stall-watchdog emitter observes reasoning-loop events
      // (round/tool/usage) to detect a hang and abort `attemptSignal`.
      //
      // 日本語
      // 進捗監視のイベント送信元は、推論ループのラウンド、ツール、使用量のイベントを観測し、
      // 停滞を検出して attemptSignal を中止します。
      emitter,
      undefined,
      undefined,
      prompt,
      workflowAgentId,
    );
    // P5 R3 (wenshao #6): wrap `execute()` in try/finally so tokens
    // are reported even when `subagent.execute()` THROWS. R1 #3 moved
    // `reportTokens` before the terminate-mode check but kept it on
    // the line AFTER `await subagent.execute(...)` — so the production
    // ERROR path (AgentHeadless's catch arm re-throws after setting
    // terminateMode=ERROR, see agent-headless.ts:287-294) skipped
    // recording, leaking the dispatch's tokens. `getExecutionSummary()`
    // is valid inside the throw path because AgentHeadless's own
    // outer `finally` finalizes stats before propagating the error.
    //
    // 日本語
    // P5 R3（wenshao #6）の対応です。execute() を try と finally で囲み、
    // subagent.execute() が例外を投げてもトークン数を報告します。
    // R1 #3 では reportTokens を終了モードの検査より前へ移しましたが、
    // await subagent.execute(...) の後に残していました。そのため、
    // AgentHeadless が ERROR を設定してから catch で例外を投げ直す実運用の経路では
    // （agent-headless.ts の 287～294 行目を参照）記録が飛ばされ、
    // その起動で使ったトークンが計上されませんでした。
    // AgentHeadless 自身が例外を伝える前に外側の finally で統計を確定するため、
    // 例外の経路でも getExecutionSummary() を呼べます。
    try {
      // runWithAgentContext is load-bearing for workflow subagents: it
      // establishes the ALS frame that isSubagentLikeExecutionContext() reads,
      // so plan lifecycle tools remain blocked if tool filtering changes.
      //
      // 日本語
      // ワークフローのサブエージェントには runWithAgentContext が必要です。
      // isSubagentLikeExecutionContext() が参照する ALS のコンテキストを設定するため、
      // ツールの絞り込みが変わっても計画モードの開始や終了を扱うツールは禁止されたままです。
      await runWithAgentContext(workflowAgentId, () =>
        subagent.execute(ctx, attemptSignal, {
          enforceTimeLimitDuringRetryWait: true,
        }),
      );
    } finally {
      reportTokens(subagent, opts, onTokens);
    }
    // T10 (PR #4732 R1): runReasoningLoop does NOT throw on abort / turn /
    // time limit — it returns with terminateMode = CANCELLED|MAX_TURNS|
    // TIMEOUT|ERROR and getFinalText() = '' or partial. Without this check,
    // `await agent(...)` would resolve to '' on user cancel and the script
    // would happily loop on empty results.
    //
    // 日本語
    // T10（PR #4732 R1）の対応です。runReasoningLoop は、中止やターン数・時間の上限で
    // 例外を投げず、終了モードを CANCELLED、MAX_TURNS、TIMEOUT、ERROR のいずれかに設定して戻ります。
    // getFinalText() も空か途中のテキストになります。
    // ここで確認しなければ、ユーザーがキャンセルしても await agent(...) は空文字列で成功し、
    // スクリプトは空の結果のままループを続けてしまいます。
    const mode = subagent.getTerminateMode();
    if (mode !== AgentTerminateMode.GOAL) {
      throw terminalDispatchError(workflowAgentId, mode, subagent);
    }
    return toModelVisibleSubagentResult(subagent.getFinalText(), mode);
  }

  return runOverridePath(
    config,
    ctx,
    opts,
    attemptSignal,
    workflowAgentId,
    agentIdentity,
    onTokens,
    emitter,
    subagentBounds,
    refuseSubagentTools,
  );
}

/**
 * P5 R1 (Critical #1 + #3): single token-reporting site used by both the
 * fast-path and override-path dispatch branches. Reads
 * `subagent.getExecutionSummary().outputTokens` and forwards to the
 * caller-supplied `onTokens` callback (no-op when `onTokens` is undefined).
 * Defensive try/catch — a stats-read failure must NOT poison the dispatch
 * result, only skip the budget update.
 *
 * Idempotency: callers must invoke this exactly once per `subagent.execute`
 * call regardless of terminate mode. The same stats are valid for GOAL /
 * CANCELLED / TIMEOUT / MAX_TURNS / ERROR — the field reflects whatever
 * tokens the model actually emitted before the loop terminated.
 *
 * 日本語
 * P5 R1（Critical #1 と #3）の対応です。簡略経路と上書き経路で共通のトークン報告を使います。subagent.getExecutionSummary().outputTokens を読み、呼び出し元の onTokens コールバックへ渡します。onTokens が undefined なら何もしません。統計を読めなかった場合は try と catch で処理し、予算の更新だけを飛ばします。起動の結果は失敗にしません。
 * 呼び出し元は終了モードによらず、一回の subagent.execute につき一度だけ呼びます。GOAL、CANCELLED、TIMEOUT、MAX_TURNS、ERROR のすべてで、ループが終わるまでにモデルが実際に出力したトークン数を同じフィールドから取得できます。
 */
function reportTokens(
  subagent: { getExecutionSummary(): { outputTokens: number } },
  opts: WorkflowAgentOpts,
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
): void {
  if (!onTokens) return;
  try {
    const summary = subagent.getExecutionSummary();
    onTokens(summary.outputTokens, opts);
  } catch (e) {
    debugLogger.warn('onTokens callback threw:', e);
  }
}

/**
 * `opts.effort` as its canonical tier, or `undefined` when omitted. The sandbox
 * already normalizes it; this re-check covers a host caller that dispatches
 * without going through the sandbox.
 *
 * 日本語
 * opts.effort を正式な階層名に変換します。指定がなければ undefined です。通常はサンドボックスが正規化しますが、ホスト側の呼び出し元がサンドボックスを経由せず起動する場合もあるため、ここでも確認します。
 */
function resolveDispatchEffort(raw: unknown): ReasoningEffort | undefined {
  if (raw === undefined) return undefined;
  const tier =
    typeof raw === 'string' ? normalizeReasoningEffort(raw) : undefined;
  if (tier === undefined) {
    throw new Error(
      `agent({effort}): unknown effort tier ${sanitizeForErrorMessage(
        JSON.stringify(raw) ?? String(raw),
      )}. Known tiers are: ${REASONING_EFFORT_TIERS.join(', ')}.`,
    );
  }
  return tier;
}

/**
 * `opts.disallowedTools` as a list (`[]` when omitted), with built-in display
 * names mapped to tool names as the sandbox maps them. Same host-side re-check
 * as {@link resolveDispatchEffort}.
 *
 * 日本語
 * opts.disallowedTools をリストとして取得します。指定がなければ [] です。サンドボックスと同じように、組み込みの表示名は正式なツール名へ変換します。resolveDispatchEffort と同様、ホスト側でも確認します。
 */
function resolveDispatchDenies(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (
    !Array.isArray(raw) ||
    raw.some(
      (name) =>
        typeof name !== 'string' || name.length === 0 || name !== name.trim(),
    )
  ) {
    throw new Error(
      "agent({disallowedTools}): must be an array of non-empty tool-name strings without surrounding whitespace, e.g. ['run_shell_command', 'write_file'].",
    );
  }
  return (raw as string[]).map((name) => resolveBuiltinToolName(name) ?? name);
}

/**
 * `opts.tools` as a de-duplicated list of names, or `undefined` when omitted,
 * with built-in display names mapped to tool names as the sandbox maps them.
 * Same host-side re-check as {@link resolveDispatchDenies}, for a caller that
 * reaches the dispatch without the sandbox.
 *
 * 日本語
 * opts.tools から重複を除いた名前のリストを作ります。未指定なら undefined です。サンドボックスと同じように組み込みの表示名は正式なツール名に変換します。resolveDispatchDenies と同様、サンドボックスを経由しない呼び出し元のためにホスト側でも確認します。
 */
function resolveDispatchAllows(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some(
      (name) =>
        typeof name !== 'string' || name.length === 0 || name !== name.trim(),
    )
  ) {
    throw new Error(
      "agent({tools}): must be a non-empty array of tool-name strings without surrounding whitespace, e.g. ['run_shell_command', 'read_file']. Omit tools to keep every tool.",
    );
  }
  for (const name of raw as string[]) {
    const problem = describeAgentToolAllowEntryProblem(name);
    if (problem !== null) {
      throw new Error(`agent({tools}): ${sanitizeForErrorMessage(problem)}`);
    }
  }
  return [...new Set((raw as string[]).map(canonicalAgentToolName))];
}

/**
 * Override path for `agent({ agentType, model, effort, isolation,
 * disallowedTools })`. Resolves the
 * requested agentType against `SubagentManager`, applies the workflow
 * disallowed-tool floor, threads `opts.model` into `SubagentConfig.model`
 * so provider routing in `buildRuntimeContentGeneratorView` sees the
 * override, optionally provisions a fresh git worktree for
 * `isolation: 'worktree'` (refused for `'remote'` to match upstream's
 * "not available in this build" signal), and always disposes the
 * per-agent registry/hooks in `finally`.
 *
 * Why opts.model goes into `SubagentConfig.model` (not
 * `modelConfigOverrides`): `SubagentManager.buildRuntimeContentGeneratorView`
 * (subagent-manager.ts:945) consults `SubagentConfig.model` to decide
 * whether to build a dedicated ContentGenerator for a different provider
 * — `modelConfigOverrides` would only swap the model name within the
 * existing provider's runtime view.
 *
 * Why disallowed-floor is augmented on `SubagentConfig.disallowedTools`
 * (not via `toolConfigOverride`): augmenting before `convertToRuntimeConfig`
 * lets the manager's `resolveToolNames` normalize all entries together
 * (display name → tool name + MCP pattern preservation). A toolConfigOverride
 * would bypass that normalization and require us to duplicate it here. A
 * per-call `disallowedTools` joins the same union for the same reason.
 *
 * Why `effort` goes into `modelConfigOverrides.reasoningEffort`: the manager
 * builds this agent its own content generator from a copy of the session
 * config and writes the tier onto that copy, limited to the tiers `/effort`
 * offers for the agent's model, so the session's own tier is never touched.
 *
 * Why the worktree-rebound Config is passed as `runtimeContext` (not
 * `toolConfigOverride`): `SubagentManager` derives its subagent context from
 * this worktree profile.
 * The worktree profile's own getter and field rebinds propagate through that
 * derivation, so workspace-bound call sites keep the selected path.
 * `rebuildToolRegistryOnOverride` re-resolves `this.config` through the
 * chain and anchors EditTool / WriteFileTool / ReadFileTool to the
 * worktree's FileReadCache, so the subagent cannot leak writes back into
 * the parent project tree.
 *
 * 日本語
 * agent({ agentType, model, effort, isolation, disallowedTools }) による上書き経路です。SubagentManager で agentType を解決し、ワークフロー共通のツール拒否リストを適用します。buildRuntimeContentGeneratorView のプロバイダー選択が上書きを参照できるよう、opts.model を SubagentConfig.model に渡します。isolation: 'worktree' なら新しい Git ワークツリーを用意できます。'remote' は、上流がこのビルドで利用できないと通知する仕様に合わせて拒否します。エージェント固有のレジストリとフックは finally で必ず破棄します。
 * opts.model を SubagentConfig.model に渡すと、SubagentManager.buildRuntimeContentGeneratorView（subagent-manager.ts の 945 行目）が、別のプロバイダー専用の ContentGenerator の要否を判断できます。modelConfigOverrides では現在のプロバイダーにあるモデル名だけを切り替えます。
 * 共通の拒否は SubagentConfig.disallowedTools に加えます。convertToRuntimeConfig の前に加えると、マネージャーの resolveToolNames が全項目をまとめて正規化できます。表示名は正式名に変換し、MCP のパターンは残します。toolConfigOverride ではその処理を通らず、ここに処理を重複させることになります。同じ理由で呼び出しごとの disallowedTools も同じ集合へ統合します。
 * effort は modelConfigOverrides.reasoningEffort に渡します。マネージャーはセッション設定のコピーからエージェント専用のコンテンツ生成器を構築し、そのモデルで /effort が提供する階層に範囲を絞ってコピーに書きます。セッション自体の階層は変えません。
 * ワークツリーを指定する Config は runtimeContext として渡します。SubagentManager がこのワークツリーのプロファイルからサブエージェントのコンテキストを作るため、ゲッターとフィールドの作業先変更もそのコンテキストに伝わります。rebuildToolRegistryOnOverride は this.config を経路に沿って解決し直し、EditTool、WriteFileTool、ReadFileTool がワークツリー側の FileReadCache を使うようにします。サブエージェントは親プロジェクトに書き込みません。
 */
async function runOverridePath(
  config: Config,
  ctx: ContextState,
  opts: WorkflowAgentOpts,
  signal: AbortSignal | undefined,
  workflowAgentId: string,
  /** The identity the runtime agent runs under — see resolveWorkflowAgentIdentity. （ランタイムがエージェントを実行する識別情報です。resolveWorkflowAgentIdentity を参照してください。） */
  agentIdentity: WorkflowAgentIdentity,
  /**
   * P5: forwarded from createProductionDispatch. The override path
   * builds its own AgentHeadless and runs subagent.execute(); the
   * stats are on the same `core.stats` accessor as the fast path,
   * so the token report site is identical.
   *
   * 日本語
   * P5 で createProductionDispatch から引き継ぐ値です。上書き経路も独自の AgentHeadless を構築して subagent.execute() を実行します。統計は簡略経路と同じ core.stats から取得できるので、同じ箇所でトークンを報告します。
   */
  onTokens?: (outputTokens: number, opts: WorkflowAgentOpts) => void,
  /**
   * P-stall: the per-attempt event emitter with the stall watchdog already
   * attached. The schema path additionally attaches its `structured_output`
   * capture listeners to this SAME emitter (rather than creating its own),
   * so the watchdog and schema capture observe the one subagent's events.
   *
   * 日本語
   * 進捗監視を取り付け済みの、試行ごとのイベント送信元です。スキーマを使う経路は同じ送信元に structured_output を取得するリスナーを加えます。進捗監視とスキーマの結果の収集が、同じサブエージェントのイベントを観測します。
   */
  emitter?: AgentEventEmitter,
  subagentBounds?: WorkflowSubagentBounds,
  refuseSubagentTools?: boolean,
): Promise<WorkflowAgentResult> {
  if (opts.isolation === 'remote') {
    // Error message verbatim from upstream Claude Code 2.1.168 strings.
    // Match for parity so scripts written against either runtime see the
    // same text and can branch on it.
    //
    // 日本語
    // 上流の Claude Code 2.1.168 と同じエラーメッセージです。
    // どちらのランタイム向けに書いたスクリプトでも、
    // 同じ文言を受け取り、同じように分岐できるようにします。
    throw new Error(
      "agent({isolation:'remote'}) is not available in this build.",
    );
  }

  // The dispatch layer already refused a schema that cannot be prepared, but
  // this path is also reached directly. Prepare it again before anything is
  // provisioned, and keep the validator: the structured_output tool below
  // must use it rather than the shared validator, which skips schemas it
  // cannot compile.
  //
  // 日本語
  // 起動の入口では準備できないスキーマをすでに拒否しましたが、
  // この経路が直接呼ばれることもあります。リソースを確保する前に
  // 改めてスキーマを準備し、検証器を保持します。
  // 後続の structured_output ツールはこの検証器を使います。共通の検証器では
  // コンパイルできないスキーマを飛ばすためです。
  let schemaValidate: WorkflowSchemaValidate | undefined;
  if (opts.schema !== undefined) {
    const prepared = prepareWorkflowSchema(opts.schema);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    schemaValidate = prepared.validate;
  }

  const effort = resolveDispatchEffort(opts.effort);
  const requestedDenies = resolveDispatchDenies(opts.disallowedTools);
  const requestedAllows = resolveDispatchAllows(opts.tools);

  const subagentMgr = config.getSubagentManager();
  let baseConfig: SubagentConfig;

  if (opts.agentType !== undefined) {
    // Resolved once per dispatch by resolveWorkflowAgentIdentity — the
    // transcript identity and the runtime config must derive from the same
    // definition, and re-scanning here would be a second uncached disk read.
    //
    // 日本語
    // resolveWorkflowAgentIdentity が起動ごとに一度だけ定義を解決します。
    // 会話記録の識別情報とランタイム設定は同じ定義から得る必要があり、
    // ここで再検索するとキャッシュなしでディスクを二度読むことになります。
    const resolved = agentIdentity.resolvedAgentType;
    if (!resolved) {
      // Error message verbatim from upstream Claude Code 2.1.168 strings:
      // "agent({agentType}): agent type '{name}' not found". Match for
      // user-visible parity so scripts authored against either runtime see
      // the same error text.
      //
      // SECURITY (P3 R2 self-review): sanitize opts.agentType before
      // interpolation. The string is model-authored; an attacker model
      // could embed CRLF / control characters that fragment the error
      // message in logs / display / OTLP traces. Replace control chars
      // with a single space so the error stays single-line.
      //
      // 日本語
      // 上流の Claude Code 2.1.168 と同じエラーメッセージを使います。
      // エラー文は "agent({agentType}): agent type '{name}' not found" です。
      // どちらのランタイム向けに書いたスクリプトでも、
      // 同じエラー文を受け取れるようにします。
      //
      // セキュリティ対策（P3 R2 の自己レビュー）として、opts.agentType を埋め込む前に整形します。
      // モデルが生成する文字列なので、ログ、画面表示、OTLP トレースでは
      // エラーメッセージが分割されないように扱います。
      // 制御文字を空白に置き換え、
      // エラーを一行に収めます。
      const safeAgentType = sanitizeForErrorMessage(opts.agentType);
      throw new Error(
        `agent({agentType}): agent type '${safeAgentType}' not found.`,
      );
    }
    baseConfig = resolved;
  } else {
    // Model-only / isolation-only path: build an ephemeral session-level
    // default that uses the workflow subagent prompt. Going through
    // createAgentHeadless gives us provider routing via
    // buildRuntimeContentGeneratorView and per-agent ToolRegistry cleanup.
    //
    // 日本語
    // model または isolation だけを指定した場合は、ワークフロー用サブエージェントの
    // プロンプトを使う一時的なセッション単位の既定設定を作ります。
    // createAgentHeadless を通すため、buildRuntimeContentGeneratorView が
    // プロバイダーを選び、エージェントごとの ToolRegistry が片付きます。
    baseConfig = {
      name: agentIdentity.name,
      description: 'Default workflow subagent (per-call overrides).',
      systemPrompt: WORKFLOW_SUBAGENT_SYSTEM_PROMPT,
      level: 'session',
      isBuiltin: false,
    };
  }

  // R3 review (wenshao T1 [Critical] + H1): schema mode used to (a)
  // inherit the resolved agentType's `tools` allowlist verbatim — so
  // `structured_output` was present in the per-call ToolRegistry but
  // filtered OUT by prepareTools when the agentType allowlist didn't
  // include it, producing a silent structured-output dead-end with no
  // hint that the tool was invisible; and (b) replace the resolved
  // agentType's systemPrompt outright with WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA,
  // silently dropping the agentType's persona (e.g. Explore's
  // read-only / be-fast instructions). Upstream's contract is to APPEND
  // the StructuredOutput instruction block to the resolved persona, so
  // `agent('review X', {agentType:'code-reviewer', schema:S})` keeps the
  // code-reviewer persona AND knows to call structured_output. Replace
  // only on the ephemeral-default no-agentType path, where the persona
  // IS WORKFLOW_SUBAGENT_SYSTEM_PROMPT and the schema variant is its
  // strict superset (avoids two near-identical prompt blocks).
  //
  // 日本語
  // R3 のレビュー（wenshao T1 [Critical] と H1）です。以前、スキーマモードは
  // 解決した agentType の tools 許可リストをそのまま継承していました。
  // structured_output を呼び出し専用の ToolRegistry に登録しても、
  // agentType の許可リストに含まれなければ prepareTools で除外され、
  // ツールが見えていないと分からないまま、構造化出力を
  // 返せなくなりました。また、解決した agentType の systemPrompt 全体を
  // WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA に置き換えていたため、
  // Explore の読み取り専用や高速に動くための指示など、
  // agentType 固有の指示も通知なしに失われました。
  // 上流の仕様では、解決した役割の指示に StructuredOutput の説明を追記します。
  // たとえば agent('review X', {agentType:'code-reviewer', schema:S}) は
  // code-reviewer の指示を維持したまま、structured_output の呼び出し方も知ることができます。
  // 置き換えるのは agentType がなく、一時的な既定設定を使う場合だけです。
  // その場合の元の指示は WORKFLOW_SUBAGENT_SYSTEM_PROMPT で、
  // スキーマ付きの版がその内容を全て含むため、ほぼ同じ指示を二重に入れずに済みます。
  let schemaSystemPrompt: string | undefined;
  if (opts.schema !== undefined) {
    schemaSystemPrompt =
      opts.agentType !== undefined && baseConfig.systemPrompt
        ? `${baseConfig.systemPrompt}\n\n${WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA}`
        : WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA;
  }
  // Tools allowlist: when schema mode runs over an agentType with a
  // restricted allowlist (no '*'), ensure structured_output is part of
  // the allowed set so prepareTools doesn't filter it out. The case
  // where baseConfig.tools is undefined / empty is already covered by
  // convertToRuntimeConfig defaulting to ['*'], which lets every
  // registered tool through (including the per-call structured_output).
  //
  // 日本語
  // '*' を含まない制限付きの許可リストを持つ agentType でスキーマモードを使う場合は、
  // structured_output を許可に加え、
  // prepareTools が除かないようにします。
  // baseConfig.tools が未定義または空の場合は、
  // convertToRuntimeConfig が既定で ['*'] を指定し、
  // この呼び出し専用の structured_output も含め登録済みツールを全て許可します。
  let schemaTools: string[] | undefined;
  if (
    opts.schema !== undefined &&
    baseConfig.tools &&
    baseConfig.tools.length > 0 &&
    !baseConfig.tools.includes('*') &&
    !baseConfig.tools.includes(ToolNames.STRUCTURED_OUTPUT)
  ) {
    schemaTools = [...baseConfig.tools, ToolNames.STRUCTURED_OUTPUT];
  }

  const augmented: SubagentConfig = {
    ...baseConfig,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(schemaSystemPrompt !== undefined
      ? { systemPrompt: schemaSystemPrompt }
      : {}),
    ...(schemaTools !== undefined ? { tools: schemaTools } : {}),
    disallowedTools: Array.from(
      new Set([
        ...(baseConfig.disallowedTools ?? []),
        ...WORKFLOW_SUBAGENT_DISALLOWED_TOOLS,
        ...requestedDenies,
        // A host refusing this run's tools (the managed workflow child)
        // has every tool-bearing opts refuse at narrow time, by each
        // one's own name — never by a lucky miss in the registry.
        //
        // 日本語
        // この実行にツールを渡さないホスト（管理対象ワークフローの子プロセス）は、
        // ツールを指定するオプションを絞り込みの時点で
        // 個別の名前を示して拒否します。レジストリで偶然見つからないことには頼りません。
        ...(refuseSubagentTools === true ? (requestedAllows ?? []) : []),
      ]),
    ),
  };

  // A deny that matches no tool denies nothing: the agent would keep the tool
  // the script meant to take away while the script believes it narrowed it.
  // Refuse such entries before anything is provisioned. MCP patterns, built-in
  // tools not registered in this session and registered tools all pass.
  //
  // 日本語
  // 一致するツールがない拒否条件では、どのツールも除外できません。
  // スクリプトは利用を制限したつもりでも、エージェントにツールが残ってしまいます。
  // リソースを確保する前に、そのような項目を拒否します。
  // MCP のパターン、セッションに未登録の組み込みツール、登録済みツールは受け付けます。
  if (requestedDenies.length > 0) {
    const unmatched = await subagentMgr.findUnmatchedToolNames(requestedDenies);
    if (unmatched.length > 0) {
      throw new Error(
        `agent({disallowedTools}): ${sanitizeForErrorMessage(
          unmatched.map((name) => JSON.stringify(name)).join(', '),
        )} ${unmatched.length === 1 ? 'matches' : 'match'} no tool. Use a tool name (run_shell_command, write_file, edit), a display name (Shell, WriteFile, Edit), or an MCP pattern (mcp__<server>, mcp__<server>__*, mcp__<server>__<tool>).`,
      );
    }
  }

  // A schema agent answers only through structured_output. Denying that tool,
  // from this call or from the agent type's own definition, leaves it no way
  // to deliver the one result the script accepts, and the run would spend the
  // dispatch before failing as if the agent had ignored the contract. Refuse
  // before anything is provisioned. Built-in names resolve statically, so the
  // display name is caught whether or not the tool is registered here.
  //
  // 日本語
  // スキーマを使うエージェントは structured_output を通じてだけ回答します。
  // 今回の呼び出しやエージェント種別自身の定義でこのツールを拒否すると、
  // スクリプトが受理できる唯一の結果を返す方法がなくなります。
  // 起動枠を消費した後にエージェントが仕様を無視したかのように失敗するので、
  // リソース確保前に拒否します。組み込みの名前は静的に解決するため、
  // このレジストリにツールがなくても表示名で検出できます。
  if (
    opts.schema !== undefined &&
    [...(baseConfig.disallowedTools ?? []), ...requestedDenies].some(
      (name) =>
        (resolveBuiltinToolName(name) ?? name) === ToolNames.STRUCTURED_OUTPUT,
    )
  ) {
    throw new Error(
      'agent({schema, disallowedTools}): schema mode needs the structured_output tool, but disallowedTools deny it (from this call or from the agent type).',
    );
  }

  // agent({tools}) narrows the agent to exact names. Every refusal below is
  // about names alone and comes before anything is provisioned; whether a
  // named tool is available to the agent is left to its declaration filter,
  // as it is for an agent type's own allowlist.
  //
  // 日本語
  // agent({tools}) は完全一致の名前でツールを絞ります。
  // 後続の拒否は名前だけに基づき、リソースを確保する前に行います。
  // ツールが実際に利用できるかは、エージェント種別自身の許可リストと同様、
  // 宣言の絞り込みが判断します。
  if (requestedAllows !== undefined) {
    // An agent type with its own MCP servers gets their tools only in the
    // registry built for the agent, so an mcp__ name cannot be judged against
    // this session's registry; the declaration filter decides it.
    //
    // 日本語
    // 独自の MCP サーバーがあるエージェント種別は、
    // エージェント専用のレジストリが作られた後にだけツールを取得できます。
    // mcp__ の名前をセッションのレジストリで判定できないため、宣言の絞り込みに任せます。
    const agentHasOwnMcpServers =
      baseConfig.mcpServers !== undefined &&
      Object.keys(baseConfig.mcpServers).length > 0;
    const checkMcpNames = !agentHasOwnMcpServers;
    // MCP servers are discovered in the background, and their tools are not
    // in the registry until discovery settles. A name that only the registry
    // can vouch for is judged after that, so a dispatch issued right after the
    // session starts is not refused for a tool about to appear. The wait is
    // bounded by discovery's own timeout; a list of built-in names never waits.
    //
    // 日本語
    // MCP サーバーの検出はバックグラウンドで行うため、
    // 検出の処理が終わるまでツールはレジストリにありません。
    // レジストリでしか確認できない名前はその後で判定し、
    // セッションが始まった直後の起動を、間もなく現れるツールがまだないために拒否しないようにします。
    // 待機時間は検出処理自身が制限します。組み込み名だけのリストでは待ちません。
    if (
      requestedAllows.some(
        (name) =>
          resolveBuiltinToolName(name) === undefined &&
          (checkMcpNames || !name.startsWith('mcp__')),
      )
    ) {
      await config.waitForMcpReady();
    }
    const unmatchedAllows = await subagentMgr.findUnmatchedToolNames(
      requestedAllows,
      { checkMcpNames },
    );
    if (unmatchedAllows.length > 0) {
      throw new Error(
        `agent({tools}): ${sanitizeForErrorMessage(
          listAgentToolNames(unmatchedAllows),
        )} ${unmatchedAllows.length === 1 ? 'names' : 'name'} no tool. Use a tool name (run_shell_command, read_file), a display name (Shell, ReadFile), or an MCP tool's exact name as the model sees it (mcp__<server>__<tool>).`,
      );
    }
    const agentTypeTools =
      baseConfig.tools !== undefined &&
      baseConfig.tools.length > 0 &&
      !baseConfig.tools.includes('*')
        ? baseConfig.tools
        : undefined;
    try {
      augmented.tools = narrowAgentTools({
        requested: requestedAllows,
        requestedNames: await subagentMgr.resolveToolNames(requestedAllows),
        ...(agentTypeTools !== undefined
          ? {
              agentTypeTools,
              agentTypeToolNames:
                await subagentMgr.resolveToolNames(agentTypeTools),
            }
          : {}),
        denies: await subagentMgr.resolveToolNames(
          augmented.disallowedTools ?? [],
        ),
        getMcpIdentity: (name) =>
          config.getToolRegistry().getMcpToolIdentity?.(name),
        schema: opts.schema !== undefined,
      });
    } catch (error) {
      throw new Error(
        sanitizeForErrorMessage(
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  // A host refusing this run's tools hands the manager the runtime tool list
  // itself. The definition-level allowlist cannot carry it: an empty one is
  // the manager's "inherit everything" marker, which convertToRuntimeConfig
  // turns into '*', so a dispatch that names no tools would get this host's
  // whole registry. Only a schema dispatch keeps structured_output, its one
  // way to answer.
  //
  // 日本語
  // この実行にツールを渡さないホストは、実行時のツール一覧そのものをマネージャーへ渡します。
  // 空の許可リストは、定義の設定ではマネージャーに全ツールを継承するよう伝えるため、
  // この制限には使えません。convertToRuntimeConfig が
  // '*' に変換し、ツールを指定していない呼び出しにホストの
  // レジストリ全体を渡してしまいます。スキーマを使う呼び出しだけは、
  // 回答に必要な structured_output を残します。
  const refusedToolConfig: ToolConfig | undefined =
    refuseSubagentTools === true
      ? {
          tools: opts.schema !== undefined ? [ToolNames.STRUCTURED_OUTPUT] : [],
          disallowedTools: [],
        }
      : undefined;

  // Provision worktree BEFORE createAgentHeadless so the derived Config
  // is in place when convertToRuntimeConfig and buildSubagentContextOverride
  // resolve workspace-bound state through the prototype chain.
  //
  // 日本語
  // createAgentHeadless の前にワークツリーを用意し、
  // convertToRuntimeConfig と buildSubagentContextOverride がプロトタイプチェーンを通して
  // ワークスペース単位の状態を解決する時点で、派生 Config が使えるようにします。
  let worktreeIsolation: WorkflowWorktreeIsolation | null = null;
  let effectiveContext: Config = config;
  // Approval-profile cleanup for the derived dispatch contexts below; a
  // no-op unless the dispatch transitions its child-local mode into AUTO.
  //
  // 日本語
  // 後続で作る派生起動コンテキストの承認プロファイルを片付けます。
  // 子の起動自身がモードを AUTO へ切り替えた場合だけ処理が発生します。
  let approvalCleanup: (() => void) | undefined;
  // Same contradiction the sandbox gate names, re-checked here: the sandbox
  // gate reads the raw opts BEFORE the JSON revival, so an enumerable getter
  // can withhold `isolation` during validation and surface it at stringify
  // time. The host sees the revived plain object, so this check is the one
  // that cannot be evaded.
  //
  // 日本語
  // サンドボックスで検査する矛盾を、ホスト側でも再検査します。
  // ホストは JSON から復元した通常のオブジェクトを受け取るので、
  // 実際に使用する値はこの段階で検証します。
  if (opts.isolation !== undefined && opts.workingDir !== undefined) {
    throw new Error(
      'agent({workingDir, isolation}): incompatible options. workingDir ' +
        'pins the agent to a worktree you already own; isolation creates ' +
        'a fresh one and removes it afterwards. Pass one.',
    );
  }
  if (opts.isolation === 'worktree') {
    worktreeIsolation = await provisionWorkflowWorktree(config);
    effectiveContext = deriveWorktreeConfig(config, worktreeIsolation.path, {
      customIgnoreFiles: config.getFileFilteringOptions().customIgnoreFiles,
    });
    // Session-global Session Workflow revision state must not shadow on
    // the dir-scoped wrapper (see
    // installSessionWorkflowRevisionWriteThrough).
    //
    // 日本語
    // セッション全体の Session Workflow のリビジョン状態を
    // ディレクトリ単位のラッパーで上書きしてはいけません。
    // installSessionWorkflowRevisionWriteThrough を参照してください。
    installSessionWorkflowRevisionWriteThrough(effectiveContext, config);
  } else if (opts.workingDir !== undefined) {
    if (
      typeof opts.workingDir !== 'string' ||
      opts.workingDir.trim().length === 0
    ) {
      throw new Error(
        'agent({workingDir}): must be a non-empty string naming an existing git worktree of this repository.',
      );
    }
    // Caller-owned worktree: same rebind, no provisioning and no cleanup.
    // Validated by AgentTool's own `working_dir` resolver so a script-supplied
    // path cannot move the subagent's workspace boundary somewhere the
    // equivalent `agent` tool call would have refused — the directory must be
    // a registered linked worktree of this repository.
    //
    // 日本語
    // 呼び出し元が所有するワークツリーでも作業先の設定は同様です。作成と後片付けは行いません。
    // AgentTool 自身の working_dir の解決処理で検証し、スクリプトが指定したパスは
    // 同じ agent ツール呼び出しでも許可される範囲に限定します。
    // ディレクトリは、このリポジトリに登録された
    // リンク済みのワークツリーである必要があります。
    const resolved = await resolveExternalWorktreeDir(
      config,
      opts.workingDir,
      'workingDir',
    );
    if ('error' in resolved) {
      // JSON.stringify escapes only C0 — sanitize the echo too so DEL / C1
      // (incl. NEL) in the model-authored path cannot fragment the message,
      // the same threat the agentType SECURITY note above names.
      //
      // 日本語
      // JSON.stringify だけでは C0 以外の制御文字が残るため、
      // モデルが指定したパスを表示するときにも整形します。
      // 上の agentType の対策と同様、エラーメッセージを一行に保つためです。
      throw new Error(
        `agent({workingDir: ${sanitizeForErrorMessage(JSON.stringify(opts.workingDir))}}): ${sanitizeForErrorMessage(resolved.error)}`,
      );
    }
    // Not beside a background fix agent of /autofix-pr, as the agent tool
    // refuses too. (Only the top-level session dispatches: no subagent runs
    // a workflow.)
    //
    // 日本語
    // Agent ツールと同様、/autofix-pr のバックグラウンド修正用エージェントの隣には
    // ワークツリーを作りません。起動を扱うのは最上位セッションだけで、
    // サブエージェントはワークフローを実行しません。
    await settleBackgroundFix({ worktree: resolved.path });
    if (backgroundFixAt(resolved.path)) {
      throw new Error(
        `agent({workingDir}): a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
      );
    }
    effectiveContext = deriveWorktreeConfig(config, resolved.path, {
      customIgnoreFiles: config.getFileFilteringOptions().customIgnoreFiles,
    });
    installSessionWorkflowRevisionWriteThrough(effectiveContext, config);
  }

  if (effectiveContext !== config) {
    // Layer an approval profile over the derived dispatch context (as
    // agent.ts does) so approval-mode transitions on it stay child-local
    // instead of hitting the bare-derived-Config guard. Initial mode equals
    // the base mode, so no AUTO strip is acquired and cleanup stays a
    // no-op unless the dispatch itself transitions into AUTO.
    //
    // 日本語
    // agent.ts と同じように、派生した起動コンテキストに承認プロファイルを重ねます。
    // 承認モードの変更を子のみに適用し、
    // 承認プロファイルを持たない派生 Config の保護処理に触れないようにします。
    // 初期モードは基のモードと同じため、AUTO の制限は取得しません。
    // 起動自身が AUTO へ切り替えた場合だけ、後片付けが必要です。
    const approvalHandle = deriveApprovalModeConfig(
      effectiveContext,
      config.getApprovalMode(),
    );
    approvalCleanup = approvalHandle.cleanup;
    effectiveContext = approvalHandle.config;
  }

  // R3 review (wenshao T2/T5 [M1]): named parent-abort listener so the
  // outer finally can remove it. Declared outside the try so it survives
  // into the cleanup block. The previous `{ once: true }` registration
  // only auto-removed when the parent actually aborted; the happy-path
  // schema dispatch — success capture / 3-failure abort fires the CHILD
  // controller, not the parent — left the listener attached. With N
  // schema-mode calls in one workflow the registration accumulated on the
  // per-run signal.
  //
  // 日本語
  // R3 のレビュー（wenshao T2/T5 [M1]）です。親の中止を監視するリスナーを変数に保持し、
  // 外側の finally から解除できるようにします。片付けのブロックから見えるよう try の外で宣言します。
  // 以前の { once: true } による登録は、
  // 親自身が中止された場合だけ自動解除されました。スキーマ付きの通常経路は、
  // 出力の取得に成功するか 3 回失敗すると、
  // 親ではなく子のコントローラーを中止するため、リスナーが残りました。
  // 一回のワークフローでスキーマモードを N 回呼ぶと、
  // 実行ごとのシグナルに登録がたまっていました。
  let onParentAbort: (() => void) | undefined;

  // R3 review (wenshao T0 [Critical]): the outer try MUST start
  // immediately after worktree provision. The earlier layout opened it
  // only after createSchemaConfigOverride / createSchemaModeState /
  // addEventListener — so any throw in those three (e.g. a broken MCP
  // server during the schema override's tool-registry rebuild) orphaned
  // the just-provisioned worktree on disk under .qwen/worktrees/. Move
  // schema setup + signal chaining + emitter creation inside.
  //
  // 日本語
  // R3 のレビュー（wenshao T0 [Critical]）です。外側の try は
  // ワークツリーを用意した直後に始める必要があります。
  // 以前は createSchemaConfigOverride、createSchemaModeState、
  // addEventListener の後からだったので、この三つのどれかで例外が起きると
  // ワークツリーが残りました。スキーマ用のツールレジストリの再構築中に
  // MCP サーバーで失敗すると、.qwen/worktrees/ の作りたてのワークツリーを片付けられません。
  // スキーマの準備、シグナルの連動、イベント送信元の作成を try の内側で行います。
  try {
    // Schema mode: build a per-call Config override with a fresh ToolRegistry
    // containing a fresh SyntheticOutputTool whose params schema IS the
    // user-supplied schema. Each agent({schema}) call gets its own override
    // and its own registry, so concurrent calls under parallel()/pipeline()
    // do not share state.
    //
    // 日本語
    // スキーマモードでは、新しい ToolRegistry を持つ呼び出し専用の Config を作ります。
    // レジストリには、引数のスキーマにユーザー指定のスキーマを使う
    // 新しい SyntheticOutputTool を登録します。各 agent({schema}) は
    // 独自の上書き設定とレジストリを持つので、parallel() や pipeline() の
    // 同時実行で状態を共有しません。
    let schemaState: SchemaModeState | null = null;
    if (schemaValidate !== undefined) {
      effectiveContext = await createSchemaConfigOverride(
        effectiveContext,
        opts.schema as Record<string, unknown>,
        schemaValidate,
      );
      schemaState = createSchemaModeState(schemaValidate);
    }

    // Schema mode chains a child AbortController so the dispatch can stop
    // the subagent after the 3rd failed submission (or as soon as a valid
    // `structured_output` call is captured). Outside the schema path, the
    // caller's signal is passed through unchanged.
    //
    // 日本語
    // スキーマモードでは子の AbortController を連動させます。
    // 三度目の提出失敗の後、または有効な structured_output 呼び出しを
    // 取得した時点でサブエージェントを中止できます。
    // スキーマを使わない場合、呼び出し元のシグナルをそのまま渡します。
    let dispatchSignal: AbortSignal | undefined = signal;
    if (schemaState) {
      const child = new AbortController();
      if (signal) {
        if (signal.aborted) {
          child.abort(signal.reason);
        } else {
          onParentAbort = () => child.abort(signal.reason);
          signal.addEventListener('abort', onParentAbort);
        }
      }
      schemaState.abortController = child;
      dispatchSignal = child.signal;
    }

    // P-stall: use the stall-watchdog emitter the wrapper handed us. The
    // schema path attaches its `structured_output` capture listeners to the
    // SAME emitter so both concerns observe the one subagent's events. When
    // no emitter was passed (legacy / direct callers), fall back to a fresh
    // emitter only in schema mode (the watchdog is then absent, matching the
    // pre-P-stall behaviour for direct override-path callers).
    //
    // 日本語
    // 進捗監視用にラッパーが渡したイベント送信元を使います。
    // スキーマを使う経路では、structured_output を収集するリスナーを
    // 同じ送信元に登録し、両方が同じサブエージェントのイベントを観測します。
    // 従来の呼び出し元や直接の呼び出しで送信元がなければ、
    // スキーマモードの場合だけ新しく作ります。
    // この場合は、進捗監視を追加する前の直接呼び出しと同じく、監視はありません。
    const eventEmitter =
      emitter ?? (schemaState ? new AgentEventEmitter() : undefined);
    if (schemaState && eventEmitter) {
      attachSchemaListeners(eventEmitter, schemaState);
    }

    const { subagent, dispose } = await subagentMgr.createAgentHeadless(
      augmented,
      effectiveContext,
      {
        // Workflow always bounds resource ceiling regardless of agentType's
        // own runConfig / maxTurns — these are workflow-level safety bounds,
        // not subagent-level preferences. P5 will refine via budget.
        //
        // 日本語
        // ワークフローは agentType 自身の runConfig や maxTurns にかかわらず、
        // リソースの上限を設けます。サブエージェント個別の設定ではなく、
        // ワークフロー全体の安全上の上限です。P5 で budget を使う形に調整します。
        runConfigOverrides: subagentBounds ?? {
          max_turns: resolveSubagentMaxTurns(),
          max_time_minutes: resolveSubagentMaxTimeMinutes(),
        },
        ...(effort !== undefined
          ? { modelConfigOverrides: { reasoningEffort: effort } }
          : {}),
        ...(refusedToolConfig !== undefined
          ? { toolConfigOverride: refusedToolConfig }
          : {}),
        eventEmitter,
        taskName: String(ctx.get('task_prompt')),
        subagentId: workflowAgentId,
      },
    );

    try {
      // P5 R1 + R3 (Critical #1 + #3 + wenshao #6): wrap `execute()` in
      // its own try/finally so tokens are reported for every outcome —
      // schema-mode success that returns early (Critical #1), schema-
      // mode / non-schema terminate-mode throws (Critical #3), AND the
      // production ERROR path where AgentHeadless.execute() itself
      // throws (wenshao #6, agent-headless.ts:287-294). Without the
      // inner finally the throw path leaks the dispatch's tokens.
      // `getExecutionSummary()` is valid inside the throw path because
      // AgentHeadless's own outer `finally` finalizes stats before
      // propagating.
      //
      // 日本語
      // P5 R1 と R3（Critical #1、#3、wenshao #6）の対応です。
      // execute() を専用の try と finally で囲み、どの終了経路でもトークン数を報告します。
      // スキーマモードで成功して先に戻る場合（Critical #1）、
      // スキーマモードかどうかを問わず終了モードにより例外を投げる場合（Critical #3）、
      // 実運用で AgentHeadless.execute() 自身が ERROR の経路で
      // 投げる場合（wenshao #6、agent-headless.ts の 287～294 行目）が対象です。
      // 内側の finally がなければ、例外の経路で起動の使用量が記録されません。
      // 例外経路でも getExecutionSummary() を呼べます。
      // AgentHeadless 自身が外側の finally で統計を確定してから
      // 例外を外へ伝えるためです。
      try {
        // runWithAgentContext is load-bearing for workflow subagents: it
        // establishes the ALS frame that isSubagentLikeExecutionContext() reads,
        // so plan lifecycle tools remain blocked if tool filtering changes.
        //
        // 日本語
        // ワークフローのサブエージェントには runWithAgentContext が必要です。
        // isSubagentLikeExecutionContext() が参照する ALS のコンテキストを設定するため、
        // ツールの絞り込みが変わっても計画モードの開始や終了を扱うツールは禁止されたままです。
        await runWithAgentContext(workflowAgentId, () =>
          subagent.execute(ctx, dispatchSignal, {
            enforceTimeLimitDuringRetryWait: true,
          }),
        );
      } finally {
        reportTokens(subagent, opts, onTokens);
      }

      if (schemaState) {
        if (schemaState.result !== null) {
          // structured_output captured. Worktree cleanup runs here so the
          // happy path doesn't leak a worktree; the preserved info is
          // operator-visible via debugLogger only — appending a suffix to
          // a structured object would mean either rewrapping the schema
          // (changes the contract the script sees) or stringifying
          // (defeats the structured payload).
          //
          // 日本語
          // structured_output を取得しました。成功時にワークツリーを放置しないよう、
          // ここで片付けます。ワークツリーを残したときの情報は、
          // 運用者向けに debugLogger だけで伝えます。
          // 構造化オブジェクトに末尾の文言を加えるには、スクリプトから見えるスキーマを
          // 包み直すか、データを文字列化することになり、
          // どちらも構造化した戻り値の仕様を保てません。
          if (worktreeIsolation) {
            const isolation = worktreeIsolation;
            worktreeIsolation = null;
            const preserved = await cleanupWorkflowWorktree(isolation);
            if (preserved) {
              debugLogger.info(
                `[Workflow] Schema-mode subagent preserved worktree at ` +
                  `${preserved.path ?? '(directory removed)'} on branch ` +
                  `${preserved.branch}. The structured payload is returned ` +
                  `verbatim; recover the work from the preserved path / branch.`,
              );
            }
          }
          return schemaState.result as object;
        }
        // No structured_output captured. Caller-side abort takes priority
        // over the schema terminal error so the workflow-level cancellation
        // path is honoured instead of looking like a content failure.
        //
        // 日本語
        // structured_output は取得できませんでした。呼び出し元からの中止があれば
        // スキーマ検証の最終エラーより優先し、ワークフロー全体の
        // キャンセルとして扱います。出力内容の失敗には見せません。
        if (signal?.aborted) {
          throw new DOMException('Workflow aborted.', 'AbortError');
        }
        // R3 review (wenshao M2): the schema path used to throw its
        // structured-output terminal for EVERY non-result outcome —
        // including TIMEOUT (10 min cap), MAX_TURNS (50 cap), and ERROR
        // (model client crash). Those aren't content failures; they're the
        // same terminate-mode outcomes the non-schema branch below already
        // distinguishes. Match that shape here BEFORE attributing the
        // failure to schema.
        //
        // 日本語
        // R3 のレビュー（wenshao M2）です。以前のスキーマ経路は、結果が得られなければ
        // 全て構造化出力の最終エラーとして投げました。
        // TIMEOUT（上限 10 分）、MAX_TURNS（上限 50）、ERROR
        // （モデルを呼ぶクライアントの障害）も含まれていました。
        // これらは出力内容とは関係なく、後続のスキーマを使わない経路が
        // 区別している終了モードと同じです。スキーマに原因があると判断する前に、
        // ここでも同じ終了モードを識別します。
        const mode = subagent.getTerminateMode();
        if (
          mode !== AgentTerminateMode.GOAL &&
          mode !== AgentTerminateMode.CANCELLED
        ) {
          throw terminalDispatchError(workflowAgentId, mode, subagent);
        }
        // The dispatch aborts via schemaState.abortController on the
        // 3rd failed submission AND on success capture. The success path
        // returns above, so reaching here means the model ended without a
        // valid result after 0, 1 or 2 failed submissions, or the 3rd
        // failed submission stopped it. Nothing between submissions nudges
        // the model, so the message reports only what it submitted.
        //
        // All are the agent's own content failure, not the run's: it
        // answered, just not under the contract. The script sees `null` for
        // that slot and decides what a missing structured result means.
        //
        // 日本語
        // 起動は三度目の提出失敗時と、結果を正常に取得したときに
        // schemaState.abortController で中止します。
        // 成功時は上で戻るので、ここに来るのは有効な結果がなく終了した場合です。
        // 提出失敗が 0～2 回で終わったか、
        // 三度目の失敗で停止しました。提出と提出の間にモデルへ追加で要求しないため、
        // メッセージに含めるのは提出した内容に関する結果だけです。
        //
        // いずれもエージェントが仕様に沿う回答を返せなかった結果で、
        // 実行全体の失敗ではありません。スクリプトにはその枠の結果を null として返し、
        // 構造化結果がない場合の扱いはスクリプトが決めます。
        throw new WorkflowAgentFailedError(
          describeMissingStructuredOutput(schemaState),
          'no_structured_output',
        );
      }

      // Non-schema mode.
      //
      // 日本語
      // スキーマを使わないモードです。
      const mode = subagent.getTerminateMode();
      if (mode !== AgentTerminateMode.GOAL) {
        throw terminalDispatchError(workflowAgentId, mode, subagent);
      }
      let finalText: WorkflowAgentResult = toModelVisibleSubagentResult(
        subagent.getFinalText(),
        mode,
      );
      // P5 R1: token reporting moved up to the single site after
      // `subagent.execute()` returns — see the `reportTokens(...)` call
      // above the schema/non-schema branching.
      // Cleanup worktree on the success path while we still have the
      // isolation handle. The preserved suffix (if any) is appended to
      // the final text so the script can see it. The outer finally below
      // only fires the fallback cleanup if THIS branch threw.
      //
      // 日本語
      // P5 R1 の対応です。トークン報告を subagent.execute() の後の
      // 一か所へ移しました。
      // スキーマで分岐する前の reportTokens(...) の呼び出しを参照してください。
      // 隔離用のハンドルがまだあるうちに、成功の経路でワークツリーを片付けます。
      // ワークツリーを残した場合は、その旨を最終テキストの末尾に加え、
      // スクリプトが読めるようにします。後続の外側の finally は、
      // この分岐が例外になった場合だけ、代わりに片付けます。
      if (worktreeIsolation) {
        const isolation = worktreeIsolation;
        worktreeIsolation = null;
        const preserved = await cleanupWorkflowWorktree(isolation);
        if (preserved && typeof finalText === 'string') {
          finalText = appendWorktreePreservedSuffix(finalText, preserved);
        }
      }
      return finalText;
    } finally {
      // dispose() unregisters per-agent hooks and stops the per-agent
      // ToolRegistry (including any per-agent MCP processes spawned by
      // mcpServers override). Must run in finally; a leaked registry means
      // stdio handles to spawned MCP processes leak past the dispatch.
      //
      // 日本語
      // dispose() はエージェントごとのフックの登録を解除し、
      // 専用の ToolRegistry を停止します。mcpServers の上書きで
      // 起動した MCP プロセスも対象です。finally で実行しないと、
      // MCP プロセスの標準入出力ハンドルが起動終了後も残ります。
      await dispose();
    }
  } finally {
    // R3 review (wenshao T2/T5 [M1]): always remove the parent-abort
    // listener if we registered one. Happens regardless of how the
    // dispatch ended — success capture, 3-failure abort, exception in
    // schema setup, exception in execute — so a workflow with many
    // schema-mode calls does not accumulate per-call listeners (and
    // per-call AbortController closures) on the long-lived per-run
    // parent signal.
    //
    // 日本語
    // R3 のレビュー（wenshao T2/T5 [M1]）です。親の中止を監視するリスナーを
    // 登録した場合は必ず解除します。結果の取得に成功した場合、
    // 三度の失敗で中止した場合、スキーマの準備や
    // execute で例外が出た場合のどれでも解除します。
    // スキーマモードを何度も実行しても、一回限りのリスナーや
    // AbortController を参照するクロージャーが、
    // 実行全体で使う親のシグナルにたまらなくなります。
    if (onParentAbort && signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
    // Release the dispatch context's approval profile (no-op unless it
    // acquired an AUTO override during the run).
    //
    // 日本語
    // 起動コンテキストの承認プロファイルを解放します。
    // 実行中に AUTO への上書きを取得した場合だけ解放が発生します。
    approvalCleanup?.();
    // Outer fallback cleanup: fires only when worktree was provisioned
    // but the success-path cleanup didn't run (createAgentHeadless threw,
    // or execute threw, or the terminateMode check threw, or — after the
    // R3 T0 fix — schema setup / signal chaining threw). Swallow errors
    // here — the original exception (already in flight) is more important
    // than a cleanup failure, but we still log so operators can find the
    // orphaned worktree.
    //
    // 日本語
    // 外側での予備の後片付けです。ワークツリーを作成したものの、
    // 成功時の片付けを通らなかった場合にだけ行います。
    // createAgentHeadless や execute、終了モードの検査で例外になった場合や、
    // R3 T0 の修正後はスキーマの準備やシグナルの連動で例外になった場合も該当します。
    // この時点ですでに元の例外を伝えているため、
    // 後片付けのエラーは投げ直しません。運用者が
    // 残ったワークツリーを見つけられるよう、ログには記録します。
    if (worktreeIsolation) {
      try {
        await cleanupWorkflowWorktree(worktreeIsolation);
      } catch (error) {
        debugLogger.warn(
          `Workflow worktree cleanup in fallback finally failed for ` +
            `${worktreeIsolation.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

/**
 * Result of a worktree-isolation cleanup: nothing when the worktree was
 * cleanly removed (no changes and no unmerged commits), or the path /
 * branch that was preserved on disk so the script (or user) can recover
 * the work. `path` is omitted when the worktree directory itself was
 * removed but the branch could not be safely deleted (the work is on the
 * branch, not at a filesystem path).
 *
 * 日本語
 * ワークツリーによる隔離を片付けた結果です。変更も未マージのコミットもなく削除した場合は何も返しません。作業を残した場合はスクリプトやユーザーが復元できるパスやブランチを返します。ディレクトリを削除できてもブランチを安全に削除できなかった場合、作業はブランチにあるため path を省略します。
 */
interface WorktreePreservedInfo {
  path?: string;
  branch: string;
}

/**
 * In-flight handle for one `agent({isolation:'worktree'})` provision —
 * passed from `provisionWorkflowWorktree` to `cleanupWorkflowWorktree`
 * (plus the outer-finally fallback) so cleanup can address the right
 * worktree without re-discovering it from the filesystem.
 *
 *  - `slug` — the ephemeral `agent-<7hex>` name; used as the
 *    `removeUserWorktree` argument AND as the input to
 *    `hasUnmergedWorktreeCommits` (which resolves the slug to its
 *    branch name internally).
 *  - `path` — absolute worktree directory under
 *    `<projectRoot>/.qwen/worktrees/`; the subagent's rebound cwd.
 *  - `branch` — the branch created for this worktree
 *    (`worktree-<slug>`); appears verbatim in the user-facing preserved
 *    suffix.
 *  - `repoRoot` — the parent project root; the cleanup helper builds a
 *    fresh `GitWorktreeService` anchored here so the worktree-side
 *    git invocations target the right repo.
 *
 * 日本語
 * agent({isolation:'worktree'}) で一つのワークツリーを用意する際のハンドルです。provisionWorkflowWorktree から cleanupWorkflowWorktree に渡し、外側の finally の予備処理でも使います。ファイルシステムを再検索せず、正しいワークツリーを片付けられます。
 * slug は一時名 agent-<7hex> です。removeUserWorktree の引数として、また内部でワークツリーのブランチ名を解決する hasUnmergedWorktreeCommits の入力として使います。
 * path は <projectRoot>/.qwen/worktrees/ 以下の絶対パスです。サブエージェントの作業ディレクトリになります。
 * branch はワークツリー用に作成したブランチ（worktree-<slug>）です。作業を残した場合はユーザー向けの末尾文言に名前をそのまま表示します。
 * repoRoot は親プロジェクトのルートです。後片付けではここを基に新しい GitWorktreeService を構築し、正しいリポジトリに対して Git を呼び出します。
 */
interface WorkflowWorktreeIsolation {
  slug: string;
  path: string;
  branch: string;
  repoRoot: string;
  worktreeRoot: string;
}

/**
 * Provision an isolation worktree for one `agent({isolation:'worktree'})`
 * call. Mirrors the AgentTool provision path (agent.ts:1849-1963) with
 * the same fail-closed dirty-parent refuse: if the parent working tree
 * has uncommitted changes, `git worktree add` would silently check out
 * the parent's HEAD without those edits and the subagent would see a
 * stale tree. Forcing the user to commit / stash matches AgentTool's
 * UX so model authors can rely on consistent behavior across both call
 * sites.
 *
 * 日本語
 * agent({isolation:'worktree'}) 一回分の隔離用ワークツリーを用意します。AgentTool の作成処理（agent.ts の 1849～1963 行目）と同様、親のワークツリーに未コミットの変更があれば拒否します。この状態で git worktree add を実行すると、親の HEAD だけがチェックアウトされ変更が含まれず、サブエージェントは古いツリーを参照するためです。ユーザーにコミットかスタッシュを求める動作を AgentTool とそろえ、どちらから呼んでも同じ挙動になるようにします。
 */
async function provisionWorkflowWorktree(
  config: Config,
): Promise<WorkflowWorktreeIsolation> {
  const cwd = config.getTargetDir();
  const worktreeRoot = parseWorktreeRoot(config.getWorktreeRoot?.()).normalized;
  if (isPathInsideWorktreeRoot(cwd, DEFAULT_WORKTREE_ROOT)) {
    throw new Error(
      `agent({isolation:'worktree'}): parent is already inside a worktree ` +
        `(${cwd}). Nested isolation worktrees are not supported — the ` +
        `subagent's inherited paths would still reference the outer worktree.`,
    );
  }
  const probe = new GitWorktreeService(cwd, { worktreeRoot });
  const gitCheck = await probe.checkGitAvailable();
  if (!gitCheck.available) {
    throw new Error(
      `agent({isolation:'worktree'}): ${gitCheck.error ?? 'git is not available'}.`,
    );
  }
  if (!(await probe.isGitRepository())) {
    throw new Error(
      `agent({isolation:'worktree'}): ${cwd} is not a git repository.`,
    );
  }
  const projectRoot = (await probe.getRepoTopLevel()) ?? cwd;
  if (
    (await probe.isLinkedWorktree?.()) ||
    isPathInsideWorktreeRoot(cwd, worktreeRoot, projectRoot)
  ) {
    throw new Error(
      `agent({isolation:'worktree'}): parent is already inside a worktree ` +
        `(${cwd}). Nested isolation worktrees are not supported — the ` +
        `subagent's inherited paths would still reference the outer worktree.`,
    );
  }
  const wtService =
    projectRoot === cwd
      ? probe
      : new GitWorktreeService(projectRoot, { worktreeRoot });

  let parentDirty = false;
  try {
    parentDirty = await wtService.hasWorktreeChanges(projectRoot);
  } catch (error) {
    debugLogger.warn(
      `[Workflow] hasWorktreeChanges failed at ${projectRoot}: ${error}`,
    );
    parentDirty = true;
  }
  if (parentDirty) {
    throw new Error(
      `agent({isolation:'worktree'}): parent working tree at ${projectRoot} ` +
        `has uncommitted changes that would not propagate into the isolated ` +
        `worktree. The subagent would see the prior HEAD instead of the ` +
        `current state. Commit or stash the changes, then re-run.`,
    );
  }

  const slug = generateAgentWorktreeSlug();
  let parentBranch: string | undefined;
  try {
    parentBranch = await wtService.getCurrentBranch();
  } catch (error) {
    debugLogger.warn(
      `[Workflow] getCurrentBranch failed at ${projectRoot}: ${error}`,
    );
  }
  const created = await wtService.createUserWorktree(slug, parentBranch, {
    symlinkDirectories: config.getWorktreeSymlinkDirectories(),
  });
  if (!created.success || !created.worktree) {
    throw new Error(
      `agent({isolation:'worktree'}): failed to create worktree: ` +
        `${created.error ?? 'unknown error'}.`,
    );
  }
  try {
    await writeWorktreeSessionMarker(
      created.worktree.path,
      config.getSessionId(),
    );
  } catch (error) {
    debugLogger.warn(
      `[Workflow] failed to write session marker at ${created.worktree.path}: ${error}`,
    );
  }
  return {
    slug,
    path: created.worktree.path,
    branch: created.worktree.branch,
    repoRoot: projectRoot,
    worktreeRoot,
  };
}

/**
 * Decide whether the isolation worktree carries work worth preserving:
 * uncommitted edits OR commits that the parent's history does not yet
 * cover. If either check fails-closed, preserve — the cost of preserving
 * spuriously is a stale worktree on disk that the next session-startup
 * sweep cleans up; the cost of removing spuriously is the user's work.
 *
 * Both checks run concurrently because they have no data dependency and
 * each spawns its own `git` invocation. Mirrors AgentTool's
 * `cleanupWorktreeIsolation` (agent.ts:1607-1698).
 *
 * 日本語
 * 隔離用のワークツリーに、未コミットの変更か親の履歴にまだないコミットが残っていないか調べます。いずれかの検査が安全側の判定で削除を拒否した場合は温存します。余分に残した場合は次回のセッション起動時に古いワークツリーを片付けられますが、誤って削除すればユーザーの作業が失われます。
 * 二つの検査は互いの結果に依存せず、個別に git を起動するため並行に実行します。AgentTool の cleanupWorktreeIsolation（agent.ts の 1607～1698 行目）と同様です。
 */
async function cleanupWorkflowWorktree(
  isolation: WorkflowWorktreeIsolation,
): Promise<WorktreePreservedInfo | null> {
  const wtService = new GitWorktreeService(isolation.repoRoot, {
    worktreeRoot: isolation.worktreeRoot,
  });
  const [hasChanges, hasUnmerged] = await Promise.all([
    wtService.hasWorktreeChanges(isolation.path).catch((error) => {
      debugLogger.warn(
        `[Workflow] hasWorktreeChanges failed for ${isolation.path}: ${error}`,
      );
      return true;
    }),
    wtService.hasUnmergedWorktreeCommits(isolation.slug).catch((error) => {
      debugLogger.warn(
        `[Workflow] hasUnmergedWorktreeCommits failed for ${isolation.slug}: ${error}`,
      );
      return true;
    }),
  ]);
  if (hasChanges || hasUnmerged) {
    debugLogger.info(
      `[Workflow] Preserving isolation worktree ${isolation.path} ` +
        `(branch ${isolation.branch}, hasChanges=${hasChanges}, hasUnmerged=${hasUnmerged})`,
    );
    return { path: isolation.path, branch: isolation.branch };
  }
  try {
    const result = await wtService.removeUserWorktree(isolation.slug, {
      deleteBranch: true,
      // Isolation worktrees are created named, so the slug ref is theirs
      // even if the agent switched branches.
      //
      // 日本語
      // 隔離用ワークツリーは名前付きで作成するため、
      // エージェントがブランチを切り替えても slug の参照は元のワークツリーに属します。
      branchOwned: true,
    });
    if (!result.success) {
      debugLogger.warn(
        `[Workflow] Failed to remove ephemeral worktree ${isolation.path}: ${result.error}`,
      );
      return { path: isolation.path, branch: isolation.branch };
    }
    if (result.branchPreserved || result.keptBranch) {
      // Directory removed, but a branch survived (a safe `git branch -d`
      // refused, or the checkout's own branch). Surface the branch only;
      // the directory is already gone, so reporting a preservedPath here
      // would point the script at a missing location.
      //
      // 日本語
      // ディレクトリを削除した後も、安全な git branch -d が拒否されたり、
      // チェックアウト先のブランチが残ったりする場合があります。この場合はブランチだけを返します。
      // ディレクトリはすでにないので、ここで preservedPath を返すと
      // スクリプトに存在しないパスを渡すことになります。
      const kept = result.keptBranch ?? isolation.branch;
      debugLogger.warn(
        `[Workflow] Removed worktree directory ${isolation.path} but kept ` +
          `branch ${kept}`,
      );
      return { branch: kept };
    }
  } catch (error) {
    debugLogger.warn(
      `[Workflow] Failed to remove ephemeral worktree ${isolation.path}: ${error}`,
    );
    return { path: isolation.path, branch: isolation.branch };
  }
  return null;
}

/**
 * Append a single-line suffix to the subagent's final text describing the
 * preserved worktree, so the calling script (and the user reading the
 * workflow result) can find and review the work. The suffix is appended
 * to the existing string return contract — P3 does not widen
 * `WorkflowAgentResult` for this; T4 will widen for the `schema` mode and
 * the suffix is preserved as the fallback shape.
 *
 * 日本語
 * 残したワークツリーを説明する一行をサブエージェントの最終テキストに加え、呼び出し元のスクリプトや結果を読むユーザーが作業を見つけて確認できるようにします。既存の文字列の戻り値に追記するので、P3 では WorkflowAgentResult の型を広げません。T4 でスキーマモードに対応する際も、文字列ではこの形式を残します。
 */
function appendWorktreePreservedSuffix(
  finalText: string,
  preserved: WorktreePreservedInfo,
): string {
  // Wording mirrors AgentTool's formatWorktreeSuffix (agent.ts:1700-1719)
  // verbatim so a user who has seen both tools' worktree-preserved messages
  // sees one consistent shape. AgentTool's version includes the
  // `git worktree add <path> <branch>` recovery hint for the
  // directory-removed-but-branch-preserved race; the Workflow path hits the
  // same race (cleanupWorkflowWorktree's result.branchPreserved branch) so
  // it gets the same hint.
  //
  // 日本語
  // 文言は AgentTool の formatWorktreeSuffix（agent.ts の 1700～1719 行目）と
  // 同じものを使います。両ツールのワークツリー保持メッセージが
  // 一貫した形式で表示されます。
  // AgentTool は、ディレクトリを削除してもブランチが残った場合に
  // git worktree add <path> <branch> で復元する手順を添えます。
  // ワークフローでも cleanupWorkflowWorktree の result.branchPreserved の分岐で
  // 同じ状況になるため、同じ手順を案内します。
  const sep = finalText.endsWith('\n') ? '\n' : '\n\n';
  if (preserved.path) {
    return `${finalText}${sep}[worktree preserved: ${preserved.path} (branch ${preserved.branch})]`;
  }
  return (
    `${finalText}${sep}[worktree directory removed; branch ${preserved.branch} ` +
    `preserved — recover with \`git worktree add <path> ${preserved.branch}\`]`
  );
}

/**
 * Failed `structured_output` submissions after which the dispatch stops the
 * subagent. A submission can fail validation or any other gate the tool call
 * passes through, so the count is of failed submissions, not of schema
 * validation failures.
 *
 * 日本語
 * structured_output の提出がこの回数失敗したら、起動処理はサブエージェントを停止します。検証やツールの呼び出しが通るほかの判定でも失敗し得るため、数えるのは提出全体の失敗であり、スキーマ検証の失敗だけではありません。
 */
const MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS = 3;
const MAX_STRUCTURED_OUTPUT_ERROR_LENGTH = 500;

/**
 * Per-call schema-mode state. The dispatch listens to TOOL_CALL/TOOL_RESULT
 * events from the subagent and updates this object: failed
 * `structured_output` submissions increment `attempts` and record their
 * error (the dispatch aborts after the third), and a successful call
 * captures the validated args as `result` and aborts the dispatch so the
 * subagent stops generating additional tokens.
 *
 * Per-element isolation: each agent({schema}) call gets its own
 * SchemaModeState. Concurrent calls under parallel()/pipeline() do not
 * share counters, errors or results.
 *
 * 日本語
 * 呼び出しごとのスキーマモードの状態です。起動処理はサブエージェントの TOOL_CALL と TOOL_RESULT を購読し、このオブジェクトを更新します。structured_output の提出が失敗したら attempts を増やしてエラーを記録し、三回目で起動を中止します。成功したら検証済みの引数を result に保持し、サブエージェントが追加のトークンを生成しないよう起動を中止します。
 * agent({schema}) ごとに独自の SchemaModeState を持ちます。parallel() や pipeline() で並行に呼び出しても、カウンター、エラー、結果を共有しません。
 */
interface SchemaModeState {
  result: unknown | null;
  attempts: number;
  /** The most recent failed submission's error, when one carried an error. （直近の失敗した提出がエラーを返した場合の、そのエラーです。） */
  lastError: string | undefined;
  /** Which submission (1-based) `lastError` came from. （lastError がどの提出で発生したかを、1 から数えた番号で表します。） */
  lastErrorAttempt: number;
  pendingArgs: Map<string, Record<string, unknown>>;
  abortController: AbortController;
  /** This call's own validator; the captured result is what it accepted. （この呼び出し専用の検証器です。取得する結果は、検証器が受理した値です。） */
  validate: WorkflowSchemaValidate;
}

function createSchemaModeState(
  validate: WorkflowSchemaValidate,
): SchemaModeState {
  return {
    result: null,
    attempts: 0,
    lastError: undefined,
    lastErrorAttempt: 0,
    pendingArgs: new Map(),
    abortController: new AbortController(),
    validate,
  };
}

function recordFailedSubmission(
  state: SchemaModeState,
  error: string | undefined,
): void {
  state.attempts += 1;
  if (typeof error === 'string' && error.trim().length > 0) {
    const clean = sanitizeForErrorMessage(error).trim();
    state.lastError =
      clean.length > MAX_STRUCTURED_OUTPUT_ERROR_LENGTH
        ? `${clean.slice(0, MAX_STRUCTURED_OUTPUT_ERROR_LENGTH)}…`
        : clean;
    state.lastErrorAttempt = state.attempts;
  }
  if (
    state.attempts >= MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS &&
    state.result === null
  ) {
    state.abortController.abort();
  }
}

/**
 * The terminal message for a schema dispatch that ended without a valid
 * result. It states how many submissions failed and the last error one of
 * them carried, and claims nothing the dispatch did not do.
 *
 * 日本語
 * 有効な結果を得ずに終了した、スキーマ付きの起動の最終メッセージです。提出の失敗回数と、いずれかが報告した最後のエラーを表示します。実際に起動が行っていないことまでは主張しません。
 */
function describeMissingStructuredOutput(state: SchemaModeState): string {
  const attempts = state.attempts;
  if (attempts === 0) {
    return (
      'subagent completed without calling structured_output ' +
      '(no validation attempt — model produced plain-text content).'
    );
  }
  const submissions = `${attempts} failed structured_output submission${attempts === 1 ? '' : 's'}`;
  const head =
    attempts >= MAX_FAILED_STRUCTURED_OUTPUT_SUBMISSIONS
      ? `subagent stopped after ${submissions} without a valid result.`
      : `subagent completed after ${submissions} without a valid result.`;
  if (state.lastError === undefined) {
    return `${head} The failed submissions reported no error detail.`;
  }
  if (state.lastErrorAttempt === attempts) {
    return `${head} Last error: ${state.lastError}`;
  }
  return (
    `${head} Submission ${attempts} reported no error detail; the last ` +
    `error (submission ${state.lastErrorAttempt}): ${state.lastError}`
  );
}

/**
 * Build an AgentEventEmitter that observes `structured_output` tool calls
 * for one subagent. The emitter is single-purpose: it only updates the
 * provided schema state, and ignores every other event type.
 *
 * Why TOOL_CALL captures `args` and TOOL_RESULT decides success: the
 * TOOL_RESULT event in agent-core carries `success` and `error` but not the
 * original arguments, so we snapshot args at TOOL_CALL time keyed by
 * `callId` and look them up when TOOL_RESULT fires. The scheduler validated
 * (and may have coerced) its own clone of those args, so a successful call's
 * args are validated again here, on a copy, with this call's validator: the
 * captured result is the object the validator accepted. A success with no
 * paired call, or whose args do not pass, counts as a failed submission.
 *
 * Abort semantics:
 *   - On successful capture: abort the dispatch signal so the subagent
 *     loop stops emitting tokens. `SyntheticOutputTool.execute()` already
 *     instructs the model to stop, but abort makes termination
 *     deterministic.
 *   - On the third failed submission: abort the dispatch signal so the
 *     subagent stops retrying. The post-execute check in `runOverridePath`
 *     then throws a terminal naming the count and the last error.
 *   - Caller abort: outer code in `runOverridePath` forwards the caller's
 *     signal into this state's controller, so a caller cancellation
 *     propagates straight to the subagent.
 *
 * 日本語
 * 一つのサブエージェントの structured_output 呼び出しを観測する AgentEventEmitter を構築します。指定されたスキーマの状態だけを更新し、その他の種類のイベントは無視します。
 * agent-core の TOOL_RESULT には success と error はありますが、元の引数はありません。そこで TOOL_CALL 時に args のスナップショットを callId で保持し、TOOL_RESULT 時に読み戻します。スケジューラーは自分で複製した引数を検証し、場合によって型を変換します。ここでは成功時の引数を再度コピーし、この呼び出しの検証器で検証して、受理したオブジェクトを結果として保持します。対応する呼び出しがない成功や、引数が検証を通らない成功は提出の失敗と数えます。
 * 取得に成功したら起動のシグナルを中止し、サブエージェントのループがトークン生成を止めるようにします。SyntheticOutputTool.execute() もモデルに停止を求めますが、シグナルによって確実に終了します。
 * 三度目の提出失敗時も起動を中止してサブエージェントの再試行を止めます。その後、runOverridePath の execute 後の検査が、回数と最後のエラーを示す例外を投げます。
 * 呼び出し元の中止は、runOverridePath の外側の処理がこの状態のコントローラーへ伝え、サブエージェントへ届きます。
 */
function attachSchemaListeners(
  emitter: AgentEventEmitter,
  state: SchemaModeState,
): void {
  const targetTool = ToolNames.STRUCTURED_OUTPUT;
  emitter.on(AgentEventType.TOOL_CALL, (evt: AgentToolCallEvent) => {
    if (evt.name !== targetTool) return;
    // Args are the candidate structured payload. They're stashed pending
    // the matching TOOL_RESULT, then either promoted to `result` (success)
    // or discarded (failure).
    //
    // 日本語
    // 引数は構造化データの候補です。対応する TOOL_RESULT が届くまで保持し、
    // 成功したら result として採用し、
    // 失敗したら破棄します。
    state.pendingArgs.set(evt.callId, evt.args);
  });
  emitter.on(AgentEventType.TOOL_RESULT, (evt: AgentToolResultEvent) => {
    if (evt.name !== targetTool) return;
    const args = state.pendingArgs.get(evt.callId);
    state.pendingArgs.delete(evt.callId);
    if (state.result !== null) return;
    if (!evt.success) {
      recordFailedSubmission(state, evt.error);
      return;
    }
    if (args === undefined) {
      recordFailedSubmission(
        state,
        'structured_output reported success for a call whose arguments were not observed.',
      );
      return;
    }
    const checked = validateStructuredResult(args, state.validate);
    if ('error' in checked) {
      recordFailedSubmission(
        state,
        `structured_output arguments did not pass validation: ${checked.error}`,
      );
      return;
    }
    state.result = checked.value;
    state.abortController.abort();
  });
}

/**
 * Build a Config override whose `getToolRegistry()` returns a fresh
 * registry with a per-call `SyntheticOutputTool` bound to the
 * user-supplied schema. The base registry is rebuilt via
 * `rebuildToolRegistryOnOverride` (the same helper AgentTool /
 * SubagentManager use), so the override carries the full core toolset
 * AND the user's schema-bound tool — both anchored to the override
 * Config, isolating any per-tool caches (FileReadCache, etc.) from the
 * parent.
 *
 * Why a fresh tool instance per call (no caching): each `agent({schema:S})`
 * call may carry a different `S`, and `SyntheticOutputTool`'s parameter
 * schema IS its constructor argument — caching would alias different
 * schemas to the same tool name and let validation pass against the wrong
 * shape. The cost (one tool instantiation per schema call) is bounded by
 * the 1000-agent-per-run cap.
 *
 * Concurrency safety: the override is per-call, so concurrent
 * agent({schema:S1}) and agent({schema:S2}) under parallel()/pipeline()
 * each get their own override Config and their own registry. No shared
 * mutation, no race.
 *
 * 日本語
 * getToolRegistry() が、ユーザー指定のスキーマを持つ呼び出し専用の SyntheticOutputTool 付きの新しいレジストリを返すよう、Config の上書きを作ります。元のレジストリは AgentTool と SubagentManager と同じ rebuildToolRegistryOnOverride で再構築します。すべての組み込みツールとユーザー指定のスキーマを持つツールが上書きの Config に結び付くため、FileReadCache などのツール別キャッシュは親と分かれます。
 * 各 agent({schema:S}) は異なる S を渡せます。SyntheticOutputTool はコンストラクターの引数をパラメーターのスキーマとして使うため、キャッシュすると同じツール名に異なるスキーマが対応し、誤った形で検証に通る可能性があります。毎回ツールを一つ作るコストは、実行単位の 1000 エージェントの上限で制限されます。
 * 上書きは呼び出しごとなので、parallel() や pipeline() で agent({schema:S1}) と agent({schema:S2}) を同時に実行しても、Config とレジストリを個別に持ちます。共有状態への書き込みも競合もありません。
 */
async function createSchemaConfigOverride(
  base: Config,
  schema: Record<string, unknown>,
  validate: WorkflowSchemaValidate,
): Promise<Config> {
  const override = deriveConfig(base);
  // Same session-global revision contract as the dir-scoped dispatch
  // wrappers — the schema wrapper is the outermost layer when both
  // apply, so its write-through must also reach the wrapped Config
  // (which may itself be a wrapper; the chain bottoms out at the
  // root Config).
  //
  // 日本語
  // ディレクトリ単位の起動ラッパーと同じく、リビジョンはセッション全体で共有します。
  // 両方が適用される場合、スキーマのラッパーが最外層になります。
  // そこでの書き込みも、包んでいる Config へ伝える必要があります。
  // その Config 自体がラッパーでも、連鎖をたどると
  // ルートの Config に到達します。
  installSessionWorkflowRevisionWriteThrough(override, base);
  await rebuildToolRegistryOnOverride(override, base);
  const registry = override.getToolRegistry();
  registry.registerTool(new SyntheticOutputTool(schema, validate));
  return override;
}

export class WorkflowOrchestrator {
  constructor(private readonly dispatch: WorkflowAgentDispatch) {}

  async run(req: WorkflowRunRequest): Promise<WorkflowRunOutcome> {
    // Signal threading: createProductionDispatch closure-captures a signal
    // for subagent.execute cancellation. P2 additionally derives a per-run
    // scheduler from req.abortOnTimeout?.signal so wall-clock abort drains
    // queued dispatches promptly. Sync-loop protection is the 30s vm
    // timeout in workflow-sandbox.ts; async-loop cancellation flows through
    // dispatch's subagent.execute path.
    //
    // P4b: callers (`WorkflowTool`) may pre-generate `runId` and pass it
    // in so they can register the run with `WorkflowRunRegistry` BEFORE
    // `run()` resolves — necessary because the registry needs the id at
    // emit time, not at resolve time. The orchestrator trusts the caller
    // and does not validate the shape — the only production caller
    // (`WorkflowTool`) uses the same `wf_<8hex>` generator as
    // `generateRunId()`. When omitted, the orchestrator generates one
    // as before.
    //
    // 日本語
    // キャンセルのシグナルを各処理へ渡します。createProductionDispatch は
    // subagent.execute を中止するシグナルをクロージャーに持ちます。
    // P2 では req.abortOnTimeout?.signal から実行ごとのスケジューラーも作り、
    // 経過時間の上限で中止したときに、待ち行列の起動も速やかに終了させます。
    // 同期ループは workflow-sandbox.ts の VM の 30 秒のタイムアウトが制限します。
    // 非同期ループのキャンセルは、起動処理の subagent.execute 経由で伝えます。
    //
    // P4b では WorkflowTool などの呼び出し元が runId を前もって生成して渡し、
    // run() の完了前に WorkflowRunRegistry へ実行を登録できます。
    // レジストリが ID を必要とするのは、実行結果が返る時点ではなく
    // イベントを送る時点だからです。起動管理は形式を検査せず、
    // 呼び出し元の指定を使います。実運用で唯一の呼び出し元である
    // WorkflowTool は generateRunId() と同じ
    // wf_<8hex> 形式を生成します。省略した場合は、
    // 従来どおり起動管理が生成します。
    const runId = req.runId ?? generateRunId();

    const maxAgents = resolveMaxAgentsPerRun();
    const signal = req.abortOnTimeout?.signal;

    // P2: the concurrency window throttles AGENT DISPATCHES, not orchestration
    // thunks. parallel()/pipeline() compose promises freely; only the leaf
    // agent() calls acquire a slot. This gives the correct "N agents in flight
    // per run" semantics AND avoids a re-entrancy deadlock (F1, P2 review): if
    // the window sat at the thunk level, a nested parallel()/pipeline() — e.g.
    // a pipeline stage that fans out, the canonical /deep-research shape —
    // would hold every slot while awaiting inner work that can never acquire
    // one. One shared scheduler per run keeps total in-flight agents under the
    // cap across all fan-out calls.
    //
    // 日本語
    // P2 の同時実行枠は、起動管理のための関数には適用せず、
    // エージェントの起動に適用します。parallel() と pipeline() は自由に Promise を組み立て、
    // 最下層の agent() 呼び出しだけが枠を取得します。これにより、実行ごとに進行中の
    // エージェントを N 件に制限しつつ、再入によるデッドロック（P2 レビュー F1）を避けます。
    // 外側の関数が枠を取る場合、入れ子の parallel() や pipeline() では、
    // たとえば /deep-research のようにパイプラインの一段で並行起動する処理が、
    // 内側の処理を待ちながら全枠を占有し、内側は枠を一つも取れなくなります。
    // 実行ごとに一つのスケジューラーを共有し、どの並行起動からでも
    // 進行中のエージェントの合計が上限を超えないようにします。
    const scheduler =
      req.scheduler ??
      new WorkflowDispatchScheduler(resolveConcurrencyLimit(), signal);

    // R12 (doudouOUC): entry-gate rejections must settle through the pause
    // gate like every other settlement path below. A bare Promise.reject
    // delivers immediately while the run is `paused`, so a script that
    // catches the rejection keeps executing during pause — silently
    // ineffective pause on the budget / agent-cap path.
    //
    // 日本語
    // R12（doudouOUC）の対応です。入口での拒否も、
    // 後続の他の完了経路と同じく一時停止の判定を通して通知します。
    // Promise.reject をそのまま返すと paused の間にも拒否が届き、
    // スクリプトが捕捉して一時停止中に実行を続けるため、
    // 予算やエージェント上限で拒否した場合は一時停止が実質的に効きません。
    const rejectThroughPauseGate = (error: unknown): Promise<never> =>
      scheduler.waitUntilRunning().then(
        () => {
          throw error;
        },
        () => {
          throw error;
        },
      );

    // Every agent() call — sequential, parallel(), or pipeline() — funnels
    // through this one wrapped dispatch: the counter enforces the per-run agent
    // cap regardless of launch path (increment-then-check: calls 1..max pass,
    // the (max+1)th throws), and scheduler.run enforces the dispatch window.
    //
    // 日本語
    // 逐次、parallel()、pipeline() のいずれでも、各 agent() は
    // このラッパー付きの起動処理を通ります。カウンターは起動方法を問わず実行単位の上限を
    // 適用します。加算後に検査し、1 回目から上限までは通し、
    // 上限の次は例外にします。scheduler.run は同時実行枠を適用します。
    let agentCount = 0;
    let dispatchTraceCount = 0;
    const emitter = req.emitter;
    const budget = req.budget;
    const dependencyContext = new AsyncLocalStorage<{ tails: string[] }>();
    const issueDispatchTrace = (
      prompt: string,
      opts: WorkflowAgentOpts,
      cached = false,
      workflowCallId?: string,
    ): string => {
      const id = `dispatch-${(dispatchTraceCount += 1)}`;
      const store = dependencyContext.getStore();
      const dependsOn = Array.from(new Set(store?.tails ?? []));
      if (store) store.tails = [id];
      try {
        emitter?.dispatchQueued?.({
          id,
          ...(opts.stepId !== undefined ? { stepId: opts.stepId } : {}),
          ...(workflowCallId ? { workflowCallId } : {}),
          ...(typeof opts.label === 'string' ? { label: opts.label } : {}),
          prompt,
          dependsOn,
          queuedAt: Date.now(),
          ...(cached ? { cached: true } : {}),
        });
      } catch (e) {
        debugLogger.warn('emitter.dispatchQueued threw:', e);
      }
      return id;
    };

    // P6: resume journal state. `prefixHash` chains across sequential
    // agent() calls; `hadMiss` enforces the "first miss invalidates the
    // suffix" invariant (once any dispatch runs live, no later dispatch
    // trusts the cache). `journalAgentId` numbers journal entries.
    //
    // 日本語
    // P6 の再開用ジャーナルの状態です。prefixHash は
    // agent() の順番にキーを連鎖させ、hadMiss は最初にキャッシュが見つからなかった時点で
    // それ以降を無効にします。一回でも実際に起動したら、
    // 後続の起動はキャッシュを信用しません。journalAgentId はジャーナルの項目に番号を振ります。
    const journal = req.journal;
    const replay = req.resumeReplay;
    // Seed the chain with the run's `args` so a resume with different args
    // produces a disjoint key space (every dispatch misses → re-runs live)
    // rather than silently replaying the prior run's results.
    //
    // 日本語
    // 実行の args を連鎖の初期値にして、異なる引数で再開した場合に
    // キーが重ならないようにします。以前の結果を通知なしに再生せず、
    // 全ての起動でキャッシュが見つからず実際に起動します。
    let prefixHash = deriveArgsSeed(req.args);
    let hadMiss = false;
    const replayPrefix = new Set<string>();
    let replayBarrier: Promise<void> | undefined;
    let executionClosed = false;
    const assertExecutionOpen = (): void => {
      if (executionClosed || signal?.aborted) {
        throw new DOMException('Workflow run has ended.', 'AbortError');
      }
    };
    let journalAgentId = 0;
    // The sandbox is assigned before its script can call countedDispatch.
    // Keeping the reference here lets resume diagnostics enter the sandbox's
    // source-of-truth log buffer as well as the live emitter stream.
    //
    // 日本語
    // スクリプトが countedDispatch を呼べるようになる前にサンドボックスを設定します。
    // ここに参照を持つことで、再開時の診断をリアルタイムのイベント送信だけでなく、
    // サンドボックスが正式な記録として使うログバッファにも追加できます。
    const parentSandboxRef: { current: WorkflowSandbox | undefined } = {
      current: undefined,
    };

    const countedDispatch: WorkflowCountedDispatch = async (
      prompt,
      opts,
      workflowCallId,
    ) => {
      assertExecutionOpen();
      const stepId = readWorkflowStepId(opts.stepId);
      if (stepId !== undefined) opts = { ...opts, stepId };
      // Must run before deriveAgentKey below: hash.update() throws an
      // opaque ERR_INVALID_ARG_TYPE for a non-string prompt, preempting
      // the dispatch's boundary error on the journaled path.
      //
      // 日本語
      // 後続の deriveAgentKey より先に実行します。プロンプトが文字列でなければ
      // hash.update() が詳細の分からない ERR_INVALID_ARG_TYPE を投げ、
      // ジャーナルを使う経路の入力検査で分かりやすいエラーを返せなくなるためです。
      if (typeof prompt !== 'string' || prompt.length === 0) {
        return rejectThroughPauseGate(
          new Error('agent() requires a non-empty string prompt.'),
        );
      }
      // A schema is prepared before the cache is consulted, synchronously so
      // the key chain below keeps its call order. A schema that cannot be
      // prepared is held as data rather than thrown: the call still takes its
      // key, still misses the cache (a result journaled under a broken schema
      // is not trusted) and still passes the replay barrier and admission,
      // then settles as this agent's own failure before anything dispatches.
      //
      // 日本語
      // キャッシュを調べる前に、同期的にスキーマを準備し、
      // 後続のキーの連鎖が呼び出し順を保つようにします。
      // スキーマを準備できない場合も、その失敗をデータとして保持し、すぐには例外にしません。
      // 呼び出しはキーを取得しますが、不正なスキーマのもとで記録した結果は信用しないので
      // キャッシュは使いません。再生の待ち合わせと受け付けの処理を経て、
      // 実際に起動する前に、そのエージェント単体の失敗として完了します。
      const schemaPreparation =
        opts.schema === undefined
          ? undefined
          : prepareWorkflowSchema(opts.schema);
      const schemaError =
        schemaPreparation !== undefined && !schemaPreparation.ok
          ? schemaPreparation.error
          : undefined;
      // P6: journal cache lookup — runs BEFORE the budget gate + agent
      // counter so a cached result is free (no token spend, no agent-cap
      // slot, no live dispatch). The key is computed SYNCHRONOUSLY here so
      // the rolling prefix chains in deterministic call order even under
      // parallel()/pipeline() fan-out (the thunks' synchronous prefixes run
      // in array/microtask order).
      //
      // 日本語
      // P6 のジャーナルのキャッシュ検索です。予算の判定とエージェント数を数える前に実行するため、
      // キャッシュの結果でトークンやエージェント数の枠を消費せず、
      // 実際の起動も行いません。キーはここで同期的に計算します。
      // parallel() や pipeline() で並行起動しても、各関数の同期部分は
      // 配列とマイクロタスクの順で実行するので、接頭ハッシュの連鎖は
      // 決まった呼び出し順を保ちます。
      let journalKey: string | undefined;
      // Captured per-dispatch (NOT read from the shared counter later) so a
      // concurrent dispatch can't clobber the id used in the result append.
      //
      // 日本語
      // 共有カウンターを後で読むのではなく、起動ごとに値を取得します。
      // 同時に起動した処理が、結果の追記に使う ID を上書きしないためです。
      let journalEntryId: string | undefined;
      let respawnLine: string | undefined;
      if (journal) {
        journalKey = deriveAgentKey(prefixHash, prompt, opts);
        prefixHash = journalKey;
        if (!hadMiss && replay && schemaError === undefined) {
          const cached = replay.results.get(journalKey);
          // A journaled structured result is served only if it passes this
          // call's validator: an older runtime could journal one its shared
          // validator skipped. The copy it validated (and may have coerced)
          // is what the script gets; the journal and replay map are
          // untouched. One that fails is a miss and re-runs live.
          //
          // 日本語
          // ジャーナルにある構造化結果は、今回の呼び出しの検証器を通った場合だけ使います。
          // 古いランタイムの共通の検証器は、この結果を検証せず記録した可能性があります。
          // 検証器が検証し、必要なら型を変換したコピーをスクリプトへ返します。
          // ジャーナルと再生用のマップは変更しません。
          // 検証に失敗したらキャッシュがない場合と同じく実際に起動します。
          let cachedResult = cached?.result;
          let cacheUsable = cached !== undefined;
          if (cached !== undefined && schemaPreparation?.ok) {
            const checked = validateStructuredResult(
              cached.result,
              schemaPreparation.validate,
            );
            if ('error' in checked) {
              debugLogger.info(
                `[Workflow] resume cache entry no longer satisfies its ` +
                  `schema for runId=${runId}; re-running live: ` +
                  sanitizeForErrorMessage(checked.error),
              );
              cacheUsable = false;
            } else {
              cachedResult = checked.value;
            }
          }
          if (cacheUsable) {
            const replayed = cachedResult;
            replayPrefix.add(journalKey);
            // Cache hit: surface dispatch + completion to the registry so
            // the UI counters advance, then return the cached result. A
            // prior `started`-without-`result` for this key means the agent
            // was respawned in an earlier resume — log it for diagnostics.
            //
            // 日本語
            // キャッシュに一致しました。UI のカウンターが進むよう、レジストリに起動と完了を通知し、
            // キャッシュした結果を返します。
            // 以前にこのキーで result のない started を記録していた場合は、
            // 過去の再開で再起動したことを示すため、診断ログに記録します。
            const respawns = replay.started.get(journalKey);
            if (respawns && respawns.length > 0) {
              debugLogger.info(
                `[Workflow] resume cache hit after ${respawns.length} prior ` +
                  `respawn(s) for runId=${runId}.`,
              );
            }
            const label =
              typeof opts.label === 'string' ? opts.label : undefined;
            const dispatchId = issueDispatchTrace(
              prompt,
              opts,
              true,
              workflowCallId,
            );
            try {
              emitter?.agentDispatched?.(label);
            } catch (e) {
              debugLogger.warn('emitter.agentDispatched threw:', e);
            }
            try {
              emitter?.agentCompleted?.(label);
            } catch (e) {
              debugLogger.warn('emitter.agentCompleted threw:', e);
            }
            try {
              emitter?.dispatchSettled?.(dispatchId, undefined, Date.now());
            } catch (e) {
              debugLogger.warn('emitter.dispatchSettled threw:', e);
            }
            // Resolve even if the gate aborts: rejecting an already-cached
            // result at teardown would surface an unobserved rejection for
            // fire-and-forget calls on a correctly-cancelled run.
            //
            // 日本語
            // 待ち合わせ処理が中止されても成功として結果を返します。
            // 終了処理でキャッシュ済みの結果を拒否すると、
            // 正しくキャンセルした実行で、完了を待たない呼び出しの拒否が未処理になります。
            return scheduler.waitUntilRunning().then(
              () => replayed as WorkflowAgentResult,
              () => replayed as WorkflowAgentResult,
            );
          }
        }
        // Running live over a key the journal started but never finished:
        // the previous run either failed this dispatch or was interrupted
        // with it in flight. Both re-run, but they are worth telling apart —
        // a failure is likely to repeat, an interruption is not — so report
        // which one instead of leaving the operator to infer it from a
        // missing result.
        //
        // A key that HAS a journaled result is excluded even though it is
        // running live: once any call misses, the prefix invariant sends
        // every later call live too, including ones that completed last
        // time. Those are re-run because of what happened upstream of them,
        // and calling that a respawn would blame the invariant on the agent
        // — in the ordinary interrupted fan-out (one agent in flight, its
        // siblings already done) it would report every sibling as
        // interrupted as well.
        //
        // 日本語
        // ジャーナルに開始済みと記録され、完了していないキーを実際に起動します。
        // 以前の実行では、この起動が失敗したか、
        // 起動が進んでいる間に実行が中断されました。いずれもやり直しますが、
        // 失敗は繰り返す可能性があり、中断は事情が異なります。
        // 結果がない理由を運用者が推測しなくて済むよう、
        // どちらだったかを報告します。
        //
        // ジャーナルに結果があるキーは、実際に起動する場合もこの報告の対象外です。
        // 一つでもキャッシュが見つからなければ、
        // 先頭からの一致という条件により、前回完了した呼び出しも含め、
        // それより後は全て実際に起動します。
        // 後続の起動は手前の呼び出しの結果によるもので、エージェント自身の失敗による再起動ではありません。
        // たとえば並行起動のうち一件だけ進行中の状態で中断し、ほかが完了していた場合に、
        // 完了済みのエージェントまで中断されたと
        // 誤って報告しないようにします。
        const priorStarts = replay?.started.get(journalKey);
        if (
          priorStarts &&
          priorStarts.length > 0 &&
          !replay?.results.has(journalKey)
        ) {
          const name =
            typeof opts.label === 'string'
              ? `"${stripAnsiAndControl(opts.label)}"`
              : 'an agent';
          respawnLine = replay?.failed.has(journalKey)
            ? `[resume] re-running ${name}: it failed in the previous run`
            : `[resume] respawning ${name}: interrupted in a previous run ` +
              `(${priorStarts.length} prior attempt${priorStarts.length === 1 ? '' : 's'})`;
        }
        if (!hadMiss && replay) {
          // Queue the rewrite synchronously, before any concurrent suffix call
          // can dispatch or append. Even an unawaited call must persist it.
          //
          // 日本語
          // 並行する後続の呼び出しが起動や追記を始める前に、書き換えを同期的にキューへ入れます。
          // 呼び出し元が await しなくても永続化する必要があります。
          replayBarrier = journal.retainReplayPrefix(new Set(replayPrefix));
          void replayBarrier.catch(() => undefined);
        }
        hadMiss = true;
      }
      if (replayBarrier) await replayBarrier;
      assertExecutionOpen();

      // P5 R3 (wenshao #7): budget gate runs BEFORE `agentCount += 1`
      // so budget-rejected dispatches don't consume agent-cap slots.
      // Previously the order was reversed: budget exhaustion incremented
      // `agentCount` on every subsequent call, eventually tripping the
      // agent-count cap and surfacing the WRONG terminal error
      // (`Workflow exceeded the maximum of N agent() calls per run`)
      // when the real cause was budget exhaustion. Reordering also keeps
      // `agentCount` and `agentsDispatched` (registry counter, fired
      // below) counting the same set of calls.
      //
      // P5: budget gate (entry check). When a per-run token cap is set
      // (QWEN_CODE_MAX_TOKENS_PER_WORKFLOW), fail-fast at fire time if the
      // cap is already busted. Token recording happens inside the production
      // dispatch (createProductionDispatch reads subagent stats and reports
      // back via the onTokens callback the WorkflowTool wires). No-op when
      // `budget.total === null` (no cap), because `budget.remaining()`
      // returns `Infinity` — the check never fires.
      //
      // P5 R1 (Critical #2): a SECOND gate fires inside `scheduler.run` below.
      // Without it, a `parallel([N thunks])` queues all N gate checks
      // synchronously (spent=0 at check time) → every queued dispatch
      // passes the entry gate → budget overshoots by up to
      // `(N-1) × per_dispatch_tokens`, not the documented
      // `(concurrency_window-1) × per_dispatch_tokens`. The in-scheduler
      // re-check observes budget mutations from already-completed in-flight
      // dispatches, restoring the documented overshoot bound.
      //
      // 日本語
      // P5 R3（wenshao #7）の対応です。agentCount += 1 より前に予算を判定し、
      // 予算で拒否した起動がエージェント数の枠を消費しないようにします。
      // 以前は順序が逆だったため、予算を使い切った後も呼び出しごとに
      // agentCount が増え、最後にはエージェント数の上限まで達しました。
      // 本当の原因は予算を使い切ったことなのに、
      // 異なる最終エラーを返していました。順番を変えると、
      // agentCount と、後続の agentsDispatched の通知で進めるレジストリのカウンターが、
      // 同じ呼び出しを数えるようになります。
      //
      // P5 の予算の入口での判定です。実行ごとのトークン上限を
      // QWEN_CODE_MAX_TOKENS_PER_WORKFLOW で指定し、すでに上限に達していれば起動時に即座に拒否します。
      // トークン数は実運用の起動処理内で記録します。
      // createProductionDispatch がサブエージェントの統計を読み、
      // WorkflowTool が接続する onTokens コールバック経由で返します。
      // budget.total === null は上限なしを表し、budget.remaining() が
      // Infinity を返すため、この判定では拒否しません。
      //
      // P5 R1（Critical #2）の対応です。後続の scheduler.run 内でも予算を判定します。
      // 入口だけでは、parallel() などで多数の起動が並んだとき、
      // 先行処理の使用量が反映される前に待ち行列へ入れます。
      // 待機中の起動もそのまま通ると、
      // 待ち行列全体が予算の超過量に影響します。
      // 同時実行枠から見込まれる超過の範囲に収めるため、
      // スケジューラー内で、すでに完了した起動の使用量を参照して
      // 再度判断します。
      if (budget && budget.total !== null && budget.remaining() <= 0) {
        debugLogger.warn(
          `[Workflow] budget gate refused dispatch at entry: ` +
            `runId=${runId} spent=${budget.spent()} total=${budget.total}`,
        );
        return rejectThroughPauseGate(
          new WorkflowBudgetExceededError(runId, budget.total, budget.spent()),
        );
      }
      // P5 R3 (wenshao #7): agent-count cap runs AFTER the budget gate.
      // See the reordering rationale at the top of countedDispatch.
      //
      // 日本語
      // P5 R3（wenshao #7）の対応です。エージェント数の上限は、予算の判定の後に適用します。
      // 順序を変えた理由は countedDispatch の冒頭を参照してください。
      if (agentCount >= maxAgents) {
        return rejectThroughPauseGate(
          new WorkflowAgentCapExceededError(maxAgents),
        );
      }
      agentCount += 1;
      if (journal && journalKey !== undefined) {
        journalEntryId = String((journalAgentId += 1));
      }
      // P4b: emit dispatch-start outside the scheduler so the registry
      // sees "queued" the moment the script issued the call, not after
      // a slot frees. Symmetric agentCompleted fires after the dispatch
      // settles (success or thrown) — defensive try/catch on both so a
      // subscriber error never propagates into the script.
      //
      // 日本語
      // P4b では、スケジューラーの外で起動開始を通知します。
      // レジストリが、実行枠が空いた時点ではなくスクリプトから呼ばれた時点で
      // 待機状態を把握できるためです。対応する agentCompleted は
      // 起動の成功または例外の後に通知します。両方を try と catch で保護し、
      // 購読処理のエラーがスクリプトに伝わらないようにします。
      const label = typeof opts.label === 'string' ? opts.label : undefined;
      const dispatchId = issueDispatchTrace(
        prompt,
        opts,
        false,
        workflowCallId,
      );
      try {
        emitter?.agentDispatched?.(label);
      } catch (e) {
        debugLogger.warn('emitter.agentDispatched threw:', e);
      }
      let completionEmitted = false;
      const emitCompletion = (error?: unknown): void => {
        if (completionEmitted) return;
        completionEmitted = true;
        const message =
          error === undefined
            ? undefined
            : error instanceof Error
              ? error.message
              : String(error);
        try {
          emitter?.agentCompleted?.(label, message);
        } catch (e) {
          debugLogger.warn('emitter.agentCompleted threw:', e);
        }
        try {
          emitter?.dispatchSettled?.(dispatchId, message, Date.now());
        } catch (e) {
          debugLogger.warn('emitter.dispatchSettled threw:', e);
        }
      };
      return scheduler
        .run(async () => {
          try {
            assertExecutionOpen();
            try {
              emitter?.dispatchStarted?.(dispatchId, Date.now());
            } catch (e) {
              debugLogger.warn('emitter.dispatchStarted threw:', e);
            }
            // P5 R1 (Critical #2): re-check the gate at slot-acquire time so
            // queued thunks see budget updates from already-completed in-
            // flight dispatches. Without this, the entry gate above is
            // bypassed by `parallel()` (all N thunks fire-check-queue in one
            // microtask burst with spent=0).
            //
            // 日本語
            // P5 R1（Critical #2）の対応です。実行枠を取得した時点で予算を再判定し、
            // 待ち行列にある処理が、それまでに完了した処理による
            // 予算の更新を反映できるようにします。
            // 入口で一度だけ判定すると、並行起動の待機中に
            // 増えた使用量を見落とします。
            if (budget && budget.total !== null && budget.remaining() <= 0) {
              debugLogger.warn(
                `[Workflow] budget gate refused dispatch at slot-acquire: ` +
                  `runId=${runId} spent=${budget.spent()} total=${budget.total}`,
              );
              throw new WorkflowBudgetExceededError(
                runId,
                budget.total,
                budget.spent(),
              );
            }
            if (
              journal &&
              journalKey !== undefined &&
              journalEntryId !== undefined
            ) {
              journal
                .append({
                  type: 'started',
                  key: journalKey,
                  agentId: journalEntryId,
                })
                .catch((e) =>
                  debugLogger.warn(`journal started-append failed: ${e}`),
                );
            }
            if (respawnLine) {
              parentSandboxRef.current?.appendLog(respawnLine);
              try {
                emitter?.resumeRespawn?.(respawnLine);
              } catch (e) {
                debugLogger.warn('emitter.resumeRespawn threw:', e);
              }
            }
            if (schemaError !== undefined) {
              throw new Error(schemaError);
            }
            const result = await this.dispatch(prompt, opts, dispatchId);
            emitCompletion();
            // P6: append the live result to the journal so a later resume
            // serves it from cache. Only JSON-serializable results are
            // resumable; a non-serializable result is skipped (the next
            // resume re-runs that dispatch live). Fire-and-forget — a
            // journal write failure must not fail the dispatch.
            //
            // 日本語
            // P6 では、実際の起動結果をジャーナルに追記し、
            // 次回の再開時にキャッシュから返せるようにします。
            // 再開に使えるのは JSON にシリアライズできる結果だけです。
            // シリアライズできない結果は飛ばし、次の再開で再度起動します。
            // 追記の完了は待ちません。書き込みに失敗しても起動結果は失敗にしません。
            if (!executionClosed && journal && journalKey !== undefined) {
              journal
                .append({
                  type: 'result',
                  key: journalKey,
                  agentId: journalEntryId ?? '',
                  result,
                })
                .catch((e) =>
                  debugLogger.warn(`journal result-append failed: ${e}`),
                );
            }
            // P5: re-snapshot the budget after successful completion so the
            // registry sees the cumulative spent. The dispatch's onTokens
            // callback (when wired) has already called budget.recordSpent
            // before this point. Skipped when no budget — there is nothing
            // for the registry to mirror.
            //
            // 日本語
            // P5 では成功時に予算のスナップショットを取り直し、
            // レジストリへ累積使用量を反映します。起動時に onTokens を接続している場合は
            // ここまでに budget.recordSpent が
            // 呼ばれています。予算がなければレジストリに反映する値がないので、
            // この処理を飛ばします。
            if (budget) {
              try {
                emitter?.budgetUpdated?.(...runBudgetFigures(budget));
              } catch (e) {
                debugLogger.warn('emitter.budgetUpdated threw:', e);
              }
            }
            return result;
          } catch (err) {
            emitCompletion(err);
            // P5 R3 (bot #1): the dispatch's reportTokens runs in a
            // `finally` (R3 #6), so `budget.spent()` advances even when
            // the dispatch throws. Mirror that mutation to the registry
            // via `budgetUpdated` here, otherwise:
            //  (a) `entry.tokensSpent` (UI) and `budget.spent()` (host)
            //      diverge — a failed dispatch's burn is invisible in
            //      the dialog, and
            //  (b) after R2 #12 dropped `safeEmitUpdate` from
            //      `agentCompleted`, the error arm produces ZERO UI
            //      re-renders, freezing the agent counter until the
            //      next success.
            //
            // 日本語
            // P5 R3（bot #1）の対応です。起動側の reportTokens は
            // finally で実行するので（R3 #6）、起動が例外になっても
            // budget.spent() は増えます。ここで budgetUpdated を送り、
            // 変化をレジストリに反映します。通知しない場合は、
            // UI の entry.tokensSpent とホスト側の budget.spent() がずれ、
            // 失敗した起動の使用量をダイアログで
            // 確認できません。また、
            // R2 #12 が agentCompleted から safeEmitUpdate を除いた後は、
            // 失敗の分岐から UI の再描画が一度も起きず、
            // エージェントのカウンターは次の成功まで
            // 更新されません。
            if (budget) {
              try {
                emitter?.budgetUpdated?.(...runBudgetFigures(budget));
              } catch (e) {
                debugLogger.warn('emitter.budgetUpdated threw:', e);
              }
            }
            // Journal only an admitted agent's own failure. Run-level limits
            // and cancellation leave the call interrupted, not failed.
            //
            // 日本語
            // 受け付けたエージェント自身の失敗だけをジャーナルに残します。
            // 実行全体の制限による拒否やキャンセルは、呼び出しが中断したものとして扱います。
            if (
              journal &&
              journalKey !== undefined &&
              !executionClosed &&
              !signal?.aborted &&
              !isWorkflowRunLevelError(err)
            ) {
              journal
                .append({
                  type: 'failed',
                  key: journalKey,
                  agentId: journalEntryId ?? '',
                })
                .catch((e) =>
                  debugLogger.warn(`journal failed-append failed: ${e}`),
                );
            }
            if (
              executionClosed ||
              signal?.aborted ||
              isWorkflowRunLevelError(err)
            ) {
              throw err;
            }
            // Every other rejection belongs to this admitted agent. Settle it
            // here so sequential and fan-out calls share one contract even
            // for failures that predate WorkflowAgentFailedError markers.
            //
            // 日本語
            // それ以外の拒否は、受け付けたこのエージェント自身に属します。
            // ここで結果を確定し、WorkflowAgentFailedError を導入する前からの失敗でも、
            // 逐次実行と並行起動が同じ仕様に従うようにします。
            if (isWorkflowAgentFailedError(err)) {
              debugLogger.warn(
                `[Workflow] agent settled to null (${err.kind}): ${err.message}`,
              );
            } else {
              debugLogger.warn(
                `[Workflow] agent settled to null: ${extractErrorMessage(err)}`,
              );
            }
            return null;
          }
        })
        .then(
          // Resolve even if the gate aborts: a successful dispatch must not
          // turn into a teardown rejection — for a fire-and-forget call the
          // script never attached a handler, so the rejection would surface
          // as a spurious process-level unhandledRejection alarm on a
          // correctly-cancelled run.
          //
          // 日本語
          // 待ち合わせが中止されても成功として結果を返します。
          // 成功した起動の結果を終了処理で拒否すると、完了を待たない呼び出しでは
          // スクリプトが拒否ハンドラーを登録していないため、
          // 正常にキャンセルした実行で、プロセス全体の
          // unhandledRejection が誤って報告されます。
          (result) =>
            scheduler.waitUntilRunning().then(
              () => result,
              () => result,
            ),
          (error) => {
            // A queued job can be rejected by scheduler abort without ever
            // invoking its thunk. Settle the issued counter here as well;
            // emitCompletion's latch keeps dispatch/slot failures exactly-once.
            //
            // 日本語
            // スケジューラーが中止すると、キューにある処理は関数を実行する前に
            // 拒否されることがあります。この経路でも発行済みの件数を確定します。
            // emitCompletion が重複を防ぎ、起動または実行枠取得の失敗を一度だけ通知します。
            emitCompletion(error);
            return scheduler.waitUntilRunning().then(
              () => {
                throw error;
              },
              () => {
                throw error;
              },
            );
          },
        );
    };

    const parallelImpl = makeParallelImpl(signal, dependencyContext);
    const pipelineImpl = makePipelineImpl(signal, dependencyContext);

    // P-nested: build the host-side `workflow(nameOrRef, args)` impl. Only
    // wired at the top level (when a resolver is provided). The nested
    // sandbox shares THIS run's countedDispatch (so agentCount cap + budget
    // gate are global across parent + nested), the same concurrency window
    // (every leaf dispatch closes over the shared scheduler),
    // the same budget, and the same emitter (nested phase()/log() and token
    // spend roll into the same registry entry). Crucially the nested sandbox
    // is created WITHOUT a `workflow` impl — that throws on a second-level
    // `workflow()` call, enforcing the single-level nesting limit.
    //
    // 日本語
    // 入れ子の呼び出しに使う、ホスト側の workflow(nameOrRef, args) を構築します。
    // 解決処理を渡した場合に、最上位にだけ接続します。
    // 入れ子のサンドボックスはこの実行の countedDispatch を共有するため、
    // エージェント数と予算の判定は親と入れ子を合わせて適用します。
    // 最下層の起動が同じスケジューラーを参照するため、同じ同時実行枠を使います。
    // 予算とイベント送信先も同じで、入れ子の phase()、log()、トークン使用量は
    // 同じレジストリ項目に入ります。入れ子のサンドボックス自体には
    // workflow の実装を渡さないので、二段目の workflow() は例外になります。
    // これによって入れ子は一段までに制限します。
    let workflowCallCount = 0;
    const recordCall = (call: WorkflowCallTrace): void => {
      try {
        emitter?.workflowCallUpdated?.({ ...call });
      } catch (error) {
        debugLogger.warn('emitter.workflowCallUpdated threw:', error);
      }
    };
    const resolveSavedWorkflow = req.resolveSavedWorkflow;
    const workflowImpl = resolveSavedWorkflow
      ? async (
          nameOrRef: string | { scriptPath: string },
          nestedArgs: unknown,
          stepId?: string,
        ): Promise<unknown> => {
          const call: WorkflowCallTrace = {
            id: `workflow-call-${++workflowCallCount}`,
            ...(stepId !== undefined
              ? { stepId: readWorkflowStepId(stepId) }
              : {}),
            ...(typeof nameOrRef === 'string'
              ? { workflowName: nameOrRef }
              : {}),
            status: 'running',
            startedAt: Date.now(),
          };
          const recorded = workflowCallCount <= MAX_WORKFLOW_CALL_TRACES;
          if (recorded) recordCall(call);
          else if (workflowCallCount === MAX_WORKFLOW_CALL_TRACES + 1) {
            try {
              emitter?.workflowCallsTruncated?.();
            } catch (error) {
              debugLogger.warn('emitter.workflowCallsTruncated threw:', error);
            }
          }
          let nestedSandbox: WorkflowSandbox | undefined;
          try {
            const resolved = await resolveSavedWorkflow(nameOrRef);
            if (resolved.name) call.workflowName = resolved.name;
            nestedSandbox = createWorkflowSandbox({
              args: nestedArgs,
              runId,
              // Each sandbox closes over its own call, including parallel and cached dispatches.
              //
              // 日本語
              // 各サンドボックスは、並行起動やキャッシュ済みの起動も含め、自身の呼び出しの情報を保持します。
              dispatch: (prompt, opts) =>
                countedDispatch(prompt, opts, call.id),
              parallel: parallelImpl,
              pipeline: pipelineImpl,
              abortOnTimeout: req.abortOnTimeout,
              emitter,
              budget,
              scheduler,
              // No workflow implementation: preserve single-level nesting.
              //
              // 日本語
              // 入れ子を一段に制限するため、workflow の実装は渡しません。
            });
            const result = await nestedSandbox.run(resolved.script);
            call.status = signal?.aborted ? 'cancelled' : 'completed';
            return result;
          } catch (error) {
            call.status = signal?.aborted ? 'cancelled' : 'failed';
            try {
              const message =
                typeof error === 'string'
                  ? error
                  : error && typeof error === 'object'
                    ? Object.getOwnPropertyDescriptor(error, 'message')?.value
                    : undefined;
              if (typeof message === 'string') call.error = message;
            } catch {
              // Observing an error must not replace the original rejection.
              //
              // 日本語
              // エラーを観測する処理で、元の拒否理由を置き換えてはいけません。
            }
            throw error;
          } finally {
            call.endedAt = Date.now();
            if (recorded) recordCall(call);
            for (const line of nestedSandbox?.getLogs() ?? []) {
              parentSandboxRef.current?.appendLog(line);
            }
          }
        }
      : undefined;

    const sandbox = createWorkflowSandbox({
      args: req.args,
      maxWallClockMs: req.maxWallClockMs,
      runId,
      dispatch: countedDispatch,
      parallel: parallelImpl,
      pipeline: pipelineImpl,
      workflow: workflowImpl,
      abortOnTimeout: req.abortOnTimeout,
      emitter,
      budget,
      scheduler,
    });
    parentSandboxRef.current = sandbox;
    try {
      let result: unknown;
      try {
        result = await dependencyContext.run({ tails: [] }, () =>
          sandbox.run(req.script),
        );
      } finally {
        executionClosed = true;
        await replayBarrier;
      }
      return {
        runId,
        result,
        phases: sandbox.getPhases(),
        logs: sandbox.getLogs(),
        meta: sandbox.getMeta(),
      };
    } catch (err) {
      // T19 (PR #4732 R1): preserve phases and logs accumulated before the
      // script failed so the caller can surface them in the error display.
      // We only carry primitive strings across the boundary — no host-realm
      // Error instance — to avoid reintroducing the T1 escape vector.
      //
      // Cross-realm `instanceof Error` is false for vm-realm Error objects,
      // so duck-type on `.message` instead. `String(vmError)` would coerce
      // to "Error: <msg>" which is the wrong shape for a clean message.
      //
      // 日本語
      // T19（PR #4732 R1）の対応です。スクリプトが失敗する前に蓄積したフェーズやログを残し、
      // 呼び出し元がエラー表示に含められるようにします。
      // 境界を越えて渡すのはプリミティブの文字列だけです。
      // VM の境界を維持するため、ホスト側の Error インスタンスは渡しません。
      //
      // VM の Error オブジェクトを別の実行領域から instanceof Error で検査すると false になります。
      // .message の有無で扱います。String(vmError) では
      // "Error: <msg>" という表示になり、メッセージ本文だけを取得できません。
      throw new WorkflowExecutionError(
        extractErrorMessage(err),
        sandbox.getPhases(),
        sandbox.getLogs(),
        sandbox.getMeta(),
      );
    }
  }
}

/**
 * Settle a batch of thunks into a position-aligned `Array<T|null>` —
 * errors-as-data: a thunk or admitted agent that rejects becomes `null` at
 * its index, never collapsing the batch.
 * `Promise.resolve().then(t)` funnels a synchronously-throwing thunk into the
 * rejection path. Cancellation and run-level dispatch gates reject the whole
 * batch because no later agent call can succeed under either condition.
 * Concurrency is bounded at the dispatch layer (scheduler.run in countedDispatch),
 * not here — so nesting a parallel()/pipeline() inside a thunk cannot deadlock.
 *
 * Abort responsiveness: this function awaits `Promise.allSettled` which only
 * settles after every thunk settles. That is NOT a long wait in practice
 * because the dispatch signal (workflow-orchestrator.ts countedDispatch +
 * createProductionDispatch) is threaded through to `subagent.execute(ctx,
 * signal)`, so each in-flight thunk reacts to abort and rejects promptly. The
 * scheduler's separate `addEventListener('abort')` listener drains the
 * not-yet-started queued thunks instantly. So the apparent "wait for all to
 * complete" is in reality "wait for all to reach an abort-aware rejection",
 * which fires immediately after the signal — not after each subagent's full
 * 10-min internal timeout.
 *
 * 日本語
 * 一括処理の各関数の結果を元の位置に保った Array<T|null> にまとめます。関数や受け付け済みのエージェントの拒否はデータとして扱い、その位置を null にします。一括処理の長さは変えません。Promise.resolve().then(t) により、同期的に投げた例外も拒否の経路で扱います。キャンセルや実行全体の制限では後続のエージェントも成功できないため、一括処理全体を拒否します。同時実行の制限はここではなく、countedDispatch の scheduler.run で適用し、関数内で parallel() や pipeline() を呼んでもデッドロックしないようにします。
 * この関数は Promise.allSettled ですべての関数の完了を待ちますが、起動のシグナルを countedDispatch と createProductionDispatch から subagent.execute(ctx, signal) へ渡すため、走行中の関数は中止に反応して速やかに拒否します。スケジューラーの別の中止リスナーは、まだ始まっていない待機中の関数をすぐに取り除きます。それぞれのサブエージェントが内部で使う 10 分のタイムアウトを待つ処理ではありません。
 */
async function settleToNullArray(
  thunks: Array<() => Promise<unknown>>,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const settled = await Promise.allSettled(
    thunks.map((t) => Promise.resolve().then(t)),
  );
  // Use DOMException('AbortError') for consistency with the scheduler's
  // abort path so HOST-side callers seeing this rejection directly can
  // classify it via isAbortError() (utils/errors.ts). NOTE: this name is
  // NOT preserved across the vm boundary — vmAsync (workflow-sandbox.ts)
  // re-throws the script-visible rejection as a fresh vm-realm `new
  // Error(msg)`, and the orchestrator's outer catch then wraps it as
  // WorkflowExecutionError. So isAbortError() at the WorkflowTool layer
  // returns false either way; the DOMException is purely a host-internal
  // consistency choice, not a script-observable one.
  //
  // 日本語
  // スケジューラーの中止経路に合わせ、DOMException の AbortError を使います。
  // ホスト側でこの拒否を直接受け取る呼び出し元は、
  // utils/errors.ts の isAbortError() で分類できます。
  // この名前は VM の境界を越えて保持されません。workflow-sandbox.ts の vmAsync は
  // スクリプトから見える拒否を、VM 側で新しい Error(msg) として
  // 投げ直します。起動管理の外側の catch はさらに
  // WorkflowExecutionError に包むので、WorkflowTool の層では
  // いずれにしても isAbortError() は false です。
  // DOMException はホスト内の扱いをそろえるための選択で、スクリプトには見えません。
  if (signal?.aborted)
    throw new DOMException('Workflow run aborted.', 'AbortError');
  const visitedReasons = new WeakSet<object>();
  const findRunFailureReason = (reason: unknown): unknown | undefined => {
    if (reason === null || typeof reason !== 'object') return undefined;
    if (visitedReasons.has(reason)) return undefined;
    visitedReasons.add(reason);
    try {
      if ((reason as { __wfRunFailure?: unknown }).__wfRunFailure === true) {
        return reason;
      }
      const errors = (reason as { errors?: unknown })?.errors;
      if (!Array.isArray(errors)) return undefined;
      for (const error of errors) {
        const runFailure = findRunFailureReason(error);
        if (runFailure !== undefined) return runFailure;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  for (const result of settled) {
    if (result.status !== 'rejected') continue;
    const runFailure = findRunFailureReason(result.reason);
    if (runFailure !== undefined) throw runFailure;
  }
  // Errors-as-data: a rejected thunk becomes null at its index. Log the
  // discarded rejection reason at debug level so operators investigating a
  // workflow that returned unexpected nulls can disambiguate between (a) a
  // dispatch failure (rate limit / model outage), (b) a pipeline stage
  // exception, and (c) a non-JSON-serializable thunk
  // return — all of which surface as the same `null` to the script by
  // design. The log line is the only operator-side signal of which path
  // fired; the contract to the script stays opaque.
  //
  // 日本語
  // エラーはデータとして扱い、関数が拒否されたらその位置を null にします。
  // 破棄した拒否理由はデバッグレベルでログに残し、
  // 予期せず null が返ったワークフローを調べる運用者が、
  // レート制限やモデル停止などの起動失敗、パイプラインの段階での
  // 例外、関数がシリアライズできない値を返した場合を区別できるようにします。
  // これらは仕様により、スクリプトにはすべて同じ null として現れます。
  // どの経路だったかを運用者が知る手段はこのログであり、
  // スクリプトに対する戻り値の仕様は変わりません。
  return settled.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    const reason = r.reason as { message?: unknown };
    debugLogger.warn(
      `Workflow thunk at index ${i} rejected: ${String(reason?.message ?? r.reason)}`,
    );
    return null;
  });
}

/**
 * Build the host-side `parallel(thunks)` impl. Each thunk is a vm-realm
 * function whose agent() calls throttle through the per-run concurrency window
 * at the dispatch layer. A thunk that rejects, or resolves to a non-JSON-
 * serializable value, becomes `null` at its index (errors-as-data). `parallel()`
 * itself rejects when given invalid arguments (non-array, more than
 * `WORKFLOW_BATCH_LIMIT` thunks, non-function element) before any thunk
 * runs, when the run is aborted, or when a token/agent-cap or container
 * policy gate refuses a dispatch. The sandbox wrapper revives the result array
 * into the vm realm (per-element JSON round-trip) — this host array never
 * reaches the script directly.
 *
 * 日本語
 * ホスト側の parallel(thunks) を構築します。各関数は VM 内の関数です。そこからの agent() は起動を扱う層で、実行ごとの同時実行枠による制限を受けます。関数の拒否や JSON にシリアライズできない結果は元の位置の null に変換します。配列でない場合、関数の数が WORKFLOW_BATCH_LIMIT を超える場合、関数でない要素がある場合は、一つも実行せずに parallel() を拒否します。実行が中止された場合や、トークン・エージェント数の上限やコンテナーのポリシーによって起動を拒否した場合も同様です。サンドボックスのラッパーが各結果を JSON 経由で VM 側へ復元し、ホスト側の配列自体はスクリプトに渡しません。
 */
function makeParallelImpl(
  signal: AbortSignal | undefined,
  dependencyContext: AsyncLocalStorage<{ tails: string[] }>,
): (thunks: Array<() => Promise<unknown>>) => Promise<unknown[]> {
  return (thunks) => {
    if (!Array.isArray(thunks)) {
      return Promise.reject(
        new Error(
          'parallel() expects an array of thunks (functions returning promises).',
        ),
      );
    }
    let batch: unknown[];
    try {
      batch = snapshotBatch('parallel() thunks', thunks);
    } catch (error) {
      return Promise.reject(error);
    }
    for (let i = 0; i < batch.length; i++) {
      if (typeof batch[i] !== 'function') {
        return Promise.reject(
          new Error(
            'parallel() expects an array of functions, not values — wrap each ' +
              'call: parallel([() => agent(...), () => agent(...)]).',
          ),
        );
      }
    }
    const parent = dependencyContext.getStore();
    const inheritedTails = parent?.tails ?? [];
    const branches = (batch as Array<() => Promise<unknown>>).map((thunk) => {
      const store = { tails: [...inheritedTails] };
      return {
        store,
        thunk: () => dependencyContext.run(store, thunk),
      };
    });
    return settleToNullArray(
      branches.map(({ thunk }) => thunk),
      signal,
    ).then((result) => {
      if (parent && branches.length > 0) {
        parent.tails = mergeFanoutTails(
          parent.tails,
          inheritedTails,
          branches.flatMap(({ store }) => store.tails),
        );
      }
      return result;
    });
  };
}

/**
 * Build the host-side `pipeline(items, ...stages)` impl as parallel-of-chains.
 *
 * Each item becomes one chain that runs the stages in sequence — staggered,
 * with NO barrier between stages, so item A can be in stage 3 while item B is
 * still in stage 1. Stage callbacks receive `(prev, item, idx)`; the first
 * stage's `prev` is the item itself. An ordinary stage error, a `null`, or a
 * non-JSON-serializable value drops that item to `null` and skips its remaining
 * stages, leaving other items unaffected. A token/agent-cap refusal rejects
 * the batch. Items and stages are each bounded by `WORKFLOW_BATCH_LIMIT`; a
 * longer list rejects the call before any stage runs. Concurrency is bounded
 * at the dispatch layer, and the result array shares parallel()'s
 * per-element vm-realm revival.
 *
 * 日本語
 * ホスト側の pipeline(items, ...stages) は、項目ごとの逐次処理を並行に進めます。
 * 各項目は段階を順に実行します。項目同士は段階の切り替えを待たないため、項目 A が第 3 段階を実行中でも項目 B がまだ第 1 段階にいることがあります。コールバックは (prev, item, idx) を受け取り、最初の段階の prev は項目自身です。段階が通常のエラー、null、または JSON にシリアライズできない値を返したら、その項目を null にして残りの段階を省きます。ほかの項目には影響しません。トークンやエージェント数の上限による拒否はバッチ全体を拒否します。項目と段階はそれぞれ WORKFLOW_BATCH_LIMIT までで、長すぎるならどの段階も実行せず拒否します。同時実行は起動を扱う層で制限し、結果配列は parallel() と同じように要素ごとに VM 側で復元します。
 */
function makePipelineImpl(
  signal: AbortSignal | undefined,
  dependencyContext: AsyncLocalStorage<{ tails: string[] }>,
): (
  items: unknown[],
  ...stages: Array<
    (prev: unknown, item: unknown, idx: number) => Promise<unknown>
  >
) => Promise<unknown[]> {
  return (items, ...stages) => {
    if (!Array.isArray(items)) {
      return Promise.reject(
        new Error(
          'pipeline() expects an array of items as its first argument.',
        ),
      );
    }
    let batch: unknown[];
    try {
      batch = snapshotBatch('pipeline() items', items);
      snapshotBatch('pipeline() stages', stages);
    } catch (error) {
      return Promise.reject(error);
    }
    for (const s of stages) {
      if (typeof s !== 'function') {
        return Promise.reject(
          new Error(
            'pipeline() stages must be functions: ' +
              'pipeline(items, item => ..., result => ...).',
          ),
        );
      }
    }
    const parent = dependencyContext.getStore();
    const inheritedTails = parent?.tails ?? [];
    const branches = batch.map((item, idx) => {
      const store = { tails: [...inheritedTails] };
      return {
        store,
        thunk: () =>
          dependencyContext.run(store, () =>
            runPipelineChain(item, idx, stages),
          ),
      };
    });
    return settleToNullArray(
      branches.map(({ thunk }) => thunk),
      signal,
    ).then((result) => {
      if (parent && branches.length > 0) {
        parent.tails = mergeFanoutTails(
          parent.tails,
          inheritedTails,
          branches.flatMap(({ store }) => store.tails),
        );
      }
      return result;
    });
  };
}

/**
 * Copy one `parallel()` / `pipeline()` list into a host array after checking
 * its length against the batch limit. The length is read once and every later
 * loop runs over the copy, so a Proxy whose length changes, or a custom
 * iterator or `map`, cannot stretch the batch past the check. Holes stay
 * holes: the copy is shallow and keeps the input's sparse positions.
 *
 * 日本語
 * parallel() または pipeline() の一つのリストについて、長さがバッチの上限以内か確認してからホスト側の配列へ浅く複製します。長さの取得は一度だけで、その後の処理はコピーを参照して、入力が変化しても検証済みの範囲内を処理します。疎な配列の穴は元の位置のまま残します。
 */
function snapshotBatch(list: string, input: ArrayLike<unknown>): unknown[] {
  let length: unknown;
  try {
    length = input.length;
  } catch {
    length = undefined;
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw new Error(`${list} must be an array with a readable length.`);
  }
  if (length > WORKFLOW_BATCH_LIMIT) {
    throw new Error(describeOversizedBatch(list, length));
  }
  const batch: unknown[] = new Array(length);
  for (let i = 0; i < length; i++) {
    if (i in input) batch[i] = input[i];
  }
  return batch;
}

function mergeFanoutTails(
  currentParentTails: readonly string[],
  inheritedTails: readonly string[],
  branchTails: readonly string[],
): string[] {
  const inherited = new Set(inheritedTails);
  // A dispatching branch always ends on its fresh dispatch id; a branch that
  // never dispatched still carries its inherited seed. Merging that seed back
  // would re-inject ancestor ids as redundant transitive dependsOn edges —
  // unless no branch dispatched at all, where the inherited tails must pass
  // through unchanged (same contract as an empty fan-out).
  //
  // 日本語
  // 起動を行った分岐の末尾は、自身が新しく発行した起動 ID になります。
  // 起動しなかった分岐には、引き継いだ起点がそのまま残ります。
  // その起点を結果に戻すと、祖先の ID を重複する推移的な dependsOn の辺として再追加します。
  // 一つの分岐も起動しなかった場合だけ、引き継いだ末尾の ID を
  // 空の並行起動と同じようにそのまま渡します。
  const newBranchTails = branchTails.filter((tail) => !inherited.has(tail));
  const merged =
    newBranchTails.length > 0
      ? [
          ...newBranchTails,
          ...currentParentTails.filter((tail) => !inherited.has(tail)),
        ]
      : currentParentTails;
  return Array.from(new Set(merged));
}

/**
 * Run one item through every stage in order. `null` is the universal drop
 * sentinel: a stage that returns `null` (or throws — surfaced as a rejection
 * that the batch maps to `null`) short-circuits the rest of the chain.
 *
 * 日本語
 * 一つの項目を全段階に順番に通します。null は残りを処理しないことを表す共通の値です。段階が null を返すか例外を投げた場合は、それ以降の段階を実行しません。例外は拒否として伝え、一括処理が結果の null に変換します。
 */
async function runPipelineChain(
  item: unknown,
  idx: number,
  stages: Array<
    (prev: unknown, item: unknown, idx: number) => Promise<unknown>
  >,
): Promise<unknown> {
  let prev: unknown = item;
  for (const stage of stages) {
    if (prev === null) break;
    prev = await stage(prev, item, idx);
  }
  return prev;
}

/**
 * Duck-typed message extraction. `instanceof Error` is realm-local; vm-realm
 * Errors raised inside the sandbox are NOT instances of host Error from the
 * orchestrator's perspective, so the standard `err instanceof Error ?
 * err.message : String(err)` pattern produces "Error: msg" via toString().
 * This helper falls back to the .message property regardless of realm.
 *
 * 日本語
 * 実行領域にかかわらず message の有無で本文を抽出します。instanceof Error は同じ実行領域でしか一致しません。サンドボックス内で発生した VM の Error は、起動管理からはホスト側の Error のインスタンスに見えず、err instanceof Error ? err.message : String(err) では toString() が "Error: msg" を返します。この処理は実行領域を問わず .message を読みます。
 */
function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message: unknown }).message;
    if (typeof m === 'string') return m;
    return String(m);
  }
  return String(err);
}
