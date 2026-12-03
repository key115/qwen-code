/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Converts HookExecutionResult[] into typed HookAttachment[].
 *
 * Produces prebuilt hook attachments for failed/cancelled/errored hook results
 * and for system messages. These are placed in
 * AttachmentToolUseContext.pendingHookAttachments and drained by
 * drainHookOutputAttachments() each turn; provider visibility is determined by
 * normalizeAttachmentForAPI() for each attachment type.
 *
 * `hookName` uses the `<event>` or `<event>:<matchQuery>` format
 * (e.g. `PreToolUse:Bash`, `SessionStart:startup`, `UserPromptSubmit`). The
 * attachment's `stderr` field carries display text for shell command
 * hooks (`Failed with non-blocking status code: ...` / `Failed to run: ...`).
 * Raw stderr/stdout/exitCode remain on `HookExecutionResult` for reporting
 * and the `system.hook_response` wire stream.
 *
 * 日本語
 * HookExecutionResult[]（フック実行結果の配列）を型付きの HookAttachment[] に変換する。
 *
 * 失敗・キャンセル・エラーになったフック結果や、システムメッセージを、事前構築済みの
 * フック添付（attachment）として生成する。これらは AttachmentToolUseContext.pendingHookAttachments に
 * 置かれ、毎ターン drainHookOutputAttachments() によって取り出される。LLM プロバイダーに見せるか
 * どうかは、添付の種類ごとに normalizeAttachmentForAPI() が決める。
 *
 * `hookName` は `<event>` または `<event>:<matchQuery>` の形式
 * （例: `PreToolUse:Bash`、`SessionStart:startup`、`UserPromptSubmit`）。添付の `stderr` フィールドには、
 * シェルコマンド型フック向けの表示用テキスト（`Failed with non-blocking status code: ...` /
 * `Failed to run: ...`）が入る。生の stderr/stdout/exitCode は、レポート用および
 * `system.hook_response` のワイヤーストリーム用に `HookExecutionResult` 側に残る。
 *
 * 【補足】このファイルの役割:
 * - hookEventHandler.ts の各イベント発火処理から hookResultsToAttachments() が呼ばれ、
 *   結果は hookAggregator.ts の AggregatedHookResult.pendingAttachments に載って呼び出し元へ返る。
 * - 「CC」は Claude Code のこと。表示形式を Claude Code と互換（parity）にすることを意識している。
 * - 添付（attachment）とは、会話の各ターンに付随して UI 表示やモデルへのメッセージに変換される補助データ。
 */

import {
  HookNonBlockingErrorAttachment,
  HookErrorDuringExecutionAttachment,
  HookCancelledAttachment,
  HookSystemMessageAttachment,
  type HookAttachment,
  HookStoppedContinuationAttachment,
} from '../attachments/types.js';
import { EXIT_CODE_BLOCK } from './hookRunner.js';
import { HookType, getHookIdentity } from './types.js';
import type { HookExecutionResult } from './types.js';

/**
 * Optional context for attachment construction. `matchQuery` is forwarded
 * from the planner (toolName for tool events, source/trigger otherwise) and
 * appended to the event name as `<event>:<matchQuery>` for CC parity.
 *
 * 日本語
 * 添付を構築するときの任意のコンテキスト。`matchQuery` はプランナー（hookPlanner.ts）から渡される値で
 * （ツール系イベントならツール名、それ以外は source/trigger）、Claude Code と揃えるために
 * イベント名の後ろに `<event>:<matchQuery>` の形で付け足される。
 * toolUseID はどのツール呼び出しに紐づく添付かを示す ID。
 */
export interface HookAttachmentContext {
  toolUseID?: string;
  matchQuery?: string;
}

/**
 * Build the CC-compatible display stderr for a non-blocking error attachment.
 * For Command hooks the wrap differs by failure cause; for HTTP/Agent/Prompt
 * (non-Command) we keep the raw error message without the shell-specific
 * prefix, matching CC's renderer behavior.
 *
 * 日本語
 * 非ブロッキングエラー添付用の、Claude Code 互換の表示用 stderr を組み立てる。
 * Command 型フックでは失敗の原因によって前置きの文言が変わる。HTTP/Agent/Prompt 型
 * （Command 以外）では、シェル固有の前置きを付けずに生のエラーメッセージをそのまま使う
 * （Claude Code の描画処理の挙動に合わせている）。
 * 【補足】分岐の整理:
 *   1. failureKind === 'schema'（フック出力の JSON がスキーマ不一致）→ 検証メッセージそのもの。
 *   2. Command 型 → 'spawn'（プロセス起動失敗）なら "Failed to run: <エラー>"、
 *      それ以外（非 0 終了など）なら "Failed with non-blocking status code: <stderr>"。
 *   3. その他の型 → stderr、なければエラーメッセージ。
 */
