/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 複数の読み込み元から集めたスラッシュコマンドの名前衝突を解決し、
// すべてのコマンドが一意の名前で呼べるように改名する純粋なロジック（I/O なし）。
// 主な呼び出し元: CommandService.ts の resolveCommands() / resolveFallbackCommands()（SlashCommandResolver.resolve()）。
// 結果の衝突一覧（CommandConflict）は CommandService.emitConflictEvents() 経由で
// SlashCommandConflictHandler.ts が利用者に通知する。
// 具体例（ローダー順: 組み込み → スキル → プラグイン → ワークフロー）:
//   - 組み込み /review とスキル review が衝突 → 組み込みが /review を保持し、スキルは接頭辞付き（例: myplugin:review）か元名のまま番号付き
//   - ワークフロー deploy と動的コマンド deploy が衝突 → workflow.deploy と dynamic.deploy に改名
//   - 改名先も埋まっていれば末尾に 1, 2, ... を付ける（例: workflow.deploy1）
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import type { CommandConflict } from './types.js';

/**
 * Internal registry to track commands and conflicts during resolution.
 */
// 名前解決の際にコマンドと競合を記録する内部レジストリ。
// 【補足】commandMap: 最終名 → コマンド（解決結果そのもの）
// conflictsMap: 衝突した元の名前 → 衝突記録（改名された側の一覧）
// firstEncounters: 元の名前 → その名前を最初に名乗ったコマンド（衝突の「原因」として報告するため）
// `get finalCommands()` はゲッター（プロパティのように registry.finalCommands で呼べるメソッド）。
class CommandRegistry {
  readonly commandMap = new Map<string, SlashCommand>();
  readonly conflictsMap = new Map<string, CommandConflict>();
  readonly firstEncounters = new Map<string, SlashCommand>();

  get finalCommands(): SlashCommand[] {
    return Array.from(this.commandMap.values());
  }

  get conflicts(): CommandConflict[] {
    return Array.from(this.conflictsMap.values());
  }
}

/**
 * Resolves name conflicts among slash commands.
 *
 * Rules:
 * 1. Built-in commands always keep the original name.
 * 2. Already source-qualified plugin commands keep that qualified name. MCP
 *    prompts live in the isolated `mcp__server__prompt` namespace and can
 *    never collide with other command sources, so they need no handling here.
 * 3. Other non-built-in commands are renamed with a source prefix or suffix.
 * 4. Same-plugin command/skill duplicates collapse to the command.
 */
// スラッシュコマンドの名前の競合を解消する。
// 規則
// 1. 組み込みコマンドは常に元の名前を使う。
// 2. 提供元が付いたプラグインコマンドはその名前を維持する。
// MCP プロンプトには専用の `mcp__server__prompt` 名前
// 空間があり、他の提供元と競合しないので、ここで処理する必要はない。
// 3. 他の非組み込みコマンドには提供元を表す接頭辞か接尾辞を付ける。
// 4. 同じプラグイン内でコマンドとスキルの名前が重なった場合は、コマンドを採用する。
export class SlashCommandResolver {
  /**
   * Orchestrates conflict resolution by applying renaming rules to ensures
   * every command has a unique name.
   */
  // 命名規則に従って競合を解消し、すべてのコマンドに
  // 一意の名前を割り当てる。
  // 【補足】入力配列の順に 1 件ずつ処理する。初出の名前ならそのまま登録し、既出なら handleConflict() で
  // 改名後の名前を決める（null が返ったらそのコマンドは登録しない）。登録時は `{ ...cmd, name }` で
  // 新しいオブジェクトを作るので、入力のコマンドオブジェクト自体は変更されない（イミュータブルな扱い）。
  // 【注意: 実装との差異】JSDoc の "to ensures" は英語の誤記（to ensure）。
  static resolve(allCommands: SlashCommand[]): {
    finalCommands: SlashCommand[];
    conflicts: CommandConflict[];
  } {
    const registry = new CommandRegistry();

    for (const cmd of allCommands) {
      const originalName = cmd.name;
      let finalName = originalName;

      // Plugin skills and commands already carry their `pluginName:` prefix
      // from SkillManager / loadPluginCommands. The resolver only handles
      // name *collisions* — it never proactively adds prefixes.
      // プラグインのスキルとコマンドには、SkillManager /
      // loadPluginCommands が既に `pluginName:` を付けている。
      // ここで新たに接頭辞を付けるのは、名前が競合した場合だけ。
      if (registry.firstEncounters.has(originalName)) {
        // We've already seen a command with this name, so resolve the conflict.
        // この名前のコマンドは既に登録されているため、競合を解消する。
        const resolvedName = this.handleConflict(cmd, registry);
        if (resolvedName === null) {
          continue;
        }
        finalName = resolvedName;
      } else {
        // Track the first claimant to report them as the conflict reason later.
        // 後で競合の相手を示せるよう、最初にこの名前を使ったコマンドを記録する。
        registry.firstEncounters.set(originalName, cmd);
      }

      // Store under final name, ensuring the command object reflects it.
      // コマンドオブジェクトにも最終的な名前を反映し、その名前で登録する。
      registry.commandMap.set(finalName, {
        ...cmd,
        name: finalName,
      });
    }

    return {
      finalCommands: registry.finalCommands,
      conflicts: registry.conflicts,
    };
  }

