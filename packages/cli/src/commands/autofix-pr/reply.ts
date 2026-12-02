/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr reply`: post the replies of one round and record what the
// round handled. The plan comes from the skill; this helper decides what may
// be posted. Every reply goes to a thread the PR has right now with a new
// comment from a trusted author, every body ends with the marker that keeps
// the tool from answering itself, and each posted id is recorded the moment
// it exists, so a retry after a failure never posts the same reply twice.
// qwen autofix-pr reply は1周期分の返信を投稿し、対応内容を記録する。
// 計画はスキルが作るが、投稿可能かはこのヘルパーが判定する。
// 対象は PR に今も存在し、信頼された作成者から新しいコメントがあるスレッドだけ。
// 自己返信を防ぐマーカーを本文末尾に付け、投稿 ID が分かった時点で記録するので、失敗後の再試行でも同じ返信を二重投稿しない。

// 【補足】このファイルの役割: 1 周期（round）の最後に /autofix-pr スキルから
// `qwen autofix-pr reply <pr> <plan.json>` として呼ばれ、LLM が書いた「返信計画（ReplyPlan）」を検証して
// GitHub に投稿し、何を対応済みにしたかを状態ファイル（state.ts の AutofixPrState）に記録する。
// LLM は文面と対応関係を決めるだけで、「本当に投稿してよいか（信頼された作成者の新しいコメントか、
// 現在の head の失敗か）」の判定はすべてここで決定的に行う。
// 主な関連: snapshot.ts（buildSnapshot/fetchPrData で PR の現状を取得）、fix.ts（周期のスナップショットの場所）、
// push.ts（lastPush.snapshotRoundId を記録し、スレッド解決の可否判定に使われる）。
// 冪等性（idempotency）の工夫: POST 前に pendingPosts へ投稿予定（本文ハッシュ）を書き、応答が失われても
// 次回の実行が PR 上の自分の返信を本文ハッシュで見つけて「採用（adopt）」する。

import type { CommandModule } from 'yargs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  ensureAuthenticated,
  gh,
  ghWithInput,
  isTransientGhError,
  setGhHost,
} from '../review/lib/gh.js';
import {
  buildSnapshot,
  fetchPrData,
  heldKeys,
  roundReplyCheck,
  isOwnReply,
  type CommentNode,
  type PrData,
  type Snapshot,
} from './snapshot.js';
import {
  MAX_NEEDS_HUMAN,
  REPLY_MARKER,
  assertWatching,
  isRegularFile,
  TASK_OPTION,
  taskArg,
  autofixPrPaths,
  resolveWatchRoot,
  requireState,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
  type AutofixPrState,
  type PendingPost,
} from './state.js';
import { assertNoFixInFlight, roundSnapshotPath } from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

/** GitHub refuses a comment body longer than this. */
// これを超える長さのコメント本文は GitHub が拒否する。
const MAX_BODY_CHARS = 65_536;

/** Longest `needsHuman` line kept; a longer one is cut. */
// 保存する needsHuman の1行の最大長。
// 長すぎれば切り詰める。
const MAX_NEEDS_HUMAN_CHARS = 300;

// 【補足】ReplyPlan は LLM（スキル）が JSON ファイルとして書き出す計画の型。
// handled などに入る ID はスナップショットが示すコメント ID（GraphQL の node ID 文字列）、
// replyTo はスレッド先頭コメントの数値 ID（REST API の databaseId）。すべて省略可能（`?`）で、
// parsePlan() が欠けた項目を空配列などで埋めた Required<ReplyPlan> に変換する。
export interface ReplyPlan {
  /** Replies to review threads, by the thread's first comment. Set
   * `resolve: true` only when the round verified and pushed a fix for that
   * thread; the helper resolves it fail-closed unless `--no-resolve` or
   * `--no-post`. */
  // 返信先のレビュースレッドを先頭コメントで識別する。
  // resolve: true を付けるのは、その周期でスレッドに対応する修正を検証してプッシュした場合だけ。
  // ヘルパーは条件をすべて確認できる場合に限り解決し、--no-resolve または --no-post なら解決しない。
  replies?: Array<{
    replyTo: number;
    body: string;
    handled: string[];
    resolve?: boolean;
  }>;
  /** The round's PR comment: what the push addressed and how it was
   * verified, or — with nothing pushed — what blocks it and needs a person. */
  // その周期が PR に投稿するコメント。
  // プッシュで対処した内容と検証方法、あるいは何もプッシュしなかった場合は作業を妨げる点と人の判断が必要なことを示す。
  summary?: { body: string; handled?: string[] } | null;
  /** Comments handled without a reply of their own. */
  // 個別に返信せず対応済みとするコメント。
  handled?: string[];
  /** Failed check attempts handled without a push (their snapshot `key`). */
  // プッシュせずに対応した失敗チェックの試行。
  // スナップショットの key で指定する。
  handledChecks?: string[];
  /** The head's merge conflict was left for a human. */
  // 先端のマージ競合を人の判断に委ねたことを示す。
  handledConflict?: boolean;
  /** One line per item the round left for a person, for `status`. */
  // status 用に、人の対応待ちになった項目を1件ずつ1行にする。
  needsHuman?: string[];
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが実体は単なる文字列で、出力 JSON にそのまま載る。
// スレッドを解決しなかった理由を表す（replyLocked() 末尾の fail-closed 判定で使用）。
export type ResolveSkipReason =
  | 'no_post'
  | 'disabled'
  | 'not_pushed'
  | 'recheck_failed'
  | 'pr_not_open'
  | 'head_mismatch'
  | 'thread_not_found'
  | 'already_resolved'
  | 'incomplete_history'
  | 'not_replied'
  | 'new_comment_in_thread'
  | 'graphql_error'
  | 'not_resolved'
  | 'request_failed';

export interface ReplyOutcome {
  posted: Array<{ kind: 'thread' | 'summary'; id: string; url: string }>;
  /** Replies already posted by an earlier run of the same plan. */
  // 同じ計画を以前に実行した際に投稿済みの返信。
  skipped: number;
  /** The summary was posted already (its comments are handled, or it
   * reported this head's push). */
  // 要約がすでに投稿済みであること。
  // 対象コメントが対応済みか、この先端のプッシュについて報告済みの場合。
  summarySkipped: boolean;
  handledCommentIds: number;
  handledChecks: number;
  /** Keys of an earlier head, which the round pushed past: not recorded. */
  // 周期の途中でプッシュして通過した、以前の先端のキー。
  // 記録しない。
  ignoredChecks: number;
  /** Replies found already on the PR (a POST whose answer was lost) and
   * recorded instead of posted again. */
  // 応答を失った POST の返信を PR 上で見つけた場合、再投稿せず記録する。
  adopted: number;
  /** Review threads resolved on GitHub by this run (their GraphQL ids). */
  // 今回 GitHub 上で解決したレビュースレッドの GraphQL ID。
  resolvedThreads: string[];
  /** Threads marked `resolve: true` that were left open (fail-closed). */
  // resolve: true の指定があったが、確認条件を満たさず未解決にしたスレッド。
  resolveSkipped: Array<{ replyTo: number; reason: ResolveSkipReason }>;
}

// 【補足】計画 JSON の値は unknown 型（何が入っているか不明）として受け取り、実行時に形を検査してから
// string[] として扱う。TypeScript の型は実行時には消えるため、外部入力はこうした手動検査が必要。
// 不正なら TypeError を投げ、readPlan() が plan_invalid の拒否に変換する。
function stringList(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && item !== '')
  ) {
    throw new TypeError(`${what} must be an array of non-empty strings`);
  }
  return value as string[];
}

function bodyOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${what} must be a non-empty string`);
  }
  // A body that already carries the marker at its end keeps one copy.
  // マーカーがすでに末尾にあれば、その1つだけを残す。
  // 【補足】REPLY_MARKER は state.ts の HTML コメント `<!-- qwen-autofix-pr:v1 -->`。
  // GitHub 上では見えず、snapshot.ts の isOwnReply() がこれで自分の返信を見分け、自分自身に返信しないようにする。
  const trimmed = value.trimEnd();
  const text = trimmed.endsWith(REPLY_MARKER)
    ? trimmed
    : `${trimmed}\n\n${REPLY_MARKER}`;
  if (text.length > MAX_BODY_CHARS) {
    throw new TypeError(
      `${what} is ${text.length} characters with the marker; GitHub takes at most ${MAX_BODY_CHARS}`,
    );
  }
  return text;
}

