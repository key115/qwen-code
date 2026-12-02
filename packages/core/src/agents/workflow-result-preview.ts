/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 実行の最終結果を表示する長さ制限付きのテキストで、スナップショットの生の結果と一緒に保存します。生の結果は通常の JSON で書くため、Error、Map、Set は {} に、循環する値は代替値になります。その変換より前に実際の値から表示を作るので、再起動後に調べた実行でも、完了時と同じ表示になります。表示専用で、履歴の再生、再開、状態の決定には使いません。
 * @fileoverview The bounded text a run's final result is shown as, kept beside
 * the raw result in the run's snapshot. The raw result is written as plain
 * JSON, which turns an Error, Map, or Set into `{}` and a cyclic value into a
 * placeholder; this is rendered from the live value before that happens, so a
 * run inspected after a restart reads the same as it did when it settled.
 * Display only: nothing replays, resumes, or decides status from it.
 */

import {
  MAX_FAILURE_LINE_CHARS,
  REPORTED_FAILURE_KEYS,
  reportedFailureLines,
} from './workflow-failure-lines.js';
import {
  sanitizeWorkflowText,
  stringifyWorkflowResult,
  truncateWorkflowText,
} from './workflow-result-format.js';

/** UTF-16 code units of result text kept, truncation marker included. （保持する結果テキストの UTF-16 コード単位数です。切り詰めを示す印も含みます。） */
export const MAX_WORKFLOW_RESULT_PREVIEW_CHARS = 25_000;

/**
 * Raw text cleaned before the final cut. Cleaning is per character, so a huge
 * result is cut first; the slack covers tabs, which cleaning widens to two
 * spaces, and controls, which it removes.
 *
 * 日本語
 * 最後に長さを制限する前に、生のテキストを整形します。整形は一文字ずつ行うため、非常に大きな結果は先に切り詰めます。長さの余裕は、タブが二つの空白に広がることや、制御文字が削除されることを見込んでいます。
 */
const MAX_RAW_PREVIEW_CHARS = MAX_WORKFLOW_RESULT_PREVIEW_CHARS * 4;

export interface WorkflowResultPreview {
  text: string;
  truncated: boolean;
  /** `Reported failed|errors|error: ...` lines from the result object. （結果オブジェクトから得た、Reported failed、errors、error の各行です。） */
  reportedFailures: string[];
}

export function buildWorkflowResultPreview(
  result: unknown,
): WorkflowResultPreview {
  const raw = result === '' ? '""' : stringifyWorkflowResult(result, true);
  const cut = truncateWorkflowText(raw, MAX_RAW_PREVIEW_CHARS);
  const text = sanitizeWorkflowText(cut);
  let reportedFailures: string[];
  try {
    reportedFailures = reportedFailureLines(result);
  } catch {
    // A revoked proxy throws from Array.isArray; it must not cost the run
    // its snapshot.
    //
    // 日本語
    // 取り消された Proxy は Array.isArray で例外を投げます。その例外が起きても、
    // 実行のスナップショットの保存を妨げてはいけません。
    reportedFailures = [];
  }
  const bounded = truncateWorkflowText(text, MAX_WORKFLOW_RESULT_PREVIEW_CHARS);
  return {
    text: bounded,
    truncated: cut !== raw || bounded !== text,
    reportedFailures,
  };
}

/** Shape and bounds a stored preview must keep; anything else is not one. （保存済みのプレビューが満たすべき形式と長さの制限です。外れる値はプレビューとして扱いません。） */
export function isWorkflowResultPreview(
  value: unknown,
): value is WorkflowResultPreview {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const { text, truncated, reportedFailures } = value as Record<
    string,
    unknown
  >;
  return (
    typeof text === 'string' &&
    text.length <= MAX_WORKFLOW_RESULT_PREVIEW_CHARS &&
    typeof truncated === 'boolean' &&
    Array.isArray(reportedFailures) &&
    reportedFailures.length <= REPORTED_FAILURE_KEYS.length &&
    reportedFailures.every(
      (line) =>
        typeof line === 'string' && line.length <= MAX_FAILURE_LINE_CHARS,
    )
  );
}
