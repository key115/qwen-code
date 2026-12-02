/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv, NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: セッションのブランチ操作 API（packages/cli/src/serve/routes/session.ts）
// が使う、git コマンドの薄いラッパー群。ブランチの存在確認・作業ツリーの汚れ判定・祖先判定・
// HEAD 取得・ブランチ作成/切替/削除を提供する。
// 共通の安全策: すべて execFile（シェルを介さない＝コマンドインジェクション対策）で実行し、
// NO_EXEC_CONFIG（`-c core.fsmonitor=` 等）でリポジトリ設定経由の任意プログラム実行を抑え、
// タイムアウトで上限を設ける。
// 【補足】promisify は Node のコールバック形式 API を Promise を返す関数に変換する。
// 非 0 終了コードは reject（例外）になり、error.code に終了コードが入る。
const execFileAsync = promisify(execFile);
const debugLogger = createDebugLogger('GIT_BRANCH_OPS');

// Hard timeout for branch git operations. `git checkout -b` takes the
// repository lock; without a bound, a stuck lock or slow hook would hang the
// request and leave the workspace permanently reserved in
// `inFlightBranchWorkspaces`. Mirrors GitWorktreeService's 30s bound.
//
// 日本語
// ブランチ系 git 操作のハードタイムアウト。`git checkout -b` はリポジトリのロックを取る。
// 上限が無いと、ロックの詰まりや遅いフックでリクエストがハングし、ワークスペースが
// `inFlightBranchWorkspaces`（routes/session.ts の多重実行防止用 Set）に永久に予約されたままになる。
// GitWorktreeService の 30 秒上限に合わせている。
const GIT_BRANCH_TIMEOUT_MS = 30_000;

// The unborn/fault probe in getHeadCommit is diagnostic: a git that just
// timed out will time out again, so the probe gets a small bound of its
// own instead of re-arming the full budget and doubling the worst case.
//
// 日本語
// getHeadCommit 内の「未生成（unborn）HEAD か障害か」の判定プローブは診断目的にすぎない。
// 直前にタイムアウトした git は再びタイムアウトするはずなので、プローブには全予算を
// 再設定せず小さな上限を個別に与え、最悪ケースの待ち時間が倍になるのを避ける。
const HEAD_FAULT_PROBE_TIMEOUT_MS = 5_000;

// 【補足】ローカルブランチ refs/heads/<name> が存在するか。git のエラーはすべて false 扱い。
export async function branchExists(
  cwd: string,
  name: string,
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'rev-parse', '--verify', `refs/heads/${name}`],
      { cwd, timeout: GIT_BRANCH_TIMEOUT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

// 【補足】追跡対象ファイルに未コミットの変更があるか（未追跡ファイルは無視）。
// `--no-optional-locks` で、status が index.lock を取って他の git 操作と競合するのを避ける。
// こちらは git エラー時に例外をそのまま投げる（呼び出し側で扱う）。
export async function isDirtyTree(cwd: string): Promise<boolean> {
  const { stdout } = await execFileAsync(
    'git',
    [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=no',
    ],
    {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: GIT_BRANCH_TIMEOUT_MS,
    },
  );
  return stdout.trim().length > 0;
}

/**
 * Whether `ancestor` is an ancestor of `descendant` (git merge-base
 * --is-ancestor). False on any git error — callers treat that as "not
 * reconcilable" and refuse, fail-closed.
 *
 * 日本語
 * `ancestor` が `descendant` の祖先か（git merge-base --is-ancestor）。git のエラー時は
 * すべて false — 呼び出し側はそれを「整合不能」とみなして拒否する（フェイルクローズド）。
 */
export async function isCommitAncestor(
  ancestor: string,
  descendant: string,
  cwd: string,
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'merge-base', '--is-ancestor', ancestor, descendant],
      { cwd, timeout: GIT_BRANCH_TIMEOUT_MS, env: gitEnv() },
    );
    return true;
  } catch {
    return false;
  }
}

/** Three-valued ancestry, for guards where "unknown" must not pass as "no". （3 値の祖先判定。「不明」を「いいえ」として通してはならないガード用） */
export type CommitAncestry = 'ancestor' | 'not-ancestor' | 'unanswerable';

