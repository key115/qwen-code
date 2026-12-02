/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンのランタイム起動が「キャンセルされた」ことを
// 表すエラーメッセージ定数を 1 つだけ定義する。
// - 送出側: packages/cli/src/serve/run-qwen-serve.ts の遅延ランタイム起動（deferred runtime）処理。
//   最初のヘルスチェック前にサーバーが閉じられた場合、この文言で Error を作り markRuntimeFailed() に渡す。
// - 受信側: packages/cli/src/serve/fast-path.ts で runtimeReady の reject 理由を
//   `err.message === RUNTIME_STARTUP_CANCELLED_MESSAGE` と文字列比較し、正常なキャンセルとして
//   stderr への失敗ログを抑止する。
// 【補足】Java のように専用例外クラスを作らず、メッセージ文字列の一致で判定する設計。
// 両ファイルで同じ定数を参照することで文言のずれを防いでいる。

export const RUNTIME_STARTUP_CANCELLED_MESSAGE =
  'Daemon runtime cancelled: server closed before startup.';
