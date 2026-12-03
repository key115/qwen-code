/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core パッケージ（@qwen-code/core）にある「セッションのトークン使用量を
// 永続化する」機能を、CLI 側の hooks ディレクトリから再エクスポート（re-export）するだけの中継ファイル。
// - bindSessionUsagePersistence(): 使用量をセッションの保存先へ書き込む処理を紐付け、解除関数（disposer）を返す。
// - INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS: 対話モードでリクエストの完了を待つタイムアウト値。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
// - `type` 付きのエクスポートは型だけを再エクスポートする（実行時には消える、TypeScript 固有の構文）。
export {
  bindSessionUsagePersistence,
  INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS,
  type SessionUsagePersistenceDisposer,
} from '@qwen-code/core';