/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { isWithinRoot } from '../../config/path-comparison.js';
import {
  HOSTNAME_RE,
  isOwnerRepo,
  normalizeGhHostForUrl,
} from '../review/lib/gh.js';
import { GIT_TIMEOUT_MS, git, gitOpt, repoRoot } from '../review/lib/git.js';
import { normalizeSegment } from '../review/lib/remote-match.js';
import { sanitizedGitEnv } from '../review/lib/worktree.js';
import { AutofixPrRefusal } from './refusal.js';

export const REPLY_MARKER = '<!-- qwen-autofix-pr:v1 -->';

export interface AutofixPrState {
  version: 1;
  /** Session that owns the watch; '' when created outside a Qwen session. */
  // 監視を所有するセッション。
  // Qwen セッションの外で作成した場合は空文字列。
  sessionId: string;
  host: string;
  owner: string;
  repo: string;
  prNumber: number;
  /** Local remote serving the base repository. */
  // ベースリポジトリを取得するためにローカルで設定されたリモート。
  remote: string;
  /** Remote name or URL that receives pushes to the PR head. */
  // PR の先端へのプッシュを受け付けるリモート名または URL。
  pushTarget: string;
  headRefName: string;
  baseRefName: string;
  branch: string;
  worktreePath: string;
  /** `prepare --in-place`: the watch fixes in the user's own checkout of
   * the head branch — `worktreePath` is that checkout and `branch` the head
   * branch itself. Attended, foreground only, and no helper ever discards what
   * the checkout holds; one-shot unless `inPlaceWatch` / `watch` records
   * scheduled rounds. */
  // `prepare --in-place` では、監視はユーザー自身がチェックアウトした PR の先端ブランチ上で修正する。
  // `worktreePath` はそのチェックアウトを、`branch` は先端ブランチ自体を指す。
  // 人が立ち会うフォアグラウンド実行に限り、どのヘルパーもチェックアウト内の作業を破棄しない。
  // `inPlaceWatch` / `watch` に定期実行を記録した場合を除き、一度だけ実行する。
  inPlace?: true;
  /** `prepare --in-place --watch`: records that the start consented to
   * scheduled in-place rounds so `schedule` refuses one-shot in-place states. */
  // `prepare --in-place --watch` で、既存のチェックアウトを使った定期実行に開始時点で同意したことを記録する。
  // `schedule` はその記録で単発実行用の状態を見分け、スケジュール設定を拒否する。
  inPlaceWatch?: true;
  viewer: string;
  prAuthor: string;
  lastKnownHeadSha: string;
  pushedShas: string[];
  /** GraphQL node ids of comments and reviews already acted on. */
  // すでに対処したコメントとレビューの GraphQL ノード ID。
  handledCommentIds: string[];
  /** GraphQL node ids of comments this tool posted. */
  // このツールが投稿したコメントの GraphQL ノード ID。
  postedCommentIds: string[];
  // The fields below are written by `push`, `reply`, `rerun` and `sync`, and
  // are absent from a state file no reaction has touched yet.
  // 以下のフィールドは `push`、`reply`、`rerun`、`sync` が書き込む。
  // まだ何も対処していない状態ファイルには存在しない。
  /** `<check>@<headSha>@<attempt>` of failures handled without a push (declined,
   * left for a human, or re-run), keyed like the gate cursor's checks. */
  // プッシュせずに対処した失敗（対応の辞退、人への引き継ぎ、再実行）を表す `<check>@<headSha>@<attempt>`。
  // ゲートのカーソルと同じ形式でチェックを識別する。
  handledChecks?: string[];
  /** `<identity>@<headSha>@<check run id>` of checks re-run once already,
   * with the check run a later run must come after to be the re-run's
   * answer; the failure of such a run on that head is treated as real. A
   * re-run a deferral holds is in `heldChecks` until it is spent. */
  // 一度再実行したチェックを表す `<identity>@<headSha>@<check run id>`。
  // 再実行の結果と見なすには、ここに記録したチェック実行よりも後の実行である必要がある。
  // その先端で後続の実行が失敗すれば、実際の不具合として扱う。
  // 保留中の再実行は、実際に使うまで `heldChecks` に置く。
  rerunChecks?: string[];
  /** Head SHA whose merge conflict was left for a human. */
  // マージ競合の解決を人に任せた先端の SHA。
  handledConflictSha?: string | null;
  /** Pushes made by this watch. */
  // この監視が行ったプッシュ。
  pushCount?: number;
  /** The current round's successful push (`push` sets it tied to the round's
   * prepared snapshot `roundId`; `withKnownHead` clears it whenever a head
   * is adopted from elsewhere). `reply` requires `lastPush` to match both
   * `head` and the round's snapshot before resolving review threads. */
  // 現在のラウンドで成功したプッシュ。
  // `push` はラウンドの準備済みスナップショットの `roundId` と紐付け、外から先端を取り込むたびに `withKnownHead` が消去する。
  // `reply` がレビュースレッドを解決済みにするには、`lastPush` が `head` とラウンドのスナップショットの両方に一致する必要がある。
  lastPush?: { sha: string; snapshotRoundId: string };
  /** Head SHA the last round summary was posted for. */
  // 直近のラウンドの要約を投稿した先端の SHA。
  summarizedSha?: string;
  /** Whether the PR author could push to the base repository (`prepare`). */
  // PR 作成者にベースリポジトリへのプッシュ権限があったか（`prepare`）。
  authorCanPush?: boolean;
  /** Runs `rerun` was asked for while they were still in progress. */
  // 進行中に `rerun` による再実行を求められた実行。
  deferredRuns?: number[];
  /** `<run id>:<identity>@<headSha>@<check run id>` of the re-runs a
   * deferral holds for its run until it ends, apart from the ones spent
   * (`rerunChecks`): only the run that holds one may spend it, and a later
   * run of the check answers for it. */
  // 保留中の再実行を、元の実行が終わるまで `<run id>:<identity>@<headSha>@<check run id>` として保持する。
  // 消費済みの `rerunChecks` とは別に記録する。
  // 消費できるのは保留した実行だけで、後続のチェック実行がその結果となる。
  heldChecks?: string[];
  /** Replies `reply` is about to post, written before each POST: one whose
   * answer is lost is recognized on the PR by these, never by a new plan. */
  // `reply` がこれから投稿する返信。
  // 各 POST の前に記録する。
  // 応答を受け取れなかった投稿はこの記録を使って PR 上で特定し、後から作った計画を根拠にしない。
  pendingPosts?: PendingPost[];
  /** The watch's scheduled task, recorded by `schedule`: a later session
   * starts the same task again from it (`/autofix-pr resume`). Absent for
   * `--once`, which schedules nothing. */
  // `schedule` が記録した監視の定期タスク。
  // 後のセッションはこの記録から同じタスクを再開する（`/autofix-pr resume`）。
  // 何もスケジュールしない `--once` では存在しない。
  watch?: AutofixPrWatchOptions;
  /** What rounds left for a person, newest last, for `status`. */
  // 各ラウンドが人に任せた事項。
  // `status` の表示用で、新しいものを末尾に置く。
  needsHuman?: NeedsHumanItem[];
  /** The `needsHuman` lines a summary that reached the PR has reported, and
   * the head it reported them on. Kept apart from `needsHuman`, which is
   * recorded before any POST so `status` survives a later failure: this one
   * advances only on a delivered (or adopted) summary, so a report that never
   * arrived stays due on the next run. */
  // 実際に PR に届いた要約が報告した `needsHuman` の各行と、その時点の先端。
  // 後で POST が失敗しても `status` で確認できるよう、投稿前に記録する `needsHuman` とは分ける。
  // こちらは要約が届いたとき、または届いていたと確認したときだけ更新するため、届かなかった報告は次回も対象になる。
  reportedNeedsHuman?: { sha: string; texts: string[] };
  /** When `prepare` made this state (ISO 8601): a gate cursor older than
   * it is a former watch's, which `status` does not report. */
  // `prepare` がこの状態を作った時刻（ISO 8601）。
  // これより古いゲートのカーソルは過去の監視のものなので、`status` では表示しない。
  preparedAt?: string;
  /** Set by a `cleanup` that kept the worktree: the watch is over, and the
   * helpers of its rounds refuse until a start (`prepare`) resumes it. */
  // 作業ツリーを残して `cleanup` した際に設定する。
  // 監視は終了しており、`prepare` で再開するまではラウンドのヘルパーが処理を拒否する。
  ended?: { at: string; reason: string };
  /** Checks a round saw failing and has not seen pass since, written by
   * `snapshot`: the budget of fix pushes per failing check (Section 10). */
  // ラウンドが失敗を確認した後、一度も成功を確認していないチェック。
  // `snapshot` が記録し、失敗したチェックごとに修正をプッシュできる回数を管理する（第10節）。
  failingChecks?: FailingCheck[];
}

export interface FailingCheck {
  /** The check across its attempts: app, workflow, trigger and name. */
  // 同じチェックの試行を通じて共通する識別情報。
  // アプリ、ワークフロー、トリガー、名前からなる。
  identity: string;
  /** Its name, as the round reports it. */
  // ラウンドの報告に使うチェック名。
  check: string;
  /** The head a round last saw it fail on. */
  // ラウンドが最後にそのチェックの失敗を確認した先端。
  head: string;
  /** Heads of this watch's own pushes it failed on again since a round
   * first saw it fail. */
  // ラウンドが最初の失敗を確認して以降、監視自身がプッシュして同じチェックが再び失敗した先端。
  pushes: number;
  /** The latest push of the watch the record counts from: only a push the
   * watch made after this one spends another, so a return to an earlier
   * push does not count twice. */
  // 回数を数える起点となる監視の直近のプッシュ。
  // その後に監視がプッシュしたときだけ残り回数を一つ消費するので、以前のプッシュに戻っても二重に計上しない。
  lastPush?: string;
  /** Heads the count has no result for yet — still running, or not
   * answered — oldest first, each with the record's `pushes` once that
   * read counted: a pass found there later leaves only the pushes counted
   * since. */
  // 実行中または応答待ちで、まだ集計結果のない先端を古い順に並べる。
  // それぞれについて、その読み取り結果を集計した時点の `pushes` を保持する。
  // 後から成功が判明した場合は、それ以降に数えたプッシュだけが残る。
  unanswered?: UnansweredHead[];
}

export interface UnansweredHead {
  sha: string;
  pushes: number;
}

