/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムコマンド（.toml などで定義したスラッシュコマンド）の
// プロンプト処理パイプラインの最後段に置かれ、{{args}} を使わないコマンドで
// ユーザーが入力したコマンド全文をプロンプト末尾に付け足す。
// 組み立て元: packages/cli/src/services/command-factory.ts（{{args}} 不使用時のみ push される）。
// 関連: ./types.ts（IPromptProcessor）、./shellProcessor.ts（{{args}} 使用時の置換担当）。

import { appendToLastTextPart } from '@qwen-code/qwen-code-core';
import type { IPromptProcessor, PromptPipelineContent } from './types.js';
import type { CommandContext } from '../../ui/commands/types.js';

/**
 * Appends the user's full command invocation to the prompt if arguments are
 * provided, allowing the model to perform its own argument parsing.
 *
 * This processor is only used if the prompt does NOT contain {{args}}.
 *
 * 日本語
 * 引数が渡された場合に、ユーザーのコマンド呼び出し全文をプロンプトに付け足し、
 * 引数の解釈をモデル自身に任せる。
 *
 * このプロセッサはプロンプトに {{args}} が含まれない場合にのみ使われる。
 *
 * 【補足】例: `/review src/foo.ts --strict` と入力すると、引数部分だけでなく
 * `/review src/foo.ts --strict` という生の入力（invocation.raw）全体が末尾に追記される。
 * 引数が空なら何も足さずにそのまま返す。appendToLastTextPart（packages/core/src/utils/partUtils.ts）は
 * 元配列を変えず新しい配列を返す。
 */
export class DefaultArgumentProcessor implements IPromptProcessor {
  async process(
    prompt: PromptPipelineContent,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    if (context.invocation?.args) {
      return appendToLastTextPart(prompt, context.invocation.raw);
    }
    return prompt;
  }
}
