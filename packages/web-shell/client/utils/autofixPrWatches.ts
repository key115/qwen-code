/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '../daemon/workspace/types';

// 【補足】このファイルの役割: `/autofix-pr`（PR の CI 失敗やレビュー指摘をエージェントが自動修正し続ける機能）の
// 「監視（watch）」状態を UI 向けに解釈する純粋関数群。
// 仕組みの概要: `qwen autofix-pr schedule` が PR ごとに定期実行タスク（scheduled task）を作り、
// そのタスクが一定間隔で `/autofix-pr tick ...` を実行して PR を確認し、必要なら修正エージェントを起動する。
// このファイルでは:
// - スケジュールタスクのプロンプトから対象 PR を解析し、どの監視に対応するかを判定する
// - 監視の状態（phase）を決め、バッジ表示用に集計する
// - 開始・再開・停止用のスラッシュコマンド文字列を組み立てる
// - PR の URL を正規化し、複数ワークスペースの監視を PR ごとに索引化する
// 主な呼び出し元: hooks/useAutofixPrWatches.ts、components/autofixPr/*、
// components/dialogs/AutofixPrWatchesDialog.tsx・StartAutofixPrDialog.tsx・ScheduledTasksDialog.tsx、
// components/SessionPrBadge.tsx、components/sidebar/WebShellSidebar.tsx。

/** What the prompt of a watch's scheduled task names (`qwen autofix-pr
 * schedule` writes `Run /autofix-pr tick <owner>/<repo>#<n> [--task <id>]…`).
 * （監視のスケジュールタスクのプロンプトが指している内容。`qwen autofix-pr schedule` は
 * `Run /autofix-pr tick <owner>/<repo>#<n> [--task <id>]…` という文を書き込む） */
export interface AutofixPrTick {
  /** `<owner>/<repo>`. （リポジトリ名 `<owner>/<repo>`） */
  repo: string;
  pr: number;
  task?: string;
}

const TICK_RE =
  /^Run \/autofix-pr tick ([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})(?: --task ([0-9a-f]{12}))?(?=\s|$)/;

// 【補足】プロンプト文字列を解析して { repo, pr, task } を返す。形式に合わなければ null。
// PR 番号は 1〜10 桁、タスク ID は 12 桁の 16 進数。
export function parseAutofixPrTick(prompt: string): AutofixPrTick | null {
  const match = TICK_RE.exec(prompt);
  if (!match) return null;
  const pr = Number(match[2]);
  if (!Number.isSafeInteger(pr)) return null;
  return {
    repo: match[1]!,
    pr,
    ...(match[3] ? { task: match[3] } : {}),
  };
}

/**
 * The watch a scheduled task drives, among the watches of its workspace's
 * clone. `stale` as the task's gate judges it: the watch ended, records no
 * task where the task has an id, or records another task — one a later
 * `schedule` replaced. Such a task stops at its next fire.
 *
 * 日本語
 * スケジュールタスクが駆動している監視を、そのワークスペースのクローンの監視一覧から探す。
 * `stale`（古い）はタスク側のゲートと同じ基準で判定する: 監視が終了している、タスクが ID を持つのに
 * 監視側にタスクの記録がない、または別のタスク（後の `schedule` で置き換えられたもの）が記録されている。
 * そのようなタスクは次に起動したときに停止する。
 */
export function watchOfTask(
  prompt: string,
  watches: readonly DaemonAutofixPrWatch[] | undefined,
): { watch: DaemonAutofixPrWatch; stale: boolean } | null {
  const tick = parseAutofixPrTick(prompt);
  if (!tick || !watches) return null;
  const watch = watches.find(
    (candidate) =>
      candidate.pr === tick.pr &&
      candidate.repo.toLowerCase() === tick.repo.toLowerCase(),
  );
  if (!watch) return null;
  const recorded = watch.watch?.task;
  return {
    watch,
    stale:
      watch.ended !== null ||
      (tick.task !== undefined && watch.watch === null) ||
      // A task with no id predates task ids: once one is recorded, it is
      // not the one recorded either.
      // ID を持たないタスクは、タスク ID 導入前のもの。ID が記録された後は、それも記録された
      // タスクではない（＝古い）とみなす。
      (recorded !== undefined && recorded !== tick.task),
  };
}