export interface AutofixPrWatchOptions {
  /** Minutes between fires, one of `WATCH_INTERVALS`. */
  // 実行間隔（分）。
  // `WATCH_INTERVALS` のいずれか。
  every: number;
  /** False with `--no-reply`: rounds record what they handled, posting nothing. */
  // `--no-reply` の場合は false。
  // ラウンドは対処した事項を記録し、投稿は行わない。
  reply: boolean;
  /** False with `--no-resolve`: rounds reply without resolving review threads;
   * absent in states written before thread resolution (treated as true). */
  // `--no-resolve` の場合は false。
  // ラウンドは返信してもレビュースレッドを解決済みにしない。
  // スレッド解決に対応する前の状態では省略されており、true と扱う。
  resolve?: boolean;
  /** The user's instructions for every round, on one line; '' for none. */
  // 全ラウンドに適用するユーザーの指示を一行で記録する。
  // 指示がなければ空文字列。
  instructions: string;
  /** The task that drives the watch, minted by every `schedule`: the gate of
   * any other task of the watch — a copy in a second process of the same
   * session, one a later start replaced — answers stop. */
  // 監視を駆動するタスク。
  // `schedule` のたびに新しく発行する。
  // 同じセッションの別プロセスにあるコピーや後の開始操作で置き換えられたタスクなど、それ以外のタスクのゲートは停止を指示する。
  task?: string;
}

export interface NeedsHumanItem {
  /** The head the round answered it on. */
  // ラウンドがその件に対処した先端。
  sha: string;
  /** When `reply` recorded it (ISO 8601). */
  // `reply` が記録した時刻（ISO 8601）。
  at: string;
  /** One line: what it is and what a person has to decide. */
  // 何が起きていて、人が何を決める必要があるのかを一行で示す。
  text: string;
}

/** The fire intervals a watch may use, in minutes (`--every`). */
// 監視で選べる実行間隔（分、`--every`）。
export const WATCH_INTERVALS: readonly number[] = [1, 2, 5, 10, 15, 30, 60];

/** Items `needsHuman` keeps: the newest, as `status` lists them. */
// `needsHuman` が保持する項目数。
// `status` に表示される最新の項目を残す。
export const MAX_NEEDS_HUMAN = 20;

/** Longest instructions a watch's task carries in its prompt. */
// 監視タスクのプロンプトが受け付ける指示の長さの上限。
export const MAX_INSTRUCTIONS_CHARS = 2000;

export interface PendingPost {
  /** A review thread's `replyTo`, or `summary` for the PR comment. */
  // レビュースレッドの `replyTo`。
  // PR へのコメントの場合は `summary`。
  where: number | 'summary';
  handled: string[];
  /** sha256 of the body as posted, marker included. */
  // マーカーを含む投稿時の本文の SHA-256。
  bodyHash: string;
  /** The head the reply was posted on: a summary reports that head's push. */
  // 返信を投稿した際の先端。
  // 要約にはその先端へのプッシュを記載する。
  sha: string;
  /** For a summary: the `needsHuman` lines its body reports, so adopting it
   * marks exactly those as reported, never a later plan's. */
  // 要約の場合は、本文で報告した `needsHuman` の各行。
  // 投稿済みの要約を採用するときは、その行だけを報告済みにし、後の計画にある行を含めない。
  needsHuman?: string[];
}

/**
 * What a watch posted and handled, kept by `cleanup` after the state file
 * is gone: a later watch of the same PR starts from it, so it neither
 * answers the same comments again nor re-runs a check twice on one head.
 */
// 監視が投稿した内容と対処した事項。
// `cleanup` は状態ファイルの削除後もこれを保持する。
// 同じ PR の次の監視はこの記録を引き継ぐので、同じコメントへの再返信や、同じ先端でのチェックの二重再実行を防げる。
export interface AutofixPrHistory {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  prNumber: number;
  handledCommentIds: string[];
  postedCommentIds: string[];
  handledChecks: string[];
  rerunChecks: string[];
  handledConflictSha?: string | null;
  /** Replies announced but not settled when the watch ended: the next watch
   * recognizes those that reached the PR. */
  // 監視終了時点で投稿を予告したものの結果が未確定だった返信。
  // 次の監視は、この記録から実際に PR に届いた返信を識別できる。
  pendingPosts?: PendingPost[];
  deferredRuns?: number[];
  heldChecks?: string[];
}

/** The re-run floors of a watch, spent and held alike: a later run of a
 * check is the answer to either (`<identity>@<headSha>@<check run id>`). */
// 再実行の基準となるチェック実行を、消費済みと保留中の両方について記録する（`<identity>@<headSha>@<check run id>`）。
// どちらも、後続の実行がその結果を示す。
export function rerunFloors(state: {
  rerunChecks?: string[];
  heldChecks?: string[];
}): string[] {
  return [
    ...(state.rerunChecks ?? []),
    ...(state.heldChecks ?? []).map((entry) => entry.replace(/^\d+:/, '')),
  ];
}

/** Pushes one watch may make before it stops (Section 10 of the design). */
// 一つの監視が停止するまでに行えるプッシュの回数（設計書の第10節）。
export const MAX_PUSHES = 20;

/** Pushes of a watch a check may go on failing across before a round
 * leaves it for a person instead of fixing it again (Section 10). */
// 同じチェックが失敗し続ける場合に、一つの監視で許容するプッシュの回数。
// 上限に達したら、次のラウンドは再修正せずに人に任せる（第10節）。
export const MAX_CHECK_FIX_PUSHES = 3;

/** Checks `failingChecks` keeps, the most recently added last. */
// `failingChecks` が保持するチェック。
// 最後に追加したものを末尾に置く。
export const MAX_FAILING_CHECKS = 100;

/**
 * The state with `head` as the head the watch knows. A head the watch did
 * not push is someone else's: it gives every check its fix pushes back,
 * counted again from the watch's latest push (Section 10) — whether or not
 * a round ever reads it, as one a fix merged in before pushing.
 */
// 監視が把握する先端を `head` に更新した状態。
// 監視がプッシュしていない先端は別の人のものなので、全チェックの修正プッシュ回数を戻し、監視の直近のプッシュを起点に数え直す（第10節）。
// 修正にマージしてからプッシュする場合など、ラウンドがその先端を直接読まない場合も同様。
export function withKnownHead(
  state: AutofixPrState,
  head: string,
): AutofixPrState {
  // Adopting a head from outside `push` invalidates any earlier round's push
  // evidence so a branch rollback to a previously pushed SHA cannot pass for
  // a push made by the current round.
  // `push` 以外から先端を取り込むと、過去のラウンドでプッシュしたという記録は無効になる。
  // 以前プッシュした SHA にブランチが戻っても、そのプッシュを現在のラウンドで行ったものと見なさないため。
  let base = state;
  if (head !== state.lastKnownHeadSha && state.lastPush !== undefined) {
    const { lastPush: _dropped, ...rest } = state;
    base = rest;
  }
  if (base.pushedShas.includes(head) || !base.failingChecks?.length) {
    return { ...base, lastKnownHeadSha: head };
  }
  const lastPush = base.pushedShas.at(-1);
  return {
    ...base,
    lastKnownHeadSha: head,
    failingChecks: base.failingChecks.map((record) => ({
      identity: record.identity,
      check: record.check,
      head: record.head,
      pushes: 0,
      ...(lastPush === undefined ? {} : { lastPush }),
    })),
  };
}

/** Key of one failed attempt of a check on a head, as the gate cursor keys it. */
// ある先端でチェックが失敗した一回の試行を表すキー。
// ゲートのカーソルと同じ形式を使う。
export function checkAttemptKey(
  check: string,
  headSha: string,
  attempt: string,
): string {
  return `${check}@${headSha}@${attempt}`;
}

/**
 * Cursor of `snapshot --gate`: what the probe has already reported, so a
 * fire wakes the session only for a transition. Independent of the prepared
 * state file — a gate needs no worktree — and never moved by push or reply.
 */
// `snapshot --gate` のカーソル。
// プローブが報告済みの内容を記録し、次に状態が変化したときだけセッションを起こす。
// ゲートには作業ツリーが不要なので準備済みの状態ファイルとは独立しており、プッシュや返信でも移動しない。
export interface AutofixPrGateCursor {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  prNumber: number;
  /** The `gh` identity; its own comments are never events. */
  // `gh` の認証ユーザー。
  // このユーザー自身のコメントはイベントに含めない。
  viewer: string;
  prAuthor: string;
  /** Head SHA seen by the previous run; a different one is `head_moved`. */
  // 前回の実行で確認した先端の SHA。
  // 異なるものを見つけたら `head_moved` になる。
  headSha: string | null;
  /** GraphQL node ids of comments and reviews already reported, newest last.
   * Ids the query still returns are always kept; the rest are bounded. */
  // 報告済みのコメントとレビューの GraphQL ノード ID。
  // 新しいものを末尾に置く。
  // クエリが今も返す ID はすべて保持し、それ以外の保持数には上限を設ける。
  reportedCommentIds: string[];
  /** `<check>@<headSha>@<attempt>` of failures already reported on the
   * current head. The attempt is the check run's id (`#<databaseId>`) or the
   * commit status's creation time, so a re-run that fails again is new. */
  // 現在の先端で報告済みの失敗を示す `<check>@<headSha>@<attempt>`。
  // 試行の識別子にはチェック実行の ID（`#<databaseId>`）またはコミットステータスの作成時刻を使うので、再実行で再び失敗すれば新しい失敗として扱える。
  reportedChecks: string[];
  /** Head SHA whose merge conflict was reported; null while mergeable. */
  // マージ競合を報告済みの先端の SHA。
  // マージ可能な間は null。
  conflictSha: string | null;
  /** Set once a merge or close was reported; the probe is quiet afterwards. */
  // マージまたはクローズを報告した時点で設定する。
  // 以後、プローブは何も報告しない。
  stopped: 'merged' | 'closed' | null;
  /** Connections the previous run found cut; a new cut is reported once. */
  // 前回の実行で取得が途中までだったコネクション。
  // 新たな打ち切りは一度だけ報告する。
  reportedTruncated: string[];
  /** `<identity>@<headSha>~<check run id>`: the latest run of each check the
   * last read of every check run listed. A read the time cut keeps it, and
   * reports no failure of an earlier run. */
  // `<identity>@<headSha>~<check run id>` は、前回すべてのチェック実行を読み切った時点での、各チェックの最新の実行。
  // 時間切れで読み取りが中断したときはこれを保持し、それ以前の実行の失敗を報告しない。
  latestChecks?: string[];
  /** The background fix attempt whose marker its session left behind,
   * reported once so a round handles its items again (Section 6.14). */
  // セッション終了時にマーカーが残っていたバックグラウンド修正の試行。
  // 一度だけ報告し、その項目をラウンドで再度扱う（第6.14節）。
  reportedAbandonedFix?: string;
  /** When the last run that printed something finished reading the PR: a
   * background fix starts only from a snapshot that began to read after. */
  // 直近に何らかの出力を行った実行が、PR を読み終えた時刻。
  // バックグラウンド修正を始められるのは、この時刻より後に読み取りを開始したスナップショットからだけ。
  reportedAt?: string;
}

