/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared session configuration used by Web Shell surfaces so pagination and
 * retention limits cannot drift between the main and split views.
 *
 * 日本語
 * Web Shell の各画面で共有するセッション設定値。ページネーションや保持上限が
 * メイン表示と分割（split）表示の間で食い違わないようにするために一か所にまとめている。
 *
 * 【補足】このファイルの役割: セッション一覧・トランスクリプト・ターン索引などのページサイズや上限値、
 * およびデーモン（qwen serve）が `features` として広告する機能名の文字列定数を定義する。
 * 機能名定数（*_FEATURE）は client/daemon/availability.ts などでデーモンの対応可否判定に使われる。
 */
export const SESSION_LIST_PAGE_SIZE = 1000;
// Keep within parseSessionIdsBody's bound in packages/cli/src/serve/routes/session.ts,
// shared by the primary and workspace-qualified delete/archive routes.
// packages/cli/src/serve/routes/session.ts の parseSessionIdsBody の上限内に収めること。
// この上限はプライマリ用とワークスペース修飾付きの削除/アーカイブルートで共有されている。
export const SESSION_ARCHIVE_BATCH_SIZE = 100;
export const SIDEBAR_SESSION_PREVIEW_LIMIT = 5;
export const SIDEBAR_SESSION_EXPAND_STEP = 10;
// 【補足】以下の *_FEATURE はデーモンの機能フラグ名。デーモンが返す features 配列に含まれるかで
// クライアント側の機能（セッション整理、ライブ状態、ページネーション等）を有効化する。
export const SESSION_ORGANIZATION_FEATURE = 'session_organization';
export const SESSION_LIVE_STATE_FEATURE = 'workspace_session_live_state';
export const SESSION_TRANSCRIPT_PAGINATION_FEATURE =
  'session_transcript_pagination';
export const SESSION_TURN_NAVIGATION_FEATURE = 'session_turn_navigation';
export const SESSION_TIMELINE_MIN_VISIBLE_ENTRIES = 4;
export const SESSION_MONITOR_TOOL_CORRELATION_FEATURE =
  'session_monitor_tool_correlation';
export const SESSION_SIDE_TASK_FEATURE = 'session_side_task';
export const SESSION_SUB_SESSION_SEND_FEATURE = 'session_sub_session_send';
export const WEB_SHELL_SESSION_SOURCE_TYPE = 'default';
export const WEB_SHELL_SIDE_TASK_SOURCE_TYPE = 'side_task';
export const WEB_SHELL_HISTORY_PAGE_SIZE = 200;
export const WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS = 500;
export const WEB_SHELL_TURN_INDEX_PAGE_SIZE = 200;
export const WEB_SHELL_TURN_INDEX_MAX_PAGES = 16;
// 【補足】ターン索引・過去履歴の取得は、ページ数とバイト数の両方で上限を設けて
// 巨大セッションでメモリや通信量が膨らみすぎないようにしている。
export const WEB_SHELL_TURN_INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const WEB_SHELL_HISTORICAL_MAX_PAGES = 5;
export const WEB_SHELL_HISTORICAL_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Upper bound on transcript blocks retained in memory per Web Shell session
 * (the main chat and each split pane). The daemon stays the authoritative
 * full-transcript source; this only caps the client's in-memory window.
 *
 * Intentionally equal to the provider's `DEFAULT_MAX_BLOCKS`; the equality is
 * enforced by `sessions.test.ts` (importing the constant here instead of the
 * provider would pull the browser UI barrel into every importer's module graph and
 * break the enumerative `daemon-react-sdk` mocks in component tests). Bounding
 * the window keeps very long sessions responsive: the per-dispatch reducer
 * cost (a full block-array copy) and the full-list message normalization turn
 * a burst of buffered SSE events — e.g. the stream catching up when the tab
 * returns from being hidden — into a long main-thread block on large
 * transcripts.
 *
 * 日本語
 * Web Shell の 1 セッション（メインチャットと各分割ペイン）ごとにメモリ上へ保持する
 * トランスクリプトブロック数の上限。完全なトランスクリプトの正（authoritative）なソースは
 * あくまでデーモンであり、これはクライアントのメモリ上のウィンドウを制限するだけである。
 *
 * 意図的にプロバイダーの `DEFAULT_MAX_BLOCKS` と同じ値にしており、等しいことは
 * `sessions.test.ts` で検証している（ここでプロバイダーから定数を import すると、ブラウザ UI の
 * バレル（barrel）モジュールが全 import 元のモジュールグラフに入り込み、コンポーネントテストで
 * 列挙的に書かれた `daemon-react-sdk` のモックを壊してしまうため）。ウィンドウを制限することで
 * 非常に長いセッションでも応答性を保てる。ディスパッチごとの reducer コスト（ブロック配列全体の
 * コピー）と、メッセージ一覧全体の正規化が重なると、バッファされた SSE イベントの集中
 * （例: 非表示だったタブが戻ってきてストリームが追いつく時）が、大きなトランスクリプトでは
 * メインスレッドの長時間ブロックになってしまう。
 */
export const WEB_SHELL_MAX_TRANSCRIPT_BLOCKS = 50_000;