/** Parses and shape-checks a plan file; throws on anything malformed. */
// 計画ファイルを解析し形式を検証する。
// 不正な内容があれば例外を出す。
export function parsePlan(raw: unknown): Required<ReplyPlan> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('the reply plan must be a JSON object');
  }
  // 【補足】未知のフィールドがあればエラーにする。LLM の書き間違い（例: handledCheck）を黙って無視すると、
  // 対応したつもりの項目が記録されずに残るため。
  const plan = raw as Record<string, unknown>;
  const known = new Set([
    'replies',
    'summary',
    'handled',
    'handledChecks',
    'handledConflict',
    'needsHuman',
  ]);
  const unknown = Object.keys(plan).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new TypeError(`unknown reply plan field(s): ${unknown.join(', ')}`);
  }
  if (plan['replies'] !== undefined && !Array.isArray(plan['replies'])) {
    throw new TypeError('replies must be an array');
  }
  const knownReplyKeys = new Set(['replyTo', 'body', 'handled', 'resolve']);
  const replies = ((plan['replies'] as unknown[] | undefined) ?? []).map(
    (entry, index) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new TypeError(`replies[${index}] must be a JSON object`);
      }
      const reply = entry as Record<string, unknown>;
      const unknownReplyKeys = Object.keys(reply).filter(
        (key) => !knownReplyKeys.has(key),
      );
      if (unknownReplyKeys.length > 0) {
        throw new TypeError(
          `unknown field(s) in replies[${index}]: ${unknownReplyKeys.join(', ')}`,
        );
      }
      const replyTo = reply['replyTo'];
      if (!Number.isSafeInteger(replyTo) || (replyTo as number) < 1) {
        throw new TypeError(
          `replies[${index}].replyTo must be a positive integer (the thread's \`replyTo\` from snapshot)`,
        );
      }
      const handled = stringList(reply['handled'], `replies[${index}].handled`);
      if (handled.length === 0) {
        throw new TypeError(
          `replies[${index}].handled must name the thread comments the reply answers`,
        );
      }
      const resolve = reply['resolve'];
      if (resolve !== undefined && typeof resolve !== 'boolean') {
        throw new TypeError(`replies[${index}].resolve must be a boolean`);
      }
      return {
        replyTo: replyTo as number,
        body: bodyOf(reply['body'], `replies[${index}].body`),
        handled,
        ...(resolve === true ? { resolve: true } : {}),
      };
    },
  );
  const summaryRaw = plan['summary'];
  let summary: Required<ReplyPlan>['summary'] = null;
  if (summaryRaw !== undefined && summaryRaw !== null) {
    if (typeof summaryRaw !== 'object' || Array.isArray(summaryRaw)) {
      throw new TypeError('summary must be an object or null');
    }
    const s = summaryRaw as Record<string, unknown>;
    summary = {
      body: bodyOf(s['body'], 'summary.body'),
      handled: stringList(s['handled'], 'summary.handled'),
    };
  }
  const conflict = plan['handledConflict'];
  if (conflict !== undefined && typeof conflict !== 'boolean') {
    throw new TypeError('handledConflict must be a boolean');
  }
  const handled = stringList(plan['handled'], 'handled');
  // One reply per thread and one answer per comment: a plan that names
  // either twice would post the same reply twice.
  // スレッドごとに返信は1つ、コメントへの回答も1回だけ。
  // 同じものを二重指定した計画では同じ返信が2度投稿されるため、これを許さない。
  const threads = new Set<number>();
  for (const reply of replies) {
    if (threads.has(reply.replyTo)) {
      throw new TypeError(`thread ${reply.replyTo} has more than one reply`);
    }
    threads.add(reply.replyTo);
  }
  const ids = [
    ...replies.flatMap((reply) => reply.handled),
    ...(summary?.handled ?? []),
    ...handled,
  ];
  const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (twice.length > 0) {
    throw new TypeError(
      `comment(s) handled more than once in the plan: ${[...new Set(twice)].join(', ')}`,
    );
  }
  return {
    replies,
    summary,
    handled,
    handledChecks: stringList(plan['handledChecks'], 'handledChecks'),
    handledConflict: conflict === true,
    // Shown in a list, one line each.
    // 一覧に1件ずつ1行で表示する。
    needsHuman: stringList(plan['needsHuman'], 'needsHuman').map((text) => {
      // By code point, so a cut never splits a surrogate pair.
      // サロゲートペアを途中で分割しないよう、コードポイント単位で切る。
      const line = [
        ...text
          .replace(/\p{Cf}/gu, '')
          .replace(/[\s\p{Cc}]+/gu, ' ')
          .trim(),
      ];
      return line.length > MAX_NEEDS_HUMAN_CHARS
        ? `${line.slice(0, MAX_NEEDS_HUMAN_CHARS - 1).join('')}…`
        : line.join('');
    }),
  };
}

