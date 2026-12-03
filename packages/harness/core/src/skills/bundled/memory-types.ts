/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 自動メモリ（auto memory）の種類（user/feedback/project/reference）と
// 本文構成を説明する参照用スキルを登録する。本文は memory/memory-types.ts の getMemoryTypesBody が生成する。
// userInvocable: false なのでユーザーは直接呼べず、モデルが必要時に読み込む（disableModelInvocation: false）。
// isEnabled により、設定で自動メモリが有効なときだけ使える。index.ts の initBundledSkills() から登録される。
import type { Config } from '../../config/config.js';
import {
  getMemoryTypesBody,
  MEMORY_TYPES_SKILL_NAME,
} from '../../memory/memory-types.js';
import type { BundledSkillRegistrar } from './index.js';

export function registerMemoryTypesSkill(
  registrar: BundledSkillRegistrar,
  config: Config,
): void {
  registrar.registerBundledSkill({
    name: MEMORY_TYPES_SKILL_NAME,
    description:
      'Type definitions and body structure for user, feedback, project, and reference memories.',
    location: 'bundled',
    body: '',
    userInvocable: false,
    disableModelInvocation: false,
    isEnabled: () => config.isAutoMemoryEnabled(),
    getBody: getMemoryTypesBody,
  });
}
