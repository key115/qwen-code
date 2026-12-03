/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { withQwenChatTracking } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import type { AuthenticateUpdateNotification } from '../types/acpTypes.js';

// 【補足】このファイルの役割:
// - OAuth ログインの途中で CLI から「この URL で認証してください」という通知（authenticate_update）が
//   届いたときに、VS Code の右下の通知で「ブラウザで開く / リンクをコピー / 閉じる」を提示する。
// - 呼び出し元: packages/vscode-ide-companion/src/services/qwenAgentManager.ts（ACP 接続の
//   onAuthenticateUpdate コールバック内）。

// Store reference to the current notification
// 現在表示中の通知への参照を保持する
// 【補足】Thenable は VS Code API の Promise 互換型（then を持つオブジェクト）。
// 【補足】現状この変数は代入・クリアされるだけで、他の場所からは読まれていない。
let currentNotification: Thenable<string | undefined> | null = null;

/**
 * Handle authentication update notifications by showing a VS Code notification
 * with the authentication URI and action buttons.
 *
 * 日本語
 * 認証更新通知を受けて、認証 URI とアクションボタン付きの VS Code 通知を表示する。
 * 【補足】showInformationMessage() は、ユーザーがボタンを押すか通知を閉じたときに解決される
 * Promise（Thenable）を返す。この関数自体は待たずにすぐ戻り、選択後の処理は then() 内で非同期に行う。
 *
 * @param data - Authentication update notification data containing the auth URI（認証 URI を含む通知データ）
 */
export function handleAuthenticateUpdate(
  data: AuthenticateUpdateNotification,
): void {
  // 【補足】URL が Qwen の公式 Web オリジンのものなら、流入元（'plugin' = IDE 拡張）を示す
  // トラッキング用パラメーターを付与する（packages/core/src/qwen/oauth-config.ts）。他の URL はそのまま。
  const authUri = withQwenChatTracking(data._meta.authUri, 'plugin');

  // Store reference to the current notification
  // 現在の通知への参照を保持する
  currentNotification = vscode.window.showInformationMessage(
    `Qwen Code needs authentication. Click an action below:`,
    'Open in Browser',
    'Copy Link',
    'Dismiss',
  );

  currentNotification.then((selection) => {
    if (selection === 'Open in Browser') {
      // Open the authentication URI in the default browser
      // 認証 URI を既定のブラウザで開く
      vscode.env.openExternal(vscode.Uri.parse(authUri));
      vscode.window.showInformationMessage(
        'Opening authentication page in your browser...',
      );
    } else if (selection === 'Copy Link') {
      // Copy the authentication URI to clipboard
      // 認証 URI をクリップボードにコピーする（リモート環境などでブラウザを直接開けない場合用）
      vscode.env.clipboard.writeText(authUri);
      vscode.window.showInformationMessage(
        'Authentication link copied to clipboard!',
      );
    }

    // Clear the notification reference after user interaction
    // ユーザー操作の後で通知への参照をクリアする
    currentNotification = null;
  });
}
