/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（デーモン）が必要とする
// @qwen-code/qwen-code-core の機能を 1 か所にまとめて再エクスポート（re-export）する
// 「遅延ロード用の入口モジュール」。
// - packages/cli/src/serve/run-qwen-serve.ts の loadCoreRuntime() が
//   `import('./core-runtime.js')` という動的 import（dynamic import）で読み込み、
//   結果の Promise を `??=` でキャッシュして 2 回目以降は同じものを使い回す。
// - core パッケージ全体の評価は重い（起動時間に効く）ため、serve の高速起動経路
//   （fast path）では静的 import せず、実際に必要になった時点で初めて評価させる。
// - バンドル後は dist/chunks/core-runtime.js という独立チャンクになる想定で、
//   scripts/check-serve-fast-path-bundle.js（とそのテスト
//   scripts/tests/serve-fast-path-bundle-check.test.js）が fast path から静的に
//   参照されていないことを検査する。
// - run-qwen-serve.ts 側は `type CoreRuntime = typeof import('./core-runtime.js')`
//   で型だけを取り出している（型のみの参照は実行時の読み込みを発生させない）。
// Java でいえば、重いライブラリへの依存をファサード（facade）クラス 1 つに閉じ込め、
// 必要時にクラスロードさせるイメージ。
export {
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_TELEMETRY_TARGET,
  FatalConfigError,
  Storage,
  applyProviderInstallPlan,
  buildInstallPlan,
  getModelsForProviderProtocol,
  createDaemonBridgeTelemetry,
  emitDaemonLog,
  findProviderById,
  forceFlushMetrics,
  getDefaultModelIds,
  hashDaemonWorkspace,
  initializeDaemonMetrics,
  initializeTelemetry,
  readCronTasks,
  recordDaemonCancel,
  recordDaemonChannelLifecycle,
  recordDaemonPipeMessage,
  recordDaemonPromptDuration,
  recordDaemonPromptQueueWait,
  recordDaemonSessionLifecycle,
  registerDaemonEventLoopLagGauge,
  registerDaemonGaugeCallbacks,
  resolveBaseUrl,
  resolveTelemetrySettings,
  shutdownTelemetry,
  startEventLoopLagMonitor,
} from '@qwen-code/qwen-code-core';
// 【補足】getMemoryBaseDir はパッケージのルート（barrel）ではなく定義元のサブパス
// から直接再エクスポートしている（AGENTS.md の「core は定義元モジュールから import」規約に沿う形）。
export { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
