/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// This is a replacement for the `is-in-ci` package that always returns false.
// We are doing this to avoid the issue where `ink` does not render the UI
// when it detects that it is running in a CI environment.
// This is safe because `ink` (and thus `is-in-ci`) is only used in the
// interactive code path of the CLI.
// See issue #1563 for more details.
//
// 日本語
// これは常に false を返す `is-in-ci` パッケージの置き換え実装である。
// `ink` が CI 環境で動いていると判定すると UI を描画しなくなる問題を避けるために用意している。
// `ink`（ひいては `is-in-ci`）は CLI の対話モードのコードパスでしか使われないため、この置き換えは安全である。
// 詳細は issue #1563 を参照。
//
// 【補足】このファイルの役割: ビルド時のモジュール差し替え用スタブ。
// ルートの esbuild.config.js の alias 設定で `'is-in-ci'` の import 先がこのファイルに
// 置き換えられる（Java でいえばクラスパス上の実装を差し替えるイメージ）。
// CI 環境変数が立っている端末（例: GitHub Actions 上の tmux など）でも Ink の対話 UI を描画させるのが目的。

const isInCi = false;

// 【補足】元パッケージ同様 default export で値を公開する（下の eslint 特殊コメントはその lint 警告の抑止）。
// eslint-disable-next-line import/no-default-export
export default isInCi;
