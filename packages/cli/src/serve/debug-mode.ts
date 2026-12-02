/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「デバッグモード」判定を一元化する小さなモジュール。
// 環境変数 QWEN_SERVE_DEBUG を見て、HTTP エラーレスポンスにファイルパスや生のエラーメッセージなど
// 機微になりうる詳細を含めてよいかを決める。各ルート（workspace-memory.ts / workspace-agents.ts /
// routes/workspace-auth.ts など）から呼ばれ、情報漏えい防止（セキュリティ）とデバッグ容易性の切り替えを担う。

/**
 * Returns whether the daemon should expose verbose error context in
 * HTTP responses. Mirrors `isServeDebugLoggingEnabled` in
 * `httpAcpBridge.ts` (which gates stderr-side debug log output).
 *
 * Extracted into its own module in fold-in 2i so route files
 * (`workspace-memory.ts`, `workspace-agents.ts`, future Wave 4 mutation
 * routes) can share one canonical predicate when deciding whether to
 * include `errorMessage` / `filePath` in their response bodies.
 * Without the toggle, error responses carry only structured fields
 * (`code` / `scope` / `mode` / `osCode` / ...) so absolute filesystem
 * paths from Node's fs error messages don't leak to authenticated
 * remote callers.
 *
 * Accepts any non-falsy value for the env var; explicit literals
 * `"0" / "false" / "off" / "no"` (case-insensitive, with surrounding
 * whitespace trimmed) disable. Matches the bridge's existing
 * `isServeDebugLoggingEnabled` semantics so the two toggles move in
 * lockstep — operators set `QWEN_SERVE_DEBUG=1` and get both stderr
 * verbosity and response-body detail.
 *
 * 日本語
 * デーモンが HTTP レスポンスに詳細なエラー文脈を含めてよいかどうかを返す。
 * `httpAcpBridge.ts` の `isServeDebugLoggingEnabled`（stderr 側のデバッグログ出力を
 * 制御する判定）と同じ振る舞いをする。
 *
 * fold-in 2i で独立モジュールに切り出された。これによりルートファイル
 * （`workspace-memory.ts`、`workspace-agents.ts`、将来の Wave 4 の更新系ルート）が
 * レスポンス本文に `errorMessage` / `filePath` を含めるかどうかを判断する際に、
 * 単一の正規の判定関数（predicate）を共有できる。
 * このトグルが無効な場合、エラーレスポンスは構造化フィールド
 * （`code` / `scope` / `mode` / `osCode` / ...）だけを持ち、Node の fs エラー
 * メッセージに含まれる絶対ファイルパスが認証済みのリモート呼び出し元へ漏れないようにする。
 *
 * 環境変数は「falsy でない任意の値」で有効になる。明示的なリテラル
 * `"0" / "false" / "off" / "no"`（大文字小文字は区別せず、前後の空白は除去）で無効になる。
 * ブリッジ側の既存の `isServeDebugLoggingEnabled` と同じ意味論にしてあるため、
 * 2 つのトグルは常に連動する。運用者が `QWEN_SERVE_DEBUG=1` を設定すれば、
 * stderr の詳細出力とレスポンス本文の詳細の両方が得られる。
 *
 * 【補足】呼び出し元の例: packages/cli/src/serve/workspace-memory.ts、
 * workspace-agents.ts、routes/workspace-auth.ts、web-shell-static.ts、
 * acp-http/safe-ws-send.ts。毎回 process.env を読むので、プロセス実行中に
 * 環境変数を書き換えた場合（主にテスト）も即座に反映される（キャッシュしない設計）。
 */
export function isServeDebugMode(): boolean {
  const value = process.env['QWEN_SERVE_DEBUG'];
  // 【補足】未設定（undefined）や空文字列はここで無効扱い。
  if (!value) return false;
  return !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}
