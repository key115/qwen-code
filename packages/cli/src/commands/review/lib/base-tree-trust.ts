/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The base-tree reuse fence's trust state, persisted OUTSIDE the sandbox's
// read-write mount — beside the worktree leases in the global trusted review
// state root.
//
// Every fence decision comes from this file ALONE. The markers inside the
// base tree (`.qwen-review-base-ok`, `.qwen-review-base-failed`) are notes for
// a human looking at the tree, never evidence: the tree is a child of the
// directory the sandbox mounts read-write, so anything stored in it is the
// reviewed code's to forge — a certifying marker can be stamped, and a
// settling one planted to suppress the A/B lane for the whole round while the
// report reads as infrastructure. (That was the nonce-in-marker design's
// hole: the nonce sat in cleartext on line 2, readable from the mount it was
// meant to authenticate against.) What this file records per tree is what a
// mount cannot supply: the base commit the run pinned, whether the build
// succeeded or failed, and the untracked inventory the build legitimately
// left — path, size and ctime per file, so an in-place rewrite of a recorded
// file (`dist/cli.js` is exactly what a host-side A/B executes) is as visible
// as an added one.
//
// One file per plan path, ROTATED IN PLACE on a new run's first ask: the run
// identity lives INSIDE the file, and a caller whose identity disagrees
// replaces the whole file — fresh nonce, records dropped — instead of landing
// on a sibling file keyed to an earlier run's timestamps. With one file there
// is no earlier generation left to adopt, so pinning the plan's timestamps
// (forward or back) cannot hand a later run a state file shaped while the
// reviewed code held the mount; the pin only rotates, and rotation certifies
// nothing.
//
// 日本語
// ベースツリー再利用フェンス（base-tree reuse fence）の信頼状態。サンドボックスの読み書き可能なマウントの「外側」、
// グローバルな信頼済みレビュー状態ルートでワークツリーのリース（lease）と並べて永続化する。
//
// フェンスのあらゆる判断はこのファイル「だけ」から来る。ベースツリー内の目印ファイル（`.qwen-review-base-ok`,
// `.qwen-review-base-failed`）はツリーを見る人間向けのメモであって、決して証拠ではない。ツリーはサンドボックスが
// 読み書き可能でマウントするディレクトリの子なので、そこに保存されたものはレビュー対象のコードが偽造できる。
// 認定の目印は刻印でき、決着済みの目印を仕込めば、報告はインフラの問題のように見せかけながらラウンド全体の
// A/B レーンを抑止できる（これが「目印内 nonce」設計の穴だった: nonce は 2 行目に平文で置かれ、それが認証する
// はずのマウントから読めた）。このファイルがツリーごとに記録するのは、マウントからは供給できないもの:
// 実行が固定したベースコミット、ビルドの成功／失敗、そしてビルドが正当に残した未追跡ファイルの一覧
// （ファイルごとのパス・サイズ・ctime）。これにより記録済みファイルのその場での書き換え（`dist/cli.js` はまさに
// ホスト側の A/B が実行するもの）も、追加されたファイルと同じく検出できる。
//
// ファイルは計画（plan）のパスごとに 1 つで、新しい実行の最初の問い合わせで「その場で入れ替える（ROTATE）」。
// 実行の識別情報はファイルの「中」にあり、識別情報が一致しない呼び出し側は、以前の実行のタイムスタンプに
// 紐付いた兄弟ファイルに着地するのではなく、ファイル全体を置き換える（新しい nonce、記録は破棄）。ファイルが
// 1 つなら採用されるべき古い世代は残らないので、計画のタイムスタンプを（前後どちらに）固定しても、レビュー対象の
// コードがマウントを握っている間に形作られた状態ファイルを後の実行に渡すことはできない。固定は入れ替えを
// 起こすだけで、入れ替えは何も認定しない。
//
// 【補足】用語: 「ベースツリー」= PR のマージベースをチェックアウトしてビルドした比較用ツリーで、A/B 比較
// （変更前後で同じ手順を実行して挙動差を見る）の変更前側として使う。「フェンス」= 既存のビルド済みツリーを
// 再利用してよいかの判定。主な呼び出し元:
//   - packages/cli/src/commands/review/base-tree.ts（establishTrust / recordBuiltTree / builtTreeRecord / dropBuiltTree / runIdentity など）
//   - packages/cli/src/commands/review/cleanup.ts（baseTreeLockPath / releaseBaseTreeLock）
// リース（runIdentity が読む識別情報）は packages/cli/src/services/review-worktree-lease.ts が書く。

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  LEASE_PREFIX,
  reviewRepositoryRootForWorktree,
  reviewTrustStateDir,
} from './paths.js';