function buildDisplayStderr(result: HookExecutionResult): string {
  if (result.failureKind === 'schema') {
    // Schema validation messages are self-contained and already actionable
    // (e.g. `hookSpecificOutput is missing required field "hookEventName" Did
    // you mean ...?`). The TUI's udoFormat picks the first line and clamps
    // it; SDK consumers receive the multi-line dump verbatim via
    // HookAttachment.stderr.
    //
    // 日本語
    // スキーマ検証のメッセージはそれ単体で意味が通り、すでに対処方法も分かる内容になっている
    // （例: `hookSpecificOutput is missing required field "hookEventName" Did you mean ...?`）。
    // TUI の udoFormat は先頭行だけを取り出して長さを切り詰めて表示し、SDK の利用側は
    // HookAttachment.stderr 経由で複数行の内容をそのまま受け取る。
    return (
      result.stderr?.trim() ||
      result.error?.message ||
      'Hook output failed schema validation'
    );
  }
  if (result.hookConfig.type === HookType.Command) {
    const prefix =
      result.failureKind === 'spawn'
        ? 'Failed to run'
        : 'Failed with non-blocking status code';
    const detail = result.failureKind
      ? result.error?.message
      : result.stderr?.trim();
    return `${prefix}: ${detail || 'No stderr output'}`;
  }
  const raw = result.stderr?.trim();
  if (raw) return raw;
  return result.error?.message ?? '';
}

/**
 * Convert a list of hook execution results into prebuilt HookAttachments.
 *
 * Called at each hook fire-site (PreToolUse, PostToolUse, PostToolUseFailure,
 * UserPromptSubmit, Stop, PermissionRequest, etc.) so that errors/messages
 * are recorded in pendingHookAttachments and drained into the attachment
 * stream on the next turn. Whether they become provider messages is decided
 * later by attachment normalization.
 *
 * @param results    Raw results from hookRunner.executeHooks*()
 * @param eventName  Hook event name (`PreToolUse`, `Stop`, etc.)
 * @param context    Optional `toolUseID` and `matchQuery` (forwarded from the
 *                   planner). When `matchQuery` is set, `hookName` becomes
 *                   `<event>:<matchQuery>` to match CC.
 *
 * 日本語
 * フック実行結果のリストを、事前構築済みの HookAttachment に変換する。
 *
 * 各フックの発火箇所（PreToolUse, PostToolUse, PostToolUseFailure, UserPromptSubmit, Stop,
 * PermissionRequest など）で呼ばれ、エラーやメッセージを pendingHookAttachments に記録する。
 * 記録された添付は次のターンで添付ストリームへ取り出される。それがプロバイダー向けの
 * メッセージになるかどうかは、後段の添付正規化（normalization）で決まる。
 *
 * - results: hookRunner.executeHooks*() が返した生の結果
 * - eventName: フックイベント名（`PreToolUse`、`Stop` など）
 * - context: 任意の `toolUseID` と `matchQuery`（プランナーから渡される）。`matchQuery` があると
 *   `hookName` は Claude Code と同じく `<event>:<matchQuery>` になる。
 *
 * 【補足】1 つの結果から生成される添付の判定順:
 *   1. systemMessage があり suppressOutput でない → hook_system_message（成功・失敗問わず）
 *   2. 成功なら以降はスキップ
 *   3. キャンセル → hook_cancelled
 *   4. 終了コード 2（ブロック）→ 別経路で報告済みなのでスキップ
 *   5. Runtime 型（SDK のコールバック等）の内部例外 → hook_error_during_execution
 *   6. それ以外の失敗 → hook_non_blocking_error（buildDisplayStderr() で表示文言を作る）
 */
