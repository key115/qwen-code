/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stands in for `./messages` in the transcript build (`--mode transcript`).
 * The transcript renderer has no collaboration surface, so its dictionary
 * carries none of those strings.
 *
 * 日本語
 * トランスクリプト用ビルド（`--mode transcript`）で `./messages` の代わりに使われる差し替えモジュール。
 * トランスクリプト描画にはコラボレーション（エージェント協調）画面がないため、
 * その辞書にはそれらの文字列を一切含めない。
 *
 * 【補足】このファイルの役割: packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で
 * ./messages.ts をこのファイルへ置き換える。export 名を ./messages.ts と揃えて空オブジェクトにすることで、
 * import 側のコードを変えずにバンドルサイズだけを削減する。
 */
export const COLLAB_MESSAGES_EN = {};
export const COLLAB_MESSAGES_ZH = {};
export const COLLAB_MESSAGES_RU = {};
