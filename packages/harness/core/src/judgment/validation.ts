/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { JudgmentRequest, Questions } from './types.js';

// 【補足】このファイルの役割: 判定（judgment）のリクエストとレスポンスを zod で検証する。
// validateJudgmentRequest() は送信前の入力チェック、parseNativeJudgmentResponse() はサーバー応答の検証で、
// どちらも typesafe.ts の TypeSafeJudge.judge() から呼ばれる。
// LLM ベースの判定サービスの応答は信用せず、質問と対応しない回答・未知の選択肢・範囲外のスコアを
// すべてエラーにすることで、権限判断が不正な値に基づいて行われるのを防ぐ。

// 【補足】z.discriminatedUnion('type', [...]) は type フィールドの値で分岐して検証するスキーマ（types.ts の Question と対応）。
const questionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('choice'),
    instructions: z.string(),
    criteria: z
      .record(z.string(), z.string().nullable())
      .refine((value) => Object.keys(value).length > 0, 'must contain choices'),
  }),
  z.object({
    type: z.literal('noul'),
    instructions: z.string(),
    criteria: z
      .object({ true: z.string().optional(), false: z.string().optional() })
      .optional(),
  }),
  z.object({
    type: z.literal('score'),
    instructions: z.string(),
    criteria: z.array(z.string()).min(2),
  }),
]);
const questionsSchema = z.record(z.string(), questionSchema);

// 【補足】判定リクエストを送信前に検証する。不正なら例外を投げる。チェック内容:
//   1. 質問の形がスキーマに合うか（choice は選択肢 1 個以上、score は段階 2 個以上）
//   2. 質問 ID と choice のラベルが空でなく、改行を含まないか（プロンプト上の構造を壊さないため【推測】）
//   3. 質問が 1 つ以上あるか
//   4. state が文字列・オブジェクト・配列のいずれかか
//   5. state が JSON に変換できるか（循環参照などがあれば JSON.stringify が例外を投げる）
export function validateJudgmentRequest(request: JudgmentRequest): void {
  questionsSchema.parse(request.questions);
  for (const [id, question] of Object.entries(request.questions)) {
    if (!id.trim() || /[\r\n]/.test(id))
      throw new Error(
        'Judgment question IDs must be non-empty single-line strings',
      );
    if (
      question.type === 'choice' &&
      Object.keys(question.criteria).some(
        (label) => !label.trim() || /[\r\n]/.test(label),
      )
    ) {
      throw new Error('Judgment choices must be non-empty single-line strings');
    }
  }
  if (Object.keys(request.questions).length === 0)
    throw new Error('Judgment requires at least one question');
  if (
    typeof request.state !== 'string' &&
    (request.state === null || typeof request.state !== 'object')
  ) {
    throw new Error('Judgment state must be a string, object or array');
  }
  // Reject circular/non-JSON inputs before either backend issues a request.
  // どのバックエンドがリクエストを送るよりも前に、循環参照や JSON 化できない入力を拒否する。
  JSON.stringify(request.state);
}

// 【補足】サーバー応答のスキーマ。probability は 0〜1 の有限な数値。
// usage のトークン数はサーバーによっては返さないので省略可能（snake_case はサーバー側の JSON 形式のまま）。
const probability = z.number().finite().min(0).max(1);
const responseSchema = z.object({
  model: z.string().min(1),
  answers: z.record(
    z.string(),
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('choice'),
        choice: z.string(),
        probabilities: z.record(z.string(), probability).optional(),
        confidence: probability.optional(),
      }),
      z.object({ type: z.literal('noul'), noul: probability }),
      z.object({
        type: z.literal('score'),
        score: z.number().finite(),
        probabilities: z.record(z.string(), probability).optional(),
        confidence: probability.optional(),
      }),
    ]),
  ),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
/** Native SystemOne response contract. Optional metadata is never invented. （SystemOne ネイティブの応答契約を検証する。省略可能なメタデータを勝手に補完することはしない） */
// 【補足】スキーマ検証に加え、リクエストした各質問について次を確認する:
//   - 同じ ID で同じ種類の回答があるか
//   - choice の回答が、その質問の criteria に存在する選択肢か（Object.hasOwn でプロトタイプ由来のキーを除外）
//   - score が 0 〜 criteria.length-1 の範囲内か
// source（例: 'TypeSafe'）はエラーメッセージ用のバックエンド名。応答本文自体はメッセージに含めない。
export function parseNativeJudgmentResponse(
  value: unknown,
  questions: Questions,
  source: string,
) {
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(`${source} returned an invalid judgment response`);
  const result = parsed.data;
  for (const [id, question] of Object.entries(questions)) {
    const answer = result.answers[id];
    if (!answer || answer.type !== question.type)
      throw new Error(`${source} returned no matching answer for "${id}"`);
    if (
      answer.type === 'choice' &&
      question.type === 'choice' &&
      !Object.hasOwn(question.criteria, answer.choice)
    ) {
      throw new Error(`${source} returned an unknown choice for "${id}"`);
    }
    if (
      answer.type === 'score' &&
      question.type === 'score' &&
      (answer.score < 0 || answer.score > question.criteria.length - 1)
    ) {
      throw new Error(`${source} returned an invalid score for "${id}"`);
    }
  }
  return result;
}