/** What one legitimately-left entry looked like at record time. （正当に残されたエントリー 1 件の、記録時点での状態） */
export interface BuiltTreeStat {
  size: number;
  /**
   * The tamper signal: `ctimeMs` cannot be set from userland — every write,
   * chmod and rename sets it to now, `utimensat` included — so an in-place
   * rewrite of a recorded path shows here even at the same size (which is
   * all mtime would catch: a forged mtime is one syscall). On Windows it is
   * the NTFS change time, which an in-place rewrite DOES move — the earlier
   * note here called it the creation time, which is what `birthtimeMs`
   * carries; the signal is not weaker there, and Windows is in any case the
   * lane where containment cannot exist and this fence is silent by design.
   *
   * 日本語
   * 改ざんの手がかり: `ctimeMs` はユーザーランドから設定できない（書き込み、chmod、rename のたびに現在時刻になり、
   * `utimensat` も同様）。そのため記録済みパスのその場での書き換えは、サイズが同じでもここに表れる（mtime で
   * 検出できるのはサイズ変化までで、mtime の偽造はシステムコール 1 回で済む）。Windows では NTFS の変更時刻で、
   * その場での書き換えでも「動く」。以前の注記では作成時刻としていたが、それは `birthtimeMs` が持つものである。
   * したがって手がかりが弱くなるわけではなく、いずれにせよ Windows は隔離（containment）が存在し得ないレーンで、
   * このフェンスは設計上何もしない。
   */
  ctimeMs: number;
  /**
   * A symlink's target, byte-exact (`latin1`, see `inventoryKey`).
   *
   * `lstat` describes the LINK — the right choice for spotting a planted
   * one, the wrong one for describing what the A/B's base side executes,
   * because rewriting the target moves neither the link's size nor its
   * ctime. Undefined for everything that is not a symlink.
   *
   * 日本語
   * シンボリックリンクのリンク先（バイト単位で正確。`latin1`、`inventoryKey` 参照）。
   *
   * `lstat` は「リンク自体」を記述する。仕込まれたリンクを見つけるには正しい選択だが、A/B のベース側が実行する
   * ものを記述するには不適切である。リンク先を書き換えても、リンクのサイズも ctime も変わらないからである。
   * シンボリックリンク以外では undefined。
   */
  link?: string;
  /**
   * The stat pair of a symlink target that ESCAPES the tree, which the
   * tree's own walk therefore never visits. `-1` records a target that could
   * not be resolved at record time, so a later ask finding it resolvable is
   * a change rather than a silent match. Undefined when the link stays
   * inside the tree (the walk records the target on its own account) and for
   * everything that is not a symlink.
   *
   * 日本語
   * ツリーの「外」に出るシンボリックリンク先の stat の組（サイズと ctime）。ツリー自身の走査はそこを訪れない。
   * `-1` は記録時に解決できなかったリンク先を表し、後の問い合わせで解決可能になっていれば黙って一致するのでは
   * なく変化として扱われる。リンクがツリー内に留まる場合（走査がリンク先を独自に記録する）とシンボリックリンク
   * 以外では undefined。
   */
  targetSize?: number;
  targetCtimeMs?: number;
  /**
   * The escaping target is a DIRECTORY, whose own size and ctime do not move
   * when a child is rewritten in place — so the pair describes nothing about
   * what the A/B's base side would run through that link. Recorded as a flag
   * rather than papered over, and the reuse arm refuses to certify a tree
   * that holds one.
   *
   * 日本語
   * ツリー外のリンク先が「ディレクトリ」である。ディレクトリ自身のサイズと ctime は子がその場で書き換えられても
   * 変わらないので、その組は A/B のベース側がそのリンク経由で実行するものについて何も記述しない。取り繕わずに
   * フラグとして記録し、再利用の判定はこれを含むツリーの認定を拒否する。
   */
  targetUndescribable?: boolean;
}

/** What a build of one tree left behind, recorded host-side. （1 つのツリーのビルドが残したもの。ホスト側で記録する） */
export interface BuiltTreeRecord {
  baseSha: string;
  /**
   * 'failed' is a settled answer: the fence re-serves it without re-paying
   * the build. Recorded host-side because an in-tree failed marker is one
   * planted line away from suppressing the A/B lane for the whole round.
   *
   * 'truncated' is the opposite — the whole-call budget cut the build short,
   * which says nothing about this sha, so a later shard with more budget
   * SHOULD repay it. It is recorded rather than left as an absence because
   * the absence is ambiguous: a standing tree with no record is either this
   * (repay it) or a record that never landed or tore (decline, because a
   * sibling shard may be mid-A/B in the tree). The earlier cut told those
   * apart by reading a marker file from inside the tree — the surface the
   * reviewed code holds read-write — and this states it host-side instead.
   *
   * 日本語
   * 'failed' は決着済みの答えで、フェンスはビルドをやり直さずにそれを再提供する。ツリー内の失敗目印は 1 行
   * 仕込むだけでラウンド全体の A/B レーンを抑止できてしまうので、ホスト側で記録する。
   *
   * 'truncated' はその逆で、呼び出し全体の予算がビルドを途中で打ち切ったことを表す。これはこの sha について
   * 何も語らないので、より多くの予算を持つ後のシャード（shard）はビルドをやり直す「べき」である。不在のままに
   * せず記録するのは、不在があいまいだからである: 記録の無い既存ツリーは、これ（やり直す）か、記録が書かれ
   * なかった／壊れた場合（兄弟シャードがツリーで A/B の最中かもしれないので断る）のどちらかである。以前の版は
   * ツリー内の目印ファイル（レビュー対象のコードが読み書きできる面）を読んで両者を区別していたが、これは
   * それをホスト側で表明する。
   */
  state: 'ok' | 'failed' | 'truncated';
  /**
   * The tree's untracked AND ignored files at record time, listed
   * individually (never collapsed to a directory) and EXCLUDING the two
   * marker files — the markers are informational notes anyone may hold a
   * copy of, so their presence or content must move no fence decision.
   *
   * 日本語
   * 記録時点でのツリーの未追跡「かつ」無視（ignored）ファイル。個別に列挙し（ディレクトリにまとめない）、
   * 2 つの目印ファイルは「除く」。目印は誰でもコピーを持ち得る情報メモなので、その有無や内容でフェンスの判断が
   * 動いてはならない。
   * 【補足】Record<string, X> はキーが文字列の辞書型（Java の Map<String, X> に相当する素のオブジェクト）。
   */
  untracked: Record<string, BuiltTreeStat>;
}

