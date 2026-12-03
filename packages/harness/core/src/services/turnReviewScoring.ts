/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「スキル進化（skill evolution）」のレビューを実行する価値があるかを
// 点数化する純粋関数群。会話がある程度長く・ツールも多様に使われたターンほど、
// その経験から新しいスキル（再利用可能な手順書）を学ぶ価値が高いとみなす。
// 呼び出し元: services/skillEvolutionReviewService.ts（ターン完了時に累積値を更新し、
// scoreTurnReview() の結果が reviewThreshold 未満ならレビュー用の fork エージェント起動を
// スキップする）。LLM を呼ぶレビューはコストが高いため、この安価な事前フィルターが必要。
// 【補足】`import type { A as B }` は型だけを別名で取り込む構文で、実行時には消える。
import type { Message as TranscriptMessage } from '../protocol/transcript/message.js';

// 【補足】スコア計算の入力。セッション開始（または前回レビュー）からの累積値。
// - totalUserTextLength: ユーザー入力文字数の合計
// - turnCount: ターン数
// - toolCallCount: 完了したツール呼び出し数
// - uniqueToolCount: 使われたツールの種類数
export type TurnReviewScoreState = {
  totalUserTextLength: number;
  turnCount: number;
  toolCallCount: number;
  uniqueToolCount: number;
};

// 【補足】点数の重み付け設定。*Unit は「何単位ごとに 1 点」、*Cap はその項目の上限点。
export type TurnReviewScoreConfig = {
  reviewThreshold: number;
  textLengthScoreUnit: number;
  textLengthScoreCap: number;
  toolCountScoreUnit: number;
  toolCountScoreCap: number;
  toolDiversityThreshold: number;
  toolDiversityScoreCap: number;
  turnScore: number;
};

// 【補足】既定値。例: 文字数 50 字ごとに 1 点（最大 3 点）、1 ターン 1 点、
// ツール呼び出し 5 回ごとに 1 点（最大 2 点）、ツール 3 種類以上で多様性ボーナス（最大 2 点）。
// 合計 5 点以上でレビュー対象。`Readonly<T>` は全プロパティを読み取り専用にする型。
export const DEFAULT_TURN_REVIEW_SCORE_CONFIG: Readonly<TurnReviewScoreConfig> =
  {
    reviewThreshold: 5,
    textLengthScoreUnit: 50,
    textLengthScoreCap: 3,
    toolCountScoreUnit: 5,
    toolCountScoreCap: 2,
    toolDiversityThreshold: 3,
    toolDiversityScoreCap: 2,
    turnScore: 1,
  };

export function scoreTurnReview(
  state: TurnReviewScoreState,
  config: TurnReviewScoreConfig = DEFAULT_TURN_REVIEW_SCORE_CONFIG,
): number {
  // 【補足】計算例（既定設定）: 文字数 120・2 ターン・ツール 7 回・4 種類 なら
  //   floor(120/50)=2 + 2*1 + floor(7/5)=1 + min(4-3+1, 2)=2 → 合計 7 点。
  let score = 0;
  score += Math.min(
    Math.floor(state.totalUserTextLength / config.textLengthScoreUnit),
    config.textLengthScoreCap,
  );
  score += state.turnCount * config.turnScore;
  score += Math.min(
    Math.floor(state.toolCallCount / config.toolCountScoreUnit),
    config.toolCountScoreCap,
  );
  // 【補足】多様性ボーナス: 閾値ちょうどで 1 点、1 種類増えるごとに +1（上限あり）。
  if (state.uniqueToolCount >= config.toolDiversityThreshold) {
    score += Math.min(
      state.uniqueToolCount - config.toolDiversityThreshold + 1,
      config.toolDiversityScoreCap,
    );
  }
  return score;
}

// 【補足】メッセージ列から「完了したツール呼び出し」の数と、そのツール名一覧を集める。
// 手順:
//   1. assistant メッセージ内の tool_use ブロック（LLM がツールを呼ぶ要求）から
//      id → ツール名 の対応表を作る。
//   2. user メッセージ内の tool_result ブロック（ツール実行結果。Anthropic 形式では
//      結果は user ロールで返す）を数える。結果が返ってきたもの = 完了とみなす。
//   3. tool_use_id で対応表を引いてツール名を得る（対応する tool_use が範囲外なら名前は不明のまま数だけ数える）。
// toolNames は重複を含む。種類数への変換は呼び出し側（Set に追加）で行う。
export function collectCompletedToolUseNames(
  messages: readonly TranscriptMessage[],
): { toolCallCount: number; toolNames: string[] } {
  const toolUseNamesById = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    for (const block of message.message.content) {
      if (block.type === 'tool_use') {
        toolUseNamesById.set(block.id, block.name);
      }
    }
  }

  let toolCallCount = 0;
  const toolNames: string[] = [];
  for (const message of messages) {
    // 【補足】user メッセージの content は文字列（普通の入力）か、ブロック配列のどちらか。
    // 配列のときだけ tool_result を含みうる。
    if (message.type !== 'user' || !Array.isArray(message.message.content)) {
      continue;
    }
    for (const block of message.message.content) {
      if (block.type !== 'tool_result') continue;
      toolCallCount += 1;
      const toolName = toolUseNamesById.get(block.tool_use_id);
      if (toolName) toolNames.push(toolName);
    }
  }
  return { toolCallCount, toolNames };
}
