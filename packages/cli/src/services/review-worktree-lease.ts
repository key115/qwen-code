// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

// 【補足】このファイルの役割: `/review`（PR レビュー）スキルが PR ごとに作る一時的な git ワークツリー
// （.qwen/tmp/ 配下）の「リース（lease、貸出記録＝ロック）」を管理する。リースは JSON ファイルで、
// どのセッション/プロンプトがどの PR（target = `pr-<番号>`）のワークツリーを使っているかを記録する。
// 主な目的:
//   1. 同じ PR を 2 つのセッションが同時にレビューして、互いのワークツリーやブランチを消し合うのを防ぐ（#9205）。
//   2. レビュー対象のコード（サンドボックスで読み書き可能な .qwen/tmp 内）から改ざんできない「ホスト側」の
//      信頼できる状態（マージベース SHA、実行 ID）を保持する。リース本体はワークスペース外の
//      ~/.qwen/ 配下（reviewTrustStateDir）に置かれ、旧来の .qwen/tmp 側には互換用のミラーだけを書く。
//   3. プロンプト終了時の後始末（cleanupReviewWorktreeLeases）でワークツリー・ブランチ・信頼状態を回収する。
// 主な呼び出し元: packages/cli/src/commands/review/fetch-pr.ts（取得・記録・復元）、commands/review/cleanup.ts（解放）、
// packages/cli/src/nonInteractiveCli.ts / ui/hooks/use-llm-stream.ts / acp-integration/session/Session.ts
// （プロンプト終了時の cleanupReviewWorktreeLeases）。読み手: commands/review/lib/base-tree-trust.ts（runIdentity 等）。
// コメント中の "R27-7" "R30-8" "#9205" などは過去のレビュー指摘番号や issue 番号への参照。
// 用語: capture = fetch-pr による 1 回の PR 取り込み、anchor = ホスト側に記録したマージベース SHA、
// A/B = base-tree（ベース側のビルド済みツリー）と比較する検証レーン、mount = サンドボックスがマウントする作業ディレクトリ。
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  LEASE_PREFIX,
  REVIEW_TMP_DIR,
  reviewTrustStateDir,
  inertPath,
  reviewBranch,
} from '../commands/review/lib/paths.js';

const GIT_TIMEOUT_MS = 120_000;
const debugLogger = createDebugLogger('REVIEW_WORKTREE_LEASE');

// 【補足】git の子プロセス用オプション。出力は捨て（stdio: 'ignore'）、GIT_TERMINAL_PROMPT=0 で
// 認証プロンプトが出て処理が止まるのを防ぐ。`'ignore' as const` はリテラル型として固定するための as const。
function gitOptions(timeout: number) {
  return {
    stdio: 'ignore' as const,
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  };
}

// 【補足】レビュー対象名は `pr-<数字>` のみ許可。ファイル名やパスに埋め込まれるため、ここで形式を厳格に制限する。
function validTarget(target: string): boolean {
  return /^pr-\d+$/.test(target);
}

/**
 * Whether a filename under the trusted review-state directory is a
 * review-worktree lease.
 * Derived from `validTarget` so the writer, `cleanup`'s sweep guard, and the
 * `cleanupReviewWorktreeLeases` scan share one definition of the lease shape
 * (see the `LEASE_PREFIX` comment in `lib/paths.ts`).
 *
 * 日本語
 * 信頼されたレビュー状態ディレクトリ配下のファイル名が、レビューワークツリーのリースかどうか。
 * `validTarget` から導出しているので、書き込み側、`cleanup` の一括削除ガード、
 * `cleanupReviewWorktreeLeases` の走査が、リースの形について 1 つの定義を共有する
 * （`lib/paths.ts` の `LEASE_PREFIX` のコメント参照）。
 * 【補足】形式は `qwen-review-lease-pr-<数字>.json`。
 */
export function isReviewLeaseFile(fileName: string): boolean {
  if (!fileName.startsWith(LEASE_PREFIX) || !fileName.endsWith('.json')) {
    return false;
  }
  const target = fileName.slice(
    LEASE_PREFIX.length,
    fileName.length - '.json'.length,
  );
  return validTarget(target);
}

// 【補足】リースファイル（JSON）の内容。必須の 6 フィールドで「誰がどのワークツリーを持っているか」を表し、
// オプションのフィールドは base-tree 検証のための信頼状態（実行 ID とマージベース）を表す。
// オプション（`?`）が多いのは、古いビルドが書いたリースにはそれらが無いため（後方互換）。
export interface ReviewWorktreeLease {
  sessionId: string;
  promptId: string;
  target: string;
  repositoryRoot: string;
  worktreePath: string;
  branch: string;
  /**
   * This capture's run identity, minted here and carried in the lease's
   * CONTENT.
   *
   * The review pipeline keys its base-tree trust state on it: the same value
   * across a run means "the same capture", and a different one means the
   * trust state rotates. It lives in the content rather than in the file's
   * mtime — which is what an earlier cut used — because a timestamp is the
   * wrong carrier for an identity. `utimesSync` restores a fractional mtime
   * with a sub-millisecond floor, so a second same-session refresh drifted
   * past the trust store's tolerance and rotated a live run's state; and the
   * heal arm, which rewrites a lease it could NOT parse, donated whatever
   * mtime the standing file had — an unrelated earlier run's identity,
   * adopted rather than rotated. A minted number has neither failure.
   *
   * Optional because a lease written by a build from before this field
   * existed carries none. A reader that needs an identity refuses on the
   * absence rather than substituting a mount-derived one; the next capture
   * rewrites the lease with one.
   *
   * 日本語
   * この capture の実行 ID。ここで発行され、リースの「内容」に入れて運ばれる。
   *
   * レビューパイプラインは base-tree の信頼状態をこれをキーにして管理する: 実行を通じて同じ値なら
   * 「同じ capture」、違う値なら信頼状態をローテーション（作り直し）する。以前の実装ではファイルの mtime
   * （更新時刻）を使っていたが、タイムスタンプは ID の運び手として不適切なので内容に入れている。
   * `utimesSync` は小数部の mtime をミリ秒未満で切り捨てて復元するため、同一セッションでの 2 回目の
   * 更新が信頼ストアの許容誤差を超えてずれ、実行中のレビューの状態をローテーションしてしまった。また、
   * 解析できなかったリースを書き直す修復経路（heal arm）は、既存ファイルが持っていた mtime ——
   * 無関係な以前の実行の ID —— をそのまま引き継いでしまい、ローテーションせず採用していた。
   * 発行した数値ならどちらの失敗も起きない。
   *
   * このフィールドが存在する前のビルドが書いたリースには無いので、オプションとしている。ID を必要とする
   * 読み手は、無い場合にマウント由来の値で代用せず拒否する。次の capture で ID 付きに書き直される。
   */
  identity?: number;
  /**
   * What the PREVIOUS capture of this session resolved — kept only to decide
   * whether the next capture's merge base is a MOVE.
   *
   * It is deliberately not the anchor. The anchor (`mergeBaseSha`) is this
   * capture's own fact and is dropped on every refresh, so that a round whose
   * record write failed has none and `base-tree` refuses rather than reading
   * someone else's round as this one's. But dropping it also drops the
   * rotation signal a genuine rebase needs, so the value is remembered here
   * instead, where nothing reads it as an anchor.
   *
   * 日本語
   * このセッションの「前回の」capture が解決した値 —— 次の capture のマージベースが「移動」したかを
   * 判定するためだけに保持する。
   *
   * これは意図的にアンカーではない。アンカー（`mergeBaseSha`）はこの capture 自身の事実であり、
   * 更新のたびに捨てられる。そうすることで、記録の書き込みに失敗したラウンドはアンカーを持たず、
   * `base-tree` は他のラウンドの値をこのラウンドのものとして読む代わりに拒否する。しかし捨てると
   * 本物のリベース（rebase）に必要なローテーションの合図も失われるので、値はここに覚えておく。
   * ここならアンカーとして読む者はいない。
   */
  priorMergeBaseSha?: string;
  /**
   * The capture's own judgement that `mergeBaseSha` may be STALE — it was
   * resolved from a local ref because the base branch could not be fetched.
   *
   * Host-side for the same reason the sha is: `base-tree` used to read this
   * ruling only from the plan, which the reviewed code holds read-write
   * before the first `base-tree` ask exists. Anchoring the sha while leaving
   * its staleness in the mount let the plan be flipped to "not stale", and
   * the anchor then authenticated a stale base as a fresh one. Dropped and
   * restored exactly as the sha is.
   *
   * 日本語
   * `mergeBaseSha` が古い（STALE）かもしれないという、capture 自身の判断 —— ベースブランチを
   * fetch できなかったため、ローカルの ref から解決した場合に立つ。
   *
   * SHA と同じ理由でホスト側に置く: 以前 `base-tree` はこの判断をプラン（plan）からしか読んでおらず、
   * プランは最初の `base-tree` 要求より前にレビュー対象コードが読み書きできる場所にある。SHA だけ
   * アンカーして古さの情報をマウント内に残すと、プランを「古くない」に書き換えられ、アンカーが古いベースを
   * 新しいものとして認証してしまった。SHA とまったく同じように捨てられ、復元される。
   */
  mergeBaseStale?: boolean;
  /** `mergeBaseStale` for the previous capture — see `priorMergeBaseSha`. （前回の capture における `mergeBaseStale`。`priorMergeBaseSha` を参照。） */
  priorMergeBaseStale?: boolean;
  /**
   * Whether the prior pair was recorded — or restored — by the capture that
   * holds the lease NOW, i.e. since its last acquisition. Set by
   * `recordReviewWorktreeLeaseMergeBase` and
   * `restoreReviewWorktreeLeaseMergeBase`; never written by an acquisition,
   * so every acquisition leaves it unset.
   *
   * 日本語
   * prior（前回）の組が、現在リースを保持している capture によって —— つまり最後の取得以降に ——
   * 記録または復元されたかどうか。`recordReviewWorktreeLeaseMergeBase` と
   * `restoreReviewWorktreeLeaseMergeBase` が設定する。取得（acquisition）時には決して書かれないので、
   * 取得のたびに未設定になる。
   */
  priorMergeBaseCurrent?: boolean;
  /**
   * Whether the prior pair may be restored as a RESUMED capture's anchor: the
   * acquisition's snapshot of `priorMergeBaseCurrent` as it stood just before.
   *
   * `restoreReviewWorktreeLeaseMergeBase` puts the prior back, which is only
   * true when the capture being resumed is the one that recorded it. A capture
   * that acquired after it and never recorded — no merge base resolved, or the
   * write failed — leaves the prior naming the round BEFORE, and restoring
   * that on a later `--resume` authenticated a plan rewritten back to that
   * round's base. Taken inside the acquisition's own atomic write, so no
   * separate write can fail and leave the prior restorable. Absent (a lease
   * from an older build) reads as not resumable.
   *
   * 日本語
   * prior の組を、再開（RESUMED）された capture のアンカーとして復元してよいかどうか:
   * 取得の直前時点での `priorMergeBaseCurrent` のスナップショット。
   *
   * `restoreReviewWorktreeLeaseMergeBase` は prior を元に戻すが、それが正しいのは再開される capture が
   * それを記録した本人である場合だけ。その後に取得して何も記録しなかった capture（マージベースが
   * 解決できなかった、または書き込み失敗）は、prior を「さらに前の」ラウンドを指したままにする。それを後の
   * `--resume` で復元すると、そのラウンドのベースに書き戻されたプランを認証してしまった。
   * 取得自身の原子的な書き込みの中で取るので、別の書き込みが失敗して prior が復元可能なまま残ることはない。
   * 無い場合（古いビルドのリース）は再開不可として読む。
   */
  priorMergeBaseResumable?: boolean;
  /**
   * The merge base this capture resolved, recorded HOST-SIDE.
   *
   * `base-tree` pins the base it certifies against, and its only source used
   * to be `mergeBaseSha` in the plan — which lives inside the directory the
   * sandbox mounts read-write, and which the build/test phase gives the
   * reviewed code a chance to rewrite BEFORE the run's first `base-tree`
   * ask. The pin then authenticated the rewritten value against itself. The
   * capture records it here, outside the mount, so the pin has an anchor the
   * mount cannot reach.
   *
   * Optional because a lease written by an older build carries none, and
   * because a capture that could not resolve a merge base records none —
   * both leave `base-tree` on the plan's value, which is where it was.
   *
   * 日本語
   * この capture が解決したマージベース。ホスト側（HOST-SIDE）に記録する。
   *
   * `base-tree` は検証の基準とするベースを固定（pin）する。以前その唯一の情報源はプラン内の
   * `mergeBaseSha` だったが、プランはサンドボックスが読み書き可能でマウントするディレクトリ内にあり、
   * ビルド/テスト段階で、実行の最初の `base-tree` 要求「より前に」レビュー対象コードが書き換える機会がある。
   * すると pin は書き換えられた値をそれ自身に対して認証してしまう。capture はここ（マウント外）に記録するので、
   * pin はマウントからは届かないアンカーを持てる。
   *
   * オプションなのは、古いビルドが書いたリースには無く、またマージベースを解決できなかった capture も
   * 記録しないため —— どちらの場合も `base-tree` は以前と同じくプランの値を使う。
   */
  mergeBaseSha?: string;
}