// 【補足】信頼ファイル（JSON）の中身の型。ホスト側ディレクトリに `<plan パスのハッシュ>.json` として保存される。
interface TrustFile {
  /** The run identity this file was minted for — see `runIdentity`. （このファイルを発行した実行の識別情報。`runIdentity` 参照） */
  identity: number;
  /**
   * The merge base this run builds and certifies, pinned at establishment.
   * The plan lives inside the mount, so a mid-run rewrite of its
   * `mergeBaseSha` is how reviewed code would choose the base the A/B
   * measures against; the pin makes the FIRST-read sha the only one this
   * run acts on, and a later disagreement a decline rather than a rebuild
   * at the new value.
   *
   * 日本語
   * この実行がビルドして認定するマージベース。確立時に固定する。計画はマウントの内側にあるので、実行途中に
   * その `mergeBaseSha` を書き換えれば、レビュー対象のコードが A/B の比較基準を選べてしまう。固定により、
   * この実行が従うのは「最初に読んだ」sha だけになり、後の食い違いは新しい値での再ビルドではなく辞退になる。
   */
  baseSha: string;
  /** Per-generation marker, for debugging; certifies nothing on its own. （世代ごとの目印。デバッグ用で、単独では何も認定しない） */
  nonce: string;
  trees?: Record<string, BuiltTreeRecord>;
}

/**
 * Identity comparison is EXACT.
 *
 * It used to carry a 1 ms tolerance, because the identity was a file's mtime
 * and `utimesSync` restores one a unit-in-the-last-place off on some
 * filesystems — an exact compare would have rotated on the pipeline's own
 * write. The identity is a minted token now (`mintIdentity` in
 * review-worktree-lease.ts), so there is no representation noise to absorb —
 * and a tolerance over a minted value is actively wrong: two captures whose
 * tokens differ by one would read as the SAME run and adopt each other's
 * pinned base and recorded trees.
 *
 * 日本語
 * 識別情報の比較は「完全一致」。
 *
 * 以前は 1 ms の許容誤差があった。識別情報がファイルの mtime で、`utimesSync` は一部のファイルシステムで
 * 最下位桁が 1 ずれた値を復元するため、完全一致だとパイプライン自身の書き込みで入れ替えが起きていたからである。
 * 今の識別情報は発行されたトークン（review-worktree-lease.ts の `mintIdentity`）なので吸収すべき表現上の
 * ノイズは無い。むしろ発行値に許容誤差を設けるのは誤りで、トークンが 1 だけ違う 2 つの取得が「同じ」実行と
 * 読まれ、互いの固定ベースと記録済みツリーを採用してしまう。
 */
function sameIdentity(a: number, b: number): boolean {
  return a === b;
}

/**
 * The one file holding a run's base-tree trust state, named by a digest of
 * the plan's path alone — the run identity is INSIDE the file (see the
 * module doc), so a re-captured plan rotates the content, not the name, and
 * there is never an earlier run's sibling file left to adopt.
 *
 * 日本語
 * ある実行のベースツリー信頼状態を保持する唯一のファイル。名前は計画のパスだけのダイジェストから決まる。
 * 実行の識別情報はファイルの「中」にある（モジュール冒頭の説明参照）ので、計画を取り直すと名前ではなく内容が
 * 入れ替わり、採用されてしまう以前の実行の兄弟ファイルは決して残らない。
 * 【補足】SHA-256 の 16 進ダイジェストの先頭 16 文字をファイル名にする。
 */
export function baseTreeTrustPath(worktree: string, planPath: string): string {
  const key = createHash('sha256')
    .update(resolve(planPath))
    .digest('hex')
    .slice(0, 16);
  return join(baseTreeStateDir(worktree), `${key}.json`);
}

/**
 * Where a worktree's base-tree build lock lives: host-side, in the same
 * per-target directory as the trust files, named for the base tree it guards.
 * One definition beside the trust path it sits next to, so no caller spells
 * it twice.
 *
 * 日本語
 * ワークツリーのベースツリービルド用ロックの場所。ホスト側で、信頼ファイルと同じ対象ごとのディレクトリにあり、
 * 守るベースツリーにちなんで命名する。並べて置かれる信頼ファイルのパスの隣で 1 か所に定義し、呼び出し側が
 * 二度書くことがないようにする。
 */
export function baseTreeLockPath(worktree: string): string {
  return join(
    baseTreeStateDir(worktree),
    `${basename(resolve(worktree))}-base.lock`,
  );
}

/**
 * Remove a worktree's base-tree build lock, for the one caller entitled to:
 * `cleanup`, once it has deleted the tree the lock guards. The lease-release
 * reclaim deliberately skips locks (a finalizer can run while a builder it
 * started is still mid-install), so without this a killed builder's lock
 * stood for its whole staleness window after the tree was already gone, and
 * every later `base-tree` ask for the target reported "another probe is
 * building" over a tree the fast path could not reuse. Throws on a removal
 * that fails; the caller notes and moves on.
 *
 * 日本語
 * ワークツリーのベースツリービルド用ロックを削除する。それが許される唯一の呼び出し元は `cleanup` で、ロックが
 * 守るツリーを削除した後に呼ぶ。リース解放時の回収はロックを意図的に飛ばす（後処理が、自分が開始したビルドの
 * インストール途中で走り得る）ため、これが無いと、強制終了されたビルドのロックがツリーが消えた後も古さの判定
 * 期間いっぱい残り、その対象への後の `base-tree` の問い合わせはすべて、高速経路で再利用できないツリーについて
 * 「別の調査がビルド中」と報告していた。削除に失敗すると例外を投げ、呼び出し側は記録して先へ進む。
 * 【補足】呼び出し元: packages/cli/src/commands/review/cleanup.ts。
 */
export function releaseBaseTreeLock(worktree: string): void {
  rmSync(baseTreeLockPath(worktree), { recursive: true, force: true });
}

