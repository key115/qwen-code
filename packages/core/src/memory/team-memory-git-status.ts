/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isGitIgnored } from '../utils/git-ignore.js';
import { findGitRoot } from '../utils/gitUtils.js';
import { getTeamAutoMemoryIndexPath, getTeamAutoMemoryRoot } from './paths.js';

// 【補足】このファイルの役割: チームメモリ（リポジトリ内の .qwen/team-memory/ にコミットして共同作業者と
// 共有するメモリ）が「実際に git で共有されるか」を診断し、共有されない場合の警告文を返す。
// 呼び出し元: packages/core/src/config/config.ts の Config.refreshHierarchicalMemory()
// （チームメモリ有効時、プロジェクトルートごとに 1 回だけ。警告は config の warnings に積まれる）。
// 関連: ./team-memory-sync.ts（実際の git 同期）、../utils/git-ignore.ts（git check-ignore の実行）。

const debugLogger = createDebugLogger('TEAM_MEMORY_GIT_STATUS');

/**
 * Returns true when `filePath` is git-ignored in the repo at `gitRoot`.
 * The path need not exist — check-ignore evaluates the ignore rules against
 * the pathname.
 *
 * We check a representative FILE we would write (the team index), not the
 * directory: a `!.qwen/team-memory/` re-include is a directory-form negation
 * that git only applies to paths it knows are directories, so checking the
 * (nonexistent) directory would spuriously report it ignored. The file path is
 * what actually governs whether our writes can be tracked.
 *
 * 日本語
 * `gitRoot` のリポジトリで `filePath` が git の無視対象（git-ignored）なら true を返す。
 * パスが存在している必要はない。check-ignore はパス名に対して無視ルールを評価するため。
 *
 * ディレクトリではなく、実際に書き込む代表的な「ファイル」（チーム索引）を調べる。
 * `!.qwen/team-memory/` という再包含（re-include）はディレクトリ形式の否定ルールで、git は
 * ディレクトリだと分かっているパスにしか適用しない。そのため（存在しない）ディレクトリを調べると、
 * 誤って「無視されている」と報告してしまう。書き込みが追跡（track）されるかを実際に決めるのは
 * ファイルパスの方である。
 */
function isTeamFileGitIgnored(gitRoot: string, filePath: string): boolean {
  const rel = path.relative(gitRoot, filePath) || '.';
  // Errors are treated as not-ignored: at THIS call site a false signal must
  // never produce a user-facing warning (missed warnings are the accepted
  // trade-off) — the same error→not-ignored default the shared probe
  // documents.
  // （エラーは「無視されていない」扱いにする。この呼び出し箇所では、誤ったシグナルによって
  // ユーザー向けの警告を決して出してはならない（警告の見逃しは許容するトレードオフ）。
  // 共有プローブ（isGitIgnored）が文書化している「エラー→無視されていない」の既定と同じ。）
  return isGitIgnored(gitRoot, rel);
}

/**
 * Team memory only actually reaches collaborators when its directory is
 * git-tracked. Two silent-inert cases defeat that: there is no git root (saved
 * memories land in an untracked local dir), or the directory is git-ignored —
 * e.g. a `.qwen/` directory-form ignore, which git never descends into, so a
 * `!`-reinclude below it is a no-op. Both leave the tier looking enabled while
 * sharing nothing.
 *
 * Returns a one-line user-facing warning for those cases, or null when team
 * memory will be shared normally. Call only when the tier is actually active.
 *
 * 日本語
 * チームメモリが実際に共同作業者へ届くのは、そのディレクトリが git で追跡されている場合だけである。
 * これを黙って無効化してしまうケースが 2 つある: git ルートが無い（保存したメモリが追跡されない
 * ローカルディレクトリに置かれる）場合と、ディレクトリが git-ignore されている場合
 * （例: ディレクトリ形式の `.qwen/` 無視。git はその中に降りていかないので、その下での `!` による
 * 再包含は効かない）。どちらも、階層（tier）は有効に見えるのに何も共有されない状態になる。
 *
 * それらのケースでは 1 行のユーザー向け警告文を返し、チームメモリが正常に共有されるなら null を返す。
 * この階層が実際に有効なときだけ呼ぶこと。
 */
export function getTeamMemoryShareabilityWarning(
  projectRoot: string,
): string | null {
  const teamRoot = getTeamAutoMemoryRoot(projectRoot);
  const gitRoot = findGitRoot(teamRoot);
  if (!gitRoot) {
    debugLogger.debug(`No git root for team memory at ${teamRoot}.`);
    return (
      `Team memory is enabled, but ${teamRoot} is not inside a git ` +
      `repository, so saved memories stay local and are not shared with ` +
      `collaborators.`
    );
  }
  // Probe BOTH the index and a representative topic file. Judging only by the
  // index lets a config that re-includes MEMORY.md but ignores the memory files
  // (e.g. `.qwen/team-memory/*.md` + `!.qwen/team-memory/MEMORY.md`) pass while
  // sharing nothing: the committed index would point at files no collaborator
  // can see. 'feedback.md' is a representative topic name; check-ignore matches
  // the pathname against the ignore rules whether or not the file exists.
  //
  // 日本語
  // 索引と代表的なトピックファイルの「両方」を調べる。索引だけで判断すると、MEMORY.md は再包含するが
  // メモリファイルは無視する設定（例: `.qwen/team-memory/*.md` + `!.qwen/team-memory/MEMORY.md`）が、
  // 何も共有しないのに合格してしまう。コミットされた索引は、どの共同作業者にも見えないファイルを
  // 指すことになる。'feedback.md' は代表的なトピック名で、check-ignore はファイルの有無に関係なく
  // パス名を無視ルールと照合する。
  const indexIgnored = isTeamFileGitIgnored(
    gitRoot,
    getTeamAutoMemoryIndexPath(projectRoot),
  );
  const topicIgnored = isTeamFileGitIgnored(
    gitRoot,
    path.join(teamRoot, 'feedback.md'),
  );
  if (indexIgnored || topicIgnored) {
    debugLogger.debug(
      `Team memory at ${teamRoot} is git-ignored (index=${indexIgnored}, topic=${topicIgnored}).`,
    );
    return (
      `Team memory is enabled, but ${teamRoot} is git-ignored, so saved ` +
      `memories are not shared. If your .gitignore excludes '.qwen/' ` +
      `(directory form), change it to '.qwen/*' and re-include ` +
      `'.qwen/team-memory/' (and its contents, e.g. '!.qwen/team-memory/**').`
    );
  }
  return null;
}
