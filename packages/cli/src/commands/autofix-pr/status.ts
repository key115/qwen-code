/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr status`: what each watch of this clone recorded, read from
// its files alone — no lock and no GitHub call — so `/autofix-pr status` and
// `/autofix-pr resume` see every watch, whichever session owns it.
// qwen autofix-pr status は各監視が記録した状態を、ロックも GitHub への問い合わせも使わずクローン内のファイルだけから読む。
// /autofix-pr status と /autofix-pr resume は所有セッションを問わずすべての監視を確認できる。

// 【補足】このファイルの役割: `qwen autofix-pr status [pr]` サブコマンドの実装。
// - packages/cli/src/commands/autofix-pr.ts が statusCommand をサブコマンドとして登録する。
// - runStatus() は packages/cli/src/serve/routes/autofix-pr-watches.ts（デーモンの HTTP ルート）からも
//   git: false / session: null で呼ばれ、Web Shell の監視一覧の元データになる。
// - バンドルスキル packages/core/src/skills/bundled/autofix-pr/SKILL.md は、このコマンドが出力する JSON を読んで状況を判断する。
// - state.ts が決める .qwen/tmp/autofix-pr-<PR>-*.json などのファイルを読むだけで、ロック取得・GitHub API 呼び出し・
//   状態の書き換えは一切しない（読み取り専用）。
// - 関連: state.ts（状態ファイルの形式とパス）、cleanup.ts（unsavedWork）、worktree.ts（git の信頼性検査）、
//   fix.ts（バックグラウンド修正エージェントのマーカー）、schedule.ts（監視間隔の既定値）。

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandModule } from 'yargs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { unsavedWork } from './cleanup.js';
import {
  untrustedCheckoutGit,
  untrustedGitfile,
  untrustedSubmodules,
} from './worktree.js';
import { DEFAULT_EVERY } from './schedule.js';
import {
  assertPositiveInteger,
  autofixPrPaths,
  cloneWorktreeRoots,
  currentSessionId,
  isRegularFile,
  MAX_PUSHES,
  readGateCursor,
  readState,
  sameRepository,
  statePaths,
  trustAnchor,
  vouchedScanRoots,
  type AutofixPrGateCursor,
  type AutofixPrWatchOptions,
  type NeedsHumanItem,
} from './state.js';
import { fixInFlight, fixSnapshotPath, readFixMarker } from './fix.js';

// 【補足】1 つの監視（watch: 1 つの PR を自動修正のために定期チェックする設定）について、
// status が JSON で返す 1 要素の形。Java の DTO に近いが、TypeScript の interface は実行時には存在しない
// 型チェック専用の宣言。`string | null` のようなユニオン型で「値がない」状態を型として明示している。
export interface WatchStatus {
  pr: number;
  repo: string;
  host: string;
  url: string;
  headRefName: string;
  pushTarget: string;
  headSha: string;
  pushes: number;
  maxPushes: number;
  /** The session that owns the watch; '' when prepared outside one. */
  // 監視を所有するセッション。
  // セッション外で準備された場合は空文字列。
  session: string;
  /** When `prepare` made the watch, or null for one from before it said. */
  // prepare が監視を作った時刻。
  // この時刻の記録に対応する前に作ったものは null。
  preparedAt: string | null;
  thisSession: boolean;
  /** The last run of the watch's own gate (one with its session) that read
   * the PR, or null before the first. */
  // この監視のセッションで動く gate が最後に PR を読んだ時刻。
  // 初回の前は null。
  lastCheck: string | null;
  /** `lastCheck` is within two of the watch's intervals: a gate, of this
   * session or another, is likely still running. */
  // lastCheck が監視間隔の2回分以内なら、このセッションまたは別のセッションの gate がまだ動いている可能性が高い。
  checkedRecently: boolean;
  /** The last round's prepared snapshot, or null before the first. */
  // 直近の周期で準備したスナップショット。
  // 初回の前は null。
  lastRound: string | null;
  /** The PR was merged or closed when the gate last read it, and the watch
   * was not cleaned up. As of `lastCheck`: the PR may have been reopened. */
  // gate が最後に PR を読んだ時点でマージ済みかクローズ済みだが、監視は後片付けされていないことを示す。
  // lastCheck 時点の情報なので、その後再開している可能性がある。
  stopped: 'merged' | 'closed' | null;
  /** The scheduled task `schedule` recorded; null for `--once`. */
  // schedule が記録した定期タスク。
  // --once の場合は null。
  watch: AutofixPrWatchOptions | null;
  /** A `cleanup` that kept the worktree ended the watch: when and why. */
  // 作業ツリーを残して cleanup が監視を終了した日時と理由。
  ended: { at: string; reason: string } | null;
  needsHuman: NeedsHumanItem[];
  worktreePath: string;
  worktreeExists: boolean;
  /** `prepare --in-place`: the watch fixes in the user's own checkout
   * (`worktreePath`), so `worktreeWork` is what that checkout holds. */
  // prepare --in-place では利用者自身のチェックアウト worktreePath で修正する。
  // worktreeWork はそのチェックアウトにある作業を示す。
  inPlace: boolean;
  /** Every git directory a command in the worktree reads — its own and
   * each checked-out submodule's — is one the clone keeps, outside the
   * worktree; read from the files (Section 6.12 of the design). */
  // 作業ツリー内のコマンドが参照するすべての Git ディレクトリ（作業ツリー自身とチェックアウト済みの各サブモジュール）が、そのツリーの外でクローン自身の管理下にあるかをファイルから確認する。
  // 設計の第6.12節を参照。
  gitTrusted: boolean;
  /** What the worktree (or its branch) holds that the PR does not, as
   * `cleanup` judges it without asking the remote, or null. A round that
   * starts on it discards it. */
  // 作業ツリーまたはそのブランチにあり、PR にない作業。
  // リモートには問い合わせず cleanup と同じ基準で判定し、なければ null。
  // ここから周期を開始するとその作業は破棄される。
  worktreeWork: string | null;
  /** The attempt of a fix agent run in the background, or null: while
   * `fresh` it has not ended — its agent works in the worktree, or has
   * ended (finished or stopped) and the round may still claim it — and the
   * round's helpers refuse; otherwise its session left it behind (Section 6.14). */
  // バックグラウンドの修正エージェントの試行。
  // なければ null。
  // fresh の間は、エージェントが作業中か、完了・停止後に周期がまだ結果を引き取れる状態なので、周期のヘルパーは拒否する。
  // それ以外ならセッションが残していった試行（第6.14節）。
  fix: {
    attempt: string | null;
    startedAt: string | null;
    fresh: boolean;
  } | null;
}

// 【補足】runStatus() の戻り値全体。`unreadable?:` の `?` は省略可能プロパティで、問題があったときだけ作られる。
export interface StatusOutcome {
  /** When this was read, for comparing `lastCheck` with. */
  // lastCheck と比較する、今回の読み取り時刻。
  now: string;
  watches: WatchStatus[];
  /** State files that could not be read, with the reason. */
  // 読み取れなかった状態ファイルと、その理由。
  unreadable?: Array<{ pr: number; error: string }>;
}

// The name `autofixPrPaths` gives it: no leading zero.
// autofixPrPaths が付ける名前には先頭のゼロがない。
const STATE_FILE_RE = /^autofix-pr-([1-9]\d*)-state\.json$/;

/** The gate cursor of this watch, or null. The cursor outlives a watch
 * (`cleanup` keeps it), so it may be another repository's PR of the same
 * number, or what the gate saw before this watch was prepared — a PR
 * closed then, and reopened since; one that cannot be read says nothing
 * about the watch. */
// この監視の gate カーソル。
// なければ null。
// cleanup が残すため監視より長く存続し、別のリポジトリにある同じ番号の PR のものや、今回の監視の準備前（当時は閉じていて後で再び開いたなど）の情報の場合がある。
// 読めないカーソルは監視について何も示さないので null として扱う。
function cursorOf(
  path: string,
  state: { host: string; owner: string; repo: string; preparedAt?: string },
): AutofixPrGateCursor | null {
  try {
    const cursor = isRegularFile(path) ? readGateCursor(path) : null;
    if (!cursor || !sameRepository(cursor, state)) return null;
    if (
      state.preparedAt !== undefined &&
      statSync(path).mtimeMs < Date.parse(state.preparedAt)
    ) {
      return null;
    }
    return cursor;
  } catch {
    return null;
  }
}

// 【補足】ISO 8601 形式の時刻 2 つのうち新しい方を返す。片方が null ならもう片方を返す
// （`??` は左辺が null/undefined のときだけ右辺を使う Null 合体演算子）。
function latest(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

// 【補足】fix.ts が書く修正エージェントのマーカーを読み、WatchStatus.fix を組み立てる。
// fresh は fixInFlight() が非 null、つまり試行がまだ実行中か、周期による引き取り待ちであることを示す。
// `ReturnType<typeof autofixPrPaths>` は「関数 autofixPrPaths の戻り値の型」を取り出すユーティリティ型で、
// 型を別途宣言せずに再利用するための TypeScript 固有の書き方。
function fixOf(
  paths: ReturnType<typeof autofixPrPaths>,
  now: number,
): WatchStatus['fix'] {
  const marker = readFixMarker(paths);
  if (!marker) return null;
  return {
    attempt: marker.attempt?.attempt ?? null,
    startedAt: marker.attempt?.startedAt ?? null,
    fresh: fixInFlight(paths, now) !== null,
  };
}

// 【補足】ファイルの最終更新時刻（mtime）を ISO 文字列で返す。存在しない・読めない場合は null。
// checked/snapshot ファイルの mtime を「最後に gate が実行された時刻」「最後に周期を準備した時刻」として使う。
function modifiedAt(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

// 【補足】status の本体。処理の流れ:
//   1. 走査対象の作業ツリー（args.roots → args.root → cloneWorktreeRoots() の優先順）を決め、
//      vouchedScanRoots() で本当にこのクローンに属するものだけに絞る。
//   2. 各ルートの .qwen/tmp から状態ファイル名を探し、PR 番号 → ルートの対応表（rootByPr）を作る。
//   3. PR 番号の昇順に状態ファイルを読み、gate カーソル・最終チェック時刻・作業ツリーの有無・
//      git の信頼性・未保存の作業・修正エージェントの状態を集めて WatchStatus にする。
//   4. 読めなかった PR は例外で全体を止めず、unreadable に理由付きで積む。
// 引数はオブジェクト 1 つで受ける（Java のオーバーロードや名前付き引数の代わりによく使う TypeScript の書き方）。
export function runStatus(args: {
  pr?: number;
  /** false skips `worktreeWork` (null), a git scan of the worktree. */
  // false なら git で作業ツリーを走査する worktreeWork を省略し、null にする。
  work?: boolean;
  /** false runs no git command at all: `worktreeWork` is null and
   * `gitTrusted` false, unchecked. The daemon's listing runs on its own
   * thread, where a git command that hangs would hold every request. */
  // false なら git コマンドを一切実行しない。
  // worktreeWork は null、gitTrusted は未確認の false。
  // デーモンの一覧処理はデーモン自身のスレッド上で動くため、git がハングするとすべての要求が止まってしまう。
  git?: boolean;
  /** Scan only this worktree's `.qwen/tmp`, not the whole clone. By default
   * every worktree of the clone is scanned, so a watch is found whichever of
   * them holds it. */
  // クローン全体ではなく、この作業ツリーの .qwen/tmp だけを走査する。
  // 既定ではクローンの全作業ツリーを調べ、どこにあっても監視を見つけられる。
  root?: string;
  /** Scan exactly these worktrees' `.qwen/tmp`, running no git command to
   * find them: the daemon enumerates the clone's worktrees itself, on its
   * own short timeout, and passes them here. Takes precedence over `root`. */
  // 指定した作業ツリーの .qwen/tmp だけを走査し、列挙のための git コマンドは呼ばない。
  // デーモン自身が短い制限時間で作業ツリーを列挙し、ここに渡す。
  // root より優先される。
  roots?: string[];
  /** Whose watches are `thisSession`: by default, the session this runs in
   * (`QWEN_CODE_SESSION_ID`); null for none. */
  // どの監視を thisSession とするかを指定する。
  // 既定は実行中のセッション（QWEN_CODE_SESSION_ID）で、null は該当なし。
  session?: string | null;
}): StatusOutcome {
  if (args.pr !== undefined) assertPositiveInteger(args.pr, 'PR number');
  const roots =
    args.roots ??
    (args.root !== undefined ? [args.root] : cloneWorktreeRoots());
  // Only genuine, non-nested worktrees of this clone are read: a watch
  // worktree's own `.qwen/tmp` or a foreign repository at a stale entry must
  // not forge a watch.
  // このクローン自身に属し、他の作業ツリーの中に入れ子になっていない本物の作業ツリーだけを読む。
  // 監視用作業ツリー内の .qwen/tmp や、古い記録のパスにある別のリポジトリを正当な監視として扱わない。
  const scanRoots = vouchedScanRoots(roots);
  const primary = scanRoots[0];
  // The worktree whose `.qwen/tmp` holds each PR's state. Git forbids one
  // branch in two worktrees, so a PR's watch lives in at most one; a stale
  // state file left in another loses to the one with a live worktree.
  // PR ごとの状態を .qwen/tmp に格納している作業ツリー。
  // git は同じブランチを2つの作業ツリーで同時に使えないので、1つの PR の監視は最大1か所にある。
  // 別の場所に残った古い状態より、実在する作業ツリーの側を選ぶ。
  const rootByPr = new Map<number, string>();
  for (const root of scanRoots) {
    const tmp = join(root, '.qwen', 'tmp');
    let found: number[];
    try {
      found = (existsSync(tmp) ? readdirSync(tmp) : [])
        .map((name) => STATE_FILE_RE.exec(name)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .filter((n) => args.pr === undefined || n === args.pr);
    } catch (err) {
      // The primary root's read failure is a real diagnostic, not an empty
      // listing — surface it. A sibling worktree's `.qwen/tmp` may be a
      // regular file or inaccessible (ENOTDIR/EACCES); that root holds no
      // readable watch, and one bad sibling must not abort the listing of
      // every other worktree's watches (a 500 for the whole clone via daemon).
      // 主ルートの読み取り失敗は空の一覧と区別し、診断として報告する。
      // 別の作業ツリーの .qwen/tmp が通常ファイルかアクセス不能（ENOTDIR/EACCES）なら、そのルートに読める監視がないとして扱う。
      // 1件の問題で他の全作業ツリーの一覧まで失敗し、デーモンからクローン全体に 500 を返さないようにする。
      if (root === primary) throw err;
      continue;
    }
    for (const pr of found) {
      // 【補足】同じ PR の状態ファイルが複数のルートにある場合は先に見つけた方を使うが、
      // 先の方の作業ツリーが消えていて後の方が実在するなら、後者に差し替える。
      const prev = rootByPr.get(pr);
      if (
        prev === undefined ||
        (!existsSync(autofixPrPaths(prev, pr).worktreePath) &&
          existsSync(autofixPrPaths(root, pr).worktreePath))
      ) {
        rootByPr.set(pr, root);
      }
    }
  }
  const numbers = [...rootByPr.keys()].sort((a, b) => a - b);
  // 【補足】args.session が undefined（未指定）なら現在のセッション ID を使い、null なら「どのセッションでもない」と扱う。
  // TypeScript では undefined と null を別の値として区別できる点が Java と異なる。
  const session =
    args.session === undefined ? currentSessionId() : args.session;
  const now = Date.now();
  const outcome: StatusOutcome = {
    now: new Date(now).toISOString(),
    watches: [],
  };
  for (const pr of numbers) {
    const root = rootByPr.get(pr)!;
    const paths = autofixPrPaths(root, pr);
    try {
      if (!isRegularFile(paths.statePath)) {
        throw new Error(`${paths.statePath} is not a regular file`);
      }
      const state = readState(paths.statePath);
      if (!state) continue;
      // Every helper finds a watch by its file's number.
      // どのヘルパーも、ファイルの番号から監視を特定する。
      if (state.prNumber !== pr) {
        throw new Error(
          `${paths.statePath} is the state of PR #${state.prNumber}`,
        );
      }
      const cursor = cursorOf(paths.gatePath, state);
      const lastCheck = isRegularFile(paths.checkedPath)
        ? modifiedAt(paths.checkedPath)
        : null;
      const every = state.watch?.every ?? DEFAULT_EVERY;
      const watchPaths = statePaths(root, state);
      outcome.watches.push({
        pr,
        repo: `${state.owner}/${state.repo}`,
        host: state.host,
        url: `https://${state.host}/${state.owner}/${state.repo}/pull/${pr}`,
        headRefName: state.headRefName,
        pushTarget: state.pushTarget,
        headSha: state.lastKnownHeadSha,
        pushes: state.pushCount ?? 0,
        maxPushes: MAX_PUSHES,
        session: state.sessionId,
        preparedAt: state.preparedAt ?? null,
        thisSession: state.sessionId === session,
        lastCheck,
        // 【補足】every は分単位の監視間隔。2 間隔分（ミリ秒換算で 2 * every * 60_000）以内にチェックがあれば
        // 「最近チェックされた」と判定する。`60_000` の `_` は数値の桁区切りで、値は 60000。
        checkedRecently:
          lastCheck !== null &&
          now - Date.parse(lastCheck) < 2 * every * 60_000,
        // A claimed attempt took its round's snapshot.
        // 引き取られた試行は、その周期のスナップショットを持っていく（取った）。
        // 【補足】fix-end が snapshot.json を fix-snapshot.json へ移すため（fix.ts の fixSnapshotPath()）、両方の mtime の新しい方を見る。
        lastRound: latest(
          modifiedAt(paths.snapshotPath),
          modifiedAt(fixSnapshotPath(paths, pr)),
        ),
        stopped: cursor?.stopped ?? null,
        watch: state.watch ?? null,
        ended: state.ended ?? null,
        needsHuman: state.needsHuman ?? [],
        // The recorded path goes stale when the clone moves; this one does
        // not — except an in-place watch's, which is the user's checkout
        // the state names, not a path the PR number derives.
        // クローンの場所が変わると記録のパスは古くなるが、ここで求めるパスは引き続き使える。
        // ただし in-place の場合は PR 番号から導かず、状態が指す利用者自身のチェックアウトを使う。
        worktreePath: watchPaths.worktreePath,
        worktreeExists: existsSync(watchPaths.worktreePath),
        inPlace: state.inPlace === true,
        // Trust is anchored to the genuine clone recorded for the watch, never
        // to a discovered worktree whose `.git` a round's code could rewrite.
        // Only asked when git checks run — the daemon's `git: false` listing
        // runs no git.
        // 信頼の基準は監視に記録された元のクローン。
        // 発見した作業ツリーの .git が周期内のコードで変更され得るため、そちらを基準にしない。
        // Git の検証を行う場合だけ参照し、デーモンの git: false の一覧では git を実行しない。
        gitTrusted:
          args.git !== false &&
          existsSync(watchPaths.worktreePath) &&
          ((state.inPlace
            ? untrustedCheckoutGit(watchPaths.worktreePath, trustAnchor(state))
            : untrustedGitfile(watchPaths.worktreePath, trustAnchor(state))) ??
            untrustedSubmodules(
              watchPaths.worktreePath,
              trustAnchor(state),
            )) === null,
        worktreeWork:
          args.work === false || args.git === false
            ? null
            : unsavedWork(
                watchPaths,
                [state.lastKnownHeadSha, ...state.pushedShas],
                undefined,
                trustAnchor(state),
                state.inPlace === true,
              ),
        fix: fixOf(paths, now),
      });
    } catch (err) {
      const message = (err as Error).message;
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。unreadable 配列を初回だけ作る。
      (outcome.unreadable ??= []).push({
        pr,
        // Whatever went wrong, it names the file and the way out.
        // 何が失敗しても、対象のファイルと復旧方法を示す。
        error: message.includes('cleanup')
          ? message
          : `${paths.statePath}: ${message}; \`qwen autofix-pr cleanup ${pr} --force\` discards it.`,
      });
    }
  }
  return outcome;
}

// 【補足】yargs のサブコマンド定義。`qwen autofix-pr status [pr] [--no-work]` を受け取り、
// runStatus() の結果を 1 行の JSON として標準出力に書く（人が読む表ではなく、スキルや UI が機械的に読む前提）。
export const statusCommand: CommandModule = {
  command: 'status [pr]',
  describe:
    "List this clone's watches from their files: head, pushes, owning session, last check and round, and what needs a human",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        describe: 'Only this PR',
      })
      .option('work', {
        type: 'boolean',
        default: true,
        describe:
          'Say what each worktree holds that the PR does not (--no-work skips that git scan, for a quick ownership check)',
      }),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runStatus({
          pr: argv['pr'] === undefined ? undefined : Number(argv['pr']),
          work: argv['work'] !== false,
        }),
      ),
    );
  },
};
