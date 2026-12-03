/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getDisplayString, type Config } from '@qwen-code/core';
import type { UIState } from '../contexts/UIStateContext.js';
import type { PendingHistoryValue } from '../contexts/PendingHistoryContext.js';
import { getBackgroundTaskStatusCount } from './backgroundTaskStatus.js';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';

// 【補足】このファイルの役割: TUI の内部状態（UIState）を、人や AI が読めるプレーンテキストの
// 「スナップショット」に書き出す。画面の見た目そのものではなく、端末サイズ・モデル名・
// 権限モード・開いているダイアログ・キュー・直近の履歴などの構造化された状態を列挙する
// （出力中の snapshot_scope フィールドがその旨を明記している）。
// 不具合報告やデバッグ時の状態確認用と思われる【推測】。現時点でこのパッケージ内の
// 呼び出し元は tuiSnapshot.test.ts のみ。
// 出力例:
//   TUI Text Snapshot
//   Capture
//   -------
//   terminal: 120x40
//   streaming_state: idle  ...
// 以下の定数は出力が巨大化しないための上限（全体 512KB、履歴 30 件、テキスト 1 件 1200 文字など）。
const MAX_SNAPSHOT_CHARS = 512 * 1024;
const MAX_HISTORY_ITEMS = 30;
const MAX_PENDING_ITEMS = 20;
const MAX_MESSAGE_QUEUE_ITEMS = 10;
const MAX_TEXT_CHARS = 1200;
const MAX_TOOL_ITEMS = 12;

export interface BuildTuiTextSnapshotParams {
  /** Invoking session; model display names come from its model snapshot. */
  // 呼び出し元のセッション。
  // モデルの表示名はそのセッションのモデルのスナップショットから取得する。
  config: Config;
  uiState: UIState;
  /** Streaming pending items; they no longer live on UIState. */
  // ストリーミング中の保留項目。
  // 現在は UIState の外で管理する。
  pendingHistory?: PendingHistoryValue;
  now?: Date;
}

