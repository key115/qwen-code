/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginGit.ts（プラグイン/マーケットプレイスの git clone などで使う
// 引数・環境変数・タイムアウトの組み立て）の単体テスト。
// プラグイン取得はバックグラウンドで走るため、git が SSH パスフレーズや認証情報の入力待ちで
// 固まらない（非対話 non-interactive）ことが重要で、その設定が付くことを検証している。

import { internalGitArgs } from '../utils/gitCommandPolicy.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ENV_PLUGIN_GIT_TIMEOUT_MS } from '../config/brand.js';

import {
  buildPluginGitArgs,
  buildPluginGitEnv,
  clearGitAvailabilityCache,
  DEFAULT_PLUGIN_GIT_TIMEOUT_MS,
  formatPluginTimeoutDuration,
  getPluginGitTimeoutMs,
  getPluginTimeoutSeconds,
  PLUGIN_GIT_SSH_COMMAND,
} from './pluginGit.js';

describe('pluginGit', () => {
  // 【補足】git の有無判定はメモ化（キャッシュ）されるため、テスト間で持ち越さないようにクリアする。
  afterEach(() => {
    clearGitAvailabilityCache();
    vi.unstubAllEnvs();
  });

  // 【補足】git コマンドの前に `-c credential.interactive=false` と
  // `-c core.sshCommand=ssh -o BatchMode=yes ...` が挿入されることを確認する。
  // これにより認証が必要な場合でもプロンプトを出さず即失敗する。
  it('forces SSH and credential handling to be non-interactive', () => {
    expect(
      buildPluginGitArgs(['clone', 'git@github.com:owner/repo.git']),
    ).toEqual([
      ...internalGitArgs(),
      '-c',
      'credential.interactive=false',
      '-c',
      `core.sshCommand=${PLUGIN_GIT_SSH_COMMAND}`,
      'clone',
      'git@github.com:owner/repo.git',
    ]);
  });

  // 【補足】環境変数でも入力プロンプトを無効化する: GIT_TERMINAL_PROMPT=0、GIT_ASKPASS を空、
  // Git Credential Manager の GCM_INTERACTIVE=never。PATH など他の値はそのまま引き継がれる。
  it('disables Git and credential-manager prompts', () => {
    expect(
      buildPluginGitEnv({
        PATH: '/usr/bin',
        GIT_TERMINAL_PROMPT: '1',
        GIT_ASKPASS: '/tmp/askpass',
        GCM_INTERACTIVE: 'always',
      }),
    ).toMatchObject({
      PATH: '/usr/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
    });
  });

  // 【補足】ユーザーが GIT_SSH_COMMAND で独自の鍵などを指定している場合は上書きしない（互換性維持）。
  it('preserves an explicit SSH command for compatibility', () => {
    expect(
      buildPluginGitEnv({
        GIT_SSH_COMMAND: 'ssh -i /tmp/plugin-key',
      }),
    ).toMatchObject({
      GIT_SSH_COMMAND: 'ssh -i /tmp/plugin-key',
    });
  });

  // 【補足】1501ms を指定すると実行用は 1501ms、表示用の秒数は切り上げで 2 秒（"2s"）になる。
  // 実行と進捗表示が同じ設定値から計算されることを確認する。
  it('uses one timeout policy for execution and progress display', () => {
    vi.stubEnv(ENV_PLUGIN_GIT_TIMEOUT_MS, '1501');

    expect(getPluginGitTimeoutMs()).toBe(1501);
    expect(getPluginTimeoutSeconds()).toBe(2);
    expect(formatPluginTimeoutDuration()).toBe('2s');
  });

  // 【補足】数値として解釈できない値なら既定のタイムアウト（120 秒）に戻る。
  it('falls back to the default timeout for invalid configuration', () => {
    vi.stubEnv(ENV_PLUGIN_GIT_TIMEOUT_MS, 'invalid');

    expect(getPluginGitTimeoutMs()).toBe(DEFAULT_PLUGIN_GIT_TIMEOUT_MS);
  });
});
