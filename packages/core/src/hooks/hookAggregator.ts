/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HookEventName,
  HookType,
  DefaultHookOutput,
  PreToolUseHookOutput,
  PostToolUseHookOutput,
  PostToolUseFailureHookOutput,
  UserPromptExpansionHookOutput,
  PostToolBatchHookOutput,
  StopHookOutput,
  PermissionRequestHookOutput,
  isToolArtifactLike,
  toUpdatedToolInput,
} from './types.js';
import type { HookOutput, HookExecutionResult } from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('HOOK_AGGREGATOR');

// 【補足】このファイルの役割: 1 つのイベントに対して複数のフックが実行されたとき、それぞれの出力（HookOutput）を
// イベント種別ごとの規則で 1 つの最終出力（finalOutput）にまとめる（集約する）。
// 主な呼び出し元: packages/core/src/hooks/hookSystem.ts（new HookAggregator()）→ hookEventHandler.ts の
// aggregateResults() 呼び出し、packages/cli/src/serve/hosted-hook-session.ts。
// 集約の基本方針は「安全側（より制限的な判断）が勝つ」: block/deny は 1 つでもあればブロック、continue:false が優先、
// PreToolUse の permissionDecision は deny > ask > allow の順位で決める。
// 集約結果は createSpecificHookOutput でイベント別のクラス（PreToolUseHookOutput 等）に包まれ、
// 呼び出し側はそのメソッド（getUpdatedInput() など）で結果を読み取る。

/**
 * Ranking for PreToolUse `hookSpecificOutput.permissionDecision` values.
 * Higher rank wins when multiple hooks match the same tool call, so a
 * `deny` can never be silently overridden by another hook's `allow`.
 *
 * 日本語
 * PreToolUse の `hookSpecificOutput.permissionDecision` 値の順位付け。
 * 同じツール呼び出しに複数のフックがマッチした場合は順位の高い方が勝つので、
 * あるフックの `deny` が別のフックの `allow` で黙って上書きされることは決してない。
 */
const PERMISSION_DECISION_RANK: Record<'allow' | 'ask' | 'deny', number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

/**
 * Aggregated result from multiple hook executions
 *
 * 日本語
 * 複数のフック実行を集約した結果。
 * 【補足】success: エラーが 1 つも無ければ true / allOutputs: 各フックの出力（一部フィールドを除去済みのこともある）/
 * errors: 失敗したフックのエラー / totalDuration: 各フックの実行時間の合計（ミリ秒）/ finalOutput: 集約後の最終出力。
 */
export interface AggregatedHookResult {
  success: boolean;
  allOutputs: HookOutput[];
  errors: Error[];
  totalDuration: number;
  finalOutput?: HookOutput;
}

/**
 * HookAggregator merges multiple hook outputs using event-specific rules.
 *
 * Different events have different merging strategies:
 * - PreToolUse/PostToolUse: OR logic for decisions, concatenation for messages
 *
 * 日本語
 * HookAggregator は、イベントごとの規則で複数のフック出力をマージする。
 * イベントによってマージ戦略が異なる:
 * - PreToolUse/PostToolUse: 判断（decision）は OR 論理（どれか 1 つがブロックならブロック）、メッセージは連結。
 * 【補足】実際の割り当ては mergeOutputs() の switch を参照（OR 論理 / PermissionRequest 専用 / 単純マージの 3 種）。
 */
