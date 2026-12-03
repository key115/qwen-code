/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stands in for `./messages` in the transcript build (`--mode transcript`).
 * The transcript renderer has no Live Voice surface, so its dictionary
 * carries none of those strings.
 *
 * 日本語
 * transcript ビルド（`--mode transcript`）で `./messages` の代わりに差し込まれるスタブ。
 * transcript レンダラーには Live Voice の画面が無いので、辞書にもその文言を一切含めない。
 * 【補足】差し替えは packages/web-shell/vite.lib.config.ts のエイリアス設定で行われる。
 * 空オブジェクトにすることでバンドルサイズを削減しつつ、import 側の型（名前）だけは満たす。
 */
export const LIVE_MESSAGES_EN = {};
export const LIVE_MESSAGES_ZH = {};
export const LIVE_MESSAGES_RU = {};
