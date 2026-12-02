/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SkillConfig } from '@qwen-code/qwen-code-core';
import type { ServeWorkspaceSkillStatus } from '@qwen-code/acp-bridge/status';
import {
  lookupSkillDisablement,
  type SkillDisablement,
} from '../config/skill-settings.js';

/**
 * Maps a `SkillConfig` (as `SkillManager.listSkills()` returns) to the
 * `/workspace/skills` wire status. Shared by the ACP child's
 * `buildWorkspaceSkillsStatus` and the daemon-local
 * `workspace-skills-status` provider so the two skill listings can never
 * drift in shape.
 *
 * 日本語
 * `SkillConfig`（`SkillManager.listSkills()` が返すもの）を `/workspace/skills` の通信用（wire）
 * ステータスへ変換する。ACP 子プロセスの `buildWorkspaceSkillsStatus` とデーモン内の
 * `workspace-skills-status` プロバイダーの両方で共有し、2 つのスキル一覧の形が食い違わないようにする。
 *
 * 【補足】このファイルの役割: スキル設定 → API レスポンス形式への変換（DTO 変換に相当）。
 * 呼び出し元: packages/cli/src/serve/workspace-skills-status.ts と packages/cli/src/acp-integration/acpAgent.ts。
 * 引数:
 * - disablements: 設定で無効化されたスキルの情報（名前→理由・ロックされたスコープ）
 * - opts.disabled: 拡張機能（extension）自体が無効なら true → 理由 'inactive_extension'
 * - opts.enabled: false なら既定で無効なスキル → 理由 'default'
 * 戻り値では `...(条件 ? {key: v} : {})` のスプレッド構文で「条件を満たすときだけプロパティを付ける」。
 * これにより不要なキーが undefined として JSON に現れない。
 */
export function mapSkillConfigToStatus(
  skill: SkillConfig,
  disablements: ReadonlyMap<string, SkillDisablement> = new Map(),
  opts: { disabled?: boolean; enabled?: boolean } = {},
): ServeWorkspaceSkillStatus {
  const disablement = lookupSkillDisablement(disablements, skill);
  const disabledReason = opts.disabled
    ? 'inactive_extension'
    : (disablement?.reason ?? (opts.enabled === false ? 'default' : undefined));
  const modelInvocable = skill.disableModelInvocation !== true;
  return {
    kind: 'skill',
    status: disabledReason ? 'disabled' : 'ok',
    name: skill.name,
    description: skill.description,
    level: skill.level,
    modelInvocable,
    ...(disabledReason ? { disabledReason } : {}),
    ...(!opts.disabled && disablement?.lockedScope
      ? { lockedScope: disablement.lockedScope }
      : {}),
    ...(skill.userInvocable === false ? { userInvocable: false as const } : {}),
    installedPath: skill.filePath,
    ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
    ...(skill.model ? { model: skill.model } : {}),
    ...(skill.level === 'extension' && skill.extensionName
      ? { extensionName: skill.extensionName }
      : {}),
    ...(skill.level === 'extension' && skill.extensionDisplayName
      ? { extensionDisplayName: skill.extensionDisplayName }
      : {}),
  };
}
