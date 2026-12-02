/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionAction } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { HostedActionOptions } from './hosted-tool-approval.js';

// 【補足】このファイルの役割: Hosted ハーネスの ask_user_question ツール（モデルがユーザーに
// 質問して選択肢や自由記述で回答してもらうツール）の定義・入力検証・回答検証・回答の耐久形式を扱う。
// 流れ:
//   1. hosted-workspace-tool-turn.ts がツール一覧に HOSTED_USER_QUESTION_TOOL を広告し、
//      モデルの呼び出しを hostedQuestions() で検証・正規化して「アクション（Action）」として登録し回答を待つ。
//   2. クライアントの回答は hosted-tool-approval.ts で normalizeHostedQuestionAnswers() により検証され、
//      hostedQuestionDecisionBytes() の正規形バイト列として保存される。
//   3. Turn 再開時に readHostedQuestionDecision() で保存済み回答を読み、改ざん・不整合が無いか確認する
//      （hosted-harness-session/turn.ts、hosted-approval-continuation.ts から）。
// 入力はモデルや外部クライアント由来なので、フィールドの過不足・長さ・Unicode 妥当性を厳格に検査する。

// 【補足】回答の保存形式に紐づくポリシー版数。形式を変えたら上げ、古い形式との混同を防ぐ。
export const HOSTED_QUESTION_POLICY = 'hosted-user-question/1';
export const HOSTED_QUESTION_INPUT_BYTES = 16 * 1024;
export const HOSTED_QUESTION_ANSWER_BYTES = 32 * 1024;

// 【補足】正規化済みの質問 1 件（保存・クライアント表示用）。id は 'q1'〜'q4'、選択肢 id は 'q1o1' 形式。
// `required: true` のようにリテラル型 true を指定すると、その値以外は型エラーになる（Java に無い表現）。
export interface HostedActionQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly required: true;
  readonly multiple: boolean;
  readonly allowText: true;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly description: string;
  }>;
}

// 【補足】質問 1 件への回答。選択肢 ID の配列と自由記述テキストのどちらか（または両方）を持つ。
export interface HostedQuestionAnswer {
  readonly questionId: string;
  readonly optionIds?: readonly string[];
  readonly text?: string;
}

// 【補足】モデルに提示するツール宣言（Function Calling 用の JSON Schema）。
// 質問は 1〜4 件、各質問の選択肢は 2〜4 件。description の文言はプロンプトの一部なので変更しないこと。
export const HOSTED_USER_QUESTION_TOOL: FunctionDeclaration = {
  name: 'ask_user_question',
  description:
    'Ask the user to clarify requirements or choose an approach. Use this tool as the only call in its batch and wait for the answer. Users can always enter custom text. Put a recommended choice first with "(Recommended)" in its label. In Plan mode, use exit_plan_mode for approval of the finished plan.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', minLength: 1, maxLength: 2048 },
            header: { type: 'string', minLength: 1 },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', minLength: 1, maxLength: 256 },
                  description: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 1024,
                  },
                },
                required: ['label', 'description'],
                additionalProperties: false,
              },
            },
            multiSelect: { type: 'boolean' },
          },
          required: ['question', 'header', 'options'],
          additionalProperties: false,
        },
      },
      metadata: {
        type: 'object',
        properties: { source: { type: 'string' } },
        additionalProperties: false,
      },
    },
    required: ['questions'],
    additionalProperties: false,
  },
};

// 【補足】質問・回答の入力が不正なときのエラー。呼び出し側は instanceof で判別し、
// モデルへのツールエラーやクライアントへの 400 系応答に変換する。
export class HostedQuestionInputError extends Error {}

// 【補足】value が「必須キーをすべて持ち、許可されたキー以外を持たない」プレーンオブジェクトか検証する。
// 未知のフィールドを拒否する（JSON Schema の additionalProperties: false 相当）。
function object(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(
      (key) => !required.includes(key) && !optional.includes(key),
    )
  )
    throw new HostedQuestionInputError('Invalid question or answer fields.');
  return value as Record<string, unknown>;
}

// 【補足】文字列検証: 型・空白のみでないこと（nonblank 時）・最大長・単独サロゲートを含まないこと。
// u フラグ付き正規表現では正しいサロゲートペアは 1 文字として扱われるため、
// /[\uD800-\uDFFF]/u に一致するのはペアになっていない（壊れた）サロゲートだけになる。
function text(value: unknown, max: number, nonblank = true): string {
  if (
    typeof value !== 'string' ||
    (nonblank && !value.trim()) ||
    value.length > max ||
    /[\uD800-\uDFFF]/u.test(value)
  )
    throw new HostedQuestionInputError(
      `Question text must be valid Unicode, nonblank when required, and at most ${max} characters.`,
    );
  return value;
}

