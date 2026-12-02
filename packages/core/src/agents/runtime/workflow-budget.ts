/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * ワークフローのスクリプトが参照する budget と、その予算の判定です。
 * budget.total は次の優先順で決まります。
 * 1. ターンの目標。ユーザーメッセージの +500k のような指定です（core/turn-budget.ts）。spent() はターン開始後、セッションに計上した全ての出力トークンを数えます。メインループと他のワークフローのエージェントも含まれるため、スクリプトはユーザーが指定したターンの予算を基に同時に起動する規模を決められます。
 * 2. QWEN_CODE_MAX_TOKENS_PER_WORKFLOW。運用者が設定する実行単位の上限です。spent() はこの実行から起動したエージェント自身の使用量だけを数えます。
 * どちらもなければ total は null、remaining() は Infinity です。ターンが分かる場合は、その使用量を引き続き spent() で返します。
 * どの設定を使っても、runSpent() はこの実行自身のエージェントの使用量、runCap() はこの実行だけに適用する上限を返します。実行レジストリ、/workflows、スナップショットはこれらを表示します。
 * この予算は厳格な上限ではありません。countedDispatch は起動を受け付けたときと実行枠を取得したときに確認し、事前にはトークンを予約しません。進行中のエージェントは使用を続けるため、おおむね「（同時実行枠 − 1）× 起動一回あたりの使用量」だけ超えることがあり、ターン予算は並行するメインループの分も超え得ます。
 * 実装はホストの実行領域にあり、workflow-sandbox.ts が VM の領域内のラッパーを通してスクリプトへ公開します。ホストの機能を直接参照できないようにし、runSpent() と runCap() もスクリプトには公開しません。
 * @fileoverview The `budget` a workflow script reads, and the gate behind it.
 *
 * `budget.total` comes from one of two places, in this order:
 *
 *  1. The turn's target — a `+500k`-style directive in the user's message
 *     (`core/turn-budget.ts`). `spent()` then counts every output token the
 *     session has been charged since that turn started: the main loop and
 *     every agent of every workflow, not only this run. That is what lets a
 *     script size its fan-out to what the user said the turn may cost.
 *  2. `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW` — an operator's cap on one run.
 *     `spent()` stays this run's own agents, as the variable has always
 *     documented.
 *
 * With neither, `total` is `null` and `remaining()` is `Infinity`; `spent()`
 * still reports the turn's spend when a turn is known.
 *
 * Whatever the source, `runSpent()` is this run's own agents and `runCap()`
 * is the cap that applies to this run alone. The run registry, `/workflows`
 * and snapshots show those, so a run's numbers never include another run's
 * or the main loop's tokens.
 *
 * The gate is a soft one: `countedDispatch` checks it at dispatch entry and
 * again at slot acquisition, it reserves nothing up front, and agents already
 * in flight keep spending. A run can overshoot by roughly
 * `(concurrency_window − 1) × per_dispatch_tokens`, and a turn target also by
 * whatever the main loop spends alongside.
 *
 * Realm boundary: the impl is host-realm; the sandbox bridge wraps it
 * in a vm-realm shim (workflow-sandbox.ts) so the script sees a
 * vm-realm view whose `.constructor.constructor` cannot reach host
 * primitives — same defense as T1/T8/T14 budget stubs. `runSpent()` and
 * `runCap()` are not bridged.
 */

import type { Config } from '../../config/config.js';
import { MAX_TURN_BUDGET_TOKENS } from '../../core/turn-budget.js';
import { uiTelemetryService } from '../../telemetry/uiTelemetry.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../../utils/env.js';
import type { WorkflowBudget } from './workflow-sandbox.js';

const debugLogger = createDebugLogger('WORKFLOW_BUDGET');

export const MAX_TOKENS_PER_WORKFLOW_ENV = 'QWEN_CODE_MAX_TOKENS_PER_WORKFLOW';

