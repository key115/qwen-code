/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { internalGitArgs, internalGitEnv } from './gitCommandPolicy.js';
import { execPluginGit } from '../plugins/pluginGit.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSystemContext,
  getSystemContext,
} from '../context/system-context.js';
import { listGitFiles } from './filesearch/gitFileList.js';

// 【補足】このファイルの役割: Qwen Code が「内部的に」実行する git コマンドのセキュリティ方針の結合テスト
// （本物の git を実行し、一時リポジトリを作って検証する）。
// 背景: git の設定（.git/config など）には、git 実行時に任意のプログラムを起動させられる項目がある。
//   - core.fsmonitor: ファイル変更監視ヘルパー（git status 等で実行される）
//   - filter.<name>.clean / process: .gitattributes で指定したファイルの内容変換プログラム
//   - protocol ext:: : リモート URL として任意コマンドを実行するプロトコル
//   - hooks: post-checkout などのフック（init.templateDir 経由で clone 先にも入る）
// 悪意あるリポジトリを開いただけで、エージェントのコンテキスト収集（git status など）がこれらを
// 起動してしまうと任意コード実行になる。そこで gitCommandPolicy.ts の internalGitArgs() が
// コマンドごとに `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never` を付ける。
// 各テストは「まず普通の git ではヘルパーが実際に動く（陽性対照）」ことを確かめてから、
// 「内部の git 経由では動かない」ことと「リポジトリの設定自体は書き換えていない」ことを確認する。
// ヘルパーが動いたかどうかは、ヘルパーが書き出すマーカーファイルの有無で判定する。

// 【補足】fsmonitor の分離: ローカル設定・include で読み込む別ファイル・worktree 設定の 3 経路それぞれで
// core.fsmonitor ヘルパーを仕込み、context/system-context.ts の getSystemContext()（LLM に渡す
// gitStatus などを集める）と filesearch/gitFileList.ts の listGitFiles() が実行しないことを確認する。
describe('internal Git fsmonitor isolation', () => {
  let root: string;

  afterEach(async () => {
    clearSystemContext('fsmonitor-regression');
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['local', 'include', 'worktree'])(
    'does not execute a helper from %s configuration',
    async (source) => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-fsmonitor-'));
      const repo = path.join(root, 'repo');
      await fs.mkdir(repo);
      // Keep the fixture independent of the developer's Git environment.
      // テスト用リポジトリを、開発者自身の Git 環境（システム／グローバル設定）から独立させる。
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
      };
      const git = (args: string[]) =>
        execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
      git(['init', '-q']);
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'before\n');
      git(['-c', 'core.fsmonitor=false', 'add', 'tracked.txt']);
      const marker = path.join(repo, 'fsmonitor-ran');
      const helper = path.join(repo, 'monitor');
      await fs.writeFile(
        helper,
        '#!/bin/sh\nprintf executed > fsmonitor-ran\nprintf "token\\000"\n',
        { mode: 0o755 },
      );
      if (source === 'include') {
        const config = path.join(root, 'included-config');
        git(['config', '--file', config, 'core.fsmonitor', helper]);
        git(['config', 'include.path', config]);
      } else if (source === 'worktree') {
        git(['config', 'extensions.worktreeConfig', 'true']);
        git(['config', '--worktree', 'core.fsmonitor', helper]);
      } else {
        git(['config', 'core.fsmonitor', helper]);
      }
      // Positive control: prove this fixture would execute the helper.
      // 陽性対照（positive control）: このテスト環境なら普通の git はヘルパーを実行してしまうことを証明する。
      // （これがないと「そもそもヘルパーが動かない環境だった」ために合格する偽陽性を見逃す）
      git(['status', '--short']);
      expect(await fs.readFile(marker, 'utf8')).toBe('executed');
      await fs.unlink(marker);
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'after\n');

      // 【補足】ここから内部 git 経由の検証。NODE_ENV=development にするのは、system-context.ts が
      // NODE_ENV=test のとき git 状態の収集を省略するため（vitest は既定で test を設定する）。
      // git 設定の環境変数も上と同じく隔離する。
      // gitStatus に変更ファイルが含まれる（＝処理自体は正しく動く）のに、マーカーは作られない（ENOENT）ことを確認する。
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', env.GIT_CONFIG_GLOBAL);
      const context = await getSystemContext('fsmonitor-regression', repo);
      expect(context['gitStatus']).toContain('tracked.txt');
      expect(
        await listGitFiles({ cwd: repo, args: ['--cached'], timeoutMs: 5000 }),
      ).toContain('tracked.txt');
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      // The override is per command, not a persistent repository mutation.
      // 上書きはコマンド単位（-c オプション）であり、リポジトリの設定を永続的に書き換えるものではない。
      expect(git(['config', '--get', 'core.fsmonitor']).trim()).toBe(helper);
    },
  );
});