// 【補足】信頼されたリースの置き場所。~/.qwen/ 配下でリポジトリごとのハッシュ名ディレクトリ
// （commands/review/lib/paths.ts の reviewTrustStateDir）。サンドボックスのマウント外なので改ざんされない。
function leaseDirectory(repositoryRoot: string): string {
  return reviewTrustStateDir(repositoryRoot);
}

/**
 * Where leases lived before they moved out of the mounted directory. Still
 * WRITTEN (the acquisition mirror, for pre-move builds that read only this
 * path) and DELETED (the clear path, the finalizer's twin sweep) — but never
 * BELIEVED: a file here is mount-resident content and carries no gate
 * authority, so nothing in this module blocks on it.
 *
 * 日本語
 * リースがマウント対象ディレクトリから移される前に置かれていた場所。今も「書かれる」（取得時のミラー。
 * このパスしか読まない移行前のビルド向け）し、「削除される」（解放経路と、ファイナライザの双子掃除）が、
 * 決して「信じられない」: ここにあるファイルはマウント内のコンテンツで、ゲート（可否判定）の権威を持たないため、
 * このモジュールの何もこれを理由にブロックしない。
 * 【補足】パスは <repo>/.qwen/tmp/qwen-review-lease-pr-N.json。
 */
function legacyLeasePath(repositoryRoot: string, target: string): string {
  return join(repositoryRoot, REVIEW_TMP_DIR, `${LEASE_PREFIX}${target}.json`);
}

function leasePath(repositoryRoot: string, target: string): string {
  return join(leaseDirectory(repositoryRoot), `${LEASE_PREFIX}${target}.json`);
}

/** Absolute path of the lease file recording who holds a review target. （レビュー対象を誰が保持しているかを記録するリースファイルの絶対パス。） */
export function reviewLeasePath(
  repositoryRoot: string,
  target: string,
): string {
  return leasePath(resolve(repositoryRoot), target);
}

// 【補足】リースを無条件に解放する（所有者を確認しない）。手順:
//   1. 信頼側のリースファイルを削除 → 2. その target の base-tree 信頼状態を回収 →
//   3. 旧パス（.qwen/tmp）のリースを削除（失敗しても警告のみで例外にしない）。
// 呼び出し元: commands/review/cleanup.ts、および下の clearReviewWorktreeLeaseIfOwned。
export function clearReviewWorktreeLease(
  repositoryRoot: string,
  target: string,
): void {
  if (!validTarget(target)) return;
  const root = resolve(repositoryRoot);
  rmSync(leasePath(root, target), { force: true });
  // The pre-move path too, for the same one-release window the read fallback
  // covers: a stale legacy lease would otherwise wedge this target for old
  // builds forever — nothing else removes it, and a recovery instruction
  // naming only the new path deletes a file that does not exist. `recursive`
  // because a DIRECTORY at the lease's name would throw EISDIR (the
  // acquisition-side wedge shape); `force` because absence is the common
  // case. Deletion only — the mirror in `createReviewWorktreeLease` is the
  // sole legacy write path.
  //
  // Fenced, because this is the only removal in the clear path that touches
  // the directory reviewed code can still write, and it runs AFTER the
  // trusted lease above is already gone. `force` swallows ENOENT and nothing
  // else: a mode-500 directory planted at the legacy name (the wedge two of
  // this file's own tests stage) makes the unlink throw EACCES, and an open
  // handle on Windows does the same non-adversarially. Thrown, it leaves
  // `clearReviewWorktreeLease` — and `runCleanup`, whose tests pin it as
  // never throwing — reporting failure over a cleanup that succeeded, with
  // every retry re-throwing on a file no message names. Loud instead, the
  // same contract the mirror write carries.
  //
  // 日本語
  // 移行前のパスも削除する。読み取り側のフォールバックが対象としていたのと同じ「1 リリース分の期間」のため:
  // 古いレガシーリースが残ると、古いビルドではこの target が永遠に詰まる（wedge）—— 他に削除する者はおらず、
  // 新パスだけを示す復旧手順は存在しないファイルを消すことになる。`recursive` なのは、リース名の位置に
  // 「ディレクトリ」があると EISDIR で失敗するから（取得側で起きる詰まりの形）。`force` なのは、無いのが
  // 普通のケースだから。ここは削除のみ —— `createReviewWorktreeLease` 内のミラーが唯一のレガシー書き込み経路。
  //
  // 例外を囲い込む（fence）のは、解放経路の中でレビュー対象コードがまだ書けるディレクトリに触る削除は
  // これだけで、しかも信頼側のリースがすでに消えた「後」に走るため。`force` が握りつぶすのは ENOENT だけ:
  // レガシー名の位置に置かれた mode 500 のディレクトリ（このファイル自身のテストのうち 2 つが仕込む詰まり）は
  // unlink を EACCES で失敗させるし、Windows では開いたハンドルが悪意なく同じことを起こす。例外を投げると、
  // `clearReviewWorktreeLease` —— そして「決して例外を投げない」とテストで固定されている `runCleanup` —— が、
  // 成功した後始末を失敗と報告し、再試行のたびにどのメッセージにも名前の出ないファイルで再び例外を投げる。
  // 代わりに大きく警告する。ミラー書き込みと同じ約束。
  reclaimBaseTreeTrust(root, target);
  const legacy = legacyLeasePath(root, target);
  try {
    rmSync(legacy, { force: true, recursive: true });
  } catch (error) {
    writeStderrLineSafe(
      `warning: could not remove the pre-move review lease at ${legacy} ` +
        `(${(error as NodeJS.ErrnoException).code ?? error}); the trusted ` +
        `lease for ${target} is released, but a build from before the lease ` +
        `move will keep seeing this one until it is deleted by hand.`,
    );
  }
}