  /**
   * Resolves a name collision by deciding which command keeps the name and which is renamed.
   *
   * @param incoming The command currently being processed that has a name collision.
   * @param registry The internal state of the resolution process.
   * @returns The final name to be assigned to the `incoming` command.
   */
  // 競合したコマンドのうち、どちらが名前を維持し、どちらを改名するかを決める。
  // 引数：incoming：処理中の、名前が競合しているコマンド。
  // 引数：registry：名前解決処理の内部状態。
  // 戻り値：`incoming` コマンドに割り当てる最終的な名前。
  // 【補足】戻り値が null のときは incoming を登録しない（同一プラグインのスキルがコマンドに負けた場合）。
  // 判定の順序:
  //   1. 同一プラグイン内のコマンドとスキルの重複 → コマンドを優先（resolveSamePluginCommandSkillConflict）
  //   2. incoming が組み込み → incoming が名前を取り、既存の所有者を改名
  //   3. それ以外 → incoming を接頭辞付きに改名し、既存の所有者も（組み込みや提供元付きでなければ）改名
  // `firstEncounters.get(...)!` の `!` は非 null アサーション（既出と確認済みなので必ず存在する）。
  private static handleConflict(
    incoming: SlashCommand,
    registry: CommandRegistry,
  ): string | null {
    const collidingName = incoming.name;
    const originalClaimant = registry.firstEncounters.get(collidingName)!;
    const currentOwner = registry.commandMap.get(collidingName);

    const samePluginResolution = this.resolveSamePluginCommandSkillConflict(
      collidingName,
      incoming,
      currentOwner,
      registry,
    );
    if (samePluginResolution !== undefined) {
      return samePluginResolution;
    }

    // Incoming built-in takes priority. Prefix any existing owner.
    // 新しく来た組み込みコマンドを優先し、既に同名で登録されているコマンドに接頭辞を付ける。
    if (incoming.kind === CommandKind.BUILT_IN) {
      this.prefixExistingCommand(collidingName, incoming, registry);
      return collidingName;
    }

    // Incoming non-built-in is renamed to its source-prefixed version.
    // 新しく来た非組み込みコマンドには、提供元の接頭辞を付ける。
    const renamedName = this.getRenamedName(
      incoming.name,
      this.getPrefix(incoming),
      registry.commandMap,
      incoming.kind,
    );
    this.trackConflict(
      registry.conflictsMap,
      collidingName,
      originalClaimant,
      incoming,
      renamedName,
    );

    // Prefix current owner as well if it isn't a built-in.
    // 先に登録されている側も、組み込みであれば元の名前を維持し、それ以外なら接頭辞を付ける。
    this.prefixExistingCommand(collidingName, incoming, registry);

    return renamedName;
  }

