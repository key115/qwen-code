/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkReadOnlyShellCommand } from './shellReadOnlyValidation.js';
import {
  gitReadOnlyContextReason,
  type ShellReadOnlyContext,
} from './gitReadOnlySafety.js';
import { createShellToolChecker } from '../tool-checkers/checkers/bash-checker.js';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
} from '../../permissions/manager/decision/index.js';

// 【補足】このファイルの役割: gitReadOnlySafety.ts のテスト。
// `git diff` や `git status` のような読み取り専用 Git コマンドは通常ユーザー確認なしで自動許可される。
// しかし作業ディレクトリが「ベアリポジトリ（bare repository）」に見える場合や、`.git` が
// 作業ツリー内の別の場所へリダイレクトされている場合は、自動許可を取りやめる（確認を求める）ことを検証する。
// 【推測】リポジトリ内に仕込まれた Git 設定（core.fsmonitor 等）は読み取り系コマンドでも任意コマンドを実行させうるため、
// 信頼できない Git メタデータの上では「読み取り専用だから安全」と言えない、というのが設計意図。
// gitReadOnlyContextReason() は危険と判断した理由の文字列を返し、問題がなければ undefined を返す。
// 呼び出し元: shellReadOnlyValidation.ts の checkReadOnlyShellCommand() と、bash-checker.ts の自動許可判定。
describe('Git read-only context', () => {
  let root: string;
  let cwd: string;
  let context: ShellReadOnlyContext;

  // 【補足】指定ディレクトリに最小限の正規 Git リポジトリ（.git/objects, .git/refs, .git/HEAD）を作るヘルパー。
  function repository(directory: string) {
    fs.mkdirSync(path.join(directory, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(directory, '.git', 'refs'));
    fs.writeFileSync(
      path.join(directory, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-readonly-'));
    cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    context = { cwd };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // 【補足】実際の Bash ツール用権限チェッカー（createShellToolChecker）でコマンドを判定するヘルパー。
  // allow=true にすると、ユーザー設定に `Bash(git:*)`（git コマンドを常に許可）ルールを入れた状態で判定する。
  // 第 2 引数の `() => context` は、ホスト側（モデルの引数ではない）から実行コンテキストを渡すためのコールバック。
  function permission(
    command: string,
    input: Record<string, unknown> = {},
    allow = false,
  ) {
    const rules: PermissionRules = {
      allow: allow ? { userSettings: ['Bash(git:*)'] } : {},
      deny: {},
      ask: {},
    };
    return createShellToolChecker('Bash', () => context).check(
      { ...input, command },
      {
        cwd,
        mode: PermissionModes.Default,
        rules,
        rulesForTool: rulesForToolName(rules, 'Bash'),
        additionalDirectories: [],
        toolUseId: 'git-check',
      },
    );
  }

  // 【補足】1. 普通のディレクトリでは `git diff` は自動許可
  // 2. cwd に HEAD ファイルを置いてベアリポジトリっぽくすると自動許可されなくなる
  // 3. ただしユーザーが明示的に `Bash(git:*)` を許可していればそのルールが優先されて allow になる
  it('shares Git context guards with permission auto-allow without overriding explicit rules', async () => {
    expect((await permission('git diff')).kind).toBe('allow');
    fs.writeFileSync(path.join(cwd, 'HEAD'), 'ref: refs/heads/main\n');
    expect((await permission('git diff')).kind).not.toBe('allow');
    expect((await permission('git diff', {}, true)).kind).toBe('allow');
  });

  // 【補足】cwd がシンボリックリンク（Windows ではジャンクション）経由の別名でも、正しく実体パスで判定されること。
  it('normalizes symlink cwd spellings', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(cwd, alias, 'junction');
    expect(
      gitReadOnlyContextReason({
        ...context,
        cwd: alias,
      }),
    ).toBeUndefined();
  });

  // 【補足】シンボリックリンク先の「本当の」祖先ディレクトリ（ここでは HEAD を置いた cwd）をたどって判定すること。
  // リンクのパス上の祖先だけを見ると、ベアリポジトリの兆候を見逃してしまう。
  it('checks actual ancestors when the execution directory is a symlink', () => {
    fs.writeFileSync(path.join(cwd, 'HEAD'), 'ref: refs/heads/main\n');
    const nested = path.join(cwd, 'src');
    fs.mkdirSync(nested);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(nested, alias, 'junction');
    expect(gitReadOnlyContextReason({ ...context, cwd: alias })).toContain(
      'Bare repository',
    );
  });

  // 【補足】正規のリポジトリとそのサブディレクトリでは、読み取り系 git コマンドが readonly と判定されること（誤検知しない）。
  it('allows normal repositories and their subdirectories', () => {
    repository(cwd);
    const nested = path.join(cwd, 'src');
    fs.mkdirSync(nested);
    for (const directory of [cwd, nested]) {
      for (const command of [
        'git diff',
        'git show HEAD',
        'git status --short',
      ]) {
        expect(
          checkReadOnlyShellCommand(command, undefined, {
            ...context,
            cwd: directory,
          }).readonly,
        ).toBe(true);
      }
    }
  });

  // 【補足】HEAD / objects / refs はベアリポジトリの目印。cwd かその祖先にあれば拒否理由を返す。
  it.each(['HEAD', 'objects', 'refs'])(
    'rejects bare-repository indicator %s, including in ancestors',
    (name) => {
      fs.writeFileSync(path.join(cwd, name), 'indicator');
      const nested = path.join(cwd, 'src');
      fs.mkdirSync(nested);
      for (const directory of [cwd, nested]) {
        expect(
          gitReadOnlyContextReason({ ...context, cwd: directory }),
        ).toContain('Bare repository');
      }
    },
  );

  // 【補足】正規リポジトリ内で HEAD という名前の通常ファイルを管理していても、ベアリポジトリとは見なさない。
  it('does not interpret normal tracked names as bare metadata in a valid repository', () => {
    repository(cwd);
    fs.writeFileSync(path.join(cwd, 'HEAD'), 'a tracked file');
    expect(gitReadOnlyContextReason(context)).toBeUndefined();
  });

  // 【補足】作業ツリー内に偽の .git ディレクトリを仕込み、`.git` ファイル（gitdir: ポインタ）または
  // シンボリックリンクでそこへ向ける攻撃パターンを拒否する（理由に 'redirection' が含まれる）。
  it.each(['pointer', 'symlink'])(
    'rejects a planted .git %s inside the working tree',
    (kind) => {
      const target = path.join(cwd, 'planted', '.git');
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'HEAD'), 'ref: refs/heads/main\n');
      if (kind === 'pointer')
        fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: planted/.git\n');
      else fs.symlinkSync(target, path.join(cwd, '.git'), 'junction');
      expect(gitReadOnlyContextReason(context)).toContain('redirection');
    },
  );

  // 【補足】`git worktree` で作られた正規のリンク先（外部の .git/worktrees/<名前>）を指すポインタは許可する。
  it('allows a linked worktree pointer into an external .git directory', () => {
    const target = path.join(root, 'main', '.git', 'worktrees', 'project');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${target}\n`);
    expect(gitReadOnlyContextReason(context)).toBeUndefined();
  });

  // 【補足】パスに .git を含まない外部ディレクトリ（＝ベアリポジトリの可能性）へのポインタは拒否する。
  it('rejects a pointer to an external directory without a .git component', () => {
    const target = path.join(root, 'bare');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${target}\n`);
    expect(gitReadOnlyContextReason(context)).toContain('redirection');
  });

  // 【補足】検証できない gitdir データ（存在しない先、ネットワークパス、上限 4096 バイト超の巨大ファイル）は拒否する。
  it.each([
    'gitdir: missing\n',
    'gitdir: /net/untrusted/repo\n',
    'x'.repeat(4097),
  ])('rejects unverifiable gitdir data', (text) => {
    fs.writeFileSync(path.join(cwd, '.git'), text);
    expect(gitReadOnlyContextReason(context)).toBeDefined();
  });

  // 【補足】リンク切れの .git シンボリックリンクも拒否する。
  it('rejects a dangling .git symlink', () => {
    fs.symlinkSync(
      path.join(root, 'missing'),
      path.join(cwd, '.git'),
      'junction',
    );
    expect(gitReadOnlyContextReason(context)).toContain('redirection');
  });

  // 【補足】`cd src && git diff` は移動先の Git コンテキストを事前に検証できないので readonly 扱いしない。
  // 一方 `echo git && pwd` は "git" が単なる引数なので、cwd が存在しなくても readonly と判定する（誤検知防止）。
  it('keeps cd plus Git behind permission checks without misreading quoted arguments', () => {
    expect(
      checkReadOnlyShellCommand('cd src && git diff', undefined, context)
        .readonly,
    ).toBe(false);
    expect(
      checkReadOnlyShellCommand('echo git && pwd', undefined, {
        ...context,
        cwd: '/missing',
      }).readonly,
    ).toBe(true);
  });
});
