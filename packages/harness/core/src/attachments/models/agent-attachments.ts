/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { applyNameDelta } from '../restore-context-helpers.js';
import { sha1 } from '../../utils/paths.js';
import type {
  AttachmentData,
  AttachmentToolUseContext,
} from '../types.js';
import { AGENT_TOOL_NAME } from '../../tools/tool-names.js';
import { systemReminder } from '../message-helpers.js';
import type { SubagentProgressEntry } from '../types.js';

// 【補足】このファイルの役割:
// - エージェント（サブエージェント）とピアセッションに関する添付クラスを定義する。
//   - AgentMentionAttachment: ユーザーが @エージェント種別 と書いたことを伝える
//   - PeerMentionAttachment: 別の稼働中セッションへの @メンション（SendMessage の宛先候補）
//   - AgentListingDeltaAttachment: 利用可能なエージェント種別の一覧（差分）
//   - TeamContextAttachment: 実行中・完了済みサブエージェントの状況
// - 生成元: generators/agent-generators.ts、generators/peer-mention-generators.ts、
//   generators/team-generators.ts（いずれも get-attachments.ts の getAttachments() から）。

/**
 * @agent mention in user input.
 * Emitted when user types @agent-type in their prompt.
 *
 * 日本語
 * ユーザー入力中の @エージェント メンション。
 * ユーザーがプロンプトに @agent-type と書いたときに出力される。
 */
export class AgentMentionAttachment extends BaseAttachment {
  readonly type = 'agent_mention' as const;
  declare agentType: string;

  constructor(data: AttachmentData<AgentMentionAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    return [
      systemReminder(
        `The user has expressed a desire to invoke the agent "${this.agentType}". Please invoke the agent appropriately, passing in the required context to it.`,
      ),
    ];
  }
}

/**
 * @-mention of a live peer session in user input.
 *
 * Emitted only for a human-typed TUI prompt. `status: 'resolved'` carries the
 * one label to address; `'ask'` carries up to three that the name could mean.
 * Every string here has been vetted and proved to resolve — see
 * `messaging/peer-mention.ts`.
 *
 * 日本語
 * ユーザー入力中の、稼働中ピアセッションへの @メンション。
 *
 * 人間が TUI で入力したプロンプトに対してのみ出力される。`status: 'resolved'` は宛先とすべき
 * ラベルを 1 つ持ち、`'ask'` はその名前が指しうる候補を最大 3 つ持つ。
 * ここにある文字列はすべて検査済みで、解決できることが確認されている —
 * `messaging/peer-mention.ts` を参照。
 */
export class PeerMentionAttachment extends BaseAttachment {
  readonly type = 'peer_mention' as const;
  /** The token the user typed, unescaped. （ユーザーが入力したトークン。エスケープ解除済み） */
  declare mention: string;
  // 【補足】'resolved' | 'ask' は文字列リテラルのユニオン型（Java の enum に近い用途）。
  declare status: 'resolved' | 'ask';
  /**
   * Options to hand the model; one when resolved, ≤3 when ask.
   *
   * `detail` carries the sanitized facts that tell same-named sessions apart,
   * and is empty on the resolved path.
   *
   * 日本語
   * モデルに渡す候補。resolved なら 1 つ、ask なら 3 つ以下。
   *
   * `detail` は同名のセッションを見分けるための無害化（サニタイズ）済みの情報を持ち、
   * resolved の経路では空になる。
   */
  declare candidates: Array<{ label: string; detail: string }>;
  /** Total matches; exceeds `candidates.length` when truncated. （一致した総数。候補が切り詰められたときは `candidates.length` を上回る） */
  declare total: number;

