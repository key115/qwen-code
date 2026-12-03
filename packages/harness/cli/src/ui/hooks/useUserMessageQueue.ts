/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  enqueue as enqueueCommand,
  clearCommandQueue,
  dequeueAllMatching,
  subscribeToCommandQueue,
  getCommandQueueSnapshot,
  type PastedContent,
} from '@qwen-code/core';

// 【補足】このファイルの役割: モデルが応答中にユーザーが入力したプロンプトを「待ち行列（キュー）」に溜め、
// 入力欄の上に「送信待ちのメッセージ」として表示するためのフック。キューの実体は core の
// services/messageQueueManager.ts にある共通のコマンドキューで、ユーザー入力のほかに
// タスク完了通知やエージェント宛てのコマンドなども入る。このフックはその中から人間の入力だけを取り出して表示用に変換する。
// 呼び出し元: ui/AppContainer.tsx の useUserMessageQueue(shouldSkipSlashCommandsForQueuedPrompt)。

// 【補足】キュー内のコマンドが「人間が入力した通常のプロンプト」かを判定する。
// 条件: プロンプト種別である / 特定のエージェント宛てでない / 内部用のメタ情報でない / 発信元が人間（または不明）。
const isUserPrompt = (cmd: {
  commandMode: string;
  targetAgentId?: string;
  isMeta?: boolean;
  origin?: { kind: string };
}) =>
  cmd.commandMode === 'prompt' &&
  cmd.targetAgentId === undefined &&
  cmd.isMeta !== true &&
  (cmd.origin === undefined || cmd.origin.kind === 'human');

// 【補足】戻り値の型。
// - messageQueue: 表示用のプロンプト文字列の配列。
// - addMessage: プロンプトをキューに追加する（貼り付け内容や展開前テキストなどの付加情報も渡せる）。
// - clearQueue: キューを空にする。
// - getQueuedMessagesText: キューの内容を空行区切りの 1 つの文字列にまとめて返す（キューからは取り出さない）。
// - popAllMessages: 人間のプロンプトをすべてキューから取り出し、1 つの文字列にまとめて返す（入力欄へ戻す編集操作などで使う）。
export interface UseUserMessageQueueReturn {
  messageQueue: string[];
  addMessage: (
    message: string,
    options?: {
      pastedContents?: Record<number, PastedContent>;
      preExpansionText?: string;
      uuid?: string;
      suppressWorkflowKeyword?: boolean;
    },
  ) => void;
  clearQueue: () => void;
  getQueuedMessagesText: () => string;
  popAllMessages: () => string | undefined;
}

/**
 * Subscribes to the unified command queue and projects user prompts as a
 * display-only string[] for QueuedMessageDisplay. Also exposes the queue
 * mutators (enqueue/clear/pop) the UI needs.
 *
 * Task notifications and agent-targeted commands are filtered out — only
 * raw user prompts surface here.
 */
// 共通のコマンドキューを購読し、ユーザープロンプトを QueuedMessageDisplay の表示専用 string[] に変換する。
// UI が必要とするキューの操作（enqueue、clear、pop）も公開する。
// タスク通知とエージェント宛てコマンドを除き、元のユーザープロンプトだけをここに表示する。
export function useUserMessageQueue(
  shouldSkipSlashCommands?: (message: string) => boolean,
): UseUserMessageQueueReturn {
  // 【補足】useSyncExternalStore で React 外部のキューを購読する。キューが変わると getCommandQueueSnapshot の
  // 戻り値（新しい配列）が変わり、このコンポーネントが再描画される。
  const commandQueueSnapshot = useSyncExternalStore(
    subscribeToCommandQueue,
    getCommandQueueSnapshot,
  );

  const messageQueue = useMemo<string[]>(
    () =>
      commandQueueSnapshot
        .filter(isUserPrompt)
        .map((cmd) => (typeof cmd.prompt === 'string' ? cmd.prompt : ''))
        .filter(Boolean),
    [commandQueueSnapshot],
  );

  const addMessage = useCallback(
    (
      message: string,
      options?: {
        pastedContents?: Record<number, PastedContent>;
        preExpansionText?: string;
        uuid?: string;
        suppressWorkflowKeyword?: boolean;
      },
    ) => {
      const trimmed = message.trim();
      if (trimmed) {
        // 【補足】priority: 'next' は、タスク通知などより先に処理される優先度（core の enqueue の既定値でもある）。
        // 条件付きのスプレッド `...(条件 ? { key: 値 } : {})` で、指定があるオプションだけをプロパティとして追加する。
        // shouldSkipSlashCommands が true を返すと、先頭の / をスラッシュコマンドとして解釈しないよう印を付ける。
        enqueueCommand({
          prompt: trimmed,
          commandMode: 'prompt',
          priority: 'next',
          origin: { kind: 'human' },
          ...(shouldSkipSlashCommands?.(trimmed)
            ? { skipSlashCommands: true }
            : {}),
          ...(options?.pastedContents
            ? { pastedContents: options.pastedContents }
            : {}),
          ...(options?.preExpansionText
            ? { preExpansionPrompt: options.preExpansionText }
            : {}),
          ...(options?.uuid ? { uuid: options.uuid } : {}),
          ...(options?.suppressWorkflowKeyword
            ? { suppressWorkflowKeyword: true }
            : {}),
        });
      }
    },
    [shouldSkipSlashCommands],
  );

  const getQueuedMessagesText = useCallback(() => {
    if (messageQueue.length === 0) return '';
    return messageQueue.join('\n\n');
  }, [messageQueue]);

  const popAllMessages = useCallback(() => {
    const matched = dequeueAllMatching(isUserPrompt);
    if (matched.length === 0) return undefined;
    return matched
      .map((cmd) => (typeof cmd.prompt === 'string' ? cmd.prompt : ''))
      .filter(Boolean)
      .join('\n\n');
  }, []);

  return {
    messageQueue,
    addMessage,
    clearQueue: clearCommandQueue,
    getQueuedMessagesText,
    popAllMessages,
  };
}
