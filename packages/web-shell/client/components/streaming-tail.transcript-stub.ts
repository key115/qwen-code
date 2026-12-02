/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./streaming-tail.ts の差し替え用スタブ（stub）。`/export html` で
// HTML に埋め込まれる読み取り専用トランスクリプト用ビルドでは、vite.lib.config.ts の
// TRANSCRIPT_STUBS により streaming-tail.ts の代わりにこのファイルが使われ、バンドルサイズを抑える。
// 引数を受け取らず常に undefined（＝差分更新の最適化なし）を返す。

// The read-only transcript does not stream.
// 読み取り専用トランスクリプトはストリーミングしない。
export const streamingTailUpdatePosition = () => undefined;
