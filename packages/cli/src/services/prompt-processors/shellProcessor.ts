/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムコマンド本文中の `!{コマンド}` を実際にシェルで実行して
// その出力に置き換え、さらに `{{args}}`（と !{...} 内の `$ARGUMENTS`）をユーザー引数で置換する
// プロンプトプロセッサ。シェル実行前に権限チェック（許可リスト・拒否ルール・承認モード）を行い、
// ユーザー確認が必要なら ConfirmationRequiredError を投げて UI に確認ダイアログを出させる。
// 組み立て元: packages/cli/src/services/command-factory.ts（本文に !{ または {{args}} があれば push）。
// ConfirmationRequiredError は同ファイルの action() で catch され、'confirm_shell_commands' 結果に変換される。
// ユーザーが承認すると sessionShellAllowlist に追加されて再実行され、今度はチェックを通過する。

import {
  ApprovalMode,
  checkCommandPermissions,
  escapeShellArg,
  getShellConfiguration,
  isSignalTermination,
  flatMapTextParts,
  checkArgumentSafety,
} from '@qwen-code/qwen-code-core';

import { executeRuntimeShell } from '@qwen-code/qwen-code-core/sandbox/runtime-shell.js';

import type { CommandContext } from '../../ui/commands/types.js';
import type { IPromptProcessor, PromptPipelineContent } from './types.js';
import {
  SHELL_INJECTION_TRIGGER,
  SHORTHAND_ARGS_PLACEHOLDER,
} from './types.js';
import { extractInjections, type Injection } from './injectionParser.js';
import { themeManager } from '../../ui/themes/theme-manager.js';
import { isInjectedFilePart } from './injected-file-parts.js';

// 【補足】ユーザー確認が必要なシェルコマンドがあったことを呼び出し元へ伝えるための専用例外。
// `public commandsToConfirm` はパラメータプロパティ（引数と同名の public フィールドを自動定義）。
// this.name を設定するのは、ログやスタックトレースでクラス名を判別できるようにするため。
export class ConfirmationRequiredError extends Error {
  constructor(
    message: string,
    public commandsToConfirm: string[],
  ) {
    super(message);
    this.name = 'ConfirmationRequiredError';
  }
}

/**
 * Represents a single detected shell injection site in the prompt,
 * after resolution of arguments. Extends the base Injection interface.
 *
 * 日本語
 * プロンプト内で検出されたシェル注入箇所 1 つを、引数解決後の状態で表す。
 * 基本の Injection インターフェースを拡張したもの。
 */
interface ResolvedShellInjection extends Injection {
  /** The command after {{args}} has been escaped and substituted. （{{args}} をエスケープして置換した後のコマンド。空コマンドなら undefined。） */
  resolvedCommand?: string;
}

/**
 * Handles prompt interpolation, including shell command execution (`!{...}`)
 * and context-aware argument injection (`{{args}}`).
 *
 * This processor ensures that:
 * 1. `{{args}}` outside `!{...}` are replaced with raw input.
 * 2. `{{args}}` inside `!{...}` are replaced with shell-escaped input.
 * 3. Shell commands are executed securely after argument substitution.
 * 4. Parsing correctly handles nested braces.
 *
 * 日本語
 * プロンプトの補間処理を担う。シェルコマンドの実行（`!{...}`）と、文脈に応じた引数注入（`{{args}}`）を含む。
 *
 * このプロセッサは次を保証する:
 * 1. `!{...}` の外の `{{args}}` は生の入力で置換される。
 * 2. `!{...}` の中の `{{args}}` はシェルエスケープ済みの入力で置換される。
 * 3. シェルコマンドは引数置換の後に安全に実行される。
 * 4. 入れ子の波括弧も正しく解析される。
 */
export class ShellProcessor implements IPromptProcessor {
  constructor(private readonly commandName: string) {}

  async process(
    prompt: PromptPipelineContent,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    // 【補足】@{...} で注入されたファイル内容のパーツ（isInjectedFilePart が true）は一切加工せずに通す。
    // ファイル本文に `!{rm -rf ~}` のような文字列があっても実行されないようにするための防御。
    const output: PromptPipelineContent = [];
    for (const part of prompt) {
      if (isInjectedFilePart(part)) {
        output.push(part);
      } else {
        output.push(
          ...(await flatMapTextParts([part], (text) =>
            this.processString(text, context),
          )),
        );
      }
    }
    return output;
  }

