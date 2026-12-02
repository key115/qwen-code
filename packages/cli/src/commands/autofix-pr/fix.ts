/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr fix-start` and `fix-end`: the attempt of a fix agent the
// session runs in the background (Section 6.14). The session opens it as it
// launches the agent, refreshes the marker's time while the attempt lives,
// and the round that goes on when the agent ends claims it. While the marker
// is fresh, the helpers that would act on the worktree or the PR refuse and
// the gate stays quiet.
// qwen autofix-pr fix-start と fix-end は、セッションがバックグラウンドで走らせる修正エージェントの試行を扱う（第6.14節）。
// エージェント起動時にセッションが試行を開き、生存中はマーカーの時刻を更新する。
// エージェント終了後に処理を続ける周期がその試行を引き取る。
// マーカーが有効な間、作業ツリーや PR を変更するヘルパーは拒否し、gate も通知を出さない。

// 【補足】このファイルの役割: バックグラウンド修正の「試行マーカー（fix marker）」ファイルの管理。
// - fix-start: マーカー（paths.fixPath、JSON）を作成する。core 側
//   （packages/core/src/tools/autofix-pr-grants.ts）がエージェント起動時に呼び、以後 30 秒ごとに
//   ファイルの更新時刻（mtime）を書き換えるハートビートで「生きている」ことを示す。
// - fix-end: エージェント終了後、周期（round）のスナップショットを引き取り（リネーム）、マーカーを削除する。
// - assertNoFixInFlight(): 他のヘルパー（ci-log, push, cleanup, prepare, sync, reply 等）が
//   作業ツリーを触る前に呼ぶ排他チェック。マーカーが新鮮（fresh）なら fix_in_flight で拒否する。
// プロセス間でメモリを共有できないため、ファイルの存在と mtime を「分散ロック＋生存確認」として使う設計。

import { lstatSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  assertWatching,
  autofixPrPaths,
  isRegularFile,
  NO_FOLLOW,
  readGateCursor,
  readRegularFile,
  resolveWatchRoot,
  requireState,
  TASK_OPTION,
  taskArg,
  withWatchLock,
  type AutofixPrPaths,
} from './state.js';
import { AutofixPrRefusal } from './refusal.js';

// 【補足】マーカーファイルの JSON 形式。`version: 1` はリテラル型（値 1 しか許さない型）で、
// 将来の形式変更を検出するためのバージョン番号。
export interface AutofixPrFixAttempt {
  version: 1;
  attempt: string;
  /** The watch's task when the attempt started. */
  // 試行を始めた時点の監視タスク。
  task: string;
  /** The head the attempt started from. */
  // 試行開始時の先端コミット。
  head: string;
  startedAt: string;
}

/** The session refreshes the marker every 30 seconds and drops the attempt
 * once a refresh is a minute late (`FIX_HEARTBEAT_MS` and
 * `FIX_HEARTBEAT_LATE_MS` in core): fresh while the attempt may be live. */
// セッションは30秒おきにマーカーを更新し、更新が1分遅れると試行を破棄する（core の FIX_HEARTBEAT_MS と FIX_HEARTBEAT_LATE_MS）。
// 試行が生存しうる期間はマーカーを有効とみなす。
export const FIX_FRESH_MS = 90_000;
/** The session stops the agent at 240 minutes, and the round may claim the
 * attempt until 250 (`FIX_TIME_LIMIT_MS` and `FIX_CLAIM_DEADLINE_MS` in
 * core). This bound must stay above that deadline: a claimable attempt read
 * as left behind would be removed by the next `sync`. The five minutes over
 * it leave room for the clocks. A marker kept fresh for longer is no
 * attempt of the session's. */
// セッションは240分でエージェントを停止し、周期が試行を引き取れるのは250分まで（core の FIX_TIME_LIMIT_MS と FIX_CLAIM_DEADLINE_MS）。
// まだ引き取れる試行を放置済みと誤認して次の sync が消さないよう、上限をその期限より長くする。
// 時計の差を見込んでさらに5分の余裕を置く。
// それを超えてなお新しいマーカーはセッション自身の試行ではない。
export const FIX_MAX_AGE_MS = 255 * 60_000;
/** How far ahead of this clock another's may run. */
// 別の時計がこの時計より進んでいても許容する時間。
const CLOCK_SKEW_MS = 60_000;
/** How old a round's snapshot may be when its fix starts. */
// 修正開始時に許容する、周期のスナップショットの古さ。
export const FIX_SNAPSHOT_MAX_AGE_MS = 30 * 60_000;

// The session makes the id: `randomBytes(6)`, in hex.
// セッションが randomBytes(6) を16進表記にして ID を作る。
const ATTEMPT_RE = /^[0-9a-f]{12}$/;

function assertAttemptId(attempt: string): void {
  if (!ATTEMPT_RE.test(attempt)) {
    throw new TypeError(
      `--attempt must be the id the session opened the attempt with, got ${JSON.stringify(attempt)}`,
    );
  }
}

// 【補足】`value is AutofixPrFixAttempt` は TS の「型ガード（type predicate）」。true を返した場合、
// 呼び出し元ではその値が AutofixPrFixAttempt 型として扱われる（Java の instanceof 後のキャストを関数化したもの）。
// ディスク上の JSON は改ざん・破損の可能性があるので、各フィールドの型と形式を一つずつ検証している。
function isFixAttempt(value: unknown): value is AutofixPrFixAttempt {
  const v = value as Partial<AutofixPrFixAttempt> | null;
  return (
    typeof v === 'object' &&
    v !== null &&
    v.version === 1 &&
    typeof v.attempt === 'string' &&
    ATTEMPT_RE.test(v.attempt) &&
    typeof v.task === 'string' &&
    typeof v.head === 'string' &&
    typeof v.startedAt === 'string' &&
    Number.isFinite(Date.parse(v.startedAt))
  );
}

/**
 * The marker as it is on disk: absent (null), or present with its attempt —
 * null when it is not one, which is never fresh — and its modification time.
 */
// ディスク上のマーカー。
// 存在しなければ null、存在すれば試行と更新時刻を返す。
// 試行として読めない場合、試行は null で有効とみなさない。
export function readFixMarker(
  paths: AutofixPrPaths,
): { attempt: AutofixPrFixAttempt | null; mtimeMs: number } | null {
  const stat = lstatSync(paths.fixPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) return { attempt: null, mtimeMs: stat.mtimeMs };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularFile(paths.fixPath) ?? 'null');
  } catch {
    parsed = null;
  }
  return {
    attempt: isFixAttempt(parsed) ? parsed : null,
    mtimeMs: stat.mtimeMs,
  };
}

/**
 * The attempt whose agent is working in the worktree: a marker the session
 * refreshed just now, of an attempt that started neither ahead of this
 * clock nor longer ago than any attempt lives. Anything else is a marker
 * its session left behind when it ended.
 */
// 修正エージェントが作業ツリーで動いていると判断できる試行。
// セッションがマーカーを最近更新しており、開始時刻が未来でも試行の最大生存時間より前でもないことが条件。
// それ以外はセッション終了後に残ったマーカー。
export function fixInFlight(
  paths: AutofixPrPaths,
  now = Date.now(),
): AutofixPrFixAttempt | null {
  return freshAttempt(readFixMarker(paths), now);
}

/** The attempt of a marker read already, when it is fresh. */
// 読み取り済みのマーカーが有効だった場合の試行。
// 【補足】「新鮮」の 4 条件（すべて満たす必要がある）:
// 1. mtime が未来すぎない（時計のずれ CLOCK_SKEW_MS まで許容）
// 2. 最後の更新（ハートビート）から FIX_FRESH_MS（90 秒）以内
// 3. 開始時刻が未来すぎない
// 4. 開始から FIX_MAX_AGE_MS（255 分）未満
// `ReturnType<typeof readFixMarker>` は関数の戻り値型を取り出す TS のユーティリティ型。
export function freshAttempt(
  marker: ReturnType<typeof readFixMarker>,
  now = Date.now(),
): AutofixPrFixAttempt | null {
  if (!marker?.attempt) return null;
  const started = Date.parse(marker.attempt.startedAt);
  const fresh =
    marker.mtimeMs <= now + CLOCK_SKEW_MS &&
    now - marker.mtimeMs <= FIX_FRESH_MS &&
    started <= now + CLOCK_SKEW_MS &&
    now - started < FIX_MAX_AGE_MS;
  return fresh ? marker.attempt : null;
}

/** Refuses while a fix agent works in the PR's worktree. */
// PR の作業ツリーで修正エージェントが動いている間は拒否する。
export function assertNoFixInFlight(
  paths: AutofixPrPaths,
  prNumber: number,
  now = Date.now(),
): void {
  const attempt = fixInFlight(paths, now);
  if (!attempt) return;
  throw new AutofixPrRefusal(
    'fix_in_flight',
    `a fix agent is working in PR #${prNumber}'s worktree (attempt ` +
      `${attempt.attempt}, started ${attempt.startedAt}); its round goes on ` +
      `when it ends. In the session that runs it, /autofix-pr stop ` +
      `${prNumber} stops it; it ends by itself within 255 minutes, and one ` +
      `its session gave up on within 90 seconds.`,
  );
}