// 【補足】モデルのツール引数を検証し、保存用の HostedActionQuestion[] に正規化する。
// 入力全体は 16 KiB 以内。header と metadata.source は検証のみで保存形式には含めない。
// ID は位置から機械的に採番する（q1, q1o1 ...）ので、モデルが ID を偽装することはできない。
// 呼び出し元: hosted-workspace-tool-turn.ts（ツール呼び出し時）、hosted-approval-continuation.ts（照合）。
export function hostedQuestions(input: unknown): HostedActionQuestion[] {
  const args = object(input, ['questions'], ['metadata']);
  if (Buffer.byteLength(JSON.stringify(args)) > HOSTED_QUESTION_INPUT_BYTES)
    throw new HostedQuestionInputError('Question input exceeds 16 KiB.');
  if (Object.hasOwn(args, 'metadata')) {
    const metadata = object(args['metadata'], [], ['source']);
    if (Object.hasOwn(metadata, 'source'))
      text(metadata['source'], HOSTED_QUESTION_INPUT_BYTES, false);
  }
  const questions = args['questions'];
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4)
    throw new HostedQuestionInputError('Ask between one and four questions.');
  return questions.map((value, index) => {
    const question = object(
      value,
      ['question', 'header', 'options'],
      ['multiSelect'],
    );
    text(question['header'], HOSTED_QUESTION_INPUT_BYTES);
    if (
      Object.hasOwn(question, 'multiSelect') &&
      typeof question['multiSelect'] !== 'boolean'
    )
      throw new HostedQuestionInputError('multiSelect must be a boolean.');
    const options = question['options'];
    if (!Array.isArray(options) || options.length < 2 || options.length > 4)
      throw new HostedQuestionInputError(
        'Provide between two and four options.',
      );
    return {
      id: `q${index + 1}`,
      prompt: text(question['question'], 2048),
      required: true,
      multiple: question['multiSelect'] === true,
      allowText: true,
      options: options.map((value, optionIndex) => {
        const option = object(value, ['label', 'description']);
        return {
          id: `q${index + 1}o${optionIndex + 1}`,
          label: text(option['label'], 256),
          description: text(option['description'], 1024),
        };
      }),
    };
  });
}

// 【補足】保存済みの質問（アクションのオプションから読んだ unknown 値）が正しい形か検証する。
// 戻り値型 `asserts value is HostedActionQuestion[]` はアサーション関数で、正常に戻れば
// 呼び出し側でその値が HostedActionQuestion[] 型として扱われる（例外なら型は絞られない）。
// 呼び出し元: hosted-tool-approval.ts のアクションオプション検証。
export function assertHostedQuestions(
  value: unknown,
): asserts value is HostedActionQuestion[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4)
    throw new HostedQuestionInputError('Invalid saved questions.');
  for (const [index, item] of value.entries()) {
    const question = object(item, [
      'id',
      'prompt',
      'required',
      'multiple',
      'allowText',
      'options',
    ]);
    text(question['prompt'], 2048);
    const options = question['options'];
    if (
      question['id'] !== `q${index + 1}` ||
      question['required'] !== true ||
      question['allowText'] !== true ||
      typeof question['multiple'] !== 'boolean' ||
      !Array.isArray(options) ||
      options.length < 2 ||
      options.length > 4
    )
      throw new HostedQuestionInputError('Invalid saved question shape.');
    for (const [optionIndex, value] of options.entries()) {
      const option = object(value, ['id', 'label', 'description']);
      if (option['id'] !== `q${index + 1}o${optionIndex + 1}`)
        throw new HostedQuestionInputError('Invalid saved option ID.');
      text(option['label'], 256);
      text(option['description'], 1024);
    }
  }
}