export interface AutofixPrPaths {
  worktreePath: string;
  statePath: string;
  /** `snapshot --gate` cursor; separate from the state file on purpose. */
  // `snapshot --gate` のカーソル。
  // 意図的に状態ファイルとは別にしている。
  gatePath: string;
  /** Touched by every run of the watch's own gate that read the PR. */
  // 監視自身のゲートが PR を読み取るたびに更新する。
  checkedPath: string;
  /** The last prepared snapshot, whole: too long for a line of output. */
  // 直近に準備したスナップショットの全文。
  // 一行で出力するには長すぎる。
  snapshotPath: string;
  /** What GitHub said of bot comments: whether each answers another. */
  // 各ボットコメントが別のコメントへの返信かどうかについて GitHub が返した情報。
  repliesPath: string;
  /** Held while a helper reads and writes the state file. */
  // ヘルパーが状態ファイルを読み書きしている間、保持するロック。
  lockPath: string;
  /** The user's instructions for every round, written by the skill for
   * `schedule` to read. */
  // 全ラウンドに適用するユーザーの指示。
  // スキルが書き込み、`schedule` が読み取る。
  instructionsPath: string;
  /** The attempt of a fix agent running in the background (`fix-start`). */
  // バックグラウンドで実行中の修正エージェントの試行（`fix-start`）。
  fixPath: string;
  branch: string;
  /** Where an in-place prepare fetches the PR head: outside refs/heads (no
   * branch of the watch's own) and private — the user's concurrent fetches
   * rewrite FETCH_HEAD in the shared checkout. Only in-place uses it. */
  // 既存のチェックアウトを使う prepare が PR の先端をフェッチする専用の参照先。
  // 監視独自のブランチを作らないため refs/heads の外に置く。
  // 共有チェックアウトでユーザーが同時にフェッチすると FETCH_HEAD が書き換わるため、専用の参照先が要る。
  // この方式でだけ使用する。
  headRef: string;
}

/**
 * The root of the clone's main worktree. Branches are shared by every
 * worktree of a clone, so the clone-wide watch listing reads every worktree's
 * files from here, and outside the daemon a watch is rooted here too.
 */
// クローンのメイン作業ツリーのルート。
// クローン内の全作業ツリーがブランチを共有するため、クローン全体の監視一覧はここを起点に全作業ツリーのファイルを読む。
// デーモンの外では監視のルートもここに置く。
export { repoRoot };

/**
 * The directory a watch's worktree and state live under (`.qwen/tmp`).
 *
 * A daemon session runs the fix agent's commands only inside its own working
 * directory, so a watch prepared from a linked worktree must keep its files
 * there: under the clone's main worktree they would sit permanently outside
 * that boundary, where the daemon shell guard refuses every command, and
 * `prepare` fails closed before creating anything. Rooting at the session's
 * own worktree toplevel puts them inside it. Outside the daemon there is no
 * such boundary, so the watch stays clone-rooted and every worktree of the
 * clone shares it, as before. A main-worktree session resolves to the same
 * directory either way.
 */
// 監視の作業ツリーと状態を置くディレクトリ（`.qwen/tmp`）。
// デーモンでは修正エージェントのコマンドをセッション自身の作業ディレクトリ内でのみ実行する。
// リンクされた作業ツリーから監視を準備するときは、その作業ツリー内にファイルを置く必要がある。
// クローンのメイン作業ツリー配下に置くと常に許可範囲の外になり、デーモンのシェルがすべてのコマンドを拒否するため、`prepare` は何も作成せずに終了する。
// セッション自身の作業ツリーの最上位を起点にすれば許可範囲に収まる。
// デーモンの外ではこの制限がないため、従来どおりクローンを起点にすべての作業ツリーで監視を共有する。
// メイン作業ツリーでのセッションでは、どちらの方式でも同じディレクトリになる。
export function watchRoot(): string {
  if (process.env['QWEN_CODE_SERVE'] === '1') {
    return git('rev-parse', '--show-toplevel');
  }
  return repoRoot();
}

/**
 * The worktree paths from `git worktree list --porcelain -z`, main first.
 *
 * NUL-delimited so a path holding a newline stays one record and cannot
 * fabricate an extra `worktree ` root that a scan would then read outside the
 * clone. The line form cannot represent such a path safely at all, so callers
 * only ever parse the `-z` output here and fall back to the main worktree
 * alone when git has no `-z`.
 */
// `git worktree list --porcelain -z` が返す作業ツリーのパス。
// 先頭はメイン作業ツリー。
// NUL 区切りにすることで、改行を含むパスも一つのレコードとして読める。
// パスの一部を別の `worktree ` ルートと誤認し、クローン外まで走査することを防ぐ。
// 行区切りではこのようなパスを安全に表現できないため、呼び出し元は `-z` の出力だけを解析し、そのオプションが使えない Git ではメイン作業ツリーだけを対象にする。
export function parseWorktreePaths(nulOutput: string): string[] {
  const paths: string[] = [];
  for (const field of nulOutput.split('\0')) {
    if (field.startsWith('worktree ')) {
      paths.push(field.slice('worktree '.length));
    }
  }
  return paths;
}

/**
 * Every worktree of the clone, main first, read NUL-safely. One git command.
 * git before 2.36 has no `-z`, and the line form cannot safely list a path
 * that holds a newline, so the fallback scans the main worktree alone (always
 * the first record, never a fabricated one) rather than risk reading outside
 * the clone. `repoRoot` throws outside a repository, as it always has.
 */
// 一回の Git コマンドでクローンの全作業ツリーを取得し、NUL 区切りでメインから順に読む。
// Git 2.36 より前は `-z` を使えず、行区切りでは改行入りのパスを安全に列挙できない。
// 意図せずクローン外を読まないよう、代替処理では先頭の本来のレコードであるメイン作業ツリーだけを走査する。
// リポジトリ外で `repoRoot` が例外を投げる点は従来どおり。
export function cloneWorktreeRoots(): string[] {
  const z = gitOpt('worktree', 'list', '--porcelain', '-z');
  if (z !== null) return parseWorktreePaths(z);
  return [repoRoot()];
}

/**
 * The worktree whose `.qwen/tmp` holds this PR's state, or null when the clone
 * has no watch of it. A watch lives wherever it was prepared, which a helper
 * cannot re-derive from its own cwd — the session may have moved — so every
 * helper that operates on an existing watch finds it here rather than guessing
 * a root. A stale state file in one worktree loses to a live watch worktree in
 * another. Only the JSON metadata is read; no git command runs in a discovered
 * worktree.
 */
// この PR の状態を `.qwen/tmp` に保持する作業ツリー。
// クローン内に該当する監視がなければ null。
// 監視は準備した場所に置かれるため、セッション移動後のヘルパーは自身の cwd からその場所を推定できない。
// 既存の監視を操作するヘルパーはすべて、ここで対象を特定する。
// ある作業ツリーに古い状態ファイルがあっても、別の作業ツリーに稼働中の監視があれば後者を優先する。
// 読むのは JSON メタデータだけで、見つかった作業ツリー内では Git コマンドを実行しない。
export function findWatchRoot(prNumber: number): string | null {
  assertPositiveInteger(prNumber, 'PR number');
  let found: string | null = null;
  for (const root of vouchedScanRoots(cloneWorktreeRoots())) {
    const paths = autofixPrPaths(root, prNumber);
    // A sibling whose `.qwen/tmp` is a regular file or inaccessible throws
    // ENOTDIR/EACCES here; isolate it so a healthy watch elsewhere is still
    // discovered (the listing isolates the same failure).
    // 別の作業ツリーで `.qwen/tmp` が通常ファイルの場合は ENOTDIR、アクセスできない場合は EACCES が発生する。
    // その失敗を該当ツリーに限定し、ほかで正常に動く監視は引き続き検出する。
    // 一覧取得でも同じ扱いにする。
    let hasState: boolean;
    try {
      hasState = isRegularFile(paths.statePath);
    } catch {
      continue;
    }
    if (!hasState) continue;
    if (
      found === null ||
      (!existsSync(autofixPrPaths(found, prNumber).worktreePath) &&
        existsSync(paths.worktreePath))
    ) {
      found = root;
    }
  }
  return found;
}

/**
 * The root a helper operates on: the watch's discovered root when the clone
 * already holds one (wherever it was prepared, so a session that moved still
 * finds it), else the session's own root for a fresh prepare. Containment is
 * not enforced here — `prepare` refuses a resolved worktree outside the
 * session's working directory, and cleanup must reach a watch in any worktree
 * to end it; the daemon guards the fix agent's commands separately.
 */
// ヘルパーが操作するルート。
// 既存の監視がクローン内にあれば、準備した場所を探して使うので、移動したセッションでも見つけられる。
// 新規の prepare ではセッション自身のルートを使う。
// ディレクトリの範囲を検査するのはここではない。
// `prepare` は解決後の作業ツリーがセッションの作業ディレクトリ外にあれば拒否する。
// 一方、cleanup は監視を終えるため、どの作業ツリーにある監視にも到達する必要がある。
// デーモンは修正エージェントのコマンドを別途検査する。
export function resolveWatchRoot(prNumber: number): string {
  return findWatchRoot(prNumber) ?? watchRoot();
}

/**
 * The anchor store, outside every workspace. It records the clone a watch was
 * confirmed against, kept apart from the watch state and the session checkout
 * so the git-level gitfile-rewrite attack (a round repointing a `.git` pointer
 * inside its working directory) does not trivially forge it.
 *
 * Usability and defense-in-depth, NOT a security boundary: the daemon shell
 * guard confines git relocation, not general file writes, so a round that can
 * write any same-user file can write here too. Such a round is already a full
 * compromise — it can read the daemon discovery sidecar and rewrite source and
 * settings — and no file-based anchor can be the authority against it. A
 * genuinely protected anchor needs daemon-mediated validation over the ACP
 * trust oracle; see the design doc's "Threat model and limitations".
 * `QWEN_AUTOFIX_ANCHOR_DIR` overrides the root for tests.
 */
export function anchorStoreRoot(): string {
  return (
    process.env['QWEN_AUTOFIX_ANCHOR_DIR'] ??
    join(homedir(), '.qwen', 'autofix-anchors')
  );
}

