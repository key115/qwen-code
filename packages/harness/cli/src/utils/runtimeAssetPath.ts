/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core パッケージの resolveRuntimeAssetPath（実行時に同梱アセットの
// 絶対パスを解決する関数）を CLI 側からそのまま再エクスポートするだけの薄いラッパー。
// CLI 内のコードは '@qwen-code/core' のルートではなくこのモジュール経由で参照できる。
export { resolveRuntimeAssetPath } from '@qwen-code/core';
