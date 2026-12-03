/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DefaultHookOutput,
  PreToolUseHookOutput,
  PostToolUseHookOutput,
  SubagentStopHookOutput,
  StopHookOutput,
  UserPromptSubmitHookOutput,
  ElicitationHookOutput,
  ElicitationResultHookOutput,
  PermissionRequestHookOutput,
  PermissionDeniedHookOutput,
  HookEventName,
  type HookDecision,
  type HookOutput,
  type HookExecutionResult,
} from './types.js';
import { runLogger } from '../utils/runLogger.js';
import type { HookAttachment } from '../attachments/types.js';

// 【補足】このファイルの役割:
// - 1 つのイベントで複数のフックが実行されたとき、それぞれの出力（HookOutput）を
//   1 つの結果（AggregatedHookResult）にまとめる「集約器（aggregator）」。
// - hookEventHandler.ts が hookRunner でフックを実行した後に aggregateResults() を呼ぶ。
// - まとめ方の基本方針:
//   * decision は「最も厳しいものが勝つ」（deny > ask > allow）
//   * continue: false / suppressOutput / clearContext は「1 つでも true（停止）なら採用」
//   * reason・systemMessage・additionalContext などの文字列は改行で連結
// - 集約結果は、イベントごとの専用出力クラス（types.ts の PreToolUseHookOutput など）で包んで返す。

// 【補足】複数フックの実行結果をまとめたもの。各フック発火メソッド（hookEventHandler.ts の fireXxxEvent）の戻り値。
export interface AggregatedHookResult {
  success: boolean;
  /** True only when no synchronous or background hooks were dispatched. （同期・バックグラウンドのどちらのフックも実行されなかった場合だけ true） */
  hooksSkipped?: boolean;
  /** Number of hook processes that completed successfully. （正常に完了したフックプロセスの数） */
  successfulHookCount?: number;
  // 【補足】finalOutput: 全フック出力を集約し、イベント専用クラスで包んだもの（出力が 1 つもなければ undefined）。
  // allOutputs: 集約前の各フック出力。errors: 各フックで発生したエラー。totalDuration: 所要時間の合計（ms）。
  finalOutput?: DefaultHookOutput;
  allOutputs: HookOutput[];
  errors: Error[];
  totalDuration: number;
  /**
   * Prebuilt hook attachments produced by hookResultsToAttachments(). Call
   * sites push these into attachmentCtx.pendingHookAttachments so the
   * attachment pipeline can handle transcript rendering and provider
   * normalization consistently.
   *
   * 日本語
   * hookResultsToAttachments()（hookAttachmentHelpers.ts）が生成した事前構築済みのフック添付。
   * 呼び出し側はこれを attachmentCtx.pendingHookAttachments に追加し、添付パイプラインが
   * トランスクリプトへの描画とプロバイダー向け正規化を一貫して扱えるようにする。
   */
  pendingAttachments?: HookAttachment[];
}

// 【補足】以下 2 つは「番兵（sentinel）値」と呼ばれる定数オブジェクト。Object.freeze で凍結し、
// 共有インスタンスを誤って書き換えられないようにしている。
/** Sentinel returned when a hook fire-method fails unexpectedly. （フック発火メソッドが想定外に失敗したときに返す番兵値） */
export const EMPTY_FAILED_HOOK_RESULT: AggregatedHookResult = Object.freeze({
  success: false,
  successfulHookCount: 0,
  allOutputs: [],
  errors: [],
  totalDuration: 0,
});

/** Sentinel returned when no hooks are registered or the hook system is disabled. （フックが 1 つも登録されていない、またはフックシステムが無効なときに返す番兵値） */
export const EMPTY_SUCCESS_HOOK_RESULT: AggregatedHookResult = Object.freeze({
  success: true,
  hooksSkipped: true,
  successfulHookCount: 0,
  allOutputs: [],
  errors: [],
  totalDuration: 0,
});

/**
 * Build a deny result for PreToolUse fail-closed scenarios (system exceptions).
 * The finalOutput carries a 'deny' decision so that upstream evaluatePreToolUseHook
 * treats it as a blocking error.
 *
 * 日本語
 * PreToolUse の「フェイルクローズ（fail-closed）」シナリオ（システム例外）用の拒否結果を作る。
 * finalOutput に 'deny' の判定を載せるので、上流の evaluatePreToolUseHook はこれを
 * ブロッキングエラーとして扱う。
 * 【補足】フェイルクローズとは「フック処理自体が壊れたら、安全側に倒してツール実行を拒否する」方針。
 * ツール実行前のセキュリティチェック用フックが例外で素通りになるのを防ぐ。
 */
