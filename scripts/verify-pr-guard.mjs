#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The pre-publish guard for a local `/verify-pr` round.
 *
 * The skill asks the round to snapshot every review, review comment and issue
 * comment at the start, re-fetch immediately before posting, and abort on
 * anything new or edited. Hand-run, that rule fails open: a re-fetch that errors
 * returns no items, "is anything new?" answers "no", and the guard reads clean.
 * A round measured exactly that — 324 review comments at the start, 0 on the
 * re-fetch, because the call failed rather than the PR going quiet.
 *
 * So this script owns both halves. A failed fetch is fatal and writes no
 * snapshot, and a comparison treats a missing or short list as dirty. Neither
 * path can produce a clean verdict from an unanswered question.
 *
 * 日本語
 * ローカルの `/verify-pr` ラウンドにおける「投稿前ガード（pre-publish guard）」。
 *
 * スキルはラウンドに対し、開始時に全レビュー・レビューコメント・Issue コメントの
 * スナップショットを取り、投稿直前に再取得し、新規または編集されたものがあれば
 * 中止するよう求めている。これを手作業で行うと「フェイルオープン」になる:
 * 再取得がエラーになると項目 0 件が返り、「新しいものはあるか？」に「ない」と
 * 答えてしまい、ガードがクリーンと判定する。実際にあるラウンドでは、開始時に
 * レビューコメント 324 件、再取得時に 0 件だった。PR が静かになったのではなく
 * 呼び出しが失敗していたのである。
 *
 * そこでこのスクリプトが両方（取得と比較）を担う。取得の失敗は致命的エラーとし
 * スナップショットを書かない。比較では、欠けたリストや短くなったリストを
 * dirty（変化あり）として扱う。どちらの経路でも、答えの得られなかった問いから
 * クリーン判定が出ることはない（フェイルクローズ、fail-closed）。
 *
 * 【補足】このファイルの役割: `/verify-pr` スキル（.qwen/skills/verify-pr/SKILL.md）が
 * PR にレビュー結果を投稿する前に「検証中に PR 側で新しい議論や push がなかったか」を
 * 確かめるための CLI。使い方は 2 モード:
 *   1. --snapshot: gh CLI で PR の head/state と 3 種のコメント一覧を取得し JSON に保存
 *      （fetchSnapshot()）。ラウンド開始時と投稿直前の 2 回実行する。
 *   2. --compare: 2 つのスナップショットを比較（compareSnapshots()）し、
 *      --out 指定時は判定記録（verdict）を書く（buildGuardVerdict()）。
 * その verdict ファイルと sha256 を verify-pr-check.mjs の --require-guard が検証してから投稿する。
 * テストは scripts/tests/verify-pr-guard.test.js。
 *
 * 使い方（上記 Usage）:
 *   --snapshot <file>: 取得結果の保存先。--no-clobber で既存ファイルを上書きしない。
 *   --compare --start <開始時> --now <現在> [--out <判定ファイル>]
 *
 * 終了コード: 0 = クリーン/書き込み成功、1 = dirty または取得失敗、2 = 使い方の誤り。
 *
 * Usage:
 *   node verify-pr-guard.mjs --pr <n> --repo <owner>/<repo> --snapshot <file> [--no-clobber]
 *   node verify-pr-guard.mjs --compare --start <file> --now <file> [--out <verdict-file>]
 *
 * Exit codes: 0 clean / snapshot written, 1 dirty or fetch failed, 2 usage.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';
import { GUARD_VERDICT_SCHEMA } from './verify-pr-check.mjs';

export { GUARD_VERDICT_SCHEMA };

// 【補足】判定記録のスキーマ名は verify-pr-check.mjs 側で定義し、ここでは import して再 export する。
// 書く側（このファイル）と検証する側（check）で同じ定数を共有し、ずれを防ぐため。

// Checked against live GitHub PRs (#18549, #18494, #18522, #17372 with 117
// reviews): closing GraphQL probe run after all REST paginated/since fetches
// finish. Single request for PRs with <= 100 formal reviews; paginates backward
// via `before` cursor when > 100 reviews exist so every formal review (1..N)
// is checked alongside head, PR state, top-level comment count/latest created
// comment, and most-recently-updated top-level comment.
//
// 日本語
// 実際の GitHub PR（#18549, #18494, #18522, レビュー 117 件の #17372）で確認済み:
// REST のページング取得・since 取得がすべて終わった後に実行する締めの GraphQL
// プローブ。正式レビューが 100 件以下なら 1 リクエスト、100 件超なら `before`
// カーソルで後ろ向きにページングし、すべての正式レビュー（1..N）を、head、PR の
// 状態、トップレベルコメントの件数と最新作成コメント、最も最近更新された
// トップレベルコメントと合わせて確認する。
// 【補足】`latestEditedComment: comments(...)` は GraphQL のエイリアスで、同じ
// comments フィールドを「作成順の最後 1 件」と「更新日時順の先頭 1 件」の 2 通りで取る。
export const GUARD_CONFIRM_QUERY =
  'query($owner: String!, $name: String!, $number: Int!, $before: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid state reviews(last: 100, before: $before) { totalCount pageInfo { hasPreviousPage startCursor } nodes { databaseId state submittedAt body } } comments(last: 1) { totalCount nodes { databaseId updatedAt } } latestEditedComment: comments(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { databaseId updatedAt body } } } } }';

// 【補足】ISO 8601 の UTC 時刻（例: 2026-01-02T03:04:05.123Z）と `owner/repo` 形式の検証用。
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REPO_SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

// 【補足】形式だけでなく、Date で解釈し直して同じ日時になるかも確かめる
// （2026-02-30 のような存在しない日付を弾く）。
function isIsoUtcTimestamp(value) {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) return false;
  const ms = Date.parse(value);
  return (
    Number.isFinite(ms) &&
    new Date(ms).toISOString().startsWith(value.slice(0, 19))
  );
}

