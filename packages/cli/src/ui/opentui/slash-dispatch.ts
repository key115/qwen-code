/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Interactive command loading for the OpenTUI renderer.
 *
 * Builds the slash-command registry exactly like the ink
 * `useSlashCommandProcessor` does — same loader stack (MCP prompts, built-ins,
 * bundled skills, skill dirs, saved workflows, file commands) and
 * `CommandService` — and registers the model-invocable provider/executor on the
 * config. Command dispatch itself lives in `OpenTuiSlashDispatcher`
 * (`commands-dispatch.ts`), reached through `OpenTuiSlashGateway`.
 *
 * 日本語
 * OpenTUI レンダラー用の対話コマンド読み込み。
 *
 * ink の `useSlashCommandProcessor` とまったく同じ方法でスラッシュコマンドのレジストリを構築する。
 * つまり同じローダー群（MCP プロンプト、組み込みコマンド、同梱スキル、スキルディレクトリ、
 * 保存済みワークフロー、ファイルコマンド）と `CommandService` を使い、さらにモデルから呼び出せる
 * コマンドの提供関数（provider）と実行関数（executor）を config に登録する。
 * コマンドの実行（ディスパッチ）自体は `OpenTuiSlashDispatcher`（`commands-dispatch.ts`）にあり、
 * `OpenTuiSlashGateway` 経由で呼ばれる。
 */

// 【補足】このファイルの役割: `/xxx` 形式のスラッシュコマンド一覧を読み込み、同時に
// 「LLM（SkillTool）がコマンドをツールとして呼べる」ようにするためのコールバックを Config に登録する。
// 主な呼び出し元: input-prompt.tsx（/ 補完候補の読み込み）、commands-dispatch.ts（コマンド実行時の一覧取得）。
import type { Config } from '@qwen-code/qwen-code-core';
import type { SlashCommand } from '../commands/types.js';
import type { LoadedSettings } from '../../config/settings.js';
import { BuiltinCommandLoader } from '../../services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from '../../services/BundledSkillLoader.js';
import { FileCommandLoader } from '../../services/FileCommandLoader.js';
import { McpPromptLoader } from '../../services/McpPromptLoader.js';
import { SavedWorkflowLoader } from '../../services/saved-workflow-loader.js';
import { SkillCommandLoader } from '../../services/SkillCommandLoader.js';
import { CommandService } from '../../services/CommandService.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { ensureConfigInitialized } from './live-session.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from '../../utils/userPromptExpansionHook.js';