export function buildPreToolUseDenyResult(
  reason: string,
): AggregatedHookResult {
  const denyOutput = new PreToolUseHookOutput({ decision: 'deny', reason });
  return {
    success: false,
    successfulHookCount: 0,
    finalOutput: denyOutput,
    allOutputs: [{ decision: 'deny', reason }],
    errors: [new Error(reason)],
    totalDuration: 0,
  };
}

/**
 * Check if an aggregated hook result contains a blocking decision.
 * Used by ConfigChange callers to decide whether to apply or skip a change.
 *
 * 日本語
 * 集約済みフック結果にブロッキング判定（deny）が含まれているかを調べる。
 * ConfigChange（設定変更）イベントの呼び出し側が、変更を適用するかスキップするかを決めるのに使う。
 * 【補足】集約後の finalOutput だけでなく、個々の出力も 1 つずつ確認している。
 */
export function hasBlockingResult(result: AggregatedHookResult): boolean {
  if (result.finalOutput?.isBlockingDecision()) {
    return true;
  }
  return result.allOutputs.some((o) =>
    new DefaultHookOutput(o).isBlockingDecision(),
  );
}

/**
 * Whether a hook execution should count as having done its job.
 *
 * `outcome` takes precedence over `success` (see `HookExecutionResult`): agent
 * hooks report `success: true` alongside a `cancelled` or `blocking` outcome, and
 * callers that own a resource must not read those as work completed.
 *
 * 日本語
 * フックの実行が「役目を果たした」とみなせるかどうか。
 *
 * `outcome` は `success` より優先される（`HookExecutionResult` 参照）。エージェント型フックは
 * `cancelled` や `blocking` の outcome と一緒に `success: true` を返すことがあり、リソースを
 * 管理する呼び出し側はそれを「作業完了」と読んではならない。
 */
function countsAsSuccessfulHook(result: HookExecutionResult): boolean {
  return result.outcome ? result.outcome === 'success' : result.success;
}

/**
 * Hook aggregator that merges results from multiple hooks using event-specific strategies
 *
 * 日本語
 * イベントごとの戦略で、複数フックの結果をマージする集約器。
 */
export class HookAggregator {
  /**
   * Aggregate results from multiple hook executions
   *
   * 日本語
   * 複数のフック実行結果を集約する。
   * 【補足】手順:
   *   1. 全結果から出力（output）・エラー・所要時間を集める。
   *   2. 出力が 1 つ以上あれば mergeWithOrDecision() で 1 つの HookOutput にマージ。
   *   3. createSpecificHookOutput() でイベント専用クラスに包む。
   *   4. success はエラーが 0 件かどうか。
   */
  aggregateResults(
    results: HookExecutionResult[],
    eventName: HookEventName,
  ): AggregatedHookResult {
    const allOutputs: HookOutput[] = [];
    const errors: Error[] = [];
    let totalDuration = 0;

    // Collect all outputs and errors
    // すべての出力とエラーを集める
    for (const result of results) {
      totalDuration += result.duration;

      if (result.error) {
        errors.push(result.error);
      }

      if (result.output) {
        allOutputs.push(result.output);
      }
    }

    // Merge outputs using OR-decision strategy
    // OR 判定戦略（どれか 1 つでもブロックならブロック）で出力をマージする
    const mergedOutput =
      allOutputs.length > 0
        ? this.mergeWithOrDecision(allOutputs, eventName)
        : undefined;
    const finalOutput = mergedOutput
      ? this.createSpecificHookOutput(mergedOutput, eventName)
      : undefined;

    return {
      success: errors.length === 0,
      successfulHookCount: results.filter(countsAsSuccessfulHook).length,
      finalOutput,
      allOutputs,
      errors,
      totalDuration,
    };
  }

