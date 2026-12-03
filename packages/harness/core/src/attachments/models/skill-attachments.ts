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
import { SKILL_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import { systemReminder } from '../message-helpers.js';

// 【補足】このファイルの役割:
// - スキル（Skill ツールで呼び出せる、手順や知識をまとめたパッケージ）に関する添付クラス。
//   - SkillListingAttachment: 利用可能なスキルの一覧（差分方式）
//   - InvokedSkillsAttachment: コンパクション前に呼び出されたスキルの内容を「過去の文脈」として再提示
// - 生成元: generators/skill-generators.ts（getSkillListingAttachments()、
//   buildInvokedSkillsAttachment()）、generators/compact-generators.ts。

/**
 * A listing of available skills for the agent.
 * Uses delta logic: isInitial=true on first turn, updated on skill changes.
 *
 * 日本語
 * エージェントが利用できるスキルの一覧。
 * 差分ロジックを使う: 最初のターンは isInitial=true、以後はスキルが変わったときに更新する。
 */
export class SkillListingAttachment extends BaseAttachment {
  readonly type = 'skill_listing' as const;
  declare content: string;
  /** Stable identities used to restore delta state without parsing display text. （表示用テキストを解析せずに差分状態を復元するための、安定した識別子） */
  declare names: string[];
  declare skillCount: number;
  declare isInitial: boolean;

  constructor(data: AttachmentData<SkillListingAttachment>) {
    super(data);
  }

  // 【補足】送信済みスキル名はエージェントごと（agentId、無ければ 'main'）に Map で管理する。
  // 再開時、全件告知なら一度空にしてから names を足し、空になったらエントリごと削除する。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    const scope = ctx.agentId ?? 'main';
    const names = ctx.sentSkillNames.get(scope) ?? new Set<string>();
    if (this.isInitial === true) names.clear();
    // Transcript validation checks every name; older listings may omit names.
    // トランスクリプトの検証で各名前は確認済み。古い一覧には names が無いことがある。
    for (const name of this.names ?? []) names.add(name);
    if (names.size > 0) ctx.sentSkillNames.set(scope, names);
    else ctx.sentSkillNames.delete(scope);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `The following skills are available for use with the ${SKILL_TOOL_NAME} tool:\n\n${this.content}`,
      ),
    ];
  }
}

/**
 * Skills that were invoked in this session (restored after compact).
 *
 * 日本語
 * このセッションで呼び出されたスキル（コンパクション後に復元される）。
 * 【補足】文面では「これは過去の文脈であり、今のターンでの新たな呼び出しではない。
 * 再実行するな」とモデルに明示している（一度きりのセットアップ手順の重複実行を防ぐため）。
 */
export class InvokedSkillsAttachment extends BaseAttachment {
  readonly type = 'invoked_skills' as const;
  declare skills: Array<{ name: string; path: string; content: string }>;

  constructor(data: AttachmentData<InvokedSkillsAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.skills.length === 0) return [];
    const sections = this.skills
      .map(
        (s) =>
          `### Historical skill: ${s.name}\nPath: ${s.path}\n\n${s.content}`,
      )
      .join('\n\n---\n\n');
    return [
      systemReminder(
        `The following skills were invoked earlier in this session, before the conversation was compacted. ` +
          `They are historical context, not new skill invocations on the current turn.\n\n` +
          `IMPORTANT:\n` +
          `- Do not re-execute these skills or repeat one-time setup actions solely because this reminder is present.\n` +
          `- Input or Arguments sections contain the original invocation arguments. They are not the user's current message.\n` +
          `- Continue applying only ongoing guidance that is still relevant.\n\n` +
          sections,
      ),
    ];
  }
}
