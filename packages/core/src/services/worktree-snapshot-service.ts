/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worktree snapshot capture/restore (P6, design D7). A snapshot is a
 * self-contained `tar.gz` of a managed worktree's tree plus a JSON metadata
 * header, saved before the worktree is deleted so the work survives cleanup
 * and can be restored when the chat is reopened. Only regenerable output the
 * has-work gate actually waives — ignored `node_modules`/`dist`/`coverage`
 * trees — plus the `.git` link and the session marker are excluded; tracked
 * or non-ignored files under those directory names are work and are
 * archived. Uncommitted tracked deletions are recorded in the header and
 * re-applied on restore, so a deleted file is not resurrected by extraction
 * over a recreated HEAD.
 *
 * 日本語
 * worktree スナップショットの取得／復元（P6、設計 D7）。スナップショットとは、管理対象
 * worktree のツリーを自己完結した `tar.gz` にまとめ、JSON のメタデータヘッダーを添えたもの。
 * worktree を削除する前に保存し、作業が後片付けを生き延びて、チャットを開き直したときに
 * 復元できるようにする。除外するのは、has-work ゲート（作業有無の判定）が実際に免除する
 * 再生成可能な出力 ── git で無視された `node_modules`/`dist`/`coverage` ツリー ── と、
 * `.git` リンク、セッションマーカーだけ。これらのディレクトリ名の下にあっても、追跡済みや
 * 無視されていないファイルは作業とみなしてアーカイブする。未コミットの追跡ファイル削除は
 * ヘッダーに記録して復元時に再適用するので、作り直した HEAD の上に展開しても削除済み
 * ファイルが復活することはない。
 */
// 【補足】このファイルの役割（補足）: 主な公開関数は次のとおり。
//   - buildWorktreeSnapshotMeta(): git の状態からメタデータ（HEAD・ブランチ・削除一覧）を作る
//   - captureWorktreeSnapshot(): tar.gz と .json をアトミックに書き出す
//   - readWorktreeSnapshotMeta() / selectWorktreeSnapshot(): 保存済みスナップショットの検証と選択
//   - restoreWorktreeSnapshot(): 作り直した worktree の上に安全に展開する
//   - verifyRestoredWorktreeSnapshot(): 復元後のチェックアウトがアーカイブと一致するか検証
// 主な呼び出し元は packages/cli/src/serve/server/ 配下の worktree-orphan-cleanup.ts（取得）、
// session-worktree-restore.ts（選択・復元・検証）、worktree-retention.ts、worktree-snapshot-pairs.ts。
// セキュリティ上の要点: アーカイブやメタデータは改ざんされうる入力として扱い、パストラバーサル
// （`..`、絶対パス、シンボリックリンク経由での worktree 外への脱出）や `.git`・セッションマーカー
// といった保護対象の削除を、あらゆる段階で拒否する（フェイルクローズ）。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import {
  WORKTREE_SESSION_FILE,
  computeCarriedIdentities,
  hasHiddenIndexBit,
  isDisposableIgnoredEntry,
  worktreeHasPendingGitOperation,
} from './gitWorktreeService.js';
import { runGit } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';

// 【補足】メタデータ形式のバージョン。v2 で dirty.deleted（削除一覧）が追加された。
// META_READ_MAX_BYTES はメタデータ JSON の読み込み上限（巨大ファイルによる DoS 対策）。
export const WORKTREE_SNAPSHOT_SCHEMA_VERSION = 2;
const META_READ_MAX_BYTES = 64 * 1024;

// 【補足】スナップショットの .json ヘッダーの内容。
export interface WorktreeSnapshotMeta {
  version: number;
  sessionId: string;
  slug: string;
  /** The commit the worktree was created at (its detached base or branch tip). （worktree 作成時のコミット（detached の基点、またはブランチの先端）。） */
  baseCommit: string;
  /** The worktree HEAD at capture time (may be ahead of base). （取得時点の worktree の HEAD（base より進んでいることがある）。） */
  headCommit: string;
  /** The checked-out branch, or '' for a detached worktree. （チェックアウト中のブランチ。detached なら ''。） */
  branch: string;
  dirty: {
    tracked: number;
    untracked: number;
    /**
     * Repo-relative tracked paths absent from the working tree at capture
     * (unstaged or staged deletions, and rename sources). Restore removes
     * them after extraction so the deletion survives; the archive alone
     * cannot represent an absent file.
     *
     * 日本語
     * 取得時点で作業ツリーに存在しない、追跡済みファイルのリポジトリ相対パス
     * （ステージ済み・未ステージの削除、およびリネーム元）。復元時は展開後にこれらを削除して
     * 削除状態を保つ。アーカイブだけでは「ファイルが無いこと」を表現できないため。
     */
    deleted: string[];
  };
  /** Epoch ms when the snapshot was captured. （スナップショット取得時刻（エポックミリ秒）。） */
  createdAt: number;
}

export interface CaptureWorktreeSnapshotOptions {
  worktreePath: string;
  /** Directory the snapshot files are written to (the session chats dir). （スナップショットファイルの書き出し先ディレクトリ（セッションの chats ディレクトリ）。） */
  snapshotDir: string;
  // 【補足】`Omit<T, K>` は T から K のプロパティを除いた型。version と createdAt は
  // captureWorktreeSnapshot() 側で付与するので、呼び出し側は渡さない。
  meta: Omit<WorktreeSnapshotMeta, 'version' | 'createdAt'>;
}

export interface WorktreeSnapshotPaths {
  snapshotPath: string;
  metaPath: string;
  /** Whether actual archive contents and HEAD/branch match the final checkout. （実際のアーカイブ内容と HEAD/ブランチが、取得完了時のチェックアウトと一致するか。） */
  // 【補足】false の場合、取得中に worktree が変更された可能性がある（呼び出し側は削除を控える等の判断に使う）。
  checkoutMatchesCapture: boolean;
}

// 【補足】コミット ID の形式（SHA-1 の 40 桁 または SHA-256 の 64 桁の小文字 16 進）。
const COMMIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A repo-relative path safe to join under a worktree root: relative, no
 * `..` or `.` segment, no backslash or drive/leading separator. The header is
 * validated input to a destructive restore step, so a traversal path is refused.
 *
 * 日本語
 * worktree ルートの下に安全に連結できるリポジトリ相対パスか: 相対パスであり、`..` や `.` の
 * セグメントを含まず、バックスラッシュやドライブ指定・先頭区切りが無いこと。ヘッダーは破壊的な
 * 復元処理への入力として検証されるので、トラバーサル（ディレクトリ外への脱出）を含むパスは拒否する。
 */
function isSafeRelativePath(p: string): boolean {
  if (p.length === 0 || path.isAbsolute(p) || p.includes('\\')) return false;
  return !p
    .split('/')
    .some((segment) => segment === '..' || segment === '.' || segment === '');
}

/**
 * Strip leading `./` segments so a protected-path comparison cannot be
 * bypassed by `./.git` or `././.git` (F4-0). `path.resolve` would normalize
 * these to the same target, but the lexical `.git` / marker prefix checks
 * below run on the raw string, so normalize first.
 *
 * 日本語
 * 先頭の `./` セグメントを取り除き、保護パスの比較が `./.git` や `././.git` で
 * すり抜けられないようにする（F4-0）。`path.resolve` ならこれらを同じ対象に正規化するが、
 * 下の字句的な `.git`／マーカー接頭辞チェックは生の文字列に対して行うので、先に正規化する。
 */
function normalizeRel(p: string): string {
  let n = p;
  while (n.startsWith('./')) n = n.slice(2);
  return n;
}

// 【補足】tar のメンバー名を比較用の正規形にする（先頭 `./` と末尾 `/` を除去）。
function canonicalArchiveMemberName(p: string): string {
  return normalizeRel(p).replace(/\/+$/, '');
}

/**
 * Whether a normalized repo-relative path names a protected target the
 * restore must never remove: the worktree's `.git` or the session marker.
 *
 * 日本語
 * 正規化済みのリポジトリ相対パスが、復元で決して削除してはならない保護対象
 * （worktree の `.git` またはセッションマーカー）を指しているか。
 */
function isProtectedRel(norm: string): boolean {
  // Case-fold: on APFS/NTFS a '.GIT/config' entry aliases '.git/config', so
  // a case-sensitive comparison would let a restore remove the git link
  // (round-6 containment). Capture refuses case variants before starting tar
  // so it cannot create an archive its own reader would reject (R8-7). Also
  // block descendants of the session marker name so an archive cannot
  // pre-create a directory at WORKTREE_SESSION_FILE.
  //
  // 日本語
  // 大文字小文字を同一視する: APFS/NTFS では '.GIT/config' のエントリは '.git/config' の別名に
  // なるので、大文字小文字を区別する比較だと復元が git リンクを削除できてしまう（round-6 の
  // 封じ込め）。取得側は tar を開始する前に大文字小文字違いを拒否するので、自分の読み取り側が
  // 拒否するようなアーカイブを作ることはない（R8-7）。また、セッションマーカー名の配下も
  // ブロックし、アーカイブが WORKTREE_SESSION_FILE の位置に先にディレクトリを作れないようにする。
  const lower = norm.toLowerCase();
  const markerLower = WORKTREE_SESSION_FILE.toLowerCase();
  return (
    lower === '.git' ||
    lower.startsWith('.git/') ||
    lower === markerLower ||
    lower.startsWith(`${markerLower}/`)
  );
}