/**
 * Removes a marker its session left behind, and says when that attempt
 * started (null when the marker named none). A fresh marker is kept.
 */
// セッションが残したマーカーを除き、その試行の開始時刻を返す。
// マーカーに試行がなければ null。
// 有効なマーカーは維持する。
export function clearAbandonedFix(
  paths: AutofixPrPaths,
  now = Date.now(),
): { startedAt: string | null } | null {
  const marker = readFixMarker(paths);
  if (!marker || fixInFlight(paths, now)) return null;
  // Recursive: a directory planted under the name is no attempt either.
  // その名前のディレクトリも試行ではないため、再帰的に削除する。
  rmSync(paths.fixPath, { force: true, recursive: true });
  // Its round's snapshot goes with it: no later attempt starts from that.
  // その周期のスナップショットも一緒に取り除き、後の試行の開始点にさせない。
  if (isRegularFile(paths.snapshotPath)) rmSync(paths.snapshotPath);
  return { startedAt: marker.attempt?.startedAt ?? null };
}

/** Where the round writes its brief: beside the state file. */
// 周期が依頼文を書き込む場所。
// 状態ファイルと同じ階層にある。
export function briefPath(paths: AutofixPrPaths, prNumber: number): string {
  return join(dirname(paths.statePath), `autofix-pr-${prNumber}-brief.md`);
}

