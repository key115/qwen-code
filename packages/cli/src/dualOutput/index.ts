/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dualOutput モジュールのバレル（barrel）ファイル。
// 外部から使う DualOutputBridge・DualOutputContext・useDualOutput をまとめて再エクスポート（re-export）する。
// デュアル出力とは、通常の TUI 表示と並行して、同じセッションのイベントを JSON で
// 別の出力先（--json-fd のファイルディスクリプタや --json-file のファイル）にも書き出す機能。
export { DualOutputBridge } from './DualOutputBridge.js';
export { DualOutputContext, useDualOutput } from './DualOutputContext.js';