export class HookAggregator {
  /**
   * Aggregate results from multiple hook executions
   *
   * 日本語
   * 複数のフック実行結果を集約する。
   * 【補足】処理の流れ:
   *   1. StopFailure は「撃ちっぱなし（fire-and-forget）」なので、出力もエラーも無視して常に成功を返す。
   *   2. 各結果について、エラーを集め、出力を（必要なら一部フィールドを除去して）allOutputs に積む。
   *   3. mergeOutputs() でイベント別にマージし、ツール系イベントでは終了コード 2 を deny に変換する補正を行う。
   */
  aggregateResults(
    results: HookExecutionResult[],
    eventName: HookEventName,
  ): AggregatedHookResult {
    // StopFailure special handling: fire-and-forget, ignore all outputs and errors
    // StopFailure の特別扱い: 撃ちっぱなし（結果を待たない）なので、出力とエラーをすべて無視する。
    if (eventName === HookEventName.StopFailure) {
      let totalDuration = 0;
      for (const result of results) {
        totalDuration += result.duration;
      }
      return {
        success: true, // Always return success （常に成功を返す）
        allOutputs: [],
        errors: [], // Ignore errors （エラーは無視する）
        totalDuration,
        finalOutput: undefined,
      };
    }

    const allOutputs: HookOutput[] = [];
    const errors: Error[] = [];
    let totalDuration = 0;
    const isStopEvent =
      eventName === HookEventName.Stop ||
      eventName === HookEventName.SubagentStop;
    const isToolEvent =
      eventName === HookEventName.PreToolUse ||
      eventName === HookEventName.PostToolUse ||
      eventName === HookEventName.PostToolUseFailure ||
      eventName === HookEventName.PostToolBatch;

    for (const result of results) {
      totalDuration += result.duration;

      if (!result.success && result.error) {
        errors.push(result.error);
      }

      if (result.output) {
        // 【補足】以下の分岐は「失敗したフックの出力のうち、反映してはいけないフィールドを除去する」ためのもの:
        //   (a) ツール系/PreCompact で終了コードが 0・2 以外（＝コマンドの失敗）: 制御用フィールド（continue / decision 等）を除去。
        //       終了コード 2 は「意図的なブロック」の約束なので除外しない。
        //   (b) Stop 系のコマンドフックが non_blocking_error: additionalContext を除去（失敗時の文脈をモデルに渡さない）。
        //   (c) SessionStart / FileChanged の失敗: watchPaths を除去（失敗したフックで監視対象を変えない）。
        if (
          (isToolEvent || eventName === HookEventName.PreCompact) &&
          result.exitCode !== undefined &&
          result.exitCode !== 0 &&
          result.exitCode !== 2
        ) {
          // Keep diagnostics and context without applying a failed command's
          // control decisions.
          // 診断情報とコンテキストは残しつつ、失敗したコマンドの制御判断は適用しない。
          const output = { ...result.output };
          delete output.continue;
          delete output.stopReason;
          delete output.decision;
          delete output.reason;
          if (
            eventName === HookEventName.PreToolUse &&
            output.hookSpecificOutput
          ) {
            output.hookSpecificOutput = { ...output.hookSpecificOutput };
            delete output.hookSpecificOutput['permissionDecision'];
            delete output.hookSpecificOutput['permissionDecisionReason'];
            delete output.hookSpecificOutput['updatedInput'];
          }
          allOutputs.push(output);
        } else if (
          isStopEvent &&
          result.hookConfig.type === HookType.Command &&
          result.outcome === 'non_blocking_error' &&
          result.output.hookSpecificOutput?.['additionalContext'] !== undefined
        ) {
          const specific = { ...result.output.hookSpecificOutput };
          delete specific['additionalContext'];
          allOutputs.push({ ...result.output, hookSpecificOutput: specific });
        } else if (
          !result.success &&
          (eventName === HookEventName.SessionStart ||
            eventName === HookEventName.FileChanged) &&
          result.output.hookSpecificOutput
        ) {
          const specific = { ...result.output.hookSpecificOutput };
          delete specific['watchPaths'];
          allOutputs.push({ ...result.output, hookSpecificOutput: specific });
        } else {
          allOutputs.push(result.output);
        }
      }
    }

    const success = errors.length === 0;
    const finalOutput = this.mergeOutputs(allOutputs, eventName);

    // Tool triggers see the merged output without the command exit status.
    // Preserve exit code 2 when it would otherwise become a turn stop.
    //
    // 日本語
    // ツール側の処理は、コマンドの終了ステータスを含まないマージ済み出力しか見ない。
    // そのままではターン全体の停止になってしまう場合に、終了コード 2 の意味（そのツール呼び出しの拒否）を保つ。
    // 【補足】つまり「continue: false だが decision が無い」かつ「終了コード 2 のフックがある」ツール系イベントでは、
    // decision を 'deny' にして、ターン停止ではなくツール呼び出しの拒否として扱わせる。
    if (
      finalOutput?.continue === false &&
      finalOutput.decision !== 'block' &&
      finalOutput.decision !== 'deny' &&
      isToolEvent &&
      results.some((result) => result.exitCode === 2)
    ) {
      finalOutput.decision = 'deny';
    }

    return {
      success,
      allOutputs,
      errors,
      totalDuration,
      finalOutput,
    };
  }