  constructor(data: AttachmentData<PeerMentionAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Every label here was proved to resolve, and every string rendered comes
    // from `candidates` or `mention`, both vetted in messaging/peer-mention.ts.
    // Nothing else a peer controls — its title, cwd or status — is
    // interpolated into this block.
    //
    // 日本語
    // ここにあるラベルはすべて解決できることが確認済みで、描画する文字列はすべて
    // `candidates` か `mention` 由来（どちらも messaging/peer-mention.ts で検査済み）。
    // ピアが制御できるそれ以外の情報 — タイトル、cwd、状態 — はこのブロックに埋め込まない。
    // 【補足】他セッションが自由に設定できる文字列をプロンプトに入れると、
    // プロンプトインジェクションの経路になりうるため。
    if (this.status === 'resolved') {
      const label = this.candidates[0].label;
      return [
        systemReminder(
          `The user @-mentioned the session "${label}" as @${this.mention}. ` +
            `If their message asks you to tell or ask that session something, use ` +
            `the SendMessage tool with to: "${label}" — that exact label. Do not ` +
            `message it unless the user's message actually asks you to; a mention ` +
            `on its own is a reference, not an instruction to send.`,
        ),
      ];
    }

    // One option per line, each with the facts that tell it from its
    // namesakes — a working directory is what makes "which one did you mean"
    // answerable, where two opaque labels are not.
    //
    // 日本語
    // 1 行に 1 候補ずつ、同名の他候補と区別できる情報を添えて並べる — 意味の分からない
    // ラベルが 2 つ並んでいても「どれのこと？」には答えられないが、作業ディレクトリが
    // あれば答えられる。
    const options = this.candidates
      .map(({ label, detail }) =>
        detail ? `- "${label}" (${detail})` : `- "${label}"`,
      )
      .join('\n');
    const overflow =
      this.total > this.candidates.length
        ? ` (${this.total} sessions answer to that name; showing ${this.candidates.length})`
        : '';
    return [
      systemReminder(
        `The user @-mentioned @${this.mention}, which matches more than ` +
          `one live session${overflow}. Ask the user which one they meant before ` +
          `sending anything — session names are self-chosen and unverified, so do ` +
          `not guess between them. Once they choose, address it with SendMessage ` +
          `using that option's exact label:\n${options}`,
      ),
    ];
  }
}

/**
 * Delta notification of available agent types.
 * isInitial=true after compact (full re-announcement).
 *
 * 日本語
 * 利用可能なエージェント種別の差分通知。
 * コンパクション後は isInitial=true（全件を再告知する）。
 * 【補足】addedLines は追加された各エージェントの説明行。showConcurrencyNote が true なら
 * 「複数のエージェントを並行実行できる」旨の注記を付ける。
 */
export class AgentListingDeltaAttachment extends BaseAttachment {
  readonly type = 'agent_listing_delta' as const;
  declare addedTypes: string[];
  declare addedLines: string[];
  declare removedTypes: string[];
  declare isInitial: boolean;
  declare showConcurrencyNote: boolean;

  constructor(data: AttachmentData<AgentListingDeltaAttachment>) {
    super(data);
  }

  // 【補足】再開時の状態復元: 全件告知（isInitial）なら集合を空にしてから、追加分を足し
  // 削除分を引く（applyNameDelta）。こうして「モデルに告知済みのエージェント種別」を再構築する。
  // `override` は基底クラスのメソッドを上書きすることを明示するキーワード（Java の @Override）。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    if (this.isInitial === true) ctx.announcedAgentTypes.clear();
    applyNameDelta(ctx.announcedAgentTypes, this.addedTypes, this.removedTypes);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.addedTypes.length === 0 && this.removedTypes.length === 0)
      return [];
    const lines: string[] = [];
    if (this.isInitial) {
      lines.push(`Available agent types for the ${AGENT_TOOL_NAME} tool:`);
      lines.push(...this.addedLines);
    } else {
      if (this.addedTypes.length > 0) {
        lines.push(`New agent types available: ${this.addedTypes.join(', ')}`);
        lines.push(...this.addedLines);
      }
      if (this.removedTypes.length > 0) {
        lines.push(
          `Agent types no longer available: ${this.removedTypes.join(', ')}`,
        );
      }
    }
    if (this.showConcurrencyNote) {
      lines.push('Note: Multiple agents can run concurrently.');
    }
    return [systemReminder(lines.join('\n'))];
  }
}

/**
 * Live team context: all running/completed subagents and their activity.
 * Uses delta logic (hash-based).
 *
 * 日本語
 * チームの最新状況: 実行中・完了済みのすべてのサブエージェントとその活動。
 * 差分ロジック（ハッシュベース）を使う。
 */
export class TeamContextAttachment extends BaseAttachment {
  readonly type = 'team_context' as const;
  declare agents: SubagentProgressEntry[];

  constructor(data: AttachmentData<TeamContextAttachment>) {
    super(data);
  }

  // 【補足】再開時に、最後に告知した agents の SHA-1 ハッシュを ctx に戻す。
  // generators/team-generators.ts はこのハッシュと比較し、変化がなければ再送しない。
  override restoreAttachmentContext(ctx: AttachmentToolUseContext): void {
    if (Array.isArray(this.agents)) {
      ctx.lastSubagentHash = sha1(JSON.stringify(this.agents));
    }
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.agents.length === 0) return [];
    const agentLines = this.agents
      .map((a) => `${a.agentName} [${a.state ?? 'unknown'}]`)
      .join('\n');
    return [systemReminder(`<team_context>\n${agentLines}\n</team_context>`)];
  }
}