export function hookResultsToAttachments(
  results: HookExecutionResult[],
  eventName: string,
  context: HookAttachmentContext = {},
): HookAttachment[] {
  if (results.length === 0) return [];

  const toolUseID = context.toolUseID ?? '';
  const hookName = getHookIdentity(eventName, context.matchQuery);

  const attachments: HookAttachment[] = [];

  for (const result of results) {
    const command =
      result.hookConfig.type === HookType.Command
        ? result.hookConfig.command
        : undefined;
    const durationMs = result.duration;

    // Emit system messages from successful (or any) hooks first.
    // suppressOutput gates visibility — same logic as hookEventHandler's
    // existing coreEvents.emitHookSystemMessage path.
    // 成功した（実際にはどの）フックについても、まずシステムメッセージを出す。
    // 表示するかどうかは suppressOutput で制御する（hookEventHandler の既存の
    // coreEvents.emitHookSystemMessage 経路と同じロジック）。
    if (result.output?.systemMessage && !result.output.suppressOutput) {
      const systemMsgAttachment: HookSystemMessageAttachment =
        new HookSystemMessageAttachment({
          type: 'hook_system_message',
          content: result.output.systemMessage,
          hookName,
          toolUseID,
          hookEvent: eventName,
        });
      attachments.push(systemMsgAttachment);
    }

    if (result.success) continue;

    const outcome = result.outcome;

    if (outcome === 'cancelled' || result.failureKind === 'cancelled') {
      const att: HookCancelledAttachment = new HookCancelledAttachment({
        type: 'hook_cancelled',
        hookName,
        toolUseID,
        hookEvent: eventName,
        command,
        durationMs,
      });
      attachments.push(att);
      continue;
    }

    // exit 2 (EXIT_CODE_BLOCK) is the blocking/policy-denial exit code.
    // Those are handled upstream (blockingError path) — skip here to avoid
    // double-reporting.
    // 終了コード 2（EXIT_CODE_BLOCK）は「ブロック／ポリシーによる拒否」を表す終了コード。
    // これは上流（blockingError の経路）で処理されるので、二重報告を避けるためここではスキップする。
    if (result.exitCode === EXIT_CODE_BLOCK) continue;

    // Internal-execution failures (Runtime callback throws, etc.) render as
    // dim "hook warning" with no body — matches CC's hook_error_during_execution
    // for callback / function / JSON-input / output-schema-mismatch paths.
    // 内部実行の失敗（Runtime コールバックが例外を投げた等）は、本文なしの薄い「hook warning」として
    // 表示する。Claude Code の callback / function / JSON 入力 / 出力スキーマ不一致の経路における
    // hook_error_during_execution と同じ扱い。
    if (result.hookConfig.type === HookType.Runtime && result.error) {
      const att: HookErrorDuringExecutionAttachment =
        new HookErrorDuringExecutionAttachment({
          type: 'hook_error_during_execution',
          content: result.error.message,
          hookName,
          toolUseID,
          hookEvent: eventName,
          command,
          durationMs,
        });
      attachments.push(att);
      continue;
    }

    // All other failures (shell non-zero, spawn failure, HTTP/Agent/Prompt
    // runtime errors, timeouts) render as red `<hookName> hook error` with
    // a CC-formatted body line.
    // それ以外の失敗（シェルの非 0 終了、プロセス起動失敗、HTTP/Agent/Prompt の実行時エラー、
    // タイムアウト）は、赤字の `<hookName> hook error` と Claude Code 形式の本文 1 行で表示する。
    // 【補足】exitCode が無い（プロセス起動前に失敗した等）場合は -1 を入れる。
    const att: HookNonBlockingErrorAttachment =
      new HookNonBlockingErrorAttachment({
        type: 'hook_non_blocking_error',
        hookName,
        stderr: buildDisplayStderr(result),
        stdout: result.stdout ?? '',
        exitCode: result.exitCode ?? -1,
        toolUseID,
        hookEvent: eventName,
        command,
        durationMs,
      });
    attachments.push(att);
  }

  return attachments;
}

/**
 * Create a hook_stopped_continuation attachment for signaling the agent loop
 * to terminate the current turn.
 *
 * 日本語
 * エージェントループに現在のターンの終了を知らせるための hook_stopped_continuation 添付を作る。
 * 【補足】フックが continue: false を返したときに、tool-executor/streaming/pre-execution-gate.ts から呼ばれる。
 */
export function createStopContinuationAttachment(
  message: string,
  hookEvent: string,
  toolName: string,
  toolUseID: string,
): HookStoppedContinuationAttachment {
  return new HookStoppedContinuationAttachment({
    type: 'hook_stopped_continuation',
    message,
    hookName: getHookIdentity(hookEvent, toolName),
    toolUseID,
    hookEvent,
  });
}
