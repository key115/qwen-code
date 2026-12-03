/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { internalGitArgs, internalGitEnv } from '../utils/gitCommandPolicy.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { ENV_PLUGIN_GIT_TIMEOUT_MS } from '../config/brand.js';

// 【補足】このファイルの役割: プラグイン/マーケットプレイスの取得で使う git コマンド実行の共通部品。
// TUI（対話画面）の裏で git を動かすため、SSH のホスト鍵確認やパスワード入力などの「対話プロンプト」が
// 出て画面が固まらないよう、引数と環境変数で非対話モードを強制する。タイムアウトも環境変数で調整可能。
// 呼び出し元: management 配下のマーケットプレイス/プラグイン取得処理、parseMarketplaceInput.ts（git の有無確認）。

const execFileAsync = promisify(execFile);

// 【補足】checkGitAvailable() の結果キャッシュ。null は「まだ調べていない」。
let cachedResult: boolean | null = null;

// 【補足】BatchMode=yes: パスワード等の入力を求めず失敗させる。
// StrictHostKeyChecking=yes: 未知のホスト鍵を自動で受け入れず失敗させる（中間者攻撃対策も兼ねる）。
export const PLUGIN_GIT_SSH_COMMAND =
  'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes';

// 【補足】git 操作の既定タイムアウト 120 秒（`120_000` の `_` は数値の桁区切りで、Java と同じ書き方）。
export const DEFAULT_PLUGIN_GIT_TIMEOUT_MS = 120_000;

// 【補足】環境変数 ENV_PLUGIN_GIT_TIMEOUT_MS があればそのミリ秒値を使う。数値でない・0 以下なら既定値。
export function getPluginGitTimeoutMs(): number {
  const raw = process.env[ENV_PLUGIN_GIT_TIMEOUT_MS];
  if (!raw) return DEFAULT_PLUGIN_GIT_TIMEOUT_MS;

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_PLUGIN_GIT_TIMEOUT_MS;
}

// 【補足】タイムアウトを秒（切り上げ、最低 1 秒）に変換する。下はそれを "120s" のような表示用文字列にする。
// 引数の既定値 `timeoutMs = getPluginGitTimeoutMs()` は呼び出しのたびに評価される（Java には無い構文）。
export function getPluginTimeoutSeconds(
  timeoutMs = getPluginGitTimeoutMs(),
): number {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

export function formatPluginTimeoutDuration(
  timeoutMs = getPluginGitTimeoutMs(),
): string {
  return `${getPluginTimeoutSeconds(timeoutMs)}s`;
}

/**
 * Check if git is available on the system.
 *
 * Memoized so repeated calls within a session return the cached result.
 * Git availability is unlikely to change during a single CLI session.
 *
 * Only checks PATH via `git --version`.
 *
 * 日本語
 * システムで git が使えるかを調べる。
 *
 * 結果はメモ化（memoize）されるので、同一セッション内で何度呼んでもキャッシュ結果を返す。
 * 1 回の CLI セッション中に git の有無が変わることはまず無いため。
 *
 * `git --version` で PATH 上にあるかだけを確認する。
 */
export async function checkGitAvailable(): Promise<boolean> {
  if (cachedResult !== null) return cachedResult;

  try {
    await execFileAsync('git', ['--version'], {
      timeout: 5000,
      windowsHide: true,
    });
    cachedResult = true;
  } catch {
    cachedResult = false;
  }

  return cachedResult;
}

/** Clear the git availability cache. Used for testing purposes. （git の有無キャッシュを消す。テスト用） */
export function clearGitAvailabilityCache(): void {
  cachedResult = null;
}

/**
 * Build git arguments that prevent SSH from opening an interactive prompt on
 * the controlling terminal. The SSH command still honors the user's ssh_config
 * and agent, but unknown host keys and missing credentials fail immediately.
 * An explicit GIT_SSH_COMMAND remains an intentional user override, matching
 * Git's normal precedence rules.
 *
 * 日本語
 * SSH が制御端末で対話プロンプトを開かないようにする git 引数を組み立てる。SSH コマンドは引き続き
 * ユーザーの ssh_config や ssh-agent を尊重するが、未知のホスト鍵や認証情報の不足では即座に失敗する。
 * 環境変数 GIT_SSH_COMMAND を明示的に設定している場合は、git の通常の優先順位どおり
 * ユーザーの意図的な上書きとしてそちらが優先される。
 *
 * 【補足】`-c key=value` は git の一時的な設定上書き。例: buildPluginGitArgs(['clone', url, dir]) →
 * ['...内部用引数', '-c', 'credential.interactive=false', '-c', 'core.sshCommand=ssh -o ...', 'clone', url, dir]
 */
export function buildPluginGitArgs(args: string[]): string[] {
  return [
    ...internalGitArgs(),
    '-c',
    'credential.interactive=false',
    '-c',
    `core.sshCommand=${PLUGIN_GIT_SSH_COMMAND}`,
    ...args,
  ];
}

/**
 * Build an environment that prevents Git and common credential helpers from
 * prompting while plugin maintenance runs behind the interactive TUI.
 *
 * 日本語
 * 対話型 TUI の裏でプラグインの保守処理が動いている間、git や一般的な認証ヘルパーが
 * 入力を求めないようにする環境変数を組み立てる。
 * 【補足】GIT_TERMINAL_PROMPT=0: 端末でのユーザー名/パスワード入力を禁止。GIT_ASKPASS='': GUI の
 * パスワード入力プログラムを無効化。GCM_INTERACTIVE=never: Git Credential Manager の対話を禁止。
 */
export function buildPluginGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...internalGitEnv(env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
  };
}

// 【補足】上記の非対話用引数・環境変数を付けて git を実行する。失敗（非 0 終了・タイムアウト）は例外になる。
export async function execPluginGit(
  args: string[],
  options: {
    cwd?: string;
    timeout: number;
  },
): Promise<void> {
  await execFileAsync('git', buildPluginGitArgs(args), {
    ...options,
    env: buildPluginGitEnv(),
    windowsHide: true,
  });
}