/**
 * The ignored disposable output the has-work gate waives, split into collapsed
 * directory entries (trailing slash) and individual ignored files. Built from
 * the `!!` records of the gate's own `status --porcelain --ignored=matching
 * -z` listing, so capture excludes exactly what the gate waives (R6-1) and a
 * large `node_modules` does not enumerate file-level and overflow the capture
 * buffer.
 *
 * 日本語
 * has-work ゲートが免除する、git で無視された使い捨て出力。まとめられたディレクトリ
 * エントリ（末尾スラッシュ付き）と個別の無視ファイルに分けて持つ。ゲート自身が使う
 * `status --porcelain --ignored=matching -z` 一覧の `!!` レコードから構築するので、取得は
 * ゲートが免除するものをちょうど除外し（R6-1）、巨大な `node_modules` がファイル単位で
 * 列挙されて取得用バッファをあふれさせることもない。
 */
interface DisposableIgnoredMatcher {
  dirs: string[];
  files: ReadonlySet<string>;
}

/**
 * Whether a worktree-relative path is excluded from the snapshot. `.git`
 * (the worktree link file or a real dir) and the session marker are always
 * excluded. A path is excluded as regenerable output only when it is an
 * ignored disposable file or sits under an ignored disposable directory —
 * the same geometry the has-work gate waives — so a tracked or non-ignored
 * file under `dist/` (or `node_modules/`, `coverage/`) is archived rather than
 * silently dropped, while nested ignored output (`packages/app/node_modules/`)
 * is excluded exactly as the gate waives it.
 *
 * 日本語
 * worktree 相対パスがスナップショットから除外されるか。`.git`（worktree のリンクファイル
 * または実ディレクトリ）とセッションマーカーは常に除外する。再生成可能な出力として除外する
 * のは、無視された使い捨てファイルそのもの、または無視された使い捨てディレクトリの配下に
 * ある場合だけ ── ゲートが免除するのと同じ範囲 ── なので、`dist/`（や `node_modules/`、
 * `coverage/`）配下でも追跡済み・非無視のファイルは黙って落とされずアーカイブされ、入れ子の
 * 無視された出力（`packages/app/node_modules/`）はゲートの免除どおりに除外される。
 */
function isExcludedFromSnapshot(
  relativePath: string,
  matcher: DisposableIgnoredMatcher,
): boolean {
  const norm = relativePath.replace(/^\.\//, '').replace(/\/$/, '');
  if (norm.length === 0) return false;
  if (norm === '.git' || norm.startsWith('.git/')) return true;
  if (norm === WORKTREE_SESSION_FILE) return true;
  if (matcher.files.has(norm)) return true;
  const withSlash = `${norm}/`;
  return matcher.dirs.some((dir) => withSlash.startsWith(dir));
}

/**
 * Check the filesystem entries, including clean tracked files absent from
 * `git status`: a protected case variant would make the archive unreadable by
 * the restore policy. Check only entries the archive actually includes, and
 * never follow a directory symlink while enumerating.
 *
 * 日本語
 * ファイルシステム上のエントリ（`git status` に現れないクリーンな追跡ファイルを含む）を
 * 検査する: 保護パスの大文字小文字違いがあると、復元ポリシーがそのアーカイブを読めなくなる
 * ため。アーカイブに実際に含まれるエントリだけを検査し、列挙中にディレクトリへの
 * シンボリックリンクは決してたどらない。
 * 【補足】FIFO・ソケット・デバイスなど通常ファイル以外も、tar で忠実に保存できないので拒否する。
 */
async function assertNoProtectedCaseVariantPaths(
  worktreePath: string,
  matcher: DisposableIgnoredMatcher,
  prefix = '',
): Promise<void> {
  const directory = path.join(worktreePath, prefix);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (rel === '.git' || rel === WORKTREE_SESSION_FILE) continue;
    if (isProtectedRel(rel)) {
      throw new Error(
        `Worktree snapshot: a case-variant protected path cannot be archived faithfully: ${rel}`,
      );
    }
    if (isExcludedFromSnapshot(rel, matcher)) continue;
    if (entry.isDirectory()) {
      await assertNoProtectedCaseVariantPaths(worktreePath, matcher, rel);
    } else if (entry.isSymbolicLink()) {
      assertSnapshotSymlinkTargetBytes(
        await fs.readlink(path.join(directory, entry.name)),
        rel,
      );
    } else if (!entry.isFile()) {
      // node-tar silently emits no entry for FIFOs, sockets and devices.
      // （node-tar は FIFO・ソケット・デバイスについて何のエントリも出さず黙って無視する。）
      throw new Error(
        `Worktree snapshot: non-regular filesystem entry cannot be archived faithfully: ${rel}`,
      );
    }
  }
}

// 【補足】一時ファイルに書いてから rename で置き換える「アトミック書き込み」。途中でクラッシュしても
// 対象パスに書きかけのファイルが残らない。失敗時は一時ファイルを消して例外を再送出する。
async function atomicWriteFile(
  target: string,
  write: (tmp: string) => Promise<void>,
): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    // The archive can hold private work (e.g. a 0600 ignored file). Create the
    // temp file owner-only BEFORE any content is written: node-tar opens its
    // output at 0o666 & ~umask (0644 under the default umask), so chmod-ing
    // only after the write would leave the archive world-readable for the
    // whole capture (R5-1). Creating it 0600 first keeps it private from the
    // first byte through the rename; the later write preserves the mode.
    //
    // 日本語
    // アーカイブには非公開の作業（例: パーミッション 0600 の無視ファイル）が入りうる。内容を
    // 書く「前に」一時ファイルを所有者のみ読み書き可で作成する: node-tar は出力を
    // 0o666 & ~umask（既定 umask では 0644）で開くので、書き込み後に chmod するだけだと
    // 取得中ずっとアーカイブが誰でも読める状態になる（R5-1）。先に 0600 で作れば、最初の
    // バイトから rename までずっと非公開に保たれる。後の書き込みはモードを維持する。
    const handle = await fs.open(tmp, 'w', 0o600);
    await handle.close();
    await write(tmp);
    await fs.chmod(tmp, 0o600).catch(() => {});
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Read the worktree's HEAD and dirty-state summary to build a snapshot meta
 * header (P6 U3). The session marker is excluded from the counts (it is
 * daemon bookkeeping, not work, and is excluded from the archive too).
 * Tracked deletions and rename sources are recorded so restore can re-apply
 * them. Rejects if the worktree's own `.git` is missing or its git state
 * cannot be read — the caller must not snapshot-and-delete a worktree it
 * cannot describe, and git's upward discovery from a worktree whose own
 * `.git` is gone would otherwise answer about the enclosing repository.
 *
 * 日本語
 * worktree の HEAD と「汚れ」状態の要約を読み、スナップショットのメタヘッダーを作る（P6 U3）。
 * セッションマーカーは件数から除外する（デーモンの管理用ファイルであり作業ではなく、
 * アーカイブからも除外される）。追跡ファイルの削除とリネーム元を記録し、復元時に再適用
 * できるようにする。worktree 自身の `.git` が無い、または git 状態を読めない場合は reject する
 * ── 呼び出し側は、記述できない worktree をスナップショットして削除してはならない。また
 * 自身の `.git` が消えた worktree から git が上位ディレクトリを探索すると、外側のリポジトリに
 * ついて答えてしまう。
 * 【補足】忠実に保存できない状態（隠しインデックスビット、進行中の merge/rebase 等、
 * ステージ内容と作業ツリーの差、skip-worktree 上のステージ、非 UTF-8 の削除パス）を検出したら
 * 例外を投げ、呼び出し側はチェックアウトを削除せずに残す。
 */
