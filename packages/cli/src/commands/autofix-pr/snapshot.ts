/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr snapshot`: read a PR once and report what changed, plus
// the one action the /autofix-pr skill takes next.
//
// Two modes share the reading and the trust rules:
// - Prepared mode compares against the state file `prepare` wrote and never
//   moves the cursor: only a later push, reply, re-run or sync does. It
//   records only which checks it saw fail and pass, for the budget of fix
//   pushes per failing check.
// - `--gate` is the probe behind a scheduled task's gate
//   (docs/design/2026-10-21-scheduled-task-gate.md): it needs no worktree,
//   keeps its own cursor of what it already reported, prints only the
//   transitions since the last run and prints nothing when there are none,
//   so the session is woken only for them.
// `qwen autofix-pr snapshot` は PR を一度読み取り、変化した内容と、次に /autofix-pr スキルが取る操作を一つ報告する。
// 二つのモードで読み取りと信頼判定のルールを共有する。
// 準備済みモードは `prepare` が書いた状態ファイルと比較し、カーソルは動かさない。
// カーソルが進むのは後のプッシュ、返信、再実行、同期のときだけ。
// 失敗したチェックごとの修正プッシュ回数を管理するため、成功または失敗を確認したチェックだけを記録する。
// `--gate` は定期タスクのゲートで使うプローブ（docs/design/2026-10-21-scheduled-task-gate.md）。
// 作業ツリーを必要とせず、報告済みの内容を専用カーソルで管理する。
// 前回からの状態変化だけを出力し、変化がなければ出力しないので、セッションが起きるのは変化があるときだけ。

// 【補足】このファイルの役割: autofix-pr の「目」にあたるモジュール。GitHub GraphQL API（gh api graphql 経由）で
// PR の状態・CI チェック・レビュー/スレッド/コメントを読み、信頼判定（classify）を経て SnapshotEvent の配列と
// 次の action（stop/resync/fix/wait）にまとめる。
// - 準備済みモード: /autofix-pr スキルの各周期の最初に `qwen autofix-pr snapshot <pr>` として呼ばれ（runSnapshot）、
//   結果を周期のスナップショットファイル（fix.ts の roundSnapshotPath）にも保存する。
// - ゲートモード: schedule.ts が作る定期タスクの gate コマンド `snapshot <pr> --gate ...` として、
//   LLM を介さず cron 発火ごとに実行される（runGate）。変化が無ければ何も出力せず、セッションは起こされない。
// 他ファイルからも部品として使われる: reply.ts（buildSnapshot/fetchPrData/heldKeys/isOwnReply）、
// rerun.ts（checkEvents/failedJobsOfRun/rerunFrom）、push.ts/sync.ts など。
// 主な処理の流れ: fetchPrData()（ページング込みで取得）→ buildSnapshot()/buildGateSnapshot()（イベント化）→ JSON 1 行で出力。

import type { CommandModule } from 'yargs';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { dirname } from 'node:path';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  ensureAuthenticated,
  gh,
  isOwnerRepo,
  resolveGhHost,
  setGhHost,
} from '../review/lib/gh.js';
import {
  GATE_OUTPUT_BUDGET_BYTES,
  jsonBytes,
} from '../review/lib/gate-budget.js';
import { normalizeSegment } from '../review/lib/remote-match.js';
import {
  MAX_CHECK_FIX_PUSHES,
  MAX_FAILING_CHECKS,
  MAX_PUSHES,
  REPLY_MARKER,
  assertWatching,
  autofixPrPaths,
  checkAttemptKey,
  ghNotFound,
  isRegularFile,
  NO_FOLLOW,
  readGateCursor,
  readState,
  resolveWatchRoot,
  requireState,
  rerunFloors,
  sameRepository,
  withWatchLock,
  writeGateCursor,
  writeState,
  type AutofixPrGateCursor,
  type AutofixPrState,
  type FailingCheck,
  type UnansweredHead,
} from './state.js';
import { remoteRef } from './worktree.js';
import {
  assertNoFixInFlight,
  fixInFlight,
  freshAttempt,
  readFixMarker,
} from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

// 【補足】以下の定数は GraphQL クエリ文字列の断片。テンプレートリテラル `${...}` で組み合わせて PR_QUERY や
// ページング用クエリを作る。`... on CheckRun { }` はインラインフラグメントで、ユニオン型ノードのうち
// CheckRun（GitHub Actions などのチェック実行）と StatusContext（古いコミットステータス API）で取得項目を分けている。
const CHECK_CONTEXT_FIELDS = `nodes {
  __typename
  ... on CheckRun {
    name status conclusion detailsUrl databaseId
    checkSuite { status app { databaseId } workflowRun { event workflow { databaseId } } }
  }
  ... on StatusContext { context state targetUrl createdAt }
}`;

// Suites are listed oldest first, and those a push created are the oldest
// of a head: every review comment can add one after them.
// スイートは古い順に並ぶ。
// 一つの先端ではプッシュ時に作られたスイートが最も古く、その後の各レビューコメントで新しいものが追加されることがある。
const CHECK_SUITE_FIELDS = `pageInfo { hasPreviousPage startCursor }
nodes {
  databaseId
  conclusion
  app { databaseId }
  workflowRun { databaseId url event workflow { databaseId name } }
}`;

// `last: 100`: a thread's newest replies are the ones that can be new; the
// root stays reachable for `replyTo`.
// `last: 100` でスレッドの新しい返信から取得する。
// 新着になり得るのはその部分で、`replyTo` からはスレッドの起点も引き続き参照できる。
const REVIEW_THREAD_FIELDS = `pageInfo { hasNextPage endCursor }
nodes {
  id
  isResolved
  isOutdated
  path
  line
  root: comments(first: 1) { nodes { databaseId } }
  comments(last: 100) {
    pageInfo { hasPreviousPage }
    nodes { id databaseId author { __typename login } authorAssociation body url state replyTo { id } }
  }
}`;

// 【補足】PR を 1 回で読むメインクエリ。viewer.login は gh で認証中のユーザー（自分の返信の判別に使う）。
// commits(last: 1) は PR の先頭コミット（head）で、その CI 結果（statusCheckRollup）とチェックスイートを取る。
// 各コネクションは 100 件までなので、続きは下の *_PAGE_QUERY で fetchPrData() が追加取得する。
const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      isDraft
      title
      url
      headRefOid
      mergeable
      author { login }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo { hasNextPage endCursor }
                ${CHECK_CONTEXT_FIELDS}
              }
            }
            checkSuites(last: 100) {
              ${CHECK_SUITE_FIELDS}
            }
          }
        }
      }
      reviewThreads(first: 100) {
        ${REVIEW_THREAD_FIELDS}
      }
      reviews(last: 100) {
        pageInfo { hasPreviousPage }
        nodes { id author { __typename login } authorAssociation state body url }
      }
      comments(last: 100) {
        pageInfo { hasPreviousPage }
        nodes { id author { __typename login } authorAssociation body url }
      }
    }
  }
}`;

const SUITES_PAGE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            checkSuites(last: 100, before: $before) {
              ${CHECK_SUITE_FIELDS}
            }
          }
        }
      }
    }
  }
}`;

const MAX_SUITE_PAGES = 5;

// A head on a busy repository carries well over 100 check contexts, and a
// failure past the first page must not read as "all green".
// 活発なリポジトリでは、一つの先端に100をはるかに超えるチェックが付く。
// 最初のページの先にある失敗を見落とし、「すべて成功」と判定してはいけない。
const CHECKS_PAGE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                ${CHECK_CONTEXT_FIELDS}
              }
            }
          }
        }
      }
    }
  }
}`;