/**
 * Absolute upper bound on a token cap. Even an operator who sets
 * `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW=999999999` cannot exceed this — protects
 * against a fat-finger / misconfig that would silently uncap a workflow. The
 * same ceiling bounds a turn directive (`MAX_TURN_BUDGET_TOKENS`).
 *
 * 日本語
 * トークン上限の絶対上限です。QWEN_CODE_MAX_TOKENS_PER_WORKFLOW の過大な設定によって実質的に無制限になることを防ぎます。ターンの指定（MAX_TURN_BUDGET_TOKENS）にも同じ上限を適用します。
 */
export const HARD_MAX_TOKENS_CEILING = MAX_TURN_BUDGET_TOKENS;

/**
 * Resolve the per-run output-token ceiling, honoring
 * `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW`. Returns `null` when the env is
 * unset or empty — null is the "no target" sentinel that
 * `budget.total === null` consumers gate on.
 *
 * A non-integer override, a value `< 1` (notably `0` and negative
 * numbers), or a non-numeric string is rejected with a debug warning
 * and falls back to `null` — i.e. treated as "no cap" rather than
 * crashing. This matches the `resolveMaxAgentsPerRun` fall-back policy
 * and means `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW=0` does NOT disable
 * workflows; operators wanting "no agents may run" should disable the
 * tool entirely via `QWEN_CODE_DISABLE_WORKFLOWS=1` instead. An
 * override above `HARD_MAX_TOKENS_CEILING` is clamped (with a debug
 * warning).
 *
 * 日本語
 * QWEN_CODE_MAX_TOKENS_PER_WORKFLOW を参照して、実行ごとの出力トークン上限を解決します。環境変数が未設定か空なら null を返します。budget.total === null を確認する呼び出し元に「目標なし」を伝える値です。
 * 整数でない値、1 未満の値、数値でない文字列はデバッグの警告を出して拒否し、落とさず null に戻します。resolveMaxAgentsPerRun と同じ代替処理です。0 を指定してもワークフローは無効になりません。運用者が実行を禁止する場合は QWEN_CODE_DISABLE_WORKFLOWS=1 を使います。HARD_MAX_TOKENS_CEILING より大きい値は警告を出して上限へ丸めます。
 */
export function resolveMaxTokensPerWorkflow(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env[MAX_TOKENS_PER_WORKFLOW_ENV];
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  // Parse through the shared helper so only plain decimal integers are
  // accepted; Number() alone would let "0x2BF20"/"1e6"/"5.0" slip through.
  //
  // 日本語
  // 共通の処理を通し、通常の十進整数表記だけを受け付けます。
  // Number() だけでは "0x2BF20"、"1e6"、"5.0" も数値に変換してしまいます。
  const parsed = parsePositiveIntegerEnv(raw, 0);
  if (parsed < 1) {
    debugLogger.warn(
      `Invalid ${MAX_TOKENS_PER_WORKFLOW_ENV}=${JSON.stringify(raw)}, ` +
        `treating as unset (no cap)`,
    );
    return null;
  }
  if (parsed > HARD_MAX_TOKENS_CEILING) {
    debugLogger.warn(
      `${MAX_TOKENS_PER_WORKFLOW_ENV}=${parsed} exceeds hard ceiling ` +
        `(${HARD_MAX_TOKENS_CEILING}); clamping.`,
    );
    return HARD_MAX_TOKENS_CEILING;
  }
  return parsed;
}

/** Where a budget's `total` came from. （予算の total をどこから取得したかです。） */
export type WorkflowBudgetSource = 'directive' | 'env';

export interface WorkflowBudgetOptions {
  /** Where a non-null `total` came from. Defaults to `'env'`. （null 以外の total の出所です。既定は 'env' です。） */
  source?: WorkflowBudgetSource;
  /**
   * Output tokens the session has been charged since the turn started. Given
   * when a turn is known; `spent()` reads it unless the source is `'env'`.
   *
   * 日本語
   * ターンが始まって以降にセッションへ計上された出力トークン数です。ターンが分かる場合に渡し、出所が 'env' でなければ spent() が参照します。
   */
  turnSpent?: () => number;
  /** The directive text that set a `'directive'` total, for display. （表示用に、'directive' の total を設定した指定の文字列です。） */
  directiveText?: string;
}

