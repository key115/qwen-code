/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import { coreEvents, getErrorMessage } from '@qwen-code/core';
import {
  createSkillScopeOption,
  normalizeSkillScope,
  type SkillScope,
} from './scope.js';

// 【補足】このファイルの役割: `qwen skills uninstall <name> [--scope]` の実装。
// 指定スコープにインストールされたスキルを名前で削除する。skills/index.ts の createSkillsCommand() から登録され、
// 実処理は utils/skillUtils.ts の uninstallSkill()。

interface UninstallArgs {
  name: string;
  scope?: SkillScope;
}

export async function handleUninstall(args: UninstallArgs) {
  const { uninstallSkill } = await import('../../utils/skillUtils.js');

  try {
    const { name } = args;
    const scope = args.scope ?? 'user';

    // 【補足】result は削除できた場合に配置先（location）を持つオブジェクト、該当なしなら偽値。
    // 該当なしはエラー表示するだけで例外にはしないため、終了コードは 0 のままになる点に注意。
    const result = await uninstallSkill(name, scope);

    if (result) {
      coreEvents.emitFeedback(
        'info',
        chalk.green(
          `Successfully uninstalled skill: ${chalk.bold(name)} (scope: ${scope}, location: ${result.location})`,
        ),
      );
    } else {
      coreEvents.emitFeedback(
        'error',
        `Skill "${name}" is not installed in the ${scope} scope.`,
      );
    }
  } catch (error) {
    coreEvents.emitFeedback('error', getErrorMessage(error));
    const { exitCli } = await import('../../utils/exitCli.js');
    await exitCli(1);
  }
}

export function createUninstallCommand() {
  return new Command('uninstall')
    .description('Uninstalls an agent skill by name.')
    .argument('<name>', 'The name of the skill to uninstall.')
    .addOption(
      createSkillScopeOption(
        'Uninstall scope: "user" (global, default) or "workspace" (also accepted as "project").',
      ),
    )
    .action(async (name, opts) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      if (!name) {
        process.stderr.write('The skill name must be provided.\n');
        process.exit(1);
      }
      await handleUninstall({
        name,
        scope: normalizeSkillScope(opts.scope),
      });
      await exitCli();
    });
}