/**
 * The three lists the guard covers; `--paginate` or only the first 30 arrive.
 * The third column says whether the list's items carry a review state, which
 * only reviews do and which a dismissal changes on its own.
 *
 * 日本語
 * ガードが対象とする 3 つのリスト。`--paginate` を付けないと最初の 30 件しか来ない。
 * 3 列目は、そのリストの項目がレビュー状態（state）を持つかどうか。state を持つのは
 * レビューだけで、レビューの却下（dismissal）は他を変えずに state だけを変える。
 *
 * 【補足】各要素は [キー名, PR 番号から REST パスを作る関数, state を持つか] のタプル。
 * reviews = 正式レビュー、reviewComments = 差分行へのインラインコメント、
 * issueComments = PR の会話タブのトップレベルコメント。`{repo}` は後で置換される。
 */
const LISTS = [
  ['reviews', (pr) => `repos/{repo}/pulls/${pr}/reviews`, true],
  ['reviewComments', (pr) => `repos/{repo}/pulls/${pr}/comments`, false],
  ['issueComments', (pr) => `repos/{repo}/issues/${pr}/comments`, false],
];

// 【補足】--help の表示文（テンプレートリテラル）。要点:
//   - --snapshot は取得の途中で変化がないかを多重に確認し、すべて成功した時だけ書く。
//     失敗時は古いスナップショット（通常ファイルのみ）を削除し、再試行が古い結果を
//     新しいものと誤認しないようにする。シンボリックリンク等には触れない。
//   - --no-clobber は O_EXCL で排他的に新規作成し、並行ラウンドの上書きを防ぐ。
//   - --compare はフェイルクローズ。短いリストは「取得失敗」とみなす。
//   - --out は clean/dirty どちらでも判定記録を書き、古い clean 記録が残らないようにする。
const HELP = `Usage:
  node scripts/verify-pr-guard.mjs --pr <n> --repo <owner>/<repo> --snapshot <file> [--no-clobber]
  node scripts/verify-pr-guard.mjs --compare --start <file> --now <file> [--out <verdict-file>]

--snapshot fetches the head and PR state, paginates all three comment lists,
re-checks the earlier review/review-comment lists plus incremental ?since=
probes for inline review comments and top-level comments (catching edits to
already-read pages and same-second updatedAt ties), then runs a closing GraphQL
probe (paginating backward when > 100 formal reviews exist) to confirm head,
PR state, every formal review (state, submittedAt, and body), top-level comment
count/latest created comment, and most-recently-updated top-level comment all
remained unchanged. It writes the file only when every call succeeded with
valid JSON objects/arrays and the opening and closing reads match. A failed
fetch or failed write exits 1 and leaves no stale regular snapshot behind
(removing any stale regular snapshot already at that path while refusing to
touch symlinks, hardlinks, or non-regular files), so a retry after a failed
refresh cannot be mistaken for a fresh snapshot.

With --no-clobber (for round-start snapshots in a per-round host directory),
--snapshot creates the file exclusively (O_EXCL) and exits 1 without touching
or deleting an existing file, preventing concurrent rounds from overwriting
each other's start snapshot.

--compare is fail-closed: a malformed snapshot, a moved head, a changed state, a
new or edited item, a vanished item, or a list shorter than the start snapshot
all report dirty. A short list is a failed fetch, not a quiet PR. Edits are read
from the body and the review state as well as the timestamp, because neither
editing nor dismissing a review moves a timestamp. Passing the same file (or an
alias to it) as both sides is a usage error, not a clean round.

With --out <verdict-file>, --compare writes a structured ${GUARD_VERDICT_SCHEMA}
record (both on clean and on dirty, so a stale clean record at the same path
cannot survive a dirty re-check; a write failure also invalidates any stale
regular verdict at that path). On a clean round it prints \`guard-sha256\` so
verify-pr-check.mjs --require-guard --guard <file> --guard-sha256 <digest> can
bind the verdict before posting.

Exit codes: 0 clean / written, 1 dirty or fetch failed, 2 usage.
`;

/**
 * Reviews carry `submitted_at`, not `updated_at`, so reading one field name
 * across all three lists leaves one of them comparing `undefined` with
 * `undefined`. Neither stamp moves when a review body is edited, or when a
 * review is dismissed — measured against this repo's API — so the body and the
 * review state travel with the stamp and are compared too. These are the
 * fields that change what a reviewer said or decided; reaction counts and
 * other metadata are deliberately left out, so a thumbs-up is not a dirty
 * round.
 *
 * 日本語
 * レビューは `updated_at` ではなく `submitted_at` を持つので、3 つのリストで 1 つの
 * フィールド名だけを読むと、どれか 1 つが `undefined` 同士を比較することになる。
 * レビュー本文を編集しても、レビューを却下しても、どちらのタイムスタンプも
 * 動かない（このリポジトリの API で実測）。そのため本文とレビュー状態もタイム
 * スタンプと一緒に持ち歩いて比較する。これらはレビュアーが「何を言ったか・何を
 * 決めたか」を変えるフィールドである。リアクション数などのメタデータは意図的に
 * 除外しており、👍 が付いただけでは dirty にならない。
 *
 * 【補足】`?.` はオプショナルチェーン（null/undefined なら例外にせず undefined を返す）、
 * `??` は左辺が null/undefined の時だけ右辺を使う演算子（Java の Optional.orElse に近い）。
 */
function stampOf(item) {
  return item?.updated_at ?? item?.submitted_at ?? null;
}

// 【補足】GitHub API の生の項目を比較用の最小形 { id, stamp, body, state? } に変換する。
// `...(cond ? {...} : {})` は条件付きでプロパティを足すスプレッド構文の定石。
function normalize(items, carriesState) {
  return items.map((item) => ({
    id: item.id,
    stamp: stampOf(item),
    body: item.body,
    ...(carriesState ? { state: item.state } : {}),
  }));
}

/**
 * Fetches every list. `run` is injected so tests can drive the failure paths
 * without a network; it returns a spawnSync-shaped result.
 *
 * 日本語
 * すべてのリストを取得する。`run` は注入（DI）されるので、テストはネットワーク
 * なしで失敗経路を再現できる。`run` は spawnSync と同じ形の結果
 * （{ status, stdout, stderr }）を返す。
 *
 * 【補足】処理の流れ:
 *   0. `gh pr view` で headRefOid（head コミット）と state を取り、3 リストを --paginate で取得
 *   1. reviews / reviewComments を再取得し、最初の結果と一致するか確認
 *   2. reviewComments / issueComments に `?since=` の差分プローブを投げ、取得中の編集を検出
 *   3. 締めの GraphQL プローブで head・state・全レビュー・最新コメントが不変か確認
 * どこかで errors が 1 件でも出たら { ok: false, errors, snapshot: null } を返す。
 * 「取得中に PR が動いた」場合も失敗扱いにし、呼び出し元に再取得を促す。
 * 呼び出し元は main()（--snapshot モード）。
 */
