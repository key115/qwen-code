/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SHELL_COMMAND_NAME = 'Shell Command';

export const SHELL_NAME = 'Shell';

// Limit assistant messages to a very high number of lines to mitigate performance
// issues in the worst case if we somehow get an enormous response from the model.
// This threshold is arbitrary but should be high enough to never impact normal
// usage.
// モデルから極端に巨大な応答が来た場合の負荷を抑えるため、アシスタントのメッセージに十分大きな行数上限を設ける。
// この値自体に厳密な根拠はないが、通常の利用に影響しない高さにする。
export const MAX_MODEL_MESSAGE_LINES = 65536;

// Main-screen scrollback is a render window, not the source of truth for
// session history. Bound raw normalization work before applying the smaller
// renderable window; neither window mutates the history/session source.
// メイン画面のスクロール履歴は、セッション履歴の一部を描くための表示範囲。
// 小さな表示範囲に絞る前に生データの正規化量にも上限を設ける。
// どちらの範囲も元の履歴やセッションには変更を加えない。
export const MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS = 400;
export const MAX_MAIN_SCREEN_HISTORY_ITEMS = 200;
export const MAIN_SCREEN_HISTORY_WINDOW_STEP = 50;
export const MAX_MAIN_SCREEN_HISTORY_ITEM_HEIGHT = 80;
export const MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES = 200;



// Maximum number of MCP resources to display per server before truncating
// サーバーごとに、省略せず表示する MCP リソース数の上限。
export const MAX_MCP_RESOURCES_TO_SHOW = 10;

export const WARNING_PROMPT_DURATION_MS = 3000;
export const QUEUE_ERROR_DISPLAY_DURATION_MS = 3000;
export const EXPAND_HINT_DURATION_MS = 5000;

export const DEFAULT_BACKGROUND_OPACITY = 0.16;
export const DEFAULT_INPUT_BACKGROUND_OPACITY = 0.24;
export const DEFAULT_SELECTION_OPACITY = 0.2;
export const DEFAULT_BORDER_OPACITY = 0.4;

export const LRU_BUFFER_PERF_CACHE_LIMIT = 20000;

// Max lines to show for active shell output when not focused
// フォーカスのない実行中シェルの出力を表示する最大行数。
export const ACTIVE_SHELL_MAX_LINES = 10;

// Max lines to preserve in history for completed shell commands
// 完了したシェルコマンドの履歴に残す最大行数。
export const COMPLETED_SHELL_MAX_LINES = 8;

// Max lines to show for subagent results before collapsing
// サブエージェントの結果を折りたたむ前に表示する最大行数。
export const SUBAGENT_MAX_LINES = 8;

// Compact shell output: max visible output lines in default (non-expanded) view.
// Mirrors the CLI's MAX_LINES_TO_SHOW = 3 philosophy. ctrl+o to see full output.
// 簡易表示でのシェル出力の最大行数。
// 未展開時には CLI の MAX_LINES_TO_SHOW = 3 の考え方に合わせ、全文は Ctrl+O で表示できる。
export const SHELL_COMPACT_MAX_LINES_EXECUTING = 5;
export const SHELL_COMPACT_MAX_LINES_COMPLETED = 3;
// Four completed lines remain intact; five or more use the three-line preview.
// 完了した出力が 4 行なら全行を残し、5 行以上なら 3 行のプレビューを使う。
export const SHELL_COMPACT_FOLD_THRESHOLD_COMPLETED = 4;

/** Minimum terminal width required to show the full context used label */
// 使用済みコンテキストのラベルを省略せず表示できる端末の最小幅。
export const MIN_TERMINAL_WIDTH_FOR_FULL_LABEL = 100;

/** Max lines to show for a compact tool subview (e.g. diff) */
// 差分などの簡易ツール表示で描く最大行数。
export const COMPACT_TOOL_SUBVIEW_MAX_LINES = 15;
