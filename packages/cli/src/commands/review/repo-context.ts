/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review repo-context` サブコマンドの実装。/review スキル（SKILL.md）の
// medium/high effort で、`fetch-pr`（または capture-local / plan-diff）の後、`emit-workflow` の前に実行される。
// レビュー対象リポジトリの「リポジトリコンテキスト」（必須レビュー担当・関連ファイル・推奨テストなど）を
// 提供側（provider。現状は ./lib/manifest-repository-context.ts のみ）に計算させ、
//   - 独立した成果物ファイル（--out）に JSON で書き、
//   - plan レポート（--plan）の repositoryContext フィールドにも書き込む（同じ実行の plan を「拡充」する）。
// セキュリティ上の要点: コンテキストの元になる識別ファイル（マニフェスト）は PR の head ではなく、
// 信頼できるマージベース（merge base）から読む。PR 作者が書き換えたマニフェストでレビュー体制を操作されないためである。
// もう 1 つの要点: plan の mtime は「実行の起点（run epoch）」として各種記録の柵に使われるので、書き換え後も
// mtime を元に戻す（commitPlanPreservingEpoch）。
// 関連: ./lib/repository-context.ts（型と検証）、./lib/roster.ts（担当者選定）、./lib/worktree.ts（gitfile の信頼検査）。

import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { DOCS_NAV_PROFILE } from './lib/docs-nav-profile.js';
import { git, gitOpt, gitRaw } from './lib/git.js';
import { manifestRepositoryContextProvider } from './lib/manifest-repository-context.js';
import { isSameFile } from './lib/same-file.js';
import { untrustedGitfile } from './lib/worktree.js';
import {
  isSafeRepositoryRelativePath,
  MAX_IDENTITY_BYTES,
  type RepositoryContext,
  type RepositoryContextProvider,
  validateRepositoryContext,
} from './lib/repository-context.js';
import { stringifyPlanReport } from './lib/report.js';
import {
  contextRoleRunsInThisReview,
  reviewMode,
  type RosterPlan,
} from './lib/roster.js';

// 【補足】yargs の引数。plan: 更新する plan レポート、worktree: レビュー用ワークツリー、out: コンテキスト成果物の出力先。
interface RepoContextArgs {
  plan: string;
  worktree: string;
  out: string;
}

interface PlanFile {
  path: unknown;
}

// 【補足】plan レポートのうち、このコマンドが読み書きするフィールドだけを型付けしたもの。
// `[key: string]: unknown` はインデックスシグネチャで、その他の任意のキーも保持できる（読み書きで落とさない）。
// 値をすべて unknown にしているのは、外部 JSON を検証前に信頼しないため。
interface MutablePlan {
  files?: unknown;
  worktreePath?: unknown;
  mergeBaseSha?: unknown;
  baseFetchFailed?: unknown;
  repositoryContext?: unknown;
  reviewProfile?: unknown;
  [key: string]: unknown;
}

// 【補足】既定の提供側の一覧。先頭から順に試し、最初に null 以外を返した提供側の結果を採用する（contextFromProviders）。
// テストでは runRepoContext の第 2 引数で差し替えられる。
export const REPOSITORY_CONTEXT_PROVIDERS: readonly RepositoryContextProvider[] =
  [manifestRepositoryContextProvider];

// 【補足】plan に記録された worktreePath が、実際の --worktree（realpath 済み）と同じ場所を指すか判定する。
// 相対パスで記録されている場合は、カレントディレクトリ基準と、git の共通ディレクトリ（--git-common-dir）の
// 親（＝メインのリポジトリ）基準の両方を候補にする。
function recordedWorktreeMatches(
  recordedPath: string,
  worktree: string,
): boolean {
  const candidates = [resolve(recordedPath)];
  if (!isAbsolute(recordedPath)) {
    const commonDir = gitOpt('-C', worktree, 'rev-parse', '--git-common-dir');
    if (commonDir !== null) {
      candidates.push(
        resolve(dirname(resolve(worktree, commonDir)), recordedPath),
      );
    }
  }
  return candidates.some(
    (candidate) =>
      existsSync(candidate) && realpathSync(candidate) === worktree,
  );
}

/**
 * Which identity source this plan may read from. `local` — no merge base was
 * ever recorded (a capture-local / plan-diff plan): the worktree. `base` — a
 * trusted, resolved merge base: that commit only. `none` — NO source, for
 * two PR states the pipeline itself degrades: a base that never resolved
 * (`fetch-pr` records `mergeBaseSha: null` rather than failing) and a FAILED
 * base fetch (`merge-base` documents the state as not fatal, `fetch-pr`
 * warns and continues on a possibly stale sha, `base-tree` refuses one — a
 * possibly stale sha is not a trusted identity source either). The shape
 * matters: the natural-looking fallback would read the manifest from the PR
 * head, the exact read the trust boundary exists to forbid, so the command
 * writes a `null` artifact instead — the same degradation `fetch-pr` chose,
 * taken one step.
 *
 * 日本語
 * この plan がどの識別情報の読み取り元を使ってよいか。`local` — マージベースが一度も記録されていない
 * （capture-local / plan-diff の plan）: ワークツリーから読む。`base` — 信頼でき、解決済みのマージベース: そのコミットだけから読む。
 * `none` — 読み取り元「なし」。パイプライン自体が劣化扱いにする PR の 2 つの状態のためのもの: 一度も解決できなかった
 * ベース（`fetch-pr` は失敗せず `mergeBaseSha: null` を記録する）と、ベースの fetch の「失敗」（`merge-base` はこの状態を
 * 致命的でないと文書化し、`fetch-pr` は警告して古いかもしれない sha のまま続行し、`base-tree` はそれを拒否する。
 * 古いかもしれない sha も信頼できる識別情報の読み取り元ではない）。この形が重要である: 自然に見える代替手段は
 * PR の head からマニフェストを読むことだが、それはまさに信頼境界が禁じるための読み取りである。そのためコマンドは
 * 代わりに `null` の成果物を書く。`fetch-pr` が選んだのと同じ劣化を、もう一歩進めたものである。
 *
 * 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で分岐すると、TypeScript はその分岐内で
 * 型を絞り込む（`kind === 'base'` のときだけ `sha` にアクセスできる）。Java の sealed interface + record に近い。
 */
type MergeBaseResolution =
  | { kind: 'local' }
  | { kind: 'base'; sha: string }
  | { kind: 'none' };

// 【補足】plan の mergeBaseSha / baseFetchFailed から MergeBaseResolution を決める。
// 未定義 → local、fetch 失敗または null → none、SHA-1/SHA-256 形式でない、またはワークツリーで
// コミットとして解決できない → 例外（fail closed）、それ以外 → base。
function trustedMergeBase(
  plan: MutablePlan,
  worktree: string,
): MergeBaseResolution {
  if (plan.mergeBaseSha === undefined) return { kind: 'local' };
  if (plan.baseFetchFailed === true || plan.mergeBaseSha === null) {
    return { kind: 'none' };
  }
  if (
    typeof plan.mergeBaseSha !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(plan.mergeBaseSha)
  ) {
    throw new Error('repo-context: plan.mergeBaseSha is invalid');
  }
  if (
    gitOpt(
      '-C',
      worktree,
      'cat-file',
      '-e',
      `${plan.mergeBaseSha}^{commit}`,
    ) === null
  ) {
    throw new Error('repo-context: plan.mergeBaseSha cannot be resolved');
  }
  return { kind: 'base', sha: plan.mergeBaseSha };
}

// `git` normalises stdout (CRLF to LF, trimmed); the worktree read must return
// the same shape, or a provider that exact-compares an identity file gets one
// value in a PR review and another in a local review of the same repository.
// `git` は標準出力を正規化する（CRLF を LF に、前後の空白を除去）。ワークツリーからの読み取りも同じ形を返さないと、
// 識別ファイルを厳密比較する提供側が、同じリポジトリについて PR レビューとローカルレビューで異なる値を得てしまう。
function normalizeIdentityContent(content: string): string {
  return content.replace(/\r\n/g, '\n').trim();
}

// 【補足】「ファイルが無い」系のエラーか判定する。ENOTDIR は途中のパス要素が通常ファイルだった場合。
// `(x as T | null)?.code` はオプショナルチェーンで、x が null/undefined なら例外にせず undefined を返す。
function isAbsentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * One `git ls-tree <rev> -- <path>` entry. Exit 0 with empty output is git's
 * DEFINITE "absent at this revision" — unlike `cat-file -e`, whose non-zero
 * exit cannot be told from a failed git call, so a throwing git call below
 * stays a throw (fail closed) and never masquerades as "not this repository".
 *
 * 日本語
 * `git ls-tree <rev> -- <path>` の 1 エントリ。終了コード 0 で出力が空なら、それは git の「このリビジョンには無い」という
 * 確定的な答えである。`cat-file -e` は非 0 終了が git 呼び出しの失敗と区別できないのと対照的である。そのため下で git 呼び出しが
 * 例外を投げた場合は例外のまま（fail closed）とし、「このリポジトリではない」になりすますことはない。
 * 【補足】ls-tree の出力は `<mode> <type> <object>\t<path>` 形式。mode 120000 はシンボリックリンク、type blob は通常ファイル。
 */
function baseTreeEntry(
  worktree: string,
  mergeBase: string,
  path: string,
): { mode: string; type: string } | null {
  const output = git('-C', worktree, 'ls-tree', mergeBase, '--', path);
  if (output === '') return null;
  const [mode, type] = output.split(/\s+/);
  return { mode, type };
}

function readBaseBlob(worktree: string, mergeBase: string, path: string) {
  try {
    // `gitRaw`'s raised maxBuffer: `git()` inherits execFileSync's 1 MB
    // default, so a schema-legal manifest past 1 MB would die with ENOBUFS
    // in PR mode while the worktree branch reads it without a cap.
    // `gitRaw` は maxBuffer を引き上げてある。`git()` は execFileSync の既定値 1 MB を引き継ぐので、スキーマ上は正当な
    // 1 MB 超のマニフェストが PR モードでは ENOBUFS で落ちる一方、ワークツリー側は上限なしで読めてしまう。
    return gitRaw('-C', worktree, 'show', `${mergeBase}:${path}`).toString(
      'utf8',
    );
  } catch (error) {
    throw new Error(
      `repo-context: identity read failed for ${path}: ` +
        `${(error as Error).message}`,
    );
  }
}

/**
 * Resolve a committed symlink's target the way the filesystem resolves one:
 * relative to the link's own directory. `null` means the target escapes the
 * tree (absolute, or climbs past the root); `''` means it climbs to the tree
 * root itself — a directory, never an identity file.
 *
 * 日本語
 * コミットされたシンボリックリンクのリンク先を、ファイルシステムと同じ方法（リンク自身のディレクトリ基準）で解決する。
 * `null` はリンク先がツリーの外に出る（絶対パス、またはルートより上に上がる）こと、`''` はツリーのルートそのものに
 * 上がること（ディレクトリであり、識別ファイルにはなりえない）を意味する。
 * 【補足】例: fromPath=`a/b/link`, target=`../c` → `a/c`。target=`../../..` → null（ルート超え）。
 */
function resolveTreeSymlinkTarget(
  fromPath: string,
  target: string,
): string | null {
  if (target.startsWith('/') || /^[A-Za-z]:/.test(target)) return null;
  const segments = `${dirname(fromPath)}/${target}`.split('/');
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved.join('/');
}

// 【補足】シンボリックリンクをたどる最大回数。循環リンクで無限ループしないための上限。
const MAX_IDENTITY_SYMLINK_HOPS = 16;

/**
 * The base-mode identity read, mirroring the worktree branch where git can:
 * `ls-tree` mode stands in for `lstat`/`statSync` (`cat-file -e` would
 * happily "exist" for a tree or symlink entry and hand a provider content
 * the worktree branch can never produce), committed symlinks are followed
 * under the same containment rule `realpathSync` enforces on disk, and a
 * directory yields `null` exactly like `isFile() === false`. One known
 * divergence: `ls-tree` never descends through a symlinked intermediate
 * path COMPONENT, so an identity below one reads `null` here while the
 * worktree branch follows it. The direction is fail-safe — base mode reads
 * strictly less, never more — so the gap degrades to "no context", not a
 * trust hole.
 *
 * 日本語
 * ベースモードでの識別情報の読み取り。git で可能な範囲でワークツリー側の処理を写している: `ls-tree` の mode を
 * `lstat`/`statSync` の代わりに使い（`cat-file -e` はツリーやシンボリックリンクのエントリでも喜んで「存在する」と答え、
 * ワークツリー側では決して生じない内容を提供側に渡してしまう）、コミットされたシンボリックリンクは `realpathSync` が
 * ディスク上で課すのと同じ封じ込め規則の下でたどり、ディレクトリは `isFile() === false` と全く同じように `null` を返す。
 * 既知の差異が 1 つある: `ls-tree` はシンボリックリンクになっている途中のパス「要素」を通り抜けないので、その下の
 * 識別ファイルはここでは `null` になるが、ワークツリー側ではたどれる。向きは安全側で（ベースモードは厳密に少なく読み、
 * 多くは読まない）、この差は信頼の穴ではなく「コンテキストなし」への劣化にとどまる。
 */
function readBaseIdentity(
  worktree: string,
  mergeBase: string,
  relativePath: string,
): string | null {
  let path = relativePath;
  // A symlink target ending in `/`, `.`, or `..` requires the finally
  // resolved entry to be a directory, exactly the way realpathSync fails
  // ENOTDIR on disk — without this the two modes diverge on a broken
  // trailing-component link (a target like `a/.` walks THROUGH `a`).
  // `/`、`.`、`..` で終わるリンク先は、最終的に解決されたエントリがディレクトリであることを要求する。
  // ディスク上で realpathSync が ENOTDIR で失敗するのと全く同じである。これが無いと、末尾要素が壊れたリンクで
  // 2 つのモードの結果が食い違う（`a/.` のようなリンク先は `a` を「通り抜ける」）。
  let requireDirectory = false;
  for (let hop = 0; hop < MAX_IDENTITY_SYMLINK_HOPS; hop++) {
    const entry = baseTreeEntry(worktree, mergeBase, path);
    if (entry === null) return null;
    if (entry.mode === '120000') {
      const target = readBaseBlob(worktree, mergeBase, path);
      const lastSegment = target.split('/').pop();
      if (target.endsWith('/') || lastSegment === '.' || lastSegment === '..') {
        requireDirectory = true;
      }
      const resolved = resolveTreeSymlinkTarget(path, target);
      if (resolved === null) {
        throw new Error(
          `repo-context: identity path escapes the worktree: ` +
            `${JSON.stringify(relativePath)}`,
        );
      }
      if (resolved === '') return null;
      path = resolved;
      continue;
    }
    if (entry.type !== 'blob') return null;
    if (requireDirectory) return null;
    return normalizeIdentityContent(readBaseBlob(worktree, mergeBase, path));
  }
  throw new Error(
    `repo-context: identity symlink chain is too deep: ` +
      `${JSON.stringify(relativePath)}`,
  );
}

// 【補足】提供側に渡す「識別ファイル読み取り関数」を作る高階関数（関数を返す関数）。クロージャで worktree と
// mergeBase を捕捉する。mergeBase があればベースのコミットから（readBaseIdentity）、無ければワークツリーから読む。
// ワークツリー側は realpath でリンクを解決した後、ワークツリー外への脱出・サイズ超過を例外にし、
// ファイルが無い・通常ファイルでない場合は null を返す。
function identityReader(
  worktree: string,
  mergeBase: string | null,
): (relativePath: string) => string | null {
  return (relativePath) => {
    if (!isSafeRepositoryRelativePath(relativePath)) {
      throw new Error(
        `repo-context: identity path is unsafe: ${JSON.stringify(relativePath)}`,
      );
    }
    if (mergeBase !== null) {
      return readBaseIdentity(worktree, mergeBase, relativePath);
    }
    const candidate = resolve(worktree, relativePath);
    let resolved: string;
    try {
      resolved = realpathSync(candidate);
    } catch (error) {
      if (isAbsentError(error)) return null;
      throw error;
    }
    const contained = relative(worktree, resolved);
    // A path resolving to the worktree root itself is a directory, never an
    // identity file; it falls out at the isFile check, not here.
    // ワークツリーのルート自体に解決されるパスはディレクトリであり、識別ファイルにはなりえない。
    // それはここではなく isFile の検査で落ちる。
    if (
      isAbsolute(contained) ||
      contained === '..' ||
      contained.startsWith(`..${sep}`)
    ) {
      throw new Error(
        `repo-context: identity path escapes the worktree: ${JSON.stringify(relativePath)}`,
      );
    }
    try {
      const stat = statSync(resolved);
      if (!stat.isFile()) return null;
      // Fail closed before reading (and therefore parsing) an oversized
      // identity — the manifest provider's threat model is an
      // attacker-committed file, and JSON.parse runs before any schema
      // validation can reject it.
      // 大きすぎる識別ファイルは、読む（つまり解析する）前に fail closed で拒否する。マニフェスト提供側の脅威モデルは
      // 攻撃者がコミットしたファイルであり、JSON.parse はどのスキーマ検証が拒否するよりも先に実行される。
      if (stat.size > MAX_IDENTITY_BYTES) {
        throw new Error(
          `repo-context: identity read exceeds the size limit: ` +
            `${JSON.stringify(relativePath)}`,
        );
      }
      return normalizeIdentityContent(readFileSync(resolved, 'utf8'));
    } catch (error) {
      if (isAbsentError(error)) return null;
      throw error;
    }
  };
}

// 【補足】plan JSON を読み、オブジェクトであることだけを確認して MutablePlan として返す。
function readPlan(path: string): MutablePlan {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read plan ${path}: ${(error as Error).message}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('repo-context: plan must be a JSON object');
  }
  return value as MutablePlan;
}

// 【補足】plan.files から変更されたファイルのパスを取り出し、安全なものだけを重複除去・ソートして返す。
// `plan.files.entries()` は [index, 要素] の組を返すイテレータで、for...of と分割代入で添字付きループになる。
function changedPaths(plan: MutablePlan): string[] {
  if (!Array.isArray(plan.files)) {
    throw new Error('repo-context: plan.files must be an array');
  }
  const paths: string[] = [];
  for (const [index, file] of plan.files.entries()) {
    const path =
      typeof file === 'object' && file !== null
        ? (file as PlanFile).path
        : undefined;
    if (typeof path !== 'string') {
      throw new Error(`repo-context: plan.files[${index}].path is invalid`);
    }
    // Changed paths are only ever MATCHED against manifest globs, never opened,
    // so an unsafe-but-real path (a backslash is a legal POSIX filename byte)
    // is skipped rather than aborting a step that runs on every review.
    // 変更パスはマニフェストの glob と「照合する」だけで、開くことはない。そのため安全ではないが実在するパス
    // （バックスラッシュは POSIX のファイル名として正当なバイト）は、毎回のレビューで走る処理を中断させずに読み飛ばす。
    if (isSafeRepositoryRelativePath(path)) paths.push(path);
  }
  return [...new Set(paths)].sort();
}

// 【補足】提供側を順に呼び、最初に null 以外を返したもののコンテキストを validateRepositoryContext で
// 検証してから返す。どの提供側も該当しなければ null（このリポジトリにはコンテキストが無い）。
function contextFromProviders(
  providers: readonly RepositoryContextProvider[],
  worktree: string,
  paths: string[],
  readIdentityFile: (relativePath: string) => string | null,
): RepositoryContext | null {
  for (const provider of providers) {
    const context = provider.provide({
      worktree,
      changedPaths: paths,
      readIdentityFile,
    });
    if (context !== null) return validateRepositoryContext(context);
  }
  return null;
}

// 【補足】コマンド本体。処理の流れ:
//   1. --plan と --out が同じファイルでないこと、ワークツリーが存在するディレクトリであることを確認
//   2. ワークツリーの .git（gitfile）が改ざんされていないか確認（untrustedGitfile）
//   3. plan の stat（mtime と inode）を記録してから plan を読み、記録された worktreePath と照合
//   4. 信頼できるマージベースを決め、提供側でコンテキストを計算（none ならコンテキストは null）
//   5. docs-nav プロファイルでも必須レビュー担当が走るなら、プロファイルを外して通常のレビュー経路に戻す
//   6. 成果物（--out）を書き、plan の stat が変わっていないこと（他の実行が上書きしていないこと）を確認
//   7. plan の内容が変わる場合だけ、mtime を保ったまま書き換える（commitPlanPreservingEpoch）
export function runRepoContext(
  args: RepoContextArgs,
  providers: readonly RepositoryContextProvider[] = REPOSITORY_CONTEXT_PROVIDERS,
): void {
  const planPath = resolve(args.plan);
  const outPath = resolve(args.out);
  if (isSameFile(planPath, outPath)) {
    throw new Error('repo-context: --out must differ from --plan');
  }
  // A worktree removed after fetch-pr created it — the #9205 shape, a
  // concurrent same-PR cleanup mid-review, or a plain manual delete — used to
  // surface as a bare `ENOENT … lstat '<path>'` from `realpathSync`, which
  // names neither the cause nor the remedy. Name both.
  // fetch-pr が作った後に削除されたワークツリー（#9205 の形、レビュー中に同じ PR の cleanup が並行して走った場合、
  // または単純な手動削除）は、以前は `realpathSync` からの素の `ENOENT … lstat '<path>'` として表に出ていた。
  // これは原因も対処法も示さない。両方を示す。
  const worktreeRoot = resolve(args.worktree);
  let worktree: string;
  try {
    worktree = realpathSync(worktreeRoot);
    if (!statSync(worktree).isDirectory()) {
      throw new Error(`repo-context: worktree is not a directory: ${worktree}`);
    }
  } catch (err) {
    // Only ENOENT is a missing worktree. ENOTDIR — a regular file as a path
    // COMPONENT — is a malformed --worktree argument; re-running fetch-pr
    // cannot fix it, and absorbing it here would lose the precise
    // diagnosis, so it rethrows below. (`isAbsentError` treats both as
    // absent, which is right for the identity-file lookups, not here.)
    // ワークツリーが無いのは ENOENT だけ。ENOTDIR（パスの途中「要素」が通常ファイル）は --worktree 引数の誤りであり、
    // fetch-pr を再実行しても直らない。ここで吸収すると正確な診断が失われるので、下で再送出する。
    // （`isAbsentError` は両方を「無い」とみなすが、それは識別ファイルの検索では正しく、ここでは正しくない。）
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // fetch-pr only recreates a PR target's worktree; repo-context also
      // runs for local and file-path reviews, so scope the remedy.
      // fetch-pr が作り直すのは PR 対象のワークツリーだけ。repo-context はローカルやファイルパスのレビューでも
      // 実行されるので、対処法の適用範囲を限定して示す。
      throw new Error(
        `repo-context: worktree ${worktreeRoot} is missing — recreate the ` +
          `review worktree (for PR targets: re-run \`qwen review fetch-pr\`)`,
      );
    }
    throw err;
  }
  // Every read below — `rev-parse --git-common-dir`, `cat-file -e`, `ls-tree`,
  // `show <base>:<path>` — resolves the repository through this worktree's own
  // `.git`, which sits inside the directory the review sandbox hands the
  // reviewed code read-write. The identity files this command extracts are the
  // ones the trust boundary exists to take from the MERGE BASE rather than
  // from the PR head; read through a rewritten pointer they come from a
  // repository the PR author planted, and the whole boundary is decorative.
  // Same gate, same reason, as the writes in `scratch-tree` and `fetch-pr`.
  //
  // 日本語
  // 以下のすべての読み取り（`rev-parse --git-common-dir`、`cat-file -e`、`ls-tree`、`show <base>:<path>`）は、
  // このワークツリー自身の `.git` を通じてリポジトリを解決する。その `.git` は、レビュー用サンドボックスがレビュー対象の
  // コードに読み書き可能で渡すディレクトリの中にある。このコマンドが取り出す識別ファイルは、信頼境界が PR の head ではなく
  // 「マージベース」から取るために存在するものである。書き換えられたポインタ経由で読むと、それらは PR 作者が仕込んだ
  // リポジトリから来ることになり、境界全体が飾りになってしまう。`scratch-tree` と `fetch-pr` の書き込みと同じゲート、同じ理由。
  // 【補足】リンクされたワークツリーの `.git` は「gitdir: <パス>」と書かれたテキストファイル（gitfile）であり、
  // それを書き換えれば別のリポジトリを参照させられる。untrustedGitfile はその改ざんを検出して理由文字列を返す。
  const untrusted = untrustedGitfile(worktree);
  if (untrusted !== null) {
    throw new Error(
      `repo-context: refusing to read the repository context — ${untrusted}. ` +
        `The merge-base identity files would come from whichever repository ` +
        `that pointer names. Sweep the tree (\`qwen review cleanup\`) and ` +
        `re-fetch before re-running.`,
    );
  }

  // The plan's identity, captured BEFORE the provider work. The providers
  // take real time, the plan path is shared per PR, and a concurrent capture
  // can replace the file mid-computation — this run would then write contents
  // derived from the OLD plan and restore the NEW run's epoch over them,
  // leaving the other run's ledger and transcripts to pass an exact mtime
  // fence against a plan they never described. Compared just before the
  // write; a moved identity aborts rather than corrupts. Statted with
  // `{ bigint: true }`: a number-backed `Stats.ino` rounds a 64-bit file id
  // (NTFS) at the JS boundary, so two DISTINCT plans whose ids land in one
  // double-rounding bucket would compare as one file and the guard below
  // would fail open (#12574).
  //
  // 日本語
  // plan の識別情報を、提供側の処理の「前に」取っておく。提供側の処理には実時間がかかり、plan のパスは PR ごとに共有され、
  // 並行する取得処理が計算途中にファイルを置き換えうる。そうなるとこの実行は「古い」plan から導いた内容を書き、
  // 「新しい」実行の起点（epoch）をその上に復元してしまい、他の実行の台帳とトランスクリプトが、それらを記述していない plan に
  // 対して mtime の厳密な柵を通過してしまう。書き込みの直前に比較し、識別情報が動いていれば壊すのではなく中断する。
  // `{ bigint: true }` で stat する: 数値型の `Stats.ino` は 64 ビットのファイル ID（NTFS）を JS の境界で丸めてしまうので、
  // ID が同じ倍精度の丸め区間に入る 2 つの「異なる」plan が同じファイルと比較され、下の防御が fail open になる（#12574）。
  // 【補足】JavaScript の number は IEEE 754 倍精度なので 2^53 を超える整数は正確に表せない。BigInt（`0n` のような
  // リテラル）は任意精度整数で、Java の long/BigInteger に近い役割を果たす。
  const planStatBefore = statSync(planPath, { bigint: true });
  const plan = readPlan(planPath);
  if (plan.worktreePath !== undefined) {
    if (
      typeof plan.worktreePath !== 'string' ||
      plan.worktreePath.length === 0
    ) {
      throw new Error('repo-context: plan.worktreePath is invalid');
    }
    if (!recordedWorktreeMatches(plan.worktreePath, worktree)) {
      throw new Error(
        `repo-context: --worktree does not match plan.worktreePath (${worktree} != ${plan.worktreePath})`,
      );
    }
  }

  // 【補足】mergeBase.kind が 'none' なら提供側を呼ばずコンテキストを null にする（PR head から読む代替はしない）。
  const mergeBase = trustedMergeBase(plan, worktree);
  const context =
    mergeBase.kind === 'none'
      ? null
      : contextFromProviders(
          providers,
          worktree,
          changedPaths(plan),
          identityReader(
            worktree,
            mergeBase.kind === 'base' ? mergeBase.sha : null,
          ),
        );
  if (context === null) delete plan.repositoryContext;
  else plan.repositoryContext = context;
  // 【補足】docs-nav（ドキュメントのナビゲーション変更向けの軽量レビュー）プロファイルの plan でも、リポジトリが
  // 必須とするレビュー担当がこのレビューで実際に走る場合は、プロファイルを外して通常（フル）のレビュー経路に戻す。
  if (
    plan.reviewProfile === DOCS_NAV_PROFILE &&
    context &&
    context.requiredAgents.some((role) =>
      contextRoleRunsInThisReview(
        role,
        plan as RosterPlan,
        reviewMode(plan as RosterPlan),
      ),
    )
  ) {
    delete plan.reviewProfile;
    writeStderrLine(
      'Repository-required reviewers keep this navigation change on the full review path.',
    );
  }

  mkdirSync(dirname(outPath), { recursive: true });
  atomicWriteFileSync(outPath, `${JSON.stringify(context, null, 2)}\n`);
  // The plan's mtime is the RUN EPOCH: deadline stamps, prompt records,
  // transcripts and the run-session ledger are all fenced on it, and entries
  // written before this enrichment (fetch-pr's session entry, ~an
  // orchestrator turn earlier) must stay inside the fence. This write
  // enriches the same run's plan — it is not a re-capture — so the mtime is
  // restored after it; letting it advance re-keyed the epoch mid-run and
  // silently orphaned everything recorded before this command ran.
  // plan の mtime は「実行の起点（RUN EPOCH）」である: 期限のスタンプ、プロンプト記録、トランスクリプト、実行セッション台帳は
  // すべてこれで柵が張られており、この拡充の前に書かれたエントリ（fetch-pr のセッションエントリ、オーケストレーターの
  // 約 1 ターン前）は柵の内側に留まらなければならない。この書き込みは同じ実行の plan を拡充するもので、再取得ではない。
  // そのため書き込み後に mtime を元に戻す。進めてしまうと実行の途中で起点が付け替わり、このコマンドの実行前に
  // 記録されたものすべてが黙って孤立していた。
  const planStat = statSync(planPath, { bigint: true });
  // Compare-and-refuse: if the plan is no longer the file this run read —
  // mtime moved or inode swapped since the capture above — another run owns
  // the path now, and writing stale derived contents under ITS epoch is the
  // one outcome worse than doing nothing. The inode disjunct compares exact
  // bigints; a volume reporting no id at all (`ino === 0n`: FAT/exFAT/SMB)
  // leaves the fence to the mtime disjunct, as before.
  // 比較して拒否する: plan がもはやこの実行が読んだファイルでなければ（上の取得以降に mtime が動いたか inode が入れ替わった）、
  // そのパスは今や別の実行のものであり、「その」起点の下で古い派生内容を書くことは、何もしないより悪い唯一の結果である。
  // inode 側の条件は厳密な bigint で比較する。ID を全く報告しないボリューム（`ino === 0n`: FAT/exFAT/SMB）では、
  // これまでどおり mtime 側の条件に柵を任せる。
  if (
    // `mtimeNs` rather than `mtimeMs`: the bigint millisecond field
    // truncates toward zero while the number field rounds, and the sub-
    // millisecond remainder is what the epoch-restore fidelity pins below.
    // `mtimeMs` ではなく `mtimeNs` を使う: bigint のミリ秒フィールドは 0 方向に切り捨て、number のフィールドは丸める。
    // そしてミリ秒未満の端数こそ、下の起点復元の精度が固定しているものである。（差が 1e6 ns = 1 ms を超えたら変化とみなす）
    Math.abs(Number(planStat.mtimeNs - planStatBefore.mtimeNs)) > 1e6 ||
    (planStatBefore.ino !== 0n &&
      planStat.ino !== 0n &&
      planStat.ino !== planStatBefore.ino)
  ) {
    throw new Error(
      `repo-context: the plan at ${planPath} changed while repository ` +
        'context was being computed (another run captured it); aborting ' +
        'rather than writing stale contents under its epoch.',
    );
  }
  const serialized = stringifyPlanReport(plan);
  // The cheapest way to keep the epoch is not to move it: an enrichment that
  // changes nothing (the common case on a resumed run, where the plan
  // already carries its context) skips the write entirely, so the
  // commit-then-restore window cannot open at all.
  // 起点を保つ最も安上がりな方法は、動かさないことである。何も変えない拡充（再開した実行でよくあるケースで、plan は既に
  // コンテキストを持っている）は書き込みを丸ごと省くので、「書いてから戻す」間の隙間がそもそも開かない。
  let planUnchanged = false;
  try {
    planUnchanged = readFileSync(planPath, 'utf8') === serialized;
  } catch {
    planUnchanged = false;
  }
  if (!planUnchanged) {
    commitPlanPreservingEpoch(planPath, serialized, planStat);
    // The temp file was stamped BEFORE the rename, so the commit should
    // land exactly on the anchor. Verify it anyway:
    // an unrestored epoch fences out this run's own evidence, and a silent
    // one is worse than a loud one. Compared with a millisecond of tolerance
    // rather than exact float equality — `mtimeMs` is a float derived from a
    // nanosecond counter, and the last bits do not survive every filesystem's
    // round trip. One millisecond is exactly the ledger fence's own
    // tolerance (`PLAN_MTIME_TOLERANCE_MS`) — the binding rail — so the
    // warning fires precisely when the drift exceeds what that rail
    // tolerates; the strict `since` readers bind tighter still, but a drift
    // under 1ms cannot cross a whole-mtime boundary they compare against.
    //
    // 日本語
    // 一時ファイルは rename の「前に」時刻を設定済みなので、確定したファイルは基準時刻ちょうどになるはずだが、
    // それでも確認する: 復元されなかった起点はこの実行自身の証拠を柵の外に締め出し、黙ってそうなるのは
    // 騒がしく失敗するより悪い。厳密な浮動小数点の一致ではなく 1 ミリ秒の許容誤差で比較する。`mtimeMs` はナノ秒カウンタから
    // 導かれた浮動小数点数で、最後の数ビットはすべてのファイルシステムの往復を生き残るわけではない。1 ミリ秒はまさに
    // 台帳の柵自身の許容誤差（`PLAN_MTIME_TOLERANCE_MS`、拘束力のある制約）なので、警告はずれがその制約の許容を
    // 超えたときにちょうど発火する。厳密な `since` の読み手はさらに厳しく拘束するが、1ms 未満のずれは
    // 彼らが比較する mtime の整数境界を越えられない。
    if (
      Math.abs(statSync(planPath).mtimeMs - Number(planStat.mtimeNs) / 1e6) > 1
    ) {
      writeStderrLine(
        `WARNING: could not restore the plan's timestamp at ${planPath}; ` +
          `the run epoch has moved, and evidence recorded before this ` +
          `command may no longer be visible to this run.`,
      );
    }
  }
  writeStdoutLine(
    context === null
      ? `Wrote null repository context to ${outPath}`
      : `Wrote repository context (${context.provider}) to ${outPath}`,
  );
}