export async function buildWorktreeSnapshotMeta(
  worktreePath: string,
  info: {
    sessionId: string;
    slug: string;
    baseCommit: string;
  },
): Promise<Omit<WorktreeSnapshotMeta, 'version' | 'createdAt'>> {
  if (!COMMIT_OID_PATTERN.test(info.baseCommit)) {
    throw new Error(
      `Worktree snapshot meta: invalid baseCommit id (${info.baseCommit})`,
    );
  }
  await fs.access(path.join(worktreePath, '.git'));
  // A hidden index bit (assume-unchanged / skip-worktree) hides a second file
  // version — a staged draft or a tracked deletion — from `git status`, so the
  // worktree tar + status-derived header cannot represent it faithfully and a
  // restore would lose it (P1). Refuse the capture; the caller preserves the
  // checkout. Full index-state capture is part of the restore affordance (U5).
  // （隠しインデックスビット（assume-unchanged / skip-worktree）は、ファイルの別バージョン
  //   ── ステージ済みの下書きや追跡ファイルの削除 ── を `git status` から隠すので、worktree の
  //   tar と status 由来のヘッダーではそれを忠実に表現できず、復元で失われる（P1）。取得を拒否し、
  //   呼び出し側がチェックアウトを保持する。インデックス状態の完全な取得は復元機能（U5）の範囲。）
  if (await hasHiddenIndexBit(worktreePath)) {
    throw new Error(
      'Worktree snapshot meta: an index flag hides a file version; the capture cannot be faithful',
    );
  }
  // A paused merge/rebase/cherry-pick/revert/bisect holds private operation
  // state the tar cannot represent at all: the draft would vanish with the
  // admin dir even if the working files are archived. Refuse the capture;
  // the caller preserves the checkout (P1).
  // （一時停止中の merge/rebase/cherry-pick/revert/bisect は、tar ではまったく表現できない非公開の
  //   操作状態を持つ: 作業ファイルをアーカイブしても、下書きは管理ディレクトリと一緒に消える。
  //   取得を拒否し、呼び出し側がチェックアウトを保持する（P1）。）
  if (await worktreeHasPendingGitOperation(worktreePath)) {
    throw new Error(
      'Worktree snapshot meta: an in-progress git operation holds private state that a snapshot cannot represent',
    );
  }
  const headCommit = (
    await runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'rev-parse',
      'HEAD',
    ])
  ).trim();
  // Always read the branch actually checked out now — never trust a
  // creation-time value: a session may `git switch -c` after a detached
  // creation, and a restore must recreate that branch, not a detached
  // checkout (P2). Empty for a detached HEAD.
  // （作成時の値は決して信用せず、常に今チェックアウトされているブランチを読む: セッションは
  //   detached で作成された後に `git switch -c` するかもしれず、復元では detached ではなくその
  //   ブランチを作り直さねばならない（P2）。detached HEAD なら空文字列。）
  const branch = (
    await runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'branch',
      '--show-current',
    ])
  ).trim();
  const status = await runGit(worktreePath, [
    ...NO_EXEC_CONFIG,
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '-z',
  ]);
  let tracked = 0;
  let untracked = 0;
  const deleted: string[] = [];
  // skip-worktree paths hide the worktree/index difference from `git status`:
  // a staged edit on such a path exists ONLY in the index (the sparse
  // worktree keeps the HEAD content), and Y=' ' cannot prove otherwise.
  // `ls-files -v` marks those entries with `S` whether or not sparse-checkout
  // is enabled (P1 sparse-cone).
  // （skip-worktree のパスは作業ツリーとインデックスの差を `git status` から隠す: そのような
  //   パスのステージ済み編集はインデックスに「しか」存在せず（疎な作業ツリーは HEAD の内容を保つ）、
  //   Y=' ' ではそうでないことを証明できない。`ls-files -v` は sparse-checkout の有効・無効に
  //   かかわらずそれらのエントリに `S` を付ける（P1 sparse-cone）。）
  const skipWorktree = new Set<string>();
  const lsV = await runGit(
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
  for (const row of lsV.split('\0')) {
    // `ls-files -v` emits `<tag> <path>` (no mode/sha columns): S marks the
    // skip-worktree bit. Collect exactly those paths.
    // （`ls-files -v` は `<タグ> <パス>` を出力する（モード／sha 列は無い）。S が skip-worktree
    //   ビットを示す。そのパスだけを集める。）
    if (row.startsWith('S ')) skipWorktree.add(row.slice(2));
  }
  // 【補足】`git status --porcelain -z` の各レコードは "XY <パス>" 形式で NUL 区切り。
  // X はインデックス（ステージ）側、Y は作業ツリー側の状態文字
  // （M=変更, A=追加, D=削除, R=リネーム, C=コピー, T=型変更, ?=未追跡, !=無視）。
  const records = status.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length === 0) continue;
    const xy = record.slice(0, 2);
    const entry = record.slice(3);
    // The archive captures the worktree, not the index. When a path has a
    // staged change (X is a status letter, not ' ' or '?') AND the worktree
    // differs from the index (Y is not ' '), the staged version exists only
    // in the index — the worktree tar would not contain it, and deleting the
    // checkout would lose it (e.g. `git add` then keep editing → `MM`). The
    // snapshot cannot represent that state faithfully, so refuse the capture
    // and let the caller preserve the checkout. Full index-state capture is
    // part of the restore affordance (P6 U5).
    //
    // 日本語
    // アーカイブが取り込むのはインデックスではなく作業ツリー。あるパスにステージ済みの変更が
    // あり（X が ' ' でも '?' でもない状態文字）、かつ作業ツリーがインデックスと異なる（Y が ' ' でない）
    // 場合、ステージされたバージョンはインデックスにしか存在しない ── worktree の tar にはそれが
    // 含まれず、チェックアウトを削除すると失われる（例: `git add` した後も編集を続ける → `MM`）。
    // スナップショットはその状態を忠実に表現できないので、取得を拒否して呼び出し側に
    // チェックアウトを保持させる。インデックス状態の完全な取得は復元機能（P6 U5）の範囲。
    if (xy[0] !== ' ' && xy[0] !== '?' && xy[1] !== ' ') {
      throw new Error(
        `Worktree snapshot meta: staged content differs from the worktree at ${entry}; the index cannot be represented faithfully`,
      );
    }
    // Same loss even with Y=' ': on a skip-worktree path the index may hold
    // a staged blob the sparse working tree never materialized (P1). The
    // stage-vs-worktree check above cannot see it, so refuse explicitly.
    // （Y=' ' でも同じ損失が起きる: skip-worktree のパスでは、疎な作業ツリーが一度も実体化して
    //   いないステージ済み blob をインデックスが持っていることがある（P1）。上のステージ対作業ツリーの
    //   チェックではそれが見えないので、明示的に拒否する。）
    if (
      (xy[0] === 'M' ||
        xy[0] === 'A' ||
        xy[0] === 'R' ||
        xy[0] === 'C' ||
        xy[0] === 'T') &&
      skipWorktree.has(entry)
    ) {
      throw new Error(
        `Worktree snapshot meta: staged content on a skip-worktree path at ${entry}; the sparse worktree cannot represent it`,
      );
    }
    // A rename/copy record is followed by a second NUL-separated record
    // naming the source path — for staged (X) AND worktree-side (Y)
    // renames. A rename deletes the source; a copy keeps it.
    // （リネーム／コピーのレコードの後には、元パスを示す NUL 区切りの 2 つ目のレコードが続く
    //   ── ステージ側（X）でも作業ツリー側（Y）のリネームでも。リネームは元を削除し、コピーは残す。）
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const source = records[i + 1] ?? '';
      i += 1;
      if (entry === WORKTREE_SESSION_FILE) continue;
      tracked += 1;
      // A rename source is a deletion too, but a protected path (the git
      // link or the marker, if tracked) must never enter the deleted list:
      // the reader refuses protected deletions, so recording one would make
      // the whole archive unreadable (round-6).
      // （リネーム元も削除の一種だが、保護パス（git リンクや、追跡されていればマーカー）は決して
      //   削除一覧に入れてはならない: 読み取り側は保護パスの削除を拒否するので、それを記録すると
      //   アーカイブ全体が読めなくなる（round-6）。）
      if (
        (xy[0] === 'R' || xy[1] === 'R') &&
        source.length > 0 &&
        !isProtectedRel(normalizeRel(source))
      ) {
        deleted.push(source);
      }
      continue;
    }
    if (entry === WORKTREE_SESSION_FILE) continue;
    if (xy === '??') {
      untracked += 1;
      continue;
    }
    tracked += 1;
    // Same protected-path policy the reader enforces (case-folded): a
    // case-variant marker deletion on a case-sensitive volume must not
    // enter the deleted list, or the capture writes a header its own
    // reader refuses (round-7).
    // （読み取り側が強制するのと同じ保護パス方針（大文字小文字を同一視）: 大文字小文字を区別する
    //   ボリューム上でのマーカーの大文字小文字違いの削除を削除一覧に入れてはならない。さもないと
    //   自分の読み取り側が拒否するヘッダーを書いてしまう（round-7）。）
    if (
      (xy[0] === 'D' || xy[1] === 'D') &&
      !isProtectedRel(normalizeRel(entry))
    ) {
      deleted.push(entry);
    }
  }
  // git output is decoded as UTF-8; a non-UTF-8 filename arrives as U+FFFD
  // and could not be re-applied by name on restore. Refuse the capture (the
  // caller preserves the checkout) rather than record a deletion that would
  // silently fail to restore.
  // （git の出力は UTF-8 としてデコードされるので、非 UTF-8 のファイル名は U+FFFD（置換文字）として
  //   届き、復元時に名前で再適用できない。復元で黙って失敗する削除を記録するより、取得を拒否する
  //   （呼び出し側がチェックアウトを保持する）。）
  if (deleted.some((p) => p.includes('\uFFFD'))) {
    throw new Error(
      'Worktree snapshot meta: a deleted path is not valid UTF-8; cannot restore it faithfully',
    );
  }
  return {
    ...info,
    branch,
    headCommit,
    dirty: { tracked, untracked, deleted },
  };
}

