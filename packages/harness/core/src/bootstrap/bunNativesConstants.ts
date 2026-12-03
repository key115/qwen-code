/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shared stderr marker for bootstrap diagnostics and build smoke checks.
// Keep this module free of bootstrap's import-time startup side effects.
//
// 日本語
// ブートストラップの診断出力とビルドのスモークチェック（smoke check）で共有する stderr 用の目印文字列。
// このモジュールには、ブートストラップが import 時に起こす起動時の副作用を持ち込まないこと。

// 【補足】このファイルの役割: bunNativesBootstrap.ts がネイティブモジュール展開失敗時に stderr へ出す
// 警告文の一部を定数として切り出したもの。bunNativesBootstrap.ts は import しただけで展開処理が走るため、
// テスト（bunNativesBootstrap.test.ts）などがこの文字列だけを参照できるよう別ファイルにしている。
export const BUN_NATIVE_EXTRACTION_FAILURE_MARKER =
  'failed to extract native modules';
