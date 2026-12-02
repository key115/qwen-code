/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能のインストール元（URL など）から認証情報を伏せ字にする。
// 例: `https://user:token@github.com/foo/bar` → `https://***REDACTED***@github.com/foo/bar`
// ログ・テレメトリ・UI 表示に使う。主な呼び出し元は packages/cli/src/ui/commands/extensionsCommand.ts、
// packages/cli/src/ui/components/extensions/tabs/SourcesTab.tsx などの表示処理。

// 【補足】伏せ字に置き換える文字列（定数）。
export const REDACTED_URL_CREDENTIAL = '***REDACTED***';

// 【補足】`scheme://` の直後にある `xxx@`（userinfo 部分）を捕まえる正規表現。
// `(?:[^/\s]+@)+` で `a@b@` のように @ が複数あっても全部まとめて置換する。
// フラグ g=全件置換、i=大文字小文字を区別しない。
const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s]+@)+/gi;
// 【補足】アップロード由来のソース `upload:v1:<16進/ハイフン ID>:` の ID 部分を検出する。
// ID は不透明（opaque）な識別トークンなので、表示時には `upload:` だけ残して隠す。
const UPLOAD_IDENTITY_PATTERN = /\bupload:v1:[0-9a-fA-F-]+:/gu;

/**
 * Redacts userinfo credentials and opaque upload identity tokens from
 * extension sources for logs, telemetry, and display. This also handles
 * diagnostic messages that contain sensitive sources. The original source
 * should still be preserved for installation and update operations.
 *
 * 日本語
 * 拡張機能のソース文字列から、userinfo 形式の認証情報（`user:pass@`）と
 * 不透明なアップロード識別トークンを伏せ字にする。ログ・テレメトリ・表示用。
 * 機密なソースを含む診断メッセージ（エラーメッセージ）にも適用できる。
 * インストールや更新の処理では元のソースをそのまま保持して使うこと（ここで伏せたものは使わない）。
 */
export function redactUrlCredentials(source: string): string {
  return source
    .replace(UPLOAD_IDENTITY_PATTERN, 'upload:')
    .replace(URL_CREDENTIALS_PATTERN, `$1${REDACTED_URL_CREDENTIAL}@`);
}