  /**
   * Merge outputs with OR decision logic and message concatenation
   *
   * 日本語
   * OR 判定ロジックとメッセージ連結で出力をマージする。
   * 【補足】例: フック A が {decision:'allow'}、フック B が {decision:'deny', reason:'危険'} を返した場合、
   * マージ結果は {decision:'deny', reason:'危険', hookName: B の名前} になる（deny が優先）。
   * 【補足】HookDecision には 'defer' もあるが、このマージでは deny/ask/allow 以外は無視される。
   */
  private mergeWithOrDecision(
    outputs: HookOutput[],
    eventName?: HookEventName,
  ): HookOutput {
    const merged: HookOutput = {
      continue: true,
      suppressOutput: false,
    };

    const messages: string[] = [];
    const reasons: string[] = [];
    const systemMessages: string[] = [];
    const stdoutContents: string[] = [];
    const additionalContexts: string[] = [];
    const modelInjections: string[] = [];

    let hasBlockDecision = false;

    for (const output of outputs) {
      if (output.continue === false) {
        merged.continue = false;
        if (output.stopReason) {
          messages.push(output.stopReason);
        }
      }

      // permissionDecision always overrides the top-level decision within the
      // same hook output, then participates in the cross-hook priority merge.
      // This only applies to PreToolUse events.
      // 同じフック出力の中では、permissionDecision が常にトップレベルの decision を上書きし、
      // その後でフック間の優先度マージに参加する。これは PreToolUse イベントにだけ適用される。
      let effectiveDecision: HookDecision = output.decision;
      if (eventName === HookEventName.PreToolUse && output.hookSpecificOutput) {
        const pd = output.hookSpecificOutput['permissionDecision'];
        if (pd === 'allow' || pd === 'deny' || pd === 'ask') {
          effectiveDecision = pd;
        }
      }

      // Decision priority: deny > ask > allow > undefined
      // 判定の優先度: deny > ask > allow > undefined
      if (effectiveDecision === 'deny') {
        hasBlockDecision = true;
        merged.decision = 'deny';
        // Preserve attribution from the blocking hook
        // ブロックしたフックの名前・コマンドを記録しておく（どのフックが拒否したかを表示するため）
        merged.hookName = output.hookName;
        merged.hookCommand = output.hookCommand;
      } else if (effectiveDecision === 'ask') {
        // Ask decision is only set if no blocking decision was found so far
        // ask は、それまでにブロック判定が見つかっていない場合にだけ設定する
        if (!hasBlockDecision) {
          merged.decision = effectiveDecision;
        }
      } else if (effectiveDecision === 'allow') {
        // Weakest signal — does not override deny or ask.
        // 最も弱いシグナル。deny や ask を上書きしない。
        if (!merged.decision) {
          merged.decision = 'allow';
          merged.hookName = output.hookName;
          merged.hookCommand = output.hookCommand;
        }
      }

      if (output.reason) {
        reasons.push(output.reason);
      }

      if (output.modelInjection) {
        modelInjections.push(output.modelInjection);
      }

      // permissionDecisionReason supplements the reason when the top-level
      // decision field wasn't the source of the effective decision.
      // This fallback only applies to PreToolUse events.
      // トップレベルの decision が実効判定の出どころでなかった場合（＝permissionDecision 由来の場合）、
      // permissionDecisionReason を reason の代わりとして補う。このフォールバックは PreToolUse のみ。
      if (
        !output.reason &&
        eventName === HookEventName.PreToolUse &&
        effectiveDecision !== output.decision &&
        output.hookSpecificOutput
      ) {
        const pdr = output.hookSpecificOutput['permissionDecisionReason'];
        if (typeof pdr === 'string') {
          reasons.push(pdr);
        }
      }

      if (output.systemMessage) {
        if (output.suppressOutput) {
          // suppressOutput prevents systemMessage from reaching the UI feed.
          // suppressOutput が true だと systemMessage は UI に表示されない（デバッグログにだけ残す）。
          runLogger.debug(
            `Hook systemMessage suppressed (suppressOutput=true): ${output.systemMessage}`,
          );
        } else {
          systemMessages.push(output.systemMessage);
        }
      }

      // Collect stdoutContent (shell hook raw stdout)
      // stdoutContent（シェルフックの生の stdout）を集める
      if (output.stdoutContent) {
        if (output.suppressOutput) {
          runLogger.debug(
            `Hook stdoutContent suppressed (suppressOutput=true): ${output.stdoutContent.slice(0, 100)}`,
          );
        } else {
          stdoutContents.push(output.stdoutContent);
        }
      }

      // suppressOutput: any true wins
      // suppressOutput: 1 つでも true があれば true
      if (output.suppressOutput) {
        merged.suppressOutput = true;
      }

      // Handle clearContext (any true wins) - for SubagentStop hooks
      // clearContext の処理（1 つでも true があれば true）。SubagentStop フック用。
      if (output.hookSpecificOutput?.['clearContext'] === true) {
        merged.hookSpecificOutput = {
          ...(merged.hookSpecificOutput || {}),
          clearContext: true,
        };
      }

      // Merge hookSpecificOutput (excluding clearContext which is handled above)
      // hookSpecificOutput をマージする（上で処理済みの clearContext は除く）。
      // 【補足】分割代入 `{ clearContext: _clearContext, ...rest }` で clearContext だけを取り除いた
      // 残りを得ている。同じキーは後のフックの値で上書きされる（後勝ち）。
      // これにより、後のフックの clearContext: false で先の true が消されることを防いでいる。
      if (output.hookSpecificOutput) {
        const { clearContext: _clearContext, ...restSpecificOutput } =
          output.hookSpecificOutput;
        merged.hookSpecificOutput = {
          ...(merged.hookSpecificOutput || {}),
          ...restSpecificOutput,
        };
      }

      // Collect additional context from hook-specific outputs
      // hookSpecificOutput から追加コンテキスト（additionalContext）を集める
      this.extractAdditionalContext(output, additionalContexts);
    }

    // Strip permissionDecision from merged hookSpecificOutput — it was already
    // promoted to effectiveDecision during the priority merge above. Leaving it
    // would cause PreToolUseHookOutput's constructor to re-override the merged
    // top-level decision, breaking deny > allow priority.
    // マージ後の hookSpecificOutput から permissionDecision を取り除く。これは上の優先度マージの
    // 段階ですでに effectiveDecision へ昇格済みである。残しておくと PreToolUseHookOutput の
    // コンストラクタがマージ済みのトップレベル decision を再び上書きしてしまい、
    // deny > allow の優先順位が崩れる。
    // 【補足】例: A が permissionDecision:'deny'、B が permissionDecision:'allow' の場合、
    // スプレッドの後勝ちで hookSpecificOutput.permissionDecision は 'allow' になってしまうため削除が必要。
    if (merged.hookSpecificOutput) {
      delete merged.hookSpecificOutput['permissionDecision'];
      delete merged.hookSpecificOutput['permissionDecisionReason'];
    }

    // Merge messages
    // 各種メッセージを改行区切りで連結する
    if (messages.length > 0) {
      merged.stopReason = messages.join('\n');
    }

    if (reasons.length > 0) {
      merged.reason = reasons.join('\n');
    }

    if (systemMessages.length > 0) {
      merged.systemMessage = systemMessages.join('\n');
    }

    if (stdoutContents.length > 0) {
      merged.stdoutContent = stdoutContents.join('\n');
    }

    if (modelInjections.length > 0) {
      merged.modelInjection = modelInjections.join('\n');
    }

    // Add merged additional context
    // マージした追加コンテキストを hookSpecificOutput に設定する
    if (additionalContexts.length > 0) {
      merged.hookSpecificOutput = {
        ...(merged.hookSpecificOutput || {}),
        additionalContext: additionalContexts.join('\n'),
      };
    }

    return merged;
  }

