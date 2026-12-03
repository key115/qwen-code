/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview /context slash command — visualizes the current context
 * window usage as a coloured progress bar with per-category token breakdown.
 */
// /context はコンテキストウィンドウの使用率を色付きの進捗バーで示し、分類別のトークン数も表示する。

// 【補足】このファイルの役割: スラッシュコマンド /context の定義。
// services/contextUsage/contextUsageCollector.ts の collectContextUsage() で
// 「システムプロンプト・ツール定義（スキーマ）・スキル・会話メッセージ」がそれぞれ何トークン使っているかを集計し、
// components/ContextWindowPanel.tsx のダイアログに渡して表示する。
// isSafeConcurrent: true なので、モデル応答中でも実行できる（読み取りのみで状態を変えないため）。

import { systemPromptToText } from '@qwen-code/core';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from './types.js';
import { ContextWindowPanel } from '../components/ContextWindowPanel.js';
import type { SkillDetail } from '../components/ContextWindowPanel.js';
import type { PromptBuildResult } from '@qwen-code/core';
import { collectContextUsage } from '../../services/contextUsage/contextUsageCollector.js';

export const contextCommand: SlashCommand = {
  name: 'context',
  description: 'Visualize current context window usage',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context: CommandContext) => {
    const config = context.services.agentContext?.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'Config not loaded.',
      };
    }

    // 【補足】システムプロンプトの構築結果（PromptBuildResult）は、キャッシュ済みのものがあればそれを使い、
    // まだなければ ensurePromptBuildResult() で構築してもらう。いずれも存在しない実行環境もあるため `?.()` で呼ぶ
    // （`f?.()` は「f が undefined なら呼ばずに undefined を返す」）。
    const messages = context.messages ?? [];
    let promptBuildResult: PromptBuildResult | undefined =
      context.services.agentContext?.getPromptBuildResult?.();
    if (!promptBuildResult) {
      promptBuildResult = await context.ensurePromptBuildResult?.();
    }
    const snapshot = await collectContextUsage({
      config,
      messages,
      requestSnapshot: config.getCacheSafeQuerySnapshot?.(),
      cachedSystemPrompt: promptBuildResult?.blocks,
      // 渲染文本就是 build result 的 text，别再走第二个 accessor。
      // （中国語コメントの訳）描画用テキストは構築結果の text そのものなので、別のアクセサを経由して取り直さないこと。
      cachedRenderedSystemPrompt: promptBuildResult
        ? systemPromptToText(promptBuildResult.blocks)
        : undefined,
      cachedParentToolSchemas:
        context.services.agentContext?.getParentToolSchemas?.(),
      session: {
        stats: context.session.stats.stats,
      },
    });

    // 【補足】集計結果（snapshot）の各値をパネルの props に展開して表示する。
    return {
      type: 'custom_dialog',
      component: (
        <ContextWindowPanel
          model={snapshot.model}
          contextWindowSize={snapshot.rawContextWindowTokens}
          tokenUsage={snapshot.tokenUsage}
          messageCount={messages.length}
          tokenStats={snapshot.tokenStats}
          systemPromptTokens={snapshot.systemPromptTokens}
          toolSchemaTokens={snapshot.toolSchemaTokens}
          skillDetails={snapshot.skillDetails as SkillDetail[]}
          skillFrontmatterTokens={snapshot.skillFrontmatterTokens}
          promptBuild={promptBuildResult}
          sessionStats={{
            ...context.session.stats,
            promptCount: snapshot.session.promptCount,
          }}
          onClose={() => context.ui.removeComponent()}
        />
      ),
    };
  },
};
