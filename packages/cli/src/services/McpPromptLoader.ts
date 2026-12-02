/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーが公開する「プロンプト（prompts）」を
// `/<プロンプト名>` のスラッシュコマンドとして使えるようにするローダー。
// - プロンプト一覧は core の getMCPServerPrompts()（MCP 接続時に発見・登録済みのもの）から取得する。
// - 実行時は引数を解析して prompt.invoke() で MCP サーバーに問い合わせ、返ってきた最初のテキストメッセージを
//   `submit_prompt` として LLM に送る。
// - `/<名前> help` サブコマンドで引数一覧を表示し、Tab 補完（completion）で `--引数名="` を候補提示する。
// - 呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts / ui/opentui/slash-dispatch.ts /
//   nonInteractiveCliCommands.ts で CommandService.create() に渡される（ローダー配列の先頭）。
import type { Config } from '@qwen-code/qwen-code-core';
import {
  getErrorMessage,
  getMCPServerPrompts,
} from '@qwen-code/qwen-code-core';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import type { ICommandLoader } from './types.js';
import type { PromptArgument } from '@modelcontextprotocol/sdk/types.js';

// Shared by completion() and parseArgs() so the named-arg grammar stays in
// sync between tab-completion and execution. Declared without `/g`; callers
// create a stateful `/g` instance per use.
//
// 日本語
// completion() と parseArgs() で共有し、名前付き引数の文法を Tab 補完と実行の間で一致させる。
// `/g` フラグなしで宣言し、呼び出し側が使うたびに状態を持つ `/g` 付きインスタンスを生成する。
// 【補足】JS の /g 付き正規表現は lastIndex という内部状態を持ち、exec() のたびに進む。共有すると
// 呼び出し間で状態が混ざるため、`new RegExp(NAMED_ARG_REGEX.source, 'g')` で毎回作り直している。
// マッチ対象: `--key="value"`（\" エスケープ可、グループ 2）または `--key=value`（空白まで、グループ 3）。
const NAMED_ARG_REGEX = /--([^=]+)=(?:"((?:\\.|[^"\\])*)"|([^ ]+))/;

/**
 * Discovers and loads executable slash commands from prompts exposed by
 * Model-Context-Protocol (MCP) servers.
 *
 * 日本語
 * MCP（Model-Context-Protocol）サーバーが公開するプロンプトから、実行可能なスラッシュコマンドを
 * 探索して読み込む。
 */
