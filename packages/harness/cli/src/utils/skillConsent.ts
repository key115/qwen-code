/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runLogger, type SkillDefinition } from '@qwen-code/core';
import chalk from 'chalk';

import type { ConfirmationRequest } from '../ui/types.js';

// 【補足】このファイルの役割: エージェントスキル（SKILL.md などで定義され、システムプロンプトに指示を注入する拡張）を
// インストール/リンクする前に、ユーザーの同意を得るための文面生成と Y/n 確認処理を提供する。
// スキルはエージェントの振る舞いを変えられるため、セキュリティ上、導入前に内容の確認を促す必要がある。
// 主な呼び出し元: commands/skills/install.ts、commands/skills/link.ts（非対話の CLI サブコマンド）、
// ui/commands/skillsCommand.tsx（TUI の /skills コマンド）。

// 【補足】同意文面の末尾に付ける警告（chalk.yellow で黄色表示）。

export const SKILLS_WARNING_MESSAGE = chalk.yellow(
  "Agent skills inject specialized instructions and domain-specific knowledge into the agent's system prompt. This can change how the agent interprets your requests and interacts with your environment. Review the skill definitions at the location(s) provided below to ensure they meet your security standards.",
);

/**
 * Builds a consent string for installing agent skills.
 */
// エージェントスキルのインストールへの同意を求める文面を作る。
export async function skillsConsentString(
  skills: SkillDefinition[],
  source: string,
  targetDir?: string,
  isLink = false,
): Promise<string> {
  const action = isLink ? 'Linking' : 'Installing';
  const output: string[] = [];
  output.push(`${action} agent skill(s) from "${source}".`);
  output.push(
    `\nThe following agent skill(s) will be ${action.toLowerCase()}:\n`,
  );
  output.push(...(await renderSkillsList(skills)));

  if (targetDir) {
    const destLabel = isLink ? 'Link' : 'Install';
    output.push(`${destLabel} Destination: ${targetDir}`);
  }
  output.push('\n' + SKILLS_WARNING_MESSAGE);

  return output.join('\n');
}

/**
 * Requests consent from the user to perform an action, by reading a Y/n
 * character from stdin.
 *
 * This should not be called from interactive mode as it will break the CLI.
 */
// 標準入力から Y/n の１文字を読み、操作を行ってよいか
// ユーザーに尋ねる。
// 対話モードで呼ぶと CLI の入力処理が壊れるため、そのモードでは使わない。
export async function requestConsentNonInteractive(
  consentDescription: string,
): Promise<boolean> {
  runLogger.log(consentDescription);
  const result = await promptForConsentNonInteractive(
    'Do you want to continue? [Y/n]: ',
  );
  return result;
}

/**
 * Requests consent from the user to perform an action, in interactive mode.
 *
 * This should not be called from non-interactive mode as it will not work.
 */
// 対話モードで操作を行ってよいかユーザーに尋ねる。
// 非対話モードでは機能しないため、そのモードでは呼び出さない。
export async function requestConsentInteractive(
  consentDescription: string,
  setConfirmationRequest: (value: ConfirmationRequest | null) => void,
): Promise<boolean> {
  return promptForConsentInteractive(
    consentDescription + '\n\nDo you want to continue?',
    setConfirmationRequest,
  );
}

/**
 * Asks users a prompt and awaits for a y/n response on stdin.
 */
// 質問を提示して標準入力で y/n の応答を待つ。
export async function promptForConsentNonInteractive(
  prompt: string,
  defaultValue = true,
): Promise<boolean> {
  const readline = await import('node:readline');
  // 【補足】node:readline は使うときだけ動的 import（await import）して起動時の読み込みを軽くしている。
  // rl.question() はコールバック形式の API なので、new Promise で包んで await できるようにしている。
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      const trimmedAnswer = answer.trim().toLowerCase();
      if (trimmedAnswer === '') {
        resolve(defaultValue);
      } else {
        resolve(['y', 'yes'].includes(trimmedAnswer));
      }
    });
  });
}

/**
 * Asks users an interactive yes/no prompt.
 */
// 対話式の「はい／いいえ」の質問を出す。
async function promptForConsentInteractive(
  prompt: string,
  setConfirmationRequest: (value: ConfirmationRequest | null) => void,
): Promise<boolean> {
  // 【補足】TUI の確認ダイアログを setConfirmationRequest で表示し、ユーザーが確定/キャンセルしたら
  // ダイアログを閉じて（null を設定）Promise を解決する。
  return new Promise<boolean>((resolve) => {
    const close = (confirmed: boolean) => {
      setConfirmationRequest(null);
      resolve(confirmed);
    };
    setConfirmationRequest({
      prompt,
      onConfirm: (resolvedConfirmed) => {
        close(resolvedConfirmed);
      },
      onCancel: () => {
        close(false);
      },
    });
  });
}

/**
 * Shared logic for formatting a list of agent skills for a consent prompt.
 */
// 同意の確認画面に並べるエージェントスキル一覧の共通の整形処理。
async function renderSkillsList(skills: SkillDefinition[]): Promise<string[]> {
  const output: string[] = [];
  for (const skill of skills) {
    output.push(`  * ${chalk.bold(skill.name)}: ${skill.description}`);
    // 【補足】スキル定義ファイルのあるディレクトリのファイル数を表示し、想定外のファイルが含まれていないか確認しやすくする。
    const skillDir = path.dirname(skill.location);
    let fileCountStr = '';
    try {
      const skillDirItems = await fs.readdir(skillDir);
      fileCountStr = ` (${skillDirItems.length} items in directory)`;
    } catch {
      fileCountStr = ` ${chalk.red('(Could not count items in directory)')}`;
    }
    output.push(chalk.dim(`    (Source: ${skill.location})${fileCountStr}`));
    output.push('');
  }
  return output;
}
