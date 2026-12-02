/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/init` の定義。
// プロジェクト直下にコンテキストファイル（既定は QWEN.md。名前は getCurrentMemoryFilename() で決まる）を
// 空で作成し、その中身を LLM に生成させるプロンプトを送信する（type: 'submit_prompt'）。
// - 既存ファイルに内容がある場合は 'confirm_action' を返して上書き確認ダイアログを出し、
//   承認されると packages/cli/src/ui/hooks/slashCommandProcessor.ts が overwriteConfirmed=true で再実行する。
// - コマンド自体はファイルを書かず、実際の内容は LLM がツール（write_file 等）で書き込む。
// - 登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { getCurrentMemoryFilename } from '@qwen-code/qwen-code-core';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const initCommand: SlashCommand = {
  name: 'init',
  get description() {
    return t('Analyzes the project and creates a tailored QWEN.md file.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    _args: string,
  ): Promise<SlashCommandActionReturn> => {
    if (!context.services.config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }
    const targetDir = context.services.config.getTargetDir();
    const contextFileName = getCurrentMemoryFilename();
    const contextFilePath = path.join(targetDir, contextFileName);

    try {
      if (fs.existsSync(contextFilePath)) {
        // If file exists but is empty (or whitespace), continue to initialize
        // ファイルが存在しても空（または空白のみ）なら、そのまま初期化を続ける。
        let existing = '';
        try {
          existing = fs.readFileSync(contextFilePath, 'utf8');
        } catch {
          // If we fail to read, conservatively proceed to (re)create the file
          // 読み込みに失敗した場合は、安全側に倒してファイルを（再）作成する処理へ進む。
        }
        if (existing && existing.trim().length > 0) {
          // File exists and has content - ask for confirmation to overwrite
          // ファイルが存在し内容もある場合は、上書きしてよいかユーザーに確認する。
          if (!context.overwriteConfirmed) {
            // 【補足】ink と react は動的 import（import()）で必要時にだけ読み込む。
            // 非対話モード等で UI ライブラリを読み込むコストを避けるため【推測】。
            // Promise.all で 2 つの import を並行に待ち、分割代入で Text と React（default export）を取り出す。
            const [{ Text }, { default: React }] = await Promise.all([
              import('ink'),
              import('react'),
            ]);
            return {
              type: 'confirm_action',
              prompt: React.createElement(
                Text,
                null,
                `A ${contextFileName} file already exists in this directory. Do you want to regenerate it?`,
              ),
              originalInvocation: {
                raw: context.invocation?.raw || '/init',
              },
            };
          }
          // User confirmed overwrite, continue with regeneration
          // ユーザーが上書きを承認したので、再生成を続行する。
        }
      }

      // Ensure an empty context file exists before prompting the model to populate it
      // モデルに中身を書かせる前に、空のコンテキストファイルが存在する状態にしておく。
      // 【補足】既存内容はここで空に上書きされる（確認済みの場合のみここに到達する）。
      try {
        fs.writeFileSync(contextFilePath, '', 'utf8');
        context.ui.addItem(
          {
            type: 'info',
            text: `Empty ${contextFileName} created. Now analyzing the project to populate it.`,
          },
          Date.now(),
        );
      } catch (err) {
        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to create ${contextFileName}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content: `Unexpected error preparing ${contextFileName}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // 【補足】'submit_prompt' を返すと、content がユーザー発話として LLM に送信される。
    // プロンプトは「探索 → 重要ファイルを最大 10 個読む → プロジェクト種別判定 → QWEN.md を書く」という
    // 手順をモデルに指示している（文字列自体は実行時の値なので変更しない）。
    return {
      type: 'submit_prompt',
      content: `
You are Qwen Code, an interactive CLI agent. Analyze the current directory and generate a comprehensive ${contextFileName} file to be used as instructional context for future interactions.

**Analysis Process:**

1.  **Initial Exploration:**
    *   Start by listing the files and directories to get a high-level overview of the structure.
    *   Read the README file (e.g., \`README.md\`, \`README.txt\`) if it exists. This is often the best place to start.

2.  **Iterative Deep Dive (up to 10 files):**
    *   Based on your initial findings, select a few files that seem most important (e.g., configuration files, main source files, documentation).
    *   Read them. As you learn more, refine your understanding and decide which files to read next. You don't need to decide all 10 files at once. Let your discoveries guide your exploration.

3.  **Identify Project Type:**
    *   **Code Project:** Look for clues like \`package.json\`, \`requirements.txt\`, \`pom.xml\`, \`go.mod\`, \`Cargo.toml\`, \`build.gradle\`, or a \`src\` directory. If you find them, this is likely a software project.
    *   **Non-Code Project:** If you don't find code-related files, this might be a directory for documentation, research papers, notes, or something else.

**${contextFileName} Content Generation:**

**For a Code Project:**

*   **Project Overview:** Write a clear and concise summary of the project's purpose, main technologies, and architecture.
*   **Building and Running:** Document the key commands for building, running, and testing the project. Infer these from the files you've read (e.g., \`scripts\` in \`package.json\`, \`Makefile\`, etc.). If you can't find explicit commands, provide a placeholder with a TODO.
*   **Development Conventions:** Describe any coding styles, testing practices, or contribution guidelines you can infer from the codebase.

**For a Non-Code Project:**

*   **Directory Overview:** Describe the purpose and contents of the directory. What is it for? What kind of information does it hold?
*   **Key Files:** List the most important files and briefly explain what they contain.
*   **Usage:** Explain how the contents of this directory are intended to be used.

**Final Output:**

Write the complete content to the \`${contextFileName}\` file. The output must be well-formatted Markdown.
`,
    };
  },
};