/** Where a watch is, the first that holds in this order. （監視の状態。この並び順で最初に当てはまるものになる） */
export type AutofixPrWatchPhase =
  /** The gate saw the PR merged or closed: only a cleanup is left. （ゲートが PR のマージ/クローズを確認した。残るは後片付けのみ） */
  | 'merged'
  | 'closed'
  /** A `cleanup` that kept the worktree ended it. （worktree を残す `cleanup` によって終了した） */
  | 'ended'
  /** No task drives it: a `--once` check's state, or a watch whose
   * scheduling did not finish.
   * （駆動するタスクがない。`--once` で 1 回だけ確認した状態、またはスケジュール設定が完了しなかった監視） */
  | 'unscheduled'
  /** A fix agent works in the background, or its round has yet to claim it. （修正エージェントがバックグラウンドで作業中、またはその回がまだ引き受けていない） */
  | 'fixing'
  /** A background fix its session left behind: the next round redoes it. （セッションが置き去りにしたバックグラウンド修正。次の回でやり直す） */
  | 'abandonedFix'
  /** Its gate checked the PR within two intervals. （ゲートが直近 2 間隔以内に PR を確認した） */
  | 'watching'
  /** No check that recent: its session is gone or not running its task. （最近の確認がない。セッションが消えたか、タスクを実行していない） */
  | 'idle';

// 【補足】監視レコードから状態を決める。上の型定義の順に条件を判定する。
export function watchPhase(watch: DaemonAutofixPrWatch): AutofixPrWatchPhase {
  if (watch.stopped) return watch.stopped;
  if (watch.ended) return 'ended';
  if (!watch.watch) return 'unscheduled';
  if (watch.fix?.fresh) return 'fixing';
  if (watch.fix) return 'abandonedFix';
  return watch.checkedRecently ? 'watching' : 'idle';
}

/** What stops a watch in the session that owns it, as a user types it. （監視を所有するセッションで、それを止めるコマンド。ユーザーが入力する形で返す） */
export function stopCommand(watch: Pick<DaemonAutofixPrWatch, 'pr'>): string {
  return `/autofix-pr stop ${watch.pr}`;
}

/** What resumes an existing watch in the current session, as a user types it. （既存の監視を現在のセッションで再開するコマンド。ユーザーが入力する形で返す） */
export function resumeCommand(watch: Pick<DaemonAutofixPrWatch, 'pr'>): string {
  return `/autofix-pr resume ${watch.pr}`;
}

/** Allowed `--every` intervals accepted by `qwen autofix-pr schedule` (minutes). （`qwen autofix-pr schedule` が受け付ける `--every` の間隔（分）） */
export const AUTOFIX_PR_WATCH_INTERVALS = [1, 2, 5, 10, 15, 30, 60] as const;

// 【補足】間隔の既定値（分）。既定値と同じなら再開コマンドに --every を付けない。
export const DEFAULT_AUTOFIX_PR_WATCH_EVERY = 2;

export function isValidAutofixPrWatchInterval(minutes: number): boolean {
  return (
    Number.isInteger(minutes) &&
    (AUTOFIX_PR_WATCH_INTERVALS as readonly number[]).includes(minutes)
  );
}

export type AutofixPrStartMode = 'watch' | 'once';

export interface AutofixPrStartOptions {
  pr: string | number;
  mode?: AutofixPrStartMode;
  /** Restart an existing in-place watch as a scheduled watch (`--in-place --watch`). （既存の in-place 監視を、スケジュール付き監視として再開する） */
  inPlaceWatch?: boolean;
  /** Polling interval in minutes (watch mode only; must be in `AUTOFIX_PR_WATCH_INTERVALS`). （確認間隔（分）。watch モードのみ有効で、`AUTOFIX_PR_WATCH_INTERVALS` のいずれかであること） */
  every?: number;
  /** Suppress public PR comments (`--no-reply`). （PR への公開コメントを抑止する） */
  noReply?: boolean;
  /** Optional guidance appended to the command. （コマンドの末尾に付ける任意の追加指示） */
  instructions?: string;
}

