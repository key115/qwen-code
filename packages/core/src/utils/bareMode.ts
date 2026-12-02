/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ベアモード（bare mode / simple モード）」が有効かを判定する小さなユーティリティ。
// CLI フラグ、または環境変数 QWEN_CODE_SIMPLE のどちらかで有効化される。
// 主な呼び出し元: packages/cli/src/config/config.ts、packages/cli/src/llm.tsx、
// packages/cli/src/commands/sandbox.ts。ベアモードは最小構成モードで、起動時の暗黙の自動検出を省き、
// 明示的に渡された CLI 入力だけを使う（packages/cli/src/config/top-level-options.ts の --bare の説明より）。

// 【補足】ベアモードを有効化する環境変数名。
export const QWEN_CODE_SIMPLE_ENV_VAR = 'QWEN_CODE_SIMPLE';

// 【補足】環境変数の文字列を真偽値として解釈する。'1' / 'true' / 'yes' / 'on'（大文字小文字・前後空白は無視）
// のみ true、未設定や空文字は false。
export function isTruthy(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim());
}

// 【補足】CLI フラグが明示的に true、または環境変数が真値ならベアモード。
// cliFlag は省略可能（`?`）なので undefined の場合は環境変数だけで判定される。
export function isBareMode(cliFlag?: boolean): boolean {
  return cliFlag === true || isTruthy(process.env[QWEN_CODE_SIMPLE_ENV_VAR]);
}
