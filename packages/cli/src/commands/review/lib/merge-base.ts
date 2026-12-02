/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolving the left side of the review diff. Extracted from `fetch-pr` and
// given an injected git surface, because getting this wrong is invisible: a
// stale base ref produces a structurally complete report describing the wrong
// diff, and the review then examines code nobody changed.
// レビュー差分の左側を決定する。
// 古いベース ref を選んでも表面的に完全なレポートができ、誰も変更していないコードをレビューしてしまう。
// この問題を検証できるよう、fetch-pr から切り出し、Git の操作を外部から渡す。

/** The three git operations resolving a merge-base needs. */
// 共通祖先の特定に必要な 3 つの Git 操作。
export interface GitProbe {
  /** Update the remote-tracking ref. False when the fetch failed. */
  // リモート追跡 ref を更新する。
  // フェッチに失敗した場合は false。
  fetch(remote: string, ref: string): boolean;
  /** Does this ref resolve locally? */
  // この ref をローカルで解決できるか。
  refExists(ref: string): boolean;
  /**
   * Merge-base of two refs, or null when there is none. An implementation
   * may THROW when the git surface cannot answer — distinct from answering
   * "none" — and the throw propagates to the caller.
   */
  // 2 つの ref の共通祖先。
  // 存在しなければ null。
  // Git が答えを返せない場合は「存在しない」と区別するため、実装が例外を送出してよい。
  // その例外は呼び出し側に伝播する。
  mergeBase(a: string, b: string): string | null;
}

export interface MergeBaseResult {
  /** The diff's left side. Null when no candidate ref resolved. */
  // 差分の左側。
  // どの候補 ref も解決できなければ null。
  sha: string | null;
  /**
   * True when the base branch could not be fetched.
   *
   * Not fatal — a local tracking ref may still exist — but it may be stale. If
   * the base branch was force-pushed, `merge-base` resolves against the old tip
   * and the review silently examines the wrong diff. The caller says so.
   */
  // ベースブランチをフェッチできなければ true。
  // ローカルに追跡 ref が残っている場合があるので処理は続くが、その ref は古いかもしれない。
  // ベースが強制プッシュされていると merge-base が古い先端を使い、違う差分を気付かないままレビューするため、呼び出し側がその可能性を伝える。
  baseFetchFailed: boolean;
}

/**
 * Resolve the merge-base of a PR head and its base branch.
 *
 * The remote-tracking ref is preferred because a CI checkout has no local
 * base branch; the local ref is the fallback for a developer who has one
 * but is offline. Null means neither resolved, and the caller degrades to
 * a diff-less report rather than failing the whole review.
 *
 * The tracking-ref candidate is FULLY QUALIFIED (`refs/remotes/…`): git
 * resolves an unqualified `origin/<name>` in `refs/tags` and `refs/heads`
 * BEFORE `refs/remotes`, so a tag or branch literally named
 * `origin/<baseRefName>` — a pushable, SERVER-CONTROLLED refname a plain
 * clone auto-carries — would shadow the just-fetched tracking ref and
 * silently move the base.
 */
export function resolveMergeBase(
  remote: string,
  baseRefName: string,
  headRef: string,
  git: GitProbe,
): MergeBaseResult {
  const baseFetchFailed = !git.fetch(remote, baseRefName);
  for (const candidate of [
    `refs/remotes/${remote}/${baseRefName}`,
    baseRefName,
  ]) {
    if (!git.refExists(candidate)) continue;
    const mb = git.mergeBase(candidate, headRef);
    if (mb) return { sha: mb, baseFetchFailed };
  }
  return { sha: null, baseFetchFailed };
}