// Threads come oldest first, so a new one on a PR past 100 threads is on a
// later page.
// スレッドは古い順に返る。
// スレッドが100件を超えた PR では、新しいものは後のページにある。
const THREADS_PAGE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        ${REVIEW_THREAD_FIELDS}
      }
    }
  }
}`;

const MAX_CHECK_PAGES = 10;
const MAX_THREAD_PAGES = 10;

interface Author {
  __typename: string;
  login: string;
}

export interface CommentNode {
  id: string;
  databaseId?: number;
  author: Author | null;
  authorAssociation: string;
  body: string;
  url: string;
  state?: string;
  /** Thread comments: the comment this one answers, when it is a reply. */
  // スレッドのコメントが返信の場合に、その返信先となるコメント。
  replyTo?: { id: string } | null;
  /** GitHub could not say whether this bot comment is a reply. */
  // このボットコメントが返信かどうかを GitHub が判定できなかった。
  replyUnknown?: true;
}

// 【補足】__typename で区別する判別可能なユニオン型（discriminated union）。
// `ctx.__typename === 'CheckRun'` と比較すると、その分岐内で TypeScript が型を CheckRun 側に絞り込む
// （Java なら instanceof とキャストで書くところを、フィールド値の比較で行う）。
type CheckContext =
  | {
      __typename: 'CheckRun';
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
      /** Grows with every run, so it orders the attempts of one check. */
      // 実行のたびに増えるので、同じチェックの試行を順に並べられる。
      databaseId: number;
      checkSuite?: {
        /** The whole run's progress: `COMPLETED` once every job ended. */
        // 実行全体の進捗。
        // 全ジョブが終了すると `COMPLETED` になる。
        status?: string;
        app: { databaseId: number } | null;
        workflowRun: {
          event: string;
          workflow: { databaseId: number } | null;
        } | null;
      } | null;
    }
  | {
      __typename: 'StatusContext';
      context: string;
      state: string;
      targetUrl: string | null;
      createdAt: string;
    };

interface CheckRollup {
  contexts: {
    pageInfo: { hasNextPage: boolean; endCursor?: string | null };
    nodes: CheckContext[];
  };
}

interface CheckSuites {
  pageInfo?: { hasPreviousPage: boolean; startCursor?: string | null };
  nodes: CheckSuite[];
}

/** A check suite: what is left of a workflow GitHub could not start. */
// チェックスイート。
// GitHub がワークフローを起動できなかった場合に残るもの。
interface CheckSuite {
  databaseId: number;
  conclusion: string | null;
  app?: { databaseId: number } | null;
  workflowRun: {
    databaseId: number;
    url: string;
    event: string;
    workflow: { databaseId: number; name: string };
  } | null;
}

interface ReviewThreads {
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  nodes: Array<{
    id: string;
    isResolved: boolean;
    isOutdated: boolean;
    path: string;
    line: number | null;
    root: { nodes: Array<{ databaseId: number }> };
    // `last: 100`: what is cut is the oldest replies.
    // `last: 100` で取りこぼすのは古い返信。
    comments: {
      pageInfo: { hasPreviousPage: boolean };
      nodes: CommentNode[];
    };
  }>;
}

// 【補足】PR_QUERY の応答（repository.pullRequest 部分）の型。fetchPrData() が追加ページを結合した後の形で、
// buildSnapshot()/buildGateSnapshot() や reply.ts・rerun.ts がこれを入力にする。
export interface PrData {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  title?: string;
  url: string;
  headRefOid: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  author?: { login: string } | null;
  commits: {
    nodes: Array<{
      commit: {
        oid: string;
        statusCheckRollup: CheckRollup | null;
        checkSuites?: CheckSuites;
      };
    }>;
  };
  reviewThreads: ReviewThreads;
  // `last: 100`: what is cut is the oldest entries.
  // `last: 100` で取りこぼすのは古い項目。
  reviews: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: CommentNode[];
  };
  comments: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: CommentNode[];
  };
}

// 【補足】コメント作成者の信頼レベル。これに当てはまらない作成者のコメントは 'untrusted' として
// 一覧には載るが、autofix は対応しない（プロンプトインジェクション対策: 第三者のコメントで LLM を操作させない）。
export type Trust = 'owner' | 'member' | 'collaborator' | 'pr_author' | 'bot';

export interface CommentRef {
  id: string;
  author: string;
  trust: Trust;
  body: string;
  url: string;
  /** Gate output only: the body was cut; `url` leads to the whole of it. */
  // ゲート出力専用。
  // 本文は途中までで、`url` から全文を読める。
  bodyTruncated?: true;
}

// 【補足】スナップショットが報告するイベントの判別可能なユニオン。type フィールドで種類を見分ける。
// - merged/closed: PR が閉じた（監視終了）  - head_moved_externally: 監視以外が head をプッシュした
// - conflict: マージ競合  - ci_pending/ci_failed: CI 実行中/失敗
// - review_thread/review/issue_comment: 信頼された作成者の新しい依頼  - untrusted_comment: 対応しないコメント
// - abandoned_fix: 中断されたバックグラウンド修正（ゲート専用）
// `({...} & CommentRef)` は交差型で、CommentRef のフィールドも併せ持つことを表す。
export type SnapshotEvent =
  | { type: 'merged' | 'closed' }
  | { type: 'head_moved_externally'; sha: string }
  | { type: 'conflict' }
  | { type: 'ci_pending'; checks: string[] }
  | {
      type: 'ci_failed';
      check: string;
      url: string | null;
      runId: number | null;
      /** Prepared mode only: the attempt's key, which `reply` records for a
       * failure handled without a push. */
      // 準備済みモード専用。
      // プッシュせずに失敗に対処した場合に `reply` が記録する試行のキー。
      key?: string;
      /** GitHub could not start the workflow: no job ran, so there is no
       * log to fix from and nothing `gh run rerun --failed` re-runs. */
      // GitHub がワークフローを開始できず、ジョブは一つも動かなかった。
      // 修正の手がかりになるログも、`gh run rerun --failed` で再実行できる対象もない。
      startupFailure?: true;
      /** Prepared mode only: the check failed again on the heads of
       * `MAX_CHECK_FIX_PUSHES` of the watch's own pushes with no pass seen
       * between, so it is not fixed again but left for a person. */
      // 準備済みモード専用。
      // 途中で成功を一度も確認できないまま、監視自身による `MAX_CHECK_FIX_PUSHES` 回のプッシュの先端で同じチェックが失敗した。
      // 再修正せずに人に任せる。
      exhausted?: true;
    }
  | {
      type: 'review_thread';
      threadId: string;
      /** Top-level comment id: the REST replies endpoint only takes this. */
      // 最上位コメントの ID。
      // REST の返信エンドポイントが受け付けるのはこの ID だけ。
      replyTo: number | null;
      path: string;
      line: number | null;
      outdated: boolean;
      comments: CommentRef[];
    }
  | ({
      type: 'review';
      state: string;
      /** Set when an `APPROVED` review carries a deferred checklist (such as
       * `<!-- qwen-review-deferred -->`): surfaced for accounting while
       * preserving the items' non-blocking deferred status. */
      // `APPROVED` のレビューに保留事項のチェックリスト（`<!-- qwen-review-deferred -->` など）がある場合に設定する。
      // 各項目は後で扱う非ブロッキングの事項のまま、集計できるように表示する。
      deferredOnly?: true;
    } & CommentRef)
  | ({ type: 'issue_comment' } & CommentRef)
  | {
      type: 'untrusted_comment';
      id: string;
      author: string;
      url: string;
    }
  /** Gate only: a background fix whose session ended before its round
   * went on; the next round handles its items again. */
  // ゲート専用。
  // ラウンドが処理を続ける前にセッションが終了したバックグラウンド修正。
  // その項目は次のラウンドでもう一度扱う。
  | { type: 'abandoned_fix'; startedAt: string | null };

// 【補足】snapshot コマンドの出力。action はスキルが次に取る行動:
// stop=監視終了（PR が閉じた等）、resync=外部プッシュを取り込むため sync が必要、
// fix=対応すべきイベントがある、wait=今は何もしない（CI 実行中など）。
export interface Snapshot {
  action: 'stop' | 'resync' | 'fix' | 'wait';
  headSha: string;
  isDraft: boolean;
  /** The PR's title (prepared mode): the summary is written in its language. */
  // PR のタイトル（準備済みモード）。
  // 要約はこのタイトルの言語で書く。
  title?: string;
  url: string;
  events: SnapshotEvent[];
  /** Connections cut at the page size; events past the cut are missing. */
  // ページサイズの上限で取得が途中になったコネクション。
  // この先のイベントは結果に含まれない。
  truncated: string[];
  /** Gate output only: events left out to keep the line within the gate's
   * output budget; the next run reports them. */
  // ゲート出力専用。
  // 一行の出力上限に収めるため今回省いたイベントで、次回に報告する。
  deferred?: number;
  /** Prepared mode: the API has not caught up with the branch yet, so this
   * snapshot carries no checks or conflict; a later one will. */
  // 準備済みモード。
  // API がまだブランチの更新に追いついていないため、このスナップショットにはチェックや競合を載せず、後のスナップショットで扱う。
  lagging?: true;
  /** Prepared mode: a check fails while the branch is behind its base, so
   * the failure may be the base's fault; the brief merges the base first. */
  // 準備済みモード。
  // ベースブランチより遅れているときのチェックの失敗は、ベース側に原因があるかもしれない。
  // ラウンドへの指示で、まずベースをマージするよう伝える。
  baseBehind?: true;
}

const TRUSTED_ASSOCIATIONS: Record<string, Trust> = {
  OWNER: 'owner',
  MEMBER: 'member',
  COLLABORATOR: 'collaborator',
};

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATUSES = new Set(['FAILURE', 'ERROR']);
const PENDING_STATUSES = new Set(['PENDING', 'EXPECTED']);
/** What a check run ends in when it passed; a status passes on `SUCCESS`. */
// チェック実行が成功したと見なす終了結果。
// コミットステータスは `SUCCESS` で成功となる。
const PASSED_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL']);
/** Comment bodies in gate output are cut to this many characters. */
// ゲート出力に含めるコメント本文の文字数上限。
const GATE_BODY_CHARS = 1000;
/** Reported comment ids the query no longer returns are bounded to this
 * many; ids still on the page are always kept (see `buildGateSnapshot`). */
// クエリが返さなくなった報告済みコメント ID の保持数の上限。
// ページに残っている ID はすべて保持する（`buildGateSnapshot` 参照）。
const MAX_OFF_PAGE_COMMENT_IDS = 2000;

/**
 * Bots count only for reviews and review threads: their PR conversation
 * comments are reports (coverage, CI summaries), not requests, so they are
 * dropped rather than listed as untrusted.
 */
// ボットが対象になるのはレビューとそのスレッドだけ。
// PR の会話欄に投稿するのはカバレッジや CI の要約などの報告であり、作業依頼ではないため、信頼外の依頼としても列挙せず除外する。
// 【補足】判定順: 作成者なし（削除済みアカウント等）→ untrusted、ボット → 会話欄なら ignore・それ以外は bot、
// authorAssociation が OWNER/MEMBER/COLLABORATOR → それぞれの信頼レベル、PR 作成者本人 → pr_author、それ以外 → untrusted。
export function classify(
  node: CommentNode,
  kind: 'review' | 'thread' | 'issue_comment',
  prAuthor: string,
): Trust | 'untrusted' | 'ignore' {
  if (!node.author) return 'untrusted';
  if (node.author.__typename === 'Bot') {
    return kind === 'issue_comment' ? 'ignore' : 'bot';
  }
  const association = TRUSTED_ASSOCIATIONS[node.authorAssociation];
  if (association) return association;
  if (node.author.login === prAuthor) return 'pr_author';
  return 'untrusted';
}

/**
 * The run id of a GitHub Actions job of the PR's repository, read from its
 * URL. Anything else — a commit status, another app's check, a URL of
 * another repository — may link any run, and `ci-log` would hand the fix
 * agent the log of a run that is not the PR's.
 */
// PR のリポジトリの GitHub Actions ジョブの URL から読み取った実行 ID。
// コミットステータス、他のアプリのチェック、別のリポジトリの URL などはどの実行をリンクしてもよいため、受け入れると `ci-log` が PR と無関係のログを修正エージェントに渡すおそれがある。
function runIdFrom(
  url: string | null,
  runsPrefix: string,
  actions: boolean,
): number | null {
  // 【補足】runsPrefix は `https://<host>/<owner>/<repo>/actions/runs/` の形（checkEvents() で作る）。
  // その直後の数字列を実行 ID として取り出す。例: `.../actions/runs/12345/job/678` → 12345。
  if (!actions || !url?.toLowerCase().startsWith(runsPrefix)) return null;
  const match = /^(\d+)(?:[/?#]|$)/.exec(url.slice(runsPrefix.length));
  return match ? Number(match[1]) : null;
}

// 【補足】Extract<U, X> はユニオン型 U から X に代入可能なメンバーだけを取り出すユーティリティ型。
// ここでは SnapshotEvent のうち ci_failed の形だけを CiFailed として名前を付けている。
type CiFailed = Extract<SnapshotEvent, { type: 'ci_failed' }>;

/**
 * The rollup can list several runs of one check on the head: each trigger
 * of a workflow that runs on several events, each run a review starts, an
 * earlier attempt of a re-run job. Only the latest run of a check says
 * whether it is failing now; a failure that a re-run turned green is
 * history.
 *
 * A check run is one check per app, workflow, trigger and name. The app
 * keeps apart two providers that publish the same name, since a branch rule
 * can require the check from one of them; workflows are told apart by id,
 * since two workflow files may share a display name.
 */
// 同じ先端でも、複数イベントで起動するワークフローの各トリガー、レビューごとに始まる実行、ジョブの再実行前の試行など、同じチェックの複数の実行が一覧に載り得る。
// 現在の失敗を示すのは最新の実行だけ。
// 再実行で成功したなら以前の失敗は過去のもの。
// チェックはアプリ、ワークフロー、トリガー、名前の組み合わせで区別する。
// 同名のチェックを出す二つのプロバイダーの一方だけをブランチルールが要求できるため、アプリも含める。
// ワークフローは別のファイルが同じ表示名を持てるため、ID で区別する。
function latestContexts(nodes: CheckContext[]): CheckContext[] {
  // A job a run skipped (its `if:` was false: a review-started workflow
  // that runs on approvals only, say) did not run. It answers nothing of
  // the check, and leaves the run before it in place.
  // 実行時にスキップされたジョブは実際には動いていない。
  // たとえば、レビューで起動し、承認時だけ動くワークフローでは `if:` が偽ならスキップされる。
  // そのジョブからチェック結果は分からないので、一つ前の実行結果を維持する。
  const skipped = (ctx: CheckContext) =>
    ctx.__typename === 'CheckRun' && ctx.conclusion === 'SKIPPED';
  // 【補足】識別子（checkIdentity）ごとに 1 件を残す。置き換えるのは、
  // 既存がスキップで新しい方が非スキップのとき、または両者のスキップ状態が同じで新しい方の試行順が後のとき。
  const latest = new Map<string, CheckContext>();
  for (const ctx of nodes) {
    const key = checkIdentity(ctx);
    const seen = latest.get(key);
    if (
      !seen ||
      (skipped(seen) && !skipped(ctx)) ||
      (skipped(seen) === skipped(ctx) && attemptOrder(ctx) > attemptOrder(seen))
    ) {
      latest.set(key, ctx);
    }
  }
  return [...latest.values()];
}

/**
 * A failure the round deferred the re-run of, while its run still goes:
 * the round's again once the run has ended, and left out until then. Only
 * the check runs the deferral held are: a job of the run that failed after
 * it is the round's now, however long the run goes on.
 */
// ラウンドがまだ進行中の実行について再実行を保留した失敗は、元の実行が終わった時点で再びラウンドの対象にし、それまでは省く。
// 保留するのはその時点で含まれたチェック実行だけ。
// 同じ実行内の別のジョブが後で失敗した場合は、実行全体の終了を待たずに現在のラウンドで扱う。
function heldByDeferral(
  failure: FailedCheck,
  head: string,
  deferred: Set<number>,
  held: Set<string>,
): boolean {
  // 【補足】held の要素は rerun.ts が延期時に書く `<runId>:<identity>@<head>@<checkRunId>` 形式の文字列。
  const run = failure.event.runId;
  return (
    !failure.runDone &&
    run !== null &&
    deferred.has(run) &&
    failure.checkRunId !== undefined &&
    held.has(`${run}:${failure.identity}@${head}@${failure.checkRunId}`)
  );
}

/** What makes two runs attempts of one check (see `latestContexts`). */
// 二つの実行を同じチェックの試行と見なすための条件（`latestContexts` 参照）。
function checkIdentity(ctx: CheckContext): string {
  // 【補足】戻り値の例: コミットステータスなら `status:ci/jenkins`、チェック実行なら
  // `run:<アプリID>:<ワークフローID>:<トリガーイベント>:<ジョブ名>`（例: `run:15368:1234:pull_request:build`）。
  if (ctx.__typename !== 'CheckRun') return `status:${ctx.context}`;
  const suite = ctx.checkSuite;
  const run = suite?.workflowRun;
  return [
    'run',
    suite?.app?.databaseId ?? '',
    run?.workflow?.databaseId ?? '',
    run?.event ?? '',
    ctx.name,
  ].join(':');
}

/**
 * The attempt a failure is keyed by: the check run, or — for a workflow a
 * review or a comment starts — the workflow and its trigger, once per head.
 * Such a workflow runs again for every review anyone submits, a stranger's
 * included, and a new run of a failure already handled says nothing new of
 * the code; reported per run, each would start another round.
 */
// 失敗を識別するための試行。
// 通常はチェック実行を使うが、レビューやコメントで起動するワークフローは、ワークフローとトリガーの組み合わせについて先端ごとに一度とする。
// 後者は誰かがレビューを投稿するたびに再実行される。
// 対処済みの失敗が新しい実行で繰り返されてもコードについて新たな情報はなく、実行ごとに報告すると毎回別のラウンドが始まってしまう。
function checkRunAttempt(
  ctx: Extract<CheckContext, { __typename: 'CheckRun' }>,
  head: string,
  rerun: Map<string, number>,
): string {
  // 【補足】CODE_EVENTS（pull_request / pull_request_target / push）以外のトリガー、つまりレビューやコメントで
  // 起動したワークフローは `#on:<ワークフローID>:<イベント>`（再実行後は `#rerun:...`）を試行キーにする。
  // コードの変更で起動したものは `#<チェック実行ID>` で、実行ごとに別の試行になる。
  const run = ctx.checkSuite?.workflowRun;
  if (run && !CODE_EVENTS.has(run.event)) {
    // Once re-run on the head, a failure of a later run is the one the
    // re-run answered with: reported once more, under a key of its own, so
    // it is answered as real rather than taken for the one already handled.
    // The run that was re-run keeps its key: GitHub lists the re-run only
    // once it starts, and one whose answer was lost may have started none.
    // 同じ先端で再実行した後、後続の実行でも失敗したら、それが再実行の結果となる。
    // 独自のキーでもう一度報告し、対処済みの失敗と区別して実際の失敗として扱う。
    // 再実行の対象になった元の実行は元のキーを保持する。
    // GitHub が再実行を一覧に加えるのは開始後で、応答を受け取れなかった操作では再実行が始まっていないこともある。
    const reran = rerun.get(`${checkIdentity(ctx)}@${head}`);
    const again = reran !== undefined && ctx.databaseId > reran;
    return `#${again ? 'rerun' : 'on'}:${run.workflow?.databaseId ?? ''}:${run.event}`;
  }
  return `#${ctx.databaseId}`;
}

/**
 * The floor of each re-run check and head, by `<identity>@<head>`, read
 * from `<identity>@<head>@<check run id>` entries (`rerunFloors`: spent
 * and held re-runs). An entry without its check run counts every run of
 * the check as the re-run's.
 */
// 再実行したチェックと先端の組み合わせごとに、どの実行以降をその結果と見るかを `<identity>@<head>` で引く。
// `<identity>@<head>@<check run id>` 形式の項目（消費済みと保留中を含む `rerunFloors`）から取り出す。
// チェック実行の指定がない項目では、そのチェックのすべての実行を再実行に属するものと数える。
export function rerunFrom(rerunChecks: Iterable<string>): Map<string, number> {
  const from = new Map<string, number>();
  for (const entry of rerunChecks) {
    // A job name may hold a line break.
    // ジョブ名に改行が含まれることがある。
    // 【補足】`[\s\S]*` は改行を含む任意の文字列（`.` は改行に一致しないため）。末尾の `@数字` を基準実行 ID として分離し、
    // 同じキーが複数あれば大きい方（より新しい基準）を採用する。分割代入 `const [key, run] = ...` で 2 値を同時に受け取る。
    const match = /^([\s\S]*)@(\d+)$/.exec(entry);
    const [key, run] = match ? [match[1], Number(match[2])] : [entry, 0];
    from.set(key, Math.max(from.get(key) ?? 0, run));
  }
  return from;
}

// 【補足】試行の新旧を比べるための数値。チェック実行は databaseId（単調増加）、ステータスは作成時刻のミリ秒値。
function attemptOrder(ctx: CheckContext): number {
  return ctx.__typename === 'CheckRun'
    ? ctx.databaseId
    : Date.parse(ctx.createdAt);
}

export interface FailedCheck {
  event: CiFailed;
  /** The attempt: a check run's id (`#<databaseId>`) or a status's time. */
  // 試行の識別子。
  // チェック実行では ID（`#<databaseId>`）、ステータスでは時刻を使う。
  attempt: string;
  /** The check across its attempts: app, workflow, trigger and name. */
  // 同じチェックの試行で共通する識別情報。
  // アプリ、ワークフロー、トリガー、名前からなる。
  identity: string;
  /** A GitHub Actions job, the only kind `gh run rerun` can re-run. */
  // GitHub Actions のジョブ。
  // `gh run rerun` で再実行できるのはこの種類だけ。
  actions: boolean;
  /** The check run, for a check run (not a status or a run that never
   * started). */
  // チェック実行の場合の実行 ID。
  // ステータスや、開始しなかった実行にはない。
  checkRunId?: number;
  /** Its run has ended: GitHub re-runs a run only then. Commit statuses
   * and other apps' checks have no run and count as ended. */
  // 実行が終了したか。
  // GitHub が再実行を受け付けるのは終了後だけ。
  // コミットステータスと他アプリのチェックには対応するワークフロー実行がないため、終了済みとして扱う。
  runDone: boolean;
}

/** The failed checks of the head, each with the identity of its attempt. */
// この先端で失敗したチェックと、それぞれの試行の識別情報。
export function checkEvents(
  pr: PrData,
  rerunChecks: Iterable<string> = [],
): {
  failed: FailedCheck[];
  pending: string[];
  truncated: boolean;
} {
  const commit = pr.commits.nodes[0]?.commit;
  // A rollup for any other commit describes a head that is already gone.
  // 他のコミットの集計結果は、すでに現在のものではなくなった先端の状態を示す。
  if (!commit || commit.oid !== pr.headRefOid) {
    return { failed: [], pending: [], truncated: false };
  }
  // No rollup at all is a head with no check run and no status — which is
  // what a workflow GitHub could not start leaves behind.
  // 集計がまったくない先端には、チェック実行もステータスもない。
  // GitHub がワークフローを起動できなかった場合もこの状態になる。
  const contexts = commit.statusCheckRollup?.contexts ?? {
    pageInfo: { hasNextPage: false },
    nodes: [],
  };
  // 【補足】runsPrefix は PR の URL（https://github.com/<owner>/<repo>/pull/<n>）から `/pull/<n>` を除き
  // `/actions/runs/` を付けたもの。PR 自身のリポジトリの Actions 実行かを runIdFrom() で判定するのに使う。
  // 各チェックは latestContexts() で最新の試行だけに絞ってから、未完了→pending、失敗→failed に振り分ける。
  const failed: FailedCheck[] = [];
  const pending: string[] = [];
  const rerun = rerunFrom(rerunChecks);
  const runsPrefix =
    `${pr.url.replace(/\/pull\/\d+\/?$/, '')}/actions/runs/`.toLowerCase();
  for (const ctx of latestContexts(contexts.nodes)) {
    if (ctx.__typename === 'CheckRun') {
      if (ctx.status !== 'COMPLETED') pending.push(ctx.name);
      else if (ctx.conclusion && FAILED_CONCLUSIONS.has(ctx.conclusion)) {
        failed.push({
          event: {
            type: 'ci_failed',
            check: ctx.name,
            url: ctx.detailsUrl,
            runId: runIdFrom(
              ctx.detailsUrl,
              runsPrefix,
              Boolean(ctx.checkSuite?.workflowRun),
            ),
          },
          attempt: checkRunAttempt(ctx, pr.headRefOid, rerun),
          identity: checkIdentity(ctx),
          actions: Boolean(ctx.checkSuite?.workflowRun),
          checkRunId: ctx.databaseId,
          runDone:
            !ctx.checkSuite?.workflowRun ||
            (ctx.checkSuite.status ?? 'COMPLETED') === 'COMPLETED',
        });
      }
    } else if (PENDING_STATUSES.has(ctx.state)) {
      pending.push(ctx.context);
    } else if (FAILED_STATUSES.has(ctx.state)) {
      failed.push({
        event: {
          type: 'ci_failed',
          check: ctx.context,
          url: ctx.targetUrl,
          runId: null,
        },
        attempt: ctx.createdAt,
        identity: checkIdentity(ctx),
        actions: false,
        runDone: true,
      });
    }
  }
  failed.push(...startupFailures(commit.checkSuites?.nodes ?? []));
  return {
    failed,
    pending,
    truncated:
      contexts.pageInfo.hasNextPage ||
      Boolean(commit.checkSuites?.pageInfo?.hasPreviousPage),
  };
}

/** What a commit's checks ended in, by check identity: `pending` for one
 * still running; one that was cancelled or skipped, or is not listed, has
 * no entry. `running`: a check of the commit has not ended, so one not
 * listed yet may still come (a job that needs another, a status posted
 * once CI ends). */
// コミットに対する各チェックの結果をチェックの識別子別に記録する。
// 進行中は `pending`。
// キャンセル、スキップ、一覧に未掲載のものは項目を作らない。
// `running` はコミットのチェックが少なくとも一つ未終了であることを示す。
// 別のジョブに依存するジョブや CI 終了後に投稿するステータスなど、未掲載のものが後から現れることがある。
// 【補足】ReadonlyMap に任意の running フラグを足した交差型。Java でいえば「読み取り専用 Map を継承し、
// フィールドを 1 つ追加したクラス」に相当するが、TypeScript では型の合成だけで表現できる。
export type CheckResults = ReadonlyMap<string, CheckResult> & {
  readonly running?: boolean;
};
export type CheckResult = 'passed' | 'failed' | 'pending';

/** Commits a read asks GitHub about for the fix budget, at most. */
// 修正プッシュの残り回数を求めるため、一回の読み取りで GitHub に問い合わせるコミット数の上限。
export const MAX_CHECK_LOOKUPS = 4;

/** `floors`: by identity, the check run a re-run of the check on this
 * commit must come after (`rerunFrom`); until GitHub lists a later one,
 * the re-run is still to come. */
// `floors` は、チェックの識別子ごとに、このコミットでの再実行がどのチェック実行より後に来るべきかを示す（`rerunFrom`）。
// GitHub がそれより新しい実行を列挙するまでは再実行待ちとして扱う。
function checkResults(
  contexts: CheckContext[],
  floors: ReadonlyMap<string, number> = new Map(),
): Map<string, CheckResult> {
  const results = new Map<string, CheckResult>();
  for (const ctx of latestContexts(contexts)) {
    const identity = checkIdentity(ctx);
    const result = checkResult(ctx, floors.get(identity));
    if (result) results.set(identity, result);
  }
  return results;
}

// 【補足】1 つのチェックの結果を passed/failed/pending に変換する。floor 以下の databaseId の実行は
// 「再実行の結果がまだ出ていない」ので pending とみなす。CANCELLED などどれにも当たらなければ undefined（結果なし）。
function checkResult(
  ctx: CheckContext,
  floor: number | undefined,
): CheckResult | undefined {
  if (ctx.__typename !== 'CheckRun') {
    if (PENDING_STATUSES.has(ctx.state)) return 'pending';
    if (FAILED_STATUSES.has(ctx.state)) return 'failed';
    return ctx.state === 'SUCCESS' ? 'passed' : undefined;
  }
  if (
    ctx.status !== 'COMPLETED' ||
    (floor !== undefined && ctx.databaseId <= floor)
  ) {
    return 'pending';
  }
  if (FAILED_CONCLUSIONS.has(ctx.conclusion ?? '')) return 'failed';
  return PASSED_CONCLUSIONS.has(ctx.conclusion ?? '') ? 'passed' : undefined;
}

/**
 * The watch's red checks once a round has read `pr`: the budget of fix
 * pushes per failing check (Section 10). A check is recorded on the first
 * head a round sees it fail on, and every later push of the watch it fails
 * on spends one of its pushes; a pass ends the record, and a head someone
 * else pushed gives every check its pushes back. A rollup cut short (at
 * the page limit, the time limit, or by the head moving while it was
 * paged) may hold a later run of a check on the pages not read: it changes
 * nothing.
 *
 * The gate wakes no round for a pass, so a round may never read one: the
 * watch can push again (for a comment) before its fix's checks end, or a
 * re-run can pass after the round moved on. When a recorded check fails on
 * a later push of the watch, `resultsOn` therefore says what it ended in on
 * the watch's pushes in between that the record has not counted — and, when
 * a round re-ran it there, on the head it last failed on. A pass there ends
 * the record as a pass a round reads would, so this failure is a first one
 * again; a failure on a push in between spends one (a re-run that failed
 * again on the last head spends nothing more). A head with no result
 * spends nothing; one still running (a re-run GitHub has not listed yet
 * included) or not answered — GitHub not replying, or past a read's
 * lookups — is asked about again on the record's next push, at most
 * MAX_PUSHES of them: a pass found there then leaves only the pushes
 * counted since a round next saw the check fail, and a failure spends
 * nothing.
 * A return to a push of the watch older than the latest one the record
 * counted spends nothing.
 */
// ラウンドが `pr` を読んだ時点で失敗しているチェックと、それぞれに残された修正プッシュ回数を追跡する（第10節）。
// 最初に失敗を確認した先端でチェックを記録し、その後の監視自身のプッシュで再び失敗するたびに一回消費する。
// 成功で記録を終了し、別の人がプッシュした先端ではすべてのチェックの残り回数を戻す。
// ページ数や時間の上限、またはページ取得中の先端移動で集計を読み切れなければ、未読部分に新しい実行があり得るため記録を変更しない。
// ゲートは成功でラウンドを起こさないので、成功が一度も読み取られないこともある。
// 修正のチェックが終わる前にコメントへの対応で再度プッシュしたり、ラウンドが先へ進んだ後に再実行が成功したりするため。
// 記録済みのチェックが監視の後のプッシュで失敗したら、`resultsOn` で途中の未集計のプッシュの結果を調べる。
// 最後に失敗した先端で再実行していた場合は、その先端も調べる。
// そこで成功していれば、ラウンドが成功を直接読んだときと同様に記録を終了し、今回の失敗を最初の失敗とする。
// 途中のプッシュの失敗は一回消費するが、最後の先端で再実行して再び失敗しても追加消費はない。
// 結果なしの先端も消費しない。
// GitHub にまだ載っていない再実行を含めて進行中である場合や、GitHub の応答なし、照会件数超過で結果が不明な場合は、記録対象の次のプッシュで最大 MAX_PUSHES 件まで再照会する。
// 後から成功が判明すれば、次にラウンドで失敗を確認して以降のプッシュだけを残し、後から判明した失敗は追加で消費しない。
// 最後に計上したものより古い監視のプッシュに戻っても消費しない。
export function trackFailingChecks(
  pr: PrData,
  state: AutofixPrState,
  resultsOn: (sha: string) => CheckResults | null = () => null,
): FailingCheck[] {
  // 【補足】これは無限修正ループを防ぐ「修正プッシュ予算」の計算。同じチェックが監視自身のプッシュの後で
  // 失敗し続けたら pushes が増え、MAX_CHECK_FIX_PUSHES に達すると buildSnapshot() が ci_failed に exhausted を付けて
  // 人に任せる。戻り値は状態ファイルの failingChecks に保存される新しい記録の配列。
  // resultsOn は過去の head のチェック結果を問い合わせるコールバックで、既定値 `() => null` は「問い合わせない」。
  const records = state.failingChecks ?? [];
  const commit = pr.commits.nodes[0]?.commit;
  if (
    pr.state !== 'OPEN' ||
    !commit ||
    commit.oid !== pr.headRefOid ||
    commit.statusCheckRollup?.contexts.pageInfo.hasNextPage
  ) {
    return records;
  }
  const head = pr.headRefOid;
  // Where a head stands among the watch's pushes, oldest first; -1 for one
  // someone else pushed.
  // 監視自身のプッシュを古い順に並べたときの先端の位置。
  // 他の人のプッシュなら -1。
  const pushOrder = (sha: string | undefined) =>
    sha === undefined ? -1 : state.pushedShas.lastIndexOf(sha);
  const at = pushOrder(head);
  // A count starts from the latest push of the watch: a return to an older
  // one is no new push.
  // 監視の直近のプッシュから数え始める。
  // 以前のプッシュに戻っても新たにプッシュしたことにはならない。
  const baseline = at >= 0 ? head : state.pushedShas.at(-1);
  const now = checkResults(commit.statusCheckRollup?.contexts.nodes ?? []);
  // `<identity>@<head>` of the checks a round re-ran on a head. Not the
  // held ones: a re-run held for a run still going starts only on its own
  // head, which the push this counts has left.
  // ある先端でラウンドが再実行したチェックの `<identity>@<head>`。
  // 進行中のため保留した再実行は含めない。
  // 保留分はその先端でしか開始できず、ここで数えるプッシュによってすでに別の先端に移っている。
  const reran = new Set(
    (state.rerunChecks ?? []).map((entry) => entry.replace(/@\d+$/, '')),
  );
  const fresh = (identity: string, check: string): FailingCheck => ({
    identity,
    check,
    head,
    pushes: 0,
    ...(baseline === undefined ? {} : { lastPush: baseline }),
  });
  // What a check ended in on a head, `pending` while GitHub may still
  // answer: the run has not ended, the check is not listed while others
  // there still run, or GitHub did not reply.
  // ある先端でのチェックの結果。
  // 実行がまだ終了していない、他のチェックが進行中で当該チェックは未掲載、GitHub が応答しないなど、後から結果が分かり得る場合は `pending`。
  const resultOn = (sha: string, identity: string) => {
    const on = resultsOn(sha);
    if (on === null) return 'pending';
    return on.get(identity) ?? (on.running ? 'pending' : undefined);
  };
  // A recorded check failing on a later push of the watch: what it ended
  // in where no round read it — first on the head it last failed on when a
  // round re-ran it there, the likeliest to have passed since, then on the
  // watch's pushes in between, newest first. A pass on any of them ends
  // the record, so the rest are not asked about.
  // 記録済みのチェックが監視の後続のプッシュで失敗したとき、ラウンドが見ていない間の結果を調べる。
  // まず最後の失敗時に再実行した先端を調べる。
  // 後から成功に変わっている可能性が最も高いため。
  // 次に監視自身の途中のプッシュを新しいものから調べる。
  // 一つでも成功すれば記録は終了するので、残りは問い合わせない。
  const spends = (record: FailingCheck) =>
    at >= 0 &&
    now.get(record.identity) === 'failed' &&
    at > pushOrder(record.lastPush);
  const recent = (record: FailingCheck) => {
    const asked = { passed: false, failed: 0, open: [] as string[] };
    if (
      record.head !== head &&
      reran.has(`${record.identity}@${record.head}`)
    ) {
      const there = resultOn(record.head, record.identity);
      if (there === 'passed') return { ...asked, passed: true };
      // Failed again: that head is counted already.
      // 再び失敗したが、この先端は計上済み。
      if (there === 'pending') asked.open.push(record.head);
    }
    const open: string[] = [];
    for (const sha of state.pushedShas
      .slice(pushOrder(record.lastPush) + 1, at)
      .reverse()) {
      const there = resultOn(sha, record.identity);
      if (there === 'passed') return { ...asked, passed: true };
      if (there === 'failed') asked.failed += 1;
      else if (there === 'pending') open.unshift(sha);
    }
    asked.open.push(...open);
    return asked;
  };
  // Every record's recent heads are asked about first, so heads asked about
  // again do not take the reads a push in between needs.
  // 全記録について最近の先端を先に調べる。
  // 再照会によって、途中のプッシュに必要な読み取り枠が消費されないようにする。
  const asked = new Map(
    records.filter(spends).map((record) => [record.identity, recent(record)]),
  );
  // 【補足】末尾の `!` は非 null アサーション（non-null assertion）で、「ここでは必ず値がある」とコンパイラに伝える。
  // spends() が true の記録だけが asked に入っており、spend() もその記録にしか呼ばれないため成り立つ。
  const spend = (record: FailingCheck, check: string): FailingCheck => {
    const { passed, failed, open } = asked.get(record.identity)!;
    if (passed) return fresh(record.identity, check);
    // What earlier reads got no result for, newest first.
    // 以前の読み取りで結果を得られなかった先端。
    // 新しいものを先に調べる。
    const earlier: UnansweredHead[] = [];
    let since = 0;
    for (const entry of [...(record.unanswered ?? [])].reverse()) {
      const there = resultOn(entry.sha, record.identity);
      if (there === 'passed') {
        since = entry.pushes;
        break;
      }
      if (there === 'pending') earlier.unshift(entry);
    }
    const pushes = Math.max(record.pushes - since, 0) + failed + 1;
    // Asked again on the next push; a watch has no more pushes than this.
    // 次のプッシュで再照会する。
    // 一つの監視が行えるプッシュはこの数を超えない。
    const unanswered = [
      ...earlier.map((entry) => ({
        sha: entry.sha,
        pushes: Math.max(entry.pushes - since, 0),
      })),
      ...open.map((sha) => ({ sha, pushes })),
    ].slice(-MAX_PUSHES);
    return {
      identity: record.identity,
      check,
      head,
      pushes,
      lastPush: head,
      ...(unanswered.length ? { unanswered } : {}),
    };
  };
  const names = new Map<string, string>();
  for (const ctx of latestContexts(
    commit.statusCheckRollup?.contexts.nodes ?? [],
  )) {
    names.set(
      checkIdentity(ctx),
      ctx.__typename === 'CheckRun' ? ctx.name : ctx.context,
    );
  }
  // 【補足】既存の記録ごとの扱い: 現在 passed → 記録を削除、他人のプッシュ（at < 0）→ 回数を 0 に戻す、
  // 監視のプッシュ後に再失敗（spends）→ 回数を消費、同じ head で失敗 → 未確定分を整理、それ以外 → そのまま。
  // ループの後、まだ記録のない新しい失敗チェックを追加する。
  const kept: FailingCheck[] = [];
  const updated: FailingCheck[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    seen.add(record.identity);
    const result = now.get(record.identity);
    if (result === 'passed') continue;
    let next: FailingCheck;
    if (at < 0) {
      // Someone else pushed: whatever it holds, the check is theirs again.
      // 別の人がプッシュした。
      // その先端の中身が何であれ、チェックの状態はその人の変更によるものとして扱い直す（修正プッシュ回数を戻す）。
      next =
        result === 'failed'
          ? fresh(record.identity, names.get(record.identity)!)
          : {
              identity: record.identity,
              check: record.check,
              head: record.head,
              pushes: 0,
              ...(baseline === undefined ? {} : { lastPush: baseline }),
            };
    } else if (spends(record)) {
      next = spend(record, names.get(record.identity)!);
    } else if (result === 'failed') {
      // A round sees it fail here: a head it had no result for has one.
      // 今回のラウンドで失敗を確認したので、結果が未確定だった先端に結果が付いた。
      const { unanswered, ...rest } = record;
      const left = unanswered?.filter((entry) => entry.sha !== head) ?? [];
      next = {
        ...rest,
        check: names.get(record.identity)!,
        head,
        ...(left.length ? { unanswered: left } : {}),
      };
    } else {
      kept.push(record);
      continue;
    }
    // The ones a read changed go last, so the cap drops the stalest.
    // 今回の読み取りで更新した記録を末尾に置き、上限を超えたときは最も古いものから捨てる。
    if (JSON.stringify(next) === JSON.stringify(record)) kept.push(record);
    else updated.push(next);
  }
  for (const [identity, result] of now) {
    if (result === 'failed' && !seen.has(identity)) {
      updated.push(fresh(identity, names.get(identity)!));
    }
  }
  return [...kept, ...updated].slice(-MAX_FAILING_CHECKS);
}

const COMMIT_CHECKS_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            ${CHECK_CONTEXT_FIELDS}
          }
        }
      }
    }
  }
}`;

/**
 * What the checks of one commit of the PR's repository ended in, paged as
 * the PR's own checks are; null when GitHub does not answer, which the
 * budget takes for no result.
 */
// PR のリポジトリの一つのコミットについて、チェックの終了結果を PR 自体と同じ方法でページごとに取得する。
// GitHub が応答しなければ null を返し、修正回数の集計では結果なしと扱う。
export function commitCheckResults(
  target: Pick<PrTarget, 'owner' | 'repo'>,
  sha: string,
  floors?: ReadonlyMap<string, number>,
): CheckResults | null {
  const contexts: CheckContext[] = [];
  let after: string | null = null;
  // A rollup cut at the page limit may hold a later run of a check on the
  // pages not read: no answer, rather than a wrong one.
  // ページ上限で集計が途中になった場合、未読のページにより新しい実行があるかもしれないので、誤った結果を出さず「応答なし」とする。
  let cut = true;
  try {
    for (let page = 0; page < MAX_CHECK_PAGES; page += 1) {
      const data = JSON.parse(
        gh(
          'api',
          'graphql',
          '-f',
          `query=${COMMIT_CHECKS_QUERY}`,
          '-f',
          `owner=${target.owner}`,
          '-f',
          `name=${target.repo}`,
          '-f',
          `oid=${sha}`,
          ...(after === null ? [] : ['-f', `after=${after}`]),
        ),
      ) as {
        data?: {
          repository?: {
            object?: {
              statusCheckRollup?: {
                contexts: {
                  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
                  nodes: CheckContext[];
                };
              } | null;
            } | null;
          } | null;
        };
      };
      const rollup = data.data?.repository?.object?.statusCheckRollup;
      if (rollup) contexts.push(...rollup.contexts.nodes);
      after = rollup?.contexts.pageInfo.hasNextPage
        ? (rollup.contexts.pageInfo.endCursor ?? null)
        : null;
      if (after === null) {
        cut = Boolean(rollup?.contexts.pageInfo.hasNextPage);
        break;
      }
    }
  } catch {
    return null;
  }
  // 【補足】Object.assign で Map オブジェクト自体に running プロパティを追加し、CheckResults 型として返す。
  // 例外（gh の失敗）や読み切れなかった場合は null で「結果不明」を表し、呼び出し側（trackFailingChecks の resultsOn）は pending と扱う。
  if (cut) return null;
  const results = checkResults(contexts, floors);
  return Object.assign(results, {
    running: [...results.values()].includes('pending'),
  });
}

/**
 * Every failed or cancelled job of a run on the head, by its latest attempt
 * in the run, whether or not a later run of its check took its place on the
 * PR: `gh run rerun --failed` re-runs them all, so each spends its check's
 * re-run. `floor` is the check run a later run of the check must come
 * after to be the re-run's answer: this job's, or the latest one of its
 * check on the PR when a later run is there already.
 */
// 先端の一つの実行について、失敗またはキャンセルしたすべてのジョブをその実行内の最新の試行で調べる。
// PR 上で後続の実行に置き換わっていても、`gh run rerun --failed` はすべてを再実行するので、それぞれがチェックの再実行枠を使う。
// `floor` はどれより後のチェック実行を再実行の結果とするかを示す。
// このジョブのチェック実行を使い、PR にすでに新しい実行があればそちらを使う。
export function failedJobsOfRun(
  pr: PrData,
  runId: number,
): Array<{
  check: string;
  identity: string;
  checkRunId: number;
  floor: number;
}> {
  const commit = pr.commits.nodes[0]?.commit;
  if (!commit || commit.oid !== pr.headRefOid) return [];
  const runsPrefix =
    `${pr.url.replace(/\/pull\/\d+\/?$/, '')}/actions/runs/`.toLowerCase();
  const nodes = commit.statusCheckRollup?.contexts.nodes ?? [];
  // 【補足】rerun.ts の rerunLocked() から呼ばれる。latest は PR 全体での各チェックの最新試行、
  // ofRun は指定 run に属するチェック実行だけ。flatMap で「条件外なら空配列、該当なら 1 要素」を返して絞り込みと変換を同時に行う。
  const latest = new Map(
    latestContexts(nodes).map((ctx) => [checkIdentity(ctx), ctx]),
  );
  const ofRun = nodes.filter(
    (ctx) =>
      ctx.__typename === 'CheckRun' &&
      runIdFrom(
        ctx.detailsUrl,
        runsPrefix,
        Boolean(ctx.checkSuite?.workflowRun),
      ) === runId,
  );
  return latestContexts(ofRun).flatMap((ctx) => {
    if (
      ctx.__typename !== 'CheckRun' ||
      ctx.status !== 'COMPLETED' ||
      !ctx.conclusion ||
      !(
        FAILED_CONCLUSIONS.has(ctx.conclusion) || ctx.conclusion === 'CANCELLED'
      )
    ) {
      return [];
    }
    const identity = checkIdentity(ctx);
    const last = latest.get(identity);
    return [
      {
        check: ctx.name,
        identity,
        checkRunId: ctx.databaseId,
        floor: Math.max(
          ctx.databaseId,
          last?.__typename === 'CheckRun' ? last.databaseId : 0,
        ),
      },
    ];
  });
}

/**
 * The keys of the failures a deferral holds while their run goes (see
 * `heldByDeferral`): the gate reports them again once the run has ended,
 * and the round answers them then.
 */
// 元の実行が進行中のため保留している失敗のキー（`heldByDeferral` 参照）。
// 終了時にゲートが改めて報告し、ラウンドがその時点で対処する。
export function heldKeys(
  pr: PrData,
  state: Pick<AutofixPrState, 'rerunChecks' | 'heldChecks' | 'deferredRuns'>,
): Set<string> {
  // 【補足】Pick<T, K> は T から指定プロパティだけを抜き出した型。状態全体ではなく必要な 3 項目だけを要求することで、
  // 呼び出し側（reply.ts の replyLocked() など）が部分的なオブジェクトでも渡せる。
  const deferred = new Set(state.deferredRuns ?? []);
  const held = new Set(state.heldChecks ?? []);
  return new Set(
    checkEvents(pr, rerunFloors(state))
      .failed.filter((failure) =>
        heldByDeferral(failure, pr.headRefOid, deferred, held),
      )
      .map(({ event, attempt }) =>
        checkAttemptKey(event.check, pr.headRefOid, attempt),
      ),
  );
}

/** The latest check run of each check on the head, by identity and head. */
// 先端上の各チェックの最新のチェック実行。
// チェックの識別子と先端をキーにする。
function latestCheckRuns(pr: PrData): Map<string, number> {
  const commit = pr.commits.nodes[0]?.commit;
  const latest = new Map<string, number>();
  for (const ctx of latestContexts(
    commit?.statusCheckRollup?.contexts.nodes ?? [],
  )) {
    if (ctx.__typename === 'CheckRun') {
      latest.set(`${checkIdentity(ctx)}@${pr.headRefOid}`, ctx.databaseId);
    }
  }
  return latest;
}

/** The latest check run of each Actions run on the head, by run id. */
// 先端上の各 Actions 実行に属する最新のチェック実行。
// 実行 ID をキーにする。
function latestOfRuns(pr: PrData): Map<number, number> {
  const commit = pr.commits.nodes[0]?.commit;
  const runsPrefix =
    `${pr.url.replace(/\/pull\/\d+\/?$/, '')}/actions/runs/`.toLowerCase();
  const latest = new Map<number, number>();
  for (const ctx of commit?.statusCheckRollup?.contexts.nodes ?? []) {
    if (ctx.__typename !== 'CheckRun') continue;
    const run = runIdFrom(
      ctx.detailsUrl,
      runsPrefix,
      Boolean(ctx.checkSuite?.workflowRun),
    );
    if (run !== null) {
      latest.set(run, Math.max(latest.get(run) ?? 0, ctx.databaseId));
    }
  }
  return latest;
}

/** Events that run a workflow on the PR's code, rather than on a comment. */
// コメントではなく PR のコードを対象にワークフローを実行するイベント。
const CODE_EVENTS = new Set(['pull_request', 'pull_request_target', 'push']);

/**
 * Workflows GitHub could not start — an invalid workflow file, say — which
 * leave no check run in the rollup, only their suite. Only the latest run
 * of each workflow and trigger counts (a later one that started supersedes
 * it), only one the PR's code triggered (a workflow run for each review
 * comment fails to start as often as GitHub has trouble, and says nothing
 * of the code), and it is one failure per head, however often it recurs.
 */
// GitHub が開始できなかったワークフロー。
// ワークフローファイルが無効な場合などは、集計にチェック実行が現れず、スイートだけが残る。
// ワークフローとトリガーごとに直近の実行だけを数える。
// 後で正常に開始した実行があればそちらを採用する。
// 対象は PR のコードが起動したワークフローだけ。
// 各レビューコメントで起動するワークフローは GitHub 側の都合でも起動に失敗し、コードの状態を示さないため。
// 何度失敗しても先端ごとに一件と数える。
function startupFailures(suites: CheckSuite[]): FailedCheck[] {
  const latest = new Map<string, CheckSuite>();
  for (const suite of suites) {
    const run = suite.workflowRun;
    if (!run || !CODE_EVENTS.has(run.event)) continue;
    const identity = [
      'run',
      suite.app?.databaseId ?? '',
      run.workflow.databaseId,
      run.event,
      '',
    ].join(':');
    const known = latest.get(identity);
    if (!known || known.databaseId < suite.databaseId) {
      latest.set(identity, suite);
    }
  }
  const failed: FailedCheck[] = [];
  for (const [identity, suite] of latest) {
    const run = suite.workflowRun!;
    if (suite.conclusion !== 'STARTUP_FAILURE') continue;
    failed.push({
      event: {
        type: 'ci_failed',
        check: run.workflow.name,
        url: run.url,
        runId: run.databaseId,
        startupFailure: true,
      },
      attempt: `#startup:${run.workflow.databaseId}:${run.event}`,
      identity,
      actions: false,
      runDone: true,
    });
  }
  return failed;
}

