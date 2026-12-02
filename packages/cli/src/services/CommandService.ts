/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 複数のコマンドローダー（組み込み・MCP プロンプト・スキル・ファイル等）を
// 並列に実行して結果を 1 つのスラッシュコマンド一覧に統合するサービス。
// - 同名コマンドの衝突解決（拡張機能コマンドのリネーム／後勝ちの上書き）と、
//   設定 `slashCommands.disabled` / `--disabled-slash-commands` による除外を担当する。
// - 主な呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts（対話 UI）、
//   packages/cli/src/ui/opentui/slash-dispatch.ts、packages/cli/src/nonInteractiveCliCommands.ts。
// - モード別の絞り込みは commandUtils.ts の filterCommandsForMode() に委ねる。
import type { SlashCommand, ExecutionMode } from '../ui/commands/types.js';
import type { ICommandLoader } from './types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  commandRestrictionNames,
  filterCommandsForMode,
} from './commandUtils.js';

const debugLogger = createDebugLogger('CLI_COMMANDS');

/**
 * Where a command came from, for the shadowing diagnostic. A skill command with
 * an owner reads as that owner's extension; otherwise the kind already names the
 * source (built-in, file, mcp-prompt, skill).
 *
 * 日本語
 * 上書き（shadowing）の診断ログ用に、コマンドの出どころを表す文字列を作る。所有者（extensionName）を
 * 持つスキルコマンドはその拡張機能のものとして表示し、それ以外は kind がそのまま出どころ
 * （built-in, file, mcp-prompt, skill）を表す。
 */
function commandOrigin(command: SlashCommand): string {
  const owner = command.extensionName
    ? `extension "${command.extensionName}"`
    : command.kind;
  return `${owner} command "${command.name}"`;
}

/**
 * Orchestrates the discovery and loading of all slash commands for the CLI.
 *
 * This service operates on a provider-based loader pattern. It is initialized
 * with an array of `ICommandLoader` instances, each responsible for fetching
 * commands from a specific source (e.g., built-in code, local files).
 *
 * The CommandService is responsible for invoking these loaders, aggregating their
 * results, and resolving any name conflicts. This architecture allows the command
 * system to be extended with new sources without modifying the service itself.
 *
 * 日本語
 * CLI のすべてのスラッシュコマンドの探索と読み込みを取りまとめる。
 *
 * このサービスはプロバイダー型のローダーパターンで動く。`ICommandLoader` インスタンスの配列で
 * 初期化され、各ローダーは特定のソース（例: 組み込みコード、ローカルファイル）からコマンドを取得する。
 *
 * CommandService はこれらのローダーを呼び出し、結果を集約し、名前の衝突を解決する責務を持つ。
 * この構成により、サービス自体を変更せずに新しいコマンドソースを追加できる。
 */
export class CommandService {
  /**
   * Private constructor to enforce the use of the async factory.
   *
   * 日本語
   * 非同期ファクトリ（create）の利用を強制するための private コンストラクタ。
   * 【補足】コンストラクタは async にできないため、非同期初期化が必要なクラスは
   * static async create() を用意するのが TS/JS の定番。
   *
   * @param commands A readonly array of the fully loaded and de-duplicated commands.（読み込み・重複解消済みの読み取り専用コマンド配列）
   */
  private constructor(private readonly commands: readonly SlashCommand[]) {}