// 【補足】スナップショット本体を組み立てる。セクションは次の順:
// 1. Capture: 取得時刻、端末サイズ、モデル、権限モード、ストリーミング状態、ダイアログなど
// 2. Layout: 表示領域の幅・高さなどレイアウト計算の結果
// 3. Queues: 送信待ちメッセージやモデル待ち行列（レート制限時の待機など）の状態
// 4. Recent History / Pending Display Items / Pending Assistant Items: 確定済み履歴と、
//    ストリーミング中でまだ確定していない表示項目
// 引数は分割代入で受け取り、now = new Date() のように既定値を指定できる（テストで時刻固定に使う）。
// モデル表示名の取得だけが非同期のため、関数全体が async になっている。
export async function buildTuiTextSnapshot({
  config,
  uiState,
  pendingHistory,
  now = new Date(),
}: BuildTuiTextSnapshotParams): Promise<string> {
  const lines: string[] = [];

  lines.push('TUI Text Snapshot');
  lines.push('=================');
  lines.push('');

  addSection(lines, 'Capture');
  addField(lines, 'captured_at', now.toISOString());
  addField(
    lines,
    'terminal',
    `${uiState.terminalWidth}x${uiState.terminalHeight}`,
  );
  addField(lines, 'snapshot_scope', 'structured TUI state, not visible screen');
  addField(lines, 'branch', uiState.branchName);
  addField(
    lines,
    'model_display_name',
    await getModelDisplayName(config, uiState.currentModel),
  );
  addField(lines, 'reasoning_effort', uiState.currentReasoningEffort);
  addField(lines, 'context_window', uiState.currentContextWindow);
  addField(lines, 'permission_mode', uiState.showPermissionModeIndicator);
  addField(lines, 'streaming_state', uiState.streamingState);
  addField(lines, 'input_active', formatBoolean(uiState.isInputActive));
  addField(lines, 'is_resuming', formatBoolean(uiState.isResuming));
  addField(
    lines,
    'config_initialized',
    formatBoolean(uiState.isConfigInitialized),
  );
  addField(
    lines,
    'trusted_folder',
    formatBooleanOrUnknown(uiState.isTrustedFolder),
  );
  addField(lines, 'errors_seen', uiState.errorCount);
  const projectedBackgroundTaskCount = getBackgroundTaskStatusCount({
    tasks: uiState.unifiedTasks ?? [],
  });
  addField(
    lines,
    'background_tasks',
    projectedBackgroundTaskCount || uiState.unifiedRunningCount,
  );
  addField(lines, 'active_shell_id', uiState.activeShellId);
  addField(lines, 'dialogs_visible', formatBoolean(uiState.dialogsVisible));
  addField(lines, 'active_dialogs', formatList(getActiveDialogs(uiState)));
  if (uiState.transientMessage) {
    addField(
      lines,
      'transient_message',
      `${uiState.transientMessage.type}: ${truncateText(
        uiState.transientMessage.text,
      )}`,
    );
  }
  lines.push('');

  addSection(lines, 'Layout');
  addField(lines, 'main_area_width', uiState.mainAreaWidth);
  addField(lines, 'available_terminal_height', uiState.availableTerminalHeight);
  addField(lines, 'stable_controls_height', uiState.stableControlsHeight);
  addField(
    lines,
    'static_area_max_item_height',
    uiState.staticAreaMaxItemHeight,
  );
  addField(lines, 'static_extra_height', uiState.staticExtraHeight);
  addField(lines, 'constrain_height', formatBoolean(uiState.constrainHeight));
  addField(lines, 'render_markdown', formatBoolean(uiState.renderMarkdown));
  addField(
    lines,
    'show_error_details',
    formatBoolean(uiState.showErrorDetails),
  );
  lines.push('');

  addSection(lines, 'Queues');
  addField(lines, 'message_queue_count', uiState.messageQueue.length);
  addField(lines, 'queue_error', uiState.queueErrorMessage);
  addField(lines, 'model_queue_status', uiState.activeModelQueue?.status);
  addField(lines, 'model_queue_progress', uiState.activeModelQueue?.progress);
  addField(
    lines,
    'model_queue_wait_time_ms',
    uiState.activeModelQueue?.waitTimeMs,
  );
  for (const [index, message] of uiState.messageQueue
    .slice(-MAX_MESSAGE_QUEUE_ITEMS)
    .entries()) {
    addField(lines, `queued_message_${index + 1}`, truncateText(message));
  }
  lines.push('');

  appendHistorySection(
    lines,
    'Recent History',
    uiState.history,
    MAX_HISTORY_ITEMS,
  );
  appendHistorySection(
    lines,
    'Pending Display Items',
    pendingHistory?.pendingHistoryItems ?? [],
    MAX_PENDING_ITEMS,
  );
  appendHistorySection(
    lines,
    'Pending Assistant Items',
    pendingHistory?.pendingGeminiHistoryItems ?? [],
    MAX_PENDING_ITEMS,
  );

  return truncateSnapshot(lines.join('\n') + '\n');
}

function addSection(lines: string[], title: string): void {
  lines.push(title);
  lines.push('-'.repeat(title.length));
}

function addField(
  lines: string[],
  key: string,
  value: string | number | boolean | null | undefined,
): void {
  lines.push(`${key}: ${formatValue(value)}`);
}

// 【補足】undefined / null / 空文字はすべて '(none)' と表示し、値が無いことを明示する。
function formatValue(
  value: string | number | boolean | null | undefined,
): string {
  if (value === undefined || value === null || value === '') {
    return '(none)';
  }
  return String(value);
}

function formatBoolean(value: boolean): string {
  return value ? 'yes' : 'no';
}

function formatBooleanOrUnknown(value: boolean | undefined): string {
  return value === undefined ? 'unknown' : formatBoolean(value);
}

// 【補足】モデル ID（例: qwen3-coder-plus）から、モデルプロバイダー管理（ModelProviderManager）に
// 登録された表示名を引く。未登録なら getDisplayString() が ID 自体を表示名として返す想定。
async function getModelDisplayName(
  config: Config,
  model: string | undefined,
): Promise<string | undefined> {
  if (!model) {
    return undefined;
  }
  const listed = await config.getModelProviderManager().getModel(model);
  return getDisplayString(listed, model);
}

