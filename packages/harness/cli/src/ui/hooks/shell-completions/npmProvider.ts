/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ShellCompletionProvider, CompletionResult } from './types.js';
import { escapeShellPath } from '../useShellCompletion.js';

// 【補足】このファイルの役割: シェルモードで `npm ` と入力したときの引数補完プロバイダー。
// - 第 1 引数: よく使うサブコマンド一覧から前方一致で候補を出す。
// - `npm run <ここ>`: 作業ディレクトリの package.json を読み、scripts のキー（スクリプト名）を候補にする。
// - それ以外は exclusive: false を返し、汎用のファイル名補完に任せる。
// - ./index.ts の providers 配列に登録され、useShellCompletion.ts から使われる。
const NPM_SUBCOMMANDS = [
  'build',
  'ci',
  'dev',
  'install',
  'publish',
  'run',
  'start',
  'test',
];

export const npmProvider: ShellCompletionProvider = {
  command: 'npm',
  async getCompletions(
    tokens: string[],
    cursorIndex: number,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CompletionResult> {
    if (cursorIndex === 1) {
      const partial = tokens[1] || '';
      return {
        suggestions: NPM_SUBCOMMANDS.filter((cmd) =>
          cmd.startsWith(partial),
        ).map((cmd) => ({
          label: cmd,
          value: cmd,
          description: 'npm command',
        })),
        exclusive: true,
      };
    }

    if (cursorIndex === 2 && tokens[1] === 'run') {
      const partial = tokens[2] || '';
      try {
        if (signal?.aborted) return { suggestions: [], exclusive: true };

        const pkgJsonPath = path.join(cwd, 'package.json');
        const content = await fs.readFile(pkgJsonPath, 'utf8');
        // 【補足】JSON.parse の結果を unknown として受け、下の typeof / in で段階的に型を確かめてから使う。
        // TypeScript の型ガード（narrowing）の典型例で、any を使わずに安全に scripts へアクセスするため。
        const pkg = JSON.parse(content) as unknown;

        const scripts =
          pkg &&
          typeof pkg === 'object' &&
          'scripts' in pkg &&
          pkg.scripts &&
          typeof pkg.scripts === 'object'
            ? Object.keys(pkg.scripts)
            : [];

        return {
          suggestions: scripts
            .filter((s) => s.startsWith(partial))
            .map((s) => ({
              label: s,
              value: escapeShellPath(s),
              description: 'npm script',
            })),
          exclusive: true,
        };
      } catch {
        // No package.json or invalid JSON
        // package.json がないか、JSON が不正。
        return { suggestions: [], exclusive: true };
      }
    }

    return { suggestions: [], exclusive: false };
  },
};
