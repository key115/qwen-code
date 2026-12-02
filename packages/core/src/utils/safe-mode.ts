/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isTruthy } from './bareMode.js';
// 【補足】このファイルの役割: 環境変数 QWEN_CODE_SAFE_MODE でセーフモード（ユーザーによるカスタマイズ ——
// コンテキストファイル、フック、拡張機能、スキル、MCP サーバーなど —— をすべて無効にして問題を切り分けるモード）が
// 指定されているかを判定する。CLI フラグ --safe-mode と並ぶもう一つの有効化手段。
// 呼び出し元: packages/core/src/config/config.ts（`params.safeMode ?? isSafeModeEnv()`）、
// packages/cli/src/config/config.ts（--safe-mode 未指定時の既定値）、packages/cli/src/serve/workspace-skills-status.ts。
// isTruthy（bareMode.ts）は '1' や 'true' などを真とみなすヘルパー。

const SAFE_MODE_ENV_VAR = 'QWEN_CODE_SAFE_MODE';

export function isSafeModeEnv(): boolean {
  return isTruthy(process.env[SAFE_MODE_ENV_VAR]);
}
