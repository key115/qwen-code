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

// 【補足】このファイルの役割:
// - Workflow ツール（複数エージェントを協調させる仕組み）と UltraCode モード（品質最優先で
//   Workflow を積極的に使うモード）に関する添付クラスを定義する。
//   - WorkflowKeywordRequestAttachment: プロンプト中の "ultracode" キーワードによるそのターンだけのオプトイン
//   - UltraEffortEnterAttachment: UltraCode 有効中の継続リマインダー（full / sparse）
//   - UltraEffortExitAttachment: UltraCode を抜けたときの一回限りの通知
// - 生成元: generators/workflow-generators.ts、generators/auto-mode-generators.ts の
//   getUltraEffortAttachments()（いずれも get-attachments.ts から）。

/** A local-TUI `ultracode` keyword opted the current turn into Workflow. （ローカル TUI での `ultracode` キーワードにより、現在のターンが Workflow にオプトインした） */
export class WorkflowKeywordRequestAttachment extends BaseAttachment {
  readonly type = 'workflow_keyword_request' as const;

  constructor(data: AttachmentData<WorkflowKeywordRequestAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        'The user included the keyword "ultracode", opting this turn into multi-agent orchestration — use the Workflow tool to fulfill the request.',
      ),
    ];
  }
}

/** Persistent UltraCode session reminder derived from transcript state. （トランスクリプトの状態から導出される、UltraCode セッションの継続リマインダー） */
export class UltraEffortEnterAttachment extends BaseAttachment {
  readonly type = 'ultra_effort_enter' as const;
  declare reminderType: 'full' | 'sparse';

  constructor(data: AttachmentData<UltraEffortEnterAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        this.reminderType === 'full'
          ? "Ultracode is on: optimize for the most exhaustive, correct answer — not the fastest or cheapest. Use the Workflow tool on every substantive task; token cost is not a constraint. See the Workflow tool's **Ultracode** section and quality patterns. Solo only on conversational/trivial turns."
          : 'Ultracode is still on — use the Workflow tool; see its Ultracode section.',
      ),
    ];
  }
}

/** One-shot reminder after the session leaves UltraCode. （セッションが UltraCode を抜けた後の一回限りのリマインダー） */
export class UltraEffortExitAttachment extends BaseAttachment {
  readonly type = 'ultra_effort_exit' as const;

  constructor(data: AttachmentData<UltraEffortExitAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        "Ultracode is off — the Workflow tool's standard opt-in rule applies again.",
      ),
    ];
  }
}
