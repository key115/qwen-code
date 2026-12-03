/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アシスタントの応答テキストを UI 履歴へ「二重に追加しない」ための小さな状態管理。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useRuntimeProjection.ts。useRef で状態を 1 つ保持し、
//   ストリーミングの差分（text_delta）受信時に markAssistantTextStreamed()、
//   テキストブロック確定時に markAssistantTextCommitted() を呼ぶ。
// - アシスタントのメッセージ全体が届いたとき shouldProjectFinalAssistantText() を見て、
//   ブロック単位で既に確定・表示済みなら全文を再追加しない。
// - リクエスト（ターン）の区切りで resetAssistantTextProjection() により初期化する。
// - React の state ではなく可変オブジェクトを直接書き換える設計（再レンダーを起こさないため）。

// 【補足】1 リクエスト内の状態。committedTextInRequest: テキストブロックを履歴に確定済みか。
// streamedTextInRequest: テキストの差分をストリーミングで受け取ったか。
export interface AssistantTextProjectionState {
  committedTextInRequest: boolean;
  streamedTextInRequest: boolean;
}

export function createAssistantTextProjectionState(): AssistantTextProjectionState {
  return {
    committedTextInRequest: false,
    streamedTextInRequest: false,
  };
}

export function resetAssistantTextProjection(
  state: AssistantTextProjectionState,
): void {
  state.committedTextInRequest = false;
  state.streamedTextInRequest = false;
}

export function markAssistantTextStreamed(
  state: AssistantTextProjectionState,
): void {
  state.streamedTextInRequest = true;
}

export function markAssistantTextCommitted(
  state: AssistantTextProjectionState,
): void {
  state.committedTextInRequest = true;
}

// 【補足】最終メッセージの全文を履歴に追加すべきかを返す。既にブロック単位で確定済みなら false。
// 【補足】streamedTextInRequest は現状この判定には使われていない（記録のみ）。
export function shouldProjectFinalAssistantText(
  state: AssistantTextProjectionState,
): boolean {
  return !state.committedTextInRequest;
}
