/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トランスクリプト用ビルド（`--mode transcript`）で
// 同名の本体ファイル（execution-messages.ts）の代わりに使われる空の辞書。エクスポートされた
// 読み取り専用トランスクリプトにはトラジェクトリの「最近の実行（executions）」パネル（components/artifacts/TrajectoryExecutions.tsx 等）が無いため、文字列を同梱せずサイズを抑える。
// export 名を本体と揃えておかないと i18n 側の import が壊れるので、3 つとも空で定義している。
export const TRAJECTORY_EXECUTION_MESSAGES_EN = {};
export const TRAJECTORY_EXECUTION_MESSAGES_ZH = {};
export const TRAJECTORY_EXECUTION_MESSAGES_RU = {};
