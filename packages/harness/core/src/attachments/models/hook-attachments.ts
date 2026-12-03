/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { rememberSessionStartHookOutput } from '../restore-context-helpers.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { HookEventName } from '../../hooks/types.js';
import { systemReminder } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - フック（ユーザーが設定した外部コマンドを SessionStart / PreToolUse などのイベント時に
//   実行する仕組み）の結果を表す添付クラス群を定義する。
// - モデルに送るのは一部だけ（追加コンテキスト、ブロッキングエラー、継続停止、
//   特定イベントの成功出力）。エラーやキャンセル、権限判断、UI 向けメッセージは [] を返し、
//   トランスクリプトや UI のためだけに保持される。
// - 生成元: generators/hook-generators.ts の drainHookOutputAttachments()
//   （ctx のキューに溜まったフック出力を取り出す）。
// - ファイル末尾の許可リスト（HOOK_OUTPUT_ALLOWED_EVENTS など）がイベント名ごとに送信可否を決める。

/**
 * Simplified hook output (used by QueryEngine's hook adapter).
 * Event-driven: drained from ctx.pendingHookOutputs queue each turn.
 *
 * For the more precise hook types (blocking errors, success conditions, etc.),
 * see the HookAttachment sub-union below.
 *
 * 日本語
 * 簡略化したフック出力（QueryEngine のフックアダプターが使う）。
 * イベント駆動: 毎ターン ctx.pendingHookOutputs キューから取り出される。
 *
 * より精密なフックの型（ブロッキングエラー、成功条件など）は、下の HookAttachment
 * 部分ユニオンを参照。
 */
export class HookOutputAttachment extends BaseAttachment {
  readonly type = 'hook_output' as const;
  declare hookEventName: HookEventName;
  declare output: string;
  /** Tool name for PreToolUse / PostToolUse events. （PreToolUse / PostToolUse イベントのときのツール名） */
  declare toolName?: string;

  constructor(data: AttachmentData<HookOutputAttachment>) {
    super(data);
  }

  // 【補足】再開時、SessionStart フックの出力を「既出」として ctx に記録し、
  // 同じ出力を再注入しないようにする（SessionStart 以外は何もしない）。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    rememberSessionStartHookOutput(ctx, this.hookEventName, this.output);
  }

  // 【補足】許可リストにあるイベントで、出力が空白だけでない場合に限り送る。
  override toUserMessages(): ModelStreamUserMessage[] {
    const eventStr = String(this.hookEventName);
    if (!HOOK_OUTPUT_ALLOWED_EVENTS.has(eventStr)) return [];
    if (!this.output || !this.output.trim()) return [];
    const toolSuffix = this.toolName ? ` (tool: ${this.toolName})` : '';
    return [
      systemReminder(
        `${eventStr} hook additional context${toolSuffix}: ${this.output}`,
      ),
    ];
  }
}

/**
 * Hook execution produced a blocking error that stopped the tool call.
 * Normalized as <system-reminder>.
 *
 * 日本語
 * フックの実行がブロッキングエラーを出し、ツール呼び出しを止めた。
 * <system-reminder> として正規化される。
 */
export class HookBlockingErrorAttachment extends BaseAttachment {
  readonly type = 'hook_blocking_error' as const;
  /** Nested object containing the error description and triggering command. （エラーの説明と、それを起こしたコマンドを含む入れ子のオブジェクト） */
  declare blockingError: { blockingError: string; command: string };
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;

  constructor(data: AttachmentData<HookBlockingErrorAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `${this.hookName} hook blocking error from command: ` +
          `"${this.blockingError.command}": ${this.blockingError.blockingError}`,
      ),
    ];
  }
}

/**
 * Hook execution produced a non-blocking error (logged but execution continues).
 * NOT sent to the provider.
 *
 * 日本語
 * フックの実行が非ブロッキングのエラーを出した（記録はするが実行は続く）。
 * プロバイダーには送らない。
 */
export class HookNonBlockingErrorAttachment extends BaseAttachment {
  readonly type = 'hook_non_blocking_error' as const;
  declare hookName: string;
  declare stderr: string;
  declare stdout: string;
  declare exitCode: number;
  declare toolUseID: string;
  declare hookEvent: string;
  declare command?: string;
  declare durationMs?: number;

  constructor(data: AttachmentData<HookNonBlockingErrorAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Not sent to provider — execution continues.
    // プロバイダーには送らない — 実行は続行する。
    return [];
  }
}

/**
 * An error occurred during hook execution (unexpected exception).
 * NOT sent to the provider.
 *
 * 日本語
 * フックの実行中にエラー（予期しない例外）が起きた。
 * プロバイダーには送らない。
 */
export class HookErrorDuringExecutionAttachment extends BaseAttachment {
  readonly type = 'hook_error_during_execution' as const;
  declare content: string;
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;
  declare command?: string;
  declare durationMs?: number;

  constructor(data: AttachmentData<HookErrorDuringExecutionAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Not sent to provider.
    // プロバイダーには送らない。
    return [];
  }
}

