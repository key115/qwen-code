/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// May this run continue the interrupted one, or must it start over?
//
// The ruling is pure: `fetch-pr --resume` gathers the probes (git, gh, file
// hashes, the resume marker) and this function only compares them. Every
// check fails toward a FRESH run — resuming on stale state would continue a
// review of code nobody is reviewing anymore, which is strictly worse than
// re-fetching. The checkpoint key is content (the diff's sha256, the head
// SHA), never a path or a timestamp: input that changed re-runs, by
// construction rather than by invalidation logic.
//
// Resume is a LOCAL convenience: a developer whose `qwen review` was
// interrupted re-runs it with `--resume`. The on-disk state was written by
// the trusted CLI and the developer — there is no adversarial attempt-1 code
// racing the same disk (CI does not resume; its trigger runs fresh), so the
// ruling asks only whether the state is genuinely UNCHANGED and resumable,
// not whether a report field was forged. Every check still fails toward a
// FRESH run: resuming stale state reviews code nobody is reviewing anymore.
// 中断したレビューを再開してよいか、新規実行すべきかを決める純粋な判定。
// fetch-pr --resume が Git、gh、ファイルハッシュ、再開マーカーを照会し、ここでは結果の比較だけを行う。
// どの検査も失敗時は新規実行とする。
// 古いコードのレビューを続けるより再取得する方がよい。
// チェックポイントを決めるのはパスや時刻ではなく差分の SHA-256 と先端の SHA なので、個別に無効化しなくても入力変更が再実行につながる。
// 再開は開発者のローカル利用向けで、CI はトリガーごとに新規実行する。
// ディスク上の状態を作ったのは信頼する CLI と開発者であり、前回のコードが同じディスクを争っている状況は想定しない。
// 状態が本当に変わらず再開できるかを判定する。

import { EFFORT_LEVELS } from '../parse-args.js';
import { DOCS_NAV_PROFILE } from './docs-nav-profile.js';
import { RESUME_MAX } from './run-ledger.js';

/** Why a resume was refused. Stable identifiers: the report carries one. */
// 再開を拒否した理由。
// 安定した識別子を 1 つレポートに記録する。
export type ResumeRefusal =
  | 'no-report' // no previous fetch report at the plan path（計画のパスに前回の取得レポートがない。）
  | 'pr-mismatch' // the report on disk is another PR's（ディスクのレポートが別の PR のもの。）
  | 'effort-mismatch' // an explicit --effort differs from the recorded run's（明示した --effort が記録済みの実行と異なる。）
  | 'model-mismatch' // the recorded run's identity is not the one running now（現在の実行の識別情報が記録済みのものと異なる。）
  | 'no-diff-hash' // the previous run predates diffSha256 (or captured no diff)（前回の実行が diffSha256 の導入前か、差分を取得していない。）
  | 'worktree-gone' // the interrupted attempt's worktree no longer exists（中断した試行のワークツリーが存在しない。）
  | 'worktree-sha-mismatch' // the worktree is not checked out at fetchedSha（ワークツリーで fetchedSha がチェックアウトされていない。）
  | 'worktree-dirty' // the worktree holds uncommitted changes（ワークツリーに未コミットの変更がある。）
  | 'diff-unreadable' // the captured diff is gone or cannot be read（取得した差分が失われたか読み取れない。）
  | 'diff-hash-mismatch' // the diff file changed since it was captured（差分ファイルが取得後に変更された。）
  | 'head-moved' // the PR head advanced — the once-per-review restart case（PR の先端が進んだ。レビューごとに一度だけ再開始する場合。）
  | 'profile-not-resumable' // a focused-profile run starts fresh by design（対象を絞ったプロファイルの実行は、仕様上、新規に開始する。）
  | 'resume-cap' // this review has already resumed RESUME_MAX times（このレビューはすでに RESUME_MAX 回再開している。）
  | 'worktree-untrusted'; // the tree's gitfile no longer resolves to its own admin entry（ツリーの gitfile が自身の管理領域を指さなくなった。）

export type ResumeAssessment =
  | { ok: true }
  | { ok: false; reason: ResumeRefusal };

/** What the previous fetch report claims. All fields as parsed, unvalidated. */
// 前回の取得レポートが示す値。
// 全フィールドは解析したままで未検証。
export interface PreviousReport {
  reviewProfile?: unknown;
  prNumber?: unknown;
  fetchedSha?: unknown;
  diffSha256?: unknown;
  effort?: unknown;
  reviewModelId?: unknown;
}

