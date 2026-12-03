/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TUI（Ink で描く端末 UI）全体で共有する定数をまとめたファイル。
// 表示行数の上限、トーストの表示時間、背景の透明度、テキストバッファのキャッシュ上限など、
// 「調整用の数値」を一か所に集めて、各コンポーネントからは名前で参照する。
// 例: SHELL_COMMAND_NAME / SHELL_NAME は components/messages/ToolShared.tsx で、
// ツール名がシェル実行ツールかどうかを判定するのに使われる。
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
// 【補足】RAW_HISTORY_ITEMS は正規化前に読む生の履歴件数、HISTORY_ITEMS は実際に描画する件数の上限。
// WINDOW_STEP は表示範囲を広げる刻み幅、ITEM_HEIGHT / MODEL_MESSAGE_LINES は 1 項目あたりの行数上限。
// 長時間のセッションでも描画コストが履歴の長さに比例して増えないようにするための値
// （例: components/TranscriptHistoryView.tsx で使用）。
export const MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS = 400;
export const MAX_MAIN_SCREEN_HISTORY_ITEMS = 200;
export const MAIN_SCREEN_HISTORY_WINDOW_STEP = 50;
export const MAX_MAIN_SCREEN_HISTORY_ITEM_HEIGHT = 80;
export const MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES = 200;



// Maximum number of MCP resources to display per server before truncating
// サーバーごとに、省略せず表示する MCP リソース数の上限。
export const MAX_MCP_RESOURCES_TO_SHOW = 10;

// 【補足】一時メッセージを表示しておく時間（ミリ秒）。警告（例: hooks/useSuspend.ts）、
// キュー投入エラー、「Ctrl+O で展開できます」ヒントの表示時間。
export const WARNING_PROMPT_DURATION_MS = 3000;
export const QUEUE_ERROR_DISPLAY_DURATION_MS = 3000;
export const EXPAND_HINT_DURATION_MS = 5000;

// 【補足】テーマで背景色・入力欄・選択範囲・枠線を描くときの既定の不透明度（0〜1）。
// 前景色を背景に薄く混ぜて色を作る用途【推測】。themes/builtin 配下のテーマ定義から参照される。
export const DEFAULT_BACKGROUND_OPACITY = 0.16;
export const DEFAULT_INPUT_BACKGROUND_OPACITY = 0.24;
export const DEFAULT_SELECTION_OPACITY = 0.2;
export const DEFAULT_BORDER_OPACITY = 0.4;

// 【補足】入力欄のテキストバッファ（components/shared/text-buffer.ts）が使う LRU キャッシュの最大件数。
// LRU（Least Recently Used）は最も長く使われていないものから捨てる方式で、折り返し計算などの結果を再利用して高速化する。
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