/** The head SHA a check attempt key names (`<check>@<head>@<attempt>`). */
// チェック試行のキー（<check>@<head>@<attempt>）が指す先端の SHA。
// 【補足】正規表現で末尾の「@<40〜64 桁の 16 進 SHA>@<試行>」を探し、SHA 部分を返す（SHA-1 は 40 桁、SHA-256 は 64 桁）。
// `?.[1] ?? null` は「一致しなければ null」の簡潔な書き方（オプショナルチェーンと null 合体演算子）。
function keyHead(key: string): string | null {
  return /@([0-9a-f]{40,64})@[^@]*$/.exec(key)?.[1] ?? null;
}

/**
 * The round's prepared snapshot: its failure keys (the head can move on from
 * one while the round runs — a re-run, a run a review starts — and the round's
 * answer to it still stands) and the `headSha` the round started from (so
 * thread resolution can prove this round actually pushed a new head after
 * reading the thread).
 */
// この周期で準備したスナップショット。
// 記録するのは、失敗したチェックのキーと開始時の headSha。
// 再実行やレビューをきっかけとした新しい実行で、周期の途中に失敗表示が変わっても、この周期の回答は有効。
// スレッドを解決するときは headSha から、スレッドを読んだ後に本周期が実際に新しい先端をプッシュしたと確認できる。
function roundSnapshot(path: string): {
  checks: Set<string>;
  headSha: string | null;
  roundId: string | null;
} {
  // A FIFO in its place would block, the lock held.
  // その位置に FIFO があると、ロックを持ったまま読み取りが停止する。
  if (!isRegularFile(path)) {
    return { checks: new Set(), headSha: null, roundId: null };
  }
  // 【補足】スナップショットファイルは snapshot.ts の runSnapshot() が書き出し（roundId は randomUUID()）、
  // fix.ts の roundSnapshotPath() がその場所を返す。壊れていても例外にせず「情報なし」として扱う。
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { checks: new Set(), headSha: null, roundId: null };
  }
  const obj = parsed as {
    events?: unknown;
    headSha?: unknown;
    roundId?: unknown;
  } | null;
  const headSha =
    typeof obj?.headSha === 'string' && obj.headSha !== '' ? obj.headSha : null;
  const roundId =
    typeof obj?.roundId === 'string' && obj.roundId !== '' ? obj.roundId : null;
  const events = obj?.events;
  if (!Array.isArray(events)) return { checks: new Set(), headSha, roundId };
  return {
    headSha,
    roundId,
    checks: new Set(
      events.flatMap((event: unknown) => {
        const { type, key } = (event ?? {}) as {
          type?: unknown;
          key?: unknown;
        };
        return type === 'ci_failed' && typeof key === 'string' ? [key] : [];
      }),
    ),
  };
}

/**
 * What the PR offers to handle right now, from a fresh prepared snapshot:
 * the trusted comments no round has handled, by thread for replies, and the
 * failed check attempts still reported.
 */
// 最新の準備済みスナップショットから今対応できるものを求める。
// どの周期も対応していない信頼されたコメントを返信用にスレッド別で取得し、現在も報告されている失敗チェックの試行を取り出す。
function actionable(snapshot: Snapshot): {
  threads: Map<number, Set<string>>;
  comments: Set<string>;
  untrusted: Set<string>;
  checks: Set<string>;
} {
  // 【補足】snapshot.events は SnapshotEvent の判別可能なユニオン（discriminated union）。
  // switch (event.type) の各 case 内では TypeScript が型を絞り込むため、event.comments や event.key に安全にアクセスできる。
  // 戻り値: threads=返信先スレッド→回答可能なコメント ID、comments=対応可能な全コメント、
  // untrusted=信頼されない作成者のコメント（対応不可）、checks=現在報告中の失敗チェックのキー。
  const threads = new Map<number, Set<string>>();
  const comments = new Set<string>();
  const untrusted = new Set<string>();
  const checks = new Set<string>();
  for (const event of snapshot.events) {
    switch (event.type) {
      case 'review_thread': {
        const ids = new Set(event.comments.map((comment) => comment.id));
        if (event.replyTo !== null) threads.set(event.replyTo, ids);
        for (const id of ids) comments.add(id);
        break;
      }
      case 'review':
      case 'issue_comment':
        comments.add(event.id);
        break;
      case 'untrusted_comment':
        untrusted.add(event.id);
        break;
      case 'ci_failed':
        if (event.key) checks.add(event.key);
        break;
      default:
        break;
    }
  }
  return { threads, comments, untrusted, checks };
}

/** sha256 of a body as GitHub stores it (line endings and trailing space
 * aside), to recognize a reply on the PR as the one an earlier run posted. */
// 改行形式と末尾の空白を除き、GitHub が保存する本文の SHA-256 を求める。
// PR 上の返信が以前の実行で投稿したものか識別するため。
function bodyHash(body: string): string {
  return createHash('sha256')
    .update(body.replace(/\r\n/g, '\n').trimEnd())
    .digest('hex');
}

// 【補足】先頭コメントの databaseId が replyTo と一致するレビュースレッドのコメント一覧を返す（無ければ空配列）。
function threadComments(pr: PrData, replyTo: number): CommentNode[] {
  return (
    pr.reviewThreads.nodes.find(
      (thread) => thread.root.nodes[0]?.databaseId === replyTo,
    )?.comments.nodes ?? []
  );
}

// 【補足】`gh api --method POST <path> --input -` で REST API にコメントを投稿する。本文 JSON は標準入力で渡す
// （コマンドライン引数に載せないので長さ制限やシェルのエスケープを気にしなくてよい）。戻り値の id は node_id（GraphQL ID）。
function postComment(path: string, body: string): { id: string; url: string } {
  // Not retried: a POST that reached GitHub before a proxy error would be
  // posted twice.
  // プロキシのエラーより前に GitHub へ POST が届いていれば二重投稿になるので、この操作は再試行しない。
  const response = JSON.parse(
    ghWithInput(
      JSON.stringify({ body }),
      'api',
      '--method',
      'POST',
      path,
      '--input',
      '-',
    ),
  ) as { node_id?: string; html_url?: string };
  if (!response.node_id) {
    throw new Error(`GitHub answered ${path} without a comment id`);
  }
  return { id: response.node_id, url: response.html_url ?? '' };
}

