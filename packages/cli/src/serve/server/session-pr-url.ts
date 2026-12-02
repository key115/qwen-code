/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Identity of a PR url as `host/owner/repo` plus number, tolerant of the
 * spellings the bind path accepts (`www.`, `http:`, a `/files` suffix,
 * case). Wider than `canonicalSessionPrUrl` on purpose: same-PR identity
 * everywhere else (re-binds, the sidecar's write gate, the session-list
 * merge) keeps the canonical rule. Shared by the PR refresh sweep and the
 * PR-state watch observation so both normalise a binding URL identically.
 *
 * 日本語
 * PR の URL を「`host/owner/repo` + PR 番号」という同一性キーに変換する。
 * バインド処理が受け付ける表記ゆれ（`www.` の有無、`http:`、末尾の `/files`、
 * 大文字小文字）を許容する。`canonicalSessionPrUrl` より意図的に緩い判定であり、
 * それ以外の箇所（再バインド、サイドカーの書き込みゲート、セッション一覧のマージ）
 * での同一 PR 判定は従来どおり正規化ルール（canonical）を使う。PR リフレッシュの
 * 定期巡回（sweep）と PR 状態ウォッチの観測処理の両方から共有され、バインド URL を
 * 同じ方法で正規化できるようにしている。
 *
 * 【補足】戻り値は `{ repo, number }` か `undefined`（URL として解析できない、または
 * `/owner/repo/pull/N` 形式でない場合）。呼び出し元は session-pr-refresh.ts、
 * pr-watch-observation.ts、pr-watch-store.ts など。
 * 例: `https://www.GitHub.com/Foo/Bar/pull/12/files` → `{ repo: 'github.com/foo/bar', number: 12 }`
 */
export function pullRequestKey(
  url: string,
): { repo: string; number: number } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // GitHub also serves `/pull/N.diff` and `/pull/N.patch`.
  // GitHub は `/pull/N.diff` や `/pull/N.patch` という URL も提供しているため、それらも受け付ける。
  // 【補足】正規表現の末尾 `(?:\/|\.diff$|\.patch$|$)` により、`/pull/N` の直後が
  // 「スラッシュ（`/files` 等が続く）」「.diff」「.patch」「文字列末尾」のいずれかの場合のみ一致する。
  const match =
    /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/.exec(
      parsed.pathname,
    );
  if (!match) return undefined;
  const host = parsed.hostname.replace(/^www\./, '');
  return {
    repo: `${host}/${match[1]}/${match[2]}`.toLowerCase(),
    number: Number(match[3]),
  };
}

// 【補足】2 つの PR URL が同じ PR（同一ホスト・owner・repo・番号）を指すかを判定する。
// どちらかが PR URL として解析できなければ false。
export function samePullRequest(left: string, right: string): boolean {
  const a = pullRequestKey(left);
  const b = pullRequestKey(right);
  return (
    a !== undefined &&
    b !== undefined &&
    a.repo === b.repo &&
    a.number === b.number
  );
}