// 【補足】クライアントから届いた回答を検証し、質問順に並べた正規形にする。
// 検証内容:
//   1. 全質問にちょうど 1 回ずつ回答していること（未知・重複の questionId は拒否）
//   2. optionIds は空でなく、重複が無く、その質問の選択肢だけであること
//   3. 単一選択の質問は「選択肢 1 つ」か「テキストのみ」のどちらか 1 つ
//   4. 複数選択の質問は選択肢かテキストの少なくとも一方があること
//   5. 正規化後の全体が 32 KiB 以内
// optionIds は質問側の選択肢順に並べ直すので、同じ回答なら常に同じバイト列になる（正規形）。
export function normalizeHostedQuestionAnswers(
  questions: readonly HostedActionQuestion[],
  value: unknown,
): HostedQuestionAnswer[] {
  if (!Array.isArray(value) || value.length !== questions.length)
    throw new HostedQuestionInputError('Answer every question exactly once.');
  const answers = new Map<string, Record<string, unknown>>();
  for (const valueItem of value) {
    const answer = object(valueItem, ['questionId'], ['optionIds', 'text']);
    const id = answer['questionId'];
    if (
      typeof id !== 'string' ||
      !questions.some((q) => q.id === id) ||
      answers.has(id)
    )
      throw new HostedQuestionInputError('Unknown or duplicate question ID.');
    answers.set(id, answer);
  }
  const normalized = questions.map((question) => {
    const answer = answers.get(question.id)!;
    const rawIds = Object.hasOwn(answer, 'optionIds')
      ? answer['optionIds']
      : undefined;
    if (
      rawIds !== undefined &&
      (!Array.isArray(rawIds) ||
        rawIds.length === 0 ||
        rawIds.length > question.options.length ||
        new Set(rawIds).size !== rawIds.length ||
        rawIds.some(
          (id) => !question.options.some((option) => option.id === id),
        ))
    )
      throw new HostedQuestionInputError(
        'Unknown, empty or duplicate option IDs.',
      );
    const optionIds = question.options
      .filter((option) =>
        (rawIds as unknown[] | undefined)?.includes(option.id),
      )
      .map((option) => option.id);
    const answerText = Object.hasOwn(answer, 'text')
      ? text(answer['text'], 8192)
      : undefined;
    if (
      (optionIds.length === 0 && answerText === undefined) ||
      (!question.multiple &&
        optionIds.length + Number(answerText !== undefined) !== 1)
    )
      throw new HostedQuestionInputError(
        'Choose one answer for a single-choice question, or provide a nonempty multiple-choice answer.',
      );
    return {
      questionId: question.id,
      ...(optionIds.length ? { optionIds } : {}),
      ...(answerText !== undefined ? { text: answerText } : {}),
    };
  });
  if (
    Buffer.byteLength(JSON.stringify(normalized)) > HOSTED_QUESTION_ANSWER_BYTES
  )
    throw new HostedQuestionInputError('Question answers exceed 32 KiB.');
  return normalized;
}

// 【補足】回答の決定（decision）を保存する正規形バイト列を作る。v=2 は保存形式の版数。
// 読み戻し時に同じ関数で再生成して一致を確認するため、キー順を固定した JSON にしている。
export function hostedQuestionDecisionBytes(
  answers: readonly HostedQuestionAnswer[],
  inputRevision: number,
  policyRevision: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({ v: 2, answers, inputRevision, policyRevision }),
  );
}

// 【補足】決定済みアクションの回答を耐久ストアから読み、元のアクションと整合しているか確認して返す。
// 確認内容: 版数 v=2、入力リビジョン・ポリシー版数の一致、保存バイト列が正規形と完全一致、
// その SHA-256 がアクションに記録された decisionRef.digest と一致。どれかが違えば例外。
// `Extract<HostedActionOptions, { v: 4 }>` はユニオン型から v が 4 の要素型だけを取り出す型演算。
export async function readHostedQuestionDecision(
  session: ManagedSession,
  action: ManagedSessionAction,
  options: Extract<HostedActionOptions, { v: 4 }>,
): Promise<HostedQuestionAnswer[]> {
  if (
    action.state !== 'decided' ||
    action.decisionRef?.kind !== 'managed-action-decision'
  )
    throw new Error('Question has no durable answer.');
  const bytes = await session.resources.read(action.decisionRef);
  const decision = object(JSON.parse(bytes.toString('utf8')), [
    'v',
    'answers',
    'inputRevision',
    'policyRevision',
  ]);
  const answers = normalizeHostedQuestionAnswers(
    options.questions,
    decision['answers'],
  );
  const canonical = hostedQuestionDecisionBytes(
    answers,
    options.inputRevision,
    options.policyRevision,
  );
  if (
    decision['v'] !== 2 ||
    decision['inputRevision'] !== action.inputRevision ||
    decision['policyRevision'] !== HOSTED_QUESTION_POLICY ||
    !bytes.equals(canonical) ||
    createHash('sha256').update(canonical).digest('hex') !==
      action.decisionRef.digest
  )
    throw new Error('Question answer conflicts with its original Action.');
  return answers;
}