/** Where a claimed attempt's snapshot goes: no later attempt takes it. */
// 引き取り済み試行のスナップショットの移動先。
// 後の試行はそれを引き取らない。
export function fixSnapshotPath(
  paths: AutofixPrPaths,
  prNumber: number,
): string {
  return join(
    dirname(paths.statePath),
    `autofix-pr-${prNumber}-fix-snapshot.json`,
  );
}

/** The active round's prepared snapshot path: `snapshot.json`, or the
 * background-fix claimed copy when `fix-end` moved it. */
// 有効な周期が準備済みのスナップショットのパス。
// 通常は snapshot.json で、fix-end が移動した場合はバックグラウンド修正が引き取ったコピー。
export function roundSnapshotPath(
  paths: AutofixPrPaths,
  prNumber: number,
): string {
  return isRegularFile(paths.snapshotPath)
    ? paths.snapshotPath
    : fixSnapshotPath(paths, prNumber);
}

/** The `roundId` recorded on the current round's prepared snapshot, or null
 * when missing or unreadable. */
// 現在の周期が用意したスナップショットに記録した roundId。
// 存在しないか読めなければ null。
export function readSnapshotRoundId(
  paths: AutofixPrPaths,
  prNumber: number,
): string | null {
  const path = roundSnapshotPath(paths, prNumber);
  if (!isRegularFile(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      roundId?: unknown;
    } | null;
    return typeof parsed?.roundId === 'string' && parsed.roundId.length > 0
      ? parsed.roundId
      : null;
  } catch {
    return null;
  }
}

