/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /compact（別名 /summarize, /compress）の定義。
// 会話履歴を LLM に要約させ、その要約で履歴を置き換えることでコンテキストウィンドウ
// （モデルに一度に渡せるトークン量）の消費を減らす。引数を付けると要約時の追加指示になる
// （例: `/compact テスト結果を重点的に残して`）。
// 実際の圧縮処理は context.runManualCompress（AppContainer 側で注入）が行い、
// ここでは前提条件のチェック、進行中表示、結果ステータスに応じたメッセージ表示を担う。
// 製品側は harness/cli/ui.ts から公開される createCompactCommand(hooks) で振る舞いを拡張できる。
import {
  CompressionStatus,
  QODER_PROVIDER_ID,
  type Config,
} from '@qwen-code/core';
import { MessageType, type HistoryItemCompression } from '../types.js';
import { CommandKind, type CommandContext, type SlashCommand } from './types.js';
import {
  COMPACT_NOOP_TEXT,
  getCompressionModelRequestFailureText,
} from '../../utils/compressionFailureText.js';

// 【補足】製品ごとに差し込める任意のフック（いずれも省略可）:
// - isResourceExhausted: 要約が空で返ってきたとき、原因が利用枠（クォータ）切れかどうかを判定する
// - onResourceExhausted: クォータ切れと判断されたときに呼ばれる（例: 課金・プラン案内を出す）
export interface CompactCommandHooks {
  isResourceExhausted?(context: CommandContext): Promise<boolean>;
  onResourceExhausted?(): void;
}

