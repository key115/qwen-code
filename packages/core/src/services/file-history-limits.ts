/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Dependency-free on purpose: the managed-tool wire protocol caps snapshot
// arrays with this value and is loaded on paths that must not pull in the
// file history service (and its `diff`/git utilities). The service re-exports
// it, so the retention cap and the wire cap stay one definition.
//
// 日本語
// 意図的に依存ゼロにしている: managed-tool のワイヤープロトコル（プロセス間通信の形式）は
// スナップショット配列の上限にこの値を使うが、そのプロトコルは file history サービス
// （とその `diff`/git ユーティリティ）を読み込んではいけない経路でロードされる。
// サービス側はこの値を再エクスポートしているため、保持上限とワイヤー上の上限は
// 単一の定義のまま保たれる。
//
// 【補足】このファイルの役割: ファイル履歴（チェックポイント）のスナップショット保持数の上限を
// 1 か所で定義する。参照元:
//   - packages/core/src/services/fileHistoryService.ts（保持数の上限として使い、再エクスポートもする）
//   - packages/core/src/tools/managed-tool-file-history-protocol.ts（受信配列長の検証）
//   - packages/cli/src/acp-integration/session/acp-display-translation-rows.ts（表示用チェックポイント数の上限）
// 重い依存を持つ fileHistoryService.ts から直接 import すると、軽量であるべき経路でも
// diff/git 関連モジュールまで評価されてしまうため、定数だけを別ファイルに切り出している。
export const MAX_SNAPSHOTS = 100;