// Before/after digests alone miss an A/B/A write: tar can hold the intermediate
// bytes. Compare actual archive contents with the final checkout instead of
// discarding a completed snapshot whose earlier bytes may still be useful.
//
// 日本語
// 前後のダイジェスト比較だけでは A→B→A という書き込みを見逃す: tar は途中のバイト列を
// 保持しうる。完成したスナップショット（その以前のバイト列もまだ有用かもしれない）を
// 捨てるのではなく、実際のアーカイブ内容と最終的なチェックアウトを比較する。
interface SnapshotPathKinds {
  files: Set<string>;
  directories: Set<string>;
}

// 【補足】アーカイブを一覧（tar.t）し、含まれるファイルとディレクトリのパス集合を返す
// （ファイルの親ディレクトリも暗黙のディレクトリとして加える）。空パスやルート以外の '.' は不正として拒否。
async function readSnapshotPathKinds(
  snapshotPath: string,
): Promise<SnapshotPathKinds> {
  const files = new Set<string>();
  const directories = new Set<string>();
  const includeParents = (relativePath: string) => {
    let parent = '';
    for (const part of relativePath.split('/').filter(Boolean).slice(0, -1)) {
      parent = `${parent}${part}/`;
      directories.add(parent);
    }
  };
  let unsafeEntryError: Error | undefined;
  await tar.t({
    file: snapshotPath,
    strict: true,
    onReadEntry: (entry) => {
      if (unsafeEntryError) return;
      if (entry.path === '.' || /^\.\/+$/.test(entry.path)) {
        if (entry.type !== 'Directory') {
          unsafeEntryError = new Error(
            'Worktree snapshot: archive member has an empty or root path',
          );
        }
        return;
      }
      const rel = canonicalArchiveMemberName(entry.path);
      if (!rel) {
        unsafeEntryError = new Error(
          'Worktree snapshot: archive member has an empty or root path',
        );
        return;
      }
      if (entry.type === 'Directory') {
        directories.add(`${rel}/`);
      } else {
        files.add(rel);
      }
      includeParents(rel);
    },
  });
  if (unsafeEntryError) throw unsafeEntryError;
  return { files, directories };
}

// 【補足】現在のチェックアウトとアーカイブが完全に一致するかを検証する。手順:
//   1. 作業ツリーを再帰的に走査し、除外対象を除く通常ファイル・シンボリックリンク・ディレクトリを集める。
//   2. 通常ファイルは git と同じ blob ハッシュ（"blob <size>\0" + 内容）と実行ビットで識別子を作る
//      （gitWorktreeService.ts の computeCarriedIdentities）。
//   3. アーカイブ側も各ファイルを同じ方式でハッシュし、ハードリンクは参照先の内容で補う。
//      重複・保護パス・未対応の型があれば archiveValid=false。
//   4. 両者のキーを合わせてソートし、最初の不一致を探す。HEAD とブランチもメタと一致すること。
async function checkoutMatchesCapture(
  worktreePath: string,
  snapshotPath: string,
  matcher: DisposableIgnoredMatcher,
  meta: CaptureWorktreeSnapshotOptions['meta'],
  knownPaths?: SnapshotPathKinds,
): Promise<boolean> {
  const known = knownPaths ?? (await readSnapshotPathKinds(snapshotPath));
  const regularFiles: string[] = [];
  const symlinks = new Map<string, string>();
  const directories = new Set<string>();
  const current = new Map<string, string>();
  const collect = async (prefix = ''): Promise<void> => {
    const entries = await fs.readdir(path.join(worktreePath, prefix), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      // A restored index is allowed to ignore a force-tracked archived file.
      // Archive membership, not that new index, decides what is restorable.
      // （復元後のインデックスが、強制追跡されていたアーカイブ済みファイルを無視していてもよい。
      //   何が復元可能かを決めるのはその新しいインデックスではなく、アーカイブに含まれるかどうか。）
      if (
        isExcludedFromSnapshot(rel, matcher) &&
        !known.files.has(rel) &&
        (entry.isFile() ||
          entry.isSymbolicLink() ||
          (entry.isDirectory() && !known.directories.has(`${rel}/`)))
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        directories.add(`${rel}/`);
        await collect(rel);
      } else if (entry.isSymbolicLink()) {
        const target = await fs.readlink(path.join(worktreePath, rel));
        assertSnapshotSymlinkTargetBytes(target, rel);
        symlinks.set(rel, target);
      } else if (entry.isFile()) {
        regularFiles.push(rel);
      } else {
        throw new Error(
          `Worktree snapshot: non-regular filesystem entry cannot be archived faithfully: ${rel}`,
        );
      }
    }
  };
  await collect();

  // `regularFiles` can have 10^5+ entries on a real checkout; a Set keeps the
  // membership check O(N) instead of O(N^2) synchronously on the event loop.
  // （実際のチェックアウトでは `regularFiles` が 10^5 件以上になりうる。Set を使うことで、
  //   イベントループ上で同期的に行われる所属チェックを O(N^2) ではなく O(N) に保つ。）
  const regularFileSet = new Set(regularFiles);
  for (const entry of await computeCarriedIdentities(
    worktreePath,
    regularFiles,
  )) {
    if (entry.hash === null || !regularFileSet.has(entry.path)) {
      throw new Error('Worktree snapshot: contents changed during capture');
    }
    current.set(
      entry.path,
      `file:${entry.hash}:${entry.executable ? '1' : '0'}`,
    );
  }
  if (current.size !== regularFiles.length) {
    throw new Error('Worktree snapshot: contents changed during capture');
  }
  for (const [rel, target] of symlinks) {
    current.set(rel, `symlink:${JSON.stringify(target)}`);
  }

  const objectFormat = (
    await runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'rev-parse',
      '--show-object-format',
    ])
  ).trim();
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw new Error(
      `Unsupported Git object format in worktree snapshot: ${objectFormat}`,
    );
  }
  const captured = new Map<string, string>();
  const hardlinks = new Map<string, string>();
  let archiveValid = true;
  const captureEntry = (relativePath: string, content: string): void => {
    if (captured.has(relativePath)) {
      archiveValid = false;
      return;
    }
    captured.set(relativePath, content);
  };
  await tar.t({
    file: snapshotPath,
    strict: true,
    onReadEntry: (entry) => {
      const rel = canonicalArchiveMemberName(entry.path);
      if (!rel && entry.type !== 'Directory') {
        archiveValid = false;
        return;
      }
      if (!rel || rel === '.') return;
      if (isProtectedRel(rel)) {
        archiveValid = false;
        return;
      }
      if (entry.type === 'File') {
        const hash = createHash(objectFormat);
        hash.update(`blob ${entry.size}\0`);
        entry.on('data', (chunk: Buffer) => hash.update(chunk));
        entry.on('end', () => {
          captureEntry(
            rel,
            `file:${hash.digest('hex')}:${
              (entry.mode ?? 0) & 0o100 ? '1' : '0'
            }`,
          );
        });
      } else if (entry.type === 'SymbolicLink') {
        captureEntry(rel, `symlink:${JSON.stringify(entry.linkpath ?? '')}`);
      } else if (entry.type === 'Link') {
        if (hardlinks.has(rel)) {
          archiveValid = false;
        } else {
          hardlinks.set(rel, canonicalArchiveMemberName(entry.linkpath ?? ''));
        }
      } else if (entry.type === 'Directory') {
        captureEntry(`${rel}/`, 'directory');
      } else {
        archiveValid = false;
      }
    },
  });
  for (const [rel, target] of hardlinks) {
    const content = captured.get(target);
    if (content === undefined || !content.startsWith('file:')) {
      archiveValid = false;
    } else {
      captureEntry(rel, content);
    }
  }
  const mismatch = [
    ...new Set([...current.keys(), ...directories, ...captured.keys()]),
  ]
    .sort()
    .find((rel) =>
      rel.endsWith('/')
        ? directories.has(rel) !== known.directories.has(rel)
        : current.get(rel) !== captured.get(rel),
    );
  await fs.access(path.join(worktreePath, '.git'));
  const [headCommit, branch] = await Promise.all([
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'rev-parse',
      'HEAD',
    ]),
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'branch',
      '--show-current',
    ]),
  ]);
  return (
    archiveValid &&
    mismatch === undefined &&
    headCommit.trim() === meta.headCommit &&
    branch.trim() === meta.branch
  );
}

/**
 * Capture a worktree to
 * `<snapshotDir>/<sessionId>.<createdAt>.<pid>.worktree-snapshot.tar.gz`
 * with a `.json` metadata header beside it. Both writes are atomic (stage to a
 * temp file, rename), so a crash mid-capture never leaves a half-written
 * archive a later restore would trust. Rejects on any capture error — the
 * caller must not delete the worktree without a durable snapshot.
 *
 * 日本語
 * worktree を `<snapshotDir>/<sessionId>.<createdAt>.<pid>.worktree-snapshot.tar.gz` に取得し、
 * その隣に `.json` のメタデータヘッダーを置く。どちらの書き込みもアトミック（一時ファイルに
 * 書いてから rename）なので、取得途中でクラッシュしても、後の復元が信用してしまうような
 * 書きかけのアーカイブは残らない。取得エラーがあれば必ず reject する ── 呼び出し側は、
 * 永続化されたスナップショット無しに worktree を削除してはならない。
 * 【注意: 実装との差異】この JSDoc は直後の readSnapshotExclusions() ではなく、
 * 下にある captureWorktreeSnapshot() の説明になっている（位置がずれている）。
 * readSnapshotExclusions() の実際の役割は、スナップショットから除外する「無視された使い捨て出力」の
 * 判定器（DisposableIgnoredMatcher）を git status から構築し、保護パスの大文字小文字違いを検査すること。
 */
