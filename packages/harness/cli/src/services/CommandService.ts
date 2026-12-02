/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger, coreEvents, type BuiltinPluginContributions } from '@qwen-code/core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import type { ICommandLoader, CommandConflict } from './types.js';
import { SlashCommandResolver } from './SlashCommandResolver.js';
import { appendAppPluginSlashCommands } from '../app-plugins/commands.js';

/**
 * Orchestrates the discovery and loading of all slash commands for the CLI.
 *
 * This service operates on a provider-based loader pattern. It is initialized
 * with an array of `ICommandLoader` instances, each responsible for fetching
 * commands from a specific source (e.g., built-in code, local files).
 *
 * It uses a delegating resolver to reconcile name conflicts, ensuring that
 * all commands are uniquely addressable via source-specific prefixes while
 * allowing built-in commands to retain their primary names.
 */
// CLI の全スラッシュコマンドの探索と読み込みを取りまとめる。
// 組み込みコードやローカルファイルなど、
// 読み込み元ごとに `ICommandLoader` を
// 用意し、その配列でサービスを初期化する。
// 名前の衝突は専用の解決処理に委ねる。
// 組み込みコマンドは主名を維持しつつ、読み込み元別の接頭辞で
// 全コマンドを一意に指定できるようにする。
export class CommandService {
  private static readonly sources = new WeakMap<readonly SlashCommand[], CommandService>();

  static readCurrentCommands(commands: readonly SlashCommand[]): readonly SlashCommand[] {
    const source = this.sources.get(commands);
    if (!source) return commands;
    try {
      return source.getCommands();
    } catch (error) {
      runLogger.warn('Failed to read app plugin slash commands:', error);
      return commands;
    }
  }

  /**
   * Private constructor to enforce the use of the async factory.
   * @param commands Original declarations, before plugin overrides or conflict renaming.
   * @param conflicts A readonly array of conflicts that occurred during loading.
   */
  // 非同期ファクトリーからの生成を必須にするための非公開コンストラクター。
  // 引数：commands：プラグインによる上書きや、衝突による改名前の元の宣言。
  // 引数：conflicts：読み込み時に発生した衝突を格納する読み取り専用の配列。
  private constructor(
    private readonly commands: readonly SlashCommand[],
    private readonly conflicts: readonly CommandConflict[],
    private readonly rejectedDynamicCommands: Set<string>,
    private readonly contributions?: BuiltinPluginContributions,
  ) {}

  /**
   * Asynchronously creates and initializes a new CommandService instance.
   *
   * This factory method orchestrates the loading process and delegates
   * conflict resolution to the SlashCommandResolver.
   *
   * @param loaders An array of loaders to fetch commands from.
   * @param signal An AbortSignal to allow cancellation.
   * @returns A promise that resolves to a fully initialized CommandService.
   */
  // CommandService の新しいインスタンスを非同期で作成し、初期化する。
  // このファクトリーメソッドが読み込みを取りまとめ、衝突の解決は
  // SlashCommandResolver に委ねる。
  // 引数：loaders：コマンドを取得するローダーの配列。
  // 引数：signal：中止を許可する AbortSignal。
  // 戻り値：初期化済みの CommandService に解決する Promise。
  static async create(
    loaders: ICommandLoader[],
    signal: AbortSignal,
    contributions?: BuiltinPluginContributions,
  ): Promise<CommandService> {
    const loadedCommands = await this.loadAllCommands(loaders, signal);
    signal.throwIfAborted();
    const rejectedDynamicCommands = new Set<string>();
    const { conflicts } = this.resolveCommands(appendAppPluginSlashCommands(loadedCommands, contributions), rejectedDynamicCommands);
    if (conflicts.length > 0) this.emitConflictEvents(conflicts);
    signal.throwIfAborted();
    return new CommandService(Object.freeze(loadedCommands), conflicts, rejectedDynamicCommands, contributions);
  }

  private static resolveCommands(loadedCommands: SlashCommand[], rejectedDynamicCommands: Set<string>): {
    commands: readonly SlashCommand[];
    conflicts: readonly CommandConflict[];
  } {
    const regularCommands = loadedCommands.filter(
      (command) => !command.fallback && !this.isPluginDynamicCommand(command),
    );
    const { finalCommands, conflicts } = SlashCommandResolver.resolve(regularCommands);
    const dynamicCommands = this.resolvePluginDynamicCommands(
      loadedCommands.filter(
        (command) => !command.fallback && this.isPluginDynamicCommand(command),
      ),
      [...regularCommands, ...finalCommands],
      rejectedDynamicCommands,
    );
    finalCommands.push(...dynamicCommands);

    const fallbackCommands = this.registerMissingCommands(
      loadedCommands.filter((command) => command.fallback),
      finalCommands,
    );
    finalCommands.push(...fallbackCommands);

    return { commands: Object.freeze(finalCommands), conflicts: Object.freeze(conflicts) };
  }

  /** A fallback catalog cannot validate dynamic commands against all command sources. */
  // 代替カタログだけでは、すべてのコマンドの読み込み元を対象に動的コマンドを検証できない。
  static resolveFallbackCommands(
    loadedCommands: SlashCommand[],
    signal: AbortSignal,
    contributions?: BuiltinPluginContributions,
  ): readonly SlashCommand[] {
    signal.throwIfAborted();
    const availableCommands = appendAppPluginSlashCommands(loadedCommands, contributions).filter(
      (command) => command.kind !== CommandKind.DYNAMIC,
    );
    const { finalCommands } = SlashCommandResolver.resolve(
      availableCommands.filter((command) => !command.fallback),
    );
    const fallbackCommands = this.registerMissingCommands(
      availableCommands.filter((command) => command.fallback),
      finalCommands,
    );
    finalCommands.push(...fallbackCommands);
    return Object.freeze(finalCommands);
  }

