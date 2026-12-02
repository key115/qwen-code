/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/reload-plugins` の定義。
// ディスク上の拡張機能（extension）の変更を、CLI を再起動せずに再読み込みする。
// 実処理は packages/cli/src/config/extension-runtime-reload.ts の reloadPluginsRuntime()
// （コマンド・スキル・エージェント・ワークフロー・フック・MCP/LSP サーバーの再構築）。
// 再読み込みの進行状態は ExtensionRefreshState（packages/cli/src/config/extension-refresh-state.ts）で管理し、
// 「拡張機能が変更されたので再読み込みが必要」という UI 通知の表示/解除に使われる。対話モード（TUI）専用。
import {
  reloadPluginsRuntime,
  type ReloadPluginsSummary,
} from '../../config/extension-runtime-reload.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { t } from '../../i18n/index.js';
import {
  CommandKind,
  type CommandContext,
  type MessageActionReturn,
  type SlashCommand,
} from './types.js';

// 【補足】件数に応じて単数形/複数形の翻訳キーを選ぶ小さなヘルパー（例: "1 skill" / "3 skills"）。
function summaryCountTerm(
  count: number,
  singularKey: string,
  pluralKey: string,
): string {
  return t(count === 1 ? singularKey : pluralKey, {
    count: String(count),
  });
}

// 【補足】再読み込み結果の件数サマリーを「 · 」区切りの 1 行にする。
// 例: "2 extensions · 5 commands · 3 skills · ..."。export されておりテストから直接検証される。
export function formatReloadPluginsSummary(summary: ReloadPluginsSummary) {
  return [
    summaryCountTerm(
      summary.extensionCount,
      '{{count}} extension',
      '{{count}} extensions',
    ),
    summaryCountTerm(
      summary.commandCount,
      '{{count}} command',
      '{{count}} commands',
    ),
    summaryCountTerm(summary.skillCount, '{{count}} skill', '{{count}} skills'),
    summaryCountTerm(summary.agentCount, '{{count}} agent', '{{count}} agents'),
    summaryCountTerm(
      summary.workflowCount,
      '{{count}} workflow',
      '{{count}} workflows',
    ),
    summaryCountTerm(summary.hookCount, '{{count}} hook', '{{count}} hooks'),
    summaryCountTerm(
      summary.mcpServerCount,
      '{{count}} extension MCP server',
      '{{count}} extension MCP servers',
    ),
    summaryCountTerm(
      summary.lspServerCount,
      '{{count}} extension LSP server',
      '{{count}} extension LSP servers',
    ),
  ].join(' · ');
}

export const reloadPluginsCommand: SlashCommand = {
  name: 'reload-plugins',
  get description() {
    return t('Reload extension changes from disk');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (context: CommandContext): Promise<MessageActionReturn> => {
    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    // 【補足】共有の状態オブジェクトが無い場合（テスト等）は使い捨てのインスタンスで代用する。
    const extensionRefreshState =
      context.services.extensionRefreshState ?? new ExtensionRefreshState();

    // 【補足】再読み込みの開始を通知し、世代番号（revision）を受け取る。
    // 完了/失敗の通知にこの番号を渡すことで、後から始まった別の再読み込みの状態を
    // 古い再読み込みの完了が上書きしないようにしている（番号が一致しなければ無視される）。
    // 再読み込み中にファイルが変更された場合は、完了時に改めて「再読み込みが必要」と通知される。
    const revision = extensionRefreshState.notifyExtensionsReloadStarted();
    try {
      const summary = await reloadPluginsRuntime({
        config,
        reloadCommands: context.ui.reloadCommands,
      });
      extensionRefreshState.clearExtensionsChanged(revision);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Reloaded extensions: {{summary}}', {
          summary: formatReloadPluginsSummary(summary),
        }),
      };
    } catch (error) {
      // 【補足】失敗時は「再読み込みが必要」状態に戻し、ユーザーに再試行を促す通知を出させる。
      // 第 1 引数の undefined は理由文字列を既定値（'extension reload failed'）にするため。
      extensionRefreshState.markExtensionsReloadFailed(undefined, revision);
      return {
        type: 'message',
        messageType: 'error',
        content:
          error instanceof Error
            ? t('Reload failed: {{message}}', { message: error.message })
            : t('Reload failed.'),
      };
    }
  },
};
