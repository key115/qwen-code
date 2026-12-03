/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーが公開する「プロンプト」（MCP の prompts 機能。引数付きの定型プロンプト）を
// スラッシュコマンド化するローダー。例えば github サーバーの "review-pr" プロンプトは
// 内部名 `mcp__github__review-pr`、表示名 `github:review-pr (MCP)` のコマンドになる。
// 実行するとサーバーからプロンプト本文を取得し、それを submit_prompt としてモデルに送る。
// 主な呼び出し元: CommandService.create() に渡すローダーとして、src/ui/hooks/slashCommandProcessor.ts と
// src/nonInteractiveCliCommands.ts で生成される。引数の補完（completion）は対話 UI の入力補完から呼ばれる。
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
  // 【補足】接続済み MCP サーバーごとに、取得済みのプロンプト一覧（getMCPServerPrompts）を走査して SlashCommand を作る。
  // サーバーへの通信はここでは行わず、実際の呼び出しは action 実行時（prompt.invoke）に行う。
  // 引数の無いプロンプトは autoExecute: true（補完で選んだら即実行）、引数があれば入力待ちにする。
  // 各コマンドには引数の説明を表示する `help` サブコマンドが付く。
  // `for (const k in obj)` はオブジェクトのキーを列挙する構文（配列の要素を回す for...of とは別物）。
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
          // 【補足】コマンド実行時の処理: 引数を解析 → サーバー設定の存在確認 → prompt.invoke() で MCP サーバーに
          // プロンプトを要求 → 先頭メッセージがテキストならそれをモデルへの入力（submit_prompt）として返す。
          // 失敗はすべて例外にせず、エラーメッセージ（type: 'message'）として返す。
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

              // 【補足】messages が空だと maybeContent は undefined になり、次行の `.type` 参照で TypeError が発生する。
              // その場合は下の catch で "Error: ..." として返る（意図された "empty or invalid" のメッセージにはならない）。
              const maybeContent = result.messages?.[0]?.content;
              if (maybeContent.type !== 'text') {
                return {
                  type: 'message',
                  messageType: 'error',
                  content:
                    'Received an empty or invalid prompt response from the server.',
                };
              }

              // 【補足】テキストを JSON.stringify するため、モデルには引用符で囲まれエスケープされた文字列として渡る。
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
          // 【補足】入力補完。入力途中の引数（partialArg）に対して `--引数名="` 形式の候補を返す。
          //   - 末尾が `--name="...` の入力途中なら、閉じ引用符を補った候補を 1 つ返す
          //   - それ以外は、まだ指定されていない引数のうち partialArg で始まるものを返す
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
                  // parseArgs はプロンプト末尾の入力も最後の値として割り当てるが、
                  // その引数はまだ候補として提案すべき。
                  // 例: /add --numberOne="34" --num と入力した場合、
                  // numberTwo には --num が値として割り当てられるが、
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
  // 【補足】@visibleForTesting はテストのために公開している印（Java の Guava の同名アノテーションと同じ意図）。
  // 解析手順:
  //   1. 名前付き引数 `--key="value"` / `--key=value` を正規表現で抜き出す（\" などのエスケープを解除）
  //   2. 名前付き引数の間・後ろの残りテキストを位置引数として、引用符付きまたは空白区切りで分割する
  //   3. 名前付きで埋まらなかった引数が 1 つだけなら、位置引数を空白で結合してすべて割り当てる（引用符不要）
  //   4. 複数あれば位置引数を順に割り当て、必須引数が欠けていれば Error を返す（allowMissingRequired なら許容）
  // 例: promptArgs = [a, b] で "x --b=2" → { b: "2", a: "x" }
  // 戻り値が `Record | Error` のユニオン型なので、呼び出し側は `instanceof Error` で判定する（例外は投げない）。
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
