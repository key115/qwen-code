/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Builds XML `<task-notification>` messages for background task completions
 * and stall notifications.
 *
 * 日本語
 * バックグラウンドタスクの完了通知と停滞通知のための XML `<task-notification>` メッセージを組み立てる。
 */
// 【補足】このファイルの役割（補足）: バックグラウンドで動くシェルコマンド・Monitor・サブエージェントの
// 状態変化を、モデルが読める XML テキストとして会話に差し込むための生成・解析ユーティリティ。
// LLM は構造化された XML タグを読み取りやすいため、この形式を使っている。
// - 生成側: services/executionLifecycleService.ts（完了通知）、services/stallDetection.ts（停滞通知）、
//   tools/monitor.ts（Monitor のイベント通知）
// - 解析側: packages/harness/cli/src/ui/components/messages/TaskNotificationMessage.tsx（UI 表示）、
//   packages/harness/cli/src/thread-manager/thread-session/query/queryProjection.ts
// タグ名やエスケープ関数は constants/xmlTags.ts に定義されている。

import {
  TASK_NOTIFICATION_TAG,
  TASK_ID_TAG,
  TOOL_USE_ID_TAG,
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  BACKGROUND_BASH_SUMMARY_PREFIX,
  escapeXml,
  unescapeXml,
} from '../constants/xmlTags.js';

/**
 * Extract the text content of the first `<tag>...</tag>` in `text`.
 * Returns `null` when the tag is absent.
 *
 * 日本語
 * `text` 内で最初に現れる `<tag>...</tag>` のテキスト内容を取り出す。タグが無ければ `null` を返す。
 * 【補足】手順: (1) タグ名中の正規表現の特殊文字をエスケープ、(2) 属性付き（`<tag a="b">`）にも
 * 一致する正規表現を作る、(3) `[\s\S]*?` で改行を含む最短一致の中身を取得、
 * (4) 前後の空白を除いて XML エスケープ（&lt; 等）を元に戻す。
 * 本格的な XML パーサーではなく、この通知形式専用の簡易抽出である。
 */
export function extractXmlTagContent(
  text: string,
  tag: string,
): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(
    new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`),
  );
  return match?.[1] !== undefined ? unescapeXml(match[1].trim()) : null;
}

// 【補足】タスクの終了状態。completed=正常終了、failed=失敗、killed=強制終了、stopped=停止。
export type TaskNotificationStatus = 'completed' | 'failed' | 'killed' | 'stopped';

// 【補足】buildTaskNotificationXml() の入力。usage はサブエージェント型タスクの使用量
// （総トークン数・ツール使用回数・所要時間）で、XML では <usage> 要素になる。
export interface TaskNotificationParams {
  taskId: string | number;
  outputPath: string;
  /** Omit to produce a statusless notification (e.g. stall pings). （省略すると status の無い通知になる（例: 停滞の経過報告）） */
  status?: TaskNotificationStatus;
  summary: string;
  toolUseId?: string;
  /** Optional final result snippet for agent-style task notifications. （エージェント型タスク通知に付ける、最終結果の抜粋（任意）） */
  result?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

// 【補足】parseTaskNotificationXml() の出力。usage のキーが snake_case（total_tokens 等）なのは
// XML 側のタグ名や外部（SDK/UI）向けの形式に合わせているため【推測】。
export interface ParsedTaskNotification {
  taskId: string;
  toolUseId?: string;
  outputFile: string;
  status?: TaskNotificationStatus;
  summary: string;
  usage?: {
    total_tokens: number;
    tool_uses: number;
    duration_ms: number;
  };
}

/** Build the model-visible notification for one Monitor stdout event. （Monitor ツールの stdout イベント 1 件分を、モデルに見せる通知 XML にする） */
// 【補足】値は escapeXml() で `<` `&` などをエスケープし、XML 構造が壊れないようにしている。
export function buildMonitorEventNotificationXml(params: {
  description: string;
  event: string;
  taskId: string;
}): string {
  return `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(params.taskId)}</${TASK_ID_TAG}>
