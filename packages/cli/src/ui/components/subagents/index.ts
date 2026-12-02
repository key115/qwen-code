/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント関連 UI のバレル（barrel）ファイル。
// 複数モジュールの export をまとめて再エクスポートし、利用側が `subagents/index.js` から
// 一括で import できるようにする（Java のパッケージ公開 API に近い役割）。
// 【推測】現在 DialogManager.tsx は各コンポーネントのファイルを直接 import しており、このファイル経由ではない。

// Creation Wizard
// 作成ウィザード
export { AgentCreationWizard } from './create/AgentCreationWizard.js';

// Management Dialog
// 管理ダイアログ
export { AgentsManagerDialog } from './manage/AgentsManagerDialog.js';

// Execution Display: the verbose inline frame was retired. Live progress
// is now rendered by `LiveAgentPanel` (always-on roster, beneath the
// composer) and `BackgroundTasksDialog` (Down-arrow detail view).
//
// 日本語
// 実行状況の表示: 以前あった詳細なインライン表示枠は廃止された。実行中の進捗は現在、
// `LiveAgentPanel`（入力欄の下に常時表示されるエージェント一覧）と
// `BackgroundTasksDialog`（下矢印キーで開く詳細ビュー）で描画される。
