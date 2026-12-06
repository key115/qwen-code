/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_FIXED_ENV_PREFIX,
  ENV_GIT_BASH_PATH,
  ENV_CONFIG_DIR,
  ENV_SHELL_PREFIX,
  ENV_SHELL_PREFIX_COMPAT,
} from '../../config/brand.js';
import { createBashShellProvider } from './bashProvider.js';
import type { ShellProvider, ShellSessionContext } from './shellProvider.js';
import { windowsPathToPosixPath } from '../windowsPaths.js';

// 【補足】このファイルの役割: bashProvider.ts の createBashShellProvider() が組み立てる
// コマンド文字列を「本物の bash で実際に実行して」確かめる結合テスト（モックなし）。
// bashProvider.test.ts は組み立て結果の文字列を検査するが、こちらは実行結果（stdout/終了コード）を見る。
// buildExecCommand は概ね次の順でパーツを ` && ` で連結する:
//   1. スナップショット読み込み（ここでは skipSnapshot: true で省略）
//   2. セッション環境スクリプト（フック等が出力した export 群）を `{ ...\n}` で囲んで実行
//   3. PATH ポリシーの適用（設定/プラグインの bin を PATH の先頭へ）
//   4. extglob の無効化、pkill 自己保護
//   5. `eval '<ユーザーコマンド>'`
//   6. `pwd -P` を一時ファイルへ書き出し（cd 後の作業ディレクトリ追跡用）
// どこかの段階が失敗したらユーザーコマンドは実行されない、という性質もここで検証する。

// 【補足】Windows では Git Bash（環境変数で上書き可）、それ以外は /bin/bash を使う。
const shell =
  process.platform === 'win32'
    ? (process.env[ENV_GIT_BASH_PATH] ??
      'C:\\Program Files\\Git\\bin\\bash.exe')
    : '/bin/bash';
const execFileAsync = promisify(execFile);

/** ShellSessionContext 的成员都是必填的，而多数用例只关心其中一个。 （ShellSessionContext のメンバーはすべて必須だが、大半のテストはそのうち 1 つにしか関心がないため、既定値を埋めるヘルパーを用意している） */
function sessionContext(
  overrides: Partial<ShellSessionContext> = {},
): ShellSessionContext {
  return {
    getPluginBinPaths: () => [],
    getSessionEnvScript: async () => null,
    ...overrides,
  };
}

