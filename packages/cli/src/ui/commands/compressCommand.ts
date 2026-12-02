/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryItemCompression } from '../types.js';
import { isCompressionFailureStatus } from '@qwen-code/qwen-code-core';
import { MessageType } from '../types.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import {
  formatCompressionTokenCount,
  getCompressionFailureStatusText,
} from '../utils/compression-text.js';

// 【補足】このファイルの役割: スラッシュコマンド `/compress [指示]`（別名 `/summarize`）の定義。
// LLM に会話履歴を要約させ、要約で置き換えることでコンテキストウィンドウ（トークン数）を空ける。
// 実処理は packages/core/src/core/client.ts の tryCompressChat()（force=true で閾値に関係なく実行）。
// 引数は「要約時に重視してほしい点」などのカスタム指示として要約プロンプトに渡される。
// LLM を使わない高速版は compressFastCommand.ts。services/BuiltinCommandLoader.ts で登録される。

// Cap user-supplied compression instructions. The compression side-query has
// no input-truncation retry today, so an unbounded instruction string would
// inflate the side-query prompt and risk a PTL the compaction path can't
// recover from. 2000 chars is generous for human-typed focus directives
// without exposing that failure mode.
//
// 日本語
// ユーザーが指定する圧縮指示の長さに上限を設ける。現在、圧縮用の補助クエリ（side-query）には
// 入力を切り詰めて再試行する仕組みがないため、長さ無制限の指示文字列は補助クエリのプロンプトを
// 膨らませ、圧縮処理側で回復できない PTL（prompt too long＝プロンプト長超過）を招くおそれがある。
// 2000 文字あれば、人が入力する「重点の指示」には十分な余裕があり、その失敗も起こさない。
const MAX_COMPRESS_INSTRUCTIONS_CHARS = 2000;

