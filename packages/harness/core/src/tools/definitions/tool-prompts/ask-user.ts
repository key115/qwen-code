/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ASK_USER_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from '../base-declarations.js';

// 【補足】このファイルの役割:
// ユーザーへの質問ツール（AskUserQuestion / AskUserQuestionAsync）と Sleep ツールについて、
// LLM に渡す説明文（ツール description = プロンプト）を生成する関数群。
// - AskUserQuestion: 回答が来るまで待つ同期版。主に Plan モードで要件の確認や方針選択に使う。
// - AskUserQuestionAsync: 質問を投げてすぐ戻る非同期版。回答は後から新しいユーザーメッセージとして届く。
// 呼び出し元: model-family-sets/core-tool-set.ts（既定の説明）、tools/ask-user.ts と tools/ask-user-async.ts
// の getSchema()（非同期対話が有効な設定のときに説明文を差し替え・追記）、
// attachments/models/plan-attachments.ts（Plan モードのリマインダーに注記を挿入）。

// 【補足】両方の質問ツールで共通の「選択肢の使い方」注意書き。
const OPTION_USAGE_NOTES = `- Users will always be able to select "Other" to provide custom text input
- Use multiSelect: true to allow multiple answers to be selected for a question
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label`;

/**
 * Returns the description for `AskUserQuestion`.
 *
 * 日本語
 * `AskUserQuestion` ツールの説明文を返す。
 * 【補足】asyncUserInteraction が true（非同期対話が有効な構成）のときは
 * 「このツールは Plan モード専用。それ以外では AskUserQuestionAsync を使う」と案内する。
 * false のときは「Plan モード外では、ユーザーにしか決められない判断で行き詰まったときだけ使う」と案内する。
 * どちらの場合も「プランの承認を求める目的では使わず、ExitPlanMode を使う」ことを明記している
 * （ユーザーは ExitPlanMode を呼ぶまでプラン本文を見られないため）。
 */
export function getAskUserDescription(asyncUserInteraction = false): string {
  const availability = asyncUserInteraction
    ? 'This tool is only available in Plan mode. Outside Plan mode, use AskUserQuestionAsync; calls to this tool will be rejected without asking the user.'
    : "Outside Plan mode, use this tool only when you are blocked on a decision that is genuinely the user's to make: one you cannot resolve from the request, the code, or sensible defaults.";
  return `In Plan mode, use this tool to clarify requirements and compare approaches before finalizing the plan; you do not need to wait until all independent work is blocked. ${availability}

Usage notes:
${OPTION_USAGE_NOTES}

Plan mode note: To switch into plan mode, use ${ENTER_PLAN_MODE_TOOL_NAME} (not this tool). Once in plan mode, use this tool to clarify requirements or choose between approaches BEFORE finalizing your plan. Do NOT use this tool to ask "Is my plan ready?", "Should I proceed?", or otherwise reference "the plan" in questions — the user cannot see the plan until you call ${EXIT_PLAN_MODE_TOOL_NAME} for approval.
`;
}

/** Stable guidance when asynchronous questions are available, also used by Plan reminders. （非同期質問が使えるときの固定の案内文。Plan モードのリマインダーでも使う） */
// 【補足】「空の結果はユーザーの選択や承認ではない」「同じ質問を繰り返さない」ことを LLM に伝え、
// 回答が得られないケースで LLM が勝手に承認とみなしたり、質問を連打したりするのを防ぐ。
export function getAskUserPlanPreferenceNote(): string {
  return `
In Plan mode, strongly prefer ${ASK_USER_TOOL_NAME} to clarify requirements and choose
between approaches. It waits for the host's response, which may contain answers
or no answer. An empty result is not a user choice or approval.
If no answer is returned, do not repeatedly ask the same question. Continue with
reasonable assumptions where possible; otherwise explain the missing prerequisite.
Use ${EXIT_PLAN_MODE_TOOL_NAME} for plan approval and the existing permission flow for approvals.
`;
}

/**
 * Returns the description for `AskUserQuestionAsync`.
 *
 * 日本語
 * `AskUserQuestionAsync` ツールの説明文を返す。
 * 【補足】このツールはターンを終了せず即座に戻る。ユーザーの返答は後から
 * <ask_user_reply> 形式（toolUseId と answers 配列）または普通の自由文メッセージとして届くので、
 * LLM が toolUseId と questionIndex（0 始まり）で質問と回答を突き合わせられるよう形式を説明している。
 */
export function getAskUserAsyncDescription(): string {
  return `Ask the user one or more questions during ongoing work. Use this tool only to
request missing information, preferences, constraints, or clarification. The tool
returns immediately without ending the turn or waiting for a reply; any reply
arrives asynchronously as a new user message. Keep questions concise,
self-contained, and easy to understand, using a level of detail appropriate to
the user and task. The user can always provide a free-text answer, including when
suggested options are provided. A recommended option is not submitted automatically.

Host-formatted replies use <ask_user_reply> with toolUseId and an answers array.
Each answer includes questionIndex (zero-based in the original questions array),
question text, and answer, with optional notes. Match by toolUseId and questionIndex;
a reply may answer only some questions. Ordinary free-text messages may also answer
questions; do not require this envelope from the user.
Use the existing permission and plan-approval flows for approvals.

Usage notes:
${OPTION_USAGE_NOTES}
`;
}

/** Stable conditional guidance; entering Plan must not change the tool schema. （条件付きの固定案内文。Plan モードに入ってもツールスキーマ自体は変えてはならない） */
// 【補足】【推測】ツールスキーマが Plan モードの出入りで変わると、プロンプトキャッシュ（同じ接頭辞の再利用）が
// 効かなくなるため、状態に依存しない固定文言を常に追記する設計と思われる。
export function getAskUserAsyncPlanNote(): string {
  return `
In Plan mode, strongly prefer ${ASK_USER_TOOL_NAME} for clarification and decisions.
`;
}

/**
 * Returns the description for `Sleep`.
 *
 * 日本語
 * `Sleep` ツールの説明文を返す。
 * 【補足】指定ミリ秒待つが、そのターンで受け付け可能な入力（キュー済みのユーザーメッセージや
 * タスク完了通知）が届いたら早めに終わる。戻り値 reason で「input（入力で起きた）」か「timeout」かが分かる。
 */
export function getSleepDescription(): string {
  return `Pause execution for duration_ms. The sleep ends early when input eligible for
the current turn arrives, including a queued user message or task notification.
Returns elapsedMs (actual elapsed wall-clock time) and reason (input or timeout).
`;
}
