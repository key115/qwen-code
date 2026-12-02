/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能プロセスの実行結果が「不明」であることを表す専用エラー型を定義する。
// 例えば起動失敗後の後片付け（プロセスの停止）が確認できなかった場合など、実際に何かが実行された可能性を
// 否定できないときに投げる。投げる側: managed-extension-process.ts、managed-extension-shell.ts。
// 受ける側: managed-runtime-tool-executor.ts が instanceof で判定し、ツール呼び出しを 'unknown' 状態にして
// 結果を確定させない（失敗扱いにして再実行されると二重実行になりうるため）。
export class ManagedExtensionExecutionUnknownError extends Error {}