/** Build the `/autofix-pr …` slash command for starting or re-starting a PR fix. （PR 修正の開始・再開用の `/autofix-pr …` スラッシュコマンドを組み立てる） */
// 【補足】例: { pr: 123, every: 5, noReply: true, instructions: "テストを優先" }
//   → "/autofix-pr 123 --every 5 --no-reply テストを優先"
// 不正な間隔は黙って無視する。追加指示の改行・連続空白は 1 つの空白にまとめる（1 行のコマンドにするため）。
export function buildAutofixPrStartCommand(
  options: AutofixPrStartOptions,
): string {
  const target = String(options.pr).trim();
  const parts = ['/autofix-pr', target];
  if (options.inPlaceWatch) {
    parts.push('--in-place', '--watch');
    if (
      options.every !== undefined &&
      isValidAutofixPrWatchInterval(options.every)
    ) {
      parts.push('--every', String(options.every));
    }
  } else {
    const mode = options.mode ?? 'watch';
    if (mode === 'once') {
      parts.push('--once');
    } else if (
      options.every !== undefined &&
      isValidAutofixPrWatchInterval(options.every)
    ) {
      parts.push('--every', String(options.every));
    }
  }
  if (options.noReply) {
    parts.push('--no-reply');
  }
  const instructions = options.instructions?.replace(/\s+/g, ' ').trim();
  if (instructions) {
    parts.push(instructions);
  }
  return parts.join(' ');
}

/**
 * Build the restart command for an existing `ended` or `unscheduled` watch,
 * preserving `--in-place --watch` for in-place watches plus any recorded
 * interval (`--every`), reply opt-out (`--no-reply`), and instructions.
 *
 * 日本語
 * `ended` または `unscheduled` 状態の既存監視を再開するコマンドを組み立てる。in-place 監視なら
 * `--in-place --watch` を保ち、記録されている間隔（`--every`）、返信の抑止（`--no-reply`）、追加指示も引き継ぐ。
 */
export function buildAutofixPrRestartCommand(
  watch: Pick<DaemonAutofixPrWatch, 'url' | 'pr' | 'inPlace' | 'watch'>,
): string {
  const config = watch.watch;
  return buildAutofixPrStartCommand({
    pr: watch.url || watch.pr,
    ...(watch.inPlace ? { inPlaceWatch: true } : {}),
    ...(config && config.every !== DEFAULT_AUTOFIX_PR_WATCH_EVERY
      ? { every: config.every }
      : {}),
    ...(config && config.reply === false ? { noReply: true } : {}),
    ...(config?.instructions ? { instructions: config.instructions } : {}),
  });
}

/** Normalize an optional workspace cwd, treating empty/whitespace strings as absent. （任意のワークスペース cwd を正規化する。空文字や空白のみは「なし」として扱う） */
export function nonEmptyCwd(cwd?: string): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed ? trimmed : undefined;
}

// 【補足】PR の URL パス "/owner/repo/pull/123"（後ろに "/files" 等が続いてもよい）と、
// 番号だけの入力 "#123" / "123" を認識する正規表現。
const PR_URL_PATH_RE = /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?=[/.]|$)/i;
const BARE_PR_NUMBER_RE = /^#?([1-9]\d*)$/;

/**
 * Canonical `host/owner/repo#number` key for a GitHub-style pull request URL.
 * Returns null for non-http(s) URLs or paths that do not name a PR.
 *
 * 日本語
 * GitHub 形式の PR URL から、正規化したキー `host/owner/repo#number` を作る。
 * http(s) 以外の URL や、PR を指していないパスでは null を返す。
 * 【補足】例: "https://GitHub.com/Foo/Bar/pull/12/files" → "github.com/foo/bar#12"。
 * 大文字小文字や末尾のパスの違いを吸収し、同じ PR を同じキーで引けるようにする。
 */
export function normalizePrUrlKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const pr = Number(match[3]);
  if (!Number.isSafeInteger(pr)) return null;
  return `${parsed.host.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${pr}`;
}

export type ParsedAutofixPrInput =
  | { kind: 'url'; url: string; number: number }
  | { kind: 'number'; number: number };

