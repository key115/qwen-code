#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Owns the shared head-dedup state of `/verify-pr` rounds,
 * `.qwen/tmp/verify-pr-watch-<n>.json`, so no round hand-writes it.
 *
 * The skill used to instruct rounds to read and write this JSON themselves.
 * Two consecutive rounds on PR #16866 skipped the completion write, leaving
 * the file two heads stale, and a manual start write stamped local time with
 * a `Z` suffix. A helper makes the write-before-start and record-on-completion
 * steps one command each, with UTC timestamps and an atomic replace.
 *
 * Usage:
 *   node verify-pr-watch-state.mjs <pr> --start --head <oid> --round <n> \
 *     [--artifact-dir <dir>] [--repo <owner>/<repo>] [--state-root <dir>]
 *   node verify-pr-watch-state.mjs <pr> --complete --head <oid> --round <n> \
 *     --registration-nonce <nonce> --verdict <word> [--comment-id <id>] [--artifact-dir <dir>] \
 *     [--repo <owner>/<repo>] [--state-root <dir>]
 *   node verify-pr-watch-state.mjs <pr> --release --head <oid> \
 *     [--round <n>] [--registration-nonce <nonce>] [--repo <owner>/<repo>] [--state-root <dir>]
 *
 * Every verb exits 3 when the state belongs to another repository (a PR
 * number is only unique within its repo); an omitted --repo does not
 * disarm the guard once a repo is recorded.
 *
 * `--start` allocates a fresh registration nonce; an in-flight retry keeps
 * it, while completion, release or a fresh start consumes it. A comment
 * approval must name that current registration, not just its head and round.
 *
 * `--start` exits 3 when the head is already verified, or while any round
 * is in flight for the PR. Verified heads are remembered as a list, so a
 * redelivered head-change event for any verified head dedupes (the
 * bound-delivery design leans on this file for at-least-once safety), but
 * only one round runs per PR at a time: the local recipe's clone, base
 * copy, proxy files and container name are per PR, so overlapping rounds
 * would clobber each other — the CI lane serialises the same way with its
 * per-PR concurrency group. A head refused while another round runs is
 * recorded in `deferredHeads`: the watch gate's cursor already advanced
 * past it, so no second event arrives, and `--complete` names the deferred
 * heads so the caller can start the newest (last) one. A start of a genuinely
 * new head and each first deferral consume a monotonic `seq` in push order; a
 * start answering an already-deferred head (or a released-head restart) keeps
 * that entry's `seq` (legacy seq-less entries stay seq-less); the list is kept
 * in seq order and the supersede filter keys on it, never on the write clock.
 * `--complete` removes only its own round's in-flight entry (matched by
 * head, round and, when present, its exact registration nonce). A recorded
 * verified entry keeps that nonce to reject replacement replays, except for
 * `inconclusive`, which releases the marker without filing the head as
 * verified and re-defers the head at its original seq so the next command
 * names it again (a head that already keeps an earlier verdict is not
 * re-deferred). The re-defer counts retries: a second inconclusive makes
 * the head terminal, named as not covered rather than awaiting a round.
 * A completion needs an in-flight marker or an earlier verdict: a deferred
 * head must be started before it can be completed, and a replayed
 * inconclusive completion is refused rather than counting a second retry.
 * The top-level `verifiedHead`/`previousHead` view reflects the
 * most recent completion. `--release --head <oid>` is the recovery path
 * for a round that died after `--start`: it removes only the named head's
 * in-flight entry and refuses a head with no entry, including when no
 * markers exist at all — a release aimed at the wrong state root must not
 * read as success. A supplied `--round` must match the marker's round, so
 * a retried recovery cannot delete a newer round's live marker. Likewise,
 * nonce-bearing entries require their exact registration nonce, and a
 * delayed old registration cannot release or complete over its replacement.
 *
 * Every read-modify-write holds an exclusive lock file beside the state
 * file, so two concurrent invocations cannot each build state from the same
 * pre-existing file and erase each other's entry. The lock carries an
 * ownership token and is released only by the invocation that created it,
 * so a slow holder's cleanup cannot delete a newer holder's lock. A killed
 * invocation can leave the lock behind; removing the `.lock` file (never
 * the state file) is the recovery, mirroring the gate's explicit release of
 * a dead claim.
 *
 * The state root defaults to the main worktree of the clone the script
 * lives in — resolved from the script's own location, not the caller's
 * cwd, so a round whose session directory is its PR clone still writes the
 * trusted clone's state. `--state-root` overrides it for tests and must be
 * an absolute path.
 *
 * Exit codes: 0 written, 1 I/O error, 2 usage, 3 duplicate head / round in
 * flight / foreign marker / lock held.
 *
 * 日本語
 * `/verify-pr` の各ラウンドが共有する「head（PR の先頭コミット）重複排除状態」
 * `.qwen/tmp/verify-pr-watch-<n>.json` を一元管理する。どのラウンドもこのファイルを手書きしない。
 *
 * 以前はスキルがラウンド自身にこの JSON を読み書きするよう指示していた。PR #16866 では
 * 連続 2 ラウンドが完了時の書き込みを飛ばし、ファイルが 2 head 分古いままになった。また
 * 手動の開始書き込みがローカル時刻に `Z`（UTC を意味する）サフィックスを付けて記録した。
 * このヘルパーにより「開始前の書き込み」と「完了時の記録」がそれぞれ 1 コマンドになり、
 * タイムスタンプは UTC、置き換えはアトミックになる。
 *
 * 使い方: 上記 Usage 参照（--start / --complete / --release の 3 つの動詞）。
 *
 * 状態が別リポジトリのものであれば、どの動詞も終了コード 3 で終わる（PR 番号はリポジトリ内で
 * しか一意でないため）。一度 repo が記録されたら、--repo を省略してもこのガードは外れない。
 *
 * `--start` は新しい登録ノンス（registration nonce: その登録を一意に識別する使い捨て値）を
 * 割り当てる。実行中ラウンドの再試行はそれを保持し、完了・解放・新しい開始で消費される。
 * コメントの承認は、head と round だけでなく、その現在の登録を名指ししなければならない。
 *
 * `--start` は、head が検証済みのとき、またはその PR でいずれかのラウンドが実行中のとき
 * 終了コード 3 で終わる。検証済み head はリストとして記憶されるので、どの検証済み head への
 * head 変更イベントが再配信されても重複排除される（bound-delivery 設計は at-least-once
 * ＝少なくとも 1 回配信の安全性をこのファイルに頼っている）。ただし PR ごとに同時に走る
 * ラウンドは 1 つだけ: ローカル手順のクローン、ベースのコピー、プロキシ用ファイル、コンテナ名が
 * PR 単位なので、重なると互いを壊してしまう — CI レーンも PR 単位の concurrency group で
 * 同様に直列化している。別ラウンド実行中に拒否された head は `deferredHeads`（保留 head）に
 * 記録される: watch gate のカーソルはすでにそれを通り過ぎているので 2 回目のイベントは来ない。
 * そこで `--complete` が保留 head を通知し、呼び出し側が最新（最後）のものを開始できるようにする。
 * 真に新しい head の開始と、各 head の初回保留は、push 順の単調増加する `seq` を 1 つ消費する。
 * すでに保留済みの head に応える開始（または解放済み head の再開始）は、そのエントリの `seq` を
 * 引き継ぐ（seq の無い旧形式エントリは seq 無しのまま）。リストは seq 順に保たれ、
 * 「より新しい head による置き換え（supersede）」の判定は書き込み時刻ではなく seq で行う。
 * `--complete` は自分のラウンドの実行中エントリだけを削除する（head・round、および存在すれば
 * 登録ノンスの完全一致で照合）。記録された検証済みエントリは、置き換え後の再送（replay）を
 * 拒否するためノンスを保持する。例外は `inconclusive`（結論不能）で、これは head を検証済みに
 * せずにマーカーを解放し、元の seq のまま head を再保留して、次のコマンドが再びそれを通知する
 * ようにする（すでに以前の判定を持つ head は再保留しない）。再保留は再試行回数を数え、2 回目の
 * inconclusive でその head は終端（terminal）となり、「ラウンド待ち」ではなく「カバーされない」と
 * 通知される。完了には実行中マーカーか以前の判定が必要: 保留 head は開始してからでないと
 * 完了できず、再送された inconclusive の完了は 2 回目の再試行として数えずに拒否される。
 * トップレベルの `verifiedHead`/`previousHead` は最新の完了を反映する。
 * `--release --head <oid>` は、`--start` 後に死んだラウンドの復旧手段: 指定 head の実行中
 * エントリだけを削除し、エントリの無い head は拒否する（マーカーが 1 つも無い場合も含む —
 * 間違った state root に向けた解放を成功と見なしてはならない）。`--round` を渡した場合は
 * マーカーの round と一致しなければならず、再試行された復旧が新しいラウンドの生きたマーカーを
 * 消すことはない。同様に、ノンスを持つエントリは登録ノンスの完全一致を要求し、遅れて届いた
 * 古い登録がその置き換え先を解放・完了することはできない。
 *
 * すべての read-modify-write（読んで・変更して・書く）は状態ファイルの隣に排他ロックファイルを
 * 保持するので、2 つの同時実行が同じ既存ファイルから状態を組み立てて互いのエントリを消すことは
 * ない。ロックには所有トークンが入っており、作成した呼び出しだけが解放するので、遅い保持者の
 * 後始末が新しい保持者のロックを消すことはない。強制終了された呼び出しはロックを残しうるが、
 * 復旧手段は `.lock` ファイルを削除すること（状態ファイルは決して消さない）で、gate が死んだ
 * claim を明示的に解放するのと同じ考え方。
 *
 * state root の既定値は、このスクリプトが置かれているクローンのメイン worktree — 呼び出し側の
 * cwd ではなくスクリプト自身の場所から解決するので、セッションディレクトリが PR のクローンで
 * あるラウンドでも、信頼できるクローン側の状態に書き込む。`--state-root` はテスト用の上書きで、
 * 絶対パスでなければならない。
 *
 * 終了コード: 0 書き込み完了、1 I/O エラー、2 使い方の誤り、3 重複 head / ラウンド実行中 /
 * 他リポジトリのマーカー / ロック保持中。
 *
 * 【補足】このファイルの役割と関連:
 * - PR 自動検証（/verify-pr スキル）の「どの head を検証済みか・どのラウンドが実行中か」を
 *   JSON ファイルで管理する CLI 兼ライブラリ。主な状態リスト:
 *   inFlightHeads（実行中）/ verifiedHeads（検証済み）/ deferredHeads（保留）/
 *   releasedHeads（解放済み）と、seq 採番用の seqCounter。
 * - .qwen/skills/verify-pr/SKILL.md の手順が CLI として --start / --complete / --release を実行する。
 *   scripts/verify-pr-prepare.mjs は readState / withStateLock / inFlightRegistration などを
 *   import して、承認時に現在の登録を照合する。
 * - mainWorktree() は scripts/verify-pr-watch-gate.mjs（PR の head 変化を定期検知する watch gate）から import。
 * - VERDICTS（判定語の一覧）は scripts/verify-pr-check.mjs から import。
 * - 関数の多くは export されており、scripts/tests 配下のテストや他の verify-pr 系スクリプトから使われる。
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry-point.js';
import { mainWorktree } from './verify-pr-watch-gate.mjs';
import { VERDICTS } from './verify-pr-check.mjs';