  private async processString(
    prompt: string,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    const userArgsRaw = context.invocation?.args || '';

    // 【補足】!{ を含まないテキストなら、{{args}} を生の引数に置換するだけで終わる。
    // replaceAll の第 2 引数を関数 `() => userArgsRaw` にしているのは、文字列を直接渡すと
    // 引数中の `$&` や `$1` などが置換パターンとして解釈されてしまうのを避けるため。
    if (!prompt.includes(SHELL_INJECTION_TRIGGER)) {
      return [
        {
          text: prompt.replaceAll(
            SHORTHAND_ARGS_PLACEHOLDER,
            () => userArgsRaw,
          ),
        },
      ];
    }

    // 【補足】シェル実行を含む場合は権限チェックに Config が必須。無ければ安全側に倒して例外で中止する。
    const config = context.services.config;
    if (!config) {
      throw new Error(
        `Security configuration not loaded. Cannot verify shell command permissions for '${this.commandName}'. Aborting.`,
      );
    }
    const { sessionShellAllowlist } = context.session;

    const injections = extractInjections(
      prompt,
      SHELL_INJECTION_TRIGGER,
      this.commandName,
    );

    // If extractInjections found no closed blocks (and didn't throw), treat as raw.
    // extractInjections が閉じたブロックを 1 つも見つけなかった（かつ例外も投げなかった）場合は、生のテキストとして扱う。
    if (injections.length === 0) {
      return [
        {
          text: prompt.replaceAll(
            SHORTHAND_ARGS_PLACEHOLDER,
            () => userArgsRaw,
          ),
        },
      ];
    }

    const { shell } = getShellConfiguration();
    const userArgsEscaped = escapeShellArg(userArgsRaw, shell);

    // Check safety of the value that will be used for $ARGUMENTS (after removing outer quotes)
    // $ARGUMENTS に使う値（外側の引用符を外した後）の安全性を確認する。
    // 【補足】{{args}} は常にエスケープ済みの値で置換するが、$ARGUMENTS は原則として引用符を外した生の値を使う。
    // ただし checkArgumentSafety（packages/core/src/utils/shell-utils.ts）が $(...) やバッククォートなどの
    // 危険なパターンを検出した場合は、エスケープ済みの値にフォールバックしてコマンドインジェクションを防ぐ。
    let userArgsForArgumentsPlaceholder = userArgsRaw.replace(
      /^'([\s\S]*?)'$/,
      '$1',
    );
    const argumentSafety = checkArgumentSafety(userArgsForArgumentsPlaceholder);
    if (!argumentSafety.isSafe) {
      userArgsForArgumentsPlaceholder = userArgsEscaped;
    }

    const resolvedInjections: ResolvedShellInjection[] = injections.map(
      (injection) => {
        const command = injection.content;

        if (command === '') {
          return { ...injection, resolvedCommand: undefined };
        }

        // Expand only template tokens; inserted arguments stay literal.
        // テンプレートのトークンだけを展開する。挿入した引数自体はリテラルのまま残る。
        // 【補足】1 回の replace で両方のトークンを同時に置換するので、引数の中に `{{args}}` が含まれていても
        // 再展開されない（二重置換を防ぐ）。
        const resolvedCommand = command.replace(
          /\{\{args\}\}|\$ARGUMENTS/g,
          (placeholder) =>
            placeholder === SHORTHAND_ARGS_PLACEHOLDER
              ? userArgsEscaped
              : userArgsForArgumentsPlaceholder,
        );
        return { ...injection, resolvedCommand };
      },
    );

    // 【補足】ここからが権限チェック。全コマンドを先にチェックし、実行は全件チェック後に行う
    // （途中のコマンドだけ実行してから確認待ちになる、という中途半端な状態を避けるため【推測】）。
    // checkCommandPermissions が allAllowed を返したコマンドは何もせず通過し、それ以外は次の優先順位で判定する:
    //   1. ハード拒否（拒否ルール等）→ 即座に例外で中止
    //   2. 設定（PermissionManager）で明示的に許可 → 確認不要
    //   3. YOLO モード（全自動承認）→ 確認不要
    //   4. それ以外 → 確認が必要なコマンドとして集める
    const commandsToConfirm = new Set<string>();
    for (const injection of resolvedInjections) {
      const command = injection.resolvedCommand;

      if (!command) continue;

      // Security check on the final, escaped command string.
      // 最終的な（エスケープ済みの）コマンド文字列に対してセキュリティチェックを行う。
      const { allAllowed, disallowedCommands, blockReason, isHardDenial } =
        await checkCommandPermissions(command, config, sessionShellAllowlist);

      // Determine if this command is explicitly auto-approved via PermissionManager
      // このコマンドが PermissionManager によって明示的に自動承認されているかを判定する。
      // 【補足】getPermissionManager?.() の `?.()` は「メソッドが存在する場合だけ呼ぶ」オプショナル呼び出し。
      const pm = config.getPermissionManager?.();
      const isAllowedBySettings = pm
        ? (await pm.isCommandAllowed(command)) === 'allow'
        : false;

      if (!allAllowed) {
        if (isHardDenial) {
          throw new Error(
            `${this.commandName} cannot be run. Blocked command: "${command}". Reason: ${blockReason || 'Blocked by configuration.'}`,
          );
        }

        // If the command is allowed by settings, skip confirmation.
        // 設定で許可されているコマンドなら確認を省略する。
        if (isAllowedBySettings) {
          continue;
        }

        // If not a hard denial, respect YOLO mode and auto-approve.
        // ハード拒否でなければ、YOLO モードを尊重して自動承認する。
        if (config.getApprovalMode() === ApprovalMode.YOLO) {
          continue;
        }

        disallowedCommands.forEach((uc) => commandsToConfirm.add(uc));
      }
    }

    // Handle confirmation requirements.
    // 確認が必要なコマンドがあれば処理する。
    if (commandsToConfirm.size > 0) {
      throw new ConfirmationRequiredError(
        'Shell command confirmation required',
        Array.from(commandsToConfirm),
      );
    }

    let processedPrompt = '';
    let lastIndex = 0;

    for (const injection of resolvedInjections) {
      // Append the text segment BEFORE the injection, substituting {{args}} with RAW input.
      // 注入箇所の「前」のテキスト部分を追加する。その中の {{args}} は生の入力で置換する。
      const segment = prompt.substring(lastIndex, injection.startIndex);
      processedPrompt += segment.replaceAll(
        SHORTHAND_ARGS_PLACEHOLDER,
        () => userArgsRaw,
      );

      // Execute the resolved command (which already has ESCAPED input).
      // 解決済みのコマンド（入力はエスケープ済み）を実行する。
      // 【補足】executeRuntimeShell（packages/core/src/sandbox/runtime-shell.ts）はサンドボックス設定を考慮して
      // シェルを起動する。PTY 出力の既定の前景色/背景色を現在のテーマに合わせて渡している。
      // 出力コールバックは空関数、AbortSignal も中断されない新規のものなので、コマンドは完了まで待たれる。
      if (injection.resolvedCommand) {
        const activeTheme = themeManager.getActiveTheme();
        const shellExecutionConfig = {
          ...config.getShellExecutionConfig(),
          defaultFg: activeTheme.colors.Foreground,
          defaultBg: activeTheme.colors.Background,
        };
        const { result } = await executeRuntimeShell(
          config,
          injection.resolvedCommand,
          config.getTargetDir(),
          () => {},
          new AbortController().signal,
          config.getShouldUseNodePtyShell(),
          shellExecutionConfig,
        );

        const executionResult = await result;

        // Handle Spawn Errors
        // プロセス起動（spawn）のエラーを処理する。
        if (executionResult.error && !executionResult.aborted) {
          throw new Error(
            `Failed to start shell command in '${this.commandName}': ${executionResult.error.message}. Command: ${injection.resolvedCommand}`,
          );
        }

        // Append the output, making stderr explicit for the model.
        // 出力を追加し、モデルに対して stderr を明示する。
        // 【注意: 実装との差異】この箇所では output をそのまま連結しているだけで、stderr を区別する
        // ラベル付けなどはしていない（stdout/stderr の合成は実行側の出力に依存する）【推測】。
        processedPrompt += executionResult.output;

        // Append a status message if the command did not succeed.
        // コマンドが成功しなかった場合はステータスメッセージを追加する。
        // 【補足】中断・非ゼロ終了コード・シグナル終了のいずれかを、モデルが読める形でプロンプトに追記する。
        if (executionResult.aborted) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' aborted]`;
        } else if (
          executionResult.exitCode !== 0 &&
          executionResult.exitCode !== null
        ) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' exited with code ${executionResult.exitCode}]`;
        } else if (isSignalTermination(executionResult.signal)) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' terminated by signal ${executionResult.signal}]`;
        }
      }

      lastIndex = injection.endIndex;
    }

    // Append the remaining text AFTER the last injection, substituting {{args}} with RAW input.
    // 最後の注入箇所の「後」に残ったテキストを追加する。その中の {{args}} は生の入力で置換する。
    const finalSegment = prompt.substring(lastIndex);
    processedPrompt += finalSegment.replaceAll(
      SHORTHAND_ARGS_PLACEHOLDER,
      () => userArgsRaw,
    );

    return [{ text: processedPrompt }];
  }
}
