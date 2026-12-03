/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import { Command } from '@commander-js/extra-typings';
import type { CliArgs } from '../../config/config.js';
import {
  PermissionManager,
  type PluginManagerFactory,
} from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen skills list [--all]` の実装。発見されたエージェントスキルを一覧表示する。
// skills/index.ts の createSkillsCommand() から登録される。他の skills サブコマンドと異なり、
// 実際のスキル探索結果を得るために loadCliConfig()（config/config.ts）で Config を組み立て、
// config.initialize() まで実行してから SkillManager に問い合わせる（＝実質的に軽量なセッション起動）。

// 【補足】一覧の本体。args.all が true なら組み込み（built-in）スキルも表示する。
// pluginManagerFactory はプラグイン由来のスキルを読み込む際のプラグイン管理の差し替え用。
export async function handleList(
  args: { all?: boolean },
  pluginManagerFactory?: PluginManagerFactory,
) {
  const { loadCliConfig } = await import('../../config/config.js');

  const workspaceDir = process.cwd();
  const { restoreLoadedEnvironment,
    getFlagSettingsInput,
  } = await import('../../config/settings.js');
  const { eagerParseSettingSourcesFlag } = await import(
    '../../config/flagSettings.js'
  );
  // 【補足】sessionProjection: true でセッションと同じ方式（信頼判定・マージ・旧設定の移行を含む）で
  // 設定を解決する。`--setting-sources` は argv から先読みして反映する。
  restoreLoadedEnvironment();
  const service = await createCliSettingsService({ sessionProjection: true });
  const settings = service.resolve({
    projectPath: workspaceDir,
    sources: eagerParseSettingSourcesFlag(),
    flagSettings: getFlagSettingsInput(),
  });

  // 【補足】一覧表示のためだけの Config を作る。CliArgs は必須項目が多いが debug だけを指定し、
  // `as Partial<CliArgs> as CliArgs` の二段キャストで型検査を通している（実行時の変換は無い）。
  // permissionManager は即時実行関数式（IIFE）で生成・初期化して渡す。
  const config = await loadCliConfig(
    settings,
    'skills-list-session',
    {
      debug: false,
    } as Partial<CliArgs> as CliArgs,
    {
      cwd: workspaceDir,
      pluginManagerFactory,
      permissionManager: (() => {
        const manager = new PermissionManager(service);
        manager.initialize();
        return manager;
      })(),
    },
  );

  // Initialize to trigger extension loading and skill discovery
  // 初期化して拡張機能の読み込みとスキルの探索を開始する。
  await config.initialize();

  const skillManager = config.getSkillManager();
  const skills = args.all
    ? skillManager.getAllSkills()
    : skillManager.getAllSkills().filter((s) => !s.isBuiltin);

  // Sort skills: non-built-in first, then alphabetically by name
  // スキルは組み込み以外を先にし、各グループ内は名前順に並べる。
  skills.sort((a, b) => {
    if (a.isBuiltin === b.isBuiltin) {
      return a.name.localeCompare(b.name);
    }
    return a.isBuiltin ? 1 : -1;
  });

  if (skills.length === 0) {
    process.stdout.write('No skills discovered.\n');
    return;
  }

  process.stdout.write(chalk.bold('Discovered Agent Skills:') + '\n\n');

  for (const skill of skills) {
    const status = skill.disabled
      ? chalk.red('[Disabled]')
      : chalk.green('[Enabled]');

    const builtinSuffix = skill.isBuiltin ? chalk.gray(' [Built-in]') : '';

    process.stdout.write(
      `${chalk.bold(skill.name)} ${status}${builtinSuffix}\n`,
    );
    process.stdout.write(`  Description: ${skill.description}\n`);
    if (skill.whenToUse) {
      process.stdout.write(`  When to use: ${skill.whenToUse}\n`);
    }
    if (skill.model) {
      process.stdout.write(`  Model:       ${skill.model}\n`);
    }
    if (skill.allowedTools && skill.allowedTools.length > 0) {
      process.stdout.write(`  Tools:       ${skill.allowedTools.join(', ')}\n`);
    }
    process.stdout.write(`  Location:    ${skill.location}\n\n`);
  }
}

export function createListCommand(): Command {
  return new Command('list')
    .description('Lists discovered agent skills.')
    .option('--all', 'Show all skills, including built-in ones.', false)
    .action(async (opts) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleList({ all: opts.all });
      await exitCli();
    });
}