/**
 * The anchor file for a PR of one repository in one clone. The key combines the
 * repository, the PR, and a discriminator for the clone's main worktree, so two
 * independent clones watching the same PR keep distinct anchors — preparing or
 * resuming one cannot revoke the other's. The discriminator is the helper's own
 * cwd-derived main worktree: a repointed cwd resolves to a different
 * (unconfirmed) key and fails closed. It survives take-overs (same clone); a
 * clone move re-confirms under the new main on resume.
 */
// 一つのクローンにある一つのリポジトリの PR に対応するアンカーファイル。
// リポジトリ、PR、クローンのメイン作業ツリーの識別子をキーに含める。
// 同じ PR を二つの独立したクローンで監視してもアンカーは別々なので、一方の準備や再開で他方は無効にならない。
// 識別子はヘルパー自身の cwd から求めたメイン作業ツリー。
// cwd の参照先が変わると別の未確認キーになり、検証に失敗する。
// 同じクローンでの監視の引き継ぎにはそのまま使え、クローンを移動した場合は再開時に新しいメイン作業ツリーで確認し直す。
export function anchorPath(
  repository: { host: string; owner: string; repo: string },
  prNumber: number,
  cloneRoot: string,
): string {
  assertPositiveInteger(prNumber, 'PR number');
  const slug = [
    normalizeGhHostForUrl(repository.host).replace(/:/g, '@'),
    normalizeSegment(repository.owner),
    normalizeSegment(repository.repo),
  ]
    .join('+')
    .replace(/[^a-z0-9._@+-]/g, '_');
  // Lexical resolve, not realpath: the discriminator must be stable for a path
  // that may no longer exist (a stale anchor left by a clone move).
  // realpath を照会せず、パスを文字列として解決する。
  // クローンの移動で古いアンカーが残った場合など、元のパスが存在しなくても識別子は一定である必要がある。
  const cloneKey = createHash('sha256')
    .update(resolve(cloneRoot))
    .digest('hex')
    .slice(0, 16);
  return join(anchorStoreRoot(), slug, `${cloneKey}-pr-${prNumber}.json`);
}

export interface WatchAnchor {
  trustRoot: string;
  host: string;
  owner: string;
  repo: string;
}

/**
 * Record the clone a watch is confirmed against, from the helper's cwd at
 * prepare/resume time. Written atomically, replacing any link, in the store
 * outside the workspace. A resume re-confirms from the current cwd, which also
 * re-establishes the anchor under a new main after a legitimate clone move
 * (`git worktree repair`). Defense-in-depth, not a security boundary — see
 * `anchorStoreRoot`.
 */
// prepare または resume 時のヘルパーの cwd に基づき、監視対象として確認したクローンを記録する。
// ワークスペース外の保存場所に不可分に書き込み、リンクがあれば置き換える。
// resume は現在の cwd から確認し直すので、クローンを正規に移動して `git worktree repair` を実行したときも新しいメイン作業ツリーでアンカーを作り直せる。
// 多層防御の一部であり、セキュリティ境界ではない。
// 詳しくは `anchorStoreRoot` を参照。
export function writeAnchor(
  repository: { host: string; owner: string; repo: string },
  prNumber: number,
  trustRoot: string,
): void {
  // Key by the clone being confirmed (the value), not the transient cwd, so the
  // write is correct regardless of where the caller's cwd points at this moment.
  // 一時的な cwd ではなく、確認するクローン（値）をキーに使う。
  // 書き込みの瞬間に呼び出し元の cwd がどこを指していても正しく記録できる。
  const path = anchorPath(repository, prNumber, trustRoot);
  mkdirSync(dirname(path), { recursive: true });
  const anchor: WatchAnchor = { trustRoot, ...repository };
  atomicWriteFileSync(path, `${JSON.stringify(anchor, null, 2)}\n`, NO_FOLLOW);
}