  /**
   * Merge multiple hook outputs based on event type
   *
   * 日本語
   * イベント種別に応じて複数のフック出力をマージする。
   * 【補足】出力が 0 件なら undefined、1 件ならマージせずそのままイベント別クラスに包む。
   */
  private mergeOutputs(
    outputs: HookOutput[],
    eventName: HookEventName,
  ): HookOutput | undefined {
    if (outputs.length === 0) {
      return undefined;
    }

    if (outputs.length === 1) {
      return this.createSpecificHookOutput(outputs[0], eventName);
    }

    let merged: HookOutput;

    switch (eventName) {
      case HookEventName.PreToolUse:
      case HookEventName.PostToolUse:
      case HookEventName.PostToolUseFailure:
      case HookEventName.PostToolBatch:
      case HookEventName.Stop:
      case HookEventName.UserPromptSubmit:
      case HookEventName.UserPromptExpansion:
      case HookEventName.SubagentStop:
      case HookEventName.TodoCreated:
      case HookEventName.TodoCompleted:
      case HookEventName.PreCompact:
        merged = this.mergeWithOrLogic(outputs, eventName);
        break;
      case HookEventName.PermissionRequest:
        merged = this.mergePermissionRequestOutputs(outputs);
        break;
      default:
        merged = this.mergeSimple(outputs);
    }

    return this.createSpecificHookOutput(merged, eventName);
  }

