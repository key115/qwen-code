/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/setup-github` コマンドの定義。
// 実処理（ワークフローのダウンロード、.github/workflows/ への書き込み、.gitignore 更新）は
// packages/cli/src/services/setup-github.ts の setupGithub() が行う。このコマンドはその完了後、
// 「完了メッセージを echo し、README とシークレット設定の GitHub ページをブラウザで開く」
// シェルコマンドを組み立て、run_shell_command ツールの呼び出し（'tool' アクション）として返す。
// そのため、承認モードによってはユーザーにシェルコマンド実行の確認が表示される。

import type { CommandContext } from '../../ui/commands/types.js';
import {
  GITHUB_WORKFLOW_PATHS,
  setupGithub,
  updateGitignore as updateGitignoreWithStatus,
} from '../../services/setup-github.js';

import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { getUrlOpenCommand } from '../../ui/utils/commandUtils.js';
import { t } from '../../i18n/index.js';

// 【補足】テストなど既存の利用側のため、services 側の定数をこのモジュールからも再エクスポートしている。
export { GITHUB_WORKFLOW_PATHS };

// Generate OS-specific commands to open the GitHub pages needed for setup.
// セットアップに必要な GitHub のページを開く、OS ごとのコマンドを生成する。
function getOpenUrlsCommands(readmeUrl: string, secretsUrl?: string): string[] {
  // Determine the OS-specific command to open URLs, ex: 'open', 'xdg-open', etc
  // URL を開く OS 固有のコマンドを決める（例: macOS は 'open'、Linux は 'xdg-open' など）。
  const openCmd = getUrlOpenCommand();

  // Build a list of URLs to open
  // 開く URL の一覧を作る（シークレット設定ページは存在する場合のみ）。
  const urlsToOpen = [readmeUrl];
  if (secretsUrl) urlsToOpen.push(secretsUrl);

  // Create and join the individual commands
  // 個々のコマンドを作成する（結合は呼び出し側で行う）。
  const commands = urlsToOpen.map((url) => `${openCmd} "${url}"`);
  return commands;
}

// Add Qwen Code specific entries to .gitignore file
// .gitignore ファイルに Qwen Code 固有のエントリを追加する。
// 【補足】services 側の updateGitignore（状態を返す版）を包み、戻り値を捨てる互換用のラッパー。
// 現在の参照元は setupGithubCommand.test.ts。
export async function updateGitignore(gitRepoRoot: string): Promise<void> {
  await updateGitignoreWithStatus(gitRepoRoot);
}

export const setupGithubCommand: SlashCommand = {
  name: 'setup-github',
  get description() {
    return t('Set up GitHub Actions');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (
    context: CommandContext,
  ): Promise<SlashCommandActionReturn> => {
    const abortController = new AbortController();

    // If we have a context abort signal (from ESC cancellation), link it to our controller
    // コンテキストに中断シグナル（ESC によるキャンセル）があれば、自前の controller に連動させる。
    // 【補足】{ once: true } でリスナーは 1 回だけ実行される。setupGithub() 完了後は finally で
    // 自前の controller を abort し、ダウンロード処理などの後始末を確実に止める。
    if (context.abortSignal) {
      context.abortSignal.addEventListener(
        'abort',
        () => abortController.abort(),
        { once: true },
      );
    }

    const proxy = context?.services?.config?.getProxy();
    const result = await setupGithub({
      proxy,
      abortSignal: abortController.signal,
    }).finally(() => abortController.abort());

    // Print out a message
    // メッセージを出力する。
    // 【補足】`set -eEuo pipefail` はいずれかのコマンドが失敗したら即座に終了する bash の安全設定。
    // 全コマンドを `&&` でつなぎ、括弧（サブシェル）でまとめて 1 つのシェルコマンドにする。
    const commands = [];
    commands.push('set -eEuo pipefail');
    commands.push(
      `echo "Successfully downloaded ${GITHUB_WORKFLOW_PATHS.length} workflows and updated .gitignore. Follow the steps in ${result.readmeUrl} (skipping the /setup-github step) to complete setup."`,
    );
    commands.push(...getOpenUrlsCommands(result.readmeUrl, result.secretsUrl));

    const command = `(${commands.join(' && ')})`;
    return {
      type: 'tool',
      toolName: 'run_shell_command',
      toolArgs: {
        description:
          'Setting up GitHub Actions to triage issues and review PRs with Qwen.',
        command,
        is_background: false,
      },
    };
  },
};