export function fetchSnapshot({ pr, repo, run, now = () => new Date() }) {
  const errors = [];
  // 【補足】gh を 1 回実行し、終了コード非 0 や JSON でない応答を errors に記録する
  // ヘルパー。戻り値の ok で成否を判定する（例外は投げず、エラーを集約する方針）。
  const call = (args, label) => {
    const result = run(args);
    if (result.status !== 0) {
      errors.push(
        `${label}: gh exited ${result.status ?? 'null'}${result.stderr ? ` — ${result.stderr.trim().split('\n')[0]}` : ''}`,
      );
      return { ok: false, value: null };
    }
    try {
      return { ok: true, value: JSON.parse(result.stdout) };
    } catch {
      errors.push(`${label}: response was not JSON`);
      return { ok: false, value: null };
    }
  };

  const isPlainObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const describeType = (value) =>
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

  // 【補足】スナップショットの取得時刻。比較時に「now が start より古くないか」の検証に使う。
  const capturedAt = now().toISOString();
  const metaRes = call(
    ['pr', 'view', String(pr), '--repo', repo, '--json', 'headRefOid,state'],
    'pr view',
  );
  if (metaRes.ok && !isPlainObject(metaRes.value)) {
    errors.push(
      `pr view: expected an object, got ${describeType(metaRes.value)}`,
    );
  }
  const metaObj =
    metaRes.ok && isPlainObject(metaRes.value) ? metaRes.value : null;
  const snapshot = {
    pr,
    repo,
    headRefOid: metaObj?.headRefOid ?? null,
    state: metaObj?.state ?? null,
    capturedAt,
  };

  // 【補足】リストを id 順に並べて JSON 文字列化し、順序に依存しない比較キーにする。
  const canonicalListKey = (list) =>
    JSON.stringify([...list].sort((a, b) => (a.id ?? 0) - (b.id ?? 0)));

  for (const [key, path, carriesState] of LISTS) {
    // `--paginate` merges array pages into one JSON array (verified on gh
    // 2.103.0: 17 comments over 4 pages parsed as a single array). `--slurp`
    // would instead nest one array per page and break the normalize below.
    //
    // 日本語
    // `--paginate` は配列のページを 1 つの JSON 配列にまとめる（gh 2.103.0 で確認:
    // 4 ページにわたる 17 件のコメントが 1 つの配列として解釈された）。
    // `--slurp` を付けるとページごとに配列が入れ子になり、下の normalize が壊れる。
    const itemsRes = call(
      ['api', '--paginate', path(pr).replace('{repo}', repo)],
      key,
    );
    if (!itemsRes.ok) continue;
    if (!Array.isArray(itemsRes.value)) {
      errors.push(
        `${key}: expected an array, got ${describeType(itemsRes.value)}`,
      );
      continue;
    }
    if (!itemsRes.value.every(isPlainObject)) {
      errors.push(`${key}: expected an array of objects`);
      continue;
    }
    snapshot[key] = normalize(itemsRes.value, carriesState);
  }

  if (errors.length > 0) return { ok: false, errors, snapshot: null };
  if (!isSnapshot(snapshot)) {
    return {
      ok: false,
      errors: [
        'fetched snapshot failed validation: a head OID, a state, or an id, body or review state in one of the lists is missing or malformed',
      ],
      snapshot: null,
    };
  }

  // 1. Re-check earlier paginated lists (`reviews` and `reviewComments`).
  // 1. 先に取得したページング対象リスト（`reviews` と `reviewComments`）を再確認する。
  // 【補足】`LISTS.slice(0, -1)` は最後の issueComments を除く 2 つ。最初の取得と
  // 再取得の内容が違えば、取得中に変化があったので失敗とする。
  for (const [key, path, carriesState] of LISTS.slice(0, -1)) {
    const confirmListRes = call(
      ['api', '--paginate', path(pr).replace('{repo}', repo)],
      `${key} (confirm)`,
    );
    if (!confirmListRes.ok) continue;
    if (!Array.isArray(confirmListRes.value)) {
      errors.push(
        `${key} (confirm): expected an array, got ${describeType(confirmListRes.value)}`,
      );
      continue;
    }
    if (!confirmListRes.value.every(isPlainObject)) {
      errors.push(`${key} (confirm): expected an array of objects`);
      continue;
    }
    const confirmed = normalize(confirmListRes.value, carriesState);
    if (canonicalListKey(confirmed) !== canonicalListKey(snapshot[key])) {
      errors.push(
        `${key} changed during snapshot fetch; re-fetch before comparing`,
      );
    }
  }

  // 2. Incremental `?since=` probes for inline review comments and top-level
  // comments: catches edits to already-read pages during multi-page REST
  // pagination (e.g., 169 reviewComments) and same-second updatedAt ties on
  // top-level comments where GraphQL `first: 1` may return the unedited peer.
  //
  // 日本語
  // 2. インラインレビューコメントとトップレベルコメントに対する増分 `?since=` プローブ。
  // 複数ページにわたる REST ページング中（例: reviewComments 169 件）に、既に読んだ
  // ページが編集されたケースと、トップレベルコメントで updatedAt が同じ秒に重なり
  // GraphQL の `first: 1` が未編集の方を返しうるケースを捕まえる。
  //
  // 【補足】手順: 各リストで最大の stamp（最新更新時刻）を求め、`?since=<その時刻>`
  // で「その時刻以降に更新された項目」を取得する。
  //   - 返ってきた項目がスナップショットに無い/時刻や本文が違う → 変化あり
  //   - スナップショット側で since 以降の項目なのに返ってこなかった → 変化あり
  // 改行コードは CRLF と LF の差で誤検出しないよう正規化して比較する。
  const normalizeNewlines = (text) => text.replace(/\r\n/g, '\n');
  const maxStampOf = (list) => {
    let maxMs = -Infinity;
    let maxStamp = null;
    for (const item of list) {
      if (item.stamp === null) continue;
      const ms = Date.parse(item.stamp);
      if (Number.isFinite(ms) && ms > maxMs) {
        maxMs = ms;
        maxStamp = item.stamp;
      }
    }
    return { maxStamp, maxMs: Number.isFinite(maxMs) ? maxMs : null };
  };
  // 【補足】リストが空（または時刻なし）の場合は since=1970 で全件を問い合わせる。
  const EPOCH_SINCE_ISO = '1970-01-01T00:00:00Z';

  if (errors.length === 0) {
    for (const [key, path] of LISTS.slice(1)) {
      const list = snapshot[key];
      const { maxStamp } = maxStampOf(list);
      const sinceIso = maxStamp ?? EPOCH_SINCE_ISO;
      const sinceMs = Date.parse(sinceIso);
      const url = `${path(pr).replace('{repo}', repo)}?since=${encodeURIComponent(sinceIso)}`;
      const deltaRes = call(['api', '--paginate', url], `${key} (since)`);
      if (!deltaRes.ok) continue;
      if (!Array.isArray(deltaRes.value)) {
        errors.push(
          `${key} (since): expected an array, got ${describeType(deltaRes.value)}`,
        );
        continue;
      }
      if (!deltaRes.value.every(isPlainObject)) {
        errors.push(`${key} (since): expected an array of objects`);
        continue;
      }
      const deltaItems = normalize(deltaRes.value, false);
      const byId = new Map(list.map((item) => [item.id, item]));
      const seenIds = new Set();
      let changed = false;
      for (const item of deltaItems) {
        if (typeof item.body !== 'string' || !Number.isInteger(item.id)) {
          changed = true;
          break;
        }
        seenIds.add(item.id);
        const matched = byId.get(item.id);
        if (
          !matched ||
          item.stamp !== matched.stamp ||
          normalizeNewlines(item.body) !== normalizeNewlines(matched.body)
        ) {
          changed = true;
          break;
        }
      }
      if (!changed && maxStamp !== null) {
        for (const existing of list) {
          if (existing.stamp === null) continue;
          const ms = Date.parse(existing.stamp);
          if (
            Number.isFinite(ms) &&
            ms >= sinceMs &&
            !seenIds.has(existing.id)
          ) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        errors.push(
          `${key} changed during snapshot fetch; re-fetch before comparing`,
        );
      }
    }
  }

  // 3. Closing GraphQL probe after all REST fetches finish. Single request for
  // <= 100 formal reviews; paginates backward via `before` cursor when > 100
  // formal reviews exist so every review (1..N) is verified alongside head,
  // PR state, and top-level comment markers.
  //
  // 日本語
  // 3. REST の取得がすべて終わった後の締めの GraphQL プローブ。正式レビューが
  // 100 件以下なら 1 リクエスト、100 件超なら `before` カーソルで後ろ向きに
  // ページングし、すべてのレビュー（1..N）を head、PR 状態、トップレベル
  // コメントの目印と合わせて検証する。
  // 【補足】maxReviewPages は想定ページ数＋余裕 2。カーソルの重複（seenCursors）や
  // ページ数超過を検出して無限ループを防ぐ。
  if (errors.length === 0) {
    const [owner, name] = repo.split('/');
    const reviewsById = new Map(
      snapshot.reviews.map((item) => [item.id, item]),
    );
    const seenReviewIds = new Set();
    const seenCursors = new Set();
    let beforeCursor = null;
    const maxReviewPages = Math.ceil(snapshot.reviews.length / 100) + 2;

    const latestById = (list) =>
      list.length === 0
        ? null
        : list.reduce((max, item) => (item.id > max.id ? item : max));

    // 【補足】GraphQL の connection（{ totalCount, nodes }）を検証するヘルパー。
    // 件数がスナップショットと一致し、最新（id 最大）の 1 件が extraFields の条件でも
    // 一致することを確認する。ここでは issueComments の最新作成コメントに使う。
    const checkConnection = (conn, list, label, extraFields) => {
      if (
        !isPlainObject(conn) ||
        !Number.isInteger(conn.totalCount) ||
        conn.totalCount < 0 ||
        !Array.isArray(conn.nodes) ||
        !conn.nodes.every(isPlainObject)
      ) {
        errors.push(
          `guard confirm: malformed ${label} summary in closing probe`,
        );
        return;
      }
      if (conn.totalCount !== list.length) {
        errors.push(
          `${label} changed during snapshot fetch (${list.length} -> ${conn.totalCount}); re-fetch before comparing`,
        );
        return;
      }
      if (conn.totalCount === 0) {
        if (conn.nodes.length !== 0) {
          errors.push(
            `guard confirm: malformed ${label} summary in closing probe`,
          );
        }
        return;
      }
      if (conn.nodes.length !== 1) {
        errors.push(
          `guard confirm: missing latest ${label} node in closing probe`,
        );
        return;
      }
      const latest = latestById(list);
      const node = conn.nodes[0];
      if (node.databaseId !== latest.id || !extraFields(node, latest)) {
        errors.push(
          `${label} changed during snapshot fetch; re-fetch before comparing`,
        );
      }
    };

    const { maxMs: maxIssueStampMs } = maxStampOf(snapshot.issueComments);

    // 【補足】レビューのページごとにループ。各ページで head・state・コメントの
    // 目印も毎回確認し、hasPreviousPage が false になったら全レビューを見たかを検証して終了。
    for (let page = 0; page < maxReviewPages; page++) {
      const gqlArgs = [
        'api',
        'graphql',
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${pr}`,
        '-f',
        `query=${GUARD_CONFIRM_QUERY}`,
      ];
      if (beforeCursor !== null) {
        gqlArgs.push('-f', `before=${beforeCursor}`);
      }
      const confirmRes = call(gqlArgs, 'guard confirm');
      if (!confirmRes.ok) break;
      if (
        isPlainObject(confirmRes.value) &&
        Array.isArray(confirmRes.value.errors) &&
        confirmRes.value.errors.length > 0
      ) {
        errors.push('guard confirm: GraphQL response returned errors');
        break;
      }
      const pull = isPlainObject(confirmRes.value)
        ? confirmRes.value?.data?.repository?.pullRequest
        : undefined;
      if (!isPlainObject(pull)) {
        errors.push(
          `guard confirm: expected pullRequest object, got ${describeType(pull ?? confirmRes.value)}`,
        );
        break;
      }

      if (pull.headRefOid !== metaObj.headRefOid) {
        errors.push(
          `PR head moved during snapshot fetch (${metaObj.headRefOid} -> ${pull.headRefOid}); re-fetch before comparing`,
        );
      }
      if (pull.state !== metaObj.state) {
        errors.push(
          `PR state changed during snapshot fetch (${metaObj.state} -> ${pull.state}); re-fetch before comparing`,
        );
      }

      checkConnection(
        pull.comments,
        snapshot.issueComments,
        'issueComments',
        (node, latest) => (node.updatedAt ?? null) === latest.stamp,
      );

      // 【補足】「最も最近更新されたトップレベルコメント」の検証。その id・時刻・本文が
      // スナップショットと一致し、時刻がスナップショット内の最大 stamp と同じであること
      // （＝スナップショット以降に誰も編集していないこと）を確認する。
      const editedConn = pull.latestEditedComment;
      if (
        !isPlainObject(editedConn) ||
        !Array.isArray(editedConn.nodes) ||
        !editedConn.nodes.every(isPlainObject)
      ) {
        errors.push(
          'guard confirm: malformed latestEditedComment summary in closing probe',
        );
      } else if (snapshot.issueComments.length === 0) {
        if (editedConn.nodes.length !== 0) {
          errors.push(
            'issueComments changed during snapshot fetch; re-fetch before comparing',
          );
        }
      } else if (editedConn.nodes.length !== 1) {
        errors.push(
          'guard confirm: missing latestEditedComment node in closing probe',
        );
      } else {
        const editedNode = editedConn.nodes[0];
        if (typeof editedNode.body !== 'string') {
          errors.push(
            'guard confirm: malformed latestEditedComment body in closing probe',
          );
        } else {
          const matched = snapshot.issueComments.find(
            (comment) => comment.id === editedNode.databaseId,
          );
          const editedStamp = editedNode.updatedAt ?? null;
          const editedStampMs =
            editedStamp === null ? NaN : Date.parse(editedStamp);
          if (
            !matched ||
            editedStamp !== matched.stamp ||
            normalizeNewlines(editedNode.body) !==
              normalizeNewlines(matched.body) ||
            (maxIssueStampMs !== null &&
              (!Number.isFinite(editedStampMs) ||
                editedStampMs !== maxIssueStampMs))
          ) {
            errors.push(
              'issueComments changed during snapshot fetch; re-fetch before comparing',
            );
          }
        }
      }

      // 【補足】このページのレビュー群を検証。同じ id が 2 度出る、スナップショットに無い、
      // state・submittedAt・本文が違う、のいずれかで変化ありとする。
      const reviewsConn = pull.reviews;
      if (
        !isPlainObject(reviewsConn) ||
        !Number.isInteger(reviewsConn.totalCount) ||
        reviewsConn.totalCount < 0 ||
        !Array.isArray(reviewsConn.nodes) ||
        !reviewsConn.nodes.every(isPlainObject) ||
        !isPlainObject(reviewsConn.pageInfo) ||
        typeof reviewsConn.pageInfo.hasPreviousPage !== 'boolean'
      ) {
        errors.push(
          'guard confirm: malformed reviews summary in closing probe',
        );
        break;
      }
      if (reviewsConn.totalCount !== snapshot.reviews.length) {
        errors.push(
          `reviews changed during snapshot fetch (${snapshot.reviews.length} -> ${reviewsConn.totalCount}); re-fetch before comparing`,
        );
        break;
      }
      let reviewChanged = false;
      let malformedReviewBody = false;
      for (const node of reviewsConn.nodes) {
        if (typeof node.body !== 'string') {
          malformedReviewBody = true;
          break;
        }
        if (seenReviewIds.has(node.databaseId)) {
          reviewChanged = true;
          break;
        }
        seenReviewIds.add(node.databaseId);
        const matched = reviewsById.get(node.databaseId);
        if (
          !matched ||
          node.state !== matched.state ||
          (node.submittedAt ?? null) !== matched.stamp ||
          normalizeNewlines(node.body) !== normalizeNewlines(matched.body)
        ) {
          reviewChanged = true;
          break;
        }
      }
      if (malformedReviewBody) {
        errors.push('guard confirm: malformed review body in closing probe');
        break;
      }
      if (reviewChanged) {
        errors.push(
          'reviews changed during snapshot fetch; re-fetch before comparing',
        );
        break;
      }
      if (errors.length > 0) break;

      if (!reviewsConn.pageInfo.hasPreviousPage) {
        if (seenReviewIds.size !== snapshot.reviews.length) {
          errors.push(
            `guard confirm: expected ${snapshot.reviews.length} review node(s) in closing probe, got ${seenReviewIds.size}`,
          );
        }
        break;
      }
      const nextCursor = reviewsConn.pageInfo.startCursor;
      if (
        typeof nextCursor !== 'string' ||
        nextCursor === '' ||
        seenCursors.has(nextCursor)
      ) {
        errors.push(
          'guard confirm: malformed review pagination cursor in closing probe',
        );
        break;
      }
      if (page + 1 >= maxReviewPages) {
        errors.push(
          'guard confirm: review pagination exceeded expected page count in closing probe',
        );
        break;
      }
      seenCursors.add(nextCursor);
      beforeCursor = nextCursor;
    }
  }

  if (errors.length > 0) return { ok: false, errors, snapshot: null };
  return { ok: true, errors: [], snapshot };
}

/** A snapshot is only usable when every list is present and well-formed. （全リストが揃い形式が正しい場合のみ使えるスナップショットとみなす） */
// 【補足】スナップショットの形式検証（型ガード的な関数）。pr は正の整数、repo は owner/repo、
// headRefOid は 40 桁の16進 SHA、state は空でない文字列、各リストの項目は id/stamp/body
// （reviews のみ state 必須、他は state を持たないこと）を満たす必要がある。
// fetchSnapshot() の最終確認と compareSnapshots() の入力検証、buildGuardVerdict() で使う。
export function isSnapshot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (!Number.isInteger(value.pr) || value.pr <= 0) return false;
  if (typeof value.repo !== 'string' || !REPO_SLUG_RE.test(value.repo)) {
    return false;
  }
  if (!/^[0-9a-f]{40}$/.test(value.headRefOid ?? '')) return false;
  if (typeof value.state !== 'string' || value.state === '') return false;
  if (value.capturedAt !== undefined && !isIsoUtcTimestamp(value.capturedAt)) {
    return false;
  }
  return LISTS.every(([key, , carriesState]) => {
    const list = value[key];
    return (
      Array.isArray(list) &&
      list.every(
        (item) =>
          item &&
          Number.isInteger(item.id) &&
          (item.stamp === null || typeof item.stamp === 'string') &&
          // A list that cannot answer "was anything edited?" or "was a review
          // dismissed?" is refused, not compared as if the answer were no.
          // （日本語）「編集されたか？」「レビューが却下されたか？」に答えられないリストは
          // 「いいえ」とみなして比較せず、拒否する。
          typeof item.body === 'string' &&
          (carriesState
            ? typeof item.state === 'string'
            : item.state === undefined),
      )
    );
  });
}

/**
 * Compares two snapshots. Every reason is reported, not just the first: the
 * round has to read what arrived and fold it in, so a truncated list of
 * reasons costs another fetch.
 *
 * 日本語
 * 2 つのスナップショットを比較する。最初の 1 件だけでなく、すべての理由を報告する。
 * ラウンドは届いたものを読んでレポートに反映する必要があるので、理由が途中で
 * 切れていると、もう一度取得し直す手間がかかる。
 *
 * 【補足】戻り値は { clean: boolean, reasons: string[] }。dirty になる条件:
 * スナップショットが不正、PR/リポジトリが異なる、now が start より古い、head が動いた、
 * state が変わった、各リストで件数減少・消失・編集（時刻/本文/状態）・新規追加。
 */
export function compareSnapshots(start, now) {
  const reasons = [];
  for (const [label, snapshot] of [
    ['start', start],
    ['now', now],
  ]) {
    if (!isSnapshot(snapshot)) {
      reasons.push(`${label} snapshot is missing or malformed`);
    }
  }
  if (reasons.length > 0) return { clean: false, reasons };

  if (start.pr !== now.pr || start.repo !== now.repo) {
    reasons.push(
      `snapshots describe different PRs: ${start.repo}#${start.pr} vs ${now.repo}#${now.pr}`,
    );
  }
  if (
    start.capturedAt !== undefined &&
    now.capturedAt !== undefined &&
    Date.parse(now.capturedAt) < Date.parse(start.capturedAt)
  ) {
    reasons.push(
      `now snapshot (${now.capturedAt}) is older than start snapshot (${start.capturedAt})`,
    );
  }
  if (start.headRefOid !== now.headRefOid) {
    reasons.push(`head moved ${start.headRefOid} -> ${now.headRefOid}`);
  }
  if (start.state !== now.state) {
    reasons.push(`PR state changed ${start.state} -> ${now.state}`);
  }

  for (const [key] of LISTS) {
    const before = start[key];
    const after = now[key];
    const short = after.length < before.length;
    if (short) {
      reasons.push(
        `${key}: re-fetch returned ${after.length} of ${before.length} items — a short list is a failed fetch, not a quiet PR`,
      );
    }
    const byId = new Map(after.map((item) => [item.id, item]));
    const startIds = new Set(before.map((item) => item.id));
    let missing = 0;
    for (const item of before) {
      const seen = byId.get(item.id);
      if (!seen) {
        // A short list already says the fetch was truncated. Naming every
        // absent id buries that one actionable line under hundreds of echoes.
        // （日本語）短いリストはそれだけで取得が途中で切れたことを示す。欠けた id を
        // すべて列挙すると、対処すべきその 1 行が何百行もの繰り返しに埋もれてしまう。
        if (short) missing++;
        else reasons.push(`${key}: ${item.id} disappeared`);
      } else if (seen.stamp !== item.stamp) {
        reasons.push(
          `${key}: ${item.id} was edited (${item.stamp} -> ${seen.stamp})`,
        );
      } else if (seen.body !== item.body) {
        reasons.push(`${key}: ${item.id} was edited (body changed)`);
      } else if (seen.state !== item.state) {
        reasons.push(
          `${key}: ${item.id} changed state (${item.state} -> ${seen.state})`,
        );
      }
    }
    if (missing > 0) {
      reasons.push(
        `${key}: ${missing} ids absent from the re-fetch (implied by the short list)`,
      );
    }
    for (const item of after) {
      if (!startIds.has(item.id)) reasons.push(`${key}: ${item.id} is new`);
    }
  }

  return { clean: reasons.length === 0, reasons };
}

/**
 * Builds the machine-readable verdict record written by `--compare --out`.
 * `verify-pr-check.mjs --guard` verifies this record's schema, PR coordinates,
 * head OID, OPEN state, clean status, and snapshot freshness before posting.
 *
 * 日本語
 * `--compare --out` が書く機械可読な判定記録（verdict）を組み立てる。
 * `verify-pr-check.mjs --guard` は投稿前に、この記録のスキーマ、PR の座標
 * （repo と番号）、head OID、OPEN 状態、clean かどうか、スナップショットの
 * 鮮度を検証する。
 * 【補足】不正なスナップショットの値は null にする。repo/pr は now を優先し、なければ start を使う。
 */
export function buildGuardVerdict({
  start,
  now,
  result,
  comparedAt = new Date().toISOString(),
}) {
  const validStart = isSnapshot(start);
  const validNow = isSnapshot(now);
  return {
    schema: GUARD_VERDICT_SCHEMA,
    clean: Boolean(result?.clean),
    repo: (validNow ? now.repo : validStart ? start.repo : null) ?? null,
    pr: (validNow ? now.pr : validStart ? start.pr : null) ?? null,
    startHeadRefOid: validStart ? start.headRefOid : null,
    nowHeadRefOid: validNow ? now.headRefOid : null,
    startState: validStart ? start.state : null,
    nowState: validNow ? now.state : null,
    startCapturedAt: validStart ? (start.capturedAt ?? null) : null,
    nowCapturedAt: validNow ? (now.capturedAt ?? null) : null,
    comparedAt,
    reasons: Array.isArray(result?.reasons) ? [...result.reasons] : [],
  };
}

// 【補足】コマンドライン引数の手書きパーサー。値が必要なフラグに値が無い場合は
// missingValue、未知の引数は unknown に記録し、main() が終了コード 2 を返す。
function parseArgs(argv) {
  const out = {
    pr: null,
    repo: null,
    snapshot: null,
    noClobber: false,
    compare: false,
    start: null,
    now: null,
    out: null,
    unknown: null,
    missingValue: null,
  };
  const nextVal = (flag, i) => {
    if (i + 1 >= argv.length || argv[i + 1] === '') {
      out.missingValue = flag;
      return null;
    }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--compare') out.compare = true;
    else if (arg === '--no-clobber') out.noClobber = true;
    else if (arg === '--pr') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.pr = Number(val);
      i++;
    } else if (arg === '--repo') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.repo = val;
      i++;
    } else if (arg === '--snapshot') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.snapshot = val;
      i++;
    } else if (arg === '--start') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.start = val;
      i++;
    } else if (arg === '--now') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.now = val;
      i++;
    } else if (arg === '--out') {
      const val = nextVal(arg, i);
      if (val === null) break;
      out.out = val;
      i++;
    } else if (arg.startsWith('-')) {
      out.unknown = arg;
      break;
    } else {
      out.unknown = arg;
      break;
    }
  }
  return out;
}

