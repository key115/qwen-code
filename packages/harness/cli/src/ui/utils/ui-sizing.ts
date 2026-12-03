/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/core';
import { isAlternateBufferEnabled } from '../hooks/useAlternateBuffer.js';

// 【補足】このファイルの役割: メイン表示領域（会話履歴などを描く領域）の幅を桁数で計算する。
// 呼び出し元は ui/AppContainer.tsx。代替スクリーンバッファ（alternate buffer。vim や less のように
// 通常のスクロールバックとは別の全画面バッファ）を使う設定のときは 1 桁狭くする。
// 【推測】最終桁まで描画すると端末が自動折り返しやスクロールを起こすことがあるため、その回避と思われる。
export const calculateMainAreaWidth = (
  terminalWidth: number,
  config: Config,
): number => {
  if (isAlternateBufferEnabled(config)) {
    return terminalWidth - 1;
  }
  return terminalWidth;
};
