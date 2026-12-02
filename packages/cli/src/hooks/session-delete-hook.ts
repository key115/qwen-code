/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, DebugLogger } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: セッション削除時にユーザー定義フックの SessionDelete イベントを発火する
// 共通ヘルパー。主な呼び出し元:
// - packages/cli/src/ui/hooks/useDeleteCommand.ts（TUI の削除コマンド）
// - packages/cli/src/acp-integration/acpAgent.ts（ACP 経由のセッション削除）

// 【補足】fire-and-forget（発火して結果を待たない）で SessionDelete フックを実行する。
// - 戻り値は void で、呼び出し側を待たせない。`void promise` は「この Promise を意図的に待たない」ことを
//   明示する書き方（未処理 Promise の lint 警告を避ける）。
// - getHookSystem() がフック無効時に undefined を返すため `?.` で安全に呼ぶ。
// - フックの失敗は削除処理自体を失敗させず、警告ログだけを出す。
// - logger 引数のデフォルト値は config.getDebugLogger()（呼び出し側で別ロガーを渡すことも可能）。
export function fireSessionDeleteHook(
  config: Config,
  sessionId: string,
  logger: DebugLogger = config.getDebugLogger(),
): void {
  void config
    .getHookSystem()
    ?.fireSessionDeleteEvent(sessionId)
    .catch((error) => {
      logger.warn(
        `SessionDelete hook failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}