export const compressCommand: SlashCommand = {
  name: 'compress',
  altNames: ['summarize'],
  get description() {
    return t('Compresses the context by replacing it with a summary.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context) => {
    const { ui } = context;
    const executionMode = context.executionMode ?? 'interactive';
    // 【補足】要約は LLM 呼び出しで時間がかかるため、Esc による中断（AbortSignal）に対応する。
    const abortSignal = context.abortSignal;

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

    const rawArgs = context.invocation?.args?.trim() ?? '';
    const wasTruncated = rawArgs.length > MAX_COMPRESS_INSTRUCTIONS_CHARS;
    const customInstructions = rawArgs
      ? rawArgs.slice(0, MAX_COMPRESS_INSTRUCTIONS_CHARS)
      : undefined;
    // Surface the silent cap so a user pasting an over-long focus directive
    // knows their instructions were clipped mid-text rather than silently
    // changing the summary's behaviour.
    //
    // 日本語
    // 暗黙の上限を表に出す。長すぎる指示を貼り付けたユーザーが、要約の振る舞いが知らないうちに
    // 変わったのではなく、指示が文の途中で切り詰められたのだと分かるようにする。
    const truncationNotice = wasTruncated
      ? t('Compression instructions were truncated to {{max}} characters.', {
          max: String(MAX_COMPRESS_INSTRUCTIONS_CHARS),
        })
      : undefined;

    // 【補足】promptId はテレメトリ/ログで今回の圧縮呼び出しを識別するための ID。
    // 第 2 引数 true は force（自動圧縮の閾値に達していなくても圧縮する）。
    const doCompress = async () => {
      const promptId = `compress-${Date.now()}`;
      return await llmClient.tryCompressChat(
        promptId,
        true,
        abortSignal,
        customInstructions,
      );
    };

    // 【補足】ACP モードでは非同期ジェネレーターで「(切り詰め通知) → 進捗 → 結果」を順に yield し、
    // `stream_messages` として返す（compressFastCommand.ts と同じ方式）。
    if (executionMode === 'acp') {
      const messages = async function* () {
        try {
          if (truncationNotice) {
            yield {
              messageType: 'info' as const,
              content: truncationNotice,
              // The daemon locale files have no translation for this sentence,
              // so hosts that render their own language take it from here. Its
              // own key, not `contextCompression`: the result frame that follows
              // merges into the same block and would overwrite a shared key.
              //
              // 日本語
              // デーモンのロケールファイルにはこの文の翻訳が無いので、独自言語で描画するホストは
              // ここから情報を取る。`contextCompression` ではなく専用のキーにしているのは、
              // 後続の結果フレームが同じブロックに統合され、共有キーだと上書きされてしまうため。
              contextCompressionNotice: {
                phase: 'notice' as const,
                instructionsLimit: MAX_COMPRESS_INSTRUCTIONS_CHARS,
              },
            };
          }
          yield {
            messageType: 'info' as const,
            content: 'Compressing context...',
            contextCompression: { phase: 'progress' as const },
          };
          const compressed = await doCompress();
          if (
            !compressed ||
            isCompressionFailureStatus(compressed.compressionStatus)
          ) {
            yield {
              messageType: 'error' as const,
              content: compressed
                ? getCompressionFailureStatusText({
                    compressionStatus: compressed.compressionStatus,
                    originalTokenCount: compressed.originalTokenCount,
                  })
                : t('Failed to compress chat history.'),
            };
            return;
          }
          yield {
            messageType: 'info' as const,
            content:
              `Context compressed (${formatCompressionTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatCompressionTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).` +
              (compressed.warning ? `\n⚠️ ${compressed.warning}` : ''),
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
              ...(compressed.warning ? { warning: compressed.warning } : {}),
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

    try {
      if (executionMode === 'interactive') {
        if (truncationNotice) {
          ui.addItem(
            { type: MessageType.INFO, text: truncationNotice },
            Date.now(),
          );
        }
        ui.setPendingItem(pendingMessage);
      }

      const compressed = await doCompress();

      if (abortSignal?.aborted) {
        return;
      }

      // 【補足】対話モードでは、失敗ステータス（例: 要約後にかえってトークンが増えた等）も
      // COMPRESSION 項目として下で表示し、表示コンポーネント側でステータスに応じた文言を出す。
      // 非対話モードでは失敗ステータスを文字列にしてエラーとして返す。
      if (
        !compressed ||
        (executionMode !== 'interactive' &&
          isCompressionFailureStatus(compressed.compressionStatus))
      ) {
        if (executionMode === 'interactive') {
          ui.addItem(
            {
              type: MessageType.ERROR,
              text: t('Failed to compress chat history.'),
            },
            Date.now(),
          );
          return;
        }

        return {
          type: 'message',
          messageType: 'error',
          content: compressed
            ? getCompressionFailureStatusText({
                compressionStatus: compressed.compressionStatus,
                originalTokenCount: compressed.originalTokenCount,
              })
            : t('Failed to compress chat history.'),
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
              compressionKind: 'summarize',
              originalTokenCountIsEstimated:
                compressed.originalTokenCountIsEstimated,
              newTokenCountIsEstimated: compressed.newTokenCountIsEstimated,
            },
          } as HistoryItemCompression,
          Date.now(),
        );
        if (compressed.warning) {
          ui.addItem(
            { type: MessageType.INFO, text: `⚠️ ${compressed.warning}` },
            Date.now(),
          );
        }
        return;
      }

      return {
        type: 'message',
        messageType: 'info',
        content:
          `${truncationNotice ? `${truncationNotice} ` : ''}Context compressed (${formatCompressionTokenCount(compressed.originalTokenCount, compressed.originalTokenCountIsEstimated)} -> ${formatCompressionTokenCount(compressed.newTokenCount, compressed.newTokenCountIsEstimated)}).` +
          (compressed.warning ? `\n⚠️ ${compressed.warning}` : ''),
      };
    } catch (e) {
      // If cancelled via ESC, don't show error — cancelSlashCommand already handled UI
      // ESC で取り消された場合はエラーを表示しない。UI の後始末は cancelSlashCommand が済ませている
      if (abortSignal?.aborted) {
        return;
      }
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
