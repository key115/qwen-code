/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * /btw — Quick side question without interrupting the main conversation.
 *
 * With a question, starts a transient single-turn query in `btwHistoryStore`
 * (sharing the parent's system prompt, message history, and tool schemas for
 * prompt-cache alignment) and opens `BtwDialog` over it. Without a question,
 * reopens the newest running side question, else the last answer.
 */
// /btw はメインの会話を中断せずに別の質問をするためのコマンド。
// 質問があれば btwHistoryStore で１ターン限りの問い合わせを開始し、BtwDialog を開く。
// プロンプトキャッシュを共有できるよう、親のシステムプロンプト、メッセージ履歴、ツールスキーマを使う。
// 質問がなければ、実行中のうち最新の質問を開き直し、なければ最後の回答を表示する。

import type { Message } from '@qwen-code/core';
import { CommandKind, type SlashCommand } from './types.js';
import { BtwDialog } from '../components/BtwDialog.js';
import { btwHistoryStore } from '../state/btwHistoryStore.js';
import { persistentState } from '../../utils/persistentState.js';

export const btwCommand: SlashCommand = {
  name: 'btw',
  description:
    'Ask a quick side question without interrupting the main conversation',
  kind: CommandKind.BUILT_IN,
  autoExecute: false, // autocomplete into prompt, user types question after（コマンドをプロンプトに補完し、続けてユーザーが質問を入力する。）
  isSafeConcurrent: true, // can run while agent is busy（エージェントの処理中にも実行できる。）
  hideInput: true, // don't show /btw input in conversation feed（/btw の入力は会話の履歴に表示しない。）
  takesArgs: true,
  argumentHint: '[question]',

  action: async (context, args) => {
    const agentContext = context.services.agentContext;
    const config = agentContext?.config;
    btwHistoryStore.bindSession(config?.getSessionId());

    const onClose = () => context.ui.removeComponent();
    const question = args.trim();

    if (!question) {
      const requestId = btwHistoryStore.getReopenTargetId();
      if (!requestId) {
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content: 'Ask a quick side question: /btw `<question>`',
        };
      }
      return {
        type: 'custom_dialog' as const,
        component: <BtwDialog requestId={requestId} onClose={onClose} />,
      };
    }

    persistentState.update('btwUseCount', (current) => ({
      value: (current ?? 0) + 1,
      result: true,
    }));

    // The request starts before the dialog opens. If another dialog is open
    // the processor rejects this one, but the question keeps running and a
    // bare /btw shows it later.
    // ダイアログを開く前に問い合わせを開始する。
    // 他のダイアログが開いていて表示を拒否されても問い合わせは続き、後で引数なしの /btw から表示できる。
    const cacheSafeQuerySnapshot =
      agentContext?.getCacheSafeQuerySnapshot?.() ?? undefined;
    if (!config)
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: 'The session is not ready for a side question.',
      };
    const requestId = btwHistoryStore.ask(question, {
      config,
      cacheSafeQuerySnapshot,
      ...(!cacheSafeQuerySnapshot
        ? {
            parentToolSchemas: agentContext?.getParentToolSchemas?.(),
            messages: (context.messages ?? []) as Message[],
          }
        : {}),
      sessionId: config?.getSessionId(),
    });

    return {
      type: 'custom_dialog' as const,
      component: <BtwDialog requestId={requestId} onClose={onClose} />,
    };
  },
};
