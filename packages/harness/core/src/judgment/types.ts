/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: judgment（外部判定サービスへの問い合わせ）で使う型の定義。
// 判定リクエストは「状態（state: 判断材料。文字列か JSON）」と「質問の集合（questions）」からなり、
// 各質問は次の 3 種類のいずれか:
//   - choice: 選択肢（criteria のキー）から 1 つ選ぶ。例: { allow: '安全', deny: '危険' }
//   - noul:   真偽を確率（0〜1）で答える二値質問【推測: 名称の由来は不明】
//   - score:  criteria の段階（0 〜 criteria.length-1）で採点する
// 回答の型は AnswerFor<Q> で質問の種類から自動的に決まる。
// 実装は typesafe.ts（TypeSafeJudge）、利用側は自動許可モードの分類器（permissions/permission-modes/auto/）。

// 【補足】JSON として表現できる値の再帰的な型。state に任意の JSON を入れられるようにするため。
export type JudgmentJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JudgmentJsonValue[]
  | { readonly [key: string]: JudgmentJsonValue };
export type JudgmentState =
  | string
  | readonly JudgmentJsonValue[]
  | { readonly [key: string]: JudgmentJsonValue };

// 【補足】ジェネリクス L は選択肢ラベルの型。'allow' | 'deny' のような文字列リテラル型を渡すと、
// 回答の choice もその型に絞り込まれる。Record<L, string | null> は「各ラベル → 説明文（null 可）」。
export interface ChoiceQuestion<L extends string = string> {
  type: 'choice';
  instructions: string;
  criteria: Record<L, string | null>;
}
export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true?: string; false?: string };
}
// 【補足】criteria は `readonly [string, string, ...string[]]`（2 要素以上のタプル型）で、各段階の説明。
// 最低 2 段階あることを型で保証している。
export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: readonly [string, string, ...string[]];
}
export type Question = ChoiceQuestion | NoulQuestion | ScoreQuestion;
export type Questions = Record<string, Question>;

export interface ChoiceAnswer<L extends string = string> {
  type: 'choice';
  choice: L;
  probabilities?: Record<L, number>;
  confidence?: number;
}
export interface NoulAnswer {
  type: 'noul';
  noul: number;
}
export interface ScoreAnswer {
  type: 'score';
  score: number;
  probabilities?: Record<string, number>;
  confidence?: number;
}
// 【補足】条件型（conditional type）: 質問の型 Q に応じて回答の型を選ぶ。
// ChoiceQuestion<L> なら ChoiceAnswer<L>（infer L で選択肢ラベル型を取り出す）、NoulQuestion なら NoulAnswer、
// それ以外（ScoreQuestion）なら ScoreAnswer。Java のジェネリクスにはない、型レベルの if 文のようなもの。
export type AnswerFor<Q extends Question> =
  Q extends ChoiceQuestion<infer L>
    ? ChoiceAnswer<L>
    : Q extends NoulQuestion
      ? NoulAnswer
      : ScoreAnswer;
export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer;
export interface JudgmentRequest<Q extends Questions = Questions> {
  state: JudgmentState;
  questions: Q;
}
export interface JudgmentUsage {
  inputTokens?: number;
  outputTokens?: number;
}
// 【補足】判定結果。answers は mapped type `{ [K in keyof Q]: ... }` で、
// リクエストした各質問 ID をキーに、その質問の種類に応じた回答型を持つ。
// requestId はクライアント側で採番した ID、serverRequestId / serverTraceId はサーバー側の追跡用 ID。
export interface JudgmentResult<Q extends Questions = Questions> {
  api: string;
  provider: string;
  model: string;
  answers: { [K in keyof Q]: AnswerFor<Q[K]> };
  /** Omitted when the completion interface does not expose token counts. （応答インターフェースがトークン数を返さない場合は省略される） */
  usage?: JudgmentUsage;
  requestId?: string;
  serverRequestId?: string;
  serverTraceId?: string;
}
export interface JudgeOptions {
  /** Permission decisions must not use silently truncated local inputs. （権限判断では、ローカルで黙って切り詰めた入力を使ってはならない） */
  requireCompleteInput?: boolean;
  /** Observational calls must not refresh auth, retry, or switch endpoints. （観測目的の呼び出しでは、認証の更新・再試行・エンドポイントの切り替えをしてはならない） */
  // 【補足】sideEffectFree は、例えば本番判定と並行して比較用に呼ぶ「シャドー（shadow）」判定などで使う【推測】。
  // TypeSafeJudge では true のとき再試行を一切行わない。
  sideEffectFree?: boolean;
  signal?: AbortSignal;
}
// 【補足】判定バックエンドの共通インターフェース（Java の interface と同じ役割）。
// label はログ等に出す識別名（例: 'typesafe/<model>'）。
export interface Judge {
  readonly label: string;
  judge<Q extends Questions>(
    request: JudgmentRequest<Q>,
    options?: JudgeOptions,
  ): Promise<JudgmentResult<Q>>;
}
export class JudgmentParseError extends Error {
  constructor(
    readonly questionId: string,
    detail: string,
  ) {
    // Do not include state or model output in the exception: it can reach logs.
    // 例外メッセージに state やモデルの出力を含めないこと（ログに出力される可能性があるため）。
    super(`Judgment answer for "${questionId}" is invalid: ${detail}`);
    this.name = 'JudgmentParseError';
  }
}

/** A provider rejected the complete input because it exceeds its context limit. （入力全体がコンテキスト上限を超えるため、プロバイダーが拒否したことを表すエラー） */
// 【補足】呼び出し側はこの型で判別し、「入力が長すぎて判定できない」場合の扱い（例: 手動確認に回す）を選べる。
export class JudgmentInputTooLongError extends Error {
  constructor() {
    super('Judgment input exceeds the context window');
    this.name = 'JudgmentInputTooLongError';
  }
}
