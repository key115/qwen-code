/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 応答完了後フック（Stop フック）の結果 HookAfterResult を解釈し、
// 「クエリを止める」「何もしない」「注入テキストを新しいユーザーメッセージとして会話を続ける」の
// どれにするかを決める。続ける場合は次のループ状態（QueryRuntimeState）も作って返す。
// 型 HookAfterResult は ./hook-coordinator-types.ts、状態遷移は ./query-runtime-state.ts を参照。
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { UserMessage } from '../protocol/transcript/message.js';
import type { HookAfterResult } from './hook-coordinator-types.js';
import {
  createContinuationState,
  type QueryRuntimeState,
  type QueryTransition,
} from './query-runtime-state.js';

// 【補足】判定結果。すべて省略可能で、空オブジェクト {} は「フックによる変化なし（通常終了）」を意味する。
export interface HookContinuationResolution {
  terminalReason?: 'stopped';
  continuationMessage?: UserMessage;
  nextState?: QueryRuntimeState;
}

function buildContinuationMessage(options: {
  text: string;
  promptId: string;
  permissionMode?: string;
}): UserMessage {
  const message = createUserMessage(options.text, {
    // Hook continuations drive the model but are not human input: isMeta keeps
    // them out of the TUI history, rewind candidates, and title/suggestion
    // pickers while normalizeMessagesForAPI still sends them to the model.
    // フックによる継続はモデルを動かすが、人間の入力ではない。isMeta を付けることで、TUI の履歴、
    // 巻き戻し（rewind）候補、タイトル／提案生成の対象から外しつつ、normalizeMessagesForAPI では
    // 引き続きモデルに送られる。
    isMeta: true,
    origin: { kind: 'human' },
    permissionMode: options.permissionMode,
  });
  message.promptId = options.promptId;
  return message;
}

export function resolveHookAfterResult(options: {
  afterResult: HookAfterResult | null;
  state: QueryRuntimeState;
  promptId: string;
  permissionMode?: string;
}): HookContinuationResolution {
  // 【補足】判定の順序:
  // 1. フック結果なし → 何もしない。
  // 2. stopped → クエリを 'stopped' で終了。
  // 3. inject（注入テキスト）なし → 何もしない。
  // 4. inject あり → 継続メッセージを作り、次の状態へ遷移する。
  //    retryAsStopHook / blocked なら「Stop フックによるブロック」、それ以外は「通常の継続」として記録。
  const { afterResult, state, promptId, permissionMode } = options;
  if (!afterResult) {
    return {};
  }

  if (afterResult.stopped) {
    return {
      terminalReason: 'stopped',
    };
  }

  if (!afterResult.inject) {
    return {};
  }

  const stopHookActive =
    afterResult.retryAsStopHook === true || afterResult.blocked === true;
  const continuationMessage = buildContinuationMessage({
    text: afterResult.inject,
    promptId,
    permissionMode,
  });

  const transition: QueryTransition = stopHookActive
    ? { reason: 'stop_hook_blocking' }
    : { reason: 'after_hook_continuation' };
  // TODO: Replace runtime-only clearContext handling with a session-owner
  // protocol that starts a new session instead of mutating durable history.
  // TODO: 実行時だけで行っている clearContext の処理を、永続化された履歴を書き換えるのではなく
  // 新しいセッションを開始する、セッション所有者側のプロトコルに置き換える。
  // 【補足】clearContext のときは過去の履歴を捨て、継続メッセージだけを持つ状態から再開する。
  // 事前変換済みメッセージ（preProjected*）も履歴と対応しなくなるので undefined にしている。
  const history = afterResult.clearContext ? [] : state.messages;

  return {
    continuationMessage,
    nextState: createContinuationState(
      state,
      {
        messages: [...history, continuationMessage],
        pendingUserMessageUuid: continuationMessage.uuid,
        preProjectedMessages: afterResult.clearContext
          ? undefined
          : state.preProjectedMessages,
        preProjectedMessageCount: afterResult.clearContext
          ? undefined
          : state.preProjectedMessageCount,
        stopHookActive,
      },
      transition,
    ),
  };
}