/**
 * One run's view of the token budget. Single instance per run, shared with a
 * nested `workflow()`. `total` is fixed at construction; the script sees no
 * setter.
 *
 * Threading: workflows are single-threaded JS, so the counter has no
 * synchronisation primitive — every `recordSpent` happens on the host
 * event loop between dispatch resolutions.
 *
 * 日本語
 * トークン予算を一回のワークフロー実行から参照するためのオブジェクトです。一実行に一つだけ作り、入れ子の workflow() とも共有します。total は構築時に確定し、スクリプトにはセッターを公開しません。
 * ワークフローは単一スレッドで動く JavaScript です。recordSpent は全て、起動の結果を処理する合間にホストのイベントループで実行するため、カウンターに同期機構はありません。
 */
export class WorkflowBudgetImpl implements WorkflowBudget {
  readonly total: number | null;
  readonly source: WorkflowBudgetSource | undefined;
  readonly directiveText: string | undefined;
  private readonly turnSpent: (() => number) | undefined;
  private _runSpent: number;

  constructor(total: number | null, options: WorkflowBudgetOptions = {}) {
    this.total = total;
    this.source = total === null ? undefined : (options.source ?? 'env');
    this.directiveText =
      this.source === 'directive' ? options.directiveText : undefined;
    this.turnSpent = options.turnSpent;
    this._runSpent = 0;
  }

  /**
   * What the gate and the script measure against `total`: the turn's spend,
   * unless the total is an operator's per-run cap.
   *
   * 日本語
   * 予算の判定とスクリプトが total に対して比較する値です。total が運用者の実行単位の上限である場合を除き、ターンの使用量を使います。
   */
  spent(): number {
    if (this.source !== 'env' && this.turnSpent) return this.turnSpent();
    return this._runSpent;
  }

  /** Output tokens this run's own agents reported. （この実行のエージェント自身が報告した出力トークン数です。） */
  runSpent(): number {
    return this._runSpent;
  }

  /** The cap on this run alone: only an operator's env cap is per run. （この実行にだけかかる上限です。運用者が環境変数で設定した上限だけが実行単位です。） */
  runCap(): number | null {
    return this.source === 'env' ? this.total : null;
  }

  remaining(): number {
    if (this.total === null) return Infinity;
    return Math.max(0, this.total - this.spent());
  }

  /**
   * Host-side increment. NOT exposed to the script — the
   * `WorkflowBudget` interface deliberately omits any setter so a
   * malicious workflow cannot inflate / deflate the budget. Only the
   * production dispatch's `onTokens` callback calls this after a dispatch
   * settles with the agent's output token count.
   *
   * Non-positive deltas are silently dropped (some dispatches return
   * `output_tokens: 0` on early failures); negative deltas would be a
   * caller bug and are also dropped rather than silently rewinding
   * the counter.
   *
   * 日本語
   * ホスト側で使用量を加算します。WorkflowBudget にはセッターがないため、スクリプトから予算の値を変更できません。実運用でこのメソッドを呼ぶのは、起動が終わってエージェントの出力トークン数を受け取ったときの onTokens コールバックだけです。
   * 0 以下の増分は加算しません。早期の失敗で output_tokens: 0 を返す場合があります。負の値は呼び出し元の不具合なので、カウンターを巻き戻さず無視します。
   */
  recordSpent(deltaTokens: number): void {
    if (!Number.isFinite(deltaTokens) || deltaTokens <= 0) return;
    this._runSpent += deltaTokens;
  }

  /** A per-run budget from the environment alone, with no turn. （ターンを使わず、環境変数だけに基づく実行ごとの予算です。） */
  static fromEnv(
    env: Record<string, string | undefined> = process.env,
  ): WorkflowBudgetImpl {
    return new WorkflowBudgetImpl(resolveMaxTokensPerWorkflow(env));
  }