// Filters are intentionally not executed by automatic context collection.
// This preflight is not a sandbox and does not guard later user Git commands.
//
// 日本語
// 自動的なコンテキスト収集では、フィルター（filter）を意図的に実行しない。
// この事前チェック（preflight）はサンドボックスではなく、後でユーザーが実行する Git コマンドは保護しない。
// 【補足】フィルターは core.fsmonitor と違い -c で無効化できないため、getSystemContext() は
// 「フィルター設定があるか」を先に調べ、あれば git status の収集自体をやめて
// 'not collected: Git content filters are configured' と記録する（ブランチ名などは残す）。
// local / include / worktree / global の 4 経路 × clean / process の 2 種類 = 8 通りを it.each で検証する。
// リポジトリ名に空白と中国語（'repo space 中文'）を含めるのは、パスのクォート・エンコード処理の不具合も拾うため。
describe('automatic Git status filter preflight', () => {
  let root: string;
  afterEach(async () => {
    clearSystemContext('filter-regression');
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each(
    ['local', 'include', 'worktree', 'global'].flatMap((source) =>
      ['clean', 'process'].map((kind) => ({ source, kind })),
    ),
  )(
    'skips $kind from $source but retains branch context',
    async ({ source, kind }) => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-filter-'));
      const repo = path.join(root, 'repo space 中文');
      await fs.mkdir(repo);
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'global-config'));
      const git = (args: string[]) =>
        execFileSync('git', ['-C', repo, ...args], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      git(['init', '-q']);
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'before\n');
      await fs.writeFile(
        path.join(repo, '.gitattributes'),
        '*.txt filter=review\n',
      );
      git(['add', '.']);
      git([
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-qm',
        'fixture',
      ]);
      const branch = git(['branch', '--show-current']).trim();
      const marker = path.join(repo, 'filter-ran');
      await fs.writeFile(
        path.join(repo, 'filter-helper'),
        '#!/bin/sh\nprintf ran > filter-ran\n' +
          (kind === 'clean' ? 'cat\n' : 'exit 1\n'),
        { mode: 0o755 },
      );
      const key = `filter.review.${kind}`;
      if (source === 'include') {
        const included = path.join(root, 'included');
        git(['config', '--file', included, key, './filter-helper']);
        git(['config', 'include.path', included]);
      } else if (source === 'worktree') {
        git(['config', 'extensions.worktreeConfig', 'true']);
        git(['config', '--worktree', key, './filter-helper']);
      } else {
        git([
          'config',
          source === 'global' ? '--global' : '--local',
          key,
          './filter-helper',
        ]);
      }
      // Same-size modification forces content comparison instead of a size shortcut.
      // サイズが同じ変更にすることで、git がサイズ差だけで「変更あり」と判断する近道を使えず、
      // 内容比較（＝フィルター実行）を行わざるを得なくする。'before\n' と 'after!\n' はどちらも 7 バイト。
      // 【補足】utimes で更新時刻も未来にずらし、git に確実に再確認させている。
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'after!\n');
      await fs.utimes(
        path.join(repo, 'tracked.txt'),
        new Date(),
        new Date(Date.now() + 3000),
      );
      try {
        git(['-c', 'core.fsmonitor=false', 'status', '--short']);
      } catch {
        // The deliberately invalid process protocol exits after writing the marker.
        // （process フィルターは）わざと不正なプロトコル実装にしてあり、マーカーを書いた後に異常終了する。
        // そのため git status が失敗しても無視する。
      }
      // 【補足】ここまでが陽性対照（普通の git ならフィルターが動く）。以降で内部収集では動かないことを確認する。
      expect(await fs.readFile(marker, 'utf8')).toBe('ran');
      await fs.unlink(marker);

      const context = await getSystemContext('filter-regression', repo);
      expect(context['gitStatus']).toContain(`Current branch: ${branch}`);
      expect(context['gitStatus']).toContain(
        'not collected: Git content filters are configured',
      );
      expect(context['gitStatus']).not.toContain('(clean)');
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(['config', '--get', key]).trim()).toBe('./filter-helper');
    },
  );
});

