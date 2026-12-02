/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree セッションのリストアが「現時点では実行できない」ことを表す
// エラークラスを 1 つだけ定義する。主な送出元は packages/cli/src/serve/server/session-restore.ts、
// session-worktree-restore.ts、worktree-snapshot-binding.ts、packages/cli/src/serve/routes/session.ts。
// packages/cli/src/serve/server/error-response.ts の sendBridgeError() が 409 と
// `code: 'worktree_restore_unavailable'` に変換する。循環 import を避けるため独立ファイルにしている【推測】。
// 【補足】`readonly code = ...` はクラスフィールド初期化子、`override` は親クラス Error の name を
// 上書きすることを明示する TypeScript 修飾子（Java の @Override に相当）。
export class WorktreeRestoreUnavailableError extends Error {
  readonly code = 'worktree_restore_unavailable';
  override readonly name = 'WorktreeRestoreUnavailableError';
}
