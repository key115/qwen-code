/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { getAutoMemoryRoot, Storage } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/dream` の定義。自動メモリー（managed auto-memory）の
// トピックファイルを整理・統合（consolidate）する。「夢を見て記憶を整理する」比喩からの命名【推測】。
// 処理は 2 通り:
// 1. 構造化想起モード（memory recall mode = 'structured'）: MemoryManager.runManualDream() で
//    ランタイム側が別エージェント（forked agent）を使って統合まで完了させ、結果メッセージを返す。
// 2. それ以外: 統合用プロンプトを buildConsolidationPrompt() で生成し、`submit_prompt` として
//    メインモデルに送らせる（メインモデルが通常のファイルツールでメモリーファイルを編集する）。
//    完了後に writeDreamManualRun() で「手動 dream を実行した」記録をメタデータへ書く。
// MemoryManager は packages/core/src/memory/manager.ts にある。
export const dreamCommand: SlashCommand = {
  name: 'dream',
  get description() {
    return t('Consolidate managed auto-memory topic files.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  action: async (context) => {
    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    try {
      const projectRoot = config.getProjectRoot();
      const owner = config.getProjectMemoryOwner?.();
      const sessionId = config.getSessionId();

      // Structured recall mode forbids the main model from touching
      // managed-memory paths with general file tools, which the prompt-
      // submission consolidation flow requires — run the runtime-managed
      // dream (forked agent + operations apply + index rebuild) instead.
      //
      // 日本語
      // 構造化想起モードでは、メインモデルが汎用ファイルツールで管理メモリーのパスに触れることを禁止している。
      // しかしプロンプト送信型の統合フローはそれを必要とするため、代わりにランタイム管理の dream
      // （分岐エージェント + 操作の適用 + インデックス再構築）を実行する。
      if (config.getMemoryRecallMode?.() === 'structured') {
        const result = await config
          .getMemoryManager()
          .runManualDream(
            projectRoot,
            config,
            sessionId,
            undefined,
            context.abortSignal,
          );
        return {
          type: 'message',
          messageType: 'info',
          content: result.systemMessage ?? t('Dream completed.'),
        };
      }

      const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
      const transcriptDir = path.join(
        new Storage(projectRoot).getProjectDir(),
        'chats',
      );

      const prompt = config
        .getMemoryManager()
        .buildConsolidationPrompt(memoryRoot, transcriptDir);

      const recordDream = async () =>
        config
          .getMemoryManager()
          .writeDreamManualRun(projectRoot, sessionId, undefined, owner);

      // 【補足】ACP 側（packages/cli/src/acp-integration/）は submit_prompt の onComplete
      // （プロンプト処理完了時のコールバック）を扱わないため、先に記録を書き込む。`.catch(() => {})` で記録失敗は無視する
      // （await しない「投げっぱなし」の Promise が未処理拒否（unhandled rejection）にならないようにするため）。
      // 対話モードでは onComplete に渡し、モデルのターン完了後に記録する。
      if (context.executionMode === 'acp') {
        recordDream().catch(() => {});
        return { type: 'submit_prompt', content: prompt };
      }

      return {
        type: 'submit_prompt',
        content: prompt,
        onComplete: recordDream,
      };
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to process /dream: {{message}}', {
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  },
};