  /**
   * Merge outputs using OR logic for decisions and concatenation for messages.
   *
   * Rules:
   * - Any "block" or "deny" decision results in blocking (most restrictive wins)
   * - Reasons are concatenated with newlines
   * - continue=false takes precedence over continue=true
   * - Additional context is concatenated
   * - For PostToolUse, decision and reason are required fields
   *
   * 日本語
   * 判断（decision）は OR 論理、メッセージは連結でマージする。
   * 規則:
   * - "block" か "deny" の判断が 1 つでもあればブロック（最も制限的なものが勝つ）。
   * - 理由（reason）は改行で連結する。
   * - continue=false は continue=true より優先する。
   * - 追加コンテキスト（additionalContext）は連結する。
   * - PostToolUse では decision と reason が必須フィールド。
   * 【注意: 実装との差異】最後の「PostToolUse では decision と reason が必須」について、この関数内に
   * それを強制する処理は見当たらない。
   * 【補足】その他の規則: PreToolUse の permissionDecision は順位（deny > ask > allow）で決め、同順位の理由は連結。
   * updatedInput はフック順で後勝ちだが、不正な値が出たらそれ以降は上書きしない。artifacts は検証して連結。
   * PreCompact でブロックされた場合は、ブロックしたフックの理由（拒否理由）だけを reason にする。
   * suppressOutput / systemMessage など単純なフィールドは後勝ち。
   */
  private mergeWithOrLogic(
    outputs: HookOutput[],
    eventName?: HookEventName,
  ): HookOutput {
    const merged: HookOutput = {};
    const reasons: string[] = [];
    const preCompactVetoReasons: string[] = [];
    const additionalContexts: string[] = [];
    const artifacts: unknown[] = [];
    let hasBlock = false;
    let hasContinueFalse = false;
    let stopReason: string | undefined;
    const otherHookSpecificFields: Record<string, unknown> = {};
    const isPreToolUse = eventName === HookEventName.PreToolUse;
    const isPreCompact = eventName === HookEventName.PreCompact;
    let winningPermissionDecision: 'allow' | 'ask' | 'deny' | undefined;
    let winningPermissionRank = 0;
    const winningPermissionReasons: string[] = [];
    let updatedInputInvalid = false;

    for (const output of outputs) {
      // Check for blocking decisions
      // ブロックする判断があるか確認する。
      if (output.decision === 'block' || output.decision === 'deny') {
        hasBlock = true;
        if (isPreCompact) {
          const reason = [output.stopReason, output.reason].find(
            (value) => typeof value === 'string' && value.trim(),
          );
          if (reason) preCompactVetoReasons.push(reason);
        }
      }

      // Collect reasons
      // 理由を集める。
      if (typeof output.reason === 'string' && output.reason.trim()) {
        reasons.push(output.reason);
      }

      // Check continue flag
      // continue フラグを確認する（停止理由 stopReason は最後に設定されたものが残る）。
      if (output.continue === false) {
        hasContinueFalse = true;
        if (typeof output.stopReason === 'string' && output.stopReason.trim()) {
          stopReason = output.stopReason;
        }
      }

      // Extract additional context
      // 追加コンテキストを取り出す。
      this.extractAdditionalContext(output, additionalContexts);

      // Collect other hookSpecificOutput fields (later values win)
      // その他の hookSpecificOutput フィールドを集める（後の値が勝つ）。
      if (
        output.hookSpecificOutput &&
        typeof output.hookSpecificOutput === 'object'
      ) {
        // PreToolUse permission decisions aggregate most-restrictive-first
        // (deny > ask > allow), independent of hook completion/config order.
        //
        // 日本語
        // PreToolUse の許可判断は、フックの完了順や設定順に関係なく、最も制限的なものを優先して集約する
        // （deny > ask > allow）。より高い順位が出たら理由リストをリセットし、同順位の理由だけを集める。
        if (isPreToolUse) {
          const decision = output.hookSpecificOutput['permissionDecision'];
          if (
            decision === 'allow' ||
            decision === 'ask' ||
            decision === 'deny'
          ) {
            const rank = PERMISSION_DECISION_RANK[decision];
            if (rank > winningPermissionRank) {
              winningPermissionRank = rank;
              winningPermissionDecision = decision;
              winningPermissionReasons.length = 0;
            }
            if (rank === winningPermissionRank) {
              const reason =
                output.hookSpecificOutput['permissionDecisionReason'];
              if (typeof reason === 'string' && reason.length > 0) {
                winningPermissionReasons.push(reason);
              }
            }
          }
        }
        // 【補足】artifacts（ツール結果に添付する成果物）は形式を検証し、不正な要素は警告して捨てる。
        for (const [key, value] of Object.entries(output.hookSpecificOutput)) {
          if (key === 'artifacts' && Array.isArray(value)) {
            const validArtifacts = value.filter(isToolArtifactLike);
            artifacts.push(...validArtifacts);
            if (validArtifacts.length !== value.length) {
              debugLogger.warn(
                'Dropped malformed hookSpecificOutput.artifacts entries',
              );
            }
          } else if (key === 'artifacts') {
            debugLogger.warn(
              'Dropped malformed hookSpecificOutput.artifacts; expected array',
            );
          } else if (
            isPreToolUse &&
            (key === 'permissionDecision' || key === 'permissionDecisionReason')
          ) {
            // Handled by the ranking logic above, not last-wins.
            // 上の順位付けロジックで処理済みなので、後勝ちにはしない。
          } else if (isPreToolUse && key === 'updatedInput') {
            // Last replacement in hook order wins, but never over an invalid
            // one, which must still reject the call.
            //
            // 日本語
            // フック順で最後の置き換えが勝つ。ただし不正な置き換えの上には決して上書きしない
            // （不正な置き換えは、そのツール呼び出しを必ず拒否させなければならないため）。
            if (value !== undefined && !updatedInputInvalid) {
              otherHookSpecificFields[key] = value;
              updatedInputInvalid = toUpdatedToolInput(value) === null;
            }
          } else if (key !== 'additionalContext' && key !== 'artifacts') {
            otherHookSpecificFields[key] = value;
          }
        }
      }

      // Copy other fields (later values win for simple fields)
      // その他のフィールドをコピーする（単純なフィールドは後の値が勝つ）。
      if (output.suppressOutput !== undefined) {
        merged.suppressOutput = output.suppressOutput;
      }
      if (output.systemMessage !== undefined) {
        merged.systemMessage = output.systemMessage;
      }
    }

    // Concatenate terminal sequences from all outputs
    // すべての出力の端末シーケンス（terminalSequence）を連結する。
    this.mergeTerminalSequences(outputs, merged);

    // Set merged decision
    // マージ後の判断を設定する（ブロックが 1 つでもあれば 'block'、無ければ allow があれば 'allow'）。
    if (hasBlock) {
      merged.decision = 'block';
    } else if (outputs.some((o) => o.decision === 'allow')) {
      merged.decision = 'allow';
    }

    // Set merged reason
    // マージ後の理由を設定する。
    const useVetoReasons = isPreCompact && hasBlock;
    const mergedReasons = useVetoReasons ? preCompactVetoReasons : reasons;
    if (mergedReasons.length > 0) {
      merged.reason = mergedReasons.join('\n');
    }

    // Set continue flag
    // continue フラグを設定する（PreCompact の拒否理由を使う場合は stopReason を付けない）。
    if (hasContinueFalse) {
      merged.continue = false;
      if (stopReason && !useVetoReasons) {
        merged.stopReason = stopReason;
      }
    }

    // Build hookSpecificOutput
    // hookSpecificOutput を組み立てる。
    const hookSpecificOutput: Record<string, unknown> = {
      ...otherHookSpecificFields,
    };
    if (winningPermissionDecision !== undefined) {
      hookSpecificOutput['permissionDecision'] = winningPermissionDecision;
      if (winningPermissionReasons.length > 0) {
        hookSpecificOutput['permissionDecisionReason'] =
          winningPermissionReasons.join('\n');
      }
    }
    if (additionalContexts.length > 0) {
      hookSpecificOutput['additionalContext'] = additionalContexts.join('\n');
    }
    if (artifacts.length > 0) {
      hookSpecificOutput['artifacts'] = artifacts;
    }

    if (Object.keys(hookSpecificOutput).length > 0) {
      merged.hookSpecificOutput = hookSpecificOutput;
    }

    return merged;
  }