// 【補足】git のコミット ID（OID）の形式チェック。短縮形（7 桁）から完全形（40 桁）の 16 進を許す。
const OID = /^[0-9a-f]{7,40}$/;

/** The clone this script ships in; the default state root hangs off it. */
// このスクリプトが同梱されているクローン（リポジトリのルート）。既定の state root はこれを基に決まる。
const SCRIPT_CLONE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 【補足】PR 番号ごとの状態ファイルの絶対パスを返す（例: <root>/.qwen/tmp/verify-pr-watch-123.json）。
export function statePath(stateRoot, prNumber) {
  return join(stateRoot, '.qwen', 'tmp', `verify-pr-watch-${prNumber}.json`);
}

/**
 * A missing file is "no state yet". A corrupt body is NOT silently
 * rewritten: the next write from empty lists would erase dedup history
 * the round cannot see (an already-verified head becomes startable
 * again), so it throws and the operator inspects or removes the file.
 * Any other read failure (permissions, a directory in the path) throws
 * for the same reason.
 *
 * 日本語
 * ファイルが無いのは「まだ状態が無い」ことを意味する（null を返す）。壊れた内容は黙って
 * 書き直さない: 空リストから次に書き込むと、ラウンドから見えない重複排除の履歴が消えてしまう
 * （検証済み head が再び開始可能になる）ため、例外を投げて運用者にファイルを確認・削除させる。
 * その他の読み取り失敗（権限、パスの途中がディレクトリ等）も同じ理由で例外を投げる。
 * 【補足】ここで言う「migration ladder（移行の段階）」とは、旧形式（単一マーカー）の
 * ファイルも inFlightEntries() などで新形式のリストとして読めるようにする仕組みのこと。
 */
export function readState(stateRoot, prNumber) {
  const path = statePath(stateRoot, prNumber);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `state file ${path} is corrupt JSON; inspect or remove it before the next round`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `state file ${path} is not a JSON object; inspect or remove it before the next round`,
    );
  }
  // A well-formed object the migration ladder cannot consume is not a state
  // this helper can migrate: reading it as "no state" would let --start
  // rewrite the file from empty lists and erase a live in-flight record
  // (R16-2). The guard is DERIVED from what the ladder actually consumes, so
  // the two cannot drift (R2-1): a key whose value the ladder rejects (a
  // string under an array key, an empty list with no legacy marker) does not
  // count, and an identity key plus a misspelled head marker fails closed like
  // corrupt JSON. Every state the helper writes goes through deriveView, which
  // emits the lists as arrays plus an integer seqCounter, so a legitimate file
  // is never refused.
  //
  // 日本語
  // 正しい形のオブジェクトでも、migration ladder が消費できないものはこのヘルパーが移行できる
  // 状態ではない: それを「状態なし」として読むと、--start が空リストからファイルを書き直し、
  // 生きている実行中記録を消してしまう（R16-2 ＝レビュー指摘番号）。このガードは ladder が
  // 実際に消費するものから導出しているので、両者がずれることはない（R2-1）: ladder が拒否する値
  // （配列キーに文字列が入っている、旧マーカーの無い空リスト）を持つキーは数えず、識別キー＋
  // 綴りを間違えた head マーカーは壊れた JSON と同様に安全側（fail closed）で拒否する。
  // このヘルパーが書く状態はすべて deriveView を通り、リストを配列として、seqCounter を整数として
  // 出力するので、正当なファイルが拒否されることはない。
  // 【補足】bearingPresent = 「状態として意味のある（履歴を担う）エントリが 1 つでもあるか」。
  const bearingPresent =
    inFlightEntries(parsed).length > 0 ||
    verifiedEntries(parsed).length > 0 ||
    deferredEntries(parsed).length > 0 ||
    releasedEntries(parsed).length > 0 ||
    Number.isInteger(parsed.seqCounter) ||
    (parsed.retiredSeqs != null &&
      typeof parsed.retiredSeqs === 'object' &&
      Object.keys(parsed.retiredSeqs).length > 0);
  // A legacy resting body predates the list/seqCounter format: it carries only
  // identity keys and the pre-list single-marker head keys, all holding resting
  // values (null/empty/false). The ladder consumes it as resting (every
  // *Entries returns []), so refusing it would strand a PR whose state file
  // holds no dedup history at all — --start/--complete/--release could never
  // run again (R7-1). Admit it as no-state. The clause is scoped to the legacy
  // single-marker keys: a body carrying a *Heads LIST key (even empty) is the
  // new format, which always writes seqCounter, so an empty list with no
  // bearing entry stays refused. An UNKNOWN key (a misspelled head marker) is
  // neither identity nor legacy-head, so the R16-2 refusal still fires for an
  // identity key plus an unknown spelling.
  //
  // 日本語
  // 旧形式の「休止状態（resting）」の本体は、リスト/seqCounter 形式より前のもの: 識別キーと
  // リスト以前の単一マーカーの head キーだけを持ち、すべて休止値（null/空/false）である。
  // ladder はこれを休止状態として消費する（どの *Entries も [] を返す）ので、拒否すると
  // 重複排除の履歴を全く持たない状態ファイルのせいで PR が立ち往生し、--start/--complete/--release
  // が二度と実行できなくなる（R7-1）。そこで「状態なし」として受け入れる。この条件は旧形式の
  // 単一マーカーキーに限定する: *Heads のリストキー（空でも）を持つ本体は新形式で、新形式は必ず
  // seqCounter を書くので、有効エントリの無い空リストは引き続き拒否される。未知のキー
  // （綴り間違いの head マーカー）は識別キーでも旧 head キーでもないので、識別キー＋未知の綴りに
  // 対する R16-2 の拒否は依然として発動する。
  const IDENTITY_KEYS = new Set([
    'pr',
    'repo',
    'round',
    'artifactDir',
    'startedAt',
    'completedAt',
    'verdict',
    'commentId',
  ]);
  const LEGACY_HEAD_KEYS = new Set([
    'inFlightHead',
    'inFlight',
    'verifiedHead',
    'previousHead',
  ]);
  const restingValue = (value) =>
    value === null ||
    value === false ||
    value === '' ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === 'object' &&
      value !== null &&
      Object.keys(value).length === 0);
  const restingView = Object.entries(parsed).every(
    ([key, value]) =>
      IDENTITY_KEYS.has(key) ||
      (LEGACY_HEAD_KEYS.has(key) && restingValue(value)),
  );
  // 【補足】空でないオブジェクトなのに、有効エントリも無く旧形式の休止状態でもない → 安全のため拒否。
  if (Object.keys(parsed).length > 0 && !bearingPresent && !restingView) {
    throw new Error(
      `state file ${path} carries no state-bearing entry the migration ladder can consume (a *Heads key must hold an array of {head} entries; inFlight/inFlightHead a non-empty string head); inspect it before removing — removal discards the verified/deferred dedup history`,
    );
  }
  // A *Heads key that is PRESENT but holds a non-array value is a marker the
  // ladder cannot consume and would silently erase on the next --start, even
  // when another bearing key (an integer seqCounter, which every written file
  // carries) admits the file above. Refuse it independently so the guard's
  // "fails closed rather than admitted and erased" claim holds for every
  // written shape, not only the identity-only one (R6-1). The list keys are
  // always arrays in a written state; an empty array is the legitimate resting
  // shape and stays admitted via seqCounter.
  //
  // 日本語
  // *Heads キーが存在するのに配列でない値を持つ場合、それは ladder が消費できないマーカーであり、
  // 別の有効キー（書き込まれたファイルは必ず持つ整数の seqCounter）によって上のチェックを通過した
  // 場合でも、次の --start で黙って消されてしまう。そこで独立に拒否し、「受け入れて消すのではなく
  // 安全側で拒否する」というガードの主張を、識別キーだけの形に限らず書かれうるすべての形で
  // 成り立たせる（R6-1）。書き込まれた状態ではリストキーは常に配列で、空配列は正当な休止状態の
  // 形として seqCounter 経由で受け入れられる。
  const unusableListKey = [
    'inFlightHeads',
    'verifiedHeads',
    'deferredHeads',
    'releasedHeads',
  ].find((key) => parsed[key] !== undefined && !Array.isArray(parsed[key]));
  if (unusableListKey) {
    throw new Error(
      `state file ${path} carries a ${unusableListKey} value the migration ladder cannot consume (a *Heads key must hold an array of {head} entries, not a bare string or other non-array); inspect it before removing — removal discards the verified/deferred dedup history`,
    );
  }
  return parsed;
}

/**
 * OIDs are quoted at every length from 7 to 40; compare by prefix. An
 * empty string is not an OID: it is a prefix of every head, so admitting
 * one would dedup every head against a legacy hand-written empty field.
 *
 * 日本語
 * OID は 7〜40 桁のどの長さでも引用されうるので、前方一致で比較する。空文字列は OID では
 * ない: 空文字列はあらゆる head の接頭辞なので、認めると旧形式の手書きの空フィールドに対して
 * すべての head が重複扱いされてしまう。
 * 【補足】例: sameCommit('abc1234', 'abc1234def...') は true（短縮形と完全形は同一コミット扱い）。
 */
