/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI に渡す権限モード（ツール実行時に承認を求めるかどうか）の
// 一覧を 1 か所で定義する。
// - types/queryOptionsSchema.ts の zod スキーマ（z.enum(PERMISSION_MODES)）で入力検証に使われる。
// - daemon/types.ts の DAEMON_APPROVAL_MODES や daemon-mcp の workspaceWrite ツールでも再利用される。
// 各モードのおおまかな意味:
//   plan      … 計画のみ立て、ファイル変更などは行わない
//   default   … 危険な操作の前に毎回ユーザーへ承認を求める
//   auto-edit … ファイル編集は自動承認、それ以外は確認する
//   auto      … LLM 分類器（classifier）が安全と判断した操作を自動承認し、危険なものは止める
//   yolo      … すべて自動承認（確認なし）
// CLI 側の対応する定義は packages/core/src/config/approval-mode.ts の ApprovalMode enum。
// 両者の値がずれると SDK から渡したモードを CLI が受け付けなくなるので、揃えておく必要がある。

// 【補足】`as const` を付けると配列が読み取り専用のタプル型になり、要素の型が string ではなく
// 'plan' | 'default' | ... というリテラル型として保持される。
export const PERMISSION_MODES = [
  'plan',
  'default',
  'auto-edit',
  'auto',
  'yolo',
] as const;

// 【補足】`(typeof X)[number]` は「配列 X の要素型」を取り出す書き方。結果は
// 'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo' のユニオン型（Java の enum に近い役割）。
// 値の一覧と型を二重管理せずに済む TypeScript の定番パターン。
export type PermissionMode = (typeof PERMISSION_MODES)[number];
