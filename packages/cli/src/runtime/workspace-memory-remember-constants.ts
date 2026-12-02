/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースメモリの remember（記憶）/ 検索クエリで受け付ける
// 内容の最大バイト数（UTF-8 で 64KiB）。packages/cli/src/serve/workspace-remember.ts、
// serve/acp-http/dispatch.ts、acp-integration/acpAgent.ts で Buffer.byteLength と比較して上限チェックに使う。
// 依存の少ない定数専用モジュールに分けているのは、レイヤーをまたいで共有するため【推測】。
export const MAX_REMEMBER_CONTENT_BYTES = 64 * 1024;
