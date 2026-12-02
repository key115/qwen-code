/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムコマンドのプロンプト処理パイプラインで共通に使う型と定数を定義する。
// 各プロセッサ（./argumentProcessor.ts、./atFileProcessor.ts、./shellProcessor.ts）が IPromptProcessor を実装し、
// packages/cli/src/services/command-factory.ts が配列に並べて順番に process() を呼ぶ。
// 定数の {{args}} / !{ / @{ は、コマンド定義の本文中で特別扱いされる記法。

import type { CommandContext } from '../../ui/commands/types.js';
import type { PartUnion } from '@google/genai';

/**
 * Defines the input/output type for prompt processors.
 *
 * 日本語
 * プロンプトプロセッサの入出力の型を定義する。
 * 【補足】PartUnion は @google/genai の型で「文字列 または Part オブジェクト（text / inlineData など）」の
 * ユニオン型。テキストだけでなく画像などのマルチモーダル部品も並べられる。
 */
export type PromptPipelineContent = PartUnion[];

/**
 * Defines the interface for a prompt processor, a module that can transform
 * a prompt string before it is sent to the model. Processors are chained
 * together to create a processing pipeline.
 *
 * 日本語
 * プロンプトプロセッサのインターフェースを定義する。プロンプトプロセッサは、
 * モデルに送る前のプロンプト文字列を変換するモジュールで、複数を連結して処理パイプラインを作る。
 * 【補足】Java のインターフェースと同様の役割。TypeScript では構造的型付けのため、
 * implements を書かなくても同じ形のメソッドを持てば代入可能。
 */
export interface IPromptProcessor {
  /**
   * Processes a prompt input (which may contain text and multi-modal parts),
   * applying a specific transformation as part of a pipeline.
   *
   * @param prompt The current state of the prompt string. This may have been
   *   modified by previous processors in the pipeline.
   * @param context The full command context, providing access to invocation
   *   details (like `context.invocation.raw` and `context.invocation.args`),
   *   application services, and UI handlers.
   * @returns A promise that resolves to the transformed prompt string, which
   *   will be passed to the next processor or, if it's the last one, sent to the model.
   *
   * 日本語
   * プロンプト入力（テキストとマルチモーダル部品を含みうる）を処理し、パイプラインの一段として
   * 特定の変換を適用する。
   * - prompt: 現時点のプロンプト。パイプライン内の前段プロセッサで変更済みの場合がある。
   * - context: コマンドの完全なコンテキスト。呼び出しの詳細（`context.invocation.raw` や
   *   `context.invocation.args` など）、アプリケーションのサービス、UI ハンドラにアクセスできる。
   * - 戻り値: 変換後のプロンプトに解決される Promise。次のプロセッサへ渡されるか、
   *   最後のプロセッサならモデルへ送られる。
   */
  process(
    prompt: PromptPipelineContent,
    context: CommandContext,
  ): Promise<PromptPipelineContent>;
}

/**
 * The placeholder string for shorthand argument injection in custom commands.
 * When used outside of !{...}, arguments are injected raw.
 * When used inside !{...}, arguments are shell-escaped.
 *
 * 日本語
 * カスタムコマンドで引数を簡易注入するためのプレースホルダ文字列。
 * !{...} の外で使うと引数がそのまま（生で）埋め込まれる。
 * !{...} の中で使うと引数はシェルエスケープされる（コマンドインジェクション対策）。
 */
export const SHORTHAND_ARGS_PLACEHOLDER = '{{args}}';

/**
 * The trigger string for shell command injection in custom commands.
 *
 * 日本語
 * カスタムコマンドでシェルコマンドの実行結果を注入するための開始記号。`!{コマンド}` の形で使う。
 */
export const SHELL_INJECTION_TRIGGER = '!{';

/**
 * The trigger string for at file injection in custom commands.
 *
 * 日本語
 * カスタムコマンドでファイル内容を注入するための開始記号。`@{パス}` の形で使う。
 */
export const AT_FILE_INJECTION_TRIGGER = '@{';
