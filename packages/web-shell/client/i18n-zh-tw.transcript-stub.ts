/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Exported HTML keeps one Chinese catalog. zh-TW falls back to English there.
// エクスポートされる HTML には中国語カタログを 1 つ（zh-CN）だけ含める。そのため zh-TW はそこでは英語にフォールバックする。
//
// 【補足】このファイルの役割:
// - 繁体字中国語（zh-TW）の翻訳カタログ i18n-zh-tw.ts の「空の身代わり（スタブ）」。
// - vite.lib.config.ts の TRANSCRIPT_STUBS で、`--mode transcript`（会話記録を単体 HTML として
//   書き出す読み取り専用ビルド）のときだけ './client/i18n-zh-tw.ts' がこのファイルに差し替えられる。
// - 通常ビルドでは使われず、i18n-catalogs.ts / i18n-catalogs.eager.ts は本物の i18n-zh-tw.ts を読み込む。
// - 目的: zh-CN とほぼ同量の巨大なカタログを 2 つ同梱すると HTML が肥大化するため、zh-TW 分を省く。
//   辞書が空なので、zh-TW のキーは見つからず英語の原文がそのまま表示される。
// - 本物と同じ名前 `ZH_TW` を export するのは、import 側（`import { ZH_TW } from './i18n-zh-tw.js'`）を
//   書き換えずにビルド時の差し替えだけで済ませるため（Java でいえば同じインターフェースの空実装を注入するイメージ）。
export const ZH_TW = {};
