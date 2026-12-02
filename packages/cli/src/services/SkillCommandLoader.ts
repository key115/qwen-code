/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー（~/.qwen/skills）・プロジェクト（.qwen/skills）・拡張機能の
// スキルを `/<スキル名>` のスラッシュコマンドとして公開するローダー（同梱スキルは BundledSkillLoader.ts）。
// - スキル一覧は core の SkillManager.listSkills({ level }) から取得し、設定 skills.disabled 等で絞り込む。
// - 実行時はスキル本文を LLM 向けに組み立て、`submit_prompt` を返して送信させる（BundledSkillLoader と同じ流れ）。
// - 呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts / ui/opentui/slash-dispatch.ts /
//   nonInteractiveCliCommands.ts。recordAutoSkillCommandUsage() はコマンド実行後に slashCommandProcessor.ts /
//   ui/opentui/commands-dispatch.ts / nonInteractiveCliCommands.ts から呼ばれる。
import type { Config } from '@qwen-code/qwen-code-core';
import {
  getTurnSkillSnapshot,
  getSkillSource,
  createDebugLogger,
  appendToLastTextPart,
  buildSkillLlmContent,
  applySkillSideEffects,
  recordAutoSkillUsage,
} from '@qwen-code/qwen-code-core';
import { dirname } from 'node:path';
import type { ICommandLoader } from './types.js';
import {
  writeSkillArgs,
  clearSkillArgs,
  staleArgsWarning,
  skillArgsNote,
  skillArgsPath,
} from './skill-args-file.js';
import type {
  SlashCommand,
  SlashCommandActionReturn,
  CommandSource,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { t } from '../i18n/index.js';
import { extensionOwnerLabel } from './commandMetadata.js';

const debugLogger = createDebugLogger('SKILL_COMMAND_LOADER');

// 【補足】ユーザーがスラッシュコマンドでプロジェクトスキルを実行したことを記録する。
// core の recordAutoSkillUsage()（packages/core/src/skills/skill-curator.ts）に委譲し、
// 自動生成・管理されるスキルの「最終利用」状態を更新する（使われないスキルの整理判断に使われる）。
// project レベル以外、ファイルパスなし、実行サンドボックス有効時は何もしない。失敗は警告ログのみで握りつぶす
// （呼び出し側も `void` で投げっぱなしにしており、コマンド実行を妨げないため）。
export async function recordAutoSkillCommandUsage(
  config: Config | null,
  command: SlashCommand,
): Promise<void> {
  const detail = command.skillDetail;
  if (
    !config ||
    config.getShellExecutionSandbox?.() ||
    detail?.level !== 'project' ||
    !detail.filePath
  ) {
    return;
  }
  try {
    await recordAutoSkillUsage(config.getProjectRoot(), {
      name: detail.name,
      level: 'project',
      filePath: detail.filePath,
    });
  } catch (error) {
    debugLogger.warn(
      `Failed to record auto-skill command usage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Loads user-level, project-level, and extension-level skills as slash
 * commands, making them directly invocable via /<skill-name>.
 *
 * - User/project skills: always model-invocable (same as bundled), unless
 *   disable-model-invocation is set.
 * - Extension skills: model-invocable only when description or whenToUse is
 *   present (same rule as plugin commands), unless disable-model-invocation
 *   is set.
 *
 * 日本語
 * ユーザーレベル・プロジェクトレベル・拡張機能レベルのスキルをスラッシュコマンドとして読み込み、
 * /<skill-name> で直接呼び出せるようにする。
 *
 * - ユーザー／プロジェクトのスキル: disable-model-invocation が設定されていない限り、常にモデルから
 *   呼び出し可能（同梱スキルと同じ）。
 * - 拡張機能のスキル: description か whenToUse があるときだけモデルから呼び出し可能（プラグインコマンドと
 *   同じ規則）。ただし disable-model-invocation が設定されていれば不可。
 */
export class SkillCommandLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (this.config?.getBareMode?.()) {
      debugLogger.debug('Bare mode enabled, skipping skill commands');
      return [];
    }

    const skillManager = this.config?.getSkillManager();
    if (!skillManager) {
      debugLogger.debug('SkillManager not available, skipping skill commands');
      return [];
    }

    try {
      // 【補足】3 レベルを並列取得し、配列の分割代入（destructuring）で受け取る。順序 user → project → extension。
      const [userSkills, projectSkills, extensionSkills] = await Promise.all([
        skillManager.listSkills({ level: 'user' }),
        skillManager.listSkills({ level: 'project' }),
        skillManager.listSkills({ level: 'extension' }),
      ]);

      const allSkills = [...userSkills, ...projectSkills, ...extensionSkills];

      // Filter by source here; a global denylist would also hide unrelated
      // commands or skills with the same name.
      // ソース単位でここで絞り込む。グローバルな拒否リストにすると、同名の無関係なコマンドや
      // スキルまで隠してしまうため。
      const visibleSkills = allSkills.filter(
        (skill) => this.config?.isSkillEnabled(skill) ?? true,
      );
      const nonUserInvocableCount = visibleSkills.filter(
        (skill) => skill.userInvocable === false,
      ).length;

      debugLogger.debug(
        `Loaded ${userSkills.length} user + ${projectSkills.length} project + ${extensionSkills.length} extension skill(s) as slash commands; ${allSkills.length - visibleSkills.length} disabled; ${nonUserInvocableCount} marked non-user-invocable`,
      );

      return visibleSkills.map((skill) => {
        const isExtension = skill.level === 'extension';

        // Extension skills need explicit description or whenToUse to be
        // model-invocable (same rule as plugin commands).
        // User/project skills are always model-invocable.
        // 拡張機能のスキルは、モデルから呼び出し可能にするには明示的な description か whenToUse が必要
        // （プラグインコマンドと同じ規則）。ユーザー／プロジェクトのスキルは常にモデルから呼び出し可能。
        const modelInvocable = skill.disableModelInvocation
          ? false
          : isExtension
            ? !!(skill.description || skill.whenToUse)
            : true;

        const sourceLabel = isExtension
          ? extensionOwnerLabel({
              name: skill.extensionName,
              displayName: skill.extensionDisplayName,
            })
          : skill.level === 'project'
            ? t('Project')
            : t('User');

        return {
          name: skill.name,
          description: skill.description,
          modelDescription: skill.description,
          kind: CommandKind.SKILL,
          source: (isExtension
            ? 'plugin-command'
            : 'skill-dir-command') as CommandSource,
          sourceLabel,
          sourceDetail: isExtension
            ? 'extension'
            : skill.level === 'project'
              ? 'project'
              : 'user',
          userInvocable: skill.userInvocable ?? true,
          modelInvocable,
          argumentHint: skill.argumentHint,
          whenToUse: skill.whenToUse,
          // 【補足】拡張機能スキルの場合のみ extensionName / authoredName（作者が付けた元の名前）を追加する。
          // authoredName は commandUtils.ts の commandRestrictionNames() で無効化リストとの照合に使われる。
          skillDetail: {
            name: skill.name,
            description: skill.description,
            body: skill.body,
            filePath: skill.filePath,
            level: skill.level,
            ...(isExtension && skill.extensionName
              ? {
                  extensionName: skill.extensionName,
                  authoredName: skill.authoredName,
                }
              : {}),
          },
          // 【補足】実行時処理。ターン固定のスキルスナップショットがあれば、名前・レベル・拡張機能名が
          // 一致するスキルを探す。BundledSkillLoader と異なり、見つからなければ（そのターンに存在しない）エラーにする。
          action: async (context, _args): Promise<SlashCommandActionReturn> => {
            const snapshot = getTurnSkillSnapshot();
            const selected = snapshot
              ? snapshot.skills.find(
                  (candidate) =>
                    candidate.name === skill.name &&
                    candidate.level === skill.level &&
                    candidate.extensionName === skill.extensionName,
                )
              : skill;
            if (!selected || selected.userInvocable === false) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Skill "${skill.name}" is unavailable in this turn.`,
              };
            }

            if (this.config?.getShellExecutionSandbox?.()) {
              return {
                type: 'message',
                messageType: 'error',
                content:
                  'Skill commands are not yet supported with tools.executionSandbox.',
              };
            }
            if (
              this.config &&
              !this.config.isSkillEnabled(getSkillSource(selected))
            ) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Skill "${skill.name}" is disabled.`,
              };
            }
            // Apply the skill's declared side effects — allowedTools and
            // frontmatter hooks — before its body is submitted, exactly as the
            // Skill tool does when the model invokes it. Registering only the
            // allowedTools here let a skill's PreToolUse gate silently fail
            // open on this path (#11067).
            //
            // 日本語
            // 本文を送信する前に、スキルが宣言した副作用（allowedTools と frontmatter のフック）を、
            // モデルがスキルを呼び出したときの Skill ツールとまったく同じように適用する。以前はここで
            // allowedTools だけを登録していたため、この経路ではスキルの PreToolUse ゲートが黙って
            // 素通り（fail open）になっていた（#11067）。
            await applySkillSideEffects(this.config, selected);

            const body = buildSkillLlmContent(
              dirname(selected.filePath),
              selected.body,
            );

            // See BundledSkillLoader: the arguments are written down for the
            // skill to read, rather than transcribed by the model, and a bare
            // invocation erases any prior record so its authority is not reused.
            //
            // 日本語
            // BundledSkillLoader を参照: 引数はモデルに書き写させるのではなく、スキルが読めるようにファイルへ
            // 書き出す。引数なしの呼び出しは以前の記録を消し、その権限が再利用されないようにする。
            const rawArgs = context.invocation?.args ?? '';
            let content;
            if (rawArgs) {
              content = appendToLastTextPart(
                [{ text: body }],
                context.invocation!.raw +
                  (writeSkillArgs(skill.name, rawArgs)
                    ? skillArgsNote(skillArgsPath(skill.name), rawArgs)
                    : ''),
              );
            } else {
              // See BundledSkillLoader: a failed revocation leaves the earlier
              // run's posting authority on disk, and the skill must be told.
              // BundledSkillLoader を参照: 取り消し（削除）に失敗すると以前の実行の投稿権限がディスクに
              // 残るため、スキルにそれを伝えなければならない。
              content = [{ text: body }];
              if (!clearSkillArgs(skill.name)) {
                content = appendToLastTextPart(content, staleArgsWarning());
              }
            }

            return {
              type: 'submit_prompt',
              content,
            };
          },
        };
      });
    } catch (error) {
      debugLogger.error('Failed to load skill commands:', error);
      return [];
    }
  }
}