  /**
   * Merge outputs for mergePermissionRequestOutputs events.
   *
   * Rules:
   * - behavior: deny wins over allow (security priority)
   * - message: concatenated with newlines
   * - updatedInput: later values win, except over an invalid one
   * - updatedPermissions: concatenated
   * - interrupt: true wins over false
   *
   * 日本語
   * PermissionRequest（許可要求）イベントの出力をマージする。
   * 【注意: 実装との差異】英語の 1 行目は「mergePermissionRequestOutputs イベント」と書かれているが、
   * 実際の対象イベントは PermissionRequest（関数名とイベント名の書き間違いと思われる）。
   * 規則:
   * - behavior: deny が allow に勝つ（セキュリティ優先）。
   * - message: 改行で連結する。
   * - updatedInput: 後の値が勝つ。ただし不正な値の上には上書きしない。
   * - updatedPermissions: 連結する。
   * - interrupt: true が false に勝つ。
   * 【補足】判断は hookSpecificOutput.decision オブジェクトに入っている。continue / reason は後勝ちでコピーする。
   */
  private mergePermissionRequestOutputs(outputs: HookOutput[]): HookOutput {
    const merged: HookOutput = {};
    const messages: string[] = [];
    let hasDeny = false;
    let hasAllow = false;
    let interrupt = false;
    let updatedInput: unknown;
    let updatedInputInvalid = false;
    const allUpdatedPermissions: Array<{ type: string; tool?: string }> = [];

    for (const output of outputs) {
      const specific = output.hookSpecificOutput;
      if (!specific) continue;

      const decision = specific['decision'] as
        | {
            behavior?: string;
            message?: string;
            updatedInput?: Record<string, unknown>;
            updatedPermissions?: Array<{ type: string; tool?: string }>;
            interrupt?: boolean;
          }
        | undefined;

      if (!decision) continue;

      // Check behavior
      // behavior を確認する。
      if (decision['behavior'] === 'deny') {
        hasDeny = true;
      } else if (decision['behavior'] === 'allow') {
        hasAllow = true;
      }

      // Collect message
      // メッセージを集める。
      if (decision['message']) {
        messages.push(decision['message'] as string);
      }

      // Check interrupt - true wins
      // interrupt を確認する（true が勝つ）。
      if (decision['interrupt'] === true) {
        interrupt = true;
      }

      // Collect updatedInput - the last one wins, but never over an invalid
      // one, which must still reject the call.
      //
      // 日本語
      // updatedInput を集める: 最後のものが勝つ。ただし不正なものの上には決して上書きしない
      // （不正なものは、そのツール呼び出しを必ず拒否させなければならないため）。
      if (decision['updatedInput'] !== undefined && !updatedInputInvalid) {
        updatedInput = decision['updatedInput'];
        updatedInputInvalid = toUpdatedToolInput(updatedInput) === null;
      }

      // Collect updatedPermissions
      // updatedPermissions を集める（すべて連結）。
      if (decision['updatedPermissions']) {
        allUpdatedPermissions.push(
          ...(decision['updatedPermissions'] as Array<{
            type: string;
            tool?: string;
          }>),
        );
      }

      // Copy other fields
      // その他のフィールドをコピーする（後勝ち）。
      if (output.continue !== undefined) {
        merged.continue = output.continue;
      }
      if (output.reason !== undefined) {
        merged.reason = output.reason;
      }
    }

    // Build merged decision
    // マージ後の判断オブジェクトを組み立てる。
    const mergedDecision: Record<string, unknown> = {};

    if (hasDeny) {
      mergedDecision['behavior'] = 'deny';
    } else if (hasAllow) {
      mergedDecision['behavior'] = 'allow';
    }

    if (messages.length > 0) {
      mergedDecision['message'] = messages.join('\n');
    }

    if (interrupt) {
      mergedDecision['interrupt'] = true;
    }

    if (updatedInput !== undefined) {
      mergedDecision['updatedInput'] = updatedInput;
    }

    if (allUpdatedPermissions.length > 0) {
      mergedDecision['updatedPermissions'] = allUpdatedPermissions;
    }

    merged.hookSpecificOutput = {
      ...merged.hookSpecificOutput,
      decision: mergedDecision,
    };

    this.mergeTerminalSequences(outputs, merged);

    return merged;
  }

