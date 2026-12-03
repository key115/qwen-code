/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /export スラッシュコマンドの定義。現在の会話をプレーンテキストにして出力する。
//   - /export <ファイル名> … ダイアログを出さず、カレントディレクトリ（process.cwd()）にファイル保存する
//   - /export（引数なし）   … ExportDialog（components/ExportDialog.tsx）を開き、クリップボードへのコピーか保存を選ばせる
// テキスト化とファイル名の整形は ui/utils/conversationExport.ts が担当する。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import fs from 'node:fs/promises';
import path from 'node:path';
import { getErrorMessage, type Message } from '@qwen-code/core';
import { ExportDialog } from '../components/ExportDialog.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { formatRawCommandInput } from '../utils/commandFormat.js';
import {
  buildDefaultExportFilename,
  normalizeExportFilename,
  renderMessagesToPlainText,
} from '../utils/conversationExport.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';

// 【補足】ファイル名を正規化（拡張子の補完など。conversationExport.ts の normalizeExportFilename 参照）し、
// カレントディレクトリ基準の絶対パスに UTF-8 で書き込む。戻り値は書き込んだ絶対パス（結果表示用）。
async function writeExportFile(
  fileName: string,
  content: string,
): Promise<string> {
  const normalizedName = normalizeExportFilename(fileName);
  const filePath = path.resolve(process.cwd(), normalizedName);
  await fs.writeFile(filePath, content, 'utf8');
  return filePath;
}

// 【補足】エクスポート対象のメッセージ一覧を取得する。
// UI はコマンド実行時に "/export ..." という入力自体をシステムメッセージ（subtype: 'local_command'）として
// 履歴の末尾に記録している。それがエクスポート結果に混ざらないよう、末尾がこのコマンドの入力そのものなら取り除く。
// 元の配列を壊さないよう、スプレッド構文 [...arr] で浅いコピーを作ってから pop() している。
function getConversationMessages(
  context: CommandContext,
  commandName: string,
): Message[] {
  if (!Array.isArray(context.messages)) {
    return [];
  }

  const messages = [...(context.messages as Message[])];
  const invocation = context.invocation;
  if (!invocation || invocation.name !== commandName || messages.length === 0) {
    return messages;
  }

  const lastMessage = messages[messages.length - 1];
  const recordedCommandInput = formatRawCommandInput(invocation.raw);
  if (
    recordedCommandInput &&
    lastMessage?.type === 'system' &&
    lastMessage.subtype === 'local_command' &&
    lastMessage.content === recordedCommandInput
  ) {
    messages.pop();
  }

  return messages;
}

// 【補足】ダイアログのボタン（コピー / 保存）から呼ばれる共通処理。
// action を実行して成功メッセージ or エラーメッセージを画面に追加し、結果に関わらず finally でダイアログを閉じる。
// errorVerb はエラー文 "Failed to <verb> conversation" に埋め込む動詞（'copy' / 'export'）。
async function runAndDismiss(
  context: CommandContext,
  action: () => Promise<string>,
  errorVerb: string,
): Promise<void> {
  try {
    const successText = await action();
    context.ui.addItem({ type: 'info', text: successText }, Date.now());
  } catch (error) {
    context.ui.addItem(
      {
        type: 'error',
        text: `Failed to ${errorVerb} conversation: ${getErrorMessage(error)}`,
      },
      Date.now(),
    );
  } finally {
    context.ui.removeComponent();
  }
}

export const exportCommand: SlashCommand = {
  name: 'export',
  description: 'Export the current conversation to a file or clipboard',
  argumentHint: '[filename]',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const messages = getConversationMessages(context, exportCommand.name);
    const trimmedArgs = args.trim();

    if (trimmedArgs) {
      try {
        const content = await renderMessagesToPlainText(
          messages,
          context.services.settings,
        );
        const filePath = await writeExportFile(trimmedArgs, content);
        return {
          type: 'message',
          messageType: 'info',
          content: `Conversation exported to: ${filePath}`,
        };
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to export conversation: ${getErrorMessage(error)}`,
        };
      }
    }

    // 【補足】引数なしの場合: 会話内容から既定のファイル名を作り、ダイアログを返す。
    // 戻り値の { type: 'custom_dialog', component } は ui/hooks/slashCommandProcessor.ts が画面に表示する。
    const defaultFilename = buildDefaultExportFilename(messages);

    return {
      type: 'custom_dialog',
      component: (
        <ExportDialog
          defaultFilename={defaultFilename}
          onCancel={() => {
            context.ui.removeComponent();
          }}
          onCopy={() =>
            runAndDismiss(
              context,
              async () => {
                const content = await renderMessagesToPlainText(
                  messages,
                  context.services.settings,
                );
                await copyToClipboard(
                  content,
                  context.services.settings.merged,
                );
                return 'Conversation copied to the clipboard';
              },
              'copy',
            )
          }
          onSave={(filename) =>
            runAndDismiss(
              context,
              async () => {
                const content = await renderMessagesToPlainText(
                  messages,
                  context.services.settings,
                );
                const filePath = await writeExportFile(filename, content);
                return `Conversation exported to: ${filePath}`;
              },
              'export',
            )
          }
        />
      ),
    };
  },
};
