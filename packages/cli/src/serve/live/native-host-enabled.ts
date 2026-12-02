/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Live（リアルタイム音声会話）のネイティブ macOS Host を
// 有効にするかどうかを、デーモンの環境変数から判定する小さなヘルパーだけを持つ。
// packages/cli/src/serve/server.ts で起動時の環境変数（daemonEnvAtBoot）を渡して呼ばれ、
// 「Live の画面が利用可能（Web Shell と ACP HTTP が有効）」かつ「darwin（macOS）」かつ本関数が true のときだけ
// ネイティブ Host（`/live/host` エンドポイント等）が公開される。
// 既定では無効で、Live は全プラットフォームでブラウザ（Web Shell）経由で動く。

/** Opts a macOS daemon back into the native Qwen Live Host. （macOS のデーモンでネイティブ Qwen Live Host を再び有効化（オプトイン）するための環境変数名） */
const LIVE_NATIVE_HOST_ENV = 'QWEN_SERVE_LIVE_NATIVE_HOST';

/**
 * Whether the native Qwen Live Host may attach. Live runs through the Web
 * Shell browser endpoint on every platform by default; the native macOS Host
 * (its `/live/host` ingress, `realtime_voice` capability and installer) is
 * opt-in with `QWEN_SERVE_LIVE_NATIVE_HOST=1`. The caller passes the daemon
 * environment, and still applies the macOS-only rule.
 *
 * 日本語
 * ネイティブ Qwen Live Host の接続を許可するかどうか。既定では Live は全プラットフォームで
 * Web Shell のブラウザ用エンドポイントを通じて動作する。ネイティブ macOS Host
 * （その `/live/host` 受け口、`realtime_voice` ケイパビリティ、インストーラー）は
 * `QWEN_SERVE_LIVE_NATIVE_HOST=1` でオプトインする。呼び出し側がデーモンの環境変数を渡し、
 * 「macOS 限定」という条件は呼び出し側で別途適用する。
 * 【補足】値は厳密に文字列 '1' のときだけ true（'true' や 'yes' は無効扱い）。
 * process.env を直接読まず引数で受け取るのは、テストで環境を差し替えやすくし、
 * serve 側の「環境変数は決まった入口からのみ読む」方針に合わせるため【推測】。
 */
export function resolveLiveNativeHostEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[LIVE_NATIVE_HOST_ENV] === '1';
}
