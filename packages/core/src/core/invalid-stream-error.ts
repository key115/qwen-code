/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルのストリーミング応答が「不正（再試行すべき）」であることを示す
// 専用の例外クラスを定義する。throw するのは各プロバイダー実装
// （openaiContentGenerator/pipeline.ts, openaiContentGenerator/converter.ts,
// anthropicContentGenerator/anthropicContentGenerator.ts）や llm-chat.ts で、
// llm-chat.ts 側のリトライ処理が `type` を見て再送するかどうか・どう扱うかを判断する。

/**
 * Custom error to signal invalid model stream content that should be retried.
 *
 * 日本語
 * 再試行すべき不正なモデルストリーム内容を通知するためのカスタムエラー。
 */
export class InvalidStreamError extends Error {
  // 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
  // 列挙外の値はコンパイル時に弾かれる。各値の意味（【推測】名前からの解釈を含む）:
  //   NO_FINISH_REASON: 終了理由（finish reason）が来ないままストリームが終わった
  //   NO_RESPONSE_TEXT: テキストもツール呼び出しもない空応答
  //   NO_TOOL_RESULT_PROGRESS(_MAX_TOKENS): ツール結果を渡した後にモデルが前進しない（max_tokens 到達を含む）
  //   PROTOCOL_TAG_LEAK: 内部プロトコル用タグが本文に漏れ出した
  //   MALFORMED_TOOL_CALL: ツール呼び出しの引数が壊れている（JSON 不正など）
  //   UPSTREAM_DEGRADED_RESPONSE: 上流プロバイダー側の劣化した応答
  readonly type:
    | 'NO_FINISH_REASON'
    | 'NO_RESPONSE_TEXT'
    | 'NO_TOOL_RESULT_PROGRESS'
    | 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS'
    | 'PROTOCOL_TAG_LEAK'
    | 'MALFORMED_TOOL_CALL'
    | 'UPSTREAM_DEGRADED_RESPONSE';

  constructor(message: string, type: InvalidStreamError['type']) {
    super(message);
    this.name = 'InvalidStreamError';
    this.type = type;
  }
}
