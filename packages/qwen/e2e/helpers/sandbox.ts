/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 【補足】このファイルの役割: E2E テスト 1 件ごとの隔離環境（サンドボックス）を作る。一時ディレクトリの下に
// home / project / tmp を作り、HOME・XDG・TMPDIR・git 設定をすべてその中へ向けた環境変数を用意する。
// 開発者のマシン上の ~/.qwen 設定や API キーがテスト結果に影響しないようにするのが目的。
// run-qwen.ts の newSandbox()/runQwen() から使われる。

// Only these variables reach the CLI from the developer's or runner's shell,
// so a local OPENAI_API_KEY or QWEN_* setting cannot change a result.
// 開発者や CI ランナーのシェルから CLI へ引き継ぐのはこれらの変数だけ。
// ローカルの OPENAI_API_KEY や QWEN_* の設定が結果を変えないようにするため。
const INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM'];

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  /** Base environment for the CLI: HOME, XDG, temp and git config all point inside the sandbox. （CLI に渡す基本の環境変数。HOME、XDG、一時ディレクトリ、git 設定がすべてサンドボックス内を指す） */
  readonly env: Record<string, string>;
  // 【補足】writeUserSettings は <home>/.qwen/settings.json（ユーザー設定）を書き、cleanup はサンドボックスごと削除する。
  writeUserSettings(settings: Record<string, unknown>): Promise<void>;
  cleanup(): Promise<void>;
}

// 【補足】【推測】realpath で実パスに解決するのは、macOS の /var → /private/var のようなシンボリックリンクで
// CLI が報告するパスとテスト側の期待値がずれないようにするため。project では git init して git リポジトリにする。
// USERPROFILE は Windows の HOME 相当、GIT_CONFIG_NOSYSTEM/GLOBAL はシステム/ユーザーの git 設定の読み込みを遮断する。
export async function createSandbox(): Promise<Sandbox> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-e2e-')),
  );
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const tmp = path.join(root, 'tmp');
  await Promise.all([home, project, tmp].map((dir) => fs.mkdir(dir)));

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    NO_COLOR: '1',
  };
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  execFileSync('git', ['init', '-q'], { cwd: project, env });

  return {
    root,
    home,
    project,
    env,
    async writeUserSettings(settings) {
      const dir = path.join(home, '.qwen');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'settings.json'),
        JSON.stringify(settings, null, 2),
      );
    },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}
