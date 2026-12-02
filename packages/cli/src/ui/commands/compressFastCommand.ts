/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CompressionStatus } from '@qwen-code/qwen-code-core';
import type { HistoryItemCompression } from '../types.js';
import { MessageType } from '../types.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/compress-fast` の定義。
// LLM を使わず、ルールベースで会話コンテキストを高速に圧縮する（古いツール出力や思考（thinking）部分を
// 取り除く）。実処理は packages/core/src/core/client.ts の tryCompressChatFast()。
// LLM に要約させる通常の `/compress`（compressCommand.ts）より速く、追加のトークン消費がない。
// services/BuiltinCommandLoader.ts で登録される。

// Estimated counts (#9309) get a '~' prefix so structured/headless consumers
// don't treat locally estimated numbers as API-reported token counts.
//
// 日本語
// 推定値のトークン数（#9309）には '~' を前置し、構造化出力やヘッドレス実行の利用側が
// ローカルで推定した数値を API が報告したトークン数と取り違えないようにする。
const formatTokenCount = (count: number, isEstimated?: boolean) =>
  isEstimated ? `~${count}` : String(count);

export const compressFastCommand: SlashCommand = {
  name: 'compress-fast',
  get description() {
    return t(
      'Fast context compression without AI. Strips old tool outputs and thinking parts.',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context) => {
    const { ui } = context;
    const executionMode = context.executionMode ?? 'interactive';

    // 【補足】対話モードで既に保留中の表示（別の圧縮など）があれば、二重実行を防ぐためエラーにする。
    if (executionMode === 'interactive' && ui.pendingItem) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: t('Already compressing, wait for previous request to complete'),
        },
        Date.now(),
      );
      return;
    }

    if (context.invocation?.args?.trim()) {
      return {
        type: 'message',
        messageType: 'info',
        content: t('The /compress-fast command does not accept arguments.'),
      };
    }

    // 【補足】圧縮中に表示する「処理中」状態の履歴項目（トークン数はまだ不明なので null）。
    const pendingMessage: HistoryItemCompression = {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        originalTokenCount: null,
        newTokenCount: null,
        compressionStatus: null,
      },
    };

    const config = context.services.config;
    const llmClient = config?.getLlmClient();
    if (!config || !llmClient) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const doCompress = async () => await llmClient.tryCompressChatFast();

    // 【補足】ACP モード（IDE 連携）では、進捗→結果を順に送るために非同期ジェネレーター
    // （`async function*`、`yield` で値を 1 つずつ非同期に返す関数）を使い、`stream_messages` として返す。
    // 受け取り側（acp-integration/session/Session.ts 等）は for await で各メッセージを順に送信する。
    // contextCompression.phase（progress / noop / done）はクライアントが表示行を更新するための情報。
    if (executionMode === 'acp') {
      const messages = async function* () {
        try {
          yield {
            messageType: 'info' as const,
            content: 'Compressing context (fast)...',
            contextCompression: { phase: 'progress' as const },
          };
          const compressed = await doCompress();
          if (
            !compressed ||
            compressed.compressionStatus === CompressionStatus.NOOP
          ) {
            yield {
              messageType: 'info' as const,
              content: t('No compression needed.'),
              // Terminal phase, so the client replaces its "compressing" row
              // instead of leaving it to be merged into this frame's text.
              //
              // 日本語
              // 終端フェーズを示す。こうするとクライアントは「圧縮中」の行をこのフレームの
              // テキストに統合して残すのではなく、置き換える。
              contextCompression: { phase: 'noop' as const },
            };
            return;
          }
          yield {
            messageType: 'info' as const,
            content: `Context compressed (${formatTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).`,
            contextCompression: {
              phase: 'done' as const,
              originalTokenCount: compressed.originalTokenCount,
              newTokenCount: compressed.newTokenCount,
              // An omitted flag travels as `false`, which is how the daemon's
              // own banner reads it (`isEstimated ? '~' : ''`). Core is more
              // conservative about an omitted flag (`?? true`, #9309).
              //
              // 日本語
              // フラグが省略されている場合は `false` として送る。これはデーモン自身のバナーが
              // 読み取る解釈（`isEstimated ? '~' : ''`）と同じ。一方 core 側は省略されたフラグを
              // より保守的に扱う（`?? true`、#9309）。
              originalTokenCountIsEstimated:
                compressed.originalTokenCountIsEstimated ?? false,
              newTokenCountIsEstimated:
                compressed.newTokenCountIsEstimated ?? false,
            },
          };
        } catch (e) {
          yield {
            messageType: 'error' as const,
            content: t('Failed to compress chat history: {{error}}', {
              error: e instanceof Error ? e.message : String(e),
            }),
          };
        }
      };

      return { type: 'stream_messages', messages: messages() };
    }

    // 【補足】対話モードと非対話モードの共通処理。対話モードでは結果を履歴に追加して undefined を返し、
    // 非対話モードでは結果をメッセージとして返す。finally で保留表示を必ず消す。
    try {
      if (executionMode === 'interactive') {
        ui.setPendingItem(pendingMessage);
      }

      const compressed = await doCompress();

      if (
        !compressed ||
        compressed.compressionStatus === CompressionStatus.NOOP
      ) {
        if (executionMode === 'interactive') {
          ui.addItem(
            {
              type: MessageType.INFO,
              text: t('No compression needed.'),
            },
            Date.now(),
          );
          return;
        }

        return {
          type: 'message',
          messageType: 'info',
          content: t('No compression needed.'),
        };
      }

      if (executionMode === 'interactive') {
        ui.addItem(
          {
            type: MessageType.COMPRESSION,
            compression: {
              isPending: false,
              originalTokenCount: compressed.originalTokenCount,
              newTokenCount: compressed.newTokenCount,
              compressionStatus: compressed.compressionStatus,
              compressionKind: 'fast',
              originalTokenCountIsEstimated:
                compressed.originalTokenCountIsEstimated,
              newTokenCountIsEstimated: compressed.newTokenCountIsEstimated,
            },
          } as HistoryItemCompression,
          Date.now(),
        );
        return;
      }

      return {
        type: 'message',
        messageType: 'info',
        content: `Context compressed (${formatTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).`,
      };
    } catch (e) {
      if (executionMode === 'interactive') {
        ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Failed to compress chat history: {{error}}', {
              error: e instanceof Error ? e.message : String(e),
            }),
          },
          Date.now(),
        );
        return;
      }

      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to compress chat history: {{error}}', {
          error: e instanceof Error ? e.message : String(e),
        }),
      };
    } finally {
      if (executionMode === 'interactive') {
        ui.setPendingItem(null);
      }
    }
  },
};
