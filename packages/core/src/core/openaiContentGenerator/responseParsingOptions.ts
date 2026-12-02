/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換レスポンスの解析方法をプロバイダーごとに切り替えるオプション型。
// プロバイダーの getResponseParsingOptions()（provider/types.ts で宣言、provider/default.ts・
// provider/minimax.ts で実装）が返し、converter.ts / pipeline.ts のストリーム解析が参照する。
// いずれも「本文（content）中に <think>…</think> のようなタグ形式で混ざる思考テキスト」の扱いを制御する。
export interface OpenAIResponseParsingOptions {
  // 【補足】content 中のタグ形式の思考を解析して思考パートとして分離する（taggedThinkingParser.ts を使用）。
  taggedThinkingTags?: boolean;
  // 【補足】reasoning_content チャネルで思考が届いた後に、content 側に続くタグ形式の思考も解析する。
  taggedThinkingTagsAfterReasoning?: boolean;
  // 【補足】reasoning チャネルを使わず content だけに漏れ出た思考タグを検出し、出力の保留・末尾の孤立タグ除去・
  // 漏れとしての拒否などで扱う（converter.ts の classifyContentOnlyThinkingTagPrefix と trailing-thinking-tag-filter.ts）。
  contentOnlyThinkingTagLeaks?: boolean;
}