function formatList(values: string[]): string {
  return values.length > 0 ? values.join(', ') : '(none)';
}

// 【補足】[名前, 開いているか] の組を並べ、開いているダイアログ名だけを返す。
// `([, active])` は配列の分割代入で 1 番目の要素を読み飛ばす書き方。
function getActiveDialogs(uiState: UIState): string[] {
  const entries: Array<[string, boolean]> = [
    ['theme', uiState.isThemeDialogOpen],
    ['editor', uiState.isEditorDialogOpen],
    ['settings', uiState.isSettingsDialogOpen],
    ['session_browser', uiState.isSessionBrowserOpen],
    ['agent_config', uiState.isAgentConfigDialogOpen],
    ['agent_browser', uiState.isAgentBrowserOpen],
    ['mcp_browser', uiState.isMcpBrowserOpen],
    ['hook_browser', uiState.isHookBrowserOpen],
    ['hook_config', uiState.isHookConfigDialogOpen],
    ['skill_browser', uiState.isSkillBrowserOpen],
    ['skill_detail', uiState.isSkillDetailViewOpen],
    ['config_error_detail', uiState.isConfigErrorDetailOpen],
    ['plugin_browser', uiState.isPluginBrowserOpen],
    ['worktree_exit', uiState.isWorktreeExitDialogOpen],
    ['folder_trust', uiState.isFolderTrustDialogOpen],
    ['mcp_approval', uiState.isMcpApprovalDialogOpen],
    ['external_import_approval', uiState.isExternalImportApprovalOpen],
    ['custom', !!uiState.customDialog],
    ['fullscreen', !!uiState.fullScreenDialog],
  ];

  return entries.filter(([, active]) => active).map(([name]) => name);
}

function appendHistorySection(
  lines: string[],
  title: string,
  items: ReadonlyArray<HistoryItem | HistoryItemWithoutId>,
  maxItems: number,
): void {
  addSection(lines, title);
  if (items.length === 0) {
    lines.push('(none)');
    lines.push('');
    return;
  }

  const omitted = Math.max(0, items.length - maxItems);
  if (omitted > 0) {
    lines.push(`... ${omitted} older item(s) omitted ...`);
  }

  for (const [index, item] of items.slice(-maxItems).entries()) {
    lines.push(formatHistoryItem(item, index + omitted));
  }
  lines.push('');
}

// 【補足】確定済みの履歴項目は id を持つので `#id`、ストリーミング中の未確定項目は
// id が無いので `pending-N` と表示する。`'id' in item` は TypeScript の型ガードにもなり、
// HistoryItem（id あり）か HistoryItemWithoutId かを絞り込む。
function formatHistoryItem(
  item: HistoryItem | HistoryItemWithoutId,
  index: number,
): string {
  const id = 'id' in item ? `#${item.id}` : `pending-${index + 1}`;
  const summary = summarizeHistoryItem(item);
  return `[${id}] ${formatHistoryItemType(item.type)}\n${indent(summary)}`;
}

// 【補足】'gemini' / 'gemini_content' は元プロジェクト（Gemini CLI）由来の名前で、
// 実際には使用中のモデル（Qwen など）の応答を表すため、'assistant' と表示する。
function formatHistoryItemType(type: HistoryItemWithoutId['type']): string {
  switch (type) {
    case 'gemini':
    case 'gemini_content':
      return 'assistant';
    default:
      return type;
  }
}

