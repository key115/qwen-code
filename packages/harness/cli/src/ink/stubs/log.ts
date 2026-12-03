/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 上流のエラーログ関数の代替実装。'[ink]' を付けて標準エラーへ出力するだけ。
// 呼び出し元: packages/harness/cli/src/ink/ink.tsx、components/App.tsx、events/dispatcher.ts
// （イベントハンドラーや描画中に捕捉した例外を記録する）。
export function logError(error: unknown): void {
  console.error('[ink]', error);
}