/** Parse a user-typed PR URL or bare `#N` / `N` PR reference. （ユーザーが入力した PR の URL、または番号だけの `#N` / `N` を解析する） */
// 【補足】URL の場合は "https://host/owner/repo/pull/N" の形に整えて返す（余分なパスやクエリを除去）。
export function parseAutofixPrInput(raw: string): ParsedAutofixPrInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = BARE_PR_NUMBER_RE.exec(trimmed);
  if (bare) {
    const number = Number(bare[1]);
    return Number.isSafeInteger(number) ? { kind: 'number', number } : null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return {
    kind: 'url',
    url: `${parsed.origin}/${match[1]}/${match[2]}/pull/${number}`,
    number,
  };
}

/** Canonical key of a daemon watch entry. （デーモンの監視エントリの正規化キー。URL から作れなければ host/repo/pr から作る） */
export function watchPrUrlKey(
  watch: Pick<DaemonAutofixPrWatch, 'url' | 'host' | 'repo' | 'pr'>,
): string | null {
  const fromUrl = watch.url ? normalizePrUrlKey(watch.url) : null;
  if (fromUrl) return fromUrl;
  if (!watch.host || !watch.repo || !Number.isSafeInteger(watch.pr)) {
    return null;
  }
  return `${watch.host.toLowerCase()}/${watch.repo.toLowerCase()}#${watch.pr}`;
}

/** Whether a watch is currently actively running/scheduled. （監視が現在アクティブに動作中/スケジュール中か） */
export function isWatchActivePhase(phase: AutofixPrWatchPhase): boolean {
  return phase === 'watching' || phase === 'fixing' || phase === 'abandonedFix';
}

/** Whether a PR state allows launching or resuming `/autofix-pr`. （PR の状態が `/autofix-pr` の開始・再開を許すか。マージ済み/クローズ済みは不可） */
export function isPrOpenForAutofix(state?: string): boolean {
  return state !== 'merged' && state !== 'closed';
}

// 【補足】PR ごとに索引化した監視情報。watch / phase / workspaceKey は「代表」の監視
// （優先度が最も高い状態のもの）。
export interface IndexedAutofixPrWatch {
  watch: DaemonAutofixPrWatch;
  phase: AutofixPrWatchPhase;
  workspaceKey: string;
  workspaceCwd?: string;
  /** Pending `needsHuman` items summed across distinct clones watching this PR. （この PR を監視している別々のクローンについて合計した、人の対応待ち（needsHuman）項目数） */
  needsHumanCount: number;
  /** Distinct clones currently in an active phase for this PR. （この PR についてアクティブな状態にある別々のクローンの数） */
  activeCloneCount: number;
}

const PHASE_PRIORITY: Record<AutofixPrWatchPhase, number> = {
  // PR-level terminal states outrank every per-clone live state so a merged or
  // closed PR observed by one clone is never reported as live by a lagging one.
  // PR 単位の終了状態（マージ/クローズ）は、クローン単位のどの稼働中の状態よりも優先する。
  // あるクローンがマージ/クローズを観測した PR を、情報の遅れた別のクローンが稼働中と報告しないようにするため。
  merged: 9,
  closed: 8,
  fixing: 7,
  watching: 6,
  abandonedFix: 5,
  idle: 4,
  unscheduled: 3,
  ended: 2,
};

function isTerminalWatchPhase(phase: AutofixPrWatchPhase): boolean {
  return phase === 'merged' || phase === 'closed';
}

// 【補足】終了・停止していない監視についてだけ、人の対応待ち項目数を数える。
function watchPendingNeedsHumanCount(watch: DaemonAutofixPrWatch): number {
  return watch.ended === null && watch.stopped === null
    ? watch.needsHuman.length
    : 0;
}

