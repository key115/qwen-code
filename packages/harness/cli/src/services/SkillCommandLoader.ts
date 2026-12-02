/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type Message,
  activateInlineSkill,
  executeForkedSkillDirect,
  createUserMessage,
  pickQueryOverrides,
  isWorkflowSkill,
  SkillCallLifecycle,
} from '@qwen-code/core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { type ICommandLoader } from './types.js';

/**
 * Loads Agent Skills as slash commands.
 */
// Agent Skills をスラッシュコマンドとして読み込む。
export class SkillCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  /**
   * Discovers all available skills from the SkillManager and converts
   * them into executable slash commands.
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).
   * @returns A promise that resolves to an array of `SlashCommand` objects.
   */
  // SkillManager から利用可能なスキルをすべて検出し、
  // 実行できるスラッシュコマンドに変換する。
  // 引数：_signal：中止用の AbortSignal。この同期ローダーでは使わない。
  // 戻り値：`SlashCommand` 配列に解決する Promise。
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (!this.config || !this.config.isSkillsSupportEnabled()) {
      return [];
    }

    const skillManager = this.config.getSkillManager();
    if (!skillManager || !skillManager.isAdminEnabled()) {
      return [];
    }

    // Convert all displayable skills into slash commands.
    // 表示可能なすべてのスキルをスラッシュコマンドに変換する。
    const skills = skillManager.getDisplayableSkills().filter(skill => !isWorkflowSkill(skill));

    return skills.map((skill) => {
      const commandName = skill.name;
      const isPluginCommand = skill.kind === 'plugin-command';
      return {
        name: commandName,
        ...(skill.displayName ? { displayName: skill.displayName } : {}),
        description: skill.description || `Activate the ${skill.name} skill`,
        kind: isPluginCommand ? CommandKind.PLUGIN : CommandKind.SKILL,
        source: skill.source,
        autoExecute: true,
        pluginName: skill.pluginName,
        argumentHint: skill.argumentHint,
        argNames: skill.arguments?.length
          ? skill.arguments.map((a) => a.name)
          : undefined,
        action: async (context, args) => {
          const call = new SkillCallLifecycle(
            this.config!,
            { skill: skill.name, args: args.trim() || undefined },
            'slash_command',
          );

          try {
            // slash 激活不经过工具调度器，在实际注入内容的位置补齐激活 Hook。
            await call.pre();
            const trimmedArgs =
              (call.input['args'] as string | undefined) ?? '';

            const skillDef = skillManager.getSkill(String(call.input['skill']));
            if (
              !skillDef ||
              skillDef.disabled ||
              skillDef.userInvocable === false ||
              isWorkflowSkill(skillDef)
            )
              throw new Error('Requested skill is unavailable.');
            if (skillDef?.context === 'fork') {
              // TODO: CommandContext doesn't expose an AbortSignal; use a timeout
              // as a safety net. If the action signature gains a signal, compose it
              // with AbortSignal.any() so user cancellation stops the fork.
              // TODO: CommandContext は AbortSignal を公開していないため、
              // 念のためタイムアウトを使う。将来アクションからシグナルを受け取るようになったら、
              // AbortSignal.any() で合わせ、ユーザーの取り消しで別セッションの実行も止める。
              const resultText = await executeForkedSkillDirect(
                this.config!,
                skillDef,
                trimmedArgs.length > 0 ? trimmedArgs : undefined,
                AbortSignal.timeout(600_000),
                undefined,
                undefined,
                call,
              );
              return {
                type: 'local_command_result' as const,
                text: resultText,
              };
            }

            // Inline skills: activate directly.
            // Arguments are passed deterministically — never through model inference.
            // インラインのスキルは直接有効化する。
            // 引数はモデルの推論に任せず、決まった方法で引き渡す。
            call.stage = 'preparation';
            const outcome = await activateInlineSkill(
              this.config!,
              skillDef.name,
              trimmedArgs.length > 0 ? trimmedArgs : undefined,
              { skipDisableModelInvocationCheck: true, isSlashCommand: true },
            );

            if (!outcome.ok) {
              await call.fail(new Error(outcome.error.errorMessage));
              return {
                type: 'message',
                messageType: 'error' as const,
                content: outcome.error.errorMessage,
              };
            }

            call.markInjected();
            await call.succeed({
              success: true,
              commandName: skillDef.name,
              status: 'inline'
            });

            // Show activation feedback in TUI before submitting the prompt.
            // The submit_prompt path hides the raw content from display, so
            // without this the user would see no indication that the skill
            // was activated.
            // プロンプトを送る前に、スキルを有効にしたことを TUI に表示する。
            // submit_prompt の経路では元の本文を表示しないので、
            // この通知がないと利用者はスキルが有効になったことを
            // 確認できない。
            context.ui.addItem(
              { type: 'info', text: outcome.result.returnDisplay },
              Date.now(),
            );

            // Skill activation uses two messages:
            // 1. Metadata (visible) — shows as `/skill-name` in UI, clear signal
            //    that the skill was invoked. The model sees `<command-name>` as
            //    a normal user message and knows the skill is already loaded.
            // 2. Skill content (isMeta: true) — hidden, model reads and follows.
            //
            // qc2 previously bundled caveat + metadata + content into one isMeta
            // message. The caveat "DO NOT respond to these messages" conflicted
            // with the skill body's actionable instructions, causing the model
            // to call the Skill tool again.
            //
            // Fix: inject the metadata message into history first (as a visible
            // user message), then submit only the skill body to the query loop.
            // Keeping these roles separate prevents the hidden instructions from
            // obscuring the explicit invocation marker.
            // スキルの有効化には 2 つのメッセージを使う。
            // 1. メタデータ（表示対象）：UI に `/skill-name` と表示して
            // スキルの呼び出しを明示する。モデルは `<command-name>` を
            // 通常のユーザーメッセージとして受け取り、読み込み済みと認識する。
            // 2. スキル本文（isMeta: true）：UI には表示せず、モデルが読んで従う。
            // 従来の qc2 は注意書き、メタデータ、本文を 1 つの isMeta メッセージに
            // 入れていた。"DO NOT respond to these messages
            // " という注意書きと、スキル本文の実行指示が矛盾し、モデルが再度 Skill
            // ツールを呼び出す原因になっていた。
            // まず利用者に見えるメタデータのメッセージを
            // 履歴に加え、スキル本文だけをクエリ処理に送る。
            // 役割を分ければ、非表示の指示にスキルの
            // 明示的な呼び出しが埋もれない。
            const messages = context.messages as Message[] | undefined;
            if (messages) {
              // Inject metadata as a visible user message into the conversation
              // history so the query loop sees it as a prior message.
              // メタデータを表示対象のユーザーメッセージとして会話履歴に挿入し、
              // クエリ処理から以前のメッセージとして認識できるようにする。
              messages.push(createUserMessage(outcome.result.metadataContent));
            }

            return {
              type: 'submit_prompt',
              content: outcome.result.skillBodyContent,
              isMeta: true,
              skillActivation: {
                skillName: skillDef.name,
                activationSource: 'slash_command' as const,
              },
              ...pickQueryOverrides({
                allowedTools: skillDef?.allowedTools,
                model: skillDef?.model,
                effort:
                  typeof skillDef?.effort === 'string'
                    ? skillDef.effort
                    : undefined,
              }),
            };
          } catch (error) {
            await call.fail(error);
            throw error;
          }
        },
      };
    });
  }
}