export class McpPromptLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  /**
   * Loads all available prompts from all configured MCP servers and adapts
   * them into executable SlashCommand objects.
   *
   * 日本語
   * 設定済みのすべての MCP サーバーから利用可能なプロンプトを読み込み、実行可能な SlashCommand に変換する。
   * 【補足】async ではなく Promise.resolve() で同期的に結果を包んで返している（I/O が無いため）。
   * MCP サーバーへの通信は、コマンド実行時の prompt.invoke() でのみ発生する。
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).（中断シグナル。同期的なこのローダーでは未使用）
   * @returns A promise that resolves to an array of loaded SlashCommands.（読み込んだ SlashCommand 配列に解決される Promise）
   */
  loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    const promptCommands: SlashCommand[] = [];
    if (!this.config) {
      return Promise.resolve([]);
    }
    // 【補足】`for...in` はオブジェクトのキー（ここではサーバー名）を列挙する（Java の Map.keySet() 反復に相当）。
    const mcpServers = this.config.getMcpServers() || {};
    for (const serverName in mcpServers) {
      const prompts = getMCPServerPrompts(this.config, serverName) || [];
      for (const prompt of prompts) {
        const commandName = `${prompt.name}`;
        const description =
          prompt.description || `Invoke prompt ${prompt.name}`;
        const newPromptCommand: SlashCommand = {
          name: commandName,
          description,
          modelDescription: description,
          kind: CommandKind.MCP_PROMPT,
          source: 'mcp-prompt' as const,
          sourceLabel: `MCP: ${serverName}`,
          // 【補足】`/<プロンプト名> help` で、宣言された引数（名前・説明・必須か）を表示するサブコマンド。
          subCommands: [
            {
              name: 'help',
              description: 'Show help for this prompt',
              modelDescription: 'Show help for this prompt',
              kind: CommandKind.MCP_PROMPT,
              source: 'mcp-prompt' as const,
              action: async (): Promise<SlashCommandActionReturn> => {
                if (!prompt.arguments || prompt.arguments.length === 0) {
                  return {
                    type: 'message',
                    messageType: 'info',
                    content: `Prompt "${prompt.name}" has no declared arguments. Any text you provide will be forwarded as-is (e.g., /${prompt.name} some text sends { input: "some text" }).`,
                  };
                }

                let helpMessage = `Arguments for "${prompt.name}":\n\n`;
                if (prompt.arguments && prompt.arguments.length > 0) {
                  helpMessage += `You can provide arguments by name (e.g., --argName="value") or by position.\n\n`;
                  helpMessage += `e.g., ${prompt.name} ${prompt.arguments?.map((_) => `"foo"`)} is equivalent to ${prompt.name} ${prompt.arguments?.map((arg) => `--${arg.name}="foo"`)}\n\n`;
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
          // 【補足】本体の実行処理。手順:
          // 1. 引数文字列を parseArgs() でプロンプト入力（Record）に変換（必須不足なら Error でエラー表示）。
          // 2. サーバー設定がまだ存在するか確認（設定変更でサーバーが外された場合に備える）。
          // 3. prompt.invoke() で MCP サーバーの prompts/get を呼び、最初のメッセージのテキストを取り出す。
          // 4. `submit_prompt` で LLM に送信する。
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
              const mcpServers = this.config.getMcpServers() || {};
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

              // 【補足】MCP の応答は複数メッセージを持ち得るが、ここでは先頭メッセージのテキストのみを使う。
              // また送信内容は JSON.stringify されるため、テキストは引用符付き・エスケープ済みの JSON 文字列になる。
              const firstMessage = result.messages?.[0];
              const content = firstMessage?.content;

              if (content?.type !== 'text') {
                return {
                  type: 'message',
                  messageType: 'error',
                  content:
                    'Received an empty or invalid prompt response from the server.',
                };
              }

              return {
                type: 'submit_prompt',
                content: JSON.stringify(content.text),
              };
            } catch (error) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Error: ${getErrorMessage(error)}`,
              };
            }
          },
          // 【補足】Tab 補完。まだ指定されていない引数を `--name="` の形で候補として返す。
          // partialArg は現在入力中の単語。必須引数を優先し、必須がすべて埋まれば Enter で実行できるようにする。
          completion: async (
            commandContext: CommandContext,
            partialArg: string,
          ) => {
            const invocation = commandContext.invocation;
            if (!prompt || !prompt.arguments || !invocation) {
              return [];
            }
            const indexOfFirstSpace = invocation.raw.indexOf(' ') + 1;
            // Parse named args directly for completion purposes. We can't
            // use parseArgs() here because it returns an Error when required
            // args are missing — which is the normal state during tab
            // completion (the user hasn't filled everything yet). We only
            // need to know which args have been provided so far (#7991).
            //
            // 日本語
            // 補完用に名前付き引数を直接解析する。parseArgs() は必須引数が足りないと Error を返すが、
            // Tab 補完中はそれが普通の状態（ユーザーはまだ全部を入力していない）なので、ここでは使えない。
            // 必要なのは、これまでにどの引数が指定されたかだけ（#7991）。
            const argsString =
              indexOfFirstSpace === 0
                ? ''
                : invocation.raw.substring(indexOfFirstSpace);
            const namedArgRegex = new RegExp(NAMED_ARG_REGEX.source, 'g');
            const providedArgNames = new Set<string>();
            let m: RegExpExecArray | null;
            while ((m = namedArgRegex.exec(argsString)) !== null) {
              providedArgNames.add(m[1]);
            }
            // Arguments can also be given by position. Count the tokens that
            // are neither named assignments nor `--`-prefixed partial flags,
            // then map them onto the still-unfilled args required-first,
            // mirroring parseArgs.
            //
            // 日本語
            // 引数は位置指定でも与えられる。名前付き代入でも `--` で始まる入力途中のフラグでもないトークンを数え、
            // parseArgs と同じく、まだ埋まっていない引数に必須のものから順に割り当てる。
            const positionalTokens =
              argsString
                .replace(namedArgRegex, ' ')
                .match(/(?:"(?:\\.|[^"\\])*"|[^ ]+)/g) || [];
            const positionalCount = positionalTokens.filter(
              (token) => !token.startsWith('--'),
            ).length;
            if (positionalCount > 0) {
              const unfilled = prompt.arguments
                .filter((arg) => !providedArgNames.has(arg.name))
                .sort((a, b) =>
                  a.required === b.required ? 0 : a.required ? -1 : 1,
                );
              for (let i = 0; i < positionalCount && i < unfilled.length; i++) {
                providedArgNames.add(unfilled[i].name);
              }
            }
            // Separate required and optional unused arguments so optional
            // params don't block Enter-to-execute (#7991).
            // 未使用の引数を必須と任意に分け、任意パラメータが Enter での実行を妨げないようにする（#7991）。
            const unusedRequired: string[] = [];
            const unusedOptional: string[] = [];
            for (const arg of prompt.arguments) {
              if (providedArgNames.has(arg.name)) continue;
              const flag = `--${arg.name}="`;
              if (arg.required) {
                unusedRequired.push(flag);
              } else {
                unusedOptional.push(flag);
              }
            }
            // With an empty partial, suggest only required args (or nothing
            // when all required are filled) so Enter executes (#7991). With a
            // non-empty partial, include optional args too so the user can
            // discover them mid-keystroke.
            //
            // 日本語
            // 入力途中の単語が空なら必須引数だけを提案し（必須がすべて埋まっていれば何も提案しない）、
            // Enter で実行できるようにする（#7991）。空でなければ任意引数も含め、入力しながら発見できるようにする。
            const unusedArguments =
              unusedRequired.length > 0
                ? partialArg.length > 0
                  ? [...unusedRequired, ...unusedOptional]
                  : unusedRequired
                : partialArg.length > 0
                  ? unusedOptional
                  : [];

            // 【補足】入力の末尾が `--name="値の途中` になっている（引用符が閉じていない）場合は、
            // 新しい引数ではなく閉じ引用符 `"` を補う候補を返す。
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
   * 日本語
   * プロンプト引数を表す `userArgs` 文字列（コマンド名より後ろのテキスト全体）を、`promptArgs` の形に
   * 合ったレコードに解析する。
   * 【補足】例: 引数 [a(必須), b(任意)] に対して `foo --b="x y"` → { a: "foo", b: "x y" }。
   * 必須引数が不足すれば例外を投げず Error オブジェクトを「戻り値として」返す（ユニオン型 `Record | Error`）。
   *
   * @param userArgs（ユーザーが入力した引数文字列）
   * @param promptArgs（MCP プロンプトが宣言する引数定義。未宣言なら undefined）
   * @returns A record of the parsed arguments（解析済み引数のレコード）
   * @visibleForTesting
   */
  parseArgs(
    userArgs: string,
    promptArgs: PromptArgument[] | undefined,
  ): Record<string, unknown> | Error {
    const argValues: { [key: string]: string } = {};
    const promptInputs: Record<string, unknown> = {};

    // arg parsing: --key="value" or --key=value
    // 引数の解析: --key="value" または --key=value
    const namedArgRegex = new RegExp(NAMED_ARG_REGEX.source, 'g');
    let match;
    let lastIndex = 0;
    const positionalParts: string[] = [];

    while ((match = namedArgRegex.exec(userArgs)) !== null) {
      const key = match[1];
      // Extract the quoted or unquoted argument and remove escape chars.
      // 引用符付き／なしの引数値を取り出し、エスケープ文字を取り除く。
      const value = (match[2] ?? match[3]).replace(/\\(.)/g, '$1');
      argValues[key] = value;
      // Capture text between matches as potential positional args
      // マッチとマッチの間のテキストを、位置引数の候補として取り込む
      if (match.index > lastIndex) {
        positionalParts.push(userArgs.substring(lastIndex, match.index));
      }
      lastIndex = namedArgRegex.lastIndex;
    }

    // Capture any remaining text after the last named arg
    // 最後の名前付き引数より後ろに残ったテキストを取り込む
    if (lastIndex < userArgs.length) {
      positionalParts.push(userArgs.substring(lastIndex));
    }

    const positionalArgsString = positionalParts.join('').trim();
    // extracts either quoted strings or non-quoted sequences of non-space characters.
    // 引用符で囲まれた文字列、または引用符なしの非空白文字の並びを取り出す。
    const positionalArgRegex = /(?:"((?:\\.|[^"\\])*)"|([^ ]+))/g;
    const positionalArgs: string[] = [];
    while ((match = positionalArgRegex.exec(positionalArgsString)) !== null) {
      // Extract the quoted or unquoted argument and remove escape chars.
      // 引用符付き／なしの引数値を取り出し、エスケープ文字を取り除く。
      positionalArgs.push((match[1] ?? match[2]).replace(/\\(.)/g, '$1'));
    }

    if (!promptArgs || promptArgs.length === 0) {
      Object.assign(promptInputs, argValues);
      // Forward positional text as a default "input" argument when the prompt
      // declares no arguments, matching Claude Code's behavior. This key is a
      // client-side convention, not part of the MCP spec. A user-provided
      // --input named arg takes precedence over positional text.
      //
      // 日本語
      // プロンプトが引数を宣言していない場合、Claude Code の挙動に合わせて位置指定のテキストを既定の
      // "input" 引数として転送する。このキーはクライアント側の慣習で、MCP 仕様の一部ではない。
      // ユーザーが --input を名前付きで指定した場合は、位置指定のテキストより優先される。
      const positionalInput = positionalArgs.join(' ');
      if (positionalInput && !Object.hasOwn(argValues, 'input')) {
        promptInputs['input'] = positionalInput;
      }
      return promptInputs;
    }
    // 【補足】宣言済みの引数名に一致する名前付き引数だけを採用する（未宣言の --xxx は捨てる）。
    // Object.hasOwn はプロトタイプ由来のプロパティを除いた「自身のキー」の存在確認。
    for (const arg of promptArgs) {
      if (Object.hasOwn(argValues, arg.name)) {
        promptInputs[arg.name] = argValues[arg.name];
      }
    }

    // Include all args not filled by named args — both required and optional —
    // so positional input maps to optional params too (#7314).
    // Sort required-first so positional args fill required params before
    // optional ones regardless of declaration order.
    //
    // 日本語
    // 名前付き引数で埋まらなかった引数を、必須・任意を問わずすべて含める。これにより位置指定の入力が
    // 任意パラメータにも割り当てられる（#7314）。宣言順に関係なく、位置引数が任意より先に必須パラメータを
    // 埋めるよう、必須を先頭に並べ替える。
    const unfilledArgs = promptArgs
      .filter((arg) => !Object.hasOwn(promptInputs, arg.name))
      .sort((a, b) => (a.required === b.required ? 0 : a.required ? -1 : 1));

    if (unfilledArgs.length === 1 && positionalArgs.length > 0) {
      // If we have only one unfilled arg, we don't require quotes we just
      // join all the given positional arguments together as if they were quoted.
      // 埋まっていない引数が 1 つだけなら引用符は不要とし、与えられた位置引数をすべて
      // 引用符で囲まれていたかのように空白で連結する。
      promptInputs[unfilledArgs[0].name] = positionalArgs.join(' ');
    } else if (positionalArgs.length > 0) {
      for (
        let i = 0;
        i < unfilledArgs.length && i < positionalArgs.length;
        i++
      ) {
        promptInputs[unfilledArgs[i].name] = positionalArgs[i];
      }
    }

    const missingRequired = promptArgs.filter(
      (arg) => arg.required && !Object.hasOwn(promptInputs, arg.name),
    );
    if (missingRequired.length > 0) {
      const missingArgNames = missingRequired
        .map((arg) => `--${arg.name}`)
        .join(', ');
      return new Error(`Missing required argument(s): ${missingArgNames}`);
    }

    return promptInputs;
  }
}