/**
 * Index all watches across operable workspaces by canonical PR URL key so
 * every PR surface can look up live watch state in O(1). Linked checkouts
 * sharing the same clone `root` are deduplicated, while independent clones of
 * the same repository retain the higher-priority phase winner and accumulate
 * `needsHumanCount` and `activeCloneCount` across distinct clones (zeroed
 * whenever any clone observes the PR as merged or closed).
 *
 * 日本語
 * 操作可能なすべてのワークスペースの監視を、正規化した PR URL キーで索引化し、どの PR 表示箇所からも
 * 稼働中の監視状態を O(1) で引けるようにする。同じクローンの `root` を共有するリンクされたチェックアウト
 * （git worktree など）は重複を除き、同じリポジトリの独立したクローンは、優先度の高い状態のものを代表として
 * 残しつつ、`needsHumanCount` と `activeCloneCount` を別々のクローンにわたって合算する（どれかのクローンが
 * PR をマージ済み/クローズ済みと観測したら 0 にする）。
 * 【補足】手順（監視 1 件ごと）:
 * 1. PR キーと「クローンの root + PR キー」を作り、初めて見るクローンかを判定する（2 回目以降は加算しない）。
 * 2. 索引に未登録なら登録。登録済みなら、優先度の高い方の状態を勝者にし、件数を合算する。
 * 3. 勝者が終了状態（merged/closed）なら件数を 0 にする。
 * 呼び出し元: hooks/useAutofixPrWatches.ts。
 */
export function indexAutofixPrWatches(
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  workspaceCwdByKey?: ReadonlyMap<string, string>,
): ReadonlyMap<string, IndexedAutofixPrWatch> {
  const index = new Map<string, IndexedAutofixPrWatch>();
  const seenClones = new Set<string>();
  for (const [workspaceKey, list] of lists.entries()) {
    const workspaceCwd = nonEmptyCwd(workspaceCwdByKey?.get(workspaceKey));
    const cloneRoot = list.root ?? workspaceKey;
    for (const watch of list.watches) {
      const key = watchPrUrlKey(watch);
      if (!key) continue;
      const cloneIdentity = `${cloneRoot}\n${key}`;
      const isNewClone = !seenClones.has(cloneIdentity);
      seenClones.add(cloneIdentity);
      const phase = watchPhase(watch);
      const cloneNeedsHuman = isNewClone
        ? watchPendingNeedsHumanCount(watch)
        : 0;
      const cloneActive = isNewClone && isWatchActivePhase(phase) ? 1 : 0;
      const existing = index.get(key);
      if (!existing) {
        const terminal = isTerminalWatchPhase(phase);
        index.set(key, {
          watch,
          phase,
          workspaceKey,
          ...(workspaceCwd ? { workspaceCwd } : {}),
          needsHumanCount: terminal ? 0 : cloneNeedsHuman,
          activeCloneCount: terminal ? 0 : cloneActive,
        });
      } else {
        const winningPhase =
          PHASE_PRIORITY[phase] > PHASE_PRIORITY[existing.phase]
            ? phase
            : existing.phase;
        const terminal = isTerminalWatchPhase(winningPhase);
        const totalNeedsHuman = terminal
          ? 0
          : existing.needsHumanCount + cloneNeedsHuman;
        const totalActiveClones = terminal
          ? 0
          : existing.activeCloneCount + cloneActive;
        if (PHASE_PRIORITY[phase] > PHASE_PRIORITY[existing.phase]) {
          index.set(key, {
            watch,
            phase,
            workspaceKey,
            ...(workspaceCwd ? { workspaceCwd } : {}),
            needsHumanCount: totalNeedsHuman,
            activeCloneCount: totalActiveClones,
          });
        } else {
          index.set(key, {
            ...existing,
            needsHumanCount: totalNeedsHuman,
            activeCloneCount: totalActiveClones,
          });
        }
      }
    }
  }
  return index;
}

// 【補足】PR の URL から索引を引く（URL は正規化してからキーにする）。
export function findWatchForPr(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
  prUrl: string,
): IndexedAutofixPrWatch | undefined {
  const key = normalizePrUrlKey(prUrl);
  return key ? index.get(key) : undefined;
}

// 【補足】バッジに出す状態: needsHuman = 人の対応待ち、fixing = 修正中、retrying = 放棄された修正の
// やり直し待ち、watching = 監視中。数値が大きいほど優先して表示する（ACTIVE_STATUS_PRIORITY）。
export type AutofixPrActiveStatus =
  | 'needsHuman'
  | 'fixing'
  | 'retrying'
  | 'watching';

export interface AutofixPrActiveStatusInfo {
  status: AutofixPrActiveStatus;
  needsHumanCount: number;
}