export function sameCommit(a, b) {
  return (
    typeof a === 'string' &&
    a !== '' &&
    typeof b === 'string' &&
    b !== '' &&
    (a.startsWith(b) || b.startsWith(a))
  );
}

/** Returns the one normalized in-flight registration used by approvals. */
// 承認で使う、正規化済みの唯一の実行中登録を返す。
// 【補足】実行中エントリがちょうど 1 件で、head が一致し、round が一致（または旧形式の null）の
// 場合だけそのエントリを返し、それ以外は null。コメント承認時に「今の登録」を特定するために使う。
export function inFlightRegistration(state, head, round) {
  const flights = inFlightEntries(state);
  return flights.length === 1 &&
    sameCommit(flights[0]?.head, head) &&
    (flights[0]?.round === null || flights[0]?.round === round)
    ? flights[0]
    : null;
}

/** A list entry is usable only with a non-empty string head. */
// リストのエントリは、空でない文字列の head を持つ場合にだけ有効とする。
function hasHead(entry) {
  return entry && typeof entry.head === 'string' && entry.head !== '';
}

/** In-flight entries, migrating the pre-list single-marker shape. */
// 実行中エントリを返す。リスト以前の単一マーカー形式は移行して読む。
// 【補足】戻り値は常に配列。旧形式なら { head, round: null, ... } の 1 要素配列に変換する。
function inFlightEntries(existing) {
  const list = Array.isArray(existing?.inFlightHeads)
    ? existing.inFlightHeads.filter(hasHead)
    : null;
  // A non-empty list is authoritative (it is what deriveView writes). Only
  // when the list is absent or EMPTY does a hand-written legacy marker name
  // the head — in `inFlightHead` alone or in `inFlight` itself (a string).
  // Consuming it even alongside an empty `inFlightHeads: []` (the helper's
  // resting shape) is what makes the marker block a second round instead of
  // being read as empty and erased (R1-1, R2-1).
  //
  // 日本語
  // 空でないリストが正（deriveView が書くのはこれ）。リストが無いか空のときだけ、手書きの旧マーカー
  // （`inFlightHead` 単独、または文字列としての `inFlight` 自体）が head を表す。空の
  // `inFlightHeads: []`（このヘルパーの休止状態の形）と並んでいても旧マーカーを消費することで、
  // そのマーカーが空と読まれて消されるのではなく、2 つ目のラウンドを止められるようになる（R1-1, R2-1）。
  if (list && list.length > 0) return list;
  const legacyHead =
    typeof existing?.inFlightHead === 'string' && existing.inFlightHead !== ''
      ? existing.inFlightHead
      : typeof existing?.inFlight === 'string' && existing.inFlight !== ''
        ? existing.inFlight
        : null;
  if (legacyHead) {
    return [
      {
        head: legacyHead,
        // The pre-list top-level round is ambiguous — it names whichever
        // operation wrote last, verified or in-flight — so the migrated
        // marker matches completion by head alone (round null).
        // リスト以前のトップレベル round は曖昧（検証済み・実行中のどちらでも最後に書いた操作を
        // 指す）なので、移行したマーカーは head だけで完了と照合する（round は null）。
        round: null,
        artifactDir: existing?.artifactDir ?? null,
        startedAt: existing?.startedAt ?? null,
      },
    ];
  }
  return list ?? [];
}

/** Verified entries, migrating the pre-list verifiedHead/previousHead pair. */
// 検証済みエントリを返す。リスト以前の verifiedHead/previousHead の組は移行して読む。
function verifiedEntries(existing) {
  if (Array.isArray(existing?.verifiedHeads)) {
    return existing.verifiedHeads.filter(hasHead);
  }
  const entries = [];
  if (
    typeof existing?.verifiedHead === 'string' &&
    existing.verifiedHead !== ''
  ) {
    entries.push({
      head: existing.verifiedHead,
      // The pre-list top-level round is ambiguous — it names whichever
      // operation wrote last — so the migrated entry matches completion
      // by head alone (round null), like the in-flight migration.
      // リスト以前のトップレベル round は曖昧（最後に書いた操作を指す）なので、移行した
      // エントリは実行中の移行と同様に head だけで完了と照合する（round は null）。
      round: null,
      verdict: existing.verdict ?? null,
      commentId: existing.commentId ?? null,
      artifactDir: existing.artifactDir ?? null,
      completedAt: existing.completedAt ?? null,
    });
  }
  if (
    typeof existing?.previousHead === 'string' &&
    existing.previousHead !== ''
  ) {
    entries.push({
      head: existing.previousHead,
      round: null,
      verdict: null,
      commentId: null,
      artifactDir: null,
      completedAt: null,
    });
  }
  return entries;
}

// 【補足】completedAt（ISO 8601 の UTC 文字列）の降順に並べる比較関数。文字列比較で時系列順に
// なるのは、すべて UTC の同一書式で書いているから。null は '' として最も古い扱いになる。
const byCompletion = (a, b) =>
  (b.completedAt ?? '').localeCompare(a.completedAt ?? '');

/**
 * The top-level fields are a compatibility view over the lists: the most
 * recent completion names `verifiedHead`, the one before it `previousHead`.
 * A late completion by an older round changes the view but erases no entry.
 *
 * 日本語
 * トップレベルのフィールドはリストに対する互換用のビュー: 最新の完了が `verifiedHead`、
 * その 1 つ前が `previousHead` になる。古いラウンドが遅れて完了するとビューは変わるが、
 * エントリは消えない。
 * 【補足】トップレベルの単一値フィールドしか読まない旧来の読み手が引き続き動くよう、
 * 各動詞は書き込み直前に毎回このビューを付け直してから writeState() に渡す。
 */
function deriveView(state) {
  const verified = [...state.verifiedHeads].sort(byCompletion);
  const latest = verified[0] ?? null;
  const previous =
    verified.find((entry) => !sameCommit(entry.head, latest?.head)) ?? null;
  const flights = state.inFlightHeads;
  return {
    ...state,
    verifiedHead: latest?.head ?? null,
    previousHead: previous?.head ?? null,
    verdict: latest?.verdict ?? null,
    commentId: latest?.commentId ?? null,
    completedAt: latest?.completedAt ?? null,
    inFlightHead: flights[flights.length - 1]?.head ?? null,
    inFlight: flights.length > 0,
  };
}

/**
 * Atomic replace: a reader (the watch gate fires every two minutes) never
 * sees a half-written state file.
 *
 * 日本語
 * アトミックな置き換え: 読み手（watch gate は 2 分ごとに起動する）が書きかけの状態ファイルを
 * 見ることはない。
 * 【補足】一時ファイル（<path>.<pid>.tmp）に全部書いてから rename する。同一ファイルシステム内の
 * rename は OS レベルでアトミックなので、読み手は旧内容か新内容のどちらかしか見ない。
 */