/**
 * Refuses unless the round prepared a snapshot to fix, at the watch's head
 * and recently, that no attempt claimed yet: an attempt is that round's,
 * not any agent's the session starts at the worktree.
 */
// 監視の先端で最近準備された、まだどの試行も引き取っていない修正用のスナップショットを必要とする。
// 試行はこの周期に属し、セッションが同じ作業ツリーで起動する任意のエージェントに属するわけではない。
// 【補足】バックグラウンド修正を開始してよいかの検査。条件:
// - snapshot.json が通常ファイルとして存在し、action が "fix"
// - その headSha が監視の記録した先端と一致し、task が監視のタスクと一致
// - 作成から FIX_SNAPSHOT_MAX_AGE_MS（30 分）以内
// - スナップショット読み取り後に gate が新しいイベントを報告していない（reportedAt <= readAt）
// どれかを満たさなければ no_background_fix で拒否し、スキルは前面（foreground）で修正する。
// `!(reportedAt <= readAt)` という書き方は、readAt が NaN（スナップショットに readAt が無い）のときも
// 比較結果が false → 否定で true になり、「比較できない場合は安全側（拒否）」に倒すため【推測】。
// 一方 reportedAt が NaN（カーソルが読めない）の場合は `Number.isFinite(reportedAt)` で除外され、拒否しない。
function assertRoundToFix(
  paths: AutofixPrPaths,
  prNumber: number,
  head: string,
  task: string,
): void {
  const stat = lstatSync(paths.snapshotPath, { throwIfNoEntry: false });
  let snapshot: {
    action?: unknown;
    headSha?: unknown;
    task?: unknown;
    readAt?: unknown;
  } | null = null;
  if (stat?.isFile()) {
    try {
      snapshot = JSON.parse(readFileSync(paths.snapshotPath, 'utf8'));
    } catch {
      snapshot = null;
    }
  }
  if (
    !stat ||
    snapshot?.action !== 'fix' ||
    snapshot.headSha !== head ||
    // A round of the watch's task: a `--once` round's fix is its own.
    // 監視タスクの周期。
    // --once の周期で行った修正はその周期自身のもの。
    snapshot.task !== task ||
    Date.now() - stat.mtimeMs > FIX_SNAPSHOT_MAX_AGE_MS
  ) {
    throw new AutofixPrRefusal(
      'no_background_fix',
      `no round of PR #${prNumber} has a fix to start: a fix runs in the ` +
        `background only after the snapshot of a round of the watch's task ` +
        `(action "fix" at the watch's head, within ` +
        `${FIX_SNAPSHOT_MAX_AGE_MS / 60_000} minutes).`,
    );
  }
  // The gate reported what it read after the round's snapshot did: its fire
  // is queued, and its round, run while this fix worked, would find nothing
  // to do and never get the reported events again. A foreground fix keeps
  // it after. A cursor that cannot be read says nothing here.
  // 周期のスナップショットが読んだ後の内容を gate が報告した場合、実行がキューに入っている。
  // 修正中にその周期が動くと処理対象なしと判断し、報告済みのイベントが二度と届かなくなる。
  // 前面（foreground）での修正なら、その周期は修正の後に実行される。
  // 読めないカーソルはここでの根拠にしない。
  let reportedAt = Number.NaN;
  try {
    reportedAt = Date.parse(readGateCursor(paths.gatePath)?.reportedAt ?? '');
  } catch {
    reportedAt = Number.NaN;
  }
  const readAt =
    typeof snapshot.readAt === 'string' ? Date.parse(snapshot.readAt) : NaN;
  if (!(reportedAt <= readAt) && Number.isFinite(reportedAt)) {
    throw new AutofixPrRefusal(
      'no_background_fix',
      `no round of PR #${prNumber} has a fix to start: the gate reported ` +
        `more since the round's snapshot; the fix runs in the foreground.`,
    );
  }
}