async function readSnapshotExclusions(
  worktreePath: string,
): Promise<DisposableIgnoredMatcher> {
  // The ignored disposable output the exclusion geometry consults, taken
  // from the SAME listing the has-work gate waives (`status --porcelain
  // --ignored=matching -z`, the `!!` records) so the two geometries cannot
  // drift: a contents-matching rule (`packages/app/node_modules/**`)
  // collapses one level deeper here than `ls-files --directory` would, and
  // the mismatch let the gate count work the archive then dropped (R6-1).
  // Ignored entries stay directory-collapsed, so a large node_modules does
  // not enumerate file-level and overflow the capture buffer; tracked and
  // non-ignored files are not `!!` records and are archived.
  //
  // 日本語
  // 除外範囲の判定が参照する無視された使い捨て出力。has-work ゲートが免除するのと「同じ」一覧
  // （`status --porcelain --ignored=matching -z` の `!!` レコード）から取るので、2 つの判定範囲が
  // ずれることはない: 内容に一致するルール（`packages/app/node_modules/**`）は、ここでは
  // `ls-files --directory` より 1 段深くまとめられ、そのずれのせいでゲートが作業と数えたものを
  // アーカイブが落としていた（R6-1）。無視されたエントリはディレクトリ単位にまとめられたままなので、
  // 巨大な node_modules がファイル単位に列挙されて取得バッファをあふれさせることはない。追跡済み・
  // 非無視のファイルは `!!` レコードではないのでアーカイブされる。
  const statusOut = await runGit(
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
  const ignoredEntries: string[] = [];
  const records = statusOut.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length === 0) continue;
    const xy = record.slice(0, 2);
    const relativePath = normalizeRel(record.slice(3).replace(/\/$/, ''));
    // Refuse BEFORE starting tar: throwing from tar's asynchronous filter
    // escapes the capture promise as an uncaught exception. The normal .git
    // link and daemon marker are intentionally omitted, not capture errors;
    // only their case variants must follow the reader's fail-closed policy.
    // An absent case-variant deletion is safe: it is absent from the tar and
    // buildWorktreeSnapshotMeta already omits it from the deletion header.
    //
    // 日本語
    // tar を開始する「前に」拒否する: tar の非同期フィルターから throw すると、取得の Promise から
    // 漏れて捕捉されない例外になる。通常の .git リンクとデーモンのマーカーは意図的に除外される
    // ものでありエラーではない。読み取り側のフェイルクローズ方針に従わねばならないのは、その
    // 大文字小文字違いだけ。存在しない（削除された）大文字小文字違いは安全: tar には含まれず、
    // buildWorktreeSnapshotMeta も既に削除ヘッダーから省いている。
    if (
      !xy.includes('D') &&
      relativePath !== '.git' &&
      !relativePath.startsWith('.git/') &&
      relativePath !== WORKTREE_SESSION_FILE &&
      isProtectedRel(relativePath)
    ) {
      throw new Error(
        `Worktree snapshot: a case-variant protected path cannot be archived faithfully: ${relativePath}`,
      );
    }
    // A rename/copy record is followed by a bare source-path record on
    // EITHER side (X or Y): never reinterpret that source as an ignored entry
    // (e.g. a source literally named '!! node_modules/source.txt').
    // （リネーム／コピーのレコードの後には、X 側でも Y 側でも、裸の元パスのレコードが続く:
    //   その元パスを無視エントリとして解釈し直してはならない（例: 文字どおり
    //   '!! node_modules/source.txt' という名前の元ファイル）。）
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
    if (xy === '!!') ignoredEntries.push(record.slice(3));
  }
  const matcher: DisposableIgnoredMatcher = {
    dirs: ignoredEntries.filter(
      (e) => e.endsWith('/') && isDisposableIgnoredEntry(e),
    ),
    files: new Set(
      ignoredEntries.filter(
        (e) => !e.endsWith('/') && isDisposableIgnoredEntry(e),
      ),
    ),
  };
  await assertNoProtectedCaseVariantPaths(worktreePath, matcher);
  return matcher;
}

// 【補足】復元後（または既存の）worktree がスナップショットと一致するかを検証する。
// packages/cli/src/serve/server/session-worktree-restore.ts から、復元前の既存チェックアウト確認と
// 復元後の確認に使われる。ほかに同ディレクトリの worktree-orphan-cleanup.ts と
// worktree-retention.ts も、スナップショットが現在のチェックアウトと一致するかの確認に使う。
export async function verifyRestoredWorktreeSnapshot(options: {
  worktreePath: string;
  snapshotPath: string;
  meta: CaptureWorktreeSnapshotOptions['meta'];
}): Promise<boolean> {
  const matcher = await readSnapshotExclusions(options.worktreePath);
  const knownPaths = await readSnapshotPathKinds(options.snapshotPath);
  return checkoutMatchesCapture(
    options.worktreePath,
    options.snapshotPath,
    matcher,
    options.meta,
    knownPaths,
  );
}

function assertSnapshotSymlinkTargetBytes(
  target: string,
  relativePath: string,
): void {
  // The fs/tar string bridge cannot distinguish a literal U+FFFD from a
  // decoded non-UTF-8 target. Refuse either rather than silently rewrite it.
  // （fs/tar の文字列変換では、文字どおりの U+FFFD と、非 UTF-8 のリンク先をデコードした結果とを
  //   区別できない。黙って書き換えるより、どちらも拒否する。）
  if (target.includes('\uFFFD')) {
    throw new Error(
      `Snapshot symlink target cannot be preserved byte-for-byte: ${relativePath}`,
    );
  }
}

// 【補足】スナップショットを取得する本体（説明は上の位置ずれした JSDoc を参照）。手順:
//   1. コミット ID を検証し、.git の存在と除外判定器を用意する。
//   2. メタ JSON を作り 64KiB 以内か確認する。
//   3. tar.gz をアトミックに書き、書いた直後にチェックアウトと一致するか検証する。
//   4. メタ JSON をアトミックに書く（失敗したら tar.gz も消して例外を再送出）。
// 呼び出し元: packages/cli/src/serve/server/worktree-orphan-cleanup.ts。
export async function captureWorktreeSnapshot(
  options: CaptureWorktreeSnapshotOptions,
): Promise<WorktreeSnapshotPaths> {
  const { worktreePath, snapshotDir, meta } = options;
  if (
    !COMMIT_OID_PATTERN.test(meta.baseCommit) ||
    !COMMIT_OID_PATTERN.test(meta.headCommit)
  ) {
    throw new Error('Worktree snapshot: invalid commit id');
  }
  await fs.access(path.join(worktreePath, '.git'));
  const matcher = await readSnapshotExclusions(worktreePath);
  const fullMeta: WorktreeSnapshotMeta = {
    version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
    createdAt: Date.now(),
    ...meta,
  };
  const serializedMeta = `${JSON.stringify(fullMeta, null, 2)}\n`;
  if (Buffer.byteLength(serializedMeta, 'utf8') > META_READ_MAX_BYTES) {
    throw new Error('Worktree snapshot metadata exceeds 64 KiB');
  }
  await fs.mkdir(snapshotDir, { recursive: true });
  // A session UUID may be reused (superseded records, caller-supplied id):
  // never let a later capture overwrite an earlier archive pair of the same
  // sessionId. Suffix by capture time and pid; readers glob on the
  // `<sessionId>.*.worktree-snapshot.*` prefix (D7) (P1 collision).
  // （セッション UUID は再利用されうる（置き換えられた記録、呼び出し側指定の id）: 後の取得が、
  //   同じ sessionId の以前のアーカイブ組を上書きしないようにする。取得時刻と pid を接尾辞に付け、
  //   読み取り側は `<sessionId>.*.worktree-snapshot.*` の接頭辞で探す（D7）（P1 衝突）。）
  const base = path.join(
    snapshotDir,
    `${meta.sessionId}.${fullMeta.createdAt}.${process.pid}.worktree-snapshot`,
  );
  const snapshotPath = `${base}.tar.gz`;
  const metaPath = `${base}.json`;

  let matchesCheckout = true;
  await atomicWriteFile(snapshotPath, async (tmp) => {
    await tar.create(
      {
        cwd: worktreePath,
        file: tmp,
        gzip: true,
        portable: true,
        noMtime: true,
        // tar 7.5.22 can close gzip twice while finishing parallel hardlink
        // jobs, escaping its promise as an unhandled stream error.
        // （tar 7.5.22 は並列のハードリンク処理の完了時に gzip を二重に閉じることがあり、
        //   それが Promise から漏れて未処理のストリームエラーになる。そのため並列度を 1 にする。）
        jobs: 1,
        filter: (p) => !isExcludedFromSnapshot(p, matcher),
      },
      ['.'],
    );
    matchesCheckout = await checkoutMatchesCapture(
      worktreePath,
      tmp,
      matcher,
      meta,
    );
  });

  try {
    await atomicWriteFile(metaPath, async (tmp) => {
      await fs.writeFile(tmp, serializedMeta, 'utf8');
    });
  } catch (error) {
    await fs.rm(snapshotPath, { force: true }).catch(() => {});
    throw error;
  }

  return {
    snapshotPath,
    metaPath,
    checkoutMatchesCapture: matchesCheckout,
  };
}

