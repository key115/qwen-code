/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { systemReminder } from '../message-helpers.js';
import { userMessage } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - オートモード（ツール呼び出しをユーザーではなく分類器（classifier）が承認する無人実行モード）
//   に関する添付クラスを定義する。
//   - AutoModeAttachment: オートモード中の定期リマインダー（full = 詳細な指示、sparse = 簡易版）
//   - AutoModeExitAttachment: オートモードを抜けたことの一回限りの通知
// - 生成元: generators/auto-mode-generators.ts の getAutoModeAttachments() /
//   getAutoModeExitAttachment()（get-attachments.ts から、人間のターンかつメインスレッドのみ）。

/**
 * Auto mode (AFK autonomous mode) state.
 * Feature gate: TRANSCRIPT_CLASSIFIER.
 *
 * 日本語
 * オートモード（AFK＝離席中の自律モード）の状態。
 * 機能ゲート（feature gate）: TRANSCRIPT_CLASSIFIER。
 * 【注意: 実装との差異】このリポジトリ内に TRANSCRIPT_CLASSIFIER という機能ゲートの参照は
 * 見当たらない。実際の出力条件は generators/auto-mode-generators.ts が権限モード
 * （permission mode）を見て判断する。
 */
export class AutoModeAttachment extends BaseAttachment {
  readonly type = 'auto_mode' as const;
  declare reminderType: 'full' | 'sparse';

  constructor(data: AttachmentData<AutoModeAttachment>) {
    super(data);
  }

  // 【補足】full は userMessage（<system-reminder> で囲まない）で詳しい行動指針を渡し、
  // sparse は短い <system-reminder> だけを渡す。full は数回に 1 回だけ出して
  // トークン消費を抑える（間引きの周期は auto-mode-generators.ts の設定値）。
  override toUserMessages(): ModelStreamUserMessage[] {
    const isFull = this.reminderType === 'full';
    if (isFull) {
      return [
        userMessage(
          `## Auto Mode Active\n\n` +
            `You are running unattended: tool calls are approved by a classifier, not by the user.\n\n` +
            `1. **Execute immediately.** Carry out the work rather than describing what you would do.\n` +
            `2. **Minimize interruptions.** Do not ask for confirmation of steps you are able to take.\n` +
            `3. **Prefer action over planning.** Investigate by doing, and stop planning once the next step is clear.\n` +
            `4. **Expect course corrections.** The user reviews results afterwards, so a reasonable choice now beats waiting.\n` +
            `5. **Do not take irreversible or destructive actions.** Anything that cannot be undone still needs the user.\n` +
            `6. **Do not move data off this machine.** No exfiltration, uploads, or sends that the task did not ask for.`,
        ),
      ];
    }
    return [
      systemReminder(
        `Auto mode still active (see the full instructions earlier in this conversation). ` +
          `Execute autonomously, minimize interruptions, prefer action over planning.`,
      ),
    ];
  }
}

/**
 * Auto mode exit notification.
 *
 * 日本語
 * オートモード終了の通知。
 */
export class AutoModeExitAttachment extends BaseAttachment {
  readonly type = 'auto_mode_exit' as const;

  constructor(data: AttachmentData<AutoModeExitAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      userMessage(
        `## Exited Auto Mode\n\n` +
          `You have left auto mode. The user may now want to work more directly with you, ` +
          `so ask clarifying questions when an approach is ambiguous instead of assuming.`,
      ),
    ];
  }
}
