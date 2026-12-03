/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { estimateTextTokens } from '../../../utils/tokenCalculation.js';
import { buildClassifierUserPrompt } from './classifier-prompt.js';
import { LLM_HISTORY_BUDGET } from './llm-transcript.js';

// 【補足】このファイルの役割: エージェントごとの「分類器との対話履歴」を保持し、
// 次の判定リクエストで前回までのやり取りを再利用できるようにする。
// 例えば前回「証拠（evidence）A＋操作 X」で判定したなら、今回は増えた証拠の差分と新しい操作だけを
// user メッセージとして送り、前回の user/assistant をそのまま履歴に載せる。これにより
// プロンプトキャッシュが効き、送信トークンと遅延を減らせる。
// 呼び出し元: auto-classifier-view.ts（ビューごとに 1 つ生成）、classifier.ts の判定処理。

export interface ClassifierConversationMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

// 【補足】直前に完了したターンの状態。次回の prepare() で「再利用できるか」の判定に使う。
interface ConversationState {
  readonly system: string;
  readonly instructions: string;
  readonly evidence: string;
  readonly action: string;
  readonly messages: readonly ClassifierConversationMessage[];
}

// 【補足】prepare() が返す「これから送る 1 ターン」。送信後、応答を complete() で渡すと状態が更新される。
export interface ClassifierConversationTurn {
  readonly history: readonly ClassifierConversationMessage[];
  readonly userPrompt: string;
  complete(userPrompt: string, response: string): void;
}

/** Estimated tokens of one turn: the dialogue so far plus the prompt being sent. （1 ターンの推定トークン数: これまでの対話＋今回送るプロンプト） */
export function estimateDialogueTokens(
  history: readonly ClassifierConversationMessage[],
  prompt: string,
): number {
  return history.reduce(
    (sum, message) => sum + estimateTextTokens(message.content),
    estimateTextTokens(prompt),
  );
}

/** Per-agent approval dialogue; evidence selection remains owned by the transcript renderer. （エージェント単位の承認対話。どの証拠を載せるかの選択はトランスクリプト描画側の責務のまま） */
export class ClassifierConversation {
  private state?: ConversationState;

  prepare(
    system: string,
    instructions: string,
    evidence: string,
    action: string,
    rebuild = false,
  ): ClassifierConversationTurn {
    // 【補足】履歴を再利用できる条件（すべて満たす場合のみ）:
    // 1. rebuild 指定がない
    // 2. 前回の状態があり、system プロンプトと instructions が同一
    // 3. 今回の evidence が前回の evidence を先頭に含む（追記だけされている）
    // 4. 前回判定した操作が今回の evidence 中に記録として残っている
    // 満たさなければ履歴なしで全文プロンプトを作り直す。
    const previous = this.state;
    let history: readonly ClassifierConversationMessage[] = [];
    let userPrompt: string;
    if (
      !rebuild &&
      previous &&
      previous.system === system &&
      previous.instructions === instructions &&
      evidence.startsWith(previous.evidence) &&
      this.retainsAction(evidence, previous.action)
    ) {
      history = previous.messages;
      userPrompt = buildClassifierUserPrompt(
        '',
        evidence.slice(previous.evidence.length),
        action,
      );
      // Bound the added dialogue, never shorten or reselect the renderer's evidence.
      // 追加される対話量には上限を設けるが、描画側が選んだ証拠を短くしたり選び直したりはしない。
      // 【補足】履歴込みのトークン数が予算を超え、かつ全文プロンプトより大きい場合だけ、
      // 履歴を捨てて全文プロンプト 1 本に切り替える。
      const tokens = estimateDialogueTokens(history, userPrompt);
      if (tokens > LLM_HISTORY_BUDGET.messageTokens) {
        const fullPrompt = buildClassifierUserPrompt(
          instructions,
          evidence,
          action,
        );
        if (tokens > estimateTextTokens(fullPrompt)) {
          history = [];
          userPrompt = fullPrompt;
        }
      }
    } else {
      userPrompt = buildClassifierUserPrompt(instructions, evidence, action);
    }
    return {
      history,
      userPrompt,
      complete: (sentPrompt, response) => {
        // Parallel approvals may share a prefix, but cannot overwrite a newer completed turn.
        // 並行して走る承認判定は同じ前半部分を共有しうるが、より新しく完了したターンを上書きしてはならない。
        // 【補足】prepare 時点の状態（previous）から変わっていれば、他の判定が先に完了したので何もしない。
        if (this.state !== previous) return;
        this.state = {
          system,
          instructions,
          evidence,
          action,
          messages: [
            ...history,
            { role: 'user', content: sentPrompt },
            { role: 'assistant', content: response },
          ],
        };
      },
    };
  }

  // 【補足】evidence は 1 行 1 JSON の記録列（JSON Lines）。各行から id を除いた内容が
  // 前回の action（を正規化した JSON）と一致する行があるかを調べる。
  // `const { id: _id, ...record }` は分割代入で id を取り除き残りを record に集める書き方。
  private retainsAction(evidence: string, action: string): boolean {
    const reviewed = JSON.stringify(JSON.parse(action));
    return evidence
      .split('\n')
      .filter(Boolean)
      .some((line) => {
        const { id: _id, ...record } = JSON.parse(line);
        return JSON.stringify(record) === reviewed;
      });
  }
}