/** Read a watch's confirmed anchor, or null when none was confirmed. */
// 監視対象として確認済みのアンカーを読む。
// 確認されたものがなければ null。
export function readAnchor(
  repository: { host: string; owner: string; repo: string },
  prNumber: number,
): WatchAnchor | null {
  // Key by the clone the helper runs in; a genuine helper matches the clone
  // confirmed at prepare, a repointed cwd resolves to an unconfirmed key.
  // ヘルパーを実行しているクローンをキーにする。
  // 正規のヘルパーなら prepare で確認したクローンと一致し、cwd の参照先が変われば未確認のキーになる。
  const path = anchorPath(repository, prNumber, repoRoot());
  if (!isRegularFile(path)) return null;
  try {
    const parsed = JSON.parse(
      readRegularFile(path) ?? 'null',
    ) as WatchAnchor | null;
    if (
      parsed &&
      typeof parsed.trustRoot === 'string' &&
      typeof parsed.host === 'string' &&
      typeof parsed.owner === 'string' &&
      typeof parsed.repo === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The clone a watch's gitfile is validated against: the anchor confirmed at
 * prepare/resume time, read from the store outside the workspace and keyed by
 * the helper's current main worktree (`repoRoot()`). A watch with no confirmed
 * anchor for that clone fails closed rather than falling back to the
 * round-writable state. This defeats the git-level gitfile-rewrite attack — a
 * repointed cwd resolves to an unconfirmed key — and is defense-in-depth, not a
 * security boundary against a round that can write any same-user file (see
 * `anchorStoreRoot` and the design doc's "Threat model and limitations").
 */
// 監視の gitfile が属するクローンの検証には、prepare または resume 時に確認したアンカーを使う。
// ワークスペース外のストアから、ヘルパーの現在のメイン作業ツリー（`repoRoot()`）をキーに読み取る。
// このクローンの確認済みアンカーがなければ、ラウンドが書き換えられる状態ファイルには頼らず検証を失敗させる。
// cwd の参照先が変わると未確認のキーになるため、Git の参照先の書き換えを検出できる。
// ただし同じユーザーのファイルすべてに書き込めるラウンドに対しては、多層防御の一部であり、セキュリティ境界にはならない（`anchorStoreRoot` と設計書の「Threat model and limitations」参照）。
export function trustAnchor(state: {
  prNumber: number;
  host: string;
  owner: string;
  repo: string;
}): string {
  const anchor = readAnchor(state, state.prNumber);
  if (!anchor) {
    throw new Error(
      `PR #${state.prNumber} has no confirmed trust anchor; re-run \`qwen autofix-pr prepare ${state.prNumber}\` (or resume it) to confirm the clone before its worktree can be validated`,
    );
  }
  return anchor.trustRoot;
}

/**
 * The worktree roots a watch scan may read, main first. Drops watch worktrees
 * nested in another root's `.qwen/tmp` (a state file force-added there would
 * forge a watch), and vouches each remaining root against the genuine clone: a
 * stale entry an unrelated repository now occupies, or a sibling whose `.git`
 * was rewritten, is not this clone's worktree and must not be read as one.
 * File reads only — no git command — so the daemon's listing stays within its
 * single git call.
 */
// 監視の走査で読み取れる作業ツリーのルートをメインから順に返す。
// 他のルートの `.qwen/tmp` 以下に入れ子になった監視用作業ツリーは除外し、そこに追跡された状態ファイルを本来の監視と誤認しないようにする。
// 残りは本来のクローンに属することを一つずつ確認する。
// 古い登録先が今は別のリポジトリになっている場合や、別の作業ツリーの `.git` が書き換わっている場合、そのツリーをこのクローンのものとして読まない。
// ここではファイルだけを読み、デーモンの一覧取得に使う Git コマンドは一回にとどめる。
export function vouchedScanRoots(roots: string[]): string[] {
  if (roots.length === 0) return [];
  const main = roots[0]!;
  const notNested = roots.filter(
    (r) =>
      !roots.some(
        (other) => other !== r && isWithinRoot(r, join(other, '.qwen', 'tmp')),
      ),
  );
  let genuineCommon: string;
  let genuineWorktrees: string;
  try {
    // A non-bare main worktree keeps its git dir in `.git`; a bare clone's
    // main entry IS the git dir (it has no `.git` child).
    // 通常のメイン作業ツリーの Git ディレクトリは `.git` にある。
    // ベアクローンではメインの項目自体が Git ディレクトリで、配下に `.git` はない。
    const dotGit = join(main, '.git');
    genuineCommon = realpathSync(existsSync(dotGit) ? dotGit : main);
    genuineWorktrees = realpathSync(join(genuineCommon, 'worktrees'));
  } catch {
    // The genuine anchor cannot be established (no linked-worktree entries
    // yet, or an unreadable git dir). An unavailable anchor is not validation
    // success: do not fail open to unvouched siblings, trust only the primary.
    // リンクされた作業ツリーの登録がまだない場合や Git ディレクトリが読めない場合は、正規のアンカーを確認できない。
    // アンカーの不在を検証成功とせず、未検証の別の作業ツリーを採用しない。
    // 信頼するのはメインだけ。
    return notNested.slice(0, 1);
  }
  return notNested.filter(
    (r) => r === main || vouchesForClone(r, genuineCommon, genuineWorktrees),
  );
}

/** Whether `root`'s `.git` names this clone's own worktree entry, and back. */
// `root` の `.git` がこのクローン自身の作業ツリー登録を指し、その登録も同じ作業ツリーを指し返しているか。
function vouchesForClone(
  root: string,
  genuineCommon: string,
  genuineWorktrees: string,
): boolean {
  const dotGit = join(root, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return false;
  }
  if (st.isDirectory()) {
    try {
      return realpathSync(dotGit) === genuineCommon;
    } catch {
      return false;
    }
  }
  if (!st.isFile()) return false;
  let text: string;
  try {
    text = readFileSync(dotGit, 'utf8');
  } catch {
    return false;
  }
  if (!text.startsWith('gitdir: ')) return false;
  const pointer = text.slice('gitdir: '.length).replace(/[\r\n]+$/, '');
  let entry: string;
  try {
    entry = realpathSync(isAbsolute(pointer) ? pointer : join(root, pointer));
  } catch {
    return false;
  }
  if (dirname(entry) !== genuineWorktrees) return false;
  let back: string;
  try {
    back = readFileSync(join(entry, 'gitdir'), 'utf8').replace(/[\r\n]+$/, '');
  } catch {
    return false;
  }
  try {
    return (
      realpathSync(isAbsolute(back) ? back : join(entry, back)) ===
      realpathSync(dotGit)
    );
  } catch {
    return false;
  }
}

/** Throws unless `value` is a positive integer; `what` names it. */
// `value` が正の整数でなければ例外を投げる。
// `what` はその値の名前。
export function assertPositiveInteger(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${what} must be a positive integer, got ${value}`);
  }
}

/**
 * The paths a helper operates on once it has read the state: the watch's
 * files under `root`, and — for an in-place watch — the user's checkout
 * and head branch the state names, not the worktree path the PR number
 * alone derives.
 */
// 状態を読み込んだヘルパーが操作するパス。
// `root` 配下の監視ファイルに加え、既存のチェックアウトを使う監視では、状態に記録されたユーザーのチェックアウトと先端ブランチを使う。
// 後者の場合、PR 番号だけから導かれる作業ツリーを使うわけではない。
export function statePaths(
  root: string,
  state: AutofixPrState,
): AutofixPrPaths {
  const paths = autofixPrPaths(root, state.prNumber);
  return state.inPlace
    ? { ...paths, worktreePath: state.worktreePath, branch: state.branch }
    : paths;
}

export function autofixPrPaths(root: string, prNumber: number): AutofixPrPaths {
  // The number goes into file names, the branch name and `refs/pull/<n>/head`.
  // この番号はファイル名、ブランチ名、および `refs/pull/<n>/head` に組み込まれる。
  assertPositiveInteger(prNumber, 'PR number');
  const tmp = join(root, '.qwen', 'tmp');
  return {
    worktreePath: join(tmp, `autofix-pr-${prNumber}`),
    statePath: join(tmp, `autofix-pr-${prNumber}-state.json`),
    gatePath: join(tmp, `autofix-pr-${prNumber}-gate.json`),
    checkedPath: join(tmp, `autofix-pr-${prNumber}-gate.checked`),
    snapshotPath: join(tmp, `autofix-pr-${prNumber}-snapshot.json`),
    repliesPath: join(tmp, `autofix-pr-${prNumber}-replies.json`),
    // Not `autofix-pr-<n>-…`: cleanup's sweep of the watch's files must not
    // take a lock another helper holds.
    // `autofix-pr-<n>-…` という名前は使わない。
    // cleanup が監視のファイルを一掃する際に、ほかのヘルパーが保持しているロックまで削除しないようにする。
    lockPath: join(tmp, `autofix-pr-${prNumber}.lock`),
    instructionsPath: join(tmp, `autofix-pr-${prNumber}-instructions.txt`),
    fixPath: join(tmp, `autofix-pr-${prNumber}-fix.json`),
    branch: `qwen-autofix/pr-${prNumber}`,
    headRef: `refs/qwen-autofix/pr-${prNumber}/head`,
  };
}

/**
 * Whether `path` is a regular file. The files of a watch sit beside its
 * worktree, in reach of the code a round runs: a FIFO planted under one of
 * their names would block whatever reads it, the lock held.
 */
// `path` が通常ファイルかどうかを調べる。
// 監視ファイルは作業ツリーの隣にあり、ラウンドが実行するコードからも届く。
// 通常ファイルだけを許可することで、ロックを保持したまま FIFO の読み取りで停止するのを防ぐ。
export function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * A regular file's text, or null when nothing is there. Opened without
 * following a link and without blocking, and judged by what was opened: a
 * FIFO put in its place after a check would otherwise hang the reader — the
 * daemon's included, which lists the watches on its own thread.
 */
// 通常ファイルの本文を返し、存在しなければ null を返す。
// リンクをたどらず、ブロックせずに開き、実際に開いた対象の種別を判定する。
// 事前確認の後で対象が FIFO に変わった場合にも、読み取りが停止しないようにするため。
// これは自分のスレッドで監視を列挙するデーモンにも当てはまる。
export function readRegularFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function readGateCursor(gatePath: string): AutofixPrGateCursor | null {
  if (lstatSync(gatePath, { throwIfNoEntry: false }) === undefined) {
    return null;
  }
  if (!isRegularFile(gatePath)) {
    throw new Error(`${gatePath} is not a regular file`);
  }
  const text = readRegularFile(gatePath);
  if (text === null) return null;
  const parsed = JSON.parse(text) as AutofixPrGateCursor;
  if (parsed.version !== 1) {
    throw new Error(
      `unsupported autofix-pr gate cursor version in ${gatePath}: ${String(parsed.version)}`,
    );
  }
  return { ...parsed, reportedTruncated: parsed.reportedTruncated ?? [] };
}

export function writeGateCursor(
  gatePath: string,
  cursor: AutofixPrGateCursor,
): void {
  atomicWriteFileSync(gatePath, `${JSON.stringify(cursor, null, 2)}\n`, {
    noFollow: true,
  });
}

/**
 * Whether two `host/owner/repo` triples name the same repository. GitHub
 * compares owner and repository names without case. The hosts are API
 * hosts: case, a trailing dot and the default port do not change the
 * instance, but any other port may name another one, so it is kept (unlike
 * remote matching, where a Git transport's port says nothing about the API).
 */
// 二つの `host/owner/repo` が同じリポジトリを表すか調べる。
// GitHub は所有者とリポジトリの名前の大小文字を区別しない。
// ここでのホストは API のホストであり、大小文字、末尾のドット、既定ポートの有無によってインスタンスは変わらない。
// 既定以外のポートは別インスタンスを表し得るため保持する。
// Git の転送に使うポートから API を特定できないリモート照合とは扱いが異なる。
export function sameRepository(
  a: { host: string; owner: string; repo: string },
  b: { host: string; owner: string; repo: string },
): boolean {
  return (
    normalizeGhHostForUrl(a.host) === normalizeGhHostForUrl(b.host) &&
    normalizeSegment(a.owner) === normalizeSegment(b.owner) &&
    normalizeSegment(a.repo) === normalizeSegment(b.repo)
  );
}

const SHA_RE = /^[0-9a-f]{40,64}$/;

/**
 * A branch name git accepts (`git check-ref-format --branch`), checked
 * without running git. The name reaches git inside refspecs, where a `:`
 * would name a second ref to write and a `*` a pattern.
 */
// Git が `git check-ref-format --branch` で認めるブランチ名か、Git を実行せずに検査する。
// この名前は refspec の一部として Git に渡され、そこでコロンは書き込み先参照の区切り、アスタリスクはパターンとして解釈される。
export function isBranchName(name: string): boolean {
  return !(
    name === '' ||
    name === '@' ||
    name.startsWith('-') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    // Control characters and space, and the characters git reserves.
    // 制御文字と空白、および Git が予約している文字。
    [...name].some((char) => char.charCodeAt(0) <= 0x20 || char === '\x7f') ||
    /[~^:?*[\\]/.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    name.includes('//') ||
    name
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.lock'))
  );
}

/** What a POSIX shell gives a meaning to, beyond what git refuses in a ref. */
// Git が参照名で禁止するもの以外に、POSIX シェルが特別な意味を与える文字。
const SHELL_SPECIAL = /[;&|$`<>()'"{}!#]/;

/**
 * Whether a name can go into a shell command as it is: the round's brief has
 * the fix agent fetch and merge `<remote>/<baseRefName>`.
 */
// 名前をそのままシェルコマンドに渡せるかどうか。
// ラウンドの指示では修正エージェントが `<remote>/<baseRefName>` をフェッチしてマージする。
export function isCommandSafeName(name: string): boolean {
  return !SHELL_SPECIAL.test(name);
}

/** The strings of a list read from a file, or [] for anything else. */
// ファイルから読み取ったリスト内の文字列。
// それ以外の入力では空配列。
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isRunList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => Number.isInteger(item));

function isPendingPost(value: unknown): value is PendingPost {
  const post = value as PendingPost | null;
  return (
    typeof post === 'object' &&
    post !== null &&
    (post.where === 'summary' || Number.isInteger(post.where)) &&
    isStringList(post.handled) &&
    typeof post.bodyHash === 'string' &&
    typeof post.sha === 'string' &&
    (post.needsHuman === undefined || isStringList(post.needsHuman))
  );
}

/**
 * Why a state file's values cannot be handed to git and gh as they are, or
 * null. The helpers pass the remote, the push target, the head ref and the
 * SHAs as arguments: a value starting with `-` would be read as an option
 * (`--upload-pack=<command>` runs a command), so whatever wrote the file —
 * by hand or through a tool — cannot widen what a helper does.
 */
export function stateDefect(state: AutofixPrState): string | null {
  const word = (value: unknown) =>
    typeof value === 'string' && value !== '' && !value.startsWith('-');
  if (
    !word(state.remote) ||
    !isBranchName(state.remote) ||
    !isCommandSafeName(state.remote)
  ) {
    return 'remote';
  }
  if (!word(state.pushTarget)) return 'pushTarget';
  if (!word(state.headRefName) || !isBranchName(state.headRefName)) {
    return 'headRefName';
  }
  if (
    !word(state.baseRefName) ||
    !isBranchName(state.baseRefName) ||
    !isCommandSafeName(state.baseRefName)
  ) {
    return 'baseRefName';
  }
  if (!isOwnerRepo(`${state.owner}/${state.repo}`)) return 'owner/repo';
  if (typeof state.host !== 'string' || !HOSTNAME_RE.test(state.host)) {
    return 'host';
  }
  if (!Number.isInteger(state.prNumber) || state.prNumber < 1) {
    return 'prNumber';
  }
  if (
    typeof state.lastKnownHeadSha !== 'string' ||
    !SHA_RE.test(state.lastKnownHeadSha)
  ) {
    return 'lastKnownHeadSha';
  }
  if (
    !Array.isArray(state.pushedShas) ||
    !state.pushedShas.every(
      (sha) => typeof sha === 'string' && SHA_RE.test(sha),
    )
  ) {
    return 'pushedShas';
  }
  // Lists the helpers spread and look up: anything else would fail them
  // halfway through, or count a budget wrong.
  // ヘルパーが展開または検索するリスト。
  // 型が違うと処理が途中で失敗したり、残り回数を誤って数えたりする。
  if (!isStringList(state.handledCommentIds)) return 'handledCommentIds';
  if (!isStringList(state.postedCommentIds)) return 'postedCommentIds';
  if (state.handledChecks !== undefined && !isStringList(state.handledChecks)) {
    return 'handledChecks';
  }
  if (state.rerunChecks !== undefined && !isStringList(state.rerunChecks)) {
    return 'rerunChecks';
  }
  if (state.deferredRuns !== undefined && !isRunList(state.deferredRuns)) {
    return 'deferredRuns';
  }
  if (state.heldChecks !== undefined && !isStringList(state.heldChecks)) {
    return 'heldChecks';
  }
  if (
    state.pendingPosts !== undefined &&
    !(
      Array.isArray(state.pendingPosts) &&
      state.pendingPosts.every(isPendingPost)
    )
  ) {
    return 'pendingPosts';
  }
  if (
    state.pushCount !== undefined &&
    !(Number.isInteger(state.pushCount) && state.pushCount >= 0)
  ) {
    return 'pushCount';
  }
  if (
    state.lastPush !== undefined &&
    !(
      typeof state.lastPush === 'object' &&
      state.lastPush !== null &&
      typeof state.lastPush.sha === 'string' &&
      SHA_RE.test(state.lastPush.sha) &&
      typeof state.lastPush.snapshotRoundId === 'string' &&
      state.lastPush.snapshotRoundId.length > 0
    )
  ) {
    return 'lastPush';
  }
  // `schedule` puts these into the scheduled task's prompt.
  // `schedule` が定期タスクのプロンプトに組み込む項目。
  if (state.watch !== undefined && !isWatchOptions(state.watch)) {
    return 'watch';
  }
  if (
    state.needsHuman !== undefined &&
    !(
      Array.isArray(state.needsHuman) &&
      state.needsHuman.every(isNeedsHumanItem)
    )
  ) {
    return 'needsHuman';
  }
  if (
    state.reportedNeedsHuman !== undefined &&
    !(
      typeof state.reportedNeedsHuman === 'object' &&
      state.reportedNeedsHuman !== null &&
      typeof state.reportedNeedsHuman.sha === 'string' &&
      SHA_RE.test(state.reportedNeedsHuman.sha) &&
      isStringList(state.reportedNeedsHuman.texts)
    )
  ) {
    return 'reportedNeedsHuman';
  }
  if (state.preparedAt !== undefined && typeof state.preparedAt !== 'string') {
    return 'preparedAt';
  }
  if (
    state.ended !== undefined &&
    !(
      typeof state.ended === 'object' &&
      state.ended !== null &&
      typeof state.ended.at === 'string' &&
      typeof state.ended.reason === 'string'
    )
  ) {
    return 'ended';
  }
  if (
    state.failingChecks !== undefined &&
    !(
      Array.isArray(state.failingChecks) &&
      state.failingChecks.every(isFailingCheck)
    )
  ) {
    return 'failingChecks';
  }
  if (state.inPlace !== undefined && state.inPlace !== true) {
    return 'inPlace';
  }
  if (state.inPlaceWatch !== undefined && state.inPlaceWatch !== true) {
    return 'inPlaceWatch';
  }
  return null;
}

function isFailingCheck(value: unknown): value is FailingCheck {
  const check = value as FailingCheck | null;
  return (
    typeof check === 'object' &&
    check !== null &&
    typeof check.identity === 'string' &&
    typeof check.check === 'string' &&
    typeof check.head === 'string' &&
    Number.isInteger(check.pushes) &&
    check.pushes >= 0 &&
    SHA_RE.test(check.head) &&
    (check.lastPush === undefined || SHA_RE.test(check.lastPush)) &&
    (check.unanswered === undefined ||
      (Array.isArray(check.unanswered) &&
        check.unanswered.every(
          (entry: UnansweredHead | null) =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof entry.sha === 'string' &&
            SHA_RE.test(entry.sha) &&
            Number.isInteger(entry.pushes) &&
            entry.pushes >= 0,
        )))
  );
}

function isWatchOptions(value: unknown): value is AutofixPrWatchOptions {
  const watch = value as AutofixPrWatchOptions | null;
  return (
    typeof watch === 'object' &&
    watch !== null &&
    WATCH_INTERVALS.includes(watch.every) &&
    typeof watch.reply === 'boolean' &&
    (watch.resolve === undefined || typeof watch.resolve === 'boolean') &&
    typeof watch.instructions === 'string' &&
    watch.instructions.length <= MAX_INSTRUCTIONS_CHARS &&
    // A prompt is one line, and says what it shows.
    // プロンプトは一行に収め、画面に見える文字がそのまま指示になるようにする。
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(watch.instructions) &&
    // It goes into the gate command.
    // タスクの識別子はゲートのコマンドに渡される。
    (watch.task === undefined || /^[0-9a-f]{12}$/.test(watch.task))
  );
}

function isNeedsHumanItem(value: unknown): value is NeedsHumanItem {
  const item = value as NeedsHumanItem | null;
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof item.sha === 'string' &&
    typeof item.at === 'string' &&
    typeof item.text === 'string'
  );
}

export function readState(statePath: string): AutofixPrState | null {
  // A FIFO planted under the name would block every helper; a link, even
  // one to nothing, is no state the helpers wrote.
  // この名前の FIFO はすべてのヘルパーの読み取りを待たせてしまう。
  // リンクも、参照先の有無を問わず、ヘルパーが書いた状態ファイルとしては認めない。
  const entry = lstatSync(statePath, { throwIfNoEntry: false });
  if (entry === undefined) return null;
  if (!entry.isFile()) {
    throw new Error(
      `${statePath} is not a regular file; \`qwen autofix-pr cleanup <pr> --force\` discards it.`,
    );
  }
  // Replaced since by something that is no regular file: refused alike.
  // その後、通常ファイル以外に置き換わった場合も同様に拒否する。
  let text: string | null;
  try {
    text = readRegularFile(statePath);
  } catch {
    throw new Error(
      `${statePath} is not a regular file; \`qwen autofix-pr cleanup <pr> --force\` discards it.`,
    );
  }
  if (text === null) return null;
  const parsed = JSON.parse(text) as AutofixPrState;
  if (parsed.version !== 1) {
    throw new Error(
      `unsupported autofix-pr state version in ${statePath}: ${String(parsed.version)}`,
    );
  }
  const defect = stateDefect(parsed);
  if (defect) {
    throw new Error(
      `${statePath} has an invalid ${defect}; run \`qwen autofix-pr cleanup ${String(parsed.prNumber)} --force\` and prepare the watch again.`,
    );
  }
  // The fields these hold, and nothing else: what reaches `status`, a
  // rebuilt state and the next write is what the helpers wrote.
  // 各項目について、ここに挙げたフィールドだけを取り出す。
  // `status`、再構築した状態、次回の書き込みに渡す内容を、ヘルパー自身が書いたものに限る。
  const {
    watch,
    ended,
    needsHuman,
    reportedNeedsHuman,
    failingChecks,
    lastPush,
  } = parsed;
  return {
    ...parsed,
    ...(lastPush
      ? {
          lastPush: {
            sha: lastPush.sha,
            snapshotRoundId: lastPush.snapshotRoundId,
          },
        }
      : {}),
    ...(watch
      ? {
          watch: {
            every: watch.every,
            reply: watch.reply,
            ...(watch.resolve !== undefined ? { resolve: watch.resolve } : {}),
            instructions: watch.instructions,
            ...(watch.task !== undefined ? { task: watch.task } : {}),
          },
        }
      : {}),
    ...(ended ? { ended: { at: ended.at, reason: ended.reason } } : {}),
    ...(needsHuman
      ? {
          needsHuman: needsHuman.map(({ sha, at, text }) => ({
            sha,
            at,
            text,
          })),
        }
      : {}),
    ...(reportedNeedsHuman
      ? {
          reportedNeedsHuman: {
            sha: reportedNeedsHuman.sha,
            texts: [...reportedNeedsHuman.texts],
          },
        }
      : {}),
    ...(failingChecks
      ? {
          failingChecks: failingChecks.map(
            ({ identity, check, head, pushes, lastPush, unanswered }) => ({
              identity,
              check,
              head,
              pushes,
              ...(lastPush === undefined ? {} : { lastPush }),
              ...(unanswered === undefined
                ? {}
                : {
                    unanswered: unanswered.map(({ sha, pushes }) => ({
                      sha,
                      pushes,
                    })),
                  }),
            }),
          ),
        }
      : {}),
  };
}

/**
 * Writes of a watch's files replace a link rather than follow it: the code
 * a round runs could plant one there to have a helper write outside
 * `.qwen/tmp`.
 */
// 監視ファイルへの書き込みではリンクをたどらずに置き換える。
// ラウンド内でリンクを作成されても、ヘルパーの書き込みが `.qwen/tmp` の外に及ばないようにする。
export const NO_FOLLOW = { noFollow: true } as const;

export function writeState(statePath: string, state: AutofixPrState): void {
  atomicWriteFileSync(
    statePath,
    `${JSON.stringify(state, null, 2)}\n`,
    NO_FOLLOW,
  );
}

/**
 * Where the history of a PR of one repository is kept. One clone can watch
 * PRs of the same number in several repositories (a fork and its upstream),
 * so the file is named after the repository as well.
 */
// 特定のリポジトリの PR 履歴の保存先。
// 一つのクローンで、フォーク元とフォーク先など、異なるリポジトリの同じ番号の PR を監視することがある。
// このためファイル名にはリポジトリの情報も含める。
export function historyPath(
  paths: AutofixPrPaths,
  repository: { host: string; owner: string; repo: string },
): string {
  // `+` and `@` appear in no host, owner or repository name, so every
  // repository has a name of its own; `.history.json` keeps the name from
  // ever ending like a file the skill may write (`-plan.json`).
  // ホスト名、所有者名、リポジトリ名には `+` と `@` が現れないため、これらを区切りに使えば各リポジトリに固有の名前が付く。
  // `.history.json` で終わるようにして、スキルが書くファイル（`-plan.json`）と同じ末尾にならないようにする。
  const slug = [
    normalizeGhHostForUrl(repository.host).replace(/:/g, '@'),
    normalizeSegment(repository.owner),
    normalizeSegment(repository.repo),
  ]
    .join('+')
    .replace(/[^a-z0-9._@+-]/g, '_');
  return join(
    dirname(paths.statePath),
    `${historyPrefix(paths)}${slug}.history.json`,
  );
}

/** Every history file of the PR's number starts with this. */
// 同じ PR 番号に属するすべての履歴ファイルが、この文字列で始まる。
export function historyPrefix(paths: AutofixPrPaths): string {
  return basename(paths.statePath).replace(/-state\.json$/, '-history-');
}

export function readHistory(path: string): AutofixPrHistory | null {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
  // Its callers replace an unreadable history.
  // 呼び出し元は読み取れない履歴を置き換える。
  if (!isRegularFile(path)) throw new Error(`${path} is not a regular file`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as AutofixPrHistory;
  if (parsed.version !== 1) {
    throw new Error(
      `unsupported autofix-pr history version in ${path}: ${String(parsed.version)}`,
    );
  }
  // A field that is not what it should be is dropped, not the history: the
  // rest still keeps a later watch from answering or re-running twice.
  // 形式が正しくないフィールドだけを捨て、履歴の残りは保持する。
  // 残った情報を使えば、後の監視で返信や再実行が重複するのを防げる。
  return {
    ...parsed,
    handledCommentIds: stringList(parsed.handledCommentIds),
    postedCommentIds: stringList(parsed.postedCommentIds),
    handledChecks: stringList(parsed.handledChecks),
    rerunChecks: stringList(parsed.rerunChecks),
    handledConflictSha:
      typeof parsed.handledConflictSha === 'string' &&
      SHA_RE.test(parsed.handledConflictSha)
        ? parsed.handledConflictSha
        : null,
    pendingPosts: Array.isArray(parsed.pendingPosts)
      ? parsed.pendingPosts.filter(isPendingPost)
      : [],
    deferredRuns: Array.isArray(parsed.deferredRuns)
      ? parsed.deferredRuns.filter((run) => Number.isInteger(run))
      : [],
    heldChecks: stringList(parsed.heldChecks),
  };
}

/** Adds what a watch's state posted and handled to its PR's history. */
// 一つの監視が投稿した内容と対処した事項を、その PR の履歴に追加する。
export function keepHistory(
  paths: AutofixPrPaths,
  state: AutofixPrState,
): string {
  const path = historyPath(paths, state);
  let earlier: AutofixPrHistory | null = null;
  try {
    earlier = readHistory(path);
  } catch {
    // An unreadable history is replaced rather than blocking cleanup.
    // 履歴が読み取れなければ置き換え、cleanup が先に進めるようにする。
  }
  if (earlier && !sameRepository(earlier, state)) earlier = null;
  const union = (a: unknown, b: unknown) => [
    ...new Set([...stringList(a), ...stringList(b)]),
  ];
  const history: AutofixPrHistory = {
    version: 1,
    host: state.host,
    owner: state.owner,
    repo: state.repo,
    prNumber: state.prNumber,
    handledCommentIds: union(
      earlier?.handledCommentIds,
      state.handledCommentIds,
    ),
    postedCommentIds: union(earlier?.postedCommentIds, state.postedCommentIds),
    handledChecks: union(earlier?.handledChecks, state.handledChecks),
    rerunChecks: union(earlier?.rerunChecks, state.rerunChecks),
    handledConflictSha:
      state.handledConflictSha ?? earlier?.handledConflictSha ?? null,
    // The watch's own lists: `prepare` started it from the history, and
    // `reply` and `rerun` have settled what they could since. Merging the
    // history in again would bring back what was settled.
    // 監視自身のリスト。
    // `prepare` が履歴から初期化した後、`reply` と `rerun` が確定できた項目を処理している。
    // ここで履歴を再びマージすると、確定済みの項目が戻ってしまう。
    pendingPosts: state.pendingPosts ?? earlier?.pendingPosts ?? [],
    deferredRuns: state.deferredRuns ?? earlier?.deferredRuns ?? [],
    heldChecks: state.heldChecks ?? earlier?.heldChecks ?? [],
  };
  // A directory planted under the name would refuse the write forever.
  // 同じ名前のディレクトリがあると、書き込みがいつまでも成功しない。
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile() && !entry.isSymbolicLink()) {
    rmSync(path, { recursive: true, force: true });
  }
  atomicWriteFileSync(path, `${JSON.stringify(history, null, 2)}\n`, NO_FOLLOW);
  return path;
}

/**
 * Longer than any helper may run (a push waits up to nine minutes for its
 * hooks, inside the shell tool's ten), so a lock this old is left over.
 */
// どのヘルパーの実行上限よりも長い。
// プッシュがフックを待つのは最長9分で、シェルツールの上限は10分。
// この時間を過ぎたロックは以前の実行の残りである。
const LOCK_STALE_MS = 15 * 60_000;

interface LockToken {
  pid: number;
  /** The pid namespace: a pid means something only inside its own. */
  // PID 名前空間。
  // PID が意味を持つのは自身の名前空間内だけ。
  ns: string | null;
  at: number;
  id: string;
}

function pidNamespace(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

/**
 * Whether a lock was left by a helper that is gone. A sandbox may run each
 * command in a pid namespace of its own, where pids repeat and pid 1 is
 * always alive, so the holder's pid is asked only from the same namespace;
 * otherwise a lock is stale once it is older than any helper runs.
 */
// すでに終了したヘルパーが残したロックかどうかを調べる。
// サンドボックスがコマンドごとに別の PID 名前空間を使う場合、同じ PID が再利用され、PID 1 は常に存在する。
// 保持者の PID を確かめるのは同じ名前空間にいるときだけ。
// それ以外では、すべてのヘルパーの最長実行時間を超えて初めて古いロックと見なす。
function lockIsStale(raw: string, mtimeMs: number): boolean {
  let token: LockToken | null = null;
  try {
    token = JSON.parse(raw) as LockToken;
  } catch {
    // Unreadable: judged by its age alone.
    // 読み取れなければ、経過時間だけで判定する。
  }
  const at = typeof token?.at === 'number' ? token.at : mtimeMs;
  if (Date.now() - at > LOCK_STALE_MS) return true;
  if (!token || token.ns !== pidNamespace()) return false;
  return !processAlive(token.pid);
}

/**
 * Runs `fn` holding the watch's lock, so two helpers never read and write
 * the state file at once (the model may issue tool calls in parallel): the
 * second would write back what it read and undo the first one's record of
 * a push, a reply or a re-run. The lock appears whole, through a hard link
 * of a file already written, and is removed only while it is still ours.
 */
// 監視のロックを保持して `fn` を実行する。
// モデルが複数のツールを並行して呼び出しても、二つのヘルパーが同時に状態ファイルを読み書きすることはない。
// 並行して読み書きすると、後のヘルパーが先に読み込んだ内容を書き戻し、最初のプッシュ、返信、再実行の記録を消しかねない。
// 書き込み済みファイルのハードリンクを作るため、ロックは完全な状態で出現する。
// 削除するのは自分が所有している間だけ。
export function withWatchLock<T>(
  paths: AutofixPrPaths,
  prNumber: number,
  fn: () => T,
): T {
  const lockPath = paths.lockPath;
  const token = JSON.stringify({
    pid: process.pid,
    ns: pidNamespace(),
    at: Date.now(),
    id: randomUUID(),
  } satisfies LockToken);
  const pending = `${lockPath}.${randomUUID()}`;
  try {
    writeFileSync(pending, token, { flag: 'wx' });
  } catch (err) {
    // No directory to hold the lock: no watch was ever prepared here, or
    // its files were removed since. `prepare` makes the directory first.
    // ロックを置くディレクトリがない。
    // ここで監視が準備されたことがないか、準備後にファイルが削除されたことを示す。
    // `prepare` は最初にディレクトリを作る。
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AutofixPrRefusal(
        'not_prepared',
        `PR #${prNumber} is not prepared here; run \`qwen autofix-pr prepare ${prNumber} --repo <owner>/<repo>\` first.`,
      );
    }
    throw err;
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (takeLock(pending, lockPath, token)) break;
      if (attempt >= 4) {
        throw new Error(`could not take the lock ${lockPath}`);
      }
      let stat;
      try {
        stat = lstatSync(lockPath);
      } catch {
        continue; // Released meanwhile.（その間にロックが解放された。）
      }
      if (stat.isSymbolicLink()) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(
          `${lockPath} is not a lock file; remove it, or run \`qwen autofix-pr cleanup ${prNumber} --force\`.`,
        );
      }
      let held: string;
      try {
        held = readFileSync(lockPath, 'utf8');
      } catch {
        continue; // Released meanwhile.（その間にロックが解放された。）
      }
      if (attempt === 0 && lockIsStale(held, stat.mtimeMs)) {
        if (breakStaleLock(lockPath, held, pending)) break;
        continue;
      }
      throw new AutofixPrRefusal(
        'busy',
        `another autofix-pr helper is working on PR #${prNumber}; run one at a time (a lock left by a helper that was killed expires after ${LOCK_STALE_MS / 60_000} minutes, or \`qwen autofix-pr cleanup ${prNumber} --force\` removes it).`,
      );
    }
  } finally {
    rmSync(pending, { force: true });
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath);
    } catch {
      // Already gone.
      // すでに削除されている。
    }
  }
}