/**
 * Commit the enriched plan without ever exposing an advanced run epoch.
 *
 * The plain write-then-restore pair had two windows, both found by audit.
 * (R2-11) the atomic rename commits the temp file's FRESH mtime, and the
 * separate `utimesSync` restore lands a syscall later — a kill between the
 * two leaves the plan enriched with an advanced epoch, and the
 * skip-when-identical guard above then makes the damage permanent: a retry
 * sees identical bytes, never rewrites, and nothing ever restores the
 * epoch. So the TEMP file is stamped with the anchor's times BEFORE the
 * rename: at every instant the plan path exists, it carries the epoch this
 * run's evidence is fenced on. (R8-49) the compare-and-refuse upstream ran
 * a full read+compare+write before its rename, and a concurrent capture
 * landing in that window was silently overwritten with stale contents
 * under the OTHER run's epoch — so identity is re-checked against the
 * anchor immediately before the rename, leaving only the two adjacent
 * syscalls no userspace sequence can close.
 *
 * Exported for its probes.
 *
 * 日本語
 * 拡充した plan を、進んだ実行起点を一瞬も露出させずに確定する。
 *
 * 素朴な「書いてから戻す」の組には、監査で見つかった 2 つの隙間があった。
 * (R2-11) 原子的な rename は一時ファイルの「新しい」mtime で確定し、別の `utimesSync` による復元は 1 システムコール後に
 * 来る。その間で kill されると plan は拡充済みかつ起点が進んだ状態で残り、上の「同一なら省略」の防御がその損傷を
 * 恒久化する: 再試行は同一のバイト列を見て書き直さず、何も起点を戻さない。そこで「一時」ファイルに rename の「前に」
 * 基準の時刻を設定する。こうすれば plan のパスが存在するどの瞬間にも、この実行の証拠が柵として使う起点を持つ。
 * (R8-49) 上流の比較拒否は rename の前に読み取り・比較・書き込みを丸ごと行っており、その隙間に着地した並行する
 * 取得処理は、「他の」実行の起点の下で古い内容に黙って上書きされていた。そこで rename の直前に基準との同一性を
 * 再確認し、ユーザー空間のどんな手順でも閉じられない、隣接する 2 つのシステムコールの間だけを残す。
 *
 * プローブ（テスト）のために export している。
 * 【補足】手順: (1) `<plan>.<pid>.enrich-tmp` を 'wx'（排他的新規作成）で開いて書き、fsync → (2) utimesSync で
 * 一時ファイルの atime/mtime を基準（anchor）に設定 → (3) plan の stat を取り直して基準と比較 → (4) renameSync で置換。
 * 失敗時は一時ファイルを消して例外を再送出する。
 */