// 【補足】internalGitArgs() / internalGitEnv()（gitCommandPolicy.ts）と、プラグインのインストールで使う
// plugins/pluginGit.ts の execPluginGit() の方針を直接検証する。
describe('internal Git command policy', () => {
  let root: string;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】リポジトリ側で protocol.ext.allow=always と許可していても、内部 git では ext:: プロトコルが
  // 'not allowed' で拒否されること。一方で https / ssh の許可設定は内部引数で上書きされない
  // （通常の clone/fetch が壊れない）ことも確認する。
  it('blocks ext despite repository opt-in, preserving https/ssh configuration', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-git-policy-'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'empty'));
    const git = (args: string[]) =>
      execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    git(['init', '-q']);
    git(['config', 'protocol.ext.allow', 'always']);
    for (const protocol of ['https', 'ssh']) {
      git(['config', `protocol.${protocol}.allow`, 'always']);
      expect(
        git([
          ...internalGitArgs(),
          'config',
          '--get',
          `protocol.${protocol}.allow`,
        ]).trim(),
      ).toBe('always');
    }
    const helper = path.join(root, 'ext-helper');
    const marker = path.join(root, 'ext-ran');
    await fs.writeFile(helper, '#!/bin/sh\nprintf ran > ext-ran\nexit 1\n', {
      mode: 0o755,
    });
    try {
      git(['ls-remote', `ext::${helper}`]);
    } catch {
      /* No Git protocol server is needed. */
      /* （Git プロトコルのサーバーは不要。ヘルパーが起動したかどうかだけ分かればよいので失敗は無視する） */
    }
    expect(await fs.readFile(marker, 'utf8')).toBe('ran');
    await fs.unlink(marker);
    expect(() =>
      git([...internalGitArgs(), 'ls-remote', `ext::${helper}`]),
    ).toThrow(/not allowed/);
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(['config', '--get', 'protocol.ext.allow']).trim()).toBe(
      'always',
    );
  });

  // 【補足】グローバル設定の init.templateDir に post-checkout フックを仕込んだ状態で、execPluginGit による
  // clone と checkout がフックを実行しない（hook-ran ファイルが作られない）こと。
  // プラグインのインストールで、ユーザー環境やテンプレート経由のフックが勝手に動くのを防ぐ。
  it('clones and checks out through the plugin helper without template hooks', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-git-clone-'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'global'));
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    const git = (args: string[]) =>
      execFileSync('git', [...internalGitArgs(), '-C', source, ...args], {
        encoding: 'utf8',
        env: internalGitEnv(),
        stdio: 'pipe',
      });
    git(['init', '-q']);
    await fs.writeFile(path.join(source, 'file.txt'), 'content');
    git(['add', '.']);
    git([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'initial',
    ]);
    const template = path.join(root, 'template');
    await fs.mkdir(path.join(template, 'hooks'), { recursive: true });
    await fs.writeFile(
      path.join(template, 'hooks', 'post-checkout'),
      '#!/bin/sh\nprintf ran > hook-ran\n',
      { mode: 0o755 },
    );
    git(['config', '--global', 'init.templateDir', template]);
    const target = path.join(root, 'target');
    await execPluginGit(['clone', source, target], { timeout: 5000 });
    expect(await fs.readFile(path.join(target, 'file.txt'), 'utf8')).toBe(
      'content',
    );
    await expect(fs.stat(path.join(target, 'hook-ran'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await execPluginGit(['checkout', '--detach', 'HEAD'], {
      cwd: target,
      timeout: 5000,
    });
    await expect(fs.stat(path.join(target, 'hook-ran'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
