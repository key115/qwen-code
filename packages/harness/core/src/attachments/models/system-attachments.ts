/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { systemReminder } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - システム状態に関する雑多な添付クラスを定義する。
//   - DateChangeAttachment: 現在日付（初回）／日付が変わったことの通知
//   - CriticalSystemReminderAttachment: 高優先度のシステムリマインダー
//   - StreamInterruptionAttachment: 前回の応答が途中で途切れた理由の通知
//   - TokenUsageAttachment: トークン使用量の報告
//   - CompactionReminderAttachment: コンパクションの利用を促す
// - 生成元: generators/system-generators.ts、event-bus/conversation/presentation.ts
//   （StreamInterruptionAttachment）など。

/**
 * Notifies the LLM that the date has changed since the session started.
 *
 * 日本語
 * セッション開始後に日付が変わったことを LLM に知らせる。
 * 【補足】isInitial のときは「Current date: …」だけを伝える（日付の初回告知）。
 */
export class DateChangeAttachment extends BaseAttachment {
  readonly type = 'date_change' as const;
  declare newDate: string;
  // ISO date string, e.g. "2026-04-13"
  // （上の newDate の形式）ISO 形式の日付文字列。例: "2026-04-13"
  /** True when this is the first turn of the session (not a day rollover). （セッションの最初のターンなら true（日付の切り替わりではない）） */
  declare isInitial?: boolean;

  constructor(data: AttachmentData<DateChangeAttachment>) {
    super(data);
  }

  // 【補足】再開時に「最後にモデルへ伝えた日付」を ctx に戻し、同じ日付を再告知しないようにする。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    if (typeof this.newDate === 'string') ctx.lastDateSeen = this.newDate;
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        this.isInitial
          ? `Current date: ${this.newDate}`
          : `The date has changed. Current date: ${this.newDate}`,
      ),
    ];
  }
}

/**
 * A critical system reminder injected with high priority.
 * Normalized as <system-reminder>{content}</system-reminder>.
 *
 * 日本語
 * 高優先度で注入される重要なシステムリマインダー。
 * <system-reminder>{content}</system-reminder> として正規化される。
 */
export class CriticalSystemReminderAttachment extends BaseAttachment {
  readonly type = 'critical_system_reminder' as const;
  declare content: string;

  constructor(data: AttachmentData<CriticalSystemReminderAttachment>) {
    super(data);
  }

  // Legacy serverNames cannot establish or replace a tool-level MCP baseline.
  // 旧形式の serverNames では、ツール単位の MCP 基準を確立したり置き換えたりできない。
  // 【補足】そのため、このクラスは restoreAttachmentContext() をオーバーライドしていない
  // （旧データに serverNames が残っていても、MCP の告知済み状態の復元には使わない）【推測】。

  override toUserMessages(): ModelStreamUserMessage[] {
    return [systemReminder(this.content)];
  }
}

/**
 * Tells the model why its previous response ended early and that the retained
 * output and tool results are authoritative. Per-tool outcomes stay in their
 * tool_results; this carries request-level facts only.
 *
 * 日本語
 * 前回の応答が途中で終わった理由と、保持されている出力とツール結果が正であることを
 * モデルに伝える。ツールごとの結果はそれぞれの tool_result に残り、これはリクエスト単位の
 * 事実だけを運ぶ。
 * 【補足】ストリーミング中に接続が切れた場合などに、完了済みのツール呼び出しを
 * モデルが重複実行しないようにするための添付。
 */
export class StreamInterruptionAttachment extends BaseAttachment {
  readonly type = 'stream_interruption' as const;
  /** Redacted, human-readable cause, e.g. "the upstream connection was closed". （秘匿情報を除いた人間が読める原因。例: "the upstream connection was closed"） */
  declare cause: string;

  constructor(data: AttachmentData<StreamInterruptionAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        'The previous model response was interrupted before completion because ' +
          `${this.cause}.\n` +
          'Tool execution details are recorded in the corresponding tool results.\n' +
          'Continue the original task using those results. Do not repeat completed ' +
          'tool calls because of this interruption.',
      ),
    ];
  }
}

/**
 * Token usage reporting for budget-aware agents.
 * Normalized as <system-reminder> token usage report.
 *
 * 日本語
 * 予算を意識するエージェント向けのトークン使用量の報告。
 * <system-reminder> のトークン使用量レポートとして正規化される。
 */
export class TokenUsageAttachment extends BaseAttachment {
  readonly type = 'token_usage' as const;
  declare used: number;
  declare total: number;
  declare remaining: number;

  constructor(data: AttachmentData<TokenUsageAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `Token usage: ${this.used.toLocaleString()} used / ` +
          `${this.total.toLocaleString()} total (${this.remaining.toLocaleString()} remaining)`,
      ),
    ];
  }
}

/**
 * Reminder that context compression (compaction) is available.
 *
 * 日本語
 * コンテキストの圧縮（コンパクション）が利用できることを知らせるリマインダー。
 */
export class CompactionReminderAttachment extends BaseAttachment {
  readonly type = 'compaction_reminder' as const;

  constructor(data: AttachmentData<CompactionReminderAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        'Context is getting long. Consider using the compact command to compress the conversation history.',
      ),
    ];
  }
}
