/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースのスキル（skills）一覧をバックグラウンドで
// 再検証（revalidate）する際の間隔とタイムアウトを定数として一元管理する。
// 主な利用箇所: packages/cli/src/serve/workspace-service/index.ts と
// packages/cli/src/serve/workspace-skills-status.ts（スキル状態ルートの再検証処理）。
// 定数だけを別ファイルにしているのは、サービス本体とテストの双方から
// 重い依存なしに参照できるようにするため【推測】。

// Start throttle for background revalidation, measured from task start.
// バックグラウンド再検証の開始間隔の制限（スロットル）。前回タスクの「開始時刻」から測る。
// 【補足】1_000 は数値リテラルの区切り（Java の 1_000 と同じ）。単位はミリ秒。
export const WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS = 1_000;
// 【補足】1 回の再検証処理に許す最大時間（ミリ秒）。workspace-service/index.ts では
// バックグラウンド再検証の待ちを打ち切る withTimeout に、workspace-skills-status.ts では
// 進行中（pending）扱いを自動解放するタイマーに使われる。
export const WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS = 5_000;