/**
 * Remove the lease only when the caller wrote it. fetch-pr's failure-path
 * rollback must never erase a lease another session acquired DURING the run —
 * the documented manual-recovery shape: an operator deletes a stuck run's
 * lease, a new session acquires, then the stuck run un-sticks, fails, and
 * would blind-delete the new holder's lock.
 *
 * 日本語
 * 呼び出し元が書いたリースである場合に限り削除する。fetch-pr の失敗時ロールバックは、実行「中」に
 * 別セッションが取得したリースを決して消してはならない —— ドキュメント化された手動復旧の形はこうだ:
 * 運用者が詰まった実行のリースを削除し、新しいセッションが取得し、その後詰まっていた実行が動き出して
 * 失敗し、新しい保持者のロックを確認せずに消してしまう。
 * 【補足】所有者はセッション ID とプロンプト ID の両方の一致で判定する。
 */
export function clearReviewWorktreeLeaseIfOwned(
  repositoryRoot: string,
  target: string,
  owner: { sessionId: string; promptId: string },
): void {
  const lease = readReviewWorktreeLease(repositoryRoot, target);
  if (
    !lease ||
    lease.sessionId !== owner.sessionId ||
    lease.promptId !== owner.promptId
  ) {
    return;
  }
  clearReviewWorktreeLease(repositoryRoot, target);
}

/**
 * A fresh run identity.
 *
 * `Date.now()` alone would collide for two captures inside one millisecond,
 * which is reachable when a restart re-captures immediately; the random low
 * bits make a collision a coincidence rather than a certainty, while the
 * millisecond part keeps the value readable in the lease file. Nothing
 * compares identities for ORDER — the trust store asks only "the same one or
 * not" — so the ordering the random part disturbs is not used.
 *
 * 日本語
 * 新しい実行 ID。
 *
 * `Date.now()` だけでは 1 ミリ秒内の 2 つの capture で衝突しうる。再起動が即座に capture し直す場合に
 * 実際に起こりうる。ランダムな下位ビットにより衝突は「確実」でなく「偶然」になり、ミリ秒部分はリースファイル上で
 * 値を読み取りやすく保つ。ID を「順序」で比較するものは無い —— 信頼ストアが問うのは「同じかどうか」だけ ——
 * ので、ランダム部分が乱す順序は使われない。
 * 【注意: 実装との差異】本文は「ミリ秒部分」と書くが、実装は秒単位（Date.now() / 1000）を使う
 * （理由は関数内のコメント参照）。
 */
function mintIdentity(): number {
  // Seconds, not milliseconds, so the 20 random bits fit under
  // `Number.MAX_SAFE_INTEGER` alongside them (1.8e9 * 2^20 ≈ 1.9e15 < 9e15).
  // The trust store compares these EXACTLY, so the random part is what makes
  // two captures inside one clock tick distinct rather than a coincidence —
  // a millisecond part with three decimal digits of randomness left a
  // one-in-a-thousand collision, and, worse, put two distinct mints within
  // the store's old 1 ms tolerance of each other.
  // ミリ秒ではなく秒を使うので、20 ビットのランダム値と合わせても `Number.MAX_SAFE_INTEGER` 未満に収まる
  // （1.8e9 * 2^20 ≈ 1.9e15 < 9e15）。信頼ストアはこれを「厳密に」比較するので、ランダム部分こそが
  // 同じ時刻刻みの中の 2 つの capture を（偶然ではなく）区別する —— 3 桁分のランダム性しかないミリ秒部分では
  // 1000 分の 1 の衝突が残り、さらに悪いことに、異なる 2 つの発行値がストアの旧 1 ms 許容誤差内に入っていた。
  // 【補足】JavaScript の number は倍精度浮動小数点なので、整数として正確に扱えるのは 2^53-1 まで。
  // 秒 × 2^20 + (0〜2^20-1 の乱数) という形でその範囲内に収めている。
  return (
    Math.floor(Date.now() / 1000) * 2 ** 20 +
    (randomBytes(3).readUIntBE(0, 3) % 2 ** 20)
  );
}

/**
 * Record the merge base this capture resolved, in the host-side lease.
 *
 * Called by `fetch-pr` once the merge base is known — which is after the
 * lease is acquired, so it cannot be part of the acquisition write.
 *
 * A CHANGED merge base mints a new identity, and that is the point: a
 * genuine rebase arrives through a fresh capture, and the base-tree trust
 * state must rotate rather than adopt a pin taken at the old base. Without
 * it a same-session re-capture at a moved base kept the earlier identity,
 * the trust store reported a conflict between its pinned base and the new
 * plan, and every later ask in the session declined — a dead A/B lane
 * misdiagnosed as reviewed-code tampering. A re-capture at the SAME base
 * leaves the identity alone, so the standing base tree is still reused.
 *
 * Never throws: the lease is advisory state, and a capture that cannot
 * record its base leaves `base-tree` on the plan's value, which is where it
 * was before this field existed.
 *
 * 日本語
 * この capture が解決したマージベースを、ホスト側のリースに記録する。
 *
 * マージベースが判明した時点で `fetch-pr` から呼ばれる —— それはリース取得の後なので、
 * 取得時の書き込みの一部にはできない。
 *
 * マージベースが「変わった」ら新しい ID を発行する。それこそが狙い: 本物のリベースは新しい capture として届き、
 * base-tree の信頼状態は古いベースで取った pin を採用せずローテーションしなければならない。これが無いと、
 * ベースが移動した後の同一セッションでの再 capture が以前の ID を保ったままになり、信頼ストアは固定済みの
 * ベースと新しいプランの間で矛盾を報告し、そのセッションの以後の要求はすべて拒否された —— A/B レーンが
 * 死んだのに、レビュー対象コードによる改ざんと誤診された。「同じ」ベースでの再 capture は ID をそのままにするので、
 * 既存のベースツリーは引き続き再利用される。
 *
 * 決して例外を投げない: リースは助言的な状態であり、ベースを記録できない capture は `base-tree` を
 * プランの値のままにする。それはこのフィールドが存在する前と同じ状態。
 */
export function recordReviewWorktreeLeaseMergeBase(
  repositoryRoot: string,
  target: string,
  mergeBaseSha: string,
  sessionId?: string,
  options: { stale?: boolean } = {},
): void {
  if (!validTarget(target) || !mergeBaseSha) return;
  const stale = options.stale === true;
  const root = resolve(repositoryRoot);
  const path = leasePath(root, target);
  const existing = readLease(path);
  if (!existing) return;
  // Only this session's own lease. A capture that lost the acquisition race,
  // or one still running after an operator handed the target to a new
  // session, would otherwise write its merge base — and its fresh identity —
  // over the lease the live review is keyed on, rotating that review's trust
  // state and sweeping the base tree it is mid-A/B in.
  // このセッション自身のリースだけを対象にする。取得競争に負けた capture や、運用者が target を新しい
  // セッションに渡した後もまだ動いている capture が、自分のマージベース —— と新しい ID —— を、
  // 実行中のレビューのキーとなっているリースに上書きしてしまい、そのレビューの信頼状態をローテーションし、
  // A/B 途中のベースツリーを掃除してしまうのを防ぐ。
  if (sessionId !== undefined && existing.sessionId !== sessionId) return;
  // 【補足】すでに同じ SHA・同じ stale 状態が記録済みなら何もしない（冪等）。
  // `(x === true) === stale` は undefined を false とみなして比較するための書き方。
  if (
    existing.mergeBaseSha === mergeBaseSha &&
    (existing.mergeBaseStale === true) === stale
  ) {
    return;
  }
  // The MOVE is judged against what the last capture resolved, which survives
  // a refresh in `priorMergeBaseSha` even though the anchor itself does not.
  // Without that the rotation a genuine rebase is entitled to would be lost
  // the moment the anchor started being dropped: every round would look like
  // "the first capture to record one".
  // 「移動」かどうかは前回の capture が解決した値と比べて判定する。その値は、アンカー自体は更新で
  // 捨てられても `priorMergeBaseSha` に残っている。これが無いと、アンカーを捨て始めた瞬間に本物のリベースに
  // 与えられるべきローテーションが失われる: どのラウンドも「最初に記録する capture」に見えてしまう。
  const previous = existing.mergeBaseSha ?? existing.priorMergeBaseSha;
  const next: ReviewWorktreeLease = {
    ...existing,
    mergeBaseSha,
    mergeBaseStale: stale,
    priorMergeBaseSha: mergeBaseSha,
    priorMergeBaseStale: stale,
    priorMergeBaseCurrent: true,
    // A lease from a build before the identity field existed carries none,
    // and leaving it undefined here would write it back out missing — after
    // which `runIdentity` refuses and the A/B lane is unavailable for the
    // rest of the review. The capture is exactly the moment a fresh identity
    // is legitimate, so mint one.
    // ID フィールドが存在する前のビルドのリースは ID を持たず、ここで undefined のままにすると欠けたまま
    // 書き戻される —— その後 `runIdentity` が拒否し、レビューの残りで A/B レーンが使えなくなる。
    // capture はまさに新しい ID が正当になる瞬間なので、発行する。
    // 【補足】まとめ: ベースが初回記録または不変 → 既存 ID を維持（無ければ発行）、ベースが移動 → 新規発行。
    identity:
      previous === undefined || previous === mergeBaseSha
        ? (existing.identity ?? mintIdentity())
        : mintIdentity(),
  };
  // tmp-then-rename, the shape the mirror write already uses: a lock-free
  // reader that catches this mid-write would read a torn file, and every
  // reader treats a torn lease as NO lease — which makes `runIdentity`
  // refuse and `base-tree` report itself unavailable for that ask.
  // 一時ファイルに書いてからリネームする（tmp-then-rename）。ミラー書き込みがすでに使っている形:
  // ロックを取らない読み手が書き込み途中を読むと、破れた（torn）ファイルを読むことになり、どの読み手も
  // 破れたリースを「リース無し」として扱う —— すると `runIdentity` が拒否し、`base-tree` はその要求に対して
  // 利用不可と報告する。
  try {
    atomicWriteLease(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    debugLogger.debug(`Failed to record the merge base in ${path}:`, error);
  }
}

/**
 * tmp-then-rename, for a file read lock-free by `base-tree`'s `runIdentity`.
 *
 * A truncate in place lets a reader land inside the write and see a torn
 * file, which every reader treats as NO lease — and that costs the review
 * its A/B for that shard.
 *
 * 日本語
 * tmp-then-rename（一時ファイルに書いてリネーム）。`base-tree` の `runIdentity` がロックなしで読むファイル用。
 *
 * その場で切り詰めて書き直すと、読み手が書き込みの最中に入り込んで破れたファイルを見ることがあり、
 * どの読み手もそれを「リース無し」として扱う —— その結果、そのシャード（shard）の A/B をレビューが失う。
 * 【補足】rename は同一ファイルシステム内で原子的に置き換わるため、読み手は常に旧版か新版の完全なファイルを見る。
 * 一時ファイル名に pid と乱数を入れ、flag: 'wx'（既存なら失敗）で作るので、並行する書き込み同士も衝突しない。
 */
function atomicWriteLease(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Litter, not a verdict.
      // ゴミが残るだけで、判定には影響しない。
    }
    throw error;
  }
}