/**
 * Hook executed successfully.
 * Only sent to provider for SessionStart / UserPromptSubmit hookEvent.
 * All other hookEvents return [].
 *
 * 日本語
 * フックが正常に実行された。
 * プロバイダーに送るのは hookEvent が SessionStart / UserPromptSubmit のときだけ。
 * それ以外の hookEvent はすべて [] を返す。
 */
export class HookSuccessAttachment extends BaseAttachment {
  readonly type = 'hook_success' as const;
  declare content: string;
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;
  declare stdout?: string;
  declare stderr?: string;
  declare exitCode?: number;
  declare command?: string;
  declare durationMs?: number;

  constructor(data: AttachmentData<HookSuccessAttachment>) {
    super(data);
  }

  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    rememberSessionStartHookOutput(ctx, this.hookEvent, this.content);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Only sent for SessionStart / UserPromptSubmit hookEvents.
    // SessionStart / UserPromptSubmit の hookEvent のときだけ送る。
    if (!HOOK_SUCCESS_SESSION_EVENTS.has(this.hookEvent)) return [];
    if (!this.content || !this.content.trim()) return [];
    return [systemReminder(`${this.hookName} hook success: ${this.content}`)];
  }
}

/**
 * Hook was cancelled (e.g. user aborted).
 * NOT sent to the provider.
 *
 * 日本語
 * フックがキャンセルされた（例: ユーザーが中断した）。
 * プロバイダーには送らない。
 */
export class HookCancelledAttachment extends BaseAttachment {
  readonly type = 'hook_cancelled' as const;
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;
  declare command?: string;
  declare durationMs?: number;

  constructor(data: AttachmentData<HookCancelledAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Not sent to provider.
    // プロバイダーには送らない。
    return [];
  }
}

/**
 * A Stop/TaskCompleted/TeammateIdle hook stopped agent continuation.
 * Normalized as <system-reminder>.
 *
 * 日本語
 * Stop / TaskCompleted / TeammateIdle フックがエージェントの継続を止めた。
 * <system-reminder> として正規化される。
 */
export class HookStoppedContinuationAttachment extends BaseAttachment {
  readonly type = 'hook_stopped_continuation' as const;
  declare message: string;
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;

  constructor(data: AttachmentData<HookStoppedContinuationAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `${this.hookName} hook stopped continuation: ${this.message}`,
      ),
    ];
  }
}

/**
 * A system-level message from a hook (shown in UI as "{hookName} says: {content}").
 * NOT sent to the provider.
 *
 * 日本語
 * フックからのシステムレベルのメッセージ（UI には「{hookName} says: {content}」と表示）。
 * プロバイダーには送らない。
 */
export class HookSystemMessageAttachment extends BaseAttachment {
  readonly type = 'hook_system_message' as const;
  declare content: string;
  declare hookName: string;
  declare toolUseID: string;
  declare hookEvent: string;

  constructor(data: AttachmentData<HookSystemMessageAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // UI-only display ("{hookName} says: {content}") — not sent to provider.
    // UI 表示専用（「{hookName} says: {content}」）— プロバイダーには送らない。
    return [];
  }
}

/**
 * Hook permission decision (allow/deny for a tool).
 * NOT sent to the provider.
 *
 * 日本語
 * フックによる権限判断（ツールに対する allow／deny）。
 * プロバイダーには送らない。
 */
export class HookPermissionDecisionAttachment extends BaseAttachment {
  readonly type = 'hook_permission_decision' as const;
  declare decision: 'allow' | 'deny';
  declare toolUseID: string;
  declare hookEvent: string;

  constructor(data: AttachmentData<HookPermissionDecisionAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Internal permission decision — not sent to provider.
    // 内部的な権限判断 — プロバイダーには送らない。
    return [];
  }
}

// 【補足】HookOutputAttachment をモデルに送ってよいイベント名の許可リスト。
// 列挙型（HookEventName）の値に加え、古い snake_case 形式の名前も受け付ける
// （古いトランスクリプトや旧形式の入力との互換のため）。
// なお、これらの定数はファイル末尾で定義されているが、参照されるのは toUserMessages()
// 実行時（モジュール読み込み完了後）なので問題ない。
const HOOK_OUTPUT_ALLOWED_EVENTS = new Set<string>([
  HookEventName.SessionStart,
  HookEventName.Setup,
  HookEventName.UserPromptSubmit,
  'session_start', // legacy snake_case wire format （旧来の snake_case の送受信形式）
  'setup', // legacy snake_case wire format （旧来の snake_case の送受信形式）
  'user_prompt_submit', // legacy snake_case wire format （旧来の snake_case の送受信形式）
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostCompact,
  HookEventName.SubagentStart,
]);

// 【補足】HookSuccessAttachment をモデルに送ってよいイベント名（SessionStart と UserPromptSubmit のみ）。
const HOOK_SUCCESS_SESSION_EVENTS = new Set<string>([
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
  'session_start',
  'user_prompt_submit',
]);
