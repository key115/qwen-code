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
//
// 【補足】このファイルの役割: PR の head と base ブランチの共通祖先（merge-base）を求め、
// レビュー差分の「左側」とする SHA を決める。呼び出し元は ../fetch-pr.ts（resolveMergeBase(...) を
// gitProbe 付きで呼ぶ）。Git 操作は GitProbe インターフェースとして注入（依存性注入、Java の
// インターフェース + DI と同じ考え方）されるので、merge-base.test.ts では偽の Git で検証できる。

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
 *
 * 日本語
 * PR の head とその base ブランチの共通祖先（merge-base）を求める。
 *
 * CI のチェックアウトにはローカルの base ブランチが無いため、リモート追跡 ref を優先する。
 * ローカル ref は、それを持っているがオフラインの開発者向けのフォールバック。null はどちらも
 * 解決できなかったことを意味し、呼び出し側はレビュー全体を失敗させず、差分なしのレポートへ劣化させる。
 *
 * 追跡 ref の候補は完全修飾（`refs/remotes/…`）で指定する。Git は修飾なしの `origin/<name>` を
 * `refs/remotes` より先に `refs/tags` と `refs/heads` で解決するので、`origin/<baseRefName>` という
 * 名前そのもののタグやブランチ（プッシュ可能で、サーバー側が制御でき、通常の clone で自動的に付いてくる ref 名）
 * があると、フェッチしたばかりの追跡 ref を覆い隠し、気付かないうちに base がずれてしまう。
 *
 * 【補足】処理の流れ:
 * 1. git.fetch() で base ブランチを更新する（失敗しても続行し、baseFetchFailed=true を返す）。
 * 2. 候補 `refs/remotes/<remote>/<base>` → `<base>` の順に、存在する ref で merge-base を試す。
 * 3. 最初に得られた SHA を返す。どれも駄目なら sha=null。
 * git.mergeBase() が例外を投げた場合はここでは捕まえず、呼び出し元（fetch-pr.ts）が GitUnavailable として扱う。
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