/**
 * Reclaim the base-tree trust artifacts for a target.
 *
 * Nothing else can: they are keyed by the plan's PATH, a digest no other
 * module reconstructs, and a real built tree's per-file inventory measures
 * ~9 MB — one file per plan path per review, kept forever. So every trust file
 * under the target goes, not only the current run's.
 *
 * Every entry except a build lock. The lock lives in this directory too, and
 * this reclaim is keyed by target while a release is entitled only to its own
 * session's state: a prompt's lease finalizer runs while a `base-tree` that
 * prompt started can still be building — the finalizer removes the review
 * worktree, not the base tree — and deleting that builder's lock let the next
 * ask in over the tree it was mid-install in. Not even a lock whose holder
 * process is gone: the build's commands run in containers a dead client cannot
 * stop, which go on writing into the tree. `cleanup` is the one path that
 * releases it, keyed on the tree it guards being gone (`releaseBaseTreeLock`)
 * — without that, a killed builder's lock outlived its tree and wedged the
 * next review of the target for the whole staleness window. A lock otherwise
 * ages out. The directory
 * itself goes only once nothing is left in it. Best-effort, like every removal
 * on the release paths.
 *
 * 日本語
 * ある target の base-tree 信頼成果物を回収する。
 *
 * 他にこれをできる者はいない: それらはプランの「パス」をキーにしており（他のモジュールが再構成しない
 * ダイジェスト）、実際にビルドしたツリーのファイルごとの一覧は約 9 MB になる —— レビューごと・プランのパスごとに
 * 1 ファイルが、永遠に残る。だから現在の実行のものだけでなく、その target 配下の信頼ファイルをすべて消す。
 *
 * ただしビルドロックは除く。ロックもこのディレクトリにあるが、この回収は target 単位で行われる一方、解放処理が
 * 扱ってよいのは自分のセッションの状態だけである: プロンプトのリース・ファイナライザは、そのプロンプトが開始した
 * `base-tree` がまだビルド中の間にも走る（ファイナライザが消すのはレビューワークツリーであってベースツリーではない）。
 * そのビルダーのロックを消すと、インストール途中のツリーに次の要求が入り込んでしまった。保持プロセスが死んだ
 * ロックですら消さない: ビルドのコマンドは、死んだクライアントには止められないコンテナ内で動いており、ツリーに
 * 書き込み続ける。ロックを解放する唯一の経路は `cleanup` で、それが守るツリーが無くなったことを条件にする
 * （`releaseBaseTreeLock`）—— それが無いと、kill されたビルダーのロックがツリーより長生きし、古さの判定期間の間
 * ずっとその target の次のレビューを詰まらせた。それ以外のロックは時間経過で期限切れになる。ディレクトリ自体は
 * 中身が空になったときだけ消える。解放経路のすべての削除と同様、ベストエフォート。
 */
function reclaimBaseTreeTrust(root: string, target: string): void {
  const dir = join(leaseDirectory(root), 'base-tree', target);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.debug(
        `Failed to reclaim base-tree trust state for ${target}:`,
        error,
      );
    }
    return;
  }
  for (const name of entries) {
    if (name.endsWith('.lock')) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch (error) {
      debugLogger.debug(
        `Failed to reclaim base-tree trust state ${name} for ${target}:`,
        error,
      );
    }
  }
  try {
    rmdirSync(dir);
  } catch {
    // A lock still stands, or a writer raced in: the directory stays.
    // ロックがまだ残っているか、書き込み側が割り込んだ: ディレクトリは残す。
    // 【補足】rmdirSync は空でないディレクトリの削除に失敗するので、それを「残すべき」の判定に利用している。
  }
}

/**
 * Put the anchor back on a RESUMED capture, from the host-side prior.
 *
 * `fetch-pr --resume` re-acquires the lease — whose refresh drops the anchor
 * on purpose — and then returns before the resolution that records a merge
 * base, because a continuation deliberately does not recapture or rewrite the
 * plan. Without this every resumed review had no anchor, and `base-tree`
 * refused for the rest of it. A continuation's plan IS the previous capture's
 * plan, so the previous capture's merge base is this one's fact too — and the
 * value comes from the lease, outside the mount, never from the report or the
 * plan the reviewed code could have rewritten.
 *
 * Only this session's lease; never over an anchor that already stands; never
 * inventing one where no prior exists (a cross-session resume has none, and
 * refusing there is the honest answer); never where a later capture acquired
 * the lease and recorded nothing (see `priorMergeBaseResumable`). The identity
 * is kept: nothing moved. A restore makes the prior current again, so resuming
 * the resumed capture restores it too.
 *
 * 日本語
 * 再開（RESUMED）された capture に、ホスト側の prior からアンカーを戻す。
 *
 * `fetch-pr --resume` はリースを再取得する —— その更新は意図的にアンカーを捨てる —— そしてマージベースを
 * 記録する解決処理の前に戻る。継続（continuation）は意図的に再 capture もプランの書き換えもしないからだ。
 * これが無いと再開されたレビューはすべてアンカーを持たず、`base-tree` はその後ずっと拒否した。
 * 継続のプランは前回の capture のプランそのものなので、前回の capture のマージベースはこの capture の事実でもある
 * —— そして値はマウント外のリースから取り、レビュー対象コードが書き換えられたかもしれないレポートやプランからは
 * 決して取らない。
 *
 * このセッションのリースだけ。すでにあるアンカーを上書きしない。prior が無いところに作り出さない
 * （セッションをまたぐ再開には prior が無く、そこで拒否するのが正直な答え）。後の capture がリースを取得して
 * 何も記録しなかった場合も戻さない（`priorMergeBaseResumable` 参照）。ID は維持する: 何も動いていないから。
 * 復元により prior は再び current になるので、再開された capture をさらに再開しても復元される。
 */