/**
 * Takes over a stale lock: under `<lock>.break`, so one helper at a time,
 * the lock still holding the stale token is replaced by `pending` (this
 * helper's own token) in one rename. The lock path never stands empty, so
 * no other helper can slip in between, and a fresh lock is never touched.
 * True when this helper now holds the lock.
 */
// 古いロックを引き継ぐ。
// `<lock>.break` の保護下で一つのヘルパーだけが操作し、古いトークンを保持したままのロックを一回の rename で `pending`（このヘルパー自身のトークン）に置き換える。
// ロックのパスが空く瞬間がないため、ほかのヘルパーは割り込めず、新しいロックには触れない。
// このヘルパーがロックを取得できたら true。
export function breakStaleLock(
  lockPath: string,
  stale: string,
  pending: string,
): boolean {
  const breaker = `${lockPath}.break`;
  if (!takeBreaker(breaker)) return false;
  try {
    let current: string;
    try {
      current = readFileSync(lockPath, 'utf8');
    } catch {
      return false; // Gone already: the caller takes it the usual way.（すでにロックがないため、呼び出し元が通常の方法で取得する。）
    }
    if (current !== stale) return false;
    renameSync(pending, lockPath);
    return true;
  } finally {
    rmSync(breaker, { force: true });
  }
}