// Intentionally runs on Windows too. CI needs Git for Windows installed (or
// the branded Git Bash path override); a missing shell must not silently skip the regression.
//
// 日本語
// 意図的に Windows でも実行する。CI には Git for Windows（またはブランド別の Git Bash パス上書き設定）が
// 必要。シェルが無いからといって、この回帰テストを黙ってスキップしてはならない。
describe('Bash wrapper execution', () => {
  let directory: string;
  const cwdFiles: string[] = [];
  // 【補足】テストごとに一時ディレクトリを作り、設定ディレクトリやシェルプレフィックス
  // （ENV_SHELL_PREFIX: sudo 等でコマンドを包む外部ラッパー）の環境変数を空にして、
  // 開発者の環境設定がテスト結果に混ざらないようにする。
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'test-bash-regression-'));
    vi.stubEnv(ENV_CONFIG_DIR, '');

    vi.stubEnv(ENV_SHELL_PREFIX, '');
    vi.stubEnv(ENV_SHELL_PREFIX_COMPAT, '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      cwdFiles.splice(0).map((file) => rm(file, { force: true })),
    );
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】組み立て済みコマンドを、ユーザー設定（.bashrc 等）を読まない素の bash で実行する。
  // built.env（PATH プレフィックス用の環境変数など）を子プロセスの環境に渡すのがポイント。
  // cwd 追跡用の一時ファイルは afterEach で削除するため記録しておく。
  async function run(
    built: Awaited<ReturnType<ShellProvider['buildExecCommand']>>,
  ) {
    cwdFiles.push(built.cwdFilePath);
    return execFileAsync(
      shell,
      ['--noprofile', '--norc', '-c', built.commandString],
      {
        cwd: directory,
        env: {
          ...process.env,
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          ...built.env,
        },
        timeout: 5000,
        windowsHide: true,
      },
    );
  }

  // 【補足】CJK 文字・引用符・$・バッククォートを含むパスと、251 個のプラグイン bin という
  // 長い PATH の組み合わせで、ヒアドキュメントの本文が化けずに出力されることを確認する。
  // 長い PATH はコマンド文字列に埋め込まず環境変数（__<接頭辞>BASH_PATH_PREFIX）経由で渡す設計なので、
  // commandString に 'plugin-249' が含まれないことも確認している（Windows のコマンドライン長制限・
  // クォート問題の回避）。skipSnapshot 時はログインシェル（-l）で起動されることも検証。
  it('preserves CJK heredoc, quotes and backslashes with a long special-character PATH', async () => {
    const specialPath = path.join(directory, '中文 插件\'"$HOME`x`', 'bin');
    const paths = [
      specialPath,
      ...Array.from({ length: 250 }, (_, i) =>
        path.join(directory, `plugin-${i}`, 'bin'),
      ),
    ];
    const provider = await createBashShellProvider(shell, {
      skipSnapshot: true,
    });
    const body = String.raw`中文 日本語 한국어 ' " $HOME \\`;
    const command = `while IFS= read -r line; do printf '%s\\n' "$line"; done <<'PAYLOAD'\n${body}\nPAYLOAD\nprintf '%s\\n' "$PATH"`;
    const built = await provider.buildExecCommand(command, {
      id: path.basename(directory),
      sessionContext: sessionContext({ getPluginBinPaths: () => paths }),
    });
    expect(built.commandString).not.toContain('plugin-249');
    expect(provider.getSpawnArgs(built.commandString)).toContain('-l');
    const { stdout, stderr } = await run(built);
    const prefix =
      process.platform === 'win32'
        ? windowsPathToPosixPath(specialPath)
        : specialPath;
    expect(stdout.split('\n')[0]).toBe(body);
    expect(stdout.split('\n')[1]).toMatch(
      new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':'),
    );
    expect(stderr).toBe('');
  });

  // 【補足】プロバイダーはシェル種別ごとにメモ化されて全セッションで共有される。
  // そのため PATH はプロバイダーの状態ではなくコマンドごとに解決しなければならず、
  // 2 つのセッションのコマンドを並行実行しても互いの PATH が混ざらないことを確認する。
  it('keeps per-command PATH values isolated across sessions and concurrent execution', async () => {
    const provider = await createBashShellProvider(shell, {
      skipSnapshot: true,
    });
    const first = await provider.buildExecCommand('printf "%s" "$PATH"', {
      id: `${path.basename(directory)}-1`,
      sessionContext: sessionContext({
        getPluginBinPaths: () => [path.join(directory, 'first')],
      }),
    });
    const second = await provider.buildExecCommand('printf "%s" "$PATH"', {
      id: `${path.basename(directory)}-2`,
      sessionContext: sessionContext({
        getPluginBinPaths: () => [path.join(directory, 'second')],
      }),
    });
    const results = await Promise.all([run(first), run(second)]);
    expect(results[0].stdout.split(':')[0]).toContain('/first');
    expect(results[1].stdout.split(':')[0]).toContain('/second');
  });

  // 【補足】セッション環境スクリプトが失敗した場合（`false`、または PATH を読み取り専用にして
  // 後続の PATH 設定を失敗させる `readonly PATH`）、` && ` 連結によりユーザーコマンドは
  // 実行されないこと（stdout が空、終了コード 1）を確認する。準備が壊れた状態で実行させないため。
  it.each(['false', 'readonly PATH'])(
    'does not run user code after setup fails: %s',
    async (setup) => {
      const provider = await createBashShellProvider(shell, {
        skipSnapshot: true,
      });
      const built = await provider.buildExecCommand('printf SHOULD_NOT_RUN', {
        id: path.basename(directory),
        sessionContext: sessionContext({
          getPluginBinPaths: () => [path.join(directory, 'plugin')],
          getSessionEnvScript: async () => setup,
        }),
      });
      await expect(run(built)).rejects.toMatchObject({ code: 1, stdout: '' });
    },
  );

  // getSessionEnvScript always returns file content ending in a newline; env
  // files may also end with `;` or a comment. None of these may break the
  // `&&`-joined wrapper or hide the user command.
  //
  // 日本語
  // getSessionEnvScript は常に改行で終わるファイル内容を返す。env ファイルは `;` やコメントで
  // 終わることもある。いずれの場合も `&&` で連結したラッパーを壊したり、ユーザーコマンドを
  // （コメントに飲み込ませて）隠したりしてはならない。
  // 【補足】実装は `{ <script>\n}` のように波括弧グループで囲み、閉じ括弧を独立した行に置くことで対処している。
  it.each([
    ['a trailing newline', 'export SESSION_MARKER=ready\n'],
    [
      'multiple lines',
      'export SESSION_MARKER=ready\nexport SESSION_OTHER=1\n',
    ],
    ['a trailing semicolon', 'export SESSION_MARKER=ready;\n'],
    ['a trailing comment', 'export SESSION_MARKER=ready\n# generated'],
  ])(
    'runs the user command after a session script with %s',
    async (_name, setup) => {
      const provider = await createBashShellProvider(shell, {
        skipSnapshot: true,
      });
      const built = await provider.buildExecCommand(
        'printf "%s" "$SESSION_MARKER"',
        {
          id: path.basename(directory),
          sessionContext: sessionContext({
            getSessionEnvScript: async () => setup,
          }),
        },
      );
      const { stdout, stderr } = await run(built);
      expect(stdout).toBe('ready');
      expect(stderr).toBe('');
    },
  );

  // 【補足】セッションスクリプトで定義したエイリアスが、後続の eval 内で使えることを確認する。
  // 波括弧グループはサブシェルを作らず現在のシェルで実行されるため、定義が引き継がれる。
  it('retains aliases defined by session setup before eval', async () => {
    const provider = await createBashShellProvider(shell, {
      skipSnapshot: true,
    });
    const built = await provider.buildExecCommand('fixture_alias', {
      id: path.basename(directory),
      sessionContext: sessionContext({
        getSessionEnvScript: async () =>
          `shopt -s expand_aliases; alias fixture_alias='printf alias-ok'`,
      }),
    });
    expect((await run(built)).stdout).toBe('alias-ok');
  });

  // 【補足】PATH プレフィックス用の環境変数が空文字になった場合（外部で除去された場合など）に、
  // `${VAR:+$VAR:}` 構文により先頭へ余計な `:` が付かないことを確認する。
  // 先頭の空要素はカレントディレクトリを意味し、意図しないコマンド実行の原因になるため。
  it('preserves native PATH without adding the current directory when the prefix is filtered', async () => {
    const provider = await createBashShellProvider(shell, {
      skipSnapshot: true,
    });
    const built = await provider.buildExecCommand('printf "%s" "$PATH"', {
      id: path.basename(directory),
      sessionContext: sessionContext({
        getPluginBinPaths: () => [path.join(directory, 'plugin')],
        getSessionEnvScript: async () => 'export PATH=/usr/bin:/bin',
      }),
    });
    expect(
      (
        await run({
          ...built,
          env: { [`__${BRAND_FIXED_ENV_PREFIX}BASH_PATH_PREFIX`]: '' },
        })
      ).stdout,
    ).toBe('/usr/bin:/bin');
  });

  // 【補足】シェルプレフィックス（ここでは `env -i` で環境変数を全消去してから bash を起動する
  // ラッパースクリプト）が設定されている場合、環境変数経由の PATH は失われる。
  // そのため実装はプレフィックス有りのときだけ `export PATH='...'` をコマンド文字列に直接埋め込む。
  // その結果、プラグインの bin が PATH の先頭に残ることを確認する。
  it('preserves plugin PATH through a configured prefix that clears inherited environment', async () => {
    const wrapper = path.join(directory, 'clean-shell');
    await writeFile(
      wrapper,
      '#!/bin/sh\nexec /usr/bin/env -i PATH=/usr/bin:/bin /bin/bash -c "$1"\n',
      { mode: 0o700 },
    );
    vi.stubEnv(
      ENV_SHELL_PREFIX,
      process.platform === 'win32' ? windowsPathToPosixPath(wrapper) : wrapper,
    );
    const provider = await createBashShellProvider(shell, {
      skipSnapshot: true,
    });
    const built = await provider.buildExecCommand('printf "%s" "$PATH"', {
      id: path.basename(directory),
      sessionContext: sessionContext({
        getPluginBinPaths: () => [path.join(directory, 'plugin')],
      }),
    });
    expect((await run(built)).stdout.split(':')[0]).toContain('/plugin');
  });
});