export function restoreReviewWorktreeLeaseMergeBase(
  repositoryRoot: string,
  target: string,
  sessionId: string | undefined,
): void {
  if (!validTarget(target) || !sessionId) return;
  const path = leasePath(resolve(repositoryRoot), target);
  const existing = readLease(path);
  if (!existing || existing.sessionId !== sessionId) return;
  if (existing.mergeBaseSha !== undefined) return;
  if (existing.priorMergeBaseResumable !== true) return;
  const next: ReviewWorktreeLease = {
    ...existing,
    mergeBaseSha: existing.priorMergeBaseSha,
    mergeBaseStale: existing.priorMergeBaseStale === true,
    priorMergeBaseCurrent: true,
  };
  try {
    atomicWriteLease(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    debugLogger.debug(`Failed to restore the merge base in ${path}:`, error);
  }
}

// 【補足】リースを取得（作成）する。fetch-pr.ts が PR のワークツリーを作る際に呼ぶ。
// セッション ID・プロンプト ID が無い、または target が不正なら何もしない（リース無しで続行）。
// 手順:
//   1. 新しい ID でリース JSON を作る。
//   2. flag 'wx'（排他的作成）で信頼側パスに書く。成功すればそれが勝者。
//   3. EEXIST（既にある）なら、別セッションのリース → 例外（再試行を促す）、
//      同一セッション（または壊れたファイル）→ ID と prior を引き継いで原子的に上書き（更新）。
//   4. 最後に旧パス（.qwen/tmp）へミラーを書く（失敗しても致命的ではない）。
// leaseFor はクロージャ（外側の params を参照する内部関数）で、ID と prior からリース JSON 文字列を作る。
export function createReviewWorktreeLease(params: {
  sessionId: string | undefined;
  promptId: string | undefined;
  target: string;
  repositoryRoot: string;
  worktreePath: string;
  branch: string;
}): void {
  if (!params.sessionId || !params.promptId || !validTarget(params.target)) {
    return;
  }

  const repositoryRoot = resolve(params.repositoryRoot);
  const path = leasePath(repositoryRoot, params.target);
  const leaseFor = (
    identity: number,
    prior?: { sha: string; stale: boolean; resumable: boolean },
  ): string => {
    const lease: ReviewWorktreeLease = {
      sessionId: params.sessionId!,
      promptId: params.promptId!,
      target: params.target,
      repositoryRoot,
      worktreePath: resolve(repositoryRoot, params.worktreePath),
      branch: params.branch,
      identity,
      // The PRIOR pair only. `mergeBaseSha` itself is never written here, so
      // no refresh can carry an anchor forward — it is this capture's own
      // fact, put back by `recordReviewWorktreeLeaseMergeBase` (or, on a
      // resume that does not recapture, `restoreReviewWorktreeLeaseMergeBase`).
      // PRIOR の組だけを書く。`mergeBaseSha` 自体はここでは決して書かないので、どの更新もアンカーを
      // 持ち越せない —— それはこの capture 自身の事実で、`recordReviewWorktreeLeaseMergeBase`（または
      // 再 capture しない再開では `restoreReviewWorktreeLeaseMergeBase`）が書き戻す。
      ...(prior === undefined
        ? {}
        : {
            priorMergeBaseSha: prior.sha,
            priorMergeBaseStale: prior.stale,
            priorMergeBaseResumable: prior.resumable,
          }),
    };
    return `${JSON.stringify(lease, null, 2)}\n`;
  };
  let data = leaseFor(mintIdentity());
  mkdirSync(leaseDirectory(repositoryRoot), {
    recursive: true,
    mode: 0o700,
  });
  // The pre-move path is deliberately NOT read for authority here. While the
  // move rolled out, an mtime-bounded read honored a legacy lease that
  // predated the move's landing date — but a pinned-to-the-past cutoff
  // freezes the honored population at release day: an old build acquiring
  // AFTER it writes a fresh-mtime lease no new build honors, so the arm
  // protected no acquisition the rollout could still produce. What remained
  // was the cost (R30-7): the legacy path lives in the one directory
  // reviewed code can write, `utimes` backdating is a syscall away, and an
  // honored plant naming a foreign session wedged this target for every
  // later run until a human deleted it. A legacy-path file is residue, not
  // a lock: the mirror below replaces it — loudly, when it parses as
  // another session's lease — and only the new path answers the gate.
  //
  // 日本語
  // 移行前のパスは、ここでは意図的に権威として「読まない」。移行の展開中は、mtime で範囲を区切った読み取りが、
  // 移行の着地日より前のレガシーリースを尊重していた —— しかし過去に固定した締め切りは、尊重される対象を
  // リリース日の時点で凍結してしまう: それ「以降」に取得した古いビルドは新しい mtime のリースを書き、それは
  // どの新ビルドにも尊重されないので、この分岐は展開中に起こりうるどの取得も守っていなかった。残ったのはコスト
  // だけ（R30-7）: レガシーパスはレビュー対象コードが書ける唯一のディレクトリにあり、`utimes` で日付を遡らせるのは
  // システムコール 1 つで済み、他セッションを名乗る尊重された仕込みファイルは、人間が消すまで以後の全実行で
  // この target を詰まらせた。レガシーパスのファイルはロックではなく残骸である: 下のミラーがそれを置き換え
  // —— 他セッションのリースとして解析できる場合は大きく警告して —— ゲートに答えるのは新パスだけ。
  const legacy = legacyLeasePath(repositoryRoot, params.target);
  try {
    // `flag: 'wx'` fails EEXIST instead of overwriting: two concurrent
    // fetch-prs can both pass the gate's read, and a plain write would let
    // the second clobber the winner's lease — after which the loser's
    // rollback deletes a lock it never owned. Same atomic-create shape as
    // `ensureWorktreesGitignored` in core's gitWorktreeService.
    // `flag: 'wx'` は上書きせず EEXIST で失敗する: 2 つの fetch-pr が同時にゲートの読み取りを通過しうるが、
    // 普通の書き込みだと 2 番目が勝者のリースを踏みつぶす —— その後、敗者のロールバックが自分のものではない
    // ロックを消してしまう。core の gitWorktreeService にある `ensureWorktreesGitignored` と同じ原子的作成の形。
    // 【補足】'wx' は O_CREAT|O_EXCL 相当で、ファイル作成と存在確認を OS が原子的に行う（ロックの基本パターン）。
    writeFileSync(path, data, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = readLease(path);
    if (existing && existing.sessionId !== params.sessionId) {
      throw new Error(
        `review worktree lease for ${params.target} is held by another ` +
          `session (session ${existing.sessionId}) at ${path}; it was ` +
          `acquired between the gate read and the lease write — retry`,
      );
    }
    // Same-session re-fetch refreshes the lease (ownership is per session,
    // not per prompt). An unreadable file is already read as no lease by
    // every reader, so rewriting it heals a torn write instead of wedging.
    //
    // The refresh CARRIES THE IDENTITY FORWARD — but only from a lease this
    // call actually verified as this session's. `existing` is null on the
    // heal arm, where the standing file did not parse and its owner, session
    // and target were therefore never checked; carrying an identity across
    // from there would let an unrelated earlier run's trust state be adopted
    // instead of rotated. On that arm a fresh identity is minted, which
    // rotates — the direction that loses a base tree rather than trusting
    // one. The merge base rides along the same way: it is this capture's
    // fact, and `recordReviewWorktreeLeaseMergeBase` is what moves it.
    //
    // 日本語
    // 同一セッションの再 fetch はリースを更新する（所有権はプロンプト単位ではなくセッション単位）。
    // 読めないファイルはすでにすべての読み手が「リース無し」として読んでいるので、書き直せば詰まらせずに
    // 破れた書き込みを修復できる。
    //
    // 更新は「ID を持ち越す」—— ただし、この呼び出しが実際にこのセッションのものだと検証したリースからだけ。
    // 修復経路（heal arm）では `existing` は null で、既存ファイルは解析できず、所有者・セッション・target は
    // 一度も確認されていない。そこから ID を持ち越すと、無関係な以前の実行の信頼状態をローテーションせずに
    // 採用してしまう。その経路では新しい ID を発行し、ローテーションする —— ベースツリーを信頼する方向ではなく
    // 失う方向（安全側）。マージベースも同様に扱う: それはこの capture の事実であり、動かすのは
    // `recordReviewWorktreeLeaseMergeBase` である。
    if (existing) {
      // The identity carries forward; the MERGE BASE does not. It is this
      // capture's own fact, and carrying the previous one forward left a
      // stale host-side anchor that `base-tree` then read as belonging to
      // this capture — so `fetch-pr`'s invariant ("the anchor has to belong
      // to the capture that owns the plan") and `base-tree`'s fail-closed
      // rule ("a missing anchor refuses") both held only for round 1. Dropped
      // here, a round whose own record write fails has NO anchor, which
      // refuses; `recordReviewWorktreeLeaseMergeBase` puts this capture's
      // value back a moment later on the ordinary path.
      // ID は持ち越すが、マージベースは持ち越さない。それはこの capture 自身の事実であり、前回の値を持ち越すと
      // 古いホスト側アンカーが残り、`base-tree` がそれをこの capture のものとして読んでしまった —— そのため
      // `fetch-pr` の不変条件（「アンカーはプランを所有する capture のものでなければならない」）と
      // `base-tree` のフェイルクローズ規則（「アンカーが無ければ拒否」）の両方が、ラウンド 1 でしか成り立たなかった。
      // ここで捨てれば、自分の記録書き込みに失敗したラウンドはアンカーを持たず、拒否される。
      // 通常の経路では `recordReviewWorktreeLeaseMergeBase` が少し後にこの capture の値を書き戻す。
      // 【補足】前回のアンカー（無ければ前回の prior）を prior として残す。三項演算子の入れ子で
      // 「mergeBaseSha → priorMergeBaseSha → undefined」の優先順で選んでいる。
      data = leaseFor(
        typeof existing.identity === 'number' &&
          Number.isFinite(existing.identity)
          ? existing.identity
          : mintIdentity(),
        existing.mergeBaseSha !== undefined
          ? {
              sha: existing.mergeBaseSha,
              stale: existing.mergeBaseStale === true,
              resumable: existing.priorMergeBaseCurrent === true,
            }
          : existing.priorMergeBaseSha !== undefined
            ? {
                sha: existing.priorMergeBaseSha,
                stale: existing.priorMergeBaseStale === true,
                resumable: existing.priorMergeBaseCurrent === true,
              }
            : undefined,
      );
    }
    // tmp-then-rename, not a truncate in place: `runIdentity` reads this file
    // lock-free on every `base-tree` ask, and a reader landing inside a
    // truncate sees a torn file — which every reader treats as NO lease, so
    // that ask refuses and the review loses its A/B for that shard.
    // その場での切り詰めではなく tmp-then-rename: `runIdentity` は `base-tree` の要求のたびにこのファイルを
    // ロックなしで読み、切り詰めの途中に入り込んだ読み手は破れたファイルを見る —— どの読み手もそれを
    // 「リース無し」として扱うので、その要求は拒否され、レビューはそのシャードの A/B を失う。
    atomicWriteLease(path, data);
  }
  mirrorLeaseAtLegacyPath(legacy, data, params.sessionId, params.target);
}

/**
 * Mirror the just-acquired lease at the pre-move path, for the one release
 * the rollout assumes old builds exist in: a pre-move build reads ONLY that
 * path, so without the mirror its fetch-pr passes its own gate over this
 * live lease and its cleanStale force-removes this session's worktree and
 * deletes its branch mid-run — #9205 in the mirrored direction, and
 * unannounced, because this session's rollback clears only the new path.
 *
 * The mirror is advisory, never an arbiter: it is written only after the
 * new-path `wx` write has won, and it is never FATAL (R29-5). The legacy
 * path lives in the one directory reviewed code can still write, so any
 * obstruction there — a directory at the lease's name, an unwritable
 * parent, a planted link — is mount weather, not a verdict; a failed mirror
 * skips with a warning, because a silent skip is how a missing mirror
 * re-opens #9205 for pre-move builds with nobody told.
 *
 * The replacement write never FOLLOWS what stands at the path (R27-7,
 * R30-8, R30-39): it writes a unique sibling and `renameSync`s it over the
 * name — rename replaces a symlink itself rather than writing through it,
 * so a planted link cannot aim this host-side write at a file outside the
 * mount, and a readerless FIFO at the name is never opened at all. A plain
 * `writeFileSync(legacy, …)` here was the one host-side write into the
 * mounted directory that followed whatever was at the path — `O_TRUNC`
 * through a swapped-in symlink is an arbitrary-file-write primitive from
 * the mount against the host filesystem.
 *
 * 日本語
 * 取得したばかりのリースを移行前のパスにミラー（複製）する。展開計画が「古いビルドが存在する」と想定する
 * 1 リリースの間のため: 移行前のビルドは「その」パスしか読まないので、ミラーが無いと、その fetch-pr は
 * この生きたリースを無視して自身のゲートを通過し、その cleanStale がこのセッションのワークツリーを強制削除し、
 * ブランチを実行途中で消してしまう —— 逆方向の #9205 であり、しかも予告なし。このセッションのロールバックは
 * 新パスしか消さないからだ。
 *
 * ミラーは助言的なもので、決して裁定者ではない: 新パスへの `wx` 書き込みが勝った後にだけ書かれ、決して
 * 「致命的」にならない（R29-5）。レガシーパスはレビュー対象コードがまだ書ける唯一のディレクトリにあるので、
 * そこでの障害 —— リース名の位置のディレクトリ、書き込めない親、仕込まれたリンク —— はマウントの「天気」
 * （環境要因）であって判定ではない。失敗したミラーは警告付きでスキップする。黙ってスキップすると、ミラーの欠落が
 * 誰にも知らされずに移行前ビルドに対して #9205 を再発させるからだ。
 *
 * 置き換えの書き込みは、そのパスにあるものを決して「辿らない」（R27-7, R30-8, R30-39）: 一意な名前の兄弟
 * ファイルに書き、`renameSync` でその名前に上書きする —— rename はシンボリックリンクを経由して書くのではなく
 * リンクそのものを置き換えるので、仕込まれたリンクでこのホスト側の書き込みをマウント外のファイルに向けることは
 * できず、その名前にある読み手のいない FIFO も一切開かれない。以前ここにあった素の `writeFileSync(legacy, …)` は、
 * マウント内ディレクトリへのホスト側書き込みのうち、パスにあるものを辿ってしまう唯一のものだった ——
 * すり替えられたシンボリックリンク越しの `O_TRUNC` は、マウントからホストのファイルシステムに対する
 * 任意ファイル書き込みの手段（primitive）になる。
 */
function mirrorLeaseAtLegacyPath(
  legacy: string,
  data: string,
  sessionId: string,
  target: string,
): void {
  // 【補足】まず 'wx' で新規作成を試みる。何も無ければこれで完了。EEXIST 以外のエラーは警告してスキップ。
  try {
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, data, { encoding: 'utf8', flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      warnMirrorSkipped(legacy, error);
      return;
    }
  }
  // EEXIST — something already stands at the legacy name. `readLease`'s
  // lstat guard removes a non-regular wedge (a DIRECTORY at the lease name,
  // which nothing else removes and a rename cannot replace; a planted
  // symlink — unlinked, never followed; a FIFO) before answering, so what
  // remains for the rename below is at most a regular file: this session's
  // own earlier mirror, or a lease-shaped file written inside the mount.
  // The replacement is quiet for the first and loud for a file that parses
  // as ANOTHER session's lease — the one honest way to produce that is a
  // pre-move build still holding the target, and displacing its lock
  // without a word is exactly the unannounced #9205 the mirror exists to
  // prevent.
  //
  // 日本語
  // EEXIST —— レガシー名の位置にすでに何かがある。`readLease` の lstat ガードは、答える前に通常ファイル以外の
  // 詰まり（リース名の位置の「ディレクトリ」—— 他に消す者がおらず rename でも置き換えられない、仕込まれた
  // シンボリックリンク —— 辿らずに unlink する、FIFO）を削除するので、下の rename に残るのはせいぜい通常ファイル:
  // このセッション自身の以前のミラーか、マウント内で書かれたリースの形をしたファイル。置き換えは前者なら静かに、
  // 「別の」セッションのリースとして解析できるファイルなら大きく警告して行う —— それを正直に生み出す唯一の方法は
  // まだ target を保持している移行前のビルドであり、そのロックを黙って押しのけるのは、ミラーが防ぐために存在する
  // 予告なしの #9205 そのものだから。
  const displaced = readLease(legacy);
  const tmp = `${legacy}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, legacy);
  } catch (error) {
    // A rename failure (a directory at the name, EACCES) leaves the tmp
    // file behind: it matches no sweep's glob, so take it with us — and
    // THAT removal must not throw either: the mirror is never fatal, and
    // an rm error escaping here would roll back the acquisition that
    // already won.
    // rename の失敗（その名前のディレクトリ、EACCES）は一時ファイルを残す: それはどの掃除の glob にも
    // 一致しないので、ここで持ち帰る —— そして「その」削除も例外を投げてはならない: ミラーは決して致命的ではなく、
    // ここから rm のエラーが漏れると、すでに勝った取得をロールバックしてしまう。
    try {
      rmSync(tmp, { force: true });
    } catch {
      // A tmp file left behind is litter, not a verdict.
      // 残された一時ファイルはゴミであって、判定ではない。
    }
    warnMirrorSkipped(legacy, error);
    return;
  }
  if (displaced && displaced.sessionId !== sessionId) {
    writeStderrLineSafe(
      `warning: replaced the pre-move review lease for ${target} at ` +
        `${legacy} (recorded session ${inertSessionId(displaced.sessionId)}) — if a ` +
        `pre-move build is still reviewing ${target} on this machine, its ` +
        `worktree is no longer protected; otherwise this was residue or a ` +
        `plant, and it is gone.`,
    );
  }
}

/**
 * The displaced session id, made inert for a terminal.
 *
 * It is parsed out of a file in the one directory reviewed code can write, so
 * it reaches stderr the way every other workspace-controlled value in this
 * repo does: through `inertPath`, which flattens control characters (a raw
 * ESC is an SGR sequence; a newline forges a second line — a `::error::`
 * workflow command of its own, in CI), the invisible formatting characters
 * that survive it, and the line separators. Bounded too: the warning names
 * the id so an operator can recognise the displaced run, and an id longer
 * than that is not a name, it is a payload.
 *
 * 日本語
 * 押しのけられたセッション ID を、ターミナルに対して無害化したもの。
 *
 * これはレビュー対象コードが書ける唯一のディレクトリにあるファイルから解析した値なので、このリポジトリで
 * ワークスペースが制御する他のすべての値と同じ方法で stderr に出す: `inertPath` を通す。これは制御文字
 * （生の ESC は SGR シーケンスになり、改行は 2 行目を偽造する —— CI ではそれ自体が `::error::` ワークフロー
 * コマンドになる）、それをすり抜ける不可視の書式文字、行区切り文字を平坦化する。長さも制限する: 警告に ID を
 * 出すのは運用者が押しのけられた実行を認識できるようにするためで、それより長い ID は名前ではなくペイロード
 * （攻撃用の中身）である。
 */
function inertSessionId(id: string): string {
  const inert = inertPath(id);
  return inert.length > 120 ? `${inert.slice(0, 120)}…` : inert;
}

/** A skipped mirror is mount weather: loud, never fatal (R29-5). （ミラーのスキップはマウントの「天気」: 大きく警告するが、決して致命的にはしない。） */
function warnMirrorSkipped(legacy: string, error: unknown): void {
  writeStderrLineSafe(
    `warning: could not mirror the review worktree lease to the pre-move ` +
      `path ${legacy} (${(error as NodeJS.ErrnoException).code ?? error}); ` +
      `the acquisition stands on the new-path lease, but builds from before ` +
      `the lease move will not see this lock.`,
  );
}

// 【補足】リースファイルを安全に読む。通常ファイルでなければ削除して null、JSON が壊れている・
// フィールドの型が合わない場合も null（＝リース無し）。例外は外に出さない。
// JSON.parse の結果を `as ReviewWorktreeLease` で型付けしているが、TypeScript の型は実行時に検証されないので、
// 続く typeof チェックで各フィールドを手動検証している（Java のデシリアライズ時バリデーションに相当）。
function readLease(path: string): ReviewWorktreeLease | null {
  try {
    // lstat BEFORE any open: either lease path can carry a planted FIFO —
    // the legacy one sits in the one directory reviewed code can still
    // write — and `readFileSync` blocks in open(2) on a FIFO with no
    // timeout, so no catch below could ever run and every gate read of the
    // target would hang forever. A non-regular file (FIFO, directory,
    // socket) cannot be a lease: treat it as none and remove it, because
    // nothing else will — a DIRECTORY at the lease's name otherwise keeps
    // throwing EISDIR at every non-recursive removal (the wedge shape the
    // recursive removes elsewhere in this file exist to escape).
    // どんな open よりも「前に」lstat する: どちらのリースパスにも仕込まれた FIFO がありうる —— レガシーの方は
    // レビュー対象コードがまだ書ける唯一のディレクトリにある —— そして `readFileSync` は FIFO に対して
    // タイムアウトなしで open(2) のままブロックするので、下の catch は決して実行されず、その target のゲート読み取りは
    // すべて永遠にハングする。通常ファイル以外（FIFO、ディレクトリ、ソケット）はリースではありえない: 無いものとして
    // 扱い、削除する。他に削除する者はいないからだ —— リース名の位置の「ディレクトリ」は、そうしないと再帰でない
    // 削除のたびに EISDIR を投げ続ける（このファイルの他の場所の再帰削除は、この詰まりの形から逃れるためにある）。
    if (!lstatSync(path).isFile()) {
      rmSync(path, { force: true, recursive: true });
      return null;
    }
  } catch (error) {
    // ENOENT is the ordinary "no lease" answer; anything else (a removal
    // racing the lstat) is also read as no lease, the same torn-write
    // healing the parse catch below performs.
    // ENOENT は普通の「リース無し」という答え。それ以外（lstat と競合した削除など）もリース無しとして読む。
    // 下の解析時の catch が行うのと同じ、破れた書き込みの修復。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.debug(`Failed to inspect review lease ${path}:`, error);
    }
    return null;
  }
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as ReviewWorktreeLease;
    if (
      typeof value.sessionId !== 'string' ||
      typeof value.promptId !== 'string' ||
      typeof value.target !== 'string' ||
      typeof value.repositoryRoot !== 'string' ||
      typeof value.worktreePath !== 'string' ||
      typeof value.branch !== 'string' ||
      (value.identity !== undefined &&
        (typeof value.identity !== 'number' ||
          !Number.isFinite(value.identity))) ||
      (value.mergeBaseSha !== undefined &&
        typeof value.mergeBaseSha !== 'string') ||
      (value.priorMergeBaseSha !== undefined &&
        typeof value.priorMergeBaseSha !== 'string') ||
      (value.mergeBaseStale !== undefined &&
        typeof value.mergeBaseStale !== 'boolean') ||
      (value.priorMergeBaseStale !== undefined &&
        typeof value.priorMergeBaseStale !== 'boolean') ||
      (value.priorMergeBaseCurrent !== undefined &&
        typeof value.priorMergeBaseCurrent !== 'boolean') ||
      (value.priorMergeBaseResumable !== undefined &&
        typeof value.priorMergeBaseResumable !== 'boolean')
    ) {
      return null;
    }
    return value;
  } catch (error) {
    debugLogger.debug(`Failed to read review lease ${path}:`, error);
    return null;
  }
}

/** The lease currently registered for a review target, or null. （レビュー対象に現在登録されているリース。無ければ null。） */
export function readReviewWorktreeLease(
  repositoryRoot: string,
  target: string,
): ReviewWorktreeLease | null {
  return readReviewWorktreeLeaseAt(repositoryRoot, target)?.lease ?? null;
}

/**
 * The lease currently registered for a review target AND the path it was
 * found at, so a recovery instruction names the file that actually holds
 * the lock.
 *
 * Only the new path answers. The pre-move path under `.qwen/tmp` carried an
 * mtime-bounded read for one rollout window, and the window closed without
 * the bound ever protecting a post-cutoff acquisition — what it still did
 * was hand a `utimes`-backdated plant permanent gate authority (R30-7).
 * Mount-resident content is never this build's idea of a lock.
 *
 * 日本語
 * レビュー対象に現在登録されているリース「と」それが見つかったパス。復旧手順が実際にロックを保持している
 * ファイルを示せるようにするため。
 *
 * 新パスだけが答える。`.qwen/tmp` 配下の移行前パスには、展開期間 1 回分だけ mtime で範囲を区切った読み取りが
 * あったが、その期間はその範囲が締め切り後の取得を一度も守らないまま終わった —— それがまだしていたのは、
 * `utimes` で日付を遡らせた仕込みファイルに恒久的なゲート権限を与えることだった（R30-7）。
 * マウント内のコンテンツは、このビルドにとって決してロックではない。
 */
export function readReviewWorktreeLeaseAt(
  repositoryRoot: string,
  target: string,
): { lease: ReviewWorktreeLease; path: string } | null {
  if (!validTarget(target)) return null;
  const root = resolve(repositoryRoot);
  const current = leasePath(root, target);
  const lease = readLease(current);
  return lease ? { lease, path: current } : null;
}

/**
 * Whether a lease blocks THIS process from taking the target over.
 *
 * The review worktree path is fixed per PR number, so two reviews of the same
 * PR run on top of each other: whichever runs `fetch-pr`'s stale-clean or
 * `cleanup` next removes the other's worktree, branch, and side files mid-run
 * (#9205). The lease doubles as the lock against that — holders compare by
 * SESSION, not prompt: one session reviews a PR across several prompts
 * (rounds, drift restarts), and a later prompt of the same session must be
 * able to re-take what its own earlier prompt leased. A process with no
 * session id cannot prove ownership of anything, so any existing lease blocks
 * it — a bare-terminal `cleanup` must not delete a live session's state.
 *
 * 日本語
 * リースが「このプロセス」による target の引き継ぎを妨げるかどうか。
 *
 * レビューワークツリーのパスは PR 番号ごとに固定なので、同じ PR の 2 つのレビューは互いの上で動いてしまう:
 * 次に `fetch-pr` の古いもの掃除や `cleanup` を実行した方が、もう一方のワークツリー・ブランチ・付随ファイルを
 * 実行途中で削除する（#9205）。リースはそれを防ぐロックを兼ねる —— 保持者は「プロンプト」ではなく「セッション」で
 * 比較する: 1 つのセッションは複数のプロンプト（ラウンド、ドリフトによる再開始）にわたって PR をレビューし、
 * 同じセッションの後のプロンプトは、以前の自分のプロンプトがリースしたものを取り直せなければならない。
 * セッション ID を持たないプロセスは何の所有権も証明できないので、既存のリースはすべてそれを妨げる ——
 * 素のターミナルからの `cleanup` が生きたセッションの状態を消してはならない。
 * 【補足】戻り値の型 `lease is ReviewWorktreeLease` は「型述語（type predicate）」。true を返したとき、呼び出し側で
 * 引数 lease の型が null を除いた ReviewWorktreeLease に絞り込まれる（Java には無い TypeScript 固有の型ガード）。
 */
export function reviewLeaseHeldByAnotherSession(
  lease: ReviewWorktreeLease | null,
): lease is ReviewWorktreeLease {
  if (!lease) return false;
  const sessionId = process.env['QWEN_CODE_SESSION_ID']?.trim();
  return !sessionId || lease.sessionId !== sessionId;
}

/**
 * Parsed-content equality: two lease files record the same lease regardless
 * of formatting. The finalizer's mirror check keys on this rather than raw
 * bytes so a genuinely identical mirror always passes.
 *
 * 日本語
 * 解析後の内容での等価判定: 2 つのリースファイルは、書式に関係なく同じリースを記録していれば等しい。
 * ファイナライザのミラー確認は生のバイト列ではなくこれをキーにするので、本当に同一のミラーは必ず通る。
 * 【補足】比較するのは所有と場所を表す 6 フィールドのみで、ID やマージベース等の信頼状態は比較しない。
 */
function sameLease(
  a: ReviewWorktreeLease,
  b: ReviewWorktreeLease | null,
): boolean {
  return (
    b !== null &&
    a.sessionId === b.sessionId &&
    a.promptId === b.promptId &&
    a.target === b.target &&
    a.repositoryRoot === b.repositoryRoot &&
    a.worktreePath === b.worktreePath &&
    a.branch === b.branch
  );
}

// 【補足】リースが指すワークツリーとブランチを削除する。成功（ワークツリーが無くなった）なら true。
// 安全のための事前検証:
//   - target が pr-N 形式で、ブランチ名が reviewBranch(N) と一致すること（任意ブランチの削除を防ぐ）
//   - ワークツリーのパスが <repo>/.qwen/tmp の「内側」であること（relative() で '..' や絶対パスになれば外側）
// 削除手順: git worktree remove --force → 失敗したら rm -rf + git worktree prune →
// ブランチが存在すれば git branch -D。execFileSync はシェルを介さず引数配列で実行するのでインジェクションに強い。
function removeLeaseWorktree(
  lease: ReviewWorktreeLease,
  gitTimeout: number,
): boolean {
  const prMatch = /^pr-(\d+)$/.exec(lease.target);
  if (!prMatch || lease.branch !== reviewBranch(prMatch[1])) {
    debugLogger.debug(`Rejected invalid review lease ${lease.target}`);
    return false;
  }

  const repositoryRoot = resolve(lease.repositoryRoot);
  const worktreePath = resolve(lease.worktreePath);
  const reviewTmpRoot = resolve(repositoryRoot, REVIEW_TMP_DIR);
  const worktreeRelative = relative(reviewTmpRoot, worktreePath);
  if (
    worktreeRelative === '' ||
    worktreeRelative.startsWith('..') ||
    isAbsolute(worktreeRelative)
  ) {
    debugLogger.debug(
      `Rejected review lease outside ${REVIEW_TMP_DIR}: ${worktreePath}`,
    );
    return false;
  }

  try {
    execFileSync(
      'git',
      ['-C', repositoryRoot, 'worktree', 'remove', worktreePath, '--force'],
      gitOptions(gitTimeout),
    );
  } catch (error) {
    debugLogger.debug(
      `Git failed to remove review worktree ${lease.target}:`,
      error,
    );
    try {
      rmSync(worktreePath, { recursive: true, force: true });
      execFileSync(
        'git',
        ['-C', repositoryRoot, 'worktree', 'prune'],
        gitOptions(gitTimeout),
      );
    } catch (fallbackError) {
      debugLogger.debug(
        `Fallback failed to remove review worktree ${lease.target}:`,
        fallbackError,
      );
      return false;
    }
  }

  // 【補足】git show-ref --verify --quiet は ref が無いと終了コード 1 を返す。1 なら「ブランチ無し」、
  // それ以外のエラー（タイムアウト等）は判定不能なので失敗扱いにする。
  let branchExists = true;
  try {
    execFileSync(
      'git',
      [
        '-C',
        repositoryRoot,
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${lease.branch}`,
      ],
      gitOptions(gitTimeout),
    );
  } catch (error) {
    if ((error as { status?: unknown }).status !== 1) {
      debugLogger.debug(
        `Failed to inspect review branch ${lease.branch}:`,
        error,
      );
      return false;
    }
    branchExists = false;
  }
  if (branchExists) {
    try {
      execFileSync(
        'git',
        ['-C', repositoryRoot, 'branch', '-D', lease.branch],
        gitOptions(gitTimeout),
      );
    } catch (error) {
      debugLogger.debug(
        `Failed to delete review branch ${lease.branch}:`,
        error,
      );
      return false;
    }
  }
  return !existsSync(worktreePath);
}