const ACTIVE_STATUS_PRIORITY: Record<AutofixPrActiveStatus, number> = {
  needsHuman: 4,
  fixing: 3,
  retrying: 2,
  watching: 1,
};

/**
 * Highest-signal status badge for a watch that is either waiting for human
 * input (while not ended/stopped) or actively running.
 *
 * 日本語
 * 人の入力待ち（終了・停止していない間）か、アクティブに動作中の監視について、最も重要な状態バッジを返す。
 * どちらでもなければ null。needsHumanCountOverride は、索引で複数クローン分を合算した件数を渡すためのもの。
 */
export function getWatchActiveStatus(
  watch: DaemonAutofixPrWatch,
  phase: AutofixPrWatchPhase = watchPhase(watch),
  needsHumanCountOverride?: number,
): AutofixPrActiveStatusInfo | null {
  const pendingNeedsHuman =
    needsHumanCountOverride ?? watchPendingNeedsHumanCount(watch);
  if (pendingNeedsHuman > 0) {
    return { status: 'needsHuman', needsHumanCount: pendingNeedsHuman };
  }
  if (phase === 'fixing') return { status: 'fixing', needsHumanCount: 0 };
  if (phase === 'abandonedFix') {
    return { status: 'retrying', needsHumanCount: 0 };
  }
  if (phase === 'watching') return { status: 'watching', needsHumanCount: 0 };
  return null;
}

/**
 * Aggregate the highest-priority watch indicator across a session's open PRs.
 *
 * 日本語
 * セッションに紐付いたオープンな PR 全体について、最も優先度の高い監視状態を集約する。
 * 【補足】同じ PR の重複は除き、最終結果が needsHuman なら、件数は全 PR の合計にする。
 * 呼び出し元: components/SessionPrBadge.tsx 等（セッション一覧のバッジ）。
 */
export function summarizeSessionPrWatchStatus(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
  prs: ReadonlyArray<{ url: string; state?: string }>,
): AutofixPrActiveStatusInfo | null {
  let best: AutofixPrActiveStatusInfo | null = null;
  let totalNeedsHuman = 0;
  const seenPrKeys = new Set<string>();
  for (const pr of prs) {
    if (!isPrOpenForAutofix(pr.state)) continue;
    const prKey = normalizePrUrlKey(pr.url);
    if (!prKey || seenPrKeys.has(prKey)) continue;
    seenPrKeys.add(prKey);
    const entry = index.get(prKey);
    if (!entry) continue;
    const info = getWatchActiveStatus(
      entry.watch,
      entry.phase,
      entry.needsHumanCount,
    );
    if (!info) continue;
    if (info.status === 'needsHuman') {
      totalNeedsHuman += info.needsHumanCount;
    }
    if (
      !best ||
      ACTIVE_STATUS_PRIORITY[info.status] > ACTIVE_STATUS_PRIORITY[best.status]
    ) {
      best = info;
    }
  }
  if (best?.status === 'needsHuman') {
    return { status: 'needsHuman', needsHumanCount: totalNeedsHuman };
  }
  return best;
}

export interface AutofixPrWatchesSummary {
  /** Distinct clone watches in an active phase (`watching`, `fixing`, or `abandonedFix`). （アクティブな状態（`watching`・`fixing`・`abandonedFix`）にある、別々のクローンの監視数） */
  activeCount: number;
  /** Total pending `needsHuman` items across non-ended, non-stopped watches. （終了・停止していない監視全体の、人の対応待ち項目の合計） */
  needsHumanCount: number;
}

/** Aggregate active watch and `needsHuman` counts for sidebar navigation badges. （サイドバーのナビゲーション用バッジに表示する、アクティブな監視数と対応待ち件数を集計する） */
export function summarizeAutofixPrWatches(
  index: ReadonlyMap<string, IndexedAutofixPrWatch>,
): AutofixPrWatchesSummary {
  let activeCount = 0;
  let needsHumanCount = 0;
  for (const entry of index.values()) {
    activeCount += entry.activeCloneCount;
    needsHumanCount += entry.needsHumanCount;
  }
  return { activeCount, needsHumanCount };
}