/** What the world looks like now, probed by the caller. */
// 呼び出し側が調べた現時点の状態。
export interface ResumeProbes {
  /** The PR number this invocation was asked to review. */
  // 今回レビューするよう指定された PR 番号。
  prNumber: string;
  /** `git -C <worktree> rev-parse HEAD`, or null when the worktree is gone. */
  // git -C <worktree> rev-parse HEAD の結果。
  // ワークツリーがなければ null。
  worktreeHeadSha: string | null;
  /**
   * `git status --porcelain` on the worktree reported no changes. A tree at
   * the right HEAD can still hold uncommitted edits — this pipeline's own
   * build/test agents mutate worktrees by design, and a death between an
   * apply and its revert leaves exactly that. Resuming there would review
   * code that is not in the PR. Null when the probe could not run, treated
   * as dirty.
   */
  // ワークツリーで git status --porcelain が変更なしを報告したか。
  // HEAD が正しくても未コミットの変更は残りうる。
  // この処理のビルド・テスト担当者はワークツリーを編集するため、適用後、取り消す前に停止するとまさにこの状態になる。
  // そのまま再開すれば PR にないコードをレビューする。
  // 照会できなければ null とし、変更ありとして扱う。
  worktreeClean: boolean | null;
  /** sha256 of the diff file's bytes on disk, or null when unreadable. */
  // ディスク上の差分ファイルのバイト列に対する SHA-256。
  // 読めなければ null。
  diffSha256OnDisk: string | null;
  /** The PR's live head OID from the forge, or null when unavailable. */
  // ホスティングサービスにある PR の現在の先端 OID。
  // 取得不能なら null。
  liveHeadSha: string | null;
  /** How many times this review has already resumed. */
  // このレビューをこれまでに再開した回数。
  resumeCount: number;
  /**
   * The --effort this invocation was called with, or null. An EXPLICIT
   * effort different from the recorded run's is a request for different
   * work, not a continuation; absent effort keeps the recorded level.
   */
  // 今回指定された --effort。
  // 指定なしは null。
  // 明示した値が前回と異なるなら、依頼された作業自体が異なるため再開扱いにしない。
  // 指定しなければ前回のレベルを引き継ぐ。
  requestedEffort: string | null;
  /**
   * The identity running THIS invocation (`roundModelIdFrom`), `''` when the
   * runtime published none. A continuation republishes the interrupted
   * attempt's report and cache candidate verbatim, both stamped with ITS
   * identity — so under another identity Step 8 would promote an anchor
   * naming a model that never finished the review.
   */
  // 今回の実行の識別情報（roundModelIdFrom）。
  // 実行環境が公開しなければ空文字列。
  // 再開時には中断した試行の識別情報が付いたレポートとキャッシュ候補をそのまま再公開するため、別の識別情報で再開すると、ステップ 8 が実際にはレビューを完了していないモデルの名前を持つ起点を採用してしまう。
  runningModelId: string;
}

/**
 * The ruling. Checks are ordered from "there is nothing to resume" through
 * "the state is not the state that was left" to "resuming is not allowed
 * again" — so the reported reason names the FIRST fact that broke the chain.
 */
