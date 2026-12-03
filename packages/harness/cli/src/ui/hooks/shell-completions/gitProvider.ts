/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { internalGitArgs, internalGitEnv } from '@qwen-code/core';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ShellCompletionProvider, CompletionResult } from './types.js';
import { escapeShellPath } from '../useShellCompletion.js';

// 【補足】このファイルの役割: シェルモードで `git ` と入力したときの引数補完プロバイダー。
// - 第 1 引数: よく使うサブコマンド一覧（GIT_SUBCOMMANDS）から前方一致で候補を出す。
// - 第 2 引数: checkout / switch / merge / branch のときは、実際に `git branch` を実行してローカルブランチ名を候補にする。
// - それ以外は exclusive: false を返し、汎用のファイル名補完に任せる。
// - ./index.ts の providers 配列に登録され、useShellCompletion.ts から使われる。

// 【補足】promisify() はコールバック形式の execFile を Promise を返す関数に変換する（await で使えるようにする）。
// execFile はシェルを経由せずにコマンドを直接起動するので、引数がシェルに解釈される心配がない。
const execFileAsync = promisify(execFile);

const GIT_SUBCOMMANDS = [
  'add',
  'branch',
  'checkout',
  'commit',
  'diff',
  'merge',
  'pull',
  'push',
  'rebase',
  'status',
  'switch',
];

export const gitProvider: ShellCompletionProvider = {
  command: 'git',
  async getCompletions(
    tokens: string[],
    cursorIndex: number,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CompletionResult> {
    // We are completing the first argument (subcommand)
    // 第 1 引数（サブコマンド）を補完する。
    if (cursorIndex === 1) {
      const partial = tokens[1] || '';
      return {
        suggestions: GIT_SUBCOMMANDS.filter((cmd) =>
          cmd.startsWith(partial),
        ).map((cmd) => ({
          label: cmd,
          value: cmd,
          description: 'git command',
        })),
        exclusive: true,
      };
    }

    // We are completing the second argument (e.g. branch name)
    // 第 2 引数（ブランチ名など）を補完する。
    if (cursorIndex === 2) {
      const subcommand = tokens[1];
      if (
        subcommand === 'checkout' ||
        subcommand === 'switch' ||
        subcommand === 'merge' ||
        subcommand === 'branch'
      ) {
        const partial = tokens[2] || '';
        try {
          // 【補足】internalGitArgs() / internalGitEnv() は core の utils/gitCommandPolicy.ts が提供する、内部用 git 実行の
          // 共通オプション（git フックを無効化し、危険な ext プロトコルを禁止する -c 設定や、バックグラウンドの
          // インデックス更新を避ける環境変数）。リポジトリ側のフックが補完のたびに走らないようにする。signal を渡すと、入力が変わって補完が
          // 不要になったときに子プロセスを中止できる。--format=%(refname:short) でブランチ名だけを 1 行ずつ出力させる。
          const { stdout } = await execFileAsync(
            'git',
            [...internalGitArgs(), 'branch', '--format=%(refname:short)'],
            { cwd, signal, env: internalGitEnv() },
          );

          const branches = stdout
            .split('\n')
            .map((b) => b.trim())
            .filter(Boolean);

          return {
            suggestions: branches
              .filter((b) => b.startsWith(partial))
              .map((b) => ({
                label: b,
                // 【補足】ブランチ名に空白などが含まれてもシェルで正しく扱えるよう、挿入値はエスケープする。
                value: escapeShellPath(b),
                description: 'branch',
              })),
            exclusive: true,
          };
        } catch {
          // If git fails (e.g. not a git repo), return nothing
          // git が失敗した場合（Git リポジトリの外など）は候補を返さない。
          return { suggestions: [], exclusive: true };
        }
      }
    }

    // Unhandled git argument, fallback to default file completions
    // 個別に扱っていない git の引数には、既定のファイル名補完を使う。
    return { suggestions: [], exclusive: false };
  },
};