// 【補足】履歴項目の種類（type）ごとに要約文字列を作る。type による判別共用体
// （discriminated union）なので、各 case 内では item がその型に絞り込まれ、固有のプロパティを読める。
// default の `const unexpectedItem: never = item;` は網羅性チェック: 新しい type を追加して
// case を書き忘れるとコンパイルエラーになる（Java の sealed + switch パターンの網羅チェックに近い）。
function summarizeHistoryItem(
  item: HistoryItem | HistoryItemWithoutId,
): string {
  switch (item.type) {
    case 'user':
    case 'user_shell':
    case 'gemini':
    case 'gemini_content':
    case 'info':
    case 'error':
    case 'warning':
    case 'hint':
      return truncateText(item.text);
    case 'about':
      return [
        `cli_version=${item.cliVersion}`,
        `os_version=${item.osVersion}`,
        `model_version=${item.modelVersion}`,
        `auth_type=${item.selectedAuthType}`,
      ].join('\n');
    case 'help':
      return `timestamp=${item.timestamp.toISOString()}`;
    case 'stats':
      return [
        `duration=${item.duration}`,
        `model=${formatValue(item.currentModel)}`,
      ].join('\n');
    case 'model_stats':
      return [`model=${formatValue(item.currentModel)}`].join('\n');
    case 'tool_stats':
      return 'tool stats rendered';
    case 'model':
      return `model=${item.model}`;
    case 'quit':
      return `duration=${item.duration}`;
    case 'compression':
      return stringifyPreview(item.compression);
    case 'model_queue':
      return [
        `status=${item.modelQueue.status}`,
        `progress=${item.modelQueue.progress}`,
        `queue_count=${formatValue(item.modelQueue.queueCount)}`,
        `wait_time_ms=${formatValue(item.modelQueue.waitTimeMs)}`,
        `wait_elapsed_ms=${formatValue(item.modelQueue.waitElapsedMs)}`,
        `max_wait_ms=${formatValue(item.modelQueue.maxWaitMs)}`,
        `model=${formatValue(item.modelQueue.modelKey)}`,
      ].join('\n');
    case 'tool_group':
      return summarizeTools(item.tools);
    case 'thinking':
      return stringifyPreview(item.thought);
    case 'custom_content':
      return 'custom React content';
    case 'subagent':
      return [
        `agent=${item.agentName}`,
        `messages=${item.messages.length}`,
        `parent_tool_use_id=${formatValue(item.parentToolUseId)}`,
      ].join('\n');
    default: {
      const unexpectedItem: never = item;
      return stringifyPreview(unexpectedItem);
    }
  }
}

function summarizeTools(tools: IndividualToolCallDisplay[]): string {
  if (tools.length === 0) {
    return '(no tools)';
  }

  const lines = tools.slice(0, MAX_TOOL_ITEMS).map((tool, index) => {
    const title = tool.displayTitle || tool.description || '(no title)';
    const progress =
      tool.progress !== undefined && tool.progressTotal !== undefined
        ? ` progress=${tool.progress}/${tool.progressTotal}`
        : '';
    return `${index + 1}. ${tool.status} ${tool.name}: ${truncateText(
      title,
      240,
    )}${progress}`;
  });

  const omitted = tools.length - lines.length;
  if (omitted > 0) {
    lines.push(`... ${omitted} more tool(s) omitted ...`);
  }
  return lines.join('\n');
}

function truncateText(text: string, maxChars = MAX_TEXT_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

// 【補足】任意の値を JSON 文字列にしてプレビューする。JSON.stringify は関数を落とし、
// bigint では例外を投げるため、置換関数（replacer）で文字列に置き換えている。
// 循環参照などで失敗しても catch で String(value) に退避し、スナップショット生成を止めない。
function stringifyPreview(value: unknown): string {
  try {
    const text = JSON.stringify(
      value,
      (_key, nestedValue: unknown) => {
        if (typeof nestedValue === 'function') {
          return '[function]';
        }
        if (typeof nestedValue === 'bigint') {
          return nestedValue.toString();
        }
        return nestedValue;
      },
      2,
    );
    return truncateText(text ?? String(value));
  } catch {
    return truncateText(String(value));
  }
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

function truncateSnapshot(snapshot: string): string {
  if (snapshot.length <= MAX_SNAPSHOT_CHARS) {
    return snapshot;
  }
  return `${snapshot.slice(
    0,
    MAX_SNAPSHOT_CHARS,
  )}\n... [snapshot truncated ${snapshot.length - MAX_SNAPSHOT_CHARS} chars]\n`;
}