// 【補足】/compact コマンドを生成するファクトリ関数。hooks を省略した既定版が
// 下の compactCommand で、BuiltinCommandLoader などから組み込みコマンドとして使われる。
export function createCompactCommand(
  hooks: CompactCommandHooks = {},
): SlashCommand {
  return {
    name: 'compact',
    altNames: ['summarize', 'compress'],
    description: 'Compresses the context by replacing it with a summary',
    kind: CommandKind.BUILT_IN,
    autoExecute: true,
    action: async (context, args) => {
    const { ui } = context;
    // 【補足】pendingItem（進行中表示）が既にあれば、別の圧縮や処理が走っているとみなして二重実行を防ぐ。
    if (ui.pendingItem) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: 'Already compressing, wait for previous request to complete',
        },
        Date.now(),
      );
      return;
    }

    // In TUI, agentContext IS the Config object (Config implements AgentLoopContext)
    // TUI では Config が AgentLoopContext を実装しているため、agentContext は Config オブジェクトそのもの。
    const config = context.services.agentContext as Config | null;
    if (!config || !context.messages || !context.setMessages) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: 'Failed to compress: conversation not available.',
        },
        Date.now(),
      );
      return;
    }

    // 【補足】runManualCompress は対話 UI のセッションでのみ注入される。注入されない実行環境では使えない。
    if (!context.runManualCompress) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: 'Failed to compress: compaction is not available in this session.',
        },
        Date.now(),
      );
      return;
    }

    // Only refuse when there are truly no messages to compress
    // 圧縮できるメッセージが１件もない場合だけ拒否する。
    if (context.messages.length === 0) {
      ui.addItem(
        {
          type: MessageType.INFO,
          text: 'No messages to compact.',
        },
        Date.now(),
      );
      return;
    }

    // 【補足】「圧縮中」を示す仮の履歴項目。トークン数などは結果が出るまで null。
    const pendingMessage: HistoryItemCompression = {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        originalTokenCount: null,
        newTokenCount: null,
        compressionStatus: null,
      },
    };

    try {
      ui.setPendingItem(pendingMessage);

      // Shared entry: runManualCompress runs the pipeline AND applies post-compact
      // recovery attachments (files / plan / invoked skills / plan_mode /
      // mcp + agent listing delta re-announcements), persists the summary
      // message + attachment chain to the transcript, and swaps runtime
      // messages to the extended history. This mirrors the agent-loop's
      // onCompressionCompleted hook so /compact and auto-compact produce
      // identical post-compact state. The pending item is an internal command
      // lock/input-availability marker; AppContainer excludes it from visible
      // history because lifecycle events drive the progress panel.
      // runManualCompress は圧縮処理を実行し、圧縮後の復元用の添付情報（ファイル、計画、呼び出したスキル、plan_mode、MCP とエージェント一覧の変更通知）を反映する。
      // 要約と添付の連鎖をトランスクリプトに保存し、実行時のメッセージをこの履歴に差し替える。
      // エージェントループの onCompressionCompleted フックと同様に処理することで、/compact と自動圧縮の後の状態を一致させる。
      // 保留項目はコマンドのロックと入力可否を示す内部用の印。
      // 進捗パネルはライフサイクルイベントで更新するため、AppContainer はこの印を表示履歴に含めない。
      // 【補足】引数を要約時の追加指示として渡す。空文字なら undefined にして「指示なし」扱いにする。
      const customInstructions = (args ?? '').trim() || undefined;
      const result = await context.runManualCompress(customInstructions);

      // 【補足】結果は次の 3 通りに分岐する:
      //   1. PreCompact フック（ユーザー設定のフック）が圧縮を拒否した → 理由をエラー表示
      //   2. newHistory がある（成功）→ React 側のメッセージ状態を新しい履歴に差し替える
      //   3. それ以外（失敗・何もしなかった）→ ステータスごとの説明文を INFO で表示
      if (
        result.info.compressionStatus ===
        CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED
      ) {
        ui.addItem(
          {
            type: MessageType.ERROR,
            text:
              result.info.blockReason ??
              'Compaction was blocked by a PreCompact hook.',
          },
          Date.now(),
        );
      } else if (result.newHistory) {
        // Success path: the orchestrator's `onCompactionPersisted` callback
        // has already pushed the final `Conversation compacted …` row after
        // the JSONL write succeeded. We just sync the React messages state.
        // 正常時は、JSONL への書き込み後に onCompactionPersisted が最終行「Conversation compacted …」を追加済み。
        // ここでは React 側のメッセージ状態だけを同期する。
        const newHistory = result.newHistory;
        context.setMessages(() => newHistory);
      } else {
        const { compressionStatus, originalTokenCount } = result.info;
        // 【補足】失敗理由ごとのメッセージ:
        // - INFLATED_TOKEN_COUNT: 要約の方が元より長くなる（会話が短すぎる）
        // - MODEL_REQUEST: 要約用の LLM 呼び出しが失敗。クォータ切れならフックで通知
        // - EMPTY_SUMMARY: モデルが空の要約を返した。クォータ切れが原因ならそれとして案内
        // - TOKEN_COUNT_ERROR: トークン数の計算に失敗
        // - NOOP: 圧縮の必要がなく何もしなかった
        let text: string;
        switch (compressionStatus) {
          case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
            text = `Conversation is too short to compress (${originalTokenCount} tokens). The summary would be larger than the original.`;
            break;
          case CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST:
            text = getCompressionModelRequestFailureText(result.info);
            if (result.info.failureReason === 'quota_exhausted') {
              hooks.onResourceExhausted?.();
            }
            break;
          case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY: {
            const resourceExhausted =
              (await hooks.isResourceExhausted?.(context)) === true;
            if (resourceExhausted) {
              text = getCompressionModelRequestFailureText({
                failureReason: 'quota_exhausted',
                providerSource: QODER_PROVIDER_ID,
              });
              hooks.onResourceExhausted?.();
            } else {
              text =
                'Compression failed: the model returned an empty summary. Please try again.';
            }
            break;
          }
          case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
            text = 'Compression failed due to a token counting error.';
            break;
          case CompressionStatus.NOOP:
            text = COMPACT_NOOP_TEXT;
            break;
          default:
            text = `Compression returned no result (status=${compressionStatus}).`;
            break;
        }
        ui.addItem({ type: MessageType.INFO, text }, Date.now());
      }
    } catch (e) {
      ui.addItem(
        {
          type: MessageType.ERROR,
          text: `Failed to compress chat history (${context.messages.length} messages): ${
            e instanceof Error ? e.message : String(e)
          }`,
        },
        Date.now(),
      );
    } finally {
      // 【補足】成功・失敗どちらでも進行中表示を消し、次のコマンドを受け付けられるようにする。
      ui.setPendingItem(null);
    }
  },
  };
}

export const compactCommand = createCompactCommand();
