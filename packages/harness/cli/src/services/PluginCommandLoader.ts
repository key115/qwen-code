/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 有効なプラグインが提供するコマンド（Markdown のコマンド定義）を
// スラッシュコマンドに変換するローダー。実行すると、変数・引数を展開したコマンド本文を
// ユーザープロンプトとしてモデルに送る（submit_prompt）。
// 主な呼び出し元: CommandService.create() に渡すローダーとして、src/ui/hooks/slashCommandProcessor.ts と
// src/nonInteractiveCliCommands.ts で生成される。
// 関連: core 側の loadAllPluginCommands()（定義の読み込み）、PluginCommandLifecycle（実行の記録・Hook 通知）、
// SkillCommandLoader.ts（fork 型のプラグインコマンドはこちらが扱う）。
import {
  type Config,
  loadAllPluginCommands,
  type PluginCommandDefinition,
  substitutePluginVariables,
  substituteArguments,
  pickQueryOverrides,
  isWorkflowSkill,
  ENV_SKILL_SESSION_ID,
  PluginCommandLifecycle,
  readPluginMarketplaceMetadata,
} from '@qwen-code/core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { type ICommandLoader } from './types.js';

/**
 * Loads plugin commands as slash commands.
 *
 * Scans all enabled plugins for command definitions (markdown files in
 * commands/ directories or manifest-declared commands) and converts them
 * into executable SlashCommand objects.
 *
 * Only `context === 'inline'` file-backed plugin commands are surfaced here.
 * Fork-context plugin commands are converted to `SkillDefinition` records and
 * registered via `SkillManager`; `SkillCommandLoader` then surfaces them as
 * `CommandKind.PLUGIN` slash commands routed through the skill fork pipeline
 * (tool execution, allowedTools enforcement, agent selection).
 */
