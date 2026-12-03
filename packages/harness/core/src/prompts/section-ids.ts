/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: system prompt の section id のうち、外部からキャッシュ無効化される
// ものを定数として一元管理する。参照元は ./sections/ の descriptor 定義（id として）と、
// SystemPromptAssembler.clearCache() を呼ぶ側（メモリ更新処理など）。

/**
 * 会被 prompts 层之外显式失效的 section id。
 *
 * `SystemPromptAssembler.clearCache(sectionId)` 按 id 前缀失效，所以调用方必须
 * 和 descriptor 写完全一样的字符串。两边都用这里的常量，改名时调用处会编译
 * 报错——而不是静默地不再失效，留着一份错的 system prompt 直到会话结束。
 *
 * 日本語
 * prompts 層の外から明示的にキャッシュ無効化（invalidate）される section の id 一覧。
 *
 * `SystemPromptAssembler.clearCache(sectionId)` は id の前方一致で無効化するので、呼び出し側は
 * descriptor と一字一句同じ文字列を渡す必要がある。両者ともここの定数を使えば、改名時に
 * 呼び出し側がコンパイルエラーになる。そうでないと、無効化が黙って効かなくなり、
 * 誤った system prompt がセッション終了まで残り続けてしまう。
 *
 * 【補足】例: メモリファイルが更新されたとき、呼び出し側は
 * `assembler.clearCache(PROMPT_SECTION_ID.memoryAuto)` で 'memory.auto' 節だけを作り直させる。
 */
// 【補足】`as const` で値をリテラル型（'memory.auto'）として固定し、Object.freeze で実行時にも不変にする。
export const PROMPT_SECTION_ID = Object.freeze({
  memoryAuto: 'memory.auto',
} as const);

// 【補足】PROMPT_SECTION_ID の値の型をすべて集めたユニオン型（現状は 'memory.auto' のみ）。
// `(typeof X)[keyof typeof X]` は「オブジェクト X の全プロパティ値の型」を取り出す TypeScript の定番構文。
export type InvalidatablePromptSectionId =
  (typeof PROMPT_SECTION_ID)[keyof typeof PROMPT_SECTION_ID];
