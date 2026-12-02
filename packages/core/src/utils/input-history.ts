/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力履歴（ユーザーがプロンプト欄で入力したテキストの履歴）の上限定数。
// - MAX_INPUT_HISTORY_ENTRIES: 保持する履歴の最大件数。MAX_INPUT_HISTORY_ENTRY_CHARS: 1 件あたりの最大文字数。
// - 主な利用箇所: packages/cli/src/serve/workspace-input-history.ts（daemon のワークスペース入力履歴）、
//   packages/cli/src/utils/shell-history-file.ts、packages/web-shell/client/hooks/useInputHistory.ts。
// - CLI と daemon で同じ上限を共有するため、core の独立したモジュールにしている【推測】。
export const MAX_INPUT_HISTORY_ENTRIES = 100;
export const MAX_INPUT_HISTORY_ENTRY_CHARS = 32_768;
