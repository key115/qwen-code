/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/forget <テキスト>` の定義。
// 自動メモリー（managed auto-memory。エージェントがプロジェクトについて自動で記録した記憶）から、
// 指定テキストに一致するエントリを削除する。処理はコアの MemoryManager
// （config.getMemoryManager()）に委譲する。対話 UI と ACP（エディター連携プロトコル）で使える。
// 処理の流れ:
// 1. 引数が空なら使い方のエラーを返す。Config 未ロードでもエラー。
// 2. selectForgetCandidates() で削除候補を選ぶ。config を渡しているので、候補の選定には
//    LLM が使われ、失敗時はヒューリスティック（文字列一致ベース）にフォールバックする
//    （packages/core/src/memory/forget.ts の selectManagedAutoMemoryForgetCandidates()）。
// 3. forgetMatches() で候補を実際に削除し、結果の systemMessage を表示する。
//    systemMessage が無ければ「一致なし」を表示する（`??` は null/undefined のときだけ右辺を使う演算子）。
// 4. 例外はキャッチしてエラーメッセージとして返す（UI を落とさないため）。
export const forgetCommand: SlashCommand = {
  name: 'forget',
  get description() {
    return t('Remove matching entries from managed auto-memory.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  argumentHint: '<memory text to remove>',
  action: async (context, args) => {
    const query = args.trim();

    if (!query) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Usage: /forget <memory text to remove>'),
      };
    }

    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    try {
      const selection = await config
        .getMemoryManager()
        .selectForgetCandidates(config.getProjectRoot(), query, { config });

      const result = await config
        .getMemoryManager()
        .forgetMatches(config.getProjectRoot(), selection.matches, undefined, {
          config,
        });
      return {
        type: 'message',
        messageType: 'info',
        content:
          result.systemMessage ??
          t('No managed auto-memory entries matched: {{query}}', { query }),
      };
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to process /forget: {{message}}', {
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  },
};