// 【補足】ファイルの同一性判定用にパスを正規化する。実体パス（realpath、シンボリック
// リンク解決済み）を優先し、ファイルが無ければ親ディレクトリだけ実体化、それも
// 無理なら単純な絶対パスにする。
function canonicalizeForIdentity(p) {
  try {
    return realpathSync(p);
  } catch {
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return resolve(p);
    }
  }
}

// 【補足】2 つのパスが同じファイルを指すか判定する（パス一致、realpath 一致、
// または同じデバイス上の同じ inode ＝ハードリンク）。--compare で同じファイル同士を
// 比較して「最もクリーンな結果」を出してしまう誤用を防ぐ。
function sameFilePath(a, b) {
  if (resolve(a) === resolve(b)) return true;
  if (canonicalizeForIdentity(a) === canonicalizeForIdentity(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (
      sa.ino !== 0 &&
      sb.ino !== 0 &&
      sa.dev === sb.dev &&
      sa.ino === sb.ino
    ) {
      return true;
    }
  } catch {
    // Missing files cannot share an inode.
    // 存在しないファイルが inode を共有することはない（stat 失敗は「別ファイル」扱い）。
  }
  return false;
}

// 【補足】書き込み先が安全かを lstat で事前確認する。拒否する対象:
//   - --no-clobber 時に既に何かが存在する
//   - シンボリックリンク（リンク先の別ファイルを書き換える攻撃・事故を防ぐ）
//   - 通常ファイル以外（ディレクトリ、デバイス等）
//   - ハードリンク（nlink != 1。別名のファイルまで書き換わるため）
// 存在しない（ENOENT）なら書いてよい。existedRegular は「既存の通常ファイルがあったか」。
function inspectWritableTarget(filePath, { noClobber = false } = {}) {
  try {
    const st = lstatSync(filePath);
    if (noClobber) {
      return {
        ok: false,
        existedRegular: false,
        error: `refusing to overwrite existing snapshot ${filePath} (--no-clobber); use a dedicated per-round host directory`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        existedRegular: false,
        error: `refusing to write through symbolic link ${filePath}`,
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        existedRegular: false,
        error: `refusing to write to non-regular file ${filePath}`,
      };
    }
    if (st.nlink !== 1) {
      return {
        ok: false,
        existedRegular: false,
        error: `refusing to write through hard link ${filePath} (${st.nlink} names)`,
      };
    }
    return { ok: true, existedRegular: true };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return {
        ok: false,
        existedRegular: false,
        error: `cannot inspect output path ${filePath}: ${error.message}`,
      };
    }
    return { ok: true, existedRegular: false };
  }
}