  /**
   * Asynchronously creates and initializes a new CommandService instance.
   *
   * This factory method orchestrates the entire command loading process. It
   * runs all provided loaders in parallel, aggregates their results, handles
   * name conflicts for extension commands by renaming them, and then returns a
   * fully constructed `CommandService` instance.
   *
   * Conflict resolution:
   * - Extension commands that conflict with existing commands are renamed to
   *   `extensionName.commandName`
   * - Non-extension commands (built-in, user, project) override earlier commands
   *   with the same name based on loader order
   *
   * 日本語
   * 新しい CommandService インスタンスを非同期に生成・初期化する。
   *
   * このファクトリメソッドはコマンド読み込み処理全体を取りまとめる。渡されたローダーをすべて並列に
   * 実行し、結果を集約し、拡張機能コマンドの名前衝突をリネームで解決したうえで、
   * 完全に構築された `CommandService` インスタンスを返す。
   *
   * 衝突の解決:
   * - 既存コマンドと衝突する拡張機能コマンドは `extensionName.commandName` にリネームされる
   * - 拡張機能以外のコマンド（組み込み・ユーザー・プロジェクト）は、ローダーの順序に従い、
   *   同名の先行コマンドを上書きする
   *
   * 【注意: 実装との差異】@param loaders は「組み込みを先頭に」とあるが、実際の呼び出し元
   * （ui/hooks/slashCommandProcessor.ts 等）は McpPromptLoader を先頭、FileCommandLoader を後方に置いている。
   * 後勝ちのため、ファイルコマンドが同名の組み込みコマンドを上書きできる点は説明と一致する。
   *
   * @param loaders An array of objects that conform to the `ICommandLoader`
   *   interface. Built-in commands should come first, followed by FileCommandLoader.
   *   （`ICommandLoader` に準拠したオブジェクトの配列。組み込みコマンドを先に、その後に FileCommandLoader を置く）
   * @param signal An AbortSignal to cancel the loading process.（読み込み処理を中断するための AbortSignal）
   * @param disabledNames Optional set of command names to exclude. Matched
   *   case-insensitively against the final (post-rename) command name, and for a
   *   skill command against its authored name as well. Intended
   *   for settings- or flag-driven denylists that gate the CLI surface (see
   *   `slashCommands.disabled` and `--disabled-slash-commands`).
   *   （除外するコマンド名の集合（任意）。最終的な（リネーム後の）コマンド名と大文字小文字を区別せずに
   *   照合し、スキルコマンドの場合は作者が付けた元の名前とも照合する。設定やフラグで CLI の
   *   コマンドを制限する拒否リスト用（`slashCommands.disabled` と `--disabled-slash-commands` を参照））
   * @returns A promise that resolves to a new, fully initialized `CommandService` instance.（初期化済みの新しい `CommandService` に解決される Promise）
   */
  static async create(
    loaders: ICommandLoader[],
    signal: AbortSignal,
    disabledNames?: ReadonlySet<string>,
  ): Promise<CommandService> {
    // 【補足】Promise.allSettled は全 Promise の成否を待ち、1 つが失敗しても他の結果を捨てない。
    // （Promise.all だと 1 つの reject で全体が失敗する。）失敗したローダーはログだけ出して無視する。
    const results = await Promise.allSettled(
      loaders.map((loader) => loader.loadCommands(signal)),
    );

    const allCommands: SlashCommand[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') {
        allCommands.push(...result.value);
      } else {
        debugLogger.debug('A command loader failed:', result.reason);
      }
    }

    const commandMap = new Map<string, SlashCommand>();
    for (const cmd of allCommands) {
      let finalName = cmd.name;

      // Extension commands get renamed if they conflict with existing commands
      // 拡張機能のコマンドは既存コマンドと衝突する場合にリネームされる
      // 【補足】例: 拡張 "foo" の /deploy が既にある /deploy と衝突 → /foo.deploy（さらに衝突なら foo.deploy1, ...）。
      if (cmd.extensionName && commandMap.has(cmd.name)) {
        let renamedName = `${cmd.extensionName}.${cmd.name}`;
        let suffix = 1;

        // Keep trying until we find a name that doesn't conflict
        // 衝突しない名前が見つかるまで試し続ける
        while (commandMap.has(renamedName)) {
          renamedName = `${cmd.extensionName}.${cmd.name}${suffix}`;
          suffix++;
        }

        finalName = renamedName;
      }

      // Overwriting stays last-loader-wins; the log only names what happened.
      // 上書きは「後から読み込んだローダーが勝つ」まま。ログは何が起きたかを記録するだけ。
      const shadowed = commandMap.get(finalName);
      if (shadowed) {
        debugLogger.warn(
          `Slash command "/${finalName}" from ${commandOrigin(shadowed)} is ` +
            `replaced by ${commandOrigin(cmd)}`,
        );
      }
      commandMap.set(finalName, {
        ...cmd,
        name: finalName,
      });
    }

