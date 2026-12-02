/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * This file contains helper functions for FileCommandLoader to create SlashCommand
 * objects from parsed command definitions (TOML or Markdown).
 *
 * 日本語
 * このファイルには、解析済みのコマンド定義（TOML または Markdown）から SlashCommand オブジェクトを
 * 生成するための、FileCommandLoader 用ヘルパー関数が含まれる。
 */

// 【補足】このファイルの役割: ファイルベースのコマンド定義 → 実行可能な SlashCommand への変換工場。
// - 呼び出し元: FileCommandLoader.ts の parseAndAdaptTomlFile() / parseAndAdaptMarkdownFile()。
// - コマンド名はファイルの相対パスから決まる（例: git/commit.toml → "git:commit"）。
// - 実行時はプロンプトを「プロンプトプロセッサ（IPromptProcessor）」のパイプラインに通す:
//   @{path} のファイル内容注入（AtFileProcessor）→ {{args}} と !{cmd} のシェル注入（ShellProcessor）
//   → {{args}} 不使用時の生引数の付加（DefaultArgumentProcessor）。各プロセッサは services/prompt-processors/ にある。

import path from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { t } from '../i18n/index.js';
import type {
  CommandContext,
  CommandSource,
  SlashCommand,
  SlashCommandActionReturn,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { DefaultArgumentProcessor } from './prompt-processors/argumentProcessor.js';
import type {
  IPromptProcessor,
  PromptPipelineContent,
} from './prompt-processors/types.js';
import {
  SHORTHAND_ARGS_PLACEHOLDER,
  SHELL_INJECTION_TRIGGER,
  AT_FILE_INJECTION_TRIGGER,
} from './prompt-processors/types.js';
import {
  ConfirmationRequiredError,
  ShellProcessor,
} from './prompt-processors/shellProcessor.js';
import { AtFileProcessor } from './prompt-processors/atFileProcessor.js';
import { extensionOwnerLabel } from './commandMetadata.js';

// 【補足】TOML / Markdown のどちらから来ても共通のコマンド定義。prompt 以外は任意項目。
export interface CommandDefinition {
  prompt: string;
  description?: string;
  argumentHint?: string;
  whenToUse?: string;
  disableModelInvocation?: boolean;
}

const debugLogger = createDebugLogger('COMMAND_FACTORY');

/**
 * Creates a SlashCommand from a parsed command definition.
 * This function is used by both TOML and Markdown command loaders.
 *
 * 日本語
 * 解析済みのコマンド定義から SlashCommand を生成する。
 * TOML と Markdown の両方のコマンドローダーから使われる。
 * 【注意: 実装との差異】extensionName はコマンド名の接頭辞には使われず、説明文の `[拡張名]` 接頭辞と
 * source / sourceLabel の判定に使われる（名前の `拡張名.` 接頭辞は CommandService が衝突時のみ付ける）。
 *
 * @param filePath The absolute path to the command file（コマンドファイルの絶対パス）
 * @param baseDir The root command directory for name calculation（コマンド名計算の基準ディレクトリ）
 * @param definition The parsed command definition (prompt and optional description)（解析済みのコマンド定義（プロンプトと任意の説明））
 * @param extensionName Optional extension name to prefix commands with（コマンドに付ける拡張機能名（任意））
 * @param fileExtension The file extension (e.g., '.toml' or '.md')（ファイル拡張子（例: '.toml' や '.md'））
 * @returns A SlashCommand object（SlashCommand オブジェクト）
 */
export function createSlashCommandFromDefinition(
  filePath: string,
  baseDir: string,
  definition: CommandDefinition,
  extensionName: string | undefined,
  fileExtension: string,
): SlashCommand {
  // 【補足】baseDir からの相対パスから拡張子を除き、パス区切りを ':' に置き換えてコマンド名にする。
  // 例: baseDir=~/.qwen/commands, filePath=~/.qwen/commands/git/commit.toml → "git:commit"
  const relativePathWithExt = path.relative(baseDir, filePath);
  const relativePath = relativePathWithExt.substring(
    0,
    relativePathWithExt.length - fileExtension.length,
  );
  const baseCommandName = relativePath
    .split(path.sep)
    // Sanitize each path segment to prevent ambiguity. Since ':' is our
    // namespace separator, we replace any literal colons in filenames
    // with underscores to avoid naming conflicts.
    // 曖昧さを防ぐため、パスの各セグメントを無害化する。':' は名前空間の区切り文字なので、
    // ファイル名に含まれるコロンはアンダースコアに置き換えて名前の衝突を避ける。
    .map((segment) => segment.replaceAll(':', '_'))
    .join(':');

  // Add extension name tag for extension commands
  // 拡張機能のコマンドには拡張機能名のタグを付ける
  const defaultDescription = `Custom command from ${path.basename(filePath)}`;
  let description = definition.description || defaultDescription;
  if (extensionName) {
    description = `[${extensionName}] ${description}`;
  }

  // 【補足】プロンプト本文に含まれるトリガー文字列（{{args}} / !{ / @{）を見て、必要なプロセッサだけを
  // 順序付きで組み立てる。順序はセキュリティ上重要（下記 1〜3 のコメント参照）。
  const processors: IPromptProcessor[] = [];
  const usesArgs = definition.prompt.includes(SHORTHAND_ARGS_PLACEHOLDER);
  const usesShellInjection = definition.prompt.includes(
    SHELL_INJECTION_TRIGGER,
  );
  const usesAtFileInjection = definition.prompt.includes(
    AT_FILE_INJECTION_TRIGGER,
  );

  // 1. @-File Injection (Security First).
  // This runs first to ensure we're not executing shell commands that
  // could dynamically generate malicious @-paths.
  // 1. @ファイル注入（セキュリティ優先）。
  // シェルコマンドの出力が悪意ある @パスを動的に生成するのを防ぐため、これを最初に実行する。
  if (usesAtFileInjection) {
    processors.push(new AtFileProcessor(baseCommandName));
  }

  // 2. Argument and Shell Injection.
  // This runs after file content has been safely injected.
  // 2. 引数とシェルの注入。
  // ファイル内容が安全に注入された後に実行する。
  // 【補足】{{args}} の置換も ShellProcessor が担う（!{...} 内の {{args}} はシェルエスケープして埋め込まれる。prompt-processors/shellProcessor.ts 参照）。
  if (usesShellInjection || usesArgs) {
    processors.push(new ShellProcessor(baseCommandName));
  }

  // 3. Default Argument Handling.
  // Appends the raw invocation if no explicit {{args}} are used.
  // 3. 既定の引数処理。
  // 明示的な {{args}} が使われていない場合、呼び出し文字列をそのまま末尾に付け加える。
  if (!usesArgs) {
    processors.push(new DefaultArgumentProcessor());
  }

  return {
    name: baseCommandName,
    description,
    modelDescription: description,
    kind: CommandKind.FILE,
    extensionName,
    source: (extensionName
      ? 'plugin-command'
      : 'skill-dir-command') as CommandSource,
    // `extensionName` reaches the factory already resolved to
    // `displayName ?? name` by `FileCommandLoader.getCommandDirectories`, so
    // the id/display chain runs once per extension, not once per surface. The
    // label format still comes from the single home the skill surfaces use.
    //
    // 日本語
    // `extensionName` は FileCommandLoader.getCommandDirectories によって既に `displayName ?? name` に
    // 解決された状態でこのファクトリに届く。そのため ID／表示名の解決は表示箇所ごとではなく拡張機能ごとに
    // 1 回で済む。ラベルの書式は、スキル表示側も使う唯一の定義（commandMetadata.ts の extensionOwnerLabel）から取る。
    sourceLabel: extensionName
      ? extensionOwnerLabel({ name: extensionName })
      : t('Custom'),
    sourceDetail: extensionName ? 'extension' : 'custom',
    // 【補足】モデル（LLM）から呼べるかの判定:
    // - disable-model-invocation 指定があれば不可
    // - ユーザー／プロジェクトのコマンドは可
    // - 拡張機能のコマンドは description か whenToUse があるときだけ可（説明が無いとモデルが用途を判断できないため【推測】）
    modelInvocable: definition.disableModelInvocation
      ? false
      : !extensionName || !!(definition.description || definition.whenToUse),
    argumentHint: definition.argumentHint,
    whenToUse: definition.whenToUse,
    // 【補足】実行時処理: プロンプトをプロセッサに順に通し、結果を `submit_prompt` として返す。
    // ShellProcessor が未承認のシェルコマンドを見つけると ConfirmationRequiredError を投げるので、
    // それを `confirm_shell_commands` に変換して UI に確認ダイアログを出させる（承認後に再実行される）。
    action: async (
      context: CommandContext,
      _args: string,
    ): Promise<SlashCommandActionReturn> => {
      if (!context.invocation) {
        debugLogger.error(
          `[FileCommandLoader] Critical error: Command '${baseCommandName}' was executed without invocation context.`,
        );
        return {
          type: 'submit_prompt',
          content: [{ text: definition.prompt }], // Fallback to unprocessed prompt （未処理のプロンプトにフォールバック）
        };
      }

      try {
        let processedContent: PromptPipelineContent = [
          { text: definition.prompt },
        ];
        for (const processor of processors) {
          processedContent = await processor.process(processedContent, context);
        }

        return {
          type: 'submit_prompt',
          content: processedContent,
        };
      } catch (e) {
        // Check if it's our specific error type
        // 自前の特定のエラー型かどうかを確認する
        if (e instanceof ConfirmationRequiredError) {
          // Halt and request confirmation from the UI layer.
          // 処理を止め、UI 層に確認を求める。
          return {
            type: 'confirm_shell_commands',
            commandsToConfirm: e.commandsToConfirm,
            originalInvocation: {
              raw: context.invocation.raw,
            },
          };
        }
        // Re-throw other errors to be handled by the global error handler.
        // その他のエラーは再スローし、グローバルなエラーハンドラーに処理させる。
        throw e;
      }
    },
  };
}
