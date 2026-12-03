/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import type { DiffManager } from '../diff-manager.js';
import type { WebViewProvider } from '../webview/providers/WebViewProvider.js';
import { getErrorMessage } from '../utils/errorMessage.js';
import { resolveWorkspacePath } from '../utils/file-path.js';
import { CHAT_VIEW_ID_SIDEBAR } from '../constants/viewIds.js';

// 【補足】このファイルの役割: VS Code のコマンドパレットやメニューから実行される Qwen Code 拡張の
// コマンド群（チャットを開く、差分表示、認証、ログ表示など）を登録する。
// - extension.ts の activate() から registerNewCommands() が呼ばれる。
// - 下のコマンド ID 文字列は package.json の contributes.commands / menus / keybindings と一致している
//   必要がある（不一致だとメニューから実行しても何も起きない）。
// - qwen-code.* と qwenCode.* の 2 系統の接頭辞が混在しているが、どちらも同じ拡張のコマンド。

// 【補足】ログ出力関数の型エイリアス（Java の関数型インターフェース Consumer<String> 相当）。
type Logger = (message: string) => void;

export const runQwenCodeCommand = 'qwen-code.runQwenCode';
export const showDiffCommand = 'qwenCode.showDiff';
export const closeDiffCommand = 'qwenCode.closeDiff';
export const openChatCommand = 'qwen-code.openChat';
export const openNewChatTabCommand = 'qwenCode.openNewChatTab';
export const authCommand = 'qwen-code.auth';
export const focusChatCommand = 'qwen-code.focusChat';
export const newConversationCommand = 'qwen-code.newConversation';
export const showLogsCommand = 'qwen-code.showLogs';

/**
 * Register all Qwen Code chat-related commands.
 *
 * `openChat` and `newConversation` always open an editor tab, while
 * `focusChat` focuses the Activity Bar chat view.
 *
 *
 * 日本語
 * Qwen Code のチャット関連コマンドをすべて登録する。
 *
 * `openChat` と `newConversation` は常にエディタータブを開き、
 * `focusChat` はアクティビティバー（左端のアイコン列）のチャットビューにフォーカスする。
 * 【補足】registerCommand() が返す Disposable（Java の AutoCloseable に近い「後片付け用ハンドル」）を
 * context.subscriptions に入れておくと、拡張機能の無効化時に VS Code が自動でコマンド登録を解除する。
 *
 * @param context - VS Code extension context for subscription management（購読・後片付けを管理する拡張機能コンテキスト）
 * @param log - Logger function for debug output（デバッグ出力用のログ関数）
 * @param diffManager - Diff manager for showing file diffs（ファイル差分を表示する DiffManager）
 * @param getWebViewProviders - Returns all active editor-tab WebView providers（開いているエディタータブの WebView プロバイダーをすべて返す関数）
 * @param createWebViewProvider - Factory to create a new editor-tab WebView provider（新しいエディタータブ用 WebView プロバイダーを作るファクトリ）
 * @param outputChannel - Optional output channel for the showLogs command（showLogs コマンドで表示する出力チャネル。任意）
 */