// 【補足】ここから下は、承認（APPROVED）レビュー本文の Markdown を remark（unified エコシステム）で
// 構文木（mdast: Markdown Abstract Syntax Tree）に変換して調べるための補助関数群。
// 正規表現だけで判定すると、コードブロックや引用の中の「- [ ]」まで誤検出するため、構文木を使っている。
// MdastNode は必要なフィールドだけを持つ最小限の型定義。
interface MdastNode {
  type: string;
  value?: string;
  checked?: boolean | null;
  children?: MdastNode[];
}

const approvalMarkdownParser = unified().use(remarkParse).use(remarkGfm);

function mdastHasNonWhitespaceText(node: MdastNode): boolean {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return /\S/.test(node.value ?? '');
  }
  return Array.isArray(node.children)
    ? node.children.some(mdastHasNonWhitespaceText)
    : false;
}

function mdastPlainText(node: MdastNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value ?? '';
  }
  return Array.isArray(node.children)
    ? node.children.map(mdastPlainText).join('')
    : '';
}

function mdastHasDeferredMarker(node: MdastNode): boolean {
  if (
    node.type === 'code' ||
    node.type === 'inlineCode' ||
    node.type === 'blockquote'
  ) {
    return false;
  }
  if (
    node.type === 'html' &&
    /<!--\s*qwen-review-deferred\s*-->/i.test(node.value ?? '')
  ) {
    return true;
  }
  return Array.isArray(node.children)
    ? node.children.some(mdastHasDeferredMarker)
    : false;
}