// 【補足】取得や書き込みに失敗した時、同じパスに残っている古いスナップショット
// （安全に消せる通常ファイルのみ）を削除する。古い内容が新しい結果と誤認されるのを防ぐ。
function removeStaleSnapshot(filePath) {
  const checked = inspectWritableTarget(filePath);
  if (!checked.ok) return { removed: false, error: checked.error };
  if (!checked.existedRegular) return { removed: false, error: null };
  try {
    unlinkSync(filePath);
    return { removed: true, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false, error: null };
    return {
      removed: false,
      error: `could not remove stale snapshot ${filePath}: ${error.message}`,
    };
  }
}

// 【補足】inspectWritableTarget() で確認した上でファイルを書き、内容の sha256 を返す。
// noClobber 時は flag 'wx'（O_CREAT|O_EXCL 相当: 既存なら EEXIST で失敗）で排他的に作成する。
// sha256 は verdict を verify-pr-check.mjs の --guard-sha256 で固定（bind）するために出力される。
function safeWriteFile(filePath, content, { noClobber = false } = {}) {
  const checked = inspectWritableTarget(filePath, { noClobber });
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  try {
    writeFileSync(filePath, content, noClobber ? { flag: 'wx' } : undefined);
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    return { ok: true, sha256 };
  } catch (error) {
    if (noClobber && error?.code === 'EEXIST') {
      return {
        ok: false,
        error: `refusing to overwrite existing snapshot ${filePath} (--no-clobber); use a dedicated per-round host directory`,
      };
    }
    // On refresh/verdict overwrites, invalidate any stale regular file left
    // behind (for example a chmod-444 snapshot in a writable directory, or a
    // partial write on ENOSPC) so subsequent compares cannot pass on old data.
    // （日本語）更新/verdict の上書き時は、残った古い通常ファイル（例: 書き込み可能な
    // ディレクトリ内の chmod 444 のスナップショットや、ENOSPC による書きかけ）を
    // 無効化し、以降の比較が古いデータで通らないようにする。
    if (!noClobber) {
      const cleaned = removeStaleSnapshot(filePath);
      if (cleaned.removed) {
        return {
          ok: false,
          error: `cannot write ${filePath}: ${error.message} (removed stale ${filePath})`,
        };
      }
      if (cleaned.error) {
        return {
          ok: false,
          error: `cannot write ${filePath}: ${error.message}; ${cleaned.error}`,
        };
      }
    }
    return {
      ok: false,
      error: `cannot write ${filePath}: ${error.message}`,
    };
  }
}