<${SUMMARY_TAG}>Monitor event: "${escapeXml(params.description)}"</${SUMMARY_TAG}>
<event>${escapeXml(params.event)}</event>
</${TASK_NOTIFICATION_TAG}>`;
}

/**
 * Build a `<task-notification>` XML string.
 *
 * Example output:
 * ```xml
 * <task-notification>
 * <task-id>12345</task-id>
 * <output-file>/tmp/tasks/task-12345.output</output-file>
 * <status>completed</status>
 * <summary>Background command "ls -la" completed (exit code 0)</summary>
 * </task-notification>
 * ```
 *
 * 日本語
 * `<task-notification>` の XML 文字列を組み立てる（出力例は上のとおり）。
 * 【補足】任意項目（tool-use-id / status / result / usage）は値があるときだけ行を追加する。
 * status を省略すると「終了」ではなく「経過報告」として扱われる（stallDetection.ts 参照）。
 * 注: taskId と toolUseId はエスケープせずに埋め込んでいる（内部生成の ID で特殊文字を含まない前提【推測】）。
 */
export function buildTaskNotificationXml(
  params: TaskNotificationParams,
): string {
  const toolUseIdLine = params.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${params.toolUseId}</${TOOL_USE_ID_TAG}>`
    : '';

  const statusLine = params.status
    ? `\n<${STATUS_TAG}>${params.status}</${STATUS_TAG}>`
    : '';

  const resultLine = params.result
    ? `\n<result>${escapeXml(params.result)}</result>`
    : '';

  const usageLine = params.usage
    ? `\n<usage><subagent_tokens>${params.usage.totalTokens}</subagent_tokens><tool_uses>${params.usage.toolUses}</tool_uses><duration_ms>${params.usage.durationMs}</duration_ms></usage>`
    : '';

  return `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${params.taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${escapeXml(params.outputPath)}</${OUTPUT_FILE_TAG}>${statusLine}
<${SUMMARY_TAG}>${escapeXml(params.summary)}</${SUMMARY_TAG}>${resultLine}${usageLine}
</${TASK_NOTIFICATION_TAG}>`;
}

// 【補足】buildTaskNotificationXml() の逆変換。会話履歴中のテキストから通知 XML を読み取り、
// UI 表示などで使える構造体にする。
// - 開始・終了タグが無い、または必須項目（task-id / output-file / summary）が欠けていれば null
// - status は既知の 4 値のときだけ採用（それ以外は undefined）
// - usage は 3 つの数値すべてが有限値のときだけ付ける（タグが無いと Number(undefined) = NaN になり除外される）
export function parseTaskNotificationXml(
  input: string,
): ParsedTaskNotification | null {
  if (
    !input.includes(`<${TASK_NOTIFICATION_TAG}>`) ||
    !input.includes(`</${TASK_NOTIFICATION_TAG}>`)
  ) {
    return null;
  }

  const readTag = (tag: string): string | undefined => {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = input.match(
      new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`),
    );
    return match ? unescapeXml((match[1] ?? '').trim()) : undefined;
  };

  const taskId = readTag(TASK_ID_TAG);
  const outputFile = readTag(OUTPUT_FILE_TAG);
  const summary = readTag(SUMMARY_TAG);
  if (!taskId || outputFile === undefined || summary === undefined) {
    return null;
  }

  const statusText = readTag(STATUS_TAG);
  const status =
    statusText === 'completed' ||
    statusText === 'failed' ||
    statusText === 'killed' ||
    statusText === 'stopped'
      ? statusText
      : undefined;
  const totalTokens = Number(readTag('subagent_tokens'));
  const toolUses = Number(readTag('tool_uses'));
  const durationMs = Number(readTag('duration_ms'));
  const usage =
    Number.isFinite(totalTokens) &&
    Number.isFinite(toolUses) &&
    Number.isFinite(durationMs)
      ? {
          total_tokens: totalTokens,
          tool_uses: toolUses,
          duration_ms: durationMs,
        }
      : undefined;

  return {
    taskId,
    toolUseId: readTag(TOOL_USE_ID_TAG),
    outputFile,
    status,
    summary,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Build a completion summary string.
 *
 * @param description - The command description (e.g. "npm test")
 * @param status - The terminal status
 * @param exitCode - The process exit code (optional)
 *
 * 日本語
 * バックグラウンドコマンドの完了時の要約文を組み立てる。
 * description はコマンドの説明（例: "npm test"）、status は終了状態、exitCode は終了コード（任意）。
 * 【補足】例: `Background command "npm test" completed (exit code 0)` のような英文になる
 * （先頭の接頭辞は BACKGROUND_BASH_SUMMARY_PREFIX）。モデルが読む文なので英語のまま。
 */
export function buildCompletionSummary(
  description: string,
  status: TaskNotificationStatus,
  exitCode?: number,
): string {
  switch (status) {
    case 'completed':
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" completed${exitCode !== undefined ? ` (exit code ${exitCode})` : ''}`;
    case 'failed':
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" failed${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}`;
    case 'killed':
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" was stopped`;
    default:
      return `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" ${status}`;
  }
}

/** Build the terminal summary used by Monitor tasks. （Monitor タスクの終了時の要約文を組み立てる） */
// 【補足】Monitor はストリームを監視し続けるツールなので、正常終了は「stream ended（ストリーム終了）」、
// killed と stopped はどちらも「stopped」と表現する。
export function buildMonitorCompletionSummary(
  description: string,
  status: TaskNotificationStatus,
  exitCode?: number,
): string {
  switch (status) {
    case 'completed':
      return `Monitor "${description}" stream ended`;
    case 'failed':
      return `Monitor "${description}" script failed${exitCode !== undefined ? ` (exit ${exitCode})` : ''}`;
    case 'killed':
    case 'stopped':
      return `Monitor "${description}" stopped`;
    default:
      return `Monitor "${description}" stream ended`;
  }
}