/** The host-side directory holding one review target's base-tree state. （1 つのレビュー対象のベースツリー状態を保持するホスト側ディレクトリ） */
function baseTreeStateDir(worktree: string): string {
  return join(
    reviewTrustStateDir(reviewRepositoryRootForWorktree(worktree)),
    'base-tree',
    // Under the TARGET, so `clearReviewWorktreeLease` can reclaim it: the
    // file is keyed by the plan's path, which nothing outside this module
    // can reconstruct, so without this directory nothing ever deleted it —
    // and a real built tree's per-file inventory measures ~9 MB, one file
    // per plan path per review, forever.
    // 「対象（TARGET）」の下に置くことで、`clearReviewWorktreeLease` が回収できるようにする。ファイルは計画のパスで
    // キー付けされ、それはこのモジュールの外では再構成できないので、このディレクトリが無いと誰も削除せず、
    // 実際のビルド済みツリーのファイルごとの一覧は約 9 MB になり、レビューごと・計画パスごとに 1 ファイルが永久に残る。
    reviewTargetOf(worktree),
  );
}

/**
 * The review target this worktree belongs to (`pr-<n>`), or a throw.
 *
 * The pipeline's review worktrees are `review-pr-<n>`, and everything this
 * module keys — the lease it reads the identity from, the directory the
 * trust file is reclaimed with — is named after that target. A worktree
 * outside the shape has no lease naming it (see `runIdentity`), so there is
 * nothing to key on and a shared fallback key is precisely what must not
 * happen.
 *
 * 日本語
 * このワークツリーが属するレビュー対象（`pr-<n>`）。そうでなければ例外を投げる。
 *
 * パイプラインのレビュー用ワークツリーは `review-pr-<n>` であり、このモジュールがキーにするもの（識別情報を読む
 * リース、信頼ファイルとともに回収されるディレクトリ）はすべてその対象にちなんで命名される。この形に合わない
 * ワークツリーにはそれを指すリースが無い（`runIdentity` 参照）ので、キーにするものが無く、共有のフォールバック
 * キーこそ起きてはならないことである。
 */
function reviewTargetOf(worktree: string): string {
  const target = /^review-(pr-\d+)$/.exec(basename(resolve(worktree)))?.[1];
  if (!target) {
    throw new Error(
      `the worktree ${worktree} is not a review worktree (its name is not ` +
        '`review-pr-<n>`), so no host-side lease names it and this run has ' +
        'no identity the reviewed code cannot reach',
    );
  }
  return target;
}

/**
 * What the host-side lease says about this capture: its run identity, and
 * the merge base it resolved.
 *
 * Both are read from the lease file, which lives beside this trust store —
 * outside the directory the sandbox mounts read-write — and both used to
 * come from inside that mount instead. The identity was the lease file's
 * MTIME, which a same-session refresh had to restore through `utimesSync`
 * (losing sub-millisecond precision, so the second refresh of a run drifted
 * past the trust store's tolerance and rotated a live run's state) and which
 * the heal arm donated from whatever unrelated file stood at the path. The
 * merge base came from the plan, which the reviewed code holds read-write
 * before the run's first ask — so the pin authenticated a value the mount
 * had already chosen.
 *
 * The lease is matched on its recorded worktree, so a stale lease for a
 * different tree never keys this run.
 *
 * Throws rather than falling back. The earlier cut degraded to the plan's
 * own mtime on ANY miss — an unreadable lease, a lease for another tree, no
 * lease at all — which put the identity back inside the mount (one `utimes`
 * of the plan rotated the run's state and swept a tree a sibling was mid-A/B
 * in) and let two callers of ONE trust file hold two different identities
 * and rotate each other's records away. A caller that cannot produce a
 * host-side identity has no business fencing on a shared key, so it gets an
 * error and reports the command unavailable.
 *
 * 日本語
 * ホスト側のリースがこの取得について述べていること: 実行の識別情報と、それが解決したマージベース。
 *
 * どちらもこの信頼ストアの隣、サンドボックスが読み書き可能でマウントするディレクトリの外にあるリースファイルから
 * 読む。どちらも以前はそのマウントの内側から来ていた。識別情報はリースファイルの MTIME で、同一セッションの更新では
 * `utimesSync` で復元する必要があり（ミリ秒未満の精度が失われるので、実行の 2 回目の更新で信頼ストアの許容誤差を
 * 超えてずれ、稼働中の実行の状態を入れ替えていた）、修復の分岐はそのパスにたまたまある無関係なファイルから
 * それを借りていた。マージベースは計画から来ていたが、レビュー対象のコードは実行の最初の問い合わせ前に計画を
 * 読み書きできるので、固定はマウントが既に選んだ値を認証していた。
 *
 * リースは記録されたワークツリーで照合するので、別のツリーの古いリースがこの実行のキーになることはない。
 *
 * フォールバックせずに例外を投げる。以前の版はどんな不一致でも（読めないリース、別のツリーのリース、リースが
 * まったく無い）計画自身の mtime に劣化しており、識別情報をマウントの内側に戻していた（計画に `utimes` を 1 回
 * かけるだけで実行の状態が入れ替わり、兄弟が A/B の最中のツリーが一掃された）。また 1 つの信頼ファイルの
 * 2 つの呼び出し側が異なる識別情報を持ち、互いの記録を入れ替えて消し合えた。ホスト側の識別情報を出せない
 * 呼び出し側は共有キーでフェンスを行う資格が無いので、エラーを受け取りコマンドを利用不可と報告する。
 */
