/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 非交互会话的启动接缝：认证生命周期任务、中途输出 drain 与 headless 协议输出。
 * 开放实现不消费这些能力；产品入口（如 的 headless 会话）在自己的
 * 会话实现里组合它们。产品认证校验与未登录退出由产品包实现。
 *
 * 日本語
 * 非対話セッションの起動用の接合部（seam）: 認証ライフサイクルのタスク、途中出力の drain（出し切り）、
 * headless プロトコル出力を公開する。
 * オープン版の実装自体はこれらを使わない。製品エントリー（例: 製品の headless セッション）が
 * 自分のセッション実装の中でこれらを組み合わせる。製品の認証チェックや未ログイン時の終了処理は製品パッケージ側で実装する。
 * 【補足】このファイルの役割: package.json の exports "./session-startup" の実体。
 * stream-json 出力（`--output-format stream-json`）の init/エラー結果メッセージ生成や、
 * 終了時クリーンアップ（タイムアウト付き）など、headless.ts の HeadlessSession と組み合わせて使う部品を集めている。
 */

export { runAfterAuthAttemptStartup } from './src/core/startupLifecycle.js';
export { initializeOutputListenersAndFlush } from './src/utils/outputListeners.js';
export { runExitCleanupWithTimeout } from './src/utils/cleanup.js';
export {
  emitResultErrorOutputWithSession,
  formatAuthenticationErrorMessage,
  handleErrorWithOutput,
} from './src/utils/errors.js';
export {
  buildStreamJsonInitMessage,
  buildSyntheticAssistantErrorMessage,
  buildSyntheticErrorResultMessage,
} from './src/utils/nonInteractiveOutput.js';
