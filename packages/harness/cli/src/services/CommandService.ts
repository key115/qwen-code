/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 複数のローダー（組み込み・スキル・プラグイン・ワークフロー・MCP プロンプト）から
// スラッシュコマンドを集め、名前の衝突を解決した最終的なコマンド一覧を提供するサービス。
// 主な呼び出し元:
//   - src/ui/hooks/slashCommandProcessor.ts（対話モードで CommandService.create() / resolveFallbackCommands()）
//   - src/nonInteractiveCliCommands.ts（非対話モードの createBestEffortNonInteractiveCommandService()）
//   - src/utils/commands.ts / src/ui/hooks/useCommandCompletion.tsx（readCurrentCommands() で最新一覧を取得）
// 衝突解決の詳細は SlashCommandResolver.ts、アプリプラグインのコマンド合成は app-plugins/commands.ts を参照。
// コマンドの種類（概略）:
//   - 通常コマンド: SlashCommandResolver で衝突時に接頭辞付きへ改名される
//   - プラグインの動的コマンド（kind: DYNAMIC かつ pluginName あり）: 衝突したら改名せず拒否
//   - fallback コマンド: 空いている名前だけを埋める代替宣言で、登録済みコマンドを置き換えない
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
  // 【補足】getCommands() が返した配列 → それを作った CommandService の対応表。
  // WeakMap はキー（配列）が他から参照されなくなると自動でエントリが消える Map（Java の WeakHashMap に相当）で、
  // 古いコマンド配列を保持し続けてメモリリークするのを防ぐ。
  private static readonly sources = new WeakMap<readonly SlashCommand[], CommandService>();

  // 【補足】以前に取得したコマンド配列から、最新のコマンド一覧を取り直す。
  // アプリプラグインのコマンドは実行中に増減しうるため、React の状態などに保存された古い配列を受け取っても、
  // それを作った CommandService に getCommands() を再実行させて最新化する。
  // 対応する CommandService が無い配列（自前で作った配列など）や、再取得に失敗した場合は引数をそのまま返す。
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
  // 【補足】rejectedDynamicCommands は、名前衝突で拒否したプラグイン動的コマンドのキー集合。getCommands() のたびに
  // 同じ拒否の警告ログを繰り返さないために、インスタンスをまたいで状態を引き継ぐ（resolvePluginDynamicCommands 参照）。
  // contributions は組み込みプラグインの提供物（アプリプラグインのスラッシュコマンドを含む）。
  // 【補足】`private readonly x: T` をコンストラクタ引数に書くと、同名フィールドの宣言と代入を兼ねる（パラメータプロパティ）。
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
  // 【補足】処理の流れ:
  //   1. 全ローダーを並行実行してコマンドを集める（loadAllCommands）
  //   2. 中断されていれば例外（throwIfAborted）
  //   3. アプリプラグインのコマンドを合成し、衝突を解決して衝突一覧を得る。衝突があれば UI へ通知イベントを出す
  //   4. 保存するのは「解決前の元の宣言」（Object.freeze で不変化）。最終一覧は getCommands() のたびに作り直す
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

  // 【補足】コマンド一覧の解決本体。順序が重要:
  //   1. 通常コマンド（fallback でも動的プラグインコマンドでもないもの）を SlashCommandResolver で衝突解決する
  //   2. 動的プラグインコマンドを、1 の結果（と元の名前）が使っていない名前の場合だけ受け入れる
  //   3. fallback コマンドを、まだ空いている名前の場合だけ追加する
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
  // 【補足】そのため、この関数では DYNAMIC 種別のコマンドをすべて除外して解決する。
  // 呼び出し元: src/ui/hooks/slashCommandProcessor.ts（通常のコマンド読み込みが失敗したとき、組み込みの代替コマンドだけで一覧を作る用途）。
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

  // 【補足】コマンドが占有する名前すべて（正式名・表示名・別名）を返す。衝突判定はこの全名前で行う。
  private static commandNames(command: SlashCommand): string[] {
    return [
      command.name,
      ...(command.displayName ? [command.displayName] : []),
      ...(command.altNames ?? []),
    ];
  }

  // 【補足】名前の妥当性検査。重複が無く、すべて規定の形式に合うこと。
  //   - 動的コマンド: 英小文字か数字で始まり、英小文字・数字・'_'・'-' のみ、64 文字以内
  //   - それ以外: 英小文字で始まり、英小文字・数字・'-' のみ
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
        // 【補足】キーは [プラグイン名, 読み込み元, コマンド名] の JSON。前回も拒否済みなら警告を出さない。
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
  // 【補足】Promise.allSettled は、一部が失敗しても全件の完了を待ち、各結果を fulfilled / rejected で返す
  // （Promise.all は 1 つでも失敗すると即座に reject する）。失敗したローダーは debug ログに残して無視するので、
  // 例えば MCP プロンプトの取得失敗で組み込みコマンドまで使えなくなることはない。
  // 結果の並び順はローダー配列の順序どおり（衝突解決の優先順位に影響する）。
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
  // 【補足】呼ぶたびに新しい配列を作るので、結果を比較するときは参照の同一性に頼らないこと。
  // 作った配列は sources（WeakMap）に登録し、後で readCurrentCommands() から最新化できるようにする。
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