export function runIdentity(worktree: string): {
  identity: number;
  mergeBaseSha?: string;
  /** The capture's own ruling that `mergeBaseSha` may be stale, host-side. （`mergeBaseSha` が古い可能性があるという、取得自身のホスト側での判定） */
  mergeBaseStale: boolean;
} {
  const resolved = resolve(worktree);
  const target = reviewTargetOf(worktree);
  const leaseFile = join(
    reviewTrustStateDir(reviewRepositoryRootForWorktree(worktree)),
    `${LEASE_PREFIX}${target}.json`,
  );
  let lease: {
    sessionId?: unknown;
    promptId?: unknown;
    worktreePath?: unknown;
    identity?: unknown;
    mergeBaseSha?: unknown;
    mergeBaseStale?: unknown;
  };
  const raw = readJsonFileSafely(leaseFile, { clearWedge: false });
  if (raw === null) {
    throw new Error(
      `the review worktree lease at ${leaseFile} could not be read (absent, ` +
        'or not a regular file), so this run has no identity',
    );
  }
  try {
    lease = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `the review worktree lease at ${leaseFile} could not be read ` +
        `(${(err as Error).message}), so this run has no identity`,
    );
  }
  if (
    typeof lease.sessionId !== 'string' ||
    typeof lease.promptId !== 'string' ||
    lease.worktreePath !== resolved
  ) {
    throw new Error(
      `the review worktree lease at ${leaseFile} does not name ${resolved}, ` +
        "so it is not this run's lease",
    );
  }
  if (typeof lease.identity !== 'number' || !Number.isFinite(lease.identity)) {
    // A lease written before the identity moved into the lease's content.
    // The next capture rewrites it with one; until then there is nothing
    // host-side to key on, and keying on anything else is what this throw
    // exists to stop.
    // 識別情報がリースの内容に移る前に書かれたリース。次の取得で識別情報付きに書き直されるが、それまではホスト側に
    // キーにするものが無く、他の何かをキーにすることこそ、この例外が止めるために存在するものである。
    throw new Error(
      `the review worktree lease at ${leaseFile} carries no run identity ` +
        '(it was written by an earlier build), so this run has none',
    );
  }
  return {
    identity: lease.identity,
    mergeBaseSha:
      typeof lease.mergeBaseSha === 'string' && lease.mergeBaseSha
        ? lease.mergeBaseSha
        : undefined,
    mergeBaseStale: lease.mergeBaseStale === true,
  };
}

/**
 * Read a host-side JSON file without ever blocking in `open(2)`.
 *
 * `lstat` BEFORE the open, the shape `readLease` in review-worktree-lease.ts
 * already uses: `readFileSync` on a FIFO blocks in the open with no timeout,
 * so no `catch` below can ever run and the shard hangs with no output. These
 * two files live outside the mount, so planting one takes host access rather
 * than the reviewed code's own hands — but the cost of the guard is one
 * `lstat` and the cost of not having it is a hang, which is the trade the
 * house already made for the file next door.
 *
 * 日本語
 * `open(2)` で決してブロックせずにホスト側の JSON ファイルを読む。
 *
 * open の「前に」`lstat` する。これは review-worktree-lease.ts の `readLease` が既に使っている形である。FIFO
 * （名前付きパイプ）に対する `readFileSync` はタイムアウト無しに open でブロックするので、下のどの `catch` も
 * 実行されず、シャードは出力無しで止まる。この 2 つのファイルはマウントの外にあるので、仕込むにはレビュー対象の
 * コード自身ではなくホストへのアクセスが要る。しかしガードのコストは `lstat` 1 回で、無い場合のコストは停止であり、
 * 隣のファイルについてこのコードベースが既に選んだのと同じ取引である。
 * 【補足】`{ clearWedge }: { clearWedge: boolean }` は引数オブジェクトを分割代入で受け取る書き方。
 * 戻り値は内容文字列、または読めない場合 null。
 */