  /**
   * Create the appropriate specific hook output class based on event type
   *
   * 日本語
   * イベント種別に応じた専用のフック出力クラスを生成する。
   * 【補足】専用クラスは、そのイベント固有の hookSpecificOutput の解釈メソッド
   * （例: UserPromptSubmitHookOutput.getSessionTitle()）を持つ。該当がなければ DefaultHookOutput。
   */
  private createSpecificHookOutput(
    output: HookOutput,
    eventName: HookEventName,
  ): DefaultHookOutput {
    switch (eventName) {
      case HookEventName.PreToolUse:
        return new PreToolUseHookOutput(output);
      case HookEventName.PostToolUse:
        return new PostToolUseHookOutput(output);
      case HookEventName.SubagentStop:
        return new SubagentStopHookOutput(output);
      case HookEventName.Stop:
        return new StopHookOutput(output);
      case HookEventName.UserPromptSubmit:
        return new UserPromptSubmitHookOutput(output);
      case HookEventName.Elicitation:
        return new ElicitationHookOutput(output);
      case HookEventName.ElicitationResult:
        return new ElicitationResultHookOutput(output);
      case HookEventName.PermissionRequest:
        return new PermissionRequestHookOutput(output);
      case HookEventName.PermissionDenied:
        return new PermissionDeniedHookOutput(output);
      default:
        return new DefaultHookOutput(output);
    }
  }

  /**
   * Extract additional context from hook-specific outputs
   *
   * 日本語
   * hookSpecificOutput から追加コンテキストを取り出し、contexts 配列に追加する。
   */
  private extractAdditionalContext(
    output: HookOutput,
    contexts: string[],
  ): void {
    const specific = output.hookSpecificOutput;
    if (!specific) {
      return;
    }

    // Extract additionalContext from various hook types
    // 各種フックの additionalContext を取り出す（文字列の場合のみ）
    if (
      'additionalContext' in specific &&
      // eslint-disable-next-line eslint-js/no-restricted-syntax
      typeof specific['additionalContext'] === 'string'
    ) {
      contexts.push(specific['additionalContext']);
    }
  }
}