// プラグインのコマンドをスラッシュコマンドとして読み込む。
// 有効な全プラグインからコマンド定義（commands/ 内の Markdown、
// またはマニフェスト内の宣言）を探し、実行できる SlashCommand
// オブジェクトに変換する。
// ここで公開するのは、ファイルに定義した `context === 'inline'` のプラグインコマンドだけ。
// 別セッションで実行するプラグインコマンドは `SkillDefinition` に変換して
// `SkillManager` に登録する。`SkillCommandLoader` が
// `CommandKind.PLUGIN` のスラッシュコマンドとして公開し、スキルの別セッションの
// 実行処理（ツール実行、allowedTools の適用、エージェント選択）に渡す。
export class PluginCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  // 【補足】除外条件（filter の連鎖）:
  //   1. context が 'fork'（別セッション実行）のもの → SkillCommandLoader が扱う
  //   2. 同名のスキルがワークフロー型スキルのもの → WorkflowCommandLoader が扱う【推測】
  //   3. user-invocable: false のもの → 利用者が直接呼ぶコマンドではない
  // toSlashCommand() はマーケットプレイスのメタデータ読み込みで非同期なので、Promise.all でまとめて待つ。
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    const commands: SlashCommand[] = [];

    // Load file-based commands from external plugins. Fork commands are
    // handled by SkillCommandLoader after SkillManager registration, so we
    // filter them out here to avoid duplicate surfaces.
    // 外部プラグインからファイルベースのコマンドを読み込む。別セッションで実行する
    // コマンドは SkillManager の登録後に SkillCommandLoader が
    // 扱うため、ここでは除外して表示の重複を防ぐ。
    if (this.config) {
      const config = this.config;
      const plugins = config.getEnabledPlugins();
      if (plugins.length > 0) {
        const commandDefs = loadAllPluginCommands(plugins);
        commands.push(
          ...(await Promise.all(
            commandDefs
              .filter((def) => def.context !== 'fork')
              .filter((def) =>
                !isWorkflowSkill(config.getSkillManager().getSkill(def.name)),
              )
              // Hide commands explicitly marked user-invocable: false.
              // undefined or true means visible.
              // user-invocable: false と明示したコマンドを非表示にする。
              // undefined または true なら表示する。
              .filter((def) => def.userInvocable !== false)
              .map((def) => this.toSlashCommand(def)),
          )),
        );
      }
    }

    return commands;
  }

  // 【補足】コマンド定義 1 件を SlashCommand に変換する。plugin はマーケットプレイス由来のメタデータで、
  // 実行記録（PluginCommandLifecycle）にプラグインの出自を残すために使う。
  // action 内の `this.config!` は非 null アサーション。loadCommands は config がある場合だけこのメソッドを呼ぶので安全。
  private async toSlashCommand(
    def: PluginCommandDefinition,
  ): Promise<SlashCommand> {
    const plugin = await readPluginMarketplaceMetadata(def.pluginRoot);

    return {
      name: def.name,
      ...(def.displayName ? { displayName: def.displayName } : {}),
      description: def.description,
      kind: CommandKind.PLUGIN,
      autoExecute: true,
      pluginName: def.pluginName,
      argumentHint: def.argumentHint,
      action: async (_context, args) => {
        const lifecycle = new PluginCommandLifecycle(
          this.config!,
          def.name,
          plugin,
          // 本地插件可能没有商城元数据，仍需传入加载时已确定的插件名称。
          // ローカルのプラグインにはマーケットプレイスのメタデータが無いこともあるので、読み込み時に確定したプラグイン名も渡す。
          def.pluginName,
        );

        try {
          const trimmedArgs = args.trim();

          // Inline execution: submit the substituted command body as a synthetic
          // user prompt; allowedTools / model / effort flow through as a
          // query-scoped overlay.
          // インライン実行では、置換後のコマンド本文をユーザープロンプトとして送る。
          // allowedTools / model / effort はこの問い合わせに
          // 限った上書きとして適用する。
          const content = this.resolveContentWithArgs(
            def,
            trimmedArgs,
          );

          // 这里只记录命令展开结果，后续模型执行的结果不计入本次插件激活。
          // ここで記録するのはコマンド本文の展開結果だけ。その後のモデル実行の結果は、今回のプラグイン起動には含めない。
          // 【補足】展開に失敗した場合は catch で lifecycle.fail() を記録してから例外を投げ直す。
          await lifecycle.succeed(content);

          return {
            type: 'submit_prompt',
            content,
            isMeta: true,
            ...pickQueryOverrides(def),
          };
        } catch (error) {
          await lifecycle.fail(error);
          throw error;
        }
      },
    };
  }

  /**
   * Resolve the branded plugin root/data variables (and the
   * `${CLAUDE_*}` aliases — including `${CLAUDE_SESSION_ID}` for upstream
   * plugins) in a plugin command's content at execution time. The
   * branded session variable is handled by
   * {@link resolveContentWithArgs} so it works even for legacy in-tree
   * commands without a plugin root.
   */
  // 実行時にプラグインコマンド本文のブランド別ルート・データ
  // 変数を展開する。上流プラグインの `${CLAUDE_SESSION_ID}` を
  // 含む `${CLAUDE_*}` の別名にも対応する。
  // ブランド別のセッション変数は
  // resolveContentWithArgs で処理するため、
  // プラグインルートを持たない従来のツリー内コマンドでも使える。
  private resolveContent(def: PluginCommandDefinition): string {
    if (!def.pluginRoot) return def.content;
    return substitutePluginVariables(def.content, {
      path: def.pluginRoot,
      pluginId: def.pluginId,
      sessionId: this.config?.getSessionId(),
    });
  }

  /**
   * Full resolution pipeline applied at command-invocation time:
   *   1. plugin path / data variables (incl. ${CLAUDE_SESSION_ID})
   *   2. argument substitution ($ARGUMENTS, $0, named args)
   *   3. Branded session variable
   */
  // コマンドを呼び出したときに適用する展開の順序。
  // 1. プラグインのパスとデータの変数（${CLAUDE_SESSION_ID} を含む）。
  // 2. 引数の置換（$ARGUMENTS、$0、名前付き引数）。
  // 3. ブランド別のセッション変数。
  // 【補足】例: 本文 "Review ${CLAUDE_PLUGIN_ROOT}/rules.md for $ARGUMENTS" に引数 "src/" を渡すと、
  // プラグインのパスと引数が埋め込まれた文字列になる（変数名の正確な一覧は core の substitutePluginVariables を参照）。
  // 3 段目の ENV_SKILL_SESSION_ID はブランド接頭辞付きの SESSION_ID 変数名（core/src/config/brand.ts）。
  // replaceAll の第 2 引数を関数にしているのは、sessionId 中の '$' が置換パターン（$& など）として解釈されないようにするため。
  private resolveContentWithArgs(
    def: PluginCommandDefinition,
    args: string,
  ): string {
    let content = this.resolveContent(def);
    content = substituteArguments(content, args, true, def.argNames ?? []);
    const sessionId = this.config?.getSessionId() ?? '';
    if (sessionId) {
      content = content.replaceAll('${' + ENV_SKILL_SESSION_ID + '}', () => sessionId);
    }
    return content;
  }
}
