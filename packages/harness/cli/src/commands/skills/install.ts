/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { Command } from '@commander-js/extra-typings';
import { coreEvents, getErrorMessage } from '@qwen-code/core';
import type { SkillDefinition } from '@qwen-code/core';
import {
  createSkillScopeOption,
  normalizeSkillScope,
  type SkillScope,
} from './scope.js';

// 【補足】このファイルの役割: `qwen skills install <source> [--scope] [--path] [--consent]` の実装。
// git リポジトリ URL、HTTPS の .zip URL、ローカルパス、ローカルの .skill/.zip アーカイブから
// エージェントスキルをインストールする。skills/index.ts の createSkillsCommand() から登録される。
// 取得・展開・コピーは utils/skillUtils.ts の installSkill()、確認文の作成と同意の問い合わせは
// utils/skillConsent.ts が担当する。スキルは任意の指示やスクリプトを含み得るため、
// インストール前に必ず同意（consent）を取るのがセキュリティ上のポイント。

// 【補足】path はリポジトリ／アーカイブ内のサブパス。consent が true なら確認プロンプトを省略する。
interface InstallArgs {
  source: string;
  scope?: SkillScope;
  path?: string;
  consent?: boolean;
}

// 【補足】install コマンドの本体。進捗や結果は coreEvents.emitFeedback() で通知する。
// 失敗時は process.exit ではなく exitCli(1) で終了処理（ログ確定・クリーンアップ）を行う。
export async function handleInstall(args: InstallArgs) {
  const { installSkill } = await import('../../utils/skillUtils.js');
  const {
    requestConsentNonInteractive,
    skillsConsentString,
  } = await import('../../utils/skillConsent.js');

  try {
    const { source, consent } = args;
    const scope = args.scope ?? 'user';
    const subpath = args.path;

    // 【補足】installSkill() に渡す同意コールバック。インストール対象のスキル一覧と配置先を受け取り、
    // true を返すと続行、false なら中止される。
    // - `--consent` 指定時: 同意内容を表示した上で自動的に true を返す。
    // - 未指定時: 標準入力で [Y/n] を尋ねる（requestConsentNonInteractive）。
    const requestConsent = async (
      skills: SkillDefinition[],
      targetDir: string,
    ) => {
      if (consent) {
        coreEvents.emitFeedback('info', 'You have consented to the following:');
        coreEvents.emitFeedback(
          'info',
          await skillsConsentString(skills, source, targetDir),
        );
        return true;
      }
      return requestConsentNonInteractive(
        await skillsConsentString(skills, source, targetDir),
      );
    };

    const installedSkills = await installSkill(
      source,
      scope,
      subpath,
      (msg) => {
        coreEvents.emitFeedback('info', msg);
      },
      requestConsent,
    );

    // 【補足】インストールできたスキルごとに、スコープと配置先を緑色で表示する。
    for (const skill of installedSkills) {
      coreEvents.emitFeedback(
        'info',
        chalk.green(
          `Successfully installed skill: ${chalk.bold(skill.name)} (scope: ${scope}, location: ${skill.location})`,
        ),
      );
    }
  } catch (error) {
    coreEvents.emitFeedback('error', getErrorMessage(error));
    const { exitCli } = await import('../../utils/exitCli.js');
    await exitCli(1);
  }
}

export function createInstallCommand() {
  return new Command('install')
    .description(
      'Installs an agent skill from a git repository URL, a remote HTTPS .zip URL, a local path, or a local .skill/.zip archive.',
    )
    .argument(
      '<source>',
      'The git repository URL, remote HTTPS .zip URL, local path, or local .skill/.zip archive to install.',
    )
    .addOption(
      createSkillScopeOption(
        'Installation scope: "user" (global, default) or "workspace" (also accepted as "project").',
      ),
    )
    .option(
      '--path <path>',
      'Sub-path within the repository or archive to install from.',
    )
    .option(
      '--consent',
      'Acknowledge the security risks of installing a skill and skip the confirmation prompt.',
      false,
    )
    .action(async (source, opts) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      // 【補足】`<source>` は必須引数なので commander が先に弾くが、空文字などに備えた防御的な確認【推測】。
      if (!source) {
        process.stderr.write('The source argument must be provided.\n');
        process.exit(1);
      }
      await handleInstall({
        source,
        scope: normalizeSkillScope(opts.scope),
        path: opts.path,
        consent: opts.consent as boolean | undefined,
      });
      await exitCli();
    });
}