  private static isPluginDynamicCommand(command: SlashCommand): boolean {
    return command.kind === CommandKind.DYNAMIC && Boolean(command.pluginName);
  }

  private static commandNames(command: SlashCommand): string[] {
    return [
      command.name,
      ...(command.displayName ? [command.displayName] : []),
      ...(command.altNames ?? []),
    ];
  }

  private static hasValidNames(
    command: SlashCommand,
    names: readonly string[],
  ): boolean {
    const dynamic = command.kind === CommandKind.DYNAMIC;
    const pattern = dynamic ? /^[a-z0-9][a-z0-9_-]*$/ : /^[a-z][a-z0-9-]*$/;
    return (
      new Set(names).size === names.length &&
      names.every(
        (name) => pattern.test(name) && (!dynamic || name.length <= 64),
      )
    );
  }

  /** Fallback declarations fill gaps and never displace a registered command. */
  // 代替の宣言は不足分だけを補い、登録済みのコマンドを置き換えない。
  private static registerMissingCommands(
    candidates: SlashCommand[],
    registered: readonly SlashCommand[],
  ): SlashCommand[] {
    const occupiedNames = new Set(
      registered.flatMap((command) => this.commandNames(command)),
    );
    return candidates.filter((command) => {
      const names = this.commandNames(command);
      if (
        !this.hasValidNames(command, names) ||
        names.some((name) => occupiedNames.has(name))
      ) {
        return false;
      }
      for (const name of names) occupiedNames.add(name);
      return true;
    });
  }

  /** Plugin dynamic commands are rejected on conflict, never renamed. */
  // 動的なプラグインコマンドの名前が衝突した場合は、改名せず拒否する。
  private static resolvePluginDynamicCommands(
    commands: SlashCommand[],
    regularCommands: SlashCommand[],
    previouslyRejected: Set<string>,
  ): SlashCommand[] {
    const occupiedNames = new Set(
      regularCommands.flatMap((command) => this.commandNames(command)),
    );
    const rejected = new Set<string>();
    const accepted = commands.filter((command) => {
      const names = this.commandNames(command);
      if (
        !this.hasValidNames(command, names) ||
        names.some((name) => occupiedNames.has(name))
      ) {
        const key = JSON.stringify([command.pluginName, command.loadedFrom, command.name]);
        if (!previouslyRejected.has(key) && !rejected.has(key)) {
          runLogger.warn(`[commands] Rejected command '/${command.name}'`);
        }
        rejected.add(key);
        return false;
      }
      for (const name of names) occupiedNames.add(name);
      return true;
    });
    // Record transitions, not every read of an unchanged rejected declaration.
    // 拒否済みの同じ宣言を読むたびではなく、状態が変わったときに記録する。
    previouslyRejected.clear();
    for (const key of rejected) previouslyRejected.add(key);
    return accepted;
  }

  /**
   * Invokes all loaders in parallel and flattens the results.
   */
  // すべてのローダーを並行して呼び出し、結果を 1 つの配列にまとめる。
  private static async loadAllCommands(
    loaders: ICommandLoader[],
    signal: AbortSignal,
  ): Promise<SlashCommand[]> {
    const results = await Promise.allSettled(
      loaders.map((loader) => loader.loadCommands(signal)),
    );

    const commands: SlashCommand[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') {
        commands.push(...result.value);
      } else {
        runLogger.debug('A command loader failed:', result.reason);
      }
    }
    return commands;
  }

  /**
   * Reports command conflicts to the UI feedback handler.
   */
  // コマンド名の衝突を UI の通知ハンドラーに報告する。
  private static emitConflictEvents(conflicts: readonly CommandConflict[]): void {
    coreEvents.emitSlashCommandConflicts(
      conflicts.flatMap((c) =>
        c.losers.map((l) => ({
          name: c.name,
          renamedTo: l.renamedTo,
          loserPluginName: l.command.pluginName,
          winnerPluginName: l.reason.pluginName,
          loserMcpServerName: l.command.mcpServerName,
          winnerMcpServerName: l.reason.mcpServerName,
          loserKind: l.command.kind,
          winnerKind: l.reason.kind,
        })),
      ),
    );
  }

  /**
   * Reads current app plugin contributions and combines them with loaded host commands.
   *
   * Plugin getters read in-memory state; host loaders are not rerun here.
   * Rebuilding from the host catalog withdraws removed declarations and overrides.
   *
   * @returns A readonly, unified array of available `SlashCommand` objects.
   */
  // アプリのプラグインが現在提供する項目を読み、読み込み済みのホストコマンドと合わせる。
  // プラグインの getter はメモリー内の状態を読むだけで、ホストのローダーをここで再実行することはない。
  // ホストのカタログを基に再構築すると、削除された宣言と上書きも取り除かれる。
  // 戻り値：利用可能な `SlashCommand` をまとめた、読み取り専用の配列。
  getCommands(): readonly SlashCommand[] {
    const commands = CommandService.resolveCommands(
      appendAppPluginSlashCommands(this.commands, this.contributions),
      this.rejectedDynamicCommands,
    ).commands;
    CommandService.sources.set(commands, this);
    return commands;
  }

  /**
   * Retrieves the list of conflicts that occurred during command loading.
   *
   * @returns A readonly array of command conflicts.
   */
  // コマンドの読み込み時に発生した衝突の一覧を取得する。
  // 戻り値：コマンド名の衝突を格納する読み取り専用の配列。
  getConflicts(): readonly CommandConflict[] {
    return this.conflicts;
  }
}
