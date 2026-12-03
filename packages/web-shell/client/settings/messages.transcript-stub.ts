/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stands in for `./messages` in the transcript build (`--mode transcript`).
 * The transcript renderer has no settings panel, so its dictionary carries
 * none of those strings.
 *
 * 日本語
 * トランスクリプト用ビルド（`--mode transcript`）で `./messages` の代わりに使われる差し替えモジュール。
 * トランスクリプト表示には設定パネルが無いので、辞書にはそれらの文字列を一切含めない。
 *
 * 【補足】このファイルの役割: vite.lib.config.ts のエイリアス設定でビルド時に
 * settings/messages.ts と入れ替わる空実装。i18n.tsx 等の `...SETTINGS_MESSAGES_EN` は
 * 空オブジェクトを展開するだけになり、エクスポート HTML のサイズを削減できる。
 * export する名前を本物と揃えておかないと import が壊れるため、3 つとも空で定義している。
 */
export const SETTINGS_MESSAGES_EN = {};
export const SETTINGS_MESSAGES_ZH = {};
export const SETTINGS_MESSAGES_RU = {};
