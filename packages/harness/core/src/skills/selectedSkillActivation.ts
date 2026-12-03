/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーがプロンプト入力と一緒に「選択」した skill（selected_skills）を
// まとめて起動する。起動処理そのものは inlineSkillActivation.ts の activateInlineSkill() を再利用し、
// フック（PreToolUse/PostToolUse 相当）の発火やテレメトリは skillCallLifecycle.ts の
// SkillCallLifecycle に任せる。
// 呼び出し元: packages/harness/core/src/input/processor.ts の activateSelectedSkillsForPrompt()。
// 戻り値の messages はプロンプトの前に会話履歴へ追加され、allowedTools/model/effort は
// そのターンの設定上書きとして使われる。

import type { Config } from '../config/config.js';
import type { SelectedSkillInput } from '../input/types.js';
import type { Message } from '../protocol/transcript/message.js';
import {
  createSystemMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { isWorkflowSkill } from '../workflows/workflow-skills.js';
import { activateInlineSkill } from './inlineSkillActivation.js';
import { SkillCallLifecycle } from './skillCallLifecycle.js';

// 【補足】skill がモデル経由でなく「直接」起動された経路の種別。文字列リテラルのユニオン型で、
// Java の enum に近い使い方をする。
export type DirectSkillActivationSource =
  | 'slash_command'
  | 'selected_skills';

export interface DirectSkillActivation {
  skillName: string;
  activationSource: DirectSkillActivationSource;
}

// 【補足】外部（クライアント）から来る入力の上限値。巨大・不正な入力でメモリやプロンプトを
// 圧迫されないための防御的な制限。
const MAX_SELECTED_SKILLS = 20;
const MAX_SKILL_NAME_LENGTH = 256;
const MAX_SKILL_ARGUMENTS_LENGTH = 65_536;

// 【補足】選択 skill の検証・起動失敗を表す専用エラー。code プロパティで呼び出し側
// （input/processor.ts など）がエラー種別を判別できる。
export class SelectedSkillActivationError extends Error {
  readonly code = 'INVALID_SELECTED_SKILLS';

  constructor(message: string) {
    super(message);
    this.name = 'SelectedSkillActivationError';
  }
}

export interface SelectedSkillActivationResult {
  messages: Message[];
  skillActivations: DirectSkillActivation[];
  allowedTools?: string[];
  model?: string;
  effort?: string;
}

/**
 * Activates user-selected inline Skills through the same implementation used
 * by slash commands and model tool calls. Selection-wide validation happens
 * first. The first Skill owns the prompt and fails the turn if it cannot load;
 * later Skills are additive, so their failures are reported while remaining
 * selections continue in order.
 *
 * 日本語
 * ユーザーが選択したインライン Skill を、スラッシュコマンドやモデルのツール呼び出しと同じ実装で起動する。
 * まず選択全体に対する検証を行う。先頭の Skill がプロンプトの「主役」であり、読み込めなければ
 * そのターン全体を失敗させる。2 つ目以降の Skill は追加的なものなので、失敗しても報告するだけで、
 * 残りの選択は順番どおり処理を続ける。
 *
 * 【補足】処理の流れ:
 *  1. normalizeSelections() で入力形式・件数・長さ・重複を検証して正規化。
 *  2. skills 機能・管理者ポリシーが有効か確認。
 *  3. 全選択について存在・有効・ユーザー起動可・fork/workflow でないことを事前検証
 *     （fork やワークフロー skill は独立した実行になるため、他のプロンプト入力と組み合わせられない）。
 *  4. 1 件ずつ SkillCallLifecycle.pre()（フックで引数や skill 名が書き換わる可能性あり）→ 再検証 →
 *     activateInlineSkill() → メッセージ 2 つ（メタデータ / meta 扱いの本文）を追加 → succeed()。
 *  5. 各 skill の allowedTools を和集合にし、model/effort は後勝ちで上書きして返す。
 */
export async function activateSelectedSkills(
  config: Config,
  selectedSkills: readonly SelectedSkillInput[],
): Promise<SelectedSkillActivationResult> {
  const selections = normalizeSelections(selectedSkills);
  if (selections.length === 0) return { messages: [], skillActivations: [] };
  if (!config.isSkillsSupportEnabled()) {
    throw new SelectedSkillActivationError('Skills are disabled for this session.');
  }

  const skillManager = config.getSkillManager();
  if (!skillManager.isAdminEnabled()) {
    throw new SelectedSkillActivationError('Skills are disabled by policy.');
  }

  const resolved = selections.map((selection) => {
    const skill = skillManager.getSkill(selection.name);
    if (!skill || skill.disabled || skill.userInvocable === false) {
      throw new SelectedSkillActivationError(
        `Selected skill "${selection.name}" is unavailable.`,
      );
    }
    if (skill.context === 'fork' || isWorkflowSkill(skill)) {
      throw new SelectedSkillActivationError(
        `Selected skill "${skill.name}" cannot be combined with other prompt input. Invoke it as a slash command instead.`,
      );
    }
    return { selection, skill };
  });

  const messages: Message[] = [];
  const skillActivations: DirectSkillActivation[] = [];
  const allowedTools = new Set<string>();
  let model: string | undefined;
  let effort: string | undefined;
  for (const [
    index,
    { selection, skill: originalSkill },
  ] of resolved.entries()) {
    let skill = originalSkill;
    const call = new SkillCallLifecycle(
      config,
      { skill: skill.name, args: selection.arguments },
      'selected_skills',
    );
    // 【補足】Awaited<ReturnType<typeof f>> は「非同期関数 f の戻り値の Promise を外した型」。
    // ここでは InlineSkillActivationOutcome と同じ。
    let outcome: Awaited<ReturnType<typeof activateInlineSkill>>;
    try {
      await call.pre();
      // 【補足】pre() で発火したフックが入力（skill 名）を書き換え得るため、書き換え後の skill を
      // 取り直して、同じ条件で再検証する。
      const effective = skillManager.getSkill(String(call.input['skill']));
      if (
        !effective ||
        effective.disabled ||
        effective.userInvocable === false ||
        effective.context === 'fork' ||
        isWorkflowSkill(effective)
      )
        throw new SelectedSkillActivationError(
          'Selected skill is unavailable or cannot be combined with prompt input.',
        );
      skill = effective;
      call.stage = 'preparation';
      outcome = await activateInlineSkill(
        config,
        skill.name,
        call.input['args'] as string | undefined,
        {
          skipDisableModelInvocationCheck: true,
          isSlashCommand: true,
        },
      );
    } catch (error) {
      // 【補足】先頭（index 0）の失敗はターン全体の失敗として再 throw。2 つ目以降は
      // システムメッセージとして失敗を記録し、次の選択へ進む。
      await call.fail(error);
      if (index === 0) throw error;
      messages.push(createStackedSkillFailureMessage(skill.name, error));
      continue;
    }
    if (!outcome.ok) {
      const error = new SelectedSkillActivationError(
        outcome.error.errorMessage,
      );
      await call.fail(error);
      if (index === 0) throw error;
      messages.push(createStackedSkillFailureMessage(skill.name, error));
      continue;
    }
    messages.push(
      createUserMessage(outcome.result.metadataContent),
      createUserMessage(outcome.result.skillBodyContent, { isMeta: true }),
    );
    call.markInjected();
    await call.succeed({
      success: true,
      commandName: skill.name,
      status: 'inline',
    });
    skillActivations.push({
      skillName: skill.name,
      activationSource: 'selected_skills',
    });
    for (const tool of skill.allowedTools ?? []) allowedTools.add(tool);
    if (skill.model) model = skill.model;
    if (skill.effort !== undefined) effort = String(skill.effort);
  }

  return {
    messages,
    skillActivations,
    ...(allowedTools.size > 0 ? { allowedTools: [...allowedTools] } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

// 【補足】外部入力の selected_skills を検証して正規化する。名前は trim し、大文字小文字を
// 無視して重複を検出する。arguments は指定されたときだけプロパティとして残す。
function normalizeSelections(
  selectedSkills: readonly SelectedSkillInput[],
): SelectedSkillInput[] {
  if (!Array.isArray(selectedSkills) || selectedSkills.length > MAX_SELECTED_SKILLS) {
    throw new SelectedSkillActivationError(
      `selected_skills must contain at most ${MAX_SELECTED_SKILLS} entries.`,
    );
  }
  const names = new Set<string>();
  return selectedSkills.map((value, index) => {
    if (!value || typeof value !== 'object') {
      throw new SelectedSkillActivationError(
        `selected_skills[${index}] must be an object.`,
      );
    }
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > MAX_SKILL_NAME_LENGTH) {
      throw new SelectedSkillActivationError(
        `selected_skills[${index}].name must be a non-empty string no longer than ${MAX_SKILL_NAME_LENGTH} characters.`,
      );
    }
    const key = name.toLowerCase();
    if (names.has(key)) {
      throw new SelectedSkillActivationError(
        `Selected skill "${name}" appears more than once.`,
      );
    }
    names.add(key);
    const args = value.arguments;
    if (args !== undefined && typeof args !== 'string') {
      throw new SelectedSkillActivationError(
        `selected_skills[${index}].arguments must be a string.`,
      );
    }
    if (args !== undefined && args.length > MAX_SKILL_ARGUMENTS_LENGTH) {
      throw new SelectedSkillActivationError(
        `selected_skills[${index}].arguments is too long.`,
      );
    }
    return { name, ...(args === undefined ? {} : { arguments: args }) };
  });
}

// 【補足】2 つ目以降（stacked）の skill の読み込み失敗を、UI に見えるエラー表示の
// システムメッセージとして作る。
function createStackedSkillFailureMessage(
  skillName: string,
  error: unknown,
): Message {
  const detail = error instanceof Error ? error.message : String(error);
  return createSystemMessage(
    'informational',
    `Stacked skill /${skillName} failed to load: ${detail}`,
    'error',
  );
}
