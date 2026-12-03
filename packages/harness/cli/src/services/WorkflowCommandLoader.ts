/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「動的ワークフロー」（スクリプトで定義された複数フェーズの作業手順。
// スキルの一種として SkillManager に登録される）を `/ワークフロー名` で呼べるスラッシュコマンドに変換するローダー。
// 実行してもワークフロー自体はここでは動かさず、「Workflow ツールを name/args 付きで呼べ」という指示プロンプトを
// モデルに送る（submit_prompt）。実際の実行はモデルが Workflow ツールを呼び出したときに行われる。
// 主な呼び出し元: CommandService.create() に渡すローダーとして、src/ui/hooks/slashCommandProcessor.ts と
// src/nonInteractiveCliCommands.ts で生成される。プロンプト本文は core/src/workflows/workflow-skills.ts の
// buildWorkflowCommandPrompt() が組み立てる。
import {
  isWorkflowAuthoringAvailable,
  isWorkflowSkill,
  buildWorkflowCommandPrompt,
  SkillCallLifecycle,
  type Config,
  type WorkflowRegistryEntry,
} from '@qwen-code/core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { type ICommandLoader } from './types.js';

// 【補足】スキルの一覧からワークフロー型（isWorkflowSkill が true）だけを取り出してコマンド化する。
// SkillCommandLoader / PluginCommandLoader は逆にワークフロー型を除外しているので、同じものが二重に出ることはない。
export class WorkflowCommandLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  async loadCommands(signal: AbortSignal): Promise<SlashCommand[]> {
    if (!this.config) {
      return [];
    }
    const config = this.config;

    if (signal.aborted || !config.getSkillManager().isAdminEnabled()) return [];
    return config.getSkillManager().getDisplayableSkills()
      .filter(isWorkflowSkill)
      .map(skill => toSlashCommand(skill.workflow, config));
  }
}

// 【補足】ワークフロー定義 1 件を SlashCommand に変換する。workflow フィールドにはプラグイン由来の場合の
// マニフェスト・リポジトリ・パスを載せ、テレメトリや表示で出自を示せるようにする【推測】。
// 引数ヒントは入力スキーマ（inputSchema）があれば必須を示す '<args>'、無ければ任意を示す '[args]'。
function toSlashCommand(
  entry: WorkflowRegistryEntry,
  config: Config,
): SlashCommand {
  const pluginInfo = getPluginWorkflowInfo(entry, config);
  return {
    name: entry.name,
    description: formatWorkflowCommandDescription(entry),
    kind: CommandKind.WORKFLOW,
    hasUserSpecifiedDescription: true,
    whenToUse: entry.whenToUse,
    progressMessage: 'running dynamic workflow',
    contentLength: entry.scriptLength,
    source: entry.source === 'built-in' ? 'bundled' : entry.source,
    loadedFrom: workflowLoadedFrom(entry),
    workflow: {
      source: entry.source,
      pluginName: entry.pluginName,
      pluginManifest: pluginInfo.pluginManifest,
      pluginRepository: pluginInfo.pluginRepository,
      pluginPath: pluginInfo.pluginPath,
    },
    autoExecute: true,
    argumentHint: entry.inputSchema ? '<args>' : '[args]',
    action: async (_context, args) => {
      const call = new SkillCallLifecycle(
        config,
        { skill: entry.name, args },
        'slash_command',
      );

      try {
        // Workflow 通过 Skill 激活，成功口径是已生成待提交的工作流提示词。
        // Workflow は Skill として起動する。成功の基準は「送信待ちのワークフロー用プロンプトを生成できたこと」。
        // 【補足】処理の流れ: 開始 Hook（call.pre）→ スキルが今も使えるか再確認 → 利用回数を記録 →
        // ワークフロー作成用ガイド（workflow-authoring スキル）を案内できるか判定 → プロンプトを生成して送信。
        // authoringAvailable は、現在のモデルに公開されるツール名一覧に Skill ツールが含まれ、
        // かつガイドのスキルが利用可能なときだけ true になる（プロンプトに「修正するならガイドを読め」と添える）。
        await call.pre();
        const skill = config
          .getSkillManager()
          .getSkill(String(call.input['skill']));
        if (
          !skill ||
          skill.disabled ||
          skill.userInvocable === false ||
          !isWorkflowSkill(skill)
        )
          throw new Error('Requested workflow skill is unavailable.');
        call.stage = 'preparation';
        await config.getSkillManager().recordUsage(skill.name);
        const authoringAvailable = isWorkflowAuthoringAvailable(
          config,
          config
            .getToolRegistry()
            .getFunctionDeclarations(config.getModel())
            .flatMap((tool) => (tool.name ? [tool.name] : [])),
        );
        const content = buildWorkflowCommandPrompt(
          skill.workflow,
          (call.input['args'] as string | undefined) ?? '',
          authoringAvailable
        );
        call.markInjected();
        await call.succeed({
          success: true,
          commandName: skill.name,
          status: 'inline'
        });
        return {
          type: 'submit_prompt',
          content,
        };
      } catch (error) {
        await call.fail(error);
        throw error;
      }
    },
  };
}

// 【補足】プラグイン由来のワークフローなら、定義に無い情報を有効なプラグイン一覧から補う（定義側の値を優先）。
// `config.getEnabledPlugins?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し。
function getPluginWorkflowInfo(
  entry: WorkflowRegistryEntry,
  config: Config,
): {
  pluginManifest?: unknown;
  pluginRepository?: string;
  pluginPath?: string;
} {
  if (entry.source !== 'plugin' || !entry.pluginName) {
    return {};
  }
  const plugin = config
    .getEnabledPlugins?.()
    .find((item) => item.name === entry.pluginName);
  return {
    pluginManifest: entry.pluginManifest ?? plugin?.manifest,
    pluginRepository: entry.pluginRepository ?? plugin?.repository,
    pluginPath: entry.pluginPath ?? plugin?.path,
  };
}

function formatWorkflowCommandDescription(
  entry: WorkflowRegistryEntry,
): string {
  return `${entry.description} (dynamic workflow)`;
}

// 【補足】読み込み元の分類: 同梱（bundled）/ プラグイン（plugin）/ それ以外はスキルディレクトリ（skills）。
function workflowLoadedFrom(entry: WorkflowRegistryEntry): string {
  if (entry.source === 'built-in') return 'bundled';
  if (entry.source === 'plugin') return 'plugin';
  return 'skills';
}