export function commitPlanPreservingEpoch(
  planPath: string,
  serialized: string,
  anchor: BigIntStats,
): void {
  const tmp = `${planPath}.${process.pid}.enrich-tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx', 0o644);
  try {
    writeSync(fd, serialized);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Nanoseconds end to end: the bigint millisecond fields truncate toward
    // zero, and restoring from them would move the epoch by up to a
    // millisecond — the drift the sub-millisecond epoch test pins.
    // 最初から最後までナノ秒で扱う: bigint のミリ秒フィールドは 0 方向に切り捨てるので、そこから復元すると起点が最大
    // 1 ミリ秒動いてしまう。ミリ秒未満の起点テストが固定しているのはそのずれである。
    utimesSync(tmp, Number(anchor.atimeNs) / 1e9, Number(anchor.mtimeNs) / 1e9);
    // `{ bigint: true }` again: the anchor's id is exact, and comparing it
    // against a rounded double would fail open for two captures whose file
    // ids land in one double-rounding bucket above 2^53 (#12574).
    // ここでも `{ bigint: true }`: 基準の ID は正確であり、丸められた倍精度と比較すると、2^53 を超えてファイル ID が
    // 同じ丸め区間に入る 2 つの取得処理に対して fail open になる（#12574）。
    const now = statSync(planPath, { bigint: true });
    if (
      Math.abs(Number(now.mtimeNs - anchor.mtimeNs)) > 1e6 ||
      (anchor.ino !== 0n && now.ino !== 0n && now.ino !== anchor.ino)
    ) {
      throw new Error(
        `repo-context: the plan at ${planPath} changed while repository ` +
          'context was being committed (another run captured it); aborting ' +
          'rather than overwriting its capture with stale contents.',
      );
    }
    renameSync(tmp, planPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

// 【補足】yargs のサブコマンド定義。packages/cli/src/commands/review.ts に `.command(repoContextCommand)` で登録される。
export const repoContextCommand: CommandModule = {
  command: 'repo-context',
  describe: 'Attach bounded repository-specific context to a review plan',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Existing review plan JSON to update',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe: 'Repository worktree used to resolve context',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Independent repository-context artifact path',
      }),
  handler: (argv) => {
    runRepoContext(argv as unknown as RepoContextArgs);
  },
};
