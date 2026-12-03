/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非対話経路（`qwen -p "..."` のヘッドレス実行、SDK、ACP、デーモンのスレッドセッション等）で
// スラッシュコマンド（例: /compact, /my-skill）を解決・実行し、結果を「モデルに送るクエリ」か
// 「そのまま出力するテキスト」か「未知コマンドとしてモデルへ回す」かに分類して返す。
// 主な呼び出し元:
//   - src/thread-manager/thread-session/turn/sessionSlashCommands.ts（handleSlashCommand を各ターンで呼ぶ）
//   - src/sdkCommandCatalog.ts / src/thread-manager/thread-session/initialize/sessionInitFrame.ts（コマンド一覧の取得）
//   - src/acp/acpSessionHost.ts（ACP クライアントへのコマンド一覧通知）
// 対話モード（TUI）の同等処理は src/ui/hooks/slashCommandProcessor.ts にある（同名の handleSlashCommand だが別実装）。
import type { PartListUnion } from '@google/genai';
import { randomUUID } from 'node:crypto';
import { parseSlashCommand } from './utils/commands.js';
import { extractSlashCommandToken } from './utils/slashCommandToken.js';
import { findClosestCommand } from './utils/commandSuggestion.js';
import { CommandKind } from './ui/commands/types.js';
import type { CommandContext } from './ui/commands/types.js';
import {
  BRIDGE_SAFE_BUILTIN_COMMANDS,
  getBridgeCommandType,
  buildBridgeBlockedDecision,
} from './utils/bridgeCommandUtils.js';
import {
  FatalInputError,
  isAbortError,
  Logger,
  sessionStatsService,
  type Config,
  pickQueryOverrides,
} from '@qwen-code/core';
import { CommandService } from './services/CommandService.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import { SkillCommandLoader } from './services/SkillCommandLoader.js';
import { PluginCommandLoader } from './services/PluginCommandLoader.js';
import { WorkflowCommandLoader } from './services/WorkflowCommandLoader.js';
import { createNonInteractiveUI } from './ui/noninteractive/nonInteractiveUi.js';
import type { LoadedSettings } from './config/settings.js';
import type { SessionStatsState } from './ui/contexts/SessionContext.js';
import {
  waitForCommandCatalogReady,
  waitForSlashCommandReady,
} from './startup/startupModePolicy.js';

/**
 * Discriminated union for non-interactive slash command results.
 *
 * - `query`: The content should be sent to the model as a prompt.
 * - `direct_output`: The result should be printed directly without model
 *   inference (e.g. fork skills).
 * - `unknown_command_fallback`: The input looked like a command invocation but
 *   no command resolved. The caller sends the raw input to the model as a
 *   normal turn plus a model-only note describing what did not run, so the
 *   text is never silently dropped.
 */
// 非対話スラッシュコマンドの結果を表す判別可能な共用体。
// - `query`：内容をプロンプトとしてモデルに送る。
// - `direct_output`：モデル推論を行わず、結果を直接表示する（例：
// 別セッションで実行するスキル）。
// - `unknown_command_fallback`：入力はコマンドの
// 形式だが解決できなかった。呼び出し元は元の入力を通常の
// ターンとしてモデルに渡し、何が実行されなかったかをモデルだけに知らせる。
// 入力を無言で捨てない。
// 【補足】「判別可能な共用体（discriminated union）」は、共通の `type` フィールドの値で
// どの形かを判別できるユニオン型。`switch (result.type)` で分岐すると、各 case 内で TypeScript が
// 型を自動的に絞り込む（Java の sealed interface + パターンマッチに近い）。
export type NonInteractiveSlashResult =
  | {
      type: 'query';
      content: PartListUnion;
      allowedTools?: string[];
      model?: string;
      effort?: string;
      isMeta: boolean;
      commandInvocationId: string;
      skillActivation?: {
        skillName: string;
        activationSource: 'slash_command';
      };
    }
  | { type: 'direct_output'; resultText: string; isError?: boolean }
  | {
      type: 'unknown_command_fallback';
      commandName: string;
      suggestion?: string;
      availableCommandNames: string[];
      availableCommandCount: number;
    };

