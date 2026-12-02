/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既定で使うモデル名の定数を集約する（packages/core/src/index.ts から再エクスポート）。
//   - DEFAULT_QWEN_MODEL: 既定のメインモデル（実体は utils/default-qwen-model.ts で 'coder-model'）
//   - DEFAULT_QWEN_FLASH_MODEL: 名前から軽量処理用の既定モデルと思われる【推測】。現状、本番コードでは
//     index.ts の再エクスポート以外に参照が無く、テスト（core/client.test.ts）でのみ使われている
//   - DEFAULT_QWEN_EMBEDDING_MODEL: 埋め込み（embedding）用モデル。packages/core/src/config/config.ts と
//     packages/cli/src/config/config.ts で既定値として使用
//   - MAINLINE_CODER_MODEL: モデル選択ダイアログ（packages/cli/src/ui/components/ModelDialog.tsx）で
//     現在のモデルが取得できない場合の表示用フォールバック。packages/core/src/models/constants.ts でも
//     openai 認証種別の既定モデルとして使われる
// 'coder-model' はサーバー側で実モデルに解決される別名（エイリアス）と思われる【推測】。
export { DEFAULT_QWEN_MODEL } from '../utils/default-qwen-model.js';
export const DEFAULT_QWEN_FLASH_MODEL = 'coder-model';
export const DEFAULT_QWEN_EMBEDDING_MODEL = 'text-embedding-v4';
export const MAINLINE_CODER_MODEL = 'qwen3.7-max';
