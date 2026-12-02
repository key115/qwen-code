/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/tools` コマンドの定義。利用可能な組み込みツール（MCP ツールを除く）の一覧を
// 履歴に TOOLS_LIST 項目として追加する。`/tools desc`（または descriptions）で説明文も表示する。
// 表示は packages/cli/src/ui/components/views/ToolsList.tsx（HistoryItemDisplay.tsx から呼ばれる）が行う。
// supportedModes を宣言していないため、services/commandUtils.ts の既定により対話モード専用となる。

import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import { MessageType, type HistoryItemToolsList } from '../types.js';
import { isMediaPolicyToolHiddenFromModel } from '@qwen-code/qwen-code-core/omni/policy/model-access.js';
import { t } from '../../i18n/index.js';

export const toolsCommand: SlashCommand = {
  name: 'tools',
  get description() {
    return t('List available Qwen Code tools. Usage: /tools [desc]');
  },
  kind: CommandKind.BUILT_IN,
  canRunDuringStreaming: true,
  action: async (context: CommandContext, args?: string): Promise<void> => {
    const subCommand = args?.trim();

    // Default to NOT showing descriptions. The user must opt in with an argument.
    // 既定では説明文を表示しない。表示するにはユーザーが引数で明示的に指定する必要がある。
    let useShowDescriptions = false;
    if (subCommand === 'desc' || subCommand === 'descriptions') {
      useShowDescriptions = true;
    }

    const toolRegistry = context.services.config?.getToolRegistry();
    if (!toolRegistry) {
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: t('Could not retrieve tool registry.'),
        },
        Date.now(),
      );
      return;
    }
    // 【補足】末尾の `!`（非 null アサーション）は「ここでは null/undefined でない」とコンパイラに伝える構文。
    // 直前で toolRegistry の取得に成功しているので config も存在する。
    const config = context.services.config!;

    const tools = toolRegistry.getAllTools();
    // Filter out MCP tools by checking for the absence of a serverName property
    // serverName プロパティが無いものだけを残すことで MCP ツールを除外する。
    // 【補足】`'serverName' in tool` はオブジェクトがそのプロパティを持つかを調べる演算子。
    const llmTools = tools.filter((tool) => !('serverName' in tool));

    const toolsListItem: HistoryItemToolsList = {
      type: MessageType.TOOLS_LIST,
      tools: llmTools.map((tool) => ({
        name: tool.name,
        displayName: tool.displayName,
        description: tool.description,
        // Omni media-policy tools without modelAccess.enabled are stripped
        // from the model's declarations but stay listed here for the human;
        // the flag renders a "fixed-only" marker so the discrepancy between
        // /tools and what the model can call is visible, not confusing.
        //
        // 日本語
        // modelAccess.enabled でない Omni のメディアポリシー系ツールは、モデルに渡す宣言からは除かれるが、
        // 人間向けのこの一覧には残す。このフラグで「固定用途のみ（fixed-only）」の印を表示し、/tools の表示と
        // モデルが実際に呼べるツールとの食い違いを、混乱ではなく見て分かる形にする。
        ...(isMediaPolicyToolHiddenFromModel(config, tool)
          ? { fixedOnly: true }
          : {}),
        // Surface the deferred/eager split so a `tools.eager` allowlist is
        // visible rather than silently reshaping the model's toolset — the
        // user-facing half of #10075.
        //
        // 日本語
        // 遅延（deferred）/即時（eager）の区別を表示し、`tools.eager` 許可リストがモデルのツール構成を
        // 黙って変えるのではなく見えるようにする（#10075 のユーザー向けの半分）。
        // 【補足】遅延ツールは初期状態ではモデルに宣言が渡されず、必要時に検索して読み込まれる。
        deferred: toolRegistry.isDeferredAndHidden(tool.name),
      })),
      showDescriptions: useShowDescriptions,
    };

    context.ui.addItem(toolsListItem, Date.now());
  },
};