export interface FixStartArgs {
  pr: number;
  attempt: string;
}

// 【補足】fix-start の本体。withWatchLock() 内で、監視状態の検証 → in-place/タスク無しの拒否 →
// 実行中・放置済みマーカーが無いことの確認 → assertRoundToFix() → マーカーをアトミックに書き込む。
// 戻り値の型 `AutofixPrFixAttempt & { marker: string }` は交差型（intersection type）で、
// 両方のプロパティを併せ持つ型を表す（Java の多重インターフェース実装に近い）。
export function runFixStart(args: FixStartArgs): AutofixPrFixAttempt & {
  marker: string;
} {
  assertAttemptId(args.attempt);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => {
    const state = requireState(paths.statePath, args.pr);
    assertWatching(state);
    if (state.inPlace) {
      throw new AutofixPrRefusal(
        'no_background_fix',
        `PR #${args.pr} is an in-place watch: its fixes run in the foreground, in the user's checkout, never in the background.`,
      );
    }
    const task = state.watch?.task;
    if (!task) {
      throw new AutofixPrRefusal(
        'no_background_fix',
        `PR #${args.pr} has no scheduled task: a fix runs in the background only in a watch.`,
      );
    }
    // With what the skill reports: how that fix ends.
    // 実行中の試行があれば、スキルが利用者に伝える内容（その修正がどう終わるか）を添えて拒否する。
    assertNoFixInFlight(paths, args.pr);
    // Only a round's sync (or a take-over, or cleanup) removes one its
    // session left behind, and the round then discards what it made.
    // セッションが放置したものを除くのは各周期の sync、監視の引継ぎ、または cleanup だけで、その後の周期がそこに残った作業を破棄する。
    if (readFixMarker(paths)) {
      throw new Error(
        `an earlier attempt of PR #${args.pr}'s fix was left behind; the round's sync removes it first.`,
      );
    }
    assertRoundToFix(paths, args.pr, state.lastKnownHeadSha, task);
    const attempt: AutofixPrFixAttempt = {
      version: 1,
      attempt: args.attempt,
      task,
      head: state.lastKnownHeadSha,
      startedAt: new Date().toISOString(),
    };
    atomicWriteFileSync(
      paths.fixPath,
      `${JSON.stringify(attempt, null, 2)}\n`,
      NO_FOLLOW,
    );
    return { ...attempt, marker: paths.fixPath };
  });
}

export interface FixEndArgs {
  pr: number;
  attempt: string;
  task?: string;
  /** The session ends an attempt no round claims (a launch that failed):
   * the marker goes, and the round's snapshot stays for the round. */
  // 起動失敗などどの周期も引き取らない試行は、セッションが終了させる。
  // マーカーを除き、周期のスナップショットはその周期用に残す。
  abandon?: boolean;
}

// 【補足】fix-end の結果はユニオン型（どちらか一方の形）。lostSnapshot: true を持つかどうかで呼び出し側
// （スキル）が「周期を続行する」か「次の周期に任せる」かを判断する。
export type FixEndResult =
  | {
      attempt: string;
      head: string;
      startedAt: string;
      /** The snapshot of the round the attempt belongs to. */
      // この試行が属する周期のスナップショット。
      snapshot: string;
      /** The `roundId` recorded on the claimed snapshot (if present). */
      // 引き取ったスナップショットに記録されている roundId。
      // 存在する場合だけ使う。
      roundId?: string;
      brief: string;
    }
  /** Not claimed: the round's snapshot is gone, so no round goes on from
   * the attempt. Its marker is left to go stale, and the round after it
   * discards and redoes the fix. */
  // 周期のスナップショットがすでに消えていれば、試行を引き取って続行できる周期はない。
  // マーカーは古くなるまで残し、次の周期で修正を破棄してやり直す。
  | { attempt: string; lostSnapshot: true };