export function registerNewCommands(
  context: vscode.ExtensionContext,
  log: Logger,
  diffManager: DiffManager,
  getWebViewProviders: () => WebViewProvider[],
  createWebViewProvider: () => WebViewProvider,
  outputChannel?: vscode.OutputChannel,
): void {
  const disposables: vscode.Disposable[] = [];

  // Open Chat: show the most recent editor tab or create a new one
  // チャットを開く: 最後に作られたエディタータブを表示する。無ければ新しく作る。
  disposables.push(
    vscode.commands.registerCommand(openChatCommand, async () => {
      const providers = getWebViewProviders();
      if (providers.length > 0) {
        await providers[providers.length - 1].show();
      } else {
        const provider = createWebViewProvider();
        await provider.show();
      }
    }),
  );

  // 【補足】差分表示コマンド。チャット UI（Webview）でファイル変更の提案が来たときなどに呼ばれ、
  // 変更前（oldText）と変更後（newText）を VS Code の差分エディターで表示する。
  // permissionRequestId は、CLI 側の「この編集を許可するか」の権限リクエストと差分タブを紐付ける ID。
  disposables.push(
    vscode.commands.registerCommand(
      showDiffCommand,
      async (args: {
        path: string;
        oldText: string;
        newText: string;
        readOnly?: boolean;
        permissionRequestId?: string;
      }) => {
        try {
          const absolutePath = resolveWorkspacePath(args.path);
          log(`[Command] Showing diff for ${absolutePath}`);
          await diffManager.showDiff(absolutePath, args.oldText, args.newText, {
            readOnly: args.readOnly === true,
            permissionRequestId: args.permissionRequestId,
          });
        } catch (error) {
          const errorMsg = getErrorMessage(error);
          log(`[Command] Error showing diff: ${errorMsg}`);
          vscode.window.showErrorMessage(`Failed to show diff: ${errorMsg}`);
        }
      },
    ),
  );

  // 【補足】差分タブを閉じるコマンド。第 2 引数 true の意味は diff-manager.ts の closeDiff() を参照。
  disposables.push(
    vscode.commands.registerCommand(
      closeDiffCommand,
      async (filePath: string, permissionRequestId?: string) =>
        diffManager.closeDiff(
          resolveWorkspacePath(filePath),
          true,
          permissionRequestId,
        ),
    ),
  );

  // Open New Chat Tab: always create a new editor tab
  // 新しいチャットタブを開く: 常に新しいエディタータブを作る（initialModelId で初期モデルを指定可能）。
  disposables.push(
    vscode.commands.registerCommand(
      openNewChatTabCommand,
      async (args?: { initialModelId?: string }) => {
        const provider = createWebViewProvider();
        provider.setInitialModelId(args?.initialModelId);
        await provider.show();
      },
    ),
  );

  disposables.push(
    // 【補足】認証コマンド: 既存（または新規）のチャットタブを表示してから、対話的なログイン処理を始める。
    vscode.commands.registerCommand(authCommand, async () => {
      const providers = getWebViewProviders();
      const provider =
        providers.length > 0
          ? providers[providers.length - 1]
          : createWebViewProvider();

      await provider.show();
      await provider.startInteractiveAuth();
    }),
  );

  // 【補足】qwen-code.logout / qwen-code.upgrade の 2 コマンドをループでまとめて登録する。
  // `as const` により action の型が 'logout' | 'upgrade' に絞られ、startSubscriptionAction() の引数型と合う。
  for (const action of ['logout', 'upgrade'] as const) {
    disposables.push(
      vscode.commands.registerCommand(`qwen-code.${action}`, async () => {
        const providers = getWebViewProviders();
        const provider = providers.length
          ? providers[providers.length - 1]
          : createWebViewProvider();
        await provider.show();
        await provider.startSubscriptionAction(action);
      }),
    );
  }

  // Focus Chat: bring the Activity Bar chat view to front.
  // チャットにフォーカス: アクティビティバーのチャットビューを前面に出す。
  // 【補足】VS Code はビューごとに `<ビューID>.focus` というコマンドを自動で用意している。
  disposables.push(
    vscode.commands.registerCommand(focusChatCommand, async () => {
      await vscode.commands.executeCommand(`${CHAT_VIEW_ID_SIDEBAR}.focus`);
    }),
  );

  // New Conversation: open a new editor tab for a fresh conversation
  // 新しい会話: 新しい会話用のエディタータブを開く。
  disposables.push(
    vscode.commands.registerCommand(newConversationCommand, async () => {
      const provider = createWebViewProvider();
      await provider.show();
    }),
  );

  // Show Logs: reveal the output channel
  // ログ表示: 出力チャネル（「出力」パネル）を表示する。
  disposables.push(
    vscode.commands.registerCommand(showLogsCommand, async () => {
      if (outputChannel) {
        outputChannel.show(true);
      } else {
        vscode.window.showWarningMessage(
          'Qwen Code Companion log channel is not available.',
        );
      }
    }),
  );

  context.subscriptions.push(...disposables);
}
