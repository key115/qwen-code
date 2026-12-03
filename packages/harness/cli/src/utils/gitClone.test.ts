/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cloneFromGit } from './gitClone.js';

// 【補足】このファイルの役割: gitClone.ts の cloneFromGit()（スキル/拡張機能のインストール時に
// Git リポジトリを取得する関数。utils/skillUtils.ts から呼ばれる）を、本物の git コマンドで検証する。
// 重点はセキュリティ: 取得したリポジトリや利用者の Git 設定によって任意コマンドが実行されないこと。

// Exercise real Git: mocks cannot catch dependency-level argument rejection.
// 実際の Git を動かす。依存する実装に引数を拒否される問題はモックでは検出できない。
describe('cloneFromGit with real Git', () => {
  let root: string;
  let source: string;
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' });

  beforeEach(() => {
    // 【補足】一時ディレクトリにテスト用の取得元リポジトリ（source）を作り、初期コミットを 1 つ入れる。
    // GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL で、システムや開発者本人の ~/.gitconfig を読まず
    // テスト専用のグローバル設定ファイルを使わせる（テスト結果を環境に依存させないため）。
    // GITHUB_TOKEN を空にするのは、cloneFromGit が URL にトークンを埋め込む処理を発動させないため。
    root = mkdtempSync(path.join(os.tmpdir(), 'skill-git-'));
    source = path.join(root, 'source');
    mkdirSync(source);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'global'));
    vi.stubEnv('GITHUB_TOKEN', '');
    git(source, ['init']);
    git(source, ['config', 'user.email', 'test@example.invalid']);
    git(source, ['config', 'user.name', 'Test']);
    writeFileSync(path.join(source, 'content'), 'default');
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'initial']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('clones, fetches and checks out the requested ref without running hooks or fsmonitor', async () => {
    // 【補足】攻撃シナリオの再現: グローバル設定に core.hooksPath（post-checkout フック）と
    // core.fsmonitor（ファイル監視コマンド）を仕込み、実行されると marker ファイルを作るようにする。
    // そのうえで 'selected' ブランチを指定してクローンし、
    //   - 内容が 'selected' ブランチのもの（ref 指定が効いている）
    //   - marker が作られていない（フック/fsmonitor が実行されていない）
    // ことを確認する。internalGit.ts の execInternalGit() が core の internalGitArgs() /
    // internalGitEnv() の安全ポリシーを付けて git を起動していることの検証。
    const marker = path.join(root, 'executed');
    const hooks = path.join(root, 'hooks');
    mkdirSync(hooks);
    const payload = `#!/bin/sh\ntouch '${marker}'\n`;
    writeFileSync(path.join(hooks, 'post-checkout'), payload, { mode: 0o755 });
    const monitor = path.join(root, 'monitor');
    writeFileSync(monitor, payload, { mode: 0o755 });
    git(source, ['checkout', '-b', 'selected']);
    writeFileSync(path.join(source, 'content'), 'selected');
    git(source, ['commit', '-am', 'selected']);
    git(source, ['checkout', '-b', 'default', 'HEAD~1']);
    git(source, ['config', '--global', 'core.hooksPath', hooks]);
    git(source, ['config', '--global', 'core.fsmonitor', monitor]);
    const destination = path.join(root, 'destination');
    mkdirSync(destination);
    await cloneFromGit({ source, ref: 'selected', type: 'git' }, destination);
    expect(readFileSync(path.join(destination, 'content'), 'utf8')).toBe(
      'selected',
    );
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects ext transport even when ambient config allows it', async () => {
    // 【補足】Git の ext:: トランスポートは任意コマンドを実行できる危険な機能。
    // 環境の設定（protocol.ext.allow=always）で許可されていても拒否されることを確認する。
    git(source, ['config', '--global', 'protocol.ext.allow', 'always']);
    const destination = path.join(root, 'destination');
    mkdirSync(destination);
    await expect(
      cloneFromGit({ source: 'ext::echo test', type: 'git' }, destination),
    ).rejects.toThrow("transport 'ext' not allowed");
  });
});
