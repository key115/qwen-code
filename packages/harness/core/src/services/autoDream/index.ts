/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: autoDream モジュールの公開窓口（barrel ファイル）。
// 外部（packages/harness/core/src/index.ts や hooks/hookSystem.ts、hooks/coordinators.ts など）は
// 個々の実装ファイルではなく、ここ経由で設定解決・初期化・実行・終了待ちの関数を使う。
// `export type { ... }` は型だけを再エクスポートする ESM/TS の構文で、実行時には消える
// （Java の interface のように実体を持たない型情報のみの公開）。
export type { DreamConfig } from './config.js';
export { resolveDreamConfig } from './config.js';
export {
  initAutoDream,
  executeAutoDream,
  drainAutoDream,
  type AutoDreamCallbacks,
  type AutoDreamTurnContext,
} from './autoDreamService.js';
