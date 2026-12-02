/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * どのエージェントがどのように失敗したかを示す一覧です。実行を報告するすべての画面や通知が共有します。
 * 以前はエージェント十二件を起動して三件失敗した場合、agents_failed=3 だけを報告していました。件数だけで、並列処理の結果が不足したことは分かっても、どの枠が何の理由で欠けたかは分かりません。実行し直すか、プロンプトの範囲を絞るか、得られた結果で作業を続けるかを判断するには、その情報が必要です。エラーの文言はレジストリにありましたが、外部には出していませんでした。
 * 表示件数には意図的に上限を設けています。一件の障害で四十エージェントが失敗した場合に、似た内容の四十行で実行結果が埋もれるのを防ぎます。
 * @fileoverview Which agents failed, and how, as one list shared by every
 * surface that reports a run.
 *
 * A run that dispatched twelve agents and lost three of them used to report
 * `agents_failed=3` and stop there. The count says a fan-out is thinner than
 * it looks; it does not say which slots are missing or why, which is exactly
 * what the reader has to know to decide between re-running, narrowing the
 * prompt, and carrying on with what came back. The error text was already in
 * the registry — it just never left it.
 *
 * Bounded on purpose: a run that lost forty agents to one outage would
 * otherwise bury its own result under forty near-identical lines.
 */

import { types } from 'node:util';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { stripDisplayControlChars } from '../utils/terminalSafe.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  sanitizeWorkflowText,
  stringifyWorkflowResult,
  truncateWorkflowText,
} from './workflow-result-format.js';

const debugLogger = createDebugLogger('WORKFLOW_FAILURES');

/** Failure lines printed in full before the rest is named. （省略した残りを示す前に、全文を表示する失敗行の上限です。） */
export const MAX_FAILURE_LINES = 10;
/** Maximum characters retained for one rendered failure block. （表示用に整形した一つの失敗ブロックで保持する最大文字数です。） */
export const MAX_FAILURE_LINE_CHARS = 400;

/** What a failure list needs from one dispatch. （一件の実行について、失敗一覧を作るために必要な情報です。） */
export interface WorkflowFailureDispatch {
  status: string;
  label: string;
  error?: string;
}

/** What a failure list needs from the run. （ワークフロー全体について、失敗一覧を作るために必要な情報です。） */
export interface WorkflowFailureSource {
  runId: string;
  dispatches: readonly WorkflowFailureDispatch[];
}

/**
 * One bounded block per failed agent, oldest first, capped at `MAX_FAILURE_LINES`
 * with a named remainder. Empty when nothing failed — callers omit their
 * whole section rather than printing an empty heading.
 *
 * 日本語
 * 失敗したエージェントごとに、長さを制限した一ブロックを古い順に返します。MAX_FAILURE_LINES を上限とし、残りがあれば省略した件数を示します。失敗がなければ空で、呼び出し元は見出しだけを出さず、その節を省きます。
 */
export function buildFailureLines(source: WorkflowFailureSource): string[] {
  const failed = source.dispatches.filter((d) => d.status === 'failed');
  if (failed.length === 0) return [];
  const shown = failed.slice(0, MAX_FAILURE_LINES);
  const lines = shown.map((dispatch) => {
    // Single line, without the bidi controls a label from a script or an
    // edited snapshot could carry.
    //
    // 日本語
    // ラベルがスクリプトや編集されたスナップショットに由来する場合でも、
    // 双方向テキストの制御文字を取り除き、一行に収めます。
    const label = stripDisplayControlChars(
      stripAnsiAndControl(dispatch.label || 'workflow-agent'),
    );
    const error = sanitizeWorkflowText(dispatch.error || 'dispatch failed');
    return truncateWorkflowText(`[${label}] ${error}`, MAX_FAILURE_LINE_CHARS);
  });
  const remaining = failed.length - shown.length;
  if (remaining > 0) {
    lines.push(`… and ${remaining} more failures omitted`);
  }
  return lines;
}

/** Result keys read as script-reported failures; at most one line each. （結果にあるキーのうち、スクリプトが報告した失敗とみなすものです。各キー最大一行です。） */
export const REPORTED_FAILURE_KEYS = ['failed', 'errors', 'error'] as const;

/** Script-reported failures are data, independent of runtime dispatch status. （スクリプトの失敗報告は結果データの一部で、ランタイムの呼び出し状態とは独立しています。） */
export function reportedFailureLines(result: unknown): string[] {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return [];
  return REPORTED_FAILURE_KEYS.flatMap((key) => {
    try {
      const failure = (result as Record<string, unknown>)[key];
      if (
        !failure ||
        (Array.isArray(failure) && failure.length === 0) ||
        ((types.isMap(failure) || types.isSet(failure)) && failure.size === 0)
      )
        return [];
      const payload = sanitizeWorkflowText(stringifyWorkflowResult(failure));
      if (
        !payload.trim() ||
        (payload === '{}' &&
          !types.isNativeError(failure) &&
          Object.prototype.toString.call(failure) === '[object Object]')
      )
        return [];
      return [
        truncateWorkflowText(
          `Reported ${key}: ${payload}`,
          MAX_FAILURE_LINE_CHARS,
        ),
      ];
    } catch (error) {
      debugLogger.debug('Failed to read workflow result field:', key, error);
      return [];
    }
  });
}
