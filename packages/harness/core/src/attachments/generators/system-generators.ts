/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview System-level attachment generators.
 *
 * Generators:
 *   - getDateChangeAttachments(): Detect day rollover across session
 *   - getCriticalSystemReminderAttachment(): Build a critical reminder
 *   - getTokenUsageAttachment(): Report token budget status
 *   - getCompactionReminderAttachment(): Prompt compaction reminder
 *
 * 日本語
 * システムレベルの添付ジェネレーター群。
 *
 * ジェネレーター:
 *   - getDateChangeAttachments(): セッション中の日付の切り替わりを検出する
 *   - getCriticalSystemReminderAttachment(): 重要なリマインダーを組み立てる
 *   - getTokenUsageAttachment(): トークン予算の状況を報告する
 *   - getCompactionReminderAttachment(): 圧縮を促すリマインダー
 */

// 【補足】このファイルの役割:
// - getDateChangeAttachments() は attachments/get-attachments.ts の getAttachments()（Layer 2）から
//   毎ターン呼ばれ、日付が変わったことをモデルに伝える（「今日」の解釈がずれないようにするため）。
// - 残りの 3 つは添付オブジェクトを組み立てるだけのユーティリティで、このパッケージ内の
//   本番コードからの呼び出しは見当たらない（attachments/index.ts から公開 API として export されている）。

import {
  type AttachmentToolUseContext,
  type AttachmentMessage,
  DateChangeAttachment,
  CriticalSystemReminderAttachment,
  TokenUsageAttachment,
  CompactionReminderAttachment,
} from '../types.js';
import { getCurrentLocalDate } from '../../utils/date.js';
import type { Message } from '../../protocol/transcript/message.js';

// 【補足】モデルに見える履歴の中に、指定日付への date_change 添付がすでにあるかを調べる。
// 圧縮で古い通知が消えていれば false になり、通知が再度出せるようになる。
function historyContainsDateChange(
  messages: ReadonlyArray<Message | AttachmentMessage> | undefined,
  date: string,
): boolean {
  if (!messages) return false;

  return messages.some(
    (message) =>
      message.type === 'attachment' &&
      message.attachment.type === 'date_change' &&
      message.attachment['newDate'] === date,
  );
}

/**
 * Detect whether the local calendar date differs from the date embedded in the
 * stable startup context. Deduplication uses the model-visible history so a
 * reminder discarded by compaction can be emitted again.
 *
 * 日本語
 * ローカルのカレンダー日付が、安定した起動時コンテキストに埋め込まれた日付と異なるかを検出する。
 * 重複排除にはモデルに見える履歴を使うので、圧縮で捨てられたリマインダーは再び出力できる。
 *
 * 【補足】2 つの経路:
 *   - メモリマネージャーが起動日（startupDate）を持つ場合: 起動日と今日が違い、かつ今日への
 *     通知がまだ履歴に無ければ通知する。
 *   - 持たない場合: ctx.lastDateSeen（前回観測した日付）を基準にし、初回の観測は基準として記録するだけ。
 * 起動時コンテキスト（システムプロンプト側）の日付は書き換えず、添付で変化だけを伝えることで
 * プロンプトキャッシュを壊さない【推測】。
 */
export async function getDateChangeAttachments(
  ctx: AttachmentToolUseContext,
  messages?: ReadonlyArray<Message | AttachmentMessage>,
): Promise<DateChangeAttachment[]> {
  const currentDate = getCurrentLocalDate();
  const startupDate = ctx.config
    ?.getMemoryContextManager?.()
    ?.getStartupDate?.();
  const currentDateIsVisible = historyContainsDateChange(messages, currentDate);

  if (startupDate !== undefined) {
    if (startupDate === currentDate || currentDateIsVisible) {
      return [];
    }
    return [
      new DateChangeAttachment({ type: 'date_change', newDate: currentDate }),
    ];
  }

  const previousDate = ctx.lastDateSeen;
  ctx.lastDateSeen = currentDate;
  if (previousDate === currentDate || currentDateIsVisible) {
    return [];
  }

  if (previousDate === undefined) {
    // Contexts without a memory manager do not carry a startup date. Use the
    // first observation as the baseline for subsequent turns.
    // メモリマネージャーの無いコンテキストは起動日を持たない。最初の観測値を
    // 以降のターンの基準として使う。
    return [];
  }

  return [
    new DateChangeAttachment({ type: 'date_change', newDate: currentDate }),
  ];
}

/**
 * Build a CriticalSystemReminderAttachment with the given content.
 *
 * This is a utility function, not a generator — callers decide when to inject.
 *
 * 日本語
 * 指定された内容で CriticalSystemReminderAttachment を組み立てる。
 *
 * これはジェネレーターではなくユーティリティ関数である — いつ注入するかは呼び出し側が決める。
 */
export function getCriticalSystemReminderAttachment(
  content: string,
): CriticalSystemReminderAttachment {
  return new CriticalSystemReminderAttachment({
    type: 'critical_system_reminder',
    content,
  });
}

/**
 * Build a TokenUsageAttachment reporting current budget status.
 *
 * 日本語
 * 現在の予算状況を報告する TokenUsageAttachment を組み立てる。
 * 【補足】remaining（残り）は負にならないよう 0 で下限を切る。
 */
export function getTokenUsageAttachment(
  used: number,
  total: number,
): TokenUsageAttachment {
  return new TokenUsageAttachment({
    type: 'token_usage',
    used,
    total,
    remaining: Math.max(0, total - used),
  });
}

/**
 * Build a CompactionReminderAttachment.
 *
 * Callers should throttle this — it should only be emitted when context
 * is nearing the window limit.
 *
 * 日本語
 * CompactionReminderAttachment を組み立てる。
 *
 * 呼び出し側で間引くこと — コンテキストがウィンドウの上限に近づいたときだけ出力すべきである。
 */
export function getCompactionReminderAttachment(): CompactionReminderAttachment {
  return new CompactionReminderAttachment({ type: 'compaction_reminder' });
}