  /**
   * Safely renames the command currently occupying a name in the registry.
   *
   * @param name The name of the command to prefix.
   * @param reason The incoming command that is causing the prefixing.
   * @param registry The internal state of the resolution process.
   */
  // レジストリでその名前を使用中のコマンドを安全に改名する。
  // 引数：name：接頭辞を付けるコマンドの名前。
  // 引数：reason：追加に伴い既存の名前に接頭辞が必要になったコマンド。
  // 引数：registry：名前解決処理の内部状態。
  private static prefixExistingCommand(
    name: string,
    reason: SlashCommand,
    registry: CommandRegistry,
  ): void {
    const currentOwner = registry.commandMap.get(name);

    // Only non-built-in commands can be prefixed.
    // 接頭辞を付けられるのは非組み込みコマンドだけ。
    if (!currentOwner || currentOwner.kind === CommandKind.BUILT_IN) {
      return;
    }

    // If the current owner already carries its source-qualified name
    // (`plugin:command`), leave it in place and rename only the incoming
    // command. This prevents a later workflow/dynamic collision from pushing
    // an already-qualified plugin command to `plugin:command1`.
    // Note: this only protects the first-encountered owner, so it relies on
    // qualified sources (skills, plugin commands) being loaded before
    // unqualified ones (workflow, dynamic) in the loader order.
    // MCP prompts are exempt from conflict handling entirely: they live in
    // the `mcp__server__prompt` namespace and can never collide with other
    // command sources.
    // 先に登録されたコマンドの名前に既に提供元が付いている場合（
    // `plugin:command`）、その名前を維持し、後から来た側だけを
    // 改名する。これにより、後からワークフローや動的コマンドと競合して
    // も `plugin:command1` に変更されない。
    // この例外で保護されるのは先に登録された側だけ。そのため、
    // 提供元付きのスキルやプラグインコマンドを、提供元の付かないワーク
    // フローや動的コマンドより先に読み込む必要がある。
    // MCP プロンプトは専用の `mcp__server__prompt`
    // 名前空間にあり、他の提供元のコマンドと競合しないため、
    // 競合解決の対象外。
    if (
      reason.kind !== CommandKind.BUILT_IN &&
      this.isAlreadySourceQualified(currentOwner)
    ) {
      return;
    }

    // Determine the new name for the owner using its source prefix.
    // 先に登録されたコマンドの提供元を接頭辞にして、新しい名前を決める。
    const renamedName = this.getRenamedName(
      currentOwner.name,
      this.getPrefix(currentOwner),
      registry.commandMap,
      currentOwner.kind,
    );

    // Update the registry: remove the old name and add the owner under the new name.
    // レジストリから旧名を削除し、先に登録されたコマンドを新しい名前で登録し直す。
    registry.commandMap.delete(name);
    const renamedOwner = { ...currentOwner, name: renamedName };
    registry.commandMap.set(renamedName, renamedOwner);

    // Record the conflict so the user can be notified of the prefixing.
    // 接頭辞を付けたことをユーザーに通知できるよう、競合を記録する。
    this.trackConflict(
      registry.conflictsMap,
      name,
      reason,
      currentOwner,
      renamedName,
    );
  }

  /**
   * Generates a unique name using numeric suffixes if needed.
   */
  // 必要に応じて数値の接尾辞を付け、一意の名前を生成する。
  // 【補足】区切り文字はスキルなら ':'（例: myplugin:review）、それ以外は '.'（例: workflow.deploy）。
  // PLUGIN 種別も '.' になる点に注意（プラグインコマンドは通常読み込み時点で `plugin:` 付きのため、ここに来るのは例外的）。
  private static getRenamedName(
    name: string,
    prefix: string | undefined,
    commandMap: Map<string, SlashCommand>,
    kind?: CommandKind,
  ): string {
    const isPluginPrefix = kind === CommandKind.SKILL;
    const separator = isPluginPrefix ? ':' : '.';
    const base = prefix ? `${prefix}${separator}${name}` : name;
    let renamedName = base;
    let suffix = 1;

    while (commandMap.has(renamedName)) {
      renamedName = `${base}${suffix}`;
      suffix++;
    }
    return renamedName;
  }