/**
 * Takes `<lock>.break`. One left by a killed helper is cleared once it is a
 * minute old — either way from now, for a clock that is off — and taken.
 */
// `<lock>.break` を取得する。
// 強制終了したヘルパーが残したものは、時刻のずれを考慮し、タイムスタンプが現在より過去でも未来でも1分離れていれば消去して取得する。
function takeBreaker(breaker: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(breaker, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      try {
        if (Math.abs(Date.now() - statSync(breaker).mtimeMs) <= 60_000) {
          return false;
        }
        rmSync(breaker, { force: true });
      } catch {
        // Gone: try again.
        // すでにないため、もう一度試す。
      }
    }
  }
  return false;
}

/** Creates the lock, or answers false when it exists. */
// ロックを作成する。
// すでに存在する場合は false を返す。
function takeLock(pending: string, lockPath: string, token: string): boolean {
  try {
    linkSync(pending, lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
  }
  // No hard links on this file system: an exclusive create is still
  // exclusive, though its content lands a moment later.
  // このファイルシステムではハードリンクを作れない。
  // 排他的作成でも排他性は保てるが、内容が書き込まれるのはその直後になる。
  try {
    writeFileSync(lockPath, token, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, under another user.
    // EPERM は、別のユーザーのプロセスとして存在することを示す。
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function currentSessionId(): string {
  return process.env['QWEN_CODE_SESSION_ID']?.trim() ?? '';
}

export function requireState(
  statePath: string,
  prNumber: number,
): AutofixPrState {
  const state = readState(statePath);
  if (!state) {
    throw new AutofixPrRefusal(
      'not_prepared',
      `PR #${prNumber} is not prepared here; run \`qwen autofix-pr prepare ${prNumber} --repo <owner>/<repo>\` first.`,
    );
  }
  if (state.prNumber !== prNumber) {
    throw new Error(
      `PR #${prNumber}'s state file (${statePath}) records PR #${state.prNumber}; delete ${statePath} and run prepare again.`,
    );
  }
  return state;
}

const WATCH_TRACK_MAX_BUFFER = 64 * 1024 * 1024;

function watchTrackGitEnv(): NodeJS.ProcessEnv {
  return {
    ...sanitizedGitEnv(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '0',
    GIT_GLOB_PATHSPECS: '0',
    GIT_NOGLOB_PATHSPECS: '0',
  };
}

export function watchFilePathspecs(prNumber: number): string[] {
  return [
    `:(icase,glob).qwen/tmp/autofix-pr-${prNumber}-*`,
    `:(icase,glob).qwen/tmp/autofix-pr-${prNumber}.lock*`,
    `:(icase).qwen/tmp/autofix-pr-${prNumber}`,
  ];
}

function isWatchFilePath(entry: string, prNumber: number): boolean {
  const lower = entry.toLowerCase();
  const base = `.qwen/tmp/autofix-pr-${prNumber}`;
  return (
    lower.startsWith(`${base}-`) ||
    lower.startsWith(`${base}.lock`) ||
    lower === base ||
    lower.startsWith(`${base}/`)
  );
}

function throwTrackedWatchFiles(
  checkout: string,
  prNumber: number,
  tracked: string[],
): never {
  const shown =
    tracked.length > 3
      ? `${tracked.slice(0, 3).join(', ')}, +${tracked.length - 3} more`
      : tracked.join(', ');
  throw new Error(
    `PR #${prNumber}'s watch file(s) are tracked by git in ${checkout} (${shown}); remove them from the branch before starting --in-place.`,
  );
}

/**
 * Refuse when any watch file of this PR is tracked in the local git index
 * (state, history, gate cursor, instructions, replies, lock/lock-break, or
 * worktree entry under `.qwen/tmp/autofix-pr-<n>*`). Uses sanitized git env,
 * explicit pathspec-magic env resets, and `GIT_TIMEOUT_MS`; fails closed on
 * any git error.
 */
// 対象 PR の監視ファイルをローカルの Git インデックスが一つでも追跡していれば拒否する。
// 対象は状態、履歴、ゲートのカーソル、指示、返信、ロックとその解除用ロック、および `.qwen/tmp/autofix-pr-<n>*` 配下の作業ツリー登録。
// Git の環境を整理し、パス仕様の解釈を切り替える環境設定を明示的にリセットして、`GIT_TIMEOUT_MS` を適用する。
// Git がエラーを返した場合も処理を拒否する。
export function assertWatchFilesNotTracked(
  checkout: string,
  prNumber: number,
): void {
  const res = spawnSync(
    'git',
    ['-C', checkout, 'ls-files', '-z', '--', ...watchFilePathspecs(prNumber)],
    {
      encoding: 'utf8',
      maxBuffer: WATCH_TRACK_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
      env: watchTrackGitEnv(),
    },
  );
  if (res.error || res.status !== 0) {
    throw new Error(
      `git cannot check whether PR #${prNumber}'s watch files are tracked in ${checkout}; fix the repository before starting --in-place.`,
    );
  }
  const tracked = (res.stdout ?? '').split('\0').filter((e) => e !== '');
  if (tracked.length > 0) {
    throwTrackedWatchFiles(checkout, prNumber, tracked);
  }
}

function listTreeEntries(
  checkout: string,
  treeish: string,
  prNumber: number,
  pathPrefix?: string,
  recursive = false,
): Array<{ type: string; name: string }> {
  const args = ['-C', checkout, 'ls-tree'];
  if (recursive) args.push('-r');
  args.push('-z', treeish);
  if (pathPrefix !== undefined) args.push('--', pathPrefix);
  const res = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: WATCH_TRACK_MAX_BUFFER,
    timeout: GIT_TIMEOUT_MS,
    env: watchTrackGitEnv(),
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `git cannot check whether PR #${prNumber}'s head (${treeish}) tracks watch files in ${checkout}; fix the repository before continuing --in-place.`,
    );
  }
  const entries: Array<{ type: string; name: string }> = [];
  for (const record of (res.stdout ?? '').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const meta = record.slice(0, tab).split(' ');
    entries.push({ type: meta[1] ?? '', name: record.slice(tab + 1) });
  }
  return entries;
}

/**
 * Refuse when the fetched PR head tree tracks any watch file of this PR.
 * Walks root -> `.qwen/` -> `tmp/` case-insensitively without `ls-tree`
 * pathspec magic (which git `ls-tree` rejects), so a behind checkout or an
 * in-place fast-forward can never materialize a forged watch file from the
 * PR branch.
 */
// フェッチした PR の先端ツリーが対象 PR の監視ファイルを追跡していれば拒否する。
// ルートから `.qwen/`、`tmp/` の順に大小文字を区別せず調べる。
// `git ls-tree` が受け付けない特殊なパス指定には依存しない。
// 遅れていたチェックアウトや既存チェックアウトの早送りによって、PR ブランチにある不正な監視ファイルが展開されることを防ぐ。
export function assertTreeHasNoWatchFiles(
  checkout: string,
  prNumber: number,
  treeish: string,
): void {
  const top = listTreeEntries(checkout, treeish, prNumber);
  const qwenDirs = top.filter(
    (e) => e.type === 'tree' && e.name.toLowerCase() === '.qwen',
  );
  if (qwenDirs.length === 0) return;
  const tracked: string[] = [];
  for (const qwen of qwenDirs) {
    const insideQwen = listTreeEntries(
      checkout,
      treeish,
      prNumber,
      `${qwen.name}/`,
    );
    const tmpDirs = insideQwen.filter(
      (e) => e.type === 'tree' && basename(e.name).toLowerCase() === 'tmp',
    );
    for (const tmp of tmpDirs) {
      const files = listTreeEntries(
        checkout,
        treeish,
        prNumber,
        `${tmp.name}/`,
        true,
      );
      for (const f of files) {
        if (isWatchFilePath(f.name, prNumber)) {
          tracked.push(f.name);
        }
      }
    }
  }
  if (tracked.length > 0) {
    throwTrackedWatchFiles(checkout, prNumber, tracked);
  }
}

/** `--task` of a round's helpers: the scheduled task that woke the round. */
// ラウンドを起動した定期タスク。
// 各ヘルパーの `--task` で指定する。
export const TASK_OPTION = {
  type: 'string',
  describe:
    "The scheduled task that woke the round (its prompt's --task): refused unless it still drives the watch",
} as const;

/** The `--task` a helper was given, or undefined. */
// ヘルパーに指定した `--task` の値。
// 省略時は undefined。
export function taskArg(argv: Record<string, unknown>): string | undefined {
  return argv['task'] === undefined ? undefined : String(argv['task']);
}

/**
 * The checks of a round's helpers: the session owns the watch, a `cleanup`
 * that kept the worktree has not ended it, and — given the task that woke
 * the round — that task still drives it. A fire queued before a later
 * `schedule` replaced its task, or before the watch was stopped, is refused
 * here rather than act on the PR with options the user has since changed.
 */
// ラウンドのヘルパーは、セッションが監視を所有していること、作業ツリーを残す `cleanup` によって監視が終了していないこと、起動元タスクが指定されていれば今もそのタスクが監視を駆動していることを確かめる。
// 後の `schedule` がタスクを置き換える前や監視が停止する前にキューに入った実行は、ユーザーが変更した古いオプションで PR を操作しないよう、ここで拒否する。
export function assertWatching(state: AutofixPrState, task?: string): void {
  // First: a stopped watch says so to whichever session asks.
  // 最初に監視が停止しているか確かめ、停止済みならどのセッションからの問い合わせにもそう伝える。
  if (state.ended) {
    throw new AutofixPrRefusal(
      'watch_stopped',
      `PR #${state.prNumber}'s watch was stopped (${state.ended.reason}); ` +
        `its worktree was kept. Start it again with /autofix-pr ${state.prNumber}.`,
    );
  }
  assertOwnedBySession(state);
  if (task !== undefined && state.watch?.task !== task) {
    throw new AutofixPrRefusal(
      'task_replaced',
      `task ${task} no longer drives PR #${state.prNumber}'s watch; ` +
        `delete the task whose gate has --task ${task}` +
        (state.watch?.task
          ? `, not the one with --task ${state.watch.task}, which drives it.`
          : '.'),
    );
  }
}

/** `gh` answered that what it asked for is not there: its own words, not
 * the command line, which names what was asked. */
// `gh` 自身の応答に、要求したものが存在しないと示されているかを調べる。
// 要求内容が書かれたコマンドラインの文言とは区別する。
export function ghNotFound(err: unknown): boolean {
  const stderr = (err as { stderr?: unknown }).stderr;
  return /\(HTTP 404\)/.test(typeof stderr === 'string' ? stderr : '');
}

export function isTakeOver(
  state: Pick<AutofixPrState, 'sessionId'>,
  takeOver?: boolean,
): boolean {
  return takeOver === true && state.sessionId !== currentSessionId();
}

export function repositoryMismatchMessage(
  state: Pick<AutofixPrState, 'host' | 'owner' | 'repo'>,
  prNumber: number,
  host: string,
  repo: string,
): string {
  const watched = `${state.host}/${state.owner}/${state.repo}`;
  return (
    `PR #${prNumber} here is a watch of ${watched}, not ${host}/${repo}. ` +
    `Run \`qwen autofix-pr cleanup ${prNumber}\` first.`
  );
}

export function assertOwnedBySession(state: AutofixPrState): void {
  const sessionId = currentSessionId();
  if (state.sessionId !== sessionId) {
    const takeOverCommand = state.watch
      ? `\`/autofix-pr resume ${state.prNumber}\``
      : state.inPlace
        ? `\`/autofix-pr ${state.prNumber} --in-place --watch\``
        : `\`/autofix-pr ${state.prNumber}\``;
    throw new AutofixPrRefusal(
      'watched_elsewhere',
      `PR #${state.prNumber} is watched by another session ` +
        `(${state.sessionId || 'no session'}). Take it over with ` +
        takeOverCommand +
        `, end it keeping its work with ` +
        `\`qwen autofix-pr cleanup ${state.prNumber} --take-over\` (what ` +
        `\`/autofix-pr stop ${state.prNumber}\` runs), or discard it with ` +
        `\`cleanup ${state.prNumber} --force\`.`,
    );
  }
}