// 【補足】プロンプト（1 回のユーザー入力に対するエージェントの処理）の終了時に呼ばれるファイナライザ。
// このセッション・このプロンプトが取得したリースだけを探し、ワークツリー/ブランチ/信頼状態/レガシーミラーを片付ける。
// 呼び出し元: packages/cli/src/nonInteractiveCli.ts、ui/hooks/use-llm-stream.ts、acp-integration/session/Session.ts。
// 全体を try/catch で囲み、後始末の失敗が本処理に影響しないようにしている。
export function cleanupReviewWorktreeLeases(params: {
  sessionId: string;
  promptId: string;
  repositoryRoot: string;
  gitTimeout?: number;
}): void {
  try {
    const repositoryRoot = resolve(params.repositoryRoot);
    const newLeaseDirectory = leaseDirectory(repositoryRoot);
    // Driven ONLY by the trusted directory (R28-5, R30-36): one target, one
    // destructive pass, one verdict. Scanning the legacy directory as an
    // independent actor ran `removeLeaseWorktree` TWICE per target — and the
    // second pass operated on state the first had already destroyed, so a
    // first pass that removed the tree and then failed a follow-up (a prune
    // losing a race, a 1s exit-time timeout kill) left the legs to disagree:
    // the later pass succeeded against the emptied world and deleted the
    // trusted lease while the mirror survived — twinless, and uncollectable
    // forever by the only automated sweep that knew it.
    // 信頼されたディレクトリ「だけ」を起点にする（R28-5, R30-36）: 1 つの target に 1 回の破壊的処理、1 つの判定。
    // レガシーディレクトリを独立に走査すると、target ごとに `removeLeaseWorktree` が「2 回」走った —— 2 回目は
    // 1 回目がすでに壊した状態に対して動くので、ツリーを消した後に後続処理（競合に負けた prune、終了時 1 秒の
    // タイムアウト kill）で失敗した 1 回目と食い違いが起きた: 後の処理は空になった世界に対して成功し、信頼側の
    // リースを消した一方でミラーは生き残った —— 双子を失い、それを知る唯一の自動掃除からも永遠に回収されない。
    if (!existsSync(newLeaseDirectory)) return;
    // The trusted directory lives outside the mount, so its listing can
    // still only fail on host weather (a stale handle, a permission the
    // pipeline never sets) — say so and stop rather than half-sweep.
    // 信頼されたディレクトリはマウント外にあるので、その一覧取得が失敗するのはホストの「天気」（古いハンドル、
    // パイプラインが設定しないパーミッション）だけ —— その旨をログに出して止める。中途半端に掃除はしない。
    let entries: string[];
    try {
      entries = readdirSync(newLeaseDirectory);
    } catch (error) {
      debugLogger.debug(
        `Failed to list ${newLeaseDirectory} for lease cleanup:`,
        error,
      );
      return;
    }

    for (const entry of entries) {
      if (!isReviewLeaseFile(entry)) continue;
      const path = join(newLeaseDirectory, basename(entry));
      const lease = readLease(path);
      if (
        !lease ||
        lease.sessionId !== params.sessionId ||
        lease.promptId !== params.promptId ||
        resolve(lease.repositoryRoot) !== repositoryRoot
      ) {
        continue;
      }
      if (!removeLeaseWorktree(lease, params.gitTimeout ?? GIT_TIMEOUT_MS)) {
        // A failed finalize keeps BOTH files: the trusted lease for the next
        // sweep's retry, and the mirror, whose twin check below is the only
        // thing that ever deletes it — deleting it here would leave the
        // trusted lease standing with no mirror while pre-move builds still
        // read the legacy path.
        // 後始末に失敗したら「両方」のファイルを残す: 信頼側のリースは次回の掃除での再試行のため、ミラーは
        // 下の双子確認だけがそれを削除する唯一の手段だから —— ここで消すと、移行前のビルドがまだレガシーパスを
        // 読んでいるのに、信頼側のリースがミラー無しで残ってしまう。
        continue;
      }
      rmSync(path, { force: true });
      // ...and the base-tree trust artifacts for that target, which this is
      // the last call in a session that can name them. `clearReviewWorktreeLease`
      // reclaims them on the ordinary release path; a session that ends
      // through the FINALIZER instead reached here without passing through
      // it, and left a ~9 MB file per plan path behind forever.
      // ……そしてその target の base-tree 信頼成果物も。これはそれらを名指しできるセッション内の最後の呼び出し。
      // 通常の解放経路では `clearReviewWorktreeLease` が回収するが、代わりにファイナライザ経由で終わるセッションは
      // そこを通らずにここに来るので、プランのパスごとに約 9 MB のファイルを永遠に残していた。
      reclaimBaseTreeTrust(repositoryRoot, lease.target);
      // The legacy twin goes with it — but only when it IS the twin. The
      // mirror is READABLE from inside the mount, so reviewed code can copy
      // its sessionId/promptId into a planted lease naming a victim
      // worktreePath; only content-equality with the trusted lease proves
      // acquisition wrote the legacy file. A doctored twin stays in place
      // (never wielded — the sweep reads the trusted side only — and never
      // deleted on a trusted twin's say-so alone). A legacy file with no
      // trusted twin is never visited at all: it proves nothing, and the
      // workflow's per-job sweep reaps it.
      // レガシーの双子も一緒に消す —— ただしそれが本当に双子である場合だけ。ミラーはマウント内から「読める」ので、
      // レビュー対象コードはその sessionId/promptId を、被害者の worktreePath を指す仕込みリースにコピーできる。
      // 取得処理がレガシーファイルを書いたことを証明できるのは、信頼側リースとの内容一致だけ。改ざんされた双子は
      // その場に残す（決して使われない —— 掃除は信頼側だけを読む —— し、信頼側の双子の言い分だけで消すこともない）。
      // 信頼側の双子が無いレガシーファイルには一切触れない: それは何も証明せず、ワークフローのジョブごとの掃除が回収する。
      const twin = join(repositoryRoot, REVIEW_TMP_DIR, basename(entry));
      try {
        if (sameLease(lease, readLease(twin))) {
          rmSync(twin, { force: true });
        }
      } catch (error) {
        // The mounted directory is reviewed code's weather; the trusted
        // lease is already gone and the next acquisition's mirror heals the
        // name.
        // マウントされたディレクトリはレビュー対象コードの「天気」。信頼側のリースはすでに消えており、
        // 次の取得時のミラーがその名前を修復する。
        debugLogger.debug(`Failed to remove legacy lease twin ${twin}:`, error);
      }
    }
  } catch (error) {
    debugLogger.debug('Failed to clean up review worktree leases:', error);
  }
}
