/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The one shared `git check-ignore` probe. Consolidated from two
// module-private copies (review's test-plan.ts, team memory's
// team-memory-git-status.ts) so every guard that asks "can this path be
// committed?" gets git's own answer, under a deadline, with no memo — a
// caller that re-asks the same key (a remedy re-check, a write-time
// re-check) must receive a fresh answer, so caching stays caller-side.
//
// Deliberately NOT GitIgnoreParser (gitIgnoreParser.ts): that in-process
// matcher reads the ignore files itself and misses sources a linked
// worktree or a global excludesFile would supply, so its verdict can
// diverge from git's in either direction — a guard needs git's own answer.
//
// 日本語
// 共有される唯一の `git check-ignore` 調査関数。モジュール内に閉じていた 2 つのコピー
// （review の test-plan.ts と、チームメモリの team-memory-git-status.ts）を統合したもので、
// 「このパスはコミット可能か？」を問うすべてのガードが、期限付きで、メモ化なしに git 自身の答えを得られるようにする。
// 同じキーを再度問う呼び出し側（対処後の再確認や、書き込み時の再確認）は新しい答えを受け取らなければならないので、
// キャッシュは呼び出し側の責任にしている。
//
// 意図的に GitIgnoreParser（gitIgnoreParser.ts）は使わない: そのプロセス内マッチャは ignore ファイルを自分で読むため、
// リンクされたワークツリー（linked worktree）やグローバルな excludesFile が提供するソースを見落とし、
// その判定は git の判定とどちらの方向にもずれ得る——ガードには git 自身の答えが必要である。
// 【補足】このファイルの役割: isGitIgnored() 1 関数のみを提供し、パスが git で無視されるかを git 自身に問い合わせる。
// 呼び出し元: packages/cli/src/commands/review/test-plan.ts、packages/core/src/memory/team-memory-git-status.ts。

import { execFileSync } from 'node:child_process';
import { NO_EXEC_CONFIG } from './gitUtils.js';

// 【補足】既定のタイムアウト（5 秒）。`5_000` の `_` は数値リテラルの桁区切り（Java の 5_000 と同じ）。
const GIT_TIMEOUT_MS = 5_000;

/**
 * Returns true when `path` is git-ignored under the worktree at `worktree`.
 * Uses `git check-ignore` (exit 0 = ignored, 1 = not). Any other outcome
 * (git missing, not a worktree, fatal error, kill on the deadline) is
 * treated as not-ignored so a guard never passes on a false signal.
 *
 * Probe a representative FILE, not the directory: a directory-form
 * re-include negation only applies to paths git knows are directories, so
 * probing the directory can spuriously report ignored. The path need not
 * exist — check-ignore evaluates the ignore rules against the pathname.
 *
 * `timeoutMs` bounds the spawn. The 5 s default suits a guard probing its
 * own repository; a caller probing a worktree it does not control passes
 * the generous deadline its other git calls run under — a kill reads as
 * "not ignored", which would accuse a correct Test Plan.
 *
 * 日本語
 * `worktree` のワークツリーにおいて `path` が git で無視（ignore）される場合に true を返す。
 * `git check-ignore` を使う（終了コード 0 = 無視される、1 = 無視されない）。それ以外の結果
 * （git が無い、ワークツリーではない、致命的エラー、期限切れによる kill）は「無視されない」として扱うので、
 * ガードが誤ったシグナルで通過してしまうことはない。
 *
 * ディレクトリではなく、代表となる「ファイル」を調べること: ディレクトリ形式の再包含の否定パターン
 * （例: `!dir/`）は、git がディレクトリだと知っているパスにしか適用されないため、ディレクトリそのものを
 * 調べると誤って「無視される」と報告されることがある。パスは実在しなくてよい——check-ignore は
 * パス名に対して ignore ルールを評価するだけである。
 *
 * `timeoutMs` は子プロセス起動の時間上限。既定の 5 秒は、自分のリポジトリを調べるガードに向いている。
 * 自分が管理していないワークツリーを調べる呼び出し側は、その他の git 呼び出しで使っているのと同じ
 * 余裕のある期限を渡す——kill は「無視されない」と読まれ、正しい Test Plan を誤って咎めることになるからである。
 * 【補足】execFileSync は同期実行で、終了コードが非 0 だと例外を投げる。そのため try が完走すれば
 * 「終了コード 0 = 無視される」、catch に来れば終了コード 1 を含むそれ以外すべて = false になる。
 */
export function isGitIgnored(
  worktree: string,
  path: string,
  timeoutMs: number = GIT_TIMEOUT_MS,
): boolean {
  // A leading ':' in the first component would be parsed as pathspec magic
  // and probe the wrong pathname ('./' disambiguates it as a literal).
  // 最初のパス要素の先頭にある ':' は pathspec マジック（`:(exclude)` 等の特殊記法）として解釈され、
  // 誤ったパス名を調べてしまう（'./' を付けるとリテラルとして明確になる）。
  const probe = path.startsWith(':') ? `./${path}` : path;
  // The verdict must come from `worktree`'s own rules, but git's env
  // family can redirect every input check-ignore reads — repository
  // selectors (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
  // GIT_OBJECT_DIRECTORY, GIT_COMMON_DIR), the config tiers and the
  // inline -c channels (GIT_CONFIG_*), pathspec parsing
  // (GIT_*_PATHSPECS) — and any redirect flips the verdict in one
  // direction or the other. Drop the whole family rather than
  // enumerating channels; `-C worktree` plus the user's own config tiers
  // is all the probe needs. The system tier then gets closed explicitly
  // because it is neither the repo's nor the user's config, and
  // inheriting the ambient GIT_CONFIG_NOSYSTEM would let host policy
  // (/etc/gitconfig) answer for the worktree.
  //
  // 日本語
  // 判定は `worktree` 自身のルールから得なければならないが、git の環境変数群は check-ignore が読む
  // あらゆる入力を差し替えられる——リポジトリの選択（GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
  // GIT_OBJECT_DIRECTORY, GIT_COMMON_DIR）、設定の各階層とインラインの -c 経路（GIT_CONFIG_*）、
  // pathspec の解釈（GIT_*_PATHSPECS）——そしてどの差し替えも判定をどちらかの方向に反転させ得る。
  // 経路を列挙するのではなく、GIT_ で始まる変数をまとめて落とす。調査に必要なのは `-C worktree` と
  // ユーザー自身の設定階層だけである。そのうえで system 階層は明示的に閉じる。system 階層はリポジトリの設定でも
  // ユーザーの設定でもなく、外部から引き継いだ GIT_CONFIG_NOSYSTEM に任せると、ホストのポリシー
  // （/etc/gitconfig）がワークツリーに代わって答えてしまい得るからである。
  // 【補足】NO_EXEC_CONFIG（gitUtils.ts）は `-c core.fsmonitor= -c log.showSignature=false` で、
  // リポジトリ側の設定による任意プログラム実行（fsmonitor フック等）を防ぐ。
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  try {
    execFileSync(
      'git',
      [...NO_EXEC_CONFIG, '-C', worktree, 'check-ignore', '-q', '--', probe],
      {
        stdio: 'ignore',
        timeout: timeoutMs,
        env,
      },
    );
    return true;
  } catch {
    return false;
  }
}