function writeState(stateRoot, prNumber, state) {
  const path = statePath(stateRoot, prNumber);
  mkdirSync(join(stateRoot, '.qwen', 'tmp'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
  return path;
}

/**
 * Mutual exclusion for the read-modify-write: atomic rename makes each
 * write atomic for readers, but two concurrent invocations would otherwise
 * each build state from the same pre-existing file and the later writer
 * would erase the other's entry. The O_EXCL claim is held across read and
 * write and released in finally; a contended call waits briefly, then
 * reports the lock instead of guessing staleness from a timestamp — the
 * same idiom as the watch gate's ownership claim.
 *
 * 日本語
 * read-modify-write の相互排他（mutual exclusion）: アトミックな rename で各書き込みは読み手に
 * とってアトミックになるが、それだけだと 2 つの同時実行がそれぞれ同じ既存ファイルから状態を
 * 組み立て、後から書いた方が他方のエントリを消してしまう。O_EXCL（既に存在すれば失敗する）で
 * 作るロックを読み込みから書き込みまで保持し、finally で解放する。競合した呼び出しは少し待ってから、
 * タイムスタンプで古さを推測するのではなく「ロック中」と報告する — watch gate の所有権 claim と同じ手法。
 * 【補足】
 * - 最大 20 回 × 50ms（約 1 秒）再試行し、取れなければ { locked: true } を返す（呼び出し側は終了コード 3）。
 * - 取れたら fn() の戻り値をそのまま返す。fn は同期関数（ロック中に await を挟まない設計）。
 * - Atomics.wait は SharedArrayBuffer 上で指定時間ブロックする同期スリープ。Node には
 *   Java の Thread.sleep 相当の同期 API が無いため、この定番の書き方を使う。
 */
export function withStateLock(stateRoot, prNumber, fn) {
  const lock = `${statePath(stateRoot, prNumber)}.lock`;
  mkdirSync(join(stateRoot, '.qwen', 'tmp'), { recursive: true });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  // The token identifies this holder: if the lock was removed (manual
  // recovery of a dead holder) and re-created by someone else, releasing
  // must not delete the new owner's lock.
  // トークンはこの保持者を識別する: ロックが削除され（死んだ保持者の手動復旧）、別の誰かが
  // 作り直していた場合に、解放処理が新しい所有者のロックを消してはならないため。
  const token = `${process.pid}:${randomUUID()}\n`;
  let held = false;
  for (let attempt = 0; attempt < 20 && !held; attempt++) {
    try {
      // 【補足】flag 'wx' = 書き込み用に新規作成、既に存在すれば EEXIST で失敗（O_CREAT|O_EXCL）。
      writeFileSync(lock, token, { flag: 'wx' });
      held = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      Atomics.wait(sleeper, 0, 0, 50);
    }
  }
  if (!held) return { locked: true };
  try {
    return fn();
  } finally {
    try {
      // Compare-then-unlink: a third party removing this lock between the
      // read and the unlink (the documented manual recovery) could let a
      // new claim slip into that two-syscall window. Negligible reach —
      // it requires the manual deletion to race this exact cleanup — and
      // there is no atomic compare-and-unlink on a plain file.
      // 比較してから削除: 読み取りと削除の間に第三者がこのロックを削除する（文書化された手動復旧）と、
      // その 2 回のシステムコールの隙間に新しい claim が入り込みうる。影響範囲は無視できる程度 —
      // 手動削除がちょうどこの後始末と競合する必要がある — し、通常ファイルにはアトミックな
      // 比較＆削除の手段が無い。
      if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
    } catch {
      // Already gone; nothing to release.
      // すでに無い。解放するものは無い。
    }
  }
}

/**
 * The head already has an answer when any verified entry records it, and a
 * new round must wait while any round is in flight for the PR — the local
 * recipe's mutable state is per PR, so overlapping rounds clobber each
 * other. Verified heads stay dedupable as a list, not just the latest.
 *
 * 日本語
 * いずれかの検証済みエントリがその head を記録していれば、その head にはすでに答えがある。
 * また、その PR でいずれかのラウンドが実行中なら、新しいラウンドは待たなければならない —
 * ローカル手順の可変状態は PR 単位なので、重なったラウンドは互いを壊す。検証済み head は
 * 最新のものだけでなくリストとして重複排除できる状態に保たれる。
 * 【補足】戻り値は重複理由の文字列ユニオン（Java の enum 代わり）:
 *   'verified'（検証済み）/ 'in-flight'（他ラウンド実行中）/ 'not-covered'（再試行上限に達した終端 head）/
 *   null（重複なし＝開始してよい）。startRound() が開始可否の判定に使う。
 */
export function duplicateHead(existing, head) {
  if (!existing) return null;
  if (verifiedEntries(existing).some((entry) => sameCommit(entry.head, head))) {
    return 'verified';
  }
  if (inFlightEntries(existing).length > 0) return 'in-flight';
  // A terminal deferred head (repeated inconclusive) must not re-open the
  // retry loop the cap exists to close: a redelivered event for it is
  // refused, not started. A live round above still wins. The tombstone
  // carries the retry count too, so a terminal head stays terminal even
  // after a newer push supersedes it out of the deferred list (R11-2).
  // 終端となった保留 head（inconclusive の繰り返し）は、上限が閉じるために存在する再試行ループを
  // 再び開いてはならない: その head への再配信イベントは開始せずに拒否する。上の実行中ラウンドの
  // 判定がこれより優先される。墓標（tombstone: 消したエントリの痕跡）も再試行回数を持つので、
  // 新しい push に置き換えられて保留リストから外れた後でも、終端 head は終端のままになる（R11-2）。
  const preserved = preservedEntry(existing, head);
  if (
    deferredEntries(existing).some(
      (entry) => sameCommit(entry.head, head) && isNotCovered(entry),
    ) ||
    (preserved !== null && preserved.retries >= 2)
  ) {
    return 'not-covered';
  }
  return null;
}

/** Deferred heads: refused by one-round-per-PR, awaiting the next round. */
// 保留 head: 「PR ごとに 1 ラウンド」の制約で拒否され、次のラウンドを待っている head。
function deferredEntries(existing) {
  return Array.isArray(existing?.deferredHeads)
    ? existing.deferredHeads.filter(hasHead)
    : [];
}

/**
 * Push-order hints for released heads. A release removes the head from both
 * lists, so a recovery restart would otherwise find no entry and mint a fresh
 * maximum seq — superseding heads pushed AFTER the released one. The hint
 * preserves the released head's original seq so the restart keeps its place.
 * It is NOT a deferred entry: the released head is not named as awaiting.
 *
 * 日本語
 * 解放された head の push 順のヒント。解放はその head を両方のリスト（実行中・保留）から
 * 取り除くので、そのままだと復旧のための再開始がエントリを見つけられず、新しい最大 seq を
 * 発行してしまう — その結果、解放された head より後に push された head を置き換えて（supersede）
 * しまう。このヒントは解放された head の元の seq を保存し、再開始が元の位置を保てるようにする。
 * これは保留エントリではない: 解放された head が「ラウンド待ち」として通知されることはない。
 */
function releasedEntries(existing) {
  return Array.isArray(existing?.releasedHeads)
    ? existing.releasedHeads.filter(hasHead)
    : [];
}

/**
 * A head's preserved push-order position and retry count, from either hint:
 * a released head (releasedHeads) or a head the supersede filter retired
 * (retiredSeqs). BOTH entry paths — start and deferral — must consult this,
 * or a redelivered/restarted head mints a fresh maximum and retires the newer
 * pending head's only delivery (R10-1, R11-2). The tombstone carries the
 * retry count too, so a terminal head stays terminal across a supersede.
 *
 * 日本語
 * head の保存された push 順位置と再試行回数を、2 種類のヒントのどちらかから取得する:
 * 解放された head（releasedHeads）か、supersede フィルターで退役させられた head（retiredSeqs）。
 * 開始と保留の両方の経路がこれを参照しなければならない。さもないと、再配信・再開始された head が
 * 新しい最大 seq を発行し、より新しい保留 head の唯一の配信を退役させてしまう（R10-1, R11-2）。
 * 墓標は再試行回数も持つので、終端 head は supersede をまたいでも終端のまま。
 * 【補足】戻り値: { seq, retries }（見つからなければ null）。
 */
function preservedEntry(existing, head) {
  const released = releasedEntries(existing).find((entry) =>
    sameCommit(entry.head, head),
  );
  if (released) {
    return { seq: released.seq ?? null, retries: released.retries ?? 0 };
  }
  const map = existing?.retiredSeqs;
  if (map && typeof map === 'object') {
    for (const [h, value] of Object.entries(map)) {
      if (!sameCommit(h, head)) continue;
      // Older tombstones stored a bare seq; accept both shapes.
      // 古い墓標は seq の数値だけを保存していた。両方の形を受け付ける。
      return value !== null && typeof value === 'object'
        ? { seq: value.seq ?? null, retries: value.retries ?? 0 }
        : { seq: value, retries: 0 };
    }
  }
  return null;
}

/** GitHub repo slugs are case-insensitive; compare canonically so a casing
 * variant cannot wedge the state with a false ownership refusal. An omitted
 * repo (null) never matches a recorded one — the guard still fires. */
// GitHub のリポジトリ名（owner/repo）は大文字小文字を区別しない。正規化して比較し、
// 大文字小文字の違いだけで「別リポジトリ」と誤って拒否され状態が詰まることを防ぐ。
// 省略された repo（null）は記録済みのものと決して一致しない — ガードは引き続き発動する。
const sameRepo = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Monotonic event sequence: a start of a genuinely new head and every first
 * deferral consume one, in arrival (push) order; a start answering an
 * already-deferred head (or a released-head restart) keeps that entry's seq
 * instead. The supersede filter and the "newest one" naming key on it — never
 * on the write clock, which would let a head re-deferred by an inconclusive
 * completion outrank heads pushed after it. The high-water mark persists in
 * the state so a completed round's seq is never reused. Legacy entries carry
 * no seq; they sort first and are never superseded.
 *
 * 日本語
 * 単調増加するイベント番号: 真に新しい head の開始と、すべての初回保留が、到着（push）順に
 * 1 つずつ消費する。すでに保留済みの head に応える開始（または解放済み head の再開始）は、
 * 代わりにそのエントリの seq を引き継ぐ。supersede フィルターと「最新の 1 つ」の通知はこれを
 * キーにする — 書き込み時刻をキーにすると、inconclusive の完了で再保留された head が、
 * その後に push された head より上位になってしまうため。最大値（high-water mark）は状態に
 * 永続化されるので、完了したラウンドの seq が再利用されることはない。旧エントリは seq を持たず、
 * 先頭にソートされ、決して置き換えられない。
 * 【補足】seqCounter と、現存する保留・実行中エントリの seq の最大値 + 1 を返す。
 */
function nextSeq(existing) {
  const seqs = [
    existing?.seqCounter ?? 0,
    ...deferredEntries(existing).map((entry) => entry.seq ?? 0),
    ...inFlightEntries(existing).map((entry) => entry.seq ?? 0),
  ];
  return Math.max(0, ...seqs) + 1;
}

// 【補足】seq の昇順に並べる比較関数。seq の無い旧エントリは -1 扱いで先頭に来る。
const bySeq = (a, b) => (a.seq ?? -1) - (b.seq ?? -1);

/** A deferred head is terminal after a second inconclusive completion. */
// 保留 head は 2 回目の inconclusive 完了で終端になる（もう自動で再試行しない）。
const isNotCovered = (entry) => (entry.retries ?? 0) >= 2;

// 【補足】`--start` の本体。指定 head のラウンド開始を登録する。
// 処理の流れ:
//   1. ロックを取り、状態を読む
//   2. 別リポジトリの状態なら { repoMismatch } を返す（終了コード 3）
//   3. duplicateHead() で重複判定。重複なら開始せずに { duplicate, blockedBy } を返す。
//      ただし「他 head のラウンド実行中」が理由なら、この head を deferredHeads に記録してから返す
//   4. 重複でなければ seq を決め、この head より古い保留 head を退役させ（retiredSeqs に記録）、
//      新しい登録ノンス付きの実行中エントリを書き込む
// `{ pr, head, ... }` は引数オブジェクトの分割代入。now は時刻注入用（テストで固定時刻を渡す）。
export function startRound(
  stateRoot,
  { pr, head, round, artifactDir, repo },
  now = new Date(),
) {
  return withStateLock(stateRoot, pr, () => {
    const existing = readState(stateRoot, pr);
    // The state file is keyed by PR number alone; a same-numbered PR of
    // another repository must not dedup against this one's answers. An
    // omitted --repo does not disarm the guard once a repo is recorded.
    // 状態ファイルは PR 番号だけをキーにしている。別リポジトリの同じ番号の PR が、
    // このリポジトリの回答に対して重複排除されてはならない。一度 repo が記録されたら、
    // --repo を省略してもガードは外れない。
    if (existing?.repo && !sameRepo(repo, existing.repo)) {
      return {
        repoMismatch: true,
        recorded: existing.repo,
        path: statePath(stateRoot, pr),
      };
    }
    const duplicate = duplicateHead(existing, head);
    if (duplicate) {
      // A head refused because another head's round is in flight is
      // recorded as deferred, not dropped: the probe's cursor already
      // advanced past it, so no second event will arrive. --complete prints
      // the deferred heads and the watch prompt starts the latest one. A
      // redelivery of the in-flight head itself needs no deferred entry —
      // the running round answers it.
      // 他 head のラウンドが実行中のために拒否された head は、捨てずに保留として記録する:
      // probe のカーソルはすでにそれを通り過ぎているので、2 回目のイベントは来ないため。
      // --complete が保留 head を出力し、watch のプロンプトが最新のものを開始する。
      // 実行中の head 自身の再配信には保留エントリは不要 — 実行中のラウンドがそれに答えるため。
      const blocker = inFlightEntries(existing)[0]?.head ?? null;
      if (duplicate === 'in-flight' && !sameCommit(blocker, head)) {
        // A redelivery updates the entry in place, keeping its original
        // seq (push order) and retry count; a first deferral consumes the
        // next seq. A seq-less legacy entry stays seq-less — handing it
        // the highest seq would present an older head as the newest push.
        // The list is kept in seq order so the tail is the newest push,
        // not the newest write.
        // 再配信はエントリをその場で更新し、元の seq（push 順）と再試行回数を保持する。
        // 初回保留は次の seq を消費する。seq 無しの旧エントリは seq 無しのまま — 最大の seq を
        // 与えると、古い head を最新の push として見せてしまうため。リストは seq 順に保ち、
        // 末尾が「最新の書き込み」ではなく「最新の push」になるようにする。
        const prior = deferredEntries(existing);
        const at = prior.findIndex((e) => sameCommit(e.head, head));
        // A released head redelivered while another round is in flight is a
        // first deferral (at < 0); it keeps its released position and count
        // just like a retired head does (R10-1, R11-2).
        // 別ラウンド実行中に再配信された解放済み head は初回保留（at < 0）扱いだが、退役した head と
        // 同様に、解放時の位置と回数を保持する（R10-1, R11-2）。
        const preserved = preservedEntry(existing, head);
        const entry = {
          head,
          round,
          artifactDir,
          deferredAt:
            at >= 0
              ? (prior[at].deferredAt ?? now.toISOString())
              : now.toISOString(),
          // A hint with an unknown (null) seq is still a hint: propagate the
          // null so a seq-less legacy head stays seq-less, rather than
          // minting a maximum that retires a newer deferral (R12 R10-1).
          // 不明（null）の seq を持つヒントもヒントである: null をそのまま引き継ぎ、seq 無しの旧 head を
          // seq 無しのままにする。最大値を発行して、より新しい保留を退役させてしまわないため（R12 R10-1）。
          seq:
            at >= 0
              ? prior[at].seq
              : preserved
                ? (preserved.seq ?? null)
                : nextSeq(existing),
          retries:
            at >= 0 ? (prior[at].retries ?? 0) : (preserved?.retries ?? 0),
        };
        const deferred = (
          at >= 0
            ? prior.map((e, i) => (i === at ? entry : e))
            : [...prior, entry]
        ).sort(bySeq);
        const state = deriveView({
          ...(existing ?? {}),
          pr,
          repo: repo ?? existing?.repo ?? null,
          verifiedHeads: verifiedEntries(existing),
          inFlightHeads: inFlightEntries(existing),
          deferredHeads: deferred,
          seqCounter: Math.max(existing?.seqCounter ?? 0, entry.seq ?? 0),
        });
        writeState(stateRoot, pr, state);
      }
      return {
        duplicate,
        blockedBy: inFlightEntries(existing)[0]?.head ?? null,
        path: statePath(stateRoot, pr),
      };
    }
    const startedAt = now.toISOString();
    // A start supersedes every deferred head with a lower seq — whether
    // or not the started head was itself deferred: events arrive in push
    // order, so an older deferred head would spend a full round on a
    // commit the started one already contains. Legacy entries without a
    // seq are never superseded, and a legacy head being started stays
    // seq-less so it cannot present itself as the newest push. The marker
    // carries the seq and retry count so an inconclusive completion can
    // re-defer the head at its original push-order position.
    //
    // 日本語
    // 開始は、seq がより小さいすべての保留 head を置き換える（開始した head 自身が保留されていたか
    // どうかに関係なく）: イベントは push 順に届くので、古い保留 head は、開始した head がすでに
    // 含んでいるコミットのために丸 1 ラウンドを費やすことになるため。seq を持たない旧エントリは
    // 決して置き換えられず、開始される旧 head は seq 無しのままにして、最新の push を装えないようにする。
    // マーカーは seq と再試行回数を持つので、inconclusive 完了時に元の push 順位置へ再保留できる。
    // 【補足】例: 保留が [A(seq1), B(seq2)] で C(seq3) を開始 → A, B は C に含まれるので保留から外し、
    // retiredSeqs に墓標として残す。
    const priorDeferred = deferredEntries(existing);
    const own = priorDeferred.find((entry) => sameCommit(entry.head, head));
    // A recovery restart of a released head, or a redelivery of a retired
    // head, keeps its original push-order position (either hint); minting a
    // fresh maximum here would supersede heads pushed after it (R10-1). A
    // hint with an unknown (null) seq is still a hint — propagate the null
    // so a seq-less legacy head stays seq-less (R12 R10-1). A genuinely new
    // head (no hint) consumes the next seq.
    // 解放済み head の復旧再開始や、退役済み head の再配信は、元の push 順位置を保つ（どちらのヒントでも）。
    // ここで新しい最大値を発行すると、その後に push された head を置き換えてしまう（R10-1）。
    // 不明（null）の seq を持つヒントもヒント — null を引き継ぎ、seq 無しの旧 head を seq 無しのままにする
    // （R12 R10-1）。真に新しい head（ヒント無し）は次の seq を消費する。
    const preserved = preservedEntry(existing, head);
    const seq = own
      ? (own.seq ?? null)
      : preserved
        ? (preserved.seq ?? null)
        : nextSeq(existing);
    const deferredHeads = priorDeferred
      .filter(
        (entry) =>
          !sameCommit(entry.head, head) &&
          (entry.seq == null || entry.seq > (seq ?? 0)),
      )
      .sort(bySeq);
    // Remember the push-order seq AND retry count of every head this start
    // retires, so a later redelivery restores its position and a terminal
    // head stays terminal (R10-34, R11-2). The started head's own tombstone
    // is consumed.
    // この開始が退役させるすべての head の push 順 seq と再試行回数を記憶し、後の再配信で位置を
    // 復元でき、終端 head が終端のままになるようにする（R10-34, R11-2）。開始した head 自身の墓標は消費する。
    const retiredSeqs = {};
    for (const [h, value] of Object.entries(existing?.retiredSeqs ?? {})) {
      if (!sameCommit(h, head)) retiredSeqs[h] = value;
    }
    if (seq != null) {
      for (const entry of priorDeferred) {
        if (
          !sameCommit(entry.head, head) &&
          entry.seq != null &&
          entry.seq <= seq
        ) {
          retiredSeqs[entry.head] = {
            seq: entry.seq,
            retries: entry.retries ?? 0,
          };
        }
      }
    }
    const state = deriveView({
      pr,
      repo: repo ?? existing?.repo ?? null,
      verifiedHeads: verifiedEntries(existing),
      inFlightHeads: [
        {
          head,
          round,
          // 【補足】この登録を一意に識別するノンス。--complete / --release や承認時の照合に使う。
          registrationNonce: randomUUID(),
          artifactDir,
          startedAt,
          seq,
          retries: own?.retries ?? preserved?.retries ?? 0,
        },
      ],
      deferredHeads,
      // The hint is consumed by the restart it informed.
      // ヒントは、それを使った再開始によって消費される。
      releasedHeads: releasedEntries(existing).filter(
        (entry) => !sameCommit(entry.head, head),
      ),
      retiredSeqs,
      round,
      artifactDir,
      startedAt,
      seqCounter: Math.max(existing?.seqCounter ?? 0, seq ?? 0),
    });
    return { path: writeState(stateRoot, pr, state), state };
  });
}

// 【補足】`--complete` の本体。ラウンドの判定（verdict）を記録し、実行中マーカーを外す。
// 次のいずれかなら書き込まずに理由付きのオブジェクトを返す（CLI では終了コード 3）:
//   repoMismatch（別リポジトリ）/ staleCompletion（別ラウンドがすでに判定済み）/
//   roundMismatch（実行中マーカーの round 不一致）/ registrationMismatch（ノンス不一致）/
//   unregistered（実行中マーカーも以前の判定も無い）
// 正常時は verified / deferred / inFlight を更新して書き込み、残っている保留 head を呼び出し側へ返す。
export function completeRound(
  stateRoot,
  { pr, head, round, verdict, commentId, artifactDir, repo, registrationNonce },
  now = new Date(),
) {
  return withStateLock(stateRoot, pr, () => {
    const existing = readState(stateRoot, pr);
    // Same cross-repository guard as --start: a same-numbered PR of
    // another repository must not file a verdict into this one's state.
    // --start と同じリポジトリ間ガード: 別リポジトリの同じ番号の PR が、このリポジトリの状態に
    // 判定を記録してはならない。
    if (existing?.repo && !sameRepo(repo, existing.repo)) {
      return {
        repoMismatch: true,
        recorded: existing.repo,
        path: statePath(stateRoot, pr),
      };
    }
    const completedAt = now.toISOString();
    // A different round already answered for this head: a stale completion
    // must not replace the newer verdict and commentId with its own.
    // この head にはすでに別のラウンドが答えている: 古い完了が、より新しい判定と commentId を
    // 自分のもので上書きしてはならない。
    const prior = verifiedEntries(existing).find((entry) =>
      sameCommit(entry.head, head),
    );
    if (prior && prior.round != null && prior.round !== round) {
      return {
        staleCompletion: true,
        recordedRound: prior.round,
        path: statePath(stateRoot, pr),
      };
    }
    const flights = inFlightEntries(existing);
    // Match the round too: a stale round completing after its marker was
    // released and a newer round for the same head started must not erase
    // the replacement's marker. Migrated entries carry round null and
    // match by head alone.
    // round も照合する: マーカーが解放され同じ head の新しいラウンドが開始された後に古いラウンドが
    // 完了しても、置き換え先のマーカーを消してはならない。移行されたエントリは round が null で、
    // head だけで照合する。
    const ownFlight = flights.find(
      (entry) =>
        sameCommit(entry.head, head) &&
        (entry.round == null || entry.round === round),
    );
    // A marker for this head exists but belongs to another round: the
    // completion's --round must repeat the --start value, and a mismatch
    // is a refusal, not a success line that strands the real marker.
    // この head のマーカーは存在するが、別のラウンドのものである: 完了時の --round は --start の値を
    // 繰り返さなければならず、不一致は拒否とする。成功扱いにして本物のマーカーを置き去りにしない。
    if (!ownFlight) {
      const foreign = flights.find((entry) => sameCommit(entry.head, head));
      if (foreign) {
        return {
          roundMismatch: true,
          recordedRound: foreign.round,
          path: statePath(stateRoot, pr),
        };
      }
    }
    // 【補足】ノンス照合の対象は、実行中マーカー（無ければ以前の判定エントリ）。ノンスを持つ登録なら
    // 渡されたノンスとの完全一致を要求する（遅れて届いた古い登録による上書きを防ぐ）。
    const registration = ownFlight ?? prior;
    if (
      registration?.registrationNonce !== undefined &&
      registration.registrationNonce !== registrationNonce
    ) {
      return {
        registrationMismatch: true,
        path: statePath(stateRoot, pr),
      };
    }
    // A verdict needs a head some round actually ran: an in-flight marker
    // or an earlier verdict. A deferred entry is NOT a registration — a
    // deferred head was refused because another round was in flight, so
    // completing it would permanently dedup a commit no round reviewed.
    // A deferred head must be started (which clears its entry) before it
    // can be completed; a replayed inconclusive completion, whose marker
    // is already released, is refused here too instead of counting a
    // second retry.
    //
    // 日本語
    // 判定には、実際にどこかのラウンドが実行した head が必要: 実行中マーカーか以前の判定。
    // 保留エントリは登録ではない — 保留 head は別ラウンドが実行中だったために拒否されたもので、
    // それを完了させると、どのラウンドもレビューしていないコミットを永久に重複排除してしまう。
    // 保留 head は完了する前に開始（それによりエントリが消える）しなければならない。
    // マーカーがすでに解放された、再送された inconclusive 完了もここで拒否され、2 回目の再試行には数えない。
    if (!ownFlight && !prior) {
      return { unregistered: true, path: statePath(stateRoot, pr) };
    }
    // A replayed completion has no in-flight marker left; fall back to the
    // head's own prior verdict so the retry preserves the recorded artifact
    // directory and comment link instead of nulling them.
    // 再送された完了には実行中マーカーが残っていない。head 自身の以前の判定にフォールバックし、
    // 再試行で記録済みの成果物ディレクトリとコメントリンクを null で消さずに保つ。
    const dir =
      artifactDir ?? ownFlight?.artifactDir ?? prior?.artifactDir ?? null;
    // An inconclusive round reached no verdict: it releases its marker but
    // is not filed as verified, so the head stays startable.
    // inconclusive のラウンドは判定に至らなかった: マーカーは解放するが検証済みとしては記録しないので、
    // その head は再び開始可能なまま。
    const verified =
      verdict === 'inconclusive'
        ? verifiedEntries(existing)
        : [
            ...verifiedEntries(existing).filter(
              (entry) => !sameCommit(entry.head, head),
            ),
            {
              head,
              round,
              verdict,
              commentId: commentId ?? prior?.commentId ?? null,
              artifactDir: dir,
              registrationNonce: registration.registrationNonce,
              completedAt,
            },
          ];
    // A completed head no longer awaits a round. An inconclusive
    // completion files no verdict: its head is re-deferred so a later
    // command names it again (the probe's cursor already advanced in the
    // start call, so no second event arrives) — unless an earlier round
    // already verified it, in which case the head keeps that verdict and
    // its dedup, and is not re-deferred. The re-defer carries the marker's
    // seq back onto the entry so the head keeps its push-order position
    // instead of outranking heads pushed after it; a seq-less legacy head
    // stays seq-less so it sorts first and is never presented as newest.
    // The re-defer counts the retry: a second inconclusive makes the head
    // terminal (not covered).
    //
    // 日本語
    // 完了した head はもうラウンドを待たない。inconclusive の完了は判定を記録しない: その head は
    // 再保留され、後のコマンドが再び通知する（probe のカーソルは開始時にすでに進んでいるので、
    // 2 回目のイベントは来ない）— ただし、以前のラウンドがすでに検証済みにしていれば、その head は
    // その判定と重複排除を保ち、再保留されない。再保留はマーカーの seq をエントリに戻すので、head は
    // push 順位置を保ち、その後に push された head より上位にはならない。seq 無しの旧 head は seq 無しの
    // ままで先頭にソートされ、最新として通知されることはない。再保留は再試行を数える: 2 回目の
    // inconclusive でその head は終端（カバーされない）になる。
    // 【補足】分岐のまとめ:
    //   - inconclusive かつ以前の判定あり → 保留リストは変更しない（keptVerdict = true）
    //   - inconclusive で以前の判定なし → この head を retries+1 で保留リストに戻す
    //   - それ以外（通常の判定）→ この head を保留リストから外す（下の else）
    let deferred;
    let keptVerdict = false;
    let seqCounter = existing?.seqCounter ?? 0;
    if (verdict === 'inconclusive') {
      if (prior) {
        keptVerdict = true;
        deferred = deferredEntries(existing);
      } else {
        const priorDeferred = deferredEntries(existing);
        const ownDeferred = priorDeferred.find((entry) =>
          sameCommit(entry.head, head),
        );
        const seq = ownFlight?.seq ?? ownDeferred?.seq ?? null;
        deferred = priorDeferred.filter(
          (entry) => !sameCommit(entry.head, head),
        );
        deferred.push({
          head,
          round,
          artifactDir: dir,
          deferredAt: ownDeferred?.deferredAt ?? completedAt,
          seq,
          retries: (ownFlight?.retries ?? ownDeferred?.retries ?? 0) + 1,
        });
        deferred.sort(bySeq);
        seqCounter = Math.max(existing?.seqCounter ?? 0, seq ?? 0);
      }
    } else {
      deferred = deferredEntries(existing).filter(
        (entry) => !sameCommit(entry.head, head),
      );
    }
    const state = deriveView({
      ...(existing ?? {}),
      pr,
      verifiedHeads: verified,
      inFlightHeads: ownFlight
        ? flights.filter((entry) => entry !== ownFlight)
        : flights,
      deferredHeads: deferred,
      round,
      artifactDir: dir,
      startedAt: existing?.startedAt ?? null,
      completedAt,
      seqCounter,
    });
    return {
      path: writeState(stateRoot, pr, state),
      state,
      deferred,
      keptVerdict,
      artifactDir: dir,
    };
  });
}

/**
 * Recovery for a round that died after --start: without it the head stays
 * in flight forever, every later fire exits 3, and the skill forbids the
 * hand-edit that used to be the escape hatch. Mirrors the watch gate's
 * --release for a dead claim. The head is mandatory and must prefix-match
 * an in-flight entry, so one round can never release another's marker —
 * liveness is not something the helper can test. A supplied --round must
 * match the marker's round: a retried recovery of a dead round must not
 * delete the live marker of a newer round that restarted the same head.
 *
 * 日本語
 * `--start` の後に死んだラウンドの復旧手段: これが無いと head は永遠に実行中のままになり、
 * 以降のすべての起動が終了コード 3 で終わる。しかもスキルは、かつての逃げ道だった手編集を禁止している。
 * watch gate の、死んだ claim に対する --release に倣ったもの。head の指定は必須で、実行中エントリと
 * 前方一致しなければならないので、あるラウンドが別ラウンドのマーカーを解放することは決してない —
 * 生存確認（liveness）はこのヘルパーには検査できないため。--round を渡した場合はマーカーの round と
 * 一致しなければならない: 死んだラウンドの復旧を再試行したときに、同じ head を再開始した新しい
 * ラウンドの生きたマーカーを消してはならないため。
 * 【補足】解放した head は releasedHeads に元の seq・再試行回数とともに記録され（preservedEntry() 参照）、
 * 戻り値の deferred（残っている保留 head）は CLI が「次に開始すべき head」として出力する。
 */
export function releaseRound(
  stateRoot,
  { pr, head, round, repo, registrationNonce },
) {
  return withStateLock(stateRoot, pr, () => {
    const existing = readState(stateRoot, pr);
    if (existing?.repo && !sameRepo(repo, existing.repo)) {
      return {
        repoMismatch: true,
        recorded: existing.repo,
        path: statePath(stateRoot, pr),
      };
    }
    const flights = inFlightEntries(existing);
    const entry = flights.find((candidate) => sameCommit(candidate.head, head));
    if (!entry) {
      // No marker at all is a refusal, not a silent success: a release
      // aimed at the wrong state root must not read as recovery.
      // マーカーが全く無い場合も黙って成功にせず拒否する: 間違った state root に向けた解放を
      // 復旧成功と見なしてはならない。
      return flights.length > 0
        ? { mismatch: true, recorded: flights.map((f) => f.head).join(', ') }
        : { released: false, noMarker: true };
    }
    // Migrated markers carry round null and match by head alone.
    // 移行されたマーカーは round が null で、head だけで照合する。
    if (round != null && entry.round != null && entry.round !== round) {
      return {
        roundMismatch: true,
        recordedRound: entry.round,
        path: statePath(stateRoot, pr),
      };
    }
    if (
      entry.registrationNonce !== undefined &&
      entry.registrationNonce !== registrationNonce
    ) {
      return { registrationMismatch: true, path: statePath(stateRoot, pr) };
    }
    const deferred = deferredEntries(existing).filter(
      (candidate) => !sameCommit(candidate.head, head),
    );
    const state = deriveView({
      ...(existing ?? {}),
      pr,
      verifiedHeads: verifiedEntries(existing),
      inFlightHeads: flights.filter(
        (candidate) => !sameCommit(candidate.head, head),
      ),
      deferredHeads: deferred,
      // Preserve the released head's push-order position so a recovery
      // restart keeps its place instead of superseding newer deferrals.
      // 解放した head の push 順位置を保存し、復旧の再開始が、より新しい保留を置き換えずに
      // 元の位置を保てるようにする。
      releasedHeads: [
        ...releasedEntries(existing).filter(
          (candidate) => !sameCommit(candidate.head, head),
        ),
        {
          head: entry.head,
          seq: entry.seq ?? null,
          retries: entry.retries ?? 0,
        },
      ],
    });
    writeState(stateRoot, pr, state);
    return {
      released: true,
      head: entry.head,
      startedAt: entry.startedAt,
      // A killed round's deferred heads must not wait for a later round's
      // completion to become visible: the release is their next delivery.
      // 強制終了されたラウンドの保留 head は、後のラウンドの完了まで見えないままであってはならない:
      // この解放が、それらの次の配信の機会になる。
      deferred,
    };
  });
}

// 【補足】--help や使い方エラー時に表示するヘルプ文（文字列リテラルのため英語のまま）。要旨:
// - 登録（--start）は prepare（scripts/verify-pr-prepare.mjs）より前に行う（R17-2）。そのため
//   --start の --artifact-dir は任意で、成果物ディレクトリは --complete 時に記録する。
// - 実際の開始ごとに registrationNonce が発行・表示される。コメント承認・--complete・--release は
//   その値を --registration-nonce で正確に繰り返す必要がある（ノンス無しは旧形式の移行経路のみ）。
// - --start は検証済み・実行中なら終了コード 3。別ラウンド実行中に拒否された head は保留として記録される。
// - --verdict inconclusive は検証済みにせず再保留し、2 回目で終端（not covered）になる。
// - 壊れた状態ファイルは書き直さず終了コード 1。--state-root は絶対パス必須。既定 root が git
//   リポジトリでなければ終了コード 2。
const HELP = `Usage:
  node verify-pr-watch-state.mjs <pr> --start --head <oid> --round <n> [--artifact-dir <dir>] [--repo <owner>/<repo>] [--state-root <dir>]
  node verify-pr-watch-state.mjs <pr> --complete --head <oid> --round <n> --verdict <word> [--registration-nonce <nonce>] [--comment-id <id>] [--artifact-dir <dir>] [--repo <owner>/<repo>] [--state-root <dir>]
  node verify-pr-watch-state.mjs <pr> --release --head <oid> [--round <n>] [--registration-nonce <nonce>] [--repo <owner>/<repo>] [--state-root <dir>]

Owns .qwen/tmp/verify-pr-watch-<pr>.json so rounds never hand-write it.
Register with --start AHEAD of prepare (R17-2): --artifact-dir is optional on
--start because prepare has not printed the directory yet; a round killed in
the prepare window then leaves a recoverable in-flight marker, not a silently
dropped head. Record the directory prepare printed at --complete
(--artifact-dir <dir>). A completion that omits it inherits the in-flight
marker's directory when the start carried one, else an earlier verdict's
directory for the same head, else none — a non-inconclusive verdict that
resolves to none warns that it has no evidence directory. Each actual start
allocates and prints registrationNonce; a comment approval must match the
current registration's value. The flag is REQUIRED for nonce-bearing
registrations: it is shown in brackets only for the explicit legacy no-nonce
migration path. Repeat that exact value with --registration-nonce on
--complete and --release so a delayed call cannot consume a replacement
registration or replay over its verdict. No nonce is inferred from current
state for the owner of the call. A persisted watch that predates the flag
must recover by passing, explicitly, the nonce printed by that exact --start;
if its output is lost, read the matching inFlightHeads entry (or the
verifiedHeads entry after completion) in its own trusted state file, then
place that identity on --complete/--release. That recovery never grants
missing/stale identities permission to consume a replacement registration.
Only legacy entries without a stored nonce may use the explicit no-nonce
migration path. Completion or release consumes the live marker, so a later
start needs a fresh marked approval rather than replaying the old comment.
--start exits 3 when the head is already verified or any round is in flight
for the PR (one round per PR). Every verb exits 3 when the state belongs to
another repo (a PR number is only unique within its repository); an omitted
--repo does not disarm the guard once a repo is recorded.
A head refused while another round runs is recorded as deferred; --complete
and --release name the deferred heads so the caller can start the latest
one. --complete must repeat the --start round: a mismatch, or a completion
from a round older than the one already answered for the head, is refused
(exit 3), as is a head with no in-flight marker and no earlier verdict — a
deferred head must be started before it can be completed.
--verdict inconclusive releases the marker without filing the head as
verified and re-defers the head for the next round (a head that already
keeps an earlier verdict is not re-deferred); a second inconclusive makes
the head terminal — it is named as not covered, not as awaiting a round.
--release removes only the named head's in-flight entry; a head with no
entry is refused (exit 3), including when no markers exist at all, and a
supplied --round must match the marker's round so a retried recovery cannot
delete a newer round's live marker. A corrupt state file is refused (exit 1), never
silently rewritten. --state-root must be an absolute path; the default is
the main worktree of the clone the script lives in, and a default root that
git does not recognise as a repository is refused (exit 2) — pass
--state-root explicitly.

Exit codes: 0 written, 1 I/O error, 2 usage, 3 duplicate / in flight / lock.
`;

// 【補足】コマンドライン引数を解析・検証し、オプションのオブジェクトを返す。不正なら Error を投げ、
// main() がそれを捕まえて終了コード 2（使い方の誤り）にする。
// `argv[++i]` は「次の要素を値として読み、i を進める」定番の書き方。値が無いと undefined になる。
function parseArgs(argv) {
  const out = {
    pr: null,
    start: false,
    complete: false,
    release: false,
    head: null,
    round: null,
    verdict: null,
    commentId: null,
    artifactDir: null,
    repo: null,
    stateRoot: null,
    registrationNonce: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--start') out.start = true;
    else if (arg === '--complete') out.complete = true;
    else if (arg === '--release') out.release = true;
    else if (arg === '--head') out.head = argv[++i];
    else if (arg === '--round') out.round = Number(argv[++i]);
    else if (arg === '--verdict') out.verdict = argv[++i];
    else if (arg === '--comment-id') out.commentId = argv[++i];
    else if (arg === '--artifact-dir') out.artifactDir = argv[++i];
    else if (arg === '--repo') out.repo = argv[++i];
    else if (arg === '--state-root') out.stateRoot = argv[++i];
    else if (arg === '--registration-nonce') out.registrationNonce = argv[++i];
    else if (!arg.startsWith('-') && out.pr === null) out.pr = Number(arg);
    else throw new Error(`unknown argument ${arg}\n\n${HELP}`);
  }
  if (!Number.isInteger(out.pr) || out.pr <= 0) {
    throw new Error(`a positive PR number is required\n\n${HELP}`);
  }
  if ([out.start, out.complete, out.release].filter(Boolean).length !== 1) {
    throw new Error(
      `exactly one of --start / --complete / --release is required\n\n${HELP}`,
    );
  }
  if (!OID.test(out.head ?? '')) {
    throw new Error(
      `--head is required and must be a 7-40 character hex OID\n\n${HELP}`,
    );
  }
  // --start and --complete require a round; --release may omit it
  // (head-only release). A supplied value must be a positive integer on
  // every verb, so a malformed release --round surfaces as a usage error,
  // not a stale-round state conflict.
  // --start と --complete は round が必須。--release は省略できる（head だけでの解放）。
  // 渡された値はどの動詞でも正の整数でなければならず、不正な release の --round は古いラウンドの
  // 状態競合ではなく使い方の誤りとして表に出る。
  // 【補足】Number('abc') は NaN になり Number.isInteger で弾かれる。
  if (!out.release && out.round === null) {
    throw new Error(`--round must be a positive integer\n\n${HELP}`);
  }
  if (out.round !== null && (!Number.isInteger(out.round) || out.round <= 0)) {
    throw new Error(`--round must be a positive integer\n\n${HELP}`);
  }
  // --artifact-dir is optional on --start: registration runs ahead of prepare
  // (R17-2), before the directory exists. The directory is recorded at
  // --complete; a start that already knows it may still pass it.
  // A valueless or empty --artifact-dir on --complete would blank the
  // recorded directory ('' is not null, so the ?? fallback never fires);
  // reject it like every sibling flag.
  //
  // 日本語
  // --start の --artifact-dir は任意: 登録は prepare より前（R17-2）、ディレクトリが存在する前に
  // 実行されるため。ディレクトリは --complete で記録する。すでに分かっている開始は渡してもよい。
  // --complete に値なし・空の --artifact-dir を渡すと記録済みディレクトリが空になってしまう
  // （'' は null ではないので ?? のフォールバックが働かない）。他のフラグと同様に拒否する。
  if (
    out.artifactDir !== null &&
    (typeof out.artifactDir !== 'string' || out.artifactDir.trim() === '')
  ) {
    throw new Error(`--artifact-dir must not be empty\n\n${HELP}`);
  }
  if (out.complete && !VERDICTS.includes(out.verdict)) {
    throw new Error(
      `--verdict must be one of ${VERDICTS.join(' | ')}\n\n${HELP}`,
    );
  }
  // A trailing --state-root with no value is undefined, not null: reject it
  // here so it surfaces as a usage error, not a native TypeError. A
  // relative value would resolve against the caller's cwd — the hazard the
  // script-clone default exists to prevent — so require an absolute path.
  // 値の無い末尾の --state-root は null ではなく undefined になる: ここで拒否し、ネイティブの
  // TypeError ではなく使い方の誤りとして表に出す。相対パスは呼び出し側の cwd 基準で解決されて
  // しまう — それこそスクリプトのクローンを既定値にしている理由の危険 — ので、絶対パスを要求する。
  if (
    out.stateRoot !== null &&
    (typeof out.stateRoot !== 'string' || out.stateRoot.trim() === '')
  ) {
    throw new Error(`--state-root must not be empty\n\n${HELP}`);
  }
  if (out.stateRoot !== null && !isAbsolute(out.stateRoot)) {
    throw new Error(`--state-root must be an absolute path\n\n${HELP}`);
  }
  // 【補足】ノンスは --start で発行されるものなので、--start に渡すのは誤り。--complete/--release では
  // 空でない文字列である必要がある。
  if (
    out.registrationNonce !== null &&
    (out.start ||
      typeof out.registrationNonce !== 'string' ||
      out.registrationNonce.trim() === '')
  ) {
    throw new Error(
      `--registration-nonce must be a non-empty value on --complete or --release\n\n${HELP}`,
    );
  }
  // --repo is persisted as the PR's permanent identity and compared by exact
  // string equality on every later verb, so it must be the canonical
  // owner/repo spelling, trimmed: a URL or case variant recorded at --start
  // would refuse every later --complete/--release for the PR.
  // --repo は PR の恒久的な識別子として保存され、以降のすべての動詞で比較されるので、
  // 前後の空白を除いた正規の owner/repo 表記でなければならない: --start で URL や表記揺れが
  // 記録されると、その PR の以降のすべての --complete/--release が拒否されてしまう。
  if (out.repo !== null) {
    const repo = typeof out.repo === 'string' ? out.repo.trim() : '';
    if (repo === '') {
      throw new Error(`--repo must not be empty\n\n${HELP}`);
    }
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
      throw new Error(`--repo must be <owner>/<repo>\n\n${HELP}`);
    }
    out.repo = repo;
  }
  // A valueless --comment-id (an empty shell variable) would silently drop
  // the verdict's comment link; reject it like every sibling flag.
  // 値なしの --comment-id（空のシェル変数など）は、判定のコメントリンクを黙って落としてしまう。
  // 他のフラグと同様に拒否する。
  if (
    out.commentId !== null &&
    (typeof out.commentId !== 'string' || out.commentId.trim() === '')
  ) {
    throw new Error(`--comment-id must not be empty\n\n${HELP}`);
  }
  return out;
}

// 【補足】CLI のエントリ処理。終了コード（0/1/2/3）を返し、ファイル末尾で process.exitCode に設定する。
// 流れ: 引数解析 → state root 決定（既定はスクリプトのクローンのメイン worktree）→ git リポジトリか確認 →
// 動詞（startRound / completeRound / releaseRound）を実行 → 結果オブジェクトのフラグ
// （locked / repoMismatch / duplicate など）に応じたメッセージを出して終了コードを返す。
// 予期しない例外（壊れた状態ファイル・I/O エラー）は末尾の catch で終了コード 1 になる。
function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`verify-pr watch-state: ${error.message}\n`);
    return 2;
  }
  const root =
    args.stateRoot !== null
      ? resolve(args.stateRoot)
      : mainWorktree(SCRIPT_CLONE);
  // mainWorktree falls back to the script's own directory when git fails,
  // so a copy outside any clone (the container's /trusted-scripts mount)
  // would silently write a shadow state the host never reads. Ask git
  // rather than stat: a bare main worktree has no .git entry but is a
  // valid root, and a checkout where git itself fails must not pass just
  // because a .git entry exists. Refuse on the default branch only: an
  // explicit --state-root may be any directory.
  //
  // 日本語
  // mainWorktree は git が失敗するとスクリプト自身のディレクトリにフォールバックするので、
  // どのクローンにも属さないコピー（コンテナの /trusted-scripts マウント）だと、ホストが決して
  // 読まない影の状態を黙って書いてしまう。stat ではなく git に問い合わせる: bare のメイン worktree には
  // .git エントリが無いが有効な root であり、逆に git 自体が失敗するチェックアウトは .git エントリが
  // あるというだけで通してはならない。拒否するのは既定値の場合だけ: 明示的な --state-root は
  // 任意のディレクトリでよい。
  if (
    args.stateRoot === null &&
    spawnSync('git', ['-C', root, 'rev-parse', '--git-dir'], {
      encoding: 'utf8',
    }).status !== 0
  ) {
    process.stderr.write(
      `verify-pr watch-state: ${root} is not a git worktree, so the default state root resolves to a throwaway location; run the helper from the trusted clone or pass --state-root <trusted main worktree>\n`,
    );
    return 2;
  }
  // 【補足】以下は結果ごとのメッセージ出力をまとめた小さなヘルパー関数（クロージャ）。
  const lockHeld = (pr) => {
    process.stderr.write(
      `verify-pr watch-state: PR ${pr} state lock is held by another invocation; retry shortly (a killed invocation's .lock file beside the state file may need manual removal — never the state file itself)\n`,
    );
    return 3;
  };
  const repoMismatch = (pr, result, repo) => {
    process.stderr.write(
      `verify-pr watch-state: PR ${pr} state belongs to ${result.recorded}${repo ? `, not ${repo}` : ' (no --repo supplied)'}; a PR number is only unique within its repository\n`,
    );
    return 3;
  };
  // 【補足】残っている保留 head を「ラウンド待ち（最後のものを開始せよ）」と
  // 「カバーされない（再開始するな）」に分けて標準出力へ通知する。
  const printDeferred = (pr, deferred) => {
    const awaiting = deferred.filter((entry) => !isNotCovered(entry));
    const notCovered = deferred.filter(isNotCovered);
    if (awaiting.length > 0) {
      process.stdout.write(
        `verify-pr watch-state: PR ${pr} deferred heads awaiting a round: ${awaiting.map((entry) => entry.head).join(', ')} — start the last one (the list is in push order, newest last)\n`,
      );
    }
    if (notCovered.length > 0) {
      process.stdout.write(
        `verify-pr watch-state: PR ${pr} deferred heads not covered after repeated inconclusive rounds: ${notCovered.map((entry) => entry.head).join(', ')} — do not start them again\n`,
      );
    }
  };
  try {
    if (args.start) {
      const result = startRound(root, args);
      if (result.locked) return lockHeld(args.pr);
      if (result.repoMismatch) return repoMismatch(args.pr, result, args.repo);
      if (result.duplicate) {
        process.stderr.write(
          result.duplicate === 'not-covered'
            ? `verify-pr watch-state: PR ${args.pr} head ${args.head} is not covered after repeated inconclusive rounds; do not start it again without a new head move\n`
            : result.duplicate === 'in-flight' &&
                result.blockedBy &&
                !sameCommit(result.blockedBy, args.head)
              ? `verify-pr watch-state: PR ${args.pr} has a round in flight for ${result.blockedBy}; one round per PR — ${args.head} is recorded as deferred and will be named by --complete\n`
              : `verify-pr watch-state: PR ${args.pr} head ${args.head} is already ${result.duplicate}; let that round answer\n`,
        );
        return 3;
      }
      process.stdout.write(
        `verify-pr watch-state: PR ${args.pr} round ${args.round} in flight at ${result.path}\n` +
          `verify-pr watch-state: registrationNonce ${result.state.inFlightHeads[0].registrationNonce} (a comment approval must carry it)\n`,
      );
    } else if (args.complete) {
      const result = completeRound(root, args);
      if (result.locked) return lockHeld(args.pr);
      if (result.repoMismatch) return repoMismatch(args.pr, result, args.repo);
      if (result.registrationMismatch) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} does not match the supplied registration nonce; pass --registration-nonce printed by the exact --start. For an older snapshot, read that registration's matching live or verified nonce in its trusted state file and pass it explicitly; missing or stale identity cannot consume or replay a replacement registration\n`,
        );
        return 3;
      }
      if (result.staleCompletion) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} was already answered by round ${result.recordedRound}; refusing a stale completion from round ${args.round}\n`,
        );
        return 3;
      }
      if (result.roundMismatch) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} is in flight as round ${result.recordedRound}, not round ${args.round}; --complete must repeat the --start round\n`,
        );
        return 3;
      }
      if (result.unregistered) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} has no in-flight marker and no earlier verdict; a deferred head must be started before it can be completed (check --head and --state-root)\n`,
        );
        return 3;
      }
      const terminal = result.deferred.some(
        (entry) => sameCommit(entry.head, args.head) && isNotCovered(entry),
      );
      process.stdout.write(
        args.verdict === 'inconclusive'
          ? result.keptVerdict
            ? `verify-pr watch-state: PR ${args.pr} round ${args.round} recorded inconclusive for ${args.head} (the head keeps its earlier verdict; not re-deferred) at ${result.path}\n`
            : terminal
              ? `verify-pr watch-state: PR ${args.pr} round ${args.round} recorded inconclusive for ${args.head} (not verified; the head is now terminal — not covered, do not start it again) at ${result.path}\n`
              : `verify-pr watch-state: PR ${args.pr} round ${args.round} recorded inconclusive for ${args.head} (not verified; the head stays startable and is re-deferred for the next round) at ${result.path}\n`
          : `verify-pr watch-state: PR ${args.pr} round ${args.round} verified ${args.head} (${args.verdict}) at ${result.path}\n`,
      );
      // Registration runs ahead of prepare, so the in-flight marker carries no
      // directory; a non-inconclusive completion that resolves to no directory
      // files a verdict with no machine-readable pointer to its evidence (R1-3).
      // Disclose it rather than silently dropping the link; --artifact-dir stays
      // optional so a replayed completion can still inherit a prior directory.
      // 登録は prepare より前に行われるので、実行中マーカーはディレクトリを持たない。inconclusive 以外の
      // 完了でディレクトリが無いと、証拠への機械可読な参照の無い判定が記録される（R1-3）。
      // リンクを黙って落とさずに警告する。--artifact-dir は任意のままにし、再送された完了が
      // 以前のディレクトリを引き継げるようにしている。
      if (args.verdict !== 'inconclusive' && result.artifactDir === null) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} round ${args.round} recorded ${args.verdict} with no artifact directory (--artifact-dir omitted and the marker carries none); pass --artifact-dir <dir> prepare printed to link the verdict to its evidence\n`,
        );
      }
      printDeferred(args.pr, result.deferred);
    } else {
      const result = releaseRound(root, args);
      if (result.locked) return lockHeld(args.pr);
      if (result.repoMismatch) return repoMismatch(args.pr, result, args.repo);
      if (result.mismatch) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} has no in-flight marker (recorded: ${result.recorded}); refusing to release another round's marker\n`,
        );
        return 3;
      }
      if (result.noMarker) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} has no in-flight marker for ${args.head} at ${root}; nothing to release (check --state-root)\n`,
        );
        return 3;
      }
      if (result.registrationMismatch) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} does not match the supplied registration nonce; recover its own nonce from the exact start output or matching live state entry and pass --registration-nonce explicitly. Refusing to consume a replacement registration with stale or missing identity\n`,
        );
        return 3;
      }
      if (result.roundMismatch) {
        process.stderr.write(
          `verify-pr watch-state: PR ${args.pr} head ${args.head} is in flight as round ${result.recordedRound}, not round ${args.round}; refusing a stale release of a newer round's marker\n`,
        );
        return 3;
      }
      process.stdout.write(
        `verify-pr watch-state: PR ${args.pr} released in-flight marker for ${result.head} (started ${result.startedAt})\n`,
      );
      printDeferred(args.pr, result.deferred);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`verify-pr watch-state: ${error.message}\n`);
    return 1;
  }
}

// 【補足】`node verify-pr-watch-state.mjs ...` として直接実行されたときだけ main() を走らせる
// （import されたときは関数を提供するだけ。Java の main メソッドを持つクラスに近い使い分け）。
// process.exit() ではなく exitCode を設定し、出力の書き出しが終わってから自然終了させる。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
