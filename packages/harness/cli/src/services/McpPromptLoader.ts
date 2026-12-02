/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getErrorMessage,
  getMCPServerPrompts,
  MCP_TOOL_PREFIX,
  normalizeMcpSegment,
  type Config,
} from '@qwen-code/core';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from '../ui/commands/types.js';
import type { ICommandLoader } from './types.js';
import { MCP_PROMPT_MARKER } from '../utils/commands.js';
import type { PromptArgument } from '@modelcontextprotocol/client';

/**
 * Discovers and loads executable slash commands from prompts exposed by
 * Model-Context-Protocol (MCP) servers.
 */
// Model Context Protocol（MCP）サーバーが公開したプロンプトを探索し、
// 実行できるスラッシュコマンドとして読み込む。
export class McpPromptLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  /**
   * Loads all available prompts from all configured MCP servers and adapts
   * them into executable SlashCommand objects.
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).
   * @returns A promise that resolves to an array of loaded SlashCommands.
   */
  // 設定済みの全 MCP サーバーから利用可能なプロンプトを読み込み、
  // 実行できる SlashCommand オブジェクトに変換する。
  // 引数：_signal：中止用の AbortSignal。この同期ローダーでは使わない。
  // 戻り値：読み込み済みの SlashCommand の配列に解決する Promise。
  loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    const promptCommands: SlashCommand[] = [];
    if (!this.config) {
      return Promise.resolve([]);
    }
    const mcpServers = this.config.getMcpClientManager()?.getMcpServers() || {};
    for (const serverName in mcpServers) {
      const prompts = getMCPServerPrompts(this.config, serverName);
      for (const prompt of prompts) {
        // Use `originalName` for the human-friendly short label, sanitized for
        // slash safety. The internal slash identity
        // is `mcp__${normalizedServer}__${shortName}` (matching the MCP tool
        // naming convention: only the server segment is normalized so it can
        // never introduce a false `__` delimiter) so commands from different
        // servers never collide, while the user-facing name is
        // `${serverName}:${shortName} (MCP)`.
        // 短い表示名には `originalName` を使い、スラッシュコマンドに
        // 使えるよう整える。内部識別子は MCP ツールの
        // 命名規則に合わせて `mcp__${normalizedServer}__${shortName}` とする。
        // サーバー名の部分だけを正規化し、
        // 誤った `__` 区切りを生じさせない。異なるサーバーのコマンドは衝突せず、
        // 利用者には `${serverName}:${shortName} (MCP)` と
        // 表示する。
        const shortName = prompt.originalName.trim().replace(/\s+/g, '-');
        const fullName = `${MCP_TOOL_PREFIX}${normalizeMcpSegment(serverName)}__${shortName}`;
        const userFacingName = `${serverName}:${shortName} ${MCP_PROMPT_MARKER}`;
        const newPromptCommand: SlashCommand = {
          name: fullName,
          displayName: userFacingName,
          description: prompt.description || `Invoke prompt ${shortName}`,
          kind: CommandKind.MCP_PROMPT,
          mcpServerName: serverName,
          autoExecute: !prompt.arguments || prompt.arguments.length === 0,
          subCommands: [
            {
              name: 'help',
              description: 'Show help for this prompt',
              kind: CommandKind.MCP_PROMPT,
              mcpServerName: serverName,
              action: async (): Promise<SlashCommandActionReturn> => {
                if (!prompt.arguments || prompt.arguments.length === 0) {
                  return {
                    type: 'message',
                    messageType: 'info',
                    content: `Prompt "${shortName}" has no arguments.`,
                  };
                }

                let helpMessage = `Arguments for "${shortName}":\n\n`;
                if (prompt.arguments && prompt.arguments.length > 0) {
                  helpMessage += `You can provide arguments by name (e.g., --argName="value") or by position.\n\n`;
                  helpMessage += `e.g., ${shortName} ${prompt.arguments?.map((_) => `"foo"`)} is equivalent to ${shortName} ${prompt.arguments?.map((arg) => `--${arg.name}="foo"`)}\n\n`;
                }
                for (const arg of prompt.arguments) {
                  helpMessage += `  --${arg.name}\n`;
                  if (arg.description) {
                    helpMessage += `    ${arg.description}\n`;
                  }
                  helpMessage += `    (required: ${
                    arg.required ? 'yes' : 'no'
                  })\n\n`;
                }
                return {
                  type: 'message',
                  messageType: 'info',
                  content: helpMessage,
                };
              },
            },
          ],
          action: async (
            context: CommandContext,
            args: string,
          ): Promise<SlashCommandActionReturn> => {
            if (!this.config) {
              return {
                type: 'message',
                messageType: 'error',
                content: 'Config not loaded.',
              };
            }

            const promptInputs = this.parseArgs(args, prompt.arguments);
            if (promptInputs instanceof Error) {
              return {
                type: 'message',
                messageType: 'error',
                content: promptInputs.message,
              };
            }

            try {
              const mcpServers =
                this.config.getMcpClientManager()?.getMcpServers() || {};
              const mcpServerConfig = mcpServers[serverName];
              if (!mcpServerConfig) {
                return {
                  type: 'message',
                  messageType: 'error',
                  content: `MCP server config not found for '${serverName}'.`,
                };
              }
              const result = await prompt.invoke(promptInputs);

              if (result['error']) {
                return {
                  type: 'message',
                  messageType: 'error',
                  content: `Error invoking prompt: ${result['error']}`,
                };
              }

              const maybeContent = result.messages?.[0]?.content;
              if (maybeContent.type !== 'text') {
                return {
                  type: 'message',
                  messageType: 'error',
                  content:
                    'Received an empty or invalid prompt response from the server.',
                };
              }

              return {
                type: 'submit_prompt',
                content: JSON.stringify(maybeContent.text),
              };
            } catch (error) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Error: ${getErrorMessage(error)}`,
              };
            }
          },
          completion: async (
            commandContext: CommandContext,
            partialArg: string,
          ) => {
            const invocation = commandContext.invocation;
            if (!prompt || !prompt.arguments || !invocation) {
              return [];
            }
            // Use the already-parsed argument string rather than slicing
            // `invocation.raw`: the raw invocation is
            // `/server:prompt (MCP) …`, so slicing at the first space would
            // wrongly treat the `(MCP)` marker as a positional value.
            // `invocation.raw` を切り出さず、
            // 解析済みの引数文字列を使う。
            // 元の形式は `/server:prompt (MCP) …` なので、
            // 最初の空白で切ると `(MCP)` を位置引数と誤認する。
            let promptInputs = invocation.args
              ? this.parseArgs(invocation.args, prompt.arguments, true)
              : {};
            if (promptInputs instanceof Error) {
              promptInputs = {};
            }

            const providedArgNames = Object.keys(promptInputs);
            const unusedArguments =
              prompt.arguments
                .filter((arg) => {
                  // If this arguments is not in the prompt inputs
                  // add it to unusedArguments
                  // この引数がプロンプトの入力に含まれなければ
                  // unusedArguments に加える。
                  if (!providedArgNames.includes(arg.name)) {
                    return true;
                  }

                  // The parseArgs method assigns the value
                  // at the end of the prompt as a final value
                  // The argument should still be suggested
                  // Example /add --numberOne="34" --num
                  // numberTwo would be assigned a value of --num
                  // numberTwo should still be considered unused
                  // parseArgs はプロンプト末尾の
                  // 入力も値に割り当てるが、補完ではまだ引数を提案したい。
                  // 例：/add --numberOne
                  // ="34" --num では
                  // numberTwo に --num が割り当てられるが、
                  // numberTwo は未使用として扱う。
                  const argValue = promptInputs[arg.name];
                  return argValue === partialArg;
                })
                .map((argument) => `--${argument.name}="`) || [];

            const exactlyMatchingArgumentAtTheEnd = prompt.arguments
              .map((argument) => `--${argument.name}="`)
              .filter((flagArgument) => {
                const regex = new RegExp(`${flagArgument}[^"]*$`);
                return regex.test(invocation.raw);
              });

            if (exactlyMatchingArgumentAtTheEnd.length === 1) {
              if (exactlyMatchingArgumentAtTheEnd[0] === partialArg) {
                return [`${partialArg}"`];
              }
              if (partialArg.endsWith('"')) {
                return [partialArg];
              }
              return [`${partialArg}"`];
            }

            const matchingArguments = unusedArguments.filter((flagArgument) =>
              flagArgument.startsWith(partialArg),
            );

            return matchingArguments;
          },
        };
        promptCommands.push(newPromptCommand);
      }
    }
    return Promise.resolve(promptCommands);
  }

  /**
   * Parses the `userArgs` string representing the prompt arguments (all the text
   * after the command) into a record matching the shape of the `promptArgs`.
   *
   * @param userArgs
   * @param promptArgs
   * @returns A record of the parsed arguments
   * @visibleForTesting
   */
  // コマンドの後ろに続く引数文字列 `userArgs` を解析し、
  // `promptArgs` の構造に対応するレコードにする。
  // 戻り値：解析済み引数のレコード。
  parseArgs(
    userArgs: string,
    promptArgs: PromptArgument[] | undefined,
    allowMissingRequired = false,
  ): Record<string, unknown> | Error {
    const argValues: { [key: string]: string } = {};
    const promptInputs: Record<string, unknown> = {};

    // arg parsing: --key="value" or --key=value
    // 引数の形式は --key="value" または --key=value。
    const namedArgRegex = /--([^=]+)=(?:"((?:\\.|[^"\\])*)"|([^ ]+))/g;
    let match;
    let lastIndex = 0;
    const positionalParts: string[] = [];

    while ((match = namedArgRegex.exec(userArgs)) !== null) {
      const key = match[1];
      // Extract the quoted or unquoted argument and remove escape chars.
      // 引用符付きまたは引用符なしの引数を取り出し、エスケープ文字を除く。
      const value = (match[2] ?? match[3]).replace(/\\(.)/g, '$1');
      argValues[key] = value;
      // Capture text between matches as potential positional args
      // 一致箇所の間にあるテキストを位置引数の候補として集める。
      if (match.index > lastIndex) {
        positionalParts.push(userArgs.substring(lastIndex, match.index));
      }
      lastIndex = namedArgRegex.lastIndex;
    }

    // Capture any remaining text after the last named arg
    // 最後の名前付き引数より後に残ったテキストを集める。
    if (lastIndex < userArgs.length) {
      positionalParts.push(userArgs.substring(lastIndex));
    }

    const positionalArgsString = positionalParts.join('').trim();
    // extracts either quoted strings or non-quoted sequences of non-space characters.
    // 引用符で囲まれた文字列、または空白文字を含まない引用符なしの文字列を取り出す。
    const positionalArgRegex = /(?:"((?:\\.|[^"\\])*)"|([^ ]+))/g;
    const positionalArgs: string[] = [];
    while ((match = positionalArgRegex.exec(positionalArgsString)) !== null) {
      // Extract the quoted or unquoted argument and remove escape chars.
      // 引用符付きまたは引用符なしの引数を取り出し、エスケープ文字を除く。
      positionalArgs.push((match[1] ?? match[2]).replace(/\\(.)/g, '$1'));
    }

    if (!promptArgs) {
      return promptInputs;
    }
    for (const arg of promptArgs) {
      if (argValues[arg.name]) {
        promptInputs[arg.name] = argValues[arg.name];
      }
    }

    const unfilledArgs = promptArgs.filter(
      (arg) => !promptInputs[arg.name],
    );

    if (unfilledArgs.length === 1) {
      // If we have only one unfilled arg (required or optional), we don't
      // require quotes; join all positional text into it.
      // 必須・任意を問わず未設定の引数が 1 つだけなら、引用符を要求せず、
      // 位置引数のテキストをすべて結合して割り当てる。
      promptInputs[unfilledArgs[0].name] = positionalArgs.join(' ');
    } else {
      for (let i = 0; i < unfilledArgs.length; i++) {
        if (positionalArgs.length > i) {
          promptInputs[unfilledArgs[i].name] = positionalArgs[i];
        }
      }
      const missingArgs = promptArgs.filter(
        (arg) => arg.required && !promptInputs[arg.name],
      );
      if (missingArgs.length > 0 && !allowMissingRequired) {
        const missingArgNames = missingArgs
          .map((name) => `--${name.name}`)
          .join(', ');
        return new Error(`Missing required argument(s): ${missingArgNames}`);
      }
    }

    return promptInputs;
  }
}
