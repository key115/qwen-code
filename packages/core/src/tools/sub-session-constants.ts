/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブセッション（別セッションへ処理を委譲する機能）の入力サイズ上限を
// 定義する共有定数ファイル。core 側の packages/core/src/tools/create-sub-session.ts と、
// ACP ブリッジ側の packages/acp-bridge/src/bridgeOptions.ts / bridgeClient.ts などが同じ値を参照し、
// 各境界で独立に上限チェックを行う。値をここに一元化することで両者の上限がずれるのを防ぐ。

/**
 * Ceiling on delegated prompts; core and ACP independently enforce this
 * shared value at their boundaries.
 *
 * 日本語
 * 委譲されるプロンプトの文字数上限。core と ACP がそれぞれの境界で
 * この共有値を独立に適用する。
 * 【補足】`100_000` の `_` は数値区切り文字（Java 7 以降の数値リテラルと同じ）で、値は 100000。
 */
export const MAX_SUB_SESSION_PROMPT_CHARS = 100_000;

/** Ceiling on a delegated workspace path or ID. （委譲されるワークスペースのパスまたは ID の文字数上限） */
export const MAX_SUB_SESSION_WORKSPACE_CHARS = 4096;
