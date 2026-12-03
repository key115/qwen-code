/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Types for the ask_user tool's question/answer schema.
 * （ask_user ツールの質問/回答スキーマの型）
 */

// 【補足】このファイルの役割: モデルがユーザーに選択式の質問をする ask_user ツール
// （tools/ask-user.ts）と、それを表示する CLI ダイアログ
// （packages/harness/cli/src/ui/components/AskUserDialog.tsx）で共有する型と定数を定義する。
// UI とツールの両方から参照されるため、実装を持たない型だけのファイルに切り出している。

export interface QuestionOption {
  label: string;
  description: string;
  /** Optional preview content rendered when this option is focused. （この選択肢にフォーカスしたときに表示する任意のプレビュー内容） */
  preview?: string;
}

export interface QuestionAnnotation {
  /** The preview content of the selected option, if the question used previews. （質問がプレビューを使った場合の、選択された選択肢のプレビュー内容） */
  preview?: string;
  /** Free-text notes the user added to their selection. （ユーザーが選択に追記した自由記述メモ） */
  notes?: string;
}

/** A permission host may return multiple selections before normalization. （権限ホストは正規化前に複数の選択を返すことがあるため、文字列または文字列配列） */
export type QuestionAnswer = string | string[];

/**
 * Answer value submitted when the user provides notes without selecting an
 * option. Shared so the dialog and tool agree on this wire contract.
 *
 * 日本語
 * ユーザーが選択肢を選ばずメモだけを入力したときに送られる回答値。
 * ダイアログとツールでこの通信上の取り決め（wire contract）を一致させるために共有している。
 */
export const NOTES_ONLY_ANSWER = '(notes only)';

export interface Question {
  // 【補足】question は質問本文、header は UI に出す短い見出し（タブ名など）。
  question: string;
  header: string;
  /** The available choices for this question. Must have 2-4 options. （この質問の選択肢。2〜4 個でなければならない） */
  options: QuestionOption[];
  /** Set to true to allow the user to select multiple options instead of just one. （true にすると 1 つだけでなく複数選択を許可する） */
  multiSelect?: boolean;
}
