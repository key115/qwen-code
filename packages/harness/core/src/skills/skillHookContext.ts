/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Skill 起動時にフック（PreToolUse/PostToolUse など）へ渡す
// メタデータ（SkillHookContext）を組み立てる。skill 名・種類（通常/ワークフロー）・出所
// （built-in/plugin など）・場所・プラグイン情報を含む。
// 呼び出し元: skillCallLifecycle.ts の SkillCallLifecycle（コンストラクタと pre()）。

import type { Config } from '../config/config.js';
import type {
  SkillHookContext,
  SkillActivationSource,
} from '../hooks/types.js';
import { normalizePluginMarketplaceMetadata } from '@qwen-code/resource';
import { isWorkflowSkill } from '../workflows/workflow-skills.js';

/** 从实际生效的 Skill 定义取得归属，不信任调用参数携带的插件信息。 （帰属情報は実際に有効な Skill 定義から取得し、呼び出し引数に含まれるプラグイン情報は信用しない） */
// 【補足】requestedName は「最初に要求された名前」。フックで skill 名が書き換えられても、
// 元の要求名を残すために pre() から渡される。skill が見つからなければ最小限の情報だけ返す。
export function buildSkillHookContext(
  config: Config,
  input: Record<string, unknown>,
  source: SkillActivationSource,
  requestedName?: string,
): SkillHookContext {
  const name = typeof input['skill'] === 'string' ? input['skill'] : '';
  const result: SkillHookContext = {
    requested_skill_name: requestedName ?? name,
    activation_source: source,
    plugin: normalizePluginMarketplaceMetadata(),
  };
  const skill = config.getSkillManager?.()?.getSkill(name);
  if (!skill) return result;

  const workflow = isWorkflowSkill(skill) ? skill.workflow : undefined;
  result.skill_name = skill.name;
  result.skill_type = workflow ? 'workflow' : 'normal';
  result.skill_source =
    skill.source ?? (skill.isBuiltin ? 'built-in' : undefined);
  result.skill_location = skill.location;
  if (result.skill_source === 'plugin') {
    result.plugin = normalizePluginMarketplaceMetadata(skill.plugin);
  }
  return result;
}