/**
 * Like {@link isCommitAncestor} but distinguishes an answered "not an
 * ancestor" from a probe that could not answer. `merge-base --is-ancestor`
 * exits 0 when `ancestor` is an ancestor of `descendant`, 1 when it is not,
 * and 128 when either object is absent/unreadable (e.g. a pruned base). A
 * boolean collapse maps both 1 and 128 to false, which a "is it behind?"
 * guard would misread as "not behind" and promote on an unanswerable base
 * (R11-14). Callers that must fail closed on an unreadable object use this.
 *
 * 日本語
 * {@link isCommitAncestor} と同様だが、「祖先ではない」という確定した答えと、プローブが答えられ
 * なかった場合とを区別する。`merge-base --is-ancestor` は、`ancestor` が `descendant` の祖先なら 0、
 * そうでなければ 1、どちらかのオブジェクトが存在しない/読めない場合（例: 刈り取られた（pruned）
 * ベース）は 128 で終了する。真偽値に潰すと 1 と 128 がどちらも false になり、「遅れているか？」を
 * 見るガードがそれを「遅れていない」と誤読して、答えの出ないベースのまま昇格させてしまう（R11-14）。
 * 読めないオブジェクトに対してフェイルクローズドにすべき呼び出し元はこちらを使う。
 */
export async function probeCommitAncestry(
  ancestor: string,
  descendant: string,
  cwd: string,
): Promise<CommitAncestry> {
  try {
    await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'merge-base', '--is-ancestor', ancestor, descendant],
      { cwd, timeout: GIT_BRANCH_TIMEOUT_MS, env: gitEnv() },
    );
    return 'ancestor';
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 'not-ancestor';
    return 'unanswerable';
  }
}

// 【補足】HEAD のコミットハッシュを返す。取得できなければ undefined（呼び出し側は
// 「まだコミットが無い」と解釈する）。失敗時は --verify --quiet で再確認し、
// 再確認が成功した（不整合）場合や、終了コード 1（本当の unborn）以外で失敗した（環境障害）場合は
// ログに警告を残す。失敗時の戻り値はいずれの場合も undefined。
export async function getHeadCommit(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'rev-parse', 'HEAD'],
      {
        cwd,
        timeout: GIT_BRANCH_TIMEOUT_MS,
        env: gitEnv(),
      },
    );
    return stdout.trim();
  } catch (error) {
    // Callers map undefined to "no commits yet" (an unborn HEAD). That is
    // only true when --verify exits 1; a timeout, an unreadable .git, or a
    // non-repository is an environment fault and must leave a log record
    // instead of silently claiming an empty repository.
    // 呼び出し側は undefined を「まだコミットが無い」（unborn HEAD）に対応付ける。それが正しいのは
    // --verify が 1 で終了したときだけである。タイムアウト、読めない .git、リポジトリ外などは
    // 環境の障害であり、空のリポジトリだと黙って主張するのではなくログに記録を残さねばならない。
    try {
      await execFileAsync(
        'git',
        [...NO_EXEC_CONFIG, 'rev-parse', '--verify', '--quiet', 'HEAD'],
        { cwd, timeout: HEAD_FAULT_PROBE_TIMEOUT_MS, env: gitEnv() },
      );
      debugLogger.warn(
        `getHeadCommit: rev-parse HEAD failed in ${cwd} but --verify succeeded: ${error}`,
      );
    } catch (probeError) {
      if ((probeError as { code?: number }).code !== 1) {
        debugLogger.warn(
          `getHeadCommit: git fault reading HEAD in ${cwd}: ${error}`,
        );
      }
    }
    return undefined;
  }
}

// A checkout runs the repository's own `post-checkout` hook whatever config it
// is given — `core.hooksPath` is deliberately not emptied, because qwen installs
// it in every worktree it creates — so the guard below narrows these two calls
// rather than sealing them.
//
// 日本語
// checkout は、どんな設定を渡してもリポジトリ自身の `post-checkout` フックを実行する
// — `core.hooksPath` は意図的に空にしていない。qwen は自分が作るすべてのワークツリーにそれを
// 設定するからである — したがって以下のガード（NO_EXEC_CONFIG）は、この 2 つの呼び出し
// （createBranch / checkoutRef）の危険を完全に封じるのではなく、狭めるだけである。
export async function createBranch(cwd: string, name: string): Promise<void> {
  await execFileAsync('git', [...NO_EXEC_CONFIG, 'checkout', '-b', name], {
    cwd,
    timeout: GIT_BRANCH_TIMEOUT_MS,
  });
}

export async function checkoutRef(cwd: string, ref: string): Promise<void> {
  await execFileAsync('git', [...NO_EXEC_CONFIG, 'checkout', ref], {
    cwd,
    timeout: GIT_BRANCH_TIMEOUT_MS,
  });
}

// 【補足】`-D` はマージ済みか否かに関係なく強制削除する。
export async function deleteBranch(cwd: string, name: string): Promise<void> {
  await execFileAsync('git', [...NO_EXEC_CONFIG, 'branch', '-D', name], {
    cwd,
    timeout: GIT_BRANCH_TIMEOUT_MS,
  });
}