// 【補足】スレッドを解決する直前に、スレッドと親 PR（状態・head SHA・リポジトリ名）を 1 回の GraphQL 問い合わせで
// まとめて取り直すためのクエリ。別々に読むと、その間に状態が変わる（TOCTOU）おそれがあるため 1 応答にまとめている。
// comments(last: 100) の hasPreviousPage が true なら履歴が欠けているとして解決しない（incomplete_history）。
const RECHECK_REVIEW_THREAD_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      ... on PullRequestReviewThread {
        id
        isResolved
        pullRequest {
          number
          state
          headRefOid
          author { login }
          repository { nameWithOwner }
        }
        root: comments(first: 1) {
          nodes { databaseId }
        }
        comments(last: 100) {
          pageInfo { hasPreviousPage }
          nodes {
            id
            databaseId
            author { __typename login }
            authorAssociation
            body
            url
            state
            replyTo { id }
          }
        }
      }
    }
  }
`;

interface LiveThreadSnapshot {
  id: string;
  isResolved: boolean;
  pullRequest: {
    number: number;
    state: string;
    headRefOid: string;
    author: { login: string } | null;
    repository?: { nameWithOwner?: string } | null;
  };
  root: { nodes: Array<{ databaseId: number }> };
  comments: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: CommentNode[];
  };
}

// 【補足】戻り値は ok フィールドで分岐する判別可能なユニオン。ok: false は「問い合わせ自体が失敗した」
// （呼び出し元で recheck_failed）、ok: true かつ thread: null は「スレッドが存在しない」（thread_not_found）を表す。
// 例外を投げずに結果で表すことで、呼び出し元が理由ごとに解決をスキップできる。
function fetchLiveThread(
  threadId: string,
): { ok: true; thread: LiveThreadSnapshot | null } | { ok: false } {
  try {
    const response = JSON.parse(
      gh(
        'api',
        'graphql',
        '-f',
        `query=${RECHECK_REVIEW_THREAD_QUERY}`,
        '-f',
        `id=${threadId}`,
      ),
    ) as {
      errors?: unknown[];
      data?: { node?: LiveThreadSnapshot | null };
    };
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      return { ok: false };
    }
    const node = response.data?.node;
    if (!node || typeof node.id !== 'string' || !node.pullRequest) {
      return { ok: true, thread: null };
    }
    return { ok: true, thread: node };
  } catch {
    return { ok: false };
  }
}

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

// 【補足】GraphQL の resolveReviewThread ミューテーションでスレッドを「解決済み」にする。
// 失敗時の transient は isTransientGhError()（review/lib/gh.ts）で判定した一時障害かどうかで、
// 呼び出し元はこれが true のときだけ 1 回再試行する。
function resolveReviewThread(threadId: string):
  | { resolved: true }
  | {
      resolved: false;
      reason: 'graphql_error' | 'not_resolved' | 'request_failed';
      transient?: boolean;
    } {
  try {
    // Single-attempt write: any transient retry happens in the caller AFTER
    // re-running `fetchLiveThread` and every live guard, so a head move or
    // collaborator follow-up arriving during backoff cannot be closed past.
    // 書き込みはこの関数では1回だけ。
    // 一時障害を再試行する場合、呼び出し元で再び fetchLiveThread とすべての最新状態の確認を行ってから送る。
    // 待機中に先端が進んだりコラボレーターが追記したりしたスレッドを解決しないようにする。
    const response = JSON.parse(
      ghWithInput(
        JSON.stringify({
          query: RESOLVE_REVIEW_THREAD_MUTATION,
          variables: { threadId },
        }),
        'api',
        '--method',
        'POST',
        'graphql',
        '--input',
        '-',
      ),
    ) as {
      errors?: unknown[];
      data?: {
        resolveReviewThread?: {
          thread?: { id?: string; isResolved?: boolean };
        };
      };
    };
    if (Array.isArray(response.errors) && response.errors.length > 0) {
      return { resolved: false, reason: 'graphql_error' };
    }
    if (response.data?.resolveReviewThread?.thread?.isResolved === true) {
      return { resolved: true };
    }
    return { resolved: false, reason: 'not_resolved' };
  } catch (err) {
    return {
      resolved: false,
      reason: 'request_failed',
      transient: isTransientGhError(err),
    };
  }
}

export interface ReplyArgs {
  pr: number;
  planPath: string;
  /** `--no-post`: record what was handled, post nothing (`--no-reply`). */
  // --no-post は対応内容を記録するが投稿はしない（--no-reply）。
  post: boolean;
  /** `--no-resolve`: leave fixed review threads open instead of resolving them. */
  // --no-resolve は修正済みレビュースレッドも開いたままにする。
  resolve?: boolean;
  /** The scheduled task that woke the round. */
  // この周期を起動した定期タスク。
  task?: string;
}

/** The plan at `path`: one that cannot be read, is no JSON, or is not
 * shaped as a plan is the plan's to fix (`plan_invalid`). */
// path にある計画を読む。
// 読み取れない、JSON でない、または計画の形式でない場合は plan_invalid として計画側の修正を求める。
function readPlan(path: string): Required<ReplyPlan> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    // Not there, or not a file: the write of the plan failed.
    // 存在しないかファイルでなければ、計画の書き込みに失敗していた。
    throw new AutofixPrRefusal(
      'plan_invalid',
      `the reply plan cannot be read: ${(err as Error).message}`,
    );
  }
  try {
    return parsePlan(JSON.parse(text));
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `the reply plan is not JSON: ${err.message}`,
      );
    }
    if (err instanceof TypeError) {
      throw new AutofixPrRefusal('plan_invalid', err.message);
    }
    throw err;
  }
}

// 【補足】reply サブコマンドの本体。計画ファイルの読み込みと検証はロックの外で済ませ、
// 状態ファイルの読み書きと GitHub への投稿は withWatchLock() の中（replyLocked）で行う。
export function runReply(args: ReplyArgs): ReplyOutcome {
  const plan = readPlan(args.planPath);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => replyLocked(args, plan, paths));
}

function replyLocked(
  args: ReplyArgs,
  plan: Required<ReplyPlan>,
  paths: AutofixPrPaths,
): ReplyOutcome {
  // 【補足】処理の流れ:
  //   1. 前提確認（監視中か、修正中でないか、監視開始時の --no-reply/--no-resolve と矛盾しないか、PR が OPEN か）
  //   2. 前回中断した投稿（pendingPosts）を PR 上で探して採用する
  //   3. 計画の返信・handled・handledChecks を現在のスナップショットと照合（投稿前にすべて検証）
  //   4. needsHuman（人の対応待ち）を記録
  //   5. スレッド返信を投稿 → 要約コメントを必要なら投稿 → 残りの handled/handledChecks/競合を記録
  //   6. resolve: true のスレッドを fail-closed で解決
  // state は let で宣言し、record() で更新のたびに置き換えて状態ファイルにも書き戻す（途中で失敗しても進捗が残る）。
  let state = requireState(paths.statePath, args.pr);
  assertWatching(state, args.task);
  assertNoFixInFlight(paths, args.pr);
  // The option the watch was started with holds for its rounds, whatever
  // a round's turn remembers of it; a `--once` round has options of its own.
  // 周期を実行するターンがどう記憶していても、各周期には監視開始時のオプションが適用される。
  // --once の周期だけは自身のオプションを持つ。
  if (args.post && args.task !== undefined && state.watch?.reply === false) {
    throw new AutofixPrRefusal(
      'plan_invalid',
      `PR #${args.pr}'s watch was started with --no-reply: run reply with --no-post.`,
    );
  }
  const allowResolve = args.resolve !== false;
  if (
    allowResolve &&
    args.task !== undefined &&
    state.watch?.resolve === false
  ) {
    throw new AutofixPrRefusal(
      'plan_invalid',
      `PR #${args.pr}'s watch was started with --no-resolve: run reply with --no-resolve.`,
    );
  }
  setGhHost(state.host);
  ensureAuthenticated();
  // Every bot thread the plan may name was asked about by the round's
  // snapshot; one opened since is not the plan's, so it waits for the gate
  // rather than fail the replies to the rest.
  // 計画で指定できるボットスレッドはすべて、その周期のスナップショットで照会済み。
  // 後から開かれたスレッドは計画の対象外なので、他の返信まで失敗にせず、次の gate で扱う。
  const { pr } = fetchPrData(state, roundReplyCheck(state, false));
  if (pr.state !== 'OPEN') {
    throw new AutofixPrRefusal(
      'pr_closed',
      `PR #${args.pr} is ${pr.state.toLowerCase()}; nothing is posted on it.`,
    );
  }
  // 【補足】Partial<T> は T の全プロパティを省略可能にした型。変更したいフィールドだけを渡し、
  // スプレッド構文 `{ ...state, ...patch }` で上書きしたコピーを作って即座にファイルへ保存する。
  const record = (patch: Partial<AutofixPrState>) => {
    state = { ...state, ...patch };
    writeState(paths.statePath, state);
  };
  // The head the watch knows — `sync` and `push` read it from the branch —
  // rather than the API's, which can lag a push by some seconds.
  // API の値はプッシュ後に数秒遅れる場合があるので、sync や push がブランチから読み取った、監視が把握している先端を使う。
  const head = state.lastKnownHeadSha;

  // Replies an earlier run was posting when it stopped: each one on the PR
  // was posted although its answer was lost, and is recorded with exactly
  // the comments it answered; one that is not on the PR never was posted.
  // 前回の実行が投稿中に終了した返信。
  // PR 上で見つかれば応答を失っただけなので、実際に回答したコメントと組にして記録する。
  // PR 上になければ投稿されていない。
  let adopted = 0;
  if ((state.pendingPosts ?? []).length > 0) {
    const posted = new Set(state.postedCommentIds);
    const postedIds: string[] = [];
    const handledIds: string[] = [];
    let summarized: string | null = null;
    let summarizedBlocked: string[] | null = null;
    for (const intent of state.pendingPosts ?? []) {
      const nodes =
        intent.where === 'summary'
          ? pr.comments.nodes
          : threadComments(pr, intent.where);
      const node = nodes.find(
        (n) =>
          isOwnReply(n, state.viewer) &&
          !posted.has(n.id) &&
          bodyHash(n.body) === intent.bodyHash,
      );
      if (!node) continue;
      posted.add(node.id);
      postedIds.push(node.id);
      handledIds.push(...intent.handled);
      // The head the summary reported, not the current one: a later push
      // still needs a summary of its own.
      // 現在の先端ではなく、その要約が実際に報告した先端。
      // 後続のプッシュには独自の要約が必要。
      if (intent.where === 'summary') {
        summarized = intent.sha;
        // What that summary reported, from its own intent: a later plan's
        // items are not covered by it.
        // その要約が何を報告したかを、自身の投稿予定から読み取る。
        // 後の計画の項目まで報告済みにはしない。
        summarizedBlocked = intent.needsHuman ?? [];
      }
      adopted += 1;
    }
    record({
      postedCommentIds: [...state.postedCommentIds, ...postedIds],
      handledCommentIds: [
        ...new Set([...state.handledCommentIds, ...handledIds]),
      ],
      pendingPosts: [],
      ...(summarized ? { summarizedSha: summarized } : {}),
      ...(summarized !== null && summarizedBlocked !== null
        ? {
            reportedNeedsHuman: {
              sha: summarized,
              // A union, not a replacement: an earlier round may already have
              // reported other items on this head, and adopting this summary
              // must not make those reportable again. Another head's record
              // is not merged — it is superseded.
              // 同じ先端では以前の周期が報告した項目もあるため、置き換えず和集合を取る。
              // 今回の要約を取り込んでも以前の項目を再報告可能にしない。
              // 別の先端の記録は統合せず、新しいものが取って代わる。
              texts: [
                ...new Set([
                  ...(state.reportedNeedsHuman?.sha === summarized
                    ? state.reportedNeedsHuman.texts
                    : []),
                  ...summarizedBlocked,
                ]),
              ],
            },
          }
        : {}),
    });
  }

  // 【補足】offer は「今この PR で対応してよいもの」の一覧。計画の内容はすべてこれと照合し、
  // 含まれないものを指定していれば plan_invalid で拒否する。done は対応済みコメント ID の集合で、
  // 以降の投稿で随時追加される。
  const offer = actionable(buildSnapshot(pr, state));
  const handledBefore = new Set(state.handledCommentIds);
  const done = new Set(handledBefore);

  // Everything is checked before anything is posted.
  // 何か投稿する前にすべての検証を終える。
  const pending: typeof plan.replies = [];
  let skipped = 0;
  for (const reply of plan.replies) {
    // A comment answered already — by an earlier run of this plan, or by a
    // reply the step above found — is not answered again; the rest are.
    // 同じ計画の過去の実行で回答したコメントや、直前の処理で投稿済みの返信が見つかったコメントは飛ばし、残りだけに回答する。
    const open = reply.handled.filter((id) => !done.has(id));
    if (open.length === 0) {
      skipped += 1;
      continue;
    }
    const thread = offer.threads.get(reply.replyTo);
    if (!thread) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `thread ${reply.replyTo} has no new comment from a trusted author on PR #${args.pr}; ` +
          `autofix replies only to the threads snapshot reports.`,
      );
    }
    const foreign = open.filter((id) => !thread.has(id));
    if (foreign.length > 0) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `replies to thread ${reply.replyTo} name comments outside it or not actionable: ${foreign.join(', ')}`,
      );
    }
    pending.push({ ...reply, handled: open });
  }
  const otherHandled = [...(plan.summary?.handled ?? []), ...plan.handled];
  for (const id of otherHandled) {
    if (done.has(id) || offer.comments.has(id)) continue;
    throw new AutofixPrRefusal(
      'plan_invalid',
      offer.untrusted.has(id)
        ? `${id} is from an author autofix does not act on; it is listed, never handled.`
        : `${id} is not a new comment from a trusted author on PR #${args.pr}.`,
    );
  }
  // A failure of another head — the round pushed past it, or someone else
  // pushed while it ran — is history: prepared snapshots read only the
  // current head, so it is not recorded.
  // この周期か他の人が途中でプッシュしたため別の先端のものになった失敗は過去の情報。
  // 準備済みのスナップショットは現在の先端だけを読むので記録しない。
  const knownChecks = new Set(state.handledChecks ?? []);
  // The round of a background fix claimed its snapshot under another
  // name, and no round prepared one since.
  // バックグラウンド修正の周期がスナップショットを別名で引き取り、それ以後の周期では新しいものを準備していない。
  const roundSnap = roundSnapshot(roundSnapshotPath(paths, args.pr));
  const roundChecks = roundSnap.checks;
  const held = heldKeys(pr, state);
  const currentChecks: string[] = [];
  let ignoredChecks = 0;
  for (const key of new Set(plan.handledChecks)) {
    // Not a key at all — a gate key, a check name — would otherwise pass for
    // one of another head and be dropped while the round counts it handled.
    // gate 用のキーやチェック名など、そもそもキーの形式でない値はここで拒否する。
    // そうしないと別の先端のキーと同じ扱いで黙って捨てられ、周期側は対応済みのつもりなのに何も記録されない。
    if (keyHead(key) === null) {
      throw new AutofixPrRefusal(
        'plan_invalid',
        `${key} is not the \`key\` of a ci_failed event (<check>@<head>@<attempt>).`,
      );
    }
    // 【補足】監視が把握する head と API の head の両方に一致するキーだけを記録対象にする。
    // 一致しなければ別の head の失敗なので、エラーにはせず ignoredChecks として数えるだけにする。
    if (keyHead(key) !== head || keyHead(key) !== pr.headRefOid) {
      ignoredChecks += 1;
      continue;
    }
    if (knownChecks.has(key)) continue;
    if (!offer.checks.has(key)) {
      if (!roundChecks.has(key)) {
        throw new AutofixPrRefusal(
          'plan_invalid',
          `${key} is not a failure snapshot reports on the PR head; pass the \`key\` of a ci_failed event.`,
        );
      }
      // A failure a deferral holds while its run goes is reported again
      // once the run has ended, and answered then: recorded now, it would
      // be hidden. Any other the round saw is not reported again: the
      // round's answer stands.
      // 実行中のため延期され確保されている失敗は、実行完了後に改めて報告して対応する。
      // 今記録すると見えなくなる。
      // 周期が確認したそれ以外の失敗は再報告されないため、今回の回答を有効とする。
      if (held.has(key)) {
        ignoredChecks += 1;
        continue;
      }
    }
    currentChecks.push(key);
  }

  // Kept per head, newest last: a later round answers new events only, so
  // what an earlier one left stays listed until the watch ends. Recorded
  // before anything is posted: a reply that reaches the PR marks its
  // comments handled at once, and a round after a later failure would not
  // see them again.
  // 先端ごとに新しいものを後ろにして保持する。
  // 後の周期は新しいイベントだけに対応するので、以前に人へ委ねた項目は監視終了まで一覧に残す。
  // 何か投稿する前に記録する。
  // 返信が PR に届くとすぐそのコメントは対応済みになるので、後続処理が失敗した後の周期ではそれらのコメントが再び現れないため。
  const now = new Date().toISOString();
  const freshNeedsHuman = [...new Set(plan.needsHuman)].filter(
    (text) =>
      text !== '' &&
      !(state.needsHuman ?? []).some(
        (item) => item.sha === head && item.text === text,
      ),
  );
  const needsHuman = [
    ...(state.needsHuman ?? []),
    ...freshNeedsHuman.map((text) => ({ sha: head, at: now, text })),
  ].slice(-MAX_NEEDS_HUMAN);
  if (needsHuman.length > 0) record({ needsHuman });

  // What this plan asks to report, against what a summary that reached the PR
  // already reported on this head. Deliberately not `freshNeedsHuman`: the
  // record above consumes that before any POST, so a run whose summary never
  // arrived would find nothing left to report when it is run again.
  // この計画の報告内容を、この先端で PR に届いた要約がすでに報告した内容と比較する。
  // ここは freshNeedsHuman を使わない。
  // 上の記録処理が POST 前にそれを消費するため、要約が届かなかった計画を再実行したときに報告対象なしとなってしまう。
  const planNeedsHuman = [...new Set(plan.needsHuman)].filter(
    (text) => text !== '',
  );
  const reportedBlocked = new Set(
    state.reportedNeedsHuman?.sha === head
      ? state.reportedNeedsHuman.texts
      : [],
  );
  const unreportedNeedsHuman = planNeedsHuman.filter(
    (text) => !reportedBlocked.has(text),
  );

  const outcome: ReplyOutcome = {
    posted: [],
    skipped,
    summarySkipped: false,
    handledCommentIds: 0,
    handledChecks: 0,
    ignoredChecks,
    adopted,
    resolvedThreads: [],
    resolveSkipped: [],
  };
  // 【補足】まだ done に無い ID だけを対応済みに追加し、その新規分を返す（件数は出力の handledCommentIds に加算）。
  const addHandled = (ids: string[]) => {
    const fresh = [...new Set(ids)].filter((id) => !done.has(id));
    for (const id of fresh) done.add(id);
    outcome.handledCommentIds += fresh.length;
    return fresh;
  };
  const base = `repos/${state.owner}/${state.repo}`;
  // Each POST is announced in the state file first, so that a POST whose
  // answer is lost is recognized on the PR by the next run.
  // 各 POST の前に状態ファイルへ投稿予定を記録し、応答を失っても次回の実行が PR 上で投稿を特定できるようにする。
  const post = (
    where: number | 'summary',
    handled: string[],
    path: string,
    body: string,
    needsHuman?: string[],
  ) => {
    const intent: PendingPost = {
      where,
      handled,
      bodyHash: bodyHash(body),
      sha: head,
      // What a summary reports, so a run that finds it on the PR after losing
      // its answer marks exactly these as reported.
      // 要約が何を報告するかを控える。
      // 応答を失っても次回 PR 上でその要約を見つければ、該当する項目だけを報告済みにする。
      ...(needsHuman && needsHuman.length > 0 ? { needsHuman } : {}),
    };
    record({ pendingPosts: [...(state.pendingPosts ?? []), intent] });
    const posted = postComment(path, body);
    return {
      posted,
      settled: (state.pendingPosts ?? []).filter((p) => p !== intent),
    };
  };

  // 【補足】--no-post（監視開始時の --no-reply）なら投稿せず、対応済みの記録だけを行う。
  for (const reply of pending) {
    if (!args.post) {
      record({
        handledCommentIds: [
          ...state.handledCommentIds,
          ...addHandled(reply.handled),
        ],
      });
      continue;
    }
    const { posted, settled } = post(
      reply.replyTo,
      reply.handled,
      `${base}/pulls/${args.pr}/comments/${reply.replyTo}/replies`,
      reply.body,
    );
    // Recorded at once: a later failure must not leave this reply unknown,
    // or the next round would answer the same comments again.
    // 後続処理が失敗してもこの返信が不明にならないよう、すぐに記録する。
    // そうしないと次の周期が同じコメントに再回答してしまう。
    record({
      postedCommentIds: [...state.postedCommentIds, posted.id],
      handledCommentIds: [
        ...state.handledCommentIds,
        ...addHandled(reply.handled),
      ],
      pendingPosts: settled,
    });
    outcome.posted.push({ kind: 'thread', ...posted });
  }

  // A summary is posted once: one that handles comments, while any of them
  // is still open; one that answers none, once per head. A round that leaves
  // something for a person which no delivered summary has reported gets one
  // whatever was posted on this head before, so a blocked round is not silent
  // where an earlier one already reported — and a report that never reached
  // the PR is still due when the plan is run again.
  // 要約の投稿は、コメントに対応するものはどれかが未対応の間に1回、コメントに対応しないものは先端ごとに1回。
  // 以前に何か投稿していても、PR に届いた要約でまだ報告していない人の対応待ち項目があれば新たに報告する。
  // 先の周期が報告済みの先端でも阻害要因を黙ってしまわず、届かなかった報告は計画を再実行しても必要なままにする。
  const summary = plan.summary;
  const summaryHandled = (summary?.handled ?? []).filter((id) => !done.has(id));
  // A head this watch pushed and has not summarized needs its summary even
  // when the comments it names were answered meanwhile.
  // この監視がプッシュした先端についてまだ要約していなければ、対象のコメントがその間に回答済みになっていても要約を投稿する必要がある。
  const pushUnsummarized =
    state.pushedShas.includes(head) && state.summarizedSha !== head;
  const summaryDue =
    summary !== null &&
    (unreportedNeedsHuman.length > 0 ||
      ((summary.handled ?? []).length > 0
        ? summaryHandled.length > 0 || pushUnsummarized
        : state.summarizedSha !== head));
  if (summary && summaryDue) {
    // Its comments are recorded with it. `--no-post` records the same,
    // posting nothing.
    // 要約の対象コメントも一緒に記録する。
    // --no-post の場合も同じように記録し、投稿はしない。
    const result = args.post
      ? post(
          'summary',
          summaryHandled,
          `${base}/issues/${args.pr}/comments`,
          summary.body,
          planNeedsHuman,
        )
      : null;
    record({
      postedCommentIds: result
        ? [...state.postedCommentIds, result.posted.id]
        : state.postedCommentIds,
      handledCommentIds: [
        ...state.handledCommentIds,
        ...addHandled(summaryHandled),
      ],
      summarizedSha: head,
      // Only now, with the summary posted (or recorded for a watch that posts
      // nothing), are its items reported: a failed POST above leaves this
      // untouched, so the next run still owes the PR its report.
      // 要約を投稿できた時点（投稿しない監視では記録できた時点）で初めて該当項目を報告済みにする。
      // 前段の POST が失敗していればここは変わらず、次の実行で引き続き報告する必要がある。
      ...(planNeedsHuman.length > 0
        ? {
            reportedNeedsHuman: {
              sha: head,
              texts: [...new Set([...reportedBlocked, ...planNeedsHuman])],
            },
          }
        : {}),
      ...(result ? { pendingPosts: result.settled } : {}),
    });
    if (result) outcome.posted.push({ kind: 'summary', ...result.posted });
  } else if (summary) {
    outcome.summarySkipped = true;
  }

  outcome.handledChecks = currentChecks.length;
  record({
    handledCommentIds: [
      ...state.handledCommentIds,
      ...addHandled(otherHandled),
    ],
    handledChecks: [...(state.handledChecks ?? []), ...currentChecks],
    // A conflict is recorded only while there is one: GitHub reports it,
    // or — right after this watch pushed the head, when GitHub answers
    // `UNKNOWN` until it has recomputed the merge — may still report it.
    // 競合は、GitHub が現在報告している場合か、この監視が先端をプッシュした直後でマージ可否の再計算まで UNKNOWN が返り、まだ報告される可能性がある場合だけ記録する。
    ...(plan.handledConflict &&
    (pr.mergeable === 'CONFLICTING' ||
      (pr.mergeable === 'UNKNOWN' && state.pushedShas.includes(head)))
      ? { handledConflictSha: head }
      : {}),
  });

  // Fail-closed thread resolution: only after replies and handled state are
  // persisted, only when this round actually pushed the current head (tied to
  // the round's snapshot `roundId` and invalidated on external `sync`), and
  // only after re-reading the candidate thread and its parent PR state/head
  // in one atomic GraphQL response immediately before resolving. Never calls
  // unresolve.
  // スレッドを解決するのは、返信と対応済み状態を保存し、その周期自身が現在の先端をプッシュしたことを確認し、解決直前の1つの GraphQL 応答で候補スレッドと親 PR の状態・先端を同時に再確認した場合だけ。
  // プッシュはスナップショットの roundId と対応付け、外部の変更を sync したら無効にする。
  // 解決の取り消しは行わない。
  const resolveCandidates = plan.replies.filter(
    (reply) => reply.resolve === true,
  );
  if (resolveCandidates.length > 0) {
    // 【補足】pushedThisRound の条件: 現在の head をこの監視がプッシュし、周期開始時の head とは異なり、
    // 最後のプッシュ（push.ts が記録する lastPush）がこの周期のスナップショット roundId にひも付いていること。
    // すべて満たさなければ「この周期の修正で直った」と証明できないので解決しない。
    const pushedThisRound =
      state.pushedShas.includes(head) &&
      roundSnap.headSha !== null &&
      roundSnap.headSha !== head &&
      roundSnap.roundId !== null &&
      state.lastPush?.sha === head &&
      state.lastPush?.snapshotRoundId === roundSnap.roundId;
    const globalSkip: ResolveSkipReason | null = !args.post
      ? 'no_post'
      : !allowResolve
        ? 'disabled'
        : !pushedThisRound
          ? 'not_pushed'
          : null;
    if (globalSkip) {
      for (const reply of resolveCandidates) {
        outcome.resolveSkipped.push({
          replyTo: reply.replyTo,
          reason: globalSkip,
        });
      }
    } else {
      const expectedRepo = `${state.owner}/${state.repo}`.toLowerCase();
      for (const reply of resolveCandidates) {
        const initialThread = pr.reviewThreads.nodes.find(
          (t) => t.root.nodes[0]?.databaseId === reply.replyTo,
        );
        if (!initialThread || !initialThread.id) {
          outcome.resolveSkipped.push({
            replyTo: reply.replyTo,
            reason: 'thread_not_found',
          });
          continue;
        }
        // Retry at most once on a transient mutation transport error, always
        // re-running `fetchLiveThread` and every live guard before attempting
        // the mutation again.
        // 更新要求の一時的な通信エラーの場合だけ最大1回再試行し、送信前に必ず fetchLiveThread とすべての最新状態の確認をやり直す。
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const liveResult = fetchLiveThread(initialThread.id);
          if (!liveResult.ok) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'recheck_failed',
            });
            break;
          }
          const live = liveResult.thread;
          if (
            !live ||
            live.id !== initialThread.id ||
            live.pullRequest.number !== args.pr ||
            live.pullRequest.repository?.nameWithOwner?.toLowerCase() !==
              expectedRepo ||
            live.root?.nodes?.[0]?.databaseId !== reply.replyTo
          ) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'thread_not_found',
            });
            break;
          }
          if (live.pullRequest.state !== 'OPEN') {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'pr_not_open',
            });
            break;
          }
          if (live.pullRequest.headRefOid !== head) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'head_mismatch',
            });
            break;
          }
          if (live.isResolved) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'already_resolved',
            });
            break;
          }
          if (live.comments.pageInfo.hasPreviousPage) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'incomplete_history',
            });
            break;
          }
          const replyBodyHash = bodyHash(reply.body);
          const replied = live.comments.nodes.some(
            (node) =>
              isOwnReply(node, state.viewer) &&
              bodyHash(node.body) === replyBodyHash,
          );
          if (!replied || !reply.handled.every((id) => done.has(id))) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'not_replied',
            });
            break;
          }
          // 【補足】取り直したスレッドだけを含む PrData を組み立て、同じ buildSnapshot() に通して
          // 「返信後に信頼された作成者の新しいコメントが付いていないか」を判定する。
          // `PrData['reviewThreads']['nodes'][number]` はインデックスアクセス型で、配列要素の型を取り出す書き方。
          const liveThreadNode: PrData['reviewThreads']['nodes'][number] = {
            id: live.id,
            isResolved: live.isResolved,
            isOutdated: initialThread.isOutdated,
            path: initialThread.path,
            line: initialThread.line,
            root: live.root,
            comments: live.comments,
          };
          const singleThreadPr: PrData = {
            ...pr,
            state: live.pullRequest.state,
            headRefOid: live.pullRequest.headRefOid,
            author: live.pullRequest.author,
            reviewThreads: {
              pageInfo: { hasNextPage: false },
              nodes: [liveThreadNode],
            },
            reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          };
          const freshOffer = actionable(buildSnapshot(singleThreadPr, state));
          const threadOpen = freshOffer.threads.get(reply.replyTo);
          if (threadOpen && [...threadOpen].some((id) => !done.has(id))) {
            outcome.resolveSkipped.push({
              replyTo: reply.replyTo,
              reason: 'new_comment_in_thread',
            });
            break;
          }
          const resolved = resolveReviewThread(live.id);
          if (resolved.resolved) {
            outcome.resolvedThreads.push(live.id);
            break;
          }
          if (
            resolved.reason === 'request_failed' &&
            resolved.transient === true &&
            attempt === 0
          ) {
            continue;
          }
          outcome.resolveSkipped.push({
            replyTo: reply.replyTo,
            reason: resolved.reason,
          });
          break;
        }
      }
    }
  }
  return outcome;
}

// 【補足】yargs のコマンド定義。結果の ReplyOutcome を JSON 1 行で標準出力に書き、スキルがそれを読んで報告する。
export const replyCommand: CommandModule = {
  command: 'reply <pr> <plan>',
  describe:
    "Post a round's replies from a plan file and record the comments, failed checks and conflict it handled",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path of the reply plan (JSON)',
      })
      .option('post', {
        type: 'boolean',
        default: true,
        describe:
          'Post the replies and the summary; --no-post only records what was handled',
      })
      .option('resolve', {
        type: 'boolean',
        default: true,
        describe:
          'Resolve review threads marked fixed in the plan; --no-resolve leaves them open',
      })
      .option('task', TASK_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runReply({
          pr: Number(argv['pr']),
          planPath: String(argv['plan']),
          post: Boolean(argv['post']),
          resolve: Boolean(argv['resolve']),
          task: taskArg(argv),
        }),
      ),
    );
  },
};
