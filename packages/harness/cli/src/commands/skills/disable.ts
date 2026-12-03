/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { Command } from '@commander-js/extra-typings';
import { coreEvents } from '@qwen-code/core';
import { runTerminalCommand } from '../../app-plugins/commands.js';
import type { SettingScope } from '../../config/settings.js';
import { createSkillScopeOption, normalizeSkillScope } from './scope.js';

// 【補足】このファイルの役割: `qwen skills disable <name> [--scope]` の実装。
// エージェントスキル（Agent Skill）を設定ファイルの無効化リストに追加して無効にする。
// skills/index.ts の createSkillsCommand() から登録される。設定の書き換えは
// utils/skillSettings.ts の disableSkill()、結果表示の文面は utils/skillUtils.ts が作る。
// 管理リソース提供者（ManagedResourcesProvider、組織などが配布するスキル）が渡された場合は、
// そちらに該当スキルがあれば提供者側の API で無効化する。

// 【補足】scope は内部の SettingScope（User / Project など、どの settings.json に書くか）。
interface DisableArgs {
  name: string;
  scope: SettingScope;
}

// 【補足】設定ファイル経由でスキルを無効化する本体。結果は coreEvents.emitFeedback() で通知し、
// skills/index.ts の preAction で登録した出力リスナー経由で端末に表示される。
export async function handleDisable(args: DisableArgs) {
  const { disableSkill } = await import('../../utils/skillSettings.js');
  const { renderSkillActionFeedback } = await import(
    '../../utils/skillUtils.js'
  );

  const { name, scope } = args;
  const workspaceDir = process.cwd();
  const settings = await resolveCommandSettings(workspaceDir);

  const result = disableSkill(settings, name, scope);
  const feedback = renderSkillActionFeedback(
    result,
    (label, path) => `${chalk.bold(label)} (${chalk.dim(path)})`,
  );
  coreEvents.emitFeedback('info', feedback);
}

// 【補足】`skills disable` コマンドを作る。getManagedResourcesProvider は省略可能な非同期関数で、
// `import('@qwen-code/core').ManagedResourcesProvider` は型だけを参照するインライン import 型。
export function createDisableCommand(
  getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >,
) {
  const command = new Command('disable')
    .description('Disables an agent skill.')
    .argument('<name>', 'The name of the skill to disable.')
    .addOption(
      createSkillScopeOption(
        'Disable scope: "user" or "workspace" (also accepted as "project", default).',
        'workspace',
      ),
    );
  command.action(async (name, opts) => {
    // 【補足】action の処理手順:
    //   1. CLI のスコープ値（user/workspace/project）を内部の SettingScope に変換する。
    //   2. 管理リソース提供者があれば、そのスキル一覧から同名のものを探す。
    //   3. 見つかれば提供者側で無効化（ユーザーに見えないスキルはエラー）。
    //      見つからなければ通常どおり設定ファイルを書き換える（handleDisable）。
    // `provider!` の `!` は、resource が見つかった時点で provider が存在することを型検査に伝える表明。
    const action = async () => {
      const { SettingScope } = await import('../../config/settings.js');
      const scope =
        normalizeSkillScope(opts.scope) === 'workspace'
          ? SettingScope.Project
          : SettingScope.User;
      const provider = await getManagedResourcesProvider?.();
      const resource = (await provider?.readSkills())?.find(
        (skill) => skill.name === name,
      );
      if (resource) {
        if (!resource.userVisible) throw new Error('Skill is not available.');
        await provider!.setSkillEnabled(resource, false);
      } else await handleDisable({ name, scope });
      return { exitCode: 0 };
    };
    // 【補足】提供者がある場合は runTerminalCommand()（app-plugins/commands.ts）で
    // フレームワークのライフサイクル（中断シグナル処理・終了処理）に乗せて実行する。
    // 無い場合（通常の qwen CLI）は直接実行して exitCli() で終了する。
    if (getManagedResourcesProvider) {
      await runTerminalCommand(command, action, { components: 'local' });
    } else {
      await action();
      const { exitCli } = await import('../../utils/exitCli.js');
      await exitCli();
    }
  });
  return command;
}