/**
 * Read and validate a snapshot metadata header. An unknown schema version is
 * refused rather than mis-restored; a missing or malformed header rejects.
 * Version 1 headers (no recorded deletions) are refused: they cannot
 * faithfully restore a tracked deletion.
 *
 * 日本語
 * スナップショットのメタデータヘッダーを読み、検証する。未知のスキーマバージョンは誤って
 * 復元するより拒否する。ヘッダーが無い・不正な形式なら reject する。バージョン 1 のヘッダー
 * （削除の記録が無い）は拒否する: 追跡ファイルの削除を忠実に復元できないため。
 * 【補足】JSON.parse の結果は unknown として受け、各フィールドの型・非負整数・パスの安全性を
 * 手作業で検査してから WorktreeSnapshotMeta として返す（TypeScript の型は実行時には検査されないため）。
 */
export async function readWorktreeSnapshotMeta(
  metaPath: string,
): Promise<WorktreeSnapshotMeta> {
  if ((await fs.stat(metaPath)).size > META_READ_MAX_BYTES) {
    throw new Error(`Worktree snapshot metadata exceeds 64 KiB: ${metaPath}`);
  }
  const raw = await fs.readFile(metaPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`Worktree snapshot meta at ${metaPath} is not an object`);
  }
  const v = parsed as Record<string, unknown>;
  if (v['version'] !== WORKTREE_SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported worktree snapshot version ${String(v['version'])} at ${metaPath}`,
    );
  }
  const safeCount = (value: unknown): boolean =>
    Number.isSafeInteger(value) && (value as number) >= 0;
  if (
    typeof v['sessionId'] !== 'string' ||
    v['sessionId'].length === 0 ||
    typeof v['slug'] !== 'string' ||
    v['slug'].length === 0 ||
    typeof v['baseCommit'] !== 'string' ||
    typeof v['headCommit'] !== 'string' ||
    typeof v['branch'] !== 'string' ||
    !safeCount(v['createdAt'])
  ) {
    throw new Error(`Worktree snapshot meta at ${metaPath} is malformed`);
  }
  const dirty = v['dirty'];
  if (dirty === null || typeof dirty !== 'object') {
    throw new Error(`Worktree snapshot meta at ${metaPath} is malformed`);
  }
  const d = dirty as Record<string, unknown>;
  if (
    !safeCount(d['tracked']) ||
    !safeCount(d['untracked']) ||
    !Array.isArray(d['deleted']) ||
    !d['deleted'].every(
      (p) =>
        typeof p === 'string' &&
        isSafeRelativePath(normalizeRel(p)) &&
        !isProtectedRel(normalizeRel(p)),
    )
  ) {
    throw new Error(`Worktree snapshot meta at ${metaPath} is malformed`);
  }
  return parsed as WorktreeSnapshotMeta;
}

// 【補足】selectWorktreeSnapshot() が返す、選ばれたスナップショット組（tar.gz と json）とその
// メタデータ・tar.gz のナノ秒精度の更新時刻（bigint）。
export interface SelectedWorktreeSnapshot
  extends Pick<WorktreeSnapshotPaths, 'snapshotPath' | 'metaPath'> {
  meta: WorktreeSnapshotMeta;
  mtimeNs: bigint;
}

// 【補足】ディレクトリ内から、指定セッション・スラッグに対応するスナップショット組を選ぶ。
// archiveKey（tar.gz のファイル名）指定時はそれだけを、未指定なら最新（createdAt 降順、
// 同時刻なら mtime 降順、さらにパス名順）を返す。安全策として:
//   - archiveKey にパス区切りや `..` を含めさせない（ディレクトリ外参照の防止）。
//   - 組の各ファイルが通常ファイルかつハードリンク数 1（他所と共有されていない）であることを要求。
//   - メタのコミット ID が不正、または sessionId が一致しなければ例外。slug が違う組は、
//     archiveKey 未指定なら候補から外し、指定時は例外とする。
// archiveKey 指定時に対象が見つからなければ undefined を返す。
// 主な呼び出し元: packages/cli/src/serve/server/session-worktree-restore.ts、worktree-retention.ts
// （ほかに同ディレクトリの worktree-snapshot-pairs.ts、worktree-orphan-cleanup.ts、session-list.ts 等）。
export async function selectWorktreeSnapshot(options: {
  directory: string;
  sessionId: string;
  slug: string;
  archiveKey?: string;
}): Promise<SelectedWorktreeSnapshot | undefined> {
  if (!path.isAbsolute(options.directory)) {
    throw new Error('Snapshot directory must be an absolute path');
  }
  const archiveSuffix = '.worktree-snapshot.tar.gz';
  const metaSuffix = '.worktree-snapshot.json';
  const archiveKey = options.archiveKey;
  if (
    archiveKey !== undefined &&
    (archiveKey.length === 0 ||
      archiveKey.includes('..') ||
      archiveKey.includes('/') ||
      archiveKey.includes('\\') ||
      !archiveKey.endsWith(archiveSuffix) ||
      !archiveKey.startsWith(`${options.sessionId}.`))
  ) {
    throw new Error('Invalid worktree snapshot archive key');
  }
  let directoryStat;
  try {
    directoryStat = await fs.lstat(options.directory);
  } catch (error) {
    if (
      archiveKey !== undefined &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return undefined;
    }
    throw error;
  }
  if (!directoryStat.isDirectory()) {
    throw new Error('Snapshot directory is not a directory');
  }
  const names = await fs.readdir(options.directory);
  const prefix = `${options.sessionId}.`;
  const matchingNames = names.filter(
    (name) =>
      name.startsWith(prefix) &&
      (name.endsWith(archiveSuffix) || name.endsWith(metaSuffix)),
  );
  if (archiveKey !== undefined && !matchingNames.includes(archiveKey)) {
    return undefined;
  }
  const bases = new Set(
    (archiveKey === undefined ? matchingNames : [archiveKey]).map((name) =>
      name.endsWith(archiveSuffix)
        ? name.slice(0, -'.tar.gz'.length)
        : name.slice(0, -'.json'.length),
    ),
  );
  const selected: SelectedWorktreeSnapshot[] = [];
  for (const base of [...bases].sort()) {
    const snapshotPath = path.join(options.directory, `${base}.tar.gz`);
    const metaPath = path.join(options.directory, `${base}.json`);
    for (const file of [snapshotPath, metaPath]) {
      let stat;
      try {
        stat = await fs.lstat(file, { bigint: true });
      } catch (error) {
        if (
          archiveKey !== undefined &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          return undefined;
        }
        throw error;
      }
      if (!stat.isFile() || stat.nlink !== 1n) {
        throw new Error(
          `Snapshot pair file is not an owned regular file: ${file}`,
        );
      }
      if (file === metaPath && stat.size > 64n * 1024n) {
        throw new Error(`Snapshot metadata exceeds 64 KiB: ${file}`);
      }
    }
    const meta = await readWorktreeSnapshotMeta(metaPath);
    if (
      !COMMIT_OID_PATTERN.test(meta.baseCommit) ||
      !COMMIT_OID_PATTERN.test(meta.headCommit)
    ) {
      throw new Error(`Snapshot pair has invalid commit ids: ${metaPath}`);
    }
    if (meta.sessionId !== options.sessionId) {
      throw new Error(`Snapshot pair identity mismatch: ${metaPath}`);
    }
    if (meta.slug !== options.slug) {
      if (archiveKey !== undefined) {
        throw new Error(`Snapshot pair identity mismatch: ${metaPath}`);
      }
      continue;
    }
    const mtimeNs = (await fs.lstat(snapshotPath, { bigint: true })).mtimeNs;
    selected.push({ snapshotPath, metaPath, meta, mtimeNs });
  }
  selected.sort(
    (a, b) =>
      b.meta.createdAt - a.meta.createdAt ||
      (a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs < b.mtimeNs ? 1 : -1) ||
      (a.snapshotPath < b.snapshotPath
        ? -1
        : a.snapshotPath > b.snapshotPath
          ? 1
          : 0),
  );
  return (
    selected.find(
      (entry) => path.basename(entry.snapshotPath) === archiveKey,
    ) ?? (archiveKey === undefined ? selected[0] : undefined)
  );
}

/**
 * Extract a snapshot over a freshly recreated worktree and re-apply the
 * recorded tracked deletions, without losing any archived content. The caller
 * recreates the worktree (detached at the recorded HEAD, or on the recorded
 * branch) first. Extract non-link members with strict mode, then re-create
 * archived symlinks after all other members.
 *
 * 1. Clear a conflicting HEAD target for every archived non-directory entry:
 *    node-tar replaces a file with a directory but not a directory with a
 *    file, so a dir→file replacement would otherwise silently drop the
 *    archived file.
 * 2. Re-apply the *pure* deletions (paths absent from the archive) before
 *    extraction, so a deleted tracked file is not resurrected from HEAD. A
 *    deleted path the session recreated (present in the archive) is left for
 *    extraction to restore — removing it would delete the session's new
 *    content. A deleted path that became a directory holds archived content
 *    and is likewise left alone.
 * 3. Extract with `strict`, so any residual conflict fails loudly rather than
 *    silently dropping content.
 *
 * Regenerable directories were excluded at capture and are not restored.
 * Index state (staged vs unstaged) is not preserved — the contract is that no
 * file content is lost.
 *
 * 日本語
 * 作り直したばかりの worktree の上にスナップショットを展開し、記録された追跡ファイルの削除を
 * 再適用する。アーカイブ内容は一切失わない。呼び出し側が先に worktree を作り直しておく
 * （記録された HEAD で detached、または記録されたブランチ上）。リンク以外のメンバーを strict
 * モードで展開し、その後アーカイブされたシンボリックリンクを他の全メンバーの後で作り直す。
 *
 * 1. アーカイブされた非ディレクトリのエントリそれぞれについて、衝突する HEAD 側の対象を
 *    片付ける: node-tar はファイルをディレクトリで置き換えるが、ディレクトリをファイルでは
 *    置き換えないので、そのままではディレクトリ→ファイルの置き換えでアーカイブ済みファイルが
 *    黙って失われる。
 * 2. 展開の前に「純粋な」削除（アーカイブに無いパス）を再適用し、削除された追跡ファイルが
 *    HEAD から復活しないようにする。セッションが作り直した削除済みパス（アーカイブにある）は
 *    展開による復元に任せる ── 削除するとセッションの新しい内容が消えてしまう。削除済みパスが
 *    ディレクトリになっている場合もアーカイブ内容を持つので同様に触らない。
 * 3. `strict` で展開し、残った衝突があれば黙って内容を落とすのではなく大きく失敗させる。
 *
 * 再生成可能なディレクトリは取得時に除外済みで、復元されない。インデックス状態
 * （ステージ済みか否か）は保持しない ── 契約は「ファイル内容を失わないこと」である。
 * 【補足】実装上は上記に加え、あらゆる削除・展開の前に全メンバーについて
 * 「字句的な封じ込め（confine）」と「realpath による実体の封じ込め（assertRealContained）」を
 * 検査し、シンボリックリンク経由で worktree 外や `.git` を壊せないようにしている。
 * ハードリンクとシンボリックリンクは展開時には作らず、最後に検査付きで自前で作成する。
 */
export async function restoreWorktreeSnapshot(
  snapshotPath: string,
  targetWorktreePath: string,
  meta: WorktreeSnapshotMeta,
): Promise<void> {
  await fs.mkdir(targetWorktreePath, { recursive: true });
  const root = path.resolve(targetWorktreePath);
  const realRoot = await fs.realpath(root);
  const archived = new Map<string, string>();
  const hardlinks: Array<[string, string]> = [];
  const archivedSymlinks = new Map<string, string>();
  let unsafeEntryError: Error | undefined;
  await tar.t({
    file: snapshotPath,
    strict: true,
    onReadEntry: (entry) => {
      if (unsafeEntryError) return;
      if (entry.path === '.' || /^\.\/+$/.test(entry.path)) {
        if (entry.type !== 'Directory') {
          unsafeEntryError = new Error(
            `Unsafe path in snapshot archive: ${entry.path}`,
          );
        }
        return;
      }
      const norm = canonicalArchiveMemberName(entry.path);
      if (!norm) {
        unsafeEntryError = new Error(
          `Unsafe path in snapshot archive: ${entry.path}`,
        );
        return;
      }
      if (
        entry.type !== 'File' &&
        entry.type !== 'Directory' &&
        entry.type !== 'SymbolicLink' &&
        entry.type !== 'Link'
      ) {
        unsafeEntryError = new Error(
          `Unsupported entry type in snapshot archive: ${entry.type}`,
        );
        return;
      }
      if (archived.has(norm)) {
        unsafeEntryError = new Error(
          `Duplicate path in snapshot archive: ${entry.path}`,
        );
        return;
      }
      archived.set(norm, entry.type);
      if (entry.type === 'Link') {
        hardlinks.push([norm, entry.linkpath ?? '']);
      }
      if (entry.type === 'SymbolicLink') {
        const target = entry.linkpath ?? '';
        try {
          assertSnapshotSymlinkTargetBytes(target, norm);
        } catch (error) {
          unsafeEntryError =
            error instanceof Error ? error : new Error(String(error));
          return;
        }
        archivedSymlinks.set(norm, target);
      }
    },
  });
  if (unsafeEntryError) throw unsafeEntryError;
  // 【補足】字句的な封じ込め: 相対パスとして安全で、保護パスでなく、root 配下に解決されることを
  // 確認して絶対パスを返す。違反なら例外。
  const confine = (rel: string): string => {
    const norm = normalizeRel(rel);
    if (!isSafeRelativePath(norm)) {
      throw new Error(`Unsafe path in snapshot meta: ${rel}`);
    }
    if (isProtectedRel(norm)) {
      throw new Error(`Snapshot meta names a protected path: ${rel}`);
    }
    const target = path.resolve(root, norm);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Snapshot path escapes worktree root: ${rel}`);
    }
    return target;
  };
  // The lexical confine() above is not enough: a committed symlink can make a
  // lexically-inside path resolve outside the root, and fs.rm follows the
  // parent symlink (deleting an outside file). Resolve the parent's realpath
  // and require it under the real root before any removal.
  // （上の字句的な confine() だけでは不十分: コミットされたシンボリックリンクにより、字句上は
  //   内側のパスが root の外へ解決されうるし、fs.rm は親のシンボリックリンクをたどる（外部の
  //   ファイルを消してしまう）。削除の前に親の realpath を解決し、実体の root 配下であることを要求する。）
  // 【補足】親ディレクトリをたどりながら、最初に実在する祖先で realpath を取り、それが realRoot 配下か、
  // その下の対象が保護パスに解決されないかを確認する。
  const assertRealContained = async (target: string, rel: string) => {
    for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
      let realParent: string;
      try {
        realParent = await fs.realpath(parent);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const replacesTrackedEntry =
          code === 'ENOTDIR' &&
          archived.get(
            normalizeRel(path.relative(root, parent).split(path.sep).join('/')),
          ) === 'Directory';
        if (code !== 'ENOENT' && !replacesTrackedEntry) throw error;
        // Missing descendants are created later. A tracked regular file (or a
        // symlink to a file) can also stand where an archived Directory
        // belongs, making a deeper realpath throw ENOTDIR; that entry is
        // removed only after all containment and protected-path checks pass.
        // At least one real ancestor must still prove containment.
        // （存在しない子孫は後で作られる。アーカイブで Directory であるべき場所に追跡済みの通常
        //   ファイル（やファイルへのシンボリックリンク）が立っていることもあり、その場合はより深い
        //   realpath が ENOTDIR を投げる。そのエントリは、全ての封じ込め・保護パス検査を通過した後で
        //   のみ削除される。少なくとも 1 つの実在する祖先が封じ込めを証明しなければならない。）
        if (parent === root) throw error;
        continue;
      }
      if (
        realParent !== realRoot &&
        !realParent.startsWith(realRoot + path.sep)
      ) {
        throw new Error(
          `Snapshot path resolves outside worktree root via symlink: ${rel}`,
        );
      }
      const resolved = path.join(realParent, path.relative(parent, target));
      const resolvedRel = path
        .relative(realRoot, resolved)
        .split(path.sep)
        .join('/');
      if (resolvedRel && isProtectedRel(resolvedRel)) {
        throw new Error(
          `Snapshot path resolves to a protected path via symlink: ${rel}`,
        );
      }
      return;
    }
  };
  // Check every member, including Directory entries, before ANY removal or
  // extraction. preservePaths disables node-tar's own traversal protection;
  // lexical checks alone would miss a pre-existing parent symlink (R8 audit).
  // （いかなる削除・展開よりも前に、Directory エントリを含む全メンバーを検査する。preservePaths は
  //   node-tar 自身のトラバーサル保護を無効にし、字句的な検査だけでは既存の親シンボリックリンクを
  //   見逃すため（R8 監査）。）
  for (const [rel] of archived) {
    await assertRealContained(confine(rel), rel);
  }
  for (const [, rawTarget] of hardlinks) {
    const targetRel = canonicalArchiveMemberName(rawTarget);
    const target = confine(targetRel);
    if (archived.get(targetRel) !== 'File') {
      throw new Error(
        `Snapshot hardlink target is not an archived regular file: ${rawTarget}`,
      );
    }
    await assertRealContained(target, targetRel);
    const realTarget = await fs.realpath(target).catch(() => null);
    if (realTarget !== null) {
      if (
        realTarget !== realRoot &&
        !realTarget.startsWith(realRoot + path.sep)
      ) {
        throw new Error(
          `Snapshot hardlink resolves outside worktree root: ${targetRel}`,
        );
      }
      const realTargetRel = path
        .relative(realRoot, realTarget)
        .split(path.sep)
        .join('/');
      if (realTargetRel && isProtectedRel(realTargetRel)) {
        throw new Error(
          `Snapshot hardlink resolves to a protected path: ${targetRel}`,
        );
      }
    }
  }
  // All containment checks have completed before removing anything. Clear a
  // tracked regular file or in-root non-protected symlink only where a
  // Directory member explicitly replaces it, after every nested protected-path
  // check passes, so nested descendants restore into a real directory without
  // hitting ENOTDIR or traversing a committed symlink into another directory.
  // （削除の前に全ての封じ込め検査が完了している。追跡済みの通常ファイルや root 内の非保護
  //   シンボリックリンクを片付けるのは、Directory メンバーがそれを明示的に置き換える場所だけで、
  //   入れ子の保護パス検査をすべて通過した後に限る。これにより、入れ子の子孫は ENOTDIR に
  //   当たったり、コミットされたシンボリックリンクを通って別ディレクトリへ入り込んだりせず、
  //   実ディレクトリの中に復元される。）
  const filesToClear: string[] = [];
  for (const [rel, type] of archived) {
    if (type !== 'Directory') continue;
    const target = confine(rel);
    const stat = await fs.lstat(target).catch((error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (
        code === 'ENOTDIR' &&
        filesToClear.some((file) => target.startsWith(file + path.sep))
      ) {
        return null;
      }
      throw error;
    });
    if (stat?.isFile()) {
      await assertRealContained(target, rel);
      const realTarget = await fs.realpath(target);
      const realRel = path
        .relative(realRoot, realTarget)
        .split(path.sep)
        .join('/');
      // A nested member can alias the top-level protected gitfile through an
      // existing symlink. Parent containment alone does not protect that file.
      // （入れ子のメンバーが既存のシンボリックリンクを通じて最上位の保護された gitfile の別名に
      //   なりうる。親の封じ込めだけではそのファイルを守れない。）
      if (isProtectedRel(realRel)) {
        throw new Error(
          `Snapshot directory replacement targets a protected path: ${rel}`,
        );
      }
      filesToClear.push(target);
    } else if (stat?.isSymbolicLink()) {
      await assertRealContained(target, rel);
      const realTarget = await fs.realpath(target).catch(() => null);
      if (realTarget === null) {
        throw new Error(
          `Snapshot path resolves outside worktree root via symlink: ${rel}`,
        );
      }
      if (
        realTarget !== realRoot &&
        !realTarget.startsWith(realRoot + path.sep)
      ) {
        throw new Error(
          `Snapshot path resolves outside worktree root via symlink: ${rel}`,
        );
      }
      const realRel = path
        .relative(realRoot, realTarget)
        .split(path.sep)
        .join('/');
      if (realRel && isProtectedRel(realRel)) {
        throw new Error(
          `Snapshot directory replacement targets a protected path: ${rel}`,
        );
      }
      filesToClear.push(target);
    }
  }
  // 【補足】ここから実際の変更: (a) ディレクトリに置き換わるファイル／リンクを削除、
  // (b) ファイルに置き換わるディレクトリを削除、(c) アーカイブに無い純粋な削除を再適用。
  for (const target of filesToClear) {
    await fs.rm(target, { force: true });
  }
  for (const [rel, type] of archived) {
    if (type === 'Directory') continue;
    const target = confine(rel);
    const stat = await fs.lstat(target).catch(() => null);
    if (stat?.isDirectory()) {
      await assertRealContained(target, rel);
      await fs.rm(target, { recursive: true, force: true });
    }
  }
  for (const rel of meta.dirty.deleted) {
    const target = confine(rel);
    const norm = normalizeRel(rel).replace(/\/$/, '');
    if (archived.has(norm)) continue;
    const stat = await fs.lstat(target).catch(() => null);
    if (stat?.isDirectory()) continue;
    await assertRealContained(target, rel);
    await fs.rm(target, { force: true, recursive: true });
  }

  // Git does not track directories. Prune empty unarchived HEAD parent
  // directories along deleted paths BEFORE tar.extract and archivedSymlinks
  // so archived dir->file and dir->symlink replacements never hit ENOTDIR or
  // traverse a newly materialized symlink to delete another directory.
  // （git はディレクトリを追跡しない。tar.extract と archivedSymlinks の「前に」、削除パスに沿った
  //   アーカイブに無い空の HEAD 親ディレクトリを刈り込む。これにより、アーカイブ済みの
  //   ディレクトリ→ファイル／ディレクトリ→シンボリックリンクの置き換えが ENOTDIR に当たったり、
  //   新しく作られたシンボリックリンクをたどって別ディレクトリを消したりしない。）
  // 【補足】深いパスから順（セグメント数の降順）に処理し、途中にシンボリックリンクを含むパスは触らない。
  const parents = new Set<string>();
  for (const rel of meta.dirty.deleted) {
    let parent = path.posix.dirname(normalizeRel(rel).replace(/\/+$/, ''));
    while (parent !== '.' && parent !== '..') {
      parents.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const hasSymlinkComponent = async (rel: string): Promise<boolean> => {
    let cursor = '';
    for (const part of rel.split('/')) {
      cursor = cursor ? `${cursor}/${part}` : part;
      const stat = await fs.lstat(confine(cursor)).catch((error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return null;
        throw error;
      });
      if (stat === null) return false;
      if (stat.isSymbolicLink()) return true;
    }
    return false;
  };
  for (const rel of [...parents].sort(
    (left, right) => right.split('/').length - left.split('/').length,
  )) {
    if (archived.has(rel)) continue;
    if (await hasSymlinkComponent(rel)) continue;
    const target = confine(rel);
    const stat = await fs.lstat(target).catch((error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    });
    if (!stat?.isDirectory()) continue;
    await assertRealContained(target, rel);
    const entries = await fs.readdir(target);
    if (entries.length === 0) await fs.rmdir(target);
  }

  await tar.extract({
    file: snapshotPath,
    cwd: targetWorktreePath,
    strict: true,
    // Replace existing HEAD files so creation applies the archived mode.
    // （既存の HEAD のファイルを置き換え、作成時にアーカイブのモード（パーミッション）が適用されるようにする。）
    unlink: true,
    // Keep absolute and ../ link targets (R8-5), but never materialize an
    // archived SymbolicLink or Link during extraction: a later member could
    // traverse a newly created symlink (or a hardlink to a HEAD relative
    // symlink) as a parent and escape the worktree root.
    // （絶対パスや ../ のリンク先は保持する（R8-5）が、展開中にアーカイブのシンボリックリンクや
    //   ハードリンクを実体化することは決してしない: 後続のメンバーが、新しく作られたシンボリック
    //   リンク（または HEAD の相対シンボリックリンクへのハードリンク）を親としてたどり、worktree
    //   ルートの外へ脱出しうるため。）
    filter: (_path, entry) =>
      'type' in entry && entry.type !== 'SymbolicLink' && entry.type !== 'Link',
    // Lexical member checks and real-ancestor checks above remain the
    // OUT-OF-ROOT gate alongside the deferred link creation below.
    // （上の字句的なメンバー検査と実在祖先の検査が、下の遅延リンク作成とあわせて、root 外への
    //   脱出を防ぐ関門であり続ける。）
    preservePaths: true,
  });
  // 【補足】展開後にハードリンクを自前で作成する（参照先が root 内の通常ファイルであることを再確認）。
  for (const [memberRel, rawTarget] of hardlinks) {
    const targetRel = canonicalArchiveMemberName(rawTarget);
    const memberPath = confine(memberRel);
    const targetPath = confine(targetRel);
    await assertRealContained(memberPath, memberRel);
    await assertRealContained(targetPath, targetRel);
    const targetStat = await fs.lstat(targetPath);
    if (!targetStat.isFile()) {
      throw new Error(
        `Snapshot hardlink target is not a regular file: ${rawTarget}`,
      );
    }
    await fs.mkdir(path.dirname(memberPath), { recursive: true });
    const memberStat = await fs.lstat(memberPath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (memberStat?.isDirectory()) {
      throw new Error(
        `Snapshot hardlink conflicts with a directory: ${memberRel}`,
      );
    }
    if (memberStat !== null) await fs.unlink(memberPath);
    await fs.link(targetPath, memberPath);
  }
  // 【補足】最後にシンボリックリンクを作成する。リンク先自体は（絶対パスでも）そのまま保存するが、
  // リンクを置く場所は root 内であることを検査する。全メンバー展開後なので、後続メンバーが
  // このリンクをたどることはない。
  for (const [rel, linkTarget] of archivedSymlinks) {
    const target = confine(rel);
    await assertRealContained(target, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const stat = await fs.lstat(target).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (stat?.isDirectory()) {
      throw new Error(`Snapshot symlink conflicts with a directory: ${rel}`);
    }
    if (stat !== null) await fs.unlink(target);
    await fs.symlink(linkTarget, target);
  }
}
