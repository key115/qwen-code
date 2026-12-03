/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `initialize` 回包的产品快照：仅采集会话自身的事实（commands、agents、skills、
 * output style、permissionMode）。模型目录与账号数据由宿主补齐，wire 投影也在宿主。
 *
 * 日本語
 * `initialize` 応答のプロダクトスナップショット: セッション自身の事実（commands、agents、skills、
 * output style、permissionMode）だけを集める。モデルカタログやアカウント情報はホストが補い、wire への写像もホストで行う。
 */

// 【補足】このファイルの役割:
// - buildSessionInitializeSnapshot() の呼び出し元: thread-session/handlers/initializeHandlers.ts（initialize 要求の処理）。
// - buildSessionPermissionPolicy() の呼び出し元: 上記に加え turn/sessionBroadcast.ts（権限ポリシー変更の通知）。
// - `system/init`（sessionInitFrame.ts）とは別物: こちらは SDK の initialize 制御リクエストへの応答用データ。

import {
  DEFAULT_OUTPUT_STYLE_NAME,
  PERMISSION_MODES,
  type PermissionPolicySnapshot,
  type Config,
} from '@qwen-code/core';
import { buildSdkCommandSnapshot } from '../../../sdkCommandCatalog.js';
import type { ThreadInitializeSnapshot } from '../contract/threadSessionTypes.js';

/** Use the same effective restrictions as execution, including unavailable policy. */
// 利用できないときの方針も含め、実行時と同じ実効制限を使う。
// 【補足】Pick<Config, '...'> は Config から指定メソッドだけを抜き出した型。必要最小限の依存にして、
// テストでは小さなモックを渡せるようにしている。各権限モードについて「使えない理由」があれば無効一覧に入れる。
export function buildSessionPermissionPolicy(
  config: Pick<Config, 'getPermissionModeRestriction'>,
): PermissionPolicySnapshot {
  const disabledModeMessages: Record<string, string> = {};
  for (const mode of PERMISSION_MODES) {
    const reason = config.getPermissionModeRestriction(mode);
    if (reason !== undefined) disabledModeMessages[mode] = reason;
  }
  return {
    disabledModes: Object.keys(disabledModeMessages),
    disabledModeMessages,
  };
}

// 【補足】initialize 応答用スナップショットを組み立てる。includePermissionMode が true のときだけ現在の
// 権限モードを含める。出力スタイル一覧の取得に失敗してもデフォルトスタイルだけで続行する（.catch）。
export async function buildSessionInitializeSnapshot(
  config: Config,
  options: { includePermissionMode?: boolean } = {},
  signal?: AbortSignal,
): Promise<ThreadInitializeSnapshot> {
  const [commands, availableOutputStyles] = await Promise.all([
    buildSdkCommandSnapshot(config, signal),
    config.getAvailableOutputStyles().catch(() => ({
      [DEFAULT_OUTPUT_STYLE_NAME]: null,
    })),
  ]);

  const agentRegistry = config.getAgentRegistry?.();
  const agents =
    agentRegistry?.getAllAgentNames().map((name) => {
      // 取生效定义：同名覆盖失败时 allDefinitions 里是那条被拒的声明，
      // 回包必须反映实际会跑的定义（agents 表），否则宿主无法发现覆盖没生效。
      // 有効な定義を取得する: 同名の上書きが失敗した場合、allDefinitions には拒否された宣言が入っている。
      // 応答は実際に実行される定義（agents テーブル）を反映しなければならない。さもないとホストは上書きが
      // 効いていないことに気づけない。
      const definition = agentRegistry.getDefinition(name);
      if (!definition) {
        return {
          name,
          description: '',
        };
      }

      const model =
        definition.kind === 'local' ? definition.modelConfig?.model : undefined;

      return {
        name,
        description: definition.description ?? '',
        ...(model && model !== 'inherit' ? { model } : {}),
      };
    }) ?? [];

  const skillManager = config.getSkillManager();
  const skills = skillManager
    .getSkills()
    .filter(
// skillOverrides='off' 与会话级 allowlist 都在这里过滤：
// 未列入 allowlist 的项目 Skill 不能进入 init.skills。
// skillOverrides='off' とセッション単位の許可リスト（allowlist）の両方でここで絞り込む:
// 許可リストに載っていないプロジェクトの Skill は init.skills に入れてはならない。
      (skill) =>
        skillManager.getSkillVisibilityOverride(skill.name) !== 'off' &&
        skillManager.isSkillAllowedForMainSession(skill.name),
    )
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      ...(skill.source ? { source: skill.source } : {}),
    }));

  return {
    commands,
    permissionPolicy: buildSessionPermissionPolicy(config),
    agents,
    skills,
    outputStyleName:
      config.getOutputStyle?.()?.name ?? DEFAULT_OUTPUT_STYLE_NAME,
    availableOutputStyleNames: Object.keys(availableOutputStyles),
    asyncUserInteraction: config.isAsyncUserInteractionEnabled?.() === true,
    ...(options.includePermissionMode
      ? { permissionMode: config.getPermissionMode() }
      : {}),
  };
}