    // A primary name stays reserved even when its command is unavailable in
    // the current mode. An extension alias must not take over that spelling.
    // 主名（primary name）は、そのコマンドが現在のモードで利用不可でも予約されたままにする。
    // 拡張機能（プラグイン）のエイリアスがその綴りを乗っ取ってはならない。
    // 【補足】plugin-command の altNames（別名）から、既に他コマンドの主名として登録済みのものを取り除く。
    for (const cmd of commandMap.values()) {
      if (cmd.source === 'plugin-command' && cmd.altNames) {
        cmd.altNames = cmd.altNames.filter((alias) => !commandMap.has(alias));
      }
    }

    // 【補足】無効化リストを trim＋小文字化して正規化し、一致するコマンドを削除する。
    // Map の反復中に delete するため、Array.from で先にスナップショットを取ってから回している。
    if (disabledNames && disabledNames.size > 0) {
      const normalizedDisabled = new Set<string>();
      for (const entry of disabledNames) {
        const trimmed = entry.trim();
        if (trimmed) normalizedDisabled.add(trimmed.toLowerCase());
      }
      if (normalizedDisabled.size > 0) {
        for (const [name, cmd] of Array.from(commandMap.entries())) {
          // Match either spelling — the registry name carries the extension
          // prefix while an existing entry may hold the bare authored name — so
          // the rename cannot un-disable a command an operator removed.
          // Non-skill commands have one spelling.
          //
          // 日本語
          // どちらの綴りでも一致させる。レジストリ上の名前は拡張機能の接頭辞付きだが、（無効化リスト側の）
          // 既存エントリは作者が付けた素の名前を持つことがあるため。こうしてリネームによって、運用者が除外した
          // コマンドが無効化を逃れないようにする。スキル以外のコマンドは綴りが 1 つだけ。
          if (
            commandRestrictionNames(cmd).some((candidate) =>
              normalizedDisabled.has(candidate),
            )
          ) {
            commandMap.delete(name);
          }
        }
      }
    }

    // 【補足】Object.freeze で配列を不変化（Java の Collections.unmodifiableList に近いが浅い凍結）。
    const finalCommands = Object.freeze(Array.from(commandMap.values()));
    return new CommandService(finalCommands);
  }

  /**
   * Retrieves the currently loaded and de-duplicated list of slash commands.
   *
   * This method is a safe accessor for the service's state. It returns a
   * readonly array, preventing consumers from modifying the service's internal state.
   *
   * 日本語
   * 現在読み込まれている、重複解消済みのスラッシュコマンド一覧を取得する。
   *
   * サービスの状態への安全なアクセサ。読み取り専用配列を返すので、利用側がサービスの内部状態を
   * 変更することを防ぐ。
   *
   * @returns A readonly, unified array of available `SlashCommand` objects.（利用可能な `SlashCommand` を統合した読み取り専用配列）
   */
  getCommands(): readonly SlashCommand[] {
    return this.commands;
  }

  /**
   * Returns commands available in the specified execution mode.
   * Hidden and non-user-invocable commands are excluded.
   *
   * 日本語
   * 指定した実行モード（ExecutionMode: 対話 / 非対話 / ACP など）で利用可能なコマンドを返す。
   * 非表示（hidden）のコマンドと、ユーザーが呼び出せない（userInvocable=false）コマンドは除外する。
   */
  getCommandsForMode(mode: ExecutionMode): readonly SlashCommand[] {
    return Object.freeze(
      filterCommandsForMode(
        this.commands.filter(
          (cmd) => !cmd.hidden && cmd.userInvocable !== false,
        ),
        mode,
      ),
    );
  }

  /**
   * Returns commands that the model is allowed to invoke (modelInvocable === true).
   * Hidden commands are excluded.
   *
   * 日本語
   * モデル（LLM）が呼び出してよいコマンド（modelInvocable === true）を返す。非表示コマンドは除外する。
   * 【補足】ui/hooks/slashCommandProcessor.ts が config.setModelInvocableCommandsProvider / Executor に登録し、
   * LLM 向けの <available_skills> 一覧と SkillTool からの実行に使われる。
   */
  getModelInvocableCommands(): readonly SlashCommand[] {
    return this.commands.filter(
      (cmd) => !cmd.hidden && cmd.modelInvocable === true,
    );
  }
}