// 【補足】UserPromptExpansion フック（コマンドがプロンプトに展開されるときに走るユーザー定義フック）が
// 有効かどうか。`?.()` はメソッドが存在しないとき（テスト用の簡易 Config 等）に呼び出しを省く書き方。
function hasUserPromptExpansionHooks(config: Config | null): boolean {
  return (
    !!config &&
    !config.getDisableAllHooks?.() &&
    (config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  );
}

/**
 * Builds the interactive command list exactly like the ink processor does
 * (same loader order, same disabled-command denylist, same mode filter), and
 * registers the model-invocable commands provider/executor on the config
 * (ink loader-effect parity): without them the startup snapshot and per-turn
 * drain miss bundled skills, file commands, and MCP prompts, and SkillTool
 * cannot invoke model-invocable commands that are not file-based skills.
 *
 * 日本語
 * ink のプロセッサーとまったく同じ方法（同じローダー順、同じ無効化コマンドの拒否リスト、
 * 同じモードフィルター）で対話用コマンド一覧を構築し、モデルから呼び出せるコマンドの
 * provider/executor を config に登録する（ink のローダー effect と同等）。これらが無いと、
 * 起動時のスナップショットとターンごとの差分取り込み（drain）で同梱スキル・ファイルコマンド・
 * MCP プロンプトが漏れ、SkillTool はファイルベースのスキル以外のモデル呼び出し可能コマンドを実行できない。
 *
 * 【補足】引数: config（null なら設定無しで組み込みコマンドのみ）、signal（読み込み/実行の中断用
 * AbortSignal）、settings（コマンド実行コンテキストに渡すユーザー設定）。
 * 戻り値は interactive モードで使えるコマンドの読み取り専用配列。
 */
export async function loadInteractiveCommands(
  config: Config | null,
  signal?: AbortSignal,
  settings?: LoadedSettings | null,
): Promise<readonly SlashCommand[]> {
  let mods = getInteractiveModSession(config);
  // Skill/MCP/project commands need the config fully initialized (the skill
  // manager is created in initialize()); without this /skills errors and
  // skill commands are missing from /-completion.
  // スキル/MCP/プロジェクトのコマンドは config が完全に初期化されている必要がある
  // （スキルマネージャーは initialize() の中で作られる）。これが無いと /skills がエラーになり、
  // スキルコマンドが / 補完に出てこない。
  try {
    if (config) await ensureConfigInitialized(config);
  } catch {
    // Native initialization can fail before Mod startup is ever settled.
    // ネイティブ側の初期化は、Mod の起動処理が確定する前に失敗することがある。
    // 【補足】その場合は Mod 由来のコマンドローダーを使わずに続行する（他のコマンドは読み込める）。
    mods = undefined;
  }
  // 【補足】ローダーの並び順は ink 側と同一。後続の CommandService が名前の衝突を解決する際に
  // この順序が影響するため、変えてはいけない。`...(mods ? [mods] : [])` は mods があるときだけ要素を足す書き方。
  const loaders = [
    new McpPromptLoader(config),
    new BuiltinCommandLoader(config),
    new BundledSkillLoader(config),
    new SkillCommandLoader(config),
    new SavedWorkflowLoader(config),
    new FileCommandLoader(config),
    ...(mods ? [mods] : []),
  ];
  const disabled = config?.getDisabledSlashCommands() ?? [];
  const commandService = await CommandService.create(
    loaders,
    signal ?? new AbortController().signal,
    disabled.length > 0 ? new Set(disabled) : undefined,
  );
  // 【補足】config がある場合、LLM 側（core の SkillTool 等）がコマンドを列挙・実行するための
  // コールバックを登録する。provider は「名前と説明」の一覧を返し、executor は名前と引数を受け取って
  // コマンドを実行し、展開されたプロンプト文字列（またはエラー/ null）を返す。
  if (config) {
    config.setModelInvocableCommandsProvider(() =>
      commandService.getModelInvocableCommands().map((cmd) => ({
        name: cmd.name,
        description: cmd.modelDescription ?? cmd.description,
      })),
    );
    config.setModelInvocableCommandsExecutor(
      async (name: string, args: string = '') => {
        const commands = commandService.getModelInvocableCommands();
        const cmd = commands.find((c) => c.name === name);
        if (!cmd?.action) return null;
        // Build a minimal context; submit_prompt actions only need
        // invocation + services.config, not UI state.
        // 最小限のコンテキストを作る。submit_prompt を返すアクションに必要なのは
        // invocation と services.config だけで、UI の状態は不要。
        // 【補足】`as unknown as Parameters<typeof cmd.action>[0]` は、完全な CommandContext 型を
        // 満たさないオブジェクトを型チェックを迂回して渡すための二段キャスト。
        const minimalContext = {
          executionMode: 'non_interactive' as const,
          invocation: {
            raw: args ? `/${name} ${args}` : `/${name}`,
            name,
            args,
          },
          services: { config, settings: settings ?? null, logger: null },
        } as unknown as Parameters<typeof cmd.action>[0];
        const result = await cmd.action(minimalContext, args);
        if (!result || result.type !== 'submit_prompt') return null;
        // 【補足】後続の流れ: (1) フックがあれば UserPromptExpansion イベントを発火、
        // (2) ユーザーが中断していればキャンセルエラー、(3) フックがブロックしたらブロック理由のエラー、
        // (4) フックの追加コンテキストをプロンプトに付け足し、(5) 文字列/パーツ配列を文字列にして返す。
        const output = hasUserPromptExpansionHooks(config)
          ? await config
              .getHookSystem()
              ?.fireUserPromptExpansionEvent(
                name,
                args,
                serializeUserPromptExpansionPrompt(result.content),
                signal ?? new AbortController().signal,
              )
          : undefined;
        if (signal?.aborted) {
          return { error: 'Skill execution cancelled by user.' };
        }
        if (output) {
          const blockingError = output.getBlockingError();
          if (blockingError.blocked || output.shouldStopExecution()) {
            return {
              error: formatUserPromptExpansionBlockedMessage(
                blockingError.reason || output.getEffectiveReason(),
              ),
            };
          }
        }
        const content = appendUserPromptExpansionAdditionalContext(
          result.content,
          output?.getAdditionalContext(),
        );
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content
            .map((p) =>
              typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''),
            )
            .join('');
        }
        return null;
      },
    );
  }
  return commandService.getCommandsForMode('interactive');
}