function readJsonFileSafely(
  path: string,
  { clearWedge }: { clearWedge: boolean },
): string | null {
  try {
    if (!lstatSync(path).isFile()) {
      // A DIRECTORY at one of these names is a wedge, and whoever OWNS the
      // file clears it — the lease module already does exactly this for the
      // lease, and this module does it for the trust file. Left standing at
      // the trust path it makes every later write fail EISDIR on the rename,
      // so the run reports "could not establish the run's trust artifact"
      // for the rest of the review with no recovery anyone is told about.
      //
      // At the LEASE path this only refuses: a reader that deletes another
      // module's state is one surprise too many, and the next capture's
      // acquisition clears its own wedge. Refusing means no identity, which
      // means `base-tree` reports itself unavailable until then — the
      // fail-closed direction.
      //
      // 日本語
      // これらの名前の位置にある「ディレクトリ」はくさび（wedge）であり、そのファイルを「所有する」者が取り除く。
      // リースについてはリースのモジュールが既にまさにそうしており、信頼ファイルについてはこのモジュールがそうする。
      // 信頼ファイルのパスに残しておくと、後の書き込みはすべて rename で EISDIR になり、実行はレビューの残り全体で
      // 「実行の信頼成果物を確立できなかった」と報告し続け、誰にも回復方法が伝えられない。
      //
      // リースのパスでは拒否するだけにする。他のモジュールの状態を削除する読み手は驚きが過ぎるし、次の取得の
      // 獲得処理が自分のくさびを取り除く。拒否は識別情報が無いことを意味し、それまで `base-tree` は自身を利用不可と
      // 報告する。これがフェイルクローズの方向である。
      if (clearWedge) {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {
          // Unremovable: the caller reads it as no file either way.
          // 削除できない場合も、呼び出し側はどちらにせよファイル無しとして読む。
        }
      }
      return null;
    }
  } catch {
    return null;
  }
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function readTrust(trustPath: string): TrustFile | null {
  try {
    const raw = readJsonFileSafely(trustPath, { clearWedge: true });
    if (raw === null) return null;
    const value = JSON.parse(raw) as TrustFile;
    // The nonce is NOT part of validity. Nothing in production reads it —
    // it is a per-generation marker for a human reading the file and for the
    // tests that assert a rotation happened — so treating a missing or empty
    // one as a torn file made its only live effect the destruction of the
    // records of a file whose identity and pin were both intact. What
    // decides validity is what the fence actually acts on.
    // nonce は有効性の判定に含め「ない」。本番で読むものは無く、ファイルを読む人間と、入れ替えが起きたことを
    // 確認するテストのための世代ごとの目印に過ぎない。欠けた／空の nonce を壊れたファイルとして扱うと、その唯一の
    // 実際の効果は、識別情報と固定がどちらも無傷なファイルの記録を破壊することになっていた。有効性を決めるのは
    // フェンスが実際に依拠するものである。
    if (
      typeof value.identity !== 'number' ||
      !Number.isFinite(value.identity) ||
      typeof value.baseSha !== 'string' ||
      value.baseSha === ''
    ) {
      return null;
    }
    if (typeof value.nonce !== 'string' || value.nonce === '') {
      value.nonce = randomBytes(16).toString('hex');
    }
    return value;
  } catch {
    return null;
  }
}

// 【補足】同期的に ms ミリ秒待つ。Atomics.wait は共有メモリ上の値が変わるのを待つ API だが、誰も変更しないので
// 単純にタイムアウトまでスレッドをブロックする（Java の Thread.sleep に相当。イベントループも止まる点に注意）。
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * What an unreadable trust file actually is — see the heal arm of
 * `establishTrust`. Throws on any errno other than ENOENT.
 * （読めない信頼ファイルが実際には何なのか。`establishTrust` の修復の分岐を参照。ENOENT 以外の errno では例外を投げる）
 * 【補足】'torn' = 壊れている（空・解析不能・非通常ファイル、または既に消えている）、'foreign' = 解析はできるが別世代の形式。
 */
function classifyUnreadableTrust(path: string): 'torn' | 'foreign' {
  let isFile: boolean;
  try {
    isFile = lstatSync(path).isFile();
  } catch (err) {
    // Gone — `readJsonFileSafely` clears a non-regular wedge, and a racing
    // writer may have renamed over it. Nothing stands to be destroyed.
    // 存在しない。`readJsonFileSafely` が通常ファイルでないくさびを取り除き、競合する書き手がその上に rename した
    // かもしれない。破壊されるものは何も無い。
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'torn';
    throw err;
  }
  if (!isFile) return 'torn';
  const raw = readFileSync(path, 'utf8'); // errno propagates, by design （errno は設計上そのまま伝播させる）
  if (raw.trim() === '') return 'torn';
  try {
    JSON.parse(raw);
  } catch {
    return 'torn';
  }
  return 'foreign';
}

/** tmp-then-rename, so lock-free readers on the reuse path never see a half file. （一時ファイルに書いてから rename する。再利用経路のロックを取らない読み手が書きかけのファイルを見ることはない） */
function atomicWrite(trustPath: string, value: TrustFile): void {
  const tmp = `${trustPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`);
    renameSync(tmp, trustPath);
  } catch (err) {
    // The tmp file matches no sweep's glob: take it with us — and the
    // removal must not mask the original failure.
    // 一時ファイルはどの掃除処理の glob にも一致しないので、自分で片付ける。ただし削除が元の失敗を覆い隠してはならない。
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Litter, not a verdict.
      // ゴミが残るだけで、判定には影響しない。
    }
    throw err;
  }
}

/** How this call found the trust file — the fence's same-run evidence. （この呼び出しが信頼ファイルをどの状態で見つけたか。フェンスにとっての同一実行の証拠） */
export type TrustEstablishment =
  /** No file was there: this ask minted it, so this run has no history. （ファイルが無かった。この問い合わせが発行したので、この実行には履歴が無い） */
  | 'created'
  /** Another identity's file was there and was replaced: this run has no history. （別の識別情報のファイルがあり置き換えた。この実行には履歴が無い） */
  | 'rotated'
  /** An unreadable file was there and was replaced: history may have been lost. （読めないファイルがあり置き換えた。履歴が失われた可能性がある） */
  | 'healed'
  /** A file minted for THIS identity was there: earlier shards of this run wrote it. （「この」識別情報向けに発行されたファイルがあった。この実行の先行シャードが書いたもの） */
  | 'adopted';

export interface TrustState {
  nonce: string;
  established: TrustEstablishment;
  /**
   * The pinned base disagrees with the plan the caller just read — the
   * mid-run-rewrite shape the pin exists to refuse. The caller declines;
   * re-pinning would certify whatever sha the mount named after the fact.
   * （固定済みのベースが、呼び出し側が今読んだ計画と食い違う。固定が拒否するために存在する、実行途中の書き換えの形。
   * 呼び出し側は辞退する。固定し直すと、マウントが後から指定した任意の sha を認定してしまう）
   */
  conflict: boolean;
}

/**
 * Establish this run's trust state: created on first ask, adopted on every
 * same-run later one, rotated in place when the identity moved on. The
 * `wx`-then-adopt shape is what lets two shards asking together agree on one
 * file; rotation DROPS the records, because they certify nothing past the
 * run that wrote them.
 *
 * 日本語
 * この実行の信頼状態を確立する。最初の問い合わせで作成（created）、同じ実行の後続の問い合わせではすべて採用
 * （adopted）、識別情報が変わっていればその場で入れ替え（rotated）。`wx` で作ってから採用する形により、同時に
 * 問い合わせた 2 つのシャードが 1 つのファイルに合意できる。入れ替えは記録を「破棄」する。記録はそれを書いた
 * 実行より後については何も認定しないからである。
 *
 * 【補足】処理の流れ:
 *   1. `wx`（排他的作成）で作成を試み、成功すれば fsync して 'created'。
 *   2. EEXIST なら最大 20 回（25 ms 間隔）読み直し、同じ識別情報なら 'adopted'（baseSha の不一致は conflict）、
 *      違えば新規発行で上書きして 'rotated'。
 *   3. 読めないままなら classifyUnreadableTrust で分類し、上書きして 'healed'（壊れていた）または 'rotated'（別世代）。
 */