// 【補足】リモートのブリッジ経由（チャット連携など【推測】）でスラッシュコマンドを受け付けてよいか判定する。
//   - null: 既知のコマンドではない（通常の入力として扱う）
//   - { allow: true }: プロンプト型・ブリッジで安全な組み込みコマンド（clear, compact 等）・非組み込みコマンド
//   - { allow: false, message }: 端末 UI を必要とするコマンド（local-jsx）や安全でない組み込みコマンド
// 判定のためだけに CommandService を作るので、中断用の AbortSignal はダミー（new AbortController().signal）。
// 【補足】現時点でこの関数を呼び出すコードはリポジトリ内に見当たらない（エクスポートのみ）。
export async function getNonInteractiveBridgeSlashCommandDecision(
  rawQuery: string,
  config: Config,
): Promise<{ allow: true } | { allow: false; message: string } | null> {
  const commandService = await createNonInteractiveCommandService(
    config,
    new AbortController().signal,
  );
  const { commandToExecute, args } = parseSlashCommand(
    rawQuery,
    commandService.getCommands(),
  );
  if (!commandToExecute) {
    return null;
  }
  const bridgeCommandType = getBridgeCommandType(
    commandToExecute,
    args,
    rawQuery,
  );
  if (bridgeCommandType === 'prompt') {
    return { allow: true };
  }
  if (bridgeCommandType === 'local-jsx') {
    return buildBridgeBlockedDecision(commandToExecute.name);
  }
  if (bridgeCommandType === 'local') {
    return BRIDGE_SAFE_BUILTIN_COMMANDS.has(commandToExecute.name)
      ? { allow: true }
      : buildBridgeBlockedDecision(commandToExecute.name);
  }

  if (commandToExecute.kind !== CommandKind.BUILT_IN) {
    return { allow: true };
  }

  if (BRIDGE_SAFE_BUILTIN_COMMANDS.has(commandToExecute.name)) {
    return { allow: true };
  }

  return buildBridgeBlockedDecision(commandToExecute.name);
}

/**
 * Processes a slash command in a non-interactive environment.
 *
 * @returns A result for every recognised slash command, including commands
 *   that complete without output. Returns `undefined` only when the input is
 *   not a slash command or has no command token.
 * @throws {FatalInputError} if the command result is not supported in
 *   non-interactive mode.
 */
// 非対話環境でスラッシュコマンドを処理する。
// 戻り値：出力せずに終了するものを含め、認識したすべてのスラッシュコマンドに
// 結果を返す。入力がスラッシュコマンドでないか、コマンド名のトークンを
// 持たない場合だけ `undefined` を返す。
// 例外：{FatalInputError}：非対話モードがコマンドの結果に
// 対応していない場合。
// 【注意: 実装との差異】上の JSDoc は handleSlashCommand（このファイル下部）の説明だが、
// 関数から離れた位置に置かれている（エディターのホバー表示では handleSlashCommand に紐付かない）。

/**
 * Creates a CommandService for the non-interactive path.
 * Includes SkillCommandLoader so that skill slash commands (e.g. /my-skill)
 * are properly resolved and preprocessed in -p mode, matching TUI behaviour.
 */
// 非対話経路で使う CommandService を作る。
// -p モードでも TUI と同じようにスキルのスラッシュコマンド（例：
// /my-skill）を解決・前処理できるよう、SkillCommandLoader を含める。
// 【補足】waitForCommandCatalogReady() でスキル・プラグイン等の読み込み完了を待ってから作るので、
// 起動直後でもコマンド一覧が欠けない。待たずに作りたい場合は下の BestEffort 版を使う。
export async function createNonInteractiveCommandService(
  config: Config,
  signal: AbortSignal,
): Promise<CommandService> {
  await waitForCommandCatalogReady(config, { signal });
  return createBestEffortNonInteractiveCommandService(config, signal);
}

// 【補足】カタログ準備を待たずに、その時点で読み込めるコマンドだけで CommandService を作る版。
// ローダーの並び順は CommandService の名前衝突解決（後勝ち・リネーム）に影響する（CommandService.ts 参照）。
// 第 3 引数は組み込みプラグインが提供する追加コマンド。
export async function createBestEffortNonInteractiveCommandService(
  config: Config,
  signal: AbortSignal,
): Promise<CommandService> {
  return CommandService.create(
    [
      new BuiltinCommandLoader(config),
      new SkillCommandLoader(config),
      new PluginCommandLoader(config),
      new WorkflowCommandLoader(config),
      new McpPromptLoader(config),
    ],
    signal,
    config.getBuiltinPluginContributions(),
  );
}

