/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の query() の間、ターンごとに付ける添付（attachment）を
// 「リトライしても同じものを使い回す」ための小さな状態管理を提供する。
// event-bus/llm/request-preparation.ts で要求準備のたびに prepare()、ターン確定時に commit() が
// 呼ばれる（インスタンスは event-bus/state.ts の requestMessages に保持される）。
// 【補足】なぜ必要か: 要求準備はエラー（例: プロンプト長超過→圧縮）で何度もやり直されることがある。
// 毎回 getAttachments() を呼ぶと UUID の異なる添付が重複して生成され、履歴に同じ内容が何度も
// 入ってしまう。そこで「同じターン番号の間は 1 度作った添付を保持」する。
import type { Attachment } from '../attachments/types.js';
import type { Message } from '../protocol/transcript/message.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  getPendingTurnMessages,
  type QueryRuntimeState,
} from './query-runtime-state.js';

/** Keeps durable per-turn attachments stable across request preparation retries. （要求準備のリトライをまたいで、ターン単位の永続的な添付を安定して保つ） */
export function createQueryRequestMessages(
  getAttachments?: (turnsUsed: number) => readonly Attachment[],
) {
  // 【補足】クロージャで turnCount / attachments を保持する（Java なら private フィールドを持つ
  // 小さなクラスに相当）。turnCount = -1 は「まだ一度も準備していない」の意味。
  let turnCount = -1;
  let attachments: Message[] = [];

  return {
    // 【補足】prepare(): 今回の要求に載せるメッセージを返す。
    //   - newMessages: このターンで初めて作った添付（ターンが変わった最初の準備時だけ非空）
    //   - pendingTurnMessages: 未送信のユーザーターン（ユーザーメッセージ + その入力添付）と
    //     このターンの添付を、UUID で重複排除して並べたもの。要求の末尾に置かれる。
    prepare(state: QueryRuntimeState) {
      let newMessages: readonly Message[] = [];
      if (turnCount !== state.turnCount) {
        attachments = (getAttachments?.(state.turnCount) ?? []).map(
          createAttachmentMessage,
        );
        turnCount = state.turnCount;
        newMessages = attachments;
      }
      // A retry can retain these attachments after the pending user message.
      // Keep one copy in the request tail even if compaction removed history.
      // リトライ時、これらの添付は保留中のユーザーメッセージの後ろに残っていることがある。
      // 圧縮で履歴から消えていても、要求の末尾には必ず 1 つだけ含めるようにする。
      const pendingTurnMessages: Message[] = [];
      const seen = new Set<string>();
      for (const message of [
        ...(getPendingTurnMessages(state) ?? []),
        ...attachments,
      ]) {
        if (seen.has(message.uuid)) continue;
        seen.add(message.uuid);
        pendingTurnMessages.push(message);
      }
      return { newMessages, pendingTurnMessages };
    },
    // 【補足】commit(): このターンの添付のうち、まだ state.messages に無いものを末尾へ追加した
    // 新しい状態を返す（無ければ同じ state をそのまま返す）。
    commit(state: QueryRuntimeState): QueryRuntimeState {
      if (attachments.length === 0) return state;
      const existingIds = new Set(
        state.messages.map((message) => message.uuid),
      );
      const missing = attachments.filter(
        (message) => !existingIds.has(message.uuid),
      );
      return missing.length === 0
        ? state
        : { ...state, messages: [...state.messages, ...missing] };
    },
  };
}
