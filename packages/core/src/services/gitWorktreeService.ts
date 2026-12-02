/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Git ワークツリー（git worktree）の作成・一覧・削除・状態判定を担う中核サービス。
// - GitWorktreeService クラス: セッション単位のワークツリー（Arena/エージェント用）と、
//   ユーザー向けの汎用ワークツリー（`worktree-<slug>` ブランチ）の作成/削除、未コミット変更（dirty state）の
//   持ち越し（carry）、.git/info/exclude の管理などを行う。
// - worktreeHasWork() などの判定関数: 「このワークツリーを消してもユーザーの作業を失わないか」を
//   fail-closed（判定不能なら「作業あり」= 保持）で判定する。CLI 起動時の掃除や daemon の reaper が使う。
// - セッションマーカー（.qwen-session）: どのセッションがワークツリーを所有しているかを記録するファイルの
//   作成・読み取り・所有権移転を、シンボリックリンク攻撃や競合に耐える形で行う。
// 主な呼び出し元: packages/core/src/tools/enter-worktree.ts / exit-worktree.ts、
// packages/core/src/agents/arena/ArenaManager.ts、packages/core/src/services/worktreeCleanup.ts、
// packages/cli/src/serve/branch-worktree-preparation.ts、packages/cli/src/serve/server/worktree-retention.ts など。
// 文中の (R9-6) や (P1) などはレビュー指摘の番号と思われる【推測】。

import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomBytes, randomInt } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { execFile, execSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import type { SimpleGit, SimpleGitOptions } from 'simple-git';
import { Storage } from '../config/storage.js';
import { isCommandAvailable } from '../utils/shell-utils.js';
import { isNodeError } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { fileExists, isWithinRoot } from '../utils/fileUtils.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { runGit, runGitCapture } from '../utils/git-branches.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';
import { gitEnv, gitRemoteEnv } from '../utils/git-branches.js';
import { initRepositoryWithMainBranch } from './gitInit.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { raceWithAbort } from '../utils/race-with-abort.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '../utils/worktree-root.js';

const debugLogger = createDebugLogger('GIT_WORKTREE_SERVICE');

/** Prefix applied to every general-purpose worktree branch. （汎用ワークツリーのブランチすべてに付ける接頭辞） */
export const WORKTREE_BRANCH_PREFIX = 'worktree-';

/** Returns the canonical branch name for a worktree slug. （ワークツリーのスラッグ（slug: 短い識別名）から正規のブランチ名を返す） */
export function worktreeBranchForSlug(slug: string): string {
  return `${WORKTREE_BRANCH_PREFIX}${slug}`;
}

/**
 * The bare branch name from a `rev-parse --symbolic-full-name HEAD` answer.
 * `--abbrev-ref` qualifies a short name as `heads/<name>` when a same-named
 * tag (or other ref) makes it ambiguous, which would never equal the bare
 * name recorded in the sidecar; the full ref is namespace-independent, so
 * stripping the fixed `refs/heads/` prefix recovers the exact branch name
 * even for a branch literally named `heads/foo`. A detached HEAD reports
 * `HEAD`, which is returned unchanged for the caller to interpret.
 *
 * 日本語
 * `rev-parse --symbolic-full-name HEAD` の結果から素のブランチ名を取り出す。
 * `--abbrev-ref` は同名のタグ（や他の ref）があって曖昧なとき短縮名を `heads/<name>` と
 * 修飾してしまい、サイドカー（sidecar: 付随して保存される記録ファイル）に記録した素の名前と一致しなくなる。
 * 完全な ref は名前空間に依存しないので、固定の `refs/heads/` 接頭辞を外せば、
 * `heads/foo` という名前のブランチであっても正確なブランチ名を復元できる。
 * detached HEAD（ブランチに紐付かない HEAD）では `HEAD` が返るので、そのまま返して呼び出し側に解釈を任せる。
 */
function bareBranchName(symbolicRef: string): string {
  return symbolicRef.startsWith('refs/heads/')
    ? symbolicRef.slice('refs/heads/'.length)
    : symbolicRef;
}

/**
 * Error detection for the dirty-carry `stash apply` and `stash create` calls.
 * simple-git's default treats a non-zero exit as an error only when stderr is
 * non-empty (`exitCode && stdErr.length`); a git command that fails with an
 * empty stderr — observed on the CI fleet's git build, where a held index lock
 * / read-only git directory made the apply exit non-zero yet resolve, and on
 * git 2.39.5 where `stash create` exits 1 writing nothing to either stream —
 * would otherwise leave the error unset and record a carry that never landed
 * (or an empty "nothing to carry"). Judge by the real process exit status so
 * any non-zero exit surfaces, regardless of which stream git reported on.
 *
 * 日本語
 * 未コミット変更の持ち越し（dirty-carry）で使う `stash apply` / `stash create` 呼び出し用のエラー判定。
 * simple-git の既定動作は「終了コードが非 0 かつ stderr が空でない」ときだけエラーとみなす
 * （`exitCode && stdErr.length`）。しかし git が stderr を空のまま失敗するケースがある —
 * CI 環境の git ビルドでは index ロックが保持されている／git ディレクトリが読み取り専用のとき
 * apply が非 0 で終了しつつ resolve し、git 2.39.5 では `stash create` が両ストリームに何も出さず
 * 終了コード 1 になることが観測された。このままだとエラーが設定されず、実際には適用されていない
 * 持ち越しを記録してしまう（あるいは空の「持ち越すものなし」になる）。
 * そこで実際のプロセス終了ステータスで判定し、どのストリームに出力されたかに関係なく非 0 終了を必ずエラーにする。
 */
// 【補足】SimpleGitOptions['errors'] は simple-git に渡すカスタムエラー判定関数の型。
// NonNullable<T> は T から null/undefined を除いた型（TypeScript の組み込みユーティリティ型）。
// 戻り値 undefined は「エラーではない」、Error を返すと simple-git がその Error で reject する。
export const carryApplyErrorDetection: NonNullable<
  SimpleGitOptions['errors']
> = (error, result) => {
  if (error) return error;
  if (result.exitCode === 0) return undefined;
  const message = Buffer.concat([...result.stdOut, ...result.stdErr])
    .toString('utf8')
    .trim();
  return new Error(message || `git exited with code ${result.exitCode}`);
};

/**
 * Filename of the in-worktree session marker. Created at worktree
 * provisioning time and consulted by `exit_worktree` to decide
 * whether the current session is allowed to drop the worktree. Marker
 * writers keep it and ownership-transfer temp files out of commits via
 * the repository's common `.git/info/exclude`.
 *
 * 日本語
 * ワークツリー内に置くセッションマーカーのファイル名。ワークツリー作成時に作られ、
 * `exit_worktree` ツールが「現在のセッションがこのワークツリーを破棄してよいか」を判断するために参照する。
 * マーカーを書く側は、リポジトリ共通の `.git/info/exclude` を使って、マーカー本体と
 * 所有権移転時の一時ファイルがコミットに含まれないようにする。
 */
export const WORKTREE_SESSION_FILE = '.qwen-session';
const WORKTREE_SESSION_MARKER_MAX_BYTES = 512;

/**
 * Upper bound on the serialized carried-overlay path list. The branch
 * preparation journal persists `carriedPaths` and its reader refuses
 * records above 64 KiB (`BRANCH_WORKTREE_JOURNAL_MAX_BYTES`); an overlay
 * too large to record would make every later phase transition — including
 * the rollback's own — throw, stranding the worktree and its journal.
 * Half the journal cap leaves room for the rest of the record. Overlays
 * above the bound are not carried (fail-open to committed state), keeping
 * every created worktree rollbackable.
 *
 * 日本語
 * 持ち越したオーバーレイ（carried overlay: 元チェックアウトの未コミット変更をワークツリーに重ねたもの）の
 * パス一覧をシリアライズしたときの上限サイズ。ブランチ準備ジャーナル（journal）は `carriedPaths` を永続化し、
 * その読み取り側は 64 KiB（`BRANCH_WORKTREE_JOURNAL_MAX_BYTES`）を超えるレコードを拒否する。
 * 記録できないほど大きいオーバーレイがあると、以降のすべてのフェーズ遷移（ロールバック自身の遷移も含む）が
 * 例外を投げ、ワークツリーとジャーナルが取り残される。ジャーナル上限の半分にしてレコードの他の部分の余地を残す。
 * 上限を超えるオーバーレイは持ち越さず（fail-open でコミット済み状態にする）、作成したすべてのワークツリーを
 * ロールバック可能に保つ。
 */
export const CARRIED_PATHS_MAX_BYTES = 32 * 1024;

/** Root-level staged marker siblings (`.qwen-session.<hex>.tmp`), matching
 * the anchored info/exclude rule. */
// ルート直下にステージされたマーカーの兄弟一時ファイル（`.qwen-session.<hex>.tmp`）。
// info/exclude のルート固定ルールと一致させている。
// 【補足】replace(...) は正規表現の特殊文字をエスケープする定番パターン。
const WORKTREE_SESSION_TMP_PATTERN = new RegExp(
  `^${WORKTREE_SESSION_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[^/]*\\.tmp$`,
);

export class WorktreeSessionMarkerOwnerChangedError extends Error {
  constructor() {
    super('Worktree session marker owner changed');
    this.name = 'WorktreeSessionMarkerOwnerChangedError';
  }
}

/**
 * The dirty carry's tracked snapshot could not be applied cleanly. Either
 * it conflicted with the worktree base (a 3-way `stash apply` that wrote
 * conflict markers and unmerged index entries, `conflict: true`) or it
 * failed for an environment reason such as an unwritable index
 * (`conflict: false`). The worktree is restored to committed state when
 * `restoreFailed` is false; callers must not present the overlay as carried,
 * and may distinguish a content conflict from an environment failure via
 * `conflict`. When `restoreFailed` is true the restore itself failed (locked
 * index, read-only git dir) and the worktree may still hold a half-applied
 * overlay — a fail-open caller must NOT baseline it as committed user state.
 *
 * 日本語
 * 持ち越し（dirty carry）の追跡ファイルのスナップショットをきれいに適用できなかったことを表すエラー。
 * ワークツリーのベースと衝突した（3-way の `stash apply` がコンフリクトマーカーと未マージの index エントリを
 * 書いた、`conflict: true`）か、書き込めない index などの環境要因で失敗した（`conflict: false`）かのどちらか。
 * `restoreFailed` が false ならワークツリーはコミット済み状態に戻されている。呼び出し側はオーバーレイを
 * 「持ち越し済み」と表示してはならず、`conflict` で内容の衝突と環境要因の失敗を区別できる。
 * `restoreFailed` が true のときは復元そのものが失敗しており（index ロック、読み取り専用 git ディレクトリ）、
 * ワークツリーに中途半端に適用されたオーバーレイが残っている可能性がある — fail-open な呼び出し側は
 * それをコミット済みのユーザー状態としてベースライン化してはならない。
 */
export class WorktreeDirtyCarryConflictError extends Error {
  readonly conflict: boolean;
  readonly restoreFailed: boolean;
  constructor(
    message: string,
    options?: { conflict?: boolean; restoreFailed?: boolean },
  ) {
    super(message);
    this.name = 'WorktreeDirtyCarryConflictError';
    this.conflict = options?.conflict ?? true;
    this.restoreFailed = options?.restoreFailed ?? false;
  }
}

/**
 * Ignored directories whose contents are regenerable build or
 * dependency output. They are exempt from the ignored-content check in
 * {@link worktreeHasWork} so a checkout where an agent ran `npm install`
 * or a build stays cleanable; every other ignored entry (agent artifacts
 * like `.qwen/pr-drafts/`) still counts as work. An entry matches when
 * its first path segment is in the set (root output, `node_modules/…`)
 * or when it is an ignored directory whose last segment is in the set
 * (a monorepo's `packages/app/node_modules/`); a nested ignored file
 * outside those trees still counts as work.
 *
 * 日本語
 * 中身が再生成可能なビルド成果物や依存関係である ignored（.gitignore 対象）ディレクトリ。
 * {@link worktreeHasWork} の ignored コンテンツ検査から除外され、エージェントが `npm install` や
 * ビルドを実行したチェックアウトでも掃除可能なままにする。それ以外の ignored エントリ
 * （`.qwen/pr-drafts/` のようなエージェントの成果物）は引き続き「作業」とみなす。
 * エントリが一致するのは、最初のパス区切りがこの集合に含まれる場合（ルートの出力、`node_modules/…`）か、
 * 最後の区切りがこの集合に含まれる ignored ディレクトリの場合（モノレポの `packages/app/node_modules/`）。
 * それらのツリー外にあるネストした ignored ファイルは作業とみなす。
 */
// 【補足】ReadonlySet は変更メソッド（add/delete）を型上で禁止した Set。Java の Collections.unmodifiableSet に近い。
export const DISPOSABLE_IGNORED_ROOTS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'coverage',
]);

/**
 * One path of the dirty overlay a creation carried, with the content
 * identity it had at carry time (R9-6). The managed-session has-work gate
 * waives a carried path only while its current state still matches this
 * identity: a session that stages, deletes, or further edits a carried file
 * has produced new work the source checkout does not hold, so the gate must
 * read it as work and the reaper must snapshot it. Path equality alone
 * cannot tell the original carried copy from a later edit to the same path.
 *
 * `hash === null` records a carried deletion (the carry removed the path);
 * any other state of that path is new work. `executable` is the carried
 * file's exec bit, so a mode-only change is new work too. Non-regular
 * carried entries (symlinks, directories) get no content identity. A carried
 * untracked symlink is still waived by the general symlink waiver (it holds no
 * data in this checkout — removing it only unlinks it); any other non-regular
 * carried entry reads as work, the conservative direction (R5-6).
 *
 * 日本語
 * ワークツリー作成時に持ち越したダーティなオーバーレイ（dirty overlay）の 1 パスと、持ち越し時点の
 * 内容の同一性（content identity）。管理セッションの「作業あり」判定（has-work gate）は、現在の状態が
 * この同一性と一致している間だけ持ち越しパスを免除する。セッションが持ち越したファイルをステージ・削除・
 * 追加編集した場合、それは元チェックアウトにない新しい作業なので、判定は作業とみなし、
 * reaper（不要ワークツリーの回収処理）はスナップショットを取らなければならない。パスの一致だけでは
 * 元の持ち越しコピーと同じパスへの後からの編集を区別できない。
 *
 * `hash === null` は持ち越した削除（持ち越しでパスが消された）を表し、そのパスがそれ以外の状態なら新しい作業。
 * `executable` は持ち越したファイルの実行ビットで、モードだけの変更も新しい作業になる。
 * 通常ファイル以外（シンボリックリンク、ディレクトリ）は内容の同一性を持たない。持ち越した未追跡の
 * シンボリックリンクは一般のシンボリックリンク免除で免除される（このチェックアウト内にデータを持たず、
 * 消してもリンクが外れるだけ）。それ以外の通常ファイルでない持ち越しエントリは、保守的な方向として作業とみなす。
 */
export interface CarriedEntry {
  path: string;
  hash: string | null;
  executable: boolean;
}

/**
 * Compute carry-time content identities for the overlay paths inside a
 * worktree: absent paths become carried deletions, regular files are hashed
 * with `git hash-object --no-filters` (raw bytes, batched to bound argv) and
 * carry their exec bit. Non-regular entries are omitted (a carried untracked
 * symlink falls to the general symlink waiver; other non-regular entries read
 * as work). Rejects on a read/hash failure — a caller that cannot describe
 * the overlay must not record an exemption it cannot later verify.
 *
 * 日本語
 * ワークツリー内のオーバーレイパスについて、持ち越し時点の内容の同一性を計算する。
 * 存在しないパスは「持ち越した削除」、通常ファイルは `git hash-object --no-filters`（生バイト、
 * argv の長さを抑えるためバッチ処理）でハッシュし実行ビットも記録する。通常ファイル以外は省く
 * （未追跡シンボリックリンクは一般のシンボリックリンク免除に任せ、その他は作業とみなされる）。
 * 読み取り/ハッシュに失敗したら reject する — オーバーレイを記述できない呼び出し側は、
 * 後で検証できない免除を記録してはならない。
 *
 * 【補足】処理の流れ: 1) 各パスを lstat（リンクを辿らない stat）して ENOENT なら削除扱い、
 * 2) 通常ファイルだけを present に集め、3) 200 件ずつ hash-object で blob ハッシュを得る。
 */
export async function computeCarriedIdentities(
  worktreePath: string,
  paths: readonly string[],
): Promise<CarriedEntry[]> {
  const entries: CarriedEntry[] = [];
  const present: Array<{ path: string; executable: boolean }> = [];
  for (const rel of paths) {
    let stat;
    try {
      stat = await fs.lstat(path.join(worktreePath, rel));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        entries.push({ path: rel, hash: null, executable: false });
        continue;
      }
      throw error;
    }
    if (stat.isFile()) {
      // Git derives the index mode from the OWNER exec bit alone (100755 vs
      // 100644). A wider mask (0o111) would read a git-visible mode change
      // like 0755→0655 as unchanged and waive it (R6-2).
      // Git は index のモード（100755 か 100644 か）を所有者（OWNER）の実行ビットだけで決める。
      // より広いマスク（0o111）だと、0755→0655 のような git から見えるモード変更を
      // 「変化なし」と読んで免除してしまう。
      present.push({ path: rel, executable: (stat.mode & 0o100) !== 0 });
    }
  }
  const BATCH = 200;
  for (let i = 0; i < present.length; i += BATCH) {
    const batch = present.slice(i, i + BATCH);
    // --no-filters hashes the raw on-disk bytes. A path's clean filter (eol /
    // text / a custom clean command) can normalize an edit away, so hashing
    // filtered content would read a changed carried file as pristine and let
    // the reaper delete the session's new bytes without a snapshot (R4-1).
    // --no-filters はディスク上の生バイトをハッシュする。パスの clean フィルタ（eol / text /
    // カスタム clean コマンド）は編集内容を正規化して消してしまうことがあるため、フィルタ後の内容を
    // ハッシュすると変更済みの持ち越しファイルを「元のまま」と誤読し、reaper がセッションの新しい内容を
    // スナップショットなしで削除してしまう。
    const out = await runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      'hash-object',
      '--no-filters',
      '--',
      ...batch.map((e) => e.path),
    ]);
    const hashes = out.split('\n').filter((line) => line.length > 0);
    if (hashes.length !== batch.length) {
      throw new Error(
        `computeCarriedIdentities: hash-object returned ${hashes.length} hashes for ${batch.length} paths`,
      );
    }
    for (let j = 0; j < batch.length; j++) {
      entries.push({
        path: batch[j].path,
        hash: hashes[j],
        executable: batch[j].executable,
      });
    }
  }
  return entries;
}

/**
 * Whether the source checkout still holds the carried overlay, content-for-
 * content. The no-archive collection of a pristine carried-only worktree is
 * safe only on that premise: the overlay is a copy of the source's dirty state,
 * so deleting the worktree's copy loses nothing while the source keeps it. The
 * gate verifies the worktree side, but the source may have moved on (reverted,
 * re-edited, or lost the files) — nothing else checks it (R5-2). Compare the
 * source's current identities for the carried paths against the recorded ones.
 * Fail-closed: a source that cannot be read, or whose content no longer matches,
 * does NOT authorize the no-archive delete (the caller snapshots instead).
 *
 * 日本語
 * 元チェックアウト（source checkout）が、持ち越したオーバーレイを内容単位でまだ保持しているか。
 * 持ち越しのみで手付かずのワークツリーをアーカイブなしで回収してよいのは、この前提があるときだけ:
 * オーバーレイは元のダーティ状態のコピーなので、元が保持している間はワークツリー側のコピーを消しても何も失わない。
 * 判定（gate）はワークツリー側を検証するが、元側は先に進んでいる（差し戻し・再編集・ファイル消失）
 * かもしれず、それを確認するものは他にない。そこで持ち越しパスについて元側の現在の同一性を記録値と比較する。
 * fail-closed: 元を読めない、または内容が一致しない場合はアーカイブなし削除を許可しない（呼び出し側はスナップショットを取る）。
 *
 * 【補足】worktreePath を渡すと、元とワークツリーが同じリポジトリ（同一の git common dir）かも検証する。
 */
export async function carriedOverlayStillHeldBySource(
  sourcePath: string,
  carriedEntries: readonly CarriedEntry[],
  worktreePath?: string,
): Promise<boolean> {
  try {
    // carriedFrom may name a SUBDIRECTORY of the source checkout (a session
    // /cd'd below the top): the overlay paths are repo-relative, so resolve
    // the checkout top before joining them. A gone or unreadable source
    // fails rev-parse and falls to the catch — including an all-deletions
    // overlay, whose absent paths would otherwise lstat as ENOENT and
    // masquerade as "still absent" in a source that no longer exists.
    // carriedFrom は元チェックアウトのサブディレクトリを指すことがある（セッションがトップより下に
    // /cd していた場合）。オーバーレイのパスはリポジトリ相対なので、結合する前にチェックアウトの
    // トップを解決する。元が消えている/読めない場合は rev-parse が失敗して catch に落ちる —
    // 削除だけのオーバーレイも同様で、そうしないと存在しないパスが ENOENT となり、
    // もはや存在しない元で「まだ存在しない（＝一致）」と誤認されてしまう。
    const sourceTop = (
      await runGit(sourcePath, [
        ...NO_EXEC_CONFIG,
        'rev-parse',
        '--show-toplevel',
      ])
    ).trim();
    // Upward discovery can land in an UNRELATED repository when the source
    // checkout's own .git is gone (a corrupted sibling worktree under the
    // main repo's managed dir discovers the enclosing main repo — the
    // R5-14 decoy again). When the managed worktree is known, require the
    // source to resolve into the SAME repository (identical git common
    // dir); the carry always comes from a checkout of that repository.
    // 元チェックアウト自身の .git が消えていると、上方向の探索（upward discovery）が無関係な
    // リポジトリに到達しうる（メインリポジトリの管理ディレクトリ下で壊れた兄弟ワークツリーが、
    // 外側のメインリポジトリを見つけてしまう — R5-14 の囮（decoy）の再来）。管理ワークツリーが
    // 分かっている場合は、元が同じリポジトリ（同一の git common dir）に解決されることを要求する。
    // 持ち越しは常にそのリポジトリのチェックアウトから来るため。
    // 【補足】Promise.all で 2 つの git コマンドを並行実行し、realpath でシンボリックリンクを解決して比較する。
    if (worktreePath !== undefined) {
      const [sourceCommon, worktreeCommon] = await Promise.all([
        runGit(sourceTop, [...NO_EXEC_CONFIG, 'rev-parse', '--git-common-dir']),
        runGit(worktreePath, [
          ...NO_EXEC_CONFIG,
          'rev-parse',
          '--git-common-dir',
        ]),
      ]);
      const [sourceReal, worktreeReal] = await Promise.all([
        fs.realpath(path.resolve(sourceTop, sourceCommon.trim())),
        fs.realpath(path.resolve(worktreePath, worktreeCommon.trim())),
      ]);
      if (sourceReal !== worktreeReal) return false;
    }
    const current = new Map(
      (
        await computeCarriedIdentities(
          sourceTop,
          carriedEntries.map((e) => e.path),
        )
      ).map((e) => [e.path, e]),
    );
    for (const stored of carriedEntries) {
      const cur = current.get(stored.path);
      if (stored.hash === null) {
        // A missing identity can also mean a present non-regular path.
        // 同一性が無い（undefined）のは、通常ファイル以外のパスが存在する場合もありうる。
        if (cur === undefined || cur.hash !== null) return false;
      } else if (
        cur === undefined ||
        cur.hash === null ||
        cur.hash !== stored.hash ||
        cur.executable !== stored.executable
      ) {
        return false;
      }
    }
    return true;
  } catch (error) {
    debugLogger.debug(
      `carriedOverlayStillHeldBySource: cannot verify source ${sourcePath}, refusing no-archive collection: ${error}`,
    );
    return false;
  }
}

/**
 * Whether the index hides any path's worktree changes from `git status` via
 * an assume-unchanged (lowercase tag) or skip-worktree (`S`) bit. Such a bit
 * lets a session edit read clean, so a predicate gating a destructive sink
 * must refuse it — except for paths legitimately omitted by
 * `git sparse-checkout`. Those omissions are verified against Git's own
 * current rules, not inferred from core.sparseCheckout=true alone: an
 * unexpected S on an included path can hide a tracked deletion. An exempt
 * path must also be genuinely absent, so a materialized S path is never
 * waived. Refusing every S would instead strand legitimate sparse omissions.
 * Older Git without `check-rules` recomputes the index flags in a private
 * copy via `sparse-checkout reapply`. All other probe failures remain
 * fail-closed. Pins the worktree's own `.git` (no upward
 * discovery): only the named sparse-index expansion advice is suppressed;
 * any other stderr output counts as hidden.
 *
 * 日本語
 * index が、assume-unchanged（小文字のタグ）または skip-worktree（`S`）ビットによって、
 * どこかのパスのワークツリー変更を `git status` から隠しているかどうか。こうしたビットがあると
 * セッションの編集がクリーンに見えるため、破壊的な処理（destructive sink）を判定する述語は拒否しなければならない —
 * ただし `git sparse-checkout` で正当に省かれたパスは除く。その省略は core.sparseCheckout=true だけから
 * 推測せず、Git 自身の現在のルールで検証する: 含まれるべきパスに予期せぬ S があると追跡ファイルの削除を隠しうる。
 * 免除するパスは実際に存在しないことも必要で、実体化された S パスは決して免除しない。
 * すべての S を拒否すると、正当な sparse 省略が取り残される（掃除できなくなる）。
 * `check-rules` が無い古い Git では、私的なコピー上で `sparse-checkout reapply` により index フラグを再計算する。
 * それ以外のプローブ失敗はすべて fail-closed。ワークツリー自身の `.git` に固定し（上方向探索なし）、
 * 抑制するのは名前付きの sparse-index 展開アドバイスだけ。それ以外の stderr 出力は「隠れあり」とみなす。
 *
 * 【補足】このコメントは本来下の hasHiddenIndexBit() の説明だが、間に isPathProvablyAbsent() などの
 * ヘルパーが挿入されたため離れた位置にある【推測】。
 */
/**
 * Only an ENOENT leaf below a directory ancestor is a genuine omission.
 * Unreadable entries and non-directory ancestors cannot prove absence.
 * Probes are memoized only within one enumeration.
 *
 * 日本語
 * 本当の省略とみなせるのは、ディレクトリである祖先の下で末端が ENOENT（存在しない）の場合だけ。
 * 読めないエントリや、ディレクトリでない祖先では「存在しないこと」を証明できない。
 * プローブ結果のメモ化（ancestorProbes）は 1 回の列挙の中だけで行う。
 *
 * 【補足】手順: 1) 対象を lstat し、存在すれば false。2) 親ディレクトリを順に遡り、
 * 最初に存在する祖先がディレクトリなら true。途中で辿った祖先にも同じ判定をキャッシュする。
 */
async function isPathProvablyAbsent(
  repoRoot: string,
  relativePath: string,
  ancestorProbes: Map<string, boolean>,
): Promise<boolean> {
  const candidate = path.join(repoRoot, relativePath);
  try {
    await fs.lstat(candidate);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  let ancestor = path.dirname(candidate);
  const walked: string[] = [];
  const decide = (verdict: boolean): boolean => {
    for (const item of walked) ancestorProbes.set(item, verdict);
    return verdict;
  };
  for (;;) {
    const memoized = ancestorProbes.get(ancestor);
    if (memoized !== undefined) return decide(memoized);
    try {
      const verdict = (await fs.stat(ancestor)).isDirectory();
      ancestorProbes.set(ancestor, verdict);
      return decide(verdict);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        ancestorProbes.set(ancestor, false);
        return decide(false);
      }
    }
    walked.push(ancestor);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return false;
    ancestor = parent;
  }
}

// 【補足】`sparse-checkout check-rules` を持たない古い Git 向けのフォールバック。
// index を一時ディレクトリにコピーし、GIT_INDEX_FILE / GIT_WORK_TREE を私的な場所に向けた上で
// `sparse-checkout reapply` を実行して S ビットを再計算させ、元の S パス集合（omitted）と比較する。
// 実ワークツリーや実 index には触れない。true は「隠れた作業がありうる」（＝保持すべき）。
async function legacySparseOmissionMayHideWork(
  worktreePath: string,
  omitted: ReadonlySet<string>,
): Promise<boolean> {
  const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-sparse-'));
  const index = path.join(probeDir, 'index');
  const privateWorktree = path.join(probeDir, 'worktree');
  try {
    const indexPath = (
      await runGit(worktreePath, [
        ...NO_EXEC_CONFIG,
        'rev-parse',
        '--git-path',
        'index',
      ])
    ).trim();
    await fs.mkdir(privateWorktree);
    await fs.copyFile(
      path.resolve(worktreePath, indexPath),
      index,
      fsConstants.COPYFILE_EXCL,
    );
    // reapply also cleans stale sparse directories. Redirect both its index
    // and work-tree to private files, including any directory removals.
    // reapply は古くなった sparse ディレクトリの掃除も行う。index とワークツリーの両方を
    // 私的なファイルに向け、ディレクトリ削除もそちらで起きるようにする。
    const env = {
      ...gitEnv(),
      GIT_INDEX_FILE: index,
      GIT_WORK_TREE: privateWorktree,
    };
    const reapplied = await execFileAsync(
      'git',
      [
        ...NO_EXEC_CONFIG,
        '-c',
        'submodule.recurse=false',
        '--no-optional-locks',
        'sparse-checkout',
        'reapply',
      ],
      {
        cwd: worktreePath,
        env,
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
    );
    if (reapplied.stderr.trim().length > 0) return true;
    const listed = await execFileAsync(
      'git',
      [
        ...NO_EXEC_CONFIG,
        '-c',
        'advice.sparseIndexExpanded=false',
        '--no-optional-locks',
        'ls-files',
        '-v',
        '-z',
      ],
      {
        cwd: worktreePath,
        env,
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
    );
    if (listed.stderr.trim().length > 0) return true;
    const remaining = new Set<string>();
    for (const entry of listed.stdout.split('\0')) {
      const tag = entry[0];
      if (/[a-z]/.test(tag ?? '')) return true;
      if (tag !== 'S') continue;
      const relativePath = entry.slice(2);
      if (relativePath.includes('\uFFFD') || !omitted.has(relativePath)) {
        return true;
      }
      remaining.add(relativePath);
    }
    // A disappeared S means Git considers that path included, so the
    // original bit may have hidden a tracked deletion rather than an
    // ordinary sparse omission.
    // S が消えたということは Git がそのパスを「含まれる」と判断したことを意味するので、
    // 元のビットは通常の sparse 省略ではなく追跡ファイルの削除を隠していた可能性がある。
    return remaining.size !== omitted.size;
  } finally {
    await fs.rm(probeDir, { recursive: true, force: true });
  }
}

export async function hasHiddenIndexBit(
  worktreePath: string,
): Promise<boolean> {
  try {
    await fs.access(path.join(worktreePath, '.git'));
    // The listing's size follows the repository (~64 B/tracked path), not the
    // question; give it a much larger buffer than the default so a large index
    // does not overflow into the fail-closed "has work" answer (R3-2). A truly
    // enormous index still fails closed (preserve), never deletes bare.
    // 一覧のサイズは問いではなくリポジトリ規模（追跡パスあたり約 64 B）に比例するので、
    // 大きな index がバッファあふれで fail-closed の「作業あり」にならないよう既定より
    // はるかに大きなバッファを与える。本当に巨大な index は依然 fail-closed（保持）で、素の削除はしない。
    // 【補足】`ls-files -v` は各行の先頭 1 文字がタグ: 小文字 = assume-unchanged、`S` = skip-worktree。
    const { stdout, stderr } = await runGitCapture(
      worktreePath,
      [
        ...NO_EXEC_CONFIG,
        '-c',
        'advice.sparseIndexExpanded=false',
        '--no-optional-locks',
        'ls-files',
        '-v',
        '-z',
      ],
      undefined,
      64 * 1024 * 1024,
    );
    if (stderr.trim().length > 0) {
      debugLogger.debug(
        `worktreeHasWork: ls-files -v probe at ${worktreePath} reported on stderr, treating as work: ${stderr.trim()}`,
      );
      return true;
    }
    const skipWorktree = new Set<string>();
    for (const entry of stdout.split('\0')) {
      if (entry.length === 0) continue;
      const tag = entry[0];
      if (/[a-z]/.test(tag)) return true;
      if (tag === 'S') {
        const relativePath = entry.slice(2);
        // A replacement character cannot reliably recover the original path
        // bytes. Git could therefore disagree about directory inclusion.
        // 置換文字（U+FFFD）を含むと元のパスのバイト列を確実に復元できず、
        // ディレクトリが含まれるかどうかで Git と判断が食い違いうる。
        if (relativePath.includes('\uFFFD')) return true;
        skipWorktree.add(relativePath);
      }
    }
    if (skipWorktree.size > 0) {
      // The effective value includes legacy shared local configuration,
      // which can exist without extensions.worktreeConfig.
      // 実効値には旧来の共有ローカル設定も含まれ、extensions.worktreeConfig が無くても存在しうる。
      const sparse = await runGitCapture(worktreePath, [
        ...NO_EXEC_CONFIG,
        'config',
        '--type=bool',
        '--get',
        'core.sparseCheckout',
      ])
        .then(({ stdout: out }) => out.trim())
        .catch(() => 'false');
      if (sparse !== 'true') return true;
      // A materialized S path is never a legitimate omission, even when
      // sparse.expectFilesOutsideOfPatterns=true keeps it out of status.
      // Only an ENOENT leaf below a directory ancestor may be waived.
      // 実体化された S パスは、sparse.expectFilesOutsideOfPatterns=true で status から外れていても
      // 正当な省略ではない。免除できるのはディレクトリ祖先の下で ENOENT の末端だけ。
      const omitted: string[] = [];
      const ancestorProbes = new Map<string, boolean>();
      for (const rel of skipWorktree) {
        if (!(await isPathProvablyAbsent(worktreePath, rel, ancestorProbes))) {
          return true;
        }
        omitted.push(rel);
      }
      // Git's rules, not merely core.sparseCheckout=true, decide whether an
      // omitted path is legitimate. A hand-set S on an included path can
      // hide a tracked deletion from status and both cleanup digests.
      // 省略されたパスが正当かどうかを決めるのは core.sparseCheckout=true だけではなく Git のルール。
      // 含まれるパスに手動で付けた S は、追跡ファイルの削除を status と両方の掃除ダイジェストから隠しうる。
      // 【補足】execFile をコールバック形式で使い Promise に包んでいる。stdin に NUL 区切りでパスを流し込み、
      // `check-rules -z` が「ルールに含まれる」パスだけを出力する。check-rules 未対応の Git は
      // unsupported=true として旧方式（legacySparseOmissionMayHideWork）にフォールバックする。
      let unsupported = false;
      let stdinError: unknown;
      const included = await new Promise<{
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = execFile(
          'git',
          [
            ...NO_EXEC_CONFIG,
            '--no-optional-locks',
            'sparse-checkout',
            'check-rules',
            '-z',
          ],
          {
            cwd: worktreePath,
            env: gitEnv(),
            timeout: 30_000,
            maxBuffer: 64 * 1024 * 1024,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            if (error && stderr.includes("unknown subcommand: `check-rules'")) {
              unsupported = true;
              resolve({ stdout, stderr });
            } else if (error) reject(error);
            else if (stdinError !== undefined) reject(stdinError);
            else resolve({ stdout, stderr });
          },
        );
        child.on('error', reject);
        // An unsupported command can close stdin before its real stderr
        // arrives. Keep other input failures for that completion handler.
        // 未対応コマンドは本当の stderr が届く前に stdin を閉じることがある（EPIPE 等）。
        // その他の入力エラーは保存しておき、完了ハンドラ側で扱う。
        child.stdin?.on('error', (error) => {
          stdinError = error;
        });
        child.stdin?.end(`${omitted.join('\0')}\0`);
      });
      if (unsupported) {
        return await legacySparseOmissionMayHideWork(
          worktreePath,
          skipWorktree,
        );
      }
      if (included.stderr.trim().length > 0) return true;
      const includedPaths = new Set(included.stdout.split('\0'));
      for (const rel of skipWorktree) {
        if (includedPaths.has(rel)) return true;
      }
    }
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasWork: ls-files -v probe at ${worktreePath} failed, treating as work: ${error}`,
    );
    return true;
  }
}

/**
 * Whether a merge/rebase/cherry-pick/revert/bisect is paused in this worktree.
 * The paused operation's private state lives in the per-worktree gitdir and
 * is NOT representable by a worktree tar + status header: cleanup must
 * preserve, never delete and hope a restore recreates it (P1).
 *
 * Checked are pseudo-ref files (MERGE_AUTOSTASH, MERGE_HEAD, REBASE_HEAD,
 * CHERRY_PICK_HEAD, REVERT_HEAD, BISECT_START) AND the pause DIRECTORIES
 * (rebase-merge, rebase-apply, sequencer) — rebase `break`/`exec` and `git am`
 * carry their state only in these directories. REBASE_HEAD can outlive
 * `rebase --quit`, so it alone does not prove a pause: require a pause
 * directory too. All paths resolve through one `rev-parse --git-dir` (the
 * real admin dir of a linked worktree), so an in-progress operation reads as
 * pending even on linked worktrees. Fail-closed: a read error counts as
 * pending.
 *
 * 日本語
 * このワークツリーで merge/rebase/cherry-pick/revert/bisect が一時停止中かどうか。
 * 停止中の操作の私的な状態はワークツリーごとの gitdir にあり、ワークツリーの tar + status ヘッダーでは
 * 表現できない。掃除処理は保持しなければならず、削除して復元時に再生成されることを期待してはならない。
 *
 * 確認するのは疑似 ref ファイル（MERGE_AUTOSTASH, MERGE_HEAD, REBASE_HEAD, CHERRY_PICK_HEAD,
 * REVERT_HEAD, BISECT_START）と停止ディレクトリ（rebase-merge, rebase-apply, sequencer）—
 * rebase の `break`/`exec` や `git am` はこれらのディレクトリにしか状態を持たない。
 * REBASE_HEAD は `rebase --quit` 後も残りうるので、それ単独では停止中の証明にならず、停止ディレクトリも要求する。
 * すべてのパスは 1 回の `rev-parse --git-dir`（リンクされたワークツリーの実際の管理ディレクトリ）で解決するので、
 * リンクされたワークツリーでも進行中の操作を検出できる。fail-closed: 読み取りエラーは「停止中」とみなす。
 */
export async function worktreeHasPendingGitOperation(
  worktreePath: string,
): Promise<boolean> {
  const files = [
    'MERGE_AUTOSTASH',
    'MERGE_HEAD',
    'REBASE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_START',
  ];
  const pauseDirs = ['rebase-merge', 'rebase-apply', 'sequencer'];
  try {
    const gitDir = (
      await runGit(worktreePath, [...NO_EXEC_CONFIG, 'rev-parse', '--git-dir'])
    ).trim();
    const root = path.resolve(worktreePath, gitDir);
    for (const rel of [...files, ...pauseDirs]) {
      try {
        await fs.access(path.join(root, rel));
        if (rel === 'REBASE_HEAD') {
          const paused = await Promise.all(
            pauseDirs.map(async (dir) => {
              try {
                await fs.access(path.join(root, dir));
                return true;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                  throw error;
                }
                return false;
              }
            }),
          );
          if (!paused.includes(true)) continue;
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasPendingGitOperation: probe at ${worktreePath} failed, treating as pending: ${error}`,
    );
    return true;
  }
}

/**
 * Whether the worktree holds an initialized submodule's state: a populated
 * gitlink in the index, or a persisting submodule object store. A submodule
 * has its own object database, which can hold unpushed commits that live
 * nowhere else; removing the checkout (or archiving only its working files)
 * would discard them, and `submodule.<name>.ignore=dirty` can hide the dirt
 * from `git status`. A destructive sink must therefore preserve such a
 * checkout. Fail-closed: a read error counts as populated.
 *
 * 日本語
 * ワークツリーが初期化済みサブモジュールの状態を持っているか: index 内の中身のある gitlink、
 * または残存するサブモジュールのオブジェクトストア。サブモジュールは独自のオブジェクトデータベースを持ち、
 * 他のどこにもない未 push のコミットを抱えうる。チェックアウトを削除する（または作業ファイルだけを
 * アーカイブする）とそれらが失われ、`submodule.<name>.ignore=dirty` は変更を `git status` から隠しうる。
 * したがって破壊的処理はそのようなチェックアウトを保持しなければならない。fail-closed: 読み取りエラーは「中身あり」とみなす。
 *
 * 【補足】`ls-files --stage` の出力でモード 160000 の行が gitlink（サブモジュール参照）。
 */
export async function worktreeHasPopulatedGitlink(
  worktreePath: string,
): Promise<boolean> {
  try {
    await fs.access(path.join(worktreePath, '.git'));
    const { stdout, stderr } = await runGitCapture(
      worktreePath,
      [
        ...NO_EXEC_CONFIG,
        '-c',
        'advice.sparseIndexExpanded=false',
        '--no-optional-locks',
        'ls-files',
        '--stage',
        '-z',
      ],
      undefined,
      64 * 1024 * 1024,
    );
    if (stderr.trim().length > 0) return true;
    for (const entry of stdout.split('\0')) {
      if (!entry.startsWith('160000 ')) continue;
      const separator = entry.indexOf('\t');
      if (separator < 0) return true;
      const gitlinkPath = path.resolve(
        worktreePath,
        entry.slice(separator + 1),
      );
      if (
        gitlinkPath === worktreePath ||
        !gitlinkPath.startsWith(`${worktreePath}${path.sep}`)
      ) {
        return true;
      }
      const populated = await fs
        .lstat(gitlinkPath)
        .then(async (stat) => {
          if (!stat.isDirectory()) return true;
          return (await fs.readdir(gitlinkPath)).length > 0;
        })
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
      if (populated) return true;
    }
    // A submodule's object database (possibly holding unpushed commits)
    // persists in the per-worktree admin dir `<git-dir>/modules/<name>` even
    // when the working directory is emptied (deinit) OR the gitlink leaves
    // the index entirely (`git rm lib`, staged or committed) — `git worktree
    // remove` then deletes the store with the admin dir, and the archive
    // cannot cover it (it sits outside the worktree root). Scan it
    // UNCONDITIONALLY: gating on the index gitlink let a staged removal
    // bypass the preserve (R5-3 round-6). A worktree that never initialized
    // a submodule has no modules dir; the ENOENT-tolerant readdir keeps that
    // case cheap.
    // サブモジュールのオブジェクトデータベース（未 push のコミットを含みうる）は、作業ディレクトリが
    // 空にされても（deinit）、gitlink が index から完全に消えても（`git rm lib`、ステージ済みでもコミット済みでも）、
    // ワークツリーごとの管理ディレクトリ `<git-dir>/modules/<name>` に残る。`git worktree remove` は
    // 管理ディレクトリごとそのストアを消し、アーカイブはワークツリーのルート外にあるそれを含められない。
    // そのため無条件に走査する: index の gitlink を条件にすると、ステージ済みの削除で保持を素通りされた。
    // サブモジュールを初期化したことのないワークツリーには modules ディレクトリが無く、
    // ENOENT を許容する readdir によりその場合は安価に済む。
    const gitDir = (
      await runGit(worktreePath, [...NO_EXEC_CONFIG, 'rev-parse', '--git-dir'])
    ).trim();
    const modulesDir = path.resolve(worktreePath, gitDir, 'modules');
    // ENOENT means "never initialized a submodule" — cheap and clean. Any
    // OTHER read error (EACCES on a store created by another user, ENOTDIR,
    // EMFILE) must rethrow into the outer fail-closed catch: a store that
    // exists but cannot be listed may hold the only copy of unpushed
    // commits, and a blanket catch would answer "no store" and let the
    // reaper delete it (R7-1).
    // ENOENT は「サブモジュール未初期化」で安価かつクリーン。それ以外の読み取りエラー
    // （別ユーザーが作ったストアでの EACCES、ENOTDIR、EMFILE）は外側の fail-closed な catch へ再送出する:
    // 存在するが一覧できないストアは未 push コミットの唯一のコピーかもしれず、一律に catch すると
    // 「ストアなし」と答えて reaper に削除させてしまう。
    const modules = await fs
      .readdir(modulesDir)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as string[];
        throw error;
      });
    if (modules.length > 0) return true;
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasPopulatedGitlink: probe at ${worktreePath} failed, treating as populated: ${error}`,
    );
    return true;
  }
}

/**
 * The one "is there work here?" predicate for every path that destroys a
 * worktree checkout: the CLI startup sweep (`cleanupStaleAgentWorktrees`)
 * and the daemon's orphan reaper both gate `removeUserWorktree` on this,
 * so the two reapers cannot drift into disagreeing policies again
 * (#12758).
 *
 * Runs `git status --porcelain --untracked-files=normal
 * --ignored=matching`: tracked, untracked and ignored entries all count
 * as work, except disposable build output ({@link DISPOSABLE_IGNORED_ROOTS}),
 * symlinks (removing the checkout only unlinks them; the target lives
 * elsewhere — this is what keeps `worktree.symlinkDirectories` checkouts
 * reapable, nested values included, which git reports as a collapsed parent
 * holding nothing but links), and the session marker
 * ({@link WORKTREE_SESSION_FILE}) when git lists it as ignored (its exclude
 * rule) or untracked (a fixture without one). A marker the repository tracks
 * counts as work like any other tracked change: an edit to a tracked path is
 * indistinguishable from user work, and since `writeWorktreeSessionMarker`
 * overwrites a tracked marker unconditionally the daemon can be the author of
 * that edit, so such a preserve is permanent rather than transient. The argv
 * tokens added for this probe are literals placed after the `status`
 * subcommand and are never caller-derived (see `load-simple-git.ts`), and
 * `runGitCapture` scrubs the environment (`gitEnv`) so an inherited
 * `GIT_DIR` or `status.showUntrackedFiles=no` cannot make a dirty checkout
 * read clean.
 *
 * Fail-closed: any read error counts as work, preserving the checkout —
 * including the one kind that arrives as a zero exit status: git reports
 * a directory it cannot open as a stderr warning, leaving that content
 * absent from stdout, so any stderr output preserves the checkout too.
 * The `.git` access check exists because `runGitCapture` does not pin the
 * repository: without it, git's upward discovery from a path whose own
 * `.git` is gone (a sweep's `fs.rm` that threw partway, a restore that
 * dropped the link file) would answer about the *enclosing* repository —
 * and a clean enclosing repo would read as "no work", authorizing the
 * destructive sinks this predicate gates.
 *
 * 日本語
 * ワークツリーのチェックアウトを破棄するすべての経路で使う、唯一の「ここに作業はあるか？」述語。
 * CLI 起動時の掃除（`cleanupStaleAgentWorktrees`）と daemon の孤児 reaper の両方が
 * `removeUserWorktree` の前にこれで判定するので、2 つの reaper の方針が再び食い違うことはない。
 *
 * `git status --porcelain --untracked-files=normal --ignored=matching` を実行する: 追跡・未追跡・ignored の
 * 各エントリはすべて作業とみなすが、次は除く — 使い捨てのビルド出力（{@link DISPOSABLE_IGNORED_ROOTS}）、
 * シンボリックリンク（チェックアウトを消してもリンクが外れるだけでターゲットは別の場所にある。これにより
 * `worktree.symlinkDirectories` を使ったチェックアウトも回収可能になる。ネストした値も含み、git はそれを
 * リンクだけを含む親ディレクトリとして畳んで報告する）、そしてセッションマーカー（{@link WORKTREE_SESSION_FILE}）
 * が ignored（exclude ルールによる）または未追跡（ルールの無いテスト用環境）として列挙される場合。
 * リポジトリがマーカーを追跡している場合は他の追跡変更と同様に作業とみなす: 追跡パスの編集はユーザーの作業と
 * 区別できず、`writeWorktreeSessionMarker` は追跡されたマーカーを無条件に上書きするため daemon 自身が
 * その編集の作者になりうる。そのため、その保持は一時的でなく恒久的になる。このプローブで追加する argv は
 * `status` サブコマンドの後に置くリテラルで、呼び出し側由来の値は一切含まない（`load-simple-git.ts` 参照）。
 * また `runGitCapture` は環境変数を消毒（`gitEnv`）するので、継承された `GIT_DIR` や
 * `status.showUntrackedFiles=no` によってダーティなチェックアウトがクリーンに見えることはない。
 *
 * fail-closed: 読み取りエラーはすべて作業とみなしチェックアウトを保持する — 終了ステータス 0 で届く
 * 唯一の種類も含む: git は開けないディレクトリを stderr の警告として報告し、その内容は stdout に現れないので、
 * stderr に何か出力されたら保持する。`.git` の存在確認があるのは `runGitCapture` がリポジトリを固定しないため:
 * それが無いと、自身の `.git` が消えたパス（途中で例外になった掃除の `fs.rm`、リンクファイルを落とした復元）から
 * git の上方向探索が「外側の」リポジトリについて答えてしまい、外側がクリーンなら「作業なし」となって、
 * この述語が守る破壊的処理を許可してしまう。
 *
 * 【補足】判定順序: 1) 隠し index ビット → 2) 停止中の git 操作 → 3) サブモジュール → 4) 持ち越しがあれば
 * hasNonCarriedWork() → 5) git status の各行を免除ルールで判定。どれか 1 つでも作業なら true。
 */
export async function worktreeHasWork(
  worktreePath: string,
  carriedEntries?: readonly CarriedEntry[],
): Promise<boolean> {
  // A hidden index bit (assume-unchanged / skip-worktree) hides a path's
  // worktree changes from `git status`, so a session edit under such a bit
  // would read clean and be deleted bare. Refuse on any hidden bit before
  // either probe — carried or not — mirroring the prepared-worktree gate's
  // `ls-files -v` check. Fail-closed: a probe error counts as work.
  // 隠し index ビット（assume-unchanged / skip-worktree）はパスのワークツリー変更を `git status` から隠すので、
  // そのビット下のセッション編集はクリーンに見え、素のまま削除されてしまう。持ち越しの有無にかかわらず、
  // どちらのプローブよりも前に隠しビットがあれば拒否する（準備済みワークツリーの判定の `ls-files -v` 検査と同様）。
  // fail-closed: プローブのエラーは作業とみなす。
  if (await hasHiddenIndexBit(worktreePath)) return true;
  // A paused merge/rebase/cherry-pick holds private operation state
  // (MERGE_AUTOSTASH) that neither the archive nor a fresh checkout can
  // recreate — never let a sink collect a checkout in that state (P1).
  // 停止中の merge/rebase/cherry-pick は、アーカイブも新規チェックアウトも再現できない私的な操作状態
  // （MERGE_AUTOSTASH）を持つ — その状態のチェックアウトを破壊的処理に回収させない。
  if (await worktreeHasPendingGitOperation(worktreePath)) return true;
  // An initialized submodule holds its own object database (possibly unpushed
  // commits) that neither the worktree tar nor `git worktree remove` preserves,
  // and submodule.<name>.ignore=dirty can hide its dirt from status. Count it
  // as work so no destructive sink collects the checkout (P1 submodule).
  // 初期化済みサブモジュールは、ワークツリーの tar も `git worktree remove` も保持しない独自の
  // オブジェクトデータベース（未 push コミットを含みうる）を持ち、submodule.<name>.ignore=dirty で
  // 変更が status から隠れうる。作業とみなし、破壊的処理に回収させない。
  if (await worktreeHasPopulatedGitlink(worktreePath)) return true;
  // With a recorded carried overlay, exempt exactly those paths whose
  // current state still matches the carry-time identity, so a checkout
  // whose only content is the pristine carried copy reads clean (R9-6).
  // Absent/empty keeps the status probe below unchanged.
  // 持ち越しオーバーレイの記録がある場合は、現在の状態が持ち越し時点の同一性と一致するパスだけを
  // 免除し、手付かずの持ち越しコピーだけを含むチェックアウトをクリーンと判定する。
  // 記録が無い/空なら下の status プローブはそのまま。
  if (carriedEntries && carriedEntries.length > 0) {
    return hasNonCarriedWork(
      worktreePath,
      new Map(carriedEntries.map((e) => [e.path, e])),
    );
  }
  try {
    await fs.access(path.join(worktreePath, '.git'));
    const { stdout, stderr } = await runGitCapture(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignored=matching',
    ]);
    // `git status` reports a directory it cannot open as a stderr warning
    // with exit 0, so that content is absent from stdout with no line to
    // preserve it — the one read error that arrives without rejecting.
    // Fail closed on it; the sweep's keeping line then carries the reason.
    // `git status` は開けないディレクトリを終了コード 0 の stderr 警告として報告するため、その内容は
    // stdout に無く、保持の根拠となる行も無い — reject されずに届く唯一の読み取りエラー。
    // これに対して fail-closed とし、掃除処理の「保持」ログに理由が載る。
    // 【補足】porcelain 形式の各行は「XY パス」: 先頭 2 文字が状態（`??` = 未追跡、`!!` = ignored）、
    // 4 文字目以降がパス。下のループで各エントリが免除対象（waived）かを判定する。
    if (stderr.trim().length > 0) {
      debugLogger.debug(
        `worktreeHasWork: status probe at ${worktreePath} reported on stderr, treating as work: ${stderr.trim()}`,
      );
      return true;
    }
    for (const line of stdout.split('\n')) {
      if (line.trim().length === 0) continue;
      const entry = line.slice(3);
      const status = line.slice(0, 2);
      let waived: string | null = null;
      if (
        (status === '!!' || status === '??') &&
        (entry === WORKTREE_SESSION_FILE ||
          WORKTREE_SESSION_TMP_PATTERN.test(entry))
      ) {
        waived = 'session-marker';
      } else if (status === '!!' && isDisposableIgnoredEntry(entry)) {
        waived = 'disposable-output';
      } else if (
        (status === '!!' || status === '??') &&
        (await isSymlinkEntry(worktreePath, entry))
      ) {
        waived = 'symlink';
      }
      if (waived === null) return true;
      // A waiver authorizes `git worktree remove --force` plus a branch
      // delete, and it destroys the very state that authorized it — so name
      // the entry while it can still be read. Stays at `debug` for the
      // reason the sweep's own breadcrumb records: `info` on every CLI start
      // that has any dirty worktree is log noise.
      // 免除は `git worktree remove --force` とブランチ削除を許可し、しかも許可の根拠となった状態自体を
      // 破壊する — だから読めるうちにエントリ名をログに残す。`debug` レベルに留めるのは、掃除処理自身の
      // ログと同じ理由: ダーティなワークツリーがあるたびに CLI 起動ごと `info` を出すのはノイズになる。
      debugLogger.debug(
        `worktreeHasWork: waiving ${status} ${entry} (${waived}) at ${worktreePath}`,
      );
    }
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasWork: status probe at ${worktreePath} failed, treating as work: ${error}`,
    );
    return true;
  }
}

/**
 * Whether a carried path's current state still matches its carry-time
 * identity, so waiving it loses no work. A carried deletion must still be
 * an unstaged deletion of an absent path; carried content must still be an
 * unstaged tracked edit (` M`) or untracked file (`??`) with the same blob
 * hash and exec bit. Any other status — staged (`M `, `A `, `D `), a
 * deletion of carried content, a symlink replacement — or any content/mode
 * drift is new work the source checkout does not hold. `current` is absent
 * when the path is now non-regular (symlink/dir), which never matches.
 *
 * 日本語
 * 持ち越したパスの現在の状態が持ち越し時点の同一性とまだ一致しているか（免除しても作業を失わないか）。
 * 持ち越した削除は、存在しないパスの未ステージ削除（` D`）のままでなければならない。持ち越した内容は、
 * 同じ blob ハッシュと実行ビットを持つ未ステージの追跡編集（` M`）または未追跡ファイル（`??`）のままでなければならない。
 * それ以外の状態 — ステージ済み（`M `, `A `, `D `）、持ち越した内容の削除、シンボリックリンクへの置換 — や、
 * 内容/モードの変化は、元チェックアウトにない新しい作業。パスが通常ファイル以外（リンク/ディレクトリ）に
 * なった場合 `current` は undefined で、決して一致しない。
 */
function carriedEntryMatches(
  stored: CarriedEntry,
  current: CarriedEntry | undefined,
  status: string,
): boolean {
  if (stored.hash === null) {
    return status === ' D' && current !== undefined && current.hash === null;
  }
  if (status !== ' M' && status !== '??') return false;
  return (
    current !== undefined &&
    current.hash === stored.hash &&
    current.executable === stored.executable
  );
}

/**
 * Carried-aware variant of {@link worktreeHasWork}: a checkout whose only
 * content is the pristine recorded carried overlay reads clean, while any
 * non-carried work — and any session change to a carried path — still
 * preserves it (R9-6). One collapsed probe, `status --porcelain
 * --untracked-files=all --ignored=matching -z`: non-ignored untracked files
 * stay file-level (so a carried path matches exactly and non-ASCII paths are
 * not C-quoted), while ignored entries collapse to directories — the same
 * geometry the base predicate uses, so a large `node_modules` does not
 * enumerate file-level and overflow the capture buffer, and nested ignored
 * disposable output is waived exactly as capture excludes it. The carried
 * waiver is content-aware: a carried path is exempt only while its current
 * state matches the carry-time identity ({@link carriedEntryMatches}), because
 * path equality alone cannot distinguish the original carried copy from a
 * later edit, stage, or delete of the same path. The reaper's session-marker /
 * disposable-output / symlink waivers apply on top of the carried exemption
 * for non-carried entries. Fail-closed like the base predicate: any read error
 * or stderr output counts as work.
 *
 * 日本語
 * {@link worktreeHasWork} の持ち越し対応版: 記録済みの手付かずの持ち越しオーバーレイだけを含むチェックアウトは
 * クリーンと判定し、持ち越し以外の作業 — および持ち越しパスへのセッションによる変更 — があれば保持する。
 * 畳み込んだプローブは 1 回だけ: `status --porcelain --untracked-files=all --ignored=matching -z`。
 * ignored でない未追跡ファイルはファイル単位のまま（持ち越しパスと正確に一致し、非 ASCII パスが C 形式で
 * クォートされない）、ignored エントリはディレクトリに畳まれる — 基本の述語と同じ形なので、巨大な
 * `node_modules` がファイル単位で列挙されてキャプチャバッファをあふれさせることはなく、ネストした ignored な
 * 使い捨て出力はキャプチャ時の除外と全く同じように免除される。持ち越しの免除は内容を考慮する:
 * 持ち越しパスは現在の状態が持ち越し時点の同一性と一致する間だけ免除される（{@link carriedEntryMatches}）。
 * パスの一致だけでは元の持ち越しコピーと、後からの同一パスへの編集・ステージ・削除を区別できないため。
 * reaper のセッションマーカー / 使い捨て出力 / シンボリックリンクの免除は、持ち越し以外のエントリに対して
 * 持ち越し免除に加えて適用される。基本の述語同様 fail-closed: 読み取りエラーや stderr 出力は作業とみなす。
 */
async function hasNonCarriedWork(
  worktreePath: string,
  carried: ReadonlyMap<string, CarriedEntry>,
): Promise<boolean> {
  try {
    await fs.access(path.join(worktreePath, '.git'));
    // Snapshot the carried paths' current identities once, so a further
    // edit / stage / delete of a carried path reads as work rather than
    // being waived by path equality alone.
    // 持ち越しパスの現在の同一性を一度だけスナップショットし、持ち越しパスへの追加の
    // 編集/ステージ/削除がパスの一致だけで免除されず作業として扱われるようにする。
    const current = new Map(
      (await computeCarriedIdentities(worktreePath, [...carried.keys()])).map(
        (e) => [e.path, e],
      ),
    );
    // Verify every carried entry against its current identity independent of
    // whether `git status` lists it: a carried untracked file the session
    // deleted leaves no status record, so the status loop alone would read the
    // checkout clean and collect it without a snapshot (R5-8). Any drift — a
    // content file edited, deleted, or replaced by a non-regular entry, or a
    // carried deletion restored — is work.
    // `git status` に列挙されるかどうかに関係なく、すべての持ち越しエントリを現在の同一性と照合する:
    // セッションが削除した持ち越し未追跡ファイルは status に何の記録も残さないので、status ループだけでは
    // チェックアウトをクリーンと読み、スナップショットなしで回収してしまう。どんな変化 — 内容ファイルの
    // 編集・削除・通常ファイル以外への置換、あるいは持ち越した削除の復活 — も作業である。
    for (const [rel, stored] of carried) {
      const cur = current.get(rel);
      if (stored.hash === null) {
        if (cur !== undefined && cur.hash !== null) return true;
      } else if (
        cur === undefined ||
        cur.hash === null ||
        cur.hash !== stored.hash ||
        cur.executable !== stored.executable
      ) {
        return true;
      }
    }
    // One collapsed probe: --ignored=matching lists ignored entries (dirs
    // collapsed, so a large node_modules does not enumerate file-level and
    // overflow the capture buffer), --untracked-files=all keeps non-ignored
    // untracked files file-level so a carried path matches exactly, and -z
    // keeps raw bytes (no C-quoting of non-ASCII paths). This mirrors the base
    // predicate's ignored geometry, so nested ignored disposable output
    // (`packages/app/node_modules/`) is waived here exactly as capture
    // excludes it.
    // 畳み込んだ 1 回のプローブ: --ignored=matching は ignored エントリを列挙し（ディレクトリは畳まれるので
    // 巨大な node_modules がファイル単位に展開されてバッファをあふれさせない）、--untracked-files=all は
    // ignored でない未追跡ファイルをファイル単位に保って持ち越しパスと正確に一致させ、-z は生バイトを保つ
    // （非 ASCII パスを C 形式でクォートしない）。基本の述語と同じ ignored の形なので、ネストした ignored な
    // 使い捨て出力（`packages/app/node_modules/`）はキャプチャの除外と全く同じように免除される。
    const { stdout, stderr } = await runGitCapture(
      worktreePath,
      [
        ...NO_EXEC_CONFIG,
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored=matching',
        '-z',
      ],
      undefined,
      64 * 1024 * 1024,
    );
    if (stderr.trim().length > 0) {
      debugLogger.debug(
        `worktreeHasWork: carried status probe at ${worktreePath} reported on stderr, treating as work: ${stderr.trim()}`,
      );
      return true;
    }
    for (const record of stdout.split('\0')) {
      if (record.length === 0) continue;
      const status = record.slice(0, 2);
      const entry = record.slice(3);
      // The carry applies the stash without --index, so the overlay never
      // contains rename/copy records; one means the index was touched inside
      // the worktree. Refuse.
      // 持ち越しは --index なしで stash を適用するので、オーバーレイにリネーム/コピーのレコードは決して
      // 含まれない。それがあるならワークツリー内で index が操作されたということなので拒否する（作業あり）。
      if (status[0] === 'R' || status[0] === 'C') return true;
      const stored = carried.get(entry);
      let waived: string | null = null;
      if (stored !== undefined) {
        if (!carriedEntryMatches(stored, current.get(entry), status)) {
          return true;
        }
        waived = 'carried-overlay';
      } else if (
        (status === '!!' || status === '??') &&
        (entry === WORKTREE_SESSION_FILE ||
          WORKTREE_SESSION_TMP_PATTERN.test(entry))
      ) {
        waived = 'session-marker';
      } else if (status === '!!' && isDisposableIgnoredEntry(entry)) {
        waived = 'disposable-output';
      } else if (
        (status === '!!' || status === '??') &&
        (await isSymlinkEntry(worktreePath, entry))
      ) {
        waived = 'symlink';
      }
      if (waived === null) return true;
      debugLogger.debug(
        `worktreeHasWork: waiving ${status} ${entry} (${waived}) at ${worktreePath}`,
      );
    }
    return false;
  } catch (error) {
    debugLogger.debug(
      `worktreeHasWork: carried probe at ${worktreePath} failed, treating as work: ${error}`,
    );
    return true;
  }
}

/**
 * Disposable build output at the root (`node_modules/`) or as a workspace
 * package's own ignored directory (`packages/app/node_modules/`). That nested
 * rendering depends on how the ignore rule is spelled rather than holding for
 * every monorepo: git collapses the entry to `!! <dir>/` only when a rule
 * matches the *directory* itself (`node_modules/`, or a bare `node_modules`).
 * A rule matching the directory's *contents* instead (a package-local
 * `node_modules/**`) makes git list them individually
 * (`!! packages/app/node_modules/x/`), whose last segment is not in the set,
 * so such a tree still counts as work (the reaper snapshots it before
 * deleting). The snapshot's exclusion matcher reads the same listing, so it
 * archives exactly this content rather than dropping it (R6-1).
 *
 * 日本語
 * ルート（`node_modules/`）またはワークスペースパッケージ自身の ignored ディレクトリ
 * （`packages/app/node_modules/`）にある使い捨てのビルド出力かどうか。ネストした表示は ignore ルールの
 * 書き方次第で、すべてのモノレポで成り立つわけではない: git がエントリを `!! <dir>/` に畳むのは、
 * ルールがディレクトリ自体に一致する場合（`node_modules/` または素の `node_modules`）だけ。
 * ディレクトリの中身に一致するルール（パッケージローカルの `node_modules/**`）だと git は中身を個別に列挙し
 * （`!! packages/app/node_modules/x/`）、その最後の区切りは集合に含まれないので、そのツリーは作業とみなされる
 * （reaper は削除前にスナップショットする）。スナップショットの除外マッチャーも同じ一覧を読むため、
 * この内容を落とさずに正確にアーカイブする。
 */
export function isDisposableIgnoredEntry(entry: string): boolean {
  const segments = entry.replace(/\/$/, '').split('/');
  if (DISPOSABLE_IGNORED_ROOTS.has(segments[0] ?? '')) return true;
  return (
    entry.endsWith('/') &&
    DISPOSABLE_IGNORED_ROOTS.has(segments[segments.length - 1] ?? '')
  );
}

/**
 * A symlink holds no data in this checkout: `worktree.symlinkDirectories`
 * links e.g. `node_modules` from the main repo, and git lists such a link as
 * an untracked file when the ignore rule is directory-only
 * (`node_modules/`) or as an ignored one when the rule is bare (`.turbo`).
 * Removing the worktree unlinks it and never touches the target.
 *
 * A *nested* configured value (`tools/cache`) is reported differently:
 * `symlinkConfiguredDirectories` has to `fs.mkdir` the untracked parent
 * because `git worktree add` does not create it, and nothing writes an
 * exclude rule for linked paths, so git collapses the whole subtree to a
 * single `?? tools/` entry that never names the link. Such a collapsed
 * directory is exempt only when it holds at least one entry and every entry
 * inside it is itself a symlink — an empty one is not a link, a real file or
 * directory beside the links is work, and any read error fails closed exactly
 * like the status probe does.
 *
 * Quoted (special-character) paths are not resolved and count as work.
 *
 * 日本語
 * シンボリックリンクはこのチェックアウト内にデータを持たない: `worktree.symlinkDirectories` は例えば
 * `node_modules` をメインリポジトリからリンクし、git はそのリンクを、ignore ルールがディレクトリ限定
 * （`node_modules/`）なら未追跡ファイルとして、素のルール（`.turbo`）なら ignored として列挙する。
 * ワークツリーを削除してもリンクが外れるだけでターゲットには触れない。
 *
 * ネストした設定値（`tools/cache`）は報告のされ方が異なる: `git worktree add` は未追跡の親を作らないため
 * `symlinkConfiguredDirectories` が `fs.mkdir` で作る必要があり、リンクしたパスの exclude ルールを書く
 * 処理も無いので、git はサブツリー全体をリンク名を含まない 1 つの `?? tools/` エントリに畳む。
 * このように畳まれたディレクトリが免除されるのは、少なくとも 1 つのエントリを含み、かつ中のすべての
 * エントリがシンボリックリンクである場合だけ — 空のディレクトリはリンクではなく、リンクの横に実ファイルや
 * 実ディレクトリがあれば作業であり、読み取りエラーは status プローブと同様に fail-closed。
 *
 * クォートされた（特殊文字を含む）パスは解決せず、作業とみなす。
 */
async function isSymlinkEntry(
  worktreePath: string,
  entry: string,
): Promise<boolean> {
  if (entry.startsWith('"')) return false;
  const absolute = path.join(worktreePath, entry.replace(/\/$/, ''));
  try {
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return true;
    if (!stats.isDirectory()) return false;
    // Dirents from `readdir` do not follow links, so a real subdirectory —
    // which may hold work one level down — fails this check. An *empty*
    // directory would satisfy "every child is a link" vacuously, and git does
    // list empty ignored directories (`!! build/`), so require at least one
    // link: waiving such an entry as `symlink` would authorize a removal with
    // a breadcrumb naming an exemption the checkout has nothing to do with.
    // `readdir` の Dirent はリンクを辿らないので、本物のサブディレクトリ（一段下に作業がありうる）は
    // この検査で失敗する。空のディレクトリは「すべての子がリンク」を空虚に満たしてしまい、git は空の
    // ignored ディレクトリ（`!! build/`）も列挙するので、少なくとも 1 つのリンクを要求する:
    // そのようなエントリを `symlink` として免除すると、チェックアウトと無関係な免除名をログに残して削除を許可してしまう。
    let sawLink = false;
    for (const child of await fs.readdir(absolute, { withFileTypes: true })) {
      if (!child.isSymbolicLink()) return false;
      sawLink = true;
    }
    return sawLink;
  } catch {
    return false;
  }
}

/**
 * Diff flags that stop the tree being diffed from choosing the program that
 * renders it.
 *
 * A `.gitattributes` binding a `diff=<name>` driver travels with a tree
 * obtained as files, and the `diff.<name>.textconv` or `diff.external` that
 * goes with it was measured running through these very calls. They also keep
 * the patch appliable, since a converted blob is no longer the pre-image
 * `git apply` expects. `core.fsmonitor` is handled for every client in
 * `loadSimpleGit`.
 *
 * 日本語
 * diff 対象のツリーが、自分を描画するプログラムを選べないようにする diff フラグ。
 *
 * `diff=<name>` ドライバを指定する `.gitattributes` はファイルとして取得したツリーと一緒に運ばれ、
 * それに対応する `diff.<name>.textconv` や `diff.external` が、まさにこれらの呼び出しを通じて実行されることが
 * 実測された（任意コマンド実行のリスク）。また変換された blob は `git apply` が期待する元の内容ではなくなるため、
 * これらのフラグはパッチを適用可能に保つ役割もある。`core.fsmonitor` はすべてのクライアントについて
 * `loadSimpleGit` で処理済み。
 *
 * 【補足】`as const` は配列をリテラル型の読み取り専用タプルとして扱わせる TypeScript の構文。
 */
const NO_EXEC_DIFF_FLAGS = ['--no-ext-diff', '--no-textconv'] as const;

// 【補足】厳密なマーカー読み取りの結果を表す判別共用体（discriminated union）。`state` の値で
// 'missing'（無い）/'valid'（正常）/'invalid'（壊れている・危険）を区別し、switch や if で型が絞り込まれる。
// Java の sealed interface + record に近い。
export type StrictWorktreeSessionMarker =
  | { state: 'missing' }
  | {
      state: 'valid';
      sessionId: string;
      /**
       * Owning uid of the marker inode, or null when the process cannot
       * compare uids (no `geteuid`, e.g. Windows). Ownership-transfer
       * flows refuse a foreign-uid marker where the identity is available
       * instead of riding the ownership-preserving in-place write path.
       *
       * 日本語
       * マーカーの inode の所有者 uid。プロセスが uid を比較できない場合（`geteuid` が無い、例: Windows）は null。
       * 所有権移転フローは、uid が取得できる環境では他ユーザー所有のマーカーを、所有者を保ったまま
       * その場で書き換える経路に乗せず拒否する。
       */
      uid: number | null;
      /** Inode identity pinned across the no-follow read. （リンクを辿らない読み取りの間、固定した inode の同一性） */
      dev: number;
      ino: number;
    }
  | { state: 'invalid'; reason: string };

export async function ensureWorktreeSessionMarkerExcluded(
  worktreePath: string,
): Promise<void> {
  // The marker lives inside the worktree dir so a subagent running
  // `git add -A` inside it would otherwise add the session id to its
  // first commit. Write a `.git/info/exclude` rule so the marker is
  // ignored without requiring (or modifying) a tracked `.gitignore`.
  // Linked worktrees use a per-worktree git dir, but Git reads the shared
  // repository's info/exclude. Resolve `--git-common-dir` instead of joining
  // `.git` naively.
  // マーカーはワークツリーのディレクトリ内にあるので、そこで `git add -A` を実行したサブエージェントが
  // 最初のコミットにセッション ID を含めてしまう。`.git/info/exclude` にルールを書き、追跡される
  // `.gitignore` を必要とせず（変更もせず）にマーカーを無視させる。リンクされたワークツリーは
  // ワークツリーごとの git ディレクトリを使うが、Git は共有リポジトリの info/exclude を読むので、
  // `.git` を単純に結合せず `--git-common-dir` を解決する。
  // 【補足】ベストエフォート（失敗しても例外を投げない）。呼び出し元は createWorktreeSessionMarkerExclusive() など。
  try {
    const { simpleGit } = await loadSimpleGit();
    const wtGit = simpleGit(worktreePath).env(gitEnv());
    const gitDir = (await wtGit.revparse(['--git-common-dir'])).trim();
    const excludePath = path.isAbsolute(gitDir)
      ? path.join(gitDir, 'info', 'exclude')
      : path.join(worktreePath, gitDir, 'info', 'exclude');
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    let existing = '';
    try {
      existing = await fs.readFile(excludePath, 'utf8');
    } catch {
      // File missing — fall through to fresh write.
      // ファイルが無い — そのまま新規書き込みへ進む。
    }
    // The second rule covers the sibling temp file `atomicWriteFile` stages
    // next to the marker during an ownership transfer
    // (`<worktree>/.qwen-session.<hex>.tmp`). Anchor both rules at the
    // worktree root so nested user files with the same name stay visible.
    // 2 つ目のルールは、所有権移転時に `atomicWriteFile` がマーカーの隣にステージする兄弟一時ファイル
    // （`<worktree>/.qwen-session.<hex>.tmp`）を対象とする。両ルールともワークツリーのルートに固定し、
    // 同名のネストしたユーザーファイルは見えるままにする。
    const rules = [
      `/${WORKTREE_SESSION_FILE}`,
      `/${WORKTREE_SESSION_FILE}.*.tmp`,
    ];
    let next = existing;
    for (const rule of rules) {
      if (!next.split(/\r?\n/).includes(rule)) {
        const sep = next.length === 0 || next.endsWith('\n') ? '' : '\n';
        next = `${next}${sep}${rule}\n`;
      }
    }
    if (next !== existing) {
      await fs.writeFile(excludePath, next, 'utf8');
    }
  } catch {
    // Best-effort: ownership validation remains authoritative even if the
    // ignore rule cannot be written.
    // ベストエフォート: ignore ルールが書けなくても、所有権の検証が引き続き正となる。
  }
}

/**
 * The marker is durably committed — staged, fsync'd, identity-verified and
 * linked into place — but this primitive's own post-commit tail failed. The
 * commit stands: a caller that compensates on failure must classify this as
 * "the flip happened" rather than roll back a transfer the marker already
 * records, and must not clean up a valid marker file. `committedOwner` is the
 * session id the marker now names.
 *
 * 日本語
 * マーカーは永続的にコミット済み（ステージ、fsync、同一性検証、所定位置へのリンクまで完了）だが、
 * このプリミティブ自身のコミット後の後処理が失敗したことを表すエラー。コミットは有効なまま:
 * 失敗時に補償処理をする呼び出し側は、これを「切り替えは起きた」と分類し、マーカーが既に記録している
 * 移転をロールバックしてはならず、有効なマーカーファイルを掃除してもならない。
 * `committedOwner` はマーカーが現在示しているセッション ID。
 */
export class WorktreeMarkerCommittedError extends Error {
  readonly committedOwner: string;
  constructor(committedOwner: string, options?: { cause?: unknown }) {
    super(
      `Worktree session marker committed for ${committedOwner}; the post-commit close failed`,
      options,
    );
    this.name = 'WorktreeMarkerCommittedError';
    this.committedOwner = committedOwner;
  }
}

/**
 * Creates the daemon-owned marker without replacing any existing path.
 *
 * 日本語
 * 既存のパスを一切置き換えずに、daemon 所有のマーカーを作成する。
 *
 * 【補足】手順: 1) 隣に一時ファイルを O_EXCL|O_NOFOLLOW で作成、2) セッション ID を書いて fsync、
 * 3) inode の同一性を検証、4) fs.link（ハードリンク）でマーカーパスに公開（既存なら EEXIST で失敗＝CAS 相当）、
 * 5) 一時ファイル名を unlink。5 で失敗したら WorktreeMarkerCommittedError を投げる。
 */
export async function createWorktreeSessionMarkerExclusive(
  worktreePath: string,
  sessionId: string,
): Promise<void> {
  assertValidWorktreeSessionMarkerOwner(sessionId);
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  // Staged beside the marker so the publishing link stays on one device, and
  // named for the `.qwen-session.*.tmp` git-exclude rule.
  // マーカーの隣にステージし、公開用のリンクが同一デバイス上に収まるようにする。名前は
  // `.qwen-session.*.tmp` の git-exclude ルールに合わせている。
  const stagedPath = `${markerPath}.${randomBytes(6).toString('hex')}.tmp`;
  const flags =
    nodeFs.constants.O_WRONLY |
    nodeFs.constants.O_CREAT |
    nodeFs.constants.O_EXCL |
    (nodeFs.constants.O_NOFOLLOW ?? 0);
  // `fs.open` with O_EXCL throws before anything is created when a path
  // already exists, so it stays outside the try: only a failure past this
  // point has a file of ours to remove.
  // O_EXCL 付きの `fs.open` はパスが既に存在すると何も作らずに例外を投げるので、try の外に置く:
  // ここより後の失敗だけが、削除すべき自分のファイルを持つ。
  const handle = await fs.open(stagedPath, flags, 0o600);
  // Captured from the opened handle so the cleanup below can verify the path
  // still refers to the file this call created before removing it.
  // 開いたハンドルから取得しておき、下の掃除処理が削除前に「パスがまだこの呼び出しで作ったファイルを
  // 指しているか」を検証できるようにする。
  let stagedDev = 0;
  let stagedIno = 0;
  try {
    const before = await handle.stat();
    stagedDev = before.dev;
    stagedIno = before.ino;
    if (!before.isFile() || before.nlink !== 1 || before.ino === 0) {
      throw new Error('Worktree session marker has an unsafe identity');
    }
    await handle.writeFile(sessionId, 'utf8');
    await handle.sync();
    const [after, pathStats] = await Promise.all([
      handle.stat(),
      fs.lstat(stagedPath),
    ]);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      after.size > WORKTREE_SESSION_MARKER_MAX_BYTES ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      pathStats.dev !== after.dev ||
      pathStats.ino !== after.ino
    ) {
      throw new Error('Worktree session marker identity changed');
    }
    // Publish with a hard link so the marker path first exists once its inode
    // already holds the owner and is fsync'd. Creating the marker path itself
    // with O_EXCL and filling it afterwards leaves a crash window holding a
    // 0-byte marker, which strict reads report as `invalid` — the one state no
    // recovery path repairs. `link` fails EEXIST when the marker path is
    // taken, so it is the same compare-and-swap O_EXCL was: a concurrent
    // create still loses instead of overwriting.
    // ハードリンクで公開することで、マーカーパスが初めて存在する時点で inode には所有者が書かれ fsync 済みになる。
    // マーカーパス自体を O_EXCL で作って後から書き込むと、クラッシュ時に 0 バイトのマーカーが残る隙間ができ、
    // 厳密な読み取りはそれを `invalid` と報告する — どの復旧経路も修復しない唯一の状態。
    // `link` はマーカーパスが使用済みなら EEXIST で失敗するので、O_EXCL と同じ compare-and-swap になり、
    // 並行する作成は上書きせずに負ける。
    await fs.link(stagedPath, markerPath);
  } catch (error) {
    await handle.close().catch(() => {});
    // Remove only the file this call created: on the identity-changed branch
    // the path already refers to someone else's inode, and unlinking it would
    // turn a fail-closed detection into a destructive action against the
    // detected file. Without a captured identity there is nothing to match,
    // so the rare residue is left for operator cleanup instead. This catch is
    // reachable only before the publish, so the marker path is never unlinked.
    // この呼び出しで作ったファイルだけを削除する: 同一性変化の分岐ではパスが既に他者の inode を指しており、
    // それを unlink すると fail-closed の検出を、検出したファイルへの破壊的操作に変えてしまう。
    // 同一性を取得できていなければ照合のしようがないので、まれな残骸は運用者の掃除に任せる。
    // この catch は公開前にしか到達しないので、マーカーパスが unlink されることはない。
    if (stagedIno !== 0) {
      try {
        const current = await fs.lstat(stagedPath);
        if (current.dev === stagedDev && current.ino === stagedIno) {
          await fs.unlink(stagedPath);
        }
      } catch {
        // Path already gone — nothing of ours to remove.
        // パスは既に無い — 削除すべき自分のものは無い。
      }
    }
    throw error;
  }
  // Post-commit tail: the marker already names `sessionId`, so a failure here
  // must propagate with the marker intact rather than trigger cleanup of a
  // valid file. Classified so a caller that compensates on failure cannot read
  // the committed flip as a pre-flip error and dismantle what the marker now
  // names. Dropping the staged name belongs to the commit — until it lands the
  // marker carries nlink 2 and strict reads reject it.
  // コミット後の後処理: マーカーは既に `sessionId` を示しているので、ここでの失敗は有効なファイルの掃除を
  // 引き起こさず、マーカーを残したまま伝播させる。失敗時に補償する呼び出し側が、コミット済みの切り替えを
  // 切り替え前のエラーと誤読して、マーカーが示すものを解体しないよう分類して投げる。
  // ステージ名の削除はコミットの一部 — それが済むまでマーカーは nlink 2 で、厳密な読み取りは拒否する。
  try {
    await fs.unlink(stagedPath);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    throw new WorktreeMarkerCommittedError(sessionId, { cause: error });
  }
  await ensureWorktreeSessionMarkerExcluded(worktreePath);
}

function assertValidWorktreeSessionMarkerOwner(sessionId: string): void {
  if (
    sessionId.length === 0 ||
    Buffer.byteLength(sessionId, 'utf8') > WORKTREE_SESSION_MARKER_MAX_BYTES ||
    sessionId.trim() !== sessionId
  ) {
    throw new Error('Invalid worktree session marker owner');
  }
}

/** Strict daemon-only marker read that never collapses corruption into absence. （破損を「無い」に畳み込まない、daemon 専用の厳密なマーカー読み取り） */
// 【補足】手順: 1) lstat で種別・リンク数・サイズを確認、2) O_NOFOLLOW|O_NONBLOCK で open し inode が同じか確認、
// 3) 上限+1 バイトまで読み、4) 読後に再度 fstat/lstat して途中で差し替えられていないか確認、
// 5) 前後空白なし・非空・上限以内のセッション ID なら valid。ENOENT は最初の lstat で起きたら missing、それより後なら invalid。
export async function readWorktreeSessionMarkerStrict(
  worktreePath: string,
): Promise<StrictWorktreeSessionMarker> {
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  let handle: fs.FileHandle | undefined;
  let observedMarker = false;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    const before = await fs.lstat(markerPath);
    observedMarker = true;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
      return { state: 'invalid', reason: 'unsafe marker file type' };
    }
    if (before.ino === 0 || before.size > WORKTREE_SESSION_MARKER_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe marker size or identity' };
    }
    handle = await fs.open(markerPath, flags);
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      return {
        state: 'invalid',
        reason: 'marker identity changed before read',
      };
    }
    const markerBuffer = Buffer.alloc(WORKTREE_SESSION_MARKER_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < markerBuffer.length) {
      const chunk = await handle.read(
        markerBuffer,
        bytesRead,
        markerBuffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > WORKTREE_SESSION_MARKER_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe marker size or identity' };
    }
    const raw = markerBuffer.subarray(0, bytesRead).toString('utf8');
    const after = await handle.stat();
    const pathStats = await fs.lstat(markerPath);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      after.size !== bytesRead ||
      after.size > WORKTREE_SESSION_MARKER_MAX_BYTES ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      !pathStats.isFile() ||
      pathStats.nlink !== 1 ||
      pathStats.dev !== after.dev ||
      pathStats.ino !== after.ino
    ) {
      return {
        state: 'invalid',
        reason: 'marker identity changed during read',
      };
    }
    const sessionId = raw.trim();
    if (
      sessionId.length === 0 ||
      sessionId !== raw ||
      Buffer.byteLength(sessionId, 'utf8') > WORKTREE_SESSION_MARKER_MAX_BYTES
    ) {
      return { state: 'invalid', reason: 'invalid marker owner' };
    }
    return {
      state: 'valid',
      sessionId,
      uid: process.geteuid === undefined ? null : after.uid,
      dev: after.dev,
      ino: after.ino,
    };
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return observedMarker
        ? { state: 'invalid', reason: 'marker disappeared during read' }
        : { state: 'missing' };
    }
    return {
      state: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Writes the owning session id into the worktree's session marker. （所有セッション ID をワークツリーのセッションマーカーに書き込む） */
// 【補足】分岐: 既に同じ所有者なら exclude ルールだけ確保して終了／別の有効な所有者なら OwnerChangedError／
// マーカーが無ければ新規作成／中身だけ不正（'invalid marker owner'）なら、同一 inode・同一 uid であることを
// 再確認した上で atomicWriteFile により置き換える。それ以外の不正状態は例外。
export async function writeWorktreeSessionMarker(
  worktreePath: string,
  sessionId: string,
): Promise<void> {
  assertValidWorktreeSessionMarkerOwner(sessionId);
  const marker = await readWorktreeSessionMarkerStrict(worktreePath);
  if (marker.state === 'valid' && marker.sessionId === sessionId) {
    await ensureWorktreeSessionMarkerExcluded(worktreePath);
    return;
  }
  if (marker.state === 'valid') {
    throw new WorktreeSessionMarkerOwnerChangedError();
  }
  if (marker.state === 'missing') {
    await createWorktreeSessionMarker(worktreePath, sessionId);
    return;
  }
  if (marker.reason !== 'invalid marker owner') {
    throw new Error(`Worktree marker is invalid: ${marker.reason}`);
  }

  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  const before = await fs.lstat(markerPath);
  const confirmed = await readWorktreeSessionMarkerStrict(worktreePath);
  const confirmedStat = await fs.lstat(markerPath);
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.ino === 0 ||
    before.size > WORKTREE_SESSION_MARKER_MAX_BYTES ||
    confirmed.state !== 'invalid' ||
    confirmed.reason !== 'invalid marker owner' ||
    confirmedStat.dev !== before.dev ||
    confirmedStat.ino !== before.ino
  ) {
    throw new WorktreeSessionMarkerOwnerChangedError();
  }
  const euid = process.geteuid?.();
  if (euid !== undefined && confirmedStat.uid !== euid) {
    throw new Error('Worktree marker is owned by a different uid');
  }
  await atomicWriteFile(markerPath, sessionId, {
    mode: 0o600,
    noFollow: true,
    assertCanCommit: () => {
      const current = readWorktreeSessionMarkerStrictSync(worktreePath);
      const currentStat = nodeFs.lstatSync(markerPath);
      if (
        current.state !== 'invalid' ||
        current.reason !== 'invalid marker owner' ||
        !currentStat.isFile() ||
        currentStat.nlink !== 1 ||
        currentStat.dev !== confirmedStat.dev ||
        currentStat.ino !== confirmedStat.ino ||
        currentStat.uid !== confirmedStat.uid
      ) {
        throw new WorktreeSessionMarkerOwnerChangedError();
      }
    },
  });
  await ensureWorktreeSessionMarkerExcluded(worktreePath);
}

async function readBoundedMarker(
  handle: fs.FileHandle,
): Promise<string | null> {
  // Looped bounded read: POSIX permits short reads on regular files
  // (FUSE/NFS), and a marker larger than the owner bound still reads as
  // *present* — its bounded content can never equal a validated owner id
  // (writers cap owners at WORKTREE_SESSION_MARKER_MAX_BYTES), so it fails
  // closed as a foreign owner instead of collapsing into "no marker" for
  // exit_worktree's removal guard. Only an empty marker reads as absent.
  // 上限付きのループ読み取り: POSIX は通常ファイルでも短い読み取り（short read）を許す（FUSE/NFS）。
  // 所有者の上限を超えるマーカーも「存在する」と読まれる — 上限で切った内容は検証済みの所有者 ID と
  // 一致しえない（書き込み側は WORKTREE_SESSION_MARKER_MAX_BYTES で上限を設ける）ので、exit_worktree の
  // 削除ガードにとって「マーカーなし」に畳まれず、他者の所有として fail-closed になる。
  // 空のマーカーだけが「無い」と読まれる。
  const buffer = Buffer.alloc(WORKTREE_SESSION_MARKER_MAX_BYTES + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const chunk = await handle.read(
      buffer,
      bytesRead,
      buffer.length - bytesRead,
      bytesRead,
    );
    if (chunk.bytesRead === 0) break;
    bytesRead += chunk.bytesRead;
  }
  return buffer.subarray(0, bytesRead).toString('utf8').trim() || null;
}

/** Creates a fresh marker without following or replacing an existing path. （既存パスを辿らず置き換えもせずに新しいマーカーを作成する） */
export async function createWorktreeSessionMarker(
  worktreePath: string,
  sessionId: string,
): Promise<void> {
  await createWorktreeSessionMarkerExclusive(worktreePath, sessionId);
}

/** Replaces a marker only when its current regular-file owner still matches. （現在の通常ファイルの所有者が期待どおりのときだけマーカーを置き換える） */
export async function replaceWorktreeSessionMarker(
  worktreePath: string,
  expectedOwner: string,
  sessionId: string,
): Promise<void> {
  await transferWorktreeSessionMarkerOwner(
    worktreePath,
    expectedOwner,
    sessionId,
  );
}

/**
 * Synchronous twin of {@link readWorktreeSessionMarkerStrict}. Exists for the
 * `atomicWriteFile` assertCanCommit hook, which must re-verify the marker
 * synchronously in the same tick as the rename commit.
 *
 * 日本語
 * {@link readWorktreeSessionMarkerStrict} の同期版。`atomicWriteFile` の assertCanCommit フックのために存在する。
 * このフックは rename によるコミットと同じティック（イベントループの同じ周回）で同期的にマーカーを再検証する必要がある。
 * 【補足】await を挟むと他の非同期処理が割り込めるため、検証とコミットの間の隙間をなくす目的で同期 API を使う。
 */
export function readWorktreeSessionMarkerStrictSync(
  worktreePath: string,
): StrictWorktreeSessionMarker {
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  let fd: number | undefined;
  let observedMarker = false;
  try {
    const flags =
      nodeFs.constants.O_RDONLY |
      (nodeFs.constants.O_NOFOLLOW ?? 0) |
      (nodeFs.constants.O_NONBLOCK ?? 0);
    const before = nodeFs.lstatSync(markerPath);
    observedMarker = true;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
      return { state: 'invalid', reason: 'unsafe marker file type' };
    }
    if (before.ino === 0 || before.size > WORKTREE_SESSION_MARKER_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe marker size or identity' };
    }
    fd = nodeFs.openSync(markerPath, flags);
    const opened = nodeFs.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      return {
        state: 'invalid',
        reason: 'marker identity changed before read',
      };
    }
    const markerBuffer = Buffer.alloc(WORKTREE_SESSION_MARKER_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < markerBuffer.length) {
      const chunk = nodeFs.readSync(
        fd,
        markerBuffer,
        bytesRead,
        markerBuffer.length - bytesRead,
        bytesRead,
      );
      if (chunk === 0) break;
      bytesRead += chunk;
    }
    if (bytesRead > WORKTREE_SESSION_MARKER_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe marker size or identity' };
    }
    const raw = markerBuffer.subarray(0, bytesRead).toString('utf8');
    const after = nodeFs.fstatSync(fd);
    const pathStats = nodeFs.lstatSync(markerPath);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      after.size !== bytesRead ||
      after.size > WORKTREE_SESSION_MARKER_MAX_BYTES ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      !pathStats.isFile() ||
      pathStats.nlink !== 1 ||
      pathStats.dev !== after.dev ||
      pathStats.ino !== after.ino
    ) {
      return {
        state: 'invalid',
        reason: 'marker identity changed during read',
      };
    }
    const sessionId = raw.trim();
    if (
      sessionId.length === 0 ||
      sessionId !== raw ||
      Buffer.byteLength(sessionId, 'utf8') > WORKTREE_SESSION_MARKER_MAX_BYTES
    ) {
      return { state: 'invalid', reason: 'invalid marker owner' };
    }
    return {
      state: 'valid',
      sessionId,
      uid: process.geteuid === undefined ? null : after.uid,
      dev: after.dev,
      ino: after.ino,
    };
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return observedMarker
        ? { state: 'invalid', reason: 'marker disappeared during read' }
        : { state: 'missing' };
    }
    return {
      state: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        nodeFs.closeSync(fd);
      } catch {
        // Best-effort close; the read result above stands.
        // ベストエフォートのクローズ。上の読み取り結果は有効なまま。
      }
    }
  }
}

/**
 * Transfer the worktree marker's ownership to a replacement session.
 *
 * `expectedOwner` is the session id the opening strict read must find, or
 * `null` for the missing-marker hatch (caller already proved the sidecar
 * valid; the marker is re-created by linking a fully staged file into the
 * path, which fails when a concurrently created marker already occupies it
 * instead of overwriting it).
 *
 * An owned marker is rewritten through `atomicWriteFile` (sibling temp +
 * fsync + rename) with an `assertCanCommit` hook that re-reads the marker
 * synchronously and compares owner, dev/ino, and uid against the opening
 * read — a marker swapped between the read and the commit aborts the write.
 * Where uid identity is available, a foreign-owned marker is refused outright
 * rather than rewritten through the ownership-preserving in-place path.
 *
 * The missing-marker hatch delegates to
 * {@link createWorktreeSessionMarkerExclusive}, so a failure after that
 * create committed surfaces as {@link WorktreeMarkerCommittedError}: the
 * marker already names `newOwner` and must not be compensated backwards.
 *
 * 日本語
 * ワークツリーのマーカーの所有権を、後継のセッションに移転する。
 *
 * `expectedOwner` は最初の厳密読み取りで見つかるべきセッション ID。マーカーが無い場合の抜け道
 * （missing-marker hatch）では `null`（呼び出し側がサイドカーの正当性を既に証明済み。マーカーは
 * 完全にステージしたファイルをパスにリンクして再作成され、並行して作られたマーカーが既にあれば
 * 上書きせず失敗する）。
 *
 * 所有済みのマーカーは `atomicWriteFile`（兄弟一時ファイル + fsync + rename）で書き換えられ、
 * `assertCanCommit` フックがマーカーを同期的に読み直して所有者・dev/ino・uid を最初の読み取りと比較する —
 * 読み取りとコミットの間にマーカーが差し替えられていれば書き込みを中止する。uid が取得できる環境では、
 * 他ユーザー所有のマーカーは所有者を保つその場書き換えを使わずに即座に拒否する。
 *
 * マーカーが無い場合の抜け道は {@link createWorktreeSessionMarkerExclusive} に委譲するので、その作成が
 * コミットされた後の失敗は {@link WorktreeMarkerCommittedError} として現れる: マーカーは既に `newOwner` を
 * 示しており、逆向きに補償してはならない。
 */
export async function transferWorktreeSessionMarkerOwner(
  worktreePath: string,
  expectedOwner: string | null,
  newOwner: string,
): Promise<void> {
  assertValidWorktreeSessionMarkerOwner(newOwner);
  if (expectedOwner !== null) {
    assertValidWorktreeSessionMarkerOwner(expectedOwner);
    if (expectedOwner === newOwner) {
      throw new Error('Worktree marker transfer needs a distinct new owner');
    }
  }
  const opening = await readWorktreeSessionMarkerStrict(worktreePath);
  if (opening.state === 'invalid') {
    throw new Error(`Worktree marker is invalid: ${opening.reason}`);
  }
  if (opening.state === 'missing') {
    if (expectedOwner !== null) {
      throw new WorktreeSessionMarkerOwnerChangedError();
    }
    await createWorktreeSessionMarkerExclusive(worktreePath, newOwner);
    return;
  }
  if (opening.sessionId !== expectedOwner) {
    throw new WorktreeSessionMarkerOwnerChangedError();
  }
  const euid = process.geteuid?.();
  if (euid !== undefined && opening.uid !== null && opening.uid !== euid) {
    throw new Error('Worktree marker is owned by a different uid');
  }
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  await atomicWriteFile(markerPath, newOwner, {
    mode: 0o600,
    noFollow: true,
    assertCanCommit: () => {
      const current = readWorktreeSessionMarkerStrictSync(worktreePath);
      if (
        current.state !== 'valid' ||
        current.sessionId !== opening.sessionId ||
        current.dev !== opening.dev ||
        current.ino !== opening.ino ||
        current.uid !== opening.uid
      ) {
        throw new WorktreeSessionMarkerOwnerChangedError();
      }
    },
  });
  await ensureWorktreeSessionMarkerExcluded(worktreePath);
}

/**
 * Three-way outcome of the lenient marker read. Guards that DELETE on
 * absence (exit_worktree) must distinguish "no marker" from "present but
 * not read conclusively" (the inode changed mid-read, or the read failed):
 * collapsing the latter into absence would turn a detected ownership swap
 * into "no marker — allow removal". Callers that only badge or compare
 * owners keep using {@link readWorktreeSessionMarker}, which maps both
 * non-owned states to `null`.
 *
 * 日本語
 * 寛容な（lenient）マーカー読み取りの 3 通りの結果。「無ければ削除する」ガード（exit_worktree）は、
 * 「マーカーなし」と「存在するが確定的に読めなかった」（読み取り中に inode が変わった、または読み取り失敗）を
 * 区別しなければならない: 後者を「無い」に畳むと、検出した所有権の差し替えが「マーカーなし — 削除を許可」に
 * なってしまう。所有者をバッジ表示したり比較したりするだけの呼び出し側は、所有以外の 2 状態を `null` に
 * 対応付ける {@link readWorktreeSessionMarker} を使い続ける。
 */
export type WorktreeSessionMarkerOutcome =
  | { state: 'missing' }
  | { state: 'owned'; sessionId: string }
  | { state: 'inconclusive' };

/**
 * Lenient marker read reporting the full three-way outcome. See
 * {@link readWorktreeSessionMarker} for the collapsing variant.
 *
 * 日本語
 * 3 通りの結果すべてを報告する寛容なマーカー読み取り。結果を畳み込む版は {@link readWorktreeSessionMarker} を参照。
 * 【補足】呼び出し元: packages/core/src/tools/exit-worktree.ts の削除ガード。
 */
export async function readWorktreeSessionMarkerOutcome(
  worktreePath: string,
): Promise<WorktreeSessionMarkerOutcome> {
  const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
  let handle: fs.FileHandle | undefined;
  try {
    // Deliberately no nlink check (unlike the strict reader):
    // createWorktreeSessionMarkerExclusive publishes by linking the staged
    // sibling onto the marker path and only then unlinking the sibling, so
    // the marker sits at nlink 2 inside every publish window and permanently
    // after a crash — with complete, fsync'd content. exit_worktree treats a
    // missing marker as "no owner; allow removal", so that residue must
    // still read as owned. Reading through a hard link is harmless; writing
    // through one is not, and the strict readers gating writes keep the
    // nlink rejection.
    // 厳密版と違い、意図的に nlink 検査をしない: createWorktreeSessionMarkerExclusive はステージした
    // 兄弟ファイルをマーカーパスにリンクしてから兄弟を unlink して公開するので、公開の隙間では毎回、
    // クラッシュ後は恒久的に、マーカーは nlink 2 になる — 内容は完全で fsync 済み。exit_worktree は
    // マーカーが無いと「所有者なし。削除を許可」とみなすので、その残骸はやはり所有済みと読まれなければならない。
    // ハードリンク越しの読み取りは無害だが書き込みはそうではなく、書き込みを守る厳密な読み取り側は nlink の拒否を維持する。
    const pathStat = await fs.lstat(markerPath);
    if (!pathStat.isFile()) return { state: 'inconclusive' };
    handle = await fs.open(
      markerPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino
    ) {
      return { state: 'inconclusive' };
    }
    const raw = await readBoundedMarker(handle);
    const finalStat = await fs.lstat(markerPath);
    if (
      !finalStat.isFile() ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      return { state: 'inconclusive' };
    }
    return raw === null
      ? { state: 'missing' }
      : { state: 'owned', sessionId: raw };
  } catch (error) {
    // Distinguish "marker missing" (legitimate — worktree predates the
    // session-ownership guard) from "marker unreadable" (disk error,
    // permission, corrupt NFS). The unreadable case logs so an operator
    // chasing a "wrong session bypassed the ownership guard" report has a
    // breadcrumb, and reports inconclusive so deleting guards fail closed.
    // 「マーカーなし」（正当 — ワークツリーがセッション所有ガード導入前のもの）と「マーカーが読めない」
    // （ディスクエラー、権限、壊れた NFS）を区別する。読めない場合はログを残し、「別セッションが所有ガードを
    // すり抜けた」という報告を追う運用者の手がかりにする。そして inconclusive を返し、削除ガードを fail-closed にする。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(
        `readWorktreeSessionMarker: cannot read ${markerPath}: ${error}`,
      );
      return { state: 'inconclusive' };
    }
    return { state: 'missing' };
  } finally {
    await handle?.close();
  }
}

/**
 * Reads the owning session id stored at worktree provisioning time.
 * Returns `null` when the marker is missing, empty, or cannot be read
 * conclusively — callers decide whether to treat that as "owner unknown,
 * refuse" or "owner unknown, allow with explicit override". Guards that
 * delete on `null` must use {@link readWorktreeSessionMarkerOutcome}
 * instead so a mid-read identity change fails closed.
 *
 * 日本語
 * ワークツリー作成時に保存した所有セッション ID を読む。マーカーが無い・空・確定的に読めない場合は
 * `null` を返す — それを「所有者不明なので拒否」とするか「所有者不明だが明示的な上書き指定で許可」とするかは
 * 呼び出し側が決める。`null` で削除するガードは、読み取り中の同一性変化で fail-closed になるよう
 * 代わりに {@link readWorktreeSessionMarkerOutcome} を使わなければならない。
 */
export async function readWorktreeSessionMarker(
  worktreePath: string,
): Promise<string | null> {
  const outcome = await readWorktreeSessionMarkerOutcome(worktreePath);
  return outcome.state === 'owned' ? outcome.sessionId : null;
}

/**
 * Commit message used for the baseline snapshot in worktrees.
 * After overlaying the user's dirty state (tracked changes + untracked files),
 * a commit with this message is created so that later diffs only capture the
 * agent's changes — not the pre-existing local edits.
 *
 * 日本語
 * ワークツリー内のベースラインスナップショットに使うコミットメッセージ。
 * ユーザーのダーティな状態（追跡ファイルの変更 + 未追跡ファイル）を重ねた後、このメッセージでコミットを作り、
 * 以降の diff がエージェントの変更だけを捉え、元からあったローカル編集を含まないようにする。
 */
export const BASELINE_COMMIT_MESSAGE = 'baseline (dirty state overlay)';

/**
 * Default directory and branch-prefix name used for worktrees.
 * Changing this value affects the on-disk layout (`~/.qwen/<WORKTREES_DIR>/`)
 * **and** the default git branch prefix (`<WORKTREES_DIR>/<sessionId>/…`).
 *
 * 日本語
 * ワークツリーに使う既定のディレクトリ名兼ブランチ接頭辞。この値を変えると、ディスク上の配置
 * （`~/.qwen/<WORKTREES_DIR>/`）**と**既定の git ブランチ接頭辞（`<WORKTREES_DIR>/<sessionId>/…`）の両方に影響する。
 */
export const WORKTREES_DIR = 'worktrees';

// ──────────────────────────────────────────────────────────────────────
// Ephemeral agent-worktree slug format. Shared between the producer
// (`AgentTool isolation: 'worktree'`), the consumer
// (`cleanupStaleAgentWorktrees`) and the validator
// (`validateUserWorktreeSlug` reserves the prefix). Changing any of
// these constants must be done in one place so a regex / generator
// mismatch can never silently leak or destroy work.
// ──────────────────────────────────────────────────────────────────────
// 日本語
// 一時的なエージェント用ワークツリーのスラッグ形式。生成側（`AgentTool isolation: 'worktree'`）、
// 消費側（`cleanupStaleAgentWorktrees`）、検証側（`validateUserWorktreeSlug` がこの接頭辞を予約）で共有する。
// これらの定数の変更は 1 か所で行い、正規表現と生成器の不一致によって作業が黙って漏れたり
// 破壊されたりすることが決してないようにする。

/** Slug prefix used for worktrees created by `AgentTool isolation:'worktree'`. （`AgentTool isolation:'worktree'` で作るワークツリーのスラッグ接頭辞） */
export const AGENT_WORKTREE_PREFIX = 'agent';

/** Number of random hex characters appended after the prefix. （接頭辞の後に付けるランダムな 16 進文字の数） */
export const AGENT_WORKTREE_HEX_LENGTH = 7;

/** Regex that matches the exact ephemeral-agent slug shape. （一時エージェント用スラッグの形に厳密に一致する正規表現。例: agent-1a2b3c4） */
export const AGENT_WORKTREE_SLUG_PATTERN = new RegExp(
  `^${AGENT_WORKTREE_PREFIX}-[0-9a-f]{${AGENT_WORKTREE_HEX_LENGTH}}$`,
);

/**
 * Generates a fresh ephemeral-agent slug. Centralised so the format
 * stays in lock-step with {@link AGENT_WORKTREE_SLUG_PATTERN}.
 *
 * 日本語
 * 新しい一時エージェント用スラッグを生成する。形式が {@link AGENT_WORKTREE_SLUG_PATTERN} と
 * 常に一致し続けるよう 1 か所にまとめている。
 */
export function generateAgentWorktreeSlug(): string {
  const hex = randomBytes(Math.ceil(AGENT_WORKTREE_HEX_LENGTH / 2))
    .toString('hex')
    .slice(0, AGENT_WORKTREE_HEX_LENGTH);
  return `${AGENT_WORKTREE_PREFIX}-${hex}`;
}

/**
 * Attribute lines a `git worktree list --porcelain` record can carry after
 * its `worktree <path>` line. Anything else on those lines means the path
 * above contained a newline and the entry was truncated.
 *
 * 日本語
 * `git worktree list --porcelain` のレコードで、`worktree <path>` 行の後に続きうる属性行かどうか。
 * それ以外の内容がその位置にあるなら、上のパスが改行を含んでいてエントリが途中で切れたことを意味する。
 */
function isWorktreeListPorcelainAttribute(line: string): boolean {
  return (
    line === 'bare' ||
    line === 'detached' ||
    line === 'locked' ||
    line === 'prunable' ||
    line.startsWith('HEAD ') ||
    line.startsWith('branch ') ||
    line.startsWith('locked ') ||
    line.startsWith('prunable ')
  );
}

// 【補足】1 つのワークツリーの情報。listWorktrees() や createWorktree() の戻り値で使われる。
export interface WorktreeInfo {
  /** Unique identifier for this worktree （このワークツリーの一意な識別子） */
  id: string;
  /** Display name (e.g., model name) （表示名。例: モデル名） */
  name: string;
  /** Absolute path to the worktree directory （ワークツリーディレクトリの絶対パス） */
  path: string;
  /** Git branch name for this worktree （このワークツリーの Git ブランチ名） */
  branch: string;
  /** Whether the worktree is currently active （ワークツリーが現在アクティブか） */
  isActive: boolean;
  /** Creation timestamp （作成時刻のタイムスタンプ） */
  createdAt: number;
}

// 【補足】setupWorktrees() に渡すセッション単位の設定。packages/core/src/agents/arena/ArenaManager.ts の
// setupWorktrees() が、Arena で複数モデル分のワークツリーをまとめて作るときに組み立てる。
export interface WorktreeSetupConfig {
  /** Session identifier （セッション識別子） */
  sessionId: string;
  /** Source repository path (project root) （元リポジトリのパス（プロジェクトルート）） */
  sourceRepoPath: string;
  /** Names/identifiers for each worktree to create （作成する各ワークツリーの名前/識別子） */
  worktreeNames: string[];
  /** Base branch to create worktrees from (defaults to current branch) （ワークツリー作成の基点ブランチ。既定は現在のブランチ） */
  baseBranch?: string;
  /** Extra metadata to persist alongside the session config （セッション設定と一緒に永続化する追加メタデータ） */
  metadata?: Record<string, unknown>;
}

export interface CreateWorktreeResult {
  success: boolean;
  worktree?: WorktreeInfo;
  error?: string;
  /**
   * Machine-readable refusal code for a failed creation, when the cause is
   * a state the caller can surface distinctly (e.g.
   * `worktree_merge_in_progress` for an unmerged index). Absent for generic
   * failures, which callers map to a server fault.
   *
   * 日本語
   * 作成失敗時の機械可読な拒否コード。原因が呼び出し側で区別して表示できる状態のときに設定される
   * （例: 未マージの index に対する `worktree_merge_in_progress`）。一般的な失敗では設定されず、
   * 呼び出し側はそれをサーバー障害として扱う。
   */
  code?: string;
  /**
   * Repo-relative paths the dirty carry applied (tracked + untracked),
   * present when carryDirtyState was requested. A prepared-worktree
   * rollback exempts exactly these from its cleanliness gate.
   *
   * 日本語
   * 持ち越しで適用したリポジトリ相対パス（追跡 + 未追跡）。carryDirtyState を要求した場合に設定される。
   * 準備済みワークツリーのロールバックは、清浄性判定からちょうどこれらのパスを免除する。
   */
  carriedPaths?: string[];
  /**
   * The same overlay with carry-time content identities, for the
   * managed-session sidecar. The orphan reaper's gate waives a carried path
   * only while its current state still matches its identity, so a session
   * that stages, deletes, or further edits a carried file is snapshotted
   * rather than deleted (R9-6). Absent when the carry applied nothing or its
   * identities could not be computed — the gate then treats the overlay as
   * work, the conservative direction.
   *
   * 日本語
   * 同じオーバーレイに持ち越し時点の内容の同一性を付けたもの（管理セッションのサイドカー用）。
   * 孤児 reaper の判定は、持ち越しパスの現在の状態が同一性と一致する間だけそれを免除するので、
   * 持ち越したファイルをステージ・削除・追加編集したセッションは削除されずスナップショットされる。
   * 持ち越しで何も適用されなかったか同一性を計算できなかった場合は設定されず、そのとき判定は
   * オーバーレイを作業とみなす（保守的な方向）。
   */
  carriedEntries?: CarriedEntry[];
}

export interface WorktreeSetupResult {
  success: boolean;
  sessionId: string;
  worktrees: WorktreeInfo[];
  worktreesByName: Record<string, WorktreeInfo>;
  errors: Array<{ name: string; error: string }>;
}

/**
 * Minimal session config file written to disk.
 * Callers can extend via the `metadata` field in WorktreeSetupConfig.
 *
 * 日本語
 * ディスクに書き出す最小限のセッション設定ファイル。
 * 呼び出し側は WorktreeSetupConfig の `metadata` フィールドで拡張できる。
 * 【補足】`[key: string]: unknown` はインデックスシグネチャで、任意のキーを追加で持てることを表す。
 */
interface SessionConfigFile {
  sessionId: string;
  sourceRepoPath: string;
  worktreeNames: string[];
  baseBranch?: string;
  createdAt: number;
  [key: string]: unknown;
}

export interface GitWorktreeServiceOptions {
  /** Repository-relative root for user/session worktrees (default: '.qwen/worktrees'). （ユーザー/セッション用ワークツリーのリポジトリ相対ルート。既定: '.qwen/worktrees'） */
  worktreeRoot?: string;
}

/**
 * Service for managing git worktrees.
 *
 * Git worktrees allow multiple working directories to share a single repository,
 * enabling isolated environments without copying the entire repo.
 *
 * 日本語
 * Git ワークツリーを管理するサービス。
 *
 * Git ワークツリーは複数の作業ディレクトリが 1 つのリポジトリを共有できる仕組みで、
 * リポジトリ全体をコピーせずに隔離された環境を作れる。
 *
 * 【補足】インスタンスは元リポジトリのパス（sourceRepoPath）ごとに作る。simple-git は遅延ロード
 * （getGit() で初回のみ読み込み）される。コンストラクタの第 2 引数は後方互換のため
 * 「文字列 = セッション用ベースディレクトリ」と「オプションオブジェクト」の両方を受け付けるユニオン型。
 */
export class GitWorktreeService {
  private sourceRepoPath: string;
  private gitPromise: Promise<SimpleGit> | undefined;
  private readonly customBaseDir?: string;
  private readonly userWorktreeRoot: ParsedWorktreeRoot;

  constructor(
    sourceRepoPath: string,
    optionsOrCustomBaseDir?: string | GitWorktreeServiceOptions,
  ) {
    this.sourceRepoPath = path.resolve(sourceRepoPath);
    if (typeof optionsOrCustomBaseDir === 'string') {
      this.customBaseDir = optionsOrCustomBaseDir;
      this.userWorktreeRoot = parseWorktreeRoot(undefined);
    } else {
      this.userWorktreeRoot = parseWorktreeRoot(
        optionsOrCustomBaseDir?.worktreeRoot,
      );
    }
  }

  // 【補足】simple-git を初回呼び出し時にだけ読み込み、Promise をキャッシュする（遅延初期化）。
  // `??=` は左辺が null/undefined のときだけ代入する演算子。gitEnv() で危険な環境変数を除いた env を渡す。
  private getGit(): Promise<SimpleGit> {
    this.gitPromise ??= loadSimpleGit().then(({ simpleGit }) =>
      simpleGit(this.sourceRepoPath).env(gitEnv()),
    );
    return this.gitPromise;
  }

  /**
   * Gets the directory where worktrees are stored.
   * （ワークツリーを保存するディレクトリを取得する。既定は ~/.qwen/worktrees）
   * @param customDir - Optional custom base directory override （任意: ベースディレクトリの上書き）
   */
  static getBaseDir(customDir?: string): string {
    if (customDir) {
      return path.resolve(customDir);
    }
    return path.join(Storage.getGlobalQwenDir(), WORKTREES_DIR);
  }

  /**
   * Gets the directory for a specific session.
   * （特定セッション用のディレクトリを取得する）
   * @param customBaseDir - Optional custom base directory override （任意: ベースディレクトリの上書き）
   */
  static getSessionDir(sessionId: string, customBaseDir?: string): string {
    return path.join(GitWorktreeService.getBaseDir(customBaseDir), sessionId);
  }

  /**
   * Gets the worktrees directory for a specific session.
   * （特定セッションのワークツリー格納ディレクトリを取得する）
   * @param customBaseDir - Optional custom base directory override （任意: ベースディレクトリの上書き）
   */
  static getWorktreesDir(sessionId: string, customBaseDir?: string): string {
    return path.join(
      GitWorktreeService.getSessionDir(sessionId, customBaseDir),
      WORKTREES_DIR,
    );
  }

  /**
   * Instance-level base dir, using the custom dir if provided at construction.
   * （インスタンス単位のベースディレクトリ。コンストラクタでカスタムディレクトリが渡されていればそれを使う）
   */
  getBaseDirForInstance(): string {
    return GitWorktreeService.getBaseDir(this.customBaseDir);
  }

  /**
   * Checks if git is available on the system.
   * （システムで git が利用可能かを確認する）
   */
  async checkGitAvailable(): Promise<{ available: boolean; error?: string }> {
    const { available } = isCommandAvailable('git');
    if (!available) {
      return {
        available: false,
        error: 'Git is not installed. Please install Git.',
      };
    }
    return { available: true };
  }

  /**
   * Resolves the absolute path of the enclosing git repository's top
   * directory. Used by callers that need to anchor general-purpose
   * worktrees at the *repo* root rather than the cwd they were invoked
   * from — otherwise running `qwen` from a monorepo subdirectory would
   * scatter `.qwen/worktrees/` under each subdirectory instead of
   * gathering them under the repo root.
   *
   * Returns the canonical top-level path on success, or `null` when the
   * cwd is not inside a git repo (caller should error).
   *
   * 日本語
   * 外側の git リポジトリのトップディレクトリの絶対パスを解決する。汎用ワークツリーを、呼び出された cwd ではなく
   * *リポジトリ*のルートに固定したい呼び出し側が使う — そうしないとモノレポのサブディレクトリから `qwen` を
   * 実行したとき、`.qwen/worktrees/` がリポジトリルートにまとまらず各サブディレクトリに散らばってしまう。
   *
   * 成功時は正規のトップレベルパスを、cwd が git リポジトリ内でなければ `null` を返す（呼び出し側がエラーにする）。
   */
  async getRepoTopLevel(): Promise<string | null> {
    try {
      // `raw` rather than `revparse`: the latter trims the output, silently
      // mutating a path that legitimately carries leading/trailing whitespace
      // into a different anchor. Strip only the LF terminator — git's stdout
      // is LF-terminated on every platform, so a trailing CR is path data,
      // not part of the terminator.
      // `revparse` ではなく `raw` を使う: 前者は出力を trim するので、先頭/末尾に正当な空白を含むパスを
      // 黙って別の基点に変えてしまう。LF の終端だけを取り除く — git の stdout はどのプラットフォームでも
      // LF 終端なので、末尾の CR は終端の一部ではなくパスのデータ。
      const out = await (
        await this.getGit()
      ).raw(['rev-parse', '--show-toplevel']);
      const top = out.replace(/\n$/, '');
      return top.length > 0 ? top : null;
    } catch (error) {
      // Caller falls back to its cwd via `?? cwd`. Log so a corrupt
      // repo / permission failure leaves a trail — otherwise the
      // worktree creator and startup sweep can disagree silently about
      // where worktrees live, and the sweep would never find them.
      // 呼び出し側は `?? cwd` で自分の cwd にフォールバックする。壊れたリポジトリや権限エラーの痕跡を残すため
      // ログを出す — そうしないとワークツリー作成側と起動時の掃除処理がワークツリーの場所について黙って食い違い、
      // 掃除処理がそれらを決して見つけられなくなる。
      debugLogger.warn(
        `getRepoTopLevel failed at ${this.sourceRepoPath}: ${error}`,
      );
      return null;
    }
  }

  /**
   * Returns the repository's primary working tree path, or `null` when it
   * cannot be determined. Unlike `getRepoTopLevel()` — which answers
   * "which worktree is this cwd in" and so names a linked worktree's OWN
   * root when run inside one — this always resolves the MAIN tree:
   * `git worktree list --porcelain` lists the primary working tree first
   * regardless of where in the repository it runs. Callers anchoring a
   * check at the repository itself (not the current worktree) use this.
   *
   * The porcelain format is newline-delimited, so a main-tree path that
   * itself contains a newline splits across lines and the first entry
   * truncates. The remainder then appears where a record attribute belongs
   * — it is not one, which detects most truncations. Not all: a remainder
   * that is itself attribute-shaped (`detached`, `HEAD …`, …) — or a path
   * ending right at a newline, whose blank remainder ends the record — still
   * parses. The parsed anchor is therefore round-trip-validated below:
   * `rev-parse --git-common-dir` run AT the anchor must agree with this
   * repository's own common dir, otherwise this method returns `null` and
   * callers fall back to `getRepoTopLevel()`, whose single-value
   * `--show-toplevel` answer keeps interior newlines intact. (`--porcelain
   * -z` would be immune but needs Git >= 2.36.) A truncated anchor is not
   * merely wrong: it can resolve inside a DIFFERENT repository whose
   * worktree registry the caller's gate would then consult.
   *
   * 日本語
   * リポジトリの主作業ツリー（primary working tree）のパスを返す。決定できなければ `null`。
   * 「この cwd はどのワークツリーにいるか」に答える `getRepoTopLevel()`（リンクされたワークツリー内で
   * 実行すればそのワークツリー自身のルートを返す）と違い、こちらは常に MAIN ツリーを解決する:
   * `git worktree list --porcelain` はリポジトリ内のどこで実行しても主作業ツリーを最初に列挙するため。
   * （現在のワークツリーではなく）リポジトリ自体に検査を固定する呼び出し側がこれを使う。
   *
   * porcelain 形式は改行区切りなので、改行を含むメインツリーのパスは行をまたいで分割され、最初のエントリが
   * 途中で切れる。残りはレコード属性の位置に現れるが属性ではないので、多くの切断は検出できる。
   * すべてではない: 残り自体が属性の形（`detached`, `HEAD …` 等）だったり、パスがちょうど改行で終わって
   * 空の残りがレコードを終わらせたりすると、そのままパースされてしまう。そこで解析した基点を下で往復検証する:
   * 基点で実行した `rev-parse --git-common-dir` がこのリポジトリ自身の common dir と一致しなければ `null` を返し、
   * 呼び出し側は `getRepoTopLevel()` にフォールバックする（その単一値の `--show-toplevel` の答えは内部の改行を保つ）。
   * （`--porcelain -z` なら影響を受けないが Git >= 2.36 が必要。）切れた基点は単に誤りなだけでなく、
   * 「別の」リポジトリ内に解決され、呼び出し側の判定がそのリポジトリのワークツリー登録を参照してしまうおそれがある。
   */
  async getMainWorktreePath(): Promise<string | null> {
    try {
      const out = await (
        await this.getGit()
      ).raw(['worktree', 'list', '--porcelain']);
      const lines = out.split('\n');
      // git preserves a path's leading/trailing whitespace verbatim, and a
      // trim would silently mutate it into a different, wrong anchor. A
      // trailing CR is path data, not a terminator: git's stdout is
      // LF-terminated on every platform.
      // git はパスの先頭/末尾の空白をそのまま保持し、trim するとそれを黙って別の誤った基点に変えてしまう。
      // 末尾の CR は終端ではなくパスのデータ: git の stdout はどのプラットフォームでも LF 終端。
      const firstLine = lines[0] ?? '';
      if (!firstLine.startsWith('worktree ')) return null;
      for (const line of lines.slice(1)) {
        const attr = line.trim();
        if (attr === '') break; // blank line ends the first record （空行で最初のレコードが終わる）
        if (!isWorktreeListPorcelainAttribute(attr)) return null;
      }
      const mainPath = firstLine.slice('worktree '.length);
      if (mainPath.length === 0) return null;
      // Round-trip validation (see the doc block): `--git-common-dir` answers
      // `.git` (relative) from a main tree and an absolute path from a linked
      // worktree, so resolve both sides. realpath both so a symlinked
      // ancestor on either side (macOS /tmp -> /private/tmp) cannot
      // manufacture a mismatch. A probe failure at the anchor fails closed.
      // 往復検証（上の doc ブロック参照）: `--git-common-dir` はメインツリーからは `.git`（相対）、
      // リンクされたワークツリーからは絶対パスを返すので、両側を resolve する。さらに両側を realpath し、
      // どちらかの祖先がシンボリックリンク（macOS の /tmp -> /private/tmp）でも不一致が作られないようにする。
      // 基点でのプローブ失敗は fail-closed（null を返す）。
      const realpathOr = async (p: string): Promise<string> => {
        try {
          return await fs.realpath(p);
        } catch {
          return p;
        }
      };
      const { simpleGit } = await loadSimpleGit();
      const [ourRaw, anchorRaw] = await Promise.all([
        (await this.getGit()).raw(['rev-parse', '--git-common-dir']),
        simpleGit(mainPath).raw(['rev-parse', '--git-common-dir']),
      ]);
      const ourCommonDir = await realpathOr(
        path.resolve(this.sourceRepoPath, ourRaw.trim()),
      );
      const anchorCommonDir = await realpathOr(
        path.resolve(mainPath, anchorRaw.trim()),
      );
      return ourCommonDir === anchorCommonDir ? mainPath : null;
    } catch (error) {
      debugLogger.warn(
        `getMainWorktreePath failed at ${this.sourceRepoPath}: ${error}`,
      );
      return null;
    }
  }

  /**
   * Checks if the source path is a git repository.
   * （元パスが git リポジトリかどうかを確認する。ルートでなくてもリポジトリ内なら true）
   */
  async isGitRepository(): Promise<boolean> {
    try {
      const [git, { CheckRepoActions }] = await Promise.all([
        this.getGit(),
        loadSimpleGit(),
      ]);
      try {
        const isRoot = await git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
        if (isRoot) {
          return true;
        }
      } catch {
        // IS_REPO_ROOT check failed — fall through to the general check
        // IS_REPO_ROOT の確認が失敗 — 一般的な確認へ進む
      }
      // Not the root (or root check threw) — check if we're inside a git repo
      // ルートではない（またはルート確認で例外）— git リポジトリの内部にいるかを確認する
      try {
        return await git.checkIsRepo();
      } catch {
        return false;
      }
    } catch {
      return false;
    }
  }

  /**
   * Initializes the source directory as a git repository.
   * Returns true if initialization was performed, false if already a repo.
   * （元ディレクトリを git リポジトリとして初期化する。初期化した場合は initialized: true、既にリポジトリなら false）
   */
  async initializeRepository(): Promise<{
    initialized: boolean;
    error?: string;
  }> {
    const isRepo = await this.isGitRepository();
    if (isRepo) {
      return { initialized: false };
    }

    try {
      const git = await this.getGit();
      await initRepositoryWithMainBranch(git);

      // Create initial commit so we can create worktrees
      // ワークツリーを作れるよう初回コミットを作る（コミットが無いと worktree add の基点が無い）
      await git.add('.');
      await git.commit('Initial commit', {
        '--allow-empty': null,
      });

      return { initialized: true };
    } catch (error) {
      return {
        initialized: false,
        error: `Failed to initialize git repository: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Gets the current branch name.
   * （現在のブランチ名を取得する）
   */
  async getCurrentBranch(): Promise<string> {
    const branch = await (
      await this.getGit()
    ).revparse(['--abbrev-ref', 'HEAD']);
    return branch.trim();
  }

  /**
   * Gets the current commit hash.
   * （現在のコミットハッシュを取得する）
   */
  async getCurrentCommitHash(): Promise<string> {
    const hash = await (await this.getGit()).revparse(['HEAD']);
    return hash.trim();
  }

  /**
   * Resolves a git ref name to a 40-char commit SHA. Returns `null` when
   * the ref is unknown / unborn / not a commit.
   *
   * Used by Phase D-3 to lock in `FETCH_HEAD` immediately after
   * `fetchPullRequestRef` succeeds, so the SHA passed to
   * `git worktree add` is immutable against a concurrent `git fetch` from
   * another process sharing the same repo, AND so `WorktreeExitDialog`'s
   * `rev-list <originalHeadCommit>..HEAD` counts only THIS session's new
   * work rather than every commit in the fetched PR.
   *
   * 日本語
   * git の ref 名を 40 文字のコミット SHA に解決する。ref が未知・未生成（unborn）・コミットでない場合は `null`。
   *
   * Phase D-3 で、`fetchPullRequestRef` が成功した直後に `FETCH_HEAD` を固定するために使う。これにより
   * `git worktree add` に渡す SHA は同じリポジトリを共有する別プロセスの並行 `git fetch` に対して不変になり、
   * かつ `WorktreeExitDialog` の `rev-list <originalHeadCommit>..HEAD` が、取得した PR の全コミットではなく
   * このセッションの新しい作業だけを数えるようになる。
   */
  async resolveRef(ref: string): Promise<string | null> {
    try {
      const out = (
        await (await this.getGit()).raw(['rev-parse', '--verify', ref])
      ).trim();
      return /^[0-9a-f]{40}$/.test(out) ? out : null;
    } catch {
      return null;
    }
  }

  /**
   * Creates a single worktree.
   * （ワークツリーを 1 つ作成する）
   * 【補足】セッション用（~/.qwen/worktrees/<sessionId>/worktrees/<name>）で、ブランチ名は
   * `<base>-<sessionId 先頭6文字>-<name>`。失敗しても例外を投げず success: false を返す。
   */
  async createWorktree(
    sessionId: string,
    name: string,
    baseBranch?: string,
  ): Promise<CreateWorktreeResult> {
    try {
      const worktreesDir = GitWorktreeService.getWorktreesDir(
        sessionId,
        this.customBaseDir,
      );
      await fs.mkdir(worktreesDir, { recursive: true });

      // Sanitize name for use as branch and directory name
      // ブランチ名・ディレクトリ名として使えるよう名前を無害化する
      const sanitizedName = this.sanitizeName(name);
      const worktreePath = path.join(worktreesDir, sanitizedName);

      // Check if worktree already exists
      // ワークツリーが既に存在するか確認する
      const exists = await this.pathExists(worktreePath);
      if (exists) {
        return {
          success: false,
          error: `Worktree already exists at ${worktreePath}`,
        };
      }

      // Determine base branch
      // 基点ブランチを決める
      const base = baseBranch || (await this.getCurrentBranch());
      const shortSession = sessionId.slice(0, 6);
      const branchName = `${base}-${shortSession}-${sanitizedName}`;

      // Create the worktree with a new branch
      // 新しいブランチ付きでワークツリーを作成する
      await (
        await this.getGit()
      ).raw(['worktree', 'add', '-b', branchName, worktreePath, base]);

      const worktree: WorktreeInfo = {
        id: `${sessionId}/${sanitizedName}`,
        name,
        path: worktreePath,
        branch: branchName,
        isActive: true,
        createdAt: Date.now(),
      };

      return { success: true, worktree };
    } catch (error) {
      return {
        success: false,
        error: `Failed to create worktree for "${name}": ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Snapshot the source checkout's uncommitted state without modifying its
   * working tree or index: `git stash create` for tracked changes (staged +
   * unstaged) plus the untracked file list. The untracked probe fails open
   * (a capture problem degrades to committed-state-only worktrees), but a
   * `stash create` FAILURE is reported via `captureError` rather than
   * swallowed: a caller that relocates a session onto this overlay
   * (`createUserWorktree({ carryDirtyState })`) must refuse rather than
   * present an empty carry as complete. `captureError` is null when the
   * stash succeeded or there was simply nothing to stash (a clean tree).
   *
   * 日本語
   * 元チェックアウトの未コミット状態を、作業ツリーや index を変更せずにスナップショットする:
   * 追跡ファイルの変更（ステージ済み + 未ステージ）は `git stash create`、加えて未追跡ファイルの一覧。
   * 未追跡のプローブは fail-open（取得の問題があればコミット済み状態だけのワークツリーに劣化）だが、
   * `stash create` の失敗は握りつぶさず `captureError` で報告する: セッションをこのオーバーレイ上に移す呼び出し側
   * （`createUserWorktree({ carryDirtyState })`）は、空の持ち越しを完了扱いにせず拒否しなければならないため。
   * stash が成功したか、単に stash するものが無かった（クリーンなツリー）場合 `captureError` は null。
   *
   * 【補足】`git stash create` は stash 一覧（refs/stash）に登録せずに stash コミットだけを作り、そのハッシュを返す。
   * 作業ツリーは変更されないので、元チェックアウトのユーザー作業に影響しない。
   */
  private async captureDirtyState(): Promise<{
    stashCommit: string;
    untrackedFiles: string[];
    trackedFiles: string[];
    removedPaths: string[];
    repoTop: string;
    captureError: string | null;
    unmergedIndex: boolean;
  }> {
    // NOTE: `git stash create` does NOT support --include-untracked;
    // untracked files are handled separately via file copy.
    // 注意: `git stash create` は --include-untracked に対応しないので、未追跡ファイルはファイルコピーで別途扱う。
    let stashCommit = '';
    let captureError: string | null = null;
    let unmergedIndex = false;
    try {
      // Judge `stash create` by its real exit status, not stderr presence:
      // some git builds (e.g. 2.39.5 with a held index.lock) exit non-zero
      // writing NOTHING to either stream, which simple-git's default
      // detection resolves as an empty "nothing to carry" (R8-6). A dedicated
      // instance with exit-code detection surfaces that silent failure so a
      // carry-requesting caller refuses instead of silently dropping the
      // tracked overlay. It still calls `.stash(['create'])`, so the mocked
      // getGit().stash seam in the unit tests is unchanged.
      // `stash create` は stderr の有無ではなく実際の終了ステータスで判定する: 一部の git ビルド
      // （例: index.lock が保持された 2.39.5）は両ストリームに何も書かずに非 0 終了し、simple-git の既定の検出では
      // 空の「持ち越すものなし」として resolve してしまう。終了コードで検出する専用インスタンスにより、
      // その黙った失敗を表面化させ、持ち越しを要求する呼び出し側が追跡オーバーレイを黙って落とさず拒否できるようにする。
      // それでも `.stash(['create'])` を呼ぶので、単体テストでモックしている getGit().stash の差し込み口は変わらない。
      const { simpleGit } = await loadSimpleGit();
      const captureGit = simpleGit(this.sourceRepoPath, {
        errors: carryApplyErrorDetection,
      }).env(gitEnv());
      stashCommit = (await captureGit.stash(['create'])).trim();
    } catch (error) {
      // An environment failure (held index.lock, read-only git dir) is NOT
      // "nothing to carry": record it so a carry-requesting caller refuses
      // instead of moving the session without the user's tracked edits.
      // 環境要因の失敗（保持された index.lock、読み取り専用 git ディレクトリ）は「持ち越すものなし」ではない:
      // 記録しておき、持ち越しを要求する呼び出し側がユーザーの追跡編集なしでセッションを移すことなく拒否できるようにする。
      captureError = error instanceof Error ? error.message : String(error);
      // `stash create` also fails on an unmerged index (an in-progress merge
      // or rebase). That is a state the user can clear, not a daemon fault:
      // distinguish it so a carry-requesting caller answers a readable 409
      // instead of a 500 (R12-1). ls-files reads the index without locking,
      // so it still answers when index.lock is held; a probe that cannot
      // answer leaves unmergedIndex false and keeps the hard refusal.
      // `stash create` は未マージの index（進行中の merge や rebase）でも失敗する。これはユーザーが解消できる状態で
      // daemon の障害ではない: 区別しておき、持ち越しを要求する呼び出し側が 500 ではなく読みやすい 409 を返せるようにする。
      // ls-files はロックせずに index を読むので index.lock が保持されていても答えられる。答えられないプローブは
      // unmergedIndex を false のままにし、強い拒否を維持する。
      const unmerged = await (await this.getGit())
        .raw(['ls-files', '-u'])
        .catch(() => '');
      unmergedIndex = unmerged.trim().length > 0;
    }
    // The tracked paths the stash carries, so a rollback can exempt
    // exactly the carried overlay from its cleanliness gate.
    // stash が持ち越す追跡パス。ロールバックが清浄性判定から、持ち越したオーバーレイだけを正確に免除できるようにする。
    let trackedFiles: string[] = [];
    if (stashCommit) {
      try {
        // --no-renames: a detected rename would collapse to its destination,
        // hiding the deletion side from the rollback's exemption set; the
        // applied overlay presents both sides (A new + D old), so the list
        // must name both.
        // --no-renames: リネームが検出されると移動先に畳まれ、削除側がロールバックの免除集合から隠れてしまう。
        // 適用されたオーバーレイは両側（新しい A + 古い D）を示すので、一覧も両方を挙げる必要がある。
        const raw = await (
          await this.getGit()
        ).raw([
          'stash',
          'show',
          '--name-only',
          '--no-renames',
          '-z',
          stashCommit,
        ]);
        trackedFiles = raw.split('\0').filter(Boolean);
      } catch {
        // Non-fatal: the rollback gate stays conservative.
        // 致命的ではない: ロールバック判定は保守的なままになる。
      }
    }
    // The service may be rooted at a subdirectory of the repository;
    // --full-name keeps untracked paths repository-relative so the overlay
    // lands them at the same offset inside the worktree. When the repo top
    // cannot be resolved, skip the untracked overlay rather than pair
    // repo-relative paths with a subdirectory base (every copy would miss
    // and be swallowed); the tracked stash carry still applies.
    // サービスはリポジトリのサブディレクトリを基点にしている場合がある。--full-name で未追跡パスを
    // リポジトリ相対に保ち、オーバーレイがワークツリー内の同じ位置に置けるようにする。リポジトリのトップを
    // 解決できない場合は、リポジトリ相対パスとサブディレクトリの基点を組み合わせる（すべてのコピーが外れて
    // 握りつぶされる）のではなく、未追跡オーバーレイを省略する。追跡ファイルの stash 持ち越しは引き続き適用される。
    const repoTop = await this.getRepoTopLevel().catch(() => null);
    let untrackedFiles: string[] = [];
    let removedPaths: string[] = [];
    if (repoTop === null) {
      debugLogger.warn(
        'captureDirtyState: repository top unavailable; skipping untracked carry',
      );
    } else {
      untrackedFiles = await this.listUntrackedFiles(repoTop);
      removedPaths = await this.listDeletedToDirectory(repoTop);
    }
    return {
      stashCommit,
      untrackedFiles,
      trackedFiles,
      removedPaths,
      repoTop: repoTop ?? this.sourceRepoPath,
      captureError,
      unmergedIndex,
    };
  }

  /**
   * Repository-relative tracked paths deleted in the working tree whose
   * path is now a DIRECTORY (the user moved a file into a folder of the
   * same name). `git stash create` cannot represent this file→directory
   * replacement — the stash omits the deletion and `stash show --name-only`
   * names nothing — so the carry must remove the target's tracked file
   * explicitly or it resurrects the file and the untracked directory
   * content (which `listUntrackedFiles` does list) cannot land. Detected
   * from `git status --porcelain -z` deletion entries whose path lstats as
   * a directory; fail-open (an unreadable status yields no explicit removals).
   *
   * 日本語
   * 作業ツリーで削除され、そのパスが今は「ディレクトリ」になっている追跡パス（リポジトリ相対）。
   * （ユーザーがファイルを同名のフォルダに移した場合。）`git stash create` はこのファイル→ディレクトリの置換を
   * 表現できない — stash は削除を省き、`stash show --name-only` も何も挙げない — ので、持ち越し側で
   * ターゲットの追跡ファイルを明示的に削除しないとファイルが復活し、未追跡ディレクトリの内容
   * （`listUntrackedFiles` は列挙する）を置けなくなる。`git status --porcelain -z` の削除エントリのうち、
   * パスを lstat するとディレクトリであるものから検出する。fail-open（status を読めなければ明示削除なし）。
   */
  private async listDeletedToDirectory(repoTop: string): Promise<string[]> {
    let raw: string;
    try {
      const { simpleGit } = await loadSimpleGit();
      raw = await simpleGit(repoTop)
        .env(gitEnv())
        .raw(['--no-optional-locks', 'status', '--porcelain', '-z']);
    } catch {
      return [];
    }
    const records = raw.split('\0');
    const removed: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      // `XY <path>`: two status columns, a space, then the path.
      // `XY <path>`: 2 桁の状態、空白、パスの順。
      if (record.length < 4 || record[2] !== ' ') continue;
      // A rename/copy record is followed by a BARE paired-origin path
      // record (no status prefix). Skip it structurally: shape-guessing
      // from its characters misreads an origin like `aD sub` as a deleted
      // path `sub` and would delete an unrelated tracked file (R8-5).
      // リネーム/コピーのレコードの後には、状態接頭辞の無い「素の」移動元パスのレコードが続く。構造的に読み飛ばす:
      // 文字の形から推測すると、`aD sub` のような移動元を削除パス `sub` と誤読し、無関係な追跡ファイルを削除してしまう。
      if (record[0] === 'R' || record[0] === 'C') {
        i++;
        continue;
      }
      if (record[0] !== 'D' && record[1] !== 'D') continue;
      const rel = record.slice(3);
      if (rel.length === 0) continue;
      const isDir = await fs
        .lstat(path.join(repoTop, rel))
        .then((st) => st.isDirectory())
        .catch(() => false);
      if (isDir) removed.push(rel);
    }
    return removed;
  }

  /**
   * Raw repository-relative untracked paths. `-z` emits NUL-terminated
   * records: without it git C-quotes non-ASCII (core.quotepath), quotes,
   * and newlines, and the quoted text would reach copyFile as a literal
   * name and be silently dropped. Never trim the records — leading and
   * trailing spaces are legal filename characters. Run at the repository
   * top, not the service root: from a subdirectory `ls-files --others`
   * lists only that subtree, while the tracked half of the overlay
   * (stash show) is repository-wide — the two halves must cover one set.
   *
   * 日本語
   * 生のリポジトリ相対の未追跡パス。`-z` は NUL 終端のレコードを出力する: これが無いと git は非 ASCII
   * （core.quotepath）・引用符・改行を C 形式でクォートし、クォートされた文字列が copyFile にそのままの名前として
   * 渡って黙って失われる。レコードは trim しない — 先頭/末尾の空白はファイル名として正当な文字。
   * サービスのルートではなくリポジトリのトップで実行する: サブディレクトリからだと `ls-files --others` は
   * そのサブツリーしか列挙しないが、オーバーレイの追跡側（stash show）はリポジトリ全体なので、
   * 2 つの半分が同じ集合を覆う必要がある。
   */
  private async listUntrackedFiles(repoTop: string): Promise<string[]> {
    try {
      const { simpleGit } = await loadSimpleGit();
      const raw = await simpleGit(repoTop)
        .env(gitEnv())
        .raw([
          'ls-files',
          '--others',
          '--exclude-standard',
          '--full-name',
          '-z',
        ]);
      // Defense in depth: the daemon's own bookkeeping files are normally
      // git-excluded, but if the exclude rule is missing (an upgraded or
      // damaged checkout) they must not be carried as user content — a
      // marker copied into another checkout is daemon residue, not work.
      // 多層防御: daemon 自身の管理ファイルは通常 git で除外されているが、除外ルールが無い場合
      // （アップグレードされた/壊れたチェックアウト）でもユーザーの内容として持ち越してはならない —
      // 別のチェックアウトにコピーされたマーカーは daemon の残骸であって作業ではない。
      return raw
        .split('\0')
        .filter(
          (rel) =>
            rel.length > 0 &&
            rel !== WORKTREE_SESSION_FILE &&
            !WORKTREE_SESSION_TMP_PATTERN.test(rel),
        );
    } catch {
      return [];
    }
  }

  /**
   * Copy one overlay entry, preserving symlinks as links. `copyFile`
   * dereferences them: a link to a file would materialize out-of-repo
   * content into the checkout (which a later `git add -A` could commit),
   * and a link to a directory would fail EISDIR and vanish.
   *
   * 日本語
   * オーバーレイのエントリを 1 つコピーする。シンボリックリンクはリンクのまま保つ。`copyFile` はリンクを辿るので、
   * ファイルへのリンクはリポジトリ外の内容をチェックアウト内に実体化してしまい（後の `git add -A` でコミットされうる）、
   * ディレクトリへのリンクは EISDIR で失敗して消えてしまう。
   */
  private async copyOverlayEntry(src: string, dst: string): Promise<void> {
    const stat = await fs.lstat(src);
    if (stat.isSymbolicLink()) {
      await fs.symlink(await fs.readlink(src), dst);
    } else {
      await fs.copyFile(src, dst);
    }
  }

  /**
   * Copy one overlay entry into the target checkout with destination
   * containment. Returns true only when the entry was CREATED. Skips (does
   * not throw) when the destination already exists — a pre-existing file
   * (e.g. a git-ignored secret the clean gate cannot see) must survive the
   * carry — or when an ancestor symlink would redirect the write outside
   * the target checkout (a committed `out -> <outside>` link): the deepest
   * existing ancestor's realpath is checked BEFORE mkdir (which follows
   * symlink ancestors), and the parent is re-verified after. Shared by both
   * untracked-copy paths so neither can write outside the checkout.
   *
   * 日本語
   * 書き込み先の封じ込め（containment）付きで、オーバーレイのエントリを 1 つターゲットのチェックアウトにコピーする。
   * エントリを「新規作成した」ときだけ true を返す。次の場合は例外を投げずにスキップする: 書き込み先が既に存在する
   * （既存ファイル — 例えば清浄性判定から見えない git-ignored な秘密情報 — は持ち越し後も残らなければならない）、
   * または祖先のシンボリックリンクが書き込みをターゲットのチェックアウト外へ向ける（コミットされた `out -> <外部>` リンク）。
   * 存在する最も深い祖先の realpath を mkdir（シンボリックリンクの祖先を辿る）の「前に」検査し、作成後に親を再検証する。
   * 未追跡コピーの 2 つの経路で共有し、どちらもチェックアウト外へ書けないようにする。
   */
  private async copyOverlayEntryContained(
    srcTop: string,
    targetTop: string,
    realTargetTop: string,
    rel: string,
  ): Promise<boolean> {
    const dst = path.join(targetTop, rel);
    const exists = await fs
      .lstat(dst)
      .then(() => true)
      .catch(() => false);
    if (exists) return false;
    const parent = path.dirname(dst);
    let ancestor = parent;
    while (
      !(await fs
        .lstat(ancestor)
        .then(() => true)
        .catch(() => false))
    ) {
      const up = path.dirname(ancestor);
      if (up === ancestor) break;
      ancestor = up;
    }
    if (
      !isWithinRoot(
        await fs.realpath(ancestor).catch(() => ancestor),
        realTargetTop,
      )
    ) {
      return false;
    }
    await fs.mkdir(parent, { recursive: true });
    if (
      !isWithinRoot(
        await fs.realpath(parent).catch(() => parent),
        realTargetTop,
      )
    ) {
      return false;
    }
    await this.copyOverlayEntry(path.join(srcTop, rel), dst);
    return true;
  }

  /**
   * Copy this checkout's untracked files into another checkout of the
   * same repository at the same repository-relative offset (the target
   * may be rooted at a subdirectory). Fail-open per file; a pre-existing
   * destination is never overwritten, and an entry whose destination would
   * escape the target checkout through an ancestor symlink is skipped.
   * Returns the paths actually CREATED so a caller can undo the overlay on
   * rollback without deleting files that were already there.
   *
   * 日本語
   * このチェックアウトの未追跡ファイルを、同じリポジトリの別のチェックアウトの同じリポジトリ相対位置にコピーする
   * （ターゲットはサブディレクトリを基点にしていてもよい）。ファイル単位で fail-open。既存の書き込み先は決して
   * 上書きせず、祖先のシンボリックリンク経由でターゲット外へ出てしまうエントリはスキップする。
   * 実際に「作成した」パスを返し、呼び出し側がロールバック時に元からあったファイルを消さずにオーバーレイを取り消せるようにする。
   */
  async carryUntrackedFilesTo(targetCwd: string): Promise<string[]> {
    const repoTop = await this.getRepoTopLevel().catch(() => null);
    if (repoTop === null) {
      debugLogger.warn(
        'carryUntrackedFilesTo: repository top unavailable; skipping',
      );
      return [];
    }
    const files = await this.listUntrackedFiles(repoTop);
    if (files.length === 0) return [];
    const targetTop =
      (await new GitWorktreeService(targetCwd)
        .getRepoTopLevel()
        .catch(() => null)) ?? targetCwd;
    const realTargetTop = await fs.realpath(targetTop).catch(() => targetTop);
    const copied: string[] = [];
    for (const rel of files) {
      try {
        // Only files this call CREATES are recorded for undo: the caller's
        // rollback removes the returned paths, and a pre-existing file must
        // survive the carry. Containment skips escaping ancestor symlinks.
        // 取り消し用に記録するのはこの呼び出しが「作成した」ファイルだけ: 呼び出し側のロールバックは返されたパスを
        // 削除するので、既存ファイルは持ち越し後も残らなければならない。封じ込めにより外へ出る祖先リンクはスキップされる。
        if (
          await this.copyOverlayEntryContained(
            repoTop,
            targetTop,
            realTargetTop,
            rel,
          )
        ) {
          copied.push(rel);
        }
      } catch {
        // Fail-open: skip files that can't be copied.
        // fail-open: コピーできないファイルはスキップする。
      }
    }
    return copied;
  }

  /**
   * Overlay a captured dirty state onto a worktree: apply the tracked
   * changes and copy untracked files. A tracked apply that conflicts or
   * fails for an environment reason restores the worktree to committed
   * state and throws WorktreeDirtyCarryConflictError, so creation is refused
   * rather than relocating the session without the user's work. The
   * untracked half is independent and is carried even when the tracked apply
   * failed, so a fail-open caller (setupWorktrees) still baselines the user's
   * untracked work on top of committed state; the per-file copy stays
   * fail-open and contained (no pre-existing overwrite, no ancestor-symlink
   * escape).
   *
   * 日本語
   * 取得したダーティな状態をワークツリーに重ねる: 追跡ファイルの変更を適用し、未追跡ファイルをコピーする。
   * 追跡側の適用が衝突するか環境要因で失敗した場合は、ワークツリーをコミット済み状態に戻して
   * WorktreeDirtyCarryConflictError を投げ、ユーザーの作業なしでセッションを移すのではなく作成を拒否させる。
   * 未追跡側は独立していて追跡側の適用が失敗しても持ち越されるので、fail-open な呼び出し側（setupWorktrees）は
   * コミット済み状態の上にユーザーの未追跡作業を載せてベースライン化できる。ファイル単位のコピーは fail-open かつ
   * 封じ込め付き（既存ファイルを上書きしない、祖先シンボリックリンクで外へ出ない）。
   */
  private async applyDirtyState(
    worktreePath: string,
    dirtyState: {
      stashCommit: string;
      untrackedFiles: string[];
      removedPaths: string[];
      repoTop: string;
    },
  ): Promise<string[]> {
    const { simpleGit } = await loadSimpleGit();
    const wtGit = simpleGit(worktreePath, {
      errors: carryApplyErrorDetection,
    }).env(gitEnv());
    let carryError: WorktreeDirtyCarryConflictError | null = null;
    if (dirtyState.stashCommit) {
      let applyError: unknown;
      try {
        await wtGit.raw(['stash', 'apply', dirtyState.stashCommit]);
      } catch (error) {
        applyError = error;
      }
      // A conflicting 3-way apply writes conflict markers and unmerged
      // index entries — simple-git's raw mode may RESOLVE even on the
      // non-zero exit, so detect by the index state, not the throw. ANY
      // failure (conflict or environment, e.g. an unwritable path that
      // leaves a partially applied overlay) must restore committed state:
      // a fail-open caller baselines whatever is on disk, so a half-applied
      // tracked overlay must never survive into the baseline.
      // 衝突した 3-way 適用はコンフリクトマーカーと未マージの index エントリを書く — simple-git の raw モードは
      // 非 0 終了でも resolve しうるので、例外ではなく index の状態で検出する。どんな失敗（衝突でも、書き込めない
      // パスが中途半端な適用を残すような環境要因でも）もコミット済み状態に戻さなければならない:
      // fail-open な呼び出し側はディスク上にあるものをそのままベースライン化するので、中途半端な追跡オーバーレイを
      // ベースラインに残してはならない。
      const unmerged = (
        await wtGit.raw(['ls-files', '-u']).catch(() => '')
      ).trim();
      if (unmerged.length > 0 || applyError) {
        // Do not swallow the restore's own failure: if reset/clean cannot
        // run (locked index, read-only git dir) the worktree keeps a
        // half-applied overlay, and the error must not claim it was restored
        // to committed state — a fail-open caller would baseline that tree.
        // 復元自体の失敗を握りつぶさない: reset/clean が実行できない（index ロック、読み取り専用 git ディレクトリ）と
        // ワークツリーには中途半端なオーバーレイが残るので、エラーは「コミット済み状態に戻した」と主張してはならない —
        // fail-open な呼び出し側がそのツリーをベースライン化してしまう。
        let restoreError: unknown;
        try {
          await wtGit.raw(['reset', '--hard', 'HEAD']);
          await wtGit.raw(['clean', '-fd']);
        } catch (error) {
          restoreError = error;
        }
        const restoreNote =
          restoreError !== undefined
            ? ` (restore to committed state also failed: ${
                restoreError instanceof Error
                  ? restoreError.message
                  : String(restoreError)
              })`
            : '';
        carryError = new WorktreeDirtyCarryConflictError(
          (unmerged.length > 0
            ? `Dirty carry conflicted with the worktree base: ${
                applyError instanceof Error
                  ? applyError.message
                  : 'merge conflict'
              }`
            : `Dirty carry failed to apply: ${
                applyError instanceof Error
                  ? applyError.message
                  : String(applyError)
              }`) + restoreNote,
          {
            conflict: unmerged.length > 0,
            restoreFailed: restoreError !== undefined,
          },
        );
      }
    }
    // The untracked half runs even when the tracked apply failed: the
    // reset/clean above restored tracked state, and the carried untracked
    // work is copied on top of it for fail-open callers. Containment and the
    // pre-existing-destination skip apply per file. Only paths actually
    // CREATED are returned, so the caller's carried-overlay record (and its
    // rollback exemption) never names a skipped entry.
    // 未追跡側は追跡側の適用が失敗しても実行する: 上の reset/clean で追跡状態は戻っており、
    // fail-open な呼び出し側のために持ち越した未追跡の作業をその上にコピーする。封じ込めと既存書き込み先の
    // スキップはファイル単位で適用される。実際に「作成した」パスだけを返すので、呼び出し側の持ち越し記録
    // （とそのロールバック免除）がスキップしたエントリを指すことはない。
    const realTargetTop = await fs
      .realpath(worktreePath)
      .catch(() => worktreePath);
    // A tracked file the source deleted into a directory cannot ride the
    // stash; remove the target's file so the untracked copy below can mkdir
    // the directory at the same path. Only on a clean tracked apply: a
    // conflict restored committed state, and a fail-open caller baselines
    // that committed state (the deletion is part of the conflicted overlay).
    // 元でディレクトリに置き換えられた追跡ファイルは stash に乗れない。下の未追跡コピーが同じパスに
    // ディレクトリを mkdir できるよう、ターゲットのファイルを削除する。追跡側の適用がきれいに済んだ場合だけ:
    // 衝突時はコミット済み状態に戻っており、fail-open な呼び出し側はそのコミット済み状態をベースライン化する
    // （この削除は衝突したオーバーレイの一部）。
    const removed = carryError
      ? []
      : await this.removeOverlayFilesContained(
          worktreePath,
          realTargetTop,
          dirtyState.removedPaths,
        );
    const createdUntracked: string[] = [];
    for (const relPath of dirtyState.untrackedFiles) {
      try {
        if (
          await this.copyOverlayEntryContained(
            dirtyState.repoTop,
            worktreePath,
            realTargetTop,
            relPath,
          )
        ) {
          createdUntracked.push(relPath);
        }
      } catch {
        // Non-fatal: skip files that can't be copied.
        // 致命的ではない: コピーできないファイルはスキップする。
      }
    }
    if (carryError) throw carryError;
    return [...removed, ...createdUntracked];
  }

  /**
   * Remove regular files at the given repo-relative paths under `targetTop`,
   * confined to the checkout (a pre-existing directory, a symlink, or an
   * ancestor symlink escaping the checkout is left alone). Fail-open per
   * file; returns only the paths actually removed. Shared by the
   * create-direction carry and the handoff's file→directory removal.
   *
   * 日本語
   * `targetTop` 配下の指定されたリポジトリ相対パスの通常ファイルを、チェックアウト内に限って削除する
   * （既存のディレクトリ、シンボリックリンク、チェックアウト外へ出る祖先リンクは触らない）。ファイル単位で fail-open。
   * 実際に削除したパスだけを返す。作成方向の持ち越しと、引き渡し（handoff）時のファイル→ディレクトリ削除で共有する。
   */
  private async removeOverlayFilesContained(
    targetTop: string,
    realTargetTop: string,
    relPaths: string[],
  ): Promise<string[]> {
    const removed: string[] = [];
    for (const relPath of relPaths) {
      try {
        const dst = path.join(targetTop, relPath);
        const st = await fs.lstat(dst).catch(() => null);
        if (!st || !st.isFile()) continue;
        const parent = path.dirname(dst);
        if (
          !isWithinRoot(
            await fs.realpath(parent).catch(() => parent),
            realTargetTop,
          )
        ) {
          continue;
        }
        await fs.rm(dst);
        removed.push(relPath);
      } catch {
        // Fail-open: a removal that cannot land leaves the file, and the
        // untracked copy skips the entry as it would without the removal.
        // fail-open: 削除できなければファイルは残り、未追跡コピーは削除が無かった場合と同様にそのエントリをスキップする。
      }
    }
    return removed;
  }

  /**
   * Handoff (to=local) counterpart of the create-direction file→directory
   * carry (R11-10): the stash omits a tracked deletion whose path became a
   * directory, so without this the local checkout keeps the file and the
   * untracked carry's mkdir hits ENOTDIR and is skipped — the agent's new
   * file stays behind while the route answers 200. Captures the tracked
   * files THIS checkout deleted into directories and removes the matching
   * regular files from `targetCwd` (contained, file-only) before the
   * untracked carry. Returns the repo-relative paths actually removed.
   *
   * 日本語
   * 作成方向のファイル→ディレクトリ持ち越しに対応する、引き渡し（handoff, to=local）側の処理。
   * stash はパスがディレクトリになった追跡ファイルの削除を省くので、これが無いとローカルのチェックアウトは
   * ファイルを保持したままになり、未追跡持ち越しの mkdir が ENOTDIR でスキップされる — ルートは 200 を返すのに
   * エージェントの新しいファイルは取り残される。このチェックアウトがディレクトリに置き換えた追跡ファイルを取得し、
   * 未追跡持ち越しの前に `targetCwd` から対応する通常ファイルを（封じ込め付き、ファイルのみ）削除する。
   * 実際に削除したリポジトリ相対パスを返す。
   */
  async removeDeletedToDirectoryFiles(targetCwd: string): Promise<string[]> {
    const repoTop = await this.getRepoTopLevel().catch(() => null);
    if (repoTop === null) return [];
    const removedPaths = await this.listDeletedToDirectory(repoTop);
    if (removedPaths.length === 0) return [];
    const targetTop =
      (await new GitWorktreeService(targetCwd)
        .getRepoTopLevel()
        .catch(() => null)) ?? targetCwd;
    const realTargetTop = await fs.realpath(targetTop).catch(() => targetTop);
    // The stash cannot carry this deletion, so the 3-way apply never sees it
    // and cannot flag a conflict. Enforce the same rule here: if the target
    // file was modified locally (its blob differs from the version this
    // checkout is deleting), removing it would silently drop local work —
    // refuse as a conflict instead (the plain-deletion path answers 409).
    // stash はこの削除を運べないので、3-way 適用はそれを見ず衝突も検出できない。ここで同じルールを強制する:
    // ターゲットのファイルがローカルで変更されている（その blob がこのチェックアウトが削除しようとしている版と違う）なら、
    // 削除するとローカルの作業を黙って失うので、代わりに衝突として拒否する（通常の削除経路は 409 を返す）。
    const { simpleGit } = await loadSimpleGit();
    const targetGit = simpleGit(targetTop).env(gitEnv());
    for (const relPath of removedPaths) {
      const dst = path.join(targetTop, relPath);
      const st = await fs.lstat(dst).catch(() => null);
      if (!st || !st.isFile()) continue;
      const srcBlob = await (await this.getGit())
        .revparse([`HEAD:${relPath}`])
        .catch(() => null);
      const dstBlob = await targetGit
        .raw(['hash-object', '--', dst])
        .catch(() => null);
      // Fail closed on every unverifiable shape: an unresolvable HEAD:path
      // (e.g. an AD record) or an unhashable local file (mode 000) must not
      // fall through to the removal — both skips used to leave the path in
      // removedPaths, deleting local work with no comparison (R11-4). Only
      // an exact blob match proves the local file is the version being
      // deleted and is safe to remove.
      // 検証できない形はすべて fail-closed: 解決できない HEAD:path（例: AD レコード）や、ハッシュできない
      // ローカルファイル（モード 000）を削除に進ませてはならない — 以前はどちらのスキップもパスを removedPaths に
      // 残し、比較なしでローカルの作業を削除していた。blob が完全に一致する場合だけ、ローカルファイルが削除対象の版で
      // あり安全に削除できると証明される。
      if (
        srcBlob === null ||
        dstBlob === null ||
        dstBlob.trim() !== srcBlob.trim()
      ) {
        throw new WorktreeDirtyCarryConflictError(
          `The file-to-directory carry conflicts with local modifications to ${relPath}`,
          { conflict: true },
        );
      }
    }
    return this.removeOverlayFilesContained(
      targetTop,
      realTargetTop,
      removedPaths,
    );
  }

  /**
   * Sets up all worktrees for a session.
   * This is the main entry point for worktree creation.
   *
   * 日本語
   * セッションのすべてのワークツリーをセットアップする。ワークツリー作成の主な入口。
   * 【補足】主な呼び出し元: packages/core/src/agents/arena/ArenaManager.ts（複数モデルを並べて比較する Arena 機能）。
   * 手順: 名前検証 → git 有無/リポジトリ確認 → config.json 保存 → ダーティ状態を 1 回だけ取得 →
   * 各ワークツリー作成（1 つでも失敗したら全削除）→ 各ワークツリーにダーティ状態を重ねてベースラインコミット。
   */
  async setupWorktrees(
    config: WorktreeSetupConfig,
  ): Promise<WorktreeSetupResult> {
    const result: WorktreeSetupResult = {
      success: false,
      sessionId: config.sessionId,
      worktrees: [],
      worktreesByName: {},
      errors: [],
    };

    // Validate worktree names early (before touching git)
    // （git に触れる前に）ワークツリー名を早期に検証する。無害化後に空になる名前や衝突する名前はエラー。
    const sanitizedNames = new Map<string, string>();
    for (const name of config.worktreeNames) {
      const sanitized = this.sanitizeName(name);
      if (!sanitized) {
        result.errors.push({
          name,
          error: 'Worktree name becomes empty after sanitization',
        });
        continue;
      }
      const existing = sanitizedNames.get(sanitized);
      if (existing) {
        result.errors.push({
          name,
          error: `Worktree name collides with "${existing}" after sanitization`,
        });
        continue;
      }
      sanitizedNames.set(sanitized, name);
    }
    if (result.errors.length > 0) {
      return result;
    }

    // Check git availability
    // git が使えるか確認する
    const gitCheck = await this.checkGitAvailable();
    if (!gitCheck.available) {
      result.errors.push({ name: 'system', error: gitCheck.error! });
      return result;
    }

    // Ensure source is a git repository
    // 元が git リポジトリであることを確認する
    const isRepo = await this.isGitRepository();
    if (!isRepo) {
      result.errors.push({
        name: 'repository',
        error: 'Source path is not a git repository.',
      });
      return result;
    }

    // Create session directory
    // セッションディレクトリを作成する
    const sessionDir = GitWorktreeService.getSessionDir(
      config.sessionId,
      this.customBaseDir,
    );
    await fs.mkdir(sessionDir, { recursive: true });

    // Save session config for later reference
    // 後で参照するためにセッション設定を保存する
    const configPath = path.join(sessionDir, 'config.json');
    const configFile: SessionConfigFile = {
      sessionId: config.sessionId,
      sourceRepoPath: config.sourceRepoPath,
      worktreeNames: config.worktreeNames,
      baseBranch: config.baseBranch,
      createdAt: Date.now(),
      ...config.metadata,
    };
    await fs.writeFile(configPath, JSON.stringify(configFile, null, 2));

    // Capture the current dirty state (tracked: staged + unstaged changes,
    // plus untracked files) once, without modifying the source working tree
    // or index, then overlay it onto each worktree below.
    // 現在のダーティ状態（追跡: ステージ済み + 未ステージの変更、および未追跡ファイル）を、元の作業ツリーや
    // index を変更せずに 1 回だけ取得し、下で各ワークツリーに重ねる。
    const dirtyState = await this.captureDirtyState();

    // Create worktrees for each entry
    // 各エントリのワークツリーを作成する
    for (const name of config.worktreeNames) {
      const createResult = await this.createWorktree(
        config.sessionId,
        name,
        config.baseBranch,
      );

      if (createResult.success && createResult.worktree) {
        result.worktrees.push(createResult.worktree);
        result.worktreesByName[name] = createResult.worktree;
      } else {
        result.errors.push({
          name,
          error: createResult.error || 'Unknown error',
        });
      }
    }

    // If any worktree failed, clean up all created resources and fail
    // 1 つでも失敗したら、作成したリソースをすべて掃除して失敗を返す
    if (result.errors.length > 0) {
      try {
        await this.cleanupSession(config.sessionId);
      } catch (error) {
        result.errors.push({
          name: 'cleanup',
          error: `Failed to cleanup after partial worktree creation: ${error instanceof Error ? error.message : 'Unknown error'}`,
        });
      }
      result.success = false;
      return result;
    }

    // Success only if all worktrees were created
    // すべてのワークツリーが作成できた場合だけ成功
    result.success = result.worktrees.length === config.worktreeNames.length;

    // Overlay the source repo's dirty state onto each worktree so agents
    // see the same files the user currently has on disk.
    // 元リポジトリのダーティ状態を各ワークツリーに重ね、エージェントがユーザーの現在のディスク上と同じファイルを見られるようにする。
    if (result.success) {
      for (const worktree of result.worktrees) {
        // 1. Apply tracked dirty changes and copy untracked files. A
        // conflicting carry restores committed state and throws; the
        // worktree stays usable at committed state, and the baseline
        // commit below must never stage conflict markers. If the restore
        // itself failed the tree may hold a half-applied overlay — refuse
        // to baseline it as pre-existing user state rather than commit it.
        // 1. 追跡ファイルのダーティな変更を適用し、未追跡ファイルをコピーする。衝突した持ち越しはコミット済み状態に
        // 戻して例外を投げる。ワークツリーはコミット済み状態で使える状態のままで、下のベースラインコミットが
        // コンフリクトマーカーをステージしてはならない。復元自体が失敗した場合、ツリーには中途半端なオーバーレイが
        // 残っている可能性があるので、既存のユーザー状態としてベースライン化（コミット）せず拒否する。
        try {
          await this.applyDirtyState(worktree.path, dirtyState);
        } catch (error) {
          if (!(error instanceof WorktreeDirtyCarryConflictError)) throw error;
          if (error.restoreFailed) {
            // A half-applied overlay cannot be baselined as user state. Abort
            // the setup and reap the worktrees already created rather than
            // orphaning them by throwing past the cleanup (R11-4).
            // 中途半端なオーバーレイはユーザー状態としてベースライン化できない。掃除を飛ばして例外を投げて
            // 孤児にするのではなく、セットアップを中止し作成済みのワークツリーを回収する。
            await this.cleanupSession(config.sessionId).catch(() => undefined);
            throw error;
          }
          debugLogger.warn(
            `setupWorktrees: dirty carry conflicted for ${worktree.name}; ` +
              'using committed state',
          );
        }

        // 2. Create a baseline commit capturing the full starting state
        //    (committed + dirty + untracked). This allows us to later diff
        //    only the agent's changes, excluding the pre-existing dirty state.
        // 2. 開始時の状態全体（コミット済み + ダーティ + 未追跡）を記録するベースラインコミットを作る。
        //    これにより後で、元からあったダーティな状態を除いたエージェントの変更だけを diff できる。
        //    【補足】--no-verify で pre-commit / commit-msg フックを実行しない（ユーザーのフックに邪魔されないため【推測】）。
        const { simpleGit } = await loadSimpleGit();
        const wtGit = simpleGit(worktree.path).env(gitEnv());
        try {
          await wtGit.add(['--all']);
          await wtGit.commit(BASELINE_COMMIT_MESSAGE, {
            '--allow-empty': null,
            '--no-verify': null,
          });
        } catch {
          // Non-fatal: diff will fall back to merge-base if baseline is missing
          // 致命的ではない: ベースラインが無ければ diff は merge-base にフォールバックする
        }
      }
    }

    return result;
  }

  /**
   * Lists all worktrees for a session.
   * （セッションのすべてのワークツリーを一覧する。ディレクトリが無ければ空配列）
   */
  async listWorktrees(sessionId: string): Promise<WorktreeInfo[]> {
    const worktreesDir = GitWorktreeService.getWorktreesDir(
      sessionId,
      this.customBaseDir,
    );

    try {
      const entries = await fs.readdir(worktreesDir, { withFileTypes: true });
      const worktrees: WorktreeInfo[] = [];

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const worktreePath = path.join(worktreesDir, entry.name);

          // Read the actual branch from the worktree
          // ワークツリーから実際のブランチを読む
          let branchName = '';
          try {
            branchName = execSync('git rev-parse --abbrev-ref HEAD', {
              cwd: worktreePath,
              encoding: 'utf8',
              stdio: ['pipe', 'pipe', 'pipe'],
            }).trim();
          } catch {
            // Fallback if git command fails
            // git コマンドが失敗したら空文字のまま（フォールバック）
          }

          // Try to get stats for creation time
          // 作成時刻のために stat の取得を試みる
          let createdAt = Date.now();
          try {
            const stats = await fs.stat(worktreePath);
            createdAt = stats.birthtimeMs;
          } catch {
            // Ignore stat errors
            // stat のエラーは無視する
          }

          worktrees.push({
            id: `${sessionId}/${entry.name}`,
            name: entry.name,
            path: worktreePath,
            branch: branchName,
            isActive: true,
            createdAt,
          });
        }
      }

      return worktrees;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  /**
   * Removes a single worktree.
   * （ワークツリーを 1 つ削除する）
   * 【補足】まず `git worktree remove --force` を試み、失敗したら fs.rm でディレクトリを消して `worktree prune` で
   * git 側の登録を掃除する。signal（AbortSignal: 中断シグナル）が中断されたら例外で抜ける。
   */
  async removeWorktree(
    worktreePath: string,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; error?: string }> {
    let git: SimpleGit;
    try {
      git = await raceWithAbort(signal, () => this.getGit());
    } catch (error) {
      signal?.throwIfAborted();
      return {
        success: false,
        error: `Failed to remove worktree: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }

    // Keep cancellation outside the catch that falls back to fs.rm.
    // 中断は fs.rm にフォールバックする catch の外側で扱う（中断時に手動削除へ進まないため）。
    signal?.throwIfAborted();
    try {
      // Remove the worktree from git
      // git からワークツリーを削除する
      await git.raw(['worktree', 'remove', worktreePath, '--force']);
      return { success: true };
    } catch (error) {
      // Try to remove the directory manually if git worktree remove fails
      // git worktree remove が失敗したら手動でディレクトリ削除を試みる
      try {
        await fs.rm(worktreePath, { recursive: true, force: true });
        // Prune worktree references
        // ワークツリーの参照を prune（掃除）する
        await git.raw(['worktree', 'prune']);
        return { success: true };
      } catch (_rmError) {
        return {
          success: false,
          error: `Failed to remove worktree: ${error instanceof Error ? error.message : 'Unknown error'}`,
        };
      }
    }
  }

  /**
   * Cleans up all worktrees and branches for a session.
   * （セッションのすべてのワークツリーとブランチを掃除する）
   */
  async cleanupSession(sessionId: string): Promise<{
    success: boolean;
    removedWorktrees: string[];
    removedBranches: string[];
    errors: string[];
  }> {
    const result = {
      success: true,
      removedWorktrees: [] as string[],
      removedBranches: [] as string[],
      errors: [] as string[],
    };

    // Collect actual branch names from worktrees before removing them
    // 削除前に各ワークツリーの実際のブランチ名を集めておく
    const worktrees = await this.listWorktrees(sessionId);
    const worktreeBranches = new Set(
      worktrees.map((w) => w.branch).filter(Boolean),
    );

    // Remove all worktrees
    // すべてのワークツリーを削除する
    for (const worktree of worktrees) {
      const removeResult = await this.removeWorktree(worktree.path);
      if (removeResult.success) {
        result.removedWorktrees.push(worktree.name);
      } else {
        result.errors.push(
          removeResult.error || `Failed to remove ${worktree.name}`,
        );
        result.success = false;
      }
    }

    // Remove session directory
    // セッションディレクトリを削除する
    const sessionDir = GitWorktreeService.getSessionDir(
      sessionId,
      this.customBaseDir,
    );
    try {
      await fs.rm(sessionDir, { recursive: true, force: true });
    } catch (error) {
      result.errors.push(
        `Failed to remove session directory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }

    // Clean up branches that belonged to the worktrees
    // ワークツリーに属していたブランチを掃除する
    try {
      const git = await this.getGit();
      for (const branchName of worktreeBranches) {
        try {
          await git.branch(['-D', branchName]);
          result.removedBranches.push(branchName);
        } catch {
          // Branch might already be deleted, ignore
          // ブランチは既に削除済みかもしれないので無視する
        }
      }
      await git.raw(['worktree', 'prune']);
    } catch {
      // Ignore branch deletion, loader, and prune errors
      // ブランチ削除・ローダー・prune のエラーは無視する
    }

    return result;
  }

  /**
   * Gets the diff between a worktree and its baseline state.
   * Prefers the baseline commit (which includes the dirty state overlay)
   * so the diff only shows the agent's changes. Falls back to the base branch
   * when no baseline commit exists.
   *
   * 日本語
   * ワークツリーとそのベースライン状態の diff を取得する。ベースラインコミット（ダーティ状態のオーバーレイを含む）を
   * 優先し、diff がエージェントの変更だけを示すようにする。ベースラインコミットが無ければ基点ブランチにフォールバックする。
   * 【補足】未追跡ファイルも含めるため、withStagedChanges() で一時的に全変更をステージしてから `diff --cached` を取る。
   */
  async getWorktreeDiff(
    worktreePath: string,
    baseBranch?: string,
  ): Promise<string> {
    try {
      const { simpleGit } = await loadSimpleGit();
      const worktreeGit = simpleGit(worktreePath);
      const base =
        (await this.resolveBaseline(worktreeGit)) ??
        baseBranch ??
        (await this.getCurrentBranch());
      return await this.withStagedChanges(worktreeGit, () =>
        worktreeGit.diff([...NO_EXEC_DIFF_FLAGS, '--binary', '--cached', base]),
      );
    } catch (error) {
      return `Error getting diff: ${error instanceof Error ? error.message : 'Unknown error'}`;
    }
  }

  /**
   * Applies raw changes from a worktree back to the target working directory.
   *
   * Diffs from the baseline commit (which already includes the user's
   * dirty state) so the patch only contains the agent's new changes.
   * Falls back to merge-base when no baseline commit exists.
   *
   * 日本語
   * ワークツリーの生の変更を、ターゲットの作業ディレクトリに適用し戻す。
   *
   * ベースラインコミット（ユーザーのダーティ状態を既に含む）からの diff を取るので、パッチにはエージェントの
   * 新しい変更だけが含まれる。ベースラインコミットが無ければ merge-base にフォールバックする。
   */
  async applyWorktreeChanges(
    worktreePath: string,
    targetPath?: string,
  ): Promise<{ success: boolean; error?: string }> {
    const target = targetPath || this.sourceRepoPath;

    try {
      const { simpleGit } = await loadSimpleGit();
      const worktreeGit = simpleGit(worktreePath);
      const targetGit = simpleGit(target);
      // Prefer the baseline commit (created during worktree setup after
      // overlaying dirty state) so the patch excludes pre-existing edits.
      // ベースラインコミット（ワークツリー準備時にダーティ状態を重ねた後に作成）を優先し、パッチが既存の編集を含まないようにする。
      let base = await this.resolveBaseline(worktreeGit);
      const hasBaseline = !!base;

      if (!base) {
        // Fallback: diff from merge-base
        // フォールバック: merge-base からの diff
        const targetHead = (await targetGit.revparse(['HEAD'])).trim();
        base = (
          await worktreeGit.raw(['merge-base', 'HEAD', targetHead])
        ).trim();
      }

      const patch = await this.withStagedChanges(worktreeGit, () =>
        worktreeGit.diff([...NO_EXEC_DIFF_FLAGS, '--binary', '--cached', base]),
      );

      if (!patch.trim()) {
        return { success: true };
      }

      const patchFile = path.join(
        this.getBaseDirForInstance(),
        `.worktree-apply-${Date.now()}-${Math.random().toString(16).slice(2)}.patch`,
      );
      await fs.mkdir(path.dirname(patchFile), { recursive: true });
      await fs.writeFile(patchFile, patch, 'utf-8');

      try {
        // When using the baseline, the target working tree already matches the
        // patch pre-image (both have the dirty state), so a plain apply works.
        // --3way is only needed for the merge-base fallback path where the
        // pre-image may not match the working tree; it falls back to index
        // blob lookup which would fail on baseline-relative patches.
        // ベースラインを使う場合、ターゲットの作業ツリーはパッチの適用前の状態（pre-image）と既に一致している
        // （どちらもダーティ状態を持つ）ので、素の apply で済む。--3way が必要なのは pre-image が作業ツリーと
        // 一致しないかもしれない merge-base フォールバックの経路だけ。--3way は index の blob 参照に頼るため、
        // ベースライン相対のパッチでは失敗してしまう。
        const applyArgs = hasBaseline
          ? ['apply', '--whitespace=nowarn', patchFile]
          : ['apply', '--3way', '--whitespace=nowarn', patchFile];
        await targetGit.raw(applyArgs);
      } finally {
        await fs.rm(patchFile, { force: true });
      }

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: `Failed to apply worktree changes: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Lists all sessions stored in the worktree base directory.
   * （ワークツリーのベースディレクトリに保存されたすべてのセッションを一覧する。作成日時の新しい順）
   */
  static async listSessions(customBaseDir?: string): Promise<
    Array<{
      sessionId: string;
      createdAt: number;
      sourceRepoPath: string;
      worktreeCount: number;
    }>
  > {
    const baseDir = GitWorktreeService.getBaseDir(customBaseDir);
    const sessions: Array<{
      sessionId: string;
      createdAt: number;
      sourceRepoPath: string;
      worktreeCount: number;
    }> = [];

    try {
      const entries = await fs.readdir(baseDir, { withFileTypes: true });

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const configPath = path.join(baseDir, entry.name, 'config.json');
          try {
            const configContent = await fs.readFile(configPath, 'utf-8');
            const config = JSON.parse(configContent) as SessionConfigFile;

            const worktreesDir = path.join(baseDir, entry.name, WORKTREES_DIR);
            let worktreeCount = 0;
            try {
              const worktreeEntries = await fs.readdir(worktreesDir);
              worktreeCount = worktreeEntries.length;
            } catch {
              // Ignore if worktrees dir doesn't exist
              // worktrees ディレクトリが無ければ無視する
            }

            sessions.push({
              sessionId: entry.name,
              createdAt: config.createdAt || Date.now(),
              sourceRepoPath: config.sourceRepoPath || '',
              worktreeCount,
            });
          } catch {
            // Ignore sessions without valid config
            // 有効な設定の無いセッションは無視する
          }
        }
      }

      return sessions.sort((a, b) => b.createdAt - a.createdAt);
    } catch {
      return [];
    }
  }

  /**
   * Finds the baseline commit in a worktree, if one exists.
   * Returns the commit SHA, or null if not found.
   * （ワークツリー内のベースラインコミットを探す。見つかればコミット SHA、無ければ null。
   * コミットメッセージ BASELINE_COMMIT_MESSAGE で `git log --grep` 検索する）
   */
  private async resolveBaseline(
    worktreeGit: SimpleGit,
  ): Promise<string | null> {
    try {
      const sha = (
        await worktreeGit.raw([
          'log',
          '--grep',
          BASELINE_COMMIT_MESSAGE,
          '--format=%H',
          '-1',
        ])
      ).trim();
      return sha || null;
    } catch {
      return null;
    }
  }

  /** Stages all changes, runs a callback, then resets the index. （全変更をステージしてコールバックを実行し、その後 index をリセットする） */
  // 【補足】<T> はジェネリクス（Java と同様）。fn の戻り値の型をそのまま返す。finally で必ず index を元に戻す。
  private async withStagedChanges<T>(
    git: SimpleGit,
    fn: () => Promise<T>,
  ): Promise<T> {
    await git.add(['--all']);
    try {
      return await fn();
    } finally {
      try {
        await git.raw(['reset']);
      } catch {
        // Best-effort: ignore reset failures
        // ベストエフォート: reset の失敗は無視する
      }
    }
  }

  private sanitizeName(name: string): string {
    // Replace invalid characters with hyphens
    // 不正な文字をハイフンに置き換える（小文字化 → 英数字とハイフン以外を - に → 連続 - を 1 つに → 先頭末尾の - を除去）
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  private async pathExists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // User-facing worktree APIs (used by EnterWorktree / ExitWorktree tools
  // and AgentTool `isolation: 'worktree'`). These create worktrees under
  // `<projectRoot>/.qwen/worktrees/<slug>` rather than under the
  // session-scoped Arena baseDir.
  // ──────────────────────────────────────────────────────────────────────
  // 日本語
  // ユーザー向けワークツリー API（EnterWorktree / ExitWorktree ツールと AgentTool の `isolation: 'worktree'` が使う）。
  // これらはセッション単位の Arena 用 baseDir ではなく、`<projectRoot>/.qwen/worktrees/<slug>` 配下にワークツリーを作る。

  /**
   * Returns true when `this.sourceRepoPath` is structurally inside a linked
   * git worktree, regardless of which `worktree.root` created it or how deep
   * inside the checkout the path sits. Uses the single `--absolute-git-dir`
   * value plus the presence of `<gitDir>/commondir` (which git writes
   * exclusively for linked worktrees), so paths containing newlines are never
   * mis-split. Returns false for the main checkout or non-git dirs.
   *
   * 日本語
   * `this.sourceRepoPath` が構造的にリンクされた git ワークツリーの内部にあれば true を返す。どの `worktree.root` で
   * 作られたか、チェックアウト内のどの深さにあるかは問わない。単一の `--absolute-git-dir` の値と、
   * `<gitDir>/commondir` の存在（git はリンクされたワークツリーにだけこれを書く）を使うので、改行を含むパスでも
   * 誤って分割されない。メインのチェックアウトや git 以外のディレクトリでは false。
   */
  async isLinkedWorktree(): Promise<boolean> {
    try {
      const git = await this.getGit();
      const raw = await git.raw(['rev-parse', '--absolute-git-dir']);
      const gitDirRaw = raw.replace(/\r?\n$/, '');
      if (!gitDirRaw) return false;
      const absGitDir = path.resolve(this.sourceRepoPath, gitDirRaw);
      await fs.access(path.join(absGitDir, 'commondir'));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns the directory holding all general-purpose worktrees for this
   * repo: `<projectRoot>/<worktree.root>` (default `<projectRoot>/.qwen/worktrees`).
   * （このリポジトリの汎用ワークツリーをすべて格納するディレクトリを返す。既定は `<projectRoot>/.qwen/worktrees`）
   */
  getUserWorktreesDir(): string {
    return path.join(this.sourceRepoPath, ...this.userWorktreeRoot.segments);
  }

  /**
   * Returns the absolute worktree path for a given slug.
   * （指定スラッグのワークツリーの絶対パスを返す）
   */
  getUserWorktreePath(slug: string): string {
    return path.join(this.getUserWorktreesDir(), slug);
  }

  /**
   * Generates an auto-slug `{adj}-{noun}-{6hex}` for an unnamed worktree.
   *
   * Uses `randomInt` for the word-list indices (uniform by construction
   * via rejection sampling — `randomBytes[i] % len` would be biased
   * whenever `len` doesn't divide `2^8`, and CodeQL's
   * `js/biased-cryptographic-random` rule flags it even when it
   * happens to be exact). Uses `randomBytes` for the suffix because
   * hex encoding of raw bytes is unbiased. ~16M combinations × 8 adj
   * × 8 noun ≈ 1B distinct slugs.
   *
   * 日本語
   * 名前の無いワークツリー用に自動スラッグ `{形容詞}-{名詞}-{6桁16進}` を生成する。
   *
   * 単語リストの添字には `randomInt` を使う（棄却サンプリングにより構造的に一様 — `randomBytes[i] % len` は
   * `len` が `2^8` を割り切らないと偏りが出るうえ、CodeQL の `js/biased-cryptographic-random` ルールは
   * たまたま正確な場合でもそれを指摘する）。接尾辞には `randomBytes` を使う（生バイトの 16 進表現は偏らない）。
   * 約 1600 万通り × 形容詞 8 × 名詞 8 ≈ 10 億通りのスラッグ。
   */
  static generateAutoSlug(): string {
    const ADJECTIVES = [
      'swift',
      'bright',
      'calm',
      'keen',
      'bold',
      'eager',
      'kind',
      'quick',
    ];
    const NOUNS = ['fox', 'owl', 'elm', 'oak', 'ray', 'sky', 'leaf', 'pine'];
    const adj = ADJECTIVES[randomInt(0, ADJECTIVES.length)];
    const noun = NOUNS[randomInt(0, NOUNS.length)];
    const suffix = randomBytes(3).toString('hex');
    return `${adj}-${noun}-${suffix}`;
  }

  /**
   * Parses a PR reference from a string. Recognised forms:
   *
   * - `#123` — shorthand PR number
   * - `https://github.com/<owner>/<repo>/pull/123` — full GitHub URL
   *   (any host, any query string, any fragment)
   *
   * Returns the parsed PR number on match, `null` otherwise. The slug for
   * a PR worktree is derived by callers as `pr-<N>` and the branch as
   * `worktree-pr-<N>` (see `createUserWorktree`).
   *
   * Mirrors claude-code's `parsePRReference` (utils/worktree.ts:633) so
   * cross-CLI muscle memory transfers.
   *
   * 日本語
   * 文字列から PR 参照を解析する。認識する形式:
   *
   * - `#123` — PR 番号の短縮形
   * - `https://github.com/<owner>/<repo>/pull/123` — 完全な GitHub URL（任意のホスト、クエリ、フラグメント可）
   *
   * 一致すれば PR 番号を、そうでなければ `null` を返す。PR ワークツリーのスラッグは呼び出し側で `pr-<N>`、
   * ブランチは `worktree-pr-<N>` として導出される（`createUserWorktree` 参照）。
   *
   * claude-code の `parsePRReference`（utils/worktree.ts:633）に合わせ、CLI 間で操作感が共通になるようにしている。
   */
  static parsePRReference(input: string): number | null {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();

    // GitHub-style PR URL: https://<host>/owner/repo/pull/<N>
    // - any host (public github.com or enterprise)
    // - optional trailing slash, query string, or fragment
    // - optional sub-path after `/pull/<N>/` (`/files`, `/commits`,
    //   `/checks`, etc.) — users routinely copy URLs while browsing
    //   files on a PR, and the PR number is still unambiguous
    // GitHub 形式の PR URL: https://<host>/owner/repo/pull/<N>
    // - 任意のホスト（公開 github.com でもエンタープライズでも）
    // - 末尾のスラッシュ、クエリ文字列、フラグメントは任意
    // - `/pull/<N>/` の後のサブパス（`/files`, `/commits`, `/checks` 等）も任意 — ユーザーは PR のファイルを
    //   見ながら URL をコピーすることが多く、その場合も PR 番号は一意に決まる
    const urlMatch = trimmed.match(
      /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/i,
    );
    if (urlMatch?.[1]) {
      const n = parseInt(urlMatch[1], 10);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }

    // `#N` shorthand. Reject leading zeros (`#0123`) to keep round-trips
    // unambiguous — `gh pr view 0123` errors out anyway.
    // `#N` 短縮形。往復変換を曖昧にしないため先頭ゼロ（`#0123`）は拒否する — どのみち `gh pr view 0123` はエラーになる。
    const hashMatch = trimmed.match(/^#([1-9]\d*)$/);
    if (hashMatch?.[1]) {
      const n = parseInt(hashMatch[1], 10);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }

    return null;
  }

  /**
   * Identifies the registered worktree at `worktreePath` as a member of
   * THIS repository (`sourceRepoPath`). Returns the branch + HEAD commit
   * SHA on success, or `null` when the path is not a worktree of this
   * repo.
   *
   * Used by Phase D-1's re-attach path: when `--worktree foo` is passed
   * and `<repoRoot>/.qwen/worktrees/foo` already exists on disk, we
   * verify it really IS a Qwen-managed worktree of the current repo (not
   * a standalone `git init` someone dropped at that path) before
   * assuming it's safe to chdir into. Returning the HEAD SHA in the
   * same call avoids a second subprocess to recapture it after chdir.
   *
   * Implementation — a single `git rev-parse` returning four lines:
   * 1. `HEAD` → the worktree's HEAD commit SHA (must come BEFORE
   *    `--symbolic-full-name` since the flag sticks for subsequent refs).
   * 2. `--symbolic-full-name HEAD` → the full branch ref
   *    (`refs/heads/<name>`), normalized to the bare name. The full ref is
   *    used instead of `--abbrev-ref` because a same-named tag makes the
   *    short name ambiguous (`heads/<name>`), which would never match the
   *    sidecar's bare record. A detached HEAD produces `HEAD` here, reported
   *    with the empty-string branch convention so callers can re-attach.
   * 3. `--git-common-dir` → the common `.git` directory. For a real
   *    linked worktree of this repo that's `<sourceRepoPath>/.git`;
   *    for a sibling `git init` it resolves to `<worktreePath>/.git`.
   *    We compare against this repo's own common-dir to reject the
   *    latter.
   * 4. `--show-toplevel` → git's idea of the worktree top. For a real
   *    linked worktree this equals `worktreePath`; for a plain
   *    directory living UNDER the main repo (e.g. `mkdir
   *    <repo>/.qwen/worktrees/foo`) git walks up to the outer `.git`
   *    and returns the OUTER repo's root — which would otherwise pass
   *    the common-dir check and let us "re-attach" to a non-worktree
   *    directory. Compare paths to reject this.
   *
   * 日本語
   * `worktreePath` に登録されたワークツリーが「この」リポジトリ（`sourceRepoPath`）のメンバーであることを確認する。
   * 成功時はブランチと HEAD コミットの SHA を、このリポジトリのワークツリーでなければ `null` を返す。
   *
   * Phase D-1 の再アタッチ経路で使う: `--worktree foo` が渡され、`<repoRoot>/.qwen/worktrees/foo` が既に
   * ディスク上にある場合、chdir しても安全だと仮定する前に、それが本当に現在のリポジトリの Qwen 管理ワークツリー
   * （誰かがそのパスに置いた単独の `git init` ではない）であることを検証する。同じ呼び出しで HEAD の SHA も返すことで、
   * chdir 後に取り直すための 2 回目のサブプロセスを避ける。
   *
   * 実装 — 4 行を返す 1 回の `git rev-parse`:
   * 1. `HEAD` → ワークツリーの HEAD コミット SHA（`--symbolic-full-name` は以降の ref にも効き続けるので、その「前」に置く）。
   * 2. `--symbolic-full-name HEAD` → 完全なブランチ ref（`refs/heads/<name>`）を素の名前に正規化したもの。
   *    `--abbrev-ref` を使わないのは、同名のタグがあると短縮名が曖昧（`heads/<name>`）になり、サイドカーの素の記録と
   *    決して一致しないため。detached HEAD ではここが `HEAD` になり、空文字のブランチという慣例で報告して
   *    呼び出し側が再アタッチできるようにする。
   * 3. `--git-common-dir` → 共通の `.git` ディレクトリ。このリポジトリの本物のリンクされたワークツリーなら
   *    `<sourceRepoPath>/.git`、兄弟の `git init` なら `<worktreePath>/.git` に解決される。後者を拒否するため
   *    このリポジトリ自身の common-dir と比較する。
   * 4. `--show-toplevel` → git が考えるワークツリーのトップ。本物のリンクされたワークツリーなら `worktreePath` と等しい。
   *    メインリポジトリ「配下」にある普通のディレクトリ（例: `mkdir <repo>/.qwen/worktrees/foo`）では git が外側の `.git`
   *    まで遡って「外側」のリポジトリのルートを返す — これは common-dir 検査を通過してしまい、ワークツリーでない
   *    ディレクトリに「再アタッチ」させてしまう。パスを比較してこれを拒否する。
   */
  async getRegisteredWorktreeBranch(
    worktreePath: string,
  ): Promise<{ branch: string; headCommit: string } | null> {
    let resolvedWorktreePath: string;
    try {
      const stat = await fs.stat(worktreePath);
      if (!stat.isDirectory()) return null;
      // `realpath` so macOS /var → /private/var canonicalises before
      // the toplevel comparison below — otherwise a real worktree
      // under /var/folders compares unequal to git's `/private/var/…`
      // answer and we'd reject every legitimate re-attach on macOS.
      // 下のトップレベル比較の前に macOS の /var → /private/var を正規化するため `realpath` する —
      // そうしないと /var/folders 配下の本物のワークツリーが git の `/private/var/…` という答えと一致せず、
      // macOS では正当な再アタッチをすべて拒否してしまう。
      resolvedWorktreePath = await fs.realpath(worktreePath);
    } catch {
      return null;
    }

    // Run the two probes in parallel: this repo's common-dir comes from
    // the source-repo client, the candidate's HEAD-SHA + branch + common-dir +
    // toplevel come from a fresh simple-git rooted at `worktreePath`
    // via a single combined rev-parse.
    // 2 つのプローブを並行実行する: このリポジトリの common-dir は元リポジトリのクライアントから、
    // 候補の HEAD SHA + ブランチ + common-dir + トップレベルは `worktreePath` を基点にした新しい simple-git から、
    // 1 回のまとめた rev-parse で取得する。
    let ourCommonDir: string;
    let headCommit: string;
    let branch: string;
    let probeCommonDir: string;
    let probeToplevel: string;
    try {
      const { simpleGit } = await loadSimpleGit();
      const probeGit = simpleGit(worktreePath);
      const [ourRaw, probeRaw] = await Promise.all([
        (await this.getGit()).raw(['rev-parse', '--git-common-dir']),
        probeGit.raw([
          'rev-parse',
          'HEAD',
          '--symbolic-full-name',
          'HEAD',
          '--git-common-dir',
          '--show-toplevel',
        ]),
      ]);
      ourCommonDir = path.resolve(this.sourceRepoPath, ourRaw.trim());
      const lines = probeRaw
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      if (lines.length < 4) return null;
      headCommit = lines[0]!;
      branch = lines[1]!;
      probeCommonDir = path.resolve(worktreePath, lines[2]!);
      probeToplevel = path.resolve(lines[3]!);
    } catch (error) {
      debugLogger.debug(
        `getRegisteredWorktreeBranch: probe at ${worktreePath} failed: ${error}`,
      );
      return null;
    }

    if (probeCommonDir !== ourCommonDir) {
      debugLogger.debug(
        `getRegisteredWorktreeBranch: ${worktreePath} belongs to a different repo (common-dir=${probeCommonDir}, expected ${ourCommonDir})`,
      );
      return null;
    }
    if (probeToplevel !== resolvedWorktreePath) {
      // Plain directory under the main repo — git walked up and
      // returned the outer repo's toplevel. Refuse to treat as a
      // worktree.
      // メインリポジトリ配下の普通のディレクトリ — git が上に遡って外側のリポジトリのトップを返した。
      // ワークツリーとして扱うことを拒否する。
      debugLogger.debug(
        `getRegisteredWorktreeBranch: ${worktreePath} is not a registered worktree (toplevel=${probeToplevel}, expected ${resolvedWorktreePath})`,
      );
      return null;
    }
    if (!branch) return null;
    // A detached worktree is registered but has no branch ref; report it
    // with the empty-string branch convention so callers can re-attach.
    // detached なワークツリーは登録されているがブランチ ref を持たない。空文字のブランチという慣例で報告し、
    // 呼び出し側が再アタッチできるようにする。
    if (branch === 'HEAD') return { branch: '', headCommit };
    // The probe reports the full ref (`refs/heads/<name>`); drop the fixed
    // namespace so the bare name matches the sidecar record even when a
    // same-named tag would make `--abbrev-ref` qualify it as `heads/<name>`.
    // プローブは完全な ref（`refs/heads/<name>`）を報告するので、固定の名前空間を外し、同名タグのせいで
    // `--abbrev-ref` が `heads/<name>` と修飾する場合でも、素の名前がサイドカーの記録と一致するようにする。
    return { branch: bareBranchName(branch), headCommit };
  }

  /**
   * Returns true when `worktreePath` is a REGISTERED linked worktree of this
   * repository — i.e. git's own registry entry for it points back at exactly
   * this path — and it is not the repository's primary working tree.
   *
   * Two complementary checks, because neither alone suffices:
   *
   * 1. **Registry** (repo side): some `<commonDir>/worktrees/<name>/gitdir`
   *    must name this path. Everything read here belongs to the repository, so
   *    a candidate cannot forge it — fabricating `<target>/.git` and the git
   *    dir it points at (with its own `commondir`/`gitdir`) only controls
   *    candidate-side files, which are never consulted. This also rejects the
   *    primary working tree, which has no `worktrees/<name>` entry, along with
   *    other repositories' worktrees and a directory carrying a `.git` file
   *    *copied* from a real worktree (the entry names the original, not the
   *    copy).
   * 2. **Liveness** (inside the path): the path's own `--git-dir` must be that
   *    same entry. A registry record survives `rm -rf` of its directory (git
   *    tags it `prunable` and keeps it for gc.worktreePruneExpire, 3 months by
   *    default); if the path is then recreated as an ordinary directory, git
   *    resolves it into the MAIN checkout. The registry answers "is this path
   *    registered?"; only the probe answers "is it a worktree right now?".
   *
   * A `.git`-is-a-file heuristic would misfire here (the main tree also carries
   * a `.git` file under `git clone --separate-git-dir` and in submodules), and
   * reading the registry directly avoids parsing `git worktree list`, whose
   * porcelain form is newline-delimited — and so injectable by a worktree path
   * that itself contains a newline — unless `-z` is used, which needs
   * Git >= 2.36 and would break older git.
   *
   * Fail-closed: any git or I/O error returns false, so a caller that gates
   * isolation on this check rejects an unverifiable path rather than
   * silently pinning a sub-agent to a possibly-main tree.
   *
   * 日本語
   * `worktreePath` がこのリポジトリに「登録された」リンク済みワークツリーである — すなわち git 自身の登録エントリが
   * ちょうどこのパスを指している — かつリポジトリの主作業ツリーではない場合に true を返す。
   *
   * どちらか一方では不十分なので、相補的な 2 つの検査を行う:
   *
   * 1. **登録（Registry）**（リポジトリ側）: どこかの `<commonDir>/worktrees/<name>/gitdir` がこのパスを指していること。
   *    ここで読むものはすべてリポジトリ側に属するので、候補が偽造することはできない — `<target>/.git` とそれが指す
   *    git ディレクトリ（独自の `commondir`/`gitdir` 付き）をでっち上げても候補側のファイルを操作できるだけで、
   *    それらは参照されない。これにより、`worktrees/<name>` エントリを持たない主作業ツリー、他リポジトリの
   *    ワークツリー、本物のワークツリーから `.git` ファイルを「コピー」したディレクトリ（エントリは元を指し、コピーは指さない）も拒否される。
   * 2. **生存性（Liveness）**（パスの内部）: パス自身の `--git-dir` がその同じエントリであること。登録レコードは
   *    ディレクトリを `rm -rf` しても残る（git は `prunable` と印を付け、gc.worktreePruneExpire（既定 3 か月）の間保持する）。
   *    その後パスが普通のディレクトリとして再作成されると、git はそれを MAIN チェックアウトに解決する。
   *    登録は「このパスは登録されているか？」に答え、プローブだけが「今ワークツリーか？」に答える。
   *
   * 「`.git` がファイルならワークツリー」という経験則はここでは誤作動する（`git clone --separate-git-dir` や
   * サブモジュールではメインツリーも `.git` ファイルを持つ）。また登録を直接読むことで `git worktree list` の解析を避ける。
   * その porcelain 形式は改行区切りで、改行を含むワークツリーパスによって注入されうる — `-z` を使えば防げるが
   * Git >= 2.36 が必要で古い git が動かなくなる。
   *
   * fail-closed: git や I/O のエラーはすべて false を返すので、この検査で隔離を判定する呼び出し側は、検証できない
   * パスを拒否し、サブエージェントを主ツリーかもしれない場所に黙って固定することはない。
   */
  async isRegisteredLinkedWorktree(worktreePath: string): Promise<boolean> {
    const realpathOr = async (p: string): Promise<string> => {
      try {
        return await fs.realpath(p);
      } catch {
        return path.resolve(p);
      }
    };
    try {
      const target = await fs.realpath(worktreePath);

      // ── Registry side, read from THIS repository ──────────────────────
      // `<commonDir>/worktrees/<name>/gitdir` records the path of the worktree
      // that entry belongs to. Everything read here lives on the repo side, so
      // a candidate directory cannot forge an entry: fabricating `<target>/.git`
      // (and the git dir it names, with its own `commondir`/`gitdir`) only
      // controls candidate-side files, which are never consulted.
      // ── 登録側。「この」リポジトリから読む ──
      // `<commonDir>/worktrees/<name>/gitdir` は、そのエントリが属するワークツリーのパスを記録している。
      // ここで読むものはすべてリポジトリ側にあるので、候補ディレクトリはエントリを偽造できない:
      // `<target>/.git`（とそれが指す、独自の `commondir`/`gitdir` を持つ git ディレクトリ）をでっち上げても
      // 候補側のファイルを操作できるだけで、それらは参照されない。
      const ourCommonDir = path.resolve(
        this.sourceRepoPath,
        (
          await (await this.getGit()).raw(['rev-parse', '--git-common-dir'])
        ).trim(),
      );
      const worktreesDir = path.join(ourCommonDir, 'worktrees');
      let entryNames: string[];
      try {
        entryNames = await fs.readdir(worktreesDir);
      } catch {
        return false; // the repository has no linked worktrees at all （リポジトリにリンクされたワークツリーが 1 つも無い）
      }

      let entryGitDir: string | null = null;
      for (const name of entryNames) {
        const entry = path.join(worktreesDir, name);
        let pointer: string;
        try {
          pointer = (
            await fs.readFile(path.join(entry, 'gitdir'), 'utf8')
          ).trim();
        } catch {
          continue; // incomplete entry — ignore （不完全なエントリ — 無視）
        }
        // `gitdir` holds `<registeredPath>/.git`.
        // `gitdir` には `<登録パス>/.git` が書かれている。
        if ((await realpathOr(path.dirname(pointer))) === target) {
          entryGitDir = entry;
          break;
        }
      }
      // No entry names this path. This also rejects the primary working tree,
      // which never has a `worktrees/<name>` entry of its own.
      // このパスを指すエントリが無い。自分の `worktrees/<name>` エントリを決して持たない主作業ツリーもここで拒否される。
      if (!entryGitDir) return false;

      // ── Liveness probe, inside the path ───────────────────────────────
      // A registry record survives `rm -rf` of its directory (git tags it
      // `prunable` and keeps it for gc.worktreePruneExpire, 3 months by
      // default). If the path is later recreated as an ordinary directory, git
      // resolves it into the MAIN checkout, so its `--git-dir` will not be this
      // entry. The registry answers "is this path registered?"; only a probe
      // inside the path answers "is it a worktree right now?".
      // ── 生存性プローブ。パスの内部で行う ──
      // 登録レコードはディレクトリを `rm -rf` しても残る（git は `prunable` と印を付け、gc.worktreePruneExpire、
      // 既定 3 か月の間保持する）。後でパスが普通のディレクトリとして再作成されると git はそれを MAIN チェックアウトに
      // 解決するので、その `--git-dir` はこのエントリにならない。登録は「このパスは登録されているか？」に答え、
      // パス内部のプローブだけが「今ワークツリーか？」に答える。
      const { simpleGit } = await loadSimpleGit();
      const rawGitDir = (
        await simpleGit(target).raw(['rev-parse', '--git-dir'])
      ).trim();
      const probeGitDir = await realpathOr(path.resolve(target, rawGitDir));
      return probeGitDir === (await realpathOr(entryGitDir));
    } catch (error) {
      debugLogger.debug(
        `isRegisteredLinkedWorktree: probe at ${worktreePath} failed: ${error}`,
      );
      return false;
    }
  }

  /**
   * Fetches the GitHub PR ref `refs/pull/<N>/head` from the `origin` remote
   * so a subsequent `createUserWorktree(..., 'FETCH_HEAD')` call can branch
   * off the PR's tip (Phase D-3). Returns `{ success: true }` on success,
   * or `{ success: false, error }` with a user-facing reason on failure.
   *
   * Implementation notes:
   *
   * - Uses `git fetch origin pull/<N>/head` (no `gh` CLI dependency).
   * - Hard timeout of 30s by default — overridable for tests. A hung git
   *   process on a misconfigured corporate proxy would otherwise stall
   *   the entire startup sequence.
   * - Does NOT create a local branch — leaves the ref accessible only
   *   via `FETCH_HEAD`. Subsequent `git worktree add -b <branch> <wt>
   *   FETCH_HEAD` materialises the worktree branch off it.
   *
   * Error message taxonomy is friendly because this is the user's first
   * impression when their `--worktree=#<N>` fails:
   * - missing `origin` → tell them the remote is required + how to fix
   * - timeout → mention the configured timeout so they can blame the network
   * - generic failure → "PR may not exist or origin is unreachable"
   *
   * 日本語
   * `origin` リモートから GitHub の PR ref `refs/pull/<N>/head` を fetch し、続く
   * `createUserWorktree(..., 'FETCH_HEAD')` 呼び出しが PR の先端から分岐できるようにする（Phase D-3）。
   * 成功時は `{ success: true }`、失敗時はユーザー向けの理由付きで `{ success: false, error }` を返す。
   *
   * 実装メモ:
   *
   * - `git fetch origin pull/<N>/head` を使う（`gh` CLI に依存しない）。
   * - 既定で 30 秒の強制タイムアウト（テスト用に上書き可能）。設定の誤った社内プロキシで git プロセスが固まると、
   *   起動処理全体が止まってしまうため。
   * - ローカルブランチは作らない — ref には `FETCH_HEAD` 経由でのみアクセスできる。続く
   *   `git worktree add -b <branch> <wt> FETCH_HEAD` がそこからワークツリーのブランチを実体化する。
   *
   * `--worktree=#<N>` が失敗したときのユーザーの第一印象になるため、エラーメッセージの分類は親切にしている:
   * - `origin` が無い → リモートが必要なことと直し方を伝える
   * - タイムアウト → 設定されたタイムアウト値を示し、ネットワーク起因と判断できるようにする
   * - 一般的な失敗 → 「PR が存在しないか origin に到達できない」
   */
  async fetchPullRequestRef(
    prNumber: number,
    options?: { timeoutMs?: number },
  ): Promise<{ success: true } | { success: false; error: string }> {
    if (
      !Number.isSafeInteger(prNumber) ||
      prNumber <= 0 ||
      prNumber > 1_000_000_000
    ) {
      // Out-of-range PR numbers can't sensibly hit GitHub. Reject locally
      // rather than firing a doomed network call.
      // 範囲外の PR 番号が GitHub で意味を持つことはない。失敗が確実なネットワーク呼び出しをせず、ローカルで拒否する。
      return {
        success: false,
        error: `Invalid PR number: ${prNumber}.`,
      };
    }
    const timeoutMs = options?.timeoutMs ?? 30_000;

    // Two-layer defense for the refspec argv element:
    //
    // 1. Regex digit-only validation at the call site — CodeQL's
    //    `js/second-order-command-line-injection` rule recognises
    //    `/^[1-9][0-9]*$/.test(x)` as a lexical sanitizer, which proves
    //    `prNumber` cannot resemble a `--upload-pack=…` flag. The
    //    entry guard above already establishes this at runtime, but
    //    CodeQL's interprocedural taint tracker doesn't see through
    //    that guard; the regex check IS the pattern its sanitizer
    //    library recognises.
    // 2. `--end-of-options` as a git-runtime marker. Even though
    //    layer 1 makes a flag-shaped refspec impossible, the marker
    //    tells git definitively that every subsequent argv element
    //    is positional — defense-in-depth against a future
    //    regression that loosens the entry guard.
    // refspec の argv 要素に対する 2 層の防御:
    //
    // 1. 呼び出し箇所での数字のみの正規表現検証 — CodeQL の `js/second-order-command-line-injection` ルールは
    //    `/^[1-9][0-9]*$/.test(x)` を字句的なサニタイザとして認識し、`prNumber` が `--upload-pack=…` のような
    //    フラグに見えないことを証明する。上の入口ガードで実行時には既に保証されているが、CodeQL の手続き間テイント追跡は
    //    そのガードを見通せない。この正規表現検査こそがそのサニタイザライブラリが認識するパターン。
    // 2. git 実行時のマーカーとしての `--end-of-options`。第 1 層でフラグ形の refspec はありえないが、このマーカーは
    //    以降のすべての argv 要素が位置引数であることを git に確定的に伝える — 将来入口ガードが緩められた場合への多層防御。
    const prNumberStr = String(prNumber);
    if (!/^[1-9][0-9]*$/.test(prNumberStr)) {
      // Unreachable given the entry guard; here to make the
      // lexical sanitizer visible to static analyzers.
      // 入口ガードがあるので到達不能。字句的なサニタイザを静的解析ツールに見えるようにするためにある。
      return {
        success: false,
        error: `Invalid PR number: ${prNumber}.`,
      };
    }
    const refspec = `pull/${prNumberStr}/head`;

    try {
      // Force English git stderr so the error-taxonomy regexes below
      // match. Without this, users with non-English locales fall
      // through to the generic "PR may not exist" branch even for
      // well-known cases like missing-origin. The git binary itself is
      // unaffected by LANG/LC_ALL beyond message strings.
      // 下のエラー分類の正規表現が一致するよう、git の stderr を英語に強制する。これが無いと英語以外のロケールの
      // ユーザーは、origin が無いといった既知のケースでも汎用の「PR が存在しないかも」分岐に落ちてしまう。
      // git 本体の動作はメッセージ文字列以外 LANG/LC_ALL の影響を受けない。
      // 【補足】実際のロケール指定は gitRemoteEnv() → gitEnv()（utils/git-branches.ts）が LC_ALL=C / LANG=C を設定して行う。
      await execFileAsync(
        'git',
        ['fetch', '--end-of-options', 'origin', refspec],
        {
          cwd: this.sourceRepoPath,
          timeout: timeoutMs,
          env: gitRemoteEnv(),
        },
      );
      return { success: true };
    } catch (error) {
      // execFile reports timeouts via `signal: 'SIGTERM'` on the
      // error object; the stderr text gives us the underlying git error.
      // execFile はタイムアウトをエラーオブジェクトの `signal: 'SIGTERM'` で報告する。stderr のテキストから元の git エラーが分かる。
      const err = error as NodeJS.ErrnoException & {
        stderr?: string | Buffer;
        signal?: string;
      };
      const stderr =
        typeof err.stderr === 'string'
          ? err.stderr
          : err.stderr instanceof Buffer
            ? err.stderr.toString('utf8')
            : '';
      const lower = stderr.toLowerCase();

      if (err.signal === 'SIGTERM') {
        return {
          success: false,
          error:
            `Failed to fetch PR #${prNumber}: timed out after ${Math.round(timeoutMs / 1000)}s. ` +
            `Check network connectivity and any HTTP(S) proxy settings.`,
        };
      }
      if (
        lower.includes('does not appear to be a git repository') ||
        lower.includes('could not read from remote repository') ||
        lower.includes("'origin' does not appear")
      ) {
        return {
          success: false,
          error:
            `--worktree=#${prNumber} requires an "origin" remote that points at GitHub. ` +
            `Add one with \`git remote add origin <url>\` and retry.`,
        };
      }
      if (
        lower.includes('no such ref') ||
        lower.includes("couldn't find remote ref") ||
        lower.includes("couldn't find remote ref pull/")
      ) {
        return {
          success: false,
          error:
            `Failed to fetch PR #${prNumber}: the PR does not exist on origin, ` +
            `or origin is not a GitHub repository (only GitHub exposes refs/pull/<N>/head).`,
        };
      }
      // Generic fallback. Include the stderr first line so an operator
      // running with --debug can correlate, but keep it terse.
      // 汎用のフォールバック。--debug で実行している運用者が照合できるよう stderr の先頭行を含めるが、簡潔に保つ。
      const firstLine = stderr.split('\n').find((l) => l.trim().length > 0);
      const detail = firstLine ? ` (${firstLine.trim()})` : '';
      debugLogger.warn(
        `fetchPullRequestRef: git fetch pull/${prNumber}/head failed: ${error}`,
      );
      return {
        success: false,
        error: `Failed to fetch PR #${prNumber}: PR may not exist, or origin remote is unreachable${detail}.`,
      };
    }
  }

  /**
   * Validates a worktree slug. Returns null on success, or an error message.
   *
   * Rules (mirrors claude-code's `validateWorktreeSlug`):
   * - Non-empty, ≤ 64 chars
   * - Only `[a-zA-Z0-9._-]` characters; no path separators
   * - No `..` or leading/trailing dots (would resolve outside the worktrees dir)
   * - Must not start with `agent-`: that prefix is reserved for the
   *   ephemeral worktrees `AgentTool isolation:'worktree'` produces.
   *   The startup sweep auto-removes anything matching
   *   {@link AGENT_WORKTREE_SLUG_PATTERN}, so a user-named
   *   `agent-1234567` would be silently deleted after 30 days along
   *   with any work it contained.
   *
   * 日本語
   * ワークツリーのスラッグを検証する。成功時は null、失敗時はエラーメッセージを返す。
   *
   * ルール（claude-code の `validateWorktreeSlug` に準拠）:
   * - 空でなく 64 文字以下
   * - `[a-zA-Z0-9._-]` の文字のみ。パス区切りは不可
   * - `..` や先頭/末尾のドットは不可（worktrees ディレクトリの外に解決されてしまう）
   * - `agent-` で始めてはならない: この接頭辞は `AgentTool isolation:'worktree'` が作る一時ワークツリー用に予約されている。
   *   起動時の掃除は {@link AGENT_WORKTREE_SLUG_PATTERN} に一致するものを自動削除するので、ユーザーが付けた
   *   `agent-1234567` は 30 日後に中の作業ごと黙って削除されてしまう。
   * 【補足】`pr-<数字>` の形も PR 由来のワークツリー用に予約されており、allowPrBackedShape が true のときだけ許可される。
   * 【注意: 実装との差異】英語コメントは「末尾のドットも不可」とするが、実装が拒否するのは `..` を含むもの・
   * 先頭が `.` または `-` のものだけで、末尾ドット（例: `foo.`）は拒否していない。
   */
  static validateUserWorktreeSlug(
    slug: string,
    options?: { allowPrBackedShape?: boolean },
  ): string | null {
    if (typeof slug !== 'string' || slug.length === 0) {
      return 'Worktree name must be a non-empty string.';
    }
    if (slug.length > 64) {
      return 'Worktree name must be at most 64 characters.';
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(slug)) {
      return 'Worktree name may only contain letters, digits, dots, underscores, and hyphens.';
    }
    if (slug.includes('..') || slug.startsWith('.') || slug.startsWith('-')) {
      return 'Worktree name must not start with "." or "-" or contain "..".';
    }
    if (
      /^pr-[1-9]\d{0,8}$/.test(slug) &&
      options?.allowPrBackedShape !== true
    ) {
      // `--worktree=#<N>` launches own this shape; a user-chosen slug with
      // it would bind the session to PR N (and take the sweep's state
      // stamps) although the session never touched that PR.
      // この形は `--worktree=#<N>` の起動が所有する。ユーザーがこの形のスラッグを選ぶと、セッションがその PR に
      // 一度も触れていないのに PR N に紐付けられ（掃除処理の状態スタンプも引き継いで）しまう。
      return (
        'Worktree name must not look like "pr-<number>": that shape is ' +
        'reserved for PR-backed worktrees.'
      );
    }
    if (slug.startsWith(`${AGENT_WORKTREE_PREFIX}-`)) {
      // The exact `agent-<7hex>` slugs that `generateAgentWorktreeSlug`
      // produces ARE allowed — those are the legitimate ephemeral
      // shape that the cleanup sweep is built around. Only reject
      // user-chosen names with the same prefix that don't match the
      // canonical pattern (e.g. `agent-feature`, `agent-1234567890`):
      // those would either get swept after 30 days or never (if not
      // matching the regex), confusing the user either way.
      // `generateAgentWorktreeSlug` が生成する正確な `agent-<7桁16進>` スラッグは許可する — それらは掃除処理が
      // 前提とする正当な一時ワークツリーの形。拒否するのは、同じ接頭辞を持つが正規パターンに一致しないユーザー選択の名前
      // （例: `agent-feature`, `agent-1234567890`）だけ: それらは 30 日後に掃除されるか、（正規表現に一致しなければ）
      // 決して掃除されないかのどちらかで、いずれにしてもユーザーを混乱させる。
      if (!AGENT_WORKTREE_SLUG_PATTERN.test(slug)) {
        return (
          `Worktree name must not start with "${AGENT_WORKTREE_PREFIX}-": that prefix ` +
          `is reserved for ephemeral agent worktrees and is subject to ` +
          `automatic cleanup after 30 days.`
        );
      }
    }
    return null;
  }

  /**
   * Creates a general-purpose worktree at `<projectRoot>/.qwen/worktrees/<slug>`
   * with branch `worktree-<slug>`. Used by `EnterWorktreeTool` and
   * `AgentTool isolation:'worktree'`.
   *
   * Refuses to overwrite an existing branch: if `worktree-<slug>` already
   * exists (e.g., from a manual `git checkout -b worktree-foo` or a
   * teammate's push), the call fails with a clear error rather than
   * silently resetting the branch. The previous `-B` form would have
   * dropped any commits unique to that branch — see review #4073.
   *
   * 日本語
   * `<projectRoot>/.qwen/worktrees/<slug>` に、ブランチ `worktree-<slug>` で汎用ワークツリーを作成する。
   * `EnterWorktreeTool` と `AgentTool isolation:'worktree'` が使う。
   *
   * 既存のブランチは上書きしない: `worktree-<slug>` が既に存在する場合（手動の `git checkout -b worktree-foo` や
   * チームメイトの push など）、ブランチを黙ってリセットせず、明確なエラーで失敗する。以前の `-B` 形式では
   * そのブランチ固有のコミットが失われていた — レビュー #4073 参照。
   *
   * 【補足】大まかな流れ: スラッグ検証 → 既存パス/ブランチの確認 → worktree.root の封じ込め検証 →
   * exclude ルール追加 → `git worktree add` → hooks 設定・シンボリックリンク作成 →
   * （carryDirtyState なら）元チェックアウトのダーティ状態を持ち越し。
   * 途中で失敗した場合は、この呼び出しで作ったものだけを巻き戻す（gitAddStarted / checkoutCreatedByThisCall /
   * customExcludeRuleAdded のフラグで追跡）。
   */
  async createUserWorktree(
    slug: string,
    baseBranch?: string,
    options?: {
      symlinkDirectories?: readonly string[];
      /** Cancel before starting Git creation. Once started, finish setup. （Git での作成開始前なら中断する。開始後はセットアップを最後まで行う） */
      signal?: AbortSignal;
      /** The caller owns the pr-<N> shape (PR-backed startup). （呼び出し側が pr-<N> の形を所有する（PR 由来の起動）） */
      prBacked?: boolean;
      /**
       * Apply the source checkout's uncommitted changes (tracked staged +
       * unstaged, and untracked files) to the new worktree, so a session
       * starts from the same files the user has on disk. Fail-open per
       * step; no baseline commit is created.
       *
       * 日本語
       * 元チェックアウトの未コミット変更（追跡ファイルのステージ済み + 未ステージ、および未追跡ファイル）を新しい
       * ワークツリーに適用し、セッションがユーザーのディスク上と同じファイルから始まるようにする。
       * 各ステップは fail-open。ベースラインコミットは作らない。
       */
      carryDirtyState?: boolean;
      /**
       * Checkout to capture the dirty state from when it differs from
       * this service's root: the worktree is placed under the service
       * root's managed directory, but the session may live in another
       * checkout of the same repository whose HEAD differs from the
       * main checkout's. Defaults to the service root.
       *
       * 日本語
       * このサービスのルートと異なる場合に、ダーティ状態を取得する元のチェックアウト: ワークツリーはサービスルートの
       * 管理ディレクトリ配下に置かれるが、セッションは同じリポジトリの別のチェックアウト（HEAD がメインと異なる）に
       * いるかもしれない。既定はサービスのルート。
       */
      dirtyStateSource?: string;
      /**
       * Upper bound on the serialized carried-path list, for callers that
       * persist it in a size-capped record (the branch-preparation
       * journal). Above the bound the carry is skipped (fail-open to
       * committed state) so the record stays readable. Callers that write
       * no journal (handoff, POST /session) leave this unset and carry
       * any size — silently dropping a large overlay there would move the
       * session without the user's work.
       *
       * 日本語
       * シリアライズした持ち越しパス一覧の上限。サイズ上限のあるレコード（ブランチ準備ジャーナル）に永続化する
       * 呼び出し側向け。上限を超えると持ち越しをスキップし（fail-open でコミット済み状態）、レコードを読めるまま保つ。
       * ジャーナルを書かない呼び出し側（handoff、POST /session）は未設定のままにして任意のサイズを持ち越す —
       * そこで大きなオーバーレイを黙って落とすと、ユーザーの作業なしでセッションを移してしまうため。
       */
      maxCarriedPathsBytes?: number;
      /**
       * Create the worktree in detached HEAD instead of on a named
       * `worktree-<slug>` branch (Codex-style managed worktrees: several
       * sessions without polluting the branch list). The returned
       * `WorktreeInfo.branch` is `''` while detached.
       *
       * 日本語
       * 名前付きの `worktree-<slug>` ブランチではなく detached HEAD でワークツリーを作る（Codex 風の管理ワークツリー:
       * ブランチ一覧を汚さずに複数セッションを持てる）。detached の間、返される `WorktreeInfo.branch` は `''`。
       */
      detached?: boolean;
    },
  ): Promise<CreateWorktreeResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const validationError = GitWorktreeService.validateUserWorktreeSlug(
      slug,
      options?.prBacked === true ? { allowPrBackedShape: true } : undefined,
    );
    if (validationError) {
      debugLogger.warn(
        `createUserWorktree: invalid slug ${slug}: ${validationError}`,
      );
      return { success: false, error: validationError };
    }

    let gitAddStarted = false;
    let checkoutCreatedByThisCall = false;
    let customExcludeRuleAdded = false;
    try {
      const worktreesDir = this.getUserWorktreesDir();
      const worktreePath = path.join(worktreesDir, slug);

      if (await raceWithAbort(signal, () => fileExists(worktreePath))) {
        const error = `Worktree already exists at ${worktreePath}`;
        debugLogger.warn(`createUserWorktree: ${error}`);
        return { success: false, error };
      }

      const base =
        baseBranch ||
        (await raceWithAbort(signal, () => this.getCurrentBranch()));
      const detached = options?.detached === true;
      const branchName = detached ? '' : worktreeBranchForSlug(slug);

      if (!detached) {
        // Refuse to clobber a pre-existing branch with the same name. Use
        // `for-each-ref` prints the matching local ref. A forced reset here
        // could silently drop unmerged commits.
        // 同名の既存ブランチを壊さない。`for-each-ref` は一致するローカル ref を出力する。
        // ここで強制リセットすると、マージされていないコミットを黙って失いうる。
        const branchExists = await raceWithAbort(signal, () =>
          this.localBranchExists(branchName),
        );
        if (branchExists) {
          const error =
            `Cannot create worktree "${slug}": branch ${branchName} already exists. ` +
            `Choose a different name, or delete the branch first ` +
            `(e.g. \`git branch -d ${branchName}\`).`;
          debugLogger.warn(`createUserWorktree: ${error}`);
          return { success: false, error };
        }
      }

      const git = await raceWithAbort(signal, () => this.getGit());
      signal?.throwIfAborted();
      const rawGitDir = await raceWithAbort(signal, () =>
        git
          .raw(['rev-parse', '--absolute-git-dir'])
          .then((out) => out.trim())
          .catch(() => ''),
      );
      signal?.throwIfAborted();
      try {
        await assertWorktreeRootContainment(
          this.sourceRepoPath,
          worktreesDir,
          this.userWorktreeRoot,
          rawGitDir || undefined,
        );
      } catch (containmentError) {
        const message =
          containmentError instanceof Error
            ? containmentError.message
            : String(containmentError);
        debugLogger.warn(`createUserWorktree: ${message}`);
        return {
          success: false,
          error: message,
          code: 'invalid_worktree_root',
        };
      }
      await fs.mkdir(worktreesDir, { recursive: true });
      signal?.throwIfAborted();
      // Keep managed checkouts out of the parent repo's status and file walks.
      // 管理チェックアウトを親リポジトリの status やファイル走査から外す（exclude ルールを追加）。
      customExcludeRuleAdded = await this.ensureWorktreesGitignored(slug);
      signal?.throwIfAborted();

      gitAddStarted = true;
      await git.raw(
        detached
          ? ['worktree', 'add', '--detach', worktreePath, base]
          : ['worktree', 'add', '-b', branchName, worktreePath, base],
      );
      checkoutCreatedByThisCall = true;

      // Configure core.hooksPath so commits inside the worktree run the
      // main repo's hooks (the new worktree's .git directory has no hooks
      // of its own). Priority: .husky/ first (common for JS projects),
      // .git/hooks fallback. Mirrors claude-code's performPostCreationSetup.
      // Best-effort: hook failures must not abort worktree creation.
      // ワークツリー内のコミットがメインリポジトリのフックを実行するよう core.hooksPath を設定する
      // （新しいワークツリーの .git ディレクトリは自分のフックを持たない）。優先順位: まず .husky/（JS プロジェクトで一般的）、
      // 次に .git/hooks。claude-code の performPostCreationSetup に準拠。ベストエフォート: フック設定の失敗で
      // ワークツリー作成を中止してはならない。
      await this.configureHooksPath(worktreePath).catch((error) => {
        debugLogger.warn(
          `createUserWorktree: failed to configure core.hooksPath for ${slug}: ${error}`,
        );
      });

      // Phase D-2: symlink user-configured directories from the main
      // repo into the new worktree (e.g. node_modules) so the model can
      // run tests / builds without a fresh install. Same fail-open
      // policy as hooksPath — failures log and continue.
      // Phase D-2: ユーザーが設定したディレクトリ（例: node_modules）をメインリポジトリから新しいワークツリーに
      // シンボリックリンクし、モデルが新規インストールなしでテストやビルドを実行できるようにする。
      // hooksPath と同じ fail-open 方針 — 失敗はログを出して続行する。
      const symlinkPaths = options?.symlinkDirectories ?? [];
      if (symlinkPaths.length > 0) {
        await this.symlinkConfiguredDirectories(
          worktreePath,
          symlinkPaths,
        ).catch((error) => {
          debugLogger.warn(
            `createUserWorktree: symlinkConfiguredDirectories failed for ${slug}: ${error}`,
          );
        });
      }

      let carriedPaths: string[] | undefined;
      let carriedEntries: CarriedEntry[] | undefined;
      if (options?.carryDirtyState === true) {
        const captureService =
          options.dirtyStateSource !== undefined &&
          options.dirtyStateSource !== this.sourceRepoPath
            ? new GitWorktreeService(options.dirtyStateSource)
            : this;
        const dirtyState = await captureService.captureDirtyState();
        if (dirtyState.captureError !== null) {
          // Capturing the tracked overlay failed. An empty carry here is NOT
          // a clean source: refuse and remove the worktree rather than
          // relocate the session without the user's tracked edits. Scoped to
          // carry-requesting callers — setupWorktrees ignores captureError
          // and keeps its fail-open degrade.
          // 追跡オーバーレイの取得に失敗した。ここでの空の持ち越しはクリーンな元を意味しない: ユーザーの追跡編集なしで
          // セッションを移すのではなく、拒否してワークツリーを削除する。持ち越しを要求した呼び出し側に限った話で、
          // setupWorktrees は captureError を無視し fail-open な劣化を維持する。
          await this.removeWorktree(worktreePath).catch(() => undefined);
          if (customExcludeRuleAdded) {
            await this.removeCustomWorktreeExcludeRule(slug).catch(
              () => undefined,
            );
          }
          if (dirtyState.unmergedIndex) {
            // An in-progress merge/rebase (unmerged index) is a state the
            // user can clear, not a daemon fault: surface a typed refusal the
            // route maps to a readable 409 instead of a 500 (R12-1).
            // 進行中の merge/rebase（未マージの index）はユーザーが解消できる状態で daemon の障害ではない:
            // ルートが 500 ではなく読みやすい 409 に対応付けられる、型付きの拒否（code）を返す。
            return {
              success: false,
              code: 'worktree_merge_in_progress',
              error:
                'The workspace has an in-progress merge or rebase (unmerged files). ' +
                'Resolve or abort it before starting a worktree session.',
            };
          }
          // A genuine environment fault (held index.lock, read-only git dir)
          // keeps the hard refusal so a session is never relocated without
          // the user's tracked edits.
          // 本物の環境障害（保持された index.lock、読み取り専用 git ディレクトリ）は強い拒否を維持し、
          // ユーザーの追跡編集なしでセッションが移されることが決してないようにする。
          return {
            success: false,
            error: `Failed to capture the source checkout's dirty state: ${dirtyState.captureError}`,
          };
        }
        const overlay = [
          ...dirtyState.trackedFiles,
          ...dirtyState.removedPaths,
          ...dirtyState.untrackedFiles,
        ];
        // Byte length, not character count: the journal is written as
        // UTF-8 and its cap is in bytes, so non-ASCII paths must be
        // measured the way the reader will refuse them. Only journal-backed
        // callers set a bound; the handoff and POST /session carry any size.
        // 文字数ではなくバイト長: ジャーナルは UTF-8 で書かれ上限もバイト単位なので、非 ASCII パスは読み取り側が
        // 拒否するのと同じ方法で測る必要がある。上限を設定するのはジャーナルを使う呼び出し側だけで、
        // handoff と POST /session は任意のサイズを持ち越す。
        const bound = options.maxCarriedPathsBytes;
        if (
          bound !== undefined &&
          Buffer.byteLength(JSON.stringify(overlay), 'utf8') > bound
        ) {
          // Too large to persist in the preparation journal: skip the
          // carry rather than create a worktree no rollback can reap.
          // 準備ジャーナルに永続化するには大きすぎる: どのロールバックも回収できないワークツリーを作るのではなく、持ち越しをスキップする。
          debugLogger.warn(
            `createUserWorktree: dirty overlay too large to record for ${slug} ` +
              `(${overlay.length} paths); starting from committed state`,
          );
        } else {
          let createdUntracked: string[];
          try {
            createdUntracked = await this.applyDirtyState(
              worktreePath,
              dirtyState,
            );
          } catch (error) {
            if (error instanceof WorktreeDirtyCarryConflictError) {
              // The worktree was restored to committed state; remove it so
              // a failed carry leaves no checkout behind, and fail closed
              // rather than relocate the session without the user's work.
              // ワークツリーはコミット済み状態に戻されている。失敗した持ち越しがチェックアウトを残さないよう削除し、
              // ユーザーの作業なしでセッションを移すのではなく fail-closed にする。
              await this.removeWorktree(worktreePath).catch(() => undefined);
              if (customExcludeRuleAdded) {
                await this.removeCustomWorktreeExcludeRule(slug).catch(
                  () => undefined,
                );
              }
              return { success: false, error: error.message };
            }
            throw error;
          }
          // Record only what the carry actually applied: every tracked path
          // (the apply succeeded) plus the paths applyDirtyState created or
          // explicitly removed (untracked copies and file→directory deletions).
          // A skipped untracked entry (pre-existing destination or escaping
          // ancestor symlink) is not part of the overlay the rollback exempts.
          // 持ち越しが実際に適用したものだけを記録する: すべての追跡パス（適用は成功した）と、applyDirtyState が
          // 作成または明示的に削除したパス（未追跡コピーとファイル→ディレクトリの削除）。スキップされた未追跡エントリ
          // （既存の書き込み先や外へ出る祖先リンク）は、ロールバックが免除するオーバーレイに含めない。
          carriedPaths = [...dirtyState.trackedFiles, ...createdUntracked];
          // Content identities for the managed-session gate. A failure here
          // leaves carriedEntries absent (the gate then treats the overlay as
          // work and snapshots it) without affecting the prepared rollback,
          // which exempts by path in its never-attached context.
          // 管理セッションの判定用の内容の同一性。ここで失敗しても carriedEntries が未設定になるだけで（判定はオーバーレイを
          // 作業とみなしてスナップショットする）、準備済みロールバックには影響しない（未アタッチの文脈でパスにより免除するため）。
          carriedEntries = await computeCarriedIdentities(
            worktreePath,
            carriedPaths,
          ).catch((error) => {
            debugLogger.warn(
              `createUserWorktree: carried identity computation failed for ${slug}; ` +
                `the reaper will snapshot the overlay: ${error}`,
            );
            return undefined;
          });
        }
      }

      const worktree: WorktreeInfo = {
        id: slug,
        name: slug,
        path: worktreePath,
        branch: branchName,
        isActive: true,
        createdAt: Date.now(),
      };
      return { success: true, worktree, carriedPaths, carriedEntries };
    } catch (error) {
      if (checkoutCreatedByThisCall) {
        await this.removeWorktree(
          path.join(this.getUserWorktreesDir(), slug),
        ).catch(() => undefined);
      }
      if (customExcludeRuleAdded) {
        // Only strip the exclude rule when no checkout survives at the path.
        // A concurrent winner's checkout must keep its rule; the loser must
        // not remove it just because both callers appended the same line.
        // パスにチェックアウトが残っていない場合だけ exclude ルールを取り除く。並行して勝った側のチェックアウトは
        // ルールを保持する必要があり、負けた側は両者が同じ行を追記したというだけでそれを消してはならない。
        const wtDir = path.join(this.getUserWorktreesDir(), slug);
        const survivorExists = await fs
          .access(wtDir)
          .then(() => true)
          .catch(() => false);
        if (!survivorExists) {
          await this.removeCustomWorktreeExcludeRule(slug).catch(
            () => undefined,
          );
        }
      }
      if (!gitAddStarted) signal?.throwIfAborted();
      const message = `Failed to create worktree "${slug}": ${error instanceof Error ? error.message : 'Unknown error'}`;
      debugLogger.warn(`createUserWorktree: ${message}`);
      return { success: false, error: message };
    }
  }

  /**
   * Detaches a checkout at its current HEAD, releasing any branch it holds
   * so another checkout can check that branch out (git forbids the same
   * branch in two worktrees). Uncommitted changes survive the detach.
   * （チェックアウトを現在の HEAD で detach し、保持しているブランチを解放して別のチェックアウトがそのブランチを
   * チェックアウトできるようにする（git は同じブランチを 2 つのワークツリーで使うことを禁止する）。
   * 未コミットの変更は detach 後も残る。）
   */
  async detachCheckout(checkoutPath: string): Promise<void> {
    const { simpleGit } = await loadSimpleGit();
    await simpleGit(checkoutPath).env(gitEnv()).raw(['checkout', '--detach']);
  }

  /**
   * Checks out an existing branch in a checkout (handoff carry). Throws on
   * git's own refusals (dirty tree, branch checked out elsewhere) so the
   * caller can map them to a typed refusal. With `noOverwriteIgnore`, git
   * refuses (atomically, before any mutation) to overwrite a local ignored
   * file the branch tracks — the clean gate uses `git status`, which does not
   * see ignored files, so without this a handoff could silently destroy an
   * ignored file whose content is not in the object store.
   *
   * 日本語
   * チェックアウト内で既存のブランチをチェックアウトする（handoff の持ち越し）。git 自身の拒否（ダーティなツリー、
   * 他所でチェックアウト中のブランチ）では例外を投げ、呼び出し側が型付きの拒否に対応付けられるようにする。
   * `noOverwriteIgnore` を指定すると、git はブランチが追跡するローカルの ignored ファイルの上書きを（何も変更する前に
   * 原子的に）拒否する — 清浄性判定は ignored ファイルが見えない `git status` を使うので、これが無いと handoff が
   * オブジェクトストアに内容の無い ignored ファイルを黙って破壊しうる。
   */
  async checkoutBranchInCheckout(
    checkoutPath: string,
    branchName: string,
    options?: { noOverwriteIgnore?: boolean },
  ): Promise<void> {
    const { simpleGit } = await loadSimpleGit();
    const args = ['checkout'];
    if (options?.noOverwriteIgnore === true) {
      args.push('--no-overwrite-ignore');
    }
    args.push(branchName);
    await simpleGit(checkoutPath).env(gitEnv()).raw(args);
  }

  /**
   * Force-checkout a branch, discarding tracked working-tree changes.
   * Rollback-only: the caller must know the checkout's prior state was
   * clean (or a copy it can afford to lose). Judged by exit status, not
   * stderr presence (carryApplyErrorDetection): a silent non-zero exit must
   * reject, so the handoff rollback reports a failed restore truthfully
   * instead of claiming a force-restore that never happened (round-10 S19).
   *
   * 日本語
   * 追跡ファイルの作業ツリー変更を破棄してブランチを強制チェックアウトする。ロールバック専用: 呼び出し側は
   * チェックアウトの以前の状態がクリーン（または失ってもよいコピー）であると分かっていなければならない。
   * stderr の有無ではなく終了ステータスで判定する（carryApplyErrorDetection）: 黙った非 0 終了も reject させ、
   * handoff のロールバックが実際には起きていない強制復元を主張せず、復元失敗を正直に報告できるようにする。
   */
  async forceCheckoutBranch(
    checkoutPath: string,
    branchName: string,
  ): Promise<void> {
    const { simpleGit } = await loadSimpleGit();
    await simpleGit(checkoutPath, { errors: carryApplyErrorDetection })
      .env(gitEnv())
      .raw(['checkout', '-f', branchName]);
  }

  /**
   * Delete a local branch even when it carries unmerged commits.
   * Rollback-only: used to drop a branch this process just created.
   * （マージされていないコミットがあってもローカルブランチを削除する。ロールバック専用: このプロセスが作ったばかりのブランチを消すのに使う）
   */
  async deleteLocalBranch(branchName: string): Promise<void> {
    await (await this.getGit()).branch(['-D', branchName]);
  }

  /**
   * Captures a checkout's uncommitted tracked changes as a stash commit
   * without touching its working tree or index (`git stash create`).
   * Returns '' when there is nothing to capture (a clean tree exits 0 with no
   * output). Untracked files are not included — callers copy them separately
   * when needed. Judged by exit status, not stderr presence: a silent non-zero
   * exit (git 2.39.5 with a held index.lock writes nothing to either stream)
   * must throw, not resolve as '' — otherwise the handoff would relocate the
   * session without the worktree's tracked edits (R13-1).
   *
   * 日本語
   * チェックアウトの未コミットの追跡変更を、作業ツリーや index に触れずに stash コミットとして取得する（`git stash create`）。
   * 取得するものが無ければ '' を返す（クリーンなツリーは出力なしで終了コード 0）。未追跡ファイルは含まない —
   * 必要なら呼び出し側が別途コピーする。stderr の有無ではなく終了ステータスで判定する: 黙った非 0 終了
   * （index.lock 保持時の git 2.39.5 は両ストリームに何も書かない）は '' として resolve せず例外にしなければならない —
   * そうしないと handoff がワークツリーの追跡編集なしでセッションを移してしまう。
   */
  async createStashSnapshot(checkoutPath: string): Promise<string> {
    const { simpleGit } = await loadSimpleGit();
    const git = simpleGit(checkoutPath, {
      errors: carryApplyErrorDetection,
    }).env(gitEnv());
    return (await git.stash(['create'])).trim();
  }

  /**
   * Applies a stash commit snapshot in a checkout (`git stash apply`).
   * Throws WorktreeDirtyCarryConflictError when the 3-way apply conflicts
   * (detected by unmerged index entries — simple-git's raw mode may resolve
   * even on the non-zero exit), restoring the checkout to committed state
   * first so no conflict markers survive; when that restore itself fails
   * the error carries `restoreFailed` and the checkout may still hold the
   * markers, so the caller's rollback must not assume a clean checkout.
   * Any other apply failure (e.g. an unwritable index) also throws: the
   * handoff must never move the session without the user's work, so there
   * is no fail-open here.
   *
   * 日本語
   * チェックアウト内で stash コミットのスナップショットを適用する（`git stash apply`）。3-way 適用が衝突した場合
   * （未マージの index エントリで検出 — simple-git の raw モードは非 0 終了でも resolve しうる）は、まずチェックアウトを
   * コミット済み状態に戻してコンフリクトマーカーが残らないようにしてから WorktreeDirtyCarryConflictError を投げる。
   * その復元自体が失敗した場合、エラーは `restoreFailed` を持ちチェックアウトにはマーカーが残っているかもしれないので、
   * 呼び出し側のロールバックはクリーンなチェックアウトを仮定してはならない。その他の適用失敗（例: 書き込めない index）も
   * 例外を投げる: handoff はユーザーの作業なしでセッションを移してはならないので、ここに fail-open は無い。
   */
  async applyStashSnapshot(
    checkoutPath: string,
    snapshot: string,
  ): Promise<void> {
    const { simpleGit } = await loadSimpleGit();
    const git = simpleGit(checkoutPath, {
      errors: carryApplyErrorDetection,
    }).env(gitEnv());
    // Refuse BEFORE mutating: `git stash apply` silently overwrites a local
    // ignored-untracked file whose content lives in no object store, exits
    // 0, and leaves no unmerged entries — so neither the conflict nor the
    // error branch below would fire (R12-2). The checkout's
    // --no-overwrite-ignore guard does not cover this apply, and in the
    // detached-at-base shape no checkout runs at all. Intersect the
    // snapshot's tracked paths with the target's ignored-untracked set;
    // a hit (or a probe that cannot answer) fails closed as a conflict so
    // the route answers 409 and the file survives.
    // 変更する「前に」拒否する: `git stash apply` は、どのオブジェクトストアにも内容が無いローカルの ignored な未追跡
    // ファイルを黙って上書きし、終了コード 0 で未マージエントリも残さない — 下の衝突分岐もエラー分岐も発火しない。
    // チェックアウトの --no-overwrite-ignore ガードはこの apply を対象にせず、基点で detach した形ではチェックアウト自体が
    // 走らない。スナップショットの追跡パスとターゲットの ignored 未追跡パスの集合の共通部分を取り、一致があれば
    // （または答えられないプローブなら）衝突として fail-closed にし、ルートが 409 を返してファイルが残るようにする。
    let snapshotPathsRaw: string;
    try {
      snapshotPathsRaw = await git.raw([
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        `${snapshot}^1`,
        snapshot,
      ]);
    } catch (error) {
      throw new WorktreeDirtyCarryConflictError(
        `Cannot determine the stash snapshot's paths to guard ignored files: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { conflict: true },
      );
    }
    const snapshotPaths = snapshotPathsRaw.split('\0').filter(Boolean);
    if (snapshotPaths.length > 0) {
      // The snapshot's paths are repository-relative and `stash apply` writes
      // across the WHOLE repo, but checkoutPath may be a subdirectory: an
      // ls-files run there lists only that subtree, cwd-relative, so the two
      // probes would use different bases and scopes and miss the collision
      // (R15-1). Enumerate the ignored set from the repo root with --full-name
      // so both sides share one repository-relative, repo-wide basis.
      // スナップショットのパスはリポジトリ相対で `stash apply` はリポジトリ「全体」に書き込むが、checkoutPath は
      // サブディレクトリかもしれない: そこで実行した ls-files はそのサブツリーだけを cwd 相対で列挙するので、
      // 2 つのプローブの基点と範囲が食い違い衝突を見逃す。ignored 集合はリポジトリのルートから --full-name で列挙し、
      // 両側がリポジトリ相対・リポジトリ全体という同じ基準を共有するようにする。
      let targetTop: string;
      try {
        targetTop = (await git.raw(['rev-parse', '--show-toplevel'])).replace(
          /\n$/,
          '',
        );
        if (targetTop.length === 0) throw new Error('empty repository root');
      } catch (error) {
        throw new WorktreeDirtyCarryConflictError(
          `Cannot determine the target repository root to guard ignored files: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { conflict: true },
        );
      }
      const targetGit = simpleGit(targetTop).env(gitEnv());
      let ignoredRaw: string;
      try {
        ignoredRaw = await targetGit.raw([
          'ls-files',
          '--others',
          '--ignored',
          '--exclude-standard',
          '--full-name',
          '-z',
        ]);
      } catch (error) {
        throw new WorktreeDirtyCarryConflictError(
          `Cannot determine the checkout's ignored files to guard the stash apply: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { conflict: true },
        );
      }
      const ignoredPaths = ignoredRaw.split('\0').filter(Boolean);
      if (ignoredPaths.length > 0) {
        // On a case-insensitive filesystem a case-aliased snapshot path names
        // the same file as the ignored path (R15-3); fold case when the target
        // does so it is not missed by literal equality.
        // 大文字小文字を区別しないファイルシステムでは、大文字小文字だけ違うスナップショットのパスが ignored パスと
        // 同じファイルを指す。ターゲットが区別しない場合は大文字小文字を畳み、文字列の完全一致で見逃さないようにする。
        const ignoresCase = await this.targetIgnoresCase(targetGit);
        // Normalize Unicode to NFC so canonical-equivalent names (NFC `café`
        // vs NFD `cafe` + combining acute) compare equal: a normalization-
        // insensitive filesystem (macOS) treats them as one file (R16-2).
        // Folding is conservative — on a normalization-sensitive filesystem it
        // can only refuse a rare canonical-equivalent pair, never lose data.
        // Case is folded when the target folds it (R15-3).
        // Unicode を NFC に正規化し、正準等価な名前（NFC の `café` と、NFD の `cafe` + 結合アキュート）を等しく比較する:
        // 正規化を区別しないファイルシステム（macOS）はそれらを 1 つのファイルとして扱う。畳み込みは保守的 —
        // 正規化を区別するファイルシステムでは、まれな正準等価のペアを拒否しうるだけでデータは失わない。
        // 大文字小文字はターゲットが畳む場合に畳む。
        const norm = (p: string) => {
          const n = p.normalize('NFC');
          return ignoresCase ? n.toLowerCase() : n;
        };
        const snapshotSet = new Set(snapshotPaths.map(norm));
        const ignoredSet = new Set(ignoredPaths.map(norm));
        const ancestorsOf = (p: string): string[] => {
          const out: string[] = [];
          let sep = p.lastIndexOf('/');
          while (sep > 0) {
            const a = p.slice(0, sep);
            out.push(a);
            sep = a.lastIndexOf('/');
          }
          return out;
        };
        for (const ignoredPath of ignoredPaths) {
          const target = norm(ignoredPath);
          if (snapshotSet.has(target)) {
            throw new WorktreeDirtyCarryConflictError(
              `Stash snapshot would overwrite the ignored local file ${ignoredPath}`,
              { conflict: true },
            );
          }
          // A snapshot file at an ancestor directory would replace the very
          // directory that holds the ignored content (R15-2): exact-path
          // equality alone misses `secret` clobbering `secret/unique.txt`.
          // 祖先ディレクトリの位置にあるスナップショットのファイルは、ignored な内容を抱えるディレクトリそのものを
          // 置き換えてしまう: パスの完全一致だけでは `secret` が `secret/unique.txt` を潰すケースを見逃す。
          for (const ancestor of ancestorsOf(target)) {
            if (snapshotSet.has(ancestor)) {
              throw new WorktreeDirtyCarryConflictError(
                `Stash snapshot would replace the directory holding the ignored local file ${ignoredPath}`,
                { conflict: true },
              );
            }
          }
        }
        // The reverse direction (R16-1): an ignored regular FILE sitting at an
        // ancestor of a snapshot path would be replaced by the directory the
        // snapshot creates there — `secret/agent.txt` clobbering the ignored
        // file `secret`. Exact and forward-ancestor checks both miss it.
        // 逆方向: スナップショットのパスの祖先位置にある ignored な通常「ファイル」は、スナップショットがそこに作る
        // ディレクトリで置き換えられてしまう — `secret/agent.txt` が ignored ファイル `secret` を潰す。
        // 完全一致検査も順方向の祖先検査もこれを見逃す。
        for (const snapshotPath of snapshotPaths) {
          for (const ancestor of ancestorsOf(norm(snapshotPath))) {
            if (ignoredSet.has(ancestor)) {
              throw new WorktreeDirtyCarryConflictError(
                `Stash snapshot would replace the ignored local file ${ancestor} with a directory`,
                { conflict: true },
              );
            }
          }
        }
        // Filesystem-identity check (R17-1, R18-1): string folding (NFC + case)
        // cannot replicate every alias a filesystem treats as one path — macOS
        // folds final sigma `ς` to `σ`, which toLowerCase leaves distinct. Ask
        // the target FS directly via device+inode, and cover the ancestor
        // relationships too, since an alias can sit on a parent path rather
        // than the full path. This catches any FS-specific alias the string
        // comparison misses, without maintaining a Unicode fold table.
        // ファイルシステム上の同一性検査: 文字列の畳み込み（NFC + 大文字小文字）では、ファイルシステムが同じパスとして
        // 扱うすべての別名を再現できない — macOS は語末シグマ `ς` を `σ` に畳むが、toLowerCase では別のまま。
        // デバイス + inode でターゲットのファイルシステムに直接問い合わせ、別名は完全パスではなく親パスにある場合もあるので
        // 祖先関係もカバーする。Unicode の畳み込み表を保守せずに、文字列比較が見逃すファイルシステム固有の別名を捕捉できる。
        const statTarget = (p: string) =>
          fs.stat(path.join(targetTop, p)).catch(() => null);
        const keyOf = (st: { dev: number; ino: number }) =>
          `${st.dev}:${st.ino}`;
        // Inodes of ignored regular files, and of the directories that hold
        // ignored content (so a snapshot file resolving to such a directory is
        // caught even when the alias is on the directory name).
        // ignored な通常ファイルの inode と、ignored な内容を抱えるディレクトリの inode（別名がディレクトリ名に
        // ある場合でも、そのようなディレクトリに解決されるスナップショットのファイルを捕捉するため）。
        const ignoredFileIdentity = new Map<string, string>();
        const ignoredDirIdentity = new Set<string>();
        for (const ignoredPath of ignoredPaths) {
          const st = await statTarget(ignoredPath);
          if (st && st.isFile()) {
            ignoredFileIdentity.set(keyOf(st), ignoredPath);
          }
          for (const ancestor of ancestorsOf(ignoredPath)) {
            const ast = await statTarget(ancestor);
            if (ast && ast.isDirectory()) {
              ignoredDirIdentity.add(keyOf(ast));
            }
          }
        }
        for (const snapshotPath of snapshotPaths) {
          const st = await statTarget(snapshotPath);
          if (st) {
            // The snapshot path itself aliases an ignored file (overwrite) or
            // a directory holding ignored content (file replaces directory).
            // スナップショットのパス自体が ignored ファイルの別名（上書き）か、ignored な内容を抱えるディレクトリの別名
            // （ファイルがディレクトリを置き換える）になっている。
            if (st.isFile()) {
              const hit = ignoredFileIdentity.get(keyOf(st));
              if (hit !== undefined) {
                throw new WorktreeDirtyCarryConflictError(
                  `Stash snapshot would overwrite the ignored local file ${hit}`,
                  { conflict: true },
                );
              }
            } else if (st.isDirectory() && ignoredDirIdentity.has(keyOf(st))) {
              throw new WorktreeDirtyCarryConflictError(
                `Stash snapshot would replace a directory holding ignored local content at ${snapshotPath}`,
                { conflict: true },
              );
            }
          }
          // An ancestor of the snapshot path that aliases an ignored regular
          // file would be replaced by the directory the snapshot creates there
          // (the full snapshot path cannot stat through a file, so check each
          // ancestor's identity directly).
          // スナップショットのパスの祖先が ignored な通常ファイルの別名なら、スナップショットがそこに作るディレクトリで
          // 置き換えられてしまう（完全なスナップショットパスはファイルを通して stat できないので、各祖先の同一性を直接検査する）。
          for (const ancestor of ancestorsOf(snapshotPath)) {
            const ast = await statTarget(ancestor);
            if (ast && ast.isFile()) {
              const hit = ignoredFileIdentity.get(keyOf(ast));
              if (hit !== undefined) {
                throw new WorktreeDirtyCarryConflictError(
                  `Stash snapshot would replace the ignored local file ${hit} with a directory`,
                  { conflict: true },
                );
              }
            }
          }
        }
      }
    }
    let applyError: unknown;
    try {
      await git.raw(['stash', 'apply', snapshot]);
    } catch (error) {
      applyError = error;
    }
    let unmergedRaw: string | null = null;
    try {
      unmergedRaw = await git.raw(['ls-files', '-u']);
    } catch {
      unmergedRaw = null;
    }
    const unmerged = (unmergedRaw ?? '').trim();
    if (unmerged.length > 0) {
      // Do not swallow the restore's own failure: if reset cannot run
      // (locked index, read-only git dir) the checkout keeps the conflict
      // markers, and the error must not claim it was restored — the
      // caller's rollback needs to know the checkout may still be dirty.
      // 復元自体の失敗を握りつぶさない: reset が実行できない（index ロック、読み取り専用 git ディレクトリ）と
      // チェックアウトにコンフリクトマーカーが残るので、エラーは復元したと主張してはならない —
      // 呼び出し側のロールバックはチェックアウトがまだダーティかもしれないことを知る必要がある。
      let restoreError: unknown;
      try {
        await git.raw(['reset', '--hard', 'HEAD']);
      } catch (error) {
        restoreError = error;
      }
      const restoreNote =
        restoreError !== undefined
          ? ` (restore to committed state also failed: ${
              restoreError instanceof Error
                ? restoreError.message
                : String(restoreError)
            })`
          : '';
      throw new WorktreeDirtyCarryConflictError(
        `Stash snapshot conflicted with the checkout: ${
          applyError instanceof Error ? applyError.message : 'merge conflict'
        }` + restoreNote,
        { restoreFailed: restoreError !== undefined },
      );
    }
    if (applyError || unmergedRaw === null) {
      // A non-conflict apply failure (e.g. an unwritable index), or an index
      // state that could not be read to confirm a clean apply: the handoff
      // must not move the session without the user's work. Fail closed —
      // unlike the worktree-creation path, there is no fail-open here.
      // 衝突以外の適用失敗（例: 書き込めない index）、またはクリーンな適用を確認するための index 状態が読めなかった:
      // handoff はユーザーの作業なしでセッションを移してはならない。fail-closed —
      // ワークツリー作成の経路と違い、ここに fail-open は無い。
      throw new WorktreeDirtyCarryConflictError(
        applyError
          ? `Stash snapshot failed to apply: ${
              applyError instanceof Error
                ? applyError.message
                : String(applyError)
            }`
          : 'Stash snapshot applied but the index state could not be read to confirm a clean apply',
        { conflict: false },
      );
    }
  }

  /**
   * Whether the target filesystem folds path case, so a case-aliased snapshot
   * path names the same file as an ignored path (R15-3). Reads git's own
   * `core.ignorecase` record first (true on case-insensitive filesystems such
   * as macOS/Windows); when it is unset/false, probes the target FS directly
   * by creating a temp file in the git dir (same filesystem, outside the
   * working tree) and checking whether a case-variant of its name resolves to
   * the same inode. Best-effort: a probe that cannot run answers false, which
   * only skips case-folding on a filesystem that reports itself case-sensitive.
   *
   * 日本語
   * ターゲットのファイルシステムがパスの大文字小文字を畳む（区別しない）か。畳む場合、大文字小文字だけ違う
   * スナップショットのパスが ignored パスと同じファイルを指す。まず git 自身の `core.ignorecase` の記録を読む
   * （macOS/Windows など大文字小文字を区別しないファイルシステムでは true）。未設定/false の場合は、git ディレクトリ
   * （同じファイルシステムで作業ツリーの外）に一時ファイルを作り、名前の大文字小文字違いが同じ inode に解決されるかを
   * 調べてターゲットのファイルシステムを直接プローブする。ベストエフォート: 実行できないプローブは false を返し、
   * 自らを大文字小文字区別ありと報告するファイルシステムで畳み込みを省くだけになる。
   */
  private async targetIgnoresCase(git: SimpleGit): Promise<boolean> {
    try {
      const configured = (
        await git.raw(['config', '--bool', 'core.ignorecase'])
      ).trim();
      if (configured === 'true') return true;
    } catch {
      // Unset or unreadable: fall through to the filesystem probe.
      // 未設定または読めない: ファイルシステムのプローブへ進む。
    }
    try {
      const gitDir = (
        await git.raw(['rev-parse', '--absolute-git-dir'])
      ).trim();
      if (gitDir.length === 0) return false;
      const stamp = `${process.pid}-${Date.now()}`;
      const lower = path.join(gitDir, `qwen-case-probe-${stamp}-a`);
      const upper = path.join(gitDir, `qwen-case-probe-${stamp}-A`);
      await fs.writeFile(lower, '');
      try {
        const a = await fs.stat(lower);
        const b = await fs.stat(upper).catch(() => null);
        return b !== null && a.dev === b.dev && a.ino === b.ino;
      } finally {
        await fs.rm(lower, { force: true }).catch(() => undefined);
      }
    } catch {
      return false;
    }
  }

  /**
   * Turns a detached worktree into a named branch at its current HEAD
   * ("Create branch here", Codex parity). Throws when the checkout is not
   * detached or the branch name is already taken — callers validate first
   * and map the failure to a typed refusal. A post-checkout hook failure
   * after the switch succeeded is NOT a failure: the branch exists and
   * the checkout sits on it, so callers must record it (treating it as
   * "no branch" would leave the sidecar naming a state that no longer
   * exists and wedge every later handoff in worktree_branch_mismatch).
   *
   * 日本語
   * detached なワークツリーを、現在の HEAD の位置で名前付きブランチにする（「ここにブランチを作成」、Codex 相当の機能）。
   * チェックアウトが detached でないか、ブランチ名が既に使われていれば例外を投げる — 呼び出し側は先に検証し、
   * 失敗を型付きの拒否に対応付ける。切り替え成功「後」の post-checkout フックの失敗は失敗ではない: ブランチは存在し
   * チェックアウトはその上にあるので、呼び出し側はそれを記録しなければならない（「ブランチなし」と扱うと、サイドカーが
   * もう存在しない状態を示し続け、以降のすべての handoff が worktree_branch_mismatch で行き詰まる）。
   */
  async createWorktreeBranch(
    worktreePath: string,
    branchName: string,
  ): Promise<void> {
    const { simpleGit } = await loadSimpleGit();
    const wtGit = simpleGit(worktreePath).env(gitEnv());
    const symbolic = (
      await wtGit.revparse(['--symbolic-full-name', 'HEAD'])
    ).trim();
    if (symbolic !== 'HEAD') {
      throw new Error(`Worktree at ${worktreePath} is not detached`);
    }
    if (await this.localBranchExists(branchName)) {
      throw new Error(`Branch ${branchName} already exists`);
    }
    try {
      await wtGit.raw(['switch', '-c', branchName]);
    } catch (error) {
      // `switch -c` moves the checkout BEFORE the post-checkout hook runs.
      // If the checkout now sits on the new branch, the operation's goal
      // is achieved even though the hook threw. Compare on the bare name:
      // a same-named tag would make `--abbrev-ref` report `heads/<name>`,
      // rethrowing after a switch that actually landed.
      // `switch -c` は post-checkout フックの実行「前に」チェックアウトを移動する。チェックアウトが新しいブランチ上に
      // あれば、フックが例外を投げても操作の目的は達成されている。素の名前で比較する: 同名タグがあると `--abbrev-ref` が
      // `heads/<name>` と報告し、実際には成功した切り替えの後に例外を再送出してしまうため。
      const now = bareBranchName(
        (
          await wtGit.revparse(['--symbolic-full-name', 'HEAD']).catch(() => '')
        ).trim(),
      );
      if (now !== branchName) throw error;
    }
  }

  /**
   * Configures `core.hooksPath` inside `worktreePath` to point at the main
   * repository's hooks directory. Prefers `.husky/` over `.git/hooks/` to
   * match the convention most JS projects use (husky's prepare script
   * configures `core.hooksPath=.husky` in the main repo).
   *
   * Skips the `git config` write subprocess when the value already
   * matches the desired one — common when this method runs against a
   * worktree that already inherits the same `core.hooksPath` from a
   * prior creation cycle. The probe read itself is still a subprocess
   * (claude-code's `parseGitConfigValue` reads the config file
   * directly to avoid even that, but the read runs once per worktree
   * creation so the extra ~14ms isn't worth the file-parsing complexity).
   *
   * 日本語
   * `worktreePath` 内の `core.hooksPath` をメインリポジトリのフックディレクトリに向ける。多くの JS プロジェクトの
   * 慣例に合わせ、`.git/hooks/` より `.husky/` を優先する（husky の prepare スクリプトはメインリポジトリで
   * `core.hooksPath=.husky` を設定する）。
   *
   * 値が既に望む値と一致していれば `git config` の書き込みサブプロセスを省く — 以前の作成サイクルから同じ
   * `core.hooksPath` を継承しているワークツリーに対して実行するとよく起きる。確認の読み取り自体はサブプロセスのまま
   * （claude-code の `parseGitConfigValue` はそれも避けるため設定ファイルを直接読むが、読み取りはワークツリー作成ごとに
   * 1 回なので、約 14ms のためにファイル解析の複雑さを持ち込む価値はない）。
   */
  private async configureHooksPath(worktreePath: string): Promise<void> {
    // .husky/ is the convention for JS projects; check it first.
    // .husky/ は JS プロジェクトの慣例なので最初に確認する。
    const huskyPath = path.join(this.sourceRepoPath, '.husky');
    let hooksPath: string | null = null;
    try {
      await fs.stat(huskyPath);
      hooksPath = huskyPath;
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) {
        debugLogger.warn(
          `configureHooksPath: cannot stat ${huskyPath}: ${error}`,
        );
      }
    }

    // Fall back to the canonical hooks dir. Construct `<sourceRepoPath>/.git/hooks`
    // assumes `.git` is a directory — but when Qwen itself is launched
    // from a linked worktree, `.git` is a FILE pointing at the real
    // gitdir, and the constructed path ENOTDIRs. Use `git rev-parse
    // --git-common-dir` to get the canonical hooks parent regardless
    // of worktree/non-worktree shape. (PR #4174 review #3259975237.)
    // 正規のフックディレクトリにフォールバックする。`<sourceRepoPath>/.git/hooks` を組み立てる方法は `.git` が
    // ディレクトリであることを前提とする — しかし Qwen 自体がリンクされたワークツリーから起動されると `.git` は本当の
    // gitdir を指す「ファイル」で、組み立てたパスは ENOTDIR になる。ワークツリーかどうかに関係なく正規のフックの親を
    // 得るため `git rev-parse --git-common-dir` を使う。
    if (!hooksPath) {
      try {
        const commonDir = (
          await (await this.getGit()).raw(['rev-parse', '--git-common-dir'])
        ).trim();
        const resolvedCommonDir = path.isAbsolute(commonDir)
          ? commonDir
          : path.resolve(this.sourceRepoPath, commonDir);
        const candidate = path.join(resolvedCommonDir, 'hooks');
        await fs.stat(candidate);
        hooksPath = candidate;
      } catch (error) {
        if (!(isNodeError(error) && error.code === 'ENOENT')) {
          debugLogger.warn(
            `configureHooksPath: cannot resolve git common hooks dir: ${error}`,
          );
        }
      }
    }
    if (!hooksPath) return;

    const { simpleGit } = await loadSimpleGit();
    const worktreeGit = simpleGit(worktreePath, {
      unsafe: { allowUnsafeHooksPath: true },
    });
    let existing = '';
    try {
      // Saves the write subprocess when value already matches. The probe
      // read is also a subprocess — claude-code skips even that via
      // parseGitConfigValue, but the read runs once per worktree
      // creation so the extra ~14ms isn't worth the file-parser tax.
      // 値が既に一致していれば書き込みサブプロセスを省ける。確認の読み取りもサブプロセス — claude-code は
      // parseGitConfigValue でそれも省くが、読み取りはワークツリー作成ごとに 1 回なので、約 14ms のために
      // ファイル解析器を持ち込む価値はない。
      existing = (
        await worktreeGit.raw(['config', '--local', 'core.hooksPath'])
      ).trim();
    } catch {
      // Key not set — empty string means "proceed with the write".
      // キーが未設定 — 空文字は「書き込みに進む」を意味する。
    }
    // Only write when the key is unset. A non-empty existing value is
    // either inherited (system / global / local config from the user
    // or from a previous Qwen run) or an explicit user policy override
    // — in both cases overwriting silently replaces the user's choice.
    // (PR #4174 review #3259975242.)
    // キーが未設定のときだけ書き込む。空でない既存値は、継承されたもの（ユーザーや以前の Qwen 実行による
    // system / global / local 設定）か、ユーザーによる明示的な方針の上書きのどちらか — どちらの場合も
    // 上書きするとユーザーの選択を黙って置き換えてしまう。
    if (existing === '') {
      await worktreeGit.raw(['config', 'core.hooksPath', hooksPath]);
    } else if (existing !== hooksPath) {
      debugLogger.debug(
        `configureHooksPath: preserving existing core.hooksPath=${existing} ` +
          `(Qwen would have set it to ${hooksPath})`,
      );
    }
  }

  /**
   * Phase D-2 symlink loop. For each configured directory under the main
   * repository, creates a symbolic link from the new worktree to the
   * main-repo location (`<worktreePath>/<dir>` → `<repoRoot>/<dir>`).
   *
   * Fail-open semantics — the worktree IS already on disk and usable by
   * the time this runs, so a symlink failure must NOT abort the parent
   * `createUserWorktree` call. Per-entry failures are logged at debug or
   * warn level depending on cause:
   *
   * - **ENOENT on source** (the main repo does not have the directory):
   *   debug log, skip. Typical for users who configure `node_modules`
   *   but launch from a fresh clone where `npm install` hasn't run yet.
   * - **EEXIST on destination** (something already lives at the symlink
   *   target inside the worktree): debug log, skip. No overwrite; the
   *   existing content (whether file, dir, or stale link) wins.
   * - **Absolute path or path traversal in the configured value**:
   *   warn log, skip the entry. Configured values must stay relative to
   *   the repo root to prevent a setting from redirecting writes onto
   *   `/etc`, `~`, or anywhere outside the repo subtree.
   * - **Other I/O errors**: warn log, continue to the next entry.
   *
   * Mirrors claude-code's `symlinkDirectories` helper (utils/worktree.ts).
   *
   * 日本語
   * Phase D-2 のシンボリックリンク作成ループ。メインリポジトリ配下の設定された各ディレクトリについて、新しい
   * ワークツリーからメインリポジトリ側の場所へのシンボリックリンクを作る（`<worktreePath>/<dir>` → `<repoRoot>/<dir>`）。
   *
   * fail-open の方針 — これが走る時点でワークツリーは既にディスク上にあり使える状態なので、リンク作成の失敗で親の
   * `createUserWorktree` 呼び出しを中止してはならない。エントリごとの失敗は原因に応じて debug か warn でログを出す:
   *
   * - **リンク元で ENOENT**（メインリポジトリにそのディレクトリが無い）: debug ログ、スキップ。`node_modules` を設定したが
   *   まだ `npm install` していない新規クローンから起動したユーザーによくある。
   * - **リンク先で EEXIST**（ワークツリー内のリンク先に既に何かある）: debug ログ、スキップ。上書きしない。
   *   既存の内容（ファイル、ディレクトリ、古いリンクのいずれでも）が優先される。
   * - **設定値が絶対パスまたはパストラバーサル**: warn ログ、そのエントリをスキップ。設定によって書き込みが `/etc` や `~`、
   *   リポジトリのサブツリー外に向けられるのを防ぐため、設定値はリポジトリルートからの相対でなければならない。
   * - **その他の I/O エラー**: warn ログ、次のエントリへ続行。
   *
   * claude-code の `symlinkDirectories` ヘルパー（utils/worktree.ts）に準拠。
   */
  private async symlinkConfiguredDirectories(
    worktreePath: string,
    configured: readonly string[],
  ): Promise<void> {
    // Loop-invariant canonical paths, hoisted out of the per-entry loop.
    //
    // We must `fs.realpath` the repo root (rather than `path.resolve`,
    // which is purely lexical) so every containment check below compares
    // canonical paths to canonical paths. The post-stat `realSource =
    // fs.realpath(sourceAbs)` produces a canonical path, and on any
    // system where the repo path contains a symlink component (macOS
    // `/tmp → /private/tmp` is ubiquitous; user-symlinked source trees on
    // Linux/Windows too) the lexical `path.resolve(sourceRepoPath)` does
    // not share a prefix with that canonical realpath. Without this hoist
    // `isWithinRoot(realSource, repoRootAbs)` silently rejects EVERY
    // configured entry — cf. PR #4381 round 8 regression.
    // ループ不変の正規パスを、エントリごとのループの外に出しておく。
    //
    // リポジトリルートは（純粋に字句的な `path.resolve` ではなく）`fs.realpath` しなければならず、これにより下の
    // すべての封じ込め検査が正規パス同士の比較になる。stat 後の `realSource = fs.realpath(sourceAbs)` は正規パスを返すが、
    // リポジトリのパスにシンボリックリンクの要素を含むシステム（macOS の `/tmp → /private/tmp` はどこにでもある。
    // Linux/Windows でもユーザーがリンクしたソースツリーがある）では、字句的な `path.resolve(sourceRepoPath)` は
    // その正規の realpath と接頭辞を共有しない。これを外に出さないと `isWithinRoot(realSource, repoRootAbs)` が
    // 設定されたすべてのエントリを黙って拒否してしまう — PR #4381 の第 8 ラウンドの退行を参照。
    let repoRootAbs: string;
    try {
      repoRootAbs = await fs.realpath(this.sourceRepoPath);
    } catch {
      // realpath of a non-existent / inaccessible repo root is fatal for
      // the symlink loop's containment checks (we can't validate against
      // a path we can't canonicalise). Bail out — the worktree itself is
      // already on disk so this is non-destructive; we just skip the
      // opt-in symlink step.
      // 存在しない/アクセスできないリポジトリルートの realpath 失敗は、リンクループの封じ込め検査にとって致命的
      // （正規化できないパスに対しては検証できない）。中止する — ワークツリー自体は既にディスク上にあるので破壊的ではなく、
      // 任意のリンク作成ステップを省くだけ。
      debugLogger.warn(
        `symlinkConfiguredDirectories: cannot realpath sourceRepoPath "${this.sourceRepoPath}", skipping all entries`,
      );
      return;
    }
    const gitDirAbs = path.join(repoRootAbs, '.git');
    const qwenDirAbs = path.join(repoRootAbs, '.qwen');
    const worktreesDirAbs = path.join(
      repoRootAbs,
      ...this.userWorktreeRoot.segments,
    );
    const realWorktreesDirAbs = await fs
      .realpath(worktreesDirAbs)
      .catch(() => worktreesDirAbs);
    // Same canonical-vs-canonical requirement for the dest side. The
    // worktree was just created by `git worktree add`, so the path
    // should exist; fall back to the input path on realpath error so a
    // weird-but-extant worktree path doesn't deadlock the whole loop.
    // リンク先側にも同じ「正規パス同士」の要件がある。ワークツリーは `git worktree add` で作ったばかりなので
    // パスは存在するはず。realpath エラー時は入力パスにフォールバックし、変わってはいるが実在するワークツリーパスで
    // ループ全体が行き詰まらないようにする。
    const realWorktreePath = await fs
      .realpath(worktreePath)
      .catch(() => worktreePath);

    for (const raw of configured) {
      if (typeof raw !== 'string' || raw.length === 0) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: skipping non-string / empty entry: ${JSON.stringify(raw)}`,
        );
        continue;
      }

      // Reject absolute paths and any traversal-prone form. Resolve first
      // to catch `./foo/../../etc` style escapes that look relative.
      // 絶対パスとトラバーサルしうる形を拒否する。相対に見える `./foo/../../etc` のような脱出を捕まえるため先に resolve する。
      if (path.isAbsolute(raw)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing absolute path "${raw}"`,
        );
        continue;
      }
      // Reject any literal `..` segment up front. The post-resolve
      // `isWithinRoot` check below would still accept `foo/../bar`
      // (resolves to `bar`, which is inside the repo), but the public
      // contract — settingsSchema description, docs/users/features/
      // worktree.md, WorktreeSettings JSDoc — promises rejection of
      // any entry containing `..`. Enforce that promise here.
      // 文字どおりの `..` 区切りを最初に拒否する。下の resolve 後の `isWithinRoot` 検査は `foo/../bar`（`bar` に解決され
      // リポジトリ内）を受け入れてしまうが、公開された約束 — settingsSchema の説明、docs/users/features/worktree.md、
      // WorktreeSettings の JSDoc — は `..` を含むエントリの拒否を約束している。ここでその約束を守る。
      if (raw.split(/[\\/]/).includes('..')) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — contains '..' segment`,
        );
        continue;
      }
      const sourceAbs = path.resolve(repoRootAbs, raw);
      if (sourceAbs === repoRootAbs) {
        // `""` / `"."` / `"./"` etc. — pointless and would alias the
        // entire repo into itself. Reject explicitly so the path-prefix
        // checks below don't have to handle this degenerate case.
        // `""` / `"."` / `"./"` など — 無意味で、リポジトリ全体をそれ自身の中に別名化してしまう。
        // 下のパス接頭辞検査がこの退化したケースを扱わずに済むよう明示的に拒否する。
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing empty / repo-root path "${raw}"`,
        );
        continue;
      }
      if (!isWithinRoot(sourceAbs, repoRootAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — resolves outside repo root (${sourceAbs} vs ${repoRootAbs})`,
        );
        continue;
      }

      // Refuse to symlink git-internal paths into the worktree. `.git`
      // would silently break commits / status / diff inside the
      // worktree (the worktree's own gitlink file points at the parent
      // common-dir, and a symlink would shadow it). The whole `.qwen`
      // tree is also off-limits: linking `.qwen` (parent) would
      // recursively pull `.qwen/worktrees` into the new worktree,
      // recreating the loop; linking `.qwen/worktrees` directly
      // creates the same loop more obviously; and `.qwen/projects`
      // / `.qwen/tmp` are CLI metadata users have no legitimate
      // reason to share across worktrees.
      // `gitDirAbs` / `qwenDirAbs` are canonical (derived from the
      // realpath'd `repoRootAbs` hoisted above the loop), so these
      // comparisons stay consistent with the post-stat realpath check.
      // git 内部のパスをワークツリーにリンクすることを拒否する。`.git` はワークツリー内のコミット/status/diff を黙って
      // 壊す（ワークツリー自身の gitlink ファイルは親の common-dir を指しており、リンクがそれを覆い隠す）。
      // `.qwen` ツリー全体も禁止: `.qwen`（親）をリンクすると `.qwen/worktrees` が再帰的に新しいワークツリーに取り込まれ
      // ループが再現される。`.qwen/worktrees` を直接リンクすればより明白に同じループができる。`.qwen/projects` /
      // `.qwen/tmp` は CLI のメタデータで、ワークツリー間で共有する正当な理由は無い。
      // `gitDirAbs` / `qwenDirAbs` は正規パス（ループの外で realpath 済みの `repoRootAbs` から導出）なので、
      // これらの比較は stat 後の realpath 検査と一貫している。
      if (isWithinRoot(sourceAbs, gitDirAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing git-internal path "${raw}"`,
        );
        continue;
      }
      if (isWithinRoot(sourceAbs, qwenDirAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — ` +
            `the .qwen tree is CLI-managed; symlinking any of it could ` +
            `create a worktrees-inside-worktrees loop or alias CLI metadata.`,
        );
        continue;
      }
      if (
        isWithinRoot(sourceAbs, worktreesDirAbs) ||
        isWithinRoot(worktreesDirAbs, sourceAbs)
      ) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — ` +
            `overlaps configured worktree root "${this.userWorktreeRoot.normalized}"`,
        );
        continue;
      }

      // Confirm the source exists. We don't insist on it being a directory
      // specifically — `node_modules` is canonically a dir, but a user
      // who wants to share a single file (`.env`, `secrets.json`) via
      // `symlinkDirectories` should still get the link.
      // リンク元が存在することを確認する。ディレクトリであることまでは要求しない — `node_modules` は通常ディレクトリだが、
      // `symlinkDirectories` で単一ファイル（`.env`, `secrets.json`）を共有したいユーザーにもリンクを作る。
      let sourceStat: { isDirectory: () => boolean } | null = null;
      try {
        sourceStat = await fs.stat(sourceAbs);
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') {
          debugLogger.debug(
            `symlinkConfiguredDirectories: source missing, skipping: ${sourceAbs}`,
          );
        } else {
          debugLogger.warn(
            `symlinkConfiguredDirectories: cannot stat ${sourceAbs}: ${error}`,
          );
        }
        continue;
      }

      // Resolve through any symlinks in the source path and RE-RUN the
      // containment + blocklist checks against the realpath. The lexical
      // checks above only see `path.resolve(repoRoot, raw)` — they can't
      // tell that `<repo>/node_modules` is actually a symlink chaining
      // into `.git`, an outside dir, or `.qwen`. Without this step a
      // committed-or-out-of-band source symlink bypasses every guard the
      // lexical loop set up. Use the realpath as the symlink target so
      // the new link points canonically rather than preserving the chain.
      // リンク元パス中のシンボリックリンクを解決し、realpath に対して封じ込め + 禁止リスト検査を「再実行」する。
      // 上の字句的な検査は `path.resolve(repoRoot, raw)` しか見ないので、`<repo>/node_modules` が実は `.git`、
      // 外部ディレクトリ、`.qwen` へ連鎖するシンボリックリンクであることを判別できない。このステップが無いと、
      // コミットされた（または外部で作られた）リンク元のシンボリックリンクが字句ループの全ガードを素通りする。
      // 新しいリンクが連鎖を保たず正規の場所を指すよう、realpath をリンク先として使う。
      let realSource: string;
      try {
        realSource = await fs.realpath(sourceAbs);
      } catch (error) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: cannot realpath source "${sourceAbs}": ${error}`,
        );
        continue;
      }
      if (!isWithinRoot(realSource, repoRootAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — real source ${realSource} escapes repo root ${repoRootAbs}`,
        );
        continue;
      }
      if (isWithinRoot(realSource, gitDirAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — real source ${realSource} resolves inside .git`,
        );
        continue;
      }
      if (isWithinRoot(realSource, qwenDirAbs)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — real source ${realSource} resolves inside .qwen`,
        );
        continue;
      }
      if (
        isWithinRoot(realSource, worktreesDirAbs) ||
        isWithinRoot(worktreesDirAbs, realSource) ||
        isWithinRoot(realSource, realWorktreesDirAbs) ||
        isWithinRoot(realWorktreesDirAbs, realSource)
      ) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — real source ${realSource} overlaps configured worktree root "${this.userWorktreeRoot.normalized}"`,
        );
        continue;
      }

      const destAbs = path.join(worktreePath, raw);

      // Ensure the parent directory of `destAbs` exists. For top-level
      // entries (`node_modules`) this is a no-op against the worktree
      // root, but for nested values (`tools/cache`) we may need to
      // create the intermediate dirs first — git worktree add does NOT
      // create them.
      // `destAbs` の親ディレクトリが存在することを保証する。トップレベルのエントリ（`node_modules`）では
      // ワークツリーのルートに対して何もしないが、ネストした値（`tools/cache`）では先に中間ディレクトリを作る必要がある —
      // git worktree add はそれらを作らない。
      try {
        await fs.mkdir(path.dirname(destAbs), { recursive: true });
      } catch (error) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: cannot mkdir parent of ${destAbs}: ${error}`,
        );
        continue;
      }

      // Sibling-drift defense to the round-7 source-side realpath check:
      // `path.join(worktreePath, raw)` is lexical too. If `git worktree
      // add` materialized a committed symlink under the worktree
      // (e.g. HEAD ships `tools → /etc`), then the OS-side resolution
      // of `<worktree>/tools/cache` traverses through the committed
      // symlink and our `fs.mkdir` / `fs.symlink` write OUTSIDE the
      // worktree. Realpath the dest parent and refuse if it escapes.
      // 第 7 ラウンドのリンク元側 realpath 検査に対応する、リンク先側のずれへの防御: `path.join(worktreePath, raw)` も
      // 字句的。`git worktree add` がワークツリー配下にコミット済みのシンボリックリンクを実体化した場合
      // （例: HEAD に `tools → /etc` が含まれる）、OS による `<worktree>/tools/cache` の解決はそのリンクを通過し、
      // `fs.mkdir` / `fs.symlink` がワークツリーの「外」に書き込んでしまう。リンク先の親を realpath し、外に出るなら拒否する。
      let realDestParent: string;
      try {
        realDestParent = await fs.realpath(path.dirname(destAbs));
      } catch (error) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: cannot realpath dest parent for "${raw}" (${path.dirname(destAbs)}): ${error}`,
        );
        continue;
      }
      if (!isWithinRoot(realDestParent, realWorktreePath)) {
        debugLogger.warn(
          `symlinkConfiguredDirectories: refusing path "${raw}" — dest parent ${realDestParent} escapes worktree root ${realWorktreePath} (committed-symlink chain)`,
        );
        continue;
      }

      // `fs.symlink` rejects with EEXIST when the destination already
      // exists. Treat that as "user already populated this slot, leave
      // it alone" — same as claude-code's behavior.
      // `fs.symlink` はリンク先が既に存在すると EEXIST で reject する。それを「ユーザーが既にこの場所を埋めているので
      // 触らない」と扱う — claude-code と同じ挙動。
      try {
        // On Windows, `fs.symlink(..., 'dir')` requires
        // SeCreateSymbolicLinkPrivilege (administrator rights, or
        // Developer Mode + unprivileged-symlink-creation enabled) and
        // EPERMs on default consumer installs. A junction is a reparse
        // point that achieves the same "this path resolves over there"
        // semantics for directories without elevation. `'file'` symlinks
        // on Windows also need the same privilege but there's no
        // junction-equivalent for files, so we leave `'file'` as-is and
        // accept the EPERM fall-through for the rare file-symlink case.
        // Windows では `fs.symlink(..., 'dir')` に SeCreateSymbolicLinkPrivilege（管理者権限、または開発者モード +
        // 非特権シンボリックリンク作成の有効化）が必要で、一般的な既定インストールでは EPERM になる。ジャンクション
        // （junction）は再解析ポイントで、ディレクトリについては昇格なしで「このパスはあちらに解決される」という同じ意味を
        // 実現できる。Windows の `'file'` シンボリックリンクも同じ権限が必要だが、ファイル用のジャンクション相当は無いので
        // `'file'` はそのままにし、まれなファイルリンクのケースでは EPERM に落ちることを受け入れる。
        const symlinkType = sourceStat.isDirectory()
          ? process.platform === 'win32'
            ? 'junction'
            : 'dir'
          : 'file';
        // Point at the canonical realpath rather than the lexical
        // `sourceAbs` so the new link is one-hop and doesn't preserve
        // the chain we just validated.
        // 字句的な `sourceAbs` ではなく正規の realpath を指し、新しいリンクが 1 段で済み、
        // いま検証した連鎖を保持しないようにする。
        await fs.symlink(realSource, destAbs, symlinkType);
        debugLogger.debug(
          `symlinkConfiguredDirectories: linked ${destAbs} → ${realSource} (${symlinkType})`,
        );
      } catch (error) {
        if (isNodeError(error) && error.code === 'EEXIST') {
          debugLogger.debug(
            `symlinkConfiguredDirectories: destination exists, skipping: ${destAbs}`,
          );
        } else {
          debugLogger.warn(
            `symlinkConfiguredDirectories: failed to link ${destAbs} → ${realSource}: ${error}`,
          );
        }
      }
    }
  }

  /**
   * Returns true if a local branch with the given name exists.
   *
   * Uses `for-each-ref` because `simple-git.raw` swallows the non-zero
   * exit of `show-ref --quiet` and always resolves with empty stdout —
   * so the previous `show-ref` form would always return `true` and
   * permanently block worktree creation. `for-each-ref` instead prints
   * the ref name when it exists and prints nothing when it does not,
   * always exiting 0, so we can decide on the output.
   *
   * Conservative on error: returns false so the caller's "not exists"
   * fast path attempts the create (which itself will fail loudly if the
   * branch exists for some reason this check missed).
   *
   * 日本語
   * 指定名のローカルブランチが存在すれば true を返す。
   *
   * `for-each-ref` を使うのは、`simple-git.raw` が `show-ref --quiet` の非 0 終了を握りつぶし常に空の stdout で
   * resolve するため — 以前の `show-ref` 形式は常に `true` を返し、ワークツリー作成を恒久的に阻んでいた。
   * `for-each-ref` は ref が存在すればその名前を出力し、存在しなければ何も出力せず、常に終了コード 0 なので、出力で判断できる。
   *
   * エラー時は保守的: false を返し、呼び出し側の「存在しない」高速経路で作成を試みさせる（この検査が見逃した何らかの
   * 理由でブランチが存在すれば、作成自体が明確に失敗する）。
   */
  async localBranchExists(branchName: string): Promise<boolean> {
    try {
      const out = await (
        await this.getGit()
      ).raw([
        'for-each-ref',
        '--count=1',
        '--format=%(refname)',
        `refs/heads/${branchName}`,
      ]);
      return out.trim().length > 0;
    } catch (error) {
      // Defensive default: if we cannot tell, assume the branch is
      // absent so the create attempt fires. Worst case `git worktree
      // add -b` itself errors out on the duplicate. But log so the
      // root cause (disk full, permission, ref-store corruption) shows
      // up in debug output instead of being invisible.
      // 防御的な既定: 判断できなければブランチは無いとみなし、作成を試みさせる。最悪でも `git worktree add -b` 自体が
      // 重複でエラーになる。ただし根本原因（ディスク満杯、権限、ref ストアの破損）が見えなくならないよう、デバッグ出力にログを残す。
      debugLogger.warn(`localBranchExists failed for ${branchName}: ${error}`);
      return false;
    }
  }

  /**
   * Ignores the managed worktrees directory through the repository's
   * `info/exclude`, idempotently. The rule must not live in a checkout
   * file: a daemon-written `.qwen/.gitignore` is itself untracked work,
   * which made the handoff's local-clean gate refuse every pristine
   * checkout and the cleanup's has-work gate preserve every clean
   * worktree. `info/exclude` keeps `git status` clean without adding an
   * entry of its own. A pattern containing a slash anchors at the repo
   * root, so the rule is computed relative to the repository top — a
   * service rooted at a subdirectory ignores its own `.qwen/worktrees`.
   *
   * 日本語
   * 管理ワークツリーのディレクトリを、リポジトリの `info/exclude` で冪等に ignore する。ルールをチェックアウト内の
   * ファイルに置いてはならない: daemon が書いた `.qwen/.gitignore` はそれ自体が未追跡の作業であり、handoff の
   * ローカル清浄性判定が手付かずのチェックアウトをすべて拒否し、掃除処理の作業あり判定がクリーンなワークツリーを
   * すべて保持してしまう原因になった。`info/exclude` は自分のエントリを追加せずに `git status` をクリーンに保つ。
   * スラッシュを含むパターンはリポジトリルートに固定されるので、ルールはリポジトリのトップからの相対で計算する —
   * サブディレクトリを基点とするサービスは自分の `.qwen/worktrees` を ignore する。
   * 【補足】戻り値は「カスタム root で、このスラッグ用のルールを今回追加したか」。失敗時のロールバックで
   * removeCustomWorktreeExcludeRule() を呼ぶかどうかの判断に使われる（createUserWorktree() 参照）。
   */
  private async ensureWorktreesGitignored(slug?: string): Promise<boolean> {
    try {
      const result = await this.ensureWorktreesExcludeRule(slug);
      if (this.userWorktreeRoot.isDefault) {
        await this.migrateLegacyWorktreeGitignore();
      }
      return !this.userWorktreeRoot.isDefault && result.added;
    } catch (error) {
      // Best-effort: if writing the exclude fails (read-only fs, etc.)
      // it is not worth aborting the worktree creation.
      // ベストエフォート: exclude の書き込みに失敗しても（読み取り専用ファイルシステムなど）、ワークツリー作成を中止するほどではない。
      debugLogger.warn(
        `ensureWorktreesGitignored failed (non-fatal): ${error}`,
      );
      return false;
    }
  }

  /**
   * Computes the repository's `info/exclude` path and anchored gitignore rule
   * for either the dedicated default `.qwen/worktrees/` root or a single
   * managed checkout under a custom `worktree.root` (`/<root>/<slug>/`).
   * Scoping custom-root rules per checkout ensures pointing `worktree.root` at
   * a directory that already holds user files never hides those files from git.
   *
   * 日本語
   * リポジトリの `info/exclude` のパスと、ルートに固定した gitignore ルールを計算する。対象は、既定の専用
   * `.qwen/worktrees/` ルートか、カスタム `worktree.root` 配下の単一の管理チェックアウト（`/<root>/<slug>/`）のどちらか。
   * カスタム root のルールをチェックアウト単位にすることで、既にユーザーのファイルがあるディレクトリを `worktree.root` に
   * 指定しても、それらのファイルが git から隠れることはない。
   * 【補足】パスに改行が含まれる・リポジトリ外を指すなど、ルールとして表現できない場合は null を返す。
   * gitignore の特殊文字（\ * ? [ ] # !）と末尾の空白はエスケープする。
   */
  private async computeWorktreeExcludeTarget(slug?: string): Promise<{
    excludePath: string;
    repoTop: string;
    realRoot: string;
    rule: string;
    targetSegments: readonly string[];
  } | null> {
    const git = await this.getGit();
    const excludeRel = (
      await git.raw(['rev-parse', '--git-path', 'info/exclude'])
    ).trim();
    const excludePath = path.resolve(this.sourceRepoPath, excludeRel);
    const realRoot = await fs
      .realpath(this.sourceRepoPath)
      .catch(() => this.sourceRepoPath);
    const repoTop =
      (await this.getRepoTopLevel().catch(() => null)) ?? realRoot;
    const targetSegments =
      !this.userWorktreeRoot.isDefault && slug !== undefined
        ? [...this.userWorktreeRoot.segments, slug]
        : [...this.userWorktreeRoot.segments];
    const rel = path.relative(repoTop, path.join(realRoot, ...targetSegments));
    const segments = rel.split(path.sep);
    if (
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel) ||
      segments.some((s) => /[\n\r]/.test(s))
    ) {
      debugLogger.warn(
        `ensureWorktreesGitignored: cannot represent ${rel} as an exclude rule; skipping`,
      );
      return null;
    }
    const escaped = segments
      .map((s) =>
        s
          .replace(/[\\*?[\]#!]/g, '\\$&')
          .replace(/ +$/, (m) => m.replace(/ /g, '\\ ')),
      )
      .join('/');
    return {
      excludePath,
      repoTop,
      realRoot,
      rule: `/${escaped}/`,
      targetSegments,
    };
  }

  /**
   * Removes the per-checkout `info/exclude` rule previously added for a custom
   * `worktree.root` checkout. Best-effort and idempotent; leaves default
   * `/.qwen/worktrees/` untouched.
   * （カスタム `worktree.root` のチェックアウト用に以前追加した、チェックアウト単位の `info/exclude` ルールを削除する。
   * ベストエフォートかつ冪等。既定の `/.qwen/worktrees/` には触れない。）
   */
  async removeCustomWorktreeExcludeRule(slug: string): Promise<void> {
    if (this.userWorktreeRoot.isDefault) return;
    try {
      const target = await this.computeWorktreeExcludeTarget(slug);
      if (!target) return;
      // Re-read immediately before writing so a concurrent create's appended
      // rule is not silently dropped by a stale snapshot.
      // 書き込み直前に読み直し、並行する作成が追記したルールが古いスナップショットで黙って消されないようにする。
      let existing: string;
      try {
        existing = await fs.readFile(target.excludePath, 'utf8');
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') return;
        throw error;
      }
      const lines = existing.split('\n');
      const filtered = lines.filter((line) => line.trim() !== target.rule);
      if (filtered.length === lines.length) return;
      // Second read narrows the race window: a concurrent append between the
      // first read and here is preserved.
      // 2 回目の読み取りで競合の窓を狭める: 1 回目の読み取りからここまでの間に並行して追記されたものは保持される。
      let latest: string;
      try {
        latest = await fs.readFile(target.excludePath, 'utf8');
      } catch {
        latest = existing;
      }
      const latestLines = latest.split('\n');
      const latestFiltered = latestLines.filter(
        (line) => line.trim() !== target.rule,
      );
      if (latestFiltered.length === latestLines.length) return;
      await atomicWriteFile(target.excludePath, latestFiltered.join('\n'));
    } catch (error) {
      debugLogger.warn(
        `removeCustomWorktreeExcludeRule failed (non-fatal): ${error}`,
      );
    }
  }

  /**
   * Writes and verifies the `info/exclude` rule only — no legacy
   * migration. The migration calls this before unlinking the old file so
   * the replacement exists before the old mechanism is removed. Returns
   * true only when the rule is in force; the migration must keep the
   * legacy file when this returns false (unrepresentable path or a rule
   * git does not honor), or the checkout loses its only hiding mechanism.
   *
   * 日本語
   * `info/exclude` ルールを書いて検証するだけ — 旧方式からの移行は行わない。移行処理は古いファイルを unlink する前に
   * これを呼び、旧方式を取り除く前に代替が存在するようにする。ルールが有効なときだけ true（active）を返す。
   * これが false（表現できないパス、または git が従わないルール）を返したら、移行処理は旧ファイルを残さなければならない —
   * そうしないとチェックアウトは唯一の隠蔽手段を失う。
   * 【補足】検証は `git check-ignore -v` でプローブ用パスを問い合わせ、一致の出所（ソースファイル）が
   * info/exclude であるかで判定する。
   */
  private async ensureWorktreesExcludeRule(
    slug?: string,
  ): Promise<{ active: boolean; added: boolean }> {
    const git = await this.getGit();
    const target = await this.computeWorktreeExcludeTarget(slug);
    if (!target) {
      return { active: false, added: false };
    }
    const { excludePath, repoTop, realRoot, rule, targetSegments } = target;
    let existing = '';
    try {
      existing = await fs.readFile(excludePath, 'utf8');
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    let added = false;
    if (!existing.split('\n').some((line) => line.trim() === rule)) {
      await fs.mkdir(path.dirname(excludePath), { recursive: true });
      const prefix =
        existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      await fs.appendFile(excludePath, `${prefix}${rule}\n`, 'utf8');
      added = true;
    }
    const probe = path
      .join(realRoot, ...targetSegments, 'probe')
      .split(path.sep)
      .join('/');
    // The legacy daemon .qwen/.gitignore outranks info/exclude and is the
    // very file the migration removes, so verify with it temporarily moved
    // aside — otherwise it answers for the rule just written and the probe
    // can never attribute the match to info/exclude. A user-curated
    // .gitignore (any other content) is left in place: if it outranks the
    // rule (e.g. re-includes the worktrees path), the rule is powerless and
    // the migration must keep the legacy file.
    // 旧来の daemon 製 .qwen/.gitignore は info/exclude より優先され、しかも移行処理が削除するまさにそのファイルなので、
    // 一時的に脇へ移動して検証する — そうしないとそれが今書いたルールの代わりに答えてしまい、プローブは一致を
    // info/exclude によるものと判定できない。ユーザーが管理する .gitignore（それ以外の内容）はそのまま残す:
    // それがルールより優先される（例: worktrees パスを再包含する）なら、ルールは無力で、移行処理は旧ファイルを残さなければならない。
    const legacyGitignore = path.join(
      this.sourceRepoPath,
      '.qwen',
      '.gitignore',
    );
    let legacyMoved: string | null = null;
    if (this.userWorktreeRoot.isDefault) {
      const legacyContent = await fs
        .readFile(legacyGitignore, 'utf8')
        .catch(() => null);
      if (
        legacyContent === `# Auto-generated by qwen-code.\n${WORKTREES_DIR}/\n`
      ) {
        const moved = `${legacyGitignore}.probe-tmp`;
        try {
          await fs.rename(legacyGitignore, moved);
          legacyMoved = moved;
        } catch {
          // Leave it in place; the probe below will attribute conservatively.
          // その場に残す。下のプローブは保守的に判定する。
        }
      }
    }
    let verdict = '';
    try {
      verdict = (
        await git.raw(['check-ignore', '-v', '--', probe]).catch(() => '')
      ).trim();
    } finally {
      if (legacyMoved !== null) {
        await fs.rename(legacyMoved, legacyGitignore).catch(() => undefined);
      }
    }
    // Format: "<source>:<linenum>:<pattern>\t<path>". Parse from the right
    // (a win32 drive letter and the pattern itself can contain ':'); the
    // line number is the numeric anchor.
    // 形式: "<ソース>:<行番号>:<パターン>\t<パス>"。右側から解析する（win32 のドライブ文字やパターン自体が ':' を
    // 含みうる）。行番号が数値の手がかりになる。
    const match = /^(.*):(\d+):(.*)$/.exec(verdict.split('\t')[0]);
    const realExclude = await fs.realpath(excludePath).catch(() => excludePath);
    // git reports the source relative to its cwd (the repo top), e.g.
    // ".git/info/exclude"; resolve it there before comparing realpaths.
    // git はソースを自分の cwd（リポジトリのトップ）からの相対（例: ".git/info/exclude"）で報告するので、
    // realpath を比較する前にそこで resolve する。
    const reportedSource = match
      ? await fs
          .realpath(path.resolve(repoTop, match[1]))
          .catch(() => path.resolve(repoTop, match[1]))
      : null;
    // Attribute by SOURCE, not by exact pattern: git reports only the first
    // matching pattern, so a broader rule already in this exclude file
    // (e.g. an older `.qwen/`) answers for the probe even though the rule
    // just written also matches. The path is ignored by this file either
    // way, so the migration may complete; requiring pattern equality would
    // strand the legacy file in that shape. A verdict sourced from any
    // OTHER file (a user .gitignore re-include) still fails.
    // パターンの完全一致ではなく「ソース」で判定する: git は最初に一致したパターンしか報告しないので、この exclude ファイルに
    // 既にあるより広いルール（例: 古い `.qwen/`）が、今書いたルールも一致するのにプローブに答えてしまう。いずれにせよ
    // パスはこのファイルによって ignore されているので移行を完了してよい。パターンの一致を要求すると、その形では旧ファイルが
    // 取り残される。「他の」ファイル由来の判定（ユーザーの .gitignore による再包含）は引き続き失敗とする。
    if (!match || reportedSource !== realExclude) {
      debugLogger.warn(
        `ensureWorktreesGitignored: rule ${rule} does not ignore the worktrees directory`,
      );
      return { active: false, added };
    }
    return { active: true, added };
  }

  /**
   * Drop the daemon-generated `.qwen/.gitignore` when it is byte-exactly
   * ours and UNTRACKED, so checkouts provisioned by an earlier build stop
   * reading as dirty. A tracked file (the user committed it) or any other
   * content is the user's and stays. Called at provisioning and on the
   * handoff paths, which an upgraded checkout may reach without creating
   * a new worktree first.
   *
   * 日本語
   * daemon が生成した `.qwen/.gitignore` が、バイト単位で完全に自分のもので、かつ「未追跡」の場合に削除し、
   * 以前のビルドで準備されたチェックアウトがダーティと判定されなくなるようにする。追跡されているファイル（ユーザーが
   * コミットした）や他の内容はユーザーのものなので残す。ワークツリー準備時と、アップグレードされたチェックアウトが
   * 新しいワークツリーを作らずに到達しうる handoff の経路で呼ばれる。
   */
  async migrateLegacyWorktreeGitignore(): Promise<void> {
    try {
      const legacyGitignore = path.join(
        this.sourceRepoPath,
        '.qwen',
        '.gitignore',
      );
      const content = await fs.readFile(legacyGitignore, 'utf8');
      if (content !== `# Auto-generated by qwen-code.\n${WORKTREES_DIR}/\n`) {
        return;
      }
      const git = await this.getGit();
      // A git pathspec, not a filesystem path: path.join would produce
      // backslashes on win32, which git parses as escapes, matching
      // nothing and unlinking a file the user committed.
      // ファイルシステムのパスではなく git の pathspec: path.join は win32 でバックスラッシュを生成し、git はそれを
      // エスケープとして解釈して何にも一致せず、ユーザーがコミットしたファイルを unlink してしまう。
      const tracked = await git.raw(['ls-files', '--', '.qwen/.gitignore']);
      if (tracked.trim().length === 0) {
        // Establish the info/exclude replacement BEFORE removing the old
        // mechanism: an upgraded checkout whose worktree predates the
        // exclude rule would otherwise read as dirty the moment the
        // legacy file is gone, and the handoff's clean gate would refuse
        // every handoff with local_checkout_dirty. When the rule cannot
        // be established (unrepresentable path, or git does not honor
        // it), keep the legacy file — it is still the only mechanism
        // hiding the managed directory.
        // 旧方式を取り除く「前に」info/exclude による代替を確立する: そうしないと、ワークツリーが exclude ルール導入前の
        // アップグレードされたチェックアウトは、旧ファイルが消えた瞬間にダーティと判定され、handoff の清浄性判定が
        // すべての handoff を local_checkout_dirty で拒否してしまう。ルールを確立できない場合（表現できないパス、
        // または git が従わない）は旧ファイルを残す — それが管理ディレクトリを隠す唯一の手段のままだから。
        const established = (await this.ensureWorktreesExcludeRule()).active;
        if (established) {
          await fs.unlink(legacyGitignore);
        }
      }
    } catch {
      // Absent or unreadable: nothing to migrate.
      // 存在しないか読めない: 移行するものは無い。
    }
  }

  /**
   * Removes a user worktree, optionally deleting its branch.
   *
   * Branch deletion uses `-d` by default (refuses to drop branches that
   * have commits not merged into HEAD), so a worktree whose tree was
   * left "clean" because the agent committed its work doesn't lose
   * those commits when the cleanup helper sweeps it. Set
   * `forceDeleteBranch: true` to bypass — callers must have already
   * confirmed there is nothing of value on the branch.
   *
   * 日本語
   * ユーザーワークツリーを削除し、必要ならそのブランチも削除する。
   *
   * ブランチ削除は既定で `-d` を使う（HEAD にマージされていないコミットを持つブランチの削除を拒否する）ので、
   * エージェントが作業をコミットしたためにツリーが「クリーン」なワークツリーを掃除処理が回収しても、それらのコミットは失われない。
   * `forceDeleteBranch: true` で回避できる — 呼び出し側はブランチに価値あるものが無いことを確認済みでなければならない。
   *
   * 【補足】主な呼び出し元: packages/core/src/services/worktreeCleanup.ts（起動時の掃除）、
   * packages/core/src/tools/exit-worktree.ts、daemon の孤児 reaper（packages/cli/src/serve/server/worktree-orphan-cleanup.ts）、
   * packages/cli/src/serve/routes/session.ts のロールバック/削除処理。
   * 戻り値の branchPreserved / branchSkipped / deletedBranch / keptBranch で、ブランチがどう扱われたかを呼び出し側に伝える。
   */
  async removeUserWorktree(
    slug: string,
    options: {
      deleteBranch?: boolean;
      forceDeleteBranch?: boolean;
      /** Cancel before Git removal starts. Once started, finish cleanup. （Git での削除開始前なら中断する。開始後は掃除を最後まで行う） */
      signal?: AbortSignal;
      /** The slug-derived branch was created by this worktree's named
       * creation (which refuses a pre-existing ref), so it is owned even
       * if the checkout later moved to another branch. Without this,
       * ownership is inferred from the checkout's current branch — safe
       * for detached and in-place-branched session worktrees, which never
       * created the slug ref.
       * （スラッグ由来のブランチは、このワークツリーの名前付き作成（既存 ref を拒否する）で作られたので、
       * 後でチェックアウトが別ブランチに移っても所有している。未指定なら所有権はチェックアウトの現在のブランチから
       * 推測する — スラッグ ref を作ったことのない detached / その場でブランチ化したセッションワークツリーでも安全。） */
      branchOwned?: boolean;
      /** The commit the worktree was created at. Lets the detached guard
       * tell "the agent committed here" from "the base itself is
       * unreachable" (a tag checkout, or a branch since moved/deleted).
       * （ワークツリー作成時のコミット。detached 用のガードが「エージェントがここでコミットした」と
       * 「基点自体が到達不能」（タグのチェックアウト、その後移動/削除されたブランチ）を区別できるようにする。） */
      baseCommit?: string;
    } = {},
  ): Promise<{
    success: boolean;
    error?: string;
    branchPreserved?: boolean;
    /** The slug branch was not deleted (the checkout never owned it, or
     * the delete was refused). Distinct from branchPreserved, which means
     * the checkout itself survived.
     * （スラッグのブランチは削除されなかった（チェックアウトが所有していなかった、または削除が拒否された）。
     * チェックアウト自体が残ったことを意味する branchPreserved とは別物。） */
    branchSkipped?: boolean;
    /** The branch this call actually deleted, if any. Callers report from
     * this, not from the slug name.
     * （この呼び出しで実際に削除したブランチ。呼び出し側はスラッグ名ではなくこれを基に報告する。） */
    deletedBranch?: string;
    /** A branch that survives this call and holds the work (the checkout's
     * own branch, or the slug ref when kept), if any.
     * （この呼び出し後も残り作業を保持しているブランチ（チェックアウト自身のブランチ、または残したスラッグ ref）。） */
    keptBranch?: string;
  }> {
    const { signal } = options;
    const worktreesDir = this.getUserWorktreesDir();
    try {
      await assertWorktreeRootContainment(
        this.sourceRepoPath,
        worktreesDir,
        this.userWorktreeRoot,
        path.join(this.sourceRepoPath, '.git'),
      );
    } catch (containmentError) {
      return {
        success: false,
        error:
          containmentError instanceof Error
            ? containmentError.message
            : String(containmentError),
      };
    }
    const worktreePath = this.getUserWorktreePath(slug);
    const branchName = worktreeBranchForSlug(slug);
    // Refuse to remove a checkout that EXISTS but cannot be verified as a
    // registered worktree of this repo (R11-18). With the `.git` link missing,
    // git's upward discovery answers for the ENCLOSING repo: the detached
    // probe reads false, the unmerged-commits guard is skipped, and the
    // removal's fs.rm fallback would destroy commits only this checkout holds.
    // The registered-worktree probe (common-dir + toplevel) returns null in
    // that state, so fail closed. A directory already gone is a legitimate
    // no-op the removal flow below handles (branchSkipped), not a refusal.
    // 存在するが、このリポジトリの登録済みワークツリーであると検証できないチェックアウトの削除は拒否する。
    // `.git` リンクが無いと git の上方向探索が「外側の」リポジトリについて答え、detached プローブは false を返し、
    // 未マージコミットのガードは飛ばされ、削除の fs.rm フォールバックがこのチェックアウトにしか無いコミットを破壊してしまう。
    // 登録済みワークツリーのプローブ（common-dir + toplevel）はその状態で null を返すので fail-closed にする。
    // 既に消えているディレクトリは、下の削除フローが扱う正当な no-op（branchSkipped）であって拒否ではない。
    const checkoutPresent = await raceWithAbort(signal, () =>
      fs
        .stat(worktreePath)
        .then(() => true)
        .catch(() => false),
    );
    if (
      checkoutPresent &&
      (await raceWithAbort(signal, () =>
        this.getRegisteredWorktreeBranch(worktreePath),
      )) === null
    ) {
      return {
        success: false,
        error: 'Worktree checkout is unverifiable',
      };
    }
    const detached = await raceWithAbort(signal, () =>
      this.isDetachedWorktree(worktreePath),
    );
    // Capture the branch the checkout actually sits on BEFORE removal.
    // A session worktree branched in place ("Create branch here") is no
    // longer detached, but it never owned the slug-derived name either —
    // keying the delete off the current detached state alone would let a
    // pre-existing user `worktree-<slug>` be deleted once it merges.
    // 削除「前に」チェックアウトが実際にいるブランチを取得しておく。その場でブランチ化した（「ここにブランチを作成」）
    // セッションワークツリーはもう detached ではないが、スラッグ由来の名前を所有したこともない —
    // 現在の detached 状態だけで削除を判断すると、ユーザーが元から持っていた `worktree-<slug>` がマージ後に削除されてしまう。
    const actualBranch = detached
      ? ''
      : await raceWithAbort(signal, () =>
          this.getWorktreeBranchName(worktreePath),
        );

    // A detached worktree has no branch whose safe-delete refusal would
    // protect committed work: the `git branch -d` below can never fire for
    // it, and removing the checkout would leave the agent's commits
    // unreachable. Refuse the removal itself when HEAD carries commits of
    // its own that no other ref reaches — the detached counterpart of the
    // named-branch protection. An explicit force delete opts out.
    // detached なワークツリーには、安全な削除の拒否でコミット済みの作業を守ってくれるブランチが無い: 下の
    // `git branch -d` は決して発火せず、チェックアウトを消すとエージェントのコミットが到達不能になる。HEAD が他のどの ref からも
    // 到達できない独自のコミットを持つ場合は削除自体を拒否する — 名前付きブランチの保護の detached 版。明示的な強制削除で回避できる。
    if (
      options.deleteBranch &&
      !options.forceDeleteBranch &&
      detached &&
      (await raceWithAbort(signal, () =>
        this.hasUnmergedWorktreeCommits(slug, options.baseCommit),
      ))
    ) {
      return {
        success: false,
        error: 'Worktree has unmerged commits',
        branchPreserved: true,
      };
    }

    const removed = await this.removeWorktree(worktreePath, signal);
    if (!removed.success) {
      return removed;
    }
    await this.removeCustomWorktreeExcludeRule(slug);

    if (!options.deleteBranch) {
      return { success: true };
    }

    // A named creation provably owns its slug ref (creation refuses a
    // pre-existing branch), even when the checkout later moved away. An
    // explicit `branchOwned: false` (a detached/in-place session worktree,
    // whose sidecar records no slug branch) is authoritative: such a
    // worktree never created the slug ref, so even if it was later switched
    // in place onto a user-created `worktree-<slug>` branch, that ref belongs
    // to its creator and must be kept — the current branch must not override
    // the recorded ownership (6890579653). The current-branch fallback only
    // applies when the caller did not record ownership at all.
    // 名前付き作成はスラッグ ref の所有が証明できる（作成時に既存ブランチを拒否するため）。チェックアウトが後で
    // 移動していても同様。明示的な `branchOwned: false`（サイドカーにスラッグブランチの記録が無い detached /
    // その場ブランチ化のセッションワークツリー）は確定的: そのようなワークツリーはスラッグ ref を作っていないので、
    // 後でユーザーが作った `worktree-<slug>` ブランチにその場で切り替えられていても、その ref は作成者のもので残さなければ
    // ならない — 現在のブランチが記録された所有権を上書きしてはならない。現在のブランチによるフォールバックは、
    // 呼び出し側が所有権を全く記録していない場合だけ適用される。
    const ownsSlugBranch =
      options.branchOwned === true ||
      (options.branchOwned === undefined && actualBranch === branchName);
    const keptOther =
      actualBranch !== '' && actualBranch !== branchName
        ? actualBranch
        : undefined;
    if (!ownsSlugBranch) {
      const slugRefExists = await this.localBranchExists(branchName);
      const kept = keptOther ?? (slugRefExists ? branchName : undefined);
      return {
        success: true,
        branchSkipped: slugRefExists || keptOther !== undefined,
        ...(kept !== undefined ? { keptBranch: kept } : {}),
      };
    }

    // A detached worktree (Codex-style managed session) has no branch to
    // delete; neither does a named worktree whose branch is already gone.
    // detached なワークツリー（Codex 風の管理セッション）には削除するブランチが無い。ブランチが既に無い名前付きワークツリーも同様。
    if (!(await this.localBranchExists(branchName))) {
      return {
        success: true,
        ...(keptOther !== undefined ? { keptBranch: keptOther } : {}),
      };
    }

    // Try a safe (non-force) delete first. `git branch -d` refuses to
    // remove branches whose tip is not reachable from HEAD or any
    // upstream — preserving any commits the subagent made before
    // ending with a clean working tree.
    // まず安全な（強制でない）削除を試みる。`git branch -d` は、先端が HEAD やどの upstream からも到達できない
    // ブランチの削除を拒否する — サブエージェントがクリーンな作業ツリーで終わる前に行ったコミットを保護する。
    const git = await this.getGit();
    try {
      await git.branch(['-d', branchName]);
      return {
        success: true,
        deletedBranch: branchName,
        ...(keptOther !== undefined ? { keptBranch: keptOther } : {}),
      };
    } catch (error) {
      // Refused either because the branch carries unmerged commits
      // (the common case, handled below by surfacing `branchPreserved`)
      // or because of a real failure (locked ref, permissions, disk
      // full). Log so the caller's "branch preserved" message can be
      // cross-referenced with a concrete reason.
      // 拒否の理由は、ブランチが未マージのコミットを持つ（一般的なケース。下で `branchPreserved` を返して扱う）か、
      // 本当の失敗（ロックされた ref、権限、ディスク満杯）のどちらか。呼び出し側の「ブランチを保持した」メッセージと
      // 具体的な理由を照合できるようログを残す。
      debugLogger.warn(
        `removeUserWorktree: safe branch delete failed for ${branchName}: ${error}`,
      );
    }

    if (options.forceDeleteBranch) {
      try {
        await git.branch(['-D', branchName]);
        return {
          success: true,
          deletedBranch: branchName,
          ...(keptOther !== undefined ? { keptBranch: keptOther } : {}),
        };
      } catch (error) {
        // Best-effort: branch may have been deleted already, or may not
        // exist (a no-op). Still log because a true filesystem error
        // would otherwise be invisible.
        // ベストエフォート: ブランチは既に削除済みか、存在しない（no-op）かもしれない。それでも、本当のファイルシステム
        // エラーが見えなくならないようログを出す。
        debugLogger.warn(
          `removeUserWorktree: force branch delete failed for ${branchName}: ${error}`,
        );
      }
    }

    // Reached here when the branch had unmerged commits and the caller
    // did not opt into force-delete. Surface this so callers can leave
    // a note for the user.
    // ここに来るのは、ブランチに未マージのコミットがあり、呼び出し側が強制削除を選ばなかった場合。
    // 呼び出し側がユーザーへのメモを残せるよう、それを返す。
    return { success: true, branchPreserved: true, keptBranch: branchName };
  }

  /**
   * Remove a prepared (never-attached) worktree. The forced removal is
   * safe only under the caller guarantees enforced here: the marker names
   * `expectedOwner` (or is absent for a null owner), HEAD never left
   * `expectedBaseCommit` (no agent commit exists), and the cleanliness
   * gate exempts ONLY `carriedPaths` — the exact overlay the creation
   * carried, which the source checkout still holds. Any other file
   * refuses the removal. Callers: the branch-worktree route cleanup and
   * the startup journal recovery, both passing the journal's
   * `carriedPaths` and `worktreeBranch !== ''` ownership.
   *
   * 日本語
   * 準備済み（一度もアタッチされていない）ワークツリーを削除する。強制削除が安全なのは、ここで強制する呼び出し側の保証が
   * 成り立つ場合だけ: マーカーが `expectedOwner` を示す（所有者 null なら存在しない）、HEAD が `expectedBaseCommit` から
   * 一度も動いていない（エージェントのコミットが無い）、そして清浄性判定が免除するのは `carriedPaths` だけ — 作成時に
   * 持ち越した正確なオーバーレイで、元チェックアウトがまだ保持しているもの。それ以外のファイルがあれば削除を拒否する。
   * 呼び出し元: branch-worktree ルートの掃除と起動時のジャーナル復旧。どちらもジャーナルの `carriedPaths` と
   * `worktreeBranch !== ''` による所有権を渡す。
   *
   * 【補足】清浄性（isClean）と基点位置（atBase）の検査を 2 回ずつ行い（TOCTOU: 検査と使用の間の競合への対策【推測】）、最後にパスの inode 同一性・マーカー所有者・
   * チェックアウト位置を再確認してから `git worktree remove --force` する。
   */
  async removePreparedUserWorktree(
    slug: string,
    expectedOwner: string | null,
    expectedBaseCommit: string,
    onWorktreeRemoved?: () => Promise<void>,
    branchOwned = true,
    carriedPaths?: readonly string[],
  ): Promise<{
    success: boolean;
    error?: string;
    branchPreserved?: boolean;
  }> {
    const expectedPath = this.getUserWorktreePath(slug);
    let worktreePath: string;
    try {
      worktreePath = await fs.realpath(expectedPath);
      const initialPathStat = await fs.lstat(worktreePath);
      const canonicalRepo = await fs.realpath(this.sourceRepoPath);
      const canonicalExpectedPath = path.join(
        canonicalRepo,
        ...this.userWorktreeRoot.segments,
        slug,
      );
      if (
        !initialPathStat.isDirectory() ||
        worktreePath !== canonicalExpectedPath
      ) {
        return { success: false, error: 'Worktree path identity changed' };
      }
      const markerPath = path.join(worktreePath, WORKTREE_SESSION_FILE);
      // Complete the interrupted publish's last step before the
      // cleanliness gates: a crash between the marker's link and its
      // post-commit unlink leaves `.qwen-session` (and the staged sibling)
      // untracked with no info/exclude rule, which both `git status` and
      // `git worktree remove` treat as blocking content. The path-identity
      // check above proves this is the daemon-managed worktree, and the
      // anchored rule names only the daemon's own bookkeeping files.
      // 清浄性判定の前に、中断された公開の最後のステップを完了させる: マーカーのリンクとコミット後の unlink の間で
      // クラッシュすると、`.qwen-session`（とステージした兄弟ファイル）が info/exclude ルール無しの未追跡として残り、
      // `git status` も `git worktree remove` もそれを阻害要因として扱う。上のパス同一性検査がこれが daemon 管理の
      // ワークツリーであることを証明しており、ルート固定のルールは daemon 自身の管理ファイルだけを指す。
      await ensureWorktreeSessionMarkerExcluded(worktreePath);
      const markerMatches = async () => {
        if (expectedOwner === null) {
          return await fs
            .lstat(markerPath)
            .then(() => false)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return true;
              throw error;
            });
        }
        // Read-only owner comparison, so no nlink gate (unlike the
        // write paths): the publisher's link-then-unlink leaves the marker
        // at nlink 2 permanently after a crash, with complete fsync'd
        // content. Removal unlinks names and never writes through the
        // inode, so that residue must still match its owner — refusing it
        // would make the crash residue impossible to clean up.
        // 読み取り専用の所有者比較なので nlink の判定はしない（書き込み経路と違う）: 公開側の「リンクしてから unlink」は
        // クラッシュ後にマーカーを恒久的に nlink 2 にするが、内容は完全で fsync 済み。削除は名前を unlink するだけで
        // inode 越しに書き込むことはないので、その残骸もやはり所有者と一致しなければならない — 拒否すると
        // クラッシュの残骸を掃除できなくなる。
        const markerStat = await fs.lstat(markerPath);
        if (!markerStat.isFile()) return false;
        const owner = await readWorktreeSessionMarker(worktreePath);
        return owner === expectedOwner;
      };
      if (!(await markerMatches())) {
        return { success: false, error: 'Worktree marker owner changed' };
      }
      const { simpleGit } = await loadSimpleGit();
      const worktreeGit = simpleGit(worktreePath).env(gitEnv());
      const trackedMarker = await worktreeGit.raw([
        'ls-files',
        '-z',
        '--',
        WORKTREE_SESSION_FILE,
      ]);
      if (trackedMarker.length > 0) {
        return { success: false, error: 'Worktree marker is tracked' };
      }
      const checkoutMatches = async () => {
        const [head, branch] = await Promise.all([
          worktreeGit.revparse(['HEAD']),
          worktreeGit.revparse(['--abbrev-ref', 'HEAD']),
        ]);
        // A detached managed worktree reports 'HEAD'; a named one must
        // still sit on its own worktree-<slug> branch.
        // detached な管理ワークツリーは 'HEAD' を報告する。名前付きのものは自分の worktree-<slug> ブランチにいなければならない。
        return (
          head.trim() === expectedBaseCommit &&
          (branch.trim() === 'HEAD' ||
            branch.trim() === worktreeBranchForSlug(slug))
        );
      };
      // The worktree still sits at the base commit: named worktrees are
      // pinned by their branch ref, detached ones by HEAD itself.
      // ワークツリーがまだ基点コミットにいる: 名前付きワークツリーはブランチ ref で、detached なものは HEAD 自体で固定される。
      const atBase = async () => {
        const branch = (
          await worktreeGit.revparse(['--abbrev-ref', 'HEAD'])
        ).trim();
        if (branch === 'HEAD') {
          return (
            (await worktreeGit.revparse(['HEAD'])).trim() === expectedBaseCommit
          );
        }
        return (
          (await this.getPreparedUserWorktreeBranchTip(slug)) ===
          expectedBaseCommit
        );
      };
      if (!(await checkoutMatches())) {
        return { success: false, error: 'Worktree checkout changed' };
      }
      const hasPopulatedGitlink = async () => {
        const index = await worktreeGit.raw(['ls-files', '--stage', '-z']);
        for (const entry of index.split('\0')) {
          if (!entry.startsWith('160000 ')) continue;
          const separator = entry.indexOf('\t');
          if (separator < 0) return true;
          const gitlinkPath = path.resolve(
            worktreePath,
            entry.slice(separator + 1),
          );
          if (
            gitlinkPath === worktreePath ||
            !gitlinkPath.startsWith(`${worktreePath}${path.sep}`)
          ) {
            return true;
          }
          const populated = await fs
            .lstat(gitlinkPath)
            .then(async (stat) => {
              if (!stat.isDirectory()) return true;
              return (await fs.readdir(gitlinkPath)).length > 0;
            })
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false;
              throw error;
            });
          if (populated) return true;
        }
        return false;
      };
      // A prepared worktree is created with carryDirtyState and never
      // attached: its dirty content is the carried overlay, a copy of
      // state the source checkout still holds, and the atBase /
      // checkoutMatches gates below prove no commit was added. A plain
      // cleanliness gate could therefore never pass for a dirty source
      // and would strand the worktree + journal forever. The overlay is
      // exempt — but ONLY the exact carried paths: any other file (a
      // nested marker-like name, a late-arriving ignored file) still
      // refuses the removal.
      // 準備済みワークツリーは carryDirtyState 付きで作られ一度もアタッチされない: そのダーティな内容は持ち越した
      // オーバーレイ（元チェックアウトがまだ保持している状態のコピー）であり、下の atBase / checkoutMatches 判定が
      // コミットが追加されていないことを証明する。したがって素の清浄性判定はダーティな元に対して決して通らず、
      // ワークツリーとジャーナルを永遠に取り残してしまう。オーバーレイは免除する — ただし正確な持ち越しパス「だけ」:
      // それ以外のファイル（ネストしたマーカー風の名前、後から現れた ignored ファイル）があれば削除を拒否する。
      const exempt = new Set(carriedPaths ?? []);
      const isClean = async () => {
        // -z keeps raw bytes: line-based output C-quotes non-ASCII,
        // quotes, and newlines (core.quotepath), and the quoted form
        // would never match the raw carried paths in the exemption set.
        // -z で生バイトを保つ: 行ベースの出力は非 ASCII・引用符・改行を C 形式でクォートし（core.quotepath）、
        // クォートされた形は免除集合の生の持ち越しパスと決して一致しない。
        const status = await worktreeGit.raw([
          'status',
          '--porcelain',
          '--untracked-files=all',
          '-z',
        ]);
        for (const entry of status.split('\0')) {
          if (entry.length === 0) continue;
          // The carry applies the stash without --index, so the overlay
          // never contains rename/copy records; one means the index was
          // touched inside this never-attached worktree. Refuse.
          // 持ち越しは --index なしで stash を適用するので、オーバーレイにリネーム/コピーのレコードは決して含まれない。
          // それがあれば、一度もアタッチされていないこのワークツリー内で index が操作されたということ。拒否する。
          if (entry[0] === 'R' || entry[0] === 'C') return false;
          if (!exempt.has(entry.slice(3))) return false;
        }
        if (await hasHiddenIndexBit(worktreePath)) return false;
        if (await hasPopulatedGitlink()) return false;
        // clean -ndx has no -z form and collapses untracked directories
        // to "dir/", which never matches the file-level carried paths.
        // ls-files --others lists raw file-level paths, ignored ones
        // included — a late-arriving ignored file must still refuse.
        // clean -ndx には -z 形式が無く、未追跡ディレクトリを "dir/" に畳むので、ファイル単位の持ち越しパスと一致しない。
        // ls-files --others は ignored も含めて生のファイル単位のパスを列挙する — 後から現れた ignored ファイルでも拒否させる。
        const others = await worktreeGit.raw(['ls-files', '--others', '-z']);
        return others
          .split('\0')
          .every(
            (p) =>
              p.length === 0 ||
              exempt.has(p) ||
              p === WORKTREE_SESSION_FILE ||
              WORKTREE_SESSION_TMP_PATTERN.test(p),
          );
      };
      if (!(await isClean())) {
        return { success: false, error: 'Worktree contains changes' };
      }
      if (!(await atBase())) {
        return { success: false, error: 'Worktree branch changed' };
      }
      if (!(await isClean())) {
        return { success: false, error: 'Worktree contains changes' };
      }
      if (!(await atBase())) {
        return { success: false, error: 'Worktree branch changed' };
      }
      const finalPath = await fs.realpath(expectedPath);
      const finalPathStat = await fs.lstat(finalPath);
      if (
        finalPath !== worktreePath ||
        !finalPathStat.isDirectory() ||
        finalPathStat.dev !== initialPathStat.dev ||
        finalPathStat.ino !== initialPathStat.ino
      ) {
        return { success: false, error: 'Worktree path identity changed' };
      }
      if (!(await markerMatches())) {
        return { success: false, error: 'Worktree marker owner changed' };
      }
      if (!(await checkoutMatches())) {
        return { success: false, error: 'Worktree checkout changed' };
      }
      const git = await this.getGit();
      // The gates above proved ownership and that HEAD never left the
      // base; the dirty content is the carried overlay, a copy of state
      // the source checkout still holds. git itself would refuse a dirty
      // tree without --force, stranding the worktree and its journal.
      // 上の判定で所有権と、HEAD が基点から一度も動いていないことが証明された。ダーティな内容は持ち越したオーバーレイで、
      // 元チェックアウトがまだ保持している状態のコピー。--force が無いと git 自身がダーティなツリーの削除を拒否し、
      // ワークツリーとジャーナルが取り残される。
      await git.raw(['worktree', 'remove', worktreePath, '--force']);
      await this.removeCustomWorktreeExcludeRule(slug);
      await onWorktreeRemoved?.();
      return await this.finalizePreparedUserWorktreeBranch(
        slug,
        expectedBaseCommit,
        branchOwned,
      );
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // 【補足】準備済みワークツリーが git に登録されているか（`worktree list --porcelain -z` で照合）。
  // packages/cli/src/serve/branch-worktree-preparation.ts のジャーナル復旧処理が、ワークツリーの git 登録が
  // まだ残っているかの判定に使う（false と確定した場合だけジャーナルを進める）。
  async isPreparedUserWorktreeRegistered(slug: string): Promise<boolean> {
    const expectedPath = path.resolve(this.getUserWorktreePath(slug));
    const output = await (
      await this.getGit()
    ).raw(['worktree', 'list', '--porcelain', '-z']);
    return output
      .split('\0')
      .some(
        (record) =>
          record.startsWith('worktree ') &&
          path.resolve(record.slice('worktree '.length)) === expectedPath,
      );
  }

  // 【補足】スラッグ由来ブランチ `worktree-<slug>` の先端コミット SHA を返す。ブランチが無ければ null。
  async getPreparedUserWorktreeBranchTip(slug: string): Promise<string | null> {
    const branchName = worktreeBranchForSlug(slug);
    const output = await (
      await this.getGit()
    ).raw([
      'for-each-ref',
      '--count=1',
      '--format=%(objectname)',
      `refs/heads/${branchName}`,
    ]);
    return output.trim() || null;
  }

  // 【補足】準備済みワークツリー削除後のブランチ後始末。所有していて、かつ先端がまだ基点コミットのままなら
  // `branch -d` で削除し、そうでなければ branchPreserved: true で残す。
  async finalizePreparedUserWorktreeBranch(
    slug: string,
    expectedBaseCommit: string,
    branchOwned = true,
  ): Promise<{
    success: boolean;
    error?: string;
    branchPreserved?: boolean;
  }> {
    try {
      // A detached preparation never created the slug-derived branch: a
      // pre-existing ref of that name belongs to the user, even when its
      // tip happens to sit at the base commit.
      // detached な準備ではスラッグ由来のブランチは作られていない: 同名の既存 ref は、先端がたまたま基点コミットに
      // あってもユーザーのもの。
      if (!branchOwned) return { success: true };
      const branchTip = await this.getPreparedUserWorktreeBranchTip(slug);
      if (branchTip === null) return { success: true };
      if (branchTip !== expectedBaseCommit) {
        return { success: true, branchPreserved: true };
      }
      try {
        await (await this.getGit()).branch(['-d', worktreeBranchForSlug(slug)]);
        return { success: true };
      } catch {
        return { success: true, branchPreserved: true };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Whether the checkout at `worktreePath` is in detached HEAD. A missing
   * or unreadable checkout reads as not detached: the removal path then
   * fails or proceeds on its own filesystem merits.
   * （`worktreePath` のチェックアウトが detached HEAD かどうか。存在しない/読めないチェックアウトは detached でないと
   * みなす: その場合、削除経路はファイルシステムの状態に応じて失敗するか進む。）
   */
  private async isDetachedWorktree(worktreePath: string): Promise<boolean> {
    try {
      const { simpleGit } = await loadSimpleGit();
      const abbrev = (
        await simpleGit(worktreePath)
          .env(gitEnv())
          .revparse(['--abbrev-ref', 'HEAD'])
      ).trim();
      return abbrev === 'HEAD';
    } catch {
      return false;
    }
  }

  /**
   * The branch the checkout sits on ('' when detached or unreadable).
   * An unreadable checkout answers '' so ownership-keyed deletes stay
   * conservative: no branch is deleted on its behalf. Uses the full ref so a
   * same-named tag does not qualify the name as `heads/<name>` and break the
   * ownership comparison against the bare slug branch (same root cause as the
   * handoff trust-gate normalization).
   *
   * 日本語
   * チェックアウトがいるブランチ（detached または読めない場合は ''）。読めないチェックアウトが '' を返すことで、
   * 所有権に基づく削除は保守的なままになる: その代わりにブランチが削除されることはない。完全な ref を使うので、
   * 同名のタグがあっても名前が `heads/<name>` と修飾されず、素のスラッグブランチとの所有権比較が壊れない
   * （handoff の信頼判定の正規化と同じ根本原因）。
   */
  private async getWorktreeBranchName(worktreePath: string): Promise<string> {
    try {
      const { simpleGit } = await loadSimpleGit();
      const symbolic = (
        await simpleGit(worktreePath)
          .env(gitEnv())
          .revparse(['--symbolic-full-name', 'HEAD'])
      ).trim();
      return symbolic === 'HEAD' ? '' : bareBranchName(symbolic);
    } catch {
      return '';
    }
  }

  /**
   * Reports whether the tip of a user worktree's branch is reachable
   * only from itself — i.e. the branch carries commits that no other
   * local branch or remote ref points at, so dropping the branch would
   * silently destroy them. Used by callers that want to decide whether
   * removing the worktree would lose work the subagent committed but
   * never merged or pushed.
   *
   * With the creation `baseCommit` in hand, a detached HEAD still at (or
   * behind) that base carries no agent commits — even when the base
   * itself is unreachable from any branch (a tag checkout, or a branch
   * since moved/deleted), which the reachability test alone would
   * misread as unmerged work.
   *
   * Fail-closed: returns `true` on any git error so the caller defaults
   * to preserving rather than destroying the worktree.
   *
   * 日本語
   * ユーザーワークツリーのブランチの先端が自分自身からしか到達できないか — すなわち、他のどのローカルブランチや
   * リモート ref も指していないコミットをブランチが持ち、ブランチを消すとそれらが黙って失われるか — を報告する。
   * ワークツリーを削除すると、サブエージェントがコミットしたがマージも push もしていない作業を失うかを判断したい
   * 呼び出し側が使う。
   *
   * 作成時の `baseCommit` があれば、その基点にいる（または基点より後ろの）detached HEAD はエージェントのコミットを
   * 持たない — 基点自体がどのブランチからも到達できない場合（タグのチェックアウト、その後移動/削除されたブランチ）でも同様で、
   * 到達可能性の検査だけではそれを未マージの作業と誤読してしまう。
   *
   * fail-closed: git エラー時は `true` を返し、呼び出し側が既定でワークツリーを破棄せず保持するようにする。
   */
  async hasUnmergedWorktreeCommits(
    slug: string,
    baseCommit?: string,
  ): Promise<boolean> {
    const branchName = worktreeBranchForSlug(slug);
    try {
      const git = await this.getGit();
      // Judge whether REMOVAL would lose commits. Removal deletes the
      // checkout directory and (when owned) the slug-derived ref
      // worktree-<slug> — never a user branch the checkout was switched to
      // ("Create branch here", `git switch -c`). So the ref to exclude from
      // the reachability test is the slug ref, not the checkout's current
      // branch: a checkout sitting on feat/x keeps feat/x after removal,
      // and feat/x covering the tip means nothing is lost. When the
      // checkout is unreadable (already removed, etc.), fall back to the
      // slug ref below.
      // 「削除」でコミットが失われるかを判定する。削除はチェックアウトのディレクトリと（所有していれば）スラッグ由来の
      // ref worktree-<slug> を消すが、チェックアウトが切り替えたユーザーのブランチ（「ここにブランチを作成」、`git switch -c`）は
      // 決して消さない。したがって到達可能性の検査から除外すべき ref はチェックアウトの現在のブランチではなくスラッグ ref:
      // feat/x にいるチェックアウトは削除後も feat/x を残し、feat/x が先端をカバーしていれば何も失われない。
      // チェックアウトが読めない場合（既に削除済みなど）は下のスラッグ ref にフォールバックする。
      let ownRef: string | null = null;
      let tipSha = '';
      try {
        const { simpleGit } = await loadSimpleGit();
        const wtGit = simpleGit(this.getUserWorktreePath(slug)).env(gitEnv());
        const abbrev = (await wtGit.revparse(['--abbrev-ref', 'HEAD'])).trim();
        tipSha = (await wtGit.revparse(['HEAD'])).trim();
        // The creation-base shortcut applies to EVERY shape: a checkout
        // still at (or behind) its creation base added no commits, even
        // when the base is unreachable from any branch (a tag checkout, or
        // a branch since moved/deleted).
        // 作成基点による近道はすべての形に適用される: 作成基点にいる（またはそれより後ろの）チェックアウトはコミットを
        // 追加していない。基点がどのブランチからも到達できない場合（タグのチェックアウト、その後移動/削除されたブランチ）でも同様。
        if (baseCommit && tipSha) {
          if (tipSha === baseCommit) return false;
          const count = (
            await wtGit
              .raw(['rev-list', '--count', `${baseCommit}..HEAD`])
              .catch(() => '')
          ).trim();
          if (count === '0') return false;
        }
        if (abbrev !== 'HEAD') {
          ownRef = `refs/heads/${branchName}`;
        }
      } catch {
        // Fall through to the branch-ref probe.
        // ブランチ ref のプローブへ進む。
      }
      if (!tipSha) {
        tipSha = (await git.revparse([branchName])).trim();
        ownRef = `refs/heads/${branchName}`;
      }
      if (!tipSha) return true;
      // List every local branch and remote-tracking ref whose tip is at
      // or above the worktree's tip. If anything other than the slug ref
      // removal may delete appears, the commits are covered. A detached
      // HEAD has no own ref to exclude.
      // 先端がワークツリーの先端以上（先端を含む）であるすべてのローカルブランチとリモート追跡 ref を列挙する。
      // 削除で消えうるスラッグ ref 以外のものが現れれば、コミットはカバーされている。detached HEAD には除外すべき自分の ref は無い。
      const refs = (
        await git.raw([
          'for-each-ref',
          '--contains',
          tipSha,
          '--format=%(refname)',
          'refs/heads',
          'refs/remotes',
        ])
      )
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== ownRef);
      return refs.length === 0;
    } catch (error) {
      // Fail-closed but log so a corrupted ref store or permission
      // problem can be diagnosed: without this, callers see the
      // conservative "has unmerged commits" reply with no clue about
      // the underlying git failure.
      // fail-closed だが、壊れた ref ストアや権限の問題を診断できるようログを残す: これが無いと呼び出し側は、元の git 失敗の
      // 手がかりなしに保守的な「未マージのコミットあり」という答えだけを見ることになる。
      debugLogger.warn(
        `hasUnmergedWorktreeCommits failed for slug ${slug}: ${error}`,
      );
      return true;
    }
  }

  /**
   * Reports whether a worktree has uncommitted tracked changes (staged or
   * unstaged) or untracked files. Used by `ExitWorktreeTool` to refuse
   * `remove` when the user has work in progress.
   *
   * Fail-closed: returns `true` on any git error so the caller assumes the
   * worktree is dirty rather than risking data loss.
   *
   * 日本語
   * ワークツリーに未コミットの追跡変更（ステージ済みまたは未ステージ）や未追跡ファイルがあるかを報告する。
   * ユーザーの作業が進行中のとき `ExitWorktreeTool` が `remove` を拒否するために使う。
   *
   * fail-closed: git エラー時は `true` を返し、呼び出し側がデータ損失の危険を冒さずワークツリーをダーティとみなすようにする。
   * 【補足】worktreeHasWork() と違い ignored ファイルや免除ルールは考慮しない、単純な判定。
   */
  async hasWorktreeChanges(worktreePath: string): Promise<boolean> {
    try {
      // `--no-optional-locks` keeps the read from refreshing and writing the
      // index, so a tree-shipped `.git/hooks/post-index-change` never runs and
      // the probe stays a pure read. The flag is carried in argv — not via
      // simple-git's `.env('GIT_OPTIONAL_LOCKS', '0')`, whose two-arg form
      // *replaces* the child environment (dropping PATH/HOME and hiding the
      // global `core.excludesFile` / `safe.directory`).
      // `--no-optional-locks` で読み取り時に index をリフレッシュして書き込むことを防ぎ、ツリーに含まれる
      // `.git/hooks/post-index-change` が決して実行されず、プローブが純粋な読み取りのままになるようにする。
      // このフラグは argv で渡す — simple-git の `.env('GIT_OPTIONAL_LOCKS', '0')` ではない。その 2 引数形式は子プロセスの
      // 環境変数を「置き換えて」しまう（PATH/HOME が落ち、グローバルな `core.excludesFile` / `safe.directory` が見えなくなる）。
      const { stdout } = await execFileAsync(
        'git',
        [
          ...NO_EXEC_CONFIG,
          '--no-optional-locks',
          'status',
          '--porcelain',
          '--untracked-files=all',
        ],
        {
          cwd: worktreePath,
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      // Porcelain v1 emits one line per change (`XY path`); any line — tracked
      // (` M`), untracked (`??`), or conflicted (`UU`) — means the worktree is
      // not clean.
      // porcelain v1 は変更ごとに 1 行（`XY path`）を出力する。追跡（` M`）、未追跡（`??`）、衝突（`UU`）の
      // いずれの行があってもワークツリーはクリーンではない。
      return stdout.trim().length > 0;
    } catch {
      return true;
    }
  }

  /**
   * Counts uncommitted file changes in a worktree. Returns null if the
   * worktree can't be inspected (which the caller should treat as "dirty").
   * （ワークツリーの未コミットのファイル変更数を数える。調べられない場合は null を返す（呼び出し側は「ダーティ」と扱うべき）。）
   */
  async countWorktreeChanges(
    worktreePath: string,
  ): Promise<{ tracked: number; untracked: number } | null> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        [
          ...NO_EXEC_CONFIG,
          '--no-optional-locks',
          'status',
          '--porcelain',
          '--untracked-files=all',
        ],
        {
          cwd: worktreePath,
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      let tracked = 0;
      let untracked = 0;
      // Porcelain v1: each change line begins with a two-char status code.
      // `??` is untracked; every other code is a tracked change — staged,
      // unstaged, renamed, or conflicted (`UU` and friends, which porcelain v1
      // emits as ordinary lines, so the mid-merge case the previous simple-git
      // enumeration already covered stays covered).
      // porcelain v1: 各変更行は 2 文字の状態コードで始まる。`??` は未追跡、それ以外のコードはすべて追跡ファイルの変更 —
      // ステージ済み、未ステージ、リネーム、衝突（`UU` など。porcelain v1 は通常の行として出力するので、以前の simple-git の
      // 列挙でカバーされていたマージ途中のケースも引き続きカバーされる）。
      for (const line of stdout.split('\n')) {
        if (line.length === 0) continue;
        if (line.startsWith('??')) {
          untracked += 1;
        } else {
          tracked += 1;
        }
      }
      return { tracked, untracked };
    } catch {
      return null;
    }
  }
}
