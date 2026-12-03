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

// 【補足】このファイルの役割: `qwen skills link <path> [--scope] [--consent]` の実装。
// ローカルのスキルをコピーせずリンク（参照）として登録するため、元ファイルの変更が即座に反映される。
// スキル開発中の利用を想定したコマンド。skills/index.ts の createSkillsCommand() から登録される。
// 実処理は utils/skillUtils.ts の linkSkill()、同意確認は utils/skillConsent.ts。

interface LinkArgs {
  path: string;
  scope?: SkillScope;
  consent?: boolean;
}

// 【補足】link コマンドの本体。install.ts の handleInstall() と同じく、同意コールバックを渡して実行する。
export async function handleLink(args: LinkArgs) {
  const {
    requestConsentNonInteractive,
    skillsConsentString,
  } = await import('../../utils/skillConsent.js');
  const { linkSkill } = await import('../../utils/skillUtils.js');

  try {
    // 【補足】分割代入（destructuring）の `scope = 'user'` は、値が undefined のときだけ使われる既定値。
    const { scope = 'user', consent } = args;

    await linkSkill(
      args.path,
      scope,
      (msg) => coreEvents.emitFeedback('info', msg),
      // 【補足】同意コールバック。skillsConsentString() の第 4 引数 true はリンク用の文面にする指定と思われる【推測】。
      // `--consent` 指定時は内容を表示して自動承認、未指定時は [Y/n] で確認する。
      async (skills, targetDir) => {
        const consentString = await skillsConsentString(
          skills,
          args.path,
          targetDir,
          true,
        );
        if (consent) {
          coreEvents.emitFeedback(
            'info',
            'You have consented to the following:',
          );
          coreEvents.emitFeedback('info', consentString);
          return true;
        }
        return requestConsentNonInteractive(consentString);
      },
    );

    coreEvents.emitFeedback(
      'info',
      chalk.green('\nSuccessfully linked skills.'),
    );
  } catch (error) {
    coreEvents.emitFeedback('error', getErrorMessage(error));
    const { exitCli } = await import('../../utils/exitCli.js');
    await exitCli(1);
  }
}

export function createLinkCommand() {
  return new Command('link')
    .description(
      'Links an agent skill from a local path. Updates to the source will be reflected immediately.',
    )
    .argument('<path>', 'The local path of the skill to link.')
    .addOption(
      createSkillScopeOption(
        'Link scope: "user" (global, default) or "workspace" (also accepted as "project").',
      ),
    )
    .option(
      '--consent',
      'Acknowledge the security risks of linking a skill and skip the confirmation prompt.',
      false,
    )
    .action(async (linkPath, opts) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      if (!linkPath) {
        process.stderr.write('The path argument must be provided.\n');
        process.exit(1);
      }
      await handleLink({
        path: linkPath,
        scope: normalizeSkillScope(opts.scope),
        consent: opts.consent as boolean | undefined,
      });
      await exitCli();
    });
}
