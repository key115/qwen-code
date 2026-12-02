/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, FunctionCall } from '@google/genai';
import { ToolNames } from '../tools/tool-names.js';
import type { AskUserQuestionParams } from '../tools/askUserQuestion.js';

// 【補足】このファイルの役割: セッションの読み込み・再開（load/resume）時に、
// 「モデルが ask_user_question ツールでユーザーに質問したが、まだ回答されていない」状態を
// 履歴の末尾から検出し、その質問を再提示（re-hang）できるかを判定する純粋関数群。
// - packages/core/src/core/client.ts（/cd 時のコンテキスト挿入で保留中の質問を末尾に保つ処理など）
// - packages/cli/src/acp-integration/session/Session.ts（ACP セッション再開時の質問復元）
// - packages/cli/src/acp-integration/session/history-replay-page.ts（履歴リプレイ時の判定）
// から呼ばれる。ツールのインスタンスを生成せず、履歴の構造だけを見て判定するのが特徴。

// 【補足】復元可能と判定された質問の情報。readonly は TypeScript のコンパイル時のみの
// 再代入禁止（Java の final フィールドに近いが、実行時の凍結はしない）。
export interface RestorableAskUserQuestion {
  readonly functionCalls: FunctionCall[];
}

// 【補足】`value is string` は型ガード（type guard）。true を返した後の呼び出し側では
// value が string 型に絞り込まれる（Java の instanceof パターンマッチに近い）。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Structural check matching `AskUserQuestionTool.validateToolParams`.
 * Used without constructing the tool (eligibility is a pure history scan).
 *
 * 日本語
 * `AskUserQuestionTool.validateToolParams` と同じ構造チェックを行う。
 * ツールを生成せずに使う（復元可否の判定は履歴を走査するだけの純粋な処理のため）。
 *
 * 【補足】検証内容: questions は 1〜4 件、各質問は空でない question/header を持ち、
 * options は 2〜4 件で各 option は空でない label/description を持つ。multiSelect は省略か boolean。
 * 1 つでも違反すれば undefined（＝不正な引数で復元不可）を返す。
 * 【注意】ツール側（packages/core/src/tools/askUserQuestion.ts）の検証規則を変える場合は
 * ここも合わせないと、復元判定と実行時検証が食い違う。
 */
export function parseAskUserQuestionParams(
  args: unknown,
): AskUserQuestionParams | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return undefined;
  }
  const questions = (args as { questions?: unknown }).questions;
  if (
    !Array.isArray(questions) ||
    questions.length < 1 ||
    questions.length > 4
  ) {
    return undefined;
  }
  for (const question of questions) {
    if (!question || typeof question !== 'object' || Array.isArray(question)) {
      return undefined;
    }
    const q = question as {
      question?: unknown;
      header?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    if (!isNonEmptyString(q.question) || !isNonEmptyString(q.header)) {
      return undefined;
    }
    if (
      !Array.isArray(q.options) ||
      q.options.length < 2 ||
      q.options.length > 4
    ) {
      return undefined;
    }
    for (const option of q.options) {
      if (!option || typeof option !== 'object' || Array.isArray(option)) {
        return undefined;
      }
      const o = option as { label?: unknown; description?: unknown };
      if (!isNonEmptyString(o.label) || !isNonEmptyString(o.description)) {
        return undefined;
      }
    }
    if (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') {
      return undefined;
    }
  }
  return args as AskUserQuestionParams;
}

/**
 * Trailing unanswered `ask_user_question` that load/resume may re-hang.
 * Mixed dangling tools in the last model turn are not restorable.
 *
 * Takes only the last history entry (e.g. `chat.peekLastHistoryEntry()`) so
 * callers never pay for a full-history `structuredClone` — which also drops
 * the Symbol-keyed provider tool-call id attached by `normalizeModelToolCallIds`.
 *
 * 日本語
 * load/resume 時に再提示できる、末尾に残った未回答の `ask_user_question` を返す。
 * 最後のモデルターンに他の未完了ツール呼び出しが混在している場合は復元不可とする。
 *
 * 履歴の最後のエントリ（例: `chat.peekLastHistoryEntry()`）だけを受け取るので、呼び出し側は
 * 履歴全体の `structuredClone` のコストを払わずに済む。structuredClone すると、
 * `normalizeModelToolCallIds` が付与した Symbol キーのプロバイダー側ツール呼び出し ID も失われてしまう。
 *
 * 【補足】判定手順:
 * 1. 最後のエントリの role が 'model' でなければ復元不可（ユーザー側で終わっている＝回答済み等）。
 * 2. id を持つ functionCall を順に見て、ask_user_question 以外が 1 つでもあれば復元不可。
 * 3. 引数が parseAskUserQuestionParams() を通らなければ復元不可。
 * 4. 1 件以上集まれば { functionCalls } を返す。
 * 【補足】`last?.role` はオプショナルチェーン。last が undefined なら例外ではなく undefined になる。
 */
export function findRestorableAskUserQuestion(
  last: Content | undefined,
): RestorableAskUserQuestion | undefined {
  if (last?.role !== 'model') return undefined;

  const functionCalls: FunctionCall[] = [];
  for (const part of last.parts ?? []) {
    const fc = part.functionCall;
    if (!fc?.id) continue;
    if (fc.name !== ToolNames.ASK_USER_QUESTION) return undefined;
    if (!parseAskUserQuestionParams(fc.args)) return undefined;
    functionCalls.push(fc);
  }
  if (functionCalls.length === 0) return undefined;
  return { functionCalls };
}

// 【補足】findRestorableAskUserQuestion() の結果からツール呼び出し ID の集合だけを取り出す。
// 例: Session.ts の replayHistory() はこの集合を skipFinalizeCallIds として履歴リプレイに渡し、
// 該当ツール呼び出しを「終了済み」として確定させずに残す（後で質問を再提示できるように）。
// `.filter((id): id is string => ...)` は型ガード付きの filter で、結果の型を string[] に絞る。
export function restorableAskUserQuestionCallIds(
  last: Content | undefined,
): Set<string> | undefined {
  const restorable = findRestorableAskUserQuestion(last);
  if (!restorable) return undefined;
  return new Set(
    restorable.functionCalls
      .map((call) => call.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
}

/**
 * Last API-facing content in a transcript replay, skipping system/bookkeeping
 * records. Used when chat is not initialized yet (cold bulk load replay).
 *
 * 日本語
 * トランスクリプト（会話記録）のリプレイにおいて、system/管理用レコードを飛ばした
 * API 向けの最後のコンテンツを返す。チャットがまだ初期化されていないとき
 * （コールド状態での一括読み込みリプレイ）に使う。
 *
 * 【補足】末尾から逆順に走査し、type が 'system' でなく message を持つ最初のレコードを返す。
 * 呼び出し元: packages/cli/src/acp-integration/session/history-replay-page.ts。
 */
export function lastHistoryContentFromRecords(
  records: ReadonlyArray<{ type?: string; message?: Content }>,
): Content | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record?.type === 'system' || !record?.message) continue;
    return record.message;
  }
  return undefined;
}
