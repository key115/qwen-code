/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/help` `/model` `/clear` など、CLI に組み込みのスラッシュコマンド
// （ハードコードされたもの）をまとめて返すローダー（ICommandLoader 実装）。
// - 主な呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts（対話 UI）、
//   packages/cli/src/ui/opentui/slash-dispatch.ts、packages/cli/src/nonInteractiveCliCommands.ts。
//   いずれも他のローダー（MCP / スキル / ファイル）と一緒に CommandService.create() に渡す。
// - 設定（Config）に応じて一部コマンドを出し分ける（例: LSP 有効時のみ /lsp、フォルダ信頼有効時のみ /trust）。
// - 各コマンド定義本体は packages/cli/src/ui/commands/*.ts にある。
import type { ICommandLoader } from './types.js';
import type { SlashCommand } from '../ui/commands/types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { aboutCommand } from '../ui/commands/aboutCommand.js';
import { advisorCommand } from '../ui/commands/advisor-command.js';
import { tasksCommand } from '../ui/commands/tasksCommand.js';
import { workflowsCommand } from '../ui/commands/workflowsCommand.js';
import { agentsCommand } from '../ui/commands/agentsCommand.js';
import { arenaCommand } from '../ui/commands/arenaCommand.js';
import { approvalModeCommand } from '../ui/commands/approvalModeCommand.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../ui/commands/subscription-commands.js';
import { authCommand } from '../ui/commands/authCommand.js';
import { branchCommand } from '../ui/commands/branchCommand.js';
import { peersCommand } from '../ui/commands/peers-command.js';
import { btwCommand } from '../ui/commands/btwCommand.js';
import { bugCommand } from '../ui/commands/bugCommand.js';
import { cdCommand } from '../ui/commands/cdCommand.js';
import { clearCommand } from '../ui/commands/clearCommand.js';
import { commitCommand } from '../ui/commands/commit-command.js';
import { configCommand } from '../ui/commands/config-command.js';
import { deleteCommand } from '../ui/commands/deleteCommand.js';
import { compressCommand } from '../ui/commands/compressCommand.js';
import { compressFastCommand } from '../ui/commands/compressFastCommand.js';
import { contextCommand } from '../ui/commands/contextCommand.js';
import { contextWindowCommand } from '../ui/commands/context-window-command.js';
import { curatorCommand } from '../ui/commands/curator-command.js';
import { copyCommand } from '../ui/commands/copyCommand.js';
import { docsCommand } from '../ui/commands/docsCommand.js';
import { doctorCommand } from '../ui/commands/doctorCommand.js';
import { diffCommand } from '../ui/commands/diffCommand.js';
import { directoryCommand } from '../ui/commands/directoryCommand.js';
import { editorCommand } from '../ui/commands/editorCommand.js';
import { effortCommand } from '../ui/commands/effort-command.js';
import { exportCommand } from '../ui/commands/exportCommand.js';
import { forkCommand } from '../ui/commands/forkCommand.js';
import { extensionsCommand } from '../ui/commands/extensionsCommand.js';
import { goalCommand } from '../ui/commands/goalCommand.js';
import { helpCommand } from '../ui/commands/helpCommand.js';
import { historyCommand } from '../ui/commands/historyCommand.js';
import { hooksCommand } from '../ui/commands/hooksCommand.js';
import { ideCommand } from '../ui/commands/ideCommand.js';
import { importConfigCommand } from '../ui/commands/importConfigCommand.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { initCommand } from '../ui/commands/initCommand.js';
import { languageCommand } from '../ui/commands/languageCommand.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { dreamCommand } from '../ui/commands/dreamCommand.js';
import { forgetCommand } from '../ui/commands/forgetCommand.js';
import { memoryCommand } from '../ui/commands/memoryCommand.js';
import { modelCommand } from '../ui/commands/modelCommand.js';
import { outputStyleCommand } from '../ui/commands/output-style-command.js';
import { rememberCommand } from '../ui/commands/rememberCommand.js';
import { planCommand } from '../ui/commands/planCommand.js';
import { permissionsCommand } from '../ui/commands/permissionsCommand.js';
import { prCommand } from '../ui/commands/pr-command.js';
import { trustCommand } from '../ui/commands/trustCommand.js';
import { quitCommand } from '../ui/commands/quitCommand.js';
import { recapCommand } from '../ui/commands/recapCommand.js';
import { reloadPluginsCommand } from '../ui/commands/reload-plugins-command.js';
import { renameCommand } from '../ui/commands/renameCommand.js';
import { restoreCommand } from '../ui/commands/restoreCommand.js';
import { resumeCommand } from '../ui/commands/resumeCommand.js';
import { rewindCommand } from '../ui/commands/rewindCommand.js';
import { settingsCommand } from '../ui/commands/settingsCommand.js';
import { skillsCommand } from '../ui/commands/skillsCommand.js';
import { statsCommand } from '../ui/commands/statsCommand.js';
import { summaryCommand } from '../ui/commands/summaryCommand.js';
import { terminalSetupCommand } from '../ui/commands/terminalSetupCommand.js';
import { themeCommand } from '../ui/commands/themeCommand.js';
import { toolsCommand } from '../ui/commands/toolsCommand.js';
import { vimCommand } from '../ui/commands/vimCommand.js';
import { voiceCommand } from '../ui/commands/voice-command.js';
import { setupGithubCommand } from '../ui/commands/setupGithubCommand.js';
import { insightCommand } from '../ui/commands/insightCommand.js';
import { learnCommand } from '../ui/commands/learn-command.js';
import { statuslineCommand } from '../ui/commands/statuslineCommand.js';
import { lspCommand } from '../ui/commands/lspCommand.js';
import { updateCommand } from '../ui/commands/update-command.js';

const builtinDebugLogger = createDebugLogger('BUILTIN_COMMAND_LOADER');

/**
 * Loads the core, hard-coded slash commands that are an integral part
 * of the Qwen Code application.
 *
 * 日本語
 * Qwen Code アプリケーションに不可欠な、ハードコードされたコアのスラッシュコマンドを読み込む。
 */
// 【補足】`constructor(private config: ...)` は TS のパラメータプロパティ構文。
// Java でフィールド宣言＋コンストラクタ代入を書くのと同じ効果を 1 行で得る。config は null もあり得る（テスト等）。
export class BuiltinCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  /**
   * Gathers all raw built-in command definitions, injects dependencies where
   * needed (e.g., config) and filters out any that are not available.
   *
   * 日本語
   * 組み込みコマンド定義をすべて集め、必要に応じて依存（config など）を注入し、
   * 利用できないものを除外する。
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).（中断シグナル（AbortSignal）。同期的なこのローダーでは未使用）
   * @returns A promise that resolves to an array of `SlashCommand` objects.（`SlashCommand` 配列に解決される Promise）
   */
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    // Load ideCommand separately with error handling so that a failure
    // (e.g., platform-specific process detection on Windows) does not
    // prevent ALL built-in commands from loading.
    //
    // 日本語
    // ideCommand はエラー処理付きで個別に読み込む。失敗（例: Windows 固有のプロセス検出）が
    // 起きても、組み込みコマンド全体の読み込みが止まらないようにするため。
    let resolvedIdeCommand: SlashCommand | null = null;
    try {
      // `/ide` is interactive-only, and building it walks the process tree
      // with one `ps` per ancestor; headless and ACP runs would filter it out
      // after paying for that on the way to their first request. This saves
      // nothing when `ideMode` is on — `connectIdeForStartup` performs the
      // same walk earlier, on the awaited startup path.
      //
      // 日本語
      // `/ide` は対話モード専用で、構築時に祖先プロセスごとに `ps` を 1 回ずつ実行してプロセスツリーを辿る。
      // ヘッドレス実行や ACP 実行では結局除外されるのに、最初のリクエストまでにそのコストを払うことになる。
      // `ideMode` が有効な場合は `connectIdeForStartup` が起動時（await される経路）に同じ探索を先に
      // 行うため、ここでスキップしても節約にはならない。
      // 【補足】`?.()` はメソッドが存在しない（モック等）場合でも例外にせず undefined にするオプショナル呼び出し。
      if (
        !this.config?.getExecutionEnvironment?.() &&
        !this.config?.getShellExecutionSandbox?.() &&
        this.config?.isInteractive?.() !== false
      ) {
        resolvedIdeCommand = await ideCommand();
      }
    } catch (error) {
      builtinDebugLogger.warn(
        'Failed to load IDE command:',
        error instanceof Error ? error.message : String(error),
      );
    }

    // 【補足】条件付きコマンドは 2 通りの書き方で出し分けている:
    // - 三項演算子で null を入れる（後段の filter で除去）
    // - `...(cond ? [cmd] : [])` のスプレッド構文で配列要素ごと出し入れする
    const allDefinitions: Array<SlashCommand | null> = [
      aboutCommand,
      advisorCommand,
      agentsCommand,
      tasksCommand,
      this.config?.isWorkflowsEnabled() ||
      this.config?.isWorkflowModeSupported?.()
        ? workflowsCommand
        : null,
      arenaCommand,
      approvalModeCommand,
      authCommand,
      upgradeCommand,
      logoutCommand,
      branchCommand,
      peersCommand,
      btwCommand,
      forkCommand,
      bugCommand,
      cdCommand,
      clearCommand,
      commitCommand,
      compressCommand,
      compressFastCommand,
      configCommand,
      contextCommand,
      contextWindowCommand,
      curatorCommand,
      copyCommand,
      diffCommand,
      deleteCommand,
      docsCommand,
      doctorCommand,
      directoryCommand,
      editorCommand,
      effortCommand,
      exportCommand,
      extensionsCommand,
      helpCommand,
      historyCommand,
      hooksCommand,
      resolvedIdeCommand,
      importConfigCommand,
      initCommand,
      languageCommand,
      learnCommand,
      mcpCommand,
      ...(this.config?.isManagedMemoryAvailable()
        ? [dreamCommand, forgetCommand]
        : []),
      goalCommand,
      memoryCommand,
      modelCommand,
      outputStyleCommand,
      rememberCommand,
      planCommand,
      permissionsCommand,
      prCommand,
      ...(this.config?.getFolderTrust() ? [trustCommand] : []),
      quitCommand,
      recapCommand,
      reloadPluginsCommand,
      renameCommand,
      restoreCommand(this.config),
      resumeCommand,
      rewindCommand,
      skillsCommand,
      statsCommand,
      summaryCommand,
      themeCommand,
      toolsCommand,
      settingsCommand,
      vimCommand,
      updateCommand,
      voiceCommand,
      setupGithubCommand,
      terminalSetupCommand,
      insightCommand,
      statuslineCommand,
      ...(this.config?.isLspEnabled() ? [lspCommand] : []),
    ];

    // 【補足】`(cmd): cmd is SlashCommand => ...` は型ガード（type predicate）。filter 後の配列型から null を除去する。
    // さらに出自メタデータを付与する: source/sourceLabel は /help 等の表示や衝突解決（CommandService）で使われ、
    // modelInvocable=false で組み込みコマンドはモデル（LLM）から呼べない、userInvocable は未指定なら true。
    return allDefinitions
      .filter((cmd): cmd is SlashCommand => cmd !== null)
      .map((cmd) => ({
        ...cmd,
        source: 'builtin-command' as const,
        sourceLabel: 'Built-in',
        modelInvocable: false,
        userInvocable: cmd.userInvocable ?? true,
      }));
  }
}