  /**
   * Simple merge for events without special logic
   *
   * 日本語
   * 特別なロジックを持たないイベント向けの単純なマージ。
   * 【補足】オブジェクトのスプレッドで後勝ちに上書きしていき、additionalContext と terminalSequence だけは連結する。
   * hookSpecificOutput もトップレベルで丸ごと後勝ちになる点に注意（フィールド単位のマージではない）。
   */
  private mergeSimple(outputs: HookOutput[]): HookOutput {
    const additionalContexts: string[] = [];
    let merged: HookOutput = {};

    for (const output of outputs) {
      // Collect additionalContext for concatenation
      // 連結するために additionalContext を集める。
      this.extractAdditionalContext(output, additionalContexts);
      // Exclude terminalSequence from spread — it is concatenated below
      // terminalSequence はスプレッドから除外する（下で連結するため）。
      // 【補足】分割代入の残余（rest）構文で terminalSequence 以外を rest に取り出す。`void _ts;` は未使用変数の lint 警告回避。
      const { terminalSequence: _ts, ...rest } = output;
      void _ts;
      merged = { ...merged, ...rest };
    }

    // Merge additionalContext with concatenation
    // additionalContext は連結してマージする。
    if (additionalContexts.length > 0) {
      merged.hookSpecificOutput = {
        ...merged.hookSpecificOutput,
        additionalContext: additionalContexts.join('\n'),
      };
    }

    // Concatenate all terminalSequence values
    // すべての terminalSequence の値を連結する。
    this.mergeTerminalSequences(outputs, merged);

    return merged;
  }

  /**
   * Create the appropriate specific hook output class based on event type
   *
   * 日本語
   * イベント種別に応じた、適切なフック出力クラスのインスタンスを作る。
   * 【補足】各クラス（types.ts で定義）はイベント固有の読み取りメソッド（例: PreToolUseHookOutput.getUpdatedInput()）を持つ。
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
      case HookEventName.PostToolUseFailure:
        return new PostToolUseFailureHookOutput(output);
      case HookEventName.UserPromptExpansion:
        return new UserPromptExpansionHookOutput(output);
      case HookEventName.PostToolBatch:
        return new PostToolBatchHookOutput(output);
      case HookEventName.Stop:
      case HookEventName.SubagentStop:
        return new StopHookOutput(output);
      case HookEventName.PermissionRequest:
        return new PermissionRequestHookOutput(output);
      default:
        return new DefaultHookOutput(output);
    }
  }

  /**
   * Concatenate terminalSequence values from all outputs into merged.
   *
   * 日本語
   * すべての出力の terminalSequence の値を連結して merged に設定する（1 つも無ければ削除する）。
   * 【補足】terminalSequence はフックが端末へ送りたい制御シーケンス（例: タイトル変更や通知）と思われる【推測】。
   * `(s): s is string` は型ガード（type predicate）で、filter 後の配列の型を string[] に絞り込む。
   */
  private mergeTerminalSequences(
    outputs: HookOutput[],
    merged: HookOutput,
  ): void {
    const sequences = outputs
      .map((o) => o.terminalSequence)
      .filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (sequences.length > 0) {
      merged.terminalSequence = sequences.join('');
    } else {
      delete merged.terminalSequence;
    }
  }

  /**
   * Extract additional context from hook-specific outputs
   *
   * 日本語
   * フック固有の出力（hookSpecificOutput）から追加コンテキストを取り出し、contexts 配列に追加する。
   */
  private extractAdditionalContext(
    output: HookOutput,
    contexts: string[],
  ): void {
    const context = output.hookSpecificOutput?.['additionalContext'];
    if (typeof context === 'string') {
      contexts.push(context);
    }
  }
}
