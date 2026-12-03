/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /output-style スラッシュコマンドの定義。
// 出力スタイル（モデルの応答の口調・形式を変えるシステムプロンプトの差し替え）を OutputStyleBrowser
// （components/OutputStyleBrowser.tsx）で選ばせ、プロジェクトのローカル設定（SettingScope.Local）に保存する。
// 選んだスタイルは現在の会話には反映されず、/clear や /new で新しい会話を始めたときに適用される
// （resetConversationSession.ts の resetOutputStyleForNewSession() 参照）。
// 途中でシステムプロンプトを変えるとプロンプトキャッシュが無効になるため、という設計【推測】。

import {
  DEFAULT_OUTPUT_STYLE_NAME,
  getErrorMessage,
  type OutputStyleConfig,
} from '@qwen-code/core';
import { SettingScope } from '../../config/settings.js';
import { OutputStyleBrowser } from '../components/OutputStyleBrowser.js';
import { MessageType } from '../types.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';

async function outputStyleAction(
  context: CommandContext,
): Promise<SlashCommandActionReturn> {
  const config = context.services.agentContext?.config;
  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'Configuration not available.',
    };
  }

  // 【補足】利用可能なスタイル（名前 → 設定）と定義一覧を Promise.all で並行取得する。
  // 分割代入 [styles, definitions] = ... で、配列で返る 2 つの結果を変数に振り分けている。
  let styles: Record<string, OutputStyleConfig | null>;
  let definitions: OutputStyleConfig[];
  try {
    [styles, definitions] = await Promise.all([
      config.getAvailableOutputStyles(),
      config.getAvailableOutputStyleDefinitions(),
    ]);
  } catch (error) {
    return {
      type: 'message',
      messageType: 'error',
      content: `Unable to load output styles: ${getErrorMessage(error)}`,
    };
  }

  // 【補足】activeStyleName は現在の会話で有効なスタイル、configuredStyleName はローカル設定に保存済みのスタイル。
  // 両者は異なりうる（保存しただけで、まだ /clear していない場合）。
  const activeStyleName =
    config.getOutputStyle()?.name ?? DEFAULT_OUTPUT_STYLE_NAME;
  const localOutputStyle = context.services.settings.forScope(
    SettingScope.Local,
  ).settings.outputStyle;
  const configuredStyleName =
    typeof localOutputStyle === 'string' ? localOutputStyle : undefined;

  // 【補足】onSelect の処理: プラグインが強制するスタイル（forceForPlugin）は変更不可なので無視し、
  // それ以外は設定に保存できた場合だけ Config に「次の会話で使うスタイル」として登録して案内を表示する。
  return {
    type: 'custom_dialog',
    component: (
      <OutputStyleBrowser
        styles={styles}
        definitions={definitions}
        activeStyleName={activeStyleName}
        configuredStyleName={configuredStyleName}
        onSelect={(name, style) => {
          if (style?.forceForPlugin) {
            return;
          }
          const saved = context.services.settings.setValue(
            SettingScope.Local,
            'outputStyle',
            name,
          );
          if (!saved) return;
          config.setRequestedOutputStyleName(name);
          context.ui.addItem(
            {
              type: MessageType.INFO,
              text: `Output style "${name}" saved for this project. Run /clear or /new to apply it. The current conversation is unchanged.`,
            },
            Date.now(),
          );
        }}
        onExit={() => context.ui.setCustomDialog(null)}
      />
    ),
  };
}

export const outputStyleCommand: SlashCommand = {
  name: 'output-style',
  description: 'Configure the output style for the next conversation',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  takesArgs: false,
  // 【補足】'local-jsx' は TUI の画面が必要なコマンドであることを示し、リモート制御（ブリッジ）経由では実行できない。
  bridgeCommandType: 'local-jsx',
  requiredStartupGates: ['commands'],
  action: outputStyleAction,
};
