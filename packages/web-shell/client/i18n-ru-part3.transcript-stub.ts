/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stands in for `./i18n-ru-part3` in the transcript build (`--mode transcript`).
 * The Russian Web Shell catalog is interactive-only; exported transcripts
 * fall back to English for these strings so every reader does not download
 * a third full UI dictionary.
 *
 * 日本語
 * transcript ビルド（`--mode transcript`）で `./i18n-ru-part3` の代わりに使われる。
 * ロシア語の Web Shell カタログは対話用 UI 専用で、エクスポートされたトランスクリプトでは
 * これらの文字列は英語にフォールバックする。読者全員に 3 つ目の完全な UI 辞書を
 * ダウンロードさせないためである。
 *
 * 【補足】このファイルの役割: vite.lib.config.ts の TRANSCRIPT_STUBS が i18n-ru-part3.ts をこの空スタブに差し替える。
 * client/i18n-ru.ts は RU_PART3 をスプレッド（`...RU_PART3`）で RU 辞書へ合成するので、空オブジェクトなら
 * 該当キーが存在せず、i18n の翻訳関数は英語の既定文字列を使う。
 * export 名と形（オブジェクト）を本体と揃える必要がある点は client/i18n.test.ts で検証されている。
 */
export const RU_PART3 = {};