// 【補足】処理の流れ:
//   1. '/' で始まらなければ undefined（通常のプロンプト）
//   2. CommandService を作り、入力を parseSlashCommand() でコマンドと引数に分解する
//   3. 実行可能なコマンドなら、そのコマンドが宣言した起動ゲート（requiredStartupGates）の準備完了を待ってから action() を呼ぶ
//   4. action の結果の type に応じて NonInteractiveSlashResult に変換する
//   5. コマンドが見つからなければ、編集距離 2 以内の候補を添えて unknown_command_fallback を返す
// どの段階でも中断（AbortSignal）された場合は、例外にせず空の direct_output を返す。
// commandInvocationId は 1 回のコマンド呼び出しを識別する UUID で、テレメトリやスキル起動の追跡に使う【推測】。
export const handleSlashCommand = async (
  rawQuery: string,
  abortController: AbortController,
  config: Config,
  settings: LoadedSettings,
): Promise<NonInteractiveSlashResult | undefined> => {
  const trimmed = rawQuery.trim();
  if (!trimmed.startsWith('/')) {
    return;
  }
  const commandInvocationId = randomUUID();

  // 【補足】Awaited<ReturnType<typeof f>> は「関数 f の戻り値 Promise の中身の型」を取り出す型演算（ここでは CommandService）。
  let commandService: Awaited<
    ReturnType<typeof createNonInteractiveCommandService>
  >;
  try {
    commandService = await createNonInteractiveCommandService(
      config,
      abortController.signal,
    );
  } catch (error) {
    if (abortController.signal.aborted || isAbortError(error)) {
      return {
        type: 'direct_output',
        resultText: '',
      };
    }
    throw error;
  }
  const commands = commandService.getCommands();

  const { commandToExecute, args, canonicalPath } = parseSlashCommand(
    rawQuery,
    commands,
  );

  if (commandToExecute) {
    if (commandToExecute.action) {
      try {
        await waitForSlashCommandReady(config, commandToExecute, {
          signal: abortController.signal,
        });
      } catch (error) {
        if (abortController.signal.aborted || isAbortError(error)) {
          return {
            type: 'direct_output',
            resultText: '',
          };
        }
        throw error;
      }

      // Not used by custom commands but may be in the future.
      // 現在はカスタムコマンドで利用していないが、将来利用する可能性がある。
      const sessionStats: SessionStatsState = {
        sessionId: config?.getSessionId(),
        sessionStartTime: new Date(),
        stats: sessionStatsService.getStats(),
        lastPromptTokenCount: 0,
        promptCount: 1,
      };

      const logger = new Logger(config?.getSessionId() || '', config?.storage);

      // 【補足】コマンドの action() に渡す実行コンテキスト。非対話なので ui は
      // createNonInteractiveUI() による非対話用の実装を使う。
      const commandContext: CommandContext = {
        abortSignal: abortController.signal,
        services: {
          agentContext: config,
          settings,
          logger,
        },
        ui: createNonInteractiveUI(),
        session: {
          stats: sessionStats,
          sessionShellAllowlist: new Set(),
        },
        invocation: {
          raw: trimmed,
          name: commandToExecute.name,
          args,
        },
      };

      let result: Awaited<
        ReturnType<NonNullable<typeof commandToExecute.action>>
      >;
      try {
        result = await commandToExecute.action(commandContext, args);
      } catch (error) {
        if (abortController.signal.aborted || isAbortError(error)) {
          return {
            type: 'direct_output',
            resultText: '',
          };
        }
        throw error;
      }
      if (abortController.signal.aborted) {
        return {
          type: 'direct_output',
          resultText: '',
        };
      }

      if (!result) {
        return { type: 'direct_output', resultText: '' };
      }

      switch (result.type) {
        case 'submit_prompt':
          // 【補足】コマンドがプロンプトを生成した（例: カスタムコマンドやスキル）。
          // pickQueryOverrides() で、コマンドが指定した allowedTools / model / effort を結果に引き継ぐ。
          return {
            type: 'query',
            content: result.content,
            isMeta: result.isMeta ?? true,
            commandInvocationId,
            skillActivation: result.skillActivation,
            ...pickQueryOverrides(result),
          };
        case 'tool':
          // SkillCommandLoader returns 'tool' for forked skills.
          // In non-interactive mode, return the postSubmitPrompt as the query
          // so the model can invoke the Skill tool during conversation.
          // 別セッションで実行するスキルでは SkillCommandLoader が 'tool' を返す。
          // 非対話モードでは postSubmitPrompt をクエリとして返し、
          // 会話中にモデルが Skill ツールを呼び出せるようにする。
          // 【注意: 実装との差異】現在の SkillCommandLoader は fork 型スキルで 'tool' ではなく
          // 'local_command_result' を返す（下の case で処理される）。この case は他のコマンドが 'tool' を返す場合の受け皿。
          if (result.postSubmitPrompt) {
            return {
              type: 'query',
              content: result.postSubmitPrompt,
              isMeta: true,
              commandInvocationId,
            };
          }
          return { type: 'direct_output', resultText: '' };
        case 'message':
          return {
            type: 'direct_output',
            resultText: result.content,
            ...(result.messageType === 'error' ? { isError: true } : {}),
          };
        case 'local_command_result':
          // Fork skills and local commands executed directly — return their
          // result without starting a model query.
          // 別セッションで実行するスキルとローカルコマンドはすでに直接実行しているので、
          // モデルへの問い合わせを始めず結果を返す。
          return {
            type: 'direct_output',
            resultText: result.text,
            ...(result.severity === 'error' ? { isError: true } : {}),
          };
        case 'confirm_shell_commands':
          // This result indicates a command attempted to confirm shell commands.
          // However note that currently, ShellTool is excluded in non-interactive
          // mode unless 'bypass permissions mode' is active, so confirmation actually won't
          // occur because of bypass permissions mode.
          // This ensures that if a command *does* request confirmation (e.g.
          // in the future with more granular permissions), it's handled appropriately.
          // この結果は、コマンドがシェルコマンドの実行確認を求めたことを示す。
          // 現時点の非対話モードでは 'bypass permissions mode
          // ' が有効な場合以外は ShellTool 自体が除外される。有効な場合は確認を
          // 省くため、実際に確認が発生することはない。
          // 将来、より細かい権限設定などでコマンドが
          // 確認を求めた場合にも、適切に処理できるようにする。
          throw new FatalInputError(
            'Exiting due to a confirmation prompt requested by the command.',
          );
        default:
          throw new FatalInputError(
            'Exiting due to command result that is not supported in non-interactive mode.',
          );
      }
    }
    return {
      type: 'direct_output',
      resultText: commandToExecute.subCommands
        ? `Command '/${canonicalPath.join(' ')}' requires a subcommand.`
        : `Command '/${canonicalPath.join(' ')}' is not executable.`,
      isError: true,
    };
  }

  // 【補足】ここに来るのは、コマンドが見つからなかった場合。"/foo bar" のようなコマンド形式なら、
  // モデルが呼び出せるコマンド（組み込み以外）の中から近い名前を提案候補として探す。
  // 実在するルートパス（例: "/tmp"）などはトークンとして扱われず null になり、最後の return に進む。
  const unknownCommandName = extractSlashCommandToken(rawQuery);
  if (unknownCommandName) {
    const visibleCommands = commands.filter((command) => !command.hidden);
    const modelInvocableCommands = visibleCommands.filter(
      (command) => command.kind !== CommandKind.BUILT_IN,
    );
    const suggestion = findClosestCommand(
      unknownCommandName,
      modelInvocableCommands,
      { maxEditDistance: 2 },
    );
    return {
      type: 'unknown_command_fallback',
      commandName: unknownCommandName,
      availableCommandNames: modelInvocableCommands.map(
        (command) => command.name,
      ),
      availableCommandCount: visibleCommands.length,
      ...(suggestion ? { suggestion } : {}),
    };
  }

  return;
};
