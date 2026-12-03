/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 推論ストリーミング API（chatCompletions / responses / messages / gemini の各 stream()）に
// 共通で渡す「ローカル側の呼び出し制御オプション」の型。現状は中断シグナル（AbortSignal）だけ。
// AbortController.abort() を呼ぶと、進行中の HTTP リクエストとストリーム読み取りが中断される（Java の Future.cancel に近い）。
/** 本地调用控制选项，不进入请求体。 （ローカルでの呼び出し制御オプション。リクエストボディには含まれない。※原文は中国語） */
export interface CustomInferenceStreamOptions {
  readonly signal?: AbortSignal;
}