// 【補足】fix-end の本体。
// 1. マーカーの attempt ID が引数と一致するか確認（不一致なら既に破棄済み）。
// 2. abandon でなければ snapshot.json を fix-snapshot.json へリネームして「引き取り」、
//    後続の試行が同じスナップショットから再開しないようにする。
// 3. マーカーを削除し、スナップショットの roundId と依頼文（brief）のパスを返す。
// マーカー削除より先にリネームするのは、途中で失敗しても次の sync が後始末できる状態を保つため。
export function runFixEnd(args: FixEndArgs): FixEndResult {
  assertAttemptId(args.attempt);
  const paths = autofixPrPaths(resolveWatchRoot(args.pr), args.pr);
  return withWatchLock(paths, args.pr, () => {
    const state = requireState(paths.statePath, args.pr);
    assertWatching(state, args.task);
    const marker = readFixMarker(paths);
    if (marker?.attempt?.attempt !== args.attempt) {
      throw new Error(
        `attempt ${args.attempt} of PR #${args.pr}'s fix is not in flight: ` +
          `it was abandoned, or a later round discarded it.`,
      );
    }
    // The round's snapshot, claimed: no later attempt starts from it. Its
    // `--no-reply` and instructions are the session's to say, from what
    // `schedule` printed it, not this file's. Moved before the marker goes,
    // so a move that fails leaves the attempt to the next round's sync.
    // この周期のスナップショットを引き取った後は、後の試行がそこから開始しない。
    // --no-reply と指示はこのファイルから求めず、schedule の出力からセッションが伝える。
    // マーカーを除く前に移動するので、移動に失敗すれば次の周期の sync が処理できるよう試行が残る。
    const snapshot = fixSnapshotPath(paths, args.pr);
    if (!args.abandon) {
      // Gone, the attempt has no round to go on from: it is left to go
      // stale, and the round after it discards and redoes it.
      // すでに消えていれば試行から続行できる周期がないため、古くなるまで残し、次の周期が破棄してやり直す。
      if (!isRegularFile(paths.snapshotPath)) {
        return { attempt: args.attempt, lostSnapshot: true };
      }
      rmSync(snapshot, { force: true, recursive: true });
      renameSync(paths.snapshotPath, snapshot);
    }
    rmSync(paths.fixPath, { force: true });
    let roundId: string | undefined;
    if (!args.abandon && isRegularFile(snapshot)) {
      try {
        const parsed = JSON.parse(readFileSync(snapshot, 'utf8')) as {
          roundId?: unknown;
        } | null;
        if (typeof parsed?.roundId === 'string' && parsed.roundId.length > 0) {
          roundId = parsed.roundId;
        }
      } catch {
        // Leave roundId omitted when the claimed snapshot cannot be parsed.
        // 引き取ったスナップショットを解析できなければ roundId を省略する。
      }
    }
    return {
      attempt: marker.attempt.attempt,
      head: marker.attempt.head,
      startedAt: marker.attempt.startedAt,
      snapshot,
      ...(roundId ? { roundId } : {}),
      brief: briefPath(paths, args.pr),
    };
  });
}

const ATTEMPT_OPTION = {
  type: 'string',
  demandOption: true,
  requiresArg: true,
  describe: 'The id the session opened the attempt with',
} as const;

export const fixStartCommand: CommandModule = {
  command: 'fix-start <pr>',
  describe:
    'Open the attempt of a background fix agent (run by the session as it launches the agent)',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('attempt', ATTEMPT_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runFixStart({
          pr: Number(argv['pr']),
          attempt: String(argv['attempt']),
        }),
      ),
    );
  },
};

export const fixEndCommand: CommandModule = {
  command: 'fix-end <pr>',
  describe:
    "Claim a background fix's attempt once its agent ended, and print what the rest of the round needs",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('attempt', ATTEMPT_OPTION)
      .option('task', TASK_OPTION)
      .option('abandon', {
        type: 'boolean',
        default: false,
        describe:
          "End an attempt no round claims (run by the session): remove the marker, keep the round's snapshot",
      }),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runFixEnd({
          pr: Number(argv['pr']),
          attempt: String(argv['attempt']),
          task: taskArg(argv),
          abandon: Boolean(argv['abandon']),
        }),
      ),
    );
  },
};