export function establishTrust(
  trustPath: string,
  identityMs: number,
  baseSha: string,
): TrustState {
  mkdirSync(dirname(trustPath), { recursive: true, mode: 0o700 });
  const mint = (): TrustFile => ({
    identity: identityMs,
    baseSha,
    nonce: randomBytes(16).toString('hex'),
  });
  const minted = mint();
  try {
    // `wx` on the FINAL path, because this create IS the mutual exclusion —
    // two shards asking together must agree on one file, and a tmp-then-
    // rename has no atomic test-and-set. So durability is bought explicitly
    // instead: write, `fsync`, close. Without the flush the bytes sat in the
    // page cache while the multi-minute build ran, and a host reset left a
    // 0-BYTE trust file — which the next review of the same PR reads as
    // torn, heals, and then spends as provenance it does not have.
    //
    // NO MUTATION REACHES THE `fsync`, and that is a property of what it
    // buys rather than a gap: durability is only observable across a crash,
    // which an in-process test cannot stage. Deleting it leaves every
    // assertion in this suite green. What IS pinned, one level out, is the
    // half that the flush makes reliable and that the failure mode turns on
    // — `flushes the create before the build, so a crash cannot leave 0
    // bytes (R3-1)` asserts the file has content and the recorded identity
    // the moment the create returns, and that a later ask under a different
    // identity therefore ROTATES (dropping the leftover) instead of healing
    // and mis-attributing it.
    //
    // 日本語
    // 最終パスに対して `wx` を使う。この作成そのものが相互排他になるからで、同時に問い合わせた 2 つのシャードは
    // 1 つのファイルに合意しなければならず、一時ファイル＋rename にはアトミックな test-and-set が無い。そこで
    // 耐久性は明示的に確保する: 書き込み、`fsync`、クローズ。フラッシュが無いと、数分かかるビルドの間バイト列が
    // ページキャッシュに留まり、ホストのリセットで 0 バイトの信頼ファイルが残った。同じ PR の次のレビューはそれを
    // 壊れたものとして読んで修復し、持っていない来歴（provenance）として使ってしまう。
    //
    // `fsync` に到達する変異（mutation）は無いが、それはこれが得るものの性質であって欠落ではない。耐久性は
    // クラッシュをまたいでしか観測できず、プロセス内のテストでは再現できない。これを削除してもこのスイートの
    // アサーションはすべて緑のままである。一段外側で固定されているのは、フラッシュが確実にし、障害の形が左右する
    // 半分のほうである。`flushes the create before the build, so a crash cannot leave 0 bytes (R3-1)` は、作成が
    // 返った瞬間にファイルが内容と記録された識別情報を持つこと、したがって別の識別情報での後の問い合わせが
    // （残骸を修復して誤って帰属させるのではなく）入れ替え（ROTATE）になることを確認している。
    const fd = openSync(trustPath, 'wx');
    try {
      writeFileSync(fd, `${JSON.stringify(minted)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return { nonce: minted.nonce, established: 'created', conflict: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  // Lost the create race, or the file predates this process: read it. A read
  // can land between the winner's open and its write, so retry briefly
  // before calling the file torn.
  // 作成競争に負けたか、ファイルがこのプロセスより前からある: 読む。読み込みは勝者の open と write の間に
  // 当たり得るので、壊れていると判断する前に少し再試行する。
  for (let attempt = 0; attempt < 20; attempt++) {
    const existing = readTrust(trustPath);
    if (existing) {
      if (sameIdentity(existing.identity, identityMs)) {
        return {
          nonce: existing.nonce,
          established: 'adopted',
          conflict: existing.baseSha !== baseSha,
        };
      }
      const rotated = mint();
      atomicWrite(trustPath, rotated);
      return { nonce: rotated.nonce, established: 'rotated', conflict: false };
    }
    sleepSync(25);
  }
  // A crashed writer left a torn file. Healing it is what the lease's
  // same-session rewrite does, for the same reason: an unreadable file is
  // already read as no state by every reader, and leaving it wedges the
  // run's shards on a file none of them can adopt. The 'healed' marker lets
  // the fence tell "this run's bookkeeping tore" from "this run never ran".
  //
  // But ONLY a file that is actually torn. Twenty consecutive nulls from
  // `readTrust` do not establish that: it also answers null for a file that
  // parses but does not have this build's shape, and for any read errno. So
  // the file is classified before anything is written over it —
  //   - an errno other than ENOENT (EACCES, EIO, ESTALE, fd exhaustion)
  //     THROWS, and the caller reports the command unavailable. Overwriting a
  //     file this process cannot read destroys state whose provenance nobody
  //     established, which is the one thing this function must not do.
  //   - a file that PARSES is not torn; it is some other generation's (an
  //     older build's format, a hand edit). Replacing it is a rotation, and
  //     is reported as one — never as `healed`, which the fence spends as
  //     "this run's own bookkeeping tore".
  //   - empty, unparseable, or cleared as a non-regular wedge: torn. Healed.
  //
  // 日本語
  // クラッシュした書き手が壊れたファイルを残した。それを修復するのは、リースの同一セッションでの書き直しと同じ
  // 理由による: 読めないファイルは既にどの読み手にも状態無しとして読まれており、残しておくと実行のシャードは
  // 誰も採用できないファイルの上で立ち往生する。'healed' の目印により、フェンスは「この実行の記録が壊れた」と
  // 「この実行は一度も走っていない」を区別できる。
  //
  // ただし本当に壊れているファイルに「限る」。`readTrust` が 20 回連続で null を返しても、それは確定しない。
  // 解析はできるがこのビルドの形でないファイルや、任意の読み込み errno に対しても null を返すからである。
  // そこで上書きする前にファイルを分類する:
  //   - ENOENT 以外の errno（EACCES, EIO, ESTALE, fd の枯渇）は例外を投げ、呼び出し側はコマンドを利用不可と報告する。
  //     このプロセスが読めないファイルを上書きすると、誰も来歴を確立していない状態を破壊する。それはこの関数が
  //     してはならない唯一のことである。
  //   - 「解析できる」ファイルは壊れておらず、別の世代のもの（古いビルドの形式、手での編集）。置き換えは入れ替え
  //     であり、そう報告する。フェンスが「この実行自身の記録が壊れた」として使う `healed` としては決して報告しない。
  //   - 空、解析不能、または通常ファイルでないくさびとして取り除かれたもの: 壊れている。修復する。
  const kind = classifyUnreadableTrust(trustPath);
  const replacement = mint();
  atomicWrite(trustPath, replacement);
  return {
    nonce: replacement.nonce,
    established: kind === 'foreign' ? 'rotated' : 'healed',
    conflict: false,
  };
}

/**
 * Record, host-side, what a finished build left — the baseline the reuse
 * fence compares against. Called with the build lock held, so the
 * read-modify-write cannot race a sibling builder; the rename keeps the
 * update atomic against lock-free readers on the reuse fast path.
 *
 * 日本語
 * 完了したビルドが残したものをホスト側で記録する。再利用フェンスが比較する基準になる。ビルドロックを保持した
 * 状態で呼ばれるので、読み取り・変更・書き込みが兄弟のビルドと競合することはない。rename により、再利用の
 * 高速経路でロックを取らない読み手に対しても更新はアトミックに保たれる。
 */
export function recordBuiltTree(
  trustPath: string,
  identityMs: number,
  tree: string,
  record: BuiltTreeRecord,
): void {
  const trust = readTrust(trustPath);
  // No readable file, no record: rewriting from scratch could clobber state
  // a concurrent shard just established. And no record under an identity or
  // base this process did not establish with: the build took minutes, and a
  // rotation or re-pin in that window means the file now belongs to a
  // generation this build is not part of. The reuse fence treats a missing
  // record as a decline, never as a certification.
  // 読めるファイルが無ければ記録しない。一から書き直すと、並行するシャードが確立したばかりの状態を壊しかねない。
  // また、このプロセスが確立したときと異なる識別情報やベースのもとでも記録しない。ビルドには数分かかり、その間に
  // 入れ替えや固定し直しがあれば、ファイルはこのビルドが属さない世代のものになっている。再利用フェンスは記録の
  // 欠落を辞退として扱い、決して認定としては扱わない。
  if (
    !trust ||
    !sameIdentity(trust.identity, identityMs) ||
    trust.baseSha !== record.baseSha
  ) {
    return;
  }
  atomicWrite(trustPath, {
    ...trust,
    trees: { ...trust.trees, [tree]: record },
  });
}

/**
 * Drop a tree's record, because the tree it certified is about to stop
 * existing.
 *
 * `trees` is keyed by PATH alone, and the base tree's path is fixed for the
 * review — so without this, a record survives the sweep that removes the
 * tree it describes and goes on certifying whatever is created there next.
 * The concrete shape: a rebuild that the whole-call budget cuts short writes
 * no new record, and the previous generation's `state:'ok'` entry then
 * answers for a tree that was never built.
 *
 * Called before the sweep rather than after, so a crash between the two
 * leaves the recoverable state (no record, a tree that will be rebuilt)
 * rather than the unrecoverable one (a record certifying a swept path).
 *
 * Silent on every failure the writer can hit, for the same reason
 * {@link recordBuiltTree} is: this runs on the destructive path, and the
 * fence reads a missing record as a decline.
 *
 * 日本語
 * ツリーの記録を破棄する。それが認定したツリーがまもなく存在しなくなるからである。
 *
 * `trees` はパスだけでキー付けされ、ベースツリーのパスはレビューの間固定される。そのためこれが無いと、記録は
 * それが記述するツリーを削除する掃除の後も生き残り、次にそこへ作られるものを認定し続ける。具体例: 呼び出し全体の
 * 予算で打ち切られた再ビルドは新しい記録を書かず、前の世代の `state:'ok'` の項目が、一度もビルドされていない
 * ツリーについて答えてしまう。
 *
 * 掃除の後ではなく前に呼ぶので、両者の間でクラッシュしても残るのは回復可能な状態（記録無し、再ビルドされる
 * ツリー）であり、回復不能な状態（掃除済みのパスを認定する記録）ではない。
 *
 * {@link recordBuiltTree} と同じ理由で、書き手が遭遇し得るあらゆる失敗に対して黙っている。これは破壊的な経路で
 * 実行され、フェンスは記録の欠落を辞退として読む。
 */
export function dropBuiltTree(
  trustPath: string,
  identityMs: number,
  tree: string,
): void {
  const trust = readTrust(trustPath);
  if (!trust || !sameIdentity(trust.identity, identityMs)) return;
  if (!trust.trees || !(tree in trust.trees)) return;
  const trees = { ...trust.trees };
  delete trees[tree];
  try {
    atomicWrite(trustPath, { ...trust, trees });
  } catch {
    // The drop could not be written. The sweep still happens: a stale record
    // over a swept tree is what the two-way inventory compare catches on the
    // next ask (an empty tree matches no non-empty record), so this degrades
    // to a decline rather than to a certification.
    // 破棄を書き込めなかった。掃除はそれでも行われる。掃除済みツリーに対する古い記録は、次の問い合わせでの双方向の
    // 一覧比較が検出する（空のツリーは空でない記録に一致しない）ので、認定ではなく辞退に劣化する。
  }
}

/** What {@link recordBuiltTree} stored for a tree, or null. （{@link recordBuiltTree} がツリーについて保存したもの。無ければ null） */
export function builtTreeRecord(
  trustPath: string,
  tree: string,
): BuiltTreeRecord | null {
  return readTrust(trustPath)?.trees?.[tree] ?? null;
}
