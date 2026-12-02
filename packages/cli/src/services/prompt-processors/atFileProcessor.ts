/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムコマンド本文中の `@{パス}` を見つけ、ワークスペース内の
// ファイル（またはディレクトリ）の内容に置き換えるプロンプトプロセッサ。パイプラインの先頭で実行される。
// 組み立て元: packages/cli/src/services/command-factory.ts（本文に @{ を含むときに push）。
// 構文解析は ./injectionParser.ts、ファイル読み込みは packages/core/src/utils/pathReader.ts の
// readPathFromWorkspace()（.gitignore / Qwen の ignore 設定を尊重）に委ねる。
// 注入したパーツは ./injected-file-parts.ts で印を付け、後段の ShellProcessor がファイル本文中の
// {{args}} や !{...} を解釈しないようにする（ファイル経由のコマンド注入を防ぐ）。

import {
  flatMapTextParts,
  readPathFromWorkspace,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import type { CommandContext } from '../../ui/commands/types.js';
import { MessageType } from '../../ui/types.js';
import {
  AT_FILE_INJECTION_TRIGGER,
  type IPromptProcessor,
  type PromptPipelineContent,
} from './types.js';
import { extractInjections } from './injectionParser.js';
import { markInjectedFilePart } from './injected-file-parts.js';

const debugLogger = createDebugLogger('AT_FILE_PROCESSOR');

// 【補足】constructor(private readonly commandName?: string) は TypeScript の
// 「パラメータプロパティ」構文で、引数宣言と同時に同名のフィールドを定義・代入する
// （Java でフィールド宣言 + コンストラクタ内代入を書くのと同じ）。commandName はエラーメッセージ用。
export class AtFileProcessor implements IPromptProcessor {
  constructor(private readonly commandName?: string) {}

  async process(
    input: PromptPipelineContent,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    // 【補足】Config が無い（初期化前など）とワークスペースの解決ができないので、何もせずそのまま返す。
    const config = context.services.config;
    if (!config) {
      return input;
    }

    // 【補足】flatMapTextParts（packages/core/src/utils/partUtils.ts）は、テキストパーツだけに
    // コールバックを適用し、その結果（複数パーツの配列）で置き換える。画像など非テキストのパーツはそのまま残る。
    // 処理手順:
    //   1. テキストを @{...} の出現位置で分割する（extractInjections）。
    //   2. 前置きテキスト → ファイル内容パーツ → … → 残りのテキスト の順で output に積む。
    //   3. 読み込みに失敗したら UI にエラーを出し、元の `@{...}` 文字列をそのまま残す。
    return flatMapTextParts(input, async (text) => {
      if (!text.includes(AT_FILE_INJECTION_TRIGGER)) {
        return [{ text }];
      }

      const injections = extractInjections(
        text,
        AT_FILE_INJECTION_TRIGGER,
        this.commandName,
      );
      if (injections.length === 0) {
        return [{ text }];
      }

      const output: PromptPipelineContent = [];
      let lastIndex = 0;

      for (const injection of injections) {
        const prefix = text.substring(lastIndex, injection.startIndex);
        if (prefix) {
          output.push({ text: prefix });
        }

        const pathStr = injection.content;
        try {
          const fileContentParts = await readPathFromWorkspace(pathStr, config);
          // 【補足】0 件は「ignore 設定で除外された」ことを意味するので、エラーではなく INFO として通知する。
          if (fileContentParts.length === 0) {
            const uiMessage = `File '@{${pathStr}}' was ignored by .gitignore or configured Qwen ignore files and was not included in the prompt.`;
            context.ui.addItem(
              { type: MessageType.INFO, text: uiMessage },
              Date.now(),
            );
          }
          output.push(...fileContentParts.map(markInjectedFilePart));
        } catch (error) {
          // 【補足】catch した error の型は unknown なので、instanceof Error で型を絞り込んでから message を読む。
          const message =
            error instanceof Error ? error.message : String(error);
          const uiMessage = `Failed to inject content for '@{${pathStr}}': ${message}`;

          debugLogger.error(
            `[AtFileProcessor] ${uiMessage}. Leaving placeholder in prompt.`,
          );
          context.ui.addItem(
            { type: MessageType.ERROR, text: uiMessage },
            Date.now(),
          );

          const placeholder = text.substring(
            injection.startIndex,
            injection.endIndex,
          );
          output.push({ text: placeholder });
        }
        lastIndex = injection.endIndex;
      }

      const suffix = text.substring(lastIndex);
      if (suffix) {
        output.push({ text: suffix });
      }

      return output;
    });
  }
}