  /**
   * Returns a suitable prefix for a conflicting command.
   * Returns undefined if the name already carries its source prefix
   * (plugin skills/commands are prefixed at load time by SkillManager /
   * loadPluginCommands, so re-prefixing would produce duplicates).
   */
  // 競合したコマンドに適した接頭辞を返す。
  // 既に提供元の接頭辞が付いていれば undefined を返す。
  // プラグインのスキルやコマンドには読み込み時に SkillManager /
  // loadPluginCommands が接頭辞を付けるため、重ねて付けると重複する。
  private static getPrefix(cmd: SlashCommand): string | undefined {
    switch (cmd.kind) {
      case CommandKind.SKILL:
      case CommandKind.PLUGIN: {
        const prefix = cmd.pluginName;
        // Already prefixed at load time — don't double-prefix
        // 読み込み時に付けた接頭辞を重ねて付けない。
        if (prefix && cmd.name.startsWith(`${prefix}:`)) return undefined;
        return prefix;
      }
      case CommandKind.WORKFLOW:
        return 'workflow';
      case CommandKind.DYNAMIC:
        return 'dynamic';
      default:
        return undefined;
    }
  }

  /**
   * Same-plugin command/skill duplication is a plugin composition detail, not
   * a user-facing slash-command conflict. Plugin command files shadow
   * same-named plugin skills.
   */
  // 同じプラグインのコマンドとスキルが同名であることはプラグイン内部の構成上の事情で
  // あり、スラッシュコマンドの競合としては表示しない。コマンドファイルを
  // 同名のスキルより優先する。
  // 【補足】戻り値は 3 状態: string（incoming を元の名前で登録＝既存スキルを上書き）、
  // null（incoming のスキルを捨てる）、undefined（この規則の対象外。通常の衝突処理へ進む）。
  // TypeScript では null と undefined が別の値として区別されるので、このような 3 値の戻り値を作れる。
  private static resolveSamePluginCommandSkillConflict(
    name: string,
    incoming: SlashCommand,
    currentOwner: SlashCommand | undefined,
    registry: CommandRegistry,
  ): string | null | undefined {
    if (
      !currentOwner ||
      !incoming.pluginName ||
      incoming.pluginName !== currentOwner.pluginName
    ) {
      return undefined;
    }

    const incomingIsPluginCommand = incoming.kind === CommandKind.PLUGIN;
    const incomingIsSkill = incoming.kind === CommandKind.SKILL;
    const currentIsPluginCommand = currentOwner.kind === CommandKind.PLUGIN;
    const currentIsSkill = currentOwner.kind === CommandKind.SKILL;

    if (incomingIsPluginCommand && currentIsSkill) {
      registry.firstEncounters.set(name, incoming);
      return name;
    }

    if (incomingIsSkill && currentIsPluginCommand) {
      return null;
    }

    return undefined;
  }

  // 【補足】スキル/プラグインコマンドで、名前が既に `プラグイン名:` で始まっているか（提供元付きの名前か）を判定する。
  private static isAlreadySourceQualified(cmd: SlashCommand): boolean {
    switch (cmd.kind) {
      case CommandKind.SKILL:
      case CommandKind.PLUGIN:
        return Boolean(
          cmd.pluginName && cmd.name.startsWith(`${cmd.pluginName}:`),
        );
      default:
        return false;
    }
  }

  /**
   * Logs a conflict event.
   */
  // 競合が発生したことをログに記録する。
  // 【注意: 実装との差異】実際にはログ出力はせず、conflictsMap に衝突記録を追加するだけ。
  // 利用者への通知は CommandService.emitConflictEvents() → SlashCommandConflictHandler が行う。
  private static trackConflict(
    conflictsMap: Map<string, CommandConflict>,
    originalName: string,
    reason: SlashCommand,
    displacedCommand: SlashCommand,
    renamedTo: string,
  ) {
    if (!conflictsMap.has(originalName)) {
      conflictsMap.set(originalName, {
        name: originalName,
        losers: [],
      });
    }

    conflictsMap.get(originalName)!.losers.push({
      command: displacedCommand,
      renamedTo,
      reason,
    });
  }
}