function mdastListHasUncheckedTask(list: MdastNode): boolean {
  for (const item of list.children ?? []) {
    if (item.type !== 'listItem') continue;
    if (item.checked === false && mdastHasNonWhitespaceText(item)) return true;
    for (const child of item.children ?? []) {
      if (child.type === 'list' && mdastListHasUncheckedTask(child)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether an `APPROVED` review body carries a deferred checklist that should
 * be surfaced for accounting, decided from its CommonMark + GFM AST so
 * indented code blocks, over-long closing fences, inline code spans, and
 * quoted blockquotes are handled accurately while plain approvals stay quiet.
 */
// `APPROVED` のレビュー本文に、集計のために取り上げるべき保留事項のチェックリストがあるかを、CommonMark と GFM の構文木から判定する。
// インデント付きコードブロック、長めの閉じフェンス、インラインコード、引用ブロックを正しく扱い、単なる承認では何も報告しない。
export function approvalHasDeferredChecklist(body: string): boolean {
  // 【補足】トップレベルのノードを順に見て、次のいずれかがあれば true:
  //   1. `<!-- qwen-review-deferred -->` マーカー（コード/引用の中は除く）
  //   2. 未チェックのタスクリスト項目 `- [ ] ...`（入れ子リストも含む）
  //   3. 「Deferred」で始まる見出し/段落の直後に、中身のあるリスト
  // `as unknown as MdastNode` は二段階の型アサーションで、互換性のない型へ強制的に変換するときの書き方。
  if (!body.trim()) return false;
  const root = approvalMarkdownParser.parse(body) as unknown as MdastNode;
  const children = root.children ?? [];
  for (let i = 0; i < children.length; i += 1) {
    const node = children[i]!;
    if (node.type === 'code' || node.type === 'blockquote') continue;
    if (mdastHasDeferredMarker(node)) return true;
    if (node.type === 'list' && mdastListHasUncheckedTask(node)) return true;
    if (
      (node.type === 'heading' || node.type === 'paragraph') &&
      /^\s*deferred\b/i.test(mdastPlainText(node)) &&
      children[i + 1]?.type === 'list' &&
      (children[i + 1]!.children ?? []).some(
        (item) => item.type === 'listItem' && mdastHasNonWhitespaceText(item),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Review threads, reviews and conversation comments that `isNew` admits,
 * classified by trust. `ids` lists every admitted comment, trusted or not,
 * so a gate cursor can remember them.
 */
// `isNew` が採用したレビュースレッド、レビュー、会話欄のコメントを信頼度で分類する。
// `ids` には信頼度にかかわらず採用した全コメントを入れ、ゲートのカーソルに記録できるようにする。
function commentEvents(
  pr: PrData,
  prAuthor: string,
  isNew: (node: CommentNode) => boolean,
): {
  events: SnapshotEvent[];
  ids: string[];
  /** Bot replies, which are never requests: the gate keeps them as seen. */
  // ボットの返信は作業依頼とは見なさない。
  // ゲートでは確認済みとして記録する。
  skipped: string[];
  truncated: string[];
} {
  // 【補足】isNew はモードごとに異なる「新着か」の判定関数（関数を引数で受け取る＝Java の Predicate に相当）。
  // 準備済みモードでは「対応済み・投稿済み ID に無い」、ゲートモードでは「ゲートのカーソルで報告済みでない」。
  // ref/untrusted はノードをイベント用の形に変換する小さなヘルパー（アロー関数）。
  const ref = (node: CommentNode, trust: Trust): CommentRef => ({
    id: node.id,
    author: node.author!.login,
    trust,
    body: node.body,
    url: node.url,
  });
  const untrusted = (node: CommentNode): SnapshotEvent => ({
    type: 'untrusted_comment',
    id: node.id,
    author: node.author?.login ?? 'ghost',
    url: node.url,
  });
  const events: SnapshotEvent[] = [];
  const ids: string[] = [];
  const skipped: string[] = [];
  const truncated: string[] = [];

  for (const thread of pr.reviewThreads.nodes) {
    if (thread.isResolved) continue;
    if (
      thread.comments.pageInfo.hasPreviousPage &&
      !truncated.includes('reviewThreadComments')
    ) {
      truncated.push('reviewThreadComments');
    }
    const comments: CommentRef[] = [];
    for (const node of thread.comments.nodes) {
      // A comment of a review not submitted yet is a draft only its author
      // sees.
      // 未提出のレビューに含まれるコメントは下書きであり、作者しか見られない。
      if (!isNew(node) || node.state === 'PENDING') continue;
      const trust = classify(node, 'thread', prAuthor);
      if (trust === 'ignore') continue;
      // A bot asks in the comment that opens a thread; a reply of one
      // answers someone — the tool, which a bot answering every reply
      // would keep a round going for, or an untrusted commenter, who could
      // have a bot speak for them. A reply stays one when the comment it
      // answered is deleted, and the gate keeps it as seen, so it never
      // turns into a new request.
      // ボットからの依頼として扱うのはスレッドを始めたコメントだけ。
      // ボットの返信は誰かへの応答であり、ツールへの返信を新しい依頼と扱えば、毎回応答するボットとのやり取りがラウンドを続けさせてしまう。
      // また、信頼されていない投稿者への返信をその人の代わりにボットが依頼したものと扱わない。
      // 返信先のコメントが削除されても返信であることは変わらない。
      // ゲートに確認済みとして記録し、新着の依頼に変わらないようにする。
      if (trust === 'bot' && node.replyUnknown) continue;
      if (
        trust === 'bot' &&
        (node.replyTo || node.databaseId !== thread.root.nodes[0]?.databaseId)
      ) {
        skipped.push(node.id);
        continue;
      }
      ids.push(node.id);
      if (trust === 'untrusted') events.push(untrusted(node));
      else comments.push(ref(node, trust));
    }
    if (comments.length === 0) continue;
    events.push({
      type: 'review_thread',
      threadId: thread.id,
      replyTo: thread.root.nodes[0]?.databaseId ?? null,
      path: thread.path,
      line: thread.line,
      outdated: thread.isOutdated,
      comments,
    });
  }

  // A review's inline comments arrive through its threads; only a review
  // with a body of its own says something the threads do not. A dismissed
  // review was withdrawn, and a plain approval ("LGTM") accepts the PR
  // without asking for anything — except an approval carrying a deferred
  // checklist, which is surfaced for accounting with `deferredOnly: true`.
  // 行に付いたレビューコメントはスレッド経由で届く。
  // スレッドにない情報を持つのは、レビュー自体に本文がある場合だけ。
  // 取り消されたレビューは撤回済みで、単なる承認（「LGTM」）も作業を依頼するものではない。
  // 保留事項のチェックリストを含む承認は例外で、集計用に `deferredOnly: true` を付けて表示する。
  for (const node of pr.reviews.nodes) {
    if (node.state === 'PENDING' || node.state === 'DISMISSED') {
      continue;
    }
    if (node.state === 'APPROVED' && !approvalHasDeferredChecklist(node.body)) {
      continue;
    }
    if (!node.body.trim() || !isNew(node)) continue;
    const trust = classify(node, 'review', prAuthor);
    if (trust === 'ignore') continue;
    ids.push(node.id);
    if (trust === 'untrusted') events.push(untrusted(node));
    else
      events.push({
        type: 'review',
        state: node.state!,
        ...(node.state === 'APPROVED' ? { deferredOnly: true as const } : {}),
        ...ref(node, trust),
      });
  }

  for (const node of pr.comments.nodes) {
    if (!isNew(node)) continue;
    const trust = classify(node, 'issue_comment', prAuthor);
    if (trust === 'ignore') continue;
    ids.push(node.id);
    if (trust === 'untrusted') events.push(untrusted(node));
    else events.push({ type: 'issue_comment', ...ref(node, trust) });
  }

  if (pr.reviewThreads.pageInfo.hasNextPage) truncated.push('reviewThreads');
  if (pr.reviews.pageInfo.hasPreviousPage) truncated.push('reviews');
  if (pr.comments.pageInfo.hasPreviousPage) truncated.push('comments');
  return { events, ids, skipped, truncated };
}

/** The id of every comment, review and thread comment the query returned. */
// クエリが返したすべてのコメント、レビュー、スレッド内コメントの ID。
function queriedCommentIds(pr: PrData): Set<string> {
  const ids = new Set<string>();
  for (const thread of pr.reviewThreads.nodes) {
    for (const node of thread.comments.nodes) ids.add(node.id);
  }
  for (const node of pr.reviews.nodes) ids.add(node.id);
  for (const node of pr.comments.nodes) ids.add(node.id);
  return ids;
}

// 【補足】ラウンド（LLM による修正作業）を起こす価値のあるイベントか。ci_pending や untrusted_comment などは対象外。
function isActionable(event: SnapshotEvent): boolean {
  return (
    event.type === 'conflict' ||
    event.type === 'ci_failed' ||
    event.type === 'review_thread' ||
    event.type === 'review' ||
    event.type === 'issue_comment'
  );
}

/**
 * A reply this tool posted: by the viewer, ending with the marker. Anyone
 * else's comment that carries the marker quotes a reply, and is new.
 */
// このツールの返信は、現在の認証ユーザーが投稿し、末尾にマーカーが付いているもの。
// 他の人のコメントに同じマーカーがあっても、返信を引用した新しいコメントとして扱う。
export function isOwnReply(node: CommentNode, viewer: string): boolean {
  return (
    node.author?.login === viewer && node.body.trimEnd().endsWith(REPLY_MARKER)
  );
}

/**
 * `branchHead` is the PR branch's commit as the remote reports it now, read
 * when the API's head differs from the one the watch knows. The API can lag
 * a push by some seconds: while the branch still stands at the known head,
 * the API's head is stale, not someone else's push, and its checks and
 * merge state describe that stale head, so they are left out until it
 * catches up (`lagging`). Without it, a head the watch pushed itself is
 * taken for the same lag.
 */
// `branchHead` は、リモートが現在示す PR ブランチのコミット。
// API の先端が監視の知っている先端と異なるときに読む。
// プッシュ後、API の反映に数秒かかる場合がある。
// ブランチがまだ既知の先端を指していれば、API が示すのは古い先端であり、別の人のプッシュではない。
// チェックやマージ状態もその古い先端のものなので、追いつくまで除外する（`lagging`）。
// ブランチを読めない場合、監視自身が過去にプッシュした先端も同じ遅延と見なす。
export function buildSnapshot(
  pr: PrData,
  state: AutofixPrState,
  branchHead?: string | null,
): Snapshot {
  // 【補足】準備済みモードのスナップショットを組み立てる中核関数。runSnapshot() のほか、reply.ts からも
  // 「今対応してよいもの」を求めるために呼ばれる。状態ファイルは変更しない純粋な変換（PR データ + 状態 → Snapshot）。
  // branchHead は省略可能（`?:`）で、undefined なら遅延判定（lagging）を行わない。
  const seen = new Set([...state.handledCommentIds, ...state.postedCommentIds]);
  const isNew = (node: CommentNode) =>
    !seen.has(node.id) && !isOwnReply(node, state.viewer);

  const known = state.lastKnownHeadSha;
  const lagging =
    pr.state === 'OPEN' &&
    pr.headRefOid !== known &&
    branchHead !== undefined &&
    branchHead === known;
  const events: SnapshotEvent[] = [];
  const truncated: string[] = [];
  const base = {
    headSha: lagging ? known : pr.headRefOid,
    isDraft: pr.isDraft,
    ...(pr.title === undefined ? {} : { title: pr.title }),
    url: pr.url,
  };

  if (pr.state !== 'OPEN') {
    return {
      ...base,
      action: 'stop',
      events: [{ type: pr.state === 'MERGED' ? 'merged' : 'closed' }],
      truncated,
    };
  }

  // 【補足】外部プッシュの判定: API の head が既知の head と違い、遅延でもない場合。branchHead を読めなかったとき
  // （undefined）は、監視自身が過去にプッシュした SHA なら API の遅延とみなし、外部プッシュとは判定しない。
  const movedExternally =
    !lagging &&
    pr.headRefOid !== known &&
    (branchHead !== undefined || !state.pushedShas.includes(pr.headRefOid));
  if (movedExternally) {
    events.push({ type: 'head_moved_externally', sha: pr.headRefOid });
  }
  // A conflict left for a human is not reported again on the same head.
  // 人に任せた競合は、先端が同じ間は再報告しない。
  if (
    !lagging &&
    pr.mergeable === 'CONFLICTING' &&
    state.handledConflictSha !== pr.headRefOid
  ) {
    events.push({ type: 'conflict' });
  }

  const checks = lagging
    ? { failed: [], pending: [], truncated: false }
    : checkEvents(pr, rerunFloors(state));
  // A failure handled without a push (declined, left for a human, re-run)
  // stays on the head, so it is skipped by its attempt; a re-run that fails
  // again is a new attempt. `key` is what `reply` and `rerun` record.
  // プッシュせず対応した失敗（対応の辞退、人への引き継ぎ、再実行）は先端に残るため、試行を識別して読み飛ばす。
  // 再実行して再び失敗したものは新しい試行。
  // `key` は `reply` と `rerun` が記録する値。
  const handledChecks = new Set(state.handledChecks ?? []);
  // A run the round could not re-run yet is offered again once it ended.
  // ラウンドでまだ再実行できなかった実行は、終了後にもう一度候補に出す。
  const deferredRuns = new Set(state.deferredRuns ?? []);
  const held = new Set(state.heldChecks ?? []);
  // A check the watch's last pushes did not turn green is offered once
  // more per head, to be answered as a person's, not fixed again.
  // 監視の直近のプッシュでも成功に変わらなかったチェックは、先端ごとにもう一度提示する。
  // 再修正のためではなく、人に対応を任せたものとして返答するため。
  const exhausted = new Set(
    (state.failingChecks ?? [])
      .filter((record) => record.pushes >= MAX_CHECK_FIX_PUSHES)
      .map((record) => record.identity),
  );
  for (const failure of checks.failed) {
    if (heldByDeferral(failure, pr.headRefOid, deferredRuns, held)) continue;
    const { event, attempt } = failure;
    const key = checkAttemptKey(event.check, pr.headRefOid, attempt);
    if (handledChecks.has(key)) continue;
    events.push({
      ...event,
      key,
      ...(exhausted.has(failure.identity) && !event.startupFailure
        ? { exhausted: true as const }
        : {}),
    });
  }
  if (checks.pending.length > 0) {
    events.push({ type: 'ci_pending', checks: checks.pending });
  }
  if (checks.truncated) truncated.push('checks');

  // The author GitHub names now, as the gate asks: a login can change
  // hands after a rename.
  // ゲートと同じく、GitHub が現在示している作者を使う。
  // ユーザー名を変更した後、旧ユーザー名を別の人が使うことがある。
  const comments = commentEvents(pr, pr.author?.login ?? state.prAuthor, isNew);
  events.push(...comments.events);
  truncated.push(...comments.truncated);

  // 【補足】action の優先順位: 外部プッシュがあれば resync（まず sync で作業ツリーを追従させる）、
  // 対応すべきイベントがあれば fix、どちらもなければ wait。
  const action = movedExternally
    ? 'resync'
    : events.some(isActionable)
      ? 'fix'
      : 'wait';
  return {
    ...base,
    action,
    events,
    truncated,
    ...(lagging ? { lagging: true as const } : {}),
  };
}

/**
 * The base has commits the head does not, as GitHub's compare reports it.
 * Asked only by a round whose snapshot already holds a failed check, so
 * the gate stays free of the extra read. Any error answers false: a hint
 * is never worth failing a round over.
 */
// GitHub の compare によると、ベースにあって先端にないコミットがある。
// チェックの失敗がすでにスナップショットにあるラウンドだけが問い合わせるため、ゲートの読み取り回数は増えない。
// ヒントのためにラウンドを失敗させないよう、エラー時は false を返す。
export function baseIsBehind(state: AutofixPrState, headSha: string): boolean {
  // 【補足】REST の compare API（`base...head`）の status は ahead/behind/diverged/identical のいずれか。
  // behind/diverged ならベース側に head に無いコミットがある。`--jq .status` で gh にフィールドを抜き出させている。
  try {
    const status = gh(
      'api',
      `repos/${state.owner}/${state.repo}/compare/${state.baseRefName}...${headSha}`,
      '--jq',
      '.status',
    ).trim();
    return status === 'behind' || status === 'diverged';
  } catch {
    return false;
  }
}

/**
 * What a prepared watch of the same PR already knows, so the gate does not
 * report it again: the heads it recorded or pushed, and the comments it
 * handled or posted.
 */
// 同じ PR の準備済みの監視がすでに知っている情報。
// 記録またはプッシュした先端と、対処または投稿したコメントをゲートが再報告しないために使う。
export interface GateWatch {
  knownHeads: string[];
  seenCommentIds: string[];
  /** Checks a round re-ran, by identity, head and check run. */
  // ラウンドが再実行したチェック。
  // 識別子、先端、チェック実行で区別する。
  rerunChecks?: string[];
  /** Re-runs a deferral holds, by run, identity, head and check run. */
  // 保留中の再実行。
  // ワークフロー実行、識別子、先端、チェック実行で区別する。
  heldChecks?: string[];
  /** This run stopped reading at its time budget, in the check runs, in
   * the suites read after them (where failures to start are found) or in
   * the threads read last: what it did not read, and what came after it,
   * comes and goes with GitHub's speed. */
  // この実行は、チェック実行、その後に読むスイート（開始失敗を検出する場所）、最後に読むスレッドのどこかで時間切れになった。
  // どこまで未読になるかは GitHub の応答速度によって変わる。
  partial?: 'checks' | 'suites' | 'threads';
  /** Failed attempts a round handled without a push. */
  // プッシュせずにラウンドが対処した、失敗した試行。
  handledChecks?: string[];
  /** Head whose conflict a round left for a human. */
  // ラウンドが競合の解決を人に任せた先端。
  handledConflictSha?: string | null;
  /** Runs a round wanted re-run while they were still in progress: their
   * failures are reported once more when the run has ended. */
  // 実行中にラウンドが再実行を求めたワークフロー実行。
  // 終了した時点でその失敗をもう一度報告する。
  deferredRuns?: number[];
}

/**
 * The gate probe: compares the PR with what the cursor already reported and
 * returns only the transitions, or `null` when there are none, together with
 * the cursor to store. Pending checks are never a transition; a failure
 * counts once per attempt; a conflict counts once per head; the viewer's own
 * comments are never events; a merge or close is reported once; a connection
 * that starts being cut is reported once.
 */
// ゲートのプローブ。
// PR をカーソルの報告済みの状態と比較し、状態変化（なければ `null`）と保存するカーソルを返す。
// 保留中のチェック自体は状態変化にならない。
// 失敗は試行ごと、競合は先端ごとに一度数える。
// 認証ユーザー自身のコメントはイベントとしない。
// マージまたはクローズも、コネクションが初めて途中で打ち切られた場合も、一度だけ報告する。
export function buildGateSnapshot(
  pr: PrData,
  cursor: AutofixPrGateCursor,
  watch: GateWatch = { knownHeads: [], seenCommentIds: [] },
): { snapshot: Snapshot | null; cursor: AutofixPrGateCursor } {
  // 【補足】ゲートの中核。準備済みモードとの違いは「前回報告した内容（カーソル）との差分だけを返す」こと。
  // 引数の cursor は直接書き換えず、配列もコピーした next を作って更新し、呼び出し元（runGate）が保存する
  // （【推測】引数を書き換えないことで、呼び出し元が元のカーソルと新しいカーソルを区別して扱えるようにしている）。
  // 処理の流れ: PR 終了判定 → 外部プッシュ → 競合 → 失敗チェック（試行キーで未報告のものだけ）→
  // 新着コメント → 出力サイズ上限に収める（fitGateOutput）→ カーソルの整理 → 打ち切りの報告判定。
  // 戻り値の snapshot が null なら、ゲートは何も出力せずセッションを起こさない。
  const next: AutofixPrGateCursor = {
    ...cursor,
    reportedCommentIds: [...cursor.reportedCommentIds],
    reportedChecks: [...cursor.reportedChecks],
  };
  const base = {
    headSha: pr.headRefOid,
    isDraft: pr.isDraft,
    url: pr.url,
  };

  if (pr.state !== 'OPEN') {
    const stop = pr.state === 'MERGED' ? 'merged' : 'closed';
    if (next.stopped === stop) return { snapshot: null, cursor: next };
    next.stopped = stop;
    return {
      snapshot: {
        ...base,
        action: 'stop',
        events: [{ type: stop }],
        truncated: [],
      },
      cursor: next,
    };
  }
  // A closed PR that was reopened is watched again.
  // クローズ済みの PR が再オープンされたら再び監視する。
  next.stopped = null;

  const events: SnapshotEvent[] = [];
  const truncated: string[] = [];

  // A head the watch pushed itself, or already moved its worktree to, is
  // not someone else's push.
  // 監視自身がプッシュした先端や、作業ツリーがすでに追従した先端は、別の人の新たなプッシュではない。
  const moved =
    next.headSha !== null &&
    next.headSha !== pr.headRefOid &&
    !watch.knownHeads.includes(pr.headRefOid);
  if (moved) events.push({ type: 'head_moved_externally', sha: pr.headRefOid });
  next.headSha = pr.headRefOid;

  if (pr.mergeable === 'CONFLICTING') {
    // A conflict a round left for a human is not news either.
    // ラウンドが人に任せた競合も新しい情報ではない。
    if (
      next.conflictSha !== pr.headRefOid &&
      watch.handledConflictSha !== pr.headRefOid
    ) {
      events.push({ type: 'conflict' });
    }
    next.conflictSha = pr.headRefOid;
  } else if (pr.mergeable === 'MERGEABLE') {
    next.conflictSha = null;
  }

  // A failure is reported once per (check, head, attempt): every run has an
  // id of its own (a commit status, its creation time), so a re-run that
  // fails again between two polls is still new. The cursor keeps only the
  // failures still present, so a check that goes green and fails later is
  // new as well.
  // A failure a round handled without a push counts as reported; one of a
  // run the round could not re-run yet is reported once more, under a key
  // of its own, when that run has ended.
  // 失敗はチェック、先端、試行の組み合わせごとに一度報告する。
  // 各実行には固有の ID があり、コミットステータスには作成時刻があるので、ポーリングの合間に再実行して失敗したものも新規と見なせる。
  // カーソルには現在もある失敗だけを残す。
  // 成功後に再び失敗したチェックも新規になる。
  // プッシュせずに対処した失敗は報告済みとする。
  // ラウンドがまだ再実行できなかったものは、元の実行の終了時に固有キーでもう一度報告する。
  const checks = checkEvents(pr, rerunFloors(watch));
  const cursorChecks = new Set(next.reportedChecks);
  // A marked key (`<key>~<check run>`) was reported up to that check run.
  // 印付きのキー（`<key>~<check run>`）は、指定のチェック実行まで報告済みであることを示す。
  const marked = new Map<string, number>();
  for (const entry of cursorChecks) {
    const match = /^([\s\S]*)~(\d+)$/.exec(entry);
    if (match) {
      marked.set(match[1], Math.max(marked.get(match[1]) ?? 0, +match[2]));
    }
  }
  const handledChecks = new Set(watch.handledChecks ?? []);
  const deferred = new Set(watch.deferredRuns ?? []);
  const held = new Set(watch.heldChecks ?? []);
  const runsLatest = latestOfRuns(pr);
  // A read the time cut in the check runs lists a check's earlier runs and
  // not always its latest (the rollup lists them oldest first): it keeps
  // what the last whole read saw, and takes no earlier run for a failure.
  // チェック実行の読み取りが時間切れになると、古い順の集計に新しい実行が含まれず、以前の実行しか見えない場合がある。
  // 直近に最後まで読み取った状態を保ち、古い実行を現在の失敗と見なさない。
  const cutInRuns = watch.partial === 'checks';
  const seenLatest = cutInRuns
    ? rerunFrom(
        (cursor.latestChecks ?? []).map((entry) =>
          entry.replace(/~(\d+)$/, '@$1'),
        ),
      )
    : latestCheckRuns(pr);
  const latestChecks = [...seenLatest].map(([check, run]) => `${check}~${run}`);
  if (latestChecks.length > 0 || cursor.latestChecks) {
    next.latestChecks = latestChecks;
  }
  // A run that did not read every check run keeps the failures it could
  // not see, one cut in the suites the failures to start found there; one
  // that read them all keeps only those still there.
  // チェック実行を読み切れなかった場合は、見えなかった失敗も保持する。
  // スイートを読み切れなかった場合は、そこで検出する起動失敗を保持する。
  // すべて読めた場合にだけ、今も存在する失敗に絞る。
  next.reportedChecks =
    watch.partial === 'checks'
      ? [...next.reportedChecks]
      : watch.partial === 'suites'
        ? next.reportedChecks.filter((key) => /@#startup:[^@]*$/.test(key))
        : [];
  const checkKeys = new Map<SnapshotEvent, string[]>();
  const candidates: SnapshotEvent[] = [];
  for (const failure of checks.failed) {
    // Prepared snapshots leave it out as well: a report would wake a round
    // with nothing to do.
    // 準備済みスナップショットでもこれを除外する。
    // 報告してもラウンドが起きるだけで、処理すべきものがない。
    if (heldByDeferral(failure, pr.headRefOid, deferred, held)) continue;
    const { event, attempt, runDone, checkRunId, identity } = failure;
    if (
      cutInRuns &&
      checkRunId !== undefined &&
      (seenLatest.get(`${identity}@${pr.headRefOid}`) ?? 0) > checkRunId
    ) {
      continue;
    }
    const key = checkAttemptKey(event.check, pr.headRefOid, attempt);
    const keys = [key];
    // One a round has answered since, through another run of the check,
    // has nothing left for the round to do. A read cut in the check runs
    // may not list the run's latest one: the end, failure and all, waits
    // for a whole read.
    // その後ラウンドが同じチェックの別の実行を通じて対処したものは、追加の作業を必要としない。
    // チェック実行を読み切れないと実行の最新のものが一覧にない場合があるので、実行終了の報告は失敗も含め、すべて読み切れる読み取りまで待つ。
    const ended =
      runDone &&
      event.runId !== null &&
      deferred.has(event.runId) &&
      !handledChecks.has(key);
    if (ended && cutInRuns) continue;
    if (ended) keys.push(`${key}@ended`);
    // A key that names no run (a workflow a review starts) is the same for
    // every run of its check on the head. The cursor marks the run it was
    // reported for, so a failure of a later one — a review started it while
    // a round read the PR — is reported again until a round handles it; an
    // earlier one (a partial read listed only it) is not. A run's end is
    // marked with the run's latest check run: a job re-run in it makes the
    // run go again, and a deferral of it again ends once more.
    // 実行 ID を含まないキー（レビューで開始するワークフローなど）は、同じ先端でのチェックの全実行に共通する。
    // カーソルに報告対象の実行を記し、後続の実行が失敗した場合はラウンドが対処するまで再び報告する。
    // これは PR の読み取り中にレビューで起動した実行も含む。
    // 部分読み取りで古い実行だけが見えた場合は再報告しない。
    // 実行終了の印には、その実行内の直近のチェック実行を使う。
    // ジョブを再実行するとワークフロー実行も再び動き、改めて保留した場合は終了を再度検出できる。
    const perRun = checkRunId !== undefined && /^#(?:on|rerun):/.test(attempt);
    const upTo = (k: string): number | undefined =>
      k.endsWith('@ended')
        ? (runsLatest.get(event.runId ?? -1) ?? checkRunId)
        : perRun
          ? checkRunId
          : undefined;
    // 【補足】reported(k): キー k が報告済み（またはラウンドが対処済み）か。実行ごとの印が必要なキーは
    // カーソルの `~<チェック実行ID>` と比較し、それ以外はキーの有無で判定する。
    // mark(k): カーソルに保存する形（必要なら `~<チェック実行ID>` を付ける）に変換する。
    const reported = (k: string) => {
      if (handledChecks.has(k)) return true;
      const run = upTo(k);
      return run === undefined
        ? cursorChecks.has(k)
        : (marked.get(k) ?? -1) >= run;
    };
    const mark = (k: string) => {
      const run = upTo(k);
      return run === undefined
        ? k
        : `${k}~${Math.max(run, marked.get(k) ?? 0)}`;
    };
    next.reportedChecks.push(...keys.filter(reported).map(mark));
    const unreported = keys.filter((k) => !reported(k));
    if (unreported.length > 0) {
      checkKeys.set(event, unreported.map(mark));
      candidates.push(event);
    }
  }
  if (checks.truncated) truncated.push('checks');

  const reportedComments = new Set([
    ...next.reportedCommentIds,
    ...watch.seenCommentIds,
  ]);
  // The viewer's own comments count as the round counts them (Section 8):
  // the viewer is often the PR author, answering a "Needs a human decision"
  // or asking for more; only the tool's own replies are left out.
  // 認証ユーザーのコメントはラウンドと同じ方法で数える（第8節）。
  // そのユーザーが PR 作成者として「人による判断が必要」に回答したり、追加の作業を依頼したりすることが多い。
  // 除外するのはツール自身の返信だけ。
  const isNew = (node: CommentNode) =>
    !reportedComments.has(node.id) && !isOwnReply(node, cursor.viewer);
  const comments = commentEvents(pr, cursor.prAuthor, isNew);
  candidates.push(...comments.events.map(withShortBodies));
  truncated.push(...comments.truncated);

  // What does not fit the gate's output is not marked reported, so the next
  // run reports it.
  // ゲートの出力に収まらなかったものには報告済みの印を付けず、次の実行で報告する。
  // 【補足】ここで渡す action: 'resync' は出力サイズを見積もるための仮の値で、最終的な action は関数末尾で決める。
  const shown = fitGateOutput(
    (all, deferred) => ({
      ...base,
      action: 'resync',
      events: all,
      truncated,
      deferred,
    }),
    events,
    candidates,
  );
  events.push(...shown.events);
  const printedIds: string[] = [];
  for (const event of shown.events) {
    const keys = checkKeys.get(event);
    if (keys) next.reportedChecks.push(...keys);
    printedIds.push(...commentIds(event));
  }

  // Every reported id the query still returns stays in the cursor, however
  // many: one evicted while its comment is still on the page would be
  // reported again on the next poll, turning a quiet PR into a recurring
  // wakeup. Only ids that left the page — deleted, or past the last-100
  // windows — are bounded, newest kept.
  // クエリが今も返す報告済み ID は件数にかかわらずすべてカーソルに残す。
  // ページに残っているうちに外すと、次のポーリングで再報告し、変化のない PR が繰り返しセッションを起こすため。
  // 件数を制限するのは、削除済み、または直近100件の範囲外になった ID だけで、新しいものを残す。
  const onPage = queriedCommentIds(pr);
  const kept: string[] = [];
  const gone: string[] = [];
  for (const id of next.reportedCommentIds) {
    (onPage.has(id) ? kept : gone).push(id);
  }
  // What the prepared watch handled becomes the gate's own while the query
  // returns it: `cleanup` removes the state and keeps this cursor, and the
  // scheduled gate must stay quiet about those comments afterwards. One
  // off the page can no longer be an event, so it is not adopted.
  // 準備済みの監視が対処した項目をクエリが今も返す間は、ゲート自身の処理済み項目として取り込む。
  // `cleanup` で監視の状態を削除してもこのカーソルは保持されるため、定期ゲートがそれらを再報告せずに済む。
  // すでにページにないものはイベントになり得ず、取り込まない。
  const known = new Set(next.reportedCommentIds);
  const adopted = new Set(
    watch.seenCommentIds.filter((id) => onPage.has(id) && !known.has(id)),
  );
  const printed = new Set(printedIds);
  next.reportedCommentIds = [
    ...gone.slice(-MAX_OFF_PAGE_COMMENT_IDS),
    ...kept,
    ...adopted,
    ...printedIds,
    ...comments.skipped.filter(
      (id) => !known.has(id) && !adopted.has(id) && !printed.has(id),
    ),
  ];

  // A cut that hides what a later poll will not see is a transition itself:
  // reported when it appears, quiet while it lasts. Only connections read
  // from the front can hide something new — checks and threads past the
  // last page; comments and reviews are read newest first, so a cut there
  // only hides older ones, and is listed without waking the session.
  // A cut of the read budget comes and goes with GitHub's speed: it wakes
  // no one, and leaves its record of cuts as it was. The check runs are
  // read before the suites, and both before the threads, so time that ran
  // out in one cut what comes after it. A check run page cap is a cut of
  // `checks` whatever the suites' time did.
  // その後のポーリングでも見られなくなる新着を隠す打ち切りは、それ自体が状態変化なので発生時に一度報告する。
  // 該当するのは最初のページから読むチェックやスレッドだけ。
  // コメントやレビューは新しい順に読むため、打ち切りで隠れるのは古い項目であり、打ち切りは列挙するが、セッションを起こさない。
  // 時間切れは GitHub の応答速度で変わるので、セッションを起こさず、既存の打ち切り記録も変更しない。
  // チェック実行、スイート、スレッドの順に読むため、時間切れ以降は読めない。
  // チェック実行でページ上限に達した場合は、その後のスイートの読み取りが時間内に終わったかにかかわらず `checks` の打ち切りに数える。
  next.reportedChecks = [...new Set(next.reportedChecks)];
  const reportedTruncated = new Set(cursor.reportedTruncated ?? []);
  const capped = Boolean(
    pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.pageInfo
      .hasNextPage,
  );
  const late = new Set(
    watch.partial === 'checks' || (watch.partial === 'suites' && !capped)
      ? ['checks', 'reviewThreads']
      : watch.partial
        ? ['reviewThreads']
        : [],
  );
  const newlyCut = truncated.some(
    (name) =>
      FRONT_READ.has(name) && !late.has(name) && !reportedTruncated.has(name),
  );
  next.reportedTruncated = [
    ...truncated.filter((name) => !late.has(name)),
    ...[...reportedTruncated].filter((name) => late.has(name)),
  ];

  // 【補足】新しいイベントも新たな打ち切りもなければ null（ゲートは無出力 → セッションを起こさない）。
  // カーソルは更新されている可能性があるので、どちらの場合も next を返して保存させる。
  if (events.length === 0 && !newlyCut) {
    return { snapshot: null, cursor: next };
  }
  const action = moved ? 'resync' : events.some(isActionable) ? 'fix' : 'wait';
  const snapshot: Snapshot = { ...base, action, events, truncated };
  if (shown.deferred > 0) snapshot.deferred = shown.deferred;
  return { snapshot, cursor: next };
}

/** Connections read from their first page, where a cut hides new items. */
// 最初のページから読み、途中で打ち切ると新しい項目が隠れるコネクション。
const FRONT_READ = new Set(['checks', 'reviewThreads']);

/** The comment ids an event reports. */
// イベントが報告するコメントの ID。
function commentIds(event: SnapshotEvent): string[] {
  switch (event.type) {
    case 'review_thread':
      return event.comments.map((comment) => comment.id);
    case 'review':
    case 'issue_comment':
    case 'untrusted_comment':
      return [event.id];
    default:
      return [];
  }
}

/** A body in gate output is cut to its first `GATE_BODY_CHARS`; the event's
 * url leads to the whole of it. */
// ゲート出力の本文は先頭の `GATE_BODY_CHARS` 文字まで。
// イベントの URL から全文を読める。
function withShortBodies(event: SnapshotEvent): SnapshotEvent {
  const cut = <T extends CommentRef>(ref: T): T => {
    if (ref.body.length <= GATE_BODY_CHARS) return ref;
    // Not half of a surrogate pair: the line must stay valid UTF-8.
    // 行の UTF-8 を有効に保つため、サロゲートペアの途中で分割しない。
    const body = ref.body
      .slice(0, GATE_BODY_CHARS)
      .replace(/[\uD800-\uDBFF]$/, '');
    return { ...ref, body, bodyTruncated: true };
  };
  if (event.type === 'review_thread') {
    return { ...event, comments: event.comments.map(cut) };
  }
  if (event.type === 'review' || event.type === 'issue_comment') {
    return cut(event);
  }
  return event;
}

/**
 * The candidates that fit the gate's output after `fixed`, in order, and how
 * many wait for the next run: the first that does not fit and every one
 * after it. A review thread that does not fit whole shows the comments that
 * do. The first candidate, or the first comment of its thread, shows even
 * alone over the budget, so every run makes progress; with bodies cut, one
 * is well within the gate's cap.
 */
// `fixed` に続けてゲート出力に収まる候補を順番に返し、次回に持ち越す件数も返す。
// 最初に入らなかった候補とそれ以降はすべて持ち越す。
// レビュースレッド全体が入らなければ入る分のコメントだけを表示する。
// 最初の候補、またはそのスレッドの最初のコメントだけは単独で予算を超えても表示し、毎回必ず先に進める。
// 本文の長さを制限すれば、一件はゲート自体の上限に十分収まる。
function fitGateOutput(
  line: (events: SnapshotEvent[], deferred: number) => unknown,
  fixed: SnapshotEvent[],
  candidates: SnapshotEvent[],
): { events: SnapshotEvent[]; deferred: number } {
  // 【補足】ゲートの出力は定期タスク経由で LLM のプロンプトに入るため、GATE_OUTPUT_BUDGET_BYTES
  // （review/lib/gate-budget.ts）以内に収める必要がある。line は出力 1 行を組み立てる関数で、
  // 候補を 1 件足すたびに JSON のバイト数を測って上限を超えないか（fits）を確認する。
  // `candidates.entries()` は [インデックス, 要素] の組を返すイテレーター（Java の拡張 for にインデックスが付いた形）。
  const shown: SnapshotEvent[] = [];
  const fits = (event: SnapshotEvent) =>
    jsonBytes(line([...fixed, ...shown, event], candidates.length)) <=
    GATE_OUTPUT_BUDGET_BYTES;
  for (const [index, event] of candidates.entries()) {
    if (fits(event)) {
      shown.push(event);
      continue;
    }
    let part: SnapshotEvent | null = null;
    if (event.type === 'review_thread' && event.comments.length > 1) {
      for (let count = event.comments.length - 1; count > 0; count--) {
        const head = { ...event, comments: event.comments.slice(0, count) };
        if (fits(head) || (count === 1 && shown.length === 0)) {
          part = head;
          break;
        }
      }
    } else if (shown.length === 0) {
      part = event;
    }
    if (part) shown.push(part);
    // A thread shown in part still waits, for the rest of its comments.
    // 一部だけ表示したスレッドは、残りのコメントを次回に回す。
    const left = candidates.length - index - (part === event ? 1 : 0);
    return { events: shown, deferred: left };
  }
  return { events: shown, deferred: 0 };
}

export interface PrTarget {
  owner: string;
  repo: string;
  prNumber: number;
}

// 【補足】`gh api graphql -f query=... -f owner=... -f name=... -F number=...` を実行して JSON を返す共通関数。
// gh（review/lib/gh.ts）は子プロセスとして GitHub CLI を同期実行し、標準出力を文字列で返す。
// extra でページングのカーソル（after/before）などの追加変数を渡す。
function graphql(query: string, target: PrTarget, extra: string[]): unknown {
  return JSON.parse(
    gh(
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      // -f, not -F: -F would turn an owner or repository named `true` or `123`
      // into a boolean or a number.
      // -F ではなく -f を使う。
      // -F では `true` や `123` という所有者名やリポジトリ名が真偽値や数値に変換される。
      '-f',
      `owner=${target.owner}`,
      '-f',
      `name=${target.repo}`,
      '-F',
      `number=${target.prNumber}`,
      ...extra,
    ),
  );
}

/** Bot comments the gate asks about over REST in one fire; the rest wait. */
// 一度の起動でゲートが REST 経由で問い合わせるボットコメントの件数。
// 残りは次回に回す。
const MAX_GATE_REPLY_CHECKS = 20;
/**
 * A gate run's time for reading GitHub, inside the shortest gate it runs
 * under: a Managed automation kills it at 20 seconds (a scheduled task
 * allows 60), at about 1.5 seconds a page. Past it, paging stops — what was
 * not read stays cut — and the bot comments not asked about wait for the
 * next fire.
 */
// ゲートが GitHub の読み取りに使える時間。
// ゲートが動く環境のうち最も短い Managed の自動処理では20秒で強制終了される（定期タスクは60秒まで許す）ので、その範囲内に収める。
// 1ページに約1.5秒かかる。
// 時間を使い切ったらページ取得を止め、未読部分は打ち切りとし、未照会のボットコメントは次の起動を待つ。
export const GATE_READ_BUDGET_MS = 15_000;
/** How long a round spends asking, inside the shell tool's ten minutes;
 * what it learned is kept, and the next run goes on from there. */
// ラウンドが問い合わせに使える時間。
// シェルツールの10分の上限内に収める。
// 得た結果は保存し、次回その続きから進める。
const ROUND_REPLY_CHECK_BUDGET_MS = 8 * 60_000;

/** How a caller of `fetchPrData` has bot comments checked for replies. */
// `fetchPrData` の呼び出し元が、ボットコメントが返信かどうかを確認する際の設定。
export interface ReplyCheck {
  /** Comments the caller has reported or handled: nothing to ask. */
  // 呼び出し元が報告済みまたは対処済みのコメント。
  // 改めて問い合わせる必要はない。
  known: (id: string) => boolean;
  /** A round, which must not drop a request: an unanswered question
   * fails it. The gate goes on, and asks again at its next fire. */
  // ラウンドでは依頼を見落とせないため、不明なものに回答が得られなければ処理を失敗させる。
  // ゲートは続行し、次の起動で改めて問い合わせる。
  strict: boolean;
  /** Where the answers are kept: one never changes, so each comment is
   * asked about once. */
  // 問い合わせ結果の保存先。
  // 各コメントの答えは変わらないため、問い合わせは一件につき一回で済む。
  cachePath: string;
}

function readReplyCache(path: string): Record<string, string | null> {
  // A cache is asked again when missing: a FIFO in its place would block.
  // キャッシュがなければ再び問い合わせる。
  // キャッシュの代わりに FIFO がある場合は読み取りが停止する恐れがある。
  if (!isRegularFile(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string | null>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Marks the bot comments that look as if they opened a thread but answer
 * a comment since deleted: GraphQL drops `replyTo` along with the parent,
 * while REST keeps `in_reply_to_id` on the comment itself. Asked only for
 * an open thread whose first comment is a bot's the caller does not know
 * yet, and only once per comment: the answers are kept. A comment deleted
 * meanwhile is no request. The gate asks about `MAX_GATE_REPLY_CHECKS` at
 * most a fire and stops at the first failure — one not asked about is
 * neither a request nor seen this time (`replyUnknown`); a round asks
 * about every one, and fails when GitHub does not answer.
 */
// スレッドの最初の投稿に見えても、実際には後で削除されたコメントへの返信であるボットコメントに印を付ける。
// GraphQL は返信先が削除されると `replyTo` を落とすが、REST は返信そのものの `in_reply_to_id` を保持する。
// 対象は、先頭のコメントが未確認のボット投稿である未解決スレッドだけ。
// 結果を保存するのでコメントごとに一度だけ問い合わせる。
// その間に削除されたコメントは依頼ではない。
// ゲートは一回の起動で最大 `MAX_GATE_REPLY_CHECKS` 件まで調べ、最初の失敗で打ち切る。
// 未照会のものはその時点で依頼とも確認済みとも扱わない（`replyUnknown`）。
// ラウンドは全件を調べ、GitHub が応答しなければ失敗する。
function markOrphanReplies(
  target: PrTarget,
  pr: PrData,
  check: ReplyCheck,
  gateDeadline: number,
): void {
  // 【補足】キャッシュは「コメント GraphQL ID → 返信先の数値 ID（文字列）または null（返信ではない）」の JSON オブジェクト。
  // Record<string, string | null> は Java の Map<String, String> に近いが、実体は普通のオブジェクト。
  const cache = readReplyCache(check.cachePath);
  // Kept as each answer comes, so a run that fails or is killed later
  // keeps what it learned. Read again: another helper may have learned
  // others meanwhile.
  // 後で失敗や強制終了があってもそれまでに分かったことを保持できるよう、回答を受け取るたびに保存する。
  // 他のヘルパーがその間に別の回答を取得したかもしれないので、保存前に読み直す。
  const keep = (id: string, parent: string | null) => {
    // The gate may run before anything prepared `.qwen/tmp`.
    // ゲートは `.qwen/tmp` が準備される前にも起動し得る。
    mkdirSync(dirname(check.cachePath), { recursive: true });
    atomicWriteFileSync(
      check.cachePath,
      `${JSON.stringify({ ...readReplyCache(check.cachePath), [id]: parent })}\n`,
      NO_FOLLOW,
    );
  };
  const deadline = check.strict
    ? Date.now() + ROUND_REPLY_CHECK_BUDGET_MS
    : gateDeadline;
  let asked = 0;
  let failed = false;
  for (const thread of pr.reviewThreads.nodes) {
    const first = thread.comments.nodes[0];
    if (
      thread.isResolved ||
      !first ||
      first.replyTo ||
      first.author?.__typename !== 'Bot' ||
      first.databaseId === undefined ||
      first.databaseId !== thread.root.nodes[0]?.databaseId ||
      check.known(first.id)
    ) {
      continue;
    }
    // 【補足】parent の 3 状態: undefined=未照会、null=返信ではない（スレッドを開いた依頼）、文字列=返信先 ID。
    // 返信と判明したら replyTo に `#<id>` を入れ、commentEvents() がボットの返信として依頼から外す。
    let parent: string | null | undefined =
      first.id in cache ? cache[first.id] : undefined;
    if (parent === undefined) {
      if (check.strict && Date.now() > deadline) {
        throw new AutofixPrRefusal(
          'partial',
          `asked GitHub about ${asked} bot comments on PR #${target.prNumber} and kept the answers; run snapshot again to go on`,
        );
      }
      if (
        !check.strict &&
        (failed || asked >= MAX_GATE_REPLY_CHECKS || Date.now() > deadline)
      ) {
        first.replyUnknown = true;
        continue;
      }
      asked += 1;
      let answer: string;
      try {
        answer = gh(
          'api',
          `repos/${target.owner}/${target.repo}/pulls/comments/${first.databaseId}`,
          '--jq',
          '.in_reply_to_id',
        ).trim();
      } catch (err) {
        // A missing comment.
        // コメントが見つからない場合。
        if (ghNotFound(err)) {
          first.replyUnknown = true;
          continue;
        }
        if (check.strict) throw err;
        failed = true;
        first.replyUnknown = true;
        continue;
      }
      parent = answer === '' || answer === 'null' ? null : answer;
      keep(first.id, parent);
    }
    if (parent !== null) first.replyTo = { id: `#${parent}` };
  }
}

// 【補足】PR の全データを取得する入口。PR_QUERY で 1 ページ目を取り、続きを
//   1. チェック（statusCheckRollup.contexts、古い順なので after で次ページ）
//   2. チェックスイート（last で取ったので before で前ページ。起動失敗の検出用）
//   3. レビュースレッド（after で次ページ）
// の順にページングし、それぞれ上限ページ数と deadline（ゲートでは時間予算）で打ち切る。
// 時間切れで読み残したものは partial で呼び出し元に知らせる。replyCheck があればボットコメントの返信判定も行う。
// 呼び出し元: runSnapshot()/runGate()、reply.ts の replyLocked()、rerun.ts の rerunLocked() など。
// deadline の既定値 Number.POSITIVE_INFINITY は「時間制限なし」。
export function fetchPrData(
  target: PrTarget,
  replyCheck?: ReplyCheck,
  deadline = Number.POSITIVE_INFINITY,
): {
  pr: PrData;
  viewer: string;
  partial?: 'checks' | 'suites' | 'threads';
} {
  const data = graphql(PR_QUERY, target, []) as {
    data: {
      viewer: { login: string };
      repository: { pullRequest: PrData | null } | null;
    };
  };
  const pr = data.data.repository?.pullRequest;
  if (!pr) {
    throw new Error(
      `PR #${target.prNumber} not found in ${target.owner}/${target.repo}`,
    );
  }
  // A merged or closed PR is a stop, which needs nothing past the first
  // page: on a busy head the paging took most of a gate's time, on every
  // fire after the stop as well.
  // マージ済みまたはクローズ済みの PR では監視を止めるため、最初のページより先を読む必要がない。
  // 活発な先端ではページ取得がゲート時間の大半を占め、停止後も起動のたびに時間を費やしていた。
  if (pr.state !== 'OPEN') return { pr, viewer: data.data.viewer.login };
  const head = pr.commits.nodes[0]?.commit;
  const rollup = head?.statusCheckRollup;
  // Each loop's page count tells a page cap, which every run meets alike,
  // from the time running out.
  // 各ループの読み取りページ数から、毎回同じ条件で達するページ上限と、時間切れによる打ち切りを区別する。
  // 【補足】for の初期化部を空にし、条件部でページング継続条件（次ページあり・カーソルあり・上限未満・期限前）を判定する形。
  // 取得したノードは元の pr オブジェクトの配列に push で直接追記していく（pr をその場で拡張する）。
  let checkPages = 1;
  for (
    ;
    rollup?.contexts.pageInfo.hasNextPage &&
    rollup.contexts.pageInfo.endCursor &&
    checkPages < MAX_CHECK_PAGES &&
    Date.now() < deadline;
    checkPages++
  ) {
    const more = (
      graphql(CHECKS_PAGE_QUERY, target, [
        '-f',
        `after=${rollup.contexts.pageInfo.endCursor}`,
      ]) as {
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: Array<{
                  commit: {
                    oid: string;
                    statusCheckRollup: CheckRollup | null;
                  };
                }>;
              };
            } | null;
          } | null;
        };
      }
    ).data.repository?.pullRequest?.commits.nodes[0]?.commit;
    // The head moved between the two calls: what is left stays `truncated`
    // and the next run reads the new head whole.
    // 二回の呼び出しの間に先端が動いた。
    // 残りを `truncated` としておき、次回に新しい先端を最初から読む。
    if (!more?.statusCheckRollup || more.oid !== head!.oid) break;
    rollup.contexts.nodes.push(...more.statusCheckRollup.contexts.nodes);
    rollup.contexts.pageInfo = more.statusCheckRollup.contexts.pageInfo;
  }
  const suites = head?.checkSuites;
  let suitePages = 1;
  for (
    ;
    suites?.pageInfo?.hasPreviousPage &&
    suites.pageInfo.startCursor &&
    suitePages < MAX_SUITE_PAGES &&
    Date.now() < deadline;
    suitePages++
  ) {
    const more = (
      graphql(SUITES_PAGE_QUERY, target, [
        '-f',
        `before=${suites.pageInfo.startCursor}`,
      ]) as {
        data: {
          repository: {
            pullRequest: {
              commits: {
                nodes: Array<{
                  commit: { oid: string; checkSuites: CheckSuites | null };
                }>;
              };
            } | null;
          } | null;
        };
      }
    ).data.repository?.pullRequest?.commits.nodes[0]?.commit;
    if (!more?.checkSuites || more.oid !== head!.oid) break;
    suites.nodes.unshift(...more.checkSuites.nodes);
    suites.pageInfo = more.checkSuites.pageInfo;
  }
  const threads = pr.reviewThreads;
  let threadPages = 1;
  for (
    ;
    threads.pageInfo.hasNextPage &&
    threads.pageInfo.endCursor &&
    threadPages < MAX_THREAD_PAGES &&
    Date.now() < deadline;
    threadPages++
  ) {
    const more = (
      graphql(THREADS_PAGE_QUERY, target, [
        '-f',
        `after=${threads.pageInfo.endCursor}`,
      ]) as {
        data: {
          repository: {
            pullRequest: { reviewThreads: ReviewThreads } | null;
          } | null;
        };
      }
    ).data.repository?.pullRequest?.reviewThreads;
    if (!more) break;
    threads.nodes.push(...more.nodes);
    threads.pageInfo = more.pageInfo;
  }
  // A merged or closed PR asks nothing more: its `stop` must get through.
  // Pages left because time ran out, not because a page cap was reached:
  // the first read it cut (each is read after the one before).
  // マージ済みまたはクローズ済みの PR で求めるのは `stop` が確実に届くことだけ。
  // ページ上限ではなく時間切れでページが残ったかどうかは、順に読む対象のうち、最初に読み切れなかったものから判断する。
  const late = Date.now() >= deadline;
  const runsLate =
    rollup?.contexts.pageInfo.hasNextPage && checkPages < MAX_CHECK_PAGES;
  const suitesLate =
    suites?.pageInfo?.hasPreviousPage && suitePages < MAX_SUITE_PAGES;
  const threadsLate =
    threads.pageInfo.hasNextPage && threadPages < MAX_THREAD_PAGES;
  const partial = !late
    ? undefined
    : runsLate
      ? 'checks'
      : suitesLate
        ? 'suites'
        : threadsLate
          ? 'threads'
          : undefined;
  if (replyCheck) {
    markOrphanReplies(
      target,
      pr,
      replyCheck,
      Math.min(deadline, Date.now() + GATE_READ_BUDGET_MS),
    );
  }
  return {
    pr,
    viewer: data.data.viewer.login,
    ...(partial ? { partial } : {}),
  };
}

export interface SnapshotArgs {
  pr: number;
  repo?: string;
  host?: string;
  gate?: boolean;
  /** With `--gate`: the session whose scheduled task runs this gate, as
   * `prepare` reported it. */
  // `--gate` の場合は、`prepare` が返した、このゲートを実行する定期タスクのセッション。
  session?: string;
  /** The task, as `schedule` minted it: with `--gate`, the task whose gate
   * this is; without, the task that woke the round. */
  // `schedule` が発行したタスク。
  // `--gate` の場合はゲート自身のタスクで、省略時はラウンドを起動したタスク。
  task?: string;
}

/** Creates or touches `path`; a link is not followed. */
// `path` を新規作成するか更新時刻を変更する。
// リンクはたどらない。
// 【補足】`touch` 相当の処理。flag: 'wx' は「存在しない場合だけ作成」（排他的作成）で、競合時は例外になる。
// ファイルの更新時刻を「最後にチェックした時刻」の印として使う（呼び出し元は runGate()）。
function markChecked(path: string): void {
  try {
    const now = new Date();
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      writeFileSync(path, '', { flag: 'wx' });
    } else if (lstatSync(path).isFile()) {
      utimesSync(path, now, now);
    }
  } catch {
    // A check that ran is not undone by a time that did not move.
    // 時刻が変わらなくても、実施したチェックの結果は有効なまま。
  }
}

/**
 * Why a CLI watch's task no longer drives the watch, or null. Its gate names
 * the session and the task it was made for. A take-over moves the watch to
 * another session; a later `schedule` replaces the task, a copy of it in a
 * second process of the same session included; `cleanup` ends the watch.
 * Such a gate must move no cursor: what it reported would reach a session
 * that no longer acts on it. It wakes that session once per fire instead, and
 * the round deletes the task. A gate with no session — a Managed automation,
 * or a probe run by hand — is no watch's task.
 */
// CLI の監視の定期タスクがすでにその監視を駆動していない理由を返し、問題なければ null を返す。
// ゲートは作成時に指定されたセッションとタスクを示す。
// 監視の引き継ぎでは所有セッションが変わり、後の `schedule` では同じセッションの別プロセスにあるコピーも含めて旧タスクが置き換わる。
// `cleanup` は監視を終了する。
// これらの場合、ゲートはカーソルを動かさない。
// 報告が届くのはすでに対処を行わないセッションだからである。
// 代わりに起動ごとにそのセッションを一度起こし、そのラウンドでタスクを削除する。
// Managed の自動処理や手動プローブなど、セッション指定のないゲートは、どの監視のタスクでもない。
function staleTask(
  state: AutofixPrState | null,
  target: { host: string; owner: string; repo: string },
  session: string,
  task: string | undefined,
): Record<string, string> | null {
  // 【補足】戻り値は stop イベントとして出力されるオブジェクト（type: watch_ended / watched_elsewhere）。
  // runGate() は GitHub を読む前と後の 2 回これを呼び、問い合わせ中の引き継ぎも検出する。
  if (session === '') return null;
  const named = { gateSession: session, ...(task ? { gateTask: task } : {}) };
  // Gone, stopped by a cleanup that kept its worktree, or — for a task made
  // by `schedule` — no task recorded at all.
  // 監視が消失した場合、作業ツリーを残す cleanup で停止した場合、または `schedule` が作ったタスクなのにタスクの記録がまったくない場合。
  if (
    !state ||
    !sameRepository(state, target) ||
    state.ended ||
    (task && !state.watch)
  ) {
    return { type: 'watch_ended', ...named };
  }
  // A task with no id predates task ids: once one is recorded, it is not
  // the one recorded either.
  // ID のないタスクはタスク ID 導入前のもの。
  // ID が記録されるようになれば、そのタスクは記録されたタスクとは一致しない。
  const recorded = state.watch?.task;
  if (
    state.sessionId !== session ||
    (recorded !== undefined && recorded !== task)
  ) {
    return { type: 'watched_elsewhere', session: state.sessionId, ...named };
  }
  return null;
}

// 【補足】`snapshot --gate` の本体。定期タスク（schedule.ts の gate 文字列）から cron 発火ごとに LLM を介さず実行される。
// 処理の流れ:
//   1. 対象リポジトリとホストを決める（--repo / 既存カーソル / 状態ファイル）
//   2. staleTask() で「このタスクがまだ監視の担当か」を確認し、違えば stop を出力して終了
//   3. 修正エージェントが作業中なら何も出力せず終了（変化はカーソルに残り、次のラウンドで報告）
//   4. fetchPrData() を時間予算付きで実行 → buildGateSnapshot() で差分を計算
//   5. もう一度 staleTask() と修正中マーカーを確認 → 放棄された修正があれば報告に加える
//   6. カーソルを保存してから、差分があれば JSON 1 行を出力（出力があるとセッションが起こされる）
// 状態ファイルは読むだけで書かない（書くのはゲートカーソルとチェック時刻ファイルのみ）。
function runGate(args: SnapshotArgs): void {
  const deadline = Date.now() + GATE_READ_BUDGET_MS;
  // A blank --host is refused here: resolved, it would be '', recorded as
  // the cursor's host, and later fires would ask whatever host `gh` defaults to.
  // 空の --host はここで拒否する。
  // 空文字列が解決済みのホストとしてカーソルに記録されると、次回以降は `gh` の既定ホストに問い合わせてしまう。
  setGhHost(args.host);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  const existing = readGateCursor(paths.gatePath);
  const state = readState(paths.statePath);
  let target: { host: string; owner: string; repo: string };
  if (args.repo) {
    if (!isOwnerRepo(args.repo)) {
      throw new TypeError(`--repo must be <owner>/<repo>, got ${args.repo}`);
    }
    const [owner, repo] = args.repo.split('/');
    // Without --host or GH_HOST, the host this PR is already watched on: a
    // gate on an Enterprise host must not fall back to github.com.
    // --host も GH_HOST もない場合、この PR をすでに監視しているホストを使う。
    // Enterprise ホストのゲートが github.com にフォールバックしないようにする。
    const recorded = [existing, state].find(
      (known) =>
        known &&
        normalizeSegment(known.owner) === normalizeSegment(owner) &&
        normalizeSegment(known.repo) === normalizeSegment(repo),
    );
    const host = resolveGhHost(args.host) ?? recorded?.host ?? 'github.com';
    target = { host, owner, repo };
  } else {
    const known = existing ?? state;
    if (!known) {
      throw new Error(
        `PR #${args.pr} has no gate cursor and is not prepared here; pass --repo <owner>/<repo> on the first run.`,
      );
    }
    target = { host: known.host, owner: known.owner, repo: known.repo };
  }
  if (existing && !sameRepository(existing, target)) {
    // The cursor is keyed by PR number alone, and one clone can reach
    // several repositories with a PR of that number.
    // カーソルのキーは PR 番号だけだが、一つのクローンで同じ番号の PR がある複数のリポジトリにアクセスできる。
    const watched = `${existing.host}/${existing.owner}/${existing.repo}`;
    const wanted = `${target.host}/${target.owner}/${target.repo}`;
    throw new Error(
      `PR #${args.pr} here is a gate on ${watched}, not ${wanted}; pass --host if the host differs, or remove ${paths.gatePath} to watch the other one.`,
    );
  }
  // A watch prepared for this PR already knows its own pushes and the
  // comments it handled; a state file for another repository's PR of the
  // same number says nothing about this one.
  // この PR 用に準備した監視は、自身のプッシュと対処したコメントを把握している。
  // 他のリポジトリの同じ番号の PR に対応する状態ファイルは、この PR の情報として使えない。
  const watch: GateWatch =
    state && sameRepository(state, target)
      ? {
          knownHeads: [state.lastKnownHeadSha, ...state.pushedShas],
          seenCommentIds: [
            ...state.handledCommentIds,
            ...state.postedCommentIds,
          ],
          handledChecks: state.handledChecks ?? [],
          handledConflictSha: state.handledConflictSha ?? null,
          deferredRuns: state.deferredRuns ?? [],
          rerunChecks: state.rerunChecks ?? [],
          heldChecks: state.heldChecks ?? [],
        }
      : { knownHeads: [], seenCommentIds: [] };

  // After a take-over, the session the watch was taken from fires its task
  // until one of its rounds runs. Its gate must not move the cursor the new
  // owner's gate reads, or what it reported would reach a session that no
  // longer acts on it: it wakes that session, whose round then stops. The
  // task names its session: the environment cannot, as a Managed
  // automation runs its gate as a session of its own.
  // 引き継ぎ後も、旧所有セッションは自分のラウンドが実行されるまでタスクを起動する。
  // そのゲートが新しい所有者の参照するカーソルを進めると、もう対処しない旧セッションに報告が届くので、カーソルを進めず旧セッションを起こして、そのラウンドで終了させる。
  // セッションはタスクに明記する。
  // Managed の自動処理は専用セッションでゲートを実行するため、環境からは特定できない。
  const session = args.session ?? '';
  if (args.task !== undefined && session === '') {
    throw new TypeError('--task names a task of a watch; pass its --session');
  }
  const stale = staleTask(state, target, session, args.task);
  if (stale) {
    writeStdoutLine(JSON.stringify({ action: 'stop', events: [stale] }));
    return;
  }
  // A fix agent working in the worktree: nothing reaches a round until its
  // attempt ends, so a fire costs no turn, and the cursor keeps what changed
  // meanwhile for the round after it (Section 6.14).
  // 修正エージェントが作業ツリーで動いている間は、その試行の終了までラウンドに何も渡さない。
  // ゲートが起動してもターンを使わず、その間の変化は次のラウンドのためカーソルに残る（第6.14節）。
  const ownFix = state !== null && sameRepository(state, target);
  if (ownFix && fixInFlight(paths)) {
    // The watch is running: `status` must not read it as left behind.
    // 監視は実行中。
    // `status` に放置された監視と判定されないようにする。
    if (session !== '') markChecked(paths.checkedPath);
    return;
  }

  setGhHost(target.host);
  ensureAuthenticated();
  const reportedBefore = new Set([
    ...(existing?.reportedCommentIds ?? []),
    ...watch.seenCommentIds,
  ]);
  // The gate goes on without an answer: the comment is asked about again
  // at the next fire.
  // ゲートは回答がなくても処理を続け、そのコメントは次回起動時に再照会する。
  const { pr, viewer, partial } = fetchPrData(
    { ...target, prNumber: args.pr },
    {
      known: (id) => reportedBefore.has(id),
      strict: false,
      cachePath: paths.repliesPath,
    },
    deadline,
  );
  // When this run finished reading the PR: a round's snapshot that began
  // to read later saw everything it may report.
  // 今回の実行が PR を読み終えた時刻。
  // それより後に読み始めたラウンドのスナップショットは、この実行が報告し得るものをすべて確認している。
  // 【補足】カーソルが無い初回は `existing ?? {...}` で初期値を作る（`??` は左辺が null/undefined のときだけ右辺を使う）。
  // viewer と prAuthor は毎回最新の値で上書きする。
  const readAt = Date.now();
  const cursor: AutofixPrGateCursor = {
    ...(existing ?? {
      version: 1,
      ...target,
      prNumber: args.pr,
      headSha: null,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: null,
      reportedTruncated: [],
    }),
    viewer,
    prAuthor: pr.author?.login ?? existing?.prAuthor ?? '',
  };
  const result = buildGateSnapshot(pr, cursor, {
    ...watch,
    ...(partial ? { partial } : {}),
  });
  // A take-over while GitHub was asked: what this gate saw is the new
  // owner's to report.
  // GitHub への問い合わせ中に所有者が変わった。
  // このゲートが見た内容は新しい所有者が報告する。
  const restale = staleTask(
    readState(paths.statePath),
    target,
    session,
    args.task,
  );
  if (restale) {
    writeStdoutLine(JSON.stringify({ action: 'stop', events: [restale] }));
    return;
  }
  // An attempt opened while GitHub was asked. Read once: a marker written
  // between two reads would be reported as one its session left behind.
  // GitHub への問い合わせ中に試行が開始された。
  // 二回の読み取りの間に書かれたマーカーをセッションが残したものと誤認しないよう、一回だけ読み取る。
  const marker = ownFix ? readFixMarker(paths) : null;
  if (freshAttempt(marker)) {
    if (session !== '') markChecked(paths.checkedPath);
    return;
  }
  // Only the watch's own gate spends the one report of an abandoned
  // attempt: a probe run by hand, or a Managed automation's, wakes no round.
  // 放棄された試行を一度報告する権利を使うのは監視自身のゲートだけ。
  // 手動のプローブや Managed の自動処理ではラウンドを起こさない。
  const reported = withAbandonedFix(result, session !== '' ? marker : null, {
    headSha: pr.headRefOid,
    isDraft: pr.isDraft,
    url: pr.url,
  });
  const { snapshot } = reported;
  // A run that reports wakes a round: when it finished reading the PR says
  // whether a round's snapshot saw what it reported (`fix-start`). A quiet
  // run, which may still move the cursor, wakes none.
  // 報告のあった実行はラウンドを起こす。
  // PR を読み終えた時刻で、その報告内容をラウンドのスナップショットが確認済みか分かる（`fix-start`）。
  // 出力のない実行はカーソルを動かす場合でもラウンドを起こさない。
  const next = snapshot
    ? { ...reported.cursor, reportedAt: new Date(readAt).toISOString() }
    : reported.cursor;
  // The cursor lands before the output: a probe that prints and then dies
  // would otherwise report the same transitions on the next fire.
  // 出力する前にカーソルを保存する。
  // 出力後にプローブが停止しても、次回に同じ状態変化を報告し直さないようにする。
  if (JSON.stringify(next) !== JSON.stringify(existing)) {
    mkdirSync(dirname(paths.gatePath), { recursive: true });
    writeGateCursor(paths.gatePath, next);
  }
  // `status` reads when the watch's own task last checked the PR from this
  // file, which `cleanup` removes with the watch; a gate with no session is
  // no watch's, and shares only the cursor.
  // `status` は監視自身のタスクが最後に PR を確認した時刻をこのファイルから読む。
  // `cleanup` は監視とともにファイルを削除する。
  // セッション指定のないゲートはいずれの監視のものでもなく、カーソルだけを共有する。
  if (session !== '') markChecked(paths.checkedPath);
  if (snapshot) writeStdoutLine(JSON.stringify(snapshot));
}

/**
 * The gate's output with a marker its session left behind reported, once:
 * the events that woke the abandoned attempt's round were reported then,
 * and only a round that runs now handles them again. (A fresh marker never
 * gets here.)
 */
// セッションがマーカーを残して終わった場合、それを一度だけゲート出力に含める。
// 放棄された試行のラウンドを起こしたイベントは当時すでに報告済みであり、改めて対処するには今ラウンドを動かす必要がある。
// 新しいマーカーはここには来ない。
export function withAbandonedFix(
  result: { snapshot: Snapshot | null; cursor: AutofixPrGateCursor },
  marker: ReturnType<typeof readFixMarker>,
  base: Pick<Snapshot, 'headSha' | 'isDraft' | 'url'> | null = null,
): { snapshot: Snapshot | null; cursor: AutofixPrGateCursor } {
  // 【補足】ReturnType<typeof readFixMarker> は「readFixMarker 関数（fix.ts）の戻り値の型」を取り出す書き方で、
  // 型を別途 export しなくても再利用できる。カーソルの reportedAbandonedFix に試行キーを記録し、同じ放棄を二度報告しない。
  // 既存の出力が wait なら fix に格上げし、出力が無ければ abandoned_fix だけのスナップショットを新たに作る。
  if (!marker) return result;
  const key = marker.attempt?.attempt ?? `unreadable@${marker.mtimeMs}`;
  if (result.cursor.reportedAbandonedFix === key) return result;
  const cursor = { ...result.cursor, reportedAbandonedFix: key };
  const event: SnapshotEvent = {
    type: 'abandoned_fix',
    startedAt: marker.attempt?.startedAt ?? null,
  };
  const { snapshot } = result;
  if (snapshot) {
    return {
      snapshot: {
        ...snapshot,
        action: snapshot.action === 'wait' ? 'fix' : snapshot.action,
        events: [...snapshot.events, event],
      },
      cursor,
    };
  }
  return {
    snapshot: {
      headSha: base?.headSha ?? cursor.headSha ?? '',
      isDraft: base?.isDraft ?? false,
      url: base?.url ?? '',
      action: 'fix',
      events: [event],
      truncated: [],
    },
    cursor,
  };
}

// 【補足】snapshot サブコマンドの本体。--gate なら runGate() に任せ、それ以外は準備済みモード:
//   1. 状態ファイルを読み、監視中・修正中でないことを確認
//   2. fetchPrData() で PR を取得（ボットコメントの返信判定は strict）
//   3. API と既知の head が違えば git でリモートブランチの実際の head を読む（遅延か外部プッシュかの判別用）
//   4. trackFailingChecks() で修正プッシュ予算を更新（変化がある場合だけロックを取って状態に保存）
//   5. buildSnapshot() でイベント化し、必要ならベースとの比較（baseBehind）を付ける
//   6. 全文をスナップショットファイルに保存し、標準出力には要約（action などのイベント以外の項目、イベント数・種類、ファイルパス、roundId）だけを出す
export function runSnapshot(args: SnapshotArgs): void {
  if (args.gate) {
    runGate(args);
    return;
  }
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  const state = requireState(paths.statePath, args.pr);
  assertWatching(state, args.task);
  // The snapshot file is the one the agent working now reads.
  // このスナップショットファイルを、現在作業しているエージェントが読む。
  assertNoFixInFlight(paths, args.pr);
  setGhHost(state.host);
  ensureAuthenticated();
  // When this snapshot began to read the PR: the gate's runs that read it
  // later may have reported what it does not hold (`fix-start`).
  // スナップショットが PR を読み始めた時刻。
  // それ以降に読んだゲートが、このスナップショットにない項目を報告している場合がある（`fix-start`）。
  const readAt = new Date().toISOString();
  const { pr } = fetchPrData(state, roundReplyCheck(state));
  // Asked only when the API disagrees with the watch: whether the branch
  // moved, or the API has yet to see the head `sync` or `push` recorded.
  // API と監視の示す先端が一致しない場合だけ問い合わせる。
  // ブランチが動いたのか、`sync` または `push` が記録した先端がまだ API に反映されていないのかを区別する。
  let branchHead: string | null | undefined;
  if (pr.state === 'OPEN' && pr.headRefOid !== state.lastKnownHeadSha) {
    branchHead = remoteRef(state.pushTarget, `refs/heads/${state.headRefName}`);
  }
  // What this read says of each check counts toward its fix budget before
  // the round sees it — a read of the head the watch knows only: any other
  // is the API lagging behind the branch, or a push the round syncs to and
  // reads again.
  // ラウンドに結果を渡す前に、今回確認した各チェックを修正プッシュの回数に反映する。
  // 対象は監視が知っている先端を読んだ場合だけ。
  // 他の先端なら API が遅れているか、ラウンドがこれから同期して再度読み取る外部のプッシュである。
  const known = (watch: AutofixPrState) =>
    pr.headRefOid === watch.lastKnownHeadSha;
  const unchanged = (watch: AutofixPrState, next: FailingCheck[]) =>
    JSON.stringify(next) === JSON.stringify(watch.failingChecks ?? []);
  // Asked only for a recorded check failing on a later push, at most
  // MAX_CHECK_LOOKUPS commits a read, each once.
  // 記録済みのチェックが後続のプッシュで失敗したときだけ、一回の読み取りで最大 MAX_CHECK_LOOKUPS 件のコミットをそれぞれ一度ずつ調べる。
  const looked = new Map<string, CheckResults | null>();
  // The re-runs the watch started, as `trackFailingChecks` asks about.
  // `trackFailingChecks` が問い合わせる、監視が開始した再実行。
  const reruns = rerunFrom(state.rerunChecks ?? []);
  // 【補足】resultsOn はメモ化（memoization）付きの問い合わせ関数。同じ SHA は 1 回しか GitHub に聞かず、
  // 問い合わせは MAX_CHECK_LOOKUPS 件まで（超えた分は null=不明）。floors はその SHA での再実行の基準実行 ID。
  const resultsOn = (sha: string) => {
    if (!looked.has(sha)) {
      const floors = new Map(
        [...reruns]
          .filter(([key]) => key.endsWith(`@${sha}`))
          .map(([key, run]) => [key.slice(0, -sha.length - 1), run]),
      );
      looked.set(
        sha,
        looked.size < MAX_CHECK_LOOKUPS
          ? commitCheckResults(state, sha, floors)
          : null,
      );
    }
    return looked.get(sha) ?? null;
  };
  // Most reads change no record (a merged PR, a head read before, a green
  // one): those leave the lock to the other helpers, as before.
  // マージ済みの PR、すでに読んだ先端、すべて成功した先端など、大半の読み取りは記録を変えない。
  // そうした場合は従来どおり他のヘルパーのためにロックを取得しない。
  // 【補足】ロックの外で一度計算し、変化があるときだけロックを取って状態ファイルを読み直し、再計算してから書く
  // （ダブルチェック）。ロック待ちの間に他のヘルパーが状態を更新していても、その最新状態を基に記録できる。
  const current =
    !known(state) || unchanged(state, trackFailingChecks(pr, state, resultsOn))
      ? state
      : withWatchLock(paths, args.pr, () => {
          const fresh = requireState(paths.statePath, args.pr);
          if (!known(fresh)) return fresh;
          const failingChecks = trackFailingChecks(pr, fresh, resultsOn);
          if (unchanged(fresh, failingChecks)) return fresh;
          const next = { ...fresh, failingChecks };
          writeState(paths.statePath, next);
          return next;
        });
  // The comments' bodies run past what a line of tool output shows on a PR
  // with any history: the snapshot goes to a file the round reads, and the
  // line says what to do and where it is.
  // 履歴のある PR では、コメント本文がツール出力の一行に収まらない。
  // スナップショットはラウンドが読むファイルに保存し、出力行には次の操作と保存先を示す。
  const built = buildSnapshot(pr, current, branchHead);
  // A failed check on a branch behind its base may be the base's fault:
  // one lazy compare tells the brief to merge the base first. A workflow
  // that never started has no log to blame on the base, a check left for a
  // person is not fixed this round, and a lagging snapshot carries no
  // checks at all.
  // ベースより遅れたブランチでのチェック失敗は、ベース側が原因の場合がある。
  // このときだけ一度比較し、必要なら先にベースをマージするよう指示する。
  // 開始できなかったワークフローにはベースに起因する失敗を示すログがなく、人に任せたチェックは今回の修正対象外。
  // API の反映待ちのスナップショットにはチェック自体がない。
  const staleBase =
    built.action === 'fix' &&
    built.events.some(
      (event) =>
        event.type === 'ci_failed' && !event.startupFailure && !event.exhausted,
    ) &&
    baseIsBehind(current, pr.headRefOid);
  const snapshot: Snapshot = staleBase ? { ...built, baseBehind: true } : built;
  // A body is written as its lines, and a long line folded: `read_file`
  // pages a file by lines and cuts what one read returns at 25,000
  // characters, and GitHub takes bodies of 65,536.
  // With the task whose round took it: only that round's fix may run in
  // the background (`fix-start`).
  // 本文は行単位で保存し、長すぎる行を折り返す。
  // `read_file` は行単位で読み、一回に返せるのは25,000文字までだが、GitHub の本文は65,536文字まで受け付ける。
  // このスナップショットを取ったラウンドのタスクも保存する。
  // バックグラウンドで実行できるのはそのラウンドの修正だけ（`fix-start`）。
  // 【補足】roundId はこの周期を識別する UUID。push.ts が lastPush.snapshotRoundId として記録し、
  // reply.ts がスレッド解決時に「この周期のプッシュか」を照合する。
  // JSON.stringify の第 2 引数は replacer で、キーが body の文字列値だけを bodyLines() で行配列に変換する。
  // atomicWriteFileSync は一時ファイルに書いてから置き換えるため、読み手が書きかけのファイルを見ることがない。
  const roundId = randomUUID();
  atomicWriteFileSync(
    paths.snapshotPath,
    `${JSON.stringify(
      {
        ...snapshot,
        roundId,
        readAt,
        ...(args.task === undefined ? {} : { task: args.task }),
      },
      (key, value: unknown) =>
        key === 'body' && typeof value === 'string' ? bodyLines(value) : value,
      2,
    )}\n`,
    NO_FOLLOW,
  );
  const { events, ...rest } = snapshot;
  writeStdoutLine(
    JSON.stringify({
      ...rest,
      events: events.length,
      eventTypes: [...new Set(events.map((event) => event.type))],
      snapshot: paths.snapshotPath,
      roundId,
    }),
  );
}

/** The longest line a body keeps in the snapshot file; longer ones fold. */
// スナップショットファイルに一行として保持する本文の長さの上限。
// これを超える行は折り返す。
const BODY_LINE_MAX = 2_000;

/**
 * A body as the snapshot file holds it: its lines, and a line too long for
 * one entry as the array of its pieces — joined without a break, and never
 * cut inside a character.
 */
// スナップショットファイルでは本文を行単位で保持し、一項目に収まらない行は断片の配列にする。
// 改行を挟まずに結合すれば元の行に戻り、文字の途中では分けない。
// 【補足】`[...line]` は文字列をコードポイント単位の配列に分解する（サロゲートペアの絵文字などを 1 文字として扱う）。
// line.length は UTF-16 のコード単位数なので、それで分割すると文字の途中で切れることがある。
export function bodyLines(body: string): Array<string | string[]> {
  return body.split('\n').map((line) => {
    if (line.length <= BODY_LINE_MAX) return line;
    const characters = [...line];
    const pieces: string[] = [];
    for (let at = 0; at < characters.length; at += BODY_LINE_MAX) {
      pieces.push(characters.slice(at, at + BODY_LINE_MAX).join(''));
    }
    return pieces;
  });
}

/** How a round has bot comments checked: strictly, past what it handled. */
// ラウンドでは、対処済みのもの以外のボットコメントが返信かどうかを厳密に確かめる。
export function roundReplyCheck(
  state: AutofixPrState,
  strict = true,
): ReplyCheck {
  const seen = new Set([...state.handledCommentIds, ...state.postedCommentIds]);
  return {
    known: (id) => seen.has(id),
    strict,
    cachePath: autofixPrPaths(resolveWatchRoot(state.prNumber), state.prNumber)
      .repliesPath,
  };
}

// 【補足】yargs のコマンド定義。packages/cli/src/commands/autofix-pr.ts で withRefusals() に包まれて登録される。
// `argv['repo'] as string | undefined` は yargs の argv が緩い型のため、型アサーションで明示している。
export const snapshotCommand: CommandModule = {
  command: 'snapshot <pr>',
  describe:
    'Read a PR and print what changed since the last check, plus the next action (stop, resync, fix or wait); with --gate, print only new transitions and nothing when quiet',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('repo', {
        type: 'string',
        describe:
          '<owner>/<repo> of the PR. With --gate it is needed on the first run unless the PR was prepared here.',
      })
      .option('host', {
        type: 'string',
        describe:
          'GitHub host (default: GH_HOST, else with --gate the host the PR is already watched on, else github.com)',
      })
      .option('gate', {
        type: 'boolean',
        default: false,
        describe:
          'Probe mode for a scheduled task gate: no worktree, a cursor in .qwen/tmp, only transitions since the last run on stdout and nothing when there are none',
      })
      .option('session', {
        type: 'string',
        describe:
          "With --gate: the session whose scheduled task runs the gate (prepare's sessionId); a watch another session took over answers stop",
      })
      .option('task', {
        type: 'string',
        describe:
          "The scheduled task's id (schedule's task): with --gate, a watch another task drives answers stop; without, a round woken by another task is refused",
      }),
  handler: (argv) => {
    runSnapshot({
      pr: Number(argv['pr']),
      repo: argv['repo'] as string | undefined,
      host: argv['host'] as string | undefined,
      gate: Boolean(argv['gate']),
      session: argv['session'] as string | undefined,
      task: argv['task'] as string | undefined,
    });
  },
};
