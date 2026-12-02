/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既定で使うモデル名の定数を集約する（packages/core/src/index.ts から再エクスポート）。
//   - DEFAULT_QWEN_MODEL: 既定のメインモデル（実体は utils/default-qwen-model.ts で 'coder-model'）
//   - DEFAULT_QWEN_FLASH_MODEL: 軽量処理用の既定モデル
//   - DEFAULT_QWEN_EMBEDDING_MODEL: 埋め込み（embedding）用モデル。packages/cli/src/config/config.ts で使用
//   - MAINLINE_CODER_MODEL: モデル選択ダイアログ（packages/cli/src/ui/components/ModelDialog.tsx）で
//     現在のモデルが取得できない場合の表示用フォールバック
// 'coder-model' はサーバー側で実モデルに解決される別名（エイリアス）と思われる【推測】。
export { DEFAULT_QWEN_MODEL } from '../utils/default-qwen-model.js';
export const DEFAULT_QWEN_FLASH_MODEL = 'coder-model';
export const DEFAULT_QWEN_EMBEDDING_MODEL = 'text-embedding-v4';
export const MAINLINE_CODER_MODEL = 'qwen3.7-max';
