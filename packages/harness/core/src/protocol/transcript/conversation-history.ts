/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AssistantMessage, Message } from './message.js';

// 【補足】このファイルの役割: 会話履歴（Message[]）中のアシスタントメッセージから、
// thinking ブロックの「思考署名（thought signature）」を取り除くユーティリティ。
// 主な呼び出し元: core/src/agents/subagent-fork-context.ts、
// cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
// cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（モデル/プロバイダー切り替え時など）。

/**
 * Strips provider-specific thought signatures from runtime assistant messages.
 *
 * Runtime `Message[]` stores raw thinking blocks so provider switches can reuse
 * the durable transcript. Some providers reject thought signatures that were
 * emitted by a different backend, so session owners can sanitize the in-memory
 * assistant blocks before the next request.
 *
 * 日本語
 * 実行時のアシスタントメッセージから、プロバイダー固有の思考署名（thought signature）を取り除く。
 *
 * 実行時の `Message[]` は thinking ブロックを生のまま保持しており、プロバイダーを切り替えても
 * 永続化されたトランスクリプトを再利用できるようにしている。しかしプロバイダーによっては、
 * 別のバックエンドが発行した思考署名を拒否する。そのため、セッションの所有者は次のリクエストの前に
 * メモリ上のアシスタントブロックをサニタイズ（無害化）できる。
 *
 * 【補足】関数オーバーロード（overload）: 下の 2 つのシグネチャは型宣言だけで、実装は 3 つ目。
 * 可変配列を渡せば可変配列、readonly 配列を渡せば readonly 配列が返るよう型を合わせている
 * （Java のオーバーロードと違い、実装本体は 1 つだけ）。
 * 何も変わらなかった場合は元の配列をそのまま返す（参照が同じなので、呼び出し側は `!==` で変化を検出できる）。
 */
export function stripThoughtSignaturesFromMessages(
  messages: Message[],
): Message[];
export function stripThoughtSignaturesFromMessages(
  messages: readonly Message[],
): readonly Message[];
export function stripThoughtSignaturesFromMessages(
  messages: readonly Message[],
): readonly Message[] {
  let changed = false;

  const sanitized = messages.map((message) => {
    if (message.type !== 'assistant') {
      return message;
    }

    const nextAssistant = stripThoughtSignaturesFromAssistant(message);
    if (nextAssistant !== message) {
      changed = true;
    }
    return nextAssistant;
  });

  return changed ? sanitized : messages;
}

// 【補足】1 件のアシスタントメッセージについて、署名が空でない thinking ブロックの signature を '' に置き換える。
// 変更がなければ元のオブジェクトを返し、変更があれば新しいオブジェクトを組み立てる（イミュータブルな更新）。
function stripThoughtSignaturesFromAssistant(
  message: AssistantMessage,
): AssistantMessage {
  let changed = false;

  const content = message.message.content.map((block) => {
    if (block.type !== 'thinking' || block.signature === '') {
      return block;
    }

    changed = true;
    return {
      ...block,
      signature: '',
    };
  });

  if (!changed) {
    return message;
  }

  return {
    ...message,
    message: {
      ...message.message,
      content,
    },
  };
}