// 再開の判定。
// 「再開対象がない」「前回残した状態と異なる」「これ以上の再開を許可しない」の順で調べ、条件が最初に崩れた箇所を理由として返す。
export function assessResume(
  prev: PreviousReport | null,
  probes: ResumeProbes,
): ResumeAssessment {
  if (
    prev === null ||
    typeof prev.fetchedSha !== 'string' ||
    prev.fetchedSha === ''
  ) {
    return { ok: false, reason: 'no-report' };
  }
  if (prev.prNumber !== probes.prNumber) {
    return { ok: false, reason: 'pr-mismatch' };
  }
  // A plan with no recorded effort ran the default (high) roster; an
  // explicit effort that differs is a request for different work, not a
  // continuation. (An invalid recorded level simply selects the default,
  // like an absent one — locally there is no forger to distinguish.)
  // effort の記録がない計画は既定（high）の担当者構成で実行された。
  // 異なる値を明示することは、新しい作業の依頼に当たる。
  // ローカルでは偽造を想定せず、無効な記録値も未指定と同じく既定値を選ぶ。
  if (
    probes.requestedEffort !== null &&
    probes.requestedEffort !==
      (typeof prev.effort === 'string' &&
      prev.effort !== '' &&
      EFFORT_LEVELS.has(prev.effort)
        ? prev.effort
        : 'high')
  ) {
    return { ok: false, reason: 'effort-mismatch' };
  }
  // A pre-diffSha256 report (or a run that captured no diff) has no content
  // identity to verify against; a resume that cannot prove its input is
  // unchanged does not happen.
  // diffSha256 導入前のレポートや差分を取得しなかった実行には、照合できる内容の識別情報がない。
  // 入力が変わっていないことを確かめられないため再開しない。
  if (typeof prev.diffSha256 !== 'string' || prev.diffSha256 === '') {
    return { ok: false, reason: 'no-diff-hash' };
  }
  if (probes.worktreeHeadSha === null) {
    return { ok: false, reason: 'worktree-gone' };
  }
  if (probes.worktreeHeadSha !== prev.fetchedSha) {
    return { ok: false, reason: 'worktree-sha-mismatch' };
  }
  if (probes.worktreeClean !== true) {
    return { ok: false, reason: 'worktree-dirty' };
  }
  // Absent local state and changed input are different facts: one says this
  // run lost its own capture, the other says what it captured is no longer
  // what it captured.
  // ローカルの状態が失われた場合と、入力が変わった場合を区別する。
  // 前者は実行自身の取得結果がないこと、後者は取得結果が当時の内容と違うことを意味する。
  if (probes.diffSha256OnDisk === null) {
    return { ok: false, reason: 'diff-unreadable' };
  }
  if (probes.diffSha256OnDisk !== prev.diffSha256) {
    return { ok: false, reason: 'diff-hash-mismatch' };
  }
  // An unreachable forge is NOT a head-moved: it is indistinguishable from
  // "unchanged", and the worktree/diff checks above already pin the content.
  // presubmit's headDrift re-checks against the live head before anything is
  // posted, so failing open here costs nothing that gate does not catch.
  // ホスティングサービスに到達できないだけで先端が移動したとはいえず、変更なしとも区別できない。
  // ワークツリーと差分の確認ですでに内容は特定されている。
  // さらに投稿前に presubmit の headDrift が現時点の先端と再照合するので、ここで続行してもその検査で見落とすことはない。
  if (probes.liveHeadSha !== null && probes.liveHeadSha !== prev.fetchedSha) {
    return { ok: false, reason: 'head-moved' };
  }
  // Below head-moved on purpose: a moved head must report (and be charged)
  // as a head-moved restart even on a profiled run — masking it as
  // profile-not-resumable would bypass the restart accounting.
  // 意図的に head-moved の後で判定する。
  // プロファイル指定があっても先端が移動したなら、その理由で報告して再開始として計上する。
  // profile-not-resumable が先に返ると計上が漏れる。
  if (prev.reviewProfile === DOCS_NAV_PROFILE) {
    return { ok: false, reason: 'profile-not-resumable' };
  }
  // The same-model contract the anchor rests on, applied to the continuation
  // that would inherit it (R26-1). Below head-moved for the reason the
  // profile check is: a moved head must still be charged as a restart.
  //
  // Plain equality, NOT `certifierMatchesRound`: both-empty resumes. That
  // helper answers "may this anchor be HONOURED", where an unknown certifier
  // must fail; the question here is "would the continuation republish a
  // certificate naming someone else", and a run with no identity recorded
  // none — `fetch-pr` omits `reviewModelId` and withholds the candidate —
  // so refusing it would only disable `--resume` on such a runtime.
  // 起点の前提である「同じモデル」という条件を、それを引き継ぐ再開にも適用する（R26-1）。
  // プロファイルと同じ理由で先端移動の後に判定し、再開始の計上を保つ。
  // ここで使うのは単純な等値比較で、両側が空の場合も再開する。
  // certifierMatchesRound は起点の採用可否を決めるので、認定者不明なら拒否する。
  // 一方ここで問うのは、他者の名前を持つ証明を再公開することになるかどうか。
  // 識別情報がなかった場合、fetch-pr は reviewModelId を省き、候補も保留したために証明がない。
  // 拒否してもその環境で --resume を使えなくするだけである。
  const recorded =
    typeof prev.reviewModelId === 'string' ? prev.reviewModelId.trim() : '';
  if (recorded !== probes.runningModelId) {
    return { ok: false, reason: 'model-mismatch' };
  }
  if (probes.resumeCount >= RESUME_MAX) {
    return { ok: false, reason: 'resume-cap' };
  }
  return { ok: true };
}