  /**
   * The budget for a run launched now: the turn's directive when the current
   * turn set one, else the env cap, else none. The turn is read once — a run
   * that outlives its turn keeps measuring against the turn it started in.
   *
   * 日本語
   * 今から開始する実行の予算です。現在のターンに指定があればそれを使い、なければ環境変数の上限を使います。どちらもなければ上限なしです。ターンは一度だけ読み込むため、ターンが終わっても実行は起動時のターンに照らして使用量を測り続けます。
   */
  static fromConfig(
    config: Config,
    env: Record<string, string | undefined> = process.env,
  ): WorkflowBudgetImpl {
    const sessionId = config.getSessionId?.();
    const turn =
      sessionId === undefined
        ? null
        : (config.getTurnBudget?.()?.current(sessionId) ?? null);
    const turnSpent = turn
      ? () =>
          Math.max(
            0,
            uiTelemetryService.getTotalOutputTokens(turn.sessionId) -
              turn.outputTokensAtTurnStart,
          )
      : undefined;
    if (turn && turn.budget !== null) {
      return new WorkflowBudgetImpl(turn.budget, {
        source: 'directive',
        turnSpent,
        directiveText: turn.directiveText,
      });
    }
    const envCap = resolveMaxTokensPerWorkflow(env);
    if (envCap !== null) {
      return new WorkflowBudgetImpl(envCap, { source: 'env' });
    }
    return new WorkflowBudgetImpl(null, { turnSpent });
  }
}

/**
 * Thrown when an `agent()` dispatch would exceed `budget.total`. The
 * orchestrator's `countedDispatch` checks `budget.remaining() > 0`
 * BEFORE invoking the dispatch — once thrown, no further LLM calls
 * happen for this run. The script-side catch (if any) sees this as a
 * regular rejection from `await agent(...)`.
 *
 * Carries `runId` so the catch-arm display can identify the offending
 * workflow without parsing the message; `budgetTotal` and `spent`
 * snapshot the budget state at throw-time so logging / UI can render
 * the precise overshoot.
 *
 * Production callers (`WorkflowTool`) format the error message for the
 * LLM-facing tool result via `extractErrorMessage` (the duck-typed
 * extractor — cross-realm `instanceof` is unreliable in the vm-realm
 * sandbox, so we keep the message string self-describing rather than
 * relying on `err.name`).
 *
 * 日本語
 * agent() の起動が budget.total を超える場合に投げます。起動を管理する countedDispatch は起動前に budget.remaining() > 0 を確認します。この例外を投げた後、この実行からの LLM 呼び出しは行いません。スクリプトが catch する場合は await agent(...) の通常の拒否として届きます。
 * runId を保持するので、エラーを表示するときにメッセージを解析せず該当のワークフローを特定できます。budgetTotal と spent は例外を投げた時点の値を保持し、ログや UI に正確な超過量を表示できます。
 * 実運用の呼び出し元（WorkflowTool）は、extractErrorMessage でエラー本文を整形し、LLM 向けのツール結果に含めます。VM の境界をまたぐと instanceof は確実でないため、err.name に依存せずメッセージの文字列だけで内容が分かるようにします。
 */
export class WorkflowBudgetExceededError extends Error {
  override readonly name = 'WorkflowBudgetExceededError';
  readonly runId: string;
  readonly budgetTotal: number;
  readonly spent: number;

  constructor(runId: string, budgetTotal: number, spent: number) {
    // P5 R2 (#14): keep the factual portion only — no advisory tail. A
    // "raise QWEN_CODE_MAX_TOKENS_PER_WORKFLOW or unset it" suffix reaches
    // the LLM via `tool_result` and could coach the model into telling the
    // user how to lift an operator-set cap. Operators looking up the knob
    // can still find it via `MAX_TOKENS_PER_WORKFLOW_ENV` in the debug log
    // site in `countedDispatch`.
    //
    // 日本語
    // P5 R2（#14）では診断に必要な事実だけを残し、対処を促す文言は加えません。
    // tool_result を通じて LLM からさらにユーザーへ
    // 運用者側の設定変更を案内してしまうのを避けるためです。
    // 運用者が設定名を確認したい場合は、countedDispatch のデバッグログに
    // MAX_TOKENS_PER_WORKFLOW_ENV の値が出ます。
    super(
      `Workflow ${runId}: token budget exceeded ` +
        `(${spent} / ${budgetTotal} output tokens). Stopping further agent() calls.`,
    );
    this.runId = runId;
    this.budgetTotal = budgetTotal;
    this.spent = spent;
  }
}