// 【補足】JSON として読めなければ null を返す。null は compareSnapshots() で「不正」として dirty になる。
function readSnapshot(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

// 【補足】CLI のエントリポイント。戻り値が終了コード。
//   --compare モード: 引数検証 → 同一ファイル比較の禁止 → 比較 → (--out なら verdict 書き込み) → 結果表示
//   --snapshot モード: 引数検証 → 書き込み先の事前確認 → fetchSnapshot() → 失敗なら古いファイル削除 → 書き込み
function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const args = parseArgs(argv);
  if (args.missingValue) {
    process.stderr.write(
      `verify-pr guard: ${args.missingValue} requires a value\n\n${HELP}`,
    );
    return 2;
  }
  if (args.unknown) {
    process.stderr.write(
      `verify-pr guard: unknown option ${args.unknown}\n\n${HELP}`,
    );
    return 2;
  }

  if (args.compare) {
    if (args.noClobber) {
      process.stderr.write(
        `verify-pr guard: --no-clobber is only valid with --snapshot\n\n${HELP}`,
      );
      return 2;
    }
    if (!args.start || !args.now) {
      process.stderr.write(
        `verify-pr guard: --compare needs --start and --now\n\n${HELP}`,
      );
      return 2;
    }
    // Comparing a snapshot with itself (directly or via a symlink/hardlink)
    // answers nothing about what landed, and a copy-pasted path would
    // otherwise report the cleanest possible round.
    // （日本語）スナップショットを自分自身と比較しても（直接でもシンボリックリンク/
    // ハードリンク経由でも）何が届いたかは何も分からない。コピペしたパスのせいで
    // 最もクリーンなラウンドと報告されてしまうのを防ぐ。
    if (sameFilePath(args.start, args.now)) {
      process.stderr.write(
        'verify-pr guard: --start and --now are the same file; re-fetch into a second path before comparing\n',
      );
      return 2;
    }
    if (
      args.out &&
      (sameFilePath(args.out, args.start) || sameFilePath(args.out, args.now))
    ) {
      process.stderr.write(
        'verify-pr guard: --out must not point to the --start or --now snapshot file\n',
      );
      return 2;
    }
    const startSnap = readSnapshot(args.start);
    const nowSnap = readSnapshot(args.now);
    const result = compareSnapshots(startSnap, nowSnap);
    const { clean, reasons } = result;
    let verdictSha256 = null;
    if (args.out) {
      const verdict = buildGuardVerdict({
        start: startSnap,
        now: nowSnap,
        result,
      });
      const serialized = `${JSON.stringify(verdict, null, 2)}\n`;
      const written = safeWriteFile(args.out, serialized);
      if (!written.ok) {
        process.stderr.write(`verify-pr guard: ${written.error}\n`);
        return 1;
      }
      verdictSha256 = written.sha256;
    }
    const lines = [`verify-pr guard: ${clean ? 'clean' : 'dirty'}`];
    if (clean && args.out && verdictSha256) {
      lines.push(`  guard-verdict  ${args.out}`);
      lines.push(`  guard-sha256  ${verdictSha256}`);
    }
    for (const reason of reasons) lines.push(`  ${reason}`);
    if (!clean) {
      lines.push(
        '  read what arrived, fold it into the report, refresh the snapshot, then re-run the guard',
      );
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return clean ? 0 : 1;
  }

  if (args.out) {
    process.stderr.write(
      `verify-pr guard: --out is only valid with --compare\n\n${HELP}`,
    );
    return 2;
  }

  if (
    !Number.isInteger(args.pr) ||
    args.pr <= 0 ||
    !args.repo ||
    !REPO_SLUG_RE.test(args.repo) ||
    !args.snapshot
  ) {
    process.stderr.write(
      `verify-pr guard: --pr, --repo (<owner>/<repo>) and --snapshot are required\n\n${HELP}`,
    );
    return 2;
  }
  const targetCheck = inspectWritableTarget(args.snapshot, {
    noClobber: args.noClobber,
  });
  if (!targetCheck.ok) {
    process.stderr.write(`verify-pr guard: ${targetCheck.error}\n`);
    return 1;
  }
  // 【補足】本番では実際に gh CLI を起動する。コメントが数百件ある PR でも
  // 溢れないよう maxBuffer を 64 MiB にしている。テストでは fetchSnapshot() に別の run を渡す。
  const run = (ghArgs) =>
    spawnSync('gh', ghArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const { ok, errors, snapshot } = fetchSnapshot({
    pr: args.pr,
    repo: args.repo,
    run,
  });
  if (!ok) {
    const cleaned = args.noClobber
      ? { removed: false, error: null }
      : removeStaleSnapshot(args.snapshot);
    const statusNote = cleaned.removed
      ? `removed stale ${args.snapshot}`
      : 'nothing written';
    const extra = cleaned.error ? `  ${cleaned.error}\n` : '';
    process.stderr.write(
      `verify-pr guard: snapshot refused, ${statusNote}\n${errors.map((e) => `  ${e}\n`).join('')}${extra}`,
    );
    return 1;
  }
  const written = safeWriteFile(
    args.snapshot,
    `${JSON.stringify(snapshot, null, 2)}\n`,
    { noClobber: args.noClobber },
  );
  if (!written.ok) {
    process.stderr.write(`verify-pr guard: ${written.error}\n`);
    return 1;
  }
  const counts = LISTS.map(([key]) => `${key} ${snapshot[key].length}`).join(
    ', ',
  );
  process.stdout.write(
    `verify-pr guard: wrote ${args.snapshot} (${counts}) at ${snapshot.headRefOid}\n`,
  );
  return 0;
}

// 【補足】直接実行された時だけ main() を動かす（テストからの import 時は動かない）。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
